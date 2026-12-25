import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import type { ZodError } from 'zod';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import type { EntityService } from '../../services/entity.service';
import { isNamedCondition } from '../../services/resolve-condition';
import { forLog } from '../../helpers/debug';
import { jsonBody } from '../json-body';

export class UpdateEntityController {
  constructor(private entityService: EntityService) {}

  controller = createMiddleware(async (c) => {
    const { entityType, entityId } = c.req.param() as {
      entityType: Entity;
      entityId: string;
    };

    const body = await jsonBody(c);
    const { $condition: condition, $where: where, ...entityPayload } = body;

    if (condition !== undefined && !isNamedCondition(condition)) {
      c.status(httpStatus.BAD_REQUEST);
      return c.json({
        code: 'API_VALIDATION_ERROR',
        message: '$condition must be a condition name, or { name, args }',
      });
    }

    const errorContext: any = {
      'req.params': c.req.param(),
      'req.body': body,
    };

    try {
      const entity = await this.entityService.updateEntity({
        entityType,
        entityId,
        entityPayload,
        condition,
        where,
      });
      errorContext.entity = entity;

      c.status(httpStatus.OK);
      return c.json(entity);
    } catch (err) {
      // `.name`, NOT `.constructor.name`: zod sets `name` as an instance
      // property, so it survives bundling, whereas the bundler renames the
      // class itself (observed as `_ZodError` in a deployed bundle) and the
      // constructor check silently fell through to a 500.
      if ((err as ZodError)?.name === 'ZodError') {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          code: 'API_VALIDATION_ERROR',
          message: 'API validation failed',
          details: (err as ZodError).flatten(),
        });
      }

      if (
        err instanceof StandardError &&
        (err.code === StandardErrorCode.ENTITY_NOT_FOUND ||
          err.code === StandardErrorCode.ENTITY_IS_UNDEFINED)
      ) {
        c.status(httpStatus.NOT_FOUND);
        return c.json({
          ...err.toJSON(),
        });
      }

      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.INVALID_CONDITION
      ) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          ...err.toJSON(),
        });
      }

      if (
        err instanceof StandardError &&
        (err.code === StandardErrorCode.UNIQUE_VALUE_EXISTS ||
          err.code === StandardErrorCode.TRANSACTION_CONFLICT)
      ) {
        c.status(httpStatus.CONFLICT);
        return c.json({
          ...err.toJSON(),
        });
      }

      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.CONDITIONAL_CHECK_FAILED
      ) {
        c.status(httpStatus.CONFLICT);
        return c.json({
          ...err.toJSON(),
        });
      }

      console.log(
        '====UPDATE_ENTITY_CONTROLLER_ERROR',
        forLog(err),
        JSON.stringify(forLog({ errorContext }), null, 2),
      );
      throw err;
    }
  });
}
