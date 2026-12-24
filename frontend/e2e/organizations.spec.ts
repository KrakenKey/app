import type { Page } from '@playwright/test';
import type { OrgChangeImpact } from '@krakenkey/shared';
import { test, expect, authenticateAs, api } from './fixtures/auth';
import {
  mockOrg,
  dissolvingOrg,
  orgMemberUser,
  orgMixedDomains,
} from './fixtures/mock-data';

/** What the API says a change does; the dialogs show it before confirming. */
function mockChangeImpact(page: Page, impact: OrgChangeImpact) {
  return page.route(
    api('/organizations/' + mockOrg.id + '/change-impact?*'),
    (route) =>
      new URL(route.request().url()).searchParams.get('change') ===
      impact.change
        ? route.fulfill({ status: 200, json: impact })
        : route.fallback(),
  );
}

test.describe('Organizations — free plan (upsell)', () => {
  test('shows upgrade prompt for free users without an org', async ({
    page,
  }) => {
    await authenticateAs(page, { plan: 'free', organizationId: null });
    await page.goto('/dashboard/organizations');

    await expect(page.getByText(/upgrade|business/i).first()).toBeVisible();
  });
});

test.describe('Organizations — eligible plan, no org yet', () => {
  test('can create a new organization', async ({ page }) => {
    const user = await authenticateAs(page, {
      plan: 'business',
      organizationId: null,
    });

    let createCalled = false;
    await page.route(api('/organizations'), (route) => {
      if (route.request().method() === 'POST') {
        createCalled = true;
        return route.fulfill({
          status: 201,
          json: {
            ...mockOrg,
            name: 'My New Org',
            members: [mockOrg.members[0]],
          },
        });
      }
      return route.fallback();
    });

    // After creation, profile refetch shows the org.
    // Use createCalled flag to only return org user after POST happened.
    await page.route('**/auth/profile', (route) => {
      if (createCalled) {
        return route.fulfill({
          status: 200,
          json: {
            ...user,
            organizationId: mockOrg.id,
            role: 'owner',
          },
        });
      }
      return route.fulfill({ status: 200, json: user });
    });

    await page.route(api('/organizations/' + mockOrg.id), (route) =>
      route.fulfill({
        status: 200,
        json: { ...mockOrg, name: 'My New Org', members: [mockOrg.members[0]] },
      }),
    );

    await page.goto('/dashboard/organizations');

    await page.getByPlaceholder(/name/i).fill('My New Org');
    await page.getByRole('button', { name: /create/i }).click();

    await expect.poll(() => createCalled).toBe(true);
  });
});

