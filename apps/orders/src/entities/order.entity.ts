import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

import {
  isoTransformer,
  numericTransformer,
} from '../../../../libs/config/src/index.js';
import {
  type Order,
  type OrderItem,
  OrderStatus,
} from '../../../../libs/domains/src/index.js';

@Entity('orders')
@Index('orders_user_created_id_idx', ['userId', 'createdAt', 'id'])
@Index('orders_payment_id_idx', ['paymentId'], {
  where: '"paymentId" IS NOT NULL',
})
export class OrderEntity implements Order {
  @PrimaryColumn({ type: 'varchar' })
  id!: string;

  @Column()
  userId!: string;

  @Column({ type: 'jsonb', default: [] })
  items!: OrderItem[];

  @Column('numeric', {
    precision: 12,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  total!: number;

  @Column({ type: 'enum', enum: OrderStatus, default: OrderStatus.PENDING })
  status!: OrderStatus;

  @Column()
  shippingAddress!: string;

  @Column({ type: 'varchar', nullable: true })
  paymentId!: string | null;

  @Column({ type: 'varchar', nullable: true })
  captureId!: string | null;

  @CreateDateColumn({ type: 'timestamptz', transformer: isoTransformer })
  createdAt!: string;

  @UpdateDateColumn({ type: 'timestamptz', transformer: isoTransformer })
  updatedAt!: string;
}
