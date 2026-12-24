import { QueryFailedError } from 'typeorm';

/** How long clients are asked to wait after a 503 (seconds). */
export const OUTAGE_RETRY_AFTER_SECONDS = 5;

const SOCKET_ERRORS = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);

/**
 * Postgres is stopping, starting or out of connections: admin_shutdown,
 * crash_shutdown, cannot_connect_now, too_many_connections, and any
 * connection_exception (class 08).
 */
const POSTGRES_ERRORS = /^(57P01|57P02|57P03|53300|08\w{3})$/;

/** Errors of pg, pg-pool and ioredis that have no code. */
const MESSAGES = [
  /^Connection terminated/,
  /^Client has encountered a connection error/,
  /^timeout exceeded when trying to connect/,
  /^Stream isn't writeable and enableOfflineQueue/,
  /^Connection is closed/,
  /^Command aborted due to connection close/,
];
const NAMES = [
  'MaxRetriesPerRequestError',
  'RedisUnavailableError',
  'SignInUnavailableError',
];

/**
 * Whether an error means that Postgres, Redis or the sign-in service can't be
 * reached, rather than that they refused a query, command or session.
 *
 * A bare socket error counts too. HTTP clients wrap theirs, so one that gets
 * here unwrapped comes from a database connection.
 */
export function isOutageError(err: unknown): boolean {
  if (err instanceof QueryFailedError) return isOutageError(err.driverError);
  // Node tried several addresses of the host
  if (err instanceof AggregateError) {
    return err.errors.length > 0 && err.errors.every(isOutageError);
  }
  if (!(err instanceof Error)) return false;
  const { code, syscall } = err as NodeJS.ErrnoException;
  if (code && syscall && SOCKET_ERRORS.has(code)) return true;
  if (code && POSTGRES_ERRORS.test(code)) return true;
  return NAMES.includes(err.name) || MESSAGES.some((m) => m.test(err.message));
}
