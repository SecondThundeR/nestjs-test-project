import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { ReserveStockDto } from '../../../../libs/domains/src/index.js';

export type StockAllocation = ReserveStockDto['items'][number] & {
  bucket: number;
};

@Entity('stock_reservations')
export class StockReservationEntity {
  @PrimaryColumn({ type: 'varchar' })
  id!: string;

  @Column({ type: 'jsonb' })
  items!: ReserveStockDto['items'];

  @Column({ type: 'jsonb', nullable: true })
  allocations!: StockAllocation[] | null;

  @Column({ type: 'varchar' })
  status!: 'pending' | 'reserved' | 'released';
}
