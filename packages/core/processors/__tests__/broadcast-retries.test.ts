import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import {
  DynamoDB,
  InternalServerError,
  ProvisionedThroughputExceededException,
} from '@aws-sdk/client-dynamodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketRepository } from '../../data/WebSocket';
import { BROADCAST_DYNAMODB_RETRIES, broadcast } from '../websocket-processor';

// A DynamoDB error the broadcast's client couldn't get past dropped every
// change in its stream batch: the handler logged it and returned, so the
// batch counted as delivered and the stream never retried it. Now the
// client retries for longer, and a record that still fails is reported, so
// Lambda runs it again. A record that fails because of its data is logged
// and skipped, as before: it would fail the same way every time.

const send = vi.spyOn(ApiGatewayManagementApiClient.prototype, 'send');
const errors = vi.spyOn(console, 'error');

beforeEach(() => {
  send.mockReset().mockResolvedValue({} as never);
  errors.mockReset().mockImplementation(() => {});
});

const sentTo = () =>
  send.mock.calls.map(
    ([command]) => (command.input as { ConnectionId: string }).ConnectionId,
  );

const entityChange = (entityId: string, SequenceNumber: string) => ({
  eventName: 'MODIFY',
  dynamodb: {
    SequenceNumber,
    NewImage: {
      PK: { S: `student#${entityId}` },
      SK: { S: '#METADATA#' },
      entityType: { S: 'student' },
      entityId: { S: entityId },
      data: { M: { name: { S: entityId } } },
    } as Record<string, unknown>,
  },
});

const subscription = (connectionId: string) => ({
  PK: 'SUB#ENTITY#student',
  SK: `CONN#${connectionId}`,
  connectionId,
  subscriptionType: 'entity-type',
});

const run = (websocketRepository: unknown, Records: unknown[]) =>
  broadcast({
    websocketRepository,
    config: { EntityConfig: { student: {}, course: {} } },
  } as never)({ Records } as never);

describe("the broadcast function's DynamoDB client", () => {
  /** A repository whose DynamoDB answers each request with the next answer. */
  const answering = (...answers: (() => object)[]) => {
    const handle = vi.fn(async () => {
      const answer =
        answers[Math.min(handle.mock.calls.length, answers.length) - 1]();
      const failed = '__type' in answer;
      return {
        response: {
          statusCode: failed ? 500 : 200,
          headers: {
            'content-type': 'application/x-amz-json-1.0',
            ...(failed && { 'x-amzn-errortype': 'InternalServerError' }),
          },
          body: new TextEncoder().encode(JSON.stringify(answer)),
        },
      };
    });
    const client = new DynamoDB({
      ...BROADCAST_DYNAMODB_RETRIES,
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestHandler: { handle } as never,
    });
    return { repo: new WebSocketRepository('table', client), handle };
  };
  const serverError = () => ({
    __type: 'com.amazonaws.dynamodb.v20120810#InternalServerError',
    message: 'Internal server error',
  });
  const subscriber = () => ({
    Items: [
      {
        PK: { S: 'SUB#ENTITY#student' },
        SK: { S: 'CONN#conn-1' },
        connectionId: { S: 'conn-1' },
        subscriptionType: { S: 'entity-type' },
      },
    ],
    Count: 1,
  });

  it('retries a 500 past the SDK default of 3 attempts, and delivers once it clears', async () => {
    const { repo } = answering(
      serverError,
      serverError,
      serverError,
      subscriber,
    );

    const result = await run(repo, [entityChange('s1', '100')]);

    expect(sentTo()).toEqual(['conn-1']);
    expect(result).toEqual({ batchItemFailures: [] });
  }, 15_000);

  it("reports a record whose 500 outlasts the client's retries, by its sequence number", async () => {
    const { repo, handle } = answering(serverError);

    const result = await run(repo, [entityChange('s1', '100')]);

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: '100' }] });
    expect(handle).toHaveBeenCalledTimes(6);
    expect(sentTo()).toEqual([]);
  }, 15_000);
});

