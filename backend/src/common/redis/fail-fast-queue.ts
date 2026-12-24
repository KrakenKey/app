import { BullModule } from '@nestjs/bullmq';
import { Queue, type QueueOptions } from 'bullmq';
import type Redis from 'ioredis';
import { FAIL_FAST, logOutages } from './redis-client';

/** Redis has not answered since this process started. */
export class RedisUnavailableError extends Error {
  constructor() {
    super('Redis is unavailable');
    this.name = 'RedisUnavailableError';
  }
}

/**
 * The queue class behind every @InjectQueue (see registerQueue): adding or
 * reading jobs fails at once while Redis is down (see FAIL_FAST) instead of
 * waiting for it.
 *
 * Workers do wait for Redis, so that a job that finishes during an outage is
 * still recorded. @nestjs/bullmq creates them with the `connection` in the
 * queue's options, so those keep the plain one.
 */
export class FailFastQueue extends Queue {
  /** Not set yet while the constructor of Queue runs. */
  private readonly built = true;

  constructor(name: string, opts: QueueOptions) {
    super(name, {
      ...opts,
      connection: {
        ...opts.connection,
        ...FAIL_FAST,
        // BullMQ sets its connection up once. If a command of that failed,
        // the queue would stay unusable, also after Redis is back.
        maxRetriesPerRequest: null,
      } as typeof opts.connection,
    });
    super.client.then(
      (client) => {
        (client as unknown as Redis).options.maxRetriesPerRequest =
          FAIL_FAST.maxRetriesPerRequest;
      },
      () => undefined, // closed before Redis was up
    );
    this.opts.connection = opts.connection;
    // Its scripts keep the client from the constructor, which waits for Redis
    const { queue } = this.scripts as unknown as { queue: object };
    Object.defineProperty(queue, 'client', { get: () => this.client });
    logOutages(this.connection);
  }

  /** BullMQ waits here until the first connection succeeds, however long. */
  get client() {
    return !this.built || this.connection.status === 'ready'
      ? super.client
      : Promise.reject(new RedisUnavailableError());
  }

  waitUntilReady() {
    return super.client;
  }
}

/** Fails with an outage error (503) when jobs can't be added right now. */
export async function assertQueueAvailable(queue: Queue): Promise<void> {
  await queue.getJobCounts('active');
}

/** BullModule.registerQueue, for FailFastQueue. */
export function registerQueue(
  ...options: Parameters<typeof BullModule.registerQueue>
) {
  // Read when a module is defined, so it can't be set once in AppModule
  BullModule.queueClass = FailFastQueue;
  return BullModule.registerQueue(...options);
}
