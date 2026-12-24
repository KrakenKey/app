import { Controller, Get, INestApplication, Logger } from '@nestjs/common';
import { AxiosError } from 'axios';
import { STATUS_CODES } from 'node:http';
import { deflateSync, gzipSync } from 'node:zlib';
import request from 'supertest';
import Stripe from 'stripe';
import { BillingController } from '../src/billing/billing.controller';
import { BillingService } from '../src/billing/billing.service';
import { FeedbackController } from '../src/feedback/feedback.controller';
import { FeedbackService } from '../src/feedback/feedback.service';
import { createTestApp } from './helpers/create-test-app';

const WEBHOOK_SECRET = 'whsec_test';
const stripe = new Stripe('sk_test_placeholder');

/** Failures of ours that must stay a 500, whatever status they carry. */
const SERVER_ERRORS: Record<string, Error> = {
  plain: new Error('Something broke'),
  stripe: new Stripe.errors.StripeInvalidRequestError({
    type: 'invalid_request_error',
    message: 'No such subscription',
    statusCode: 404,
  } as never),
  axios: Object.assign(new AxiosError('Request failed'), { status: 403 }),
};

@Controller('failing')
class FailingController {
  @Get('plain')
  plain() {
    throw SERVER_ERRORS.plain;
  }

  @Get('stripe')
  stripe() {
    throw SERVER_ERRORS.stripe;
  }

  @Get('axios')
  axios() {
    throw SERVER_ERRORS.axios;
  }
}

