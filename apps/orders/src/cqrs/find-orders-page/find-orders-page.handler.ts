import type { OrderPage } from '@app/domains';
import { type IQueryHandler, QueryHandler } from '@nestjs/cqrs';

import { PaginatedOrderReads } from '../../paginated-order-reads.js';
import { FindOrdersPageQuery } from '../queries.js';

@QueryHandler(FindOrdersPageQuery)
export class FindOrdersPageHandler implements IQueryHandler<FindOrdersPageQuery> {
  constructor(private readonly reads: PaginatedOrderReads) {}

  execute({ payload }: FindOrdersPageQuery): Promise<OrderPage> {
    return this.reads.findPage(payload);
  }
}
