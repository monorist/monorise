import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import type {
  EventBridgeEvent,
  SQSBatchItemFailure,
  SQSBatchResponse,
  SQSEvent,
  SQSRecord,
} from 'aws-lambda';
import { CORE_EVENT_BUS } from '../configs/service.config';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { EVENT, type EventDetail } from '../types/event';
import { currentApiKey } from './request-context';

const eventBridge = new EventBridgeClient();

type PublishEventProps<T> = {
  payload: T;
  event: EventDetail;
};

type ParsedSQSBusEvent<T = Record<string, any>> = {
  event: EventDetail;
  detail: T;
};

export function parseSQSBusEvent<T>(
  evRecordBody: string,
): ParsedSQSBusEvent<T> {
  const body = JSON.parse(evRecordBody);
  return {
    ...body,
    detail: body.detail,
    event: {
      Source: body.source,
      DetailType: body['detail-type'],
    },
  };
}

/**
 * What a function subscribed to a bus is invoked with: a batch of SQS
 * messages, each holding one event, when the events reach it through a queue,
 * or the event itself when EventBridge invokes it directly (a `QFunction`
 * with `eventDelivery: 'direct'`).
 */
export type ProcessorEvent = SQSEvent | EventBridgeEvent<string, unknown>;

/**
 * Whether `ev` is a batch of SQS messages. SNS and S3 events also have
 * `Records`, but theirs carry no message `body`.
 */
export const isQueueDelivery = (ev: ProcessorEvent): ev is SQSEvent =>
  Array.isArray((ev as SQSEvent).Records) &&
  (ev as SQSEvent).Records.every((record) => typeof record?.body === 'string');

const isBusEvent = (
  ev: ProcessorEvent,
): ev is EventBridgeEvent<string, unknown> =>
  typeof (ev as EventBridgeEvent<string, unknown>)['detail-type'] === 'string';

/**
 * The records to process, shaped as SQS records either way. An event that
 * EventBridge delivered directly becomes one record whose `body` is the event
 * and whose `messageId` is the event's ID. Throws on anything else, such as
 * an SNS or S3 event, so that a failure can't go unreported.
 */
export function deliveredRecords(
  ev: ProcessorEvent,
): Pick<SQSRecord, 'messageId' | 'body'>[] {
  if (isQueueDelivery(ev)) return ev.Records;
  if (isBusEvent(ev)) return [{ messageId: ev.id, body: JSON.stringify(ev) }];
  throw new Error(
    '[monorise] Expected a batch of SQS messages or an EventBridge event.',
  );
}

/**
 * Reports the records that failed so that only they are retried. For a queue,
 * it returns them as `batchItemFailures`. For an event delivered directly, it
 * throws: Lambda then retries the event, and sends it to the dead-letter queue
 * after its last retry.
 */
export function reportFailures(
  ev: ProcessorEvent,
  batchItemFailures: SQSBatchItemFailure[],
): SQSBatchResponse {
  if (!isQueueDelivery(ev) && batchItemFailures.length) {
    throw new Error(
      `[monorise] Event ${ev.id} ('${ev['detail-type']}') failed to process.`,
    );
  }
  return { batchItemFailures };
}

// EventBridge answers 200 when it doesn't accept an entry: the entry carries
// an ErrorCode instead, and the SDK, which retries failed requests, doesn't
// retry it. So a failed entry is retried here, with jittered backoff.
const ENTRY_ATTEMPTS = 3;
const retryDelayMs = (retry: number) =>
  100 * 2 ** (retry - 1) * (0.5 + Math.random() / 2);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends an event to Core's bus. Throws `EVENT_NOT_SENT` once EventBridge has
 * refused it, or hasn't accepted it after retries, and logs the event with
 * its payload, so a lost event can be found and sent again.
 */
export async function publishEvent<T extends Record<string, any>>({
  payload,
  event,
}: PublishEventProps<T>) {
  // An event published while handling an API request records the key that
  // made it, so every change traces back to its caller. Processors publish
  // outside a request, and their events carry no key.
  const apiKey = currentApiKey();
  const entry = {
    ...event,
    Detail: JSON.stringify(apiKey ? { ...payload, apiKey } : payload),
    EventBusName: CORE_EVENT_BUS,
  };

  let reason = '';
  let lastError: unknown;
  let attempts = 0;
  while (attempts < ENTRY_ATTEMPTS) {
    if (attempts > 0) await sleep(retryDelayMs(attempts));
    attempts += 1;
    try {
      const result = await eventBridge.send(
        new PutEventsCommand({ Entries: [entry] }),
      );
      const failed = result.FailedEntryCount ? result.Entries?.[0] : undefined;
      if (!failed) return;
      reason = `${failed.ErrorCode ?? 'Unknown'}: ${failed.ErrorMessage ?? ''}`;
    } catch (error) {
      // The SDK has already retried what can succeed on a retry.
      lastError = error;
      reason = (error as Error)?.message ?? String(error);
      break;
    }
  }

  // A CloudWatch metric (Embedded Metric Format: Lambda turns this log line
  // into the metric), so a lost event can raise an alarm. Written to stdout
  // as it is: under Lambda's JSON log format, console.log wraps a line in a
  // `message` field, where CloudWatch doesn't read it as a metric.
  process.stdout.write(
    `${JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: 'Monorise',
            Dimensions: [['EventBus']],
            Metrics: [{ Name: 'EventsNotSent', Unit: 'Count' }],
          },
        ],
      },
      EventBus: CORE_EVENT_BUS,
      EventsNotSent: 1,
      detailType: event.DetailType,
    })}\n`,
  );
  console.error('[monorise] EVENT_NOT_SENT', {
    source: event.Source,
    detailType: event.DetailType,
    payload,
    attempts,
    reason,
  });
  throw new StandardError(
    StandardErrorCode.EVENT_NOT_SENT,
    `Event '${event.DetailType}' was not sent: ${reason}`,
    lastError,
    { event, payload },
  );
}

/** Whether `err` is publishEvent's `EVENT_NOT_SENT`. */
export function isEventNotSent(err: unknown): boolean {
  return (
    err instanceof StandardError &&
    err.code === StandardErrorCode.EVENT_NOT_SENT
  );
}

/**
 * For a write that is saved: an event that wasn't sent is already logged and
 * counted by publishEvent, and doesn't fail the request. Any other error is
 * thrown.
 */
export function ignoreEventNotSent(err: unknown): void {
  if (!isEventNotSent(err)) throw err;
}

/**
 * Throws the first failure among event sends that were all left to finish, so
 * one failed send doesn't stop the others.
 */
export function throwFirstFailure(results: PromiseSettledResult<unknown>[]) {
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failed) throw failed.reason;
}
