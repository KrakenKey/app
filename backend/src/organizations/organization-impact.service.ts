import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Not } from 'typeorm';
import type { OrgChange, OrgChangeImpact } from '@krakenkey/shared';
import { CertStatus } from '@krakenkey/shared';
import { TlsCrt } from '../certs/tls/entities/tls-crt.entity';
import { findConnectorAccessLoss } from '../connectors/connector-access-loss';
import { Domain } from '../domains/entities/domain.entity';
import { User } from '../users/entities/user.entity';

/** Certificates that are gone for good; nothing happens to them. */
const ENDED = [CertStatus.FAILED, CertStatus.REVOKED];

/**
 * Works out what a change to an organization does to the domains and
 * certificates of its members, for the dashboard to show beforehand.
 */
@Injectable()
export class OrganizationImpactService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** `userId` is the member the change is about; unused for a deletion. */
  async describe(
    organizationId: string,
    change: OrgChange,
    userId?: string,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<OrgChangeImpact> {
    const members = await manager.find(User, {
      where: { organizationId },
      select: { id: true, role: true },
    });
    const moving = members
      .filter((m) =>
        change === 'organization_deleted'
          ? m.role !== 'owner'
          : change === 'member_leaves' && m.id === userId,
      )
      .map((m) => m.id);
    const losses = await findConnectorAccessLoss(
      manager,
      members,
      change,
      userId,
    );
    const [domains, certificates] = moving.length
      ? await Promise.all([
          manager.find(Domain, {
            where: { userId: In(moving) },
            select: { id: true, hostname: true },
            order: { hostname: 'ASC' },
          }),
          manager.count(TlsCrt, {
            where: { userId: In(moving), status: Not(In(ENDED)) },
          }),
        ])
      : [[], 0];
    return {
      change,
      domains: domains.map((d) => d.hostname),
      certificates,
      connectorCertificates: losses.map((l) => ({
        certificateId: l.certificateId,
        name: l.certificateName,
        connectorName: l.connectorName,
      })),
    };
  }
}
