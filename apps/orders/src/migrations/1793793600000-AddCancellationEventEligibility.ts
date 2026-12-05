import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCancellationEventEligibility1793793600000 implements MigrationInterface {
  name = 'AddCancellationEventEligibility1793793600000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "order_operations" ADD "publishCancellation" boolean NOT NULL DEFAULT false',
    );
    // Existing release jobs can come from the historical backfill and may
    // already have sent a notification. Refund jobs have yet to cancel.
    await runner.query(
      `UPDATE "order_operations" SET "publishCancellation" = true WHERE "kind" = 'refund'`,
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "order_operations" DROP COLUMN "publishCancellation"',
    );
  }
}
