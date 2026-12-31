import type { EntityManager, Repository } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { createInMemoryCache } from '@test/utils/in-memory-cache';
import { ProductEntity } from './entities/product.entity.js';
import { StockReservationEntity } from './entities/stock-reservation.entity.js';
import { ProductsService } from './products.service.js';

const items = [
  { productId: 'b', quantity: 2 },
  { productId: 'a', quantity: 1 },
];
const dto = { reservationId: 'order', items };
const sortedItems = items.toReversed();

function setup(
  status: StockReservationEntity['status'],
  reservedItems = sortedItems,
) {
  const insert = {
    insert: vi.fn().mockReturnThis(),
    values: vi.fn().mockReturnThis(),
    orIgnore: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue(undefined),
  };
  const update = {
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue({ affected: 1 }),
  };
  const reservations = {
    createQueryBuilder: vi.fn(() => insert),
    findOneOrFail: vi.fn().mockResolvedValue({
      id: dto.reservationId,
      status,
      items: reservedItems,
    }),
    update: vi.fn().mockResolvedValue(undefined),
  };
  const products = {
    createQueryBuilder: vi.fn(() => update),
  };
  const manager = {
    query: vi.fn().mockResolvedValue([]),
    getRepository: (
      entity: typeof StockReservationEntity | typeof ProductEntity,
    ) => (entity === StockReservationEntity ? reservations : products),
  };
  const repository = {
    manager: {
      transaction: (run: (manager: EntityManager) => unknown) =>
        run(manager as unknown as EntityManager),
    },
  };
  const { service: cache } = createInMemoryCache();
  const service = new ProductsService(
    repository as unknown as Repository<ProductEntity>,
    cache,
  );
  return { service, update };
}

describe('stock reservation decisions', () => {
  it('debits products in product ID order', async () => {
    const { service, update } = setup('pending');

    await expect(service.reserveStock(dto)).resolves.toEqual({ success: true });
    expect(update.where.mock.calls.map(([, item]) => item)).toEqual(
      sortedItems,
    );
  });

  it.each([
    { difference: 'item count', saved: [sortedItems[0]] },
    {
      difference: 'product ID',
      saved: [{ ...sortedItems[0], productId: 'different' }, sortedItems[1]],
    },
  ])(
    'rejects reusing a reservation ID with a different $difference',
    async ({ saved }) => {
      const { service, update } = setup('reserved', saved);
      await expect(service.reserveStock(dto)).rejects.toThrow(
        'Reservation was released or has different items',
      );
      expect(update.execute).not.toHaveBeenCalled();
    },
  );
});
