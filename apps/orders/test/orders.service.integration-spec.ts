import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { OrderOperationEntity } from '../src/entities/order-operation.entity.js';
import { StockIntentEntity } from '../src/entities/stock-intent.entity.js';
import { EventBus } from '@nestjs/cqrs';
import { Logger } from '@nestjs/common';
import { CacheService } from '@app/cache';
import { SERVICE_NAMES } from '@app/config';
import {
  type Cart,
  CART_PATTERNS,
  type CartItem,
  type OrderPagePayload,
  orderPagePayloadSchema,
  ORDER_EVENTS,
  OrderStatus,
  type Product,
  PRODUCT_PATTERNS,
} from '@app/domains';
import { RpcException } from '@nestjs/microservices';
import { Test, type TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { of, throwError } from 'rxjs';
import { DataSource } from 'typeorm';

import { useRedisTestCaches } from '../../../test/utils/redis.js';
import {
  startTestPostgres,
  usePostgresTestDatabase,
} from '../../../test/utils/postgresql.js';
import source from '../src/data-source.js';
import {
  makePaypalCapture,
  makePaypalOrder,
  makePaypalRefund,
} from '../../../test/utils/paypal.js';
import { CancelOrderHandler } from '../src/cqrs/cancel-order/cancel-order.handler.js';
import {
  CancelOrderCommand,
  CreateOrderCommand,
  PayOrderCommand,
  CapturePaymentCommand,
  CaptureByPaymentIdCommand,
  UpdateOrderStatusCommand,
} from '../src/cqrs/commands.js';
import { CreateOrderHandler } from '../src/cqrs/create-order/create-order.handler.js';
import { PayOrderHandler } from '../src/cqrs/pay-order/pay-order.handler.js';
import { CapturePaymentHandler } from '../src/cqrs/capture-payment/capture-payment.handler.js';
import { CaptureByPaymentIdHandler } from '../src/cqrs/capture-by-payment-id/capture-by-payment-id.handler.js';
import { UpdateOrderStatusHandler } from '../src/cqrs/update-order-status/update-order-status.handler.js';
import { OrderEntity } from '../src/entities/order.entity.js';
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

const USER = 'user-1';
const ADDRESS = '1 Test Street';

function makeProduct(overrides: Partial<Product> = {}): Product {
  const now = new Date().toISOString();
  return {
    id: 'p-1',
    name: 'Widget',
    description: '',
    price: 10,
    stock: 100,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCartItem(overrides: Partial<CartItem> = {}): CartItem {
  return {
    productId: 'p-1',
    name: 'Widget',
    price: 10,
    quantity: 2,
    subtotal: 20,
    ...overrides,
  };
}

function makeCart(items: CartItem[]): Cart {
  return {
    userId: USER,
    items,
    total: items.reduce((sum, item) => sum + item.subtotal, 0),
    updatedAt: new Date().toISOString(),
  };
}

describe('Order operations and recovery', () => {
  let service: OrdersService;
  let cancelHandler: CancelOrderHandler;
  let productsClient: { send: Mock };
  let cartClient: { send: Mock };
  let paypal: {
    createOrder: Mock;
    getOrder: Mock;
    captureOrder: Mock;
    refundCapture: Mock;
  };
  const database = usePostgresTestDatabase('orders_service', source, [
    'orders',
    'order_operations',
    'order_outbox_events',
    'stock_intents',
  ]);
  let moduleRef: TestingModule;
  const cache = useRedisTestCaches('orders-service', 'orders');

  beforeEach(async () => {
    productsClient = { send: vi.fn() };
    cartClient = { send: vi.fn() };
    paypal = {
      createOrder: vi.fn(),
      getOrder: vi.fn(),
      captureOrder: vi.fn(),
      refundCapture: vi.fn(),
    };
    const { service: cacheService } = cache('orders');

    moduleRef = await Test.createTestingModule({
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
        CapturePaymentHandler,
        CaptureByPaymentIdHandler,
        UpdateOrderStatusHandler,
        { provide: EventBus, useValue: { publish: vi.fn() } },
        {
          provide: OrderEventsPublisher,
          useValue: { publishCompletion: vi.fn() },
        },
        {
          provide: getRepositoryToken(OrderEntity),
          useValue: database().getRepository(OrderEntity),
        },
        { provide: SERVICE_NAMES.PRODUCTS, useValue: productsClient },
        { provide: SERVICE_NAMES.CART, useValue: cartClient },
        { provide: CacheService, useValue: cacheService },
        { provide: PaypalService, useValue: paypal },
      ],
    }).compile();

    service = moduleRef.get(OrdersService);
    cancelHandler = moduleRef.get(CancelOrderHandler);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await moduleRef.close();
  });

  function create(userId: string, shippingAddress: string) {
    return moduleRef
      .get(CreateOrderHandler)
      .execute(new CreateOrderCommand(userId, shippingAddress));
  }

  function pay(id: string, userId?: string) {
    return moduleRef
      .get(PayOrderHandler)
      .execute(new PayOrderCommand(id, userId));
  }

  function capturePayment(id: string, userId?: string) {
    return moduleRef
      .get(CapturePaymentHandler)
      .execute(new CapturePaymentCommand(id, userId));
  }

  function captureByPaymentId(paymentId: string) {
    return moduleRef
      .get(CaptureByPaymentIdHandler)
      .execute(new CaptureByPaymentIdCommand(paymentId));
  }

  function updateStatus(id: string, status: OrderStatus) {
    return moduleRef
      .get(UpdateOrderStatusHandler)
      .execute(new UpdateOrderStatusCommand(id, status));
  }

  function cancel(id: string, userId?: string) {
    return cancelHandler.execute(new CancelOrderCommand(id, userId));
  }

  function findOne(id: string, userId?: string) {
    return moduleRef
      .get(FindOneOrderHandler)
      .execute(new FindOneOrderQuery(id, userId));
  }

  function findAll(userId?: string) {
    return moduleRef
      .get(FindAllOrdersHandler)
      .execute(new FindAllOrdersQuery(userId));
  }

  function findPage(payload: OrderPagePayload) {
    return moduleRef
      .get(FindOrdersPageHandler)
      .execute(new FindOrdersPageQuery(payload));
  }

  async function createOrder() {
    cartClient.send.mockImplementation((pattern: string) => {
      if (pattern === CART_PATTERNS.GET) {
        return of(makeCart([makeCartItem()]));
      }
      return of(undefined);
    });
    productsClient.send.mockImplementation((pattern: string) => {
      if (pattern === PRODUCT_PATTERNS.FIND_MANY) {
        return of([makeProduct({ stock: 5 })]);
      }
      return of(makeProduct());
    });

    return create(USER, ADDRESS);
  }

  async function payAndCapture(orderId: string) {
    paypal.createOrder.mockResolvedValue(makePaypalOrder());
    paypal.captureOrder.mockResolvedValue(makePaypalCapture());
    await pay(orderId);
    await capturePayment(orderId);
  }

  describe('create', () => {
    it('builds a PENDING order from the cart and products', async () => {
      const order = await createOrder();

      expect(order).toMatchObject({
        userId: USER,
        shippingAddress: ADDRESS,
        status: OrderStatus.PENDING,
        total: 20,
      });
      expect(order.items).toEqual([
        {
          productId: 'p-1',
          name: 'Widget',
          price: 10,
          quantity: 2,
          subtotal: 20,
        },
      ]);
      expect(typeof order.id).toBe('string');
    });

    it('reads the cart via the cart client GET pattern', async () => {
      await createOrder();

      expect(cartClient.send).toHaveBeenCalledWith(CART_PATTERNS.GET, USER);
    });

    it('reserves all ordered items in one operation', async () => {
      await createOrder();

      expect(productsClient.send).toHaveBeenCalledWith(
        PRODUCT_PATTERNS.RESERVE_STOCK,
        {
          reservationId: expect.any(String),
          items: [{ productId: 'p-1', quantity: 2 }],
        },
      );
    });

    it('does not clear the cart synchronously (the cart reacts to the Kafka order.created event)', async () => {
      await createOrder();

      expect(cartClient.send).not.toHaveBeenCalledWith(
        CART_PATTERNS.CLEAR,
        USER,
      );
    });

    it('persists the order so it can be retrieved afterwards', async () => {
      const order = await createOrder();

      await expect(findOne(order.id)).resolves.toEqual(order);
      await expect(findAll(USER)).resolves.toContainEqual(order);
    });

    it('throws RpcException when the cart is empty', async () => {
      cartClient.send.mockReturnValue(of(makeCart([])));

      await expect(create(USER, ADDRESS)).rejects.toBeInstanceOf(RpcException);
    });

    it('throws RpcException when a product no longer exists', async () => {
      cartClient.send.mockReturnValue(of(makeCart([makeCartItem()])));
      productsClient.send.mockReturnValue(of([]));

      await expect(create(USER, ADDRESS)).rejects.toBeInstanceOf(RpcException);
    });

    it('throws RpcException when stock is insufficient', async () => {
      cartClient.send.mockReturnValue(
        of(makeCart([makeCartItem({ quantity: 10 })])),
      );
      productsClient.send.mockReturnValue(of([makeProduct({ stock: 3 })]));

      await expect(create(USER, ADDRESS)).rejects.toBeInstanceOf(RpcException);
    });
  });

  describe('findAll', () => {
    it('returns an empty list when there are no orders', async () => {
      await expect(findAll()).resolves.toEqual([]);
    });

    it('filters by userId when one is provided', async () => {
      const order = await createOrder();

      await expect(findAll(USER)).resolves.toEqual([order]);
      await expect(findAll('someone-else')).resolves.toEqual([]);
    });
  });

  describe('findPage', () => {
    it(
      'accepts an empty replica page and falls back when the replica stops',
      { timeout: 60_000 },
      async () => {
        const order = await createOrder();
        const primary = database().options;
        if (primary.type !== 'postgres') throw new Error('Expected PostgreSQL');
        const replica = await startTestPostgres('orders_page_replica');
        const replicaUrl = replica.getConnectionUri();
        const replicaSetup = new DataSource({ ...primary, url: replicaUrl });
        const connection = new DataSource({
          type: 'postgres',
          entities: primary.entities,
          connectTimeoutMS: 1500,
          replication: {
            defaultMode: 'master',
            master: primary,
            slaves: [{ url: replicaUrl }],
          },
        });
        let replicaStopped = false;
        try {
          await replicaSetup.initialize();
          await replicaSetup.destroy();
          await connection.initialize();
          const handler = new FindOrdersPageHandler(
            new PaginatedOrderReads(
              new OrderRepositories(connection.getRepository(OrderEntity)),
            ),
          );
          const query = new FindOrdersPageQuery({ userId: USER, limit: 20 });

          await expect(handler.execute(query)).resolves.toEqual({
            items: [],
            nextCursor: null,
          });
          await replica.stop();
          replicaStopped = true;
          await expect(handler.execute(query)).resolves.toEqual({
            items: [order],
            nextCursor: null,
          });
        } finally {
          try {
            if (connection.isInitialized) await connection.destroy();
            if (replicaSetup.isInitialized) await replicaSetup.destroy();
          } finally {
            if (!replicaStopped) await replica.stop();
          }
        }
      },
    );

    it.each([
      ['ECONNREFUSED', true],
      ['42703', false],
    ])(
      'retries on primary only for a replica connection error (%s)',
      async (code, retry) => {
        const order = await createOrder();
        const source = database();
        const original = source.createQueryRunner.bind(source);
        const failure = Object.assign(new Error('Replica query failed'), {
          code,
        });
        const createRunner = vi
          .spyOn(source, 'createQueryRunner')
          .mockImplementation((mode) => {
            const runner = original(mode);
            if (mode === 'slave')
              vi.spyOn(runner, 'connect').mockRejectedValueOnce(failure);
            return runner;
          });
        const replicated = source.driver.isReplicated;
        source.driver.isReplicated = true;

        try {
          const expected = retry
            ? {
                status: 'fulfilled',
                value: { items: [order], nextCursor: null },
              }
            : { status: 'rejected', reason: failure };
          await expect(
            Promise.allSettled([findPage({ userId: USER, limit: 20 })]),
          ).resolves.toEqual([expected]);
          expect(createRunner.mock.calls.map(([mode]) => mode)).toEqual(
            retry ? ['slave', 'master'] : ['slave'],
          );
        } finally {
          source.driver.isReplicated = replicated;
          createRunner.mockRestore();
        }
      },
    );

    it('paginates only the owner orders across ties and sub-millisecond timestamps', async () => {
      await database().query(
        `INSERT INTO "orders" ("id", "userId", "shippingAddress", "createdAt")
         VALUES ('a', $1, $2, '2026-06-15T10:00:00.123456Z'),
                ('b', $1, $2, '2026-06-15T10:00:00.123456Z'),
                ('z', $1, $2, '2026-06-15T10:00:00.123455Z'),
                ('x', 'another-user', $2, '2026-06-15T10:00:00.123457Z')`,
        [USER, ADDRESS],
      );
      const first = await findPage({ userId: USER, limit: 1 });
      expect(first.items.map(({ id }) => id)).toEqual(['b']);
      expect(first.nextCursor).toBe('2026-06-15T10:00:00.123456Z~b');

      const last = await findPage(
        orderPagePayloadSchema.parse({
          userId: USER,
          limit: 2,
          cursor: first.nextCursor,
        }),
      );
      expect(last.items.map(({ id }) => id)).toEqual(['a', 'z']);
      expect(last.nextCursor).toBeNull();
    });
  });

  describe('findOne', () => {
    it('throws RpcException for an unknown id', async () => {
      await expect(findOne('missing')).rejects.toThrow(RpcException);
    });

    it('returns the order for its owner', async () => {
      const order = await createOrder();

      await expect(findOne(order.id, USER)).resolves.toMatchObject({
        id: order.id,
      });
    });

    it('hides a cached order from another user as not found', async () => {
      const order = await createOrder();

      await findOne(order.id, USER);
      const error: unknown = await findOne(order.id, 'someone-else').catch(
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toMatchObject({
        statusCode: 404,
      });
    });

    it('blocks owner-scoped cancel for a different user', async () => {
      const order = await createOrder();

      await expect(cancel(order.id, 'someone-else')).rejects.toBeInstanceOf(
        RpcException,
      );
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.PENDING,
      });
    });
  });

  describe('updateStatus', () => {
    it('moves a paid order to SHIPPED and then DELIVERED', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);

      const shipped = await updateStatus(order.id, OrderStatus.SHIPPED);
      expect(shipped.status).toBe(OrderStatus.SHIPPED);

      const delivered = await updateStatus(order.id, OrderStatus.DELIVERED);
      expect(delivered.status).toBe(OrderStatus.DELIVERED);
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.DELIVERED,
      });
    });

    it('returns the order unchanged when the status is the same', async () => {
      const order = await createOrder();

      const result = await updateStatus(order.id, OrderStatus.PENDING);

      expect(result.status).toBe(OrderStatus.PENDING);
    });

    it('throws RpcException when shipping an unpaid order', async () => {
      const order = await createOrder();

      await expect(updateStatus(order.id, OrderStatus.SHIPPED)).rejects.toThrow(
        RpcException,
      );
    });

    it('throws RpcException when marking an order PAID manually', async () => {
      const order = await createOrder();

      await expect(updateStatus(order.id, OrderStatus.PAID)).rejects.toThrow(
        RpcException,
      );
    });

    it('throws RpcException when cancelling via a status update', async () => {
      const order = await createOrder();

      await expect(
        updateStatus(order.id, OrderStatus.CANCELLED),
      ).rejects.toThrow(RpcException);
    });

    it('throws RpcException when moving a delivered order backwards', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      await updateStatus(order.id, OrderStatus.SHIPPED);
      await updateStatus(order.id, OrderStatus.DELIVERED);

      await expect(updateStatus(order.id, OrderStatus.SHIPPED)).rejects.toThrow(
        RpcException,
      );
    });

    it('throws RpcException for an unknown id', async () => {
      await expect(
        updateStatus('missing', OrderStatus.SHIPPED),
      ).rejects.toThrow(RpcException);
    });

    it('throws RpcException when the order is cancelled', async () => {
      const order = await createOrder();
      await cancel(order.id);

      await expect(updateStatus(order.id, OrderStatus.SHIPPED)).rejects.toThrow(
        RpcException,
      );
    });

    it('blocks shipping while a refund is pending', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      paypal.refundCapture.mockRejectedValue(new Error('offline'));
      await expect(cancel(order.id)).rejects.toThrow('offline');
      await expect(updateStatus(order.id, OrderStatus.SHIPPED)).rejects.toThrow(
        RpcException,
      );
      await expect(
        database().getRepository(OrderEntity).findOneByOrFail({ id: order.id }),
      ).resolves.toMatchObject({ status: OrderStatus.PAID });
    });

    it('rejects a cached order that disappeared before transition', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      await findOne(order.id);
      await database().getRepository(OrderEntity).delete(order.id);
      await expect(updateStatus(order.id, OrderStatus.SHIPPED)).rejects.toThrow(
        RpcException,
      );
    });
  });

  describe('pay', () => {
    it('creates a PayPal order and stores its id on the order', async () => {
      const order = await createOrder();
      paypal.createOrder.mockResolvedValue(makePaypalOrder());

      const payment = await pay(order.id);

      expect(paypal.createOrder).toHaveBeenCalledWith(order.id, order.total);
      expect(payment).toEqual({
        orderId: order.id,
        paymentId: 'pp-1',
        paymentStatus: 'CREATED',
        approveUrl: 'https://paypal.test/approve',
      });
      await expect(findOne(order.id)).resolves.toMatchObject({
        paymentId: 'pp-1',
        status: OrderStatus.PENDING,
      });
    });

    it('throws RpcException when the order is not pending', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      paypal.createOrder.mockClear();

      await expect(pay(order.id)).rejects.toBeInstanceOf(RpcException);
      expect(paypal.createOrder).not.toHaveBeenCalled();
    });

    it('reuses an existing PayPal checkout', async () => {
      const order = await createOrder();
      const checkout = makePaypalOrder();
      paypal.createOrder.mockResolvedValue(checkout);
      paypal.getOrder.mockResolvedValue(checkout);

      const payment = await pay(order.id);
      await expect(pay(order.id)).resolves.toEqual(payment);

      expect(paypal.getOrder).toHaveBeenCalledWith(checkout.id);
      expect(paypal.createOrder).toHaveBeenCalledTimes(1);
    });

    it('replaces a checkout PayPal reports as voided', async () => {
      const order = await createOrder();
      const checkout = makePaypalOrder();
      const replacement = makePaypalOrder({ id: 'pp-replacement' });
      paypal.createOrder.mockResolvedValueOnce(checkout);
      await pay(order.id);

      paypal.getOrder.mockResolvedValue({ ...checkout, status: 'VOIDED' });
      paypal.createOrder.mockResolvedValueOnce(replacement);
      await expect(pay(order.id)).resolves.toMatchObject({
        paymentId: replacement.id,
      });
      await expect(findOne(order.id)).resolves.toMatchObject({
        paymentId: replacement.id,
      });
      await expect(captureByPaymentId(checkout.id)).rejects.toMatchObject({
        error: { statusCode: 404 },
      });
      expect(paypal.captureOrder).not.toHaveBeenCalled();
    });

    it('preserves the checkout when its status cannot be verified', async () => {
      const order = await createOrder();
      const checkout = makePaypalOrder();
      paypal.createOrder.mockResolvedValueOnce(checkout);
      await pay(order.id);

      const failure = new Error('PayPal lookup unavailable');
      paypal.getOrder.mockRejectedValueOnce(failure);
      await expect(pay(order.id)).rejects.toBe(failure);
      expect(paypal.createOrder).toHaveBeenCalledTimes(1);
      await expect(findOne(order.id)).resolves.toMatchObject({
        paymentId: checkout.id,
      });
    });

    it('does not overwrite a checkout replaced by another request', async () => {
      const order = await createOrder();
      const checkout = makePaypalOrder();
      paypal.createOrder.mockResolvedValueOnce(checkout);
      await pay(order.id);

      paypal.getOrder.mockResolvedValue({ ...checkout, status: 'VOIDED' });
      paypal.createOrder
        .mockImplementationOnce(async () => {
          await pay(order.id);
          return makePaypalOrder({ id: 'pp-late' });
        })
        .mockResolvedValueOnce(makePaypalOrder({ id: 'pp-winner' }));

      await expect(pay(order.id)).rejects.toMatchObject({
        error: { statusCode: 409 },
      });
      await expect(findOne(order.id)).resolves.toMatchObject({
        paymentId: 'pp-winner',
      });
    });

    it('throws RpcException for an unknown id', async () => {
      await expect(pay('missing')).rejects.toBeInstanceOf(RpcException);
    });

    it('does not attach the payment when the order changes mid-flight', async () => {
      const order = await createOrder();
      productsClient.send.mockImplementation(() => of(makeProduct()));
      paypal.createOrder.mockImplementation(async () => {
        await cancel(order.id);
        return makePaypalOrder();
      });

      await expect(pay(order.id)).rejects.toBeInstanceOf(RpcException);
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.CANCELLED,
        paymentId: null,
      });
    });
  });

  async function createPaidForOrder() {
    const order = await createOrder();
    paypal.createOrder.mockResolvedValue(makePaypalOrder());
    await pay(order.id);
    return order;
  }

  describe('capturePayment', () => {
    it('captures the payment and marks the order as PAID', async () => {
      const order = await createPaidForOrder();
      paypal.captureOrder.mockResolvedValue(makePaypalCapture());

      const paid = await capturePayment(order.id);

      expect(paypal.captureOrder).toHaveBeenCalledWith('pp-1');
      expect(paid.status).toBe(OrderStatus.PAID);
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.PAID,
        captureId: 'cap-1',
      });
    });

    it('is idempotent for an already paid order', async () => {
      const order = await createPaidForOrder();
      paypal.captureOrder.mockResolvedValue(makePaypalCapture());
      await capturePayment(order.id);
      paypal.captureOrder.mockClear();

      const paid = await capturePayment(order.id);

      expect(paid.status).toBe(OrderStatus.PAID);
      expect(paypal.captureOrder).not.toHaveBeenCalled();
    });

    it('throws RpcException when the capture is not completed', async () => {
      const order = await createPaidForOrder();
      paypal.captureOrder.mockResolvedValue(
        makePaypalCapture({ status: 'DECLINED', captureId: null }),
      );

      await expect(capturePayment(order.id)).rejects.toBeInstanceOf(
        RpcException,
      );
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.PENDING,
      });
    });

    it('throws RpcException when the order has no payment to capture', async () => {
      const order = await createOrder();

      await expect(capturePayment(order.id)).rejects.toBeInstanceOf(
        RpcException,
      );
      expect(paypal.captureOrder).not.toHaveBeenCalled();
    });

    it('throws RpcException when the order is cancelled', async () => {
      const order = await createPaidForOrder();
      productsClient.send.mockImplementation(() => of(makeProduct()));
      await cancel(order.id);

      await expect(capturePayment(order.id)).rejects.toBeInstanceOf(
        RpcException,
      );
      expect(paypal.captureOrder).not.toHaveBeenCalled();
    });

    it('throws RpcException for an unknown id', async () => {
      await expect(capturePayment('missing')).rejects.toBeInstanceOf(
        RpcException,
      );
    });

    it('blocks cancellation while capture is pending', async () => {
      const order = await createPaidForOrder();
      paypal.captureOrder.mockRejectedValueOnce(new Error('response lost'));
      await expect(capturePayment(order.id)).rejects.toThrow('response lost');

      await expect(cancel(order.id)).rejects.toThrow(
        'Another order operation is pending',
      );
      expect(paypal.refundCapture).not.toHaveBeenCalled();

      paypal.captureOrder.mockResolvedValue(makePaypalCapture());
      await expect(capturePayment(order.id)).resolves.toMatchObject({
        status: OrderStatus.PAID,
      });
    });

    it('recovers a capture after a lost response', async () => {
      const order = await createPaidForOrder();
      paypal.captureOrder.mockRejectedValueOnce(new Error('response lost'));
      await expect(capturePayment(order.id)).rejects.toThrow('response lost');
      expect(
        await database()
          .getRepository(OrderOperationEntity)
          .findOneBy({ id: order.id }),
      ).toMatchObject({ kind: 'capture' });
      paypal.captureOrder.mockResolvedValue(makePaypalCapture());
      await moduleRef.get(OrderOperations).recoverOperations();
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.PAID,
      });
      expect(await database().getRepository(OrderOperationEntity).count()).toBe(
        0,
      );
    });
  });

  describe('captureByPaymentId', () => {
    it('captures the payment of the order matching the PayPal order id', async () => {
      const order = await createOrder();
      paypal.createOrder.mockResolvedValue(makePaypalOrder());
      paypal.captureOrder.mockResolvedValue(makePaypalCapture());
      await pay(order.id);

      const paid = await captureByPaymentId('pp-1');

      expect(paid.id).toBe(order.id);
      expect(paid.status).toBe(OrderStatus.PAID);
      expect(paypal.captureOrder).toHaveBeenCalledWith('pp-1');
    });

    it('does not capture a replacement payment for an older return token', async () => {
      const order = await createOrder();
      paypal.createOrder.mockResolvedValue(makePaypalOrder());
      paypal.captureOrder.mockResolvedValue(makePaypalCapture());
      await pay(order.id);

      const [repository] = moduleRef.get(OrderRepositories).shards;
      const find = repository.find.bind(repository);
      vi.spyOn(repository, 'find').mockImplementationOnce(async (options) => {
        const matches = await find(options);
        await repository.update(order.id, { paymentId: 'pp-replacement' });
        return matches;
      });

      await expect(captureByPaymentId('pp-1')).rejects.toMatchObject({
        error: { statusCode: 404 },
      });
      expect(paypal.captureOrder).not.toHaveBeenCalled();
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.PENDING,
      });
    });

    it('throws RpcException for an unknown payment id', async () => {
      await expect(captureByPaymentId('missing')).rejects.toThrow(RpcException);
      expect(paypal.captureOrder).not.toHaveBeenCalled();
    });
  });

  describe('cancel', () => {
    it('cancels a pending order and restocks the products', async () => {
      const order = await createOrder();
      productsClient.send.mockClear();
      productsClient.send.mockImplementation((pattern: string) => {
        if (pattern === PRODUCT_PATTERNS.FIND_ONE) {
          return of(makeProduct({ stock: 3 }));
        }
        return of(makeProduct());
      });

      const cancelled = await cancel(order.id);

      expect(cancelled.status).toBe(OrderStatus.CANCELLED);
      expect(productsClient.send).toHaveBeenCalledWith(
        PRODUCT_PATTERNS.RELEASE_STOCK,
        {
          reservationId: order.id,
          legacyItems: [{ productId: 'p-1', quantity: 2 }],
        },
      );
    });

    it('retries a failed stock release when cancellation is repeated', async () => {
      const order = await createOrder();
      productsClient.send.mockReturnValueOnce(
        throwError(() => new Error('down')),
      );
      await expect(cancel(order.id)).rejects.toThrow('down');
      productsClient.send.mockReturnValue(of({ success: true }));
      await expect(cancel(order.id)).resolves.toMatchObject({
        status: OrderStatus.CANCELLED,
      });
      expect(productsClient.send).toHaveBeenLastCalledWith(
        PRODUCT_PATTERNS.RELEASE_STOCK,
        {
          reservationId: order.id,
          legacyItems: [{ productId: 'p-1', quantity: 2 }],
        },
      );
    });

    it('does not refund when cancelling an unpaid order', async () => {
      const order = await createOrder();
      productsClient.send.mockImplementation(() => of(makeProduct()));

      const cancelled = await cancel(order.id);

      expect(cancelled.status).toBe(OrderStatus.CANCELLED);
      expect(paypal.refundCapture).not.toHaveBeenCalled();
    });

    it('refunds the payment when cancelling a paid order', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      paypal.refundCapture.mockResolvedValue(makePaypalRefund());
      productsClient.send.mockImplementation(() => of(makeProduct()));

      const cancelled = await cancel(order.id);

      expect(paypal.refundCapture).toHaveBeenCalledWith('cap-1');
      expect(cancelled.status).toBe(OrderStatus.CANCELLED);
    });

    it('cancels the order when the refund is still pending', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      paypal.refundCapture.mockResolvedValue(
        makePaypalRefund({ status: 'PENDING' }),
      );
      productsClient.send.mockImplementation(() => of(makeProduct()));

      const cancelled = await cancel(order.id);

      expect(cancelled.status).toBe(OrderStatus.CANCELLED);
    });

    it('keeps the order PAID when the refund fails', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      paypal.refundCapture.mockResolvedValue(
        makePaypalRefund({ status: 'FAILED' }),
      );

      await expect(cancel(order.id)).rejects.toBeInstanceOf(RpcException);
      await expect(findOne(order.id)).resolves.toMatchObject({
        status: OrderStatus.PAID,
      });
    });

    it('throws RpcException when a paid order has no capture to refund', async () => {
      const order = await createOrder();
      paypal.createOrder.mockResolvedValue(
        makePaypalOrder({ approveUrl: null }),
      );
      paypal.captureOrder.mockResolvedValue(
        makePaypalCapture({ captureId: null }),
      );
      await pay(order.id);
      await capturePayment(order.id);

      await expect(cancel(order.id)).rejects.toBeInstanceOf(RpcException);
      expect(paypal.refundCapture).not.toHaveBeenCalled();
    });

    it('is idempotent for an already cancelled order', async () => {
      const order = await createOrder();
      productsClient.send.mockImplementation(() => of(makeProduct()));
      await cancel(order.id);
      productsClient.send.mockClear();

      const result = await cancel(order.id);

      expect(result.status).toBe(OrderStatus.CANCELLED);
      expect(productsClient.send).toHaveBeenCalledWith(
        PRODUCT_PATTERNS.RELEASE_STOCK,
        expect.objectContaining({ reservationId: order.id }),
      );
    });

    it('throws RpcException when the order is already shipped', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      await updateStatus(order.id, OrderStatus.SHIPPED);

      await expect(cancel(order.id)).rejects.toBeInstanceOf(RpcException);
    });

    it('throws RpcException for an unknown id', async () => {
      await expect(cancel('missing')).rejects.toBeInstanceOf(RpcException);
    });

    it('recovers a failed stock release without refunding the paid order again', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      paypal.refundCapture.mockResolvedValue(makePaypalRefund());
      productsClient.send.mockReturnValueOnce(
        throwError(() => new Error('offline')),
      );
      await expect(cancel(order.id)).rejects.toThrow('offline');
      expect(
        await database().getRepository(OrderEntity).findOneBy({ id: order.id }),
      ).toMatchObject({ status: OrderStatus.CANCELLED });
      expect(
        await database()
          .getRepository(OrderOperationEntity)
          .findOneBy({ id: order.id }),
      ).toMatchObject({ kind: 'release' });
      expect(paypal.refundCapture).toHaveBeenCalledWith('cap-1');
      productsClient.send.mockReturnValue(of({ success: true }));
      await moduleRef.get(OrderOperations).recoverOperations();
      expect(paypal.refundCapture).toHaveBeenCalledTimes(1);
      expect(await database().getRepository(OrderOperationEntity).count()).toBe(
        0,
      );
    });
  });

  describe('order recovery', () => {
    const offline = new Error('Products unavailable');
    const shortage = {
      statusCode: 400,
      message: 'Insufficient stock',
      error: 'Bad Request',
    };

    it.each([
      [shortage, new RpcException(shortage)],
      [
        { statusCode: 400, message: 123 },
        { statusCode: 400, message: 123 },
      ],
      [offline, offline],
      [null, null],
    ] as const)(
      'preserves the meaning of a reserve failure %j and compensates',
      async (error, expected) => {
        cartClient.send.mockReturnValue(of(makeCart([makeCartItem()])));
        productsClient.send.mockImplementation((pattern: string) => {
          if (pattern === PRODUCT_PATTERNS.FIND_MANY)
            return of([makeProduct()]);
          if (pattern === PRODUCT_PATTERNS.RESERVE_STOCK)
            return throwError(() => error);
          return of({ success: true });
        });

        await expect(create(USER, ADDRESS)).rejects.toEqual(expected);
        expect(productsClient.send).toHaveBeenCalledWith(
          PRODUCT_PATTERNS.RELEASE_STOCK,
          {
            reservationId: expect.any(String),
          },
        );
        expect(await database().getRepository(StockIntentEntity).count()).toBe(
          0,
        );
        expect(await database().getRepository(OrderEntity).count()).toBe(0);
      },
    );

    it('retains the intent if both reserve and compensation fail, then recovers it', async () => {
      cartClient.send.mockReturnValue(of(makeCart([makeCartItem()])));
      productsClient.send.mockImplementation((pattern: string) =>
        pattern === PRODUCT_PATTERNS.FIND_MANY
          ? of([makeProduct()])
          : throwError(() => offline),
      );
      await expect(create(USER, ADDRESS)).rejects.toThrow(offline.message);
      const intents = database().getRepository(StockIntentEntity);
      expect(await intents.count()).toBe(1);
      await moduleRef.get(StockIntents).recoverStock();
      expect(await intents.count()).toBe(1);
      productsClient.send.mockReturnValue(of({ success: true }));
      await moduleRef.get(StockIntents).recoverStock();
      expect(await intents.count()).toBe(0);
    });

    it('clears a leftover intent for a committed order without releasing its stock', async () => {
      const order = await createOrder();
      const intents = database().getRepository(StockIntentEntity);
      await intents.insert({ id: order.id });
      productsClient.send.mockClear();
      await moduleRef.get(StockIntents).recoverStock();
      expect(await intents.count()).toBe(0);
      expect(productsClient.send).not.toHaveBeenCalled();
    });

    it('does not release a reserve if another worker already cleared its intent', async () => {
      const intents = database().getRepository(StockIntentEntity);
      vi.spyOn(intents, 'find').mockResolvedValueOnce([
        { id: 'missing', createdAt: new Date() },
      ]);
      productsClient.send.mockClear();
      await moduleRef.get(StockIntents).recoverStock();
      expect(productsClient.send).not.toHaveBeenCalled();
    });

    it.each([
      [
        'stock',
        StockIntentEntity,
        () => moduleRef.get(StockIntents).recoverStock(),
        'Stock recovery scan failed',
      ],
      [
        'operations',
        OrderOperationEntity,
        () => moduleRef.get(OrderOperations).recoverOperations(),
        'Order operation scan failed',
      ],
    ] as const)(
      'logs database failures when scanning %s',
      async (_name, entity, recover, message) => {
        vi.spyOn(
          database().getRepository(entity),
          'find',
        ).mockRejectedValueOnce(new Error('database unavailable'));
        const log = vi
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        await recover();
        expect(log).toHaveBeenCalledWith(expect.stringContaining(message));
      },
    );

    it('returns a conflict when the status changes after the initial read', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      await findOne(order.id);
      await database()
        .getRepository(OrderEntity)
        .update(order.id, { status: OrderStatus.DELIVERED });
      await expect(updateStatus(order.id, OrderStatus.SHIPPED)).rejects.toThrow(
        'was modified concurrently',
      );
    });

    it('rejects capture while a refund is pending', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      await database()
        .getRepository(OrderOperationEntity)
        .insert({ id: order.id, kind: 'refund' });
      await expect(capturePayment(order.id)).rejects.toThrow(
        'Another order operation is pending',
      );
    });

    it.each([
      ['order ID', (id: string) => capturePayment(id)],
      ['payment ID', () => captureByPaymentId('pp-1')],
    ] as const)(
      'retries a pending capture by %s',
      async (_identifier, capture) => {
        const order = await createPaidForOrder();
        await database()
          .getRepository(OrderOperationEntity)
          .insert({ id: order.id, kind: 'capture' });
        paypal.captureOrder.mockResolvedValue(makePaypalCapture());
        await expect(capture(order.id)).resolves.toMatchObject({
          status: OrderStatus.PAID,
        });
        expect(paypal.captureOrder).toHaveBeenCalledExactlyOnceWith('pp-1');
      },
    );

    it('handles a stale operation scan and defers a refund without a capture ID', async () => {
      const order = await createOrder();
      const operations = database().getRepository(OrderOperationEntity);
      await operations.insert({ id: order.id, kind: 'refund' });
      // The foreign key prevents orphan rows, but the worker can act on a stale scan.
      vi.spyOn(operations, 'find').mockResolvedValueOnce([
        operations.create({ id: 'missing', kind: 'release' }),
        ...(await operations.find()),
      ]);
      const log = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      await moduleRef.get(OrderOperations).recoverOperations();
      expect(paypal.refundCapture).not.toHaveBeenCalled();
      const pending = await operations.find();
      expect(pending).toHaveLength(1);
      expect(pending[0].nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('Order operation deferred for missing'),
      );
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('payment cannot be refunded automatically'),
      );
    });

    it('publishes recovered events and skips a capture notification for an already shipped order', async () => {
      const capture = await createPaidForOrder();
      const cancel = await createOrder();
      const shipped = await createOrder();
      await payAndCapture(shipped.id);
      await updateStatus(shipped.id, OrderStatus.SHIPPED);
      await database()
        .getRepository(OrderEntity)
        .update(cancel.id, { status: OrderStatus.CANCELLED });
      const operations = database().getRepository(OrderOperationEntity);
      await operations.insert([
        { id: capture.id, kind: 'capture' },
        { id: cancel.id, kind: 'release', publishCancellation: true },
      ]);
      // Another worker can complete its capture after this worker scans due work.
      vi.spyOn(operations, 'find').mockResolvedValueOnce([
        ...(await operations.find()),
        operations.create({ id: shipped.id, kind: 'capture' }),
      ]);
      paypal.captureOrder.mockResolvedValue(makePaypalCapture());
      const publish = vi.fn();
      const repositories = moduleRef.get(OrderRepositories);
      const worker = new OrderOperations(
        moduleRef.get(OrderRepositories),
        moduleRef.get(SERVICE_NAMES.PRODUCTS),
        service,
        moduleRef.get(PaypalService),
        new OrderEventOutbox(repositories, {
          publishCompletion: publish,
        } as unknown as OrderEventsPublisher),
      );
      await worker.recoverOperations();
      expect(publish).toHaveBeenCalledWith(
        ORDER_EVENTS.PAID,
        expect.objectContaining({
          orderId: capture.id,
          status: OrderStatus.PAID,
        }),
      );
      expect(publish).toHaveBeenCalledWith(
        ORDER_EVENTS.CANCELLED,
        expect.objectContaining({
          orderId: cancel.id,
          status: OrderStatus.CANCELLED,
        }),
      );
      expect(publish).toHaveBeenCalledTimes(2);
    });
  });

  describe('caching', () => {
    it('serves a repeated findOne from the cache', async () => {
      const order = await createOrder();
      const spy = vi.spyOn(database().getRepository(OrderEntity), 'findOneBy');

      await findOne(order.id);
      await findOne(order.id);

      expect(spy).toHaveBeenCalledTimes(1);
      await expect(
        cache('orders').manager.get(`order:${order.id}`),
      ).resolves.toBeDefined();
    });

    it('serves a repeated findAll from the cache', async () => {
      await createOrder();
      const spy = vi.spyOn(database().getRepository(OrderEntity), 'find');

      await findAll(USER);
      await findAll(USER);

      expect(spy).toHaveBeenCalledTimes(1);
      await expect(
        cache('orders').manager.get(`orders:user:${USER}`),
      ).resolves.toBeDefined();
    });

    it('evicts the user listing cache when an order is created', async () => {
      await findAll(USER);
      await expect(
        cache('orders').manager.get(`orders:user:${USER}`),
      ).resolves.toBeDefined();

      await createOrder();

      await expect(
        cache('orders').manager.get(`orders:user:${USER}`),
      ).resolves.toBeUndefined();
    });

    it('evicts the order cache when its status changes', async () => {
      const order = await createOrder();
      await payAndCapture(order.id);
      await findOne(order.id);

      await updateStatus(order.id, OrderStatus.SHIPPED);

      await expect(
        cache('orders').manager.get(`order:${order.id}`),
      ).resolves.toBeUndefined();
    });

    it('evicts the order cache when it is cancelled', async () => {
      const order = await createOrder();
      productsClient.send.mockImplementation(() => of(makeProduct()));
      await findOne(order.id);

      await cancel(order.id);

      await expect(
        cache('orders').manager.get(`order:${order.id}`),
      ).resolves.toBeUndefined();
    });
  });
});
