// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initMonoriseStore } from '../../store/monorise.store';
import { initWebSocketActions } from '../websocket.action';

// A stand-in for the socket: tests say when it connects and drops.
type State = 'connecting' | 'connected' | 'disconnected' | 'reconnecting';
const managers = vi.hoisted(
  () =>
    [] as {
      url: string;
      emit: (state: State) => void;
      disconnect: () => void;
      getState: () => State;
      // Ephemeral channels subscribed, sends, and incoming messages.
      ephemeral: Set<string>;
      sent: { channel: string; data: unknown }[];
      message: (msg: unknown) => void;
    }[],
);
vi.mock('../../websocket', () => ({
  WebSocketManager: class {
    disableAutoReconnect = false;
    private stateHandlers: ((state: State) => void)[] = [];
    private messageHandlers: ((msg: unknown) => void)[] = [];
    ephemeral = new Set<string>();
    sent: { channel: string; data: unknown }[] = [];
    private state: State = 'disconnected';
    constructor(public url: string) {
      managers.push(this as never);
    }
    // Like the real manager, reports its current state at once.
    onStateChange(handler: (state: State) => void) {
      this.stateHandlers.push(handler);
      handler(this.state);
      return () => {};
    }
    onMessage(handler: (msg: unknown) => void) {
      this.messageHandlers.push(handler);
      return () => {};
    }
    message(msg: unknown) {
      for (const handler of this.messageHandlers) handler(msg);
    }
    subscribeEphemeral(channel: string) {
      this.ephemeral.add(channel);
      return `ephemeral:${channel}`;
    }
    unsubscribeEphemeral(subKey: string) {
      this.ephemeral.delete(subKey.replace(/^ephemeral:/, ''));
    }
    sendEphemeral(channel: string, data: unknown) {
      this.sent.push({ channel, data });
    }
    connect() {
      this.state = 'connecting';
    }
    // Like the real manager, closing reports `disconnected`.
    disconnect() {
      this.emit('disconnected');
    }
    getState() {
      return this.state;
    }
    emit(state: State) {
      this.state = state;
      for (const handler of this.stateHandlers) handler(state);
    }
  },
}));

const T = '2026-12-22T01:00:00.000Z';

const list = (isFirstFetched = true) => ({
  dataMap: new Map([['x', { entityId: 'x', updatedAt: T }]]),
  isFirstFetched,
  lastKey: undefined,
});

