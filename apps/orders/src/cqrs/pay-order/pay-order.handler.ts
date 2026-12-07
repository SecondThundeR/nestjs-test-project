import { type OrderPayment, OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Logger } from '@nestjs/common';
import { CommandHandler, type ICommandHandler } from '@nestjs/cqrs';

import { OrderRepositories } from '../../order-repositories.js';
import { OrdersService } from '../../orders.service.js';
import { PaypalService } from '../../paypal/paypal.service.js';
import { PayOrderCommand } from '../commands.js';

@CommandHandler(PayOrderCommand)
export class PayOrderHandler implements ICommandHandler<PayOrderCommand> {
  private readonly logger = new Logger(PayOrderHandler.name);

  constructor(
    private readonly repositories: OrderRepositories,
    private readonly paypal: PaypalService,
    private readonly orders: OrdersService,
  ) {}

  async execute({ id, userId }: PayOrderCommand): Promise<OrderPayment> {
    this.logger.log(`Starting PayPal payment for order ${id}`);

    const order = await this.repositories.forId(id).findOneBy({ id });
    if (!order || (userId !== undefined && order.userId !== userId)) {
      throw RpcErrors.notFound(`Order ${id} not found`);
    }
    if (order.status !== OrderStatus.PENDING) {
      this.logger.warn(
        `Order ${id} is ${order.status} and cannot start a payment`,
      );
      throw RpcErrors.badRequest(
        `Only a ${OrderStatus.PENDING} order can be paid, order ${id} is ${order.status}`,
      );
    }

    let payment = order.paymentId
      ? await this.paypal.getOrder(order.paymentId)
      : await this.paypal.createOrder(order.id, order.total);
    if (order.paymentId && payment.status === 'VOIDED') {
      payment = await this.paypal.createOrder(
        order.id,
        order.total,
        order.paymentId,
      );
    }

    await this.repositories.withLockedOrder(
      id,
      async ({ order: current, orders, operations }) => {
        if (current.status !== OrderStatus.PENDING) {
          throw RpcErrors.conflict(
            `Order ${id} is no longer ${OrderStatus.PENDING}, the payment was not started`,
          );
        }
        if (await operations.existsBy({ id })) {
          throw RpcErrors.conflict('Another order operation is pending');
        }
        if (current.paymentId === payment.id) return;
        if (current.paymentId !== order.paymentId) {
          throw RpcErrors.conflict(
            `Payment for order ${id} changed, retry checkout`,
          );
        }
        await orders.update(id, { paymentId: payment.id });
      },
    );
    await this.orders.invalidate(order);

    this.logger.log(
      `Order ${id} is awaiting approval of PayPal payment ${payment.id}`,
    );
    return {
      orderId: order.id,
      paymentId: payment.id,
      paymentStatus: payment.status,
      approveUrl: payment.approveUrl,
    };
  }
}
