import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { User } from '../../users/entities/user.entity';

/**
 * Advisory lock namespace ("KKPL") for plan limit checks, taken per account
 * (organization or user) so two requests can't both pass the count and
 * insert past the limit. Distinct from the renewal queue's namespace.
 */
export const PLAN_LIMIT_LOCK_NAMESPACE = 0x4b4b504c;

/** Longest wait for the per-account lock. */
const LOCK_WAIT = '5s';

/** Postgres lock_not_available, raised when lock_timeout runs out. */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Runs `work` in a transaction that holds the lock of the user's account:
 * their organization, or the user alone. `userIds` are the account's
 * members, read under the lock; plan limits are counted across them.
 *
 * Whatever needs another connection (the plan, Stripe, Redis) belongs
 * before the call, and everything in `work` goes through its manager: a
 * second pool connection taken while holding the lock could exhaust the
 * pool under load.
 */
export async function underAccountLock<T>(
  outer: EntityManager,
  userId: string,
  work: (manager: EntityManager, userIds: string[]) => Promise<T>,
): Promise<T> {
  const user = await outer.getRepository(User).findOne({
    where: { id: userId },
    select: { id: true, organizationId: true },
  });
  const organizationId = user?.organizationId ?? null;
  return outer.transaction(async (manager) => {
    await lockAccount(
      manager,
      organizationId ? `org:${organizationId}` : `user:${userId}`,
    );
    const userIds = organizationId
      ? (
          await manager.getRepository(User).find({
            where: { organizationId },
            select: { id: true },
          })
        ).map((u) => u.id)
      : [userId];
    return work(manager, userIds);
  });
}

/**
 * Takes the per-account lock, waiting at most LOCK_WAIT. A request that
 * can't get it in time is told to retry instead of holding a connection.
 */
export async function lockAccount(
  manager: EntityManager,
  key: string,
): Promise<void> {
  await manager.query(`SET LOCAL lock_timeout = '${LOCK_WAIT}'`);
  try {
    await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
      PLAN_LIMIT_LOCK_NAMESPACE,
      key,
    ]);
  } catch (err) {
    if ((err as { code?: string }).code === LOCK_NOT_AVAILABLE) {
      throw new ConflictException(
        'Another change to this account is in progress. Try again in a moment.',
      );
    }
    throw err;
  }
}
