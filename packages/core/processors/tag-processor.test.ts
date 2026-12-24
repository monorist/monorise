import type { DynamoDB } from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import type { EventBridgeEvent, SQSEvent } from 'aws-lambda';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Entity, EntityRepository } from '../data/Entity';
import type { DependencyContainer } from '../services/DependencyContainer';
import { handler } from './tag-processor';

const entityType = 'user' as unknown as EntityType;
const entityId = 'u1';
const event = {
  Records: [
    {
      messageId: 'event-1',
      body: JSON.stringify({ detail: { entityType, entityId } }),
    },
  ],
} as SQSEvent;

const makeHarness = () => {
  const getItem = vi.fn().mockResolvedValue({
    Item: new Entity(entityType, entityId, {}).toItem(),
  });
  const entityRepository = new EntityRepository(
    {} as ConstructorParameters<typeof EntityRepository>[0],
    'table',
    { getItem } as unknown as DynamoDB,
    [],
  );
  const tagRepository = {
    createLock: vi.fn().mockResolvedValue('lock-owner'),
    markLockPending: vi.fn().mockResolvedValue(true),
    releaseLock: vi.fn().mockResolvedValue(true),
    clearLockPending: vi.fn().mockResolvedValue(undefined),
    deleteLock: vi.fn().mockResolvedValue(undefined),
    getExistingTags: vi.fn().mockResolvedValue([]),
  };
  const processor = vi.fn().mockReturnValue([]);
  const run = handler({
    config: {
      EntityConfig: {
        user: {
          tags: [
            { name: 'group', processor },
            { name: 'date', processor },
          ],
        },
      },
    },
    tagRepository,
    entityRepository,
  } as unknown as DependencyContainer);
  return { getItem, tagRepository, processor, run };
};

afterEach(() => vi.restoreAllMocks());

it('acknowledges a deleted entity after a consistent read and releases its lock', async () => {
  const { getItem, tagRepository, processor, run } = makeHarness();
  getItem.mockResolvedValueOnce({});

  expect(await run(event)).toEqual({ batchItemFailures: [] });
  expect(getItem).toHaveBeenCalledWith(
    expect.objectContaining({ ConsistentRead: true }),
  );
  expect(processor).not.toHaveBeenCalled();
  // Released only while this worker still holds it, with nothing pending.
  expect(tagRepository.releaseLock).toHaveBeenCalledWith({
    entityType,
    entityId,
    owner: 'lock-owner',
  });
  expect(tagRepository.deleteLock).not.toHaveBeenCalled();
});

it('releases the lock after a processing failure and retries the event', async () => {
  const { getItem, tagRepository, processor, run } = makeHarness();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  processor.mockImplementationOnce(() => {
    throw new Error('Tag processor failed');
  });

  expect(await run(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: 'event-1' }],
  });
  // On a failure, released as before, pending or not: the retry reads the
  // entity again.
  expect(tagRepository.deleteLock).toHaveBeenCalledWith({
    entityType,
    entityId,
    owner: 'lock-owner',
  });
  expect(await run(event)).toEqual({ batchItemFailures: [] });
  expect(getItem).toHaveBeenCalledTimes(2);
  expect(tagRepository.releaseLock).toHaveBeenCalledTimes(1);
  expect(tagRepository.deleteLock).toHaveBeenCalledTimes(1);
});

it('does not release the lock when acquiring it failed', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tagRepository.createLock.mockRejectedValueOnce(
    new Error('Lock already held'),
  );

  expect(await run(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: 'event-1' }],
  });
  expect(getItem).not.toHaveBeenCalled();
  expect(tagRepository.deleteLock).not.toHaveBeenCalled();
});

it('holds the lock until a few seconds after the worker must stop, naming its event', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  getItem.mockResolvedValueOnce({});

  // 29.2 seconds left: rounded up to 30, plus the 5-second margin.
  await run(event, { getRemainingTimeInMillis: () => 29_200 });

  expect(tagRepository.createLock).toHaveBeenCalledWith({
    entityType,
    entityId,
    eventId: 'event-1',
    expiresInSeconds: 35,
  });
});

it("uses createLock's default lifetime without a Lambda context", async () => {
  const { getItem, tagRepository, run } = makeHarness();
  getItem.mockResolvedValueOnce({});

  await run(event);

  expect(tagRepository.createLock).toHaveBeenCalledWith({
    entityType,
    entityId,
    eventId: 'event-1',
  });
});

// What DynamoDB throws when the lock's condition fails: another worker
// holds it.
const lockHeld = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

// A worker that finds the lock held doesn't wait: it marks the lock
// pending and finishes, and the holder processes the entity once more.
it('marks a lock another worker holds and finishes, with no processing and no retry', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  tagRepository.createLock.mockRejectedValue(lockHeld());

  expect(await run(event)).toEqual({ batchItemFailures: [] });
  expect(tagRepository.markLockPending).toHaveBeenCalledWith({
    entityType,
    entityId,
    eventId: 'event-1',
  });
  expect(getItem).not.toHaveBeenCalled();
  expect(tagRepository.releaseLock).not.toHaveBeenCalled();
});

it('takes the lock itself when it was released before the mark', async () => {
  const { tagRepository, processor, run } = makeHarness();
  tagRepository.createLock.mockRejectedValueOnce(lockHeld());
  tagRepository.markLockPending.mockResolvedValueOnce(false);

  expect(await run(event)).toEqual({ batchItemFailures: [] });
  expect(tagRepository.createLock).toHaveBeenCalledTimes(2);
  expect(processor).toHaveBeenCalledTimes(2);
  expect(tagRepository.releaseLock).toHaveBeenCalledTimes(1);
});

