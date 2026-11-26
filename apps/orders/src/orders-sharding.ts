import { createHash, randomUUID } from 'node:crypto';

export const ORDERS_SHARD_1_CONNECTION = 'orders-shard-1';

export function prefersShardOne(userId: string): boolean {
  return (createHash('sha256').update(userId).digest()[0] & 1) === 1;
}

export function createOrderId(shardOne: boolean): string {
  const id = randomUUID();
  // UUIDv8 marks IDs allocated on shard 1. Existing IDs are UUIDv4.
  return shardOne ? `${id.slice(0, 14)}8${id.slice(15)}` : id;
}

export function isShardOneOrderId(id: string): boolean {
  return /^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(
    id,
  );
}
