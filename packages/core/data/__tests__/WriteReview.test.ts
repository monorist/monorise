import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type Entity as EntityType,
  defineEntity,
  defineMutual,
  mutual,
} from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as mutualHandler } from '../../processors/mutual-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// Writes through the real app, services, processor and table.
const TABLE = getTableName();
const db = createDynamoDbClient();
const publishEvent = vi.fn().mockResolvedValue(undefined);

const enrol = defineMutual({
  name: 'student-course',
  between: ['student', 'course'],
  asEntity: 'enrollment',
});
const membership = defineMutual({
  name: 'student-club',
  between: ['student', 'club'],
  data: z.object({ role: z.enum(['a', 'b']), note: z.string().optional() }),
});
const award = defineMutual({
  name: 'enrollment-badge',
  between: ['enrollment', 'badge'],
  asEntity: 'award',
});
const guildLink = defineMutual({
  name: 'student-guild',
  between: ['student', 'guild'],
  data: z.object({
    role: z.enum(['a', 'b']),
    tier: z.number().default(3),
  }),
});
const title = { title: z.string().optional() };

const entities = {
  account: defineEntity('account', {
    fields: {
      spent: z.number().default(0),
      budget: z.number().optional(),
      code: z.string().optional(),
      kind: z.string().default('basic'),
      status: z.string().default('draft'),
    },
    unique: ['code'],
    rules: {
      withinBudget: {
        fields: ['spent', 'budget'],
        check: ({ spent, budget }) =>
          budget === undefined || (spent ?? 0) <= budget,
        message: 'over budget',
      },
      leavesDraft: {
        fields: ['status'],
        on: ['update'],
        check: ({ status }) => status !== 'draft',
        message: 'no way back to draft',
      },
    },
  }),
  session: defineEntity('session', {
    fields: { name: z.string() },
    ttl: () => Math.floor(Date.now() / 1000) + 1000,
  }),
  student: defineEntity('student', {
    fields: { name: z.string().optional() },
    mutuals: {
      courseIds: mutual(enrol),
      clubIds: mutual(membership),
      guildIds: mutual(guildLink, {
        // As a config that passes on what's stored does.
        data: ({ current, sent }) => ({ ...current, ...sent }) as never,
      }),
    },
  }),
  course: defineEntity('course', {
    fields: { ...title, state: z.string().default('open') },
  }),
  guild: defineEntity('guild', { fields: title }),
  club: defineEntity('club', { fields: title }),
  badge: defineEntity('badge', { fields: title }),
  award: defineEntity('award', {
    fields: { points: z.number().default(0) },
    serverOnly: ['points'],
  }),
  enrollment: defineEntity('enrollment', {
    fields: {
      code: z.string().optional(),
      win: z
        .object({ from: z.number().optional(), to: z.number().optional() })
        .optional(),
    },
    immutable: ['code'],
    mutuals: { badgeIds: mutual(award) },
    rules: {
      inOrder: {
        fields: ['win'],
        check: ({ win }) =>
          win?.from === undefined || win.to === undefined || win.from <= win.to,
        message: 'win is out of order',
      },
    },
  }),
};

const container = new DependencyContainer({
  EntityConfig: entities as never,
  AllowedEntityTypes: Object.keys(entities) as never,
  EmailAuthEnabledEntities: [],
  tableName: TABLE,
});
Object.assign(container, { _publishEvent: publishEvent });
(
  container as unknown as { _instanceCache: Map<string, unknown> }
)._instanceCache.set('DynamoDB', db);

const app = new Hono();
app.route('/', setupCommonRoutes(container));
const send = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => undefined) };
};

const T = (name: string) => name as unknown as EntityType;
const linkOf = (student: string, type: string, id: string) => ({
  byEntityType: T('student'),
  byEntityId: student,
  entityType: T(type),
  entityId: id,
});
const updateStudent = (
  entityId: string,
  entityPayload: Record<string, unknown>,
  access: 'client' | 'server' = 'client',
) =>
  container.entityService.updateEntity({
    entityType: T('student'),
    entityId,
    entityPayload,
    access,
  });
