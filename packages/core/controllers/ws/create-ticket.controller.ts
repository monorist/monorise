import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { ulid } from 'ulid';
import { z } from 'zod';
import { policyLookup } from '../../helpers/connection-policy';
import type { DependencyContainer } from '../../services/DependencyContainer';
import { TICKET_TTL_SECONDS } from '../../services/websocket.service';

const ticketBodySchema = z.object({
  /** The entity types this feed follows; defaults to every reachable one. */
  feedTypes: z.array(z.string()).optional(),
  /**
   * Who the connection belongs to, such as the signed-in user. Defaults to
   * the feed entity's ID. Closing a subscriber's connections goes by it.
   */
  subscriberId: z.string().min(1).optional(),
  /** The API key policy that masks what the connection receives. */
  policy: z.string().min(1).optional(),
  /** Subscriptions the connection may make beyond its feed. */
  grants: z
    .object({
      entityTypes: z.array(z.string()).optional(),
      mutuals: z
        .array(
          z.object({
            byEntityType: z.string(),
            byEntityId: z.string().min(1),
            entityType: z.string(),
          }),
        )
        .optional(),
      channels: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});

export class CreateTicketController {
  constructor(private container: DependencyContainer) {}

  controller = createMiddleware(async (c): Promise<Response> => {
    const { entityType, entityId } = c.req.param() as {
      entityType: string;
      entityId: string;
    };

    let body: unknown = {};
    try {
      body = await c.req.json();
    } catch {
      // No body or invalid JSON — use the defaults
    }
    const parsed = ticketBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      c.status(httpStatus.BAD_REQUEST);
      return c.json({
        code: 'API_VALIDATION_ERROR',
        message: 'API validation failed',
        details: parsed.error.flatten(),
      });
    }
    const { subscriberId, grants, policy } = parsed.data;
    const access = policy
      ? policyLookup(this.container.config)(policy)
      : undefined;
    if (policy && !access) {
      c.status(httpStatus.BAD_REQUEST);
      return c.json({
        code: 'API_VALIDATION_ERROR',
        message: `Unknown or invalid API key policy: ${policy}`,
      });
    }
    let feedTypes = parsed.data.feedTypes;

    // A grant names entity types this project has, or it could never match.
    const known = this.container.config.EntityConfig as Record<string, unknown>;
    const unknownType = [
      ...(grants?.entityTypes ?? []),
      ...(grants?.mutuals ?? []).flatMap((m) => [m.byEntityType, m.entityType]),
    ].find((type) => !(type in known));
    if (unknownType) {
      c.status(httpStatus.BAD_REQUEST);
      return c.json({
        code: 'API_VALIDATION_ERROR',
        message: `Unknown entity type in grants: ${unknownType}`,
      });
    }

    // If no feedTypes specified, resolve all reachable entity types from config
    // Traverses the mutual graph transitively: user → channel → message
    //
    // The walk is UNDIRECTED. `mutualFields` is not guaranteed symmetric -- a
    // config may declare the edge on only one side -- and following it forward
    // only would miss exactly the case that makes this whole resolution
    // necessary: a type whose edge is declared on the far side is still a type
    // whose changes fan out to this subject, and omitting it produces a socket
    // that connects and then delivers silence for that type.
    if (!feedTypes || feedTypes.length === 0) {
      const allConfigs = this.container.config.EntityConfig;

      // Adjacency in both directions, built once from the whole config.
      const adjacency = new Map<string, Set<string>>();
      const link = (from: string, to: string) => {
        if (!adjacency.has(from)) adjacency.set(from, new Set());
        adjacency.get(from)?.add(to);
      };

      for (const [type, config] of Object.entries(allConfigs) as [
        string,
        { mutual?: { mutualFields?: Record<string, { entityType: string }> } },
      ][]) {
        const fields = config?.mutual?.mutualFields;
        if (!fields) continue;
        for (const field of Object.values(fields)) {
          link(type, field.entityType);
          link(field.entityType, type);
        }
      }

      const visited = new Set<string>();
      const queue: string[] = [entityType];

      while (queue.length > 0) {
        const current = queue.shift();
        if (!current) continue;
        if (visited.has(current)) continue;
        visited.add(current);

        for (const neighbour of adjacency.get(current) ?? []) {
          // Under a policy, only along relationships it can read.
          if (access && !access.mutual(current, neighbour)?.read) continue;
          if (!visited.has(neighbour)) queue.push(neighbour);
        }
      }

      // Remove the root entity itself — feedTypes is about related types
      visited.delete(entityType);
      feedTypes = Array.from(visited);
    } else if (access) {
      feedTypes = feedTypes.filter((type) => access.entity(type).visible);
    }

    const ticket = ulid();
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + TICKET_TTL_SECONDS;

    await this.container.websocketRepository.createTicket(
      ticket,
      entityType,
      entityId,
      feedTypes,
      expiresAt,
      { subscriberId, grants, policy },
    );

    const wsEndpoint = process.env.WEBSOCKET_URL || '';

    return c.json({
      ticket,
      wsUrl: wsEndpoint,
      expiresIn: TICKET_TTL_SECONDS,
      // What the feed follows, as given or resolved, so a client can tell
      // which lists the feed updates and refill them on connect.
      feedTypes,
      // So the caller can tell that the policy was applied: a Core that
      // doesn't know the option ignores it.
      ...(policy && { policy }),
    });
  });
}
