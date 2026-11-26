import type { DataSourceOptions } from 'typeorm';

import { InitProducts1781193171715 } from './1781193171715-InitProducts.js';

import { AddStockReservations1793448000000 } from './1793448000000-AddStockReservations.js';

import { AddProductStockBuckets1793793600000 } from './1793793600000-AddProductStockBuckets.js';

export const productsMigrations: NonNullable<DataSourceOptions['migrations']> =
  [
    InitProducts1781193171715,
    AddStockReservations1793448000000,
    AddProductStockBuckets1793793600000,
  ];
