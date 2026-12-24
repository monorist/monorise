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
  // Released only while this worker still holds it.
  expect(tagRepository.deleteLock).toHaveBeenCalledWith({
    entityType,
    entityId,
    owner: 'lock-owner',
  });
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
  expect(tagRepository.deleteLock).toHaveBeenCalledTimes(1);
  expect(await run(event)).toEqual({ batchItemFailures: [] });
  expect(getItem).toHaveBeenCalledTimes(2);
  expect(tagRepository.deleteLock).toHaveBeenCalledTimes(2);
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

it('holds the lock until a few seconds after the worker must stop', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  getItem.mockResolvedValueOnce({});

  // 29.2 seconds left: rounded up to 30, plus the 5-second margin.
  await run(event, { getRemainingTimeInMillis: () => 29_200 });

  expect(tagRepository.createLock).toHaveBeenCalledWith({
    entityType,
    entityId,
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
  });
});

// What DynamoDB throws when the lock's condition fails: another worker
// holds it.
const lockHeld = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

// A queue's batch runs its records one after another, so waits would add up
// past the function's timeout: a held lock fails the record at once.
it('through a queue, hands back a record whose lock is held without waiting', async () => {
  const { getItem, tagRepository, run } = makeHarness();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tagRepository.createLock.mockRejectedValue(lockHeld());

  expect(await run(event)).toEqual({
    batchItemFailures: [{ itemIdentifier: 'event-1' }],
  });
  expect(tagRepository.createLock).toHaveBeenCalledTimes(1);
  expect(getItem).not.toHaveBeenCalled();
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
    expect(tagRepository.deleteLock).toHaveBeenCalledTimes(1);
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

  it('waits for a lock another worker holds, then processes the event', async () => {
    vi.useFakeTimers();
    try {
      const { tagRepository, processor, run } = makeHarness();
      tagRepository.createLock
        .mockRejectedValueOnce(lockHeld())
        .mockRejectedValueOnce(lockHeld());

      const result = run(directEvent);
      await vi.runAllTimersAsync();

      expect(await result).toEqual({ batchItemFailures: [] });
      expect(tagRepository.createLock).toHaveBeenCalledTimes(3);
      expect(processor).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws after four tries if the lock stays held', async () => {
    vi.useFakeTimers();
    try {
      const { getItem, tagRepository, run } = makeHarness();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      tagRepository.createLock.mockRejectedValue(lockHeld());

      const result = run(directEvent).catch((err: unknown) => err);
      await vi.runAllTimersAsync();

      expect(await result).toBeInstanceOf(Error);
      expect(tagRepository.createLock).toHaveBeenCalledTimes(4);
      expect(getItem).not.toHaveBeenCalled();
      expect(tagRepository.deleteLock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits only for a held lock, not on other errors', async () => {
    const { tagRepository, run } = makeHarness();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    tagRepository.createLock.mockRejectedValue(new Error('throttled'));

    await expect(run(directEvent)).rejects.toThrow(/event-1/);
    expect(tagRepository.createLock).toHaveBeenCalledTimes(1);
  });
});
