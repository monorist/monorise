import type { Context } from 'hono';
import httpStatus from 'http-status';
import { type ZodError, z } from 'zod';

/**
 * A listing's `limit` query parameter, read the same way by every listing:
 * a whole number of zero or more. 0, like none, returns every item. Anything
 * else fails validation (400) instead of reaching DynamoDB as NaN or 0.
 */
export const limitParam = z
  .string()
  .regex(/^\d+$/, 'limit must be a whole number of zero or more')
  .transform((value) => Number(value) || undefined)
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
