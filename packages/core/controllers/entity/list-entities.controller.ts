import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import type { EntityRepository } from '../../data/Entity';
import type { SearchRepository } from '../../data/Search';
import { invalidQuery, limitParam } from '../limit-param';
import { forLog } from '../../helpers/debug';

const querySchema = z.object({
  limit: limitParam,
  lastKey: z.string().optional(),
  query: z.string().trim().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
});

export class ListEntitiesController {
  constructor(
    private entityRepository: EntityRepository,
    private searchRepository: SearchRepository,
  ) {}

  controller = createMiddleware(async (c) => {
    const errorContext: { [key: string]: any } = {};
    try {
      const params = c.req.param();
      const queries = c.req.query();
      errorContext.params = params;
      errorContext.query = queries;

      const { entityType } = params as {
        entityType: Entity;
      };

      const parsed = querySchema.safeParse(queries);
      if (!parsed.success) return invalidQuery(c, parsed.error);
      const { lastKey, query, limit, start, end } = parsed.data;
      if (query) {
        // `search` looks matches up by word; `searchableFields` scans.
        const results = this.searchRepository.searchConfig(entityType)
          ? await this.searchRepository.searchEntities(entityType, query)
          : await this.entityRepository.queryEntities(entityType, query);

        return c.json({
          data: results.items.map((item) => item.toJSON()),
          totalCount: results.totalCount,
          filteredCount: results.filteredCount,
          lastKey: undefined as string | undefined,
        });
      }

      const results = await this.entityRepository.listEntities({
        entityType,
        limit,
        options: {
          lastKey,
        },
        ...(start && end ? { between: { start, end } } : {}),
      });
      return c.json({
        data: results.items.map((item) => item.toJSON()),
        totalCount: results.totalCount,
        filteredCount: undefined as number | undefined,
        lastKey: results.lastKey,
      });
    } catch (error) {
      console.log(forLog({ error, errorContext }));
      throw error;
    }
  });
}
