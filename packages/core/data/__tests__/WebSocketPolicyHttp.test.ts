import { marshall } from '@aws-sdk/util-dynamodb';
import { Hono } from 'hono';
import {
  afterAll,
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
  connect,
} from '../../processors/websocket-processor';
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

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const TYPES = ['workspace', 'channel', 'invoice'];

const entity = (name: string, linkedTo: string[] = []) =>
  createEntityConfig({
    name,
    displayName: name,
    baseSchema: z.object({ name: z.string(), secret: z.string() }).partial(),
    mutual: {
      mutualSchema: z.object({}),
      mutualFields: Object.fromEntries(
        linkedTo.map((to) => [`${to}Ids`, { entityType: to as never }]),
      ),
    },
  });

const createContainer = (policies: object) => {
  const container = new DependencyContainer({
    EntityConfig: {
      workspace: entity('workspace', ['channel', 'invoice']),
      channel: entity('channel'),
      invoice: entity('invoice'),
    } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
    AllowedEntityTypes: TYPES as unknown as EntityType[],
    EmailAuthEnabledEntities: [],
    ApiKeyPolicies: policies as never,
    tableName: TABLE_NAME,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test injection
  (container as any)._instanceCache.set('DynamoDB', dynamodbClient);
  return container;
};

const container = createContainer({
  client: {
    entities: {
      workspace: {
        read: ['name'],
        mutuals: { channel: { read: ['role'] } },
      },
      channel: { read: ['name'], list: true },
    },
  },
  // Reads channels, but neither lists them nor a workspace's.
  'by-id': {
    entities: { workspace: { read: ['name'] }, channel: { read: ['name'] } },
  },
});
const app = new Hono().route('/', setupCommonRoutes(container));

const issueTicket = async (entityId: string, body: object) => {
  const res = await app.request(`/ws/ticket/workspace/${entityId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};

let connections = 0;
const connectTo = async (entityId: string, body: object) => {
  const connectionId = `policy-${Date.now()}-${connections++}`;
  const { data } = await issueTicket(entityId, body);
  const result = await connect(container)({
    requestContext: { connectionId },
    queryStringParameters: { ticket: data.ticket },
  } as never);
  expect(result).toMatchObject({ statusCode: 200 });
  return connectionId;
};

const subscribe = (connectionId: string, payload: object) =>
  $default(container)({
    requestContext: { connectionId },
    body: JSON.stringify({ action: 'subscribe', id: 'm1', payload }),
  } as never);

const at = '2026-12-23T00:00:00.000Z';
const entityItem = (type: string, id: string) => ({
  PK: `${type}#${id}`,
  SK: '#METADATA#',
  entityType: type,
  entityId: id,
  data: { name: 'n', secret: 's' },
  createdAt: at,
  updatedAt: at,
});
const linkItem = (id: string, type: string) => ({
  PK: `workspace#${id}`,
  SK: `${type}#x`,
  byEntityType: 'workspace',
  byEntityId: id,
  byData: {},
  entityType: type,
  entityId: 'x',
  mutualId: 'mu',
  data: { name: 'n', secret: 's' },
  mutualData: { role: 'r', note: 'private' },
  createdAt: at,
  updatedAt: at,
  mutualUpdatedAt: at,
});

const change = async (
  items: Record<string, unknown>[],
  { from = container, eventName = 'MODIFY' } = {},
) => {
  calls.length = 0;
  const image = eventName === 'REMOVE' ? 'OldImage' : 'NewImage';
  await broadcast(from)({
    Records: items.map((item) => ({
      eventName,
      dynamodb: { [image]: marshall(item) },
    })),
  } as never);
};

const received = (connectionId: string) =>
  calls
    .filter((c) => c.input.ConnectionId === connectionId)
    .map((c) => JSON.parse(c.input.Data as string));
const fields = (connectionId: string) =>
  received(connectionId).map(({ type, payload }) => ({
    type,
    of: payload.mutualEntityType ?? payload.entityType,
    data: payload.data?.data,
    ...(payload.data?.mutualData && { mutualData: payload.data.mutualData }),
  }));

describe('a ticket that names an API key policy', () => {
  beforeAll(async () => {
    process.env.WEBSOCKET_MANAGEMENT_ENDPOINT = 'https://ws.example.test';
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);
  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);
  beforeEach(() => gone.clear());

  const everything = (id: string) => [
    entityItem('workspace', id),
    linkItem(id, 'channel'),
    linkItem(id, 'invoice'),
  ];
  const unmasked = { name: 'n', secret: 's' };

  it('masks its feed, and leaves out what the policy cannot read', async () => {
    const all = { feedTypes: TYPES };
    const scoped = await connectTo('w1', { ...all, policy: 'client' });
    const full = await connectTo('w1', all);
    await change(everything('w1'));

    expect(fields(scoped)).toEqual([
      { type: 'entity.updated', of: 'workspace', data: { name: 'n' } },
      {
        type: 'mutual.updated',
        of: 'channel',
        data: { name: 'n' },
        mutualData: { role: 'r' },
      },
    ]);
    // As before, without a policy.
    const mutualData = { role: 'r', note: 'private' };
    expect(fields(full)).toEqual([
      { type: 'entity.updated', of: 'workspace', data: unmasked },
      { type: 'mutual.updated', of: 'channel', data: unmasked, mutualData },
      { type: 'mutual.updated', of: 'invoice', data: unmasked, mutualData },
    ]);
  });

  it('says nothing of a deleted record the policy cannot read', async () => {
    const scoped = await connectTo('w2', {
      feedTypes: TYPES,
      policy: 'client',
    });
    await change(everything('w2'), { eventName: 'REMOVE' });

    expect(received(scoped).map((m) => m.type)).toEqual([
      'entity.deleted',
      'mutual.deleted',
    ]);
    expect(received(scoped)[1].payload.mutualEntityType).toBe('channel');
  });

  it('masks the subscriptions its grants allow', async () => {
    const link = { byEntityType: 'workspace', byEntityId: 'w3' };
    const scoped = await connectTo('elsewhere', {
      policy: 'client',
      grants: {
        entityTypes: ['channel', 'invoice'],
        mutuals: [
          { ...link, entityType: 'channel' },
          { ...link, entityType: 'invoice' },
        ],
      },
    });
    for (const type of ['channel', 'invoice']) {
      await subscribe(scoped, { entityType: type });
      await subscribe(scoped, { ...link, mutualEntityType: type });
    }
    await change([
      entityItem('channel', 'c'),
      entityItem('invoice', 'i'),
      linkItem('w3', 'channel'),
      linkItem('w3', 'invoice'),
    ]);

    expect(fields(scoped)).toEqual([
      { type: 'entity.updated', of: 'channel', data: { name: 'n' } },
      {
        type: 'mutual.updated',
        of: 'channel',
        data: { name: 'n' },
        mutualData: { role: 'r' },
      },
    ]);
  });

  it('does not follow a whole type the policy cannot list', async () => {
    const connection = async (policy: string) => {
      const id = await connectTo('elsewhere', {
        policy,
        grants: { entityTypes: ['channel'] },
      });
      await subscribe(id, { entityType: 'channel' });
      return id;
    };
    const lists = await connection('client');
    const byId = await connection('by-id');
    await change([entityItem('channel', 'c9')]);
    await change([entityItem('channel', 'c9')], { eventName: 'REMOVE' });

    expect(received(lists)).toHaveLength(1);
    expect(received(byId)).toEqual([]);
  });

  it('says nothing of a linked record when the policy cannot read the link', async () => {
    const link = {
      PK: 'channel#c7',
      SK: 'workspace#w7',
      R1PK: 'workspace#w7',
      R1SK: 'channel#c7',
      byEntityType: 'channel',
      byEntityId: 'c7',
      entityType: 'workspace',
      entityId: 'w7',
      mutualId: 'm7',
      data: {},
      mutualData: {},
      createdAt: at,
      updatedAt: at,
      mutualUpdatedAt: at,
    };
    await dynamodbClient.putItem({
      TableName: TABLE_NAME,
      Item: marshall(link),
    });
    const all = { feedTypes: TYPES };
    const reads = await connectTo('w7', { ...all, policy: 'client' });
    const byId = await connectTo('w7', { ...all, policy: 'by-id' });
    await change([entityItem('channel', 'c7')]);

    expect(received(reads)).toHaveLength(1);
    expect(received(byId)).toEqual([]);
    // Its own entity needs no relationship.
    await change([entityItem('workspace', 'w7')]);
    expect(received(byId)).toHaveLength(1);
  });

  it('follows by default only the types the policy can read', async () => {
    expect((await issueTicket('w4', {})).data.feedTypes.sort()).toEqual([
      'channel',
      'invoice',
    ]);
    expect((await issueTicket('w4', { policy: 'client' })).data).toMatchObject({
      feedTypes: ['channel'],
      policy: 'client',
    });
    expect(
      (await issueTicket('w4', { policy: 'by-id' })).data.feedTypes,
    ).toEqual([]);
    expect(
      (await issueTicket('w4', { policy: 'client', feedTypes: TYPES })).data
        .feedTypes,
    ).toEqual(['workspace', 'channel']);
  });

  it('refuses a policy the project does not define', async () => {
    for (const policy of ['nope', 'toString', 'full']) {
      expect(await issueTicket('w5', { policy })).toMatchObject({
        status: 400,
        data: { code: 'API_VALIDATION_ERROR' },
      });
    }
  });

  it.each([
    ['is gone', {}],
    ['no longer fits the entities', { client: { entities: { gone: 'read' } } }],
  ])('sends nothing once the policy %s', async (_when, policies) => {
    const scoped = await connectTo('w6', {
      feedTypes: TYPES,
      policy: 'client',
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await change(everything('w6'), { from: createContainer(policies) });

    expect(received(scoped)).toEqual([]);
  });
});
