import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  $default,
  broadcast,
  broadcastToFeedSubscribers,
  mayFollow,
  mutualEventType,
} from './websocket-processor';

/**
 * Regression coverage for feed fan-out.
 *
 * The subject of a feed is always a candidate recipient of its own changes.
 * An earlier version returned as soon as its relationship lookup came back
 * empty, which happened before the subject was added to the recipient set --
 * so a subscriber watching an entity with no mutual connections received
 * nothing at all, with no error anywhere to indicate it.
 *
 * Feed notes (`queryFeedEntityTypes`) say which feed entity types may follow
 * the changed type; here every type the fixtures use is noted.
 */
const message = { type: 'entity.updated' } as never;

function makeManagementApi() {
  return { send: vi.fn().mockResolvedValue(undefined) };
}

function makeWsRepo(opts: {
  mutualConnections?: { entityType: string; entityId: string }[];
  feedEntityTypes?: string[];
  feedSubs: Record<
    string,
    | { connectionId: string; feedTypes?: string[]; subscribedAt?: string }[]
    | undefined
  >;
}) {
  return {
    queryFeedEntityTypes: vi
      .fn()
      .mockResolvedValue(opts.feedEntityTypes ?? ['course', 'student']),
    queryMutualConnectionsOfType: vi
      .fn()
      .mockImplementation(
        async (_byType: string, _byId: string, type: string) =>
          (opts.mutualConnections ?? [])
            .filter((c) => c.entityType === type)
            .map((c) => c.entityId),
      ),
    queryFeedSubscriptions: vi
      .fn()
      .mockImplementation(
        async (entityType: string, entityId: string) =>
          opts.feedSubs[`${entityType}:${entityId}`] ?? [],
      ),
    deleteSubscription: vi.fn().mockResolvedValue(undefined),
  };
}

describe('broadcastToFeedSubscribers', () => {
  it('delivers to a subscriber whose subject has no mutual connections', async () => {
    const managementApi = makeManagementApi();
    const wsRepo = makeWsRepo({
      mutualConnections: [],
      feedSubs: { 'course:c1': [{ connectionId: 'conn-1' }] },
    });

    await broadcastToFeedSubscribers(
      managementApi as never,
      wsRepo as never,
      'course',
      'c1',
      'course',
      message,
    );

    expect(managementApi.send).toHaveBeenCalledTimes(1);
  });

  it('still delivers to entities reached through a mutual', async () => {
    const managementApi = makeManagementApi();
    const wsRepo = makeWsRepo({
      mutualConnections: [{ entityType: 'student', entityId: 's1' }],
      feedSubs: { 'student:s1': [{ connectionId: 'conn-2' }] },
    });

    await broadcastToFeedSubscribers(
      managementApi as never,
      wsRepo as never,
      'course',
      'c1',
      'course',
      message,
    );

    expect(managementApi.send).toHaveBeenCalledTimes(1);
  });

  it('sends a connection one message when it is reachable twice over', async () => {
    const managementApi = makeManagementApi();
    const wsRepo = makeWsRepo({
      mutualConnections: [{ entityType: 'student', entityId: 's1' }],
      feedSubs: {
        'course:c1': [{ connectionId: 'conn-dup' }],
        'student:s1': [{ connectionId: 'conn-dup' }],
      },
    });

    await broadcastToFeedSubscribers(
      managementApi as never,
      wsRepo as never,
      'course',
      'c1',
      'course',
      message,
    );

    expect(managementApi.send).toHaveBeenCalledTimes(1);
  });

  it('respects the feedTypes whitelist', async () => {
    const managementApi = makeManagementApi();
    const wsRepo = makeWsRepo({
      mutualConnections: [],
      feedSubs: {
        'course:c1': [{ connectionId: 'conn-3', feedTypes: ['enrollment'] }],
      },
    });

    await broadcastToFeedSubscribers(
      managementApi as never,
      wsRepo as never,
      'course',
      'c1',
      'badge',
      message,
    );

    expect(managementApi.send).not.toHaveBeenCalled();
  });

  it('reads nothing more when no live feed follows the changed type', async () => {
    const managementApi = makeManagementApi();
    const wsRepo = makeWsRepo({
      feedEntityTypes: [],
      mutualConnections: [{ entityType: 'student', entityId: 's1' }],
      feedSubs: { 'student:s1': [{ connectionId: 'conn-4' }] },
    });

    await broadcastToFeedSubscribers(
      managementApi as never,
      wsRepo as never,
      'course',
      'c1',
      'course',
      message,
    );

    expect(wsRepo.queryMutualConnectionsOfType).not.toHaveBeenCalled();
    expect(wsRepo.queryFeedSubscriptions).not.toHaveBeenCalled();
    expect(managementApi.send).not.toHaveBeenCalled();
  });

  it('reads the feed notes once per changed type for a batch', async () => {
    const wsRepo = makeWsRepo({ feedSubs: {} });
    const notes = new Map<string, Promise<string[]>>();

    for (const id of ['c1', 'c2']) {
      await broadcastToFeedSubscribers(
        makeManagementApi() as never,
        wsRepo as never,
        'course',
        id,
        'course',
        message,
        notes,
      );
    }

    expect(wsRepo.queryFeedEntityTypes).toHaveBeenCalledTimes(1);
  });
});

