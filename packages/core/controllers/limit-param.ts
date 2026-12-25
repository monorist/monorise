import type { Context } from 'hono';
import httpStatus from 'http-status';
import { type ZodError, z } from 'zod';

// The largest Limit DynamoDB accepts.
const MAX_LIMIT = 2 ** 31 - 1;

/**
 * A listing's `limit` query parameter, read the same way by every listing:
 * a whole number of zero or more. 0, like none or an empty value, returns
 * every item. Anything else, or a number DynamoDB can't take, fails
 * validation (400) instead of reaching DynamoDB as NaN, 0 or too large.
 */
export const limitParam = z
  .string()
  .regex(/^\d*$/, 'limit must be a whole number of zero or more')
  .transform((value) => Number(value) || undefined)
  .refine(
    (value) => value === undefined || value <= MAX_LIMIT,
    `limit must be at most ${MAX_LIMIT}`,
  )
  .optional();

/** The 400 a listing answers for query parameters that fail validation. */
export const invalidQuery = (c: Context, error: ZodError): Response => {
  c.status(httpStatus.BAD_REQUEST);
  return c.json({
    code: 'API_VALIDATION_ERROR',
    message: 'API validation failed',
    details: error.flatten(),
  });
};
