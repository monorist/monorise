import type { EventBridgeEvent } from 'aws-lambda';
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
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as tagHandler } from '../../processors/tag-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// An upsert validates, stores and tags an entity as create and update do.
const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const publishEvent = vi.fn().mockResolvedValue(undefined);

const BOOKING = 'booking' as unknown as EntityType;
const MEMO = 'memo' as unknown as EntityType;
const TASK = 'task' as unknown as EntityType;
const PROJECT = 'project' as unknown as EntityType;
const TICKET = 'ticket' as unknown as EntityType;
const FORM = 'form' as unknown as EntityType;
const JOB = 'job' as unknown as EntityType;

const endsAfterStart = (schema: z.ZodObject<z.ZodRawShape>) =>
  schema.refine(
    (data) => !data.startsAt || !data.endsAt || data.endsAt >= data.startsAt,
    { message: 'endsAt is before startsAt', path: ['endsAt'] },
  );

const EntityConfig = {
  // createSchema names fewer fields than baseSchema, and the type has an
  // effect and a tag.
  [BOOKING]: createEntityConfig({
    name: 'booking',
    displayName: 'Booking',
    baseSchema: z
      .object({
        title: z.string(),
        startsAt: z.string(),
        endsAt: z.string(),
        status: z.enum(['open', 'closed']),
        notes: z.string(),
      })
      .partial(),
    createSchema: z.object({
      title: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
    }),
    effect: endsAfterStart,
    tags: [
      {
        name: 'status',
        processor: (entity) =>
          entity.data.status ? [{ group: entity.data.status as string }] : [],
      },
    ],
  }),
  [MEMO]: createEntityConfig({
    name: 'memo',
    displayName: 'Memo',
    baseSchema: z.object({ text: z.string() }).partial(),
  }),
  // A relationship required only on create, and an effect.
  [TASK]: createEntityConfig({
    name: 'task',
    displayName: 'Task',
    baseSchema: z.object({ title: z.string(), priority: z.number() }).partial(),
    createSchema: z.object({ title: z.string() }),
    effect: (schema) =>
      schema.refine((data) => !data.priority || data.priority <= 5, {
        message: 'priority is above 5',
        path: ['priority'],
      }),
    mutual: {
      mutualSchema: z.object({ projectIds: z.string().array() }).partial(),
      createMutualSchema: z.object({ projectIds: z.string().array() }),
      mutualFields: { projectIds: { entityType: PROJECT } },
    },
  }),
  [PROJECT]: createEntityConfig({
    name: 'project',
    displayName: 'Project',
    baseSchema: z.object({ name: z.string() }).partial(),
  }),
  // A baseSchema that isn't .partial(), with a default on a field
  // createSchema leaves out.
  [TICKET]: createEntityConfig({
    name: 'ticket',
    displayName: 'Ticket',
    baseSchema: z.object({
      title: z.string(),
      status: z.enum(['open', 'closed']).default('open'),
    }),
    createSchema: z.object({ title: z.string() }),
  }),
  // A baseSchema that isn't .partial(), requiring a field createSchema
  // leaves out.
  [FORM]: createEntityConfig({
    name: 'form',
    displayName: 'Form',
    baseSchema: z.object({ title: z.string(), owner: z.string() }),
    createSchema: z.object({ title: z.string() }),
  }),
  // An effect that reads a relationship only create requires, without
  // checking it's there.
  [JOB]: createEntityConfig({
    name: 'job',
    displayName: 'Job',
    baseSchema: z.object({ title: z.string() }).partial(),
    createSchema: z.object({ title: z.string() }),
    effect: (schema) =>
      schema.refine((data) => data.projectIds.length <= 3, {
        message: 'at most 3 projects',
        path: ['projectIds'],
      }),
    mutual: {
      mutualSchema: z.object({ projectIds: z.string().array() }).partial(),
      createMutualSchema: z.object({ projectIds: z.string().array() }),
      mutualFields: { projectIds: { entityType: PROJECT } },
    },
  }),
} as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>;

