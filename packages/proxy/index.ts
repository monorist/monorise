import type { Entity } from '@monorise/base';

interface GenerateTicketOptions {
  /** The feed's entity: the connection receives changes around it. */
  entityType: Entity;
  entityId: string;
  /** The entity types the feed follows; defaults to every reachable one. */
  feedTypes?: Entity[];
  /**
   * Who the connection belongs to, such as the signed-in user: take it from
   * your session, not the request. Defaults to `entityId`.
   * `closeWebSocketConnections` closes a subscriber's connections by it.
   */
  subscriberId?: string;
  /**
   * What the connection may subscribe to beyond its feed. A ticket-scoped
   * connection may subscribe to nothing else.
   */
  grants?: {
    /** Entity types it may follow with `useEntitySocket`. */
    entityTypes?: Entity[];
    /** Relationship lists it may follow with `useMutualSocket`. */
    mutuals?: {
      byEntityType: Entity;
      byEntityId: string;
      entityType: Entity;
    }[];
    /**
     * Ephemeral channels it may join and send to. A name ending in `*` grants
     * every channel that starts with what comes before it.
     */
    channels?: string[];
  };
}

interface TicketResponse {
  ticket: string;
  wsUrl: string;
  expiresIn: number;
  /** The entity types the feed follows, as given or resolved by Core. */
  feedTypes: string[];
}

const getApiBaseUrl = (): string => {
  const url = process.env.API_BASE_URL;
  if (!url) {
    throw new Error(
      'API_BASE_URL environment variable is required for generateWebSocketTicket and closeWebSocketConnections',
    );
  }
  return url;
};

const getApiKey = (): string => {
  return process.env.MONORISE_API_KEY || process.env.API_KEY || '';
};

/**
 * One segment of a Core path. An ID from a request could otherwise change
 * which route the full key calls.
 */
const pathSegment = (name: string, value: unknown): string => {
  // A URL drops '.' and '..' segments even when they're encoded.
  if (typeof value !== 'string' || ['', '.', '..'].includes(value)) {
    throw new Error(`Invalid ${name}: ${JSON.stringify(value)}`);
  }
  return encodeURIComponent(value);
};

/**
 * Generate a WebSocket ticket for entity feed subscriptions.
 * Call this from your proxy route (e.g., Next.js API route) after validating auth.
 * A WebSocket connects only with a ticket, which is used once and expires
 * after 30 minutes.
 *
 * @example
 * ```ts
 * import { generateWebSocketTicket } from 'monorise/proxy';
 * import { Entity } from './monorise/entities';
 *
 * export async function POST(req) {
 *   const session = await getSession(req);
 *   const ticket = await generateWebSocketTicket({
 *     subscriberId: session.userId,
 *     entityType: Entity.USER,
 *     entityId: session.userId,
 *     feedTypes: [Entity.CHANNEL, Entity.MESSAGE],
 *   });
 *   return Response.json(ticket);
 * }
 * ```
 */
export const generateWebSocketTicket = async (
  options: GenerateTicketOptions,
): Promise<TicketResponse> => {
  const apiBaseUrl = getApiBaseUrl();
  const apiKey = getApiKey();

  const { entityType, entityId, feedTypes, subscriberId, grants } = options;

  const response = await fetch(
    // `/core` is monorise's own Hono basePath (packages/core/handles/app.ts),
    // not part of API_BASE_URL -- the React default endpoint spells the same
    // path as `/api/core/ws/ticket/...`.
    `${apiBaseUrl}/core/ws/ticket/${pathSegment('entityType', entityType)}/${pathSegment('entityId', entityId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey && { 'x-api-key': apiKey }),
      },
      body: JSON.stringify({
        ...(feedTypes && { feedTypes }),
        ...(subscriberId && { subscriberId }),
        ...(grants && { grants }),
      }),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Failed to generate WebSocket ticket: ${response.status} ${response.statusText}`,
    );
  }

  return response.json() as Promise<TicketResponse>;
};

/**
 * Close every WebSocket connection of a subscriber (the `subscriberId` their
 * tickets named) and retire the tickets issued to them so far. Call it from
 * your server when a user is deactivated or signs out everywhere, and stop
 * issuing them tickets.
 *
 * @returns how many connections were closed
 */
export const closeWebSocketConnections = async (options: {
  subscriberId: string;
}): Promise<{ closed: number }> => {
  const apiBaseUrl = getApiBaseUrl();
  const apiKey = getApiKey();

  const response = await fetch(
    `${apiBaseUrl}/core/ws/subscriber/${pathSegment('subscriberId', options.subscriberId)}/connections`,
    {
      method: 'DELETE',
      headers: { ...(apiKey && { 'x-api-key': apiKey }) },
    },
  );

  if (!response.ok) {
    throw new Error(
      `Failed to close WebSocket connections: ${response.status} ${response.statusText}`,
    );
  }

  return response.json() as Promise<{ closed: number }>;
};

export {
  type CheckResult,
  type ProxyCaller,
  type ProxyHandler,
  type ProxyHandlerOptions,
  createProxyHandler,
} from './proxy/handler';
export type {
  EntityAction,
  EntityOperation,
  ProxyEntityConfig,
  ProxyOperation,
  RelationshipAction,
  RelationshipOperation,
  RouteOperation,
} from './proxy/operations';
export {
  type CoreClient,
  type EntityRules,
  type ProxyRule,
  type ProxyRules,
  type RelationshipRules,
  type RouteRules,
  type RuleContext,
  type RuleResult,
  allow,
  deny,
} from './proxy/rules';
