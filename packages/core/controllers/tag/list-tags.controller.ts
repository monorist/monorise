import type { Entity } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import * as z from 'zod';
import type { TagRepository } from '../../data/Tag';
import { invalidQuery, limitParam } from '../limit-param';
import { forLog } from '../../helpers/debug';

const querySchema = z.object({
  group: z.string().optional(),
  query: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  limit: limitParam,
  lastKey: z.string().optional(),
});

export class ListTagsController {
  constructor(private tagRepository: TagRepository) {}

  controller = createMiddleware(async (c) => {
    const errorContext: Record<string, unknown> = {};
    try {
      errorContext.params = c.req.param();
      errorContext.query = c.req.query();

      const { entityType, tagName } = c.req.param() as {
        entityType: Entity;
        tagName: string;
      };

      const parsed = querySchema.safeParse(c.req.query());
      if (!parsed.success) return invalidQuery(c, parsed.error);
      const { lastKey, query, limit, start, end, group } = parsed.data;

      const results = await this.tagRepository.listTags({
        entityType,
        tagName,
        limit,
        options: {
          lastKey,
        },
        query,
        group,
        start,
        end,
      });
      return c.json({
        entities: results.items.map((item) => item.toJSON()),
        totalCount: results.totalCount,
        lastKey: results.lastKey,
      });
    } catch (error) {
      console.log(forLog({ error, errorContext }));
      throw error;
    }
  });
}
