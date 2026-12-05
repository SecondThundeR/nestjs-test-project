import { ORDER_EVENTS, OrderStatus } from '@app/domains';
import { Injectable, Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';

import { OrderEventsPublisher } from './cqrs/event-handlers.js';
import { OrderOutboxEventEntity } from './entities/order-outbox-event.entity.js';
import type { OrderEntity } from './entities/order.entity.js';
import { OrderRepositories } from './order-repositories.js';

@Injectable()
export class OrderEventOutbox {
  private readonly logger = new Logger(OrderEventOutbox.name);

  constructor(
    private readonly repositories: OrderRepositories,
    private readonly publisher: OrderEventsPublisher,
  ) {}

  async deliver(orderId: string): Promise<void> {
    try {
      // Commit each acknowledged event before attempting the next event
      // for this order.
      while (await this.deliverNext(orderId)) {
        // Drain the pending events in order.
      }
    } catch (error) {
      this.logger.error(
        `Order event delivery failed for ${orderId}: ${String(error)}`,
      );
    }
  }

  async recoverShard(repository: Repository<OrderEntity>): Promise<void> {
    try {
      const due = await this.dueEvents(
        repository.manager.getRepository(OrderOutboxEventEntity),
      )
        .orderBy('event.nextAttemptAt', 'ASC')
        .addOrderBy('event.id', 'ASC')
        .take(100)
        .getMany();
      for (const { orderId } of due) {
        await this.deliver(orderId);
      }
    } catch (error) {
      this.logger.error(`Order event scan failed: ${String(error)}`);
    }
  }

  private dueEvents(outbox: Repository<OrderOutboxEventEntity>) {
    return outbox
      .createQueryBuilder('event')
      .where('event."nextAttemptAt" <= :now', { now: new Date() })
      .andWhere(`NOT EXISTS (
        SELECT 1 FROM "order_outbox_events" AS earlier
        WHERE earlier."orderId" = event."orderId" AND earlier.id < event.id
      )`);
  }

  private deliverNext(orderId: string): Promise<boolean> {
    return this.repositories
      .forId(orderId)
      .manager.transaction(async (manager) => {
        const outbox = manager.getRepository(OrderOutboxEventEntity);
        // Only the oldest event is eligible. If another worker holds its lock,
        // skipping that row leaves the later events queued.
        const event = await this.dueEvents(outbox)
          .andWhere('event."orderId" = :orderId', { orderId })
          .setLock('pessimistic_write')
          .setOnLocked('skip_locked')
          .getOne();
        if (!event) return false;

        const { id, topic, userId } = event;
        try {
          await this.publisher.publishCompletion(topic, {
            orderId,
            userId,
            status:
              topic === ORDER_EVENTS.PAID
                ? OrderStatus.PAID
                : OrderStatus.CANCELLED,
          });
        } catch (error) {
          await outbox.update(id, {
            nextAttemptAt: new Date(Date.now() + 30_000),
          });
          this.logger.error(
            `Order event publication failed for ${orderId}: ${String(error)}`,
          );
          return false;
        }
        await outbox.delete(id);
        return true;
      });
  }
}
