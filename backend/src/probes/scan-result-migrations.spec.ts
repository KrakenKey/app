import { AddScanResultKeyExchange1792100000000 } from '../migrations/1792100000000-AddScanResultKeyExchange';

// Kept here, not next to the migrations: TypeORM loads every file in
// src/migrations as a migration.
function runner() {
  const queries: string[] = [];
  return {
    queries,
    query: jest.fn(async (sql: string) => {
      queries.push(sql);
      return [];
    }),
  };
}

describe('AddScanResultKeyExchange migration', () => {
  it('only adds nullable columns', async () => {
    const qr = runner();
    await new AddScanResultKeyExchange1792100000000().up(qr as any);
    const sql = qr.queries.join('\n');
    expect(qr.queries[0]).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(sql).toContain(
      'ADD COLUMN IF NOT EXISTS "keyExchange" character varying(64)',
    );
    expect(sql).toContain(
      'ADD COLUMN IF NOT EXISTS "certKeyCurve" character varying(32)',
    );
    // Nothing the previous release relies on is changed or removed.
    expect(sql).not.toMatch(/NOT NULL|DROP|RENAME|ALTER COLUMN|DEFAULT/);
  });

  it('drops what it added', async () => {
    const qr = runner();
    await new AddScanResultKeyExchange1792100000000().down(qr as any);
    const sql = qr.queries.join('\n');
    expect(sql).toContain('DROP COLUMN IF EXISTS "keyExchange"');
    expect(sql).toContain('DROP COLUMN IF EXISTS "certKeyCurve"');
  });
});
