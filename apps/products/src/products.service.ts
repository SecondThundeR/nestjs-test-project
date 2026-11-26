import { randomUUID } from 'node:crypto';

import { CacheService } from '@app/cache';
import {
  type ReserveStockDto,
  type ReleaseStockDto,
  reserveStockSchema,
  releaseStockSchema,
  type CreateProductDto,
  ProductDeleteResult,
  type UpdateProductDto,
} from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type EntityManager, In, Repository } from 'typeorm';

import { ProductStockEntity } from './entities/product-stock.entity.js';
import {
  type StockAllocation,
  StockReservationEntity,
} from './entities/stock-reservation.entity.js';
import { ProductEntity } from './entities/product.entity.js';

import {
  allocateStock,
  debitStockBucket,
  lockStockBuckets,
  preferredStockBucket,
  stockBuckets,
} from './product-stock.js';

const RETRY_RESERVATION = Symbol('Retry reservation with ordered stock locks');

const LIST_CACHE_KEY = 'products:all';

function productCacheKey(id: string): string {
  return `product:${id}`;
}

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    @InjectRepository(ProductEntity)
    private readonly products: Repository<ProductEntity>,
    private readonly cache: CacheService,
  ) {}

  async reserveStock(input: ReserveStockDto): Promise<{ success: true }> {
    const dto = reserveStockSchema.parse(input);
    const items = dto.items.toSorted((a, b) =>
      a.productId.localeCompare(b.productId),
    );
    try {
      await this.reserve(dto.reservationId, items, false);
    } catch (error) {
      if (error !== RETRY_RESERVATION) throw error;
      await this.reserve(dto.reservationId, items, true);
    }
    await Promise.all(items.map((item) => this.invalidate(item.productId)));
    return { success: true };
  }

  private reserve(
    reservationId: string,
    items: ReserveStockDto['items'],
    lockAllBuckets: boolean,
  ): Promise<void> {
    return this.products.manager.transaction(async (manager) => {
      const reservations = manager.getRepository(StockReservationEntity);
      await reservations
        .createQueryBuilder()
        .insert()
        .values({ id: reservationId, items, status: 'pending' })
        .orIgnore()
        .execute();
      const reservation = await reservations.findOneOrFail({
        where: { id: reservationId },
        lock: { mode: 'pessimistic_write' },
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
      const products = await manager.query<
        { id: string; stockDistributed: boolean }[]
      >(
        'SELECT id, "stockDistributed" FROM products WHERE id = ANY($1::varchar[])',
        [items.map(({ productId }) => productId)],
      );
      const distributed = new Set(
        products.filter((p) => p.stockDistributed).map((p) => p.id),
      );
      const bucket = preferredStockBucket(reservationId);
      let allocations: StockAllocation[] = [];
      if (!lockAllBuckets)
        allocations = items
          .filter(({ productId }) => distributed.has(productId))
          .map((item) => ({ ...item, bucket }));
      // Persist the fast-path allocation before taking any stock row locks.
      await reservations.update(reservationId, {
        status: 'reserved',
        allocations: allocations.length ? allocations : null,
      });

      for (const item of items) {
        if (!distributed.has(item.productId)) {
          const result = await manager
            .getRepository(ProductEntity)
            .createQueryBuilder()
            .update()
            .set({ stock: () => '"stock" - :quantity' })
            .where(
              '"id" = :productId AND NOT "stockDistributed" AND "stock" >= :quantity',
              item,
            )
            .execute();
          if (result.affected) continue;
          const [current] = await manager.query<
            { stockDistributed: boolean }[]
          >('SELECT "stockDistributed" FROM products WHERE id = $1', [
            item.productId,
          ]);
          if (!current?.stockDistributed)
            throw this.insufficientStock(item.productId);
          // The administrator may have enabled buckets since the routing read.
          if (!lockAllBuckets) throw RETRY_RESERVATION;
        }

        if (!lockAllBuckets) {
          if (!(await debitStockBucket(manager, { ...item, bucket })))
            throw RETRY_RESERVATION;
          continue;
        }

        // Start from a fresh transaction before taking more than one bucket lock.
        const buckets = await lockStockBuckets(manager, item.productId);
        const selected = allocateStock(buckets, item.quantity);
        if (!selected.length) throw this.insufficientStock(item.productId);
        for (const allocation of selected) {
          if (!(await debitStockBucket(manager, allocation)))
            throw this.insufficientStock(item.productId);
        }
        allocations.push(...selected);
      }

      if (lockAllBuckets && allocations.length) {
        await reservations.update(reservationId, { allocations });
      }
    });
  }

  private insufficientStock(productId: string) {
    return RpcErrors.badRequest(
      `Product ${productId} is unavailable or has insufficient stock`,
    );
  }

  async releaseStock(input: ReleaseStockDto): Promise<{ success: true }> {
    const dto = releaseStockSchema.parse(input);
    const items = await this.products.manager.transaction(async (manager) => {
      const reservations = manager.getRepository(StockReservationEntity);
      // An absent reservation becomes a tombstone, preventing a late reserve.
      // Legacy orders predate the ledger and supply their original items.
      await reservations
        .createQueryBuilder()
        .insert()
        .values({
          id: dto.reservationId,
          items: dto.legacyItems ?? [],
          status: dto.legacyItems ? 'reserved' : 'released',
        })
        .orIgnore()
        .execute();
      const reservation = await reservations.findOneOrFail({
        where: { id: dto.reservationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (reservation.status === 'released') return reservation.items;
      await reservations.update(dto.reservationId, { status: 'released' });
      for (const item of reservation.items.toSorted((a, b) =>
        a.productId.localeCompare(b.productId),
      )) {
        const allocations = reservation.allocations?.filter(
          (allocation) => allocation.productId === item.productId,
        );
        await this.restoreStock(manager, item, allocations);
      }
      return reservation.items;
    });
    await Promise.all(items.map((item) => this.invalidate(item.productId)));
    return { success: true };
  }

  private async restoreStock(
    manager: EntityManager,
    item: ReserveStockDto['items'][number],
    allocations?: StockAllocation[],
  ): Promise<void> {
    const buckets = manager.getRepository(ProductStockEntity);
    if (allocations?.length) {
      for (const { productId, bucket, quantity } of allocations.toSorted(
        (a, b) => a.bucket - b.bucket,
      )) {
        await buckets.increment({ productId, bucket }, 'available', quantity);
      }
      return;
    }

    const { productId, quantity } = item;
    const restored = await manager
      .getRepository(ProductEntity)
      .increment({ id: productId, stockDistributed: false }, 'stock', quantity);
    if (!restored.affected) {
      // A reservation created before activation has no bucket allocation.
      await buckets.increment({ productId, bucket: 0 }, 'available', quantity);
    }
  }

  async create(dto: CreateProductDto): Promise<ProductEntity> {
    const id = randomUUID();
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
    await this.cache.del(LIST_CACHE_KEY);
    this.logger.log(`Created product ${id} ("${dto.name}")`);
    return this.products.findOneByOrFail({ id });
  }

  async findAll(): Promise<ProductEntity[]> {
    return this.cache.wrap(LIST_CACHE_KEY, async () => {
      const products = await this.products.find();

      this.logger.debug(`Listing ${products.length} product(s)`);
      return products;
    });
  }

  async findOne(id: string): Promise<ProductEntity> {
    return this.cache.wrap(productCacheKey(id), async () => {
      const product = await this.products.findOneBy({ id });

      if (!product) {
        this.logger.warn(`Product ${id} not found`);
        throw RpcErrors.notFound(`Product ${id} not found`);
      }

      this.logger.debug(`Fetched product ${id}`);
      return product;
    });
  }

  async findMany(ids: string[]): Promise<ProductEntity[]> {
    if (!ids.length) {
      return [];
    }

    const products = await this.products.findBy({ id: In(ids) });

    this.logger.debug(`Fetched ${products.length}/${ids.length} product(s)`);
    return products;
  }

  async update(id: string, dto: UpdateProductDto): Promise<ProductEntity> {
    const { stockBuckets: enableBuckets, stock, ...details } = dto;
    if (enableBuckets !== undefined || stock !== undefined) {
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
        } else if (current.stockDistributed && stock !== undefined) {
          await lockStockBuckets(manager, id);
          for (const { bucket, available } of stockBuckets(id, stock)) {
            await buckets.update({ productId: id, bucket }, { available });
          }
          if (Object.keys(details).length) await products.update(id, details);
        } else if (stock !== undefined || Object.keys(details).length) {
          await products.update(id, {
            ...details,
            ...(stock !== undefined && { stock }),
          });
        }
      });
    } else if (Object.keys(details).length) {
      const result = await this.products.update(id, details);
      if (!result.affected) throw RpcErrors.notFound(`Product ${id} not found`);
    }
    const saved = await this.products.findOneBy({ id });
    if (!saved) throw RpcErrors.notFound(`Product ${id} not found`);

    await this.invalidate(id);

    this.logger.log(
      `Updated product ${id} (fields: ${Object.keys(dto).join(', ') || 'none'})`,
    );
    return saved;
  }

  async remove(id: string): Promise<ProductDeleteResult> {
    const { affected } = await this.products.delete(id);

    if (!affected) {
      this.logger.warn(`Cannot remove product ${id}: not found`);
      throw RpcErrors.notFound(`Product ${id} not found`);
    }

    await this.invalidate(id);

    this.logger.log(`Removed product ${id}`);
    return { id, deleted: true };
  }

  private invalidate(id: string): Promise<void> {
    return this.cache.del([productCacheKey(id), LIST_CACHE_KEY]);
  }
}
