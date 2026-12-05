import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

import type { ORDER_EVENTS } from '@app/domains';

export type OrderCompletionTopic =
  typeof ORDER_EVENTS.PAID | typeof ORDER_EVENTS.CANCELLED;

@Entity('order_outbox_events')
@Index('order_outbox_events_order_id_idx', ['orderId', 'id'])
@Index('order_outbox_events_due_idx', ['nextAttemptAt', 'id'])
export class OrderOutboxEventEntity {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id!: string;

  @Column({ type: 'varchar' })
  orderId!: string;

  @Column({ type: 'varchar' })
  userId!: string;

  @Column({ type: 'varchar' })
  topic!: OrderCompletionTopic;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  nextAttemptAt!: Date;
}
