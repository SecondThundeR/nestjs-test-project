import { AddOrderOutboxEvents1793880000000 } from './1793880000000-AddOrderOutboxEvents.js';
import { AddCancellationEventEligibility1793793600000 } from './1793793600000-AddCancellationEventEligibility.js';
import { AddOrderOperations1793620800000 } from './1793620800000-AddOrderOperations.js';
import { AddOrderQueryIndexes1793707200000 } from './1793707200000-AddOrderQueryIndexes.js';
import { AddStockIntents1793534400000 } from './1793534400000-AddStockIntents.js';
import type { DataSourceOptions } from 'typeorm';

import { InitOrders1781193213309 } from './1781193213309-InitOrders.js';
import { AddOrderPaymentId1781481600000 } from './1781481600000-AddOrderPaymentId.js';
import { AddOrderCaptureId1781568000000 } from './1781568000000-AddOrderCaptureId.js';

export const ordersMigrations: NonNullable<DataSourceOptions['migrations']> = [
  InitOrders1781193213309,
  AddOrderPaymentId1781481600000,
  AddOrderCaptureId1781568000000,
  AddStockIntents1793534400000,
  AddOrderOperations1793620800000,
  AddOrderQueryIndexes1793707200000,
  AddCancellationEventEligibility1793793600000,
  AddOrderOutboxEvents1793880000000,
];
