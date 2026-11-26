import { OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import type { Repository } from 'typeorm';

import type { OrderOperationEntity } from '../../entities/order-operation.entity.js';
import type { OrderEntity } from '../../entities/order.entity.js';
import type { PaypalService } from '../../paypal/paypal.service.js';

export async function completeCapture(
  paypal: PaypalService,
  order: OrderEntity,
  orders: Repository<OrderEntity>,
  operations: Repository<OrderOperationEntity>,
): Promise<void> {
  const payment = await paypal.captureOrder(order.paymentId!);
  if (payment.status !== 'COMPLETED') {
    throw RpcErrors.badRequest(
      `PayPal payment is not completed: ${payment.status}`,
    );
  }
  await orders.update(order.id, {
    status: OrderStatus.PAID,
    captureId: payment.captureId,
  });
  order.status = OrderStatus.PAID;
  order.captureId = payment.captureId;
  await operations.delete(order.id);
}
