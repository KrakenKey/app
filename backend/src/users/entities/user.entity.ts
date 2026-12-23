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

  // The funnel columns below are for the operator only. They are never
  // selected by default (`select: false`), so routes that return a User
  // (GET /users/:id, the members of GET /organizations/:id) don't expose
  // them. Load them by naming them, as FUNNEL_USER_SELECT does.

  /** First time a domain this user owns passed verification. */
  @Column({ type: 'timestamp', nullable: true, default: null, select: false })
  firstDomainVerifiedAt: Date | null;

  /** First successful renewal of a certificate this user owns. */
  @Column({ type: 'timestamp', nullable: true, default: null, select: false })
  firstCertRenewedAt: Date | null;

  /** First time the account (or the organization it owns) had a paid plan. */
  @Column({ type: 'timestamp', nullable: true, default: null, select: false })
  firstPaidAt: Date | null;

  /**
   * The team's own or a test account (KK_INTERNAL_USER_EMAILS): left out of
   * funnel counts and ops notifications.
   */
  @Column({ type: 'boolean', default: false, select: false })
  isInternal: boolean;

  /**
   * Where the account came from (normalizeSignupSource), set when it is
   * created. Null when unknown: a direct visit, or an account older than this
   * column.
   */
  @Column({
    type: 'varchar',
    length: 64,
    nullable: true,
    default: null,
    select: false,
  })
  signupSource: string | null;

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