const linkData = async (student: string, type: string, id: string) =>
  (
    await container.mutualService.getMutual({
      ...linkOf(student, type, id),
      consistentRead: true,
    })
  ).mutualData;
/** Runs the relationship events sent since the last call. */
const process = async () => {
  const events = publishEvent.mock.calls
    .map(([event]) => event)
    .filter(({ payload }) => payload.sent);
  publishEvent.mockClear();
  return mutualHandler(container)({
    Records: events.map(({ payload }, index) => ({
      messageId: `${index}`,
      body: JSON.stringify({ detail: payload }),
    })),
  } as never);
};

beforeAll(async () => {
  await createTestTable(TABLE, db);
  for (const id of ['s1', 's2', 's3', 's4', 's5', 's6']) {
    await send('PUT', `/entity/student/${id}`, { name: id });
  }
  await send('PUT', '/entity/course/c1', { title: 'c' });
  await send('PUT', '/entity/club/k1', { title: 'k' });
  publishEvent.mockClear();
}, 60000);
afterAll(() => deleteTestTable(TABLE, db), 60000);

describe('mutual data sent with a mutual field', () => {
  it("can't change an immutable field of a mutual stored as an entity", async () => {
    await container.mutualService.createMutual({
      ...linkOf('s1', 'course', 'c1'),
      mutualPayload: { code: 'first' },
      access: 'client',
    });
    const change = (code: string, access?: 'server') =>
      updateStudent(
        's1',
        { courseIds: [{ id: 'c1', data: { code } }] },
        access,
      );

    await expect(change('second')).rejects.toThrow("'code' can't be changed");
    await expect(change('first')).resolves.toBeDefined();

    publishEvent.mockClear();
    await change('second', 'server');
    await process();
    expect(await linkData('s1', 'course', 'c1')).toEqual({ code: 'second' });
  });

  it('is refused by the processor too, for a mutual made since the request', async () => {
    await updateStudent('s2', {
      courseIds: [{ id: 'c1', data: { code: 'mine' } }],
    });
    const { payload } = publishEvent.mock.calls
      .map(([event]) => event)
      .find((event) => event.payload.sent);
    expect(payload).toMatchObject({ access: 'client' });
    await container.mutualService.createMutual({
      ...linkOf('s2', 'course', 'c1'),
      mutualPayload: { code: 'theirs' },
    });
    // The mutual is older than the event, as its own write would leave it.
    payload.publishedAt = new Date(Date.now() + 1000).toISOString();

    expect((await process()).batchItemFailures).toHaveLength(1);
    expect(await linkData('s2', 'course', 'c1')).toEqual({ code: 'theirs' });
  });

  it('is checked on the rules of the entity it is stored as', async () => {
    await container.mutualService.createMutual({
      ...linkOf('s3', 'course', 'c1'),
      mutualPayload: {},
    });
    await expect(
      updateStudent('s3', {
        courseIds: [{ id: 'c1', data: { win: { from: 2, to: 1 } } }],
      }),
    ).rejects.toThrow('win is out of order');
  });

  it('needs what a new mutual needs, unless the mutual is kept', async () => {
    await expect(updateStudent('s4', { clubIds: ['k1'] })).rejects.toThrow(
      'role',
    );
    publishEvent.mockClear();
    await updateStudent('s4', { clubIds: [{ id: 'k1', data: { role: 'a' } }] });
    await process();
    await expect(
      updateStudent('s4', { clubIds: ['k1'] }),
    ).resolves.toBeDefined();
  });

  it('changes a kept mutual that holds a field its config no longer has', async () => {
    await send('PUT', '/entity/guild/g1', { title: 'g' });
    await updateStudent('s4', {
      guildIds: [{ id: 'g1', data: { role: 'a' } }],
    });
    await process();
    const { Items = [] } = await db.scan({ TableName: TABLE });
    for (const { PK, SK, mutualData } of Items) {
      if (mutualData?.M?.role?.S !== 'a') continue;
      await db.updateItem({
        TableName: TABLE,
        Key: { PK, SK },
        UpdateExpression: 'SET mutualData.legacy = :old',
        ExpressionAttributeValues: { ':old': { S: 'x' } },
      });
    }
    await updateStudent('s4', {
      guildIds: [{ id: 'g1', data: { role: 'b' } }],
    });
    const result = await process();

    expect(result?.batchItemFailures ?? []).toEqual([]);
    expect(await linkData('s4', 'guild', 'g1')).toMatchObject({ role: 'b' });
  });

  it('is checked at every level of mutuals stored as entities', async () => {
    await expect(
      container.mutualService.createMutual({
        ...linkOf('s5', 'course', 'c1'),
        mutualPayload: { badgeIds: [{ id: 'b1', data: { points: 9 } }] },
        access: 'client',
      }),
    ).rejects.toThrow('points');
  });
});

