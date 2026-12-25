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
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import generalErrorHandler from '../../middlewares/general-error-handler';
import { DependencyContainer } from '../../services/DependencyContainer';
import { EVENT, type EventDetail } from '../../types/event';

// An event Core can't send, after publishEvent's own retries, is logged
// (`[monorise] EVENT_NOT_SENT`) and counted for an alarm. The write is saved,
// so the request still answers success, whatever the route, once every other
// event has been sent. A lost relationship event used to be dropped with no
// trace at all.

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();

const LEARNER = 'learner' as unknown as EntityType;
const COURSE = 'course' as unknown as EntityType;

const EntityConfig = {
  [LEARNER]: createEntityConfig({
    name: LEARNER,
    displayName: 'Learner',
    baseSchema: z.object({ name: z.string(), points: z.number() }).partial(),
    mutual: {
      mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
      mutualFields: { courseIds: { entityType: COURSE } },
    },
  }),
  [COURSE]: createEntityConfig({
    name: COURSE,
    displayName: 'Course',
    baseSchema: z.object({ title: z.string() }).partial(),
  }),
};

const container = new DependencyContainer({
  EntityConfig: EntityConfig as unknown as Record<
    EntityType,
    ReturnType<typeof createEntityConfig>
  >,
  AllowedEntityTypes: [LEARNER, COURSE],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);

// Refuses the events named in `lost`, as publishEvent does once its retries
// run out.
let lost: EventDetail[] = [];
const publishEvent = vi.fn(async ({ event }: { event: EventDetail }) => {
  if (lost.some((detail) => detail.DetailType === event.DetailType)) {
    throw new StandardError(
      StandardErrorCode.EVENT_NOT_SENT,
      `Event '${event.DetailType}' was not sent: InternalFailure`,
    );
  }
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = publishEvent;

const app = new Hono();
app.route('/', setupCommonRoutes(container));
app.onError(
  generalErrorHandler({
    nanoid: () => 'error-1',
    // biome-ignore lint/suspicious/noExplicitAny: unused by the handler
    publishEvent: publishEvent as any,
  }),
);

const send = async (method: string, path: string, body: object) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    data: (await res.json()) as Record<string, unknown>,
  };
};

const sent = () =>
  publishEvent.mock.calls.map(([{ event }]) => event.DetailType);

describe('an event Core could not send after a saved write', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  beforeEach(() => {
    lost = [];
    publishEvent.mockClear();
  });

  const learner = async () =>
    (await container.entityRepository.createEntity(LEARNER, { name: 'Ann' }))
      .entityId as string;

  it('answers an update 200 and still sends its entity-updated event', async () => {
    const id = await learner();
    lost = [EVENT.CORE.ENTITY_MUTUAL_TO_UPDATE];

    const { status, data } = await send('PATCH', `/entity/learner/${id}`, {
      name: 'Bea',
      courseIds: ['c1'],
    });

    expect(status).toBe(200);
    expect(data.data).toMatchObject({ name: 'Bea' });
    expect(sent()).toEqual(['entity-mutual-to-update', 'entity-updated']);
    // The write itself was saved.
    const saved = await container.entityRepository.getEntity(LEARNER, id);
    expect(saved.data.name).toBe('Bea');
  });

  it('answers an update as before when every event is sent', async () => {
    const id = await learner();
    const { status } = await send('PATCH', `/entity/learner/${id}`, {
      name: 'Bea',
      courseIds: ['c1'],
    });
    expect(status).toBe(200);
  });

  it('answers an upsert 200 and still sends its entity-upserted event', async () => {
    lost = [EVENT.CORE.ENTITY_MUTUAL_TO_UPDATE];
    const { status } = await send('PUT', '/entity/learner/l-upsert', {
      name: 'Cy',
      courseIds: ['c1'],
    });

    expect(status).toBe(200);
    expect(sent()).toContain('entity-upserted');
  });

  it('answers a create 201 and still sends its entity-created event', async () => {
    lost = [EVENT.CORE.ENTITY_MUTUAL_TO_CREATE];
    const { status, data } = await send('POST', '/entity/learner', {
      name: 'Di',
      courseIds: ['c1'],
    });

    expect(status).toBeLessThan(300);
    expect(data.data).toMatchObject({ name: 'Di' });
    expect(sent()).toEqual(['entity-mutual-to-create', 'entity-created']);
  });

  it("answers adjust and delete as saved when their entity event isn't sent", async () => {
    const id = await learner();
    lost = [EVENT.CORE.ENTITY_UPDATED, EVENT.CORE.ENTITY_DELETED];

    // Sent again, an adjust would apply twice, so it answers as applied.
    const adjusted = await send('POST', `/entity/learner/${id}/adjust`, {
      points: 5,
    });
    expect(adjusted.status).toBe(200);
    expect(adjusted.data.data).toMatchObject({ points: 5 });

    const { status } = await send('DELETE', `/entity/learner/${id}`, {});

    expect(status).toBeLessThan(300);
    expect(sent()).toEqual(['entity-updated', 'entity-deleted']);
    await expect(
      container.entityRepository.getEntity(LEARNER, id),
    ).rejects.toMatchObject({ code: 'ENTITY_IS_UNDEFINED' });
  });

  it('answers a transaction 200, as before, since it cannot be sent again safely', async () => {
    lost = [
      EVENT.CORE.ENTITY_MUTUAL_TO_CREATE,
      EVENT.CORE.ENTITY_MUTUAL_TO_UPDATE,
    ];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { status } = await send('POST', '/transaction', {
        operations: [
          {
            operation: 'createEntity',
            entityType: 'learner',
            payload: { name: 'Ed', courseIds: ['c1'] },
          },
        ],
      });
      expect(status).toBe(200);
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});
