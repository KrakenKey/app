import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { User } from '../../../users/entities/user.entity';

/**
 * Certificates a user created in a month, had issued, and deleted again.
 * They still count toward that month's plan limit; the ones that exist are
 * counted from tls_crt.
 */
@Entity()
export class CertificateUsage {
  @PrimaryColumn({ type: 'text' })
  userId: string;

  /** First day of the month (UTC), as YYYY-MM-DD. */
  @PrimaryColumn({ type: 'date' })
  month: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'int', default: 0 })
  deleted: number;
}