describe('mayFollow', () => {
  afterEach(() => {
    Reflect.deleteProperty(process.env, 'WEBSOCKET_ALLOW_UNVERIFIED_TOKENS');
  });

  const ticketed = {
    connectionId: 'c',
    subscriberId: 'u1',
    entityType: 'workspace',
    entityId: 'w1',
    grants: {
      entityTypes: ['channel'],
      mutuals: [
        { byEntityType: 'channel', byEntityId: 'c1', entityType: 'message' },
      ],
      channels: ['typing:c1', 'presence:*'],
    },
  };

  it('allows only what a ticket grants', () => {
    expect(mayFollow(ticketed, { entityType: 'channel' })).toBe(true);
    expect(mayFollow(ticketed, { entityType: 'message' })).toBe(false);
    expect(
      mayFollow(ticketed, {
        byEntityType: 'channel',
        byEntityId: 'c1',
        mutualEntityType: 'message',
      }),
    ).toBe(true);
    expect(
      mayFollow(ticketed, {
        byEntityType: 'channel',
        byEntityId: 'c9',
        mutualEntityType: 'message',
      }),
    ).toBe(false);
    expect(mayFollow(ticketed, { channel: 'typing:c1' })).toBe(true);
    expect(mayFollow(ticketed, { channel: 'typing:c2' })).toBe(false);
    expect(mayFollow(ticketed, { channel: 'presence:w1' })).toBe(true);
  });

  it('allows nothing beyond the feed without grants, or without a connection', () => {
    const { grants: _, ...bare } = ticketed;
    expect(mayFollow(bare, { entityType: 'channel' })).toBe(false);
    expect(mayFollow(bare, { channel: 'typing:c1' })).toBe(false);
    expect(mayFollow(undefined, { channel: 'typing:c1' })).toBe(false);
  });

  it('lets an unverified token connection follow anything only while allowed', () => {
    const unverified = {
      connectionId: 'c',
      subscriberId: 'x',
      unverified: true,
    };
    expect(mayFollow(unverified, { entityType: 'channel' })).toBe(false);
    process.env.WEBSOCKET_ALLOW_UNVERIFIED_TOKENS = 'true';
    expect(mayFollow(unverified, { entityType: 'channel' })).toBe(true);
  });
});

/**
 * Regression coverage for which stream records `broadcast` treats as
 * broadcastable.
 *
 * This filter has been wrong twice in opposite directions, so it is worth
 * pinning from both sides. Deciding "internal" by testing whether the PK's
 * first segment is all-uppercase silently disables every broadcast for a
 * consumer entity type that happens to be all-caps. Replacing that with a
 * list of known internal prefixes leaks whatever the list forgets -- notably
 * `EMAIL#`, whose SK is `{entityType}#{entityId}` and therefore parses as a
 * mutual pointing at a REAL entity, delivering a user their own email row.
 *
 * Both cases are covered below; the config allowlist is what satisfies them
 * at once.
 */
