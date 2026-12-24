import * as crypto from 'crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { KEY_HASH_MAX_WAITING, KeyHasher } from './key-hasher';

jest.mock('crypto', () => {
  const actual = jest.requireActual<typeof import('crypto')>('crypto');
  return { ...actual, scrypt: jest.fn(actual.scrypt) };
});

const SALT = 'test-salt';
const expected = (raw: string) =>
  crypto.scryptSync(raw, SALT, 64).toString('hex');

const scrypt = crypto.scrypt as unknown as jest.Mock;

describe('KeyHasher', () => {
  let hasher: KeyHasher;
  /** Finishes the hash that is running. */
  let finish: (() => void)[];

  /** Makes every hash wait until the test finishes it. */
  function holdHashes() {
    scrypt.mockImplementation(((
      raw: string,
      _salt: string,
      _length: number,
      done: (err: Error | null, key: Buffer) => void,
    ) => {
      finish.push(() => done(null, Buffer.from(raw)));
    }) as any);
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const hex = (raw: string) => Buffer.from(raw).toString('hex');

  beforeEach(() => {
    finish = [];
    scrypt
      .mockReset()
      .mockImplementation(
        jest.requireActual<typeof import('crypto')>('crypto').scrypt,
      );
    hasher = new KeyHasher(() => SALT);
  });

  it('gives the same hash as the stored ones', async () => {
    expect(await hasher.hash('kk_a')).toBe(expected('kk_a'));
  });

  it('rejects when the salt is missing', async () => {
    const broken = new KeyHasher(() => {
      throw new Error('not set');
    });
    await expect(broken.hash('kk_a')).rejects.toThrow('not set');
  });

  it('leaves the event loop free while hashing', async () => {
    let done = false;
    const pending = hasher.hash('kk_a').then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    await pending;
  });

  it('hashes a key once, also for concurrent requests', async () => {
    const all = await Promise.all([
      hasher.hash('kk_a'),
      hasher.hash('kk_a'),
      hasher.hash('kk_a'),
    ]);
    expect(new Set(all).size).toBe(1);
    await hasher.hash('kk_a');
    expect(scrypt).toHaveBeenCalledTimes(1);
  });

  it('runs one at a time and limits how many wait', async () => {
    holdHashes();
    const running = hasher.hash('kk_running');
    const waiting = Array.from({ length: KEY_HASH_MAX_WAITING }, (_, i) =>
      hasher.hash(`kk_${i}`),
    );
    await settle();
    expect(scrypt).toHaveBeenCalledTimes(1);

    await expect(hasher.hash('kk_extra')).rejects.toThrow(
      ServiceUnavailableException,
    );

    for (let i = 0; i <= KEY_HASH_MAX_WAITING; i++) {
      finish.shift()!();
      await settle();
    }
    expect(await running).toBe(hex('kk_running'));
    expect(await waiting[0]).toBe(hex('kk_0'));
    await Promise.all(waiting);

    // There is room again
    const later = hasher.hash('kk_extra');
    await settle();
    finish.shift()!();
    expect(await later).toBe(hex('kk_extra'));
  });

  it('answers at once for a known key while the queue is full', async () => {
    holdHashes();
    hasher.remember('kk_known', 'stored');
    const others = Array.from({ length: KEY_HASH_MAX_WAITING + 1 }, (_, i) =>
      hasher.hash(`kk_${i}`),
    );
    await settle();
    expect(await hasher.hash('kk_known')).toBe('stored');

    for (let i = 0; i <= KEY_HASH_MAX_WAITING; i++) {
      finish.shift()!();
      await settle();
    }
    await Promise.all(others);
  });

  it('keeps known keys however many unknown ones follow', async () => {
    scrypt.mockImplementation(((
      raw: string,
      _salt: string,
      _length: number,
      done: (err: Error | null, key: Buffer) => void,
    ) => done(null, Buffer.from(raw))) as any);
    hasher.remember('kk_known', 'stored');
    for (let i = 0; i < 2000; i++) await hasher.hash(`kk_${i}`);
    expect(await hasher.hash('kk_known')).toBe('stored');
  });

  it("takes the API's own new keys first, also when the queue is full", async () => {
    holdHashes();
    const running = hasher.hash('kk_running');
    const waiting = Array.from({ length: KEY_HASH_MAX_WAITING }, (_, i) =>
      hasher.hash(`kk_${i}`),
    );
    const own = hasher.hash('kk_new', { own: true });
    await settle();
    finish.shift()!();
    await settle();
    expect(scrypt.mock.calls[1][0]).toBe('kk_new');
    while (finish.length) {
      finish.shift()!();
      await settle();
    }
    expect(await own).toBe(hex('kk_new'));
    await Promise.all([running, ...waiting]);
  });

  it('asks again before hashing a key that had to wait, and moves on if refused', async () => {
    holdHashes();
    const beforeHash = jest.fn().mockRejectedValue(new Error('locked out'));
    const first = hasher.hash('kk_first', { beforeHash });
    const refused = hasher.hash('kk_refused', { beforeHash });
    const last = hasher.hash('kk_last');
    const refusal = expect(refused).rejects.toThrow('locked out');
    await settle();
    expect(beforeHash).not.toHaveBeenCalled(); // the first one didn't wait
    finish.shift()!();
    await refusal;
    await settle();
    finish.shift()!();
    expect(await first).toBe(hex('kk_first'));
    expect(await last).toBe(hex('kk_last'));
    expect(scrypt).toHaveBeenCalledTimes(2);
  });

  it('frees the turn when hashing fails', async () => {
    scrypt.mockImplementationOnce(((
      _raw: string,
      _salt: string,
      _length: number,
      done: (err: Error | null) => void,
    ) => done(new Error('out of memory'))) as any);
    await expect(hasher.hash('kk_a')).rejects.toThrow('out of memory');
    expect(await hasher.hash('kk_a')).toBe(expected('kk_a'));
  });
});
