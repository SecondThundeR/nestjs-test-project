import { SERVICE_NAMES } from '@app/config';
import {
  type Cart,
  CART_PATTERNS,
  type CartItem,
  type OrderItem,
  OrderStatus,
  type Product,
  PRODUCT_PATTERNS,
} from '@app/domains';
import { type RpcErrorPayload, RpcErrors } from '@app/filters';
import { roundPrice } from '@app/utils';
import { Inject, Logger } from '@nestjs/common';
import { CommandHandler, EventBus, type ICommandHandler } from '@nestjs/cqrs';
import type { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';

import { OrderEntity } from '../../entities/order.entity.js';
import { StockIntentEntity } from '../../entities/stock-intent.entity.js';
import { OrderRepositories } from '../../order-repositories.js';
import { OrdersService } from '../../orders.service.js';
import { CreateOrderCommand } from '../commands.js';
import { OrderCreatedEvent } from '../events.js';

@CommandHandler(CreateOrderCommand)
export class CreateOrderHandler implements ICommandHandler<CreateOrderCommand> {
  private readonly logger = new Logger(CreateOrderHandler.name);

  constructor(
    private readonly repositories: OrderRepositories,
    private readonly orders: OrdersService,
    @Inject(SERVICE_NAMES.PRODUCTS)
    private readonly productsClient: ClientProxy,
    @Inject(SERVICE_NAMES.CART) private readonly cartClient: ClientProxy,
    private readonly eventBus: EventBus,
  ) {}

  async execute({
    userId,
    shippingAddress,
  }: CreateOrderCommand): Promise<OrderEntity> {
    this.logger.log(`Creating order for user ${userId}`);

    const cart = await firstValueFrom(
      this.cartClient.send<Cart>(CART_PATTERNS.GET, userId),
    );
    if (!cart.items.length) {
      this.logger.warn(`User ${userId} tried to order with an empty cart`);
      throw RpcErrors.badRequest('Cannot create an order from an empty cart');
    }

    const productIds = cart.items.map(({ productId }) => productId);
    const products = await firstValueFrom(
      this.productsClient.send<Product[]>(
        PRODUCT_PATTERNS.FIND_MANY,
        productIds,
      ),
    );

    const productsMap = new Map(
      products.map((product) => [product.id, product]),
    );

    const cartItemMapper = this.createCartItemMapper(productsMap);
    const items = cart.items.map(cartItemMapper);

    this.logger.debug(
      `Reserving stock for ${items.length} product(s) on user ${userId}'s order`,
    );

    const { repository, id } = await this.repositories.forNewOrder(userId);
    const total = items.reduce((sum, { subtotal }) => sum + subtotal, 0);
    let order: OrderEntity;
    // Persist recovery work BEFORE contacting Products. The row lock fences
    // recovery against an in-flight creator, including across Orders replicas.
    await repository.manager.getRepository(StockIntentEntity).insert({ id });
    try {
      order = await repository.manager.transaction(async (manager) => {
        const intents = manager.getRepository(StockIntentEntity);
        await intents.findOneOrFail({
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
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
          if (
            payload?.statusCode === 400 &&
            typeof payload.message === 'string'
          ) {
            throw RpcErrors.badRequest(payload.message);
          }
          throw error;
        });
        const saved = await manager.getRepository(OrderEntity).save(
          manager.getRepository(OrderEntity).create({
            id,
            userId,
            items,
            total: roundPrice(total),
            status: OrderStatus.PENDING,
            shippingAddress,
          }),
        );
        await intents.delete(id);
        return saved;
      });
    } catch (error) {
      // If COMMIT succeeded but its acknowledgement was lost, the intent was
      // deleted atomically with the order: recovery will not release its stock.
      try {
        await this.orders.recoverStockIntent(id);
      } catch (recoveryError) {
        this.logger.error(
          `Stock recovery deferred for ${id}: ${String(recoveryError)}`,
        );
      }
      throw error;
    }

    await this.orders.invalidate(order);

    this.logger.log(
      `Created order ${order.id} for user ${userId}: ${items.length} item(s), total ${order.total}`,
    );
    this.eventBus.publish(new OrderCreatedEvent(order));
    return order;
  }

  private createCartItemMapper(productsMap: Map<string, Product>) {
    return (item: CartItem): OrderItem => {
      const product = productsMap.get(item.productId);
      if (!product) {
        throw RpcErrors.badRequest(
          `Product ${item.productId} is no longer available`,
        );
      }

      if (product.stock < item.quantity) {
        throw RpcErrors.badRequest(
          `Only ${product.stock} units of "${product.name}" are in stock`,
        );
      }

      return {
        productId: product.id,
        name: product.name,
        price: product.price,
        quantity: item.quantity,
        subtotal: roundPrice(product.price * item.quantity),
      };
    };
  }
}