function makeBroadcastRecord(pk: string, sk: string) {
  return {
    eventName: 'MODIFY',
    dynamodb: { NewImage: { PK: { S: pk }, SK: { S: sk } } },
  };
}

function makeContainer(entityTypes: string[]) {
  const wsRepo = {
    querySubscriptionsByKey: vi.fn().mockResolvedValue([]),
    queryFeedEntityTypes: vi.fn().mockResolvedValue([]),
    queryMutualConnectionsOfType: vi.fn().mockResolvedValue([]),
    queryFeedSubscriptions: vi.fn().mockResolvedValue([]),
    deleteSubscription: vi.fn().mockResolvedValue(undefined),
  };
  const config = {
    EntityConfig: Object.fromEntries(entityTypes.map((t) => [t, {}])),
  };
  return { container: { websocketRepository: wsRepo, config }, wsRepo };
}

describe('broadcast record filtering', () => {
  it('ignores an EMAIL# record, whose SK would otherwise parse as a mutual', async () => {
    const { container, wsRepo } = makeContainer(['student']);

    await broadcast(container as never)({
      Records: [makeBroadcastRecord('EMAIL#alice@example.com', 'student#s1')],
    } as never);

    expect(wsRepo.queryFeedEntityTypes).not.toHaveBeenCalled();
    expect(wsRepo.querySubscriptionsByKey).not.toHaveBeenCalled();
  });

  it('ignores TAG# and UNIQUE# records', async () => {
    const { container, wsRepo } = makeContainer(['student']);

    await broadcast(container as never)({
      Records: [
        makeBroadcastRecord('TAG#student#s1', '#LOCK#'),
        makeBroadcastRecord('UNIQUE#email#alice@example.com', 'student'),
      ],
    } as never);

    expect(wsRepo.queryFeedEntityTypes).not.toHaveBeenCalled();
    expect(wsRepo.querySubscriptionsByKey).not.toHaveBeenCalled();
  });

  it('still broadcasts an all-caps entity type, which the casing heuristic dropped', async () => {
    const { container, wsRepo } = makeContainer(['COURSE']);

    await broadcast(container as never)({
      Records: [makeBroadcastRecord('COURSE#c1', '#METADATA#')],
    } as never);

    expect(wsRepo.querySubscriptionsByKey).toHaveBeenCalled();
  });
});

// A deleted relationship isn't removed: it gets an expiresAt, and TTL removes
// the row later. Every read treats an expiring record as gone, so its
// broadcast must too, or clients put a deleted link back.
describe('mutualEventType', () => {
  const live = { PK: { S: 'channel#c1' }, SK: { S: 'message#m1' } };
  const expiring = { ...live, expiresAt: { N: '1797000000' } };

  it('sends a delete that marks the record expiring as mutual.deleted', () => {
    expect(mutualEventType('MODIFY', expiring, live)).toBe('mutual.deleted');
  });

  it('sends a record inserted already expiring as mutual.deleted', () => {
    expect(mutualEventType('INSERT', expiring, undefined)).toBe(
      'mutual.deleted',
    );
  });

  it('sends a change to a record still expiring as mutual.deleted', () => {
    expect(mutualEventType('MODIFY', expiring, expiring)).toBe(
      'mutual.deleted',
    );
  });

  it('sends a link revived from a delete as mutual.created', () => {
    expect(mutualEventType('MODIFY', live, expiring)).toBe('mutual.created');
  });

  it('sends a plain change as mutual.updated, and a NULL expiresAt is no expiry', () => {
    expect(mutualEventType('MODIFY', live, live)).toBe('mutual.updated');
    expect(
      mutualEventType('MODIFY', { ...live, expiresAt: { NULL: true } }, live),
    ).toBe('mutual.updated');
  });

  it('sends a TTL removal, and any other removal, as mutual.deleted', () => {
    expect(mutualEventType('REMOVE', undefined, expiring)).toBe(
      'mutual.deleted',
    );
    expect(mutualEventType('INSERT', live, undefined)).toBe('mutual.created');
  });
});

