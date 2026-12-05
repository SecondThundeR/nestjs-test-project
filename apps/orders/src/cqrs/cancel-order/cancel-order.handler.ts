import { CommandHandler, type ICommandHandler } from '@nestjs/cqrs';

import { OrderOperations } from '../../order-operations.js';
import { CancelOrderCommand } from '../commands.js';

@CommandHandler(CancelOrderCommand)
export class CancelOrderHandler implements ICommandHandler<CancelOrderCommand> {
  constructor(private readonly operations: OrderOperations) {}

  execute({ id, userId }: CancelOrderCommand) {
    return this.operations.cancel(id, userId);
  }
}
