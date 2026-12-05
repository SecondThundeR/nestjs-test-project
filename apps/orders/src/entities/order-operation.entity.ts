import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';

export type OrderOperationKind = 'capture' | 'refund' | 'release';

// One outstanding operation per order also fences conflicting commands.
@Entity('order_operations')
@Index('order_operations_next_attempt_id_idx', ['nextAttemptAt', 'id'])
export class OrderOperationEntity {
  @PrimaryColumn({ type: 'varchar' })
  id!: string;

  @Column({ type: 'varchar' })
  kind!: OrderOperationKind;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  nextAttemptAt!: Date;

  @Column({ type: 'boolean', default: false })
  publishCancellation!: boolean;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
