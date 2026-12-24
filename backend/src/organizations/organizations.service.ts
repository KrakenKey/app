import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'crypto';
import { IsNull, MoreThan, Raw, Repository } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { Organization } from './entities/organization.entity';
import { OrganizationInvitation } from './entities/organization-invitation.entity';
import { EmailService } from '../notifications/email.service';
import { AlertsService } from '../notifications/channels/alerts.service';
import {
  emailConnectorAccessLoss,
  findConnectorAccessLoss,
  type ConnectorAccessLoss,
} from '../connectors/connector-access-loss';
import { removeSharedProbeAssignments } from '../endpoints/shared-probe-assignments';
import { Domain } from '../domains/entities/domain.entity';
import { newVerificationCode } from '../domains/domains.service';
import { OrganizationImpactService } from './organization-impact.service';
import { FunnelService } from '../funnel/funnel.service';
import { User } from '../users/entities/user.entity';
import { BillingService } from '../billing/billing.service';
import { PlanLimitsService } from '../billing/limits/plan-limits.service';
import { hasPlanEntitlement } from '../billing/entitlement';
import {
  ORG_ELIGIBLE_PLANS,
  ORG_MIN_PLAN_LABEL,
} from '../billing/subscription-source';
import { planLabel } from '@krakenkey/shared';
import type {
  InviteMemberResponse,
  OrgChange,
  OrgChangeImpact,
  OrgInvitation,
  OrgRole,
  PendingInvitation,
} from '@krakenkey/shared';

/** How long an invitation can be accepted. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const INVITATION_NOT_FOUND =
  "This invitation link doesn't work for the account you're signed in to. It may have expired, been withdrawn, been replaced by a newer email, or be meant for another account.";

/** 256 random bits, so a plain hash is enough to store and look it up by. */
function newInvitationToken(): string {
  return randomBytes(32).toString('base64url');
}

function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const alreadyMember = () =>
  new ConflictException('You are already a member of an organization');

@Injectable()
export class OrganizationsService {
  private readonly logger = new Logger(OrganizationsService.name);

  constructor(
    @InjectRepository(Organization)
    private readonly orgRepo: Repository<Organization>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(OrganizationInvitation)
    private readonly invitationRepo: Repository<OrganizationInvitation>,
    private readonly billingService: BillingService,
    private readonly planLimits: PlanLimitsService,
    private readonly emailService: EmailService,
    private readonly funnel: FunnelService,
    private readonly alerts: AlertsService,
    private readonly impact: OrganizationImpactService,
  ) {}

  /**
   * Creates a new organization and sets the creator as owner.
   * A user may only be the owner of one organization at a time.
   * Converts the owner's personal subscription to an org subscription.
   */
  async create(ownerId: string, name: string): Promise<Organization> {
    const plan = await this.billingService.resolveUserTier(ownerId);
    if (!ORG_ELIGIBLE_PLANS.has(plan)) {
      // A second request can get here while the first one hands the plan to
      // the new organization. It must not ask for an upgrade.
      const owner = await this.userRepo.findOne({
        where: { id: ownerId },
        select: { id: true, organizationId: true },
      });
      if (owner?.organizationId) throw alreadyMember();
      throw new HttpException(
        {
          message: `Organizations require the ${ORG_MIN_PLAN_LABEL} plan or higher. Please upgrade to create an organization.`,
          code: 'plan_limit_exceeded',
          plan,
        },
        402,
      );
    }

    const org = await this.orgRepo.manager.transaction(async (manager) => {
      // Locked, so that a second request, or accepting an invitation at the
      // same moment, waits and then sees the membership
      const owner = await manager.findOne(User, {
        where: { id: ownerId },
        select: { id: true, organizationId: true },
        lock: { mode: 'pessimistic_write' },
      });
      if (owner?.organizationId) {
        throw alreadyMember();
      }

      const savedOrg = await manager.save(
        Organization,
        manager.create(Organization, { name, ownerId }),
      );

      await manager.update(User, ownerId, {
        organizationId: savedOrg.id,
        role: 'owner',
      });

      // Convert the owner's personal subscription to an org subscription
      // Pass the transaction manager so the FK to the new org is visible
      await this.billingService.convertToOrgSubscription(
        ownerId,
        savedOrg.id,
        manager,
      );

      return savedOrg;
    });

    // The organization pays from now on
    await this.billingService.expireOpenCheckouts(ownerId);
    return org;
  }

