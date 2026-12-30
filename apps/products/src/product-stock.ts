import { createHash } from 'node:crypto';

import {
  type CreateProductDto,
  type ReleaseStockDto,
  type ReserveStockDto,
  type UpdateProductDto,
  releaseStockSchema,
  reserveStockSchema,
} from '@app/domains';
import { RpcErrors } from '@app/filters';
import type { EntityManager, Repository } from 'typeorm';

import { ProductEntity } from './entities/product.entity.js';
import { ProductStockEntity } from './entities/product-stock.entity.js';
import {
  type StockAllocation,
  StockReservationEntity,
} from './entities/stock-reservation.entity.js';

const RETRY_RESERVATION = Symbol('Retry reservation with ordered stock locks');

const STOCK_BUCKET_COUNT = 8;

type StockItem = ReserveStockDto['items'][number];

function compareProductIds(a: StockItem, b: StockItem): number {
  return a.productId.localeCompare(b.productId);
}

async function insertAndLockReservation(
  reservations: Repository<StockReservationEntity>,
  initial: Pick<StockReservationEntity, 'id' | 'items' | 'status'>,
): Promise<StockReservationEntity> {
  await reservations
    .createQueryBuilder()
    .insert()
    .values(initial)
    .orIgnore()
    .execute();
  return reservations.findOneOrFail({
    where: { id: initial.id },
    lock: { mode: 'pessimistic_write' },
  });
}

function preferredStockBucket(reservationId: string): number {
  return (
    createHash('sha256').update(reservationId).digest()[0] % STOCK_BUCKET_COUNT
  );
}

function stockBuckets(productId: string, total: number) {
  return Array.from({ length: STOCK_BUCKET_COUNT }, (_, bucket) => ({
    productId,
    bucket,
    available:
      Math.floor(total / STOCK_BUCKET_COUNT) +
      Number(bucket < total % STOCK_BUCKET_COUNT),
  }));
}

function lockStockBuckets(manager: EntityManager, productId: string) {
  return manager.getRepository(ProductStockEntity).find({
    where: { productId },
    order: { bucket: 'ASC' },
    lock: { mode: 'pessimistic_write' },
  });
}

