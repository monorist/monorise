import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { queryParam } from '../helpers/query-param';
import type { DependencyContainer } from '../services/DependencyContainer';

/**
 * Answers 404 when the request names a type the API doesn't serve: either side
 * of the relationship, a hop of a chain query, or the `?asEntity=` to create.
 */
export const mutualTypeCheck = (container: DependencyContainer) =>
  createMiddleware(async (c, next) => {
    const { entityType, byEntityType } = c.req.param() as {
      entityType: Entity;
      byEntityType: Entity;
    };

    const chain = queryParam(c, 'chainEntityQuery');
    const asEntity = queryParam(c, 'asEntity');
    const types = [
      byEntityType,
      entityType,
      ...(chain ? chain.split(',') : []),
      ...(asEntity ? [asEntity] : []),
    ] as Entity[];

    if (
      !types.every((type) => container.config.AllowedEntityTypes.includes(type))
    ) {
      c.status(httpStatus.NOT_FOUND);
      return c.json({
        code: 'NOT_FOUND',
      });
    }

    await next();
  });
