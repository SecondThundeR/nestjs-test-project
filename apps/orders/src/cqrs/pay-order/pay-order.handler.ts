import { type OrderPayment, OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Logger } from '@nestjs/common';
import { CommandHandler, type ICommandHandler } from '@nestjs/cqrs';

import { OrdersService } from '../../orders.service.js';
import { PaypalService } from '../../paypal/paypal.service.js';
import { PayOrderCommand } from '../commands.js';
import { FindOneOrderHandler } from '../find-one-order/find-one-order.handler.js';
import { FindOneOrderQuery } from '../queries.js';

@CommandHandler(PayOrderCommand)
export class PayOrderHandler implements ICommandHandler<PayOrderCommand> {
  private readonly logger = new Logger(PayOrderHandler.name);

  constructor(
    private readonly findOneOrder: FindOneOrderHandler,
    private readonly paypal: PaypalService,
    private readonly orders: OrdersService,
  ) {}

  async execute({ id, userId }: PayOrderCommand): Promise<OrderPayment> {
    this.logger.log(`Starting PayPal payment for order ${id}`);

    const order = await this.findOneOrder.execute(
      new FindOneOrderQuery(id, userId),
    );
    if (order.status !== OrderStatus.PENDING) {
      this.logger.warn(
        `Order ${id} is ${order.status} and cannot start a payment`,
      );
      throw RpcErrors.badRequest(
        `Only a ${OrderStatus.PENDING} order can be paid, order ${id} is ${order.status}`,
      );
    }

    const payment = await this.paypal.createOrder(order.id, order.total);

    const updated = await this.orders.transition(id, OrderStatus.PENDING, {
      paymentId: payment.id,
    });
    if (!updated) {
      this.logger.warn(
        `Order ${id} changed while its payment was being created`,
      );
      throw RpcErrors.conflict(
        `Order ${id} is no longer ${OrderStatus.PENDING}, the payment was not started`,
      );
    }

    this.logger.log(
      `Order ${id} is awaiting approval of PayPal payment ${payment.id}`,
    );
    return {
      orderId: updated.id,
      paymentId: payment.id,
      paymentStatus: payment.status,
      approveUrl: payment.approveUrl,
    };
  }
}
