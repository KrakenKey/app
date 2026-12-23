import Stripe from 'stripe';

/**
 * The Stripe API version every request uses. Set here, so that updating the
 * `stripe` package can't change how billing behaves.
 *
 * To move to a newer version: read https://docs.stripe.com/changelog for the
 * calls BillingService makes, adapt them (see upgradeProration for one that
 * changes in 2026-09-30), and test a checkout, an upgrade and a cancellation
 * on dev. The package's types describe its own, newer version.
 *
 * Webhook events don't follow this: the webhook endpoint in Stripe has its
 * own version.
 */
export const STRIPE_API_VERSION = '2026-02-25.clover';

export function createStripeClient(
  apiKey: string,
  config: Pick<Stripe.StripeConfig, 'httpClient'> = {},
): Stripe {
  return new Stripe(apiKey, {
    ...config,
    // The type allows only the package's own version
    apiVersion: STRIPE_API_VERSION as unknown as Stripe.LatestApiVersion,
  });
}
