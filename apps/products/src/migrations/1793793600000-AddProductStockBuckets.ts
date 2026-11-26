import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddProductStockBuckets1793793600000 implements MigrationInterface {
  name = 'AddProductStockBuckets1793793600000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "products" ADD "stockDistributed" boolean NOT NULL DEFAULT false',
    );
    await runner.query(
      'ALTER TABLE "stock_reservations" ADD "allocations" jsonb',
    );
    await runner.query(`
      CREATE TABLE "product_stock" (
        "productId" varchar NOT NULL REFERENCES "products"("id") ON DELETE CASCADE,
        "bucket" integer NOT NULL,
        "available" integer NOT NULL CHECK ("available" >= 0),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("productId", "bucket")
      )
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      UPDATE "products" p SET "stock" = balances.total
      FROM (SELECT "productId", sum("available")::integer AS total
            FROM "product_stock" GROUP BY "productId") balances
      WHERE p.id = balances."productId"
    `);
    await runner.query('DROP TABLE "product_stock"');
    await runner.query('ALTER TABLE "stock_reservations" DROP "allocations"');
    await runner.query('ALTER TABLE "products" DROP "stockDistributed"');
  }
}
