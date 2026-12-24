import { join } from 'node:path';
import { DataSource } from 'typeorm';

/**
 * For tests against a real Postgres, at KK_TEST_DATABASE_URL (a throwaway
 * database; see funnel.postgres.spec.ts for running them locally).
 */
export const testDatabaseUrl = process.env.KK_TEST_DATABASE_URL;

/** Connects and runs every migration that hasn't run yet. */
export async function openTestDatabase(): Promise<DataSource> {
  const src = join(__dirname, '..', '..');
  const ds = new DataSource({
    type: 'postgres',
    url: testDatabaseUrl,
    entities: [join(src, '**', '*.entity.ts')],
    migrations: [join(src, 'migrations', '*.ts')],
  });
  await ds.initialize();
  await ds.runMigrations();
  return ds;
}

/** Deletes every account and everything that belongs to one. */
export async function clearTestDatabase(ds: DataSource): Promise<void> {
  await ds.query('TRUNCATE "user" CASCADE');
}