// A third worker can take the lock between a failed mark and the take that
// follows; its lock can be marked in turn.
it('marks the next holder when a third worker took the lock in between', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  tagRepository.createLock.mockRejectedValue(lockHeld());
  tagRepository.markLockPending
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);

  expect(await run(event)).toEqual({ batchItemFailures: [] });
  expect(tagRepository.createLock).toHaveBeenCalledTimes(2);
  expect(tagRepository.markLockPending).toHaveBeenCalledTimes(2);
  expect(getItem).not.toHaveBeenCalled();
});

// Held by a lock it can't mark, such as one its own event's earlier attempt
// holds: the event is retried, as before.
it('fails as before when the lock stays held and unmarkable', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tagRepository.createLock.mockRejectedValue(lockHeld());
  tagRepository.markLockPending.mockResolvedValue(false);

  expect(await run(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: 'event-1' }],
  });
  expect(tagRepository.createLock).toHaveBeenCalledTimes(3);
  expect(tagRepository.markLockPending).toHaveBeenCalledTimes(3);
  expect(getItem).not.toHaveBeenCalled();
  expect(tagRepository.deleteLock).not.toHaveBeenCalled();
});

it('processes again when another worker marked the lock, clearing the mark first', async () => {
  const { getItem, tagRepository, processor, run } = makeHarness();
  tagRepository.releaseLock
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);

  expect(await run(event)).toEqual({ batchItemFailures: [] });
  expect(getItem).toHaveBeenCalledTimes(2);
  expect(processor).toHaveBeenCalledTimes(4);
  expect(tagRepository.clearLockPending).toHaveBeenCalledWith({
    entityType,
    entityId,
    owner: 'lock-owner',
  });
  // Cleared before the second read: a mark after the clear fails the next
  // release, and one before it is in what the second read sees.
  expect(
    tagRepository.clearLockPending.mock.invocationCallOrder[0],
  ).toBeLessThan(getItem.mock.invocationCallOrder[1]);
  expect(tagRepository.deleteLock).not.toHaveBeenCalled();
});

it('leaves an entity that keeps changing to the retry after five passes', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tagRepository.releaseLock.mockResolvedValue(false);

  expect(await run(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: 'event-1' }],
  });
  expect(getItem).toHaveBeenCalledTimes(5);
  expect(tagRepository.clearLockPending).toHaveBeenCalledTimes(4);
  expect(tagRepository.deleteLock).toHaveBeenCalledWith({
    entityType,
    entityId,
    owner: 'lock-owner',
  });
});

// A queue's batch runs its records one after another: another pass that
// may not fit in the time left would time out the whole batch.
it('leaves the entity to the retry when another pass may not fit in the time left', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tagRepository.releaseLock.mockResolvedValue(false);

  // Under the 5-second margin plus a pass.
  expect(await run(event, { getRemainingTimeInMillis: () => 4_000 })).toEqual({
    batchItemFailures: [{ itemIdentifier: 'event-1' }],
  });
  expect(getItem).toHaveBeenCalledTimes(1);
  expect(tagRepository.clearLockPending).not.toHaveBeenCalled();
  expect(tagRepository.deleteLock).toHaveBeenCalledTimes(1);
});

it('fails, releasing as before, when its lock was taken over', async () => {
  const { tagRepository, run } = makeHarness();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tagRepository.releaseLock.mockResolvedValue(false);
  tagRepository.clearLockPending.mockRejectedValue(lockHeld());

  expect(await run(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: 'event-1' }],
  });
  expect(tagRepository.deleteLock).toHaveBeenCalledTimes(1);
});

describe('delivered directly, without a queue', () => {
  const directEvent = {
    id: 'event-1',
    'detail-type': 'entity-updated',
    detail: { entityType, entityId },
  } as unknown as EventBridgeEvent<string, unknown>;

  it('processes the event', async () => {
    const { tagRepository, processor, run } = makeHarness();

    expect(await run(directEvent)).toEqual({ batchItemFailures: [] });
    expect(processor).toHaveBeenCalledTimes(2);
    expect(tagRepository.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('throws on a failure, so Lambda retries the event', async () => {
    const { tagRepository, processor, run } = makeHarness();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    processor.mockImplementationOnce(() => {
      throw new Error('Tag processor failed');
    });

    await expect(run(directEvent)).rejects.toThrow(/event-1/);
    expect(tagRepository.deleteLock).toHaveBeenCalledTimes(1);
  });

  it('marks a held lock and finishes, so Lambda retries nothing', async () => {
    const { getItem, tagRepository, run } = makeHarness();
    tagRepository.createLock.mockRejectedValue(lockHeld());

    expect(await run(directEvent)).toEqual({ batchItemFailures: [] });
    expect(tagRepository.markLockPending).toHaveBeenCalledTimes(1);
    expect(getItem).not.toHaveBeenCalled();
  });

  it('marks only a held lock, and fails on other errors', async () => {
    const { tagRepository, run } = makeHarness();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    tagRepository.createLock.mockRejectedValue(new Error('throttled'));

    await expect(run(directEvent)).rejects.toThrow(/event-1/);
    expect(tagRepository.createLock).toHaveBeenCalledTimes(1);
    expect(tagRepository.markLockPending).not.toHaveBeenCalled();
  });
});
