import type { EventBridgeEvent, SQSEvent } from 'aws-lambda';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import type { DependencyContainer } from '../services/DependencyContainer';
import { EVENT } from '../types/event';
import { handler } from './create-entity-processor';

const sqsEvent = (): SQSEvent =>
  ({
    Records: [
      {
        messageId: 'm1',
        body: JSON.stringify({
          source: EVENT.CORE.CREATE_ENTITY.Source,
          'detail-type': EVENT.CORE.CREATE_ENTITY.DetailType,
          detail: {
            entityType: 'learner',
            entityPayload: { name: 'Ann' },
            options: {},
          },
        }),
      },
    ],
  }) as unknown as SQSEvent;

// The same event as EventBridge delivers it to a function it invokes directly.
const directEvent = () =>
  ({
    id: 'event-1',
    ...JSON.parse(sqsEvent().Records[0].body),
  }) as EventBridgeEvent<string, unknown>;

const containerWith = (createEntity: ReturnType<typeof vi.fn>) =>
  ({ entityService: { createEntity } }) as unknown as DependencyContainer;

const run = (failure: unknown) =>
  handler(containerWith(vi.fn().mockRejectedValue(failure)))(sqsEvent());

describe('create-entity processor', () => {
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logged.mockRestore();
  });

  // The entity was saved before the event was lost: a retry would create it
  // again, under a new id.
  it('does not retry a create whose event was not sent', async () => {
    const result = await run(
      new StandardError(
        StandardErrorCode.EVENT_NOT_SENT,
        "Event 'entity-created' was not sent: InternalFailure",
      ),
    );
    expect(result.batchItemFailures).toEqual([]);
  });

  it('still retries any other failure', async () => {
    const result = await run(new Error('throttled'));
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
  });

  describe('delivered directly, without a queue', () => {
    it('creates the entity from the event', async () => {
      const createEntity = vi.fn().mockResolvedValue({});
      await handler(containerWith(createEntity))(directEvent());

      expect(createEntity).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'learner',
          entityPayload: { name: 'Ann' },
        }),
      );
    });

    it('throws on a failure to retry, so Lambda retries the event', async () => {
      const createEntity = vi.fn().mockRejectedValue(new Error('throttled'));

      await expect(
        handler(containerWith(createEntity))(directEvent()),
      ).rejects.toThrow(/event-1/);
    });

    it('finishes without throwing on a failure not to retry', async () => {
      const createEntity = vi
        .fn()
        .mockRejectedValue(
          new StandardError(StandardErrorCode.EVENT_NOT_SENT, 'not sent'),
        );

      await expect(
        handler(containerWith(createEntity))(directEvent()),
      ).resolves.toEqual({ batchItemFailures: [] });
    });
  });
});