// API Gateway opens a connection only once its $connect handler returns. A
// broadcast that picks it in between gets 410, as for a connection that's
// gone. Deleting its rows then would leave it open with no feed: it would
// get ephemerals, but never another record.
describe('a 410 for a connection that may still be opening', () => {
  const gone = Object.assign(new Error('Gone'), {
    name: 'GoneException',
    $metadata: { httpStatusCode: 410 },
  });
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  const feedCase = async (subscribedAt?: string) => {
    const managementApi = { send: vi.fn().mockRejectedValue(gone) };
    const wsRepo = makeWsRepo({
      feedSubs: {
        'course:c1': [
          { connectionId: 'conn-1', ...(subscribedAt && { subscribedAt }) },
        ],
      },
    });
    await broadcastToFeedSubscribers(
      managementApi as never,
      wsRepo as never,
      'course',
      'c1',
      'course',
      message,
    );
    expect(managementApi.send).toHaveBeenCalledTimes(1);
    return wsRepo.deleteSubscription;
  };

  it('keeps a feed subscription written moments ago', async () => {
    expect(await feedCase(ago(1_000))).not.toHaveBeenCalled();
  });

  it('removes a feed subscription past the grace period', async () => {
    expect(await feedCase(ago(60_000))).toHaveBeenCalledWith(
      'SUB#FEED#course#c1',
      'conn-1',
    );
  });

  it('removes a feed subscription with no subscribedAt, as before', async () => {
    expect(await feedCase(undefined)).toHaveBeenCalledWith(
      'SUB#FEED#course#c1',
      'conn-1',
    );
  });

  const typeCase = async (subscribedAt: string) => {
    const { container, wsRepo } = makeContainer(['student']);
    wsRepo.querySubscriptionsByKey.mockResolvedValue([
      {
        PK: 'SUB#ENTITY#student',
        SK: 'CONN#conn-2',
        connectionId: 'conn-2',
        subscriptionType: 'entity-type',
        subscribedAt,
      },
    ]);
    const send = vi
      .spyOn(ApiGatewayManagementApiClient.prototype, 'send')
      .mockRejectedValue(gone as never);
    try {
      await broadcast(container as never)({
        Records: [makeBroadcastRecord('student#s1', '#METADATA#')],
      } as never);
      expect(send).toHaveBeenCalled();
    } finally {
      send.mockRestore();
    }
    return wsRepo.deleteSubscription;
  };

  it('keeps an entity-type subscription written moments ago', async () => {
    expect(await typeCase(ago(1_000))).not.toHaveBeenCalled();
  });

  it('removes an entity-type subscription past the grace period', async () => {
    expect(await typeCase(ago(60_000))).toHaveBeenCalledWith(
      'SUB#ENTITY#student',
      'conn-2',
    );
  });
});

