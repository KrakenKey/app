import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { FunnelEvent, FunnelProps } from '../funnel-events';

/**
 * One funnel event (see funnel-events.ts). Append-only; rows older than
 * FUNNEL_EVENT_RETENTION_DAYS are deleted by FunnelJobsService.
 *
 * userId has a foreign key to "user" with ON DELETE SET NULL (see the
 * migration), so the history of a deleted account stays as anonymous
 * counts. It is a plain column here so that saving an event never loads
 * or touches the user row.
 */
@Entity('funnel_events')
@Index('IDX_funnel_events_event_occurredAt', ['event', 'occurredAt'])
export class FunnelEventRecord {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id: string;

  @Index('IDX_funnel_events_userId')
  @Column({ type: 'text', nullable: true })
  userId: string | null;

  @Column({ type: 'varchar', length: 48 })
  event: FunnelEvent;

  @CreateDateColumn({ type: 'timestamptz' })
  occurredAt: Date;

  @Column({ type: 'jsonb', default: {} })
  props: FunnelProps;
}
