import { type OrderItem, PRODUCT_PATTERNS } from '@app/domains';
import type { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';

export async function releaseOrderStock(
  productsClient: ClientProxy,
  id: string,
  legacyItems?: OrderItem[],
): Promise<void> {
  await firstValueFrom(
    productsClient
      .send(PRODUCT_PATTERNS.RELEASE_STOCK, {
        reservationId: id,
        ...(legacyItems
          ? {
              legacyItems: legacyItems.map(({ productId, quantity }) => ({
                productId,
                quantity,
              })),
            }
          : {}),
      })
      .pipe(timeout(5000)),
  );
}
