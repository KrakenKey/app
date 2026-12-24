import * as acme from 'acme-client';
import axios, { type AxiosError, type InternalAxiosRequestConfig } from 'axios';

/** The longest `Retry-After` of a rate-limited CA request that is waited out. */
export const MAX_RETRY_AFTER_SECONDS = 120;
/** How long one request to the CA may take. */
export const ACME_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Keeps one certificate's CA requests from holding a worker slot for hours.
 *
 * acme-client waits out the `Retry-After` of a 429 whatever its length, up
 * to five times, and sets no request timeout. A limit on the whole account
 * clears within a minute and is worth waiting for. The limits on one
 * certificate or domain last for hours or days: those responses are handed
 * back at once, so the job fails with the CA's message.
 */
export function limitAcmeWaits(client: typeof acme.axios = acme.axios): void {
  const send = axios.getAdapter('http');
  client.defaults.timeout = ACME_REQUEST_TIMEOUT_MS;
  client.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    try {
      return await send(config);
    } catch (err) {
      const { response } = err as AxiosError;
      if (
        response?.status === 429 &&
        retryAfterSeconds(response.headers['retry-after']) >
          MAX_RETRY_AFTER_SECONDS
      ) {
        // acme-client counts its retries here: this was the last one
        Object.assign(config, { retryAttempt: Number.MAX_SAFE_INTEGER - 1 });
      }
      throw err;
    }
  };
}

/** `Retry-After` is a number of seconds or an HTTP date (RFC 9110). */
function retryAfterSeconds(header: unknown): number {
  if (typeof header !== 'string') return 0;
  if (/^\d+$/.test(header.trim())) return parseInt(header, 10);
  const at = Date.parse(header);
  return Number.isNaN(at) ? 0 : (at - Date.now()) / 1000;
}
