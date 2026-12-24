import { INestApplication, Logger } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, FindOperator } from 'typeorm';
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

type Row = Record<string, unknown>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    const value = row[key];
    if (!(wanted instanceof FindOperator)) return value === wanted;
    if (wanted.type === 'moreThan') {
      return (value as Date) > (wanted.value as Date);
    }
    if (wanted.type === 'isNull') return value === null;
    // Raw: LOWER(email) = LOWER(:inviteeEmail)
    const { inviteeEmail } = wanted.objectLiteralParameters as Row;
    return (
      (value as string).toLowerCase() === (inviteeEmail as string).toLowerCase()
    );
  });
}

/** Just enough of a TypeORM repository for OrganizationsService. */
function memoryRepo(rows: Row[]) {
  const find = ({ where }: { where: Row }) =>
    Promise.resolve(rows.filter((r) => matches(r, where)));
  return {
    find,
    findOne: async (o: { where: Row }) => (await find(o))[0] ?? null,
    findOneOrFail: async (o: { where: Row }) => (await find(o))[0],
    update: (where: string | Row, patch: Row) => {
      const hits = rows.filter((r) =>
        matches(r, typeof where === 'string' ? { id: where } : where),
      );
      hits.forEach((r) => Object.assign(r, patch));
      return Promise.resolve({ affected: hits.length });
    },
    delete: (where: Row) => {
      const kept = rows.filter((r) => !matches(r, where));
      const affected = rows.length - kept.length;
      rows.splice(0, rows.length, ...kept);
      return Promise.resolve({ affected });
    },
  };
}

