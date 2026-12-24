import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  HttpException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Domain } from './entities/domain.entity';
import { User } from '../users/entities/user.entity';
import { CreateDomainDto } from './dto/create-domain.dto';
import { randomBytes } from 'crypto';
import { resolveTxt } from 'dns/promises';
import { resolveTxtAuthoritative } from '../common/net/authoritative-dns';
import { MetricsService } from '../metrics/metrics.service';
import { FunnelService } from '../funnel/funnel.service';
import { BillingService } from '../billing/billing.service';
import { underAccountLock } from '../billing/limits/account-lock';
import { PLAN_LIMITS } from '../billing/constants/plan-limits';
import type { SubscriptionPlan } from '@krakenkey/shared';

/** Outcome of a DNS TXT check for a domain's verification record. */
export type VerificationRecordStatus = 'verified' | 'missing' | 'inconclusive';

export interface VerificationRecordCheck {
  status: VerificationRecordStatus;
  /** Node DNS error code (e.g. `ENODATA`, `ESERVFAIL`) when the lookup failed. */
  errorCode?: string;
}

/**
 * DNS errors that mean the name answered and has no TXT record for us.
 * Every other error (`ESERVFAIL`, `ETIMEOUT`, `ECONNREFUSED`, `EREFUSED`,
 * `EBADRESP`, ...) says nothing about the record.
 */
const DEFINITIVE_DNS_ERRORS: ReadonlySet<string> = new Set([
  'ENODATA', // NOERROR, no TXT records
  'ENOTFOUND', // NXDOMAIN
]);

function dnsErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  return 'UNKNOWN';
}

/** The TXT record value that proves control of a domain, new for each use. */
export function newVerificationCode(): string {
  return `krakenkey-site-verification=${randomBytes(16).toString('hex')}`;
}

@Injectable()
export class DomainsService {
  private readonly logger = new Logger(DomainsService.name);

  constructor(
    @InjectRepository(Domain)
    private domainsRepository: Repository<Domain>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly metricsService: MetricsService,
    private readonly billingService: BillingService,
    private readonly funnel: FunnelService,
  ) {}

  /**
   * Creates a new domain for a user.
   * If the domain already exists for this user, it returns the existing one.
   * Otherwise, it generates a verification code and saves the new domain.
   */
  async create(
    userId: string,
    createDomainDto: CreateDomainDto,
  ): Promise<Domain> {
    // Check if the user has already added this domain
    const same = { hostname: createDomainDto.hostname, userId };
    const existing = await this.domainsRepository.findOne({ where: same });
    if (existing) {
      return existing;
    }

    // Plan-based domain limit check (pooled across org members), counted and
    // saved under the account's lock
    const plan = (await this.billingService.resolveUserTier(
      userId,
    )) as SubscriptionPlan;
    const limits = PLAN_LIMITS[plan] ?? PLAN_LIMITS.free;
    const { domain: saved, created } = await underAccountLock(
      this.domainsRepository.manager,
      userId,
      async (manager, memberIds) => {
        const domains = manager.getRepository(Domain);
        // Added by a request at the same time
        const added = await domains.findOne({ where: same });
        if (added) return { domain: added, created: false };

        if (limits.domains !== Infinity) {
          const count = await domains.count({
            where: { userId: In(memberIds) },
          });
          if (count >= limits.domains) {
            throw new HttpException(
              {
                message: 'Domain limit reached',
                code: 'plan_limit_exceeded',
                limit: limits.domains,
                current: count,
                plan,
              },
              402,
            );
          }
        }
        const domain = domains.create({
          ...same,
          verificationCode: newVerificationCode(),
          isVerified: false,
        });
        return { domain: await domains.save(domain), created: true };
      },
    );
    if (!created) return saved;

    const first = await this.funnel.markFirst(userId, 'firstDomainAddedAt');
    void this.funnel.record('domain.added', userId, { first });

    return saved;
  }

  /**
   * Retrieves all domains visible to a user.
   * If the user belongs to an organization, returns domains owned by any org member.
   * Otherwise returns only the user's own domains.
   */
  async findAll(userId: string): Promise<Domain[]> {
    const memberIds = await this.getOrgMemberIds(userId);
    if (memberIds) {
      return this.domainsRepository.find({ where: { userId: In(memberIds) } });
    }
    return this.domainsRepository.find({ where: { userId } });
  }

  /**
   * Retrieves verified domains visible to a user (org-scoped).
   * Used for domain authorization checks before issuing certificates.
   * Org members may use any verified domain owned by any org member.
   */
  async findAllVerified(userId: string): Promise<Domain[]> {
    const memberIds = await this.getOrgMemberIds(userId);
    if (memberIds) {
      return this.domainsRepository.find({
        where: { userId: In(memberIds), isVerified: true },
      });
    }
    return this.domainsRepository.find({
      where: { userId, isVerified: true },
    });
  }

