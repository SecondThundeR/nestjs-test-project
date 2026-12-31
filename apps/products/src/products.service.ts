import { randomUUID } from 'node:crypto';

import { CacheService } from '@app/cache';
import {
  type ReserveStockDto,
  type ReleaseStockDto,
  type CreateProductDto,
  ProductDeleteResult,
  type UpdateProductDto,
} from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { ProductEntity } from './entities/product.entity.js';
import { ProductStock } from './product-stock.js';

const LIST_CACHE_KEY = 'products:all';

function productCacheKey(id: string): string {
  return `product:${id}`;
}

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);
  private readonly stock: ProductStock;

  constructor(
    @InjectRepository(ProductEntity)
    private readonly products: Repository<ProductEntity>,
    private readonly cache: CacheService,
  ) {
    this.stock = new ProductStock(products);
  }

  async reserveStock(input: ReserveStockDto): Promise<{ success: true }> {
    const productIds = await this.stock.reserveStock(input);
    await this.invalidateProducts(productIds);
    return { success: true };
  }

  async releaseStock(input: ReleaseStockDto): Promise<{ success: true }> {
    const productIds = await this.stock.releaseStock(input);
    await this.invalidateProducts(productIds);
    return { success: true };
  }

  async create(dto: CreateProductDto): Promise<ProductEntity> {
    const id = randomUUID();
    await this.stock.createProduct(id, dto);
    await this.cache.del(LIST_CACHE_KEY);
    this.logger.log(`Created product ${id} ("${dto.name}")`);
    return this.products.findOneByOrFail({ id });
  }

  async findAll(): Promise<ProductEntity[]> {
    return this.cache.wrap(LIST_CACHE_KEY, async () => {
      const products = await this.products.find();

      this.logger.debug(`Listing ${products.length} product(s)`);
      return products;
    });
  }

  async findOne(id: string): Promise<ProductEntity> {
    return this.cache.wrap(productCacheKey(id), async () => {
      const product = await this.products.findOneBy({ id });

      if (!product) {
        this.logger.warn(`Product ${id} not found`);
        throw RpcErrors.notFound(`Product ${id} not found`);
      }

      this.logger.debug(`Fetched product ${id}`);
      return product;
    });
  }

  async findMany(ids: string[]): Promise<ProductEntity[]> {
    if (!ids.length) {
      return [];
    }

    const products = await this.products.findBy({ id: In(ids) });

    this.logger.debug(`Fetched ${products.length}/${ids.length} product(s)`);
    return products;
  }

  async update(id: string, dto: UpdateProductDto): Promise<ProductEntity> {
    await this.stock.updateProduct(id, dto);
    const saved = await this.products.findOneBy({ id });
    if (!saved) throw RpcErrors.notFound(`Product ${id} not found`);

    await this.invalidateProducts([id]);

    this.logger.log(
      `Updated product ${id} (fields: ${Object.keys(dto).join(', ') || 'none'})`,
    );
    return saved;
  }

  async remove(id: string): Promise<ProductDeleteResult> {
    const { affected } = await this.products.delete(id);

    if (!affected) {
      this.logger.warn(`Cannot remove product ${id}: not found`);
      throw RpcErrors.notFound(`Product ${id} not found`);
    }

    await this.invalidateProducts([id]);

    this.logger.log(`Removed product ${id}`);
    return { id, deleted: true };
  }

  private async invalidateProducts(ids: string[]): Promise<void> {
    if (ids.length) {
      await this.cache.del([...ids.map(productCacheKey), LIST_CACHE_KEY]);
    }
  }
}
