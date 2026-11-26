import { EventBus } from '@nestjs/cqrs';
import { OrderPaidEvent, OrderCancelledEvent } from './cqrs/events.js';
import {
  OrderOperationEntity,
  type OrderOperationKind,
} from './entities/order-operation.entity.js';

import { CacheService } from '@app/cache';
import { SERVICE_NAMES } from '@app/config';
import { type OrderItem, OrderStatus, PRODUCT_PATTERNS } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import { Cron } from '@nestjs/schedule';
import { LessThanOrEqual, type Repository } from 'typeorm';

import { StockIntentEntity } from './entities/stock-intent.entity.js';
import { OrderEntity } from './entities/order.entity.js';
import {
  ALL_ORDERS_CACHE_KEY,
  orderCacheKey,
  userOrdersCacheKey,
} from './order-cache-keys.js';
import { OrderRepositories } from './order-repositories.js';
import { completeCapture } from './cqrs/capture-payment/complete-capture.js';
import { cancellationOperation } from './cqrs/cancel-order/cancellation-operation.js';
import {
  PAYPAL_ALREADY_REFUNDED_STATUS,
  PaypalService,
} from './paypal/paypal.service.js';

// PENDING in PayPal means an asynchronous refund (e.g. eCheck) that completes later.
const REFUND_ACCEPTED_STATUSES: readonly string[] = [
  'COMPLETED',
  'PENDING',
  PAYPAL_ALREADY_REFUNDED_STATUS,
];

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly repositories: OrderRepositories,
    @Inject(SERVICE_NAMES.PRODUCTS)
    private readonly productsClient: ClientProxy,
    private readonly cache: CacheService,
    private readonly paypal: PaypalService,
    @Optional() private readonly eventBus?: EventBus,
  ) {}

  @Cron('*/30 * * * * *', { waitForCompletion: true })
  async recoverStock(): Promise<void> {
    await Promise.all(
      this.repositories.shards.map((repository) =>
        this.recoverShardStock(repository),
      ),
    );
  }

  private async recoverShardStock(
    repository: Repository<OrderEntity>,
  ): Promise<void> {
    try {
      const intents = await repository.manager
        .getRepository(StockIntentEntity)
        .find({ order: { createdAt: 'ASC', id: 'ASC' }, take: 100 });
      for (const intent of intents) {
        try {
          await this.recoverStockIntent(intent.id);
        } catch (error) {
          this.logger.error(
            `Stock recovery deferred for ${intent.id}: ${String(error)}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(`Stock recovery scan failed: ${String(error)}`);
    }
  }

  async recoverStockIntent(id: string): Promise<void> {
    await this.repositories.forId(id).manager.transaction(async (manager) => {
      const intents = manager.getRepository(StockIntentEntity);
      const intent = await intents.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
      });
      if (!intent) return;
      // Defensive check for records from manual recovery or older deployments.
      if (!(await manager.getRepository(OrderEntity).existsBy({ id }))) {
        await this.releaseStock(id);
      }
      await intents.delete(id);
    });
  }

  async startCancellation(id: string, userId?: string) {
    this.logger.log(`Cancelling order ${id}`);

    const { order, refundRequired } = await this.repositories.withLockedOrder(
      id,
      async ({ order, orders, operations }) => {
        if (userId !== undefined && order.userId !== userId) {
          throw RpcErrors.notFound(`Order ${id} not found`);
        }
        const existing = await operations.findOneBy({ id });
        if (existing) {
          if (existing.kind === 'capture')
            throw RpcErrors.conflict('Another order operation is pending');
          return { order, refundRequired: existing.kind === 'refund' };
        }
        const kind = cancellationOperation(order);
        if (kind === 'release') {
          // Status and the release job commit together.
          await orders.update(id, { status: OrderStatus.CANCELLED });
          order.status = OrderStatus.CANCELLED;
        }
        await operations.insert({ id, kind });
        return { order, refundRequired: kind === 'refund' };
      },
    );
    await this.invalidate(order);
    return { refundRequired };
  }

  refundCancelledOrder(id: string): Promise<void> {
    return this.runPendingOrderStep(id, 'refund');
  }

  releaseCancelledOrderStock(id: string): Promise<void> {
    return this.runPendingOrderStep(id, 'release');
  }

  findOperationResult(id: string): Promise<OrderEntity> {
    return this.repositories.forId(id).findOneByOrFail({ id });
  }

  @Cron('*/30 * * * * *', { waitForCompletion: true })
  async recoverOperations(): Promise<void> {
    await Promise.all(
      this.repositories.shards.map((repository) =>
        this.recoverShardOperations(repository),
      ),
    );
  }

  private async recoverShardOperations(
    repository: Repository<OrderEntity>,
  ): Promise<void> {
    try {
      const operations = await repository.manager
        .getRepository(OrderOperationEntity)
        .find({
          where: { nextAttemptAt: LessThanOrEqual(new Date()) },
          order: { nextAttemptAt: 'ASC', id: 'ASC' },
          take: 100,
        });
      for (const operation of operations) {
        try {
          await this.runPendingOrderStep(operation.id);
          const order = await repository.findOneByOrFail({ id: operation.id });
          if (
            operation.kind === 'capture' &&
            order.status === OrderStatus.PAID
          ) {
            this.eventBus?.publish(new OrderPaidEvent(order));
          } else if (order.status === OrderStatus.CANCELLED) {
            this.eventBus?.publish(new OrderCancelledEvent(order));
          }
        } catch (error) {
          await repository.manager
            .getRepository(OrderOperationEntity)
            .update(operation.id, {
              nextAttemptAt: new Date(Date.now() + 30_000),
            });
          this.logger.error(
            `Order operation deferred for ${operation.id}: ${String(error)}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(`Order operation scan failed: ${String(error)}`);
    }
  }

  async runPendingOrderStep(
    id: string,
    expectedKind?: OrderOperationKind,
  ): Promise<void> {
    const updated = await this.repositories.withLockedOrder(
      id,
      async ({ order, orders, operations }) => {
        const operation = await operations.findOneBy({ id });
        if (!operation || (expectedKind && operation.kind !== expectedKind))
          return order;
        if (operation.kind === 'capture') {
          await completeCapture(this.paypal, order, orders, operations);
        } else if (operation.kind === 'refund') {
          await this.refundPayment(order);
          await orders.update(id, { status: OrderStatus.CANCELLED });
          order.status = OrderStatus.CANCELLED;
          await operations.update(id, { kind: 'release' });
        } else {
          await this.releaseStock(id, order.items);
          await operations.delete(id);
        }
        return order;
      },
    );
    await this.invalidate(updated);
  }

  private async refundPayment(order: OrderEntity): Promise<void> {
    if (!order.captureId) {
      this.logger.warn(
        `Order ${order.id} is paid but has no PayPal capture to refund`,
      );
      throw RpcErrors.badRequest(
        `Order ${order.id} payment cannot be refunded automatically`,
      );
    }

    const refund = await this.paypal.refundCapture(order.captureId);
    if (!REFUND_ACCEPTED_STATUSES.includes(refund.status)) {
      this.logger.warn(
        `PayPal refund ${refund.id} for order ${order.id} failed: ${refund.status}`,
      );
      throw RpcErrors.badRequest(
        `PayPal refund failed with status ${refund.status}`,
      );
    }

    this.logger.log(
      `Refunded PayPal capture ${order.captureId} for order ${order.id} (total ${order.total})`,
    );
  }

  async transition(
    id: string,
    from: OrderStatus,
    patch: Partial<OrderEntity>,
  ): Promise<OrderEntity | null> {
    const updated = await this.repositories.withLockedOrder(
      id,
      async ({ order, orders, operations }) => {
        if (order.status !== from) return null;
        if (await operations.existsBy({ id })) {
          throw RpcErrors.conflict('Another order operation is pending');
        }
        await orders.update(id, patch);
        return orders.findOneByOrFail({ id });
      },
    );
    if (!updated) return null;

    await this.invalidate(updated);
    return updated;
  }

  invalidate(order: OrderEntity): Promise<void> {
    return this.cache.del([
      orderCacheKey(order.id),
      userOrdersCacheKey(order.userId),
      ALL_ORDERS_CACHE_KEY,
    ]);
  }

  private async releaseStock(
    id: string,
    legacyItems?: OrderItem[],
  ): Promise<void> {
    await firstValueFrom(
      this.productsClient
        .send(PRODUCT_PATTERNS.RELEASE_STOCK, {
          reservationId: id,
          ...(legacyItems
            ? {
                legacyItems: legacyItems.map(({ productId, quantity }) => ({
                  productId,
                  quantity,
                })),
              }
            : {}),
        })
        .pipe(timeout(5000)),
    );
  }
}