  /**
   * Returns all user IDs in the same org as `userId`, or null if the user has no org.
   */
  private async getOrgMemberIds(userId: string): Promise<string[] | null> {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: { id: true, organizationId: true },
    });
    if (!user?.organizationId) return null;
    const members = await this.userRepo.find({
      where: { organizationId: user.organizationId },
      select: { id: true },
    });
    return members.map((m) => m.id);
  }

  /**
   * Finds a specific domain by ID and User ID.
   * Throws an error if the domain is not found.
   */
  async findOne(id: string, userId: string): Promise<Domain> {
    let domain = await this.domainsRepository.findOne({
      where: { id, userId },
    });

    // Check org membership if not directly owned
    if (!domain) {
      const memberIds = await this.getOrgMemberIds(userId);
      if (memberIds) {
        domain = await this.domainsRepository.findOne({
          where: { id, userId: In(memberIds) },
        });
      }
    }

    if (!domain) {
      throw new NotFoundException(`Domain #${id} not found`);
    }
    return domain;
  }

  /**
   * Verifies domain ownership by checking DNS TXT records.
   *
   * User must add a TXT record with the verificationCode to their domain's DNS.
   * This method performs a DNS lookup and marks the domain as verified if found.
   */
  async verify(userId: string, id: string): Promise<Domain> {
    const domain = await this.findOne(id, userId);

    // If already verified, skip DNS lookup
    if (domain.isVerified) {
      return domain;
    }

    const check = await this.checkVerificationRecord(domain);

    if (check.status === 'inconclusive') {
      this.metricsService.domainsVerifiedTotal.inc({ status: 'failed' });
      void this.funnel.record('domain.verify_failed', domain.userId, {
        reason: 'dns_error',
      });
      throw new BadRequestException(
        `DNS lookup failed: could not look up TXT records for ${domain.hostname} (${check.errorCode}). This is usually temporary; please try again in a few minutes.`,
      );
    }

    if (check.status === 'missing') {
      this.metricsService.domainsVerifiedTotal.inc({ status: 'failed' });
      void this.funnel.record('domain.verify_failed', domain.userId, {
        reason: check.errorCode === 'ENOTFOUND' ? 'not_found' : 'txt_missing',
      });
      this.logger.debug(
        `Verification failed for ${domain.hostname}: ${check.errorCode ?? 'expected code not found among TXT records'}`,
      );
      if (check.errorCode === 'ENOTFOUND') {
        throw new BadRequestException(
          `DNS lookup failed: ${domain.hostname} does not exist in DNS (ENOTFOUND). Check the domain name and its nameservers.`,
        );
      }
      throw new BadRequestException(
        'Verification TXT record not found. Please ensure the record has propagated and try again.',
      );
    }

    // Only for the code that was looked up: it changes when the owner leaves
    // an organization, which may have happened during the lookup
    const verifiedAt = new Date();
    const updated = await this.domainsRepository.update(
      { id: domain.id, verificationCode: domain.verificationCode },
      { isVerified: true, verifiedAt },
    );
    if (!updated.affected) {
      throw new ConflictException(
        'The verification code of this domain changed. Reload the domain, update the TXT record and try again.',
      );
    }
    domain.isVerified = true;
    domain.verifiedAt = verifiedAt;
    this.metricsService.domainsVerifiedTotal.inc({ status: 'verified' });
    // Milestones belong to the domain's owner, who may not be the caller
    // (an organization member can verify another member's domain).
    const first = await this.funnel.markFirst(
      domain.userId,
      'firstDomainVerifiedAt',
    );
    void this.funnel.record('domain.verified', domain.userId, { first });
    return domain;
  }

  /**
   * Performs a DNS TXT lookup for the domain's verification record and
   * classifies the answer:
   *
   * - `verified`: a TXT record contains the verification code.
   * - `missing`: DNS answered definitively without it: the name has TXT
   *   records but none carry the code, it has no TXT records (`ENODATA`), or
   *   it does not exist (`ENOTFOUND`, NXDOMAIN).
   * - `inconclusive`: the lookup itself failed (`ESERVFAIL`, `ETIMEOUT`,
   *   `ECONNREFUSED`, `EREFUSED`, a DNSSEC validation failure, ...), so the
   *   record may still be there. Never treat this as "record removed".
   *
   * Never throws.
   */
  async checkVerificationRecord(
    domain: Pick<Domain, 'hostname' | 'verificationCode'>,
  ): Promise<VerificationRecordCheck> {
    let result: VerificationRecordCheck;
    try {
      const records = await resolveTxt(domain.hostname);
      result = {
        status: this.hasVerificationCode(domain, records)
          ? 'verified'
          : 'missing',
      };
    } catch (err) {
      const errorCode = dnsErrorCode(err);
      result = {
        status: DEFINITIVE_DNS_ERRORS.has(errorCode)
          ? 'missing'
          : 'inconclusive',
        errorCode,
      };
    }

    // The resolver may still hold an answer from before the record was
    // added, for example when someone clicked Verify too early.
    if (result.status === 'missing') {
      const current = await resolveTxtAuthoritative(domain.hostname);
      if (current && this.hasVerificationCode(domain, current)) {
        this.logger.debug(
          `DNS lookup for ${domain.hostname}: found on its nameservers, not yet in the resolver`,
        );
        return { status: 'verified' };
      }
    }
    return result;
  }

  private hasVerificationCode(
    domain: Pick<Domain, 'hostname' | 'verificationCode'>,
    records: string[][],
  ): boolean {
    this.logger.debug(
      `DNS lookup for ${domain.hostname}: found ${records.length} TXT records`,
    );
    // TXT records can be split into 255-character chunks (DNS spec).
    // Join chunks to get the full record content.
    return records.some((chunks) =>
      chunks.join('').includes(domain.verificationCode),
    );
  }

  /**
   * Deletes a domain.
   * Throws an error if the domain to delete doesn't exist.
   */
  async delete(userId: string, id: string): Promise<void> {
    // Verify access (includes org membership check)
    const domain = await this.findOne(id, userId);
    const result = await this.domainsRepository.delete(domain.id);
    if (result.affected === 0) {
      throw new NotFoundException(`Domain #${id} not found`);
    }
  }
}
