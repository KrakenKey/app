import { QueryFailedError } from 'typeorm';
import { RedisUnavailableError } from './redis/fail-fast-queue';
import { isOutageError } from './outage';

const error = (message: string, props: object = {}) =>
  Object.assign(new Error(message), props);
const refused = () =>
  error('connect ECONNREFUSED 10.0.0.5:5432', {
    code: 'ECONNREFUSED',
    syscall: 'connect',
  });

describe('isOutageError', () => {
  it.each([
    ['a refused connection', refused()],
    [
      'a host name that does not resolve',
      error('getaddrinfo ENOTFOUND db', {
        code: 'ENOTFOUND',
        syscall: 'getaddrinfo',
      }),
    ],
    ['every address refused', new AggregateError([refused(), refused()])],
    ['a query cut off', error('Connection terminated unexpectedly')],
    [
      'no database connection in time',
      error('timeout exceeded when trying to connect'),
    ],
    ['Postgres shutting down', error('terminating', { code: '57P01' })],
    ['Postgres starting up', error('starting up', { code: '57P03' })],
    ['too many connections', error('too many clients', { code: '53300' })],
    [
      'an outage during a query',
      new QueryFailedError('SELECT 1', [], error('bye', { code: '57P01' })),
    ],
    [
      'a Redis connection that is not ready',
      error("Stream isn't writeable and enableOfflineQueue options is false"),
    ],
    ['a Redis command cut off', error('Connection is closed.')],
    ['a queue that never connected', new RedisUnavailableError()],
  ])('recognizes %s', (_name, err) => {
    expect(isOutageError(err)).toBe(true);
  });

  it.each([
    [
      'a query with an error',
      new QueryFailedError('SELEC', [], error('syntax', { code: '42601' })),
    ],
    [
      'a unique violation',
      new QueryFailedError('INSERT', [], error('dup', { code: '23505' })),
    ],
    [
      'a failed HTTP request to another service',
      error('connect ECONNREFUSED', {
        code: 'ECONNREFUSED',
        isAxiosError: true,
      }),
    ],
    ['a bug', new TypeError('x is undefined')],
    ['an empty AggregateError', new AggregateError([])],
    ['nothing', undefined],
  ])('does not take %s for one', (_name, err) => {
    expect(isOutageError(err)).toBe(false);
  });
});
