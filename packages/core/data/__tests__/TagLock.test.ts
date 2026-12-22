import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { TagRepository } from '../Tag';

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const tagRepository = new TagRepository(TABLE_NAME, dynamodbClient);
const entityType = 'user' as unknown as EntityType;

const lockKey = (entityId: string) => ({
  PK: { S: `TAG#${entityType}#${entityId}` },
  SK: { S: '#LOCK#' },
});

const putLock = (entityId: string, expiresAt: number, owner = 'stale') =>
  dynamodbClient.putItem({
    TableName: TABLE_NAME,
    Item: {
      ...lockKey(entityId),
      expiresAt: { N: `${expiresAt}` },
      owner: { S: owner },
    },
  });

const readLock = async (entityId: string) =>
  (
    await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key: lockKey(entityId),
      ConsistentRead: true,
    })
  ).Item;

const nowInSeconds = () => Math.floor(Date.now() / 1000);

describe('TagRepository lock', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  });

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  });

  it('takes a free lock and refuses it while it is held', async () => {
    const before = nowInSeconds();
    await tagRepository.createLock({ entityType, entityId: 'u1' });

    // By default it outlasts Lambda's longest timeout, 15 minutes.
    const lock = await readLock('u1');
    expect(Number(lock?.expiresAt?.N)).toBeGreaterThanOrEqual(before + 900);

    await expect(
      tagRepository.createLock({ entityType, entityId: 'u1' }),
    ).rejects.toBeInstanceOf(ConditionalCheckFailedException);
  });

  it('takes a lock that expired but has not been deleted yet', async () => {
    // A worker that crashed or timed out leaves its lock behind, and TTL
    // deletes it only some time after it expires.
    await putLock('u2', nowInSeconds() - 5);

    await expect(
      tagRepository.createLock({ entityType, entityId: 'u2' }),
    ).resolves.toEqual(expect.any(String));

    const lock = await readLock('u2');
    expect(Number(lock?.expiresAt?.N)).toBeGreaterThan(nowInSeconds());
  });

  it('expires after the given number of seconds', async () => {
    const before = nowInSeconds();
    await tagRepository.createLock({
      entityType,
      entityId: 'u4',
      expiresInSeconds: 35,
    });

    const expiresAt = Number((await readLock('u4'))?.expiresAt?.N);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 35);
    expect(expiresAt).toBeLessThanOrEqual(nowInSeconds() + 35);
  });

  it("doesn't let a holder release a lock another worker took over", async () => {
    // Worker A's lock expired while it was still running.
    await putLock('u5', nowInSeconds() - 5, 'worker-a');
    const workerB = await tagRepository.createLock({
      entityType,
      entityId: 'u5',
    });

    await tagRepository.deleteLock({
      entityType,
      entityId: 'u5',
      owner: 'worker-a',
    });
    expect((await readLock('u5'))?.owner?.S).toBe(workerB);

    await tagRepository.deleteLock({
      entityType,
      entityId: 'u5',
      owner: workerB,
    });
    expect(await readLock('u5')).toBeUndefined();
  });

  it('can be taken again once released', async () => {
    await tagRepository.createLock({ entityType, entityId: 'u3' });
    await tagRepository.deleteLock({ entityType, entityId: 'u3' });

    await expect(
      tagRepository.createLock({ entityType, entityId: 'u3' }),
    ).resolves.toEqual(expect.any(String));
  });
});
