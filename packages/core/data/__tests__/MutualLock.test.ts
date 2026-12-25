import type {
  DynamoDB,
  GetItemCommandInput,
  PutItemCommandInput,
} from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StandardErrorCode } from '../../errors/standard-error';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import type { DbUtils } from '../DbUtils';
import { MutualRepository } from '../Mutual';

// The mutual processor's lock on a by-entity's relationships of one type.
// It also keeps the last version (event time) taken, so stale events are
// skipped. A holder that stops without releasing it (a crash or a timeout)
// must not block later events until DynamoDB's TTL deletes it, which can take
// days, and its own retried event must be able to take it back.

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
// Locks read no DbUtils.
const repo = new MutualRepository(TABLE_NAME, dynamodbClient, {} as DbUtils);
const user = 'user' as unknown as EntityType;
const team = 'team' as unknown as EntityType;

const V1 = '2026-12-20T01:00:00.000Z';
const V2 = '2026-12-20T02:00:00.000Z';
const V3 = '2026-12-20T03:00:00.000Z';

const lockKey = (byEntityId: string) => ({
  PK: { S: `MUTUAL#${user}#${byEntityId}#${team}` },
  SK: { S: '#LOCK#' },
});

const lock = (byEntityId: string, version: string, expiresInSeconds?: number) =>
  repo.createMutualLock({
    byEntityType: user,
    byEntityId,
    entityType: team,
    version,
    ...(expiresInSeconds !== undefined && { expiresInSeconds }),
  });

const release = (byEntityId: string, owner?: string) =>
  repo.deleteMutualLock({
    byEntityType: user,
    byEntityId,
    entityType: team,
    owner,
  });

const readLock = async (byEntityId: string) =>
  (
    await dynamodbClient.getItem({
      TableName: TABLE_NAME,
      Key: lockKey(byEntityId),
      ConsistentRead: true,
    })
  ).Item;

// An expired lock: by default left by a worker that stopped while holding
// it, or, `released`, one its worker released before it expired.
const putExpiredLock = (
  byEntityId: string,
  version: string,
  { released = false } = {},
) =>
  dynamodbClient.putItem({
    TableName: TABLE_NAME,
    Item: {
      ...lockKey(byEntityId),
      version: { S: version },
      ...(!released && { status: { S: 'LOCK' } }),
      owner: { S: released ? 'finished' : 'crashed' },
      expiresAt: { N: `${Math.floor(Date.now() / 1000) - 60}` },
    },
  });

const nowInSeconds = () => Math.floor(Date.now() / 1000);

