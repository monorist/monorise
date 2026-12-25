import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import type { EntityRepository } from '../../data/Entity';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { queryParam } from '../../helpers/query-param';

export class GetEntityController {
  constructor(private entityRepository: EntityRepository) {}

  controller = createMiddleware(async (c) => {
    const { entityType, entityId } = c.req.param() as {
      entityType: Entity;
      entityId: string;
    };

    // `?latest=true` reads the latest write: a strongly consistent read, at
    // twice the read capacity. A plain read can lag a write by a moment.
    const latest = queryParam(c, 'latest') === 'true';

    try {
      const entity = await this.entityRepository.getEntity(
        entityType,
        entityId,
        latest ? { consistentRead: true } : undefined,
      );

      c.status(httpStatus.OK);
      return c.json(entity);
    } catch (err) {
      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
      ) {
        c.status(httpStatus.NOT_FOUND);
        return c.json({
          code: 'ENTITY_NOT_FOUND',
          message: 'Entity not found',
        });
      }

      throw err;
    }
  });
}
