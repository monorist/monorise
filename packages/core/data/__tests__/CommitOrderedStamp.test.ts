import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Entity as EntityType, createEntityConfig } from '../../../base';
import { StandardErrorCode } from '../../errors/standard-error';
import {
  MockEntityType,
  createDynamoDbClient,
  createMockEntityConfig,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { DependencyContainer } from '../../services/DependencyContainer';
import { Entity } from '../Entity';

// An entity's main item stamps `updatedAt` in commit order. A write takes its
// stamp when it starts, so one that started earlier can commit later, after
// a slower path or on a Lambda whose clock runs behind. Here a write from a
// Lambda whose clock runs a minute ahead commits first; the write after it
// must still store a later stamp, or every copy that keeps the newer stamp
// keeps the version before it.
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
const publishEvent = vi.fn().mockResolvedValue(undefined);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = publishEvent;

const repo = container.entityRepository;
const USER = MockEntityType.USER as unknown as EntityType;
const WALLET = MockEntityType.WALLET as unknown as EntityType;

let created = 0;
const createUser = async () =>
  (
    await repo.createEntity(USER, {
      name: 'First',
      username: `stamp-${Date.now()}-${created++}`,
    })
  ).entityId as string;

const key = (type: EntityType, id: string) => new Entity(type, id).keys();

const stored = async (type: EntityType, id: string) =>
  (
    await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key: key(type, id),
      ConsistentRead: true,
    })
  ).Item as Record<string, AttributeValue>;

