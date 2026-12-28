import type { Entity as EntityType } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { flattenZodError, isZodError } from '../../errors/zod-error';
import { queryParam } from '../../helpers/query-param';
import type { MutualService } from '../../services/mutual.service';
import { writeAccessOf } from '../../helpers/write-access';
import { jsonBody } from '../json-body';

export class CreateMutualController {
  constructor(private mutualService: MutualService) {}

  controller = createMiddleware(async (c) => {
    const { byEntityType, byEntityId, entityType, entityId } =
      c.req.param() as {
        byEntityType: EntityType;
        byEntityId: string;
        entityType: EntityType;
        entityId: string;
      };

    const asEntity = queryParam(c, 'asEntity');
    const body = await jsonBody(c);

    try {
      const { mutual } = await this.mutualService.createMutual({
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        mutualPayload: body,
        access: writeAccessOf(c),
        options: {
          asEntity: asEntity as unknown as EntityType,
        },
      });

      return c.json(mutual);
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
        err.code === StandardErrorCode.MUTUAL_EXISTS
      ) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          ...err.toJSON(),
        });
      }

      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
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
