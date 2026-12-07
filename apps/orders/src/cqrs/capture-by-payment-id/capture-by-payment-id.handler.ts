import { RpcErrors } from '@app/filters';
import { Logger } from '@nestjs/common';
import { CommandHandler, type ICommandHandler } from '@nestjs/cqrs';

import type { OrderEntity } from '../../entities/order.entity.js';
import { OrderOperations } from '../../order-operations.js';
import { OrderRepositories } from '../../order-repositories.js';
import { CaptureByPaymentIdCommand } from '../commands.js';

@CommandHandler(CaptureByPaymentIdCommand)
export class CaptureByPaymentIdHandler implements ICommandHandler<CaptureByPaymentIdCommand> {
  private readonly logger = new Logger(CaptureByPaymentIdHandler.name);

  constructor(
    private readonly repositories: OrderRepositories,
    private readonly operations: OrderOperations,
  ) {}

  async execute({
    paymentId,
  }: CaptureByPaymentIdCommand): Promise<OrderEntity> {
    const matches = (
      await Promise.all(
        this.repositories.shards.map((repository) =>
          repository.find({
            where: { paymentId },
            take: 2,
          }),
        ),
      )
    ).flat();
    if (matches.length > 1)
      throw RpcErrors.conflict('Payment matches more than one order');
    const [order] = matches;
    if (!order) {
      this.logger.warn(`No order found for PayPal payment ${paymentId}`);
      throw RpcErrors.notFound(`No order found for payment ${paymentId}`);
    }

    return this.operations.capture(order.id, { paymentId });
  }
}
