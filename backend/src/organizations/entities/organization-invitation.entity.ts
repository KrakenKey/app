import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
  Unique,
} from 'typeorm';
import type { OrgRole } from '@krakenkey/shared';
import { Organization } from './organization.entity';
import { User } from '../../users/entities/user.entity';

/**
 * A pending invitation to an organization. The invited user joins only by
 * accepting it; until then the organization has no access to anything of
 * theirs. Bound to the user the invitation was addressed to (resolved from
 * the email address when it was sent), and accepted with the token in the
 * link that was emailed to them.
 */
@Entity()
@Unique('UQ_organization_invitation_org_user', ['organizationId', 'userId'])
export class OrganizationInvitation {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  organizationId: string;

  @Column({ type: 'text' })
  @Index('IDX_organization_invitation_userId')
  userId: string;

  @Column({ type: 'varchar', length: 16 })
  role: Exclude<OrgRole, 'owner'>;

  @Column({ type: 'text', nullable: true })
  invitedById: string | null;

  @CreateDateColumn()
  createdAt: Date;

  /** SHA-256 (hex) of the emailed token, which is stored nowhere. */
  @Column({ type: 'varchar', length: 64, nullable: true, select: false })
  @Index('UQ_organization_invitation_tokenHash', { unique: true })
  tokenHash: string | null;

  /** Null for an invitation without a token, which can't be accepted. */
  @Column({ type: 'timestamp', name: 'tokenExpiresAt', nullable: true })
  expiresAt: Date | null;

  /**
   * The expiry the release before emailed links reads. Always in the past,
   * so that release never treats these invitations as open.
   */
  @Column({ type: 'timestamp', name: 'expiresAt', select: false })
  legacyExpiresAt: Date;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organizationId' })
  organization: Organization;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'invitedById' })
  invitedBy: User | null;
}
