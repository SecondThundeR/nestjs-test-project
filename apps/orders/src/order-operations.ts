import { SERVICE_NAMES } from '@app/config';
import { OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';
import type { ClientProxy } from '@nestjs/microservices';
import { Cron } from '@nestjs/schedule';
import { LessThanOrEqual, type Repository } from 'typeorm';

import { cancellationOperation } from './cqrs/cancel-order/cancellation-operation.js';
import { OrderCancelledEvent, OrderPaidEvent } from './cqrs/events.js';
import {
  OrderOperationEntity,
  type OrderOperationKind,
} from './entities/order-operation.entity.js';
import type { OrderEntity } from './entities/order.entity.js';
import { OrderRepositories } from './order-repositories.js';
import { OrdersService } from './orders.service.js';
import {
  PAYPAL_ALREADY_REFUNDED_STATUS,
  PaypalService,
} from './paypal/paypal.service.js';
import { releaseOrderStock } from './release-order-stock.js';

// PayPal can accept an asynchronous refund that has yet to settle.
const REFUND_ACCEPTED_STATUSES: readonly string[] = [
  'COMPLETED',
  'PENDING',
  PAYPAL_ALREADY_REFUNDED_STATUS,
];

@Injectable()
export class OrderOperations {
  private readonly logger = new Logger(OrderOperations.name);

  constructor(
    private readonly repositories: OrderRepositories,
    @Inject(SERVICE_NAMES.PRODUCTS)
    private readonly productsClient: ClientProxy,
    private readonly orders: OrdersService,
    private readonly paypal: PaypalService,
    private readonly eventBus: EventBus,
  ) {}

  async cancel(id: string, userId?: string): Promise<OrderEntity> {
    this.logger.log(`Cancelling order ${id}`);
    const { order, kind } = await this.repositories.withLockedOrder(
      id,
      async ({ order, orders, operations }) => {
        this.assertOwner(order, userId);
        const existing = await operations.findOneBy({ id });
        if (existing) {
          if (existing.kind === 'capture')
            throw RpcErrors.conflict('Another order operation is pending');
          return { order, kind: existing.kind };
        }

        const kind = cancellationOperation(order);
        const publishCancellation = order.status !== OrderStatus.CANCELLED;
        if (kind === 'release' && publishCancellation) {
          await orders.update(id, { status: OrderStatus.CANCELLED });
          order.status = OrderStatus.CANCELLED;
        }
        await operations.insert({ id, kind, publishCancellation });
        return { order, kind };
      },
    );
    await this.orders.invalidate(order);
    if (kind === 'refund') await this.runStep(id, 'refund');
    return this.runStep(id, 'release');
  }

  async capture(id: string, userId?: string): Promise<OrderEntity> {
    this.logger.log(`Capturing PayPal payment for order ${id}`);
    const pending = await this.repositories.withLockedOrder(
      id,
      async ({ order, operations }) => {
        this.assertOwner(order, userId);
        const existing = await operations.findOneBy({ id });
        if (existing) {
          if (existing.kind !== 'capture')
            throw RpcErrors.conflict('Another order operation is pending');
          return order;
        }
        if (order.status === OrderStatus.PAID) return order;
        if (order.status !== OrderStatus.PENDING || !order.paymentId) {
          throw RpcErrors.badRequest('Order is not pending or has no payment');
        }
        await operations.insert({ id, kind: 'capture' });
        return order;
      },
    );
    await this.orders.invalidate(pending);
    return this.runStep(id, 'capture');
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
      const dueBy = new Date();
      const operations = repository.manager.getRepository(OrderOperationEntity);
      const due = await operations.find({
        where: { nextAttemptAt: LessThanOrEqual(dueBy) },
        order: { nextAttemptAt: 'ASC', id: 'ASC' },
        take: 100,
      });
      for (const { id, kind } of due) {
        try {
          await this.runStep(id, kind, dueBy);
        } catch (error) {
          await operations.update(
            { id, kind, nextAttemptAt: LessThanOrEqual(dueBy) },
            { nextAttemptAt: new Date(Date.now() + 30_000) },
          );
          this.logger.error(
            `Order operation deferred for ${id}: ${String(error)}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(`Order operation scan failed: ${String(error)}`);
    }
  }

  private async runStep(
    id: string,
    expectedKind: OrderOperationKind,
    dueBy?: Date,
  ): Promise<OrderEntity> {
    const { order, event } = await this.repositories.withLockedOrder(
      id,
      async ({ order, orders, operations }) => {
        const operation = await operations.findOneBy({ id });
        if (
          operation?.kind !== expectedKind ||
          (dueBy && operation.nextAttemptAt > dueBy)
        ) {
          return { order };
        }

        switch (operation.kind) {
          case 'capture': {
            await this.completeCapture(order, orders);
            await operations.delete(id);
            const captured = await orders.findOneByOrFail({ id });
            return { order: captured, event: new OrderPaidEvent(captured) };
          }
          case 'refund':
            await this.refundPayment(order);
            await orders.update(id, { status: OrderStatus.CANCELLED });
            order.status = OrderStatus.CANCELLED;
            await operations.update(id, { kind: 'release' });
            return { order };
          case 'release':
            await releaseOrderStock(this.productsClient, id, order.items);
            await operations.delete(id);
            return {
              order,
              event: operation.publishCancellation
                ? new OrderCancelledEvent(order)
                : undefined,
            };
        }
      },
    );

    try {
      await this.orders.invalidate(order);
    } finally {
      // Only a worker that committed an eligible final step can publish.
      if (event) {
        try {
          this.eventBus.publish(event);
        } catch (error) {
          this.logger.error(
            `Order event publication failed for ${id}: ${String(error)}`,
          );
        }
      }
    }
    return order;
  }

  private assertOwner(order: OrderEntity, userId?: string): void {
    if (userId !== undefined && order.userId !== userId) {
      throw RpcErrors.notFound(`Order ${order.id} not found`);
    }
  }

  private async completeCapture(
    order: OrderEntity,
    orders: Repository<OrderEntity>,
  ): Promise<void> {
    const payment = await this.paypal.captureOrder(order.paymentId!);
    if (payment.status !== 'COMPLETED') {
      throw RpcErrors.badRequest(
        `PayPal payment is not completed: ${payment.status}`,
      );
    }
    await orders.update(order.id, {
      status: OrderStatus.PAID,
      captureId: payment.captureId,
    });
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
}