// A sender can disconnect before $default replies to it. Its ack, pong or
// error reply then gets a 410, which isn't the message's failure: $default
// returns as it would have, and leaves the connection's rows to $disconnect.
describe('$default replying to a sender that is gone', () => {
  const goneException = Object.assign(new Error('Gone'), {
    name: 'GoneException',
    $metadata: { httpStatusCode: 410 },
  });
  // A 410 the SDK didn't name GoneException.
  const bare410 = Object.assign(new Error('Gone'), {
    $metadata: { httpStatusCode: 410 },
  });

  const makeRepo = () => ({
    getConnection: vi.fn().mockResolvedValue({
      connectionId: 'conn-1',
      subscriberId: 'u1',
      grants: { entityTypes: ['student'], channels: ['typing:*'] },
    }),
    createSubscription: vi.fn().mockResolvedValue(undefined),
    deleteSubscription: vi.fn().mockResolvedValue(undefined),
    deleteConnection: vi.fn().mockResolvedValue(undefined),
    removeConnection: vi.fn().mockResolvedValue(undefined),
    querySubscriptionsByKey: vi.fn().mockResolvedValue([]),
  });

  const send = (action: string, payload?: unknown, repo = makeRepo()) => {
    const handle = $default({ websocketRepository: repo } as never);
    const result = handle({
      requestContext: { connectionId: 'conn-1' },
      body: JSON.stringify({ action, id: 'm1', payload }),
    } as never) as Promise<{ statusCode: number; body: string }>;
    return { repo, result };
  };

  const rejectSendsWith = (error: unknown) =>
    vi
      .spyOn(ApiGatewayManagementApiClient.prototype, 'send')
      .mockRejectedValue(error as never);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns normally when the subscribe ack finds the sender gone', async () => {
    const post = rejectSendsWith(goneException);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { repo, result } = send('subscribe', { entityType: 'student' });

    expect(await result).toEqual({ statusCode: 200, body: 'Subscribed' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(repo.createSubscription).toHaveBeenCalledTimes(1);
    expect(repo.deleteSubscription).not.toHaveBeenCalled();
    expect(repo.removeConnection).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('returns normally when the unsubscribe ack gets a bare 410', async () => {
    rejectSendsWith(bare410);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { repo, result } = send('unsubscribe', { entityType: 'student' });

    expect(await result).toEqual({ statusCode: 200, body: 'Unsubscribed' });
    // Only the unsubscribe's own delete.
    expect(repo.deleteSubscription).toHaveBeenCalledTimes(1);
    expect(repo.removeConnection).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('returns normally when the pong finds the sender gone', async () => {
    rejectSendsWith(goneException);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { result } = send('ping');

    expect(await result).toEqual({ statusCode: 200, body: 'Pong' });
    expect(error).not.toHaveBeenCalled();
  });

  it('still refuses when the refusal finds the sender gone', async () => {
    rejectSendsWith(goneException);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { repo, result } = send('subscribe', { entityType: 'course' });

    expect((await result).statusCode).toBe(403);
    expect(repo.createSubscription).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('still answers 500 when the ack fails for another reason', async () => {
    const throttled = Object.assign(new Error('Rate exceeded'), {
      name: 'LimitExceededException',
      $metadata: { httpStatusCode: 429 },
    });
    const post = rejectSendsWith(throttled);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { result } = send('ping');

    expect(await result).toEqual({
      statusCode: 500,
      body: 'Internal server error',
    });
    expect(error).toHaveBeenCalledWith('Error handling message:', throttled);
    // The pong, then the error reply.
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('still answers 500 when a write fails, even if the sender is gone', async () => {
    rejectSendsWith(goneException);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('write failed');

    const repo = makeRepo();
    repo.createSubscription.mockRejectedValue(failure);

    const { result } = send('subscribe', { entityType: 'student' }, repo);

    expect((await result).statusCode).toBe(500);
    expect(repo.createSubscription).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('Error handling message:', failure);
  });
});

// A frame that's valid JSON but not an object (`null`, a string, an array, a
// number) is no message. Reading `message.id` off `null` used to throw again
// in the error path, failing the invocation instead of answering it.
describe('$default with a frame that is not a JSON object', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['null', '"text"', '[]', '5', 'true'])(
    'answers 400 to %s without throwing or replying',
    async (body) => {
      const post = vi
        .spyOn(ApiGatewayManagementApiClient.prototype, 'send')
        .mockResolvedValue({} as never);
      const repo = { getConnection: vi.fn() };

      const result = await $default({ websocketRepository: repo } as never)({
        requestContext: { connectionId: 'conn-1' },
        body,
      } as never);

      expect(result).toEqual({ statusCode: 400, body: 'Invalid message' });
      expect(repo.getConnection).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    },
  );
});
