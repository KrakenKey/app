import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { Probe } from './probe.entity';
import { Endpoint } from '../../endpoints/entities/endpoint.entity';

@Entity()
@Index('IDX_probe_scan_result_probeId_scannedAt', ['probeId', 'scannedAt'])
@Index('IDX_probe_scan_result_userId_scannedAt', ['userId', 'scannedAt'])
@Index('IDX_probe_scan_result_host_port_scannedAt', [
  'host',
  'port',
  'scannedAt',
])
@Index('IDX_probe_scan_result_endpointId_probeId_createdAt', [
  'endpointId',
  'probeId',
  'createdAt',
])
@Index('IDX_probe_scan_result_endpointId_scannedAt', [
  'endpointId',
  'scannedAt',
])
@Index('IDX_probe_scan_result_userId_probeMode', ['userId', 'probeMode'])
@Index('IDX_probe_scan_result_endpointId_probeMode_probeRegion', [
  'endpointId',
  'probeMode',
  'probeRegion',
])
export class ProbeScanResult {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  probeId: string;

  @ManyToOne(() => Probe, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'probeId' })
  probe: Probe;

  @Column({ type: 'uuid', nullable: true })
  endpointId?: string;

  @ManyToOne(() => Endpoint, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'endpointId' })
  endpoint?: Endpoint;

  @Column()
  host: string;

  @Column({ type: 'int' })
  port: number;

  @Column({ nullable: true })
  sni?: string;

  @Column({ type: 'text', nullable: true })
  userId?: string;

  /** Denormalized: 'standalone' | 'connected' | 'hosted' */
  @Column({ type: 'varchar', nullable: true })
  probeMode?: string;

  /** Denormalized: geographic filtering for hosted results */
  @Column({ type: 'varchar', nullable: true })
  probeRegion?: string;

  // --- Connection ---
  @Column()
  connectionSuccess: boolean;

  @Column({ type: 'text', nullable: true })
  connectionError?: string;

  @Column({ type: 'int', nullable: true })
  latencyMs?: number;

  @Column({ nullable: true })
  tlsVersion?: string;

  @Column({ nullable: true })
  cipherSuite?: string;

  @Column({ nullable: true })
  ocspStapled?: boolean;

  /**
   * Negotiated key exchange group (`X25519MLKEM768`, `X25519`, `P-256`).
   * Null for probes that don't report it, failed connections and TLS 1.2
   * RSA key exchange.
   */
  @Column({ type: 'varchar', length: 64, nullable: true })
  keyExchange?: string | null;

  /**
   * Not stored: set by the API from `keyExchange` when results are read
   * (see withKeyExchangePostQuantum).
   */
  keyExchangePostQuantum?: boolean | null;

  // --- Certificate ---
  @Column({ nullable: true })
  certSubject?: string;

  @Column('text', { array: true, nullable: true })
  certSans?: string[];

  @Column({ nullable: true })
  certIssuer?: string;

  @Column({ nullable: true })
  certSerialNumber?: string;

  @Column({ type: 'timestamp', nullable: true })
  certNotBefore?: Date;

  @Column({ type: 'timestamp', nullable: true })
  certNotAfter?: Date;

  @Column({ type: 'int', nullable: true })
  certDaysUntilExpiry?: number;

  @Column({ nullable: true })
  certKeyType?: string;

  @Column({ type: 'int', nullable: true })
  certKeySize?: number;

  /** Curve of an ECDSA leaf key (`P-256`, `P-384`, `P-521`). */
  @Column({ type: 'varchar', length: 32, nullable: true })
  certKeyCurve?: string | null;

  @Column({ nullable: true })
  certSignatureAlgorithm?: string;

  @Column({ nullable: true })
  certFingerprint?: string;

  @Column({ type: 'int', nullable: true })
  certChainDepth?: number;

  @Column({ nullable: true })
  certChainComplete?: boolean;

  @Column({ nullable: true })
  certTrusted?: boolean;

  @Column({ type: 'timestamp' })
  scannedAt: Date;

  @CreateDateColumn()
  createdAt: Date;
}
