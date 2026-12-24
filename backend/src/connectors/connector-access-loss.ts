import { EntityManager, In, IsNull, Not } from 'typeorm';
import { CertStatus, type OrgChange } from '@krakenkey/shared';
import { TlsCrt } from '../certs/tls/entities/tls-crt.entity';
import { certDisplayName } from '../certs/tls/util/cert-names';
import type { EmailService } from '../notifications/email.service';
import { User } from '../users/entities/user.entity';
import { ConnectorDeployment } from './entities/connector-deployment.entity';
import { Connector } from './entities/connector.entity';

/** Ids per IN (...) list when reading certificates. */
const ID_CHUNK = 1000;

/** A certificate and a connector that can no longer renew it. */
export interface ConnectorAccessLoss {
  certificateId: number;
  certificateName: string;
  certificateOwnerId: string;
  connectorName: string;
}

/**
 * The connector-managed certificates that connectors stop renewing when an
 * organization changes. A connector acts for the member who created it, so
 * it only reaches certificates of the organization that member is in, and
 * renews nothing for a viewer. Call it before the change is made.
 *
 * `userId` is the member who leaves or becomes a viewer.
 */
export async function findConnectorAccessLoss(
  manager: EntityManager,
  members: Pick<User, 'id' | 'role'>[],
  change: OrgChange,
  userId?: string,
): Promise<ConnectorAccessLoss[]> {
  const memberIds = members.map((m) => m.id);
  const connectors = await manager.find(Connector, {
    where: { userId: In(memberIds), revokedAt: IsNull() },
    select: { id: true, name: true, userId: true },
    order: { name: 'ASC' },
  });
  if (connectors.length === 0) return [];
  const deployments = await manager.find(ConnectorDeployment, {
    where: { connectorId: In(connectors.map((c) => c.id)) },
    select: { connectorId: true, certificateId: true, label: true },
  });
  const certIds = [...new Set(deployments.map((d) => d.certificateId))];
  const certs = new Map<number, TlsCrt>();
  for (let i = 0; i < certIds.length; i += ID_CHUNK) {
    const found = await manager.find(TlsCrt, {
      where: {
        id: In(certIds.slice(i, i + ID_CHUNK)),
        userId: In(memberIds),
        managedBy: 'connector',
        // Failed ones too: their connector requests them again
        status: Not(CertStatus.REVOKED),
      },
      select: { id: true, userId: true, parsedCsr: true, requestedNames: true },
    });
    for (const cert of found) certs.set(cert.id, cert);
  }

  const owner = members.find((m) => m.role === 'owner')?.id;
  const loses = (connectorOwner: string, certOwner: string) => {
    switch (change) {
      case 'member_leaves':
        return (connectorOwner === userId) !== (certOwner === userId);
      case 'member_becomes_viewer':
        return connectorOwner === userId;
      case 'organization_deleted':
        // Every certificate goes to the owner, the connectors don't
        return connectorOwner !== owner;
    }
  };

  const losses: ConnectorAccessLoss[] = [];
  for (const connector of connectors) {
    const handled = new Set(
      deployments
        .filter((d) => d.connectorId === connector.id)
        .map((d) => d.certificateId),
    );
    for (const id of [...handled].sort((a, b) => a - b)) {
      const cert = certs.get(id);
      if (!cert || !loses(connector.userId, cert.userId)) continue;
      losses.push({
        certificateId: id,
        certificateName: certDisplayName(cert),
        certificateOwnerId: cert.userId,
        connectorName: connector.name,
      });
    }
  }
  return losses;
}

/**
 * Tells the owner of each certificate, in one email per person, that a
 * connector stopped renewing it. When the organization is deleted that is
 * its owner, who has all the certificates afterwards.
 */
export async function emailConnectorAccessLoss(
  manager: EntityManager,
  emailService: EmailService,
  losses: ConnectorAccessLoss[],
  about: {
    change: OrgChange;
    organization: string;
    /** The member who left or became a viewer. */
    userId?: string;
    /** Who owns all the certificates now, if they moved. */
    newOwnerId?: string;
  },
): Promise<void> {
  // Owner -> certificate -> its connectors
  const byOwner = new Map<
    string,
    Map<number, { certificateName: string; connectors: string[] }>
  >();
  for (const loss of losses) {
    const id = about.newOwnerId ?? loss.certificateOwnerId;
    const certificates =
      byOwner.get(id) ??
      new Map<number, { certificateName: string; connectors: string[] }>();
    byOwner.set(id, certificates);
    const entry = certificates.get(loss.certificateId) ?? {
      certificateName: loss.certificateName,
      connectors: [],
    };
    entry.connectors.push(loss.connectorName);
    certificates.set(loss.certificateId, entry);
  }
  for (const [id, certificates] of byOwner) {
    const owner = await manager.findOne(User, {
      where: { id },
      select: { id: true, username: true, email: true },
    });
    if (!owner) continue;
    await emailService.sendConnectorAccessLost({
      userId: owner.id,
      username: owner.username,
      email: owner.email,
      reason: reasonFor(about, about.userId === owner.id),
      certificates: [...certificates.values()],
    });
  }
}

function reasonFor(
  { change, organization }: { change: OrgChange; organization: string },
  own: boolean,
): string {
  switch (change) {
    case 'member_leaves':
      return `${own ? 'you are' : 'someone is'} no longer a member of ${organization}`;
    case 'member_becomes_viewer':
      return `${own ? 'you are' : 'someone is'} now a viewer in ${organization}, and viewers can't renew certificates`;
    case 'organization_deleted':
      return `the organization ${organization} was deleted`;
  }
}
