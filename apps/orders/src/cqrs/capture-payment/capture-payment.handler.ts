import { OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Logger } from '@nestjs/common';
import { CommandHandler, EventBus, type ICommandHandler } from '@nestjs/cqrs';

import type { OrderEntity } from '../../entities/order.entity.js';
import { OrderRepositories } from '../../order-repositories.js';
import { OrdersService } from '../../orders.service.js';
import { CapturePaymentCommand } from '../commands.js';
import { OrderPaidEvent } from '../events.js';

@CommandHandler(CapturePaymentCommand)
export class CapturePaymentHandler implements ICommandHandler<CapturePaymentCommand> {
  private readonly logger = new Logger(CapturePaymentHandler.name);

  constructor(
    private readonly repositories: OrderRepositories,
    private readonly orders: OrdersService,
    private readonly eventBus: EventBus,
  ) {}

  async execute({ id, userId }: CapturePaymentCommand): Promise<OrderEntity> {
    this.logger.log(`Capturing PayPal payment for order ${id}`);

    const pending = await this.repositories.withLockedOrder(
      id,
      async ({ order, operations }) => {
        if (userId !== undefined && order.userId !== userId) {
          throw RpcErrors.notFound(`Order ${id} not found`);
        }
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
    await this.orders.runPendingOrderStep(id, 'capture');
    const order = await this.orders.findOperationResult(id);
    this.eventBus.publish(new OrderPaidEvent(order));
    return order;
  }
}
