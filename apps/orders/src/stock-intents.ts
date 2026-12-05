import { SERVICE_NAMES } from '@app/config';
import { type OrderItem, OrderStatus, PRODUCT_PATTERNS } from '@app/domains';
import { type RpcErrorPayload, RpcErrors } from '@app/filters';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import { Cron } from '@nestjs/schedule';
import { firstValueFrom, timeout } from 'rxjs';
import type { Repository } from 'typeorm';

import { OrderEntity } from './entities/order.entity.js';
import { StockIntentEntity } from './entities/stock-intent.entity.js';
import { OrderRepositories } from './order-repositories.js';
import { releaseOrderStock } from './release-order-stock.js';

@Injectable()
export class StockIntents {
  private readonly logger = new Logger(StockIntents.name);

  constructor(
    private readonly repositories: OrderRepositories,
    @Inject(SERVICE_NAMES.PRODUCTS)
    private readonly productsClient: ClientProxy,
  ) {}

  async createOrder(
    draft: Pick<OrderEntity, 'userId' | 'items' | 'total' | 'shippingAddress'>,
  ): Promise<OrderEntity> {
    const { repository, id } = await this.repositories.forNewOrder(
      draft.userId,
    );

    // Persist recovery work before contacting Products. The row lock fences
    // recovery against an in-flight creator, including across Orders replicas.
    await repository.manager.getRepository(StockIntentEntity).insert({ id });
    try {
      return await repository.manager.transaction(async (manager) => {
        const intents = manager.getRepository(StockIntentEntity);
        await intents.findOneOrFail({
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        await this.reserveStock(id, draft.items);
        const orders = manager.getRepository(OrderEntity);
        const order = await orders.save(
          orders.create({ ...draft, id, status: OrderStatus.PENDING }),
        );
        await intents.delete(id);
        return order;
      });
    } catch (error) {
      // A successful commit clears the intent with the order, even when the
      // creator loses its acknowledgement.
      try {
        await this.recoverStockIntent(id);
      } catch (recoveryError) {
        this.logger.error(
          `Stock recovery deferred for ${id}: ${String(recoveryError)}`,
        );
      }
      throw error;
    }
  }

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

  private async recoverStockIntent(id: string): Promise<void> {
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

  private async reserveStock(id: string, items: OrderItem[]): Promise<void> {
    await firstValueFrom(
      this.productsClient
        .send(PRODUCT_PATTERNS.RESERVE_STOCK, {
          reservationId: id,
          items: items.map(({ productId, quantity }) => ({
            productId,
            quantity,
          })),
        })
        .pipe(timeout(5000)),
    ).catch((error: unknown) => {
      // TCP delivers the Products rejection as a plain payload.
      const payload = error as Partial<RpcErrorPayload> | null;
      if (payload?.statusCode === 400 && typeof payload.message === 'string') {
        throw RpcErrors.badRequest(payload.message);
      }
      throw error;
    });
  }
}