test.describe('Organizations — owner managing org', () => {
  test.beforeEach(async ({ page }) => {
    await authenticateAs(page, {
      plan: 'business',
      organizationId: mockOrg.id,
      role: 'owner',
    });
    await page.route(api('/organizations/' + mockOrg.id), (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ status: 200, json: mockOrg });
      }
      return route.fallback();
    });
  });

  test('displays org name and all members', async ({ page }) => {
    await page.goto('/dashboard/organizations');

    await expect(page.getByText('Acme Corp')).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.getByText('test@example.com')).toBeVisible();
    await expect(main.getByText('jane@example.com')).toBeVisible();
    await expect(main.getByText('bob@example.com')).toBeVisible();
  });

  test('can invite a new member', async ({ page }) => {
    let inviteCalled = false;
    let inviteBody: Record<string, string> = {};
    await page.route('**/organizations/*/members', (route) => {
      if (route.request().method() === 'POST') {
        inviteCalled = true;
        inviteBody = route.request().postDataJSON();
        return route.fulfill({ status: 201 });
      }
      return route.fallback();
    });

    // Refetch org after invite includes new member
    await page.goto('/dashboard/organizations');
    await page.getByRole('button', { name: /invite/i }).click();

    const emailInput = page
      .getByPlaceholder(/alice|email/i)
      .or(page.locator('dialog input').first());
    await emailInput.fill('newuser@example.com');
    // Select role if there's a dropdown
    const roleSelect = page.locator('dialog select').first();
    if (await roleSelect.isVisible()) {
      await roleSelect.selectOption('member');
    }

    await page
      .getByRole('button', { name: /invite/i })
      .last()
      .click();

    await expect.poll(() => inviteCalled).toBe(true);
    expect(inviteBody.email).toBe('newuser@example.com');
  });

  test('can remove a member', async ({ page }) => {
    let removeCalled = false;
    await mockChangeImpact(page, {
      change: 'member_leaves',
      domains: ['shop.example.com'],
      certificates: 2,
      connectorCertificates: [],
    });
    await page.route('**/organizations/*/members/usr_member_003', (route) => {
      if (route.request().method() === 'DELETE') {
        removeCalled = true;
        return route.fulfill({ status: 200 });
      }
      return route.fallback();
    });

    await page.goto('/dashboard/organizations');

    // Remove sits in Bob's row menu
    await page
      .getByRole('row', { name: /bob/i })
      .getByRole('button', { name: /more actions/i })
      .click();
    await page.getByRole('menuitem', { name: /remove/i }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove member?' });
    await expect(dialog).toContainText(
      '1 domain (shop.example.com) and 2 certificates',
    );
    await dialog.getByRole('button', { name: 'Remove member' }).click();

    await expect.poll(() => removeCalled).toBe(true);
  });

  test('can rename the organization', async ({ page }) => {
    let renameCalled = false;
    await page.route(api('/organizations/' + mockOrg.id), (route) => {
      if (route.request().method() === 'PATCH') {
        renameCalled = true;
        return route.fulfill({
          status: 200,
          json: { ...mockOrg, name: 'Acme Inc' },
        });
      }
      return route.fulfill({ status: 200, json: mockOrg });
    });

    await page.goto('/dashboard/organizations');
    await page.getByRole('button', { name: /rename/i }).click();

    const nameInput = page.locator('dialog input').first();
    await nameInput.clear();
    await nameInput.fill('Acme Inc');
    await page.getByRole('button', { name: /save/i }).click();

    await expect.poll(() => renameCalled).toBe(true);
  });

  test('can transfer ownership', async ({ page }) => {
    let transferCalled = false;
    await page.route(api('/organizations/*/transfer-ownership'), (route) => {
      transferCalled = true;
      return route.fulfill({ status: 200 });
    });

    await page.goto('/dashboard/organizations');
    await page.getByRole('button', { name: /transfer/i }).click();

    await page.locator('dialog input').first().fill('jane@example.com');
    await page
      .getByRole('button', { name: /transfer/i })
      .last()
      .click();

    await expect.poll(() => transferCalled).toBe(true);
  });

  test('can delete the organization with confirmation', async ({ page }) => {
    let deleteCalled = false;
    await mockChangeImpact(page, {
      change: 'organization_deleted',
      domains: ['shop.example.com'],
      certificates: 1,
      connectorCertificates: [
        {
          certificateId: 7,
          name: 'shop.example.com',
          connectorName: 'web-01',
        },
      ],
    });
    await page.route(api('/organizations/' + mockOrg.id), (route) => {
      if (route.request().method() === 'DELETE') {
        deleteCalled = true;
        return route.fulfill({ status: 200 });
      }
      return route.fulfill({ status: 200, json: mockOrg });
    });

    await page.goto('/dashboard/organizations');
    await page
      .getByRole('button', { name: /delete/i })
      .first()
      .click();

    await expect(
      page.getByText(
        'Moving to your account: 1 domain (shop.example.com) and 1 certificate.',
      ),
    ).toBeVisible();
    await expect(page.getByText('shop.example.com (web-01)')).toBeVisible();

    // Type org name to confirm
    const confirmInput = page.locator('dialog input').first();
    await confirmInput.fill('Acme Corp');
    await page
      .getByRole('button', { name: /delete/i })
      .last()
      .click();

    await expect.poll(() => deleteCalled).toBe(true);
  });
});

test.describe('Organizations — member (non-owner)', () => {
  test('cannot see owner-only settings (transfer, delete)', async ({
    page,
  }) => {
    await authenticateAs(page, {
      id: 'usr_member_002',
      plan: 'business',
      organizationId: mockOrg.id,
      role: 'admin',
    });
    await page.route(api('/organizations/' + mockOrg.id), (route) =>
      route.fulfill({ status: 200, json: mockOrg }),
    );

    await page.goto('/dashboard/organizations');

    await expect(page.getByText('Acme Corp')).toBeVisible();
    await expect(
      page.getByRole('button', { name: /transfer/i }),
    ).not.toBeVisible();
  });
});

