import type { EventBridgeEvent, SQSEvent } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { EVENT } from '../../types/event';
import { deliveredRecords, parseSQSBusEvent, reportFailures } from '../event';

vi.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: vi.fn(() => ({ send: vi.fn() })),
  PutEventsCommand: vi.fn(),
}));

const detail = { entityType: 'learner', entityId: 'l1' };

// What EventBridge invokes a function with when it targets it directly.
const busEvent = {
  version: '0',
  id: 'event-1',
  source: EVENT.CORE.ENTITY_UPDATED.Source,
  'detail-type': EVENT.CORE.ENTITY_UPDATED.DetailType,
  account: '123456789012',
  time: '2026-12-23T00:00:00Z',
  region: 'us-east-1',
  resources: [],
  detail,
} as EventBridgeEvent<string, typeof detail>;

// The same event delivered through a queue: the message body is the event.
const sqsEvent = {
  Records: [
    { messageId: 'm1', body: JSON.stringify(busEvent) },
    { messageId: 'm2', body: JSON.stringify({ ...busEvent, id: 'event-2' }) },
  ],
} as unknown as SQSEvent;

describe('deliveredRecords', () => {
  it("returns a queue's records as they are", () => {
    expect(deliveredRecords(sqsEvent)).toBe(sqsEvent.Records);
  });

  it('turns an event delivered directly into one record, keyed by its ID', () => {
    const records = deliveredRecords(busEvent);

    expect(records).toHaveLength(1);
    expect(records[0].messageId).toBe('event-1');
  });

  // SNS and S3 events have Records too, without a message body.
  it('throws on an event it does not read, so its failure is not lost', () => {
    const snsEvent = {
      Records: [{ EventSource: 'aws:sns', Sns: { Message: '{}' } }],
    } as unknown as SQSEvent;

    expect(() => deliveredRecords(snsEvent)).toThrow(
      /SQS messages or an EventBridge event/,
    );
    expect(() => deliveredRecords({} as unknown as SQSEvent)).toThrow();
  });

  it('reads the same either way', () => {
    const [direct] = deliveredRecords(busEvent);
    const [queued] = deliveredRecords(sqsEvent);

    const fromDirect = parseSQSBusEvent(direct.body);
    const fromQueue = parseSQSBusEvent(queued.body);

    expect(fromDirect).toEqual(fromQueue);
    expect(fromDirect.detail).toEqual(detail);
    expect(fromDirect.event).toEqual({
      Source: EVENT.CORE.ENTITY_UPDATED.Source,
      DetailType: EVENT.CORE.ENTITY_UPDATED.DetailType,
    });
  });
});

describe('reportFailures', () => {
  it("returns a queue's failed records for SQS to retry", () => {
    const failures = [{ itemIdentifier: 'm2' }];

    expect(reportFailures(sqsEvent, failures)).toEqual({
      batchItemFailures: failures,
    });
  });

  it("throws for a failure in an SNS event, which Lambda doesn't read failures from", () => {
    const snsEvent = {
      Records: [{ EventSource: 'aws:sns', Sns: { Message: '{}' } }],
    } as unknown as SQSEvent;

    expect(() => reportFailures(snsEvent, [{ itemIdentifier: 'x' }])).toThrow();
  });

  it('returns nothing to retry for a direct event that succeeded', () => {
    expect(reportFailures(busEvent, [])).toEqual({ batchItemFailures: [] });
  });

  // Lambda retries an asynchronous invocation only when it throws.
  it('throws for a direct event that failed, so Lambda retries it', () => {
    expect(() =>
      reportFailures(busEvent, [{ itemIdentifier: 'event-1' }]),
    ).toThrow(/Event event-1 \('entity-updated'\) failed to process/);
  });
});
