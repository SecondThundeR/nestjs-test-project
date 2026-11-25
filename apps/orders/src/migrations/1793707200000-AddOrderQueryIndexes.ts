import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOrderQueryIndexes1793707200000 implements MigrationInterface {
  name = 'AddOrderQueryIndexes1793707200000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'CREATE INDEX "orders_user_created_id_idx" ON "orders" ("userId", "createdAt", "id")',
    );
    await runner.query(
      'CREATE INDEX "orders_payment_id_idx" ON "orders" ("paymentId") WHERE "paymentId" IS NOT NULL',
    );
    await runner.query(
      'CREATE INDEX "order_operations_next_attempt_id_idx" ON "order_operations" ("nextAttemptAt", "id")',
    );
    await runner.query(
      'CREATE INDEX "stock_intents_created_id_idx" ON "stock_intents" ("createdAt", "id")',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP INDEX "stock_intents_created_id_idx"');
    await runner.query('DROP INDEX "order_operations_next_attempt_id_idx"');
    await runner.query('DROP INDEX "orders_payment_id_idx"');
    await runner.query('DROP INDEX "orders_user_created_id_idx"');
  }
}
