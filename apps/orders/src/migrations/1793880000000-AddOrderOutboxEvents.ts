import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOrderOutboxEvents1793880000000 implements MigrationInterface {
  name = 'AddOrderOutboxEvents1793880000000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "order_outbox_events" (
      "id" bigserial PRIMARY KEY,
      "orderId" varchar NOT NULL REFERENCES "orders"("id"),
      "userId" varchar NOT NULL,
      "topic" varchar NOT NULL CHECK ("topic" IN ('order.paid', 'order.cancelled')),
      "nextAttemptAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await runner.query(
      'CREATE INDEX "order_outbox_events_order_id_idx" ON "order_outbox_events" ("orderId", "id")',
    );
    await runner.query(
      'CREATE INDEX "order_outbox_events_due_idx" ON "order_outbox_events" ("nextAttemptAt", "id")',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "order_outbox_events"');
  }
}
