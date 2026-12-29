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
import {
  type Entity as EntityType,
  defineEntity,
  defineMutual,
  mutual,
} from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import type { EntityConfigs } from '../../helpers/entity-config';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { createApiKeyAuth, parseApiKeys } from '../../middlewares/api-key-auth';
import { DependencyContainer } from '../../services/DependencyContainer';

// What each way to write an entity or a mutual accepts, over HTTP and in a
// transaction, and the relationship events it sends.
vi.setConfig({ testTimeout: 20_000 });

const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
// biome-ignore lint/suspicious/noExplicitAny: any event
const publishEvent = vi.fn(async (_: any) => undefined);
const type = (name: string) => name as unknown as EntityType;

const seat = defineMutual({
  name: 'event-guest',
  between: ['event', 'guest'],
  data: z.object({
    table: z.number().int(),
    meal: z.enum(['meat', 'fish']).default('fish'),
  }),
});

const EntityConfig = {
  event: defineEntity('event', {
    displayName: 'Event',
    fields: {
      title: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
      status: z.enum(['draft', 'live']).default('draft'),
      venue: z.object({ name: z.string(), city: z.string() }).optional(),
      score: z.number().default(0),
      code: z.string().optional(),
      sold: z.number().optional(),
      capacity: z.number().optional(),
    },
    serverOnly: ['score'],
    immutable: ['code'],
    mutuals: {
      hostIds: mutual('host', { required: true, min: 1, max: 2 }),
      guestIds: mutual(seat),
    },
    rules: {
      endsAfterStart: {
        fields: ['startsAt', 'endsAt'],
        check: ({ startsAt, endsAt }) => endsAt > startsAt,
        message: 'ends before it starts',
        path: 'endsAt',
      },
      notOversold: {
        fields: ['sold', 'capacity'],
        check: ({ sold, capacity }) =>
          capacity === undefined || (sold ?? 0) <= capacity,
        message: 'oversold',
      },
    },
  }),
  host: defineEntity('host', {
    displayName: 'Host',
    fields: { name: z.string().optional() },
  }),
  // Its mutual field names the target alone: the mutual is declared on the event.
  guest: defineEntity('guest', {
    displayName: 'Guest',
    fields: { name: z.string().optional() },
    mutuals: { eventIds: mutual('event') },
  }),
} as unknown as EntityConfigs;

const container = new DependencyContainer({
  EntityConfig,
  AllowedEntityTypes: ['event', 'host', 'guest'].map(type),
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', client);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = publishEvent;

const everything = { read: '*', create: '*', update: '*' };
const policies = {
  app: {
    entities: {
      event: { ...everything, mutuals: { host: 'write', guest: 'write' } },
      guest: { ...everything, mutuals: { event: 'write' } },
      host: 'read',
    },
  },
};
const API_KEYS = JSON.stringify({ full: ['server'], app: ['client'] });
const app = new Hono()
  .use(
    createApiKeyAuth(
      parseApiKeys(API_KEYS, ['full', 'app']),
      policies as never,
    ),
  )
  .route('/', setupCommonRoutes(container));

const send = async (
  key: 'server' | 'client',
  method: string,
  path: string,
  body?: unknown,
) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: any response
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as any };
};

const valid = {
  title: 'Gala',
  startsAt: '2026-01-01',
  endsAt: '2026-01-02',
  hostIds: ['h1'],
};
let count = 0;
const create = async (more: object = {}) => {
  const id = `e${count++}`;
  await container.entityService.createEntity({
    entityType: type('event'),
    entityId: id,
    entityPayload: { ...valid, ...more },
  } as never);
  publishEvent.mockClear();
  return id;
};
const read = async (id: string) =>
  (
    await container.entityRepository.getEntity(type('event'), id, {
      consistentRead: true,
    })
  ).data;