describe('a broadcast that fails', () => {
  /** The nth subscription read fails with `failures[n]`. */
  const repo = (failures: Record<number, unknown> = {}) => {
    let reads = 0;
    return {
      querySubscriptionsByKey: vi.fn(async (subKey: string) => {
        reads += 1;
        if (reads in failures) throw failures[reads];
        return [{ ...subscription(`conn-${reads}`), PK: subKey }];
      }),
      queryFeedEntityTypes: vi.fn().mockResolvedValue([]),
      queryMutualConnectionsOfType: vi.fn().mockResolvedValue([]),
      queryFeedSubscriptions: vi.fn().mockResolvedValue([]),
      deleteSubscription: vi.fn().mockResolvedValue(undefined),
    };
  };
  const batch = [
    entityChange('s1', '101'),
    entityChange('s2', '102'),
    entityChange('s3', '103'),
  ];

  it.each([
    [
      'a 500',
      new InternalServerError({
        message: 'Internal server error',
        $metadata: { httpStatusCode: 500, attempts: 6 },
      }),
    ],
    [
      'throttling',
      new ProvisionedThroughputExceededException({
        message: 'Throughput exceeded',
        $metadata: { httpStatusCode: 400 },
      }),
    ],
    [
      'a dropped connection',
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    ],
    [
      'a timeout',
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    ],
  ])(
    'with %s, reports that record and still broadcasts the ones after it',
    async (_, error) => {
      const result = await run(repo({ 2: error }), batch);

      // Lambda retries from the earliest record reported, in order.
      expect(result).toEqual({
        batchItemFailures: [{ itemIdentifier: '102' }],
      });
      expect(sentTo()).toEqual(['conn-1', 'conn-3']);
    },
  );

  it.each([
    [
      'a request DynamoDB refuses',
      Object.assign(new Error('Invalid KeyConditionExpression'), {
        name: 'ValidationException',
        $fault: 'client',
        $metadata: { httpStatusCode: 400 },
      }),
    ],
    [
      'a bug',
      new TypeError("Cannot read properties of undefined (reading 'S')"),
    ],
  ])('with %s, logs and skips that record', async (_, error) => {
    const result = await run(repo({ 2: error }), batch);

    expect(result).toEqual({ batchItemFailures: [] });
    expect(errors).toHaveBeenCalledWith('Error broadcasting:', error);
    expect(sentTo()).toEqual(['conn-1', 'conn-3']);
  });

  it("logs and skips a relationship change whose data can't be read", async () => {
    const unreadable = {
      eventName: 'MODIFY',
      dynamodb: {
        SequenceNumber: '102',
        NewImage: {
          PK: { S: 'course#c1' },
          SK: { S: 'student#s2' },
          // An attribute with no value: reading it throws.
          data: { M: { name: {} } },
        },
      },
    };

    const result = await run(repo(), [
      entityChange('s1', '101'),
      unreadable,
      entityChange('s3', '103'),
    ]);

    expect(result).toEqual({ batchItemFailures: [] });
    expect(errors).toHaveBeenCalledWith(
      'Error broadcasting:',
      expect.any(Error),
    );
    // The relationship's change is read before its subscribers are.
    expect(sentTo()).toEqual(['conn-1', 'conn-2']);
  });

  it('reports nothing for a batch that broadcasts', async () => {
    expect(await run(repo(), batch)).toEqual({ batchItemFailures: [] });
    expect(sentTo()).toEqual(['conn-1', 'conn-2', 'conn-3']);
  });

  // The batch caches each type's feed notes. A failed read stayed cached,
  // so every later record of that type failed without reading again.
  it("reads a type's feed notes again for the next record after a read fails", async () => {
    const wsRepo = repo();
    wsRepo.queryFeedEntityTypes
      .mockRejectedValueOnce(
        new ProvisionedThroughputExceededException({
          message: 'Throughput exceeded',
          $metadata: { httpStatusCode: 400 },
        }),
      )
      .mockResolvedValue(['student']);
    wsRepo.queryFeedSubscriptions.mockImplementation(
      async (_: string, entityId: string) => [
        { connectionId: `feed-${entityId}` },
      ],
    );

    const result = await run(wsRepo, batch.slice(0, 2));

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: '101' }] });
    expect(wsRepo.queryFeedEntityTypes).toHaveBeenCalledTimes(2);
    expect(sentTo()).toEqual(['conn-1', 'conn-2', 'feed-s2']);
  });
});
