import { Hono } from 'hono';
import { handle } from 'hono/aws-lambda';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as createEntityHandler } from '../../processors/create-entity-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const NOTE = 'note' as unknown as EntityType;

const container = new DependencyContainer({
  EntityConfig: {
    note: createEntityConfig({
      name: 'note',
      displayName: 'Note',
      baseSchema: z.object({ text: z.string() }).partial(),
      mutual: { mutualSchema: z.object({}), mutualFields: {} },
    }),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [NOTE],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const app = new Hono().route('/', setupCommonRoutes(container));

const send = async (method: string, path: string, body: object) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

// As deployed: API Gateway passes the path on already decoded.
const readDeployed = async (id: string) => {
  const res = (await handle(app)(
    {
      version: '2.0',
      rawPath: `/entity/note/${id}`,
      rawQueryString: '',
      headers: { host: 'api.test' },
      requestContext: { http: { method: 'GET' }, domainName: 'api.test' },
      isBase64Encoded: false,
    } as never,
    {} as never,
  )) as { statusCode: number; body: string };
  return { status: res.statusCode, body: JSON.parse(res.body) };
};

const creates = {
  'POST /entity': (id: string) =>
    send('POST', '/entity/note', { entityId: id, text: 'a' }),
  'PUT /entity': (id: string) =>
    send(
      'PUT',
      `/entity/note/${encodeURIComponent(id).replaceAll('.', '%2E')}`,
      { text: 'a' },
    ),
  'a transaction': (id: string) =>
    send('POST', '/transaction', {
      operations: [
        {
          operation: 'createEntity',
          entityType: 'note',
          entityId: id,
          payload: { text: 'a' },
        },
      ],
    }),
};

beforeAll(async () => {
  await createTestTable(TABLE_NAME, dynamodbClient);
}, 60000);
afterAll(async () => {
  await deleteTestTable(TABLE_NAME, dynamodbClient);
}, 60000);

describe.each(Object.entries(creates))(
  'an entity ID given to %s',
  (how, create) => {
    const unreadable = [
      'a/b',
      'a\\b',
      'a?b',
      'a#b',
      'a%b',
      'a%2Fb',
      'a\tb',
      'a ',
    ];
    // A URL drops these before a PUT is routed.
    if (how !== 'PUT /entity') unreadable.push('.', '..');

    it.each(unreadable)(
      'is refused when no route could read it: %j',
      async (id) => {
        expect(await create(id)).toMatchObject({
          status: 400,
          body: { code: 'INVALID_ENTITY_ID' },
        });
      },
    );

    it.each(['a b', 'ann@x.com', 'a:b', 'a+b', 'é', 'v1.2', 'a&b=c'])(
      'is taken, and read back: %j',
      async (plain) => {
        const id = `${how.length}-${plain}`;
        expect((await create(id)).status).toBe(200);
        expect(await readDeployed(id)).toMatchObject({
          status: 200,
          body: { entityId: id },
        });
      },
    );
  },
);

describe('an entity ID', () => {
  it('is generated when left out or empty', async () => {
    for (const body of [{ text: 'a' }, { text: 'a', entityId: '' }]) {
      const res = await send('POST', '/entity/note', body);
      expect(res.status).toBe(200);
      expect(res.body.entityId).toBeTruthy();
    }
  });

  it('that is refused does not make the create processor retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const detail = {
      entityType: 'note',
      entityId: 'a/b',
      entityPayload: { text: 'a' },
    };
    const result = await createEntityHandler(container)({
      Records: [{ messageId: 'm1', body: JSON.stringify({ detail }) }],
    } as never);
    expect(result).toEqual({ batchItemFailures: [] });
  });
});
