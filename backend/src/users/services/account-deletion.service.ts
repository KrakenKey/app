import { FunnelService } from '../../funnel/funnel.service';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Not, Repository } from 'typeorm';
import { User } from '../entities/user.entity';
import { TlsCrt } from '../../certs/tls/entities/tls-crt.entity';
import { Domain } from '../../domains/entities/domain.entity';
import { UserApiKey } from '../../auth/entities/user-api-key.entity';
import { Feedback } from '../../feedback/entities/feedback.entity';
import { AcmeIssuerStrategy } from '../../certs/tls/strategies/acme-issuer.strategy';
import { Organization } from '../../organizations/entities/organization.entity';
import { BillingService } from '../../billing/billing.service';
import { SignInAccountService } from './sign-in-account.service';
import { CertStatus } from '@krakenkey/shared';

/** RFC 5280 cessationOfOperation: the certificate is no longer used. */
const REASON_CESSATION_OF_OPERATION = 5;

@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    @InjectRepository(TlsCrt)
    private readonly tlsCrtRepo: Repository<TlsCrt>,
    @InjectRepository(Domain)
    private readonly domainsRepo: Repository<Domain>,
    @InjectRepository(UserApiKey)
    private readonly apiKeysRepo: Repository<UserApiKey>,
    @InjectRepository(Feedback)
    private readonly feedbackRepo: Repository<Feedback>,
    @InjectRepository(Organization)
    private readonly orgsRepo: Repository<Organization>,
    private readonly acmeIssuer: AcmeIssuerStrategy,
    private readonly billing: BillingService,
    private readonly funnel: FunnelService,
    private readonly signInAccounts: SignInAccountService,
  ) {}

  async deleteAccount(userId: string) {
    // isInternal is not selected by default; the funnel event needs it, and
    // the row is gone by the time the event is recorded.
    const user = await this.usersRepo.findOne({
      where: { id: userId },
      select: { id: true, email: true, isInternal: true },
    });
    if (!user) {
      throw new NotFoundException(`User #${userId} not found`);
    }

    // Members would lose the organization and its plan, so the owner has to
    // hand it over or dissolve it first.
    const org = await this.orgsRepo.findOne({
      where: { ownerId: userId },
      select: { id: true, name: true, status: true },
    });
    if (org) {
      throw new ConflictException(
        org.status === 'dissolving'
          ? `The organization "${org.name}" is still being dissolved. Try again in a few minutes.`
          : `You own the organization "${org.name}". Transfer its ownership or dissolve it on the Organizations page, then delete your account.`,
      );
    }

    // Before anything is deleted: these fail when the last step couldn't be
    // queued, or when the billing can't be ended.
    await this.signInAccounts.assertCanQueueDeletion();
    await this.billing.endBillingForAccountDeletion(userId);

    // 1. Revoke every certificate that is still valid (best-effort)
    const { revoked: certsRevoked, tried: validCerts } =
      await this.revokeValidCerts(userId);

    // 2. Delete all certificate records
    await this.tlsCrtRepo.delete({ userId });

    // 3. Delete all domain records
    await this.domainsRepo.delete({ userId });

    // 4. Anonymize feedback (nullify userId, preserve data)
    await this.feedbackRepo.update({ userId }, { userId: null });

    // 5. Delete API keys (also handled by DB CASCADE, but explicit for clarity)
    await this.apiKeysRepo.delete({ userId });

    // 6. Queue the deletion of the sign-in account. Before the user goes: if
    // this fails, they can still sign in and try again.
    await this.signInAccounts.queueDeletion(userId, user.email);

    // 7. Delete user
    await this.usersRepo.delete(userId);

    // Only once the account is really gone, and not awaited: a slow mail
    // server must not hold up the deletion.
    void this.funnel.record('account.deleted', userId, {}, { user });

    this.logger.log(
      `Account deleted: user=${userId}, certsRevoked=${certsRevoked}, validCerts=${validCerts}`,
    );

    return { deleted: true, certsRevoked };
  }

  /**
   * Revokes every certificate of the user that is still valid, whatever its
   * status: one that is being renewed keeps its current certificate until
   * the new one is there. Reads the certificates again until there is
   * nothing new, so one that finished renewing meanwhile is revoked too.
   */
  private async revokeValidCerts(
    userId: string,
  ): Promise<{ revoked: number; tried: number }> {
    const tried = new Set<string>();
    let revoked = 0;
    for (;;) {
      const certs = await this.tlsCrtRepo.find({
        where: {
          userId,
          status: Not(CertStatus.REVOKED),
          crtPem: Not(IsNull()),
          expiresAt: MoreThan(new Date()),
        },
      });
      const found = certs.filter((c) => c.crtPem && !tried.has(c.crtPem));
      if (found.length === 0) return { revoked, tried: tried.size };

      for (const cert of found) {
        tried.add(cert.crtPem!);
        try {
          await this.acmeIssuer.revoke(
            cert.crtPem!,
            REASON_CESSATION_OF_OPERATION,
          );
          revoked++;
        } catch (err) {
          this.logger.warn(
            `Failed to revoke cert #${cert.id} during account deletion: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }
}
