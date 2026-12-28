import {
  type ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import type { AttributeValue as ItemAttributeValue } from '@aws-sdk/client-dynamodb';
import type {
  AttributeValue,
  APIGatewayProxyResultV2,
  APIGatewayProxyWebsocketEventV2,
  DynamoDBBatchItemFailure,
  DynamoDBBatchResponse,
  DynamoDBStreamEvent,
  DynamoDBStreamHandler,
} from 'aws-lambda';
import { ulid } from 'ulid';
import { Entity } from '../data/Entity';
import { Mutual } from '../data/Mutual';
import {
  type ConnectionRecord,
  SUBSCRIBER_PREFIX,
  type SubscriptionRecord,
  type WebSocketRepository,
} from '../data/WebSocket';
import {
  type PolicyLookup,
  maskChange,
  policyLookup,
} from '../helpers/connection-policy';
import type { EntityConfigs } from '../helpers/entity-config';
import { withDefaults, withLinkDefaults } from '../helpers/stored-defaults';
import { getManagementApi } from '../helpers/management-api';
import { isRetryableError } from '../helpers/retryable-error';
import type { DependencyContainer } from '../services/DependencyContainer';

// $connect event includes query params and headers, but the base WebSocket type doesn't model them
type WebSocketConnectEvent = APIGatewayProxyWebsocketEventV2 & {
  queryStringParameters?: Record<string, string | undefined>;
  headers?: Record<string, string | undefined>;
};

/**
 * A changed record as the HTTP API returns it: an entity's or a
 * relationship's public fields, without the item's keys, index attributes or
 * a relationship's copy of the other side's data.
 */
export const publicData = (
  image: Record<string, AttributeValue>,
  isMutual: boolean,
  configs?: EntityConfigs,
) => {
  // A stream image is a table item; the two packages type it apart.
  const item = image as unknown as Record<string, ItemAttributeValue>;
  return (
    isMutual
      ? withLinkDefaults(configs, Mutual.fromItem(item))
      : withDefaults(configs, Entity.fromItem(item))
  ).toJSON();
};

const CONN_PREFIX = 'CONN#';
// Subscription keys
const SUB_ENTITY_TYPE = 'SUB#ENTITY#'; // SUB#ENTITY#{entityType}
const SUB_MUTUAL_TYPE = 'SUB#MUTUAL#'; // SUB#MUTUAL#{byEntityType}#{byEntityId}#{entityType}
const SUB_EPHEMERAL = 'SUB#EPHEMERAL#'; // SUB#EPHEMERAL#{channel}
const SUB_FEED = 'SUB#FEED#'; // SUB#FEED#{entityType}#{entityId}

/**
 * API Gateway closes a WebSocket connection after 2 hours, so a feed note
 * renewed at connect covers every connection that could still be open.
 */
const FEED_NOTE_TTL_SECONDS = 2 * 60 * 60 + 5 * 60;

/**
 * `?token=` connects with an identity nobody checks, so it's refused unless
 * the deployment opts in (`webSocket.allowUnverifiedTokens` on MonoriseCore).
 */
const allowsUnverifiedTokens = () =>
  process.env.WEBSOCKET_ALLOW_UNVERIFIED_TOKENS === 'true';

/**
 * The entity types MonoriseCore broadcasts (`webSocket.entityTypes`), or
 * undefined for every configured type. The event source is filtered to these
 * already; this check keeps a broadcast to them when it isn't.
 */
const broadcastEntityTypes = (): Set<string> | undefined => {
  const listed = process.env.WEBSOCKET_ENTITY_TYPES;
  if (!listed) return undefined;
  return new Set(
    listed
      .split(',')
      .map((type) => type.trim())
      .filter(Boolean),
  );
};

interface ClientMessage {
  action: 'subscribe' | 'unsubscribe' | 'ephemeral' | 'ping';
  id: string;
  payload: {
    entityType?: string;
    byEntityType?: string;
    byEntityId?: string;
    mutualEntityType?: string;
    channel?: string;
    data?: unknown;
  };
}

interface ServerMessage {
  type:
    | 'entity.created'
    | 'entity.updated'
    | 'entity.deleted'
    | 'mutual.created'
    | 'mutual.updated'
    | 'mutual.deleted'
    | 'ephemeral'
    | 'ack'
    | 'error'
    | 'pong';
  id: string;
  payload: unknown;
}

const getWsEndpoint = () => process.env.WEBSOCKET_MANAGEMENT_ENDPOINT || '';

/**
 * API Gateway opens a connection only once its $connect handler returns. A
 * broadcast that picks it in between gets 410, as for a connection that's
 * gone, and deleting its rows then would leave it open with no feed: it
 * would get ephemerals, but never another record. So a 410 within this long
 * of the subscription being written doesn't delete it. A connection that
 * really never opened has its subscription removed by a later 410, and its
 * other rows by their TTL.
 */
const GONE_GRACE_MS = 30_000;

/** Whether a post failed because its connection is gone (410). */
const isGone = (error: unknown) =>
  (error as { name?: string })?.name === 'GoneException' ||
  (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
    ?.httpStatusCode === 410;

/** Whether `subscription` is new enough that its connection may still be opening. */
const mayBeOpening = (subscription: SubscriptionRecord) => {
  const at =
    typeof subscription.subscribedAt === 'string'
      ? Date.parse(subscription.subscribedAt)
      : Number.NaN;
  return Number.isFinite(at) && Date.now() - at < GONE_GRACE_MS;
};

/**
 * $connect handler
 *
 * Connects with a valid, unexpired, one-time ticket (`?ticket=`, issued by
 * `POST /ws/ticket/:entityType/:entityId`). The connection belongs to the
 * ticket's subscriber, follows its feed, and may subscribe only to what the
 * ticket grants.
 *
 * `?token=` (or an Authorization header) is taken as the subscriber's ID with
 * no check, so it's refused unless `WEBSOCKET_ALLOW_UNVERIFIED_TOKENS` is on.
 */
export const connect =
  (container: DependencyContainer) =>
  async (event: WebSocketConnectEvent): Promise<APIGatewayProxyResultV2> => {
    const connectionId = event.requestContext.connectionId;
    if (!connectionId) {
      return { statusCode: 400, body: 'Missing connection ID' };
    }

    const expiresAt = Math.floor(Date.now() / 1000) + 2 * 60 * 60;

    const ticket = event.queryStringParameters?.ticket;
    const token =
      event.queryStringParameters?.token ||
      event.headers?.authorization ||
      event.headers?.Authorization;

    if (!ticket && !(token && allowsUnverifiedTokens())) {
      return { statusCode: 401, body: 'Unauthorized: a ticket is required' };
    }

    const wsRepo = container.websocketRepository;

    try {
      let record: Omit<ConnectionRecord, 'connectionId'>;
      let feedTypes: string[] | undefined;
      let issuedAt: number | undefined;

      if (ticket) {
        const ticketData = await wsRepo.consumeTicket(ticket);
        if (!ticketData) {
          return { statusCode: 401, body: 'Invalid or expired ticket' };
        }
        issuedAt = ticketData.issuedAt;
        record = {
          subscriberId: ticketData.subscriberId,
          entityType: ticketData.entityType,
          entityId: ticketData.entityId,
          // Removing the connection finds its feed follower rows by these.
          feedTypes: ticketData.feedTypes,
          ...(ticketData.grants && { grants: ticketData.grants }),
          ...(ticketData.policy && { policy: ticketData.policy }),
        };
        feedTypes = ticketData.feedTypes;
      } else {
        // Opted in: the token is taken as the subscriber's ID, unchecked.
        record = {
          subscriberId: token as string,
          entityId: token as string,
          unverified: true,
        };
      }

      await wsRepo.createConnection(
        connectionId,
        { ...record, connectedAt: new Date().toISOString() },
        expiresAt,
      );

      // Lets the subscriber's connections be found, and closed, together.
      await wsRepo.createSubscription(
        `${SUBSCRIBER_PREFIX}${record.subscriberId}`,
        connectionId,
        {
          subscriptionType: 'subscriber',
          subscriberId: record.subscriberId,
          subscribedAt: new Date().toISOString(),
        },
      );

      const { entityType, entityId } = record;
      if (entityType && entityId && feedTypes) {
        // The note says a feed of this type may follow each type; a follower
        // row says this connection's does. All are written before the
        // connection opens. The follower rows go last, as removal deletes
        // them first, so a close racing this connect can't leave the feed
        // row without them (see `removeConnection`). They outlive the
        // connection, as the note does, so no clock skew hides a live one.
        const noteExpiresAt =
          Math.floor(Date.now() / 1000) + FEED_NOTE_TTL_SECONDS;
        await Promise.all([
          wsRepo.noteFeedTypes(entityType, feedTypes, noteExpiresAt),
          wsRepo.createSubscription(
            `${SUB_FEED}${entityType}#${entityId}`,
            connectionId,
            {
              subscriptionType: 'feed',
              entityType,
              entityId,
              feedTypes,
              ...(record.policy && { policy: record.policy }),
              subscribedAt: new Date().toISOString(),
              expiresAt,
            },
          ),
        ]);
        await wsRepo.addFeedFollowers(
          connectionId,
          entityType,
          feedTypes,
          noteExpiresAt,
        );
      }

      // Closing a subscriber's connections also retires the tickets issued to
      // them before it. Checked once every row of this connection is written:
      // a close notes the time, then reads those rows, so either this check
      // sees the close, or the close sees every row and removes them.
      if (ticket) {
        const closedAt = await wsRepo.getSubscriberClosedAt(
          record.subscriberId as string,
        );
        if (
          closedAt !== undefined &&
          (issuedAt === undefined || issuedAt <= closedAt)
        ) {
          // By key: a close may have removed the connection record already,
          // and these are the only rows a connect writes.
          await Promise.all([
            wsRepo.deleteConnection(connectionId),
            wsRepo.deleteSubscription(
              `${SUBSCRIBER_PREFIX}${record.subscriberId}`,
              connectionId,
            ),
            ...(entityType && entityId
              ? [
                  wsRepo.deleteSubscription(
                    `${SUB_FEED}${entityType}#${entityId}`,
                    connectionId,
                  ),
                  wsRepo.removeFeedFollowers(
                    connectionId,
                    entityType,
                    feedTypes ?? [],
                  ),
                ]
              : []),
          ]);
          return { statusCode: 401, body: 'Invalid or expired ticket' };
        }
      }

      return { statusCode: 200, body: 'Connected' };
    } catch (error) {
      console.error('Error in $connect:', error);
      return { statusCode: 500, body: 'Failed to connect' };
    }
  };

/**
 * $disconnect handler
 * Cleans up connection record and all associated subscription records.
 */
export const disconnect =
  (container: DependencyContainer) =>
  async (
    event: APIGatewayProxyWebsocketEventV2,
  ): Promise<APIGatewayProxyResultV2> => {
    const connectionId = event.requestContext.connectionId;
    if (!connectionId) {
      return { statusCode: 400, body: 'Missing connection ID' };
    }

    const wsRepo = container.websocketRepository;

    try {
      // Every subscription record (found through the R1 GSI), then the
      // connection record.
      await wsRepo.removeConnection(connectionId);

      return { statusCode: 200, body: 'Disconnected' };
    } catch (error) {
      console.error('Error cleaning up connection:', error);
      return { statusCode: 500, body: 'Failed to disconnect' };
    }
  };

/**
 * $default handler - route messages
 */
export const $default =
  (container: DependencyContainer) =>
  async (
    event: APIGatewayProxyWebsocketEventV2,
  ): Promise<APIGatewayProxyResultV2> => {
    const connectionId = event.requestContext.connectionId;
    if (!connectionId || !event.body) {
      return { statusCode: 400, body: 'Invalid message' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(event.body);
    } catch {
      return { statusCode: 400, body: 'Invalid JSON' };
    }
    // Valid JSON that isn't an object (null, a string, an array) is no
    // message, and has no `id` for a reply.
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { statusCode: 400, body: 'Invalid message' };
    }
    const message = parsed as ClientMessage;

    const wsRepo = container.websocketRepository;
    const wsEndpoint = getWsEndpoint();
    const managementApi = getManagementApi(wsEndpoint);

    // A sender may disconnect before it's answered. Its reply then gets a
    // 410, which isn't this message's failure: the message is handled, and
    // $disconnect removes the connection's rows.
    const reply = async (data: ServerMessage) => {
      try {
        await managementApi.send(
          new PostToConnectionCommand({
            ConnectionId: connectionId,
            Data: JSON.stringify(data),
          }),
        );
      } catch (error) {
        if (!isGone(error)) throw error;
      }
    };

    // Best effort: the refusal stands whether or not it arrives.
    const refuse = async (reason: string) => {
      await reply({
        type: 'error',
        id: message.id,
        payload: { code: 'NOT_ALLOWED', message: reason },
      }).catch(() => {});
      return { statusCode: 403, body: reason };
    };

    try {
      switch (message.action) {
        case 'subscribe': {
          const {
            entityType,
            byEntityType,
            byEntityId,
            mutualEntityType,
            channel,
          } = message.payload ?? {};

          const connection = await wsRepo.getConnection(connectionId);
          if (!mayFollow(connection, message.payload ?? {})) {
            return refuse('This connection may not subscribe to that');
          }
          const policy = connection?.policy && { policy: connection.policy };

          // Entity type subscription
          if (entityType && !byEntityType) {
            await wsRepo.createSubscription(
              `${SUB_ENTITY_TYPE}${entityType}`,
              connectionId,
              {
                subscriptionType: 'entity-type',
                entityType,
                ...policy,
                subscribedAt: new Date().toISOString(),
              },
            );
          }
          // Mutual type subscription
          else if (byEntityType && byEntityId && mutualEntityType) {
            await wsRepo.createSubscription(
              `${SUB_MUTUAL_TYPE}${byEntityType}#${byEntityId}#${mutualEntityType}`,
              connectionId,
              {
                subscriptionType: 'mutual-type',
                byEntityType,
                byEntityId,
                entityType: mutualEntityType,
                ...policy,
                subscribedAt: new Date().toISOString(),
              },
            );
          }
          // Ephemeral channel subscription
          else if (channel) {
            await wsRepo.createSubscription(
              `${SUB_EPHEMERAL}${channel}`,
              connectionId,
              {
                subscriptionType: 'ephemeral',
                channel,
                subscribedAt: new Date().toISOString(),
              },
            );
          } else {
            return { statusCode: 400, body: 'Invalid subscription parameters' };
          }

          await reply({
            type: 'ack',
            id: message.id,
            payload: { action: 'subscribe', success: true },
          });

          return { statusCode: 200, body: 'Subscribed' };
        }

        case 'unsubscribe': {
          const {
            entityType,
            byEntityType,
            byEntityId,
            mutualEntityType,
            channel,
          } = message.payload ?? {};

          if (entityType && !byEntityType) {
            await wsRepo.deleteSubscription(
              `${SUB_ENTITY_TYPE}${entityType}`,
              connectionId,
            );
          } else if (byEntityType && byEntityId && mutualEntityType) {
            await wsRepo.deleteSubscription(
              `${SUB_MUTUAL_TYPE}${byEntityType}#${byEntityId}#${mutualEntityType}`,
              connectionId,
            );
          } else if (channel) {
            await wsRepo.deleteSubscription(
              `${SUB_EPHEMERAL}${channel}`,
              connectionId,
            );
          }

          await reply({
            type: 'ack',
            id: message.id,
            payload: { action: 'unsubscribe', success: true },
          });

          return { statusCode: 200, body: 'Unsubscribed' };
        }

        case 'ping': {
          await reply({
            type: 'pong',
            id: message.id,
            payload: { timestamp: Date.now() },
          });

          return { statusCode: 200, body: 'Pong' };
        }

        case 'ephemeral': {
          const { channel, data } = message.payload ?? {};
          if (!channel) {
            return { statusCode: 400, body: 'Missing channel' };
          }

          const conn = await wsRepo.getConnection(connectionId);
          if (!mayFollow(conn, { channel })) {
            return refuse('This connection may not send to that channel');
          }
          // The subscriber, which a ticket that names none sets to its feed
          // entity, as `senderId` was before.
          const senderId = conn?.subscriberId ?? conn?.entityId;

          // Broadcast to all subscribers of this channel
          const subKey = `${SUB_EPHEMERAL}${channel}`;
          const ephemeralMessage: ServerMessage = {
            type: 'ephemeral',
            id: ulid(),
            payload: { channel, data, senderId },
          };

          await broadcastToSubscribers(
            managementApi,
            wsRepo,
            subKey,
            ephemeralMessage,
            connectionId, // Exclude sender
          );

          return { statusCode: 200, body: 'Broadcasted' };
        }

        default:
          return { statusCode: 400, body: 'Unknown action' };
      }
    } catch (error) {
      console.error('Error handling message:', error);

      await reply({
        type: 'error',
        id: message.id,
        payload: { message: 'Internal server error' },
      }).catch(() => {});

      return { statusCode: 500, body: 'Internal server error' };
    }
  };

const channelGranted = (granted: string[] | undefined, channel: string) =>
  (granted ?? []).some((name) =>
    name.endsWith('*')
      ? channel.startsWith(name.slice(0, -1))
      : name === channel,
  );

/**
 * Whether a connection may subscribe to (or, for a channel, send to) what a
 * message asks for. A ticket-scoped connection gets its feed, plus only what
 * its ticket grants. An unverified token connection, which only an opt-in
 * allows, may follow anything, as before tickets were required.
 */
export function mayFollow(
  connection: ConnectionRecord | undefined,
  request: ClientMessage['payload'],
): boolean {
  if (!connection) return false;
  if (connection.unverified) return allowsUnverifiedTokens();

  const { entityType, byEntityType, byEntityId, mutualEntityType, channel } =
    request;
  const grants = connection.grants ?? {};

  if (entityType && !byEntityType) {
    return (grants.entityTypes ?? []).includes(entityType);
  }
  if (byEntityType && byEntityId && mutualEntityType) {
    return (grants.mutuals ?? []).some(
      (mutual) =>
        mutual.byEntityType === byEntityType &&
        mutual.byEntityId === byEntityId &&
        mutual.entityType === mutualEntityType,
    );
  }
  if (channel) return channelGranted(grants.channels, channel);
  return false;
}

type StreamImage = Record<string, AttributeValue> | undefined;

// A relationship record with an `expiresAt` is gone to every read (lists and
// getMutual filter it out): deleting a relationship sets it, and TTL removes
// the row later. A NULL `expiresAt` is no expiry.
const isExpiring = (image: StreamImage) =>
  !!image?.expiresAt && image.expiresAt.NULL !== true;

/**
 * The event a relationship record's change is broadcast as. A change that
 * leaves it expiring is a delete, so a deleted link doesn't reach clients as
 * an update carrying its data; the TTL removal is a delete again, which
 * clients take as a no-op. A link revived from a delete is created.
 */
export function mutualEventType(
  eventName: string | undefined,
  newImage: StreamImage,
  oldImage: StreamImage,
): 'mutual.created' | 'mutual.updated' | 'mutual.deleted' {
  if (eventName === 'REMOVE' || isExpiring(newImage)) return 'mutual.deleted';
  if (eventName === 'INSERT' || isExpiring(oldImage)) return 'mutual.created';
  return 'mutual.updated';
}

/**
 * The broadcast function's DynamoDB client: 6 attempts, not the SDK's 3,
 * with the SDK's exponential backoff, so a brief DynamoDB error doesn't fail
 * a record. Only that function uses it: the API and the WebSocket routes
 * answer someone waiting, so they keep the default.
 */
export const BROADCAST_DYNAMODB_RETRIES = {
  maxAttempts: 6,
  retryMode: 'standard',
} as const;

/**
 * Broadcast handler - triggered by DynamoDB Streams
 *
 * A record that fails because AWS or the network does (see
 * `isRetryableError`) is reported in `batchItemFailures`, so Lambda runs it
 * again. Delivery is at least once: a connection can get a change again.
 */
export const broadcast =
  (container: DependencyContainer) =>
  async (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => {
    const wsRepo = container.websocketRepository;
    const wsEndpoint = getWsEndpoint();
    const managementApi = getManagementApi(wsEndpoint);
    const broadcastTypes = broadcastEntityTypes();
    const policies = policyLookup(container.config);
    // Feed notes, and the follower rows that confirm them, read once per
    // changed type for the batch.
    const feedEntityTypes = new Map<string, Promise<string[]>>();
    const batchItemFailures: DynamoDBBatchItemFailure[] = [];

    for (const record of event.Records) {
      const isInsert = record.eventName === 'INSERT';
      const isModify = record.eventName === 'MODIFY';
      const isRemove = record.eventName === 'REMOVE';

      if (!isInsert && !isModify && !isRemove) continue;

      const newImage = record.dynamodb?.NewImage;
      const oldImage = record.dynamodb?.OldImage;
      const image = newImage || oldImage;
      if (!image) continue;

      const pk = image.PK?.S || '';
      const sk = image.SK?.S || '';

      // Only process entity/mutual records (format: entityType#entityId).
      //
      // ALLOWLIST, not a denylist. A configured entity type is the exact
      // definition of "broadcastable", needs no maintenance as record types
      // are added, and fails closed rather than open. The two alternatives
      // both leak: testing `firstPart === firstPart.toUpperCase()` treats a
      // consumer's all-caps entity type (nothing forbids `ORDER = 'ORDER'`)
      // as internal and silently disables every broadcast for it, while an
      // explicit prefix list has to be updated in lockstep with core's own
      // record types and says nothing when it isn't -- a missing `EMAIL#`
      // makes PK `EMAIL#{email}` / SK `{entityType}#{entityId}` parse as a
      // mutual, whose SK resolves to a REAL entity, delivering that user's
      // own email row to their live feed as a `mutual.updated`.
      const pkParts = pk.split('#');
      if (pkParts.length < 2) continue;

      const entityType = pkParts[0];
      const entityId = pkParts[1];

      if (!(entityType in container.config.EntityConfig)) continue;
      const isMutual = !sk.startsWith('#METADATA#') && sk.includes('#');

      // Only the entity types this deployment broadcasts: both sides of a
      // relationship, since its record carries the other entity's data.
      if (
        broadcastTypes &&
        (!broadcastTypes.has(entityType) ||
          (isMutual && !broadcastTypes.has(sk.split('#')[0])))
      ) {
        continue;
      }

      try {
        // A relationship's event, and the data it carries: none for a delete.
        const mutualType = isMutual
          ? mutualEventType(record.eventName, newImage, oldImage)
          : undefined;
        const mutualData =
          mutualType && mutualType !== 'mutual.deleted'
            ? publicData(image, isMutual, container.config.EntityConfig)
            : undefined;

        if (isMutual) {
          // Mutual type broadcast
          const skParts = sk.split('#');
          const mutualEntityType = skParts[0];
          const byEntityId = entityId; // The PK contains the byEntityId for mutuals

          const subKey = `${SUB_MUTUAL_TYPE}${entityType}#${byEntityId}#${mutualEntityType}`;
          const subscribers = await wsRepo.querySubscriptionsByKey(subKey);

          if (subscribers.length) {
            const message: ServerMessage = {
              type: mutualType as ServerMessage['type'],
              id: ulid(),
              payload: {
                byEntityType: entityType,
                byEntityId,
                mutualEntityType,
                entityId: skParts[1],
                data: mutualData,
              },
            };

            await broadcastToSubscribers(
              managementApi,
              wsRepo,
              subKey,
              message,
              undefined,
              subscribers,
              policies,
            );
          }
        } else {
          // Entity type broadcast
          const subKey = `${SUB_ENTITY_TYPE}${entityType}`;
          // Following a whole type tells which records it has, as listing does.
          const subscribers = (
            await wsRepo.querySubscriptionsByKey(subKey)
          ).filter(
            ({ policy }) =>
              !policy || policies(policy)?.entity(entityType).list,
          );

          if (subscribers.length) {
            let eventType: ServerMessage['type'];
            if (isInsert) eventType = 'entity.created';
            else if (isModify) eventType = 'entity.updated';
            else eventType = 'entity.deleted';

            const message: ServerMessage = {
              type: eventType,
              id: ulid(),
              payload: {
                entityType,
                entityId,
                data: isRemove
                  ? undefined
                  : publicData(image, isMutual, container.config.EntityConfig),
              },
            };

            await broadcastToSubscribers(
              managementApi,
              wsRepo,
              subKey,
              message,
              undefined,
              subscribers,
              policies,
            );
          }
        }
        // Feed broadcast: resolve feed subscribers connected to this entity
        await broadcastToFeedSubscribers(
          managementApi,
          wsRepo,
          entityType,
          entityId,
          isMutual ? sk.split('#')[0] : entityType, // the changed entity type
          isMutual
            ? {
                type: mutualType as ServerMessage['type'],
                id: ulid(),
                payload: {
                  byEntityType: entityType,
                  byEntityId: entityId,
                  mutualEntityType: sk.split('#')[0],
                  entityId: sk.split('#')[1],
                  data: mutualData,
                },
              }
            : {
                type: (isInsert
                  ? 'entity.created'
                  : isModify
                    ? 'entity.updated'
                    : 'entity.deleted') as ServerMessage['type'],
                id: ulid(),
                payload: {
                  entityType,
                  entityId,
                  data: isRemove
                    ? undefined
                    : publicData(
                        image,
                        isMutual,
                        container.config.EntityConfig,
                      ),
                },
              },
          feedEntityTypes,
          policies,
        );
      } catch (error) {
        if (!isRetryableError(error)) {
          // It would fail the same way every time, so it's skipped.
          console.error('Error broadcasting:', error);
          continue;
        }
        console.error('Error broadcasting, to be retried:', error);
        // Lambda retries from the earliest failure, so the records after it
        // run again, in order: a connection may get them twice. They still
        // run now, as in the replicator: if this one keeps failing until its
        // retries run out, Lambda can give up on them along with it.
        batchItemFailures.push({
          itemIdentifier: record.dynamodb?.SequenceNumber || '',
        });
      }
    }

    return { batchItemFailures };
  };

/**
 * The text of a message for each subscriber: masked by the policy its ticket
 * named, or undefined when that policy lets it see none of it.
 */
const messageForSubscriber = (
  message: ServerMessage,
  policies: PolicyLookup = () => undefined,
) => {
  const byPolicy = new Map<string | undefined, string | undefined>();
  return ({ policy }: SubscriptionRecord): string | undefined => {
    if (!byPolicy.has(policy)) {
      const seen = policy ? maskChange(message, policies(policy)) : message;
      byPolicy.set(policy, seen && JSON.stringify(seen));
    }
    return byPolicy.get(policy);
  };
};

async function broadcastToSubscribers(
  managementApi: ApiGatewayManagementApiClient,
  wsRepo: WebSocketRepository,
  subKey: string,
  message: ServerMessage,
  excludeConnectionId?: string,
  // The broadcast has read them already; reading again costs a second query.
  alreadyRead?: SubscriptionRecord[],
  policies?: PolicyLookup,
): Promise<void> {
  const subscribers =
    alreadyRead ?? (await wsRepo.querySubscriptionsByKey(subKey));

  if (!subscribers.length) return;

  const dataFor = messageForSubscriber(message, policies);

  const sends = subscribers
    .filter((subscriber) => {
      const id = subscriber.connectionId;
      return !excludeConnectionId || id !== excludeConnectionId;
    })
    .map(async (subscriber) => {
      const messageData = dataFor(subscriber);
      if (!messageData) return;
      try {
        await managementApi.send(
          new PostToConnectionCommand({
            ConnectionId: subscriber.connectionId,
            Data: messageData,
          }),
        );
      } catch (error: unknown) {
        if (isGone(error) && !mayBeOpening(subscriber)) {
          await wsRepo
            .deleteSubscription(subKey, subscriber.connectionId)
            .catch((e) =>
              console.warn('Failed to clean up stale subscription:', e),
            );
        }
      }
    });

  await Promise.allSettled(sends);
}

/**
 * Resolve feed subscribers affected by a change to byEntityType:byEntityId.
 *
 * A feed follows its entity (say a workspace) and the entity types its ticket
 * lists (say channel and message). A change reaches it when it's a change to
 * the feed entity itself, or to an entity the feed entity has a relationship
 * with, and its type is one the feed follows.
 *
 * Feed notes say which feed entity types may have live feeds that follow
 * the changed type, and follower rows confirm that a live connection's feed
 * does (see `queryFeedEntityTypes`). With none, nothing is read. Otherwise
 * only the changed entity's relationships with those types are read, so an
 * entity with thousands of relationships of other types (a channel's
 * messages) costs one small query, not a query per relationship.
 *
 * `feedEntityTypes` caches those types, confirmed, across a batch.
 */
export async function broadcastToFeedSubscribers(
  managementApi: ApiGatewayManagementApiClient,
  wsRepo: WebSocketRepository,
  byEntityType: string,
  byEntityId: string,
  changedEntityType: string,
  message: ServerMessage,
  feedEntityTypes: Map<string, Promise<string[]>> = new Map(),
  policies?: PolicyLookup,
): Promise<void> {
  let noted = feedEntityTypes.get(changedEntityType);
  if (!noted) {
    const reading = wsRepo.queryFeedEntityTypes(changedEntityType);
    noted = reading;
    feedEntityTypes.set(changedEntityType, reading);
    // A read that fails is read again by the next record, not failed with it.
    reading.catch(() => {
      if (feedEntityTypes.get(changedEntityType) === reading) {
        feedEntityTypes.delete(changedEntityType);
      }
    });
  }
  const feedTypes = await noted;
  if (!feedTypes.length) return;

  // Step 1: the feed entities this change could reach. The changed entity is
  // always a candidate for its own feed, relationships or not.
  const candidates = new Set<string>();
  await Promise.all(
    feedTypes.map(async (feedEntityType) => {
      if (feedEntityType === byEntityType) {
        candidates.add(`${byEntityType}:${byEntityId}`);
      }
      const ids = await wsRepo.queryMutualConnectionsOfType(
        byEntityType,
        byEntityId,
        feedEntityType,
      );
      for (const id of ids) candidates.add(`${feedEntityType}:${id}`);
    }),
  );

  // Step 2: each candidate's feed subscriptions, concurrently.
  const sentConnections = new Set<string>();
  const dataFor = messageForSubscriber(message, policies);

  const resolved = await Promise.all(
    Array.from(candidates).map(async (candidate) => {
      const [entityType, entityId] = candidate.split(':');
      return {
        entityType,
        entityId,
        feedSubs: await wsRepo.queryFeedSubscriptions(entityType, entityId),
      };
    }),
  );

  for (const { entityType, entityId, feedSubs } of resolved) {
    if (!feedSubs.length) continue;

    for (const feedSub of feedSubs) {
      const feedTypes = feedSub.feedTypes;
      const connectionId = feedSub.connectionId;

      // Check if the changed entity type is in the feed's allowed types
      if (feedTypes && !feedTypes.includes(changedEntityType)) continue;

      // Any event about a linked entity tells that it's linked, so the policy
      // must let the feed's entity read that relationship.
      const isItself = entityType === byEntityType && entityId === byEntityId;
      if (
        feedSub.policy &&
        !isItself &&
        !policies?.(feedSub.policy)?.mutual(entityType, byEntityType)?.read
      ) {
        continue;
      }

      // Avoid sending duplicate messages to the same connection
      if (sentConnections.has(connectionId)) continue;
      sentConnections.add(connectionId);

      const messageData = dataFor(feedSub);
      if (!messageData) continue;

      try {
        await managementApi.send(
          new PostToConnectionCommand({
            ConnectionId: connectionId,
            Data: messageData,
          }),
        );
      } catch (error: unknown) {
        if (isGone(error) && !mayBeOpening(feedSub)) {
          await wsRepo
            .deleteSubscription(
              `SUB#FEED#${entityType}#${entityId}`,
              connectionId,
            )
            .catch((e) =>
              console.warn('Failed to clean up stale feed subscription:', e),
            );
        }
      }
    }
  }
}
