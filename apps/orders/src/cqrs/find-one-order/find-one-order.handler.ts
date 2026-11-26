import { CacheService } from '@app/cache';
import { RpcErrors } from '@app/filters';
import { Logger } from '@nestjs/common';
import { type IQueryHandler, QueryHandler } from '@nestjs/cqrs';
import { orderCacheKey } from '../../order-cache-keys.js';

import type { OrderEntity } from '../../entities/order.entity.js';
import { OrderRepositories } from '../../order-repositories.js';
import { FindOneOrderQuery } from '../queries.js';

@QueryHandler(FindOneOrderQuery)
export class FindOneOrderHandler implements IQueryHandler<FindOneOrderQuery> {
  private readonly logger = new Logger(FindOneOrderHandler.name);

  constructor(
    private readonly repositories: OrderRepositories,
    private readonly cache: CacheService,
  ) {}

  async execute({ id, userId }: FindOneOrderQuery): Promise<OrderEntity> {
    const order = await this.cache.wrap(orderCacheKey(id), async () => {
      const found = await this.repositories.forId(id).findOneBy({ id });
      if (!found) {
        this.logger.warn(`Order ${id} not found`);
        throw RpcErrors.notFound(`Order ${id} not found`);
      }
      return found;
    });

    // Treat someone else's order as missing so order ids cannot be enumerated.
    if (userId !== undefined && order.userId !== userId) {
      this.logger.warn(
        `User ${userId} tried to access order ${id} owned by ${order.userId}`,
      );
      throw RpcErrors.notFound(`Order ${id} not found`);
    }

    return order;
  }
}
