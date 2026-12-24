// @vitest-environment happy-dom

import { act, renderHook } from '@testing-library/react';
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
      message: (msg: unknown) => void;
      disconnect: () => void;
    }[],
);
vi.mock('../../websocket', () => ({
  WebSocketManager: class {
    disableAutoReconnect = false;
    private stateHandlers: ((state: State) => void)[] = [];
    private messageHandlers: ((msg: unknown) => void)[] = [];
    private state: State = 'disconnected';
    constructor(public url: string) {
      managers.push(this as never);
    }
    onStateChange(handler: (state: State) => void) {
      this.stateHandlers.push(handler);
      return () => {};
    }
    onMessage(handler: (msg: unknown) => void) {
      this.messageHandlers.push(handler);
      return () => {};
    }
    message(msg: unknown) {
      for (const handler of this.messageHandlers) handler(msg);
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
  const actions = initWebSocketActions(store, {
    listEntities: vi.fn(),
    listEntitiesByEntity: vi.fn(),
    refetchMutuals,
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
  return { hook, store, refetchMutuals, refetched, onConnected, fetchMock };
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
});
