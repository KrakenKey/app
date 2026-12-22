import type { Page } from '@playwright/test';
import { test, expect, authenticateAs, api } from './fixtures/auth';
import { mockCertificates } from './fixtures/mock-data';

const [issuedCert, failedCert] = mockCertificates;

/** The table row of a certificate, by its common name. */
const certRow = (page: Page, name: string) =>
  page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) });

test.describe('Certificate management', () => {
  test.beforeEach(async ({ page }) => {
    await authenticateAs(page, { plan: 'pro' });
    await page.route(api('/certs/tls'), (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ status: 200, json: mockCertificates });
      }
      return route.fallback();
    });
  });

  test('lists certificates with status', async ({ page }) => {
    await page.goto('/dashboard/certificates');

    await expect(page.getByText('Your Certificates (2)')).toBeVisible();
    const issued = certRow(page, 'shop.example.com');
    await expect(issued).toContainText('Issued');
    await expect(issued).toContainText('(80d)');
    await expect(certRow(page, 'broken.example.com')).toContainText('Failed');
  });

  test('can submit a CSR', async ({ page }) => {
    const pendingCert = {
      ...failedCert,
      id: 3,
      parsedCsr: {
        ...failedCert.parsedCsr,
        subject: [
          { name: 'commonName', shortName: 'CN', value: 'new.example.com' },
        ],
      },
      status: 'pending',
      failureReason: null,
    };
    const csrPem =
      '-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----';
    let posted: unknown = null;
    await page.route(api('/certs/tls'), (route) => {
      if (route.request().method() === 'POST') {
        posted = route.request().postDataJSON();
        return route.fulfill({
          status: 201,
          json: { id: 3, status: 'pending' },
        });
      }
      return route.fulfill({
        status: 200,
        json: posted ? [pendingCert, ...mockCertificates] : mockCertificates,
      });
    });
    // The page polls a pending certificate
    await page.route(api('/certs/tls/3'), (route) =>
      route.fulfill({ status: 200, json: pendingCert }),
    );

    await page.goto('/dashboard/certificates');
    await expect(certRow(page, 'shop.example.com')).toBeVisible();
    await page.getByRole('button', { name: 'Request certificate' }).click();
    const dialog = page.getByRole('dialog', { name: 'Request a Certificate' });
    await dialog
      .getByRole('textbox', { name: 'Certificate signing request' })
      .fill(csrPem);
    await dialog.getByRole('button', { name: 'Submit CSR' }).click();

    await expect(
      page.getByText('Certificate request #3 submitted!'),
    ).toBeVisible();
    expect(posted).toEqual({ csrPem });
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Your Certificates (3)')).toBeVisible();
    await expect(certRow(page, 'new.example.com')).toContainText('Pending');
  });

  test('can renew an issued certificate', async ({ page }) => {
    let renewCalls = 0;
    await page.route(api('/certs/tls/1/renew'), (route) => {
      renewCalls++;
      return route.fulfill({
        status: 200,
        json: { id: 1, status: 'renewing', skipped: false },
      });
    });
    await page.route(api('/certs/tls/1'), (route) =>
      route.fulfill({
        status: 200,
        json: { ...issuedCert, status: 'renewing' },
      }),
    );

    await page.goto('/dashboard/certificates');
    const row = certRow(page, 'shop.example.com');
    await row.getByRole('button', { name: 'Renew' }).click();

    await expect(
      page.getByText('Certificate #1 renewal initiated!'),
    ).toBeVisible();
    await expect(row).toContainText('Renewing');
    expect(renewCalls).toBe(1);
  });

  test('can retry a failed certificate', async ({ page }) => {
    let retryCalls = 0;
    await page.route(api('/certs/tls/2/retry'), (route) => {
      retryCalls++;
      return route.fulfill({ status: 200, json: { id: 2, status: 'pending' } });
    });
    await page.route(api('/certs/tls/2'), (route) =>
      route.fulfill({
        status: 200,
        json: { ...failedCert, status: 'pending', failureReason: null },
      }),
    );

    await page.goto('/dashboard/certificates');
    const row = certRow(page, 'broken.example.com');
    await row.getByRole('button', { name: 'Retry' }).click();

    await expect(
      page.getByText('Certificate #2 retry initiated!'),
    ).toBeVisible();
    await expect(row).toContainText('Pending');
    expect(retryCalls).toBe(1);
  });

  test('can revoke an issued certificate after confirming', async ({
    page,
  }) => {
    let revokeCalled = false;
    await page.route(api('/certs/tls/1/revoke'), (route) => {
      revokeCalled = true;
      return route.fulfill({
        status: 200,
        json: { id: 1, status: 'revoked' },
      });
    });

    await page.goto('/dashboard/certificates');
    await page
      .getByRole('button', { name: /More actions for shop\.example\.com/ })
      .click();
    await page.getByRole('menuitem', { name: /revoke/i }).click();

    const dialog = page.getByRole('dialog', { name: 'Revoke certificate?' });
    await expect(dialog).toContainText('shop.example.com');
    expect(revokeCalled).toBe(false);
    await dialog.getByRole('button', { name: 'Revoke certificate' }).click();
    await expect(certRow(page, 'shop.example.com')).toContainText('Revoked');
    expect(revokeCalled).toBe(true);
  });

  test('can delete a failed certificate after confirming', async ({ page }) => {
    let deleteCalled = false;
    await page.route(api('/certs/tls/2'), (route) => {
      if (route.request().method() === 'DELETE') {
        deleteCalled = true;
        return route.fulfill({ status: 200, json: { id: 2 } });
      }
      return route.fallback();
    });

    await page.goto('/dashboard/certificates');
    await page
      .getByRole('button', { name: /More actions for broken\.example\.com/ })
      .click();
    await page.getByRole('menuitem', { name: /delete/i }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete certificate?' });
    await expect(dialog).toContainText('broken.example.com');
    expect(deleteCalled).toBe(false);
    await dialog.getByRole('button', { name: 'Delete certificate' }).click();

    await expect(page.getByText('Your Certificates (1)')).toBeVisible();
    await expect(certRow(page, 'broken.example.com')).toHaveCount(0);
    expect(deleteCalled).toBe(true);
  });
});
