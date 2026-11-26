import { CommandHandler, EventBus, type ICommandHandler } from '@nestjs/cqrs';

import { OrdersService } from '../../orders.service.js';
import { CancelOrderCommand } from '../commands.js';
import { OrderCancelledEvent } from '../events.js';

@CommandHandler(CancelOrderCommand)
export class CancelOrderHandler implements ICommandHandler<CancelOrderCommand> {
  constructor(
    private readonly orders: OrdersService,
    private readonly eventBus: EventBus,
  ) {}

  async execute({ id, userId }: CancelOrderCommand) {
    const { refundRequired } = await this.orders.startCancellation(id, userId);
    if (refundRequired) await this.orders.refundCancelledOrder(id);
    await this.orders.releaseCancelledOrderStock(id);
    const order = await this.orders.findOperationResult(id);
    this.eventBus.publish(new OrderCancelledEvent(order));
    return order;
  }
}