// A write from a Lambda whose clock runs a minute ahead, committed first.
const writtenAhead = async (
  type: EntityType,
  id: string,
  data: Record<string, string> = {},
) => {
  const ahead = new Date(Date.now() + 60_000).toISOString();
  const names: Record<string, string> = { '#updatedAt': 'updatedAt' };
  const values: Record<string, AttributeValue> = { ':ahead': { S: ahead } };
  const sets = ['#updatedAt = :ahead'];
  for (const [field, value] of Object.entries(data)) {
    names['#data'] = 'data';
    names[`#${field}`] = field;
    values[`:${field}`] = { S: value };
    sets.push(`#data.#${field} = :${field}`);
  }
  await dynamodbClient.updateItem({
    TableName: TABLE_NAME,
    Key: key(type, id),
    UpdateExpression: `SET ${sets.join(', ')}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  });
  return ahead;
};

const justAfter = (stamp: string) =>
  new Date(Date.parse(stamp) + 1).toISOString();

describe('commit-ordered updatedAt', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('an update stamps past a later stamp that committed first', async () => {
    const id = await createUser();
    const ahead = await writtenAhead(USER, id);

    const entity = await repo.updateEntity(USER, id, {
      data: { name: 'Later' },
    });

    expect(entity.updatedAt).toBe(justAfter(ahead));
    const item = await stored(USER, id);
    expect(item.updatedAt.S).toBe(justAfter(ahead));
    expect(item.data.M?.name.S).toBe('Later');
  });

  it('an update that moves a unique value stamps past it too', async () => {
    const id = await createUser();
    const ahead = await writtenAhead(USER, id);
    const username = `moved-${Date.now()}`;

    const entity = await repo.updateEntity(USER, id, { data: { username } });

    expect(entity.updatedAt).toBe(justAfter(ahead));
    expect((await stored(USER, id)).data.M?.username.S).toBe(username);
  });

  it('an adjust stamps past it', async () => {
    const wallet = await repo.createEntity(WALLET, { balance: 10 });
    const id = wallet.entityId as string;
    const ahead = await writtenAhead(WALLET, id);

    const entity = await repo.adjustEntity(WALLET, id, { balance: 5 });

    expect(entity.updatedAt).toBe(justAfter(ahead));
    expect(entity.data.balance).toBe(15);
  });

  it('an upsert of an existing entity stamps past it, and still creates a missing one', async () => {
    const id = await createUser();
    const ahead = await writtenAhead(USER, id);

    const entity = await repo.upsertEntity(USER, id, { name: 'Upserted' });

    expect(entity.updatedAt).toBe(justAfter(ahead));
    expect((await stored(USER, id)).data.M?.name.S).toBe('Upserted');

    const fresh = await repo.upsertEntity(USER, `fresh-${Date.now()}`, {
      name: 'Fresh',
    });
    expect(fresh.data.name).toBe('Fresh');
  });

  it("a transaction's update and adjust stamp past it, and their events carry that version", async () => {
    const userId = await createUser();
    const wallet = await repo.createEntity(WALLET, { balance: 10 });
    const walletId = wallet.entityId as string;
    const userAhead = await writtenAhead(USER, userId);
    const walletAhead = await writtenAhead(WALLET, walletId);
    publishEvent.mockClear();

    await container.transactionService.executeTransaction([
      {
        operation: 'updateEntity',
        entityType: USER,
        entityId: userId,
        payload: { name: 'In a transaction' },
      },
      {
        operation: 'adjustEntity',
        entityType: WALLET,
        entityId: walletId,
        adjustments: { balance: 1 },
        condition: 'deposit',
      },
    ]);

    expect((await stored(USER, userId)).updatedAt.S).toBe(justAfter(userAhead));
    expect((await stored(WALLET, walletId)).updatedAt.S).toBe(
      justAfter(walletAhead),
    );
    const published = publishEvent.mock.calls.map(
      ([event]) => event.payload?.publishedAt,
    );
    expect(published).toContain(justAfter(userAhead));
    expect(published).toContain(justAfter(walletAhead));
  });

  it('still refuses an update whose own condition fails', async () => {
    const id = await createUser();
    await writtenAhead(USER, id);

    const err = await repo
      .updateEntity(
        USER,
        id,
        { data: { name: 'Refused' } },
        {
          ConditionExpression: '#data.#name = :expected',
          ExpressionAttributeNames: { '#data': 'data', '#name': 'name' },
          ExpressionAttributeValues: { ':expected': { S: 'Someone else' } },
        },
      )
      .catch((e: { code?: string }) => e);

    expect((err as { code?: string }).code).toBe(
      StandardErrorCode.CONDITIONAL_CHECK_FAILED,
    );
    expect((await stored(USER, id)).data.M?.name.S).toBe('First');
  });

  it('still answers ENTITY_NOT_FOUND for an update of a missing entity', async () => {
    const err = await repo
      .updateEntity(USER, 'nobody-here', { data: { name: 'Ghost' } })
      .catch((e: { code?: string }) => e);

    expect((err as { code?: string }).code).toBe(
      StandardErrorCode.ENTITY_NOT_FOUND,
    );
  });

  // The reported failure: a record changed by one write, then by another
  // that started first and committed last, kept the first write's data in
  // its copies, since the replicator refreshes a copy only with a later
  // stamp.
  it('leaves the copies with the last commit, through the replicator', async () => {
    const id = await createUser();
    const modified = async () => ({
      eventName: 'MODIFY',
      dynamodb: { NewImage: await stored(USER, id) },
    });
    const listCopy = async () =>
      (
        await dynamodbClient.getItem({
          TableName: TABLE_NAME,
          Key: {
            PK: { S: `LIST#${USER}` },
            SK: { S: `${USER}#${id}` },
          },
          ConsistentRead: true,
        })
      ).Item;
    expect(await listCopy()).toBeDefined();

    // Committed first, by a Lambda whose clock runs ahead.
    await writtenAhead(USER, id, { name: 'Draft' });
    await replicationHandler(container)({
      Records: [await modified()],
    } as never);
    expect((await listCopy())?.data.M?.name.S).toBe('Draft');

    // Committed last.
    await repo.updateEntity(USER, id, { data: { name: 'Published' } });
    await replicationHandler(container)({
      Records: [await modified()],
    } as never);

    expect((await listCopy())?.data.M?.name.S).toBe('Published');
  });
});
