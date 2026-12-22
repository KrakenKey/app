import { Test, TestingModule } from '@nestjs/testing';
import { OrganizationsController } from './organizations.controller';
import { OrganizationsService } from './organizations.service';
import { RoleGuard } from '../auth/guards/role.guard';

describe('OrganizationsController', () => {
  let controller: OrganizationsController;
  let mockOrgsService: Record<string, jest.Mock>;

  const userId = 'user-owner';
  const orgId = 'org-1';
  const mockReq = { user: { userId } } as any;

  beforeEach(async () => {
    mockOrgsService = {
      create: jest.fn(),
      findById: jest.fn(),
      findForMember: jest.fn(),
      inviteMember: jest.fn(),
      removeMember: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      transferOwnership: jest.fn(),
      updateMemberRole: jest.fn(),
      listInvitationsForUser: jest.fn(),
      acceptInvitation: jest.fn(),
      declineInvitation: jest.fn(),
      listOrgInvitations: jest.fn(),
      revokeInvitation: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrganizationsController],
      providers: [{ provide: OrganizationsService, useValue: mockOrgsService }],
    })
      .overrideGuard(RoleGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<OrganizationsController>(OrganizationsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('create', () => {
    it('should create an organization', async () => {
      const org = { id: orgId, name: 'Acme', ownerId: userId };
      mockOrgsService.create.mockResolvedValue(org);

      const result = await controller.create(mockReq, { name: 'Acme' });

      expect(mockOrgsService.create).toHaveBeenCalledWith(userId, 'Acme');
      expect(result).toEqual(org);
    });
  });

  describe('findOne', () => {
    it('should return organization details', async () => {
      const org = { id: orgId, name: 'Acme', members: [] };
      mockOrgsService.findForMember.mockResolvedValue(org);

      const result = await controller.findOne(orgId, mockReq);

      expect(mockOrgsService.findForMember).toHaveBeenCalledWith(orgId, userId);
      expect(result).toEqual(org);
    });
  });

  describe('inviteMember', () => {
    it('should invite a member', async () => {
      mockOrgsService.inviteMember.mockResolvedValue(undefined);

      await controller.inviteMember(orgId, mockReq, {
        email: 'new@example.com',
        role: 'member',
      });

      expect(mockOrgsService.inviteMember).toHaveBeenCalledWith(
        orgId,
        userId,
        'new@example.com',
        'member',
      );
    });
  });

  describe('invitations', () => {
    it("lists the caller's own invitations", async () => {
      mockOrgsService.listInvitationsForUser.mockResolvedValue([]);
      await expect(controller.myInvitations(mockReq)).resolves.toEqual([]);
      expect(mockOrgsService.listInvitationsForUser).toHaveBeenCalledWith(
        userId,
      );
    });

    it('accepts and declines as the caller', async () => {
      await controller.acceptInvitation({ token: 'tok' }, mockReq);
      await controller.declineInvitation('inv-2', mockReq);
      expect(mockOrgsService.acceptInvitation).toHaveBeenCalledWith(
        userId,
        'tok',
      );
      expect(mockOrgsService.declineInvitation).toHaveBeenCalledWith(
        userId,
        'inv-2',
      );
    });

    it('lists and revokes for the organization', async () => {
      await controller.orgInvitations(orgId, mockReq);
      await controller.revokeInvitation(orgId, 'inv-1', mockReq);
      expect(mockOrgsService.listOrgInvitations).toHaveBeenCalledWith(
        orgId,
        userId,
      );
      expect(mockOrgsService.revokeInvitation).toHaveBeenCalledWith(
        orgId,
        userId,
        'inv-1',
      );
    });

    it("declares GET invitations before GET :id, so it isn't read as an org id", () => {
      const methods = Object.getOwnPropertyNames(
        OrganizationsController.prototype,
      );
      expect(methods.indexOf('myInvitations')).toBeGreaterThan(-1);
      expect(methods.indexOf('myInvitations')).toBeLessThan(
        methods.indexOf('findOne'),
      );
    });
  });

  describe('removeMember', () => {
    it('should remove a member', async () => {
      mockOrgsService.removeMember.mockResolvedValue(undefined);

      await controller.removeMember(orgId, 'user-target', mockReq);

      expect(mockOrgsService.removeMember).toHaveBeenCalledWith(
        orgId,
        userId,
        'user-target',
      );
    });
  });

  describe('update', () => {
    it('should update the organization name', async () => {
      const updated = { id: orgId, name: 'NewName' };
      mockOrgsService.update.mockResolvedValue(updated);

      const result = await controller.update(orgId, mockReq, {
        name: 'NewName',
      });

      expect(mockOrgsService.update).toHaveBeenCalledWith(
        orgId,
        userId,
        'NewName',
      );
      expect(result).toEqual(updated);
    });
  });

  describe('deleteOrg', () => {
    it('should delete the organization', async () => {
      mockOrgsService.delete.mockResolvedValue(undefined);

      await controller.deleteOrg(orgId, mockReq);

      expect(mockOrgsService.delete).toHaveBeenCalledWith(orgId, userId);
    });
  });

  describe('transferOwnership', () => {
    it('should transfer ownership', async () => {
      mockOrgsService.transferOwnership.mockResolvedValue(undefined);

      await controller.transferOwnership(orgId, mockReq, {
        email: 'new-owner@example.com',
      });

      expect(mockOrgsService.transferOwnership).toHaveBeenCalledWith(
        orgId,
        userId,
        'new-owner@example.com',
      );
    });
  });

  describe('updateMemberRole', () => {
    it('should update a member role', async () => {
      mockOrgsService.updateMemberRole.mockResolvedValue(undefined);

      await controller.updateMemberRole(orgId, 'user-target', mockReq, {
        role: 'admin',
      });

      expect(mockOrgsService.updateMemberRole).toHaveBeenCalledWith(
        orgId,
        userId,
        'user-target',
        'admin',
      );
    });
  });
});
