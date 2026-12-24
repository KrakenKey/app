import type { INestApplication, NestApplicationOptions } from '@nestjs/common';
import { bearerToken, isServiceKey, isUserApiKey } from '../auth/bearer-token';
import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * How the API reads request bodies. Shared by main.ts and the e2e tests, so
 * the tests parse bodies the way production does.
 *
 * rawBody keeps the unparsed bytes on `req.rawBody`; the Stripe webhook
 * verifies its signature over them.
 */
export const BODY_PARSING_OPTIONS: NestApplicationOptions = { rawBody: true };

/** Body limit of the routes that take large reports. */
const REPORT_BODY_LIMIT = '2mb';

/** Routes with the larger limit, and whether they accept a service key. */
const LARGE_BODY_ROUTES = [
  // Status reports list up to 500 certificates with 50 targets each, and the
  // config summary has the same limits.
  { method: 'POST', path: '/connectors/report', serviceKey: false },
  { method: 'PUT', path: '/connectors/config', serviceKey: false },
  // One report holds every endpoint due at once: up to 300 for a connected
  // probe on Business. A result is about 0.7 kB plus its certificate's names,
  // which are 3 to 6 kB for a certificate with 100 of them, so 300 results
  // need up to about 2 MB. Newer probes send smaller reports; this is for
  // the ones already installed.
  { method: 'POST', path: '/probes/report', serviceKey: true },
];

/**
 * Registers the larger JSON body limit of the connector and probe report
 * routes; every other route keeps the 100 kB default.
 */
export function useReportBodyParser(app: INestApplication): void {
  // Only requests carrying a key the route can accept get the larger parser;
  // anything else falls through to Nest's own 100 kB parser and is then
  // refused by the guard. The key itself is only checked after parsing
  // (middleware runs before guards), so a request with a made-up `kk_` key
  // can still make the API read and parse up to 2 MB before it is refused.
  //
  // Nest's parser runs later and skips a body that is already read. The
  // named wrapper matters: Nest skips registering its global JSON parser
  // when it finds a middleware named `jsonParser`, which would leave every
  // other route without a parsed body.
  const reportBodyParser = json({ limit: REPORT_BODY_LIMIT });
  for (const { method, path, serviceKey } of LARGE_BODY_ROUTES) {
    app.use(
      path,
      function largeReportBody(
        req: Request,
        res: Response,
        next: NextFunction,
      ) {
        const token = bearerToken(req.headers.authorization);
        if (
          req.method !== method ||
          !(isUserApiKey(token) || (serviceKey && isServiceKey(token)))
        ) {
          next();
          return;
        }
        reportBodyParser(req, res, next);
      },
    );
  }
}
