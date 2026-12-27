import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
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

// A taken unique value is answered with the field it's about in `details`, so
// a client needn't read it out of the message. The message and code stay as
// they were, and `details` holds no value.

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

const USER = MockEntityType.USER as unknown as EntityType;

const send = async (method: string, path: string, body: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};

const taken = async (username: string) => {
  await container.entityRepository.createEntity(USER, {
    name: 'Owner',
    username,
  } as never);
};

describe('a taken unique value', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('names the field in details on create', async () => {
    await taken('details-create');

    const { status, data } = await send('POST', '/entity/user', {
      name: 'Ann',
      username: 'details-create',
    });

    expect(status).toBe(409);
    expect(data).toEqual({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "username 'details-create' already exists",
      details: { field: 'username' },
    });
  });

  it('names the field in details on update', async () => {
    await taken('details-update');
    const own = await container.entityRepository.createEntity(USER, {
      name: 'Ann',
      username: 'details-update-own',
    } as never);

    const { status, data } = await send(
      'PATCH',
      `/entity/user/${own.entityId}`,
      {
        username: 'details-update',
      },
    );

    expect(status).toBe(409);
    expect(data).toEqual({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "username 'details-update' already exists",
      details: { field: 'username' },
    });
  });

  it('names the field in details on an upsert that creates', async () => {
    await taken('details-upsert-new');

    const { status, data } = await send('PUT', '/entity/user/upsert-new', {
      name: 'Ann',
      username: 'details-upsert-new',
    });

    expect(status).toBe(409);
    expect(data).toEqual({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "username 'details-upsert-new' already exists",
      details: { field: 'username' },
    });
  });

  it('names the field in details on an upsert that updates', async () => {
    await taken('details-upsert-old');
    const own = await container.entityRepository.createEntity(USER, {
      name: 'Ann',
      username: 'details-upsert-own',
    } as never);

    const { status, data } = await send('PUT', `/entity/user/${own.entityId}`, {
      name: 'Ann',
      username: 'details-upsert-old',
    });

    expect(status).toBe(409);
    expect(data).toEqual({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "username 'details-upsert-old' already exists",
      details: { field: 'username' },
    });
  });

  it('names the field and operation in details in a transaction', async () => {
    await taken('details-transaction');

    const { status, data } = await send('POST', '/transaction', {
      operations: [
        {
          operation: 'createEntity',
          entityType: MockEntityType.PRODUCT,
          payload: { name: 'p', description: 'd', price: 1 },
        },
        {
          operation: 'createEntity',
          entityType: MockEntityType.USER,
          payload: { name: 'Ann', username: 'details-transaction' },
        },
      ],
    });

    expect(status).toBe(409);
    expect(data).toEqual({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "username 'details-transaction' already exists",
      operationIndex: 1,
      details: { field: 'username', operationIndex: 1 },
    });
  });

  it('carries details on the error in-process', async () => {
    await taken('details-in-process');

    const error = await container.entityRepository
      .createEntity(USER, {
        name: 'Ann',
        username: 'details-in-process',
      } as never)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(StandardError);
    expect(error).toMatchObject({
      code: StandardErrorCode.UNIQUE_VALUE_EXISTS,
      details: { field: 'username' },
    });
  });

  it('is told by the availability check with the field in details', async () => {
    await taken('details-availability');

    const error = await container.entityRepository
      .getUniqueFieldValueAvailability(USER, 'username', 'details-availability')
      .catch((err: unknown) => err);

    expect(error).toMatchObject({
      code: StandardErrorCode.UNIQUE_VALUE_EXISTS,
      details: { field: 'username' },
    });
  });
});

describe('an error without details', () => {
  it('answers only its code and message, as before', async () => {
    const error = new StandardError(
      StandardErrorCode.ENTITY_NOT_FOUND,
      'Entity not found',
    );

    expect(error.details).toBeUndefined();
    expect(error.toJSON()).toEqual({
      code: 'ENTITY_NOT_FOUND',
      message: 'Entity not found',
    });
    expect(Object.keys(error.toJSON())).not.toContain('details');
  });
});

describe('details with keys of their own', () => {
  // A subclass can declare more, such as a value; the response keeps only
  // the names and indexes StandardErrorDetails promises.
  class ValueError extends StandardError {
    declare details?: {
      field?: string;
      operationIndex?: number;
      value: string;
    };
  }

  it('answers only field and operationIndex', () => {
    const error = new ValueError(
      StandardErrorCode.UNIQUE_VALUE_EXISTS,
      'taken',
      undefined,
      undefined,
      { field: 'email', operationIndex: 2, value: 'secret' } as never,
    );

    expect(error.toJSON()).toEqual({
      code: 'UNIQUE_VALUE_EXISTS',
      message: 'taken',
      details: { field: 'email', operationIndex: 2 },
    });
    expect(JSON.stringify(error)).not.toContain('secret');
  });

  it('answers no details when it has none of those keys', () => {
    const error = new StandardError(
      StandardErrorCode.UNIQUE_VALUE_EXISTS,
      'taken',
      undefined,
      undefined,
      { value: 'secret' } as never,
    );

    expect(Object.keys(error.toJSON())).not.toContain('details');
    expect(JSON.stringify(error)).not.toContain('secret');
  });
});
