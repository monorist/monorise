import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import type { ZodError } from 'zod';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import type { EntityService } from '../../services/entity.service';
import { forLog } from '../../helpers/debug';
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

    try {
      const entity = await this.entityService.createEntity({
        entityType,
        entityPayload: body,
        entityId: body.entityId,
        options: {
          createAndUpdateDatetime: body.createdAt,
        },
      });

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