const relationEvents = () =>
  publishEvent.mock.calls
    .map(([{ event, payload }]) => ({ type: event.DetailType, ...payload }))
    .filter((event) => event.type.startsWith('entity-mutual-to-'));

beforeAll(async () => {
  await createTestTable(TABLE_NAME, client);
}, 60000);
afterAll(async () => {
  await deleteTestTable(TABLE_NAME, client);
}, 60000);
beforeEach(() => publishEvent.mockClear());

// Each answers alike, whichever way the write comes.
type Key = 'server' | 'client';
const creates = {
  POST: (key: Key, body: object) => send(key, 'POST', '/entity/event', body),
  'PUT of a new id': (key: Key, body: object) =>
    send(key, 'PUT', `/entity/event/e${count++}`, body),
  'a transaction': (key: Key, payload: object) =>
    send(key, 'POST', '/transaction', {
      operations: [
        {
          operation: 'createEntity',
          entityType: 'event',
          entityId: `e${count++}`,
          payload,
        },
      ],
    }),
};
const updates = {
  PATCH: (key: Key, id: string, body: object) =>
    send(key, 'PATCH', `/entity/event/${id}`, body),
  'PUT of an existing id': (key: Key, id: string, body: object) =>
    send(key, 'PUT', `/entity/event/${id}`, body),
  'a transaction': (key: Key, id: string, payload: object) =>
    send(key, 'POST', '/transaction', {
      operations: [
        {
          operation: 'updateEntity',
          entityType: 'event',
          entityId: id,
          payload,
        },
      ],
    }),
};

