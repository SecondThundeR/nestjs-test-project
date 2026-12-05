import { SERVICE_NAMES } from '@app/config';
import {
  type Cart,
  CART_PATTERNS,
  type CartItem,
  type OrderItem,
  type Product,
  PRODUCT_PATTERNS,
} from '@app/domains';
import { RpcErrors } from '@app/filters';
import { roundPrice } from '@app/utils';
import { Inject, Logger } from '@nestjs/common';
import { CommandHandler, EventBus, type ICommandHandler } from '@nestjs/cqrs';
import type { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom } from 'rxjs';

import type { OrderEntity } from '../../entities/order.entity.js';
import { OrdersService } from '../../orders.service.js';
import { StockIntents } from '../../stock-intents.js';
import { CreateOrderCommand } from '../commands.js';
import { OrderCreatedEvent } from '../events.js';

@CommandHandler(CreateOrderCommand)
export class CreateOrderHandler implements ICommandHandler<CreateOrderCommand> {
  private readonly logger = new Logger(CreateOrderHandler.name);

  constructor(
    private readonly stockIntents: StockIntents,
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

    const order = await this.stockIntents.createOrder({
      userId,
      items,
      total: roundPrice(items.reduce((sum, { subtotal }) => sum + subtotal, 0)),
      shippingAddress,
    });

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
