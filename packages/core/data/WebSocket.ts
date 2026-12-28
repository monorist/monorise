import type { DynamoDB } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { Repository } from './abstract/Repository.base';
import { withReplicationIndex } from './utils/with-replication-index';

/** 24h; API Gateway caps a WebSocket connection at 2h, so this only ever
 *  reaps rows a failed `$disconnect` left behind. */
const SUBSCRIPTION_TTL_SECONDS = 24 * 60 * 60;

/**
 * What a ticket lets its connection subscribe to, beyond its feed. A
 * ticket-scoped connection may subscribe to nothing else.
 */
export interface TicketGrants {
  /** Entity types it may follow with an entity subscription. */
  entityTypes?: string[];
  /** Relationship lists it may follow with a mutual subscription. */
  mutuals?: { byEntityType: string; byEntityId: string; entityType: string }[];
  /**
   * Ephemeral channels it may join and send to. A name ending in `*` grants
   * every channel that starts with what comes before it.
   */
  channels?: string[];
}

export interface ConnectionRecord {
  connectionId: string;
  /** Who the connection belongs to, as the ticket named them. */
  subscriberId?: string;
  /** The feed entity, for a ticket-scoped connection. */
  entityType?: string;
  entityId?: string;
  /**
   * The entity types its feed follows, from the ticket. Removing the
   * connection finds its feed follower rows by these.
   */
  feedTypes?: string[];
  grants?: TicketGrants;
  /** The API key policy that says what the connection may see. */
  policy?: string;
  /** Connected with an unverified `?token=`, which only an opt-in allows. */
  unverified?: boolean;
  connectedAt?: string;
  expiresAt?: number;
}

export interface SubscriptionRecord {
  PK: string;
  SK: string;
  connectionId: string;
  subscriptionType: string;
  /** The API key policy that says what the connection may see. */
  policy?: string;
  feedTypes?: string[];
  [key: string]: unknown;
}

export interface TicketData {
  /** Who the connection will belong to. */
  subscriberId: string;
  entityType: string;
  entityId: string;
  feedTypes: string[];
  grants?: TicketGrants;
  /** The API key policy that says what the connection may see. */
  policy?: string;
  /** When the ticket was issued, in epoch milliseconds. */
  issuedAt?: number;
}

export const SUBSCRIBER_PREFIX = 'SUB#SUBSCRIBER#'; // SUB#SUBSCRIBER#{subscriberId}
const FEED_PREFIX = 'SUB#FEED#'; // SUB#FEED#{entityType}#{entityId}
const FEED_TYPE_PREFIX = 'SUB#FEEDTYPE#'; // SUB#FEEDTYPE#{changedEntityType}
const CLOSED_SK = '#CLOSED#';

/**
 * The rows saying which live connections' feeds of `feedEntityType` follow
 * each of `feedTypes`: `SUB#FEEDTYPE#{changedEntityType}#{feedEntityType}`,
 * with one row per connection.
 */
const feedFollowerKeys = (feedEntityType: string, feedTypes: string[]) => [
  ...new Set(
    feedTypes.map(
      (changedEntityType) =>
        `${FEED_TYPE_PREFIX}${changedEntityType}#${feedEntityType}`,
    ),
  ),
];

/**
 * How many follower rows a check reads first. They're small, so this many
 * cost one read unit, as one row does. Behind them, if none is live, are
 * only rows a failed `$disconnect` left to expire, so the rest are read in
 * full pages, which cost the same per byte in far fewer requests.
 */
const FIRST_FOLLOWER_PAGE = 10;

// A deleted relationship keeps its row, with an expiresAt, until TTL removes
// it (up to about 48 hours later). Every relationship read leaves such a row
// out, as the relationship lists do.
const LIVE_ONLY = {
  FilterExpression:
    'attribute_not_exists(#expiresAt) or attribute_type(#expiresAt, :nullType)',
  ExpressionAttributeNames: { '#expiresAt': 'expiresAt' },
};
const LIVE_ONLY_VALUES = { ':nullType': 'NULL' };

export class WebSocketRepository extends Repository {
  private docClient: DynamoDBDocumentClient;

