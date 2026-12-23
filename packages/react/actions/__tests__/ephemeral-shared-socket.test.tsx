// @vitest-environment happy-dom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initMonoriseStore } from '../../store/monorise.store';
import {
  initWebSocketActions,
  initializeWebSocketManager,
} from '../websocket.action';

// An app with the shared socket (initializeWebSocketManager) keeps using it
// for ephemeral channels, as before, even with a feed mounted.

class FakeSocket {
  static instances: FakeSocket[] = [];
  disableAutoReconnect = false;
  ephemeral = new Set<string>();
  sent: { channel: string; data: unknown }[] = [];
  constructor() {
    FakeSocket.instances.push(this);
  }
  connect() {}
  disconnect() {}
  getState() {
    return 'connected';
  }
  onStateChange() {
    return () => {};
  }
  onMessage() {
    return () => {};
  }
  subscribeEphemeral(channel: string) {
    this.ephemeral.add(channel);
    return `ephemeral:${channel}`;
  }
  unsubscribeEphemeral() {}
  sendEphemeral(channel: string, data: unknown) {
    this.sent.push({ channel, data });
  }
}

vi.mock('../../websocket', () => ({ WebSocketManager: FakeSocket }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useEphemeralSocket with the shared socket', () => {
  it('uses the shared socket, not a mounted feed', async () => {
    const shared = initializeWebSocketManager(
      FakeSocket as never,
      'wss://ws.example.test',
    ) as unknown as FakeSocket;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ticket: 't1',
          wsUrl: 'wss://ws.example.test',
          expiresIn: 1800,
        }),
      ),
    );
    const { monoriseStore: store } = initMonoriseStore();
    const actions = initWebSocketActions(store, {
      listEntities: vi.fn(),
      listEntitiesByEntity: vi.fn(),
      refetchMutuals: vi.fn(),
    });
    renderHook(() =>
      actions.useEntityFeed({
        entityType: 'workspace' as never,
        entityId: 'w1',
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const feedSocket = FakeSocket.instances.find((s) => s !== shared);
    expect(feedSocket).toBeDefined();

    const ephemeral = renderHook(() => actions.useEphemeralSocket('typing:c1'));
    act(() => ephemeral.result.current.send({ typing: true }));

    expect([...shared.ephemeral]).toEqual(['typing:c1']);
    expect(shared.sent).toEqual([
      { channel: 'typing:c1', data: { typing: true } },
    ]);
    expect([...(feedSocket as FakeSocket).ephemeral]).toEqual([]);
    expect((feedSocket as FakeSocket).sent).toEqual([]);
  });
});
