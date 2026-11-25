import { z } from 'zod';

import { idSchema } from '../common.schema.js';
import { orderSchema, orderStatusSchema } from './order.interface.js';

export const createOrderSchema = z.strictObject({
  shippingAddress: z.string().min(5),
});
export type CreateOrderDto = z.infer<typeof createOrderSchema>;

export const updateOrderStatusSchema = z.strictObject({
  status: orderStatusSchema,
});
export type UpdateOrderStatusDto = z.infer<typeof updateOrderStatusSchema>;

export const createOrderPayloadSchema = createOrderSchema.extend({
  userId: idSchema,
});
export type CreateOrderPayload = z.infer<typeof createOrderPayloadSchema>;

export const orderActionPayloadSchema = z.strictObject({
  id: idSchema,
  userId: idSchema,
});
export type OrderActionPayload = z.infer<typeof orderActionPayloadSchema>;

export const updateOrderStatusPayloadSchema = updateOrderStatusSchema.extend({
  id: idSchema,
});
export type UpdateOrderStatusPayload = z.infer<
  typeof updateOrderStatusPayloadSchema
>;

const orderPageLimitSchema = z.int().min(1).max(100);
const decodedOrderCursorSchema = z
  .string()
  .transform((cursor) => {
    const separator = cursor.indexOf('~');
    return separator < 0
      ? { createdAt: '', id: '' }
      : {
          createdAt: cursor.slice(0, separator),
          id: cursor.slice(separator + 1),
        };
  })
  .pipe(
    z.object({
      createdAt: z.iso
        .datetime({ precision: 6 })
        .refine((value) => !value.startsWith('0000-')),
      id: idSchema.refine((value) => !value.includes('\0')),
    }),
  );

const orderCursorSchema = z
  .string()
  .refine((cursor) => decodedOrderCursorSchema.safeParse(cursor).success, {
    message: 'Invalid order cursor',
  });

export const orderPageQuerySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(orderPageLimitSchema)
    .optional(),
  cursor: orderCursorSchema.optional(),
});
export type OrderPageQuery = z.infer<typeof orderPageQuerySchema>;

export const orderPagePayloadSchema = orderPageQuerySchema.extend({
  userId: idSchema,
  limit: orderPageLimitSchema.default(20),
  cursor: decodedOrderCursorSchema.optional(),
});
export type OrderPagePayload = z.infer<typeof orderPagePayloadSchema>;

export const orderPageSchema = z.object({
  items: z.array(orderSchema),
  nextCursor: orderCursorSchema.nullable(),
});
export type OrderPage = z.infer<typeof orderPageSchema>;
