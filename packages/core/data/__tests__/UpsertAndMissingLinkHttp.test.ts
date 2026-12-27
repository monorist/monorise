import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import {
  MockEntityType,
  createDynamoDbClient,
  createMockEntityConfig,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { DependencyContainer } from '../../services/DependencyContainer';

// An upsert of a type with no relationships, and an update of a relationship
// that isn't there, are answered as client errors or successes, never 500.
const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const publishEvent = vi.fn().mockResolvedValue(undefined);

const container = new DependencyContainer({
  EntityConfig: createMockEntityConfig() as unknown as Record<
    EntityType,
    ReturnType<typeof createEntityConfig>
  >,
  AllowedEntityTypes: Object.values(MockEntityType) as unknown as EntityType[],
  EmailAuthEnabledEntities: [],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = publishEvent;

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const USER = MockEntityType.USER as unknown as EntityType;
const PRODUCT = MockEntityType.PRODUCT as unknown as EntityType;

// An email-auth type with no relationships, whose schema keeps the email.
const ACCOUNT = 'account' as unknown as EntityType;
const emailContainer = new DependencyContainer({
  EntityConfig: {
    [ACCOUNT]: createEntityConfig({
      name: 'account',
      displayName: 'Account',
      baseSchema: z.object({ email: z.string().email(), name: z.string() }),
      authMethod: { email: { tokenExpiresIn: 3600000 } },
    }),
  } as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>,
  AllowedEntityTypes: [ACCOUNT],
  EmailAuthEnabledEntities: [ACCOUNT],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(emailContainer as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(emailContainer as any)._publishEvent = vi.fn().mockResolvedValue(undefined);
const emailApp = new Hono();
emailApp.route('/', setupCommonRoutes(emailContainer));

const send = async (
  method: string,
  path: string,
  body?: unknown,
  on: Hono = app,
) => {
  const res = await on.request(path, {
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

describe('upsert and missing links over HTTP', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  describe('PUT /entity/:type/:id on a type with no relationships', () => {
    it('creates the entity, then overwrites it', async () => {
      publishEvent.mockClear();
      const created = await send('PUT', `/entity/${PRODUCT}/p-upsert`, {
        name: 'Kestrel',
        description: 'A small falcon',
        price: 12,
      });
      expect(created.status).toBe(200);
      expect(created.body).toMatchObject({
        entityId: 'p-upsert',
        data: { name: 'Kestrel', price: 12 },
      });

      const overwritten = await send('PUT', `/entity/${PRODUCT}/p-upsert`, {
        name: 'Merlin',
        description: 'Another small falcon',
        price: 15,
      });
      expect(overwritten.status).toBe(200);
      expect(overwritten.body).toMatchObject({
        entityId: 'p-upsert',
        data: { name: 'Merlin', price: 15 },
      });

      const read = await send('GET', `/entity/${PRODUCT}/p-upsert?latest=true`);
      expect(read.body).toMatchObject({ data: { name: 'Merlin' } });

      // Only the upsert event: a type with no relationships has none to update.
      const events = publishEvent.mock.calls.map(([e]) => e.event.DetailType);
      expect(events.filter((e) => e === 'entity-upserted')).toHaveLength(2);
      expect(events).not.toContain('entity-mutual-to-update');
    });

    it('answers 400 with the refused fields for an invalid body', async () => {
      const res = await send('PUT', `/entity/${PRODUCT}/p-invalid`, {
        name: 'Kestrel',
        description: 'A small falcon',
        price: 'twelve',
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'API_VALIDATION_ERROR',
        details: { fieldErrors: { price: expect.any(Array) } },
      });
    });
  });

  describe('PUT /entity/:type/:id on an email-auth type', () => {
    it('refuses to create an entity with an email another one holds', async () => {
      const first = await send(
        'PUT',
        `/entity/${ACCOUNT}/acc-1`,
        { email: 'taken@example.com', name: 'First' },
        emailApp,
      );
      expect(first.status).toBe(200);

      const second = await send(
        'PUT',
        `/entity/${ACCOUNT}/acc-2`,
        { email: 'taken@example.com', name: 'Second' },
        emailApp,
      );
      expect(second.status).toBe(400);
      expect(second.body).toMatchObject({ code: 'EMAIL_EXISTS' });
      const missing = await send(
        'GET',
        `/entity/${ACCOUNT}/acc-2?latest=true`,
        undefined,
        emailApp,
      );
      expect(missing.status).toBe(404);

      // The entity holding the email can still be overwritten with it.
      const again = await send(
        'PUT',
        `/entity/${ACCOUNT}/acc-1`,
        { email: 'taken@example.com', name: 'Renamed' },
        emailApp,
      );
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ data: { name: 'Renamed' } });

      const free = await send(
        'PUT',
        `/entity/${ACCOUNT}/acc-3`,
        { email: 'free@example.com', name: 'Third' },
        emailApp,
      );
      expect(free.status).toBe(200);
    });
  });

  describe('PATCH /mutual/... on a relationship that is not there', () => {
    it('answers as DELETE does for a link that never existed', async () => {
      const path = `/mutual/${USER}/u-none/${PRODUCT}/p-none`;
      const patched = await send('PATCH', path, { role: 'owner' });
      const deleted = await send('DELETE', path);

      expect(deleted.body).toMatchObject({ code: 'MUTUAL_NOT_FOUND' });
      expect(patched.status).toBe(deleted.status);
      expect(patched.body).toMatchObject({ code: 'MUTUAL_NOT_FOUND' });
    });

    it('answers MUTUAL_NOT_FOUND for a link that was removed', async () => {
      await container.mutualRepository.createMutual(
        USER,
        'u-gone',
        {},
        PRODUCT,
        'p-gone',
        { name: 'Kestrel' },
        {},
      );
      const path = `/mutual/${USER}/u-gone/${PRODUCT}/p-gone`;
      expect((await send('PATCH', path, { role: 'owner' })).status).toBe(200);

      expect((await send('DELETE', path)).status).toBe(200);

      const patched = await send('PATCH', path, { role: 'editor' });
      expect(patched.status).not.toBe(500);
      expect(patched.body).toMatchObject({ code: 'MUTUAL_NOT_FOUND' });
    });

    it('leaves the repository answering MUTUAL_IS_UNDEFINED, so the processor retries', async () => {
      // The mutual processor tolerates MUTUAL_NOT_FOUND. Its read before the
      // update is eventually consistent, so a link it can't see yet must fail
      // the event and be retried, not be skipped as gone.
      const err = await container.mutualRepository
        .updateMutual(USER, 'u-unseen', PRODUCT, 'p-unseen', {
          mutualData: { role: 'owner' },
        })
        .catch((e) => e);
      expect(err).toBeInstanceOf(StandardError);
      expect(err.code).toBe(StandardErrorCode.MUTUAL_IS_UNDEFINED);
    });
  });
});
