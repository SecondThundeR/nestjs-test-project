import { RpcErrors } from '@app/filters';
import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';

import { OrderEntity } from './entities/order.entity.js';
import {
  createOrderId,
  isShardOneOrderId,
  ORDERS_SHARD_1_CONNECTION,
  prefersShardOne,
} from './orders-sharding.js';

@Injectable()
export class OrderRepositories {
  constructor(
    @InjectRepository(OrderEntity)
    private readonly orders: Repository<OrderEntity>,
    @Optional()
    @InjectRepository(OrderEntity, ORDERS_SHARD_1_CONNECTION)
    private readonly shardOne?: Repository<OrderEntity>,
  ) {}

  get shards(): Repository<OrderEntity>[] {
    return this.shardOne ? [this.orders, this.shardOne] : [this.orders];
  }

  async forUser(userId: string): Promise<Repository<OrderEntity>> {
    if (!this.shardOne || !prefersShardOne(userId)) return this.orders;
    // Keep existing buyers on their current shard. Use primary for placement.
    return (await this.orders.existsBy({ userId }))
      ? this.orders
      : this.shardOne;
  }

  forId(id: string): Repository<OrderEntity> {
    if (!isShardOneOrderId(id)) return this.orders;
    if (!this.shardOne)
      throw RpcErrors.badGateway('Order shard is unavailable');
    return this.shardOne;
  }

  async forNewOrder(userId: string) {
    const repository = await this.forUser(userId);
    return { repository, id: createOrderId(repository === this.shardOne) };
  }
}