// The real controller, validation, guards for roles and service, over
// in-memory tables and a mail server that keeps what it is given.
describe('Organization invitations (e2e)', () => {
  let app: INestApplication;
  const caller = { userId: '' };
  const users: Row[] = [];
  const invitations: Row[] = [];
  const org = { id: 'org-1', name: 'Acme', ownerId: 'owner', status: 'active' };
  const email = { isConfigured: true, sendOrgInvitation: jest.fn() };
  const logged: string[] = [];

  beforeAll(async () => {
    const userRepo = memoryRepo(users);
    const orgRepo = memoryRepo([org]);
    const invitationRepo = {
      ...memoryRepo(invitations),
      upsert: (fields: Row) => {
        const found = invitations.find(
          (r) =>
            r.organizationId === fields.organizationId &&
            r.userId === fields.userId,
        );
        if (found) Object.assign(found, fields);
        else {
          invitations.push({
            id: '11111111-1111-4111-8111-111111111111',
            createdAt: new Date(),
            organization: org,
            user: users.find((u) => u.id === fields.userId),
            invitedBy: users[0],
            ...fields,
          });
        }
        return Promise.resolve();
      },
    };
    const manager = {
      getRepository: (entity: unknown) =>
        entity === User
          ? userRepo
          : entity === Organization
            ? orgRepo
            : invitationRepo,
    };
    ({ app } = await createTestApp({
      controllers: [OrganizationsController],
      mockUser: caller,
      providers: [
        OrganizationsService,
        { provide: DataSource, useValue: { getRepository: () => userRepo } },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: getRepositoryToken(Organization), useValue: orgRepo },
        {
          provide: getRepositoryToken(OrganizationInvitation),
          useValue: invitationRepo,
        },
        {
          provide: BillingService,
          useValue: {
            getSubscription: () => Promise.resolve(null),
            expireOpenCheckouts: () => Promise.resolve(),
          },
        },
        {
          provide: PlanLimitsService,
          useValue: {
            addMemberWithinLimit: (
              _org: string,
              _actor: string,
              save: (m: unknown) => unknown,
            ) => save(manager),
          },
        },
        { provide: EmailService, useValue: email },
        { provide: AlertsService, useValue: {} },
        { provide: OrganizationImpactService, useValue: {} },
        {
          provide: FunnelService,
          useValue: { carryFirstPaid: async () => {} },
        },
      ],
    }));
  });

  beforeEach(() => {
    const user = (id: string, organizationId: string | null, role = null) => ({
      id,
      username: id,
      email: `${id}@example.com`,
      organizationId,
      role,
    });
    users.splice(0, users.length, user('owner', 'org-1', 'owner' as never));
    users.push(user('sam', null), user('eve', null));
    invitations.length = 0;
    email.isConfigured = true;
    email.sendOrgInvitation.mockReset().mockResolvedValue(true);
    logged.length = 0;
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args) => {
        logged.push(args.map(String).join(' '));
      });
    }
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => app.close());

  const as = (userId: string) => {
    caller.userId = userId;
    return request(app.getHttpServer());
  };
  const invite = (address = 'sam@example.com', role = 'member') =>
    as('owner')
      .post('/organizations/org-1/members')
      .send({ email: address, role });
  const accept = (userId: string, body: object) =>
    as(userId).post('/organizations/invitations/accept').send(body);
  const emailedToken = (call = 0): string =>
    email.sendOrgInvitation.mock.calls[call][0].token;
  const sam = () => users.find((u) => u.id === 'sam')!;

  it('joins with the emailed token only, and once', async () => {
    const invited = await invite('SAM@Example.com', 'admin').expect(201);
    const token = emailedToken();
    const id = invited.body.invitation.id;

    const mine = await as('sam').get('/organizations/invitations').expect(200);
    expect(mine.body).toEqual([{ id, expiresAt: expect.any(String) }]);
    const listed = await as('owner')
      .get('/organizations/org-1/invitations')
      .expect(200);
    expect(listed.body).toHaveLength(1);
    expect(invited.text + listed.text).not.toContain(token);

    await accept('sam', {}).expect(400);
    await accept('sam', { token: id }).expect(404);
    await accept('eve', { token }).expect(404);
    await as('sam').post(`/organizations/invitations/${id}/accept`).expect(404);
    expect(sam().organizationId).toBeNull();

    const shown = await as('sam')
      .post('/organizations/invitations/view')
      .send({ token })
      .expect(200);
    expect(shown.body).toMatchObject({
      organizationName: 'Acme',
      role: 'admin',
    });
    await accept('sam', { token }).expect(204);
    expect(sam()).toMatchObject({ organizationId: 'org-1', role: 'admin' });

    sam().organizationId = null;
    await accept('sam', { token }).expect(404);
    expect(logged.join('\n')).not.toContain(token);
  });

  it('replaces the link when inviting again', async () => {
    await invite().expect(201);
    await invite().expect(201);
    await accept('sam', { token: emailedToken(0) }).expect(404);
    await accept('sam', { token: emailedToken(1) }).expect(204);
  });

  it('refuses an expired link, and an invitation without one', async () => {
    await invite().expect(201);
    invitations[0].expiresAt = new Date(Date.now() - 1000);
    await accept('sam', { token: emailedToken() }).expect(404);

    Object.assign(invitations[0], { expiresAt: null, tokenHash: null });
    await accept('sam', { token: '' }).expect(404);
    expect(sam().organizationId).toBeNull();
  });

  it('declines without the token', async () => {
    const { body } = await invite().expect(201);
    const path = `/organizations/invitations/${body.invitation.id}/decline`;
    await as('eve').post(path).expect(404);
    await as('sam').post(path).expect(204);
    await accept('sam', { token: emailedToken() }).expect(404);
  });

  it('tells the inviter when the email was not sent, and keeps nothing', async () => {
    email.sendOrgInvitation.mockResolvedValue(false);
    const failed = await invite().expect(503);
    expect(failed.body.message).toContain('nobody was invited');
    expect(invitations).toEqual([]);

    email.isConfigured = false;
    await invite().expect(503);
    expect(invitations).toEqual([]);
  });

  it('refuses an address that matches more than one account', async () => {
    users.push({ ...sam(), id: 'sam2', email: 'Sam@example.com' });
    await invite().expect(409);
    expect(email.sendOrgInvitation).not.toHaveBeenCalled();
  });
});