describe('a guarded number', () => {
  it('can still be changed when it holds more digits than are read', async () => {
    const path = '/entity/account/exact';
    await send('PUT', path, { spent: 100, budget: 500, status: 'live' });
    await send('POST', `${path}/adjust`, { spent: 0.1 + 0.2 });
    await send('POST', `${path}/adjust`, { spent: -0.3 });
    const { Item } = await db.getItem({
      TableName: TABLE,
      Key: { PK: { S: 'account#exact' }, SK: { S: '#METADATA#' } },
      ConsistentRead: true,
    });
    const stored = Item?.data.M?.spent.N;
    expect(stored).not.toBe('100');
    expect(Number(stored)).toBe(100);

    const statuses = [
      await send('POST', `${path}/adjust`, { spent: 1 }),
      await send('PATCH', path, { budget: 400 }),
      await send('PUT', path, { budget: 300 }),
      await send('POST', '/transaction', {
        operations: [
          {
            operation: 'adjustEntity',
            entityType: 'account',
            entityId: 'exact',
            adjustments: { spent: 1 },
          },
        ],
      }),
    ].map(({ status }) => status);
    expect(statuses).toEqual([200, 200, 200, 200]);
    // And is still checked.
    expect((await send('POST', `${path}/adjust`, { spent: 300 })).status).toBe(
      400,
    );
  });
});

describe('a kept mutual', () => {
  const guildEvent = (payload: Record<string, unknown>) =>
    mutualHandler(container)({
      Records: [
        {
          messageId: '0',
          body: JSON.stringify({
            detail: {
              byEntityType: 'student',
              byEntityId: 's3',
              entityType: 'guild',
              publishedAt: new Date(Date.now() + 1000).toISOString(),
              ...payload,
            },
          }),
        },
      ],
    } as never);

  it("isn't given defaults it was stored without, nor lost to a renamed mutual field", async () => {
    await send('PUT', '/entity/guild/g9', { title: 'g' });
    await container.mutualService.createMutual({
      ...linkOf('s3', 'guild', 'g9'),
      mutualPayload: { role: 'a' },
    });
    const key = { PK: { S: 'student#s3' }, SK: { S: 'guild#g9' } };
    await db.updateItem({
      TableName: TABLE,
      Key: key,
      UpdateExpression: 'REMOVE mutualData.tier',
    });

    // As sent before the upgrade: the mutual field's old name, and `customContext`.
    const failures = await guildEvent({
      field: 'guilds',
      mutualIds: ['g9'],
      customContext: {},
    });
    expect(failures).toEqual({ batchItemFailures: [] });
    const { Item } = await db.getItem({ TableName: TABLE, Key: key });
    expect(Item?.mutualData.M).toEqual({ role: { S: 'a' } });
    // One it drops is removed, so the mutual field was found.
    await send('PUT', '/entity/guild/g8', { title: 'g' });
    await container.mutualService.createMutual({
      ...linkOf('s3', 'guild', 'g8'),
      mutualPayload: { role: 'a' },
    });
    await guildEvent({ field: 'guilds', mutualIds: ['g9'] });
    expect(
      await container.mutualService.readLinkData(T('student'), 's3')(
        'guild',
        'g8',
      ),
    ).toBeUndefined();

    await guildEvent({
      field: 'guildIds',
      mutualIds: ['g9'],
      sent: { g9: { role: 'b' } },
      publishedAt: new Date(Date.now() + 2000).toISOString(),
    });
    const { Item: changed } = await db.getItem({ TableName: TABLE, Key: key });
    expect(changed?.mutualData.M).toEqual({ role: { S: 'b' } });
  });
});

