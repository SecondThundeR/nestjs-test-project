import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCancellationEventEligibility1793793600000 implements MigrationInterface {
  name = 'AddCancellationEventEligibility1793793600000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "order_operations" ADD "publishCancellation" boolean NOT NULL DEFAULT true',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE "order_operations" DROP COLUMN "publishCancellation"',
    );
  }
}
