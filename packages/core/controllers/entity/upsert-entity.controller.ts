import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { flattenZodError, isZodError } from '../../errors/zod-error';
import { writeAccessOf } from '../../helpers/write-access';
import type { EntityService } from '../../services/entity.service';
import { jsonBody } from '../json-body';

export class UpsertEntityController {
  constructor(private entityService: EntityService) {}

  controller = createMiddleware(async (c) => {
    const { entityType, entityId } = c.req.param() as {
      entityType: Entity;
      entityId: string;
    };

    try {
      const body = await jsonBody(c);

      // An upsert is unconditional: say so, rather than that the key is
      // unknown.
      if (body.$condition !== undefined) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          code: 'API_VALIDATION_ERROR',
          message:
            'An upsert takes no $condition; update the entity with PATCH to use one',
        });
      }

      const entity = await this.entityService.upsertEntity({
        entityType,
        entityId,
        entityPayload: body,
        access: writeAccessOf(c),
      });

      return c.json(entity);
    } catch (err) {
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
        (err.code === StandardErrorCode.EMAIL_EXISTS ||
          err.code === StandardErrorCode.INVALID_ENTITY_ID ||
          err.code === StandardErrorCode.INVALID_ENTITY_TYPE)
      ) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          ...err.toJSON(),
        });
      }

      if (
        err instanceof StandardError &&
        (err.code === StandardErrorCode.UNIQUE_VALUE_EXISTS ||
          err.code === StandardErrorCode.CONDITIONAL_CHECK_FAILED ||
          err.code === StandardErrorCode.TRANSACTION_CONFLICT)
      ) {
        c.status(httpStatus.CONFLICT);
        return c.json({
          ...err.toJSON(),
        });
      }

      throw err;
    }
  });
}