const container = new DependencyContainer({
  EntityConfig,
  AllowedEntityTypes: [BOOKING, MEMO, TASK, PROJECT, TICKET, FORM, JOB],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = publishEvent;

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const send = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json as Record<string, unknown> };
};

const upsertedEvents = () =>
  publishEvent.mock.calls
    .map(([e]) => e)
    .filter((e) => e.event.DetailType === 'entity-upserted');

const booking = {
  title: 'Planning',
  startsAt: '2026-03-01',
  endsAt: '2026-03-02',
};

describe('upsert over HTTP, as create and update', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  beforeEach(() => publishEvent.mockClear());

  describe("the type's effect", () => {
    it('refuses an insert the effect refuses, as create does', async () => {
      const res = await send('PUT', `/entity/${BOOKING}/b-effect-insert`, {
        ...booking,
        endsAt: '2026-02-01',
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'API_VALIDATION_ERROR',
        details: { fieldErrors: { endsAt: ['endsAt is before startsAt'] } },
      });

      const read = await send(
        'GET',
        `/entity/${BOOKING}/b-effect-insert?latest=true`,
      );
      expect(read.status).toBe(404);
      expect(upsertedEvents()).toHaveLength(0);
    });

    it('refuses an overwrite the effect refuses, and keeps the entity', async () => {
      const path = `/entity/${BOOKING}/b-effect-overwrite`;
      expect((await send('PUT', path, booking)).status).toBe(200);

      const res = await send('PUT', path, { ...booking, endsAt: '2026-02-01' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'API_VALIDATION_ERROR' });

      const read = await send('GET', `${path}?latest=true`);
      expect(read.body).toMatchObject({ data: { endsAt: '2026-03-02' } });
    });

    it('applies it with a relationship required only on create', async () => {
      const path = `/entity/${TASK}/t-effect`;

      // Insert: the relationship is required, and the effect applies.
      expect((await send('PUT', path, { title: 'Draft' })).status).toBe(400);
      expect(
        (
          await send('PUT', path, {
            title: 'Draft',
            priority: 9,
            projectIds: ['p-1'],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await send('PUT', path, {
            title: 'Draft',
            priority: 2,
            projectIds: ['p-1'],
          })
        ).status,
      ).toBe(200);

      // Overwrite: the relationship isn't required, and the effect applies.
      const renamed = await send('PUT', path, { title: 'Final', priority: 3 });
      expect(renamed.status).toBe(200);
      expect(renamed.body).toMatchObject({
        data: { title: 'Final', priority: 3 },
      });
      const refused = await send('PUT', path, { title: 'Final', priority: 9 });
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({
        details: { fieldErrors: { priority: ['priority is above 5'] } },
      });
    });

    it('answers 400, not 500, when the effect throws on an overwrite', async () => {
      const path = `/entity/${JOB}/j-throws`;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(
        (await send('PUT', path, { title: 'First', projectIds: ['p-1'] }))
          .status,
      ).toBe(200);

      // The overwrite leaves out projectIds, which the effect reads.
      const res = await send('PUT', path, { title: 'Second' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'API_VALIDATION_ERROR',
        details: {
          formErrors: [expect.stringContaining('effect')],
        },
      });
      const read = await send('GET', `${path}?latest=true`);
      expect(read.body).toMatchObject({ data: { title: 'First' } });

      // A refusal by the effect itself is answered as before.
      const refused = await send('PUT', path, {
        title: 'Second',
        projectIds: ['p-1', 'p-2', 'p-3', 'p-4'],
      });
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({
        details: { fieldErrors: { projectIds: ['at most 3 projects'] } },
      });
      warn.mockRestore();
    });
  });

  describe('fields only baseSchema names', () => {
    it('keeps them on insert and on overwrite', async () => {
      const path = `/entity/${BOOKING}/b-fields`;

      const inserted = await send('PUT', path, {
        ...booking,
        status: 'open',
        notes: 'first',
      });
      expect(inserted.status).toBe(200);
      expect(inserted.body).toMatchObject({
        data: { ...booking, status: 'open', notes: 'first' },
      });

      const overwritten = await send('PUT', path, {
        ...booking,
        status: 'closed',
        notes: 'second',
      });
      expect(overwritten.status).toBe(200);
      expect(overwritten.body).toMatchObject({
        data: { status: 'closed', notes: 'second' },
      });

      const read = await send('GET', `${path}?latest=true`);
      expect(read.body).toMatchObject({
        data: { ...booking, status: 'closed', notes: 'second' },
      });
    });

    it('validates them against baseSchema', async () => {
      const res = await send('PUT', `/entity/${BOOKING}/b-bad-status`, {
        ...booking,
        status: 'pending',
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        details: { fieldErrors: { status: expect.any(Array) } },
      });
    });

    it("doesn't write a default over a stored value on overwrite", async () => {
      const path = `/entity/${TICKET}/tk-default`;
      expect((await send('PUT', path, { title: 'First' })).status).toBe(200);
      expect(
        (await send('PATCH', path, { status: 'closed' })).body,
      ).toMatchObject({ data: { status: 'closed' } });

      const overwritten = await send('PUT', path, { title: 'Second' });
      expect(overwritten.status).toBe(200);
      expect(overwritten.body).toMatchObject({
        data: { title: 'Second', status: 'closed' },
      });
      const read = await send('GET', `${path}?latest=true`);
      expect(read.body).toMatchObject({
        data: { title: 'Second', status: 'closed' },
      });
    });

    it("requires the ones a baseSchema that isn't .partial() requires, as create does", async () => {
      const path = `/entity/${FORM}/f-required`;
      const missing = await send('PUT', path, { title: 'Intake' });
      expect(missing.status).toBe(400);
      expect(missing.body).toMatchObject({
        details: { fieldErrors: { owner: expect.any(Array) } },
      });
      expect(
        (await send('POST', `/entity/${FORM}`, { title: 'Intake' })).status,
      ).toBe(400);

      const res = await send('PUT', path, { title: 'Intake', owner: 'ops' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        data: { title: 'Intake', owner: 'ops' },
      });
    });

    it('still drops a field no schema names', async () => {
      const res = await send('PUT', `/entity/${BOOKING}/b-unknown`, {
        ...booking,
        colour: 'blue',
      });
      expect(res.status).toBe(200);
      expect(res.body.data).not.toHaveProperty('colour');
    });
  });

  describe('tags', () => {
    it('says on entity-upserted whether the type has tags', async () => {
      await send('PUT', `/entity/${BOOKING}/b-has-tags`, booking);
      await send('PUT', `/entity/${MEMO}/m-has-tags`, { text: 'hello' });

      expect(
        upsertedEvents().map(({ payload }) => [
          payload.entityType,
          payload.hasTags,
        ]),
      ).toEqual([
        [BOOKING, true],
        [MEMO, false],
      ]);
    });

    it('writes the tags of an upserted entity from its entity-upserted event', async () => {
      const runTags = tagHandler(container);
      const deliver = async () => {
        const [last] = upsertedEvents().slice(-1);
        const event = {
          id: `event-${Date.now()}`,
          'detail-type': last.event.DetailType,
          detail: last.payload,
        } as unknown as EventBridgeEvent<string, unknown>;
        expect(await runTags(event)).toEqual({ batchItemFailures: [] });
      };
      const inGroup = async (group: string) =>
        (
          await container.tagRepository.listTags({
            entityType: BOOKING,
            tagName: 'status',
            group,
          })
        ).items.map((item) => item.entityId);

      const path = `/entity/${BOOKING}/b-tagged`;
      await send('PUT', path, { ...booking, status: 'open' });
      await deliver();
      expect(await inGroup('open')).toEqual(['b-tagged']);

      await send('PUT', path, { ...booking, status: 'closed' });
      await deliver();
      expect(await inGroup('open')).toEqual([]);
      expect(await inGroup('closed')).toEqual(['b-tagged']);
    });
  });
});
