import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { flattenZodError, isZodError } from '../../errors/zod-error';
import type { EntityService } from '../../services/entity.service';
import { isNamedCondition } from '../../services/resolve-condition';
import { forLog } from '../../helpers/debug';
import { writeAccessOf } from '../../helpers/write-access';
import { jsonBody } from '../json-body';

export class AdjustEntityController {
  constructor(private entityService: EntityService) {}

  controller = createMiddleware(async (c) => {
    const { entityType, entityId } = c.req.param() as {
      entityType: Entity;
      entityId: string;
    };

    const body = await jsonBody(c);
    const { $condition: condition, ...adjustments } = body;

    if (condition !== undefined && !isNamedCondition(condition)) {
      c.status(httpStatus.BAD_REQUEST);
      return c.json({
        code: 'API_VALIDATION_ERROR',
        message: '$condition must be a condition name, or { name, args }',
      });
    }

    // Validate all adjustment values are numbers
    for (const [key, value] of Object.entries(adjustments)) {
      if (typeof value !== 'number') {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          code: 'API_VALIDATION_ERROR',
          message: `Field "${key}" must be a number, got ${typeof value}`,
        });
      }
    }

    try {
      const entity = await this.entityService.adjustEntity({
        entityType,
        entityId,
        adjustments,
        condition,
        access: writeAccessOf(c),
      });

      c.status(httpStatus.OK);
      return c.json(entity.toJSON());
    } catch (err: any) {
      if (isZodError(err)) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          code: 'API_VALIDATION_ERROR',
          message: 'API validation failed',
          details: flattenZodError(err),
        });
      }

      if (
        err instanceof StandardError &&
        (err.code === StandardErrorCode.ENTITY_IS_UNDEFINED ||
          err.code === StandardErrorCode.ENTITY_NOT_FOUND)
      ) {
        c.status(httpStatus.NOT_FOUND);
        return c.json({ ...err.toJSON() });
      }

      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.TRANSACTION_CONFLICT
      ) {
        c.status(httpStatus.CONFLICT);
        return c.json({ ...err.toJSON() });
      }

      if (
        err instanceof StandardError &&
        (err.code === StandardErrorCode.INVALID_CONDITION ||
          err.code === StandardErrorCode.INVALID_ADJUSTMENT)
      ) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({ ...err.toJSON() });
      }

      // DynamoDB ConditionalCheckFailedException — constraint violated
      if (
        err?.name === 'ConditionalCheckFailedException' ||
        err?.__type?.includes('ConditionalCheckFailed')
      ) {
        c.status(httpStatus.CONFLICT);
        return c.json({
          code: 'ADJUSTMENT_CONSTRAINT_VIOLATED',
          message: 'Adjustment would violate entity constraints',
        });
      }

      console.log('====ADJUST_ENTITY_CONTROLLER_ERROR', forLog(err));
      throw err;
    }
  });
}