// Bodies go through the same parsers as in production (BODY_PARSING_OPTIONS
// and useReportBodyParser), over real HTTP.
describe('Request bodies (e2e)', () => {
  let app: INestApplication;
  let logError: jest.SpyInstance;
  const feedbackService = { create: jest.fn() };
  const billingService = {
    constructWebhookEvent: (rawBody: Buffer, signature: string) =>
      stripe.webhooks.constructEvent(rawBody, signature, WEBHOOK_SECRET),
    handleWebhookEvent: jest.fn(),
  };

  beforeAll(async () => {
    ({ app } = await createTestApp({
      controllers: [FeedbackController, BillingController, FailingController],
      providers: [
        { provide: FeedbackService, useValue: feedbackService },
        { provide: BillingService, useValue: billingService },
      ],
    }));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    feedbackService.create.mockResolvedValue({ id: 'feedback-1' });
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => logError.mockRestore());
  afterAll(() => app.close());

  /** POSTs the bytes as they are, without supertest encoding them. */
  const post = (
    path: string,
    body: Buffer | string,
    headers: Record<string, string> = {},
  ) =>
    request(app.getHttpServer())
      .post(path)
      .set({ 'Content-Type': 'application/json', ...headers })
      .serialize((data: unknown) => data as string)
      .send(body as string);

  const expectError = (
    res: request.Response,
    status: number,
    path: string,
    message: unknown = expect.any(String),
  ) => {
    expect(res.status).toBe(status);
    expect(res.body).toEqual({
      statusCode: status,
      message,
      error: STATUS_CODES[status],
      timestamp: expect.any(String),
      path,
    });
    expect(logError).not.toHaveBeenCalled();
  };

  const feedback = JSON.stringify({ rating: 5, message: 'Works well' });
  const large = JSON.stringify({ message: 'x'.repeat(200_000) });

  it.each([
    ['plain', feedback, {}],
    ['gzip', gzipSync(feedback), { 'Content-Encoding': 'gzip' }],
    ['deflate', deflateSync(feedback), { 'Content-Encoding': 'deflate' }],
  ])('reads a valid %s body', async (_name, body, headers) => {
    await post('/feedback', body, headers as Record<string, string>).expect(
      201,
    );
    expect(feedbackService.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ rating: 5, message: 'Works well' }),
    );
  });

  // The messages come from zlib ("incorrect header check"). They aren't
  // checked here because Jest runs tests in their own realm, where
  // http-errors doesn't recognize zlib's errors and swaps in its own message.
  it.each([
    ['garbage gzip', 'gzip', Buffer.from('not gzip')],
    ['truncated gzip', 'gzip', gzipSync(large).subarray(0, 60)],
    ['garbage deflate', 'deflate', Buffer.from('not deflate')],
    ['garbage brotli', 'br', Buffer.from('not brotli')],
  ])('answers 400 to %s', async (_name, encoding, body) => {
    const res = await post('/feedback', body, { 'Content-Encoding': encoding });
    expectError(res, 400, '/feedback');
    expect(feedbackService.create).not.toHaveBeenCalled();
  });

  it('answers 400 to a form body that does not decompress', async () => {
    const res = await post('/feedback', Buffer.from('not gzip'), {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Encoding': 'gzip',
    });
    expectError(res, 400, '/feedback');
  });

  it('answers 400 to malformed JSON', async () => {
    const res = await post('/feedback', '{"rating":');
    expectError(res, 400, '/feedback');
  });

  it('answers 415 to an unsupported content encoding', async () => {
    const res = await post('/feedback', feedback, {
      'Content-Encoding': 'compress',
    });
    expectError(
      res,
      415,
      '/feedback',
      'unsupported content encoding "compress"',
    );
  });

  it('answers 415 to an unsupported charset', async () => {
    const res = await post('/feedback', feedback, {
      'Content-Type': 'application/json; charset=klingon',
    });
    expectError(res, 415, '/feedback', 'unsupported charset "KLINGON"');
  });

  it.each([
    ['as sent', large, {}],
    ['once decompressed', gzipSync(large), { 'Content-Encoding': 'gzip' }],
  ])('answers 413 to a body too large %s', async (_name, body, headers) => {
    const res = await post(
      '/feedback',
      body,
      headers as Record<string, string>,
    );
    expectError(res, 413, '/feedback', 'request entity too large');
  });

  describe('connector report parser', () => {
    const auth = { Authorization: 'Bearer kk_test' };

    it('answers 400 to a body that does not decompress', async () => {
      const res = await post('/connectors/report', Buffer.from('not gzip'), {
        ...auth,
        'Content-Encoding': 'gzip',
      });
      expectError(res, 400, '/connectors/report');
    });

    it('answers 413 only past its 2 MB limit', async () => {
      // No such route in this app, so a body that was read ends in a 404
      await post('/connectors/report', large, auth).expect(404);
      const res = await post(
        '/connectors/report',
        JSON.stringify({ a: 'x'.repeat(2_200_000) }),
        auth,
      );
      expectError(res, 413, '/connectors/report');
    });
  });

  describe('probe report parser', () => {
    // 300 endpoints (Business) whose certificates have 100 names each, as an
    // older probe sends them: all in one report
    const full = JSON.stringify({
      results: Array.from({ length: 300 }, (_, i) => ({
        endpoint: { host: `host-${i}.example.com`, port: 443 },
        connection: { success: true, tlsVersion: 'TLS 1.3' },
        certificate: {
          subject: `CN=host-${i}.example.com`,
          sans: Array.from(
            { length: 100 },
            (_, n) => `service-${n}.customer-${i}.example.com`,
          ),
        },
      })),
    });

    it.each(['kk_test', 'kk_svc_test'])(
      'reads a report of 300 endpoints with key %s',
      async (key) => {
        // No such route in this app, so a body that was read ends in a 404
        await post('/probes/report', full, {
          Authorization: `Bearer ${key}`,
        }).expect(404);
      },
    );

    it('takes the scheme in any case, like authentication does', async () => {
      await post('/probes/report', full, {
        Authorization: 'bearer kk_test',
      }).expect(404);
    });

    it('answers 413 past 2 MB, and past 100 kB without a key', async () => {
      const tooLarge = await post(
        '/probes/report',
        JSON.stringify({ a: 'x'.repeat(2_200_000) }),
        { Authorization: 'Bearer kk_test' },
      );
      expectError(tooLarge, 413, '/probes/report');
      const noKey = await post('/probes/report', full);
      expectError(noKey, 413, '/probes/report');
    });
  });

  describe('Stripe webhook', () => {
    // Indented, so a re-serialized body would not match the signature
    const event = JSON.stringify({ id: 'evt_1', object: 'event' }, null, 2);
    const signature = () =>
      stripe.webhooks.generateTestHeaderString({
        payload: event,
        secret: WEBHOOK_SECRET,
      });

    it.each([
      ['plain', event, {}],
      ['gzip', gzipSync(event), { 'Content-Encoding': 'gzip' }],
    ])(
      'verifies the signature over a %s body',
      async (_name, body, headers) => {
        await post('/billing/webhook', body, {
          'Stripe-Signature': signature(),
          ...(headers as Record<string, string>),
        }).expect(201, { received: true });
        expect(billingService.handleWebhookEvent).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'evt_1' }),
        );
      },
    );

    it('answers 400 to a wrong signature or a broken body', async () => {
      await post('/billing/webhook', event, {
        'Stripe-Signature': 't=1,v1=00',
      }).expect(400);
      const res = await post('/billing/webhook', Buffer.from('not gzip'), {
        'Stripe-Signature': signature(),
        'Content-Encoding': 'gzip',
      });
      expectError(res, 400, '/billing/webhook');
      expect(billingService.handleWebhookEvent).not.toHaveBeenCalled();
    });

    it('answers 500 and logs when handling the event fails', async () => {
      billingService.handleWebhookEvent.mockRejectedValueOnce(
        SERVER_ERRORS.stripe,
      );
      await post('/billing/webhook', event, {
        'Stripe-Signature': signature(),
      }).expect(500);
      expect(logError).toHaveBeenCalledWith(
        'POST /billing/webhook',
        SERVER_ERRORS.stripe.stack,
      );
    });
  });

  it.each(Object.keys(SERVER_ERRORS))(
    'still answers 500 and logs a %s error thrown in a route',
    async (name) => {
      const res = await request(app.getHttpServer())
        .get(`/failing/${name}`)
        .expect(500);
      expect(res.body).toMatchObject({
        statusCode: 500,
        path: `/failing/${name}`,
      });
      expect(logError).toHaveBeenCalledWith(
        `GET /failing/${name}`,
        SERVER_ERRORS[name].stack,
      );
    },
  );
});
