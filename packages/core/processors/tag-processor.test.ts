import type { DynamoDB } from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import type { SQSEvent } from 'aws-lambda';
import { afterEach, expect, it, vi } from 'vitest';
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
