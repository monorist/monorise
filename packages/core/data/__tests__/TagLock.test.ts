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
    const hold = (entityId: string) =>
      tagRepository.createLock({ entityType, entityId, eventId: 'held-for' });
    const mark = (entityId: string, eventId = 'another-event') =>
      tagRepository.markLockPending({ entityType, entityId, eventId });

    it('marks a live lock held for another event', async () => {
      await hold('p1');
      expect(await mark('p1')).toBe(true);
      expect((await readLock('p1'))?.pending?.BOOL).toBe(true);
    });

    // The holder's event covers a marked change, so only a lock whose
    // holder can still do that is marked.
    it("doesn't mark a free lock, an expired one, or one taken without an event", async () => {
      expect(await mark('p-none')).toBe(false);
      expect(await readLock('p-none')).toBeUndefined();

      await putLock('p2', nowInSeconds() - 5);
      expect(await mark('p2')).toBe(false);

      // An older holder, which releases without looking for a mark.
      await tagRepository.createLock({ entityType, entityId: 'p3' });
      expect(await mark('p3')).toBe(false);
      expect((await readLock('p3'))?.pending).toBeUndefined();
    });

    // A queue can redeliver an event while its first attempt still runs,
    // and Lambda retries one whose attempt crashed: that attempt may never
    // see a mark, and this retry is what would cover it.
    it("doesn't let a redelivery of the holder's event mark its lock", async () => {
      await hold('p4');
      expect(await mark('p4', 'held-for')).toBe(false);
      expect((await readLock('p4'))?.pending).toBeUndefined();
    });

    it('releases only for the owner, and only with nothing pending', async () => {
      const owner = await hold('p5');
      expect(
        await tagRepository.releaseLock({
          entityType,
          entityId: 'p5',
          owner: 'someone-else',
        }),
      ).toBe(false);
      await mark('p5');

      expect(
        await tagRepository.releaseLock({ entityType, entityId: 'p5', owner }),
      ).toBe(false);
      expect((await readLock('p5'))?.owner?.S).toBe(owner);

      await tagRepository.clearLockPending({
        entityType,
        entityId: 'p5',
        owner,
      });
      expect((await readLock('p5'))?.pending).toBeUndefined();
      expect(
        await tagRepository.releaseLock({ entityType, entityId: 'p5', owner }),
      ).toBe(true);
      expect(await readLock('p5')).toBeUndefined();
    });

    it('clears the mark only for the owner', async () => {
      await hold('p6');
      await mark('p6');

      await expect(
        tagRepository.clearLockPending({
          entityType,
          entityId: 'p6',
          owner: 'someone-else',
        }),
      ).rejects.toBeInstanceOf(ConditionalCheckFailedException);
      expect((await readLock('p6'))?.pending?.BOOL).toBe(true);
    });

    // DynamoDB applies writes to one item one at a time, so a mark and a
    // release land in one of two orders, and in both the change is handled.
    it('loses no mark whichever of a mark and a release lands first', async () => {
      const a = await hold('p7');
      expect(await mark('p7')).toBe(true);
      // Mark first: the holder's release fails, so it processes again.
      expect(
        await tagRepository.releaseLock({
          entityType,
          entityId: 'p7',
          owner: a,
        }),
      ).toBe(false);

      const b = await hold('p8');
      expect(
        await tagRepository.releaseLock({
          entityType,
          entityId: 'p8',
          owner: b,
        }),
      ).toBe(true);
      // Release first: the mark fails, so the late worker takes the lock.
      expect(await mark('p8')).toBe(false);
      await expect(hold('p8')).resolves.toEqual(expect.any(String));
    });
  });
});
