import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type {
  ConnectorConfigSummary,
  ConnectorKeyAlgorithm,
  ConnectorScope,
} from '@krakenkey/shared';
import { User } from '../../users/entities/user.entity';

/**
 * A customer-hosted connector. Created in the dashboard with a single-use
 * enrollment token; enrollment stores the connector's public key (ECDSA
 * P-384, or Ed25519 for older connectors) and its algorithm, which it then
 * signs short-lived key requests with.
 */
@Entity()
@Index('IDX_connector_userId', ['userId'])
export class Connector {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'text' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'varchar', length: 64 })
  name: string;

  /** Free text naming the customer or site the connector runs for. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  clientLabel: string | null;

  /** Scopes of every key issued to the connector. Never null. */
  @Column({ type: 'text', array: true })
  scopes: ConnectorScope[];

  /** Same meaning as on UserApiKey: null = no limit of this kind. */
  @Column({ type: 'int', array: true, nullable: true })
  allowedCertIds: number[] | null;

  @Column({ type: 'uuid', array: true, nullable: true })
  allowedDomainIds: string[] | null;

  /**
   * The identity public key; null until enrolled. Ed25519: standard base64
   * of the raw 32 bytes. ECDSA P-384: standard base64 of the SPKI DER.
   */
  @Column({ type: 'text', nullable: true })
  publicKey: string | null;

  /**
   * Algorithm of publicKey. Signed requests are verified with this, never
   * with an algorithm the request names. Meaningless while publicKey is
   * null.
   */
  @Column({ type: 'varchar', length: 32, default: 'ed25519' })
  keyAlgorithm: ConnectorKeyAlgorithm;

  /** HMAC-SHA256 of the unused enrollment token; cleared when used. */
  @Column({ type: 'text', nullable: true, select: false })
  enrollmentTokenHash?: string | null;

  @Column({ type: 'timestamp', nullable: true })
  enrollmentTokenExpiresAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  enrolledAt: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  revokedAt: Date | null;

  /** Last enrollment, key exchange, rotation or status report. */
  @Column({ type: 'timestamp', nullable: true })
  lastSeenAt: Date | null;

  /** Set when a connector.stale alert went out; cleared when it checks in. */
  @Column({ type: 'timestamp', nullable: true })
  staleAlertedAt: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  version: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  os: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  arch: string | null;

  /**
   * Read-only summary of the connector's config (PUT /connectors/config),
   * built by the connector from an allowlist of safe settings. Not loaded
   * unless asked for: it can be large and only the detail page shows it.
   */
  @Column({ type: 'jsonb', nullable: true, select: false })
  configSummary?: ConnectorConfigSummary | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  configHash: string | null;

  /** When the config summary was last received. */
  @Column({ type: 'timestamp', nullable: true })
  configReportedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;
}
