import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { Hono } from 'hono';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import {
  $default,
  broadcast,
  broadcastToFeedSubscribers,
  connect,
  disconnect,
} from '../../processors/websocket-processor';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// API Gateway's management API is the one thing not run for real: each call
// is recorded instead.
const calls = vi.hoisted(
  () => [] as { command: string; input: Record<string, unknown> }[],
);
const gone = vi.hoisted(() => new Set<string>());
vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => {
  const command = (name: string) =>
    class {
      constructor(public input: Record<string, unknown>) {}
      command = name;
    };
  return {
    ApiGatewayManagementApiClient: class {
      async send(cmd: { command: string; input: Record<string, unknown> }) {
        calls.push({ command: cmd.command, input: cmd.input });
        if (gone.has(cmd.input.ConnectionId as string)) {
          throw Object.assign(new Error('gone'), { name: 'GoneException' });
        }
      }
    },
    PostToConnectionCommand: command('PostToConnection'),
    DeleteConnectionCommand: command('DeleteConnection'),
  };
});

// LocalStack answers several times slower while the whole suite runs.
vi.setConfig({ testTimeout: 20_000 });

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const docClient = DynamoDBDocumentClient.from(dynamodbClient);

const entity = (name: string) =>
  createEntityConfig({
    name,
    displayName: name,
    baseSchema: z.object({ name: z.string() }).partial(),
  });

