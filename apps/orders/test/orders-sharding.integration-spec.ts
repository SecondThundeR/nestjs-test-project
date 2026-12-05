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
import {
  CancelOrderCommand,
  CreateOrderCommand,
  PayOrderCommand,
  CaptureByPaymentIdCommand,
  CapturePaymentCommand,
} from '../src/cqrs/commands.js';
import { CreateOrderHandler } from '../src/cqrs/create-order/create-order.handler.js';
import { PayOrderHandler } from '../src/cqrs/pay-order/pay-order.handler.js';
import { CaptureByPaymentIdHandler } from '../src/cqrs/capture-by-payment-id/capture-by-payment-id.handler.js';
import { CapturePaymentHandler } from '../src/cqrs/capture-payment/capture-payment.handler.js';
import source from '../src/data-source.js';
import { OrderEntity } from '../src/entities/order.entity.js';
import { OrderOperationEntity } from '../src/entities/order-operation.entity.js';
import { StockIntentEntity } from '../src/entities/stock-intent.entity.js';
import {
  isShardOneOrderId,
  ORDERS_SHARD_1_CONNECTION,
  prefersShardOne,
} from '../src/orders-sharding.js';
import { FindAllOrdersHandler } from '../src/cqrs/find-all-orders/find-all-orders.handler.js';
import { FindOneOrderHandler } from '../src/cqrs/find-one-order/find-one-order.handler.js';
import { FindOrdersPageHandler } from '../src/cqrs/find-orders-page/find-orders-page.handler.js';
import {
  FindAllOrdersQuery,
  FindOneOrderQuery,
  FindOrdersPageQuery,
} from '../src/cqrs/queries.js';
import { OrderRepositories } from '../src/order-repositories.js';
import { OrderEventsPublisher } from '../src/cqrs/event-handlers.js';
import { OrderEventOutbox } from '../src/order-event-outbox.js';
import { OrderOperations } from '../src/order-operations.js';
import { OrdersService } from '../src/orders.service.js';
import { PaginatedOrderReads } from '../src/paginated-order-reads.js';
import { StockIntents } from '../src/stock-intents.js';
import { PaypalService } from '../src/paypal/paypal.service.js';

const tables = [
  'orders',
  'order_operations',
  'order_outbox_events',
  'stock_intents',
];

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
        OrderRepositories,
        OrdersService,
        StockIntents,
        OrderOperations,
        OrderEventOutbox,
        FindOneOrderHandler,
        FindAllOrdersHandler,
        FindOrdersPageHandler,
        PaginatedOrderReads,
        CancelOrderHandler,
        CreateOrderHandler,
        PayOrderHandler,
        CaptureByPaymentIdHandler,
        CapturePaymentHandler,
        { provide: EventBus, useValue: { publish: vi.fn() } },
        {
          provide: OrderEventsPublisher,
          useValue: { publishCompletion: vi.fn() },
        },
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
      const stockIntents = moduleRef.get(StockIntents);
      const create = moduleRef.get(CreateOrderHandler);
      const pay = moduleRef.get(PayOrderHandler);
      const capture = moduleRef.get(CaptureByPaymentIdHandler);
      const findAll = moduleRef.get(FindAllOrdersHandler);
      const findOne = moduleRef.get(FindOneOrderHandler);
      const findPage = moduleRef.get(FindOrdersPageHandler);
      const [existing, sharded, other] = await Promise.all(
        [existingUser, newUser, otherUser].map((user) =>
          create.execute(new CreateOrderCommand(user, 'Test address')),
        ),
      );
      expect(await first.count()).toBe(3);
      expect(await second.count()).toBe(1);
      expect(isShardOneOrderId(sharded.id)).toBe(true);
      expect(isShardOneOrderId(existing.id)).toBe(false);
      expect(isShardOneOrderId(other.id)).toBe(false);
      expect(await findAll.execute(new FindAllOrdersQuery())).toHaveLength(4);
      expect(
        (
          await findPage.execute(
            new FindOrdersPageQuery({ userId: existingUser, limit: 10 }),
          )
        ).items.map((item) => item.id),
      ).toEqual([existing.id, existingOrder.id]);
      expect(
        (
          await findPage.execute(
            new FindOrdersPageQuery({ userId: newUser, limit: 10 }),
          )
        ).items.map((item) => item.id),
      ).toEqual([sharded.id]);
      await expect(
        findOne.execute(new FindOneOrderQuery(sharded.id, existingUser)),
      ).rejects.toThrow();

      const payment = await pay.execute(
        new PayOrderCommand(sharded.id, newUser),
      );
      await expect(
        moduleRef
          .get(CapturePaymentHandler)
          .execute(new CapturePaymentCommand(sharded.id, existingUser)),
      ).rejects.toThrow(`Order ${sharded.id} not found`);
      await expect(
        capture.execute(new CaptureByPaymentIdCommand(payment.paymentId)),
      ).resolves.toMatchObject({
        id: sharded.id,
        status: OrderStatus.PAID,
      });

      const retry = await create.execute(
        new CreateOrderCommand(newUser, 'Test address'),
      );
      const shardOperations =
        secondDatabase().getRepository(OrderOperationEntity);
      releaseUnavailable = true;
      const cancel = moduleRef.get(CancelOrderHandler);
      await expect(
        cancel.execute(new CancelOrderCommand(retry.id, newUser)),
      ).rejects.toThrow();
      expect(await shardOperations.existsBy({ id: retry.id })).toBe(true);
      releaseUnavailable = false;
      await moduleRef.get(OrderOperations).recoverOperations();
      expect(await shardOperations.existsBy({ id: retry.id })).toBe(false);
      expect(await second.findOneByOrFail({ id: retry.id })).toMatchObject({
        status: OrderStatus.CANCELLED,
      });

      const shardIntents = secondDatabase().getRepository(StockIntentEntity);
      await shardIntents.insert({ id: sharded.id });
      await stockIntents.recoverStock();
      expect(await shardIntents.existsBy({ id: sharded.id })).toBe(false);
    } finally {
      await moduleRef.close();
    }
  });
});
