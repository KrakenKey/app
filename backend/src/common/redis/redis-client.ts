import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import Redis, { type RedisOptions } from 'ioredis';

/** Redis counts as down when it takes longer than this to answer. */
export const REDIS_TIMEOUT_MS = 1_000;

/**
 * Makes commands fail instead of wait when Redis is down. The connection
 * remembers the outage: a command gets an error at once unless the
 * connection is ready, so only a request that catches Redis failing pays
 * REDIS_TIMEOUT_MS. It reconnects by itself, at least every two seconds.
 */
export const FAIL_FAST = {
  connectTimeout: REDIS_TIMEOUT_MS * 2,
  // Closes a connection whose server accepts commands but doesn't answer
  socketTimeout: REDIS_TIMEOUT_MS,
  enableOfflineQueue: false,
  // Fails commands in flight when the connection closes. Sending them again
  // later could apply one its caller has given up on.
  maxRetriesPerRequest: 0,
  retryStrategy: (attempt: number) => Math.min(attempt * 100, 2_000),
} satisfies RedisOptions;

/** Where Redis is: the same server for BullMQ and everything else. */
export function redisServer(config: ConfigService) {
  return {
    host: config.get<string>('KK_BULLMQ_HOST', 'localhost'),
    port: parseInt(config.get('KK_BULLMQ_PORT', '6379')),
    password: config.get<string>('KK_BULLMQ_PASSWORD', '') || undefined,
  };
}

/** A connection for anything but BullMQ. See FAIL_FAST. */
export function createRedis(
  config: ConfigService,
  options: RedisOptions = {},
): Redis {
  const redis = new Redis({ ...redisServer(config), ...FAIL_FAST, ...options });
  logOutages(redis);
  return redis;
}

/** Connections that are down, so an outage is logged once for all of them. */
const down = new Set<object>();
const logger = new Logger('Redis');

/** An ioredis client, or the connection of a BullMQ queue. */
interface Connection {
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'ready' | 'end', listener: () => void): unknown;
}

/**
 * Logs one line when Redis goes away and one when every connection is back.
 * Also the 'error' listener each connection needs: ioredis prints every
 * failed attempt to reconnect without one.
 */
export function logOutages(connection: Connection): void {
  connection.on('error', (err) => {
    if (down.size === 0) {
      logger.warn(
        `Redis is unavailable: ${err.message}. Rate limits are counted in this process, and requests that need Redis get a 503.`,
      );
    }
    down.add(connection);
  });
  connection.on('ready', () => {
    if (down.delete(connection) && down.size === 0) {
      logger.log('Redis is available again');
    }
  });
  connection.on('end', () => down.delete(connection));
}
