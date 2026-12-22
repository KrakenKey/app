import { AddFunnelMilestones1792500000000 } from '../migrations/1792500000000-AddFunnelMilestones';

// Kept here, not next to the migrations: TypeORM loads every file in
// src/migrations as a migration. What the backfill writes is covered by
// funnel.postgres.spec.ts, which needs a database.
async function statements(direction: 'up' | 'down'): Promise<string[]> {
  const queries: string[] = [];
  const query = jest.fn((sql: string) => {
    queries.push(sql);
    return Promise.resolve([]);
  });
  await new AddFunnelMilestones1792500000000()[direction]({ query } as never);
  return queries;
}

describe('AddFunnelMilestones migration', () => {
  // Live queries lock "domain" and then "user" (an insert into "domain"
  // checks its foreign key last). The other order deadlocks with them.
  it.each(['up', 'down'] as const)(
    'locks "domain" before "user" in %s()',
    async (direction) => {
      const queries = await statements(direction);
      const domain = queries.findIndex((q) => /ALTER TABLE "domain"/.test(q));
      const user = queries.findIndex((q) =>
        /ALTER TABLE "user"|REFERENCES "user"|DROP TABLE IF EXISTS "funnel_events"/.test(
          q,
        ),
      );
      expect(queries[0]).toBe(`SET LOCAL lock_timeout = '5s'`);
      expect(domain).toBe(1);
      expect(user).toBeGreaterThan(domain);
    },
  );
});
