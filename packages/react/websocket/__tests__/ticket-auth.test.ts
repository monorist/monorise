import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketManager } from '../WebSocketManager';

// A stand-in for the browser's WebSocket that records each URL it opens.
class FakeSocket {
  static OPEN = 1;
  static opened: FakeSocket[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: (event: unknown) => void;
  onerror?: () => void;
  onmessage?: () => void;
  constructor(public url: string) {
    FakeSocket.opened.push(this);
  }
  send() {}
  close() {}
  drop() {
    this.onclose?.({ code: 1006 });
  }
}

describe('WebSocketManager with tickets', () => {
  beforeEach(() => {
    FakeSocket.opened = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('connects with a fresh ticket, and fetches another to reconnect', async () => {
    let n = 0;
    const getTicket = vi.fn(async () => `t${++n}`);
    const manager = new WebSocketManager('wss://ws.example.test', {
      getTicket,
    });

    manager.connect();
    await vi.runAllTicks();
    await Promise.resolve();
    expect(FakeSocket.opened.map((s) => s.url)).toEqual([
      'wss://ws.example.test?ticket=t1',
    ]);

    FakeSocket.opened[0].drop();
    await vi.advanceTimersByTimeAsync(2000);
    expect(getTicket).toHaveBeenCalledTimes(2);
    expect(FakeSocket.opened.at(-1)?.url).toBe(
      'wss://ws.example.test?ticket=t2',
    );
    manager.disconnect();
  });

  it('retries when the ticket cannot be fetched', async () => {
    const getTicket = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue('t-ok');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const manager = new WebSocketManager('wss://ws.example.test', {
      getTicket,
    });

    manager.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.opened).toEqual([]);
    expect(manager.getState()).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeSocket.opened.map((s) => s.url)).toEqual([
      'wss://ws.example.test?ticket=t-ok',
    ]);
    manager.disconnect();
  });

  it('drops a ticket that arrives after disconnect', async () => {
    let resolve: (ticket: string) => void = () => {};
    const getTicket = () =>
      new Promise<string>((r) => {
        resolve = r;
      });
    const manager = new WebSocketManager('wss://ws.example.test', {
      getTicket,
    });

    manager.connect();
    manager.disconnect();
    resolve('late');
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeSocket.opened).toEqual([]);
  });

  it('still sends a string token as ?token=', () => {
    const manager = new WebSocketManager('wss://ws.example.test', 'dev-user');
    manager.connect();
    expect(FakeSocket.opened[0].url).toBe(
      'wss://ws.example.test?token=dev-user',
    );
    manager.disconnect();
  });
});