describe('MutualRepository lock', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('takes a free lock, outlasting Lambda by default, and returns its owner', async () => {
    const before = nowInSeconds();
    const owner = await lock('u1', V1);

    const item = await readLock('u1');
    expect(item?.owner?.S).toBe(owner);
    expect(item?.status?.S).toBe('LOCK');
    expect(Number(item?.expiresAt?.N)).toBeGreaterThanOrEqual(before + 900);
  });

  it('lasts as long as it is given', async () => {
    const before = nowInSeconds();
    await lock('u2', V1, 35);
    const expiresAt = Number((await readLock('u2'))?.expiresAt?.N);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 35);
    expect(expiresAt).toBeLessThan(before + 60);
  });

  it('counts its lifetime from the call, even when taken on a retry', async () => {
    // Held by a live worker for about another second: the first try fails,
    // and a retry 2 seconds later takes it.
    await lock('u13', V1, 1);
    const start = Date.now();
    const before = nowInSeconds();

    await lock('u13', V2, 35);

    expect(Date.now() - start).toBeGreaterThanOrEqual(2000);
    const item = await readLock('u13');
    expect(item?.version?.S).toBe(V2);
    expect(Number(item?.expiresAt?.N)).toBeLessThanOrEqual(before + 36);
  }, 30000);

  it('takes a newer version once the lock is released, and keeps the version', async () => {
    const owner = await lock('u3', V1);
    await release('u3', owner);

    await lock('u3', V2);

    expect((await readLock('u3'))?.version?.S).toBe(V2);
  });

  // The version is what turns away an older event that arrives late, even one
  // sent again from a dead-letter queue, which holds messages up to 14 days.
  it('keeps a released lock for 14 days', async () => {
    const before = Math.floor(Date.now() / 1000);
    const owner = await lock('kept-14d', V1, 35);
    await release('kept-14d', owner);

    expect(
      Number((await readLock('kept-14d'))?.expiresAt?.N),
    ).toBeGreaterThanOrEqual(before + 14 * 24 * 60 * 60);
  });

  it('takes an expired lock for a newer version', async () => {
    await putExpiredLock('u4', V1);
    await lock('u4', V2);
    expect((await readLock('u4'))?.version?.S).toBe(V2);
  });

  it("takes an expired lock back for the stopped holder's own retried event", async () => {
    await putExpiredLock('u5', V2);
    const owner = await lock('u5', V2);
    expect((await readLock('u5'))?.owner?.S).toBe(owner);
  });

  it('skips a stale event, older than the last version taken', async () => {
    await putExpiredLock('u6', V2);
    await expect(lock('u6', V1)).rejects.toMatchObject({
      code: StandardErrorCode.MUTUAL_LOCK_CONFLICT,
    });
  });

  it('skips a stale event while a newer one holds the lock, and once it released it', async () => {
    await lock('u10', V2);
    await expect(lock('u10', V1)).rejects.toMatchObject({
      code: StandardErrorCode.MUTUAL_LOCK_CONFLICT,
    });

    await putExpiredLock('u11', V2, { released: true });
    await expect(lock('u11', V1)).rejects.toMatchObject({
      code: StandardErrorCode.MUTUAL_LOCK_CONFLICT,
    });
  });

  it('skips a duplicate of an event that already ran', async () => {
    const owner = await lock('u7', V2);
    await release('u7', owner);
    await expect(lock('u7', V2)).rejects.toMatchObject({
      code: StandardErrorCode.MUTUAL_LOCK_CONFLICT,
    });
  });

  it('takes a released lock for the same version once it has expired', async () => {
    // The event ran, or failed and released it: either way, past the
    // lock's expiry, its retry or a duplicate runs again.
    await putExpiredLock('u12', V2, { released: true });
    const owner = await lock('u12', V2);
    const item = await readLock('u12');
    expect(item?.owner?.S).toBe(owner);
    expect(item?.status?.S).toBe('LOCK');
  });

  it("retries later, rather than skip, an event whose version's lock is still held", async () => {
    await lock('u8', V2);
    // The same event retried while its first run still holds the lock, and
    // a newer one: neither may be skipped.
    await expect(lock('u8', V2)).rejects.toMatchObject({
      code: StandardErrorCode.RETRYABLE_MUTUAL_LOCK_CONFLICT,
    });
    await expect(lock('u8', V3)).rejects.toMatchObject({
      code: StandardErrorCode.RETRYABLE_MUTUAL_LOCK_CONFLICT,
    });
  }, 30000);

  it("lets a failed run's retry, at the same version, take the lock it expired", async () => {
    const owner = await lock('expired-1', V2);
    // The run fails after taking the lock.
    await repo.expireMutualLock({
      byEntityType: user,
      byEntityId: 'expired-1',
      entityType: team,
      owner,
    });

    const retryOwner = await lock('expired-1', V2);

    expect((await readLock('expired-1'))?.owner?.S).toBe(retryOwner);
  });

  it('expires only for its owner', async () => {
    const owner = await lock('expired-2', V1);

    await repo.expireMutualLock({
      byEntityType: user,
      byEntityId: 'expired-2',
      entityType: team,
      owner: 'someone-else',
    });
    expect(Number((await readLock('expired-2'))?.expiresAt?.N)).toBeGreaterThan(
      nowInSeconds(),
    );

    await repo.expireMutualLock({
      byEntityType: user,
      byEntityId: 'expired-2',
      entityType: team,
      owner,
    });
    expect(Number((await readLock('expired-2'))?.expiresAt?.N)).toBeLessThan(
      nowInSeconds(),
    );
  });

  it('keeps a lock its put took when the response was lost', async () => {
    // The put lands, its response is lost, and the SDK retries it: the retry
    // fails its condition against the lock the first try took.
    const lostResponseClient = {
      putItem: async (input: PutItemCommandInput) => {
        await dynamodbClient.putItem(input);
        return dynamodbClient.putItem(input);
      },
      getItem: (input: GetItemCommandInput) => dynamodbClient.getItem(input),
    } as unknown as DynamoDB;
    const lostResponseRepo = new MutualRepository(
      TABLE_NAME,
      lostResponseClient,
      {} as DbUtils,
    );

    const owner = await lostResponseRepo.createMutualLock({
      byEntityType: user,
      byEntityId: 'lost-1',
      entityType: team,
      version: V1,
    });

    expect((await readLock('lost-1'))?.owner?.S).toBe(owner);
  });

  it('releases only for its owner', async () => {
    const owner = await lock('u9', V1);

    await release('u9', 'someone-else');
    expect((await readLock('u9'))?.status?.S).toBe('LOCK');

    await release('u9', owner);
    const item = await readLock('u9');
    expect(item?.status).toBeUndefined();
    expect(item?.version?.S).toBe(V1);
  });
});
