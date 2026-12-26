import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { ZodError } from 'zod';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import type { MutualService } from '../../services/mutual.service';
import { jsonBody } from '../json-body';

export class UpdateMutualController {
  constructor(private mutualService: MutualService) {}

  controller = createMiddleware(async (c) => {
    const { byEntityType, byEntityId, entityType, entityId } =
      c.req.param() as {
        byEntityType: Entity;
        byEntityId: string;
        entityType: Entity;
        entityId: string;
      };

    const body = await jsonBody(c);

    try {
      const mutual = await this.mutualService.updateMutual({
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        mutualPayload: body,
        options: {
          returnUpdatedValue: true,
        },
      });

      return c.json(mutual);
    } catch (err) {
      if (err instanceof ZodError) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          code: 'API_VALIDATION_ERROR',
          message: 'API validation failed',
          details: err.flatten(),
        });
      }

      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.MUTUAL_NOT_FOUND
      ) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          ...err.toJSON(),
        });
      }

      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.TRANSACTION_CONFLICT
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