test.describe('Organizations — invite rejection', () => {
  test('invite calls endpoint and receives 409 for paid user', async ({
    page,
  }) => {
    await authenticateAs(page, {
      plan: 'business',
      organizationId: mockOrg.id,
      role: 'owner',
    });
    await page.route(api('/organizations/' + mockOrg.id), (route) =>
      route.fulfill({ status: 200, json: mockOrg }),
    );

    let inviteStatus = 0;
    await page.route(api('/organizations/*/members'), (route) => {
      if (route.request().method() === 'POST') {
        inviteStatus = 409;
        return route.fulfill({
          status: 409,
          json: {
            message:
              'This user has an active Pro subscription. They must cancel it before joining your organization.',
          },
        });
      }
      return route.fallback();
    });

    await page.goto('/dashboard/organizations');
    await page.getByRole('button', { name: /invite/i }).click();

    const emailInput = page
      .getByPlaceholder(/email/i)
      .or(
        page
          .locator('dialog input[type="email"], dialog input[type="text"]')
          .first(),
      );
    await emailInput.fill('paid-user@example.com');

    await page
      .getByRole('button', { name: /invite/i })
      .last()
      .click();

    // The API interceptor shows the error as a toast.
    // We verify the endpoint was called and returned 409.
    await expect.poll(() => inviteStatus).toBe(409);
  });
});

test.describe('Organizations — dissolving state', () => {
  // NOTE: Frontend doesn't render dissolving status yet.
  // This test verifies the org page loads with dissolving data without errors.
  // Once the frontend shows a dissolving banner, add assertion for it.
  test('org page loads with dissolving org data', async ({ page }) => {
    await authenticateAs(page, {
      plan: 'business',
      organizationId: mockOrg.id,
      role: 'owner',
    });
    await page.route(api('/organizations/' + mockOrg.id), (route) =>
      route.fulfill({ status: 200, json: dissolvingOrg }),
    );

    await page.goto('/dashboard/organizations');

    // Org still renders (dissolving is backend-enforced, not frontend-displayed yet)
    await expect(page.getByText('Acme Corp')).toBeVisible();
  });
});

test.describe('Organizations — cross-member domain visibility', () => {
  test('org member sees domains from all members', async ({ page }) => {
    await authenticateAs(page, orgMemberUser);
    await page.route('**/domains', (route) =>
      route.fulfill({ status: 200, json: orgMixedDomains }),
    );

    await page.goto('/dashboard/domains');

    // Should see own domains AND other member's domain
    await expect(page.getByText('example.com')).toBeVisible();
    await expect(page.getByText('other-member.io')).toBeVisible();
  });
});

test.describe('Organizations — pooled resource counts', () => {
  test('overview shows pooled counts for org members', async ({ page }) => {
    await authenticateAs(page, orgMemberUser);

    await page.goto('/dashboard');

    // Pooled counts from orgMemberUser: 12 domains. The certificate count
    // comes from the (pooled) certificate list instead, so revoked records
    // in resourceCounts are not counted as live certificates.
    await expect(
      page.getByRole('link', { name: /^Domains\s*12/ }),
    ).toBeVisible();
  });
});

