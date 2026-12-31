import {
  AfterLoad,
  Check,
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
  VirtualColumn,
} from 'typeorm';

import { isoTransformer, numericTransformer } from '@app/config';
import type { Product } from '@app/domains';

@Entity('products')
@Check('products_stock_nonnegative', '"stock" >= 0')
export class ProductEntity implements Product {
  @PrimaryColumn({ type: 'varchar' })
  id!: string;

  @Column()
  name!: string;

  @Column({ default: '' })
  description!: string;

  @Column('numeric', {
    precision: 12,
    scale: 2,
    transformer: numericTransformer,
  })
  price!: number;

  @Column('int', { default: 0 })
  stock!: number;

  @Column({ type: 'boolean', default: false, select: false })
  stockDistributed!: boolean;

  @VirtualColumn({
    type: 'jsonb',
    query: (alias) => `CASE WHEN ${alias}."stockDistributed" THEN (
      SELECT jsonb_build_object('stock', sum("available"), 'updatedAt', max("updatedAt"))
      FROM "product_stock" WHERE "productId" = ${alias}."id"
    ) END`,
  })
  private bucketState?: { stock: number; updatedAt: string } | null;

  @AfterLoad()
  // oxlint-disable-next-line eslint/no-unused-private-class-members -- TypeORM invokes this listener after loading the entity.
  private loadBucketStock(): void {
    if (this.bucketState) {
      this.stock = this.bucketState.stock;
      const stockUpdatedAt = new Date(this.bucketState.updatedAt).toISOString();
      this.updatedAt =
        this.updatedAt > stockUpdatedAt ? this.updatedAt : stockUpdatedAt;
    }
    delete this.bucketState;
  }

  @CreateDateColumn({ type: 'timestamptz', transformer: isoTransformer })
  createdAt!: string;

  @UpdateDateColumn({ type: 'timestamptz', transformer: isoTransformer })
  updatedAt!: string;
}
