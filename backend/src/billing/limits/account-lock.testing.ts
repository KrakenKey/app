import type { EntityManager } from 'typeorm';

/**
 * An EntityManager for unit tests of code that runs underAccountLock():
 * transactions run at once, without a lock, on the given mock repositories.
 */
export function mockManager(
  ...repos: [entity: unknown, repo: unknown][]
): EntityManager {
  const byEntity = new Map(repos);
  const manager = {
    query: () => Promise.resolve([]),
    getRepository: (entity: unknown) =>
      byEntity.get(entity) ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
      },
    transaction: (work: (m: unknown) => Promise<unknown>) => work(manager),
  };
  return manager as unknown as EntityManager;
}
