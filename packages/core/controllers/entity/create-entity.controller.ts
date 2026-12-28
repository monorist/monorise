import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { flattenZodError, isZodError } from '../../errors/zod-error';
import type { EntityService } from '../../services/entity.service';
import { forLog } from '../../helpers/debug';
import { writeAccessOf } from '../../helpers/write-access';
import { jsonBody } from '../json-body';

export class CreateEntityController {
  constructor(private entityService: EntityService) {}

  controller = createMiddleware(async (c) => {
    const { entityType } = c.req.param() as {
      entityType: Entity;
    };

    const body = await jsonBody(c);

    // A falsy one is left out, and a generated ID used.
    if (body?.entityId && typeof body.entityId !== 'string') {
      c.status(httpStatus.BAD_REQUEST);
      return c.json({
        code: 'API_VALIDATION_ERROR',
        message: 'entityId must be a string',
      });
    }

    const { entityId: _id, createdAt: _createdAt, ...entityPayload } = body;

    try {
      const entity = await this.entityService.createEntity({
        entityType,
        entityPayload,
        access: writeAccessOf(c),
        entityId: body.entityId,
        options: {
          createAndUpdateDatetime: body.createdAt,
        },
      });

      c.status(httpStatus.OK);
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
          err.code === StandardErrorCode.INVALID_ENTITY_ID)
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

      console.log('===create-entity error:', {
        err: forLog(err),
        // Not the headers: they include the caller's x-api-key.
        errorContext: JSON.stringify(forLog({ 'req.body': body })),
      });

      throw err;
    }
  });
}