  /**
   * The organization with its members. Members only see what a member list
   * needs of each other, not the rest of the account record.
   */
  async findById(orgId: string): Promise<Organization> {
    const org = await this.orgRepo.findOne({
      where: { id: orgId },
      relations: { members: true },
      select: {
        id: true,
        name: true,
        ownerId: true,
        status: true,
        createdAt: true,
        members: {
          id: true,
          username: true,
          email: true,
          displayName: true,
          role: true,
        },
      },
    });
    if (!org) throw new NotFoundException(`Organization ${orgId} not found`);
    return org;
  }

  /**
   * Returns the organization only if the actor is one of its members.
   * Non-members get the same 404 as a missing org so IDs can't be probed.
   */
  async findForMember(orgId: string, actorId: string): Promise<Organization> {
    const actor = await this.userRepo.findOne({
      where: { id: actorId },
      select: { id: true, organizationId: true },
    });
    if (!actor || actor.organizationId !== orgId) {
      throw new NotFoundException(`Organization ${orgId} not found`);
    }
    return this.findById(orgId);
  }

  /**
   * Invites a user to the organization. Only owners and admins may invite,
   * and the user must already have an account.
   *
   * This only creates a pending invitation and emails the user a link: they
   * join when they accept it there (acceptInvitation). Joining gives the
   * organization access to the member's verified domains, so it must never
   * happen without the member's consent. Inviting again sends a new link and
   * the old one stops working. When the email can't be sent the invitation
   * is removed and the caller gets a 503, since nobody could accept it.
   * Inviting an existing member only changes their role.
   */
  async inviteMember(
    orgId: string,
    actorId: string,
    targetEmail: string,
    role: Exclude<OrgRole, 'owner'> = 'member',
  ): Promise<InviteMemberResponse> {
    await this.assertOrgAdmin(orgId, actorId);

    const target = await this.findInvitee(targetEmail);

    // Re-inviting a member only changes their role
    if (target.organizationId === orgId) {
      if (target.role === 'owner') {
        throw new BadRequestException(
          "Cannot change the owner's role. Transfer ownership first.",
        );
      }
      await this.setRole(orgId, target, role);
      return { status: 'role_updated' };
    }
    // One answer for both, so that an invitation doesn't tell the inviter
    // whether someone has a plan or an organization of their own
    if (
      target.organizationId ||
      (await this.activePaidPlan(target.id)) !== null
    ) {
      throw new ConflictException(
        "This user can't join your organization: they are in another organization or have a paid plan of their own. They have to leave the organization or cancel the plan first.",
      );
    }

    if (!this.emailService.isConfigured) {
      throw new ServiceUnavailableException(
        "Email isn't set up on this server, so invitations can't be sent. Nobody was invited.",
      );
    }

    // Refused up front when the organization has no free seat; checked
    // again, under the same lock, when the invitation is accepted.
    const token = newInvitationToken();
    const tokenHash = hashInvitationToken(token);
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
    const invitationId = await this.planLimits.addMemberWithinLimit(
      orgId,
      actorId,
      (manager) =>
        this.saveInvitation(manager, {
          organizationId: orgId,
          userId: target.id,
          role,
          invitedById: actorId,
          tokenHash,
          expiresAt,
          legacyExpiresAt: new Date(0),
        }),
    );

    const invitation = await this.loadInvitation(invitationId);
    const sent = await this.emailService.sendOrgInvitation({
      username: target.username,
      email: target.email,
      organizationName: invitation.organizationName,
      inviterName: invitation.invitedBy?.username ?? 'An administrator',
      role,
      expiresAt,
      token,
    });
    if (!sent) {
      // By hash too: a newer invitation sent meanwhile stays
      await this.invitationRepo
        .delete({ id: invitationId, tokenHash })
        .catch((err: unknown) =>
          this.logger.error(
            `Could not remove invitation ${invitationId} after its email failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      throw new ServiceUnavailableException(
        "The invitation email couldn't be sent, so nobody was invited. Try again in a few minutes.",
      );
    }

    return { status: 'invited', invitation };
  }

  /**
   * The account an invitation goes to, matched on its email address without
   * regard to letter case. Refuses to pick when several accounts match.
   */
  private async findInvitee(email: string): Promise<User> {
    const matches = await this.userRepo.find({
      where: {
        email: Raw((column) => `LOWER(${column}) = LOWER(:inviteeEmail)`, {
          inviteeEmail: email,
        }),
      },
      select: {
        id: true,
        email: true,
        username: true,
        organizationId: true,
        role: true,
      },
      take: 2,
    });
    if (matches.length === 0) {
      throw new NotFoundException(
        `No user found with email ${email}. They must log in at least once before being invited.`,
      );
    }
    if (matches.length > 1) {
      throw new ConflictException(
        `More than one account uses ${email}, so it can't be invited. Contact support to sort this out.`,
      );
    }
    return matches[0];
  }

  /** Pending invitations of an organization, for its owners and admins. */
  async listOrgInvitations(
    orgId: string,
    actorId: string,
  ): Promise<OrgInvitation[]> {
    await this.assertOrgAdmin(orgId, actorId);
    const rows = await this.invitationRepo.find({
      where: { organizationId: orgId, expiresAt: MoreThan(new Date()) },
      relations: ['organization', 'user', 'invitedBy'],
      order: { createdAt: 'DESC' },
    });
    return rows.map(toInvitationDto);
  }

  /** Withdraws a pending invitation. Owners and admins only. */
  async revokeInvitation(
    orgId: string,
    actorId: string,
    invitationId: string,
  ): Promise<void> {
    await this.assertOrgAdmin(orgId, actorId);
    const result = await this.invitationRepo.delete({
      id: invitationId,
      organizationId: orgId,
    });
    if (!result.affected) {
      throw new NotFoundException(`Invitation ${invitationId} not found`);
    }
  }

  /**
   * The signed-in user's own pending invitations: that they exist, when
   * they expire, and an id to decline them with. Everything else is shown
   * from the emailed link (viewInvitation).
   */
  async listInvitationsForUser(userId: string): Promise<PendingInvitation[]> {
    const rows = await this.invitationRepo.find({
      where: { userId, expiresAt: MoreThan(new Date()) },
      select: { id: true, expiresAt: true },
      order: { createdAt: 'DESC' },
    });
    return rows.map((row) => ({
      id: row.id,
      expiresAt: row.expiresAt!.toISOString(),
    }));
  }

  /** The invitation an emailed link is for, shown to the invited user. */
  async viewInvitation(userId: string, token: string): Promise<OrgInvitation> {
    const invitation = await this.findByToken(userId, token);
    return this.loadInvitation(invitation.id);
  }

  /**
   * The unexpired invitation with this emailed token, if it is for this
   * user. Looked up by the token's hash.
   */
  private async findByToken(
    userId: string,
    token: string,
  ): Promise<OrganizationInvitation> {
    const invitation = await this.invitationRepo.findOne({
      where: {
        tokenHash: hashInvitationToken(token),
        userId,
        expiresAt: MoreThan(new Date()),
      },
    });
    if (!invitation) throw new NotFoundException(INVITATION_NOT_FOUND);
    return invitation;
  }

  /**
   * Joins the organization an invitation is for, with the token from its
   * email. The token works once, and only for the invited user. Accepting
   * is possible only while the invitation is unexpired, they are in no
   * organization, have no active paid plan of their own, and the
   * organization has a free seat (checked under the organization's lock).
   * Their other pending invitations are dropped.
   */
  async acceptInvitation(userId: string, token: string): Promise<void> {
    const invitation = await this.findByToken(userId, token);

    const org = await this.orgRepo.findOne({
      where: { id: invitation.organizationId },
      select: { id: true, ownerId: true, status: true },
    });
    if (!org) throw new NotFoundException(INVITATION_NOT_FOUND);
    if (org.status === 'dissolving') {
      throw new ConflictException(
        'This organization is being dissolved and cannot accept new members',
      );
    }

    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: { id: true, organizationId: true },
    });
    if (user?.organizationId) {
      throw new ConflictException(
        'You are already a member of an organization. Leave it before accepting another invitation.',
      );
    }
    const plan = await this.activePaidPlan(userId);
    if (plan !== null) {
      throw new ConflictException(
        `You have an active ${plan} subscription. Cancel it before joining an organization.`,
      );
    }

