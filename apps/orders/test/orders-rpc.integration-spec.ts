import type { AddressInfo, Server } from 'node:net';
import { KAFKA_CLIENT, SERVICE_NAMES } from '@app/config';
import {
  type Cart,
  CART_PATTERNS,
  type CartItem,
  type Order,
  ORDER_EVENTS,
  type OrderPayment,
  type OrderPage,
  ORDERS_PATTERNS,
  OrderStatus,
  type Product,
  PRODUCT_PATTERNS,
} from '@app/domains';
import {
  GlobalRpcExceptionFilter,
  rpcStandardSchemaExceptionFactory,
} from '@app/filters';
import {
  type INestMicroservice,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import {
  type ClientProxy,
  ClientProxyFactory,
  type MicroserviceOptions,
  Transport,
} from '@nestjs/microservices';
import { Test } from '@nestjs/testing';
import { firstValueFrom, of } from 'rxjs';

import {
  configureTestPostgres,
  startTestPostgres,
} from '../../../test/utils/postgresql.js';
import {
  configureTestRedis,
  startTestRedis,
} from '../../../test/utils/redis.js';
import {
  makePaypalCapture,
  makePaypalOrder,
  makePaypalRefund,
} from './../../../test/utils/paypal.js';
import { OrdersModule } from './../src/orders.module.js';
import { PaypalService } from './../src/paypal/paypal.service.js';

const HOST = '127.0.0.1';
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

describe('Orders microservice (e2e)', () => {
  let postgres: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
  let redis: Awaited<ReturnType<typeof startTestRedis>> | undefined;
  let app: INestMicroservice;
  let client: ClientProxy;
  const productsClient = { send: vi.fn(), emit: vi.fn() };
  const cartClient = { send: vi.fn(), emit: vi.fn() };
  const kafkaClient = {
    emit: vi.fn(() => of(undefined)),
    connect: vi.fn(),
    close: vi.fn(),
  };
  const paypal = {
    createOrder: vi.fn(),
    captureOrder: vi.fn(),
    refundCapture: vi.fn(),
  };

  beforeAll(async () => {
    postgres = await startTestPostgres('orders_rpc');
    configureTestPostgres('ORDERS', postgres);
    redis = await startTestRedis('orders-rpc');
    configureTestRedis(redis);

    const moduleFixture = await Test.createTestingModule({
      imports: [OrdersModule],
    })
      .overrideProvider(SERVICE_NAMES.PRODUCTS)
      .useValue(productsClient)
      .overrideProvider(SERVICE_NAMES.CART)
      .useValue(cartClient)
      .overrideProvider(KAFKA_CLIENT)
      .useValue(kafkaClient)
      .overrideProvider(PaypalService)
      .useValue(paypal)
      .compile();

    app = moduleFixture.createNestMicroservice<MicroserviceOptions>({
      transport: Transport.TCP,
      options: { host: HOST, port: 0 },
    });
    app.useGlobalPipes(
      new StandardSchemaValidationPipe({
        transform: true,
        exceptionFactory: rpcStandardSchemaExceptionFactory,
      }),
    );
    app.useGlobalFilters(new GlobalRpcExceptionFilter());
    await app.listen();
    const { port } = app.unwrap<Server>().address() as AddressInfo;

    client = ClientProxyFactory.create({
      transport: Transport.TCP,
      options: { host: HOST, port },
    });
    await client.connect();
  });

  afterAll(async () => {
    try {
      try {
        await client?.close();
      } finally {
        await app?.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await Promise.all([redis?.container.stop(), postgres?.stop()]);
    }
  });

  beforeEach(() => {
    productsClient.send.mockReset();
    cartClient.send.mockReset();
    kafkaClient.emit.mockClear();
    paypal.createOrder.mockReset();
    paypal.captureOrder.mockReset();
    paypal.refundCapture.mockReset();
  });

  function send<T>(pattern: string, payload: unknown): Promise<T> {
    return firstValueFrom(client.send<T>(pattern, payload));
  }

  function mockHappyPath() {
    cartClient.send.mockImplementation((pattern: string) =>
      pattern === CART_PATTERNS.GET
        ? of({
            userId: USER,
            items: [makeCartItem()],
            total: 20,
            updatedAt: new Date().toISOString(),
          } satisfies Cart)
        : of(undefined),
    );
    productsClient.send.mockImplementation((pattern: string) =>
      pattern === PRODUCT_PATTERNS.FIND_MANY
        ? of([makeProduct({ stock: 5 })])
        : of(makeProduct()),
    );
  }

  it('drives the full order lifecycle over TCP', async () => {
    mockHappyPath();

    const order = await send<Order>(ORDERS_PATTERNS.CREATE, {
      userId: USER,
      shippingAddress: ADDRESS,
    });
    expect(order).toMatchObject({
      userId: USER,
      status: OrderStatus.PENDING,
      total: 20,
    });
    expect(kafkaClient.emit).toHaveBeenCalledWith(ORDER_EVENTS.CREATED, {
      key: order.id,
      value: {
        orderId: order.id,
        userId: USER,
        total: order.total,
        items: order.items,
      },
    });

    const found = await send<Order>(ORDERS_PATTERNS.FIND_ONE, {
      id: order.id,
      userId: USER,
    });
    expect(found.id).toBe(order.id);

    const all = await send<Order[]>(ORDERS_PATTERNS.FIND_ALL, USER);
    expect(all.map((o) => o.id)).toContain(order.id);

    const page = await send<OrderPage>(ORDERS_PATTERNS.FIND_PAGE, {
      userId: USER,
    });
    expect(page).toEqual({ items: [found], nextCursor: null });

    paypal.createOrder.mockResolvedValue(makePaypalOrder());
    const payment = await send<OrderPayment>(ORDERS_PATTERNS.PAY, {
      id: order.id,
      userId: USER,
    });
    expect(payment).toEqual({
      orderId: order.id,
      paymentId: 'pp-1',
      paymentStatus: 'CREATED',
      approveUrl: 'https://paypal.test/approve',
    });

    paypal.captureOrder.mockResolvedValue(makePaypalCapture());
    const paid = await send<Order>(ORDERS_PATTERNS.CAPTURE_PAYMENT, {
      id: order.id,
      userId: USER,
    });
    expect(paid.status).toBe(OrderStatus.PAID);
    await expect(
      send<Order>(ORDERS_PATTERNS.CAPTURE_PAYMENT, {
        id: order.id,
        userId: USER,
      }),
    ).resolves.toEqual(paid);
    expect(paypal.captureOrder).toHaveBeenCalledExactlyOnceWith('pp-1');
    expect(kafkaClient.emit).toHaveBeenCalledWith(ORDER_EVENTS.PAID, {
      key: order.id,
      value: { orderId: order.id, userId: USER, status: OrderStatus.PAID },
    });

    const shipped = await send<Order>(ORDERS_PATTERNS.UPDATE_STATUS, {
      id: order.id,
      status: OrderStatus.SHIPPED,
    });
    expect(shipped.status).toBe(OrderStatus.SHIPPED);
    expect(kafkaClient.emit).toHaveBeenCalledWith(ORDER_EVENTS.STATUS_CHANGED, {
      key: order.id,
      value: { orderId: order.id, userId: USER, status: OrderStatus.SHIPPED },
    });

    const delivered = await send<Order>(ORDERS_PATTERNS.UPDATE_STATUS, {
      id: order.id,
      status: OrderStatus.DELIVERED,
    });
    expect(delivered.status).toBe(OrderStatus.DELIVERED);
  });

  it('cancels a pending order and restores the stock', async () => {
    mockHappyPath();

    const order = await send<Order>(ORDERS_PATTERNS.CREATE, {
      userId: USER,
      shippingAddress: ADDRESS,
    });

    productsClient.send.mockImplementation((pattern: string) =>
      pattern === PRODUCT_PATTERNS.FIND_ONE
        ? of(makeProduct({ stock: 3 }))
        : of(makeProduct()),
    );
    const cancelled = await send<Order>(ORDERS_PATTERNS.CANCEL, {
      id: order.id,
      userId: USER,
    });
    expect(cancelled.status).toBe(OrderStatus.CANCELLED);
  });

  it('refunds the payment when cancelling a paid order', async () => {
    mockHappyPath();

    const order = await send<Order>(ORDERS_PATTERNS.CREATE, {
      userId: USER,
      shippingAddress: ADDRESS,
    });

    paypal.createOrder.mockResolvedValue(
      makePaypalOrder({ id: 'pp-refund-1', status: 'PAYER_ACTION_REQUIRED' }),
    );
    await send<OrderPayment>(ORDERS_PATTERNS.PAY, {
      id: order.id,
      userId: USER,
    });

    paypal.captureOrder.mockResolvedValue(
      makePaypalCapture({ id: 'pp-refund-1', captureId: 'cap-refund-1' }),
    );
    await send<Order>(ORDERS_PATTERNS.CAPTURE_PAYMENT, {
      id: order.id,
      userId: USER,
    });

    paypal.refundCapture.mockResolvedValue(makePaypalRefund());
    productsClient.send.mockImplementation((pattern: string) =>
      pattern === PRODUCT_PATTERNS.FIND_ONE
        ? of(makeProduct({ stock: 3 }))
        : of(makeProduct()),
    );
    const cancelled = await send<Order>(ORDERS_PATTERNS.CANCEL, {
      id: order.id,
      userId: USER,
    });

    expect(cancelled.status).toBe(OrderStatus.CANCELLED);
    expect(paypal.refundCapture).toHaveBeenCalledWith('cap-refund-1');
  });

  it('captures a payment by the PayPal return token', async () => {
    mockHappyPath();

    const order = await send<Order>(ORDERS_PATTERNS.CREATE, {
      userId: USER,
      shippingAddress: ADDRESS,
    });

    paypal.createOrder.mockResolvedValue(
      makePaypalOrder({ id: 'pp-token-1', status: 'PAYER_ACTION_REQUIRED' }),
    );
    await send<OrderPayment>(ORDERS_PATTERNS.PAY, {
      id: order.id,
      userId: USER,
    });

    paypal.captureOrder.mockResolvedValue(
      makePaypalCapture({ id: 'pp-token-1' }),
    );
    const paid = await send<Order>(
      ORDERS_PATTERNS.CAPTURE_BY_PAYMENT_ID,
      'pp-token-1',
    );
    expect(paid.id).toBe(order.id);
    expect(paid.status).toBe(OrderStatus.PAID);
    await expect(
      send<Order>(ORDERS_PATTERNS.CAPTURE_BY_PAYMENT_ID, 'pp-token-1'),
    ).resolves.toEqual(paid);
    expect(paypal.captureOrder).toHaveBeenCalledExactlyOnceWith('pp-token-1');
    expect(kafkaClient.emit).toHaveBeenCalledWith(ORDER_EVENTS.PAID, {
      key: order.id,
      value: { orderId: order.id, userId: USER, status: OrderStatus.PAID },
    });
  });

  it('rejects shipping an order that has not been paid', async () => {
    mockHappyPath();

    const order = await send<Order>(ORDERS_PATTERNS.CREATE, {
      userId: USER,
      shippingAddress: ADDRESS,
    });

    await expect(
      send<Order>(ORDERS_PATTERNS.UPDATE_STATUS, {
        id: order.id,
        status: OrderStatus.SHIPPED,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects creating an order from an empty cart', async () => {
    cartClient.send.mockReturnValue(
      of({
        userId: USER,
        items: [],
        total: 0,
        updatedAt: new Date().toISOString(),
      } satisfies Cart),
    );

    await expect(
      send<Order>(ORDERS_PATTERNS.CREATE, {
        userId: USER,
        shippingAddress: ADDRESS,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(kafkaClient.emit).not.toHaveBeenCalled();
  });

  it('rejects finding an unknown order', async () => {
    await expect(
      send<Order>(ORDERS_PATTERNS.FIND_ONE, { id: 'missing', userId: USER }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
