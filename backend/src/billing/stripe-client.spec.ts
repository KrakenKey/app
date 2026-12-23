import Stripe from 'stripe';
import { createStripeClient, STRIPE_API_VERSION } from './stripe-client';

describe('createStripeClient', () => {
  it('sends the pinned API version, whatever version the package defaults to', async () => {
    const fetchMock = jest.fn<
      Promise<Response>,
      Parameters<typeof globalThis.fetch>
    >(() =>
      Promise.resolve(
        new Response(JSON.stringify({ id: 'sub_1', object: 'subscription' }), {
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const stripe = createStripeClient('sk_test_x', {
      httpClient: Stripe.createFetchHttpClient(fetchMock),
    });

    await stripe.subscriptions.retrieve('sub_1');

    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(headers.get('Stripe-Version')).toBe(STRIPE_API_VERSION);
  });
});
