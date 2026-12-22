import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
import { setupCommonRoutes } from '../../controllers/setupRoutes';
import {
  MockEntityType,
  createDynamoDbClient,
  createMockEntityConfig,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { DependencyContainer } from '../../services/DependencyContainer';

// Named conditions that take args from the client: `$condition: { name, args }`
// on PATCH and adjust, and `condition: { name, args }` in a transaction. The
// mock wallet declares `scoreWithin` (update) and `spend` (adjustment) with args.

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();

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
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const app = new Hono();
app.route('/', setupCommonRoutes(container));

const entityRepository = container.entityRepository;
const WALLET = MockEntityType.WALLET as unknown as EntityType;

type Result = { status: number; data: Record<string, unknown> };

const send = async (
  method: string,
  path: string,
  body: object,
): Promise<Result> => {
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

const patch = (id: string, body: object) =>
  send('PATCH', `/entity/${MockEntityType.WALLET}/${id}`, body);
const adjust = (id: string, body: object) =>
  send('POST', `/entity/${MockEntityType.WALLET}/${id}/adjust`, body);
const transact = (operations: object[]) =>
  send('POST', '/transaction', { operations });

const wallet = async (data: Record<string, unknown>) =>
  (await entityRepository.createEntity(WALLET, data)).entityId as string;
const stored = async (id: string) =>
  (await entityRepository.getEntity(WALLET, id)).data;

describe('named conditions with args', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  describe('PATCH /entity ($condition on an update)', () => {
    it('passes the args to the condition: met', async () => {
      const id = await wallet({ score: 3 });
      const { status } = await patch(id, {
        status: 'changed',
        $condition: { name: 'scoreWithin', args: { max: 3 } },
      });
      expect(status).toBe(200);
      expect((await stored(id)).status).toBe('changed');
    });

    it('passes the args to the condition: not met', async () => {
      const id = await wallet({ score: 4 });
      const { status, data } = await patch(id, {
        status: 'changed',
        $condition: { name: 'scoreWithin', args: { max: 3 } },
      });
      expect(status).toBe(409);
      expect(data.code).toBe('CONDITIONAL_CHECK_FAILED');
      expect((await stored(id)).status).toBeUndefined();
    });

    it('still gives the condition the saved data', async () => {
      // No score saved: scoreWithin asks for it still to be absent.
      const id = await wallet({ balance: 1 });
      const { status } = await patch(id, {
        status: 'changed',
        $condition: { name: 'scoreWithin', args: { max: 0 } },
      });
      expect(status).toBe(200);
    });

    it('refuses args that fail the schema', async () => {
      const id = await wallet({ score: 1 });
      for (const args of [
        { max: -1 },
        { max: 1.5 },
        { max: 'all' },
        {},
        7,
        null,
      ]) {
        const { status, data } = await patch(id, {
          status: 'changed',
          $condition: { name: 'scoreWithin', args },
        });
        expect(status, JSON.stringify(args)).toBe(400);
        expect(data.code).toBe('INVALID_CONDITION');
      }
      expect((await stored(id)).status).toBeUndefined();
    });

    it('refuses operators sent as args', async () => {
      const id = await wallet({ score: 100 });
      const { status, data } = await patch(id, {
        status: 'changed',
        $condition: { name: 'scoreWithin', args: { max: { $gt: 0 } } },
      });
      expect(status).toBe(400);
      expect(data.code).toBe('INVALID_CONDITION');
    });

    it('refuses a bare name when the schema needs a value', async () => {
      const id = await wallet({ score: 1 });
      for (const $condition of ['scoreWithin', { name: 'scoreWithin' }]) {
        const { status, data } = await patch(id, {
          status: 'changed',
          $condition,
        });
        expect(status).toBe(400);
        expect(data.code).toBe('INVALID_CONDITION');
      }
    });

    it('refuses args for a condition that declares none', async () => {
      const id = await wallet({ status: 'draft' });
      for (const args of [{}, { status: 'draft' }]) {
        const { status, data } = await patch(id, {
          status: 'published',
          $condition: { name: 'publish', args },
        });
        expect(status).toBe(400);
        expect(data.code).toBe('INVALID_CONDITION');
      }
      expect((await stored(id)).status).toBe('draft');
    });

    it('takes a condition without args as { name }, like a bare name', async () => {
      const id = await wallet({ status: 'draft' });
      const { status } = await patch(id, {
        status: 'published',
        $condition: { name: 'publish' },
      });
      expect(status).toBe(200);
      expect((await stored(id)).status).toBe('published');
    });

    it('answers 400 for an unknown name in the object form', async () => {
      const id = await wallet({ score: 1 });
      const { status, data } = await patch(id, {
        status: 'changed',
        $condition: { name: 'nope', args: { max: 1 } },
      });
      expect(status).toBe(400);
      expect(data.code).toBe('INVALID_CONDITION');
    });

    it('answers 400 for a $condition with no name', async () => {
      const id = await wallet({ score: 1 });
      for (const $condition of [
        { args: { max: 1 } },
        { name: '' },
        { name: '  ', args: { max: 1 } },
        ['scoreWithin'],
        3,
      ]) {
        const { status, data } = await patch(id, {
          status: 'changed',
          $condition,
        });
        expect(status, JSON.stringify($condition)).toBe(400);
        expect(data.code).toBe('API_VALIDATION_ERROR');
      }
    });
  });

  describe('POST /entity/.../adjust ($condition on an adjustment)', () => {
    it('reads a bare name as no args when every arg is optional', async () => {
      const id = await wallet({ credits: 0, creditLimit: 10 });
      for (const $condition of [
        'spend',
        { name: 'spend' },
        { name: 'spend', args: {} },
      ]) {
        const { status } = await adjust(id, { credits: 2, $condition });
        expect(status, JSON.stringify($condition)).toBe(200);
      }
      expect((await stored(id)).credits).toBe(6);
    });

    it('passes the args beside the adjustments', async () => {
      const id = await wallet({ credits: 0, creditLimit: 10, version: 1 });

      const stale = await adjust(id, {
        credits: 2,
        $condition: { name: 'spend', args: { version: 0 } },
      });
      expect(stale.status).toBe(409);

      const none = await adjust(id, { credits: 2, $condition: 'spend' });
      expect(none.status).toBe(409);

      const current = await adjust(id, {
        credits: 2,
        $condition: { name: 'spend', args: { version: 1 } },
      });
      expect(current.status).toBe(200);

      const overLimit = await adjust(id, {
        credits: 9,
        $condition: { name: 'spend', args: { version: 1 } },
      });
      expect(overLimit.status).toBe(409);

      expect((await stored(id)).credits).toBe(2);
    });

    it('refuses args that fail the schema', async () => {
      const id = await wallet({ credits: 0, creditLimit: 10 });
      for (const args of [
        { version: 'v1' },
        { version: -1 },
        { version: 1.5 },
        { version: { $exists: true } },
      ]) {
        const { status, data } = await adjust(id, {
          credits: 1,
          $condition: { name: 'spend', args },
        });
        expect(status, JSON.stringify(args)).toBe(400);
        expect(data.code).toBe('INVALID_CONDITION');
      }
      expect((await stored(id)).credits).toBe(0);
    });

    it('refuses args for a condition that declares none', async () => {
      const id = await wallet({ balance: 100 });
      const { status, data } = await adjust(id, {
        balance: 1,
        $condition: { name: 'deposit', args: {} },
      });
      expect(status).toBe(400);
      expect(data.code).toBe('INVALID_CONDITION');
    });
  });

  describe('POST /transaction (condition on an entry)', () => {
    it('resolves args on update and adjust entries', async () => {
      // Two wallets: DynamoDB refuses two writes to one item in a transaction.
      const spender = await wallet({
        credits: 0,
        creditLimit: 10,
        version: 1,
      });
      const capped = await wallet({ score: 2 });
      const { status } = await transact([
        {
          operation: 'adjustEntity',
          entityType: MockEntityType.WALLET,
          entityId: spender,
          adjustments: { credits: 3 },
          condition: { name: 'spend', args: { version: 1 } },
        },
        {
          operation: 'updateEntity',
          entityType: MockEntityType.WALLET,
          entityId: capped,
          payload: { balance: 5 },
          condition: { name: 'scoreWithin', args: { max: 2 } },
        },
      ]);
      expect(status).toBe(200);
      expect((await stored(spender)).credits).toBe(3);
      expect((await stored(capped)).balance).toBe(5);
    });

    it('rolls back every entry when an args condition fails', async () => {
      const spender = await wallet({
        credits: 0,
        creditLimit: 10,
        version: 1,
      });
      const capped = await wallet({ score: 5 });
      const { status, data } = await transact([
        {
          operation: 'adjustEntity',
          entityType: MockEntityType.WALLET,
          entityId: spender,
          adjustments: { credits: 3 },
          condition: { name: 'spend', args: { version: 1 } },
        },
        {
          operation: 'updateEntity',
          entityType: MockEntityType.WALLET,
          entityId: capped,
          payload: { balance: 5 },
          condition: { name: 'scoreWithin', args: { max: 4 } },
        },
      ]);
      expect(status).toBe(409);
      expect(data.code).toBe('TRANSACTION_FAILED');
      expect((await stored(spender)).credits).toBe(0);
      expect((await stored(capped)).balance).toBeUndefined();
    });

    it('refuses args that fail the schema', async () => {
      const id = await wallet({ score: 1 });
      const { status, data } = await transact([
        {
          operation: 'updateEntity',
          entityType: MockEntityType.WALLET,
          entityId: id,
          payload: { balance: 5 },
          condition: { name: 'scoreWithin', args: { max: 'many' } },
        },
      ]);
      expect(status).toBe(400);
      expect(data.code).toBe('INVALID_CONDITION');
    });

    it('refuses a condition with no name', async () => {
      const id = await wallet({ credits: 0, creditLimit: 10 });
      const { status, data } = await transact([
        {
          operation: 'adjustEntity',
          entityType: MockEntityType.WALLET,
          entityId: id,
          adjustments: { credits: 1 },
          condition: { args: {} },
        },
      ]);
      expect(status).toBe(400);
      expect(data.code).toBe('INVALID_CONDITION');
    });
  });
});
