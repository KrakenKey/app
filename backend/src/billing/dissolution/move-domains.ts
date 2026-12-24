import { In, type EntityManager } from 'typeorm';
import { Domain } from '../../domains/entities/domain.entity';
import { UserApiKey } from '../../auth/entities/user-api-key.entity';
import { GithubOidcTrust } from '../../auth/entities/github-oidc-trust.entity';
import { Connector } from '../../connectors/entities/connector.entity';

/** Everything that can be limited to domains by id. */
const LIMITED_TO_DOMAINS = [UserApiKey, Connector, GithubOidcTrust];

/**
 * Gives the members' domains to the organization's owner. A user has a
 * hostname only once (UQ_domain_userId_hostname), so where the owner and
 * members, or two members, added the same one, a single row is kept: a
 * verified one if there is any, then the owner's, then the oldest. Keys,
 * connectors and GitHub trust policies limited to a dropped row are pointed
 * at the kept one. Certificates don't refer to domain rows.
 *
 * Run in a transaction.
 */
export async function moveDomainsToOwner(
  manager: EntityManager,
  ownerId: string,
  memberIds: string[],
): Promise<void> {
  const domains = await manager.find(Domain, {
    where: { userId: In([ownerId, ...memberIds]) },
    order: { createdAt: 'ASC', id: 'ASC' },
    lock: { mode: 'pessimistic_write' },
  });
  const rank = (d: Domain) =>
    (d.isVerified ? 0 : 2) + (d.userId === ownerId ? 0 : 1);

  const kept = new Map<string, Domain>();
  for (const domain of domains) {
    const current = kept.get(domain.hostname);
    if (!current || rank(domain) < rank(current)) {
      kept.set(domain.hostname, domain);
    }
  }

  for (const domain of domains) {
    const keep = kept.get(domain.hostname)!;
    if (keep.id === domain.id) continue;
    for (const entity of LIMITED_TO_DOMAINS) {
      const table = manager.connection.getMetadata(entity).tablePath;
      await manager.query(
        `UPDATE "${table}"
            SET "allowedDomainIds" = ARRAY(
              SELECT DISTINCT unnest(array_replace("allowedDomainIds", $1::uuid, $2::uuid)))
          WHERE $1::uuid = ANY("allowedDomainIds")`,
        [domain.id, keep.id],
      );
    }
    await manager.delete(Domain, domain.id);
  }

  await manager.update(Domain, { userId: In(memberIds) }, { userId: ownerId });
}
