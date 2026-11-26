import type { OrderPage, OrderPagePayload } from '@app/domains';
import { type IQueryHandler, QueryHandler } from '@nestjs/cqrs';
import type { ReplicationMode, Repository } from 'typeorm';

import type { OrderEntity } from '../../entities/order.entity.js';
import { OrderRepositories } from '../../order-repositories.js';
import { FindOrdersPageQuery } from '../queries.js';

const REPLICA_CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  '57P01',
  '57P02',
  '57P03',
]);

function isReplicaConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && typeof error.code === 'string') {
    return (
      REPLICA_CONNECTION_ERRORS.has(error.code) || error.code.startsWith('08')
    );
  }

  // node-postgres also reports lost sockets and connection timeouts without a code.
  return [
    'Connection terminated unexpectedly',
    'Connection terminated',
    'Connection terminated due to connection timeout',
    'timeout exceeded when trying to connect',
  ].includes(error.message);
}

@QueryHandler(FindOrdersPageQuery)
export class FindOrdersPageHandler implements IQueryHandler<FindOrdersPageQuery> {
  constructor(private readonly repositories: OrderRepositories) {}

  async execute({ payload }: FindOrdersPageQuery): Promise<OrderPage> {
    const repository = await this.repositories.forUser(payload.userId);
    if (!repository.manager.dataSource.driver.isReplicated) {
      return this.readPage(repository, payload, 'master');
    }

    try {
      return await this.readPage(repository, payload, 'slave');
    } catch (error) {
      if (!isReplicaConnectionError(error)) throw error;
      return this.readPage(repository, payload, 'master');
    }
  }

  private async readPage(
    repository: Repository<OrderEntity>,
    { userId, limit, cursor }: OrderPagePayload,
    mode: ReplicationMode,
  ): Promise<OrderPage> {
    const runner = repository.manager.dataSource.createQueryRunner(mode);
    try {
      const query = repository
        .createQueryBuilder('orders', runner)
        .where('orders."userId" = :userId', { userId })
        // JavaScript dates truncate PostgreSQL timestamps to milliseconds.
        .addSelect(
          `to_char(orders."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          'cursor_timestamp',
        )
        .orderBy('orders.createdAt', 'DESC')
        .addOrderBy('orders.id', 'DESC')
        .limit(limit + 1);

      if (cursor) {
        query.andWhere(
          '(orders."createdAt", orders.id) < (:createdAt, :id)',
          cursor,
        );
      }

      const { entities, raw } = await query.getRawAndEntities<{
        cursor_timestamp: string;
      }>();
      const items = entities.slice(0, limit);
      const last = items.length - 1;
      return {
        items,
        nextCursor:
          entities.length > limit
            ? `${raw[last].cursor_timestamp}~${items[last].id}`
            : null,
      };
    } finally {
      await runner.release();
    }
  }
}
