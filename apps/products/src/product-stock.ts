import { createHash } from 'node:crypto';

import type { EntityManager } from 'typeorm';

import { ProductStockEntity } from './entities/product-stock.entity.js';
import type { StockAllocation } from './entities/stock-reservation.entity.js';

export const STOCK_BUCKET_COUNT = 8;

export function preferredStockBucket(reservationId: string): number {
  return (
    createHash('sha256').update(reservationId).digest()[0] % STOCK_BUCKET_COUNT
  );
}

export function stockBuckets(productId: string, total: number) {
  return Array.from({ length: STOCK_BUCKET_COUNT }, (_, bucket) => ({
    productId,
    bucket,
    available:
      Math.floor(total / STOCK_BUCKET_COUNT) +
      Number(bucket < total % STOCK_BUCKET_COUNT),
  }));
}

export function lockStockBuckets(manager: EntityManager, productId: string) {
  return manager.getRepository(ProductStockEntity).find({
    where: { productId },
    order: { bucket: 'ASC' },
    lock: { mode: 'pessimistic_write' },
  });
}

export function allocateStock(
  buckets: ProductStockEntity[],
  quantity: number,
): StockAllocation[] {
  const allocations: StockAllocation[] = [];
  for (const bucket of buckets) {
    const taken = Math.min(bucket.available, quantity);
    if (taken > 0) {
      allocations.push({
        productId: bucket.productId,
        bucket: bucket.bucket,
        quantity: taken,
      });
      quantity -= taken;
    }
    if (quantity === 0) return allocations;
  }
  return [];
}

export async function debitStockBucket(
  manager: EntityManager,
  { productId, bucket, quantity }: StockAllocation,
): Promise<boolean> {
  const result = await manager
    .getRepository(ProductStockEntity)
    .createQueryBuilder()
    .update()
    .set({ available: () => '"available" - :quantity' })
    .where(
      '"productId" = :productId AND bucket = :bucket AND available >= :quantity',
      { productId, bucket, quantity },
    )
    .execute();
  return !!result.affected;
}
