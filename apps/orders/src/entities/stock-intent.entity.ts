import { CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('stock_intents')
@Index('stock_intents_created_id_idx', ['createdAt', 'id'])
export class StockIntentEntity {
  @PrimaryColumn({ type: 'varchar' })
  id!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