    // The seat limit is the organization's plan, so it is resolved from
    // the owner, not from the user joining
    await this.planLimits.addMemberWithinLimit(
      org.id,
      org.ownerId,
      async (manager) => {
        // Re-read under the organization's lock: a dissolution may have
        // started since the check above
        const current = await manager.getRepository(Organization).findOne({
          where: { id: org.id },
          select: { id: true, status: true },
        });
        if (!current || current.status === 'dissolving') {
          throw new ConflictException(
            'This organization is being dissolved and cannot accept new members',
          );
        }
        // The user row first: it serializes two accepts by the same user
        // (the second sees organizationId set and stops), and always
        // locking it before invitation rows avoids a deadlock between them.
        const joined = await manager
          .getRepository(User)
          .update(
            { id: userId, organizationId: IsNull() },
            { organizationId: org.id, role: invitation.role },
          );
        if (!joined.affected) {
          throw new ConflictException(
            'You are already a member of an organization. Leave it before accepting another invitation.',
          );
        }
        // Only while the invitation still exists with this token (not
        // withdrawn or sent again meanwhile); throwing rolls the join back
        const stillThere = await manager
          .getRepository(OrganizationInvitation)
          .delete({
            id: invitation.id,
            userId,
            tokenHash: hashInvitationToken(token),
            expiresAt: MoreThan(new Date()),
          });
        if (!stillThere.affected) {
          throw new NotFoundException(INVITATION_NOT_FOUND);
        }
        await manager.getRepository(OrganizationInvitation).delete({ userId });
      },
    );

