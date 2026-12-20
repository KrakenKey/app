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
 * the email address when it was sent), not to the address itself.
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

  @Column({ type: 'timestamp' })
  expiresAt: Date;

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
