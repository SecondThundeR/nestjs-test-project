import { CommandHandler, type ICommandHandler } from '@nestjs/cqrs';

import { OrderOperations } from '../../order-operations.js';
import { CapturePaymentCommand } from '../commands.js';

@CommandHandler(CapturePaymentCommand)
export class CapturePaymentHandler implements ICommandHandler<CapturePaymentCommand> {
  constructor(private readonly operations: OrderOperations) {}

  execute({ id, userId }: CapturePaymentCommand) {
    return this.operations.capture(id, { userId });
  }
}
