import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { OrganizationsService } from './organizations.service';
import { Organization } from './entities/organization.entity';
import { OrganizationInvitation } from './entities/organization-invitation.entity';
import { EmailService } from '../notifications/email.service';
import { AlertsService } from '../notifications/channels/alerts.service';
import { OrganizationImpactService } from './organization-impact.service';
import { FunnelService } from '../funnel/funnel.service';
import { User } from '../users/entities/user.entity';
import { BillingService } from '../billing/billing.service';
import { PlanLimitsService } from '../billing/limits/plan-limits.service';
import { planLimitExceeded } from '../billing/limits/plan-limit-error';

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

describe('OrganizationsService', () => {
  let service: OrganizationsService;
  let mockOrgRepo: Record<string, any>;
  let mockUserRepo: Record<string, jest.Mock>;
  let mockBillingService: Record<string, jest.Mock>;
  let mockPlanLimits: { addMemberWithinLimit: jest.Mock };
  let mockInvRepo: Record<string, jest.Mock>;
  let mockEmail: { isConfigured: boolean; sendOrgInvitation: jest.Mock };
  let mockFunnel: { carryFirstPaid: jest.Mock };
  let mockImpact: { describe: jest.Mock };

  const ownerId = 'user-owner';
  const orgId = 'org-1';

  beforeEach(async () => {
    const mockManager = {
      create: jest.fn(),
      save: jest.fn(),
      // Inside a transaction: the same users and organizations
      update: jest.fn((entity: unknown, ...args: unknown[]) =>
        entity === User ? mockUserRepo.update(...args) : undefined,
      ),
      findOne: jest.fn((entity: unknown, opts: unknown) =>
        (entity === Organization ? mockOrgRepo : mockUserRepo).findOne(opts),
      ),
      find: jest.fn().mockResolvedValue([]),
    };

    mockOrgRepo = {
      findOne: jest.fn(),
      update: jest.fn(),
      manager: {
        transaction: jest.fn((cb: any) => cb(mockManager)),
      },
      _mockManager: mockManager,
    };

    mockUserRepo = {
      find: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
    };

    mockBillingService = {
      resolveUserTier: jest.fn(),
      convertToOrgSubscription: jest.fn(),
      getSubscription: jest.fn(),
      queueDissolution: jest.fn(),
      assertCanQueueDissolution: jest.fn(),
      expireOpenCheckouts: jest.fn().mockResolvedValue(undefined),
    };

    mockInvRepo = {
      upsert: jest.fn(),
      findOneOrFail: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    mockEmail = {
      isConfigured: true,
      sendOrgInvitation: jest.fn().mockResolvedValue(true),
    };

    mockFunnel = { carryFirstPaid: jest.fn().mockResolvedValue(undefined) };

    // Runs the update through the given manager, like the real one
    mockPlanLimits = {
      addMemberWithinLimit: jest.fn(
        (_org: string, _actor: string, save: (m: unknown) => unknown) =>
          save({
            getRepository: (entity: unknown) =>
              entity === OrganizationInvitation
                ? mockInvRepo
                : entity === Organization
                  ? mockOrgRepo
                  : mockUserRepo,
          }),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrganizationsService,
        { provide: PlanLimitsService, useValue: mockPlanLimits },
        { provide: getRepositoryToken(Organization), useValue: mockOrgRepo },
        { provide: getRepositoryToken(User), useValue: mockUserRepo },
        { provide: BillingService, useValue: mockBillingService },
        {
          provide: getRepositoryToken(OrganizationInvitation),
          useValue: mockInvRepo,
        },
        { provide: EmailService, useValue: mockEmail },
        { provide: FunnelService, useValue: mockFunnel },
        { provide: AlertsService, useValue: { emit: jest.fn() } },
        {
          provide: OrganizationImpactService,
          useValue: (mockImpact = { describe: jest.fn() }),
        },
      ],
    }).compile();

    service = module.get<OrganizationsService>(OrganizationsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('should create an org and set the creator as owner', async () => {
      mockBillingService.resolveUserTier.mockResolvedValue('business');
      mockUserRepo.findOne.mockResolvedValue({
        id: ownerId,
        organizationId: null,
      });
      const savedOrg = { id: orgId, name: 'Acme', ownerId };
      mockOrgRepo._mockManager.create.mockReturnValue(savedOrg);
      mockOrgRepo._mockManager.save.mockResolvedValue(savedOrg);

      const result = await service.create(ownerId, 'Acme');

      expect(result).toEqual(savedOrg);
      expect(mockBillingService.convertToOrgSubscription).toHaveBeenCalledWith(
        ownerId,
        orgId,
        expect.anything(),
      );
    });

    it('should reject if plan is not org-eligible', async () => {
      mockBillingService.resolveUserTier.mockResolvedValue('free');
      mockUserRepo.findOne.mockResolvedValue({
        id: ownerId,
        organizationId: null,
      });

      const err = await service
        .create(ownerId, 'Acme')
        .catch((e: HttpException) => e);
      expect((err as HttpException).getStatus()).toBe(402);
      expect((err as HttpException).getResponse()).toMatchObject({
        code: 'plan_limit_exceeded',
        message:
          'Organizations require the Pro plan or higher. Please upgrade to create an organization.',
      });
    });

    it('gives 409 when another request just created one with the plan', async () => {
      mockBillingService.resolveUserTier.mockResolvedValue('free');
      mockUserRepo.findOne.mockResolvedValue({
        id: ownerId,
        organizationId: orgId,
      });

      await expect(service.create(ownerId, 'Acme')).rejects.toThrow(
        ConflictException,
      );
    });

    it('lets a Pro account create an organization', async () => {
      mockBillingService.resolveUserTier.mockResolvedValue('pro');
      mockUserRepo.findOne.mockResolvedValue({
        id: ownerId,
        organizationId: null,
      });
      const savedOrg = { id: orgId, name: 'Acme', ownerId };
      mockOrgRepo._mockManager.create.mockReturnValue(savedOrg);
      mockOrgRepo._mockManager.save.mockResolvedValue(savedOrg);

      await expect(service.create(ownerId, 'Acme')).resolves.toEqual(savedOrg);
    });

    it('should reject if user already belongs to an org', async () => {
      mockBillingService.resolveUserTier.mockResolvedValue('business');
      mockUserRepo.findOne.mockResolvedValue({
        id: ownerId,
        organizationId: 'other-org',
      });

      await expect(service.create(ownerId, 'Acme')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('findById', () => {
    it('should return org with members', async () => {
      const org = { id: orgId, name: 'Acme', members: [] };
      mockOrgRepo.findOne.mockResolvedValue(org);

      const result = await service.findById(orgId);

      expect(result).toEqual(org);
    });

    it('should throw NotFoundException if not found', async () => {
      mockOrgRepo.findOne.mockResolvedValue(null);

      await expect(service.findById(orgId)).rejects.toThrow(NotFoundException);
    });
  });

  describe('findForMember', () => {
    it('returns the org to a member', async () => {
      const org = { id: orgId, name: 'Acme', members: [] };
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-1',
        organizationId: orgId,
      });
      mockOrgRepo.findOne.mockResolvedValue(org);

      await expect(service.findForMember(orgId, 'user-1')).resolves.toEqual(
        org,
      );
    });

    it('404s for a user in another org without loading the org', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-2',
        organizationId: 'org-other',
      });

      await expect(service.findForMember(orgId, 'user-2')).rejects.toThrow(
        NotFoundException,
      );
      expect(mockOrgRepo.findOne).not.toHaveBeenCalled();
    });

    it('404s for a solo user with no org', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'user-3',
        organizationId: null,
      });

      await expect(service.findForMember(orgId, 'user-3')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('inviteMember', () => {
    const expiresAt = new Date(Date.now() + 7 * 86_400_000);
    const savedInvitation = {
      id: 'inv-1',
      organizationId: orgId,
      userId: 'target',
      role: 'member',
      createdAt: new Date(),
      expiresAt,
      organization: { name: 'Acme' },
      user: { email: 'target@example.com', username: 'target' },
      invitedBy: { username: 'owner', email: 'owner@example.com' },
    };

    beforeEach(() => {
      // assertOrgAdmin passes
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockOrgRepo.findOne.mockResolvedValue({ id: orgId, status: 'active' });
      mockInvRepo.findOneOrFail.mockResolvedValue(savedInvitation);
    });

    it('creates a pending invitation and does not add the user', async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        {
          id: 'target',
          email: 'target@example.com',
          username: 'target',
          organizationId: null,
          role: null,
        },
      ]);
      mockBillingService.getSubscription.mockResolvedValue(null);

      const result = await service.inviteMember(
        orgId,
        ownerId,
        'target@example.com',
        'member',
      );

      expect(mockUserRepo.update).not.toHaveBeenCalled();
      expect(mockInvRepo.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: orgId,
          userId: 'target',
          role: 'member',
          invitedById: ownerId,
          expiresAt: expect.any(Date),
        }),
        { conflictPaths: ['organizationId', 'userId'] },
      );
      expect(result).toMatchObject({
        status: 'invited',
        invitation: {
          id: 'inv-1',
          organizationName: 'Acme',
          email: 'target@example.com',
          role: 'member',
        },
      });
      expect(mockEmail.sendOrgInvitation).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'target@example.com',
          organizationName: 'Acme',
          role: 'member',
        }),
      );
    });

    describe('the emailed link', () => {
      const target = {
        id: 'target',
        email: 'target@example.com',
        username: 'target',
        organizationId: null,
      };
      const tokenOf = (call: number): string =>
        mockEmail.sendOrgInvitation.mock.calls[call][0].token;
      const invite = () =>
        service.inviteMember(orgId, ownerId, 'target@example.com');

      beforeEach(() => {
        mockUserRepo.findOne.mockReset().mockResolvedValue({
          id: ownerId,
          organizationId: orgId,
          role: 'owner',
        });
        mockUserRepo.find.mockResolvedValue([target]);
        mockBillingService.getSubscription.mockResolvedValue(null);
      });

      it('emails a 32-byte token, stores only its hash, and never returns it', async () => {
        const result = await invite();

        const token = tokenOf(0);
        expect(Buffer.from(token, 'base64url')).toHaveLength(32);
        const [stored] = mockInvRepo.upsert.mock.calls[0];
        expect(stored.tokenHash).toBe(sha256(token));
        expect(JSON.stringify(stored)).not.toContain(token);
        expect(JSON.stringify(result)).not.toContain(token);
        expect(JSON.stringify(result)).not.toContain(stored.tokenHash);
      });

      it('writes an expiry in the past for the previous release', async () => {
        await invite();
        const [stored] = mockInvRepo.upsert.mock.calls[0];
        expect(stored.legacyExpiresAt.getTime()).toBe(0);
        expect(stored.expiresAt.getTime()).toBeGreaterThan(Date.now());
      });

      it('replaces the token when inviting again', async () => {
        await invite();
        await invite();
        expect(tokenOf(1)).not.toBe(tokenOf(0));
        expect(mockInvRepo.upsert.mock.calls[1][0].tokenHash).toBe(
          sha256(tokenOf(1)),
        );
      });

      it('tells the inviter and removes the invitation when the email fails', async () => {
        mockEmail.sendOrgInvitation.mockResolvedValue(false);

        await expect(invite()).rejects.toThrow(ServiceUnavailableException);
        // by hash, so an invitation sent again meanwhile stays
        expect(mockInvRepo.delete).toHaveBeenCalledWith({
          id: 'inv-1',
          tokenHash: sha256(tokenOf(0)),
        });
      });

      it('still tells the inviter when removing the invitation fails too', async () => {
        mockEmail.sendOrgInvitation.mockResolvedValue(false);
        mockInvRepo.delete.mockRejectedValue(new Error('db down'));
        await expect(invite()).rejects.toThrow(ServiceUnavailableException);
      });

      it('invites nobody when email is not set up', async () => {
        mockEmail.isConfigured = false;
        await expect(invite()).rejects.toThrow(ServiceUnavailableException);
        expect(mockInvRepo.upsert).not.toHaveBeenCalled();
      });
    });

    it('matches the email address without regard to letter case', async () => {
      mockUserRepo.find.mockResolvedValueOnce([]);
      await service
        .inviteMember(orgId, ownerId, 'Target@Example.com')
        .catch(() => undefined);

      const { where, take } = mockUserRepo.find.mock.calls[0][0];
      expect(where.email.getSql('"email"')).toBe(
        'LOWER("email") = LOWER(:inviteeEmail)',
      );
      expect(where.email.objectLiteralParameters).toEqual({
        inviteeEmail: 'Target@Example.com',
      });
      expect(take).toBe(2);
    });

    it('refuses when several accounts match', async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        { id: 'a', email: 'target@example.com', organizationId: null },
        { id: 'b', email: 'Target@example.com', organizationId: null },
      ]);
      await expect(
        service.inviteMember(orgId, ownerId, 'target@example.com'),
      ).rejects.toThrow(ConflictException);
      expect(mockInvRepo.upsert).not.toHaveBeenCalled();
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });

    it('checks for a free seat before inviting', async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        {
          id: 'target',
          organizationId: null,
          role: null,
        },
      ]);
      mockBillingService.getSubscription.mockResolvedValue(null);
      mockPlanLimits.addMemberWithinLimit.mockRejectedValue(
        planLimitExceeded('orgMembers', 'pro', 3),
      );

      const err = await service
        .inviteMember(orgId, ownerId, 'target@example.com', 'member')
        .catch((e: HttpException) => e);

      expect(mockPlanLimits.addMemberWithinLimit).toHaveBeenCalledWith(
        orgId,
        ownerId,
        expect.any(Function),
      );
      expect((err as HttpException).getStatus()).toBe(402);
      expect((err as HttpException).getResponse()).toMatchObject({
        code: 'plan_limit_exceeded',
        limit: 3,
        current: 3,
        plan: 'pro',
        upgradeTo: 'business',
        message:
          'Organization member limit reached: the Pro plan includes 3. Upgrade to Business to remove the limit.',
      });
      expect(mockInvRepo.upsert).not.toHaveBeenCalled();
      expect(mockEmail.sendOrgInvitation).not.toHaveBeenCalled();
    });

    it('lets a member already in the organization change role without a seat check', async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        {
          id: 'target',
          organizationId: orgId,
          role: 'member',
        },
      ]);

      const result = await service.inviteMember(
        orgId,
        ownerId,
        'target@example.com',
        'admin',
      );

      expect(result).toEqual({ status: 'role_updated' });
      expect(mockPlanLimits.addMemberWithinLimit).not.toHaveBeenCalled();
      expect(mockUserRepo.update).toHaveBeenCalledWith('target', {
        role: 'admin',
      });
    });

    it("refuses to change the owner's role through an invite", async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        {
          id: ownerId,
          organizationId: orgId,
          role: 'owner',
        },
      ]);

      await expect(
        service.inviteMember(orgId, ownerId, 'owner@example.com', 'member'),
      ).rejects.toThrow(BadRequestException);
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });

    it('should throw if target user not found', async () => {
      mockUserRepo.find.mockResolvedValueOnce([]);

      await expect(
        service.inviteMember(orgId, ownerId, 'nobody@example.com', 'member'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw if target is in another org', async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        {
          id: 'target',
          organizationId: 'other-org',
          role: 'member',
        },
      ]);

      await expect(
        service.inviteMember(orgId, ownerId, 'taken@example.com', 'member'),
      ).rejects.toThrow(ConflictException);
    });

    it('should throw if target has active paid subscription', async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        {
          id: 'target',
          organizationId: null,
          role: null,
        },
      ]);
      mockBillingService.getSubscription.mockResolvedValue({
        plan: 'pro',
        status: 'active',
        cancelAtPeriodEnd: false,
      });

      await expect(
        service.inviteMember(orgId, ownerId, 'paid@example.com', 'member'),
      ).rejects.toThrow(ConflictException);
    });

    it('gives the same answer for another organization and a paid plan', async () => {
      mockUserRepo.findOne.mockReset().mockResolvedValue({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      const refusal = (organizationId: string | null, plan: string) => {
        mockUserRepo.find.mockResolvedValueOnce([
          { id: 'target', organizationId, role: null },
        ]);
        mockBillingService.getSubscription.mockResolvedValue({
          plan,
          status: 'active',
          cancelAtPeriodEnd: false,
        });
        return service
          .inviteMember(orgId, ownerId, 'someone@example.com', 'member')
          .catch((err: ConflictException) => err.getResponse());
      };

      const answers = [
        await refusal('other-org', 'free'),
        await refusal(null, 'pro'),
        await refusal(null, 'business'),
      ];

      expect(answers[0]).toMatchObject({ statusCode: 409 });
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
    });

    it('should throw if target is past_due within the grace period', async () => {
      mockUserRepo.find.mockResolvedValueOnce([
        {
          id: 'target',
          organizationId: null,
          role: null,
        },
      ]);
      mockBillingService.getSubscription.mockResolvedValue({
        plan: 'pro',
        status: 'past_due',
        pastDueSince: new Date(),
        cancelAtPeriodEnd: false,
      });

      await expect(
        service.inviteMember(orgId, ownerId, 'paid@example.com', 'member'),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('acceptInvitation', () => {
    const invitee = 'user-invitee';
    const token = 'emailed-token';
    const pending = () => ({
      id: 'inv-1',
      organizationId: orgId,
      userId: invitee,
      role: 'admin',
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    beforeEach(() => {
      mockOrgRepo.findOne.mockResolvedValue({
        id: orgId,
        ownerId,
        status: 'active',
      });
      mockUserRepo.findOne.mockResolvedValue({
        id: invitee,
        organizationId: null,
      });
      mockBillingService.getSubscription.mockResolvedValue(null);
      mockUserRepo.update.mockResolvedValue({ affected: 1 });
    });

    it('joins the organization with the invited role, under the seat limit of the owner', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());

      await service.acceptInvitation(invitee, token);

      expect(mockInvRepo.findOne).toHaveBeenCalledWith({
        where: {
          tokenHash: sha256(token),
          userId: invitee,
          expiresAt: expect.anything(),
        },
      });
      expect(mockPlanLimits.addMemberWithinLimit).toHaveBeenCalledWith(
        orgId,
        ownerId,
        expect.any(Function),
      );
      expect(mockUserRepo.update).toHaveBeenCalledWith(
        { id: invitee, organizationId: expect.anything() },
        { organizationId: orgId, role: 'admin' },
      );
      // the accepted invitation, then all others of the user
      expect(mockInvRepo.delete).toHaveBeenCalledWith({
        id: 'inv-1',
        userId: invitee,
        tokenHash: sha256(token),
        expiresAt: expect.anything(),
      });
      expect(mockInvRepo.delete).toHaveBeenCalledWith({ userId: invitee });
    });

    it("closes the user's open checkouts once they have joined", async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      const join = mockPlanLimits.addMemberWithinLimit.getMockImplementation()!;
      mockPlanLimits.addMemberWithinLimit.mockImplementation(
        async (...args: unknown[]) => {
          await join(...args);
          expect(mockBillingService.expireOpenCheckouts).not.toHaveBeenCalled();
        },
      );

      await service.acceptInvitation(invitee, token);

      expect(mockBillingService.expireOpenCheckouts.mock.calls).toEqual([
        [invitee],
      ]);
    });

    it('closes no checkouts when joining fails', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockUserRepo.update.mockResolvedValue({ affected: 0 });
      await expect(service.acceptInvitation(invitee, token)).rejects.toThrow(
        ConflictException,
      );
      expect(mockBillingService.expireOpenCheckouts).not.toHaveBeenCalled();
    });

    it('404s for an unknown or expired token, or another user', async () => {
      mockInvRepo.findOne.mockResolvedValue(null);

      await expect(service.acceptInvitation('intruder', token)).rejects.toThrow(
        NotFoundException,
      );
      expect(mockInvRepo.findOne.mock.calls[0][0].where).toMatchObject({
        userId: 'intruder',
        expiresAt: { type: 'moreThan' },
      });
      expect(mockPlanLimits.addMemberWithinLimit).not.toHaveBeenCalled();
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });

    it('does not take an invitation id for a token', async () => {
      mockInvRepo.findOne.mockResolvedValue(null);
      await expect(service.acceptInvitation(invitee, 'inv-1')).rejects.toThrow(
        NotFoundException,
      );
      const { where } = mockInvRepo.findOne.mock.calls[0][0];
      expect(where).not.toHaveProperty('id');
      expect(where.tokenHash).toBe(sha256('inv-1'));
    });

    it('refuses while the organization is being dissolved', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockOrgRepo.findOne.mockResolvedValue({
        id: orgId,
        ownerId,
        status: 'dissolving',
      });

      await expect(service.acceptInvitation(invitee, token)).rejects.toThrow(
        ConflictException,
      );
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });

    it('refuses when a dissolution starts before the join commits', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockOrgRepo.findOne
        .mockResolvedValueOnce({ id: orgId, ownerId, status: 'active' })
        .mockResolvedValueOnce({ id: orgId, status: 'dissolving' });

      await expect(service.acceptInvitation(invitee, token)).rejects.toThrow(
        ConflictException,
      );
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });

    it('refuses a user who already belongs to an organization', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockUserRepo.findOne.mockResolvedValue({
        id: invitee,
        organizationId: 'other-org',
      });

      await expect(service.acceptInvitation(invitee, token)).rejects.toThrow(
        ConflictException,
      );
      expect(mockPlanLimits.addMemberWithinLimit).not.toHaveBeenCalled();
    });

    it('refuses a user with an active paid plan of their own', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockBillingService.getSubscription.mockResolvedValue({
        plan: 'pro',
        status: 'active',
        cancelAtPeriodEnd: false,
      });

      await expect(service.acceptInvitation(invitee, token)).rejects.toThrow(
        ConflictException,
      );
      expect(mockPlanLimits.addMemberWithinLimit).not.toHaveBeenCalled();
    });

    it('refuses when the invitation was withdrawn meanwhile', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockInvRepo.delete.mockResolvedValueOnce({ affected: 0 });

      // the join ran first in the transaction and is rolled back by the throw
      await expect(service.acceptInvitation(invitee, token)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('refuses when the user joined another organization meanwhile', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockUserRepo.update.mockResolvedValue({ affected: 0 });

      await expect(service.acceptInvitation(invitee, token)).rejects.toThrow(
        ConflictException,
      );
      expect(mockInvRepo.delete).not.toHaveBeenCalled();
    });

    it('refuses when the organization has no free seat', async () => {
      mockInvRepo.findOne.mockResolvedValue(pending());
      mockPlanLimits.addMemberWithinLimit.mockRejectedValue(
        planLimitExceeded('orgMembers', 'pro', 3),
      );

      const err = await service
        .acceptInvitation(invitee, token)
        .catch((e: HttpException) => e);
      expect((err as HttpException).getStatus()).toBe(402);
      expect(mockUserRepo.update).not.toHaveBeenCalled();
    });
  });

  describe("the invited user's view", () => {
    const row = {
      id: 'inv-1',
      organizationId: orgId,
      role: 'admin',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 1000),
      organization: { name: 'Acme' },
      user: { email: 't@example.com', username: 't' },
      invitedBy: { username: 'owner', email: 'owner@example.com' },
    };

    it('lists only the id and expiry without the emailed token', async () => {
      mockInvRepo.find.mockResolvedValue([row]);

      await expect(
        service.listInvitationsForUser('user-invitee'),
      ).resolves.toEqual([
        { id: 'inv-1', expiresAt: row.expiresAt.toISOString() },
      ]);
      const query = mockInvRepo.find.mock.calls[0][0];
      expect(query.where).toEqual({
        userId: 'user-invitee',
        expiresAt: expect.anything(),
      });
      expect(query.relations).toBeUndefined();
    });

    it('shows the invitation for its token', async () => {
      mockInvRepo.findOne.mockResolvedValue({ id: 'inv-1' });
      mockInvRepo.findOneOrFail.mockResolvedValue(row);

      await expect(
        service.viewInvitation('user-invitee', 'emailed-token'),
      ).resolves.toMatchObject({
        id: 'inv-1',
        organizationName: 'Acme',
        role: 'admin',
      });
      expect(mockInvRepo.findOne.mock.calls[0][0].where).toMatchObject({
        tokenHash: sha256('emailed-token'),
        userId: 'user-invitee',
      });
    });

    it('shows nothing for a token that is not theirs', async () => {
      mockInvRepo.findOne.mockResolvedValue(null);
      await expect(
        service.viewInvitation('intruder', 'emailed-token'),
      ).rejects.toThrow(NotFoundException);
      expect(mockInvRepo.findOneOrFail).not.toHaveBeenCalled();
    });
  });

  describe('declineInvitation', () => {
    it("deletes only the caller's invitation", async () => {
      await service.declineInvitation('user-invitee', 'inv-1');
      expect(mockInvRepo.delete).toHaveBeenCalledWith({
        id: 'inv-1',
        userId: 'user-invitee',
      });
    });

    it('404s when there is nothing to decline', async () => {
      mockInvRepo.delete.mockResolvedValue({ affected: 0 });
      await expect(
        service.declineInvitation('user-invitee', 'inv-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('invitations of an organization', () => {
    beforeEach(() => {
      mockOrgRepo.findOne.mockResolvedValue({ id: orgId, status: 'active' });
    });

    it('lists pending invitations for an admin', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockInvRepo.find.mockResolvedValue([
        {
          id: 'inv-1',
          organizationId: orgId,
          role: 'member',
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 1000),
          organization: { name: 'Acme' },
          user: { email: 't@example.com', username: 't' },
          invitedBy: null,
        },
      ]);

      const list = await service.listOrgInvitations(orgId, ownerId);

      expect(list).toEqual([
        expect.objectContaining({
          id: 'inv-1',
          organizationName: 'Acme',
          email: 't@example.com',
          invitedBy: null,
        }),
      ]);
      expect(mockInvRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId, expiresAt: expect.anything() },
        }),
      );
    });

    it('refuses a plain member', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'member-1',
        organizationId: orgId,
        role: 'member',
      });

      await expect(
        service.listOrgInvitations(orgId, 'member-1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('revokes only within the organization', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });

      await service.revokeInvitation(orgId, ownerId, 'inv-1');

      expect(mockInvRepo.delete).toHaveBeenCalledWith({
        id: 'inv-1',
        organizationId: orgId,
      });
    });

    it('404s when revoking an unknown invitation', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockInvRepo.delete.mockResolvedValue({ affected: 0 });

      await expect(
        service.revokeInvitation(orgId, ownerId, 'inv-x'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('removeMember', () => {
    beforeEach(() => {
      // assertOrgAdmin passes
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockOrgRepo.findOne.mockResolvedValue({ id: orgId, status: 'active' });
    });

    it('should remove a member', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'target',
        organizationId: orgId,
        role: 'member',
      });

      await service.removeMember(orgId, ownerId, 'target');

      expect(mockUserRepo.update).toHaveBeenCalledWith('target', {
        organizationId: null,
        role: null,
      });
    });

    it('should throw if target not in org', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'target',
        organizationId: 'other',
        role: 'member',
      });

      await expect(
        service.removeMember(orgId, ownerId, 'target'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw if trying to remove the owner', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'the-owner',
        organizationId: orgId,
        role: 'owner',
      });

      await expect(
        service.removeMember(orgId, ownerId, 'the-owner'),
      ).rejects.toThrow(BadRequestException);
    });

    it.each(['member', 'viewer'])(
      'should refuse a %s removing someone else',
      async (role) => {
        mockUserRepo.findOne.mockReset();
        mockUserRepo.findOne.mockResolvedValueOnce({
          id: 'actor',
          organizationId: orgId,
          role,
        });

        await expect(
          service.removeMember(orgId, 'actor', 'target'),
        ).rejects.toThrow(ForbiddenException);
        expect(mockUserRepo.update).not.toHaveBeenCalled();
      },
    );

    it('should allow self-removal without admin check', async () => {
      // Reset mock to track calls fresh
      mockUserRepo.findOne.mockReset();
      // For self-removal, assertOrgAdmin is skipped, so first call is the target lookup
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'self-user',
        organizationId: orgId,
        role: 'member',
      });

      await service.removeMember(orgId, 'self-user', 'self-user');

      expect(mockUserRepo.update).toHaveBeenCalledWith('self-user', {
        organizationId: null,
        role: null,
      });
    });
  });

  describe('changeImpact', () => {
    const as = (id: string, role: string, organizationId = orgId) => {
      mockUserRepo.findOne.mockResolvedValue({ id, organizationId, role });
      mockOrgRepo.findOne.mockResolvedValue({ id: orgId, status: 'active' });
      mockImpact.describe.mockResolvedValue('impact');
    };

    it('lets a member ask about leaving, but not about someone else', async () => {
      as('viewer', 'viewer');
      await expect(
        service.changeImpact(orgId, 'viewer', 'member_leaves', 'viewer'),
      ).resolves.toBe('impact');
      await expect(
        service.changeImpact(orgId, 'viewer', 'member_leaves', 'other'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('lets an admin ask about a member, and only the owner about deleting', async () => {
      as('admin', 'admin');
      await expect(
        service.changeImpact(orgId, 'admin', 'member_leaves', 'other'),
      ).resolves.toBe('impact');
      await expect(
        service.changeImpact(orgId, 'admin', 'organization_deleted'),
      ).rejects.toThrow(ForbiddenException);
      as(ownerId, 'owner');
      await expect(
        service.changeImpact(orgId, ownerId, 'organization_deleted'),
      ).resolves.toBe('impact');
    });

    it('answers 404 to anyone outside the organization', async () => {
      as('stranger', 'owner', 'other-org');
      await expect(
        service.changeImpact(orgId, 'stranger', 'organization_deleted'),
      ).rejects.toThrow(NotFoundException);
      expect(mockImpact.describe).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('should update org name', async () => {
      // assertOrgAdmin
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockOrgRepo.findOne
        .mockResolvedValueOnce({ id: orgId, status: 'active' }) // assertOrgAdmin
        .mockResolvedValueOnce({ id: orgId, name: 'NewName', members: [] }); // findById

      const result = await service.update(orgId, ownerId, 'NewName');

      expect(mockOrgRepo.update).toHaveBeenCalledWith(orgId, {
        name: 'NewName',
      });
      expect(result).toEqual({ id: orgId, name: 'NewName', members: [] });
    });
  });

  describe('delete', () => {
    it('should queue dissolution when called by owner', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });

      await service.delete(orgId, ownerId);

      expect(mockBillingService.queueDissolution).toHaveBeenCalledWith(orgId);
    });

    it('changes nothing while the dissolution cannot be queued', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockBillingService.assertCanQueueDissolution.mockRejectedValueOnce(
        new Error('redis down'),
      );

      await expect(service.delete(orgId, ownerId)).rejects.toThrow(
        'redis down',
      );
      expect(mockBillingService.queueDissolution).not.toHaveBeenCalled();
    });

    it('should throw if caller is not the owner', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'admin-user',
        organizationId: orgId,
        role: 'admin',
      });

      await expect(service.delete(orgId, 'admin-user')).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('transferOwnership', () => {
    it('should transfer ownership to another member', async () => {
      mockUserRepo.findOne
        .mockResolvedValueOnce({
          id: ownerId,
          organizationId: orgId,
          role: 'owner',
        })
        .mockResolvedValueOnce({
          id: 'new-owner',
          organizationId: orgId,
          role: 'admin',
        });

      await service.transferOwnership(orgId, ownerId, 'new-owner@example.com');

      expect(mockOrgRepo.update).toHaveBeenCalledWith(orgId, {
        ownerId: 'new-owner',
      });
      expect(mockUserRepo.update).toHaveBeenCalledWith('new-owner', {
        role: 'owner',
      });
      expect(mockUserRepo.update).toHaveBeenCalledWith(ownerId, {
        role: 'admin',
      });
      // The subscription isn't new for the new owner. Carried over before
      // the roles change, so the first-payment sweep can't get in between.
      expect(mockFunnel.carryFirstPaid).toHaveBeenCalledWith(
        ownerId,
        'new-owner',
      );
      expect(
        mockFunnel.carryFirstPaid.mock.invocationCallOrder[0],
      ).toBeLessThan(mockUserRepo.update.mock.invocationCallOrder[0]);
    });

    it('should throw if actor is not the owner', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'admin',
        organizationId: orgId,
        role: 'admin',
      });

      await expect(
        service.transferOwnership(orgId, 'admin', 'other@example.com'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw if target not in org', async () => {
      mockUserRepo.findOne
        .mockResolvedValueOnce({
          id: ownerId,
          organizationId: orgId,
          role: 'owner',
        })
        .mockResolvedValueOnce(null);

      await expect(
        service.transferOwnership(orgId, ownerId, 'nobody@example.com'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw if transferring to self', async () => {
      mockUserRepo.findOne
        .mockResolvedValueOnce({
          id: ownerId,
          organizationId: orgId,
          role: 'owner',
        })
        .mockResolvedValueOnce({
          id: ownerId,
          organizationId: orgId,
          role: 'owner',
        });

      await expect(
        service.transferOwnership(orgId, ownerId, 'self@example.com'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('updateMemberRole', () => {
    beforeEach(() => {
      // assertOrgAdmin
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockOrgRepo.findOne.mockResolvedValue({ id: orgId, status: 'active' });
    });

    it('should update a member role', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'target',
        organizationId: orgId,
        role: 'member',
      });

      await service.updateMemberRole(orgId, ownerId, 'target', 'admin');

      expect(mockUserRepo.update).toHaveBeenCalledWith('target', {
        role: 'admin',
      });
    });

    it('should throw if target not in org', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.updateMemberRole(orgId, ownerId, 'nobody', 'admin'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw if trying to change owner role', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'the-owner',
        organizationId: orgId,
        role: 'owner',
      });

      await expect(
        service.updateMemberRole(orgId, ownerId, 'the-owner', 'admin'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('assertOrgAdmin (via inviteMember)', () => {
    it('should throw ForbiddenException if actor is not admin/owner', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'viewer',
        organizationId: orgId,
        role: 'viewer',
      });

      await expect(
        service.inviteMember(orgId, 'viewer', 'someone@example.com', 'member'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw ConflictException if org is dissolving', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: ownerId,
        organizationId: orgId,
        role: 'owner',
      });
      mockOrgRepo.findOne.mockResolvedValue({
        id: orgId,
        status: 'dissolving',
      });

      await expect(
        service.inviteMember(orgId, ownerId, 'someone@example.com', 'member'),
      ).rejects.toThrow(ConflictException);
    });
  });
});