const container = new DependencyContainer({
  EntityConfig: {
    workspace: entity('workspace'),
    channel: entity('channel'),
    message: entity('message'),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [
    'workspace',
    'channel',
    'message',
  ] as unknown as EntityType[],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);

const app = new Hono();
app.route('/', setupCommonRoutes(container));
const wsRepo = container.websocketRepository;

let nextConnection = 0;
const newConnectionId = () => `conn-${Date.now()}-${nextConnection++}`;

const issueTicket = async (
  entityType: string,
  entityId: string,
  body: Record<string, unknown> = {},
) => {
  const res = await app.request(`/ws/ticket/${entityType}/${entityId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as { ticket: string } };
};

const connectWith = async (query: Record<string, string>) => {
  const connectionId = newConnectionId();
  const result = (await connect(container)({
    requestContext: { connectionId },
    queryStringParameters: query,
  } as never)) as { statusCode: number };
  return { connectionId, statusCode: result.statusCode };
};

const send = async (
  connectionId: string,
  action: string,
  payload: Record<string, unknown>,
) =>
  (
    (await $default(container)({
      requestContext: { connectionId },
      body: JSON.stringify({ action, id: 'm1', payload }),
    } as never)) as { statusCode: number }
  ).statusCode;

const put = (Item: Record<string, unknown>) =>
  docClient.send(new PutCommand({ TableName: TABLE_NAME, Item }));

describe('WebSocket tickets, connections and feeds', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  beforeEach(() => {
    calls.length = 0;
    gone.clear();
    process.env.WEBSOCKET_MANAGEMENT_ENDPOINT = 'https://ws.example.test';
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, 'WEBSOCKET_ALLOW_UNVERIFIED_TOKENS');
    Reflect.deleteProperty(process.env, 'WEBSOCKET_ENTITY_TYPES');
    Reflect.deleteProperty(process.env, 'WEBSOCKET_MANAGEMENT_ENDPOINT');
  });

  describe('connect', () => {
    it('refuses ?token= unless unverified tokens are allowed', async () => {
      const refused = await connectWith({ token: 'anyone' });
      expect(refused.statusCode).toBe(401);
      expect(await wsRepo.getConnection(refused.connectionId)).toBeUndefined();

      process.env.WEBSOCKET_ALLOW_UNVERIFIED_TOKENS = 'true';
      const allowed = await connectWith({ token: 'dev-user' });
      expect(allowed.statusCode).toBe(200);
      expect(await wsRepo.getConnection(allowed.connectionId)).toMatchObject({
        subscriberId: 'dev-user',
        unverified: true,
      });
    });

    it('refuses a connect with neither ticket nor token', async () => {
      expect((await connectWith({})).statusCode).toBe(401);
    });

    it('connects once with a ticket, as its subscriber, following its feed', async () => {
      const { data } = await issueTicket('workspace', 'w-connect', {
        subscriberId: 'staff-1',
        feedTypes: ['channel', 'message'],
      });

      const first = await connectWith({ ticket: data.ticket });
      expect(first.statusCode).toBe(200);
      expect(await wsRepo.getConnection(first.connectionId)).toMatchObject({
        subscriberId: 'staff-1',
        entityType: 'workspace',
        entityId: 'w-connect',
      });
      expect(await wsRepo.querySubscriberConnections('staff-1')).toEqual([
        first.connectionId,
      ]);
      expect(await wsRepo.queryFeedEntityTypes('message')).toContain(
        'workspace',
      );

      // One use only.
      expect((await connectWith({ ticket: data.ticket })).statusCode).toBe(401);
    });

    it('takes the feed entity as the subscriber when the ticket names none', async () => {
      const { data } = await issueTicket('workspace', 'w-default', {
        feedTypes: ['channel'],
      });
      const { connectionId } = await connectWith({ ticket: data.ticket });
      expect(await wsRepo.getConnection(connectionId)).toMatchObject({
        subscriberId: 'w-default',
      });
    });
  });

  describe('ticket requests', () => {
    it('answers with the feed types the ticket follows', async () => {
      const given = await issueTicket('workspace', 'w-types', {
        feedTypes: ['channel', 'message'],
      });
      expect(given.status).toBe(200);
      expect(given.data).toMatchObject({ feedTypes: ['channel', 'message'] });

      // None given: the types the config reaches, here none.
      const resolved = await issueTicket('workspace', 'w-types');
      expect(resolved.data).toMatchObject({ feedTypes: [] });
    });

    it('refuses grants that name an unknown entity type', async () => {
      const { status } = await issueTicket('workspace', 'w1', {
        grants: { entityTypes: ['invoice'] },
      });
      expect(status).toBe(400);
    });

    it('refuses a blank subscriber, and ignores fields it does not know, as before', async () => {
      expect(
        (await issueTicket('workspace', 'w1', { subscriberId: '' })).status,
      ).toBe(400);
      expect(
        (await issueTicket('workspace', 'w1', { entityType: 'workspace' }))
          .status,
      ).toBe(200);
    });
  });

  describe('subscribing', () => {
    const connectWithGrants = async (grants?: Record<string, unknown>) => {
      const { data } = await issueTicket('workspace', 'w-sub', {
        subscriberId: 'staff-sub',
        feedTypes: ['channel'],
        ...(grants && { grants }),
      });
      return (await connectWith({ ticket: data.ticket })).connectionId;
    };

    it('refuses entity, relationship and channel subscriptions the ticket does not grant', async () => {
      const connectionId = await connectWithGrants();

      expect(
        await send(connectionId, 'subscribe', { entityType: 'message' }),
      ).toBe(403);
      expect(
        await send(connectionId, 'subscribe', {
          byEntityType: 'channel',
          byEntityId: 'c1',
          mutualEntityType: 'message',
        }),
      ).toBe(403);
      expect(
        await send(connectionId, 'subscribe', { channel: 'typing:c1' }),
      ).toBe(403);
      expect(
        await send(connectionId, 'ephemeral', { channel: 'typing:c1' }),
      ).toBe(403);

      expect(
        await wsRepo.querySubscriptionsByKey('SUB#ENTITY#message'),
      ).toEqual([]);
      // The client hears why.
      expect(calls.at(-1)?.input.Data).toContain('NOT_ALLOWED');
    });

    it('allows what the ticket grants, with a trailing * granting a prefix', async () => {
      const connectionId = await connectWithGrants({
        entityTypes: ['message'],
        mutuals: [
          { byEntityType: 'channel', byEntityId: 'c1', entityType: 'message' },
        ],
        channels: ['typing:*'],
      });

      expect(
        await send(connectionId, 'subscribe', { entityType: 'message' }),
      ).toBe(200);
      expect(
        await send(connectionId, 'subscribe', {
          byEntityType: 'channel',
          byEntityId: 'c1',
          mutualEntityType: 'message',
        }),
      ).toBe(200);
      expect(
        await send(connectionId, 'subscribe', { channel: 'typing:c1' }),
      ).toBe(200);
      expect(
        await send(connectionId, 'ephemeral', { channel: 'typing:c1' }),
      ).toBe(200);
      // Another relationship list, or a channel outside the prefix, isn't.
      expect(
        await send(connectionId, 'subscribe', {
          byEntityType: 'channel',
          byEntityId: 'c2',
          mutualEntityType: 'message',
        }),
      ).toBe(403);
      expect(
        await send(connectionId, 'subscribe', { channel: 'presence' }),
      ).toBe(403);
    });

    it('refuses a connection it has no record of', async () => {
      expect(await send('conn-unknown', 'subscribe', { channel: 'x' })).toBe(
        403,
      );
    });
  });

  describe('closing a subscriber', () => {
    it('closes their connections, retires their tickets, and leaves others alone', async () => {
      const ticketFor = async (subscriberId: string) =>
        (
          await issueTicket('workspace', 'w-close', {
            subscriberId,
            feedTypes: ['channel'],
          })
        ).data.ticket;

      const connectAs = async (subscriberId: string) =>
        connectWith({ ticket: await ticketFor(subscriberId) });
      const [a, b, other, unused] = await Promise.all([
        connectAs('staff-gone'),
        connectAs('staff-gone'),
        connectAs('staff-stays'),
        ticketFor('staff-gone'),
      ]);
      gone.add(b.connectionId); // already dropped by API Gateway

      const res = await app.request('/ws/subscriber/staff-gone/connections', {
        method: 'DELETE',
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ closed: 2 });
      expect(
        calls
          .filter((c) => c.command === 'DeleteConnection')
          .map((c) => c.input.ConnectionId)
          .sort(),
      ).toEqual([a.connectionId, b.connectionId].sort());
      expect(await wsRepo.getConnection(a.connectionId)).toBeUndefined();
      expect(await wsRepo.querySubscriberConnections('staff-gone')).toEqual([]);
      expect(await wsRepo.getConnection(other.connectionId)).toBeDefined();
      // A closed connection may no longer subscribe.
      expect(await send(a.connectionId, 'subscribe', { channel: 'x' })).toBe(
        403,
      );

      // A ticket issued before the close no longer connects...
      const late = await connectWith({ ticket: unused });
      expect(late.statusCode).toBe(401);
      expect(await wsRepo.getConnection(late.connectionId)).toBeUndefined();
      // ...one issued after it does.
      await new Promise((r) => setTimeout(r, 5));
      expect(
        (await connectWith({ ticket: await ticketFor('staff-gone') }))
          .statusCode,
      ).toBe(200);
    });

    it('still cuts the connections off when it cannot reach API Gateway, and says so', async () => {
      Reflect.deleteProperty(process.env, 'WEBSOCKET_MANAGEMENT_ENDPOINT');
      const { data } = await issueTicket('workspace', 'w-close', {
        subscriberId: 'staff-unreachable',
        feedTypes: ['channel'],
      });
      const { connectionId } = await connectWith({ ticket: data.ticket });
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

      const res = await app.request(
        '/ws/subscriber/staff-unreachable/connections',
        { method: 'DELETE' },
      );

      expect(res.status).toBe(500);
      expect(await wsRepo.getConnection(connectionId)).toBeUndefined();
      expect(await send(connectionId, 'subscribe', { channel: 'x' })).toBe(403);
      logged.mockRestore();
    });

    it("keeps the rows written on connect out of the R1 index, and a subscription's in it", async () => {
      const { data } = await issueTicket('workspace', 'w-index', {
        subscriberId: 'staff-index',
        feedTypes: ['channel'],
        grants: { channels: ['typing'] },
      });
      const { connectionId } = await connectWith({ ticket: data.ticket });
      expect(
        await wsRepo.querySubscriptionsByConnectionId(connectionId),
      ).toEqual([]);

      await send(connectionId, 'subscribe', { channel: 'typing' });
      expect(
        (await wsRepo.querySubscriptionsByConnectionId(connectionId)).map(
          (row) => row.PK,
        ),
      ).toEqual(['SUB#EPHEMERAL#typing']);

      await wsRepo.removeConnection(connectionId);
      for (const key of [
        'SUB#SUBSCRIBER#staff-index',
        'SUB#FEED#workspace#w-index',
        'SUB#EPHEMERAL#typing',
      ]) {
        expect(await wsRepo.querySubscriptionsByKey(key)).toEqual([]);
      }
    });

    it("removes and closes a connection whose subscriptions can't be looked up", async () => {
      const { data } = await issueTicket('workspace', 'w-noindex', {
        subscriberId: 'staff-noindex',
        feedTypes: ['channel'],
        grants: { channels: ['typing'] },
      });
      const { connectionId } = await connectWith({ ticket: data.ticket });
      await send(connectionId, 'subscribe', { channel: 'typing' });
      const lookUp = vi
        .spyOn(wsRepo, 'querySubscriptionsByConnectionId')
        .mockRejectedValue(new Error('no such index'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await wsRepo.removeConnection(connectionId);

      expect(warn).toHaveBeenCalled();
      lookUp.mockRestore();
      warn.mockRestore();
      expect(await wsRepo.getConnection(connectionId)).toBeUndefined();
      for (const key of [
        'SUB#SUBSCRIBER#staff-noindex',
        'SUB#FEED#workspace#w-noindex',
      ]) {
        expect(await wsRepo.querySubscriptionsByKey(key)).toEqual([]);
      }

      // What it couldn't find goes when the record's removal is replicated.
      const channel = 'SUB#EPHEMERAL#typing';
      expect(await wsRepo.querySubscriptionsByKey(channel)).toHaveLength(1);
      const result = await replicationHandler(container)({
        Records: [
          {
            eventName: 'REMOVE',
            dynamodb: {
              Keys: {
                PK: { S: `CONN#${connectionId}` },
                SK: { S: '#METADATA#' },
              },
              OldImage: {},
              SequenceNumber: '1',
            },
          },
        ],
      } as never);
      expect(result.batchItemFailures).toEqual([]);
      expect(await wsRepo.querySubscriptionsByKey(channel)).toEqual([]);
    });

    it('leaves nothing behind when a close lands while a connect is still writing', async () => {
      const { data } = await issueTicket('workspace', 'w-race', {
        subscriberId: 'staff-race',
        feedTypes: ['channel'],
      });
      // The close runs between the connect's writes, and the R1 index hasn't
      // caught up with any of them.
      const byIndex = vi
        .spyOn(wsRepo, 'querySubscriptionsByConnectionId')
        .mockResolvedValue([]);
      const noteFeedTypes = wsRepo.noteFeedTypes.bind(wsRepo);
      const midway = vi
        .spyOn(wsRepo, 'noteFeedTypes')
        .mockImplementation(async (...args) => {
          await container.websocketService.closeSubscriberConnections(
            'staff-race',
          );
          return noteFeedTypes(...args);
        });

      const { connectionId, statusCode } = await connectWith({
        ticket: data.ticket,
      });
      midway.mockRestore();
      byIndex.mockRestore();

      expect(statusCode).toBe(401);
      expect(await wsRepo.getConnection(connectionId)).toBeUndefined();
      expect(await wsRepo.querySubscriberConnections('staff-race')).toEqual([]);
      expect(
        await wsRepo.queryFeedSubscriptions('workspace', 'w-race'),
      ).toEqual([]);
    });

    it('answers 0 for a subscriber with no connections', async () => {
      const res = await app.request('/ws/subscriber/nobody/connections', {
        method: 'DELETE',
      });
      expect(await res.json()).toEqual({ closed: 0 });
    });
  });

  describe('feed fan-out', () => {
    const message = { type: 'mutual.created', id: 'x', payload: {} } as never;

    it("reads only the changed entity's relationships with feed entity types", async () => {
      // A channel in a workspace, with many messages.
      await Promise.all([
        put({ PK: 'channel#c-fan', SK: 'workspace#w-fan' }),
        ...Array.from({ length: 25 }, (_, i) =>
          put({ PK: 'channel#c-fan', SK: `message#m${i}` }),
        ),
      ]);
      const { data } = await issueTicket('workspace', 'w-fan', {
        subscriberId: 'staff-fan',
        feedTypes: ['channel', 'message'],
      });
      const { connectionId } = await connectWith({ ticket: data.ticket });
      calls.length = 0;

      const readFeeds = vi.spyOn(wsRepo, 'queryFeedSubscriptions');
      const { ApiGatewayManagementApiClient } = await import(
        '@aws-sdk/client-apigatewaymanagementapi'
      );
      await broadcastToFeedSubscribers(
        new ApiGatewayManagementApiClient({}),
        wsRepo,
        'channel',
        'c-fan',
        'message',
        message,
      );

      // The workspace's feed, not one read per message.
      expect(readFeeds.mock.calls.map(([type, id]) => `${type}:${id}`)).toEqual(
        ['workspace:w-fan'],
      );
      expect(calls.map((c) => c.input.ConnectionId)).toEqual([connectionId]);
      readFeeds.mockRestore();
    });

    // Deleting a relationship gives its record an expiresAt; TTL removes the
    // row up to about 48 hours later. Every read leaves an expiring record
    // out, and so must the fan-out, or a member who left a channel stays a
    // broadcast candidate until then.
    it('leaves out relationships that were deleted', async () => {
      await put({ PK: 'channel#c-left', SK: 'workspace#w-live' });
      await put({
        PK: 'channel#c-left',
        SK: 'workspace#w-null',
        expiresAt: null,
      });
      await put({
        PK: 'channel#c-left',
        SK: 'workspace#w-left',
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      });

      expect(
        (
          await wsRepo.queryMutualConnectionsOfType(
            'channel',
            'c-left',
            'workspace',
          )
        ).sort(),
      ).toEqual(['w-live', 'w-null']);
      expect(
        (await wsRepo.queryMutualConnections('channel', 'c-left'))
          .map((c) => c.entityId)
          .sort(),
      ).toEqual(['w-live', 'w-null']);
    });

    it('reads nothing more when no live feed follows the changed type', async () => {
      const readRelationships = vi.spyOn(
        wsRepo,
        'queryMutualConnectionsOfType',
      );
      await broadcastToFeedSubscribers(
        {} as never,
        wsRepo,
        'channel',
        'c-fan',
        'invoice',
        message,
      );
      expect(readRelationships).not.toHaveBeenCalled();
      readRelationships.mockRestore();
    });
  });

  // A feed note says a feed entity type may follow a type, and lasts 2 hours
  // past the last connect that wrote it. A follower row says a live
  // connection's feed does, and goes with the connection, so a type no
  // connection follows any more stops costing a fan-out once its last
  // follower closes.
  describe('feed followers', () => {
    const message = { type: 'entity.updated', id: 'x', payload: {} } as never;
    const nowSeconds = () => Math.floor(Date.now() / 1000);

    const followers = async (changedType: string) =>
      (
        await wsRepo.querySubscriptionsByKey(
          `SUB#FEEDTYPE#${changedType}#workspace`,
        )
      ).map((row) => row.connectionId);

    // A note this version has renewed for longer than a connection lives, so
    // every live feed that follows the type has a follower row.
    const noteWithFollowers = (changedType: string) =>
      put({
        PK: `SUB#FEEDTYPE#${changedType}`,
        SK: 'workspace',
        expiresAt: nowSeconds() + 3600,
        followersCompleteFrom: nowSeconds() - 60,
      });

    const connectFeed = async (
      workspaceId: string,
      feedTypes: string[],
      subscriberId = `staff-${workspaceId}`,
    ) => {
      const { data } = await issueTicket('workspace', workspaceId, {
        subscriberId,
        feedTypes,
      });
      const connected = await connectWith({ ticket: data.ticket });
      expect(connected.statusCode).toBe(200);
      return connected.connectionId;
    };

    const disconnectFrom = (connectionId: string) =>
      disconnect(container)({ requestContext: { connectionId } } as never);

    // A change to an entity of `changedType` in channel `channelId`, which is
    // linked to workspace `workspaceId`. Returns who got it, and whether the
    // fan-out read the channel's relationships.
    const fanOut = async (channelId: string, changedType: string) => {
      calls.length = 0;
      const readRelationships = vi.spyOn(
        wsRepo,
        'queryMutualConnectionsOfType',
      );
      const { ApiGatewayManagementApiClient } = await import(
        '@aws-sdk/client-apigatewaymanagementapi'
      );
      await broadcastToFeedSubscribers(
        new ApiGatewayManagementApiClient({}),
        wsRepo,
        'channel',
        channelId,
        changedType,
        message,
      );
      const readLinks = readRelationships.mock.calls.length > 0;
      readRelationships.mockRestore();
      return {
        sentTo: calls.map((c) => c.input.ConnectionId as string).sort(),
        readLinks,
      };
    };

    it('writes a follower row per feed type after the feed row, outliving the connection', async () => {
      const addFeedFollowers = wsRepo.addFeedFollowers.bind(wsRepo);
      const feedRowsSeen: string[][] = [];
      const spy = vi
        .spyOn(wsRepo, 'addFeedFollowers')
        .mockImplementation(async (...args) => {
          feedRowsSeen.push(
            (
              await wsRepo.queryFeedSubscriptions('workspace', 'w-fol-order')
            ).map((row) => row.connectionId),
          );
          return addFeedFollowers(...args);
        });
      const connectionId = await connectFeed('w-fol-order', [
        'fol-order',
        'fol-order-2',
      ]);
      spy.mockRestore();

      expect(feedRowsSeen).toEqual([[connectionId]]);
      expect(await followers('fol-order')).toEqual([connectionId]);
      expect(await followers('fol-order-2')).toEqual([connectionId]);
      const [row] = await wsRepo.querySubscriptionsByKey(
        'SUB#FEEDTYPE#fol-order#workspace',
      );
      // Past API Gateway's 2 hours, as the note is.
      expect(row.expiresAt).toBeGreaterThan(nowSeconds() + 2 * 60 * 60);
      // Not in the R1 index: removed by key, from the connection record.
      expect(row.R1PK).toBeUndefined();
      expect(await wsRepo.getConnection(connectionId)).toMatchObject({
        feedTypes: ['fol-order', 'fol-order-2'],
      });
    });

    // A close can remove a connection's rows while its connect is still
    // writing them, and not refuse the connect: its ticket was issued just
    // after the close noted its time. A feed row left without its follower
    // rows would have broadcasts skip that feed's types, so the connect
    // writes the feed row first, and removal deletes the follower rows
    // first. Then a race can leave a follower row without a feed row, which
    // costs a fan-out until it expires, but never the reverse.
    it('never leaves a feed row without its follower rows when a close races a connect', async () => {
      // The close's removal lands just before one of the connect's writes.
      const removeBefore = async (
        method: 'createSubscription' | 'addFeedFollowers',
        workspaceId: string,
      ) => {
        const original = (
          wsRepo[method] as (...args: unknown[]) => Promise<void>
        ).bind(wsRepo);
        const spy = vi
          .spyOn(wsRepo, method)
          .mockImplementation(async (...args: unknown[]) => {
            // addFeedFollowers(connectionId, ...), createSubscription(key, connectionId, ...)
            const [first, second] = args as string[];
            if (method === 'addFeedFollowers') {
              await wsRepo.removeConnection(first);
            } else if (first.startsWith('SUB#FEED#')) {
              await wsRepo.removeConnection(second);
            }
            return original(...args);
          });
        await connectFeed(workspaceId, [`race-${workspaceId}`]);
        spy.mockRestore();
        return {
          feedRow:
            (await wsRepo.queryFeedSubscriptions('workspace', workspaceId))
              .length > 0,
          followerRow: (await followers(`race-${workspaceId}`)).length > 0,
        };
      };

      expect(await removeBefore('createSubscription', 'w-race-1')).toEqual({
        feedRow: true,
        followerRow: true,
      });
      // Between the two writes: a follower row with no feed row, the
      // harmless way round.
      expect(await removeBefore('addFeedFollowers', 'w-race-2')).toEqual({
        feedRow: false,
        followerRow: true,
      });
    });

    it('removes follower rows before the feed row', async () => {
      const connectionId = await connectFeed('w-fol-del', ['fol-del']);
      const events: string[] = [];
      const deleteSubscription = wsRepo.deleteSubscription.bind(wsRepo);
      const spy = vi
        .spyOn(wsRepo, 'deleteSubscription')
        .mockImplementation(async (subKey, id) => {
          events.push(`start ${subKey}`);
          await deleteSubscription(subKey, id);
          events.push(`done ${subKey}`);
        });
      await wsRepo.removeConnection(connectionId);
      spy.mockRestore();

      expect(
        events.indexOf('done SUB#FEEDTYPE#fol-del#workspace'),
      ).toBeLessThan(events.indexOf('start SUB#FEED#workspace#w-fol-del'));
      expect(await followers('fol-del')).toEqual([]);
    });

    it('stops the fan-out of a type once its last follower disconnects, though its note lasts', async () => {
      await put({ PK: 'channel#c-drop', SK: 'workspace#w-drop' });
      await noteWithFollowers('dropped');
      const a = await connectFeed('w-drop', ['dropped', 'kept']);
      const b = await connectFeed('w-drop', ['dropped', 'kept']);

      expect(await fanOut('c-drop', 'dropped')).toEqual({
        sentTo: [a, b].sort(),
        readLinks: true,
      });

      await disconnectFrom(a);
      expect(await fanOut('c-drop', 'dropped')).toEqual({
        sentTo: [b],
        readLinks: true,
      });

      await disconnectFrom(b);
      expect(await fanOut('c-drop', 'dropped')).toEqual({
        sentTo: [],
        readLinks: false,
      });
      expect(await wsRepo.queryFeedEntityTypes('dropped')).toEqual([]);
      // The note is still there, unexpired.
      const [note] = await wsRepo.querySubscriptionsByKey(
        'SUB#FEEDTYPE#dropped',
      );
      expect(note.expiresAt).toBeGreaterThan(nowSeconds());
    });

    it('finds a live follower behind rows a failed $disconnect left to expire', async () => {
      await put({ PK: 'channel#c-stale', SK: 'workspace#w-stale' });
      await noteWithFollowers('stale');
      // More than one page of them, sorting ahead of any live connection.
      await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          put({
            PK: 'SUB#FEEDTYPE#stale#workspace',
            SK: `CONN#0-expired-${i}`,
            connectionId: `0-expired-${i}`,
            expiresAt: nowSeconds() - 60,
          }),
        ),
      );
      // A first page small enough to cost one read unit, then the rest of
      // the partition at once: only expired rows can be behind that page.
      const docClient = (
        wsRepo as unknown as {
          docClient: { send: (command: unknown) => Promise<unknown> };
        }
      ).docClient;
      const sent = vi.spyOn(docClient, 'send');
      expect(await fanOut('c-stale', 'stale')).toEqual({
        sentTo: [],
        readLinks: false,
      });
      const pages = sent.mock.calls
        .map(([command]) => (command as { input: Record<string, never> }).input)
        .filter(
          (input) =>
            input.ExpressionAttributeValues?.[':pk'] ===
            'SUB#FEEDTYPE#stale#workspace',
        )
        .map((input) => input.Limit);
      sent.mockRestore();
      expect(pages).toEqual([10, undefined]);

      const live = await connectFeed('w-stale', ['stale']);
      expect(await fanOut('c-stale', 'stale')).toEqual({
        sentTo: [live],
        readLinks: true,
      });
    });

    it('counts a type as followed when the check for a follower fails', async () => {
      await put({ PK: 'channel#c-fail', SK: 'workspace#w-fail' });
      await noteWithFollowers('fail-open');
      const live = await connectFeed('w-fail', ['fail-open']);
      const check = vi
        .spyOn(
          wsRepo as unknown as { hasFeedFollower: () => Promise<boolean> },
          'hasFeedFollower',
        )
        .mockRejectedValueOnce(new Error('throttled'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await fanOut('c-fail', 'fail-open')).toEqual({
          sentTo: [live],
          readLinks: true,
        });
        expect(warn).toHaveBeenCalled();
      } finally {
        check.mockRestore();
        warn.mockRestore();
      }
    });

    it('checks for a follower once per changed type for a batch', async () => {
      await noteWithFollowers('batched');
      await connectFeed('w-batched', ['batched']);
      const check = vi.spyOn(
        wsRepo as unknown as { hasFeedFollower: () => Promise<boolean> },
        'hasFeedFollower',
      );
      const batch = new Map<string, Promise<string[]>>();
      for (const channelId of ['c-b1', 'c-b2']) {
        await broadcastToFeedSubscribers(
          {} as never,
          wsRepo,
          'channel',
          channelId,
          'batched',
          message,
          batch,
        );
      }
      expect(check).toHaveBeenCalledTimes(1);
      check.mockRestore();
    });

    it('removes follower rows when a subscriber is closed, or the R1 index fails', async () => {
      const closed = await connectFeed('w-fol-close', ['fol-close'], 'staff-x');
      const unindexed = await connectFeed('w-fol-close', ['fol-close']);
      expect((await followers('fol-close')).sort()).toEqual(
        [closed, unindexed].sort(),
      );

      await container.websocketService.closeSubscriberConnections('staff-x');
      expect(await followers('fol-close')).toEqual([unindexed]);

      const lookUp = vi
        .spyOn(wsRepo, 'querySubscriptionsByConnectionId')
        .mockRejectedValue(new Error('no such index'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await disconnectFrom(unindexed);
      lookUp.mockRestore();
      warn.mockRestore();
      expect(await followers('fol-close')).toEqual([]);
    });

    it('removes follower rows when a connect loses a race with a close', async () => {
      const { data } = await issueTicket('workspace', 'w-fol-race', {
        subscriberId: 'staff-fol-race',
        feedTypes: ['fol-race'],
      });
      // The close runs after the connection record, before the follower rows.
      const addFeedFollowers = wsRepo.addFeedFollowers.bind(wsRepo);
      const midway = vi
        .spyOn(wsRepo, 'addFeedFollowers')
        .mockImplementation(async (...args) => {
          await container.websocketService.closeSubscriberConnections(
            'staff-fol-race',
          );
          return addFeedFollowers(...args);
        });

      const { statusCode } = await connectWith({ ticket: data.ticket });
      midway.mockRestore();

      expect(statusCode).toBe(401);
      expect(await followers('fol-race')).toEqual([]);
    });

    // A connection opened by a version that wrote no follower rows has a
    // note but no row, and lives up to 2 hours. A broadcast mustn't skip it.
    it('keeps the fan-out of a note an older version wrote until its connections can have closed', async () => {
      await put({ PK: 'channel#c-legacy', SK: 'workspace#w-legacy' });
      const start = Date.now();
      // An older version's connect: a note with no more than an expiry, and
      // a feed row, but no follower row.
      const olderConnect = () =>
        Promise.all([
          put({
            PK: 'SUB#FEEDTYPE#legacy',
            SK: 'workspace',
            expiresAt: Math.floor(Date.now() / 1000) + 2 * 60 * 60 + 5 * 60,
          }),
          put({
            PK: 'SUB#FEED#workspace#w-legacy',
            SK: 'CONN#older',
            connectionId: 'older',
            subscriptionType: 'feed',
            feedTypes: ['legacy'],
            expiresAt: Math.floor(Date.now() / 1000) + 2 * 60 * 60,
          }),
        ]);
      await olderConnect();

      // This version connects, and leaves.
      await disconnectFrom(await connectFeed('w-legacy', ['legacy']));
      expect(await followers('legacy')).toEqual([]);
      expect((await fanOut('c-legacy', 'legacy')).sentTo).toEqual(['older']);

      // 2 hours and 6 minutes on, API Gateway has closed the older
      // connection, and its $disconnect removed its feed row.
      vi.useFakeTimers({ toFake: ['Date'], now: start + 126 * 60 * 1000 });
      try {
        await wsRepo.deleteSubscription('SUB#FEED#workspace#w-legacy', 'older');
        const renewed = await connectFeed('w-legacy', ['legacy']);
        expect((await fanOut('c-legacy', 'legacy')).sentTo).toEqual([renewed]);
        await disconnectFrom(renewed);
        expect(await fanOut('c-legacy', 'legacy')).toEqual({
          sentTo: [],
          readLinks: false,
        });

        // An older version connecting again (mid-deploy, or after a
        // rollback) clears the note's mark, so its connection is found.
        await olderConnect();
        expect(await fanOut('c-legacy', 'legacy')).toEqual({
          sentTo: ['older'],
          readLinks: true,
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('broadcast', () => {
    const record = (pk: string, sk: string) => ({
      eventName: 'INSERT',
      dynamodb: { NewImage: { PK: { S: pk }, SK: { S: sk } } },
    });

    it('skips entity types the deployment does not broadcast, on either side of a relationship', async () => {
      process.env.WEBSOCKET_ENTITY_TYPES = 'workspace,channel';
      const readSubscriptions = vi.spyOn(wsRepo, 'querySubscriptionsByKey');

      await broadcast(container)({
        Records: [
          record('message#m1', '#METADATA#'),
          record('channel#c1', 'message#m1'),
        ],
      } as never);
      expect(readSubscriptions).not.toHaveBeenCalled();

      await broadcast(container)({
        Records: [record('channel#c1', 'workspace#w1')],
      } as never);
      expect(readSubscriptions).toHaveBeenCalled();
      readSubscriptions.mockRestore();
    });

    it('sends a deleted link as mutual.deleted with no data, to subscribers and feeds', async () => {
      // A workspace feed that follows messages, through channel c-del.
      await put({ PK: 'channel#c-del', SK: 'workspace#w-del' });
      const feed = await issueTicket('workspace', 'w-del', {
        subscriberId: 'staff-feed-del',
        feedTypes: ['message'],
      });
      const { connectionId: feedConnection } = await connectWith({
        ticket: feed.data.ticket,
      });
      // And a connection following the channel's message list.
      const sub = await issueTicket('workspace', 'w-other', {
        subscriberId: 'staff-sub-del',
        feedTypes: [],
        grants: {
          mutuals: [
            {
              byEntityType: 'channel',
              byEntityId: 'c-del',
              entityType: 'message',
            },
          ],
        },
      });
      const { connectionId: subConnection } = await connectWith({
        ticket: sub.data.ticket,
      });
      expect(
        await send(subConnection, 'subscribe', {
          byEntityType: 'channel',
          byEntityId: 'c-del',
          mutualEntityType: 'message',
        }),
      ).toBe(200);
      calls.length = 0;

      // A relationship delete: the record gains an expiresAt.
      const keys = { PK: { S: 'channel#c-del' }, SK: { S: 'message#m1' } };
      const data = { M: { text: { S: 'hello' } } };
      await broadcast(container)({
        Records: [
          {
            eventName: 'MODIFY',
            dynamodb: {
              Keys: keys,
              OldImage: { ...keys, data },
              NewImage: { ...keys, data, expiresAt: { N: '1797000000' } },
            },
          },
        ],
      } as never);

      const sent = calls
        .filter((c) => c.command === 'PostToConnection')
        .map((c) => ({
          to: c.input.ConnectionId,
          message: JSON.parse(c.input.Data as string),
        }));
      expect(sent.map((s) => s.to).sort()).toEqual(
        [feedConnection, subConnection].sort(),
      );
      for (const { message } of sent) {
        expect(message.type).toBe('mutual.deleted');
        expect(message.payload).toMatchObject({
          byEntityType: 'channel',
          byEntityId: 'c-del',
          mutualEntityType: 'message',
          entityId: 'm1',
        });
        expect(message.payload.data).toBeUndefined();
      }
    });

    // A broadcast sends what the HTTP API returns for the record, not the
    // stored item: no keys, index attributes or the link's copy of the other
    // side's data.
    it('sends the public shape of an entity and of a relationship', async () => {
      const { data } = await issueTicket('workspace', 'w-pub', {
        subscriberId: 'staff-pub',
        feedTypes: [],
        grants: {
          entityTypes: ['channel'],
          mutuals: [
            {
              byEntityType: 'channel',
              byEntityId: 'c-pub',
              entityType: 'message',
            },
          ],
        },
      });
      const { connectionId } = await connectWith({ ticket: data.ticket });
      expect(
        await send(connectionId, 'subscribe', { entityType: 'channel' }),
      ).toBe(200);
      expect(
        await send(connectionId, 'subscribe', {
          byEntityType: 'channel',
          byEntityId: 'c-pub',
          mutualEntityType: 'message',
        }),
      ).toBe(200);
      calls.length = 0;

      const at = '2026-12-23T00:00:00.000Z';
      const entityItem = marshall({
        PK: 'channel#c-pub',
        SK: '#METADATA#',
        R1PK: 'LIST#channel',
        entityType: 'channel',
        entityId: 'c-pub',
        data: { name: 'general' },
        createdAt: at,
        updatedAt: at,
      });
      const linkItem = marshall({
        PK: 'channel#c-pub',
        SK: 'message#m-pub',
        R1PK: 'message#m-pub',
        R1SK: 'channel#c-pub',
        R2PK: 'MUTUAL#mu-pub',
        byEntityType: 'channel',
        byEntityId: 'c-pub',
        byData: { name: 'general' },
        entityType: 'message',
        entityId: 'm-pub',
        mutualId: 'mu-pub',
        data: { text: 'hello' },
        mutualData: { pinned: true },
        createdAt: at,
        updatedAt: at,
        mutualUpdatedAt: at,
      });
      await broadcast(container)({
        Records: [
          { eventName: 'MODIFY', dynamodb: { NewImage: entityItem } },
          { eventName: 'MODIFY', dynamodb: { NewImage: linkItem } },
        ],
      } as never);

      const sent = calls
        .filter(
          (c) =>
            c.command === 'PostToConnection' &&
            c.input.ConnectionId === connectionId,
        )
        .map((c) => JSON.parse(c.input.Data as string));
      expect(
        sent.find((m) => m.type === 'entity.updated')?.payload.data,
      ).toEqual({
        entityType: 'channel',
        entityId: 'c-pub',
        data: { name: 'general' },
        createdAt: at,
        updatedAt: at,
      });
      expect(
        sent.find((m) => m.type === 'mutual.updated')?.payload.data,
      ).toEqual({
        byEntityType: 'channel',
        byEntityId: 'c-pub',
        entityType: 'message',
        entityId: 'm-pub',
        mutualId: 'mu-pub',
        data: { text: 'hello' },
        mutualData: { pinned: true },
        createdAt: at,
        updatedAt: at,
        mutualUpdatedAt: at,
      });
    });

    it('reads a subscription list once per change', async () => {
      const { data } = await issueTicket('workspace', 'w-once', {
        subscriberId: 'staff-once',
        feedTypes: [],
        grants: { entityTypes: ['channel'] },
      });
      const { connectionId } = await connectWith({ ticket: data.ticket });
      expect(
        await send(connectionId, 'subscribe', { entityType: 'channel' }),
      ).toBe(200);
      calls.length = 0;
      const readSubscriptions = vi.spyOn(wsRepo, 'querySubscriptionsByKey');

      await broadcast(container)({
        Records: [record('channel#c-once', '#METADATA#')],
      } as never);

      expect(readSubscriptions).toHaveBeenCalledTimes(1);
      expect(calls.map((c) => c.input.ConnectionId)).toContain(connectionId);
      readSubscriptions.mockRestore();
    });
  });
});
