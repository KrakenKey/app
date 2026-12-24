import { DataSource } from 'typeorm';
import { User } from './user.entity';
import { Organization } from '../../organizations/entities/organization.entity';

/** Loads the entity metadata without connecting to a database. */
async function offlineDataSource(): Promise<DataSource> {
  const ds = new DataSource({
    type: 'postgres',
    entities: [__dirname + '/../../**/*.entity.ts'],
  });
  await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
  return ds;
}

describe('User entity', () => {
  // GET /users/:id and the members of GET /organizations/:id return User
  // rows as they are loaded, so a column selected by default is public to
  // every member of the organization.
  it('does not select the operator-only funnel columns by default', async () => {
    const ds = await offlineDataSource();
    const user = ds.getRepository(User).createQueryBuilder('u').getSql();
    const org = ds
      .getRepository(Organization)
      .createQueryBuilder('o')
      .leftJoinAndSelect('o.members', 'm')
      .getSql();

    for (const sql of [user, org]) {
      expect(sql).toContain('"firstCertIssuedAt"');
      expect(sql).not.toMatch(
        /firstDomainVerifiedAt|firstCertRenewedAt|firstPaidAt|isInternal|signupSource/,
      );
    }
  });
});
