import { OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Logger } from '@nestjs/common';
import { CommandHandler, EventBus, type ICommandHandler } from '@nestjs/cqrs';

import type { OrderEntity } from '../../entities/order.entity.js';
import { OrdersService } from '../../orders.service.js';
import { UpdateOrderStatusCommand } from '../commands.js';
import { OrderStatusChangedEvent } from '../events.js';
import { FindOneOrderHandler } from '../find-one-order/find-one-order.handler.js';
import { FindOneOrderQuery } from '../queries.js';

const MANUAL_STATUS_TRANSITIONS: Partial<
  Record<OrderStatus, readonly OrderStatus[]>
> = {
  [OrderStatus.PAID]: [OrderStatus.SHIPPED],
  [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED],
};

@CommandHandler(UpdateOrderStatusCommand)
export class UpdateOrderStatusHandler implements ICommandHandler<UpdateOrderStatusCommand> {
  private readonly logger = new Logger(UpdateOrderStatusHandler.name);

  constructor(
    private readonly findOneOrder: FindOneOrderHandler,
    private readonly orders: OrdersService,
    private readonly eventBus: EventBus,
  ) {}

  async execute({
    id,
    status,
  }: UpdateOrderStatusCommand): Promise<OrderEntity> {
    const order = await this.findOneOrder.execute(new FindOneOrderQuery(id));
    if (order.status === status) {
      this.logger.debug(`Order ${id} is already ${status}`);
      this.eventBus.publish(new OrderStatusChangedEvent(order));
      return order;
    }

    if (status === OrderStatus.PAID) {
      this.logger.warn(`Order ${id} cannot be marked ${status} manually`);
      throw RpcErrors.badRequest(
        `An order becomes ${OrderStatus.PAID} only by capturing its payment`,
      );
    }

    if (status === OrderStatus.CANCELLED) {
      this.logger.warn(`Order ${id} cannot be cancelled via a status update`);
      throw RpcErrors.badRequest('Use the cancel operation to cancel an order');
    }

    const allowedStatuses = MANUAL_STATUS_TRANSITIONS[order.status] ?? [];
    if (!allowedStatuses.includes(status)) {
      this.logger.warn(
        `Order ${id} cannot change status ${order.status} to ${status}`,
      );
      throw RpcErrors.badRequest(
        `Order status cannot change from ${order.status} to ${status}`,
      );
    }

    const updated = await this.orders.transition(id, order.status, { status });
    if (!updated) {
      this.logger.warn(`Order ${id} was modified concurrently`);
      throw RpcErrors.conflict(
        `Order ${id} was modified concurrently, try again`,
      );
    }

    this.logger.log(`Order ${id} status ${order.status} changed to ${status}`);
    this.eventBus.publish(new OrderStatusChangedEvent(updated));
    return updated;
  }
}
