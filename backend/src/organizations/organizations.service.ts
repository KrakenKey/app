import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  HttpException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Repository } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { Organization } from './entities/organization.entity';
import { OrganizationInvitation } from './entities/organization-invitation.entity';
import { EmailService } from '../notifications/email.service';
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
  OrgInvitation,
  OrgRole,
} from '@krakenkey/shared';

/** How long an invitation can be accepted. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class OrganizationsService {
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
  ) {}

  /**
   * Creates a new organization and sets the creator as owner.
   * A user may only be the owner of one organization at a time.
   * Converts the owner's personal subscription to an org subscription.
   */
  async create(ownerId: string, name: string): Promise<Organization> {
    const plan = await this.billingService.resolveUserTier(ownerId);
    if (!ORG_ELIGIBLE_PLANS.has(plan)) {
      throw new HttpException(
        {
          message: `Organizations require the ${ORG_MIN_PLAN_LABEL} plan or higher. Please upgrade to create an organization.`,
          code: 'plan_limit_exceeded',
          plan,
        },
        402,
      );
    }

    const existing = await this.userRepo.findOne({
      where: { id: ownerId },
      select: { id: true, organizationId: true },
    });
    if (existing?.organizationId) {
      throw new ConflictException(
        'You are already a member of an organization',
      );
    }

    return this.orgRepo.manager.transaction(async (manager) => {
      const org = manager.create(Organization, { name, ownerId });
      const savedOrg = await manager.save(Organization, org);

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
  }

  async findById(orgId: string): Promise<Organization> {
    const org = await this.orgRepo.findOne({
      where: { id: orgId },
      relations: ['members'],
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
   * This only creates a pending invitation (and emails the user): they join
   * when they accept it (acceptInvitation). Joining gives the organization
   * access to the member's verified domains, so it must never happen
   * without the member's consent. Inviting an existing member only changes
   * their role.
   */
  async inviteMember(
    orgId: string,
    actorId: string,
    targetEmail: string,
    role: Exclude<OrgRole, 'owner'> = 'member',
  ): Promise<InviteMemberResponse> {
    await this.assertOrgAdmin(orgId, actorId);

    const target = await this.userRepo.findOne({
      where: { email: targetEmail },
      select: {
        id: true,
        email: true,
        username: true,
        organizationId: true,
        role: true,
      },
    });
    if (!target) {
      throw new NotFoundException(
        `No user found with email ${targetEmail}. They must log in at least once before being invited.`,
      );
    }

    // Re-inviting a member only changes their role
    if (target.organizationId === orgId) {
      if (target.role === 'owner') {
        throw new BadRequestException(
          "Cannot change the owner's role. Transfer ownership first.",
        );
      }
      await this.userRepo.update(target.id, { role });
      return { status: 'role_updated' };
    }
    if (target.organizationId) {
      throw new ConflictException(
        'That user is already a member of another organization',
      );
    }
    await this.assertNoActivePaidPlan(
      target.id,
      (plan) =>
        `This user has an active ${plan} subscription. They must cancel it before joining your organization.`,
    );

    // Refused up front when the organization has no free seat; checked
    // again, under the same lock, when the invitation is accepted.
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
          expiresAt,
        }),
    );

    const invitation = await this.loadInvitation(invitationId);
    this.emailService
      .sendOrgInvitation({
        username: target.username,
        email: target.email,
        organizationName: invitation.organizationName,
        inviterName: invitation.invitedBy?.username ?? 'An administrator',
        role,
        expiresAt,
      })
      .catch(() => undefined); // logged by EmailService; never fails the invite

    return { status: 'invited', invitation };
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

  /** The signed-in user's own pending invitations. */
  async listInvitationsForUser(userId: string): Promise<OrgInvitation[]> {
    const rows = await this.invitationRepo.find({
      where: { userId, expiresAt: MoreThan(new Date()) },
      relations: ['organization', 'user', 'invitedBy'],
      order: { createdAt: 'DESC' },
    });
    return rows.map(toInvitationDto);
  }

  /**
   * Joins the organization an invitation is for. Only the invited user can
   * accept, and only while the invitation is unexpired, they are in no
   * organization, have no active paid plan of their own, and the
   * organization has a free seat (checked under the organization's lock).
   * Their other pending invitations are dropped.
   */
  async acceptInvitation(userId: string, invitationId: string): Promise<void> {
    const invitation = await this.invitationRepo.findOne({
      where: { id: invitationId, userId },
    });
    if (!invitation || invitation.expiresAt.getTime() <= Date.now()) {
      throw new NotFoundException(
        'Invitation not found. It may have expired or been withdrawn.',
      );
    }

    const org = await this.orgRepo.findOne({
      where: { id: invitation.organizationId },
      select: { id: true, ownerId: true, status: true },
    });
    if (!org) {
      throw new NotFoundException(
        'Invitation not found. It may have expired or been withdrawn.',
      );
    }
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
    await this.assertNoActivePaidPlan(
      userId,
      (plan) =>
        `You have an active ${plan} subscription. Cancel it before joining an organization.`,
    );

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
        // Only while the invitation still exists (not withdrawn meanwhile);
        // throwing rolls the join back
        const stillThere = await manager
          .getRepository(OrganizationInvitation)
          .delete({
            id: invitation.id,
            userId,
            expiresAt: MoreThan(new Date()),
          });
        if (!stillThere.affected) {
          throw new NotFoundException(
            'Invitation not found. It may have expired or been withdrawn.',
          );
        }
        await manager.getRepository(OrganizationInvitation).delete({ userId });
      },
    );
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
   * (new role, inviter and expiry). Returns its id.
   */
  private async saveInvitation(
    manager: EntityManager,
    fields: Pick<
      OrganizationInvitation,
      'organizationId' | 'userId' | 'role' | 'invitedById' | 'expiresAt'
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

  /** Refuses a user who pays for a plan of their own and hasn't cancelled it. */
  private async assertNoActivePaidPlan(
    userId: string,
    message: (plan: string) => string,
  ): Promise<void> {
    const sub = await this.billingService.getSubscription(userId);
    if (
      sub &&
      sub.plan !== 'free' &&
      hasPlanEntitlement(sub) &&
      !sub.cancelAtPeriodEnd
    ) {
      throw new ConflictException(message(planLabel(sub.plan)));
    }
  }

  /**
   * Removes a member from the organization (resets their role and organizationId to null).
   * Only owners and admins may remove members. The owner cannot be removed.
   * Anyone else, viewers included, may only remove themselves.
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
        'The organization owner cannot be removed. Transfer ownership first.',
      );
    }

    await this.userRepo.update(targetUserId, {
      organizationId: null,
      role: null,
    });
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

    await this.userRepo.update(targetUserId, { role });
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
    expiresAt: row.expiresAt.toISOString(),
  };
}
