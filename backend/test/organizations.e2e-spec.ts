import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { OrgRole } from '@krakenkey/shared';
import request from 'supertest';
import { BillingService } from '../src/billing/billing.service';
import { PlanLimitsService } from '../src/billing/limits/plan-limits.service';
import { FunnelService } from '../src/funnel/funnel.service';
import { AlertsService } from '../src/notifications/channels/alerts.service';
import { EmailService } from '../src/notifications/email.service';
import { OrganizationInvitation } from '../src/organizations/entities/organization-invitation.entity';
import { Organization } from '../src/organizations/entities/organization.entity';
import { OrganizationImpactService } from '../src/organizations/organization-impact.service';
import { OrganizationsController } from '../src/organizations/organizations.controller';
import { OrganizationsService } from '../src/organizations/organizations.service';
import { User } from '../src/users/entities/user.entity';
import { createTestApp } from './helpers/create-test-app';

interface Member {
  id: string;
  organizationId: string | null;
  role: OrgRole | null;
}

// Real RoleGuard and OrganizationsService over an in-memory user table, so
// both checks on a removal (the route's roles, then who removes whom) apply.
describe('Removing organization members (e2e)', () => {
  let app: INestApplication;
  let users: Map<string, Member>;
  const caller = { userId: '' };

  const userRepo = {
    findOne: ({ where }: { where: { id: string } }) =>
      Promise.resolve(users.get(where.id) ?? null),
    update: (id: string, patch: Partial<Member>) => {
      Object.assign(users.get(id)!, patch);
      return Promise.resolve();
    },
  };

  beforeAll(async () => {
    ({ app } = await createTestApp({
      controllers: [OrganizationsController],
      mockUser: caller,
      providers: [
        OrganizationsService,
        { provide: DataSource, useValue: { getRepository: () => userRepo } },
        { provide: getRepositoryToken(User), useValue: userRepo },
        {
          provide: getRepositoryToken(Organization),
          useValue: {
            findOne: () => Promise.resolve({ id: 'org-1', status: 'active' }),
            // removeMember runs in a transaction; the member has no domains
            manager: {
              transaction: (fn: (m: unknown) => unknown) =>
                fn({
                  findOne: (
                    entity: unknown,
                    options: { where: { id: string } },
                  ) =>
                    entity === User
                      ? userRepo.findOne(options)
                      : { name: 'Org' },
                  update: (_: unknown, id: string, patch: Partial<Member>) =>
                    userRepo.update(id, patch),
                  find: () => [],
                }),
            },
          },
        },
        { provide: getRepositoryToken(OrganizationInvitation), useValue: {} },
        { provide: BillingService, useValue: {} },
        { provide: PlanLimitsService, useValue: {} },
        { provide: EmailService, useValue: {} },
        { provide: AlertsService, useValue: {} },
        { provide: OrganizationImpactService, useValue: {} },
        { provide: FunnelService, useValue: {} },
      ],
    }));
  });

  beforeEach(() => {
    const member = (id: string, role: OrgRole, organizationId = 'org-1') =>
      [id, { id, role, organizationId }] as const;
    users = new Map<string, Member>([
      member('owner', 'owner'),
      member('admin', 'admin'),
      member('member', 'member'),
      member('viewer', 'viewer'),
      member('other-viewer', 'viewer'),
      member('outsider', 'member', 'org-2'),
    ]);
  });

  afterAll(() => app.close());

  const remove = (as: string, target: string, org = 'org-1') => {
    caller.userId = as;
    return request(app.getHttpServer()).delete(
      `/organizations/${org}/members/${target}`,
    );
  };
  const orgOf = (id: string) => users.get(id)!.organizationId;

  it.each(['viewer', 'member', 'admin'])('lets a %s leave', async (role) => {
    await remove(role, role).expect(204);
    expect(users.get(role)).toEqual({
      id: role,
      organizationId: null,
      role: null,
    });
    expect([...users.values()].filter((u) => !u.organizationId)).toHaveLength(
      1,
    );
  });

  it('refuses an owner leaving without a transfer', async () => {
    const res = await remove('owner', 'owner').expect(400);
    expect(res.body.message).toContain('Transfer ownership first');
    expect(orgOf('owner')).toBe('org-1');
  });

  it.each(['viewer', 'member'])(
    'refuses a %s removing anyone else',
    async (role) => {
      const others = [...users.keys()].filter((id) => id !== role);
      for (const target of others) {
        await remove(role, target).expect(403);
        await remove(role, target, 'org-2').expect(403);
      }
      expect(others.map(orgOf)).not.toContain(null);
    },
  );

  it("answers 404 to a viewer leaving an organization they aren't in", async () => {
    await remove('viewer', 'viewer', 'org-2').expect(404);
    expect(orgOf('viewer')).toBe('org-1');
  });

  it('still lets an admin remove a viewer', async () => {
    await remove('admin', 'viewer').expect(204);
    expect(orgOf('viewer')).toBeNull();
  });

  it('still refuses a viewer the other changes to an organization', async () => {
    caller.userId = 'viewer';
    const http = request(app.getHttpServer());
    await http
      .patch('/organizations/org-1/members/viewer')
      .send({ role: 'admin' })
      .expect(403);
    await http
      .post('/organizations/org-1/members')
      .send({ email: 'a@example.com', role: 'admin' })
      .expect(403);
    await http
      .patch('/organizations/org-1')
      .send({ name: 'Renamed' })
      .expect(403);
    await http.delete('/organizations/org-1').expect(403);
    await http
      .post('/organizations/org-1/transfer-ownership')
      .send({ email: 'a@example.com' })
      .expect(403);
    expect(users.get('viewer')!.role).toBe('viewer');
  });
});
