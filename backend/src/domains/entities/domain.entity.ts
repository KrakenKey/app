import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
  Unique,
} from 'typeorm';
import { ApiHideProperty } from '@nestjs/swagger';
import { User } from '../../users/entities/user.entity';

@Entity()
@Unique('UQ_domain_userId_hostname', ['userId', 'hostname'])
@Index('IDX_domain_userId_isVerified', ['userId', 'isVerified'])
export class Domain {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  hostname: string;

  @ApiHideProperty()
  @Column()
  verificationCode: string;

  @Column({ default: false })
  isVerified: boolean;

  /**
   * When the domain last passed verification. Backfilled with createdAt for
   * domains verified before this column existed.
   */
  @Column({ type: 'timestamp', nullable: true, default: null })
  verifiedAt: Date | null;

  /**
   * Consecutive daily re-checks whose DNS lookup failed without an answer
   * (SERVFAIL, timeout, refused, ...). Reset to 0 by any definitive answer.
   * The domain is unverified once it reaches the monitor's limit. Internal
   * state for DomainMonitorService: not loaded unless asked for.
   */
  @ApiHideProperty()
  @Column({ type: 'integer', default: 0, select: false })
  verificationCheckFailures?: number;

  @ManyToOne(() => User, (user) => user.domains)
  @JoinColumn({ name: 'userId' })
  owner: User;

  @Column()
  userId: string; // Foreign key column

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
