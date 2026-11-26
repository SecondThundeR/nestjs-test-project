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
@Check('"available" >= 0')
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
  @JoinColumn({ name: 'productId' })
  product!: ProductEntity;
}