// `null`: the ticket names no feed types, as an older Core answers.
// `statuses`: the ticket route's answer to each request in turn; once they run
// out, it issues a ticket.
const setup = (
  feedTypes: string[] | null = ['channel', 'message'],
  statuses: number[] = [],
) => {
  const { monoriseStore: store } = initMonoriseStore();
  store.setState((state) => ({
    ...state,
    mutual: {
      // Keyed by the feed's own entity.
      'workspace/w1/channel': list(),
      // A list of a type the feed follows, keyed by a linked record.
      'channel/c1/message': list(),
      // A list the feed doesn't follow.
      'user/u1/team': list(),
      // A single link, and a list never fetched.
      'channel/c1/message/m1': list(),
      'channel/c2/message': list(false),
    },
  }));
  const refetchMutuals = vi.fn().mockResolvedValue(undefined);
  // Keeps the newest copy, as the core actions do; here it marks what it kept.
  const receiveServerCopy = vi.fn(
    (_type: unknown, copy: { data: object }) =>
      ({ ...copy, data: { ...copy.data, kept: true } }) as never,
  );
  // Keeps a relationship record's entity copy, as the core actions do; here
  // it marks the record it returns.
  const receiveLinkedCopy = vi.fn(
    (_state: unknown, _type: unknown, record: object) =>
      ({ ...record, linked: true }) as never,
  );
  const actions = initWebSocketActions(store, {
    listEntities: vi.fn(),
    listEntitiesByEntity: vi.fn(),
    refetchMutuals,
    receiveServerCopy,
    receiveLinkedCopy,
  });
  let ticket = 0;
  const pending = [...statuses];
  const fetchMock = vi.fn(async () => {
    const status = pending.shift();
    if (status !== undefined) return new Response('{}', { status });
    return Response.json({
      ticket: `t${++ticket}`,
      wsUrl: 'wss://ws.example.test',
      expiresIn: 1800,
      ...(feedTypes && { feedTypes }),
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  const onConnected = vi.fn();
  const hook = renderHook(() =>
    actions.useEntityFeed({
      entityType: 'workspace' as never,
      entityId: 'w1',
      onConnected,
    }),
  );
  const refetched = () =>
    refetchMutuals.mock.calls.map(([by, type, id]) => `${by}/${id}/${type}`);
  return {
    receiveServerCopy,
    receiveLinkedCopy,
    hook,
    actions,
    store,
    refetchMutuals,
    refetched,
    onConnected,
    fetchMock,
  };
};

// Lets the ticket fetch and the dynamic import settle.
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
// In 5-second steps, as the hook's sleep check (a gap over 30s) expects.
const waitSteps = async (ms: number) => {
  for (let done = 0; done < ms; done += 5000)
    await wait(Math.min(5000, ms - done));
  await settle();
};
const latest = () => managers[managers.length - 1];
// A drop, then long enough for the longest backoff (32s).
const dropAndWait = async () => {
  await act(async () => latest().emit('disconnected'));
  await waitSteps(35_000);
};

describe('useEntityFeed', () => {
  beforeEach(() => {
    managers.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('refills the loaded lists the feed follows on its first connect', async () => {
    const { hook, refetched, onConnected } = setup();
    await settle();
    expect(managers).toHaveLength(1);

    await act(async () => latest().emit('connected'));

    expect(hook.result.current.isConnected).toBe(true);
    // Not the unfollowed list, the single link or the list never fetched.
    expect(refetched().sort()).toEqual([
      'channel/c1/message',
      'workspace/w1/channel',
    ]);
    expect(onConnected).toHaveBeenCalledWith({ isReconnect: false });
  });

  it('refills only its own entity’s lists when the ticket names no feed types', async () => {
    const { refetched } = setup(null);
    await settle();
    await act(async () => latest().emit('connected'));

    expect(refetched()).toEqual(['workspace/w1/channel']);
  });

  it('reconnects after a drop, refilling again', async () => {
    const { hook, refetched, onConnected } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    await act(async () => latest().emit('disconnected'));
    expect(hook.result.current.isConnected).toBe(false);

    await wait(2000);
    await settle();
    expect(managers).toHaveLength(2);
    await act(async () => latest().emit('connected'));

    expect(onConnected).toHaveBeenLastCalledWith({ isReconnect: true });
    expect(refetched()).toHaveLength(4);
    expect(hook.result.current.error).toBeNull();
  });

  it('retries a connection that never opens, then says it gave up', async () => {
    const { hook } = setup();
    await settle();

    // Every socket closes before it opens: five retries, then it stops.
    for (let attempt = 0; attempt < 6; attempt++) await dropAndWait();

    expect(managers).toHaveLength(6);
    expect(hook.result.current.isConnected).toBe(false);
    expect(hook.result.current.error?.code).toBe('RECONNECT_GAVE_UP');
  });

  it('starts counting again once a connection stays up', async () => {
    const { hook } = setup();
    await settle();
    // Four quick drops use four of the five retries...
    for (let attempt = 0; attempt < 4; attempt++) await dropAndWait();
    expect(managers).toHaveLength(5);
    // ...but a connection that stays up over 5 seconds resets the count, so
    // the next drop gets the first, shortest retry again.
    await act(async () => latest().emit('connected'));
    await waitSteps(6000);
    await act(async () => latest().emit('disconnected'));
    await waitSteps(2000);

    expect(managers).toHaveLength(6);
    expect(hook.result.current.error).toBeNull();
  });

  it('opens no extra connection when it replaces one with a fresh ticket', async () => {
    setup();
    await settle();
    await act(async () => latest().emit('connected'));

    // The ticket refresh, 2 minutes before a 30-minute ticket expires.
    await waitSteps(28 * 60_000);
    expect(managers).toHaveLength(2);
    await act(async () => latest().emit('connected'));
    await waitSteps(20_000);

    expect(managers).toHaveLength(2);
  });

  // A planned renewal replaces a socket that still delivers. Opening the new
  // one before closing the old leaves no gap, so nothing was missed and no
  // list needs reading again.
  it('renews without a gap or a refill: the new socket opens before the old closes', async () => {
    const { hook, refetchMutuals, onConnected } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    const refills = refetchMutuals.mock.calls.length;

    await waitSteps(28 * 60_000);
    expect(managers).toHaveLength(2);
    // Until the new socket opens, the old one stays open and delivering.
    expect(managers[0].getState()).toBe('connected');
    expect(hook.result.current.isConnected).toBe(true);

    await act(async () => latest().emit('connected'));

    expect(managers[0].getState()).toBe('disconnected');
    expect(hook.result.current.isConnected).toBe(true);
    expect(refetchMutuals).toHaveBeenCalledTimes(refills);
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it('refills after a renewal when the old socket dropped before the new one opened', async () => {
    const { refetchMutuals, onConnected } = setup();
    await settle();
    await act(async () => managers[0].emit('connected'));
    const refills = refetchMutuals.mock.calls.length;

    await waitSteps(28 * 60_000);
    await act(async () => managers[0].emit('disconnected'));
    // The renewal's socket is on its way: no separate reconnect.
    await waitSteps(35_000);
    expect(managers).toHaveLength(2);

    await act(async () => managers[1].emit('connected'));

    expect(refetchMutuals.mock.calls.length).toBeGreaterThan(refills);
    expect(onConnected).toHaveBeenLastCalledWith({ isReconnect: true });
  });

  it('keeps the old socket when the renewal’s never opens, and renews again later', async () => {
    const { hook } = setup();
    await settle();
    await act(async () => managers[0].emit('connected'));

    await waitSteps(28 * 60_000);
    await act(async () => managers[1].emit('disconnected'));

    expect(managers[0].getState()).toBe('connected');
    expect(hook.result.current.isConnected).toBe(true);
    expect(hook.result.current.error).toBeNull();

    await waitSteps(60_000);
    expect(managers).toHaveLength(3);
    await act(async () => managers[2].emit('connected'));
    expect(managers[0].getState()).toBe('disconnected');
  });

  it('retries a ticket route that keeps failing, then says it gave up', async () => {
    const { hook, fetchMock } = setup(undefined, Array(10).fill(503));
    await settle();
    for (let attempt = 0; attempt < 5; attempt++) await waitSteps(35_000);

    // The first request and five retries; no socket was ever opened.
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(managers).toHaveLength(0);
    expect(hook.result.current.error?.code).toBe('RECONNECT_GAVE_UP');
    expect(hook.result.current.error?.message).toContain('HTTP 503');
  });

  it('connects once the ticket route recovers within the retries', async () => {
    const { hook } = setup(undefined, [503, 503, 503, 503]);
    await settle();
    for (let attempt = 0; attempt < 4; attempt++) await waitSteps(35_000);

    expect(managers).toHaveLength(1);
    await act(async () => latest().emit('connected'));
    expect(hook.result.current.isConnected).toBe(true);
    expect(hook.result.current.error).toBeNull();
  });

  it('stays connected when a ticket renewal fails, and renews again later', async () => {
    const { hook, fetchMock } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    // The renewal 2 minutes before expiry fails twice.
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await waitSteps(28 * 60_000);

    expect(hook.result.current.isConnected).toBe(true);
    expect(hook.result.current.error).toBeNull();
    expect(managers).toHaveLength(1);

    // A minute later it tries again, fails, then a minute after that succeeds.
    await waitSteps(120_000);
    expect(managers).toHaveLength(2);
  });

  it('connects again on reconnect() after giving up', async () => {
    const { hook } = setup(undefined, Array(6).fill(503));
    await settle();
    for (let attempt = 0; attempt < 5; attempt++) await waitSteps(35_000);
    expect(hook.result.current.error?.code).toBe('RECONNECT_GAVE_UP');

    await act(async () => hook.result.current.reconnect());
    await settle();

    expect(hook.result.current.error).toBeNull();
    expect(managers).toHaveLength(1);
  });

  it('stops at once when the ticket route refuses the user', async () => {
    const { hook, fetchMock } = setup(undefined, [401]);
    await settle();
    await waitSteps(60_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hook.result.current.error?.code).toBe('TICKET_UNAUTHORIZED');
  });

  // Deleting a relationship gives its record an expiresAt. A server from
  // before deletes were broadcast as such sends that as mutual.updated with
  // the record's data, and storing it put the deleted link back.
  it('takes a link whose data carries expiresAt as deleted', async () => {
    const { store } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    const listed = () => [
      ...(store.getState().mutual['channel/c1/message']?.dataMap.keys() ?? []),
    ];
    const link = (entityId: string, extra = {}) => ({
      type: 'mutual.updated',
      id: entityId,
      payload: {
        byEntityType: 'channel',
        byEntityId: 'c1',
        mutualEntityType: 'message',
        entityId,
        data: { entityId, data: { text: entityId }, ...extra },
      },
    });

    await act(async () =>
      latest().message(link('x', { expiresAt: 1797000000 })),
    );
    expect(listed()).not.toContain('x');

    await act(async () => latest().message(link('y')));
    expect(listed()).toContain('y');
  });

  // Its data is a copy of the linked entity, at the version it says.
  it("hands a relationship event's record to the core actions and keeps what they return", async () => {
    const { store, receiveLinkedCopy } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    const record = { entityId: 'y', data: { text: 'y' }, dataUpdatedAt: T };

    await act(async () =>
      latest().message({
        type: 'mutual.created',
        id: 'e1',
        payload: {
          byEntityType: 'channel',
          byEntityId: 'c1',
          mutualEntityType: 'message',
          entityId: 'y',
          data: record,
        },
      }),
    );

    // Its first argument is a draft of the store, gone once the update is.
    expect(receiveLinkedCopy.mock.calls.map(([, ...rest]) => rest)).toEqual([
      ['message', record],
    ]);
    expect(
      store.getState().mutual['channel/c1/message']?.dataMap.get('y'),
    ).toEqual({ ...record, linked: true });
  });
});

// With no shared socket (initializeWebSocketManager), useEphemeralSocket uses
// the most recently mounted feed's connection, so an app with a feed needs no
// second socket. How apps call either hook doesn't change.
describe('a feed’s entity events', () => {
  beforeEach(() => {
    managers.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // An event's copy is a server copy: remembered, and stored only as the
  // newest, so a lagging read after it doesn't replace it.
  it('stores the copy receiveServerCopy keeps', async () => {
    const { store, receiveServerCopy } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    const copy = {
      entityType: 'channel',
      entityId: 'c9',
      data: { name: 'general' },
      createdAt: T,
      updatedAt: T,
    };

    await act(async () =>
      latest().message({
        type: 'entity.updated',
        id: 'e1',
        payload: { entityType: 'channel', entityId: 'c9', data: copy },
      }),
    );

    expect(receiveServerCopy).toHaveBeenCalledWith('channel', copy, undefined);
    expect(store.getState().entity.channel.dataMap.get('c9')?.data).toEqual({
      name: 'general',
      kept: true,
    });
  });
});

describe('useEphemeralSocket over a feed', () => {
  beforeEach(() => {
    managers.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const typing = (id: string, channel = 'typing:c1', senderId = 'u2') => ({
    type: 'ephemeral',
    id,
    payload: { channel, data: { typing: true }, senderId },
  });

  it("subscribes, sends and receives on the feed's connection", async () => {
    const { actions } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    const onMessage = vi.fn();
    const ephemeral = renderHook(() =>
      actions.useEphemeralSocket('typing:c1', { onMessage }),
    );

    expect(ephemeral.result.current.isSubscribed).toBe(true);
    expect([...latest().ephemeral]).toEqual(['typing:c1']);

    act(() => ephemeral.result.current.send({ typing: true }));
    expect(latest().sent).toEqual([
      { channel: 'typing:c1', data: { typing: true } },
    ]);

    await act(async () => latest().message(typing('e1')));
    await act(async () => latest().message(typing('e2', 'typing:other')));
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({ typing: true }, 'u2');
  });

  // A child's effects run before its parent's, so the hook often starts
  // before the feed, whose socket exists only once its ticket arrives.
  it('waits for a feed mounted after it', async () => {
    const { monoriseStore: store } = initMonoriseStore();
    const early = initWebSocketActions(store, {
      listEntities: vi.fn(),
      listEntitiesByEntity: vi.fn(),
      refetchMutuals: vi.fn(),
    });
    const ephemeral = renderHook(() => early.useEphemeralSocket('typing:c1'));
    expect(ephemeral.result.current.isSubscribed).toBe(false);

    setup();
    await settle();

    expect(ephemeral.result.current.isSubscribed).toBe(true);
    expect([...latest().ephemeral]).toEqual(['typing:c1']);
  });

  it('carries its channels over to each new socket the feed opens', async () => {
    const { actions } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    const onMessage = vi.fn();
    renderHook(() => actions.useEphemeralSocket('typing:c1', { onMessage }));

    // A drop, then the reconnect's new socket.
    await act(async () => latest().emit('disconnected'));
    await waitSteps(5_000);
    expect(managers).toHaveLength(2);
    expect([...latest().ephemeral]).toEqual(['typing:c1']);

    await act(async () => latest().emit('connected'));
    await act(async () => latest().message(typing('e1')));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  // While a renewal's socket opens beside the old one, both deliver.
  it('passes on a message once when two of the feed’s sockets deliver it', async () => {
    const { actions } = setup();
    await settle();
    await act(async () => latest().emit('connected'));
    const onMessage = vi.fn();
    renderHook(() => actions.useEphemeralSocket('typing:c1', { onMessage }));

    await act(async () => latest().message(typing('e1')));
    await act(async () => latest().message(typing('e1')));

    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('uses the most recently mounted feed, and the earlier one once it unmounts', async () => {
    const { actions } = setup();
    await settle();
    const first = managers[0];
    const second = renderHook(() =>
      actions.useEntityFeed({
        entityType: 'workspace' as never,
        entityId: 'w2',
      }),
    );
    await settle();
    const secondSocket = latest();
    const ephemeral = renderHook(() => actions.useEphemeralSocket('typing:c1'));

    expect([...secondSocket.ephemeral]).toEqual(['typing:c1']);
    expect([...first.ephemeral]).toEqual([]);

    second.unmount();

    expect(ephemeral.result.current.isSubscribed).toBe(true);
    expect([...first.ephemeral]).toEqual(['typing:c1']);
  });

  // A renewal's socket opens beside the old one, then takes over.
  it('subscribes a renewal socket still opening, so it carries the channel once it takes over', async () => {
    const { actions } = setup();
    await settle();
    await act(async () => managers[0].emit('connected'));
    await waitSteps(28 * 60_000);
    expect(managers).toHaveLength(2);

    renderHook(() => actions.useEphemeralSocket('typing:c1'));

    expect([...managers[0].ephemeral]).toEqual(['typing:c1']);
    expect([...managers[1].ephemeral]).toEqual(['typing:c1']);
    await act(async () => managers[1].emit('connected'));
    expect(managers[0].getState()).toBe('disconnected');
  });

  // Typing right after opening a conversation sends before the feed's ticket
  // has arrived: that send waits for the feed's first socket.
  it('holds a send made before the feed has a socket, and sends it once it does', async () => {
    const { actions } = setup();
    const ephemeral = renderHook(() => actions.useEphemeralSocket('typing:c1'));
    expect(managers).toHaveLength(0);

    act(() => ephemeral.result.current.send({ typing: true }));
    await settle();
    expect(managers).toHaveLength(1);
    expect(latest().sent).toEqual([]);

    await act(async () => latest().emit('connected'));
    expect(latest().sent).toEqual([
      { channel: 'typing:c1', data: { typing: true } },
    ]);
  });

  it('holds a send made after a drop, and sends it on the next socket', async () => {
    const { actions } = setup();
    await settle();
    await act(async () => managers[0].emit('connected'));
    const ephemeral = renderHook(() => actions.useEphemeralSocket('typing:c1'));
    await act(async () => managers[0].emit('disconnected'));

    act(() => ephemeral.result.current.send({ typing: true }));
    expect(managers[0].sent).toEqual([]);

    await waitSteps(5_000);
    expect(managers).toHaveLength(2);
    await act(async () => managers[1].emit('connected'));
    expect(managers[1].sent).toEqual([
      { channel: 'typing:c1', data: { typing: true } },
    ]);
  });

  // Found in review: a send queued on a socket that never opened was lost.
  it('keeps holding a send while a socket opens, so one that fails loses nothing', async () => {
    const { actions } = setup();
    await settle();
    await act(async () => managers[0].emit('connected'));
    const ephemeral = renderHook(() => actions.useEphemeralSocket('typing:c1'));
    await act(async () => managers[0].emit('disconnected'));
    await waitSteps(5_000);
    expect(managers).toHaveLength(2);

    act(() => ephemeral.result.current.send({ typing: 2 }));
    await act(async () => managers[1].emit('disconnected'));
    await waitSteps(10_000);
    expect(managers).toHaveLength(3);
    await act(async () => managers[2].emit('connected'));

    expect(managers[1].sent).toEqual([]);
    expect(managers[2].sent).toEqual([
      { channel: 'typing:c1', data: { typing: 2 } },
    ]);
  });

  it('unsubscribes when the last hook on a channel unmounts', async () => {
    const { actions } = setup();
    await settle();
    const a = renderHook(() => actions.useEphemeralSocket('typing:c1'));
    const b = renderHook(() => actions.useEphemeralSocket('typing:c1'));

    a.unmount();
    expect([...latest().ephemeral]).toEqual(['typing:c1']);
    b.unmount();
    expect([...latest().ephemeral]).toEqual([]);
  });

  it('is not subscribed with no feed and no shared socket', () => {
    const { monoriseStore: store } = initMonoriseStore();
    const actions = initWebSocketActions(store, {
      listEntities: vi.fn(),
      listEntitiesByEntity: vi.fn(),
      refetchMutuals: vi.fn(),
    });
    const ephemeral = renderHook(() => actions.useEphemeralSocket('typing:c1'));
    expect(ephemeral.result.current.isSubscribed).toBe(false);
    // Sending with nowhere to send does nothing, as before.
    act(() => ephemeral.result.current.send({ typing: true }));
  });
});

// Found in review: the real manager reports `disconnected` as soon as a
// handler is added, before it connects. That isn't a drop.
describe('a feed and the state reported before it connects', () => {
  beforeEach(() => {
    managers.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("doesn't retry a first connect that's still opening", async () => {
    const { fetchMock } = setup();
    await settle();
    await waitSteps(10_000);

    expect(managers).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
