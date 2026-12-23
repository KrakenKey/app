import type { Page } from '@playwright/test';
import { test, expect, authenticateAs } from './fixtures/auth';

// Pages are loaded when they are first opened. A deploy removes the chunks of
// the build before it, which an open tab still asks for. In e2e the pages come
// from the dev server under their source path; a 404 there fails the import
// the same way.

// Counts page loads. Requests for a missing script can't be counted instead:
// Firefox asks for it twice, once from its preloader.
function countPageLoads(page: Page): () => number {
  let loads = 0;
  page.on('request', (request) => {
    if (request.isNavigationRequest()) loads++;
  });
  return () => loads;
}

test.describe('Loading pages on demand', () => {
  test('the sign-in page loads no dashboard page or CSR code', async ({
    page,
  }) => {
    const loaded: string[] = [];
    page.on('request', (request) => loaded.push(request.url()));
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
    await page.waitForLoadState('networkidle');

    expect(loaded.some((url) => url.includes('/src/pages/Home.tsx'))).toBe(
      true,
    );
    expect(
      loaded.filter((url) =>
        /Overview|Billing|CertificateManagement|CsrGenerator|x509/.test(url),
      ),
    ).toEqual([]);
  });

  test('the page retries when the app itself is not there yet', async ({
    page,
  }) => {
    const loads = countPageLoads(page);
    await page.route('**/src/main.tsx*', (route) =>
      loads() <= 2 ? route.fulfill({ status: 404 }) : route.continue(),
    );

    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Login' })).toBeVisible({
      timeout: 15_000,
    });
    expect(loads()).toBe(3);
  });

  test('the page stops retrying and says so when the app stays away', async ({
    page,
  }) => {
    await page.addInitScript(() =>
      sessionStorage.setItem(
        'kk_entry_reloads',
        JSON.stringify({ count: 5, at: Date.now() }),
      ),
    );
    const loads = countPageLoads(page);
    await page.route('**/src/main.tsx*', (route) =>
      route.fulfill({ status: 404 }),
    );

    await page.goto('/');
    await expect(page.getByText('KrakenKey could not load')).toBeVisible();
    await page.waitForTimeout(3000);
    expect(loads()).toBe(1);
  });

  test('a page whose chunk is gone after a deploy opens after a reload', async ({
    page,
  }) => {
    await authenticateAs(page);
    let requests = 0;
    await page.route('**/src/components/DomainManagement.tsx*', (route) => {
      requests++;
      return requests === 1 ? route.fulfill({ status: 404 }) : route.continue();
    });

    await page.goto('/dashboard');
    await expect(
      page.getByRole('heading', { name: /welcome back/i }),
    ).toBeVisible();
    await page.getByRole('link', { name: 'Domains', exact: true }).click();

    await expect(
      page.getByRole('heading', { name: 'Domains', level: 1 }),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/dashboard\/domains$/);
    expect(requests).toBe(2);
  });

  test('a page that stays unavailable says so and keeps the menu', async ({
    page,
  }) => {
    await authenticateAs(page);
    let requests = 0;
    await page.route('**/src/components/DomainManagement.tsx*', (route) => {
      requests++;
      return route.fulfill({ status: 404 });
    });

    await page.goto('/dashboard/domains');
    await expect(page.getByRole('alert')).toContainText(
      "Couldn't load this page",
    );
    // One automatic reload, no loop
    expect(requests).toBe(2);

    await page.getByRole('link', { name: 'Overview' }).click();
    await expect(
      page.getByRole('heading', { name: /welcome back/i }),
    ).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('a missing CSR generator leaves the certificates page usable', async ({
    page,
  }) => {
    await authenticateAs(page);
    await page.route('**/src/components/CsrGenerator.tsx*', (route) =>
      route.fulfill({ status: 404 }),
    );

    await page.goto('/dashboard/certificates');
    await page.getByRole('button', { name: 'Generate New CSR' }).click();
    const dialog = page.getByRole('dialog', { name: 'Request a Certificate' });
    await expect(dialog.getByRole('alert')).toContainText(
      "Couldn't load the CSR generator",
    );

    // A CSR made elsewhere can still be pasted
    await dialog.getByRole('button', { name: 'Close' }).click();
    await page
      .getByRole('button', { name: 'Request certificate' })
      .first()
      .click();
    await expect(
      dialog.getByRole('textbox', { name: 'Certificate signing request' }),
    ).toBeVisible();
  });
});
