import { SERVICE_NAMES } from '@app/config';
import {
  AddCartItemDto,
  type Cart,
  type Product,
  PRODUCT_PATTERNS,
} from '@app/domains';
import { RpcErrors } from '@app/filters';
import { roundPrice } from '@app/utils';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom } from 'rxjs';

import { CartEventsPublisher } from './cart-events.publisher.js';

import { CartStore } from './cart.store.js';

@Injectable()
export class CartService {
  private readonly logger = new Logger(CartService.name);

  constructor(
    private readonly carts: CartStore,
    @Inject(SERVICE_NAMES.PRODUCTS)
    private readonly productsClient: ClientProxy,
    private readonly events: CartEventsPublisher,
  ) {}

  async get(userId: string): Promise<Cart> {
    const cart = await this.carts.get(userId);
    this.logger.debug(
      `Cart for user ${userId} has ${cart?.items.length ?? 0} item(s)`,
    );
    return cart ?? this.createEmptyCart(userId);
  }

  async addItem(userId: string, dto: AddCartItemDto): Promise<Cart> {
    this.logger.log(
      `User ${userId} adding ${dto.quantity}x product ${dto.productId} to cart`,
    );

    const product = await this.fetchProduct(dto.productId);
    return this.mutateCart(userId, true, (cart) => {
      const existing = cart.items.find(
        ({ productId }) => productId === product.id,
      );
      const nextQuantity = (existing?.quantity ?? 0) + dto.quantity;

      this.assertAvailableStock(userId, product, nextQuantity);

      if (existing) {
        existing.quantity = nextQuantity;
        existing.price = product.price;
        existing.name = product.name;
      } else {
        cart.items.push({
          productId: product.id,
          name: product.name,
          price: product.price,
          quantity: dto.quantity,
          subtotal: 0,
        });
      }
    });
  }

  async updateItem(
    userId: string,
    productId: string,
    quantity: number,
  ): Promise<Cart> {
    this.logger.log(
      `User ${userId} setting product ${productId} quantity to ${quantity}`,
    );

    if (quantity === 0) {
      return this.mutateCart(userId, false, (cart) => {
        if (!cart.items.some((item) => item.productId === productId)) {
          throw RpcErrors.notFound(`Item ${productId} is not in the cart`);
        }
        cart.items = cart.items.filter((item) => item.productId !== productId);
      });
    }
    const product = await this.fetchProduct(productId);
    return this.mutateCart(userId, false, (cart) => {
      const item = cart.items.find((item) => item.productId === productId);
      if (!item) {
        throw RpcErrors.notFound(`Item ${productId} is not in the cart`);
      }
      this.assertAvailableStock(userId, product, quantity);
      item.quantity = quantity;
      item.price = product.price;
    });
  }

  async removeItem(userId: string, productId: string): Promise<Cart> {
    this.logger.log(`User ${userId} removing product ${productId} from cart`);

    return this.mutateCart(userId, false, (cart) => {
      cart.items = cart.items.filter((item) => item.productId !== productId);
    });
  }

  async clear(userId: string): Promise<Cart> {
    this.logger.log(`Clearing cart for user ${userId}`);
    return this.mutateCart(userId, true, (cart) => {
      cart.items = [];
    });
  }

  private async fetchProduct(productId: string): Promise<Product> {
    const product = await firstValueFrom(
      this.productsClient.send<Product | null>(
        PRODUCT_PATTERNS.FIND_ONE,
        productId,
      ),
    ).catch(() => null);
    if (!product) {
      throw RpcErrors.notFound(`Product ${productId} not found`);
    }

    return product;
  }

  private assertAvailableStock(
    userId: string,
    product: Product,
    requested: number,
  ): void {
    if (product.stock < requested) {
      this.logger.warn(
        `Rejected quantity ${requested} for user ${userId}: only ${product.stock} of "${product.name}" in stock`,
      );
      throw RpcErrors.badRequest(
        `Only ${product.stock} units of "${product.name}" are in stock`,
      );
    }
  }

  private async mutateCart(
    userId: string,
    create: boolean,
    mutate: (cart: Cart) => void,
  ): Promise<Cart> {
    const saved = await this.carts.mutate(userId, create, (cart) => {
      mutate(cart);
      this.recalculateCartPrices(cart);
    });
    // Publish only after the document has been persisted.
    this.events.updated(saved.userId);
    return saved;
  }

  private recalculateCartPrices(cart: Cart) {
    let total = 0;
    for (const item of cart.items) {
      const subtotal = item.price * item.quantity;
      item.subtotal = roundPrice(subtotal);
      total += item.subtotal;
    }
    cart.total = roundPrice(total);
  }

  private createEmptyCart(userId: string): Cart {
    return {
      userId,
      items: [],
      total: 0,
      updatedAt: new Date().toISOString(),
    };
  }
}
