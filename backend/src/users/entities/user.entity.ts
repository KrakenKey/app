import { UserApiKey } from '../../auth/entities/user-api-key.entity';
import {
  Entity,
  PrimaryColumn,
  Column,
  OneToMany,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
} from 'typeorm';
import { Domain } from '../../domains/entities/domain.entity';
import { TlsCrt } from '../../certs/tls/entities/tls-crt.entity';
import type { NotificationPreferences, OrgRole } from '@krakenkey/shared';
import type { Organization } from '../../organizations/entities/organization.entity';

@Entity()
export class User {
  @PrimaryColumn({ type: 'text' }) // Authentik's sub is not a UUID
  id: string;

  @Column()
  username: string;

  @Column({ unique: true })
  email: string;

  @Column('text', { array: true, default: '{}' })
  groups: string[];

  @Column({ type: 'varchar', nullable: true })
  displayName: string | null;

  @Column({ type: 'jsonb', default: '{}' })
  notificationPreferences: NotificationPreferences;

  @CreateDateColumn()
  createdAt: Date;

  @Column({
    type: 'timestamp',
    nullable: true,
    default: () => 'CURRENT_TIMESTAMP',
  })
  autoRenewalConfirmedAt: Date | null;

  @Column({ type: 'timestamp', nullable: true, default: null })
  autoRenewalReminderSentAt: Date | null;

  @Column({ type: 'timestamp', nullable: true, default: null })
  firstDomainAddedAt: Date | null;

  @Column({ type: 'timestamp', nullable: true, default: null })
  firstCertIssuedAt: Date | null;

  /** First time a domain this user owns passed verification. */
  @Column({ type: 'timestamp', nullable: true, default: null })
  firstDomainVerifiedAt: Date | null;

  /** First successful renewal of a certificate this user owns. */
  @Column({ type: 'timestamp', nullable: true, default: null })
  firstCertRenewedAt: Date | null;

  /** First time the account (or the organization it owns) had a paid plan. */
  @Column({ type: 'timestamp', nullable: true, default: null })
  firstPaidAt: Date | null;

  /**
   * The team's own or a test account (KK_INTERNAL_USER_EMAILS): left out of
   * funnel counts and ops notifications.
   */
  @Column({ type: 'boolean', default: false })
  isInternal: boolean;

  @Column({ type: 'timestamp', nullable: true, default: null })
  onboardingEmailSentAt: Date | null;

  @Column({ type: 'varchar', nullable: true, default: null })
  role: OrgRole | null;

  @Column({ type: 'uuid', nullable: true, default: null })
  organizationId: string | null;

  @ManyToOne('Organization', 'members', {
    nullable: true,
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'organizationId' })
  organization: Organization;

  @OneToMany(() => UserApiKey, (apiKey) => apiKey.user)
  apiKeys: UserApiKey[];

  @OneToMany(() => Domain, (domain) => domain.owner, { nullable: true })
  domains?: Domain[];

  @OneToMany(() => TlsCrt, (tlsCrt) => tlsCrt.user)
  tlsCrts: TlsCrt[];
}
