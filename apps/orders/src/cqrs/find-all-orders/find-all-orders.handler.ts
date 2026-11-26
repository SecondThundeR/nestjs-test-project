import { CacheService } from '@app/cache';
import { Logger } from '@nestjs/common';
import { type IQueryHandler, QueryHandler } from '@nestjs/cqrs';
import {
  ALL_ORDERS_CACHE_KEY,
  userOrdersCacheKey,
} from '../../order-cache-keys.js';

import type { OrderEntity } from '../../entities/order.entity.js';
import { OrderRepositories } from '../../order-repositories.js';
import { FindAllOrdersQuery } from '../queries.js';

@QueryHandler(FindAllOrdersQuery)
export class FindAllOrdersHandler implements IQueryHandler<FindAllOrdersQuery> {
  private readonly logger = new Logger(FindAllOrdersHandler.name);

  constructor(
    private readonly repositories: OrderRepositories,
    private readonly cache: CacheService,
  ) {}

  async execute({ userId }: FindAllOrdersQuery): Promise<OrderEntity[]> {
    const key = userId ? userOrdersCacheKey(userId) : ALL_ORDERS_CACHE_KEY;

    return this.cache.wrap(key, async () => {
      const orders = userId
        ? await (
            await this.repositories.forUser(userId)
          ).find({ where: { userId } })
        : (
            await Promise.all(
              this.repositories.shards.map((repository) => repository.find()),
            )
          ).flat();
      this.logger.debug(
        `Listing ${orders.length} order(s)${userId ? ` for user ${userId}` : ''}`,
      );
      return orders;
    });
  }
}
