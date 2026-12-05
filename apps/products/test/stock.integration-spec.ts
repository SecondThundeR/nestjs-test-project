import { ProductStockEntity } from '../src/entities/product-stock.entity.js';
import { randomUUID } from 'node:crypto';
import { RpcException } from '@nestjs/microservices';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { DataSource } from 'typeorm';
import { startTestPostgres } from '../../../test/utils/postgresql.js';
import { useRedisTestCaches } from '../../../test/utils/redis.js';
import { ProductEntity } from '../src/entities/product.entity.js';
import { StockReservationEntity } from '../src/entities/stock-reservation.entity.js';
import { productsMigrations } from '../src/migrations/index.js';
import { ProductsService } from '../src/products.service.js';

describe('Stock reservations (PostgreSQL)', () => {
  const cache = useRedisTestCaches('products-stock', 'products');
  let postgres: StartedPostgreSqlContainer | undefined;
  let db: DataSource;
  let service: ProductsService;
  beforeAll(async () => {
    postgres = await startTestPostgres('products');
    db = new DataSource({
      type: 'postgres',
      url: postgres.getConnectionUri(),
      synchronize: false,
      entities: [ProductEntity, StockReservationEntity, ProductStockEntity],
      migrations: productsMigrations,
    });
    await db.initialize();
    await db.runMigrations();
  });
  beforeEach(async () => {
    await db.query('TRUNCATE products, stock_reservations, product_stock');
    service = new ProductsService(
      db.getRepository(ProductEntity),
      cache('products').service,
    );
  });
  afterAll(async () => {
    try {
      if (db?.isInitialized) await db.destroy();
    } finally {
      await postgres?.stop();
    }
  });

  it(
    'reserves the last unit for exactly one of two competing orders',
    { timeout: 15_000 },
    async () => {
      const product = await service.create({
        name: 'Widget',
        price: 10,
        stock: 1,
      });
      const items = [{ productId: product.id, quantity: 1 }];
      let attempts = Promise.resolve<PromiseSettledResult<string>[]>([]);
      let outcomes: PromiseSettledResult<string>[];
      try {
        await db.transaction(async (manager) => {
          // Hold the last unit until both reservations actually contend in PostgreSQL.
          await manager.findOneOrFail(ProductEntity, {
            where: { id: product.id },
            lock: { mode: 'pessimistic_write' },
          });
          attempts = Promise.allSettled(
            [randomUUID(), randomUUID()].map(async (reservationId) => {
              await service.reserveStock({ reservationId, items });
              return reservationId;
            }),
          );
          await expect
            .poll(
              async () => {
                const [row] = await db.query<{ waiting: number }[]>(`
                  SELECT count(*)::int AS waiting FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'
                `);
                return row.waiting;
              },
              { timeout: 5_000 },
            )
            .toBe(2);
        });
      } finally {
        // Drain both transactions even if the contention assertion fails.
        outcomes = await attempts;
      }
      const winner = outcomes.find((result) => result.status === 'fulfilled');
      const refusal: unknown = outcomes.find(
        (result) => result.status === 'rejected',
      )?.reason;
      expect(winner).toBeDefined();
      expect(
        refusal instanceof RpcException && refusal.getError(),
      ).toMatchObject({
        statusCode: 400,
        message: `Product ${product.id} is unavailable or has insufficient stock`,
      });
      expect(
        await db
          .getRepository(ProductEntity)
          .findOneByOrFail({ id: product.id }),
      ).toMatchObject({ stock: 0 });
      expect(await db.getRepository(StockReservationEntity).find()).toEqual([
        expect.objectContaining({
          id: winner?.value,
          items,
          status: 'reserved',
        }),
      ]);
    },
  );

  it('rolls back the entire batch if a later item has insufficient stock', async () => {
    const a = await service.create({ name: 'First', price: 10, stock: 5 });
    const b = await service.create({ name: 'Second', price: 10, stock: 0 });
    const sorted = [a, b].toSorted((x, y) => x.id.localeCompare(y.id));
    await db.getRepository(ProductEntity).update(sorted[0].id, { stock: 5 });
    await db.getRepository(ProductEntity).update(sorted[1].id, { stock: 0 });
    await expect(
      service.reserveStock({
        reservationId: randomUUID(),
        items: sorted.map((p) => ({ productId: p.id, quantity: 1 })),
      }),
    ).rejects.toThrow();
    expect(
      (
        await db
          .getRepository(ProductEntity)
          .findOneByOrFail({ id: sorted[0].id })
      ).stock,
    ).toBe(5);
    expect(await db.getRepository(StockReservationEntity).count()).toBe(0);
  });

  it('allocates across buckets and restores the exact allocation once', async () => {
    const product = await service.create({
      name: 'Popular item',
      price: 10,
      stock: 12,
      stockBuckets: 8,
    });
    const dto = {
      reservationId: randomUUID(),
      items: [{ productId: product.id, quantity: 9 }],
    };
    const buckets = db.getRepository(ProductStockEntity);
    const balances = async () =>
      (
        await buckets.find({
          where: { productId: product.id },
          order: { bucket: 'ASC' },
        })
      ).map((bucket) => bucket.available);

    const starting = await balances();
    expect(starting).toEqual([2, 2, 2, 2, 1, 1, 1, 1]);
    await Promise.all([service.reserveStock(dto), service.reserveStock(dto)]);
    expect((await service.findOne(product.id)).stock).toBe(3);
    const reservation = await db
      .getRepository(StockReservationEntity)
      .findOneByOrFail({ id: dto.reservationId });
    expect(reservation.allocations).toHaveLength(5);

    await Promise.all([
      service.releaseStock({ reservationId: dto.reservationId }),
      service.releaseStock({ reservationId: dto.reservationId }),
    ]);
    expect(await balances()).toEqual(starting);
    expect((await service.findMany([product.id]))[0].stock).toBe(12);
  });

  it('keeps pre-existing reservations releasable after enabling buckets', async () => {
    const product = await service.create({
      name: 'Existing item',
      price: 10,
      stock: 12,
    });
    const dto = {
      reservationId: randomUUID(),
      items: [{ productId: product.id, quantity: 3 }],
    };
    await service.reserveStock(dto);
    expect((await service.update(product.id, { stockBuckets: 8 })).stock).toBe(
      9,
    );
    expect(
      (await service.update(product.id, { stockBuckets: 8, stock: 10 })).stock,
    ).toBe(10);
    await service.releaseStock({ reservationId: dto.reservationId });
    expect((await service.findOne(product.id)).stock).toBe(13);
    expect(
      await db
        .getRepository(ProductStockEntity)
        .countBy({ productId: product.id }),
    ).toBe(8);
  });

  it(
    'retries a reservation when buckets are enabled before its debit',
    { timeout: 15_000 },
    async () => {
      const product = await service.create({
        name: 'Existing item',
        price: 10,
        stock: 10,
      });
      const reservationId = randomUUID();
      let reservation: Promise<PromiseSettledResult<{ success: true }>[]> =
        Promise.resolve([]);
      let outcomes: Awaited<typeof reservation>;
      try {
        await db.transaction(async (manager) => {
          const products = manager.getRepository(ProductEntity);
          await products.findOneOrFail({
            where: { id: product.id },
            lock: { mode: 'pessimistic_write' },
          });
          reservation = Promise.allSettled([
            service.reserveStock({
              reservationId,
              items: [{ productId: product.id, quantity: 3 }],
            }),
          ]);
          // Wait until the reservation has read the old representation and
          // PostgreSQL has blocked its debit on the product row.
          await expect
            .poll(
              async () => {
                const [row] = await db.query<{ waiting: boolean }[]>(`
                  SELECT EXISTS (
                    SELECT FROM pg_stat_activity
                    WHERE datname = current_database()
                      AND wait_event_type = 'Lock'
                      AND query LIKE '%NOT "stockDistributed" AND "stock" >=%'
                  ) AS waiting
                `);
                return row.waiting;
              },
              { timeout: 5_000 },
            )
            .toBe(true);

          const admin = new ProductsService(
            products,
            cache('products').service,
          );
          await admin.update(product.id, { stockBuckets: 8 });
        });
      } finally {
        outcomes = await reservation;
      }

      expect(outcomes).toEqual([
        { status: 'fulfilled', value: { success: true } },
      ]);
      expect((await service.findOne(product.id)).stock).toBe(7);
      await service.releaseStock({ reservationId });
      await service.releaseStock({ reservationId });
      expect((await service.findOne(product.id)).stock).toBe(10);
      const buckets = await db.getRepository(ProductStockEntity).find({
        where: { productId: product.id },
        order: { bucket: 'ASC' },
      });
      expect(buckets.map(({ available }) => available)).toEqual([
        2, 2, 1, 1, 1, 1, 1, 1,
      ]);
    },
  );

  it('does not oversell a distributed product under concurrent reservations', async () => {
    const product = await service.create({
      name: 'Last items',
      price: 10,
      stock: 7,
      stockBuckets: 8,
    });
    const attempts = await Promise.allSettled(
      Array.from({ length: 14 }, () =>
        service.reserveStock({
          reservationId: randomUUID(),
          items: [{ productId: product.id, quantity: 1 }],
        }),
      ),
    );
    expect(
      attempts.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(7);
    expect((await service.findOne(product.id)).stock).toBe(0);
    expect(await db.getRepository(StockReservationEntity).count()).toBe(7);
  });

  it('deduplicates concurrent reserve and release requests', async () => {
    const p = await service.create({ name: 'Widget', price: 10, stock: 5 });
    const dto = {
      reservationId: randomUUID(),
      items: [{ productId: p.id, quantity: 2 }],
    };
    await Promise.all([service.reserveStock(dto), service.reserveStock(dto)]);
    expect((await service.findOne(p.id)).stock).toBe(3);
    await Promise.all([
      service.releaseStock({ reservationId: dto.reservationId }),
      service.releaseStock({ reservationId: dto.reservationId }),
    ]);
    expect((await service.findOne(p.id)).stock).toBe(5);
    await expect(service.reserveStock(dto)).rejects.toThrow();
  });

  it('prevents a late reserve after compensation created a tombstone', async () => {
    const p = await service.create({ name: 'Widget', price: 10, stock: 5 });
    const reservationId = randomUUID();
    await service.releaseStock({ reservationId });
    await expect(
      service.reserveStock({
        reservationId,
        items: [{ productId: p.id, quantity: 2 }],
      }),
    ).rejects.toThrow();
    expect((await service.findOne(p.id)).stock).toBe(5);
  });

  it('restores a legacy order exactly once', async () => {
    const p = await service.create({ name: 'Widget', price: 10, stock: 3 });
    const dto = {
      reservationId: randomUUID(),
      legacyItems: [{ productId: p.id, quantity: 2 }],
    };
    await Promise.all([service.releaseStock(dto), service.releaseStock(dto)]);
    expect((await service.findOne(p.id)).stock).toBe(5);
  });

  it('does not overwrite a reservation when updating a cached product', async () => {
    const p = await service.create({ name: 'Widget', price: 10, stock: 5 });
    await service.findOne(p.id);
    await service.reserveStock({
      reservationId: randomUUID(),
      items: [{ productId: p.id, quantity: 2 }],
    });
    await cache('products').manager.set(`product:${p.id}`, p);
    await service.update(p.id, { name: 'Updated' });
    expect((await service.findOne(p.id)).stock).toBe(3);
  });

  it('serializes a reserve racing its compensation', async () => {
    const p = await service.create({ name: 'Widget', price: 10, stock: 5 });
    const reservationId = randomUUID();
    await Promise.allSettled([
      service.reserveStock({
        reservationId,
        items: [{ productId: p.id, quantity: 2 }],
      }),
      service.releaseStock({ reservationId }),
    ]);
    expect(
      (await db.getRepository(ProductEntity).findOneByOrFail({ id: p.id }))
        .stock,
    ).toBe(5);
    expect(
      (
        await db
          .getRepository(StockReservationEntity)
          .findOneByOrFail({ id: reservationId })
      ).status,
    ).toBe('released');
  });

  it('rejects reuse of a reservation ID with different quantities', async () => {
    const p = await service.create({ name: 'Widget', price: 10, stock: 5 });
    const reservationId = randomUUID();
    await service.reserveStock({
      reservationId,
      items: [{ productId: p.id, quantity: 2 }],
    });
    await expect(
      service.reserveStock({
        reservationId,
        items: [{ productId: p.id, quantity: 3 }],
      }),
    ).rejects.toThrow();
    expect((await service.findOne(p.id)).stock).toBe(3);
  });
});