function allocateStock(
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

async function debitStockBucket(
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

function insufficientStock(productId: string) {
  return RpcErrors.badRequest(
    `Product ${productId} is unavailable or has insufficient stock`,
  );
}

async function debitProductStock(
  manager: EntityManager,
  item: StockItem,
): Promise<'debited' | 'switched-to-buckets'> {
  const { affected } = await manager
    .getRepository(ProductEntity)
    .createQueryBuilder()
    .update()
    .set({ stock: () => '"stock" - :quantity' })
    .where(
      '"id" = :productId AND NOT "stockDistributed" AND "stock" >= :quantity',
      item,
    )
    .execute();
  if (affected) return 'debited';

  const [current] = await manager.query<{ stockDistributed: boolean }[]>(
    'SELECT "stockDistributed" FROM products WHERE id = $1',
    [item.productId],
  );
  if (current?.stockDistributed) return 'switched-to-buckets';

  throw insufficientStock(item.productId);
}

async function restoreStock(
  manager: EntityManager,
  item: StockItem,
  allocations?: StockAllocation[],
): Promise<void> {
  const buckets = manager.getRepository(ProductStockEntity);

  if (allocations?.length) {
    const sortedAllocations = allocations.toSorted(
      (a, b) => a.bucket - b.bucket,
    );

    for (const { productId, bucket, quantity } of sortedAllocations) {
      await buckets.increment({ productId, bucket }, 'available', quantity);
    }

    return;
  }

  const { productId, quantity } = item;
  const restored = await manager
    .getRepository(ProductEntity)
    .increment({ id: productId, stockDistributed: false }, 'stock', quantity);

  // A reservation created before activation has no bucket allocation.
  if (!restored.affected) {
    await buckets.increment({ productId, bucket: 0 }, 'available', quantity);
  }
}

function reserve(
  products: Repository<ProductEntity>,
  reservationId: string,
  items: ReserveStockDto['items'],
  preferredBucket?: number,
): Promise<void> {
  return products.manager.transaction(async (manager) => {
    const reservations = manager.getRepository(StockReservationEntity);
    const reservation = await insertAndLockReservation(reservations, {
      id: reservationId,
      items,
      status: 'pending',
    });

    if (
      reservation.status === 'released' ||
      reservation.items.length !== items.length ||
      reservation.items.some(
        (item, index) =>
          item.productId !== items[index].productId ||
          item.quantity !== items[index].quantity,
      )
    ) {
      throw RpcErrors.conflict(
        'Reservation was released or has different items',
      );
    }

    if (reservation.status === 'reserved') return;

    const bucketedProducts = await manager.query<{ id: string }[]>(
      'SELECT id FROM products WHERE "stockDistributed" AND id = ANY($1::varchar[])',
      [items.map(({ productId }) => productId)],
    );
    const distributed = new Set(bucketedProducts.map(({ id }) => id));

    const allocations: StockAllocation[] =
      preferredBucket === undefined
        ? []
        : items
            .filter(({ productId }) => distributed.has(productId))
            .map((item) => ({ ...item, bucket: preferredBucket }));

    // Persist the fast-path allocation before taking any stock row locks.
    await reservations.update(reservationId, {
      status: 'reserved',
      allocations: allocations.length ? allocations : null,
    });

    for (const item of items) {
      const hasBuckets = distributed.has(item.productId);
      if (
        !hasBuckets &&
        (await debitProductStock(manager, item)) === 'debited'
      ) {
        continue;
      }

      if (preferredBucket !== undefined) {
        // A newly bucketed product has no allocation in this attempt's ledger.
        if (
          !hasBuckets ||
          !(await debitStockBucket(manager, {
            ...item,
            bucket: preferredBucket,
          }))
        ) {
          throw RETRY_RESERVATION;
        }
        continue;
      }

      // Start from a fresh transaction before taking more than one bucket lock.
      const buckets = await lockStockBuckets(manager, item.productId);
      const selected = allocateStock(buckets, item.quantity);
      if (!selected.length) throw insufficientStock(item.productId);

      for (const allocation of selected) {
        if (!(await debitStockBucket(manager, allocation)))
          throw insufficientStock(item.productId);
      }

      allocations.push(...selected);
    }

    if (preferredBucket === undefined && allocations.length) {
      await reservations.update(reservationId, { allocations });
    }
  });
}

export class ProductStock {
  constructor(private readonly products: Repository<ProductEntity>) {}

  async createProduct(id: string, dto: CreateProductDto): Promise<void> {
    const distribute = dto.stockBuckets !== undefined;
    const stock = dto.stock ?? 0;

    await this.products.manager.transaction(async (manager) => {
      await manager.getRepository(ProductEntity).insert({
        id,
        name: dto.name,
        description: dto.description ?? '',
        price: dto.price,
        stock: distribute ? 0 : stock,
        stockDistributed: distribute,
      });

      if (distribute) {
        await manager
          .getRepository(ProductStockEntity)
          .insert(stockBuckets(id, stock));
      }
    });
  }

  async updateProduct(id: string, dto: UpdateProductDto): Promise<void> {
    const { stockBuckets: enableBuckets, stock, ...details } = dto;
    const hasDetails = Object.keys(details).length > 0;

    if (enableBuckets === undefined && stock === undefined) {
      if (!hasDetails) return;

      const result = await this.products.update(id, details);
      if (!result.affected) throw RpcErrors.notFound(`Product ${id} not found`);

      return;
    }

    await this.products.manager.transaction(async (manager) => {
      const [current] = await manager.query<
        { stock: number; stockDistributed: boolean }[]
      >(
        'SELECT "stock", "stockDistributed" FROM products WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!current) throw RpcErrors.notFound(`Product ${id} not found`);

      const products = manager.getRepository(ProductEntity);
      const buckets = manager.getRepository(ProductStockEntity);

      if (!current.stockDistributed && enableBuckets !== undefined) {
        await buckets.insert(stockBuckets(id, stock ?? current.stock));
        await products.update(id, {
          ...details,
          stock: 0,
          stockDistributed: true,
        });
        return;
      }

      if (current.stockDistributed && stock !== undefined) {
        await lockStockBuckets(manager, id);
        for (const { bucket, available } of stockBuckets(id, stock)) {
          await buckets.update({ productId: id, bucket }, { available });
        }
        if (hasDetails) await products.update(id, details);
        return;
      }

      if (stock !== undefined || hasDetails) {
        await products.update(id, {
          ...details,
          ...(stock !== undefined && { stock }),
        });
      }
    });
  }

  async reserveStock(input: ReserveStockDto): Promise<string[]> {
    const dto = reserveStockSchema.parse(input);
    const items = dto.items.toSorted(compareProductIds);
    const preferredBucket = preferredStockBucket(dto.reservationId);

    try {
      await reserve(this.products, dto.reservationId, items, preferredBucket);
    } catch (error) {
      if (error !== RETRY_RESERVATION) throw error;
      await reserve(this.products, dto.reservationId, items);
    }

    return items.map(({ productId }) => productId);
  }

  async releaseStock(input: ReleaseStockDto): Promise<string[]> {
    const dto = releaseStockSchema.parse(input);

    const items = await this.products.manager.transaction(async (manager) => {
      const reservations = manager.getRepository(StockReservationEntity);

      // An absent reservation becomes a tombstone, preventing a late reserve.
      // Legacy orders predate the ledger and supply their original items.
      const reservation = await insertAndLockReservation(reservations, {
        id: dto.reservationId,
        items: dto.legacyItems ?? [],
        status: dto.legacyItems ? 'reserved' : 'released',
      });
      if (reservation.status === 'released') return reservation.items;

      await reservations.update(dto.reservationId, { status: 'released' });

      const sortedReservationItems = reservation.items.toSorted(compareProductIds);
      for (const item of sortedReservationItems) {
        const allocations = reservation.allocations?.filter(
          (allocation) => allocation.productId === item.productId,
        );
        await restoreStock(manager, item, allocations);
      }

      return reservation.items;
    });

    return items.map(({ productId }) => productId);
  }
}
