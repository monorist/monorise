import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { queryParam } from '../helpers/query-param';
import type { DependencyContainer } from '../services/DependencyContainer';

/** Answers 404 when either side is a type the API doesn't serve. */
export const mutualTypeCheck = (container: DependencyContainer) =>
  createMiddleware(async (c, next) => {
    const { entityType, byEntityType } = c.req.param() as {
      entityType: Entity;
      byEntityType: Entity;
    };

    if (
      ![byEntityType, entityType].every((type) =>
        container.config.AllowedEntityTypes.includes(type),
      )
    ) {
      c.status(httpStatus.NOT_FOUND);
      return c.json({
        code: 'NOT_FOUND',
      });
    }

    await next();
  });

/**
 * The same for the types a query parameter names: the hops of a
 * `chainEntityQuery`, or the `asEntity` to create. Goes only on the routes that
 * read the parameter.
 */
export const queryTypeCheck = (
  container: DependencyContainer,
  parameter: 'chainEntityQuery' | 'asEntity',
) =>
  createMiddleware(async (c, next) => {
    const types = (queryParam(c, parameter) || undefined)?.split(',') ?? [];
    if (
      !types.every((type) =>
        container.config.AllowedEntityTypes.includes(type as unknown as Entity),
      )
    ) {
      c.status(httpStatus.NOT_FOUND);
      return c.json({ code: 'NOT_FOUND' });
    }
    await next();
  });
