import { OrderStatus } from '@app/domains';
import type { EventBus } from '@nestjs/cqrs';
import { describe, expect, it, vi } from 'vitest';

import type { OrderEntity } from '../../entities/order.entity.js';
import type { OrdersService } from '../../orders.service.js';
import { CancelOrderCommand } from '../commands.js';
import { OrderCancelledEvent } from '../events.js';
import { CancelOrderHandler } from './cancel-order.handler.js';

function setup() {
  const orders = {
    startCancellation: vi.fn().mockResolvedValue({ refundRequired: false }),
    refundCancelledOrder: vi.fn(),
    releaseCancelledOrderStock: vi.fn(),
    findOperationResult: vi.fn(),
  };
  const events = { publish: vi.fn() };
  const handler = new CancelOrderHandler(
    orders as unknown as OrdersService,
    events as unknown as EventBus,
  );

  return { handler, orders, events };
}

describe('CancelOrderHandler', () => {
  it('processes cancellation before publishing the persisted order', async () => {
    const { handler, orders, events } = setup();
    const order = { id: 'o1', status: OrderStatus.CANCELLED } as OrderEntity;
    orders.findOperationResult.mockResolvedValue(order);

    await expect(
      handler.execute(new CancelOrderCommand('o1', 'u1')),
    ).resolves.toBe(order);
    expect(orders.startCancellation).toHaveBeenCalledWith('o1', 'u1');
    expect(orders.refundCancelledOrder).not.toHaveBeenCalled();
    expect(orders.releaseCancelledOrderStock).toHaveBeenCalledWith('o1');
    expect(orders.findOperationResult).toHaveBeenCalledWith('o1');
    expect(events.publish).toHaveBeenCalledWith(new OrderCancelledEvent(order));
  });

  it('lets a failed stock release propagate without publishing', async () => {
    const { handler, orders, events } = setup();
    orders.startCancellation.mockResolvedValue({ refundRequired: true });
    orders.releaseCancelledOrderStock.mockRejectedValueOnce(
      new Error('Products offline'),
    );

    await expect(handler.execute(new CancelOrderCommand('o1'))).rejects.toThrow(
      'Products offline',
    );
    expect(orders.refundCancelledOrder).toHaveBeenCalledWith('o1');
    expect(orders.findOperationResult).not.toHaveBeenCalled();
    expect(events.publish).not.toHaveBeenCalled();
  });
});
