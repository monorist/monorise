import type { SQSEvent } from 'aws-lambda';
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

const run = (failure: unknown) => {
  const createEntity = vi.fn().mockRejectedValue(failure);
  const container = {
    entityService: { createEntity },
  } as unknown as DependencyContainer;
  return handler(container)(sqsEvent());
};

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
});
