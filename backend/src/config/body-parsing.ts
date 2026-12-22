import type { INestApplication, NestApplicationOptions } from '@nestjs/common';
import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * How the API reads request bodies. Shared by main.ts and the e2e tests, so
 * the tests parse bodies the way production does.
 *
 * rawBody keeps the unparsed bytes on `req.rawBody`; the Stripe webhook
 * verifies its signature over them.
 */
export const BODY_PARSING_OPTIONS: NestApplicationOptions = { rawBody: true };

/** Registers the larger JSON body limit of the connector report routes. */
export function useConnectorBodyParser(app: INestApplication): void {
  // Connector status reports can list up to 500 certificates with 50
  // targets each, so POST /connectors/report takes bodies up to 2 MB
  // instead of the 100 kB default. Only requests carrying a user API key
  // (the only credential the route accepts) get the larger parser; anything
  // else falls through to Nest's own 100 kB parser and is then refused by
  // the guard. The key itself is only checked after parsing (middleware
  // runs before guards), so a request with a made-up `kk_` key can still
  // make the API read and parse up to 2 MB before it is refused.
  //
  // Nest's parser runs later and skips a body that is already read. The
  // named wrapper matters: Nest skips registering its global JSON parser
  // when it finds a middleware named `jsonParser`, which would leave every
  // other route without a parsed body.
  //
  // PUT /connectors/config (the connector's config summary, with the same
  // certificate and target limits) gets the same parser.
  const reportBodyParser = json({ limit: '2mb' });
  const connectorBody = (method: string) =>
    function connectorReportBody(
      req: Request,
      res: Response,
      next: NextFunction,
    ) {
      const auth = req.headers.authorization;
      if (
        req.method !== method ||
        !auth?.startsWith('Bearer kk_') ||
        auth.startsWith('Bearer kk_svc_')
      ) {
        next();
        return;
      }
      reportBodyParser(req, res, next);
    };
  app.use('/connectors/report', connectorBody('POST'));
  app.use('/connectors/config', connectorBody('PUT'));
}
