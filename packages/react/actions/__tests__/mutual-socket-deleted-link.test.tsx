// @vitest-environment happy-dom

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { initMonoriseStore } from '../../store/monorise.store';
import {
  initWebSocketActions,
  initializeWebSocketManager,
} from '../websocket.action';

// useMutualSocket on the shared socket: a relationship whose data carries
// expiresAt has been deleted, so it leaves the list rather than coming back.
const handlers: ((msg: unknown) => void)[] = [];
class FakeSharedSocket {
  connect() {}
  subscribeMutualType() {
    return 'sub';
  }
  unsubscribeMutualType() {}
  onStateChange() {
    return () => {};
  }
  onMessage(handler: (msg: unknown) => void) {
    handlers.push(handler);
    return () => {};
  }
  getState() {
    return 'connected';
  }
}

const deliver = (msg: unknown) => {
  for (const handler of handlers) handler(msg);
};

describe('useMutualSocket', () => {
  it('takes a link whose data carries expiresAt as deleted', async () => {
    initializeWebSocketManager(
      FakeSharedSocket as never,
      'wss://ws.example.test',
    );
    const { monoriseStore: store } = initMonoriseStore();
    const actions = initWebSocketActions(store, {
      listEntities: vi.fn(),
      listEntitiesByEntity: vi.fn().mockResolvedValue({
        entities: [{ entityId: 'x', data: { text: 'x' } }],
        lastKey: undefined,
      }),
    });
    const hook = renderHook(() =>
      actions.useMutualSocket('channel' as never, 'c1', 'message' as never),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const ids = () =>
      hook.result.current.mutuals.map((m: { entityId: string }) => m.entityId);
    expect(ids()).toEqual(['x']);

    await act(async () =>
      deliver({
        type: 'mutual.updated',
        id: 'e1',
        payload: {
          byEntityType: 'channel',
          byEntityId: 'c1',
          mutualEntityType: 'message',
          entityId: 'x',
          data: { entityId: 'x', data: { text: 'x' }, expiresAt: 1797000000 },
        },
      }),
    );

    expect(ids()).toEqual([]);
  });
});
