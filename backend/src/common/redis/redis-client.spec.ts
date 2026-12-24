import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { EventEmitter } from 'node:events';
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net';
import { isOutageError } from '../outage';
import { assertQueueAvailable, FailFastQueue } from './fail-fast-queue';
import { createRedis, logOutages, REDIS_TIMEOUT_MS } from './redis-client';

const config = (port: number) =>
  new ConfigService({ KK_BULLMQ_HOST: '127.0.0.1', KK_BULLMQ_PORT: port });

const failure = async (promise: Promise<unknown>) => {
  const start = Date.now();
  const err: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  return { err, ms: Date.now() - start };
};

/** Enough for ioredis to connect. */
const answerHandshake = (command: string): string | undefined =>
  /\r\ninfo\r\n/.test(command) ? '$0\r\n\r\n' : '+OK\r\n';

describe('Redis connections during an outage', () => {
  let server: Server;
  let port: number;
  const sockets = new Set<Socket>();
  let onData: (command: string) => string | undefined;

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    onData = answerHandshake;
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('data', (data) => {
        // Each command starts with its number of arguments; many can arrive at once
        for (const command of data
          .toString()
          .toLowerCase()
          .split(/^\*\d+\r\n/m)) {
          const answer = command && onData(command);
          if (answer) socket.write(answer);
        }
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(() => {
    sockets.forEach((socket) => socket.destroy());
    sockets.clear();
    server.close();
    jest.restoreAllMocks();
  });

  it('logs an outage of several connections once', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const log = jest.spyOn(Logger.prototype, 'log');
    const [a, b] = [new EventEmitter(), new EventEmitter()];
    logOutages(a);
    logOutages(b);
    const err = new Error('connect ECONNREFUSED');

    for (let i = 0; i < 5; i++) {
      a.emit('error', err);
      b.emit('error', err);
    }
    expect(warn).toHaveBeenCalledTimes(1);

    a.emit('ready');
    expect(log).not.toHaveBeenCalled();
    b.emit('ready');
    expect(log).toHaveBeenCalledTimes(1);

    a.emit('error', err);
    expect(warn).toHaveBeenCalledTimes(2);
    a.emit('ready');
  });

  it('gives up on a server that does not answer, then fails at once', async () => {
    const redis = createRedis(config(port));
    await new Promise((ready) => redis.once('ready', ready));
    onData = () => undefined;

    const first = await failure(redis.get('key'));
    expect(isOutageError(first.err)).toBe(true);
    expect(first.ms).toBeLessThan(REDIS_TIMEOUT_MS + 500);

    const second = await failure(redis.get('key'));
    expect(isOutageError(second.err)).toBe(true);
    expect(second.ms).toBeLessThan(100);

    onData = answerHandshake;
    await new Promise((ready) => redis.once('ready', ready));
    await expect(redis.get('key')).resolves.toBe('OK');
    redis.disconnect();
  });

  it('fails queue commands at once when Redis was never up', async () => {
    const free = createServer();
    await new Promise<void>((done) => free.listen(0, '127.0.0.1', done));
    const { port: unused } = free.address() as AddressInfo;
    await new Promise((done) => free.close(done));

    const connection = { host: '127.0.0.1', port: unused };
    const queue = new FailFastQueue('test', { connection });
    // Nothing else listens here
    queue.on('error', () => undefined);

    for (const command of [
      queue.add('job', {}),
      queue.remove('job'),
      assertQueueAvailable(queue as Queue),
    ]) {
      const { err, ms } = await failure(command);
      expect(isOutageError(err)).toBe(true);
      expect(ms).toBeLessThan(500);
    }
    // Workers are created with these and must wait for Redis
    expect(queue.opts.connection).toEqual(connection);
    await queue.close().catch(() => undefined);
    await queue.disconnect().catch(() => undefined);
  });

  it('has a working queue after Redis went away while it connected', async () => {
    let infos = 0;
    onData = (command) => {
      if (!/\r\ninfo\r\n/.test(command)) return '+OK\r\n';
      // The first is ioredis' ready check, the second BullMQ's version check
      if (++infos === 2) {
        sockets.forEach((socket) => socket.destroy());
        return undefined;
      }
      const info = 'redis_version:7.2.0\r\n';
      return `$${info.length}\r\n${info}\r\n`;
    };
    const queue = new FailFastQueue('test', {
      connection: { host: '127.0.0.1', port },
    });
    queue.on('error', () => undefined);

    await queue.waitUntilReady();
    await expect(queue.client).resolves.toBeDefined();
    expect(infos).toBeGreaterThan(2);
    await queue.disconnect();
  });
});
