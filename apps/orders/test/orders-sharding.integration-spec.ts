import { CacheService } from '@app/cache';
import { SERVICE_NAMES } from '@app/config';
import { CART_PATTERNS, OrderStatus, PRODUCT_PATTERNS } from '@app/domains';
import { EventBus } from '@nestjs/cqrs';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { of, throwError } from 'rxjs';

import { usePostgresTestDatabase } from '../../../test/utils/postgresql.js';
import {
  makePaypalCapture,
  makePaypalOrder,
} from '../../../test/utils/paypal.js';
import { CancelOrderHandler } from '../src/cqrs/cancel-order/cancel-order.handler.js';
import { CancelOrderCommand } from '../src/cqrs/commands.js';
import source from '../src/data-source.js';
import { OrderEntity } from '../src/entities/order.entity.js';
import { OrderOperationEntity } from '../src/entities/order-operation.entity.js';
import { StockIntentEntity } from '../src/entities/stock-intent.entity.js';
import {
  isShardOneOrderId,
  ORDERS_SHARD_1_CONNECTION,
  prefersShardOne,
} from '../src/orders-sharding.js';
import { OrdersService } from '../src/orders.service.js';
import { PaypalService } from '../src/paypal/paypal.service.js';

const tables = ['orders', 'order_operations', 'stock_intents'];

describe('Orders sharding', () => {
  const firstDatabase = usePostgresTestDatabase(
    'orders_shard_zero',
    source,
    tables,
  );
  const secondDatabase = usePostgresTestDatabase(
    'orders_shard_one',
    source,
    tables,
  );

  it('keeps existing buyers on shard 0 and routes orders, payments and recovery on both shards', async () => {
    const first = firstDatabase().getRepository(OrderEntity);
    const second = secondDatabase().getRepository(OrderEntity);
    const candidates = Array.from({ length: 30 }, (_, i) => `buyer-${i}`);
    const [existingUser, newUser] = candidates.filter(prefersShardOne);
    const otherUser = candidates.find((user) => !prefersShardOne(user))!;
    const existingOrder = await first.save(
      first.create({
        id: 'legacy-order',
        userId: existingUser,
        shippingAddress: 'Existing address',
      }),
    );

    const cart = {
      send: vi.fn((pattern: string) =>
        pattern === CART_PATTERNS.GET
          ? of({ items: [{ productId: 'p1', quantity: 1 }] })
          : of(undefined),
      ),
    };
    let releaseUnavailable = false;
    const products = {
      send: vi.fn((pattern: string) => {
        if (pattern === PRODUCT_PATTERNS.FIND_MANY) {
          return of([{ id: 'p1', name: 'Item', price: 20 }]);
        }
        if (pattern === PRODUCT_PATTERNS.RELEASE_STOCK && releaseUnavailable) {
          return throwError(() => new Error('Simulated temporary failure'));
        }
        return of(undefined);
      }),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        OrdersService,
        CancelOrderHandler,
        { provide: EventBus, useValue: { publish: vi.fn() } },
        { provide: getRepositoryToken(OrderEntity), useValue: first },
        {
          provide: getRepositoryToken(OrderEntity, ORDERS_SHARD_1_CONNECTION),
          useValue: second,
        },
        { provide: SERVICE_NAMES.CART, useValue: cart },
        { provide: SERVICE_NAMES.PRODUCTS, useValue: products },
        {
          provide: CacheService,
          useValue: {
            wrap: (_: string, read: () => unknown) => read(),
            del: vi.fn(),
          },
        },
        {
          provide: PaypalService,
          useValue: {
            createOrder: vi.fn().mockResolvedValue(makePaypalOrder()),
            captureOrder: vi.fn().mockResolvedValue(makePaypalCapture()),
          },
        },
      ],
    }).compile();

    try {
      const orders = moduleRef.get(OrdersService);
      const [existing, sharded, other] = await Promise.all(
        [existingUser, newUser, otherUser].map((user) =>
          orders.create(user, 'Test address'),
        ),
      );
      expect(await first.count()).toBe(3);
      expect(await second.count()).toBe(1);
      expect(isShardOneOrderId(sharded.id)).toBe(true);
      expect(isShardOneOrderId(existing.id)).toBe(false);
      expect(isShardOneOrderId(other.id)).toBe(false);
      expect(await orders.findAll()).toHaveLength(4);
      expect(
        (await orders.findPage({ userId: existingUser, limit: 10 })).items.map(
          (item) => item.id,
        ),
      ).toEqual([existing.id, existingOrder.id]);
      expect(
        (await orders.findPage({ userId: newUser, limit: 10 })).items.map(
          (item) => item.id,
        ),
      ).toEqual([sharded.id]);
      await expect(orders.findOne(sharded.id, existingUser)).rejects.toThrow();

      const payment = await orders.pay(sharded.id, newUser);
      await expect(
        orders.captureByPaymentId(payment.paymentId),
      ).resolves.toMatchObject({
        id: sharded.id,
        status: OrderStatus.PAID,
      });

      const retry = await orders.create(newUser, 'Test address');
      const shardOperations =
        secondDatabase().getRepository(OrderOperationEntity);
      releaseUnavailable = true;
      const cancel = moduleRef.get(CancelOrderHandler);
      await expect(
        cancel.execute(new CancelOrderCommand(retry.id, newUser)),
      ).rejects.toThrow();
      expect(await shardOperations.existsBy({ id: retry.id })).toBe(true);
      releaseUnavailable = false;
      await orders.recoverOperations();
      expect(await shardOperations.existsBy({ id: retry.id })).toBe(false);
      expect(await second.findOneByOrFail({ id: retry.id })).toMatchObject({
        status: OrderStatus.CANCELLED,
      });

      const shardIntents = secondDatabase().getRepository(StockIntentEntity);
      await shardIntents.insert({ id: sharded.id });
      await orders.recoverStock();
      expect(await shardIntents.existsBy({ id: sharded.id })).toBe(false);
    } finally {
      await moduleRef.close();
    }
  });
});
