import { DataSource } from 'typeorm';

/**
 * Runs every migration on an empty Postgres and compares the result with the
 * entities. Skipped unless KK_TEST_DATABASE_URL points at a throwaway database;
 * CI sets it (see funnel.postgres.spec.ts for running it locally).
 */
const url = process.env.KK_TEST_DATABASE_URL;
const describeWithPostgres = url ? describe : describe.skip;

describeWithPostgres('migrations on Postgres', () => {
  let ds: DataSource;
  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      url,
      entities: [__dirname + '/../../**/*.entity.ts'],
      migrations: [__dirname + '/../../migrations/*.ts'],
    });
    await ds.initialize();
    await ds.runMigrations();
  }, 60_000);
  afterAll(() => ds?.destroy());

  // Constraint and index names differ (the migrations name them by hand), so
  // this looks at tables, columns and types only.
  it('create every table and column the entities describe', async () => {
    const { upQueries } = await ds.driver.createSchemaBuilder().log();
    const changes = upQueries
      .map(({ query }) => query)
      .filter((query) => !/ (ADD|DROP) CONSTRAINT |^DROP INDEX /.test(query));
    expect(changes).toEqual([]);
  });

  it('give foreign keys the ON DELETE rule the entities describe', async () => {
    const rows: { key: string; rule: string }[] = await ds.query(`
      SELECT c.conrelid::regclass::text || '.' || a.attname AS key,
             CASE c.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL'
               WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END AS rule
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f'`);
    const actual = new Map(
      rows.map(({ key, rule }) => [key.replaceAll('"', ''), rule]),
    );
    const expected = ds.entityMetadatas.flatMap((entity) =>
      entity.foreignKeys.map((fk) => [
        `${entity.tableName}.${fk.columnNames[0]}`,
        fk.onDelete ?? 'NO ACTION',
      ]),
    );
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.map(([key]) => [key, actual.get(key)])).toEqual(expected);
  });

  it('keep an organization whose owner is being deleted', async () => {
    const qr = ds.createQueryRunner();
    await qr.startTransaction();
    try {
      await qr.query(
        `INSERT INTO "user" ("id", "username", "email", "groups") VALUES ('o', 'o', 'o@example.com', '{}')`,
      );
      await qr.query(
        `INSERT INTO "organization" ("name", "ownerId") VALUES ('Acme', 'o')`,
      );
      await expect(
        qr.query(`DELETE FROM "user" WHERE "id" = 'o'`),
      ).rejects.toThrow(/FK_organization_ownerId/);
    } finally {
      await qr.rollbackTransaction();
      await qr.release();
    }
  });
});
