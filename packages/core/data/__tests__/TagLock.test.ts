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

  // A worker that finds the lock held marks it pending instead of waiting;
  // the holder sees the mark when it tries to release, and processes again.
  describe('pending', () => {
    it('marks a held lock, but not a free or expired one', async () => {
      await tagRepository.createLock({
        entityType,
        entityId: 'p1',
        stopsAt: nowInSeconds() + 60,
      });
      expect(
        await tagRepository.markLockPending({ entityType, entityId: 'p1' }),
      ).toBe(true);
      expect((await readLock('p1'))?.pending?.BOOL).toBe(true);

      expect(
        await tagRepository.markLockPending({ entityType, entityId: 'p-none' }),
      ).toBe(false);
      expect(await readLock('p-none')).toBeUndefined();

      await putLock('p2', nowInSeconds() - 5);
      expect(
        await tagRepository.markLockPending({ entityType, entityId: 'p2' }),
      ).toBe(false);
    });

    // A mark relies on the holder doing one more pass, so it lands only
    // while the holder has time left: a redelivered copy of the holder's own
    // event, or a late one, mustn't be acknowledged on a holder about to stop.
    it("doesn't mark a lock whose holder may stop first, or one with no stop time", async () => {
      await tagRepository.createLock({
        entityType,
        entityId: 'p7',
        stopsAt: nowInSeconds() - 1,
      });
      expect(
        await tagRepository.markLockPending({ entityType, entityId: 'p7' }),
      ).toBe(false);

      // Without a Lambda context a worker records no stop time.
      await tagRepository.createLock({ entityType, entityId: 'p8' });
      expect(
        await tagRepository.markLockPending({ entityType, entityId: 'p8' }),
      ).toBe(false);
      expect((await readLock('p8'))?.pending).toBeUndefined();
    });

    it('releases only for the owner, and only with nothing pending', async () => {
      const owner = await tagRepository.createLock({
        entityType,
        entityId: 'p3',
        stopsAt: nowInSeconds() + 60,
      });
      expect(
        await tagRepository.releaseLock({
          entityType,
          entityId: 'p3',
          owner: 'someone-else',
        }),
      ).toBe(false);
      await tagRepository.markLockPending({ entityType, entityId: 'p3' });

      expect(
        await tagRepository.releaseLock({ entityType, entityId: 'p3', owner }),
      ).toBe(false);
      expect((await readLock('p3'))?.owner?.S).toBe(owner);

      await tagRepository.clearLockPending({
        entityType,
        entityId: 'p3',
        owner,
      });
      expect((await readLock('p3'))?.pending).toBeUndefined();
      expect(
        await tagRepository.releaseLock({ entityType, entityId: 'p3', owner }),
      ).toBe(true);
      expect(await readLock('p3')).toBeUndefined();
    });

    it('clears the mark only for the owner', async () => {
      await tagRepository.createLock({
        entityType,
        entityId: 'p4',
        stopsAt: nowInSeconds() + 60,
      });
      await tagRepository.markLockPending({ entityType, entityId: 'p4' });

      await expect(
        tagRepository.clearLockPending({
          entityType,
          entityId: 'p4',
          owner: 'someone-else',
        }),
      ).rejects.toBeInstanceOf(ConditionalCheckFailedException);
      expect((await readLock('p4'))?.pending?.BOOL).toBe(true);
    });

    // DynamoDB applies writes to one item one at a time, so a mark and a
    // release land in one of two orders, and in both the change is handled.
    it('loses no mark whichever of a mark and a release lands first', async () => {
      const a = await tagRepository.createLock({
        entityType,
        entityId: 'p5',
        stopsAt: nowInSeconds() + 60,
      });
      expect(
        await tagRepository.markLockPending({ entityType, entityId: 'p5' }),
      ).toBe(true);
      // Mark first: the holder's release fails, so it processes again.
      expect(
        await tagRepository.releaseLock({
          entityType,
          entityId: 'p5',
          owner: a,
        }),
      ).toBe(false);

      const b = await tagRepository.createLock({
        entityType,
        entityId: 'p6',
        stopsAt: nowInSeconds() + 60,
      });
      expect(
        await tagRepository.releaseLock({
          entityType,
          entityId: 'p6',
          owner: b,
        }),
      ).toBe(true);
      // Release first: the mark fails, so the late worker takes the lock.
      expect(
        await tagRepository.markLockPending({ entityType, entityId: 'p6' }),
      ).toBe(false);
      await expect(
        tagRepository.createLock({
          entityType,
          entityId: 'p6',
          stopsAt: nowInSeconds() + 60,
        }),
      ).resolves.toEqual(expect.any(String));
    });
  });
});