    // The organization pays from now on
    await this.billingService.expireOpenCheckouts(userId);
  }

  /** Declines (deletes) one of the signed-in user's invitations. */
  async declineInvitation(userId: string, invitationId: string): Promise<void> {
    const result = await this.invitationRepo.delete({
      id: invitationId,
      userId,
    });
    if (!result.affected) {
      throw new NotFoundException(
        'Invitation not found. It may have expired or been withdrawn.',
      );
    }
  }

  /**
   * Creates the invitation, or refreshes the pending one for the same user
   * (new role, inviter, token and expiry). Returns its id.
   */
  private async saveInvitation(
    manager: EntityManager,
    fields: Pick<
      OrganizationInvitation,
      | 'organizationId'
      | 'userId'
      | 'role'
      | 'invitedById'
      | 'tokenHash'
      | 'expiresAt'
      | 'legacyExpiresAt'
    >,
  ): Promise<string> {
    const repo = manager.getRepository(OrganizationInvitation);
    await repo.upsert(fields, {
      conflictPaths: ['organizationId', 'userId'],
    });
    const saved = await repo.findOneOrFail({
      where: { organizationId: fields.organizationId, userId: fields.userId },
      select: { id: true },
    });
    return saved.id;
  }

  private async loadInvitation(id: string): Promise<OrgInvitation> {
    const row = await this.invitationRepo.findOneOrFail({
      where: { id },
      relations: ['organization', 'user', 'invitedBy'],
    });
    return toInvitationDto(row);
  }

  /** The label of the paid plan a user has of their own and hasn't cancelled. */
  private async activePaidPlan(userId: string): Promise<string | null> {
    const sub = await this.billingService.getSubscription(userId);
    return sub &&
      sub.plan !== 'free' &&
      hasPlanEntitlement(sub) &&
      !sub.cancelAtPeriodEnd
      ? planLabel(sub.plan)
      : null;
  }

  /**
   * What a change would do to domains and certificates, to show before it is
   * confirmed. Members may ask about leaving themselves; only owners and
   * admins about someone else, and only the owner about deleting the
   * organization.
   */
  async changeImpact(
    orgId: string,
    actorId: string,
    change: OrgChange,
    userId?: string,
  ): Promise<OrgChangeImpact> {
    const actor = await this.userRepo.findOne({
      where: { id: actorId },
      select: { id: true, organizationId: true, role: true },
    });
    if (!actor || actor.organizationId !== orgId) {
      throw new NotFoundException(`Organization ${orgId} not found`);
    }
    if (change === 'organization_deleted') {
      if (actor.role !== 'owner') {
        throw new ForbiddenException(
          'Only the organization owner can delete the organization',
        );
      }
    } else if (userId !== actorId) {
      await this.assertOrgAdmin(orgId, actorId);
    }
    return this.impact.describe(orgId, change, userId);
  }

  /**
   * Removes a member from the organization (resets their role and organizationId to null).
   * Only owners and admins may remove members. The owner cannot be removed.
   * Anyone else, viewers included, may only remove themselves.
   *
   * Their domains and certificates stay with them, but the domains have to
   * be verified again with a new code: the old TXT record may have been
   * added by the organization, which stops sharing the domain here.
   * Probes and endpoints of the member and of the others no longer go
   * together.
   */
  async removeMember(
    orgId: string,
    actorId: string,
    targetUserId: string,
  ): Promise<void> {
    // Allow self-removal; otherwise require owner/admin
    if (actorId !== targetUserId) {
      await this.assertOrgAdmin(orgId, actorId);
    }

    const { member, unverified, losses, organization } =
      await this.orgRepo.manager.transaction(async (manager) => {
        const target = await manager.findOne(User, {
          where: { id: targetUserId },
          select: {
            id: true,
            username: true,
            email: true,
            organizationId: true,
            role: true,
          },
          lock: { mode: 'pessimistic_write' },
        });
        if (!target || target.organizationId !== orgId) {
          throw new NotFoundException(
            `User ${targetUserId} is not a member of this organization`,
          );
        }
        if (target.role === 'owner') {
          throw new BadRequestException(
            'The organization owner cannot be removed. Transfer ownership first.',
          );
        }

        const losses = await this.connectorLosses(
          orgId,
          'member_leaves',
          targetUserId,
          manager,
        );
        await manager.update(User, targetUserId, {
          organizationId: null,
          role: null,
        });
        await removeSharedProbeAssignments(manager, [targetUserId]);
        const org = await manager.findOne(Organization, {
          where: { id: orgId },
          select: { id: true, name: true },
        });
        return {
          member: target,
          losses,
          unverified: await this.resetVerification(manager, targetUserId),
          organization: org?.name ?? 'your organization',
        };
      });

    this.inBackground(this.notifyUnverified(member, unverified, organization));
    this.inBackground(
      emailConnectorAccessLoss(
        this.orgRepo.manager,
        this.emailService,
        losses,
        {
          change: 'member_leaves',
          organization,
          userId: member.id,
        },
      ),
    );
  }

  /**
   * Gives every domain of the user a new verification code and marks it as
   * unverified. Returns the ones that were verified.
   */
  private async resetVerification(
    manager: EntityManager,
    userId: string,
  ): Promise<Domain[]> {
    const domains = await manager.find(Domain, {
      where: { userId },
      order: { hostname: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    const unverified: Domain[] = [];
    for (const domain of domains) {
      const verificationCode = newVerificationCode();
      await manager.update(Domain, domain.id, {
        verificationCode,
        isVerified: false,
        verificationCheckFailures: 0,
      });
      if (domain.isVerified) unverified.push({ ...domain, verificationCode });
    }
    return unverified;
  }

  /** The email and alert for domains that need verifying again. */
  private async notifyUnverified(
    owner: User,
    domains: Domain[],
    organization: string,
  ): Promise<void> {
    for (const domain of domains) {
      await this.emailService.sendDomainVerificationFailed({
        userId: owner.id,
        username: owner.username,
        email: owner.email,
        hostname: domain.hostname,
        verificationCode: domain.verificationCode,
        leftOrganization: organization,
      });
      await this.alerts.emit(owner.id, 'domain.verification_failed', {
        subject: domain.hostname,
        resource: { type: 'domain', id: domain.id },
        details: {
          reason: `No longer a member of ${organization}: the domain has to be verified again with a new TXT record`,
        },
      });
    }
  }

  /**
   * Updates mutable org fields (currently: name).
   * Only owners and admins may update.
   */
  async update(
    orgId: string,
    actorId: string,
    name: string,
  ): Promise<Organization> {
    await this.assertOrgAdmin(orgId, actorId);
    await this.orgRepo.update(orgId, { name });
    return this.findById(orgId);
  }

  /**
   * Deletes the organization, transfers all member resources to the owner,
   * and converts the org subscription back to a personal subscription.
   * Only the owner may delete.
   */
  async delete(orgId: string, actorId: string): Promise<void> {
    const actor = await this.userRepo.findOne({
      where: { id: actorId },
      select: { id: true, organizationId: true, role: true },
    });
    if (!actor || actor.organizationId !== orgId || actor.role !== 'owner') {
      throw new ForbiddenException(
        'Only the organization owner can delete the organization',
      );
    }

    await this.billingService.assertCanQueueDissolution();
    // Dissolution marks org as dissolving, then handles resource transfer,
    // member cleanup, sub conversion, and org deletion
    await this.billingService.queueDissolution(orgId);
  }

  /**
   * Transfers ownership to another member of the org.
   * The current owner becomes an admin. Only the owner may call this.
   */
  async transferOwnership(
    orgId: string,
    actorId: string,
    targetEmail: string,
  ): Promise<void> {
    const actor = await this.userRepo.findOne({
      where: { id: actorId },
      select: { id: true, organizationId: true, role: true },
    });
    if (!actor || actor.organizationId !== orgId || actor.role !== 'owner') {
      throw new ForbiddenException(
        'Only the current owner can transfer ownership',
      );
    }

    const target = await this.userRepo.findOne({
      where: { email: targetEmail },
      select: { id: true, organizationId: true, role: true },
    });
    if (!target || target.organizationId !== orgId) {
      throw new NotFoundException(
        `No member found with email ${targetEmail} in this organization`,
      );
    }

    if (actorId === target.id) {
      throw new BadRequestException('You are already the owner');
    }

    // Before the roles change, so the first-payment sweep never sees the new
    // owner without it.
    await this.funnel.carryFirstPaid(actorId, target.id);

    // Transfer: new owner gets 'owner', previous owner becomes 'admin'
    await this.orgRepo.update(orgId, { ownerId: target.id });
    await this.userRepo.update(target.id, { role: 'owner' });
    await this.userRepo.update(actorId, { role: 'admin' });
  }

  /**
   * Updates a member's role. Cannot be used to assign the 'owner' role
   * (use transferOwnership for that). Only owners and admins may update roles.
   */
  async updateMemberRole(
    orgId: string,
    actorId: string,
    targetUserId: string,
    role: Exclude<OrgRole, 'owner'>,
  ): Promise<void> {
    await this.assertOrgAdmin(orgId, actorId);

    const target = await this.userRepo.findOne({
      where: { id: targetUserId },
      select: { id: true, organizationId: true, role: true },
    });
    if (!target || target.organizationId !== orgId) {
      throw new NotFoundException(
        `User ${targetUserId} is not a member of this organization`,
      );
    }
    if (target.role === 'owner') {
      throw new BadRequestException(
        "Cannot change the owner's role. Transfer ownership first.",
      );
    }

    await this.setRole(orgId, target, role);
  }

  /**
   * Changes a member's role. Their connectors stop renewing certificates
   * when they become a viewer; the owners of those get an email.
   */
  private async setRole(
    orgId: string,
    target: Pick<User, 'id' | 'role'>,
    role: Exclude<OrgRole, 'owner'>,
  ): Promise<void> {
    const losses =
      role === 'viewer' && target.role !== 'viewer'
        ? await this.connectorLosses(orgId, 'member_becomes_viewer', target.id)
        : [];
    await this.userRepo.update(target.id, { role });
    if (losses.length === 0) return;
    const org = await this.orgRepo.findOne({
      where: { id: orgId },
      select: { id: true, name: true },
    });
    this.inBackground(
      emailConnectorAccessLoss(
        this.orgRepo.manager,
        this.emailService,
        losses,
        {
          change: 'member_becomes_viewer',
          organization: org?.name ?? 'your organization',
          userId: target.id,
        },
      ),
    );
  }

  private async connectorLosses(
    organizationId: string,
    change: OrgChange,
    userId: string,
    manager = this.orgRepo.manager,
  ): Promise<ConnectorAccessLoss[]> {
    const members = await manager.find(User, {
      where: { organizationId },
      select: { id: true, role: true },
    });
    return findConnectorAccessLoss(manager, members, change, userId);
  }

  /** Not awaited: there can be many emails to send. */
  private inBackground(work: Promise<void>): void {
    void work.catch((err: unknown) =>
      this.logger.error(
        `Could not send the emails about an organization change: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private async assertOrgAdmin(orgId: string, actorId: string): Promise<void> {
    const actor = await this.userRepo.findOne({
      where: { id: actorId },
      select: { id: true, organizationId: true, role: true },
    });
    if (
      !actor ||
      actor.organizationId !== orgId ||
      !['owner', 'admin'].includes(actor.role ?? '')
    ) {
      throw new ForbiddenException(
        'Only an owner or admin of this organization can perform this action',
      );
    }

    // Reject operations on dissolving organizations
    const org = await this.orgRepo.findOne({
      where: { id: orgId },
      select: { id: true, status: true },
    });
    if (org?.status === 'dissolving') {
      throw new ConflictException(
        'This organization is being dissolved and cannot accept changes',
      );
    }
  }
}

function toInvitationDto(row: OrganizationInvitation): OrgInvitation {
  return {
    id: row.id,
    organizationId: row.organizationId,
    organizationName: row.organization?.name ?? '',
    role: row.role,
    email: row.user?.email ?? '',
    username: row.user?.username ?? '',
    invitedBy: row.invitedBy
      ? { username: row.invitedBy.username, email: row.invitedBy.email }
      : null,
    createdAt: row.createdAt.toISOString(),
    // Set for every invitation that is listed or shown
    expiresAt: row.expiresAt!.toISOString(),
  };
}