describe('a mutual', () => {
  it("can't be stored as an entity without a mutual config", async () => {
    const { status, body } = await send(
      'POST',
      '/mutual/club/k1/course/c1?asEntity=enrollment',
      {},
    );
    expect([status, body.code]).toEqual([400, 'API_VALIDATION_ERROR']);
  });

  it("can't be stored as another entity than its config names", async () => {
    const { status, body } = await send(
      'POST',
      '/mutual/student/s6/club/k1?asEntity=badge',
      { title: 'no role' },
    );
    expect([status, body.code]).toEqual([400, 'API_VALIDATION_ERROR']);
  });

  it("can't be merged deeper than its rules are checked", async () => {
    await expect(
      container.mutualService.updateMutual({
        ...linkOf('s1', 'course', 'c1'),
        mutualPayload: { win: { to: 5 } },
        options: { maxObjectUpdateLevel: 3 },
      }),
    ).rejects.toThrow('maxObjectUpdateLevel');
  });

  it("is returned with its entity's defaults when it's made", async () => {
    await db.updateItem({
      TableName: TABLE,
      Key: { PK: { S: 'course#c1' }, SK: { S: '#METADATA#' } },
      UpdateExpression: 'REMOVE #data.#state',
      ExpressionAttributeNames: { '#data': 'data', '#state': 'state' },
    });
    const { body } = await send('POST', '/mutual/student/s6/course/c1', {});
    expect(body.data).toEqual({ title: 'c', state: 'open' });
  });
});

describe('a guarded write', () => {
  it('holds for a sum with more digits than a number has', async () => {
    await send('PUT', '/entity/account/sum', { spent: 1000.5, budget: 5000 });
    const adjust = (spent: number) =>
      container.entityService.adjustEntity({
        entityType: T('account'),
        entityId: 'sum',
        adjustments: { spent },
      });
    await adjust(1 / 3);
    await adjust(1);
    expect(
      (await send('PATCH', '/entity/account/sum', { budget: 6000 })).status,
    ).toBe(200);
    await expect(adjust(9000)).rejects.toThrow('over budget');
  });
});

describe('an upsert', () => {
  it('succeeds for every request that races to create one', async () => {
    const answers = await Promise.all(
      ['a', 'b', 'c'].map((kind) =>
        send('PUT', '/entity/account/race', { kind, code: 'one' }),
      ),
    );
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200]);
  });

  it('updates an entity that a lagging read misses', async () => {
    await send('PUT', '/entity/session/late', { name: 'a' });
    const getItem = db.getItem.bind(db);
    const lagging = vi
      .spyOn(db, 'getItem')
      .mockImplementation(((input: { ConsistentRead?: boolean }) =>
        input.ConsistentRead
          ? getItem(input as never)
          : Promise.resolve({})) as never);
    const { status, body } = await send('PUT', '/entity/session/late', {
      name: 'b',
    });
    lagging.mockRestore();
    expect([status, body.data]).toEqual([200, { name: 'b' }]);
  });

  it('checks the rules for updates only on one that exists', async () => {
    const put = () => send('PUT', '/entity/account/new', { status: 'draft' });
    expect((await put()).status).toBe(200);
    expect((await put()).status).toBe(400);
  });
});

it('fills defaults in what a change of a unique value returns', async () => {
  await db.putItem({
    TableName: TABLE,
    Item: {
      PK: { S: 'account#old' },
      SK: { S: '#METADATA#' },
      entityType: { S: 'account' },
      entityId: { S: 'old' },
      createdAt: { S: '2020-01-01T00:00:00.000Z' },
      updatedAt: { S: '2020-01-01T00:00:00.000Z' },
      data: { M: { code: { S: 'x' } } },
    },
  });
  const { body } = await send('PATCH', '/entity/account/old', { code: 'y' });
  expect(body.data).toMatchObject({ code: 'y', kind: 'basic', spent: 0 });
});
