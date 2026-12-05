import { CacheService } from '@app/cache';
import type { OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Injectable } from '@nestjs/common';

import type { OrderEntity } from './entities/order.entity.js';
import {
  ALL_ORDERS_CACHE_KEY,
  orderCacheKey,
  userOrdersCacheKey,
} from './order-cache-keys.js';
import { OrderRepositories } from './order-repositories.js';

@Injectable()
export class OrdersService {
  constructor(
    private readonly repositories: OrderRepositories,
    private readonly cache: CacheService,
  ) {}

  async transition(
    id: string,
    from: OrderStatus,
    patch: Partial<OrderEntity>,
  ): Promise<OrderEntity | null> {
    const updated = await this.repositories.withLockedOrder(
      id,
      async ({ order, orders, operations }) => {
        if (order.status !== from) return null;
        if (await operations.existsBy({ id })) {
          throw RpcErrors.conflict('Another order operation is pending');
        }
        await orders.update(id, patch);
        return orders.findOneByOrFail({ id });
      },
    );
    if (!updated) return null;

    await this.invalidate(updated);
    return updated;
  }

  invalidate(order: OrderEntity): Promise<void> {
    return this.cache.del([
      orderCacheKey(order.id),
      userOrdersCacheKey(order.userId),
      ALL_ORDERS_CACHE_KEY,
    ]);
  }
}
