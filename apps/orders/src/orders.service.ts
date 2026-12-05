import { CacheService } from '@app/cache';
import { SERVICE_NAMES } from '@app/config';
import type { OrderStatus } from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import { Cron } from '@nestjs/schedule';
import type { Repository } from 'typeorm';

import { StockIntentEntity } from './entities/stock-intent.entity.js';
import { OrderEntity } from './entities/order.entity.js';
import {
  ALL_ORDERS_CACHE_KEY,
  orderCacheKey,
  userOrdersCacheKey,
} from './order-cache-keys.js';
import { OrderRepositories } from './order-repositories.js';
import { releaseOrderStock } from './release-order-stock.js';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly repositories: OrderRepositories,
    @Inject(SERVICE_NAMES.PRODUCTS)
    private readonly productsClient: ClientProxy,
    private readonly cache: CacheService,
  ) {}

  @Cron('*/30 * * * * *', { waitForCompletion: true })
  async recoverStock(): Promise<void> {
    await Promise.all(
      this.repositories.shards.map((repository) =>
        this.recoverShardStock(repository),
      ),
    );
  }

  private async recoverShardStock(
    repository: Repository<OrderEntity>,
  ): Promise<void> {
    try {
      const intents = await repository.manager
        .getRepository(StockIntentEntity)
        .find({ order: { createdAt: 'ASC', id: 'ASC' }, take: 100 });
      for (const intent of intents) {
        try {
          await this.recoverStockIntent(intent.id);
        } catch (error) {
          this.logger.error(
            `Stock recovery deferred for ${intent.id}: ${String(error)}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(`Stock recovery scan failed: ${String(error)}`);
    }
  }

  async recoverStockIntent(id: string): Promise<void> {
    await this.repositories.forId(id).manager.transaction(async (manager) => {
      const intents = manager.getRepository(StockIntentEntity);
      const intent = await intents.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
      });
      if (!intent) return;
      // Defensive check for records from manual recovery or older deployments.
      if (!(await manager.getRepository(OrderEntity).existsBy({ id }))) {
        await releaseOrderStock(this.productsClient, id);
      }
      await intents.delete(id);
    });
  }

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
