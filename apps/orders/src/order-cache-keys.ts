export const ALL_ORDERS_CACHE_KEY = 'orders:all';

export function orderCacheKey(id: string): string {
  return `order:${id}`;
}

export function userOrdersCacheKey(userId: string): string {
  return `orders:user:${userId}`;
}