test.describe('Organizations — invitations', () => {
  const invitation = {
    id: '11111111-1111-4111-8111-111111111111',
    organizationId: mockOrg.id,
    organizationName: mockOrg.name,
    role: 'member',
    email: 'invitee@example.com',
    username: 'invitee',
    invitedBy: { username: 'owner', email: 'test@example.com' },
    createdAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2099-12-08T00:00:00.000Z',
  };

  const TOKEN = 'dGVzdC1pbnZpdGF0aW9uLXRva2Vu';

  /** Mocks the API for the invited user; returns what it received. */
  async function mockInvitee(page: Page) {
    const user = await authenticateAs(page, {
      plan: 'free',
      organizationId: null,
      role: null,
    });
    const seen: { urls: string[]; accepted: unknown } = {
      urls: [],
      accepted: null,
    };
    page.on('request', (req) => {
      seen.urls.push(req.url(), req.headers()['referer'] ?? '');
    });
    await page.route(api('/organizations/invitations'), (route) =>
      route.fulfill({
        status: 200,
        json: seen.accepted
          ? []
          : [{ id: invitation.id, expiresAt: invitation.expiresAt }],
      }),
    );
    await page.route(api('/organizations/invitations/view'), (route) =>
      route.request().postDataJSON().token === TOKEN
        ? route.fulfill({ status: 200, json: invitation })
        : route.fulfill({ status: 404, json: { message: 'Not found' } }),
    );
    await page.route(api('/organizations/invitations/accept'), (route) => {
      seen.accepted = route.request().postDataJSON();
      return route.fulfill({ status: 204 });
    });
    await page.route('**/auth/profile', (route) =>
      route.fulfill({
        status: 200,
        json: seen.accepted
          ? { ...user, organizationId: mockOrg.id, role: 'member' }
          : user,
      }),
    );
    await page.route(api('/organizations/' + mockOrg.id), (route) =>
      route.fulfill({ status: 200, json: mockOrg }),
    );
    return seen;
  }

  test('a user joins from the emailed link, after seeing what it shares', async ({
    page,
  }) => {
    const seen = await mockInvitee(page);

    await page.goto(`/invitation#token=${TOKEN}`);
    await expect(
      page.getByRole('heading', { name: `Join ${mockOrg.name}?` }),
    ).toBeVisible();
    await expect(
      page.getByText(/your domains and certificates move to its owner/),
    ).toBeVisible();
    expect(seen.accepted).toBeNull();

    await page.getByRole('button', { name: 'Join organization' }).click();
    await expect(
      page.getByRole('heading', { name: `You joined ${mockOrg.name}` }),
    ).toBeVisible();
    expect(seen.accepted).toEqual({ token: TOKEN });

    await page.getByRole('link', { name: 'Go to the organization' }).click();
    await expect(
      page.getByRole('heading', { name: mockOrg.name }),
    ).toBeVisible();
    // The token is in no request URL and no Referer
    expect(seen.urls.join('\n')).not.toContain(TOKEN);
  });

  test('an expired session signs in and comes back to the invitation', async ({
    page,
  }) => {
    await mockInvitee(page);
    let signedIn = false;
    await page.route(api('/auth/profile'), (route) =>
      signedIn
        ? route.fallback()
        : route.fulfill({ status: 401, json: { message: 'Unauthorized' } }),
    );
    await page.route(/\/auth\/callback\?/, (route) => {
      if (route.request().resourceType() === 'document') {
        return route.fallback();
      }
      signedIn = true;
      return route.fulfill({
        status: 200,
        json: { access_token: 'fake-access-token', id_token: null },
      });
    });

    await page.goto(`/invitation#token=${TOKEN}`);
    // The API client sends an expired session to the home page
    await expect(page).toHaveURL(/localhost:\d+\/$/);
    await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
    // Authentik sends the browser back here after the sign-in
    await page.goto('/auth/callback?code=test_auth_code');

    await expect(
      page.getByRole('heading', { name: `Join ${mockOrg.name}?` }),
    ).toBeVisible();
    expect(new URL(page.url()).hash).toBe(`#token=${TOKEN}`);
  });

  test('the dashboard says to check the email, and lets the user decline', async ({
    page,
  }) => {
    await mockInvitee(page);
    let declined = false;
    await page.route(
      api(`/organizations/invitations/${invitation.id}/decline`),
      (route) => {
        declined = true;
        return route.fulfill({ status: 204 });
      },
    );

    await page.goto('/dashboard/organizations');
    await expect(
      page.getByText('Check your email for an invitation'),
    ).toBeVisible();
    await expect(page.getByText(mockOrg.name)).toBeHidden();
    await page.getByRole('button', { name: /^Decline the invitation/ }).click();

    await expect.poll(() => declined).toBe(true);
    await expect(
      page.getByText('Check your email for an invitation'),
    ).toBeHidden();
  });

  test('an owner sees and withdraws a pending invitation', async ({ page }) => {
    await authenticateAs(page, {
      plan: 'business',
      organizationId: mockOrg.id,
      role: 'owner',
    });
    await page.route(api('/organizations/' + mockOrg.id), (route) =>
      route.fulfill({ status: 200, json: mockOrg }),
    );
    await page.route(api(`/organizations/${mockOrg.id}/invitations`), (route) =>
      route.fulfill({ status: 200, json: [invitation] }),
    );
    let withdrawn = false;
    await page.route(
      api(`/organizations/${mockOrg.id}/invitations/${invitation.id}`),
      (route) => {
        withdrawn = route.request().method() === 'DELETE';
        return route.fulfill({ status: 204 });
      },
    );

    await page.goto('/dashboard/organizations');
    await expect(page.getByText('Pending invitations')).toBeVisible();
    await page
      .getByRole('button', {
        name: 'Withdraw invitation to invitee@example.com',
      })
      .click();

    await expect.poll(() => withdrawn).toBe(true);
    await expect(page.getByText('Pending invitations')).toBeHidden();
  });
});
