import {
  Check,
  Column,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

import { ProductEntity } from './product.entity.js';

@Entity('product_stock')
@Check('product_stock_available_check', '"available" >= 0')
export class ProductStockEntity {
  @PrimaryColumn('varchar')
  productId!: string;

  @PrimaryColumn('int')
  bucket!: number;

  @Column('int')
  available!: number;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;

  @ManyToOne(() => ProductEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'productId',
    foreignKeyConstraintName: 'product_stock_productId_fkey',
  })
  product!: ProductEntity;
}