  constructor(
    private tableName: string,
    private dynamodbClient: DynamoDB,
  ) {
    super();
    this.docClient = DynamoDBDocumentClient.from(dynamodbClient);
  }

  async createConnection(
    connectionId: string,
    metadata: Record<string, unknown>,
    expiresAt: number,
  ): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `CONN#${connectionId}`,
          SK: '#METADATA#',
          connectionId,
          ...metadata,
          expiresAt,
        },
      }),
    );
  }

  async getConnection(
    connectionId: string,
  ): Promise<ConnectionRecord | undefined> {
    const result = await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: {
          ':pk': `CONN#${connectionId}`,
        },
        // A client subscribes right after it connects, and what it may
        // subscribe to is on this record.
        ConsistentRead: true,
      }),
    );
    return result.Items?.[0] as ConnectionRecord | undefined;
  }

  /**
   * Remove a connection's records: its subscriptions and the connection
   * itself. `$disconnect` runs this, and so does closing a
   * subscriber's connections, so a closed connection gets no broadcast while
   * its `$disconnect` is still on the way.
   */
  async removeConnection(connectionId: string): Promise<void> {
    const [connection, subscriptions] = await Promise.all([
      this.getConnection(connectionId),
      // Not a reason to keep the connection. Once its record is deleted, the
      // replication processor looks these up too, and retries if it can't.
      this.querySubscriptionsByConnectionId(connectionId).catch((e) => {
        console.warn('Failed to look up subscriptions:', e);
        return [] as SubscriptionRecord[];
      }),
    ]);
    const subKeys = new Set(
      subscriptions.filter((item) => item.PK && item.SK).map((item) => item.PK),
    );
    const remove = (subKey: string) =>
      this.deleteSubscription(subKey, connectionId).catch((e) =>
        console.warn('Failed to delete subscription:', e),
      );
    // The rows written on connect aren't in the R1 index. By key, they're
    // found even while the connect is still in progress.
    if (connection?.subscriberId) {
      subKeys.add(`${SUBSCRIBER_PREFIX}${connection.subscriberId}`);
    }
    let feedRemoval: Promise<unknown> = Promise.resolve();
    if (connection?.entityType && connection.entityId) {
      const feedKey = `${FEED_PREFIX}${connection.entityType}#${connection.entityId}`;
      const followerKeys = feedFollowerKeys(
        connection.entityType,
        connection.feedTypes ?? [],
      );
      // The follower rows go first, as a connect writes them last: a close
      // racing the connect may then leave a follower row without its feed
      // row, which costs a fan-out until it expires, but never a feed row
      // without its follower rows, which broadcasts would skip.
      feedRemoval = Promise.all(followerKeys.map(remove)).then(() =>
        remove(feedKey),
      );
    }
    await Promise.all([
      ...[...subKeys].map(remove),
      feedRemoval,
      this.deleteConnection(connectionId),
    ]);
  }

  async deleteConnection(connectionId: string): Promise<void> {
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: {
          PK: `CONN#${connectionId}`,
          SK: '#METADATA#',
        },
      }),
    );
  }

  async createSubscription(
    subKey: string,
    connectionId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    // Every connection has these two rows at most, and `removeConnection`
    // knows their keys, so they needn't be in the R1 index.
    const removedByKey =
      subKey.startsWith(SUBSCRIBER_PREFIX) || subKey.startsWith(FEED_PREFIX);
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: subKey,
          SK: `CONN#${connectionId}`,
          ...(!removedByKey && {
            R1PK: `CONN#${connectionId}`,
            R1SK: subKey,
          }),
          connectionId,
          // Backstop only. $disconnect is what normally removes these, but it
          // is not guaranteed to run or to see every row, and without a TTL a
          // missed cleanup leaves the subscription forever. Comfortably longer
          // than API Gateway's own 2h max WebSocket connection lifetime, so it
          // never expires a live subscription.
          expiresAt: Math.floor(Date.now() / 1000) + SUBSCRIPTION_TTL_SECONDS,
          ...data,
        },
      }),
    );
  }

  async deleteSubscription(
    subKey: string,
    connectionId: string,
  ): Promise<void> {
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: {
          PK: subKey,
          SK: `CONN#${connectionId}`,
        },
      }),
    );
  }

  /**
   * Run a query to exhaustion.
   *
   * Every caller below fans a broadcast out to the rows it returns, so a
   * single-page query silently drops recipients past DynamoDB's 1MB limit --
   * and on `$disconnect`, silently leaves their subscription rows behind. The
   * `ConsistentRead` on these queries exists to avoid dropping recipients;
   * stopping at one page drops them the same way, just at a different
   * threshold.
   */
  private async queryAllPages(
    input: ConstructorParameters<typeof QueryCommand>[0],
  ): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let lastKey: Record<string, unknown> | undefined;

    do {
      const result = await this.docClient.send(
        new QueryCommand({ ...input, ExclusiveStartKey: lastKey }),
      );
      items.push(...((result.Items || []) as Record<string, unknown>[]));
      lastKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);

    return items;
  }

  async querySubscriptionsByKey(subKey: string): Promise<SubscriptionRecord[]> {
    const items = await this.queryAllPages({
      TableName: this.tableName,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: {
        ':pk': subKey,
      },
      ConsistentRead: true,
    });
    return items as SubscriptionRecord[];
  }

  async querySubscriptionsByConnectionId(
    connectionId: string,
  ): Promise<SubscriptionRecord[]> {
    const { ENTITY_REPLICATION_INDEX } = await import(
      '../configs/service.config'
    );
    const items = await withReplicationIndex(
      ENTITY_REPLICATION_INDEX,
      (IndexName) =>
        this.queryAllPages({
          TableName: this.tableName,
          IndexName,
          KeyConditionExpression: 'R1PK = :r1pk',
          ExpressionAttributeValues: {
            ':r1pk': `CONN#${connectionId}`,
          },
        }),
    );
    return items as SubscriptionRecord[];
  }

  /**
   * Store a one-time ticket. `subscriberId` is who the connection will belong
   * to, and defaults to `entityId`, which suits a feed that follows the
   * subscriber themselves. `grants` are the subscriptions it allows beyond its
   * feed.
   */
  async createTicket(
    ticket: string,
    entityType: string,
    entityId: string,
    feedTypes: string[],
    expiresAt: number,
    extra: {
      subscriberId?: string;
      grants?: TicketGrants;
      policy?: string;
    } = {},
  ): Promise<void> {
    const now = Date.now();
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `TICKET#${ticket}`,
          SK: '#METADATA#',
          subscriberId: extra.subscriberId ?? entityId,
          entityType,
          entityId,
          feedTypes,
          ...(extra.grants && { grants: extra.grants }),
          ...(extra.policy && { policy: extra.policy }),
          createdAt: new Date(now).toISOString(),
          issuedAt: now,
          expiresAt,
        },
      }),
    );
  }

  async consumeTicket(ticket: string): Promise<TicketData | null> {
    try {
      const result = await this.docClient.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: {
            PK: `TICKET#${ticket}`,
            SK: '#METADATA#',
          },
          ConditionExpression: 'attribute_exists(PK)',
          ReturnValues: 'ALL_OLD',
        }),
      );

      const item = result.Attributes;
      if (!item) return null;

      const expiresAt = item.expiresAt as number;
      if (expiresAt && expiresAt < Math.floor(Date.now() / 1000)) {
        return null;
      }

      return {
        // A ticket issued before tickets named a subscriber belongs to its
        // feed entity, as `createTicket` defaults it.
        subscriberId: (item.subscriberId ?? item.entityId) as string,
        entityType: item.entityType as string,
        entityId: item.entityId as string,
        feedTypes: (item.feedTypes as string[]) || [],
        ...(item.policy ? { policy: item.policy as string } : {}),
        ...(item.grants && { grants: item.grants as TicketGrants }),
        ...(typeof item.issuedAt === 'number' && { issuedAt: item.issuedAt }),
      };
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.name === 'ConditionalCheckFailedException'
      ) {
        return null;
      }
      throw error;
    }
  }

  async queryMutualConnections(
    byEntityType: string,
    byEntityId: string,
  ): Promise<{ entityType: string; entityId: string }[]> {
    const items = await this.queryAllPages({
      TableName: this.tableName,
      KeyConditionExpression: 'PK = :pk',
      ...LIVE_ONLY,
      ExpressionAttributeValues: {
        ':pk': `${byEntityType}#${byEntityId}`,
        ...LIVE_ONLY_VALUES,
      },
      ProjectionExpression: 'SK',
      ConsistentRead: true,
    });

    const connections: { entityType: string; entityId: string }[] = [];
    for (const item of items) {
      const sk = item.SK as string;
      if (!sk || sk === '#METADATA#' || sk.startsWith('#')) continue;

      const parts = sk.split('#');
      if (parts.length >= 2) {
        connections.push({ entityType: parts[0], entityId: parts[1] });
      }
    }
    return connections;
  }

  /**
   * The IDs of the entities of `entityType` that `byEntityType:byEntityId` has
   * a live relationship with. Reads only that type's rows of the partition, so an
   * entity with many relationships of other types costs nothing extra.
   */
  async queryMutualConnectionsOfType(
    byEntityType: string,
    byEntityId: string,
    entityType: string,
  ): Promise<string[]> {
    const items = await this.queryAllPages({
      TableName: this.tableName,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :type)',
      ...LIVE_ONLY,
      ExpressionAttributeValues: {
        ':pk': `${byEntityType}#${byEntityId}`,
        ':type': `${entityType}#`,
        ...LIVE_ONLY_VALUES,
      },
      ProjectionExpression: 'SK',
      ConsistentRead: true,
    });
    return items
      .map((item) => (item.SK as string).split('#')[1])
      .filter((id): id is string => !!id);
  }

  /**
   * Note that a feed of `feedEntityType` follows each of `feedTypes`, until
   * `expiresAt`. A broadcast reads these to find which feeds a change could
   * reach, and skips the feed fan-out when none could. A note is never
   * removed early, so it can only make a broadcast look further than it needs
   * to, never miss a feed. Each connect renews it.
   *
   * `followersCompleteFrom` is when every live feed that follows the type has
   * a follower row (see `addFeedFollowers`). It's set once, to the expiry of
   * the first renewal that came with follower rows: by then every connection
   * that noted the type without one has closed. A version that writes no
   * follower rows replaces the whole note, which clears it.
   */
  async noteFeedTypes(
    feedEntityType: string,
    feedTypes: string[],
    expiresAt: number,
  ): Promise<void> {
    await Promise.all(
      [...new Set(feedTypes)].map((changedEntityType) =>
        this.docClient.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: {
              PK: `${FEED_TYPE_PREFIX}${changedEntityType}`,
              SK: feedEntityType,
            },
            UpdateExpression:
              'SET #expiresAt = :expiresAt, #from = if_not_exists(#from, :expiresAt)',
            ExpressionAttributeNames: {
              '#expiresAt': 'expiresAt',
              '#from': 'followersCompleteFrom',
            },
            ExpressionAttributeValues: { ':expiresAt': expiresAt },
          }),
        ),
      ),
    );
  }

  /**
   * Note that `connectionId`'s feed of `feedEntityType` follows each of
   * `feedTypes`, until `expiresAt`. Written on connect, after the feed
   * subscription, and removed with the connection, so once the last
   * connection that follows a type closes, a broadcast of that type skips
   * the feed fan-out, though its note lasts longer.
   */
  async addFeedFollowers(
    connectionId: string,
    feedEntityType: string,
    feedTypes: string[],
    expiresAt: number,
  ): Promise<void> {
    await Promise.all(
      feedFollowerKeys(feedEntityType, feedTypes).map((PK) =>
        this.docClient.send(
          new PutCommand({
            TableName: this.tableName,
            Item: { PK, SK: `CONN#${connectionId}`, connectionId, expiresAt },
          }),
        ),
      ),
    );
  }

  /** Remove the rows `addFeedFollowers` wrote, by key. */
  async removeFeedFollowers(
    connectionId: string,
    feedEntityType: string,
    feedTypes: string[],
  ): Promise<void> {
    await Promise.all(
      feedFollowerKeys(feedEntityType, feedTypes).map((subKey) =>
        this.deleteSubscription(subKey, connectionId),
      ),
    );
  }

  /**
   * Whether a live connection's feed of `feedEntityType` follows
   * `changedEntityType`.
   */
  private async hasFeedFollower(
    changedEntityType: string,
    feedEntityType: string,
  ): Promise<boolean> {
    const now = Math.floor(Date.now() / 1000);
    let lastKey: Record<string, unknown> | undefined;
    do {
      const result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk',
          // TTL removes a row late, so one a failed `$disconnect` left
          // behind is skipped here once its connection can't be open.
          FilterExpression: '#expiresAt > :now',
          ExpressionAttributeNames: { '#expiresAt': 'expiresAt' },
          ExpressionAttributeValues: {
            ':pk': feedFollowerKeys(feedEntityType, [changedEntityType])[0],
            ':now': now,
          },
          Select: 'COUNT',
          ...(!lastKey && { Limit: FIRST_FOLLOWER_PAGE }),
          // A connect writes the row before it returns, so a broadcast after
          // that must see it.
          ConsistentRead: true,
          ExclusiveStartKey: lastKey,
        }),
      );
      if (result.Count) return true;
      lastKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (lastKey);
    return false;
  }

  /**
   * The feed entity types whose live feeds may follow `changedEntityType`:
   * the noted ones, less those no live connection follows. A note older
   * than its follower rows (`followersCompleteFrom` unset, or still ahead)
   * may stand for a connection with none, so it counts without a check.
   */
  async queryFeedEntityTypes(changedEntityType: string): Promise<string[]> {
    const now = Math.floor(Date.now() / 1000);
    const items = await this.queryAllPages({
      TableName: this.tableName,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: {
        ':pk': `${FEED_TYPE_PREFIX}${changedEntityType}`,
      },
      ConsistentRead: true,
    });
    // TTL removes expired notes late, so they're skipped here.
    const noted = items.filter((item) => (item.expiresAt as number) > now);
    const followed = await Promise.all(
      noted.map(async (item) => {
        const feedEntityType = item.SK as string;
        const from = item.followersCompleteFrom;
        const complete = typeof from === 'number' && from <= now;
        if (!complete) return feedEntityType;
        // A check that fails counts as followed, so an error can only make a
        // broadcast look further, never skip a feed.
        const followedNow = await this.hasFeedFollower(
          changedEntityType,
          feedEntityType,
        ).catch((error) => {
          console.warn(
            `Couldn't check for a live ${feedEntityType} feed that follows ${changedEntityType}, so it counts as followed:`,
            error,
          );
          return true;
        });
        return followedNow ? feedEntityType : undefined;
      }),
    );
    return followed.filter((type): type is string => !!type);
  }

  /** The IDs of the open connections that belong to `subscriberId`. */
  async querySubscriberConnections(subscriberId: string): Promise<string[]> {
    const items = await this.queryAllPages({
      TableName: this.tableName,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :conn)',
      ExpressionAttributeValues: {
        ':pk': `${SUBSCRIBER_PREFIX}${subscriberId}`,
        ':conn': 'CONN#',
      },
      ConsistentRead: true,
    });
    return items.map((item) => item.connectionId as string);
  }

  /**
   * Note that `subscriberId`'s connections were closed at `closedAt` (epoch
   * milliseconds), so a ticket issued for them before then no longer
   * connects. Kept as long as such a ticket can live.
   */
  async noteSubscriberClosed(
    subscriberId: string,
    closedAt: number,
    expiresAt: number,
  ): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `${SUBSCRIBER_PREFIX}${subscriberId}`,
          SK: CLOSED_SK,
          closedAt,
          expiresAt,
        },
      }),
    );
  }

  /** When `subscriberId`'s connections were last closed, if recently. */
  async getSubscriberClosedAt(
    subscriberId: string,
  ): Promise<number | undefined> {
    const result = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `${SUBSCRIBER_PREFIX}${subscriberId}`, SK: CLOSED_SK },
        ConsistentRead: true,
      }),
    );
    const closedAt = result.Item?.closedAt;
    return typeof closedAt === 'number' ? closedAt : undefined;
  }

  async queryFeedSubscriptions(
    entityType: string,
    entityId: string,
  ): Promise<SubscriptionRecord[]> {
    const items = await this.queryAllPages({
      TableName: this.tableName,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: {
        ':pk': `SUB#FEED#${entityType}#${entityId}`,
      },
      ConsistentRead: true,
    });
    return items as SubscriptionRecord[];
  }
}