describe.each(Object.entries(creates))('a create by %s', (_way, write) => {
  it('fills in defaults, and sends an event for each mutual field named', async () => {
    const { status } = await write('client', valid);
    expect(status).toBeLessThan(300);

    const [event, ...others] = relationEvents();
    expect(others).toEqual([]);
    expect(event).toMatchObject({
      field: 'hostIds',
      entityType: 'host',
      mutualIds: ['h1'],
    });
    expect(await read(event.byEntityId)).toEqual({
      title: 'Gala',
      startsAt: '2026-01-01',
      endsAt: '2026-01-02',
      status: 'draft',
      score: 0,
    });
  });

  it.each([
    ['lacks a required field', { ...valid, title: undefined }, 'title'],
    [
      'lacks a required mutual field',
      { ...valid, hostIds: undefined },
      'hostIds',
    ],
    ['sends more than max', { ...valid, hostIds: ['a', 'b', 'c'] }, 'hostIds'],
    ['sends fewer than min', { ...valid, hostIds: [] }, 'hostIds'],
    ['has a field that is not declared', { ...valid, colour: 'red' }, null],
    ['breaks a rule', { ...valid, endsAt: '2025-01-01' }, 'endsAt'],
    [
      'sends mutual data the mutual refuses',
      { ...valid, guestIds: [{ id: 'g1', data: { table: 'x' } }] },
      'guestIds',
    ],
    [
      'lacks mutual data the mutual requires',
      { ...valid, guestIds: ['g1'] },
      'guestIds',
    ],
  ])('is refused when it %s', async (_what, body, field) => {
    const { status, body: answer } = await write('server', body);
    expect(status).toBe(400);
    expect(answer.code).toBe('API_VALIDATION_ERROR');
    if (field) {
      expect(Object.keys(answer.details.fieldErrors)).toContain(field);
    }
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('lets only the server set a serverOnly field', async () => {
    expect((await write('client', { ...valid, score: 9 })).status).toBe(400);
    expect((await write('server', { ...valid, score: 9 })).status).toBeLessThan(
      300,
    );
    expect(await read(relationEvents()[0].byEntityId)).toMatchObject({
      score: 9,
    });
  });
});

describe.each(Object.entries(updates))('an update by %s', (_way, write) => {
  it('writes only what it names, and sends no event for a mutual field left out', async () => {
    const id = await create({ status: 'live' });
    const { status } = await write('client', id, { title: 'Ball' });
    expect(status).toBe(200);
    // Not its default over what's stored.
    expect(await read(id)).toMatchObject({ title: 'Ball', status: 'live' });
    expect(relationEvents()).toEqual([]);
  });

  it('sends an event for a mutual field it names, its mutuals’ data apart', async () => {
    const id = await create();
    const { status } = await write('client', id, {
      hostIds: ['h1'],
      guestIds: [{ id: 'g2', data: { table: 4 } }],
    });
    expect(status).toBe(200);
    expect(relationEvents()).toMatchObject([
      { field: 'hostIds', mutualIds: ['h1'], sent: {} },
      {
        field: 'guestIds',
        mutualIds: ['g2'],
        sent: { g2: { table: 4 } },
      },
    ]);
    expect(await read(id)).not.toHaveProperty('guestIds');
  });

  it('refuses a new mutual without the data it needs, and writes nothing', async () => {
    const id = await create();
    const before = await read(id);
    const { status } = await write('client', id, { guestIds: ['g1'] });
    expect(status).toBe(400);
    expect(await read(id)).toEqual(before);
    expect(relationEvents()).toEqual([]);
  });

  it('takes as many as max', async () => {
    const id = await create();
    const { status } = await write('client', id, { hostIds: ['h1', 'h2'] });
    expect(status).toBe(200);
  });

  it('sends an event for an empty list, which removes the mutuals', async () => {
    const id = await create();
    expect((await write('client', id, { guestIds: [] })).status).toBe(200);
    expect(relationEvents()).toMatchObject([
      { field: 'guestIds', mutualIds: [] },
    ]);
  });

  it.each([
    ['has a field of the wrong type', { title: 1 }],
    ['has a mutual field of the wrong type', { hostIds: 'h1' }],
    ['sends more than max', { hostIds: ['a', 'b', 'c'] }],
    ['sends fewer than min', { hostIds: [] }],
    ['has a nested object that is not whole', { venue: { name: 'Hall' } }],
    ['has a field that is not declared', { colour: 'red' }],
    ['breaks a rule with a stored field', { endsAt: '2025-01-01' }],
    ['breaks a rule with the other field', { startsAt: '2027-01-01' }],
    [
      'sends mutual data the mutual refuses',
      { guestIds: [{ id: 'g1', data: { table: 'x' } }] },
    ],
  ])('is refused when it %s, and writes nothing', async (_what, body) => {
    const id = await create();
    const before = await read(id);
    const { status, body: answer } = await write('server', id, body);
    expect(status).toBe(400);
    expect(answer.code).toBe('API_VALIDATION_ERROR');
    expect(await read(id)).toEqual(before);
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('lets only the server change a serverOnly field', async () => {
    const id = await create();
    expect((await write('client', id, { score: 9 })).status).toBe(400);
    expect((await write('server', id, { score: 9 })).status).toBe(200);
    expect(await read(id)).toMatchObject({ score: 9 });
  });

  it('refuses a change to an immutable field, not the value it has', async () => {
    const id = await create({ code: 'A' });
    const same = await write('client', id, { code: 'A', title: 'Ball' });
    expect(same.status).toBe(200);
    expect((await write('client', id, { code: 'B' })).status).toBe(400);
    expect(await read(id)).toMatchObject({ code: 'A', title: 'Ball' });
  });
});

describe('a PATCH', () => {
  it.each([
    ['is empty', {}],
    ['names nothing the entity has', { colour: 'red' }],
  ])('is refused when it %s', async (_what, body) => {
    const id = await create();
    expect(
      (await send('server', 'PATCH', `/entity/event/${id}`, body)).status,
    ).toBe(400);
  });
});

describe('a PUT', () => {
  it('refuses a $condition, rather than writing without it', async () => {
    const { status, body } = await send('server', 'PUT', '/entity/event/none', {
      ...valid,
      $condition: 'any',
    });
    expect(status).toBe(400);
    expect(body.message).toContain('$condition');
  });
});

describe('an adjustment', () => {
  it('is refused by a rule on the field, however many race', async () => {
    const id = await create({ sold: 0, capacity: 3 });
    const answers = await Promise.all(
      Array.from({ length: 4 }, () =>
        send('server', 'POST', `/entity/event/${id}/adjust`, { sold: 2 }),
      ),
    );
    const stored = await read(id);
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(stored.sold).toBe(2);
  });
});

describe('an entity stored before a field was added', () => {
  it('has its default wherever it is read, and is not written with it', async () => {
    const id = await create();
    const Key = { PK: { S: `event#${id}` }, SK: { S: '#METADATA#' } };
    await client.updateItem({
      TableName: TABLE_NAME,
      Key,
      UpdateExpression: 'REMOVE #data.#status',
      ExpressionAttributeNames: { '#data': 'data', '#status': 'status' },
    });
    const stored = async () =>
      (
        await client.getItem({
          TableName: TABLE_NAME,
          Key,
          ConsistentRead: true,
        })
      ).Item?.data.M ?? {};

    const path = `/entity/event/${id}`;
    const fetched = await send('client', 'GET', `${path}?latest=true`);
    expect(fetched.body.data.status).toBe('draft');
    const patched = await send('client', 'PATCH', path, { title: 'Ball' });
    expect(patched.body.data).toMatchObject({ title: 'Ball', status: 'draft' });
    expect(await stored()).not.toHaveProperty('status');

    // A rule's guard compares the raw value.
    expect(
      (await send('client', 'PATCH', path, { endsAt: '2026-03-01' })).status,
    ).toBe(200);
    expect(await stored()).not.toHaveProperty('status');
  });
});

describe('a mutual written directly', () => {
  const link = (from: 'event' | 'guest') => {
    const to = from === 'event' ? 'guest' : 'event';
    return async (method: string, body: object) => {
      await send('server', 'PUT', '/entity/guest/g', { name: 'G' });
      const id = await create();
      const [by, other] = from === 'event' ? [id, 'g'] : ['g', id];
      const path = `/mutual/${from}/${by}/${to}/${other}`;
      if (method === 'PATCH') {
        const made = await send('server', 'POST', path, { table: 1 });
        expect(made.status).toBeLessThan(300);
      }
      const answer = await send('server', method, path, body);
      const stored = await send('server', 'GET', path);
      return { status: answer.status, data: stored.body.mutualData };
    };
  };

  // Either type can come first, though only the event declares the mutual.
  it.each(['event', 'guest'] as const)(
    'has its data checked from the %s',
    async (from) => {
      const write = link(from);
      expect(await write('POST', { table: 2 })).toMatchObject({
        data: { table: 2, meal: 'fish' },
      });
      expect((await write('POST', { table: 'x' })).status).toBe(400);
      expect((await write('POST', {})).status).toBe(400);
      expect((await write('PATCH', { meal: 'steak' })).status).toBe(400);
      expect(await write('PATCH', { meal: 'meat' })).toEqual({
        status: 200,
        data: { table: 1, meal: 'meat' },
      });
      // No default over what's stored.
      expect(await write('PATCH', { table: 7 })).toMatchObject({
        data: { table: 7, meal: 'fish' },
      });
    },
  );

  it('checks data sent through a mutual field that names its target alone', async () => {
    const { status } = await send('server', 'POST', '/entity/guest', {
      eventIds: [{ id: 'e1', data: { table: 'x' } }],
    });
    expect(status).toBe(400);
  });

  it('takes any data for a pair with no mutual declared', async () => {
    const id = await create();
    await send('server', 'PUT', '/entity/host/h', { name: 'H' });
    const { status } = await send(
      'server',
      'POST',
      `/mutual/event/${id}/host/h`,
      { anything: 1 },
    );
    expect(status).toBeLessThan(300);
  });
});
