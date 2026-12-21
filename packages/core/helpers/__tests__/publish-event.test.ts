import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StandardErrorCode } from '../../errors/standard-error';
import { EVENT } from '../../types/event';
import { publishEvent, throwFirstFailure } from '../event';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: vi.fn(() => ({ send })),
  PutEventsCommand: vi.fn((input) => ({ input })),
}));

const accepted = { FailedEntryCount: 0, Entries: [{ EventId: 'e1' }] };
const refused = {
  FailedEntryCount: 1,
  Entries: [{ ErrorCode: 'InternalFailure', ErrorMessage: 'try again' }],
};

const payload = { entityType: 'learner', entityId: 'l1' };
const send$ = () =>
  publishEvent({ event: EVENT.CORE.ENTITY_UPDATED, payload }).then(
    () => undefined,
    (error: unknown) => error,
  );

describe('publishEvent', () => {
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    send.mockReset();
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    logged.mockRestore();
  });

  it('sends an event once when EventBridge accepts it', async () => {
    send.mockResolvedValue(accepted);
    const result = send$();
    await vi.runAllTimersAsync();
    expect(await result).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  // EventBridge answers 200 with FailedEntryCount for an entry it refused;
  // the SDK doesn't retry that, and it used to pass as sent.
  it('sends again an entry EventBridge did not accept', async () => {
    send.mockResolvedValueOnce(refused).mockResolvedValueOnce(accepted);
    const result = send$();
    await vi.runAllTimersAsync();
    expect(await result).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    expect(logged).not.toHaveBeenCalled();
  });

  it('throws EVENT_NOT_SENT and logs the event when retries run out', async () => {
    const metric = vi.spyOn(console, 'log').mockImplementation(() => {});
    send.mockResolvedValue(refused);
    const result = send$();
    await vi.runAllTimersAsync();
    const error = await result;

    expect(send).toHaveBeenCalledTimes(3);
    expect(error).toMatchObject({
      code: StandardErrorCode.EVENT_NOT_SENT,
      message: expect.stringContaining('InternalFailure'),
    });
    // The error carries the event, so whoever catches it can send it again.
    expect(JSON.parse((error as { context: string }).context)).toEqual({
      event: EVENT.CORE.ENTITY_UPDATED,
      payload,
    });
    expect(logged).toHaveBeenCalledWith('[monorise] EVENT_NOT_SENT', {
      source: EVENT.CORE.ENTITY_UPDATED.Source,
      detailType: 'entity-updated',
      payload,
      attempts: 3,
      reason: 'InternalFailure: try again',
    });
    // One EventsNotSent metric (CloudWatch Embedded Metric Format), for the
    // alarm the SST component sets up.
    const emf = metric.mock.calls
      .map(([line]) => (typeof line === 'string' ? JSON.parse(line) : line))
      .find((line) => line?._aws);
    expect(emf).toMatchObject({
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: 'Monorise',
            Dimensions: [['EventBus']],
            Metrics: [{ Name: 'EventsNotSent', Unit: 'Count' }],
          },
        ],
      },
      EventsNotSent: 1,
      detailType: 'entity-updated',
    });
    expect(emf).toHaveProperty('EventBus');
    metric.mockRestore();
  });

  it('throws EVENT_NOT_SENT at once when the SDK gives up on the request', async () => {
    const denied = Object.assign(new Error('not authorized'), {
      name: 'AccessDeniedException',
    });
    send.mockRejectedValue(denied);
    const result = send$();
    await vi.runAllTimersAsync();
    const error = await result;

    // The SDK already retried what a retry can fix.
    expect(send).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({
      code: StandardErrorCode.EVENT_NOT_SENT,
      lastError: denied,
    });
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe('throwFirstFailure', () => {
  it('throws the first failure, after every send has finished', async () => {
    const first = new Error('first');
    const results = await Promise.allSettled([
      Promise.resolve(1),
      Promise.reject(first),
      Promise.reject(new Error('second')),
    ]);
    expect(() => throwFirstFailure(results)).toThrow(first);
    expect(() => throwFirstFailure(results.slice(0, 1))).not.toThrow();
  });
});
