import { CancelOrderHandler } from './cancel-order/cancel-order.handler.js';
import { CaptureByPaymentIdHandler } from './capture-by-payment-id/capture-by-payment-id.handler.js';
import { CapturePaymentHandler } from './capture-payment/capture-payment.handler.js';
import { CreateOrderHandler } from './create-order/create-order.handler.js';
import { FindAllOrdersHandler } from './find-all-orders/find-all-orders.handler.js';
import { FindOneOrderHandler } from './find-one-order/find-one-order.handler.js';
import { FindOrdersPageHandler } from './find-orders-page/find-orders-page.handler.js';
import { PayOrderHandler } from './pay-order/pay-order.handler.js';
import { UpdateOrderStatusHandler } from './update-order-status/update-order-status.handler.js';

export const ordersHandlers = [
  CreateOrderHandler,
  UpdateOrderStatusHandler,
  CancelOrderHandler,
  PayOrderHandler,
  CapturePaymentHandler,
  CaptureByPaymentIdHandler,
  FindAllOrdersHandler,
  FindOrdersPageHandler,
  FindOneOrderHandler,
];
