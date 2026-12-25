import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWebSocketConnections, generateWebSocketTicket } from '../index';

describe('WebSocket helpers', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    process.env.API_BASE_URL = 'https://api.example.test';
    process.env.MONORISE_API_KEY = 'full-key';
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    Reflect.deleteProperty(process.env, 'API_BASE_URL');
    Reflect.deleteProperty(process.env, 'MONORISE_API_KEY');
  });

  it('refuses a ticket that a Core without policies issued', async () => {
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ ticket: 't' })),
    );
    const feed = { entityType: 'workspace' as never, entityId: 'w1' };

    await expect(
      generateWebSocketTicket({ ...feed, policy: 'staff' }),
    ).rejects.toThrow("without the policy 'staff'");
    expect(await generateWebSocketTicket(feed)).toEqual({ ticket: 't' });
  });

  it('sends the subscriber and grants with a ticket request', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          ticket: 't',
          wsUrl: 'wss://x',
          expiresIn: 1800,
          policy: 'staff',
        }),
      ),
    );

    await generateWebSocketTicket({
      subscriberId: 'staff-1',
      entityType: 'workspace' as never,
      entityId: 'w1',
      feedTypes: ['channel', 'message'] as never,
      policy: 'staff',
      grants: { channels: ['typing:*'] },
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example.test/core/ws/ticket/workspace/w1');
    expect(JSON.parse(init.body)).toEqual({
      feedTypes: ['channel', 'message'],
      subscriberId: 'staff-1',
      policy: 'staff',
      grants: { channels: ['typing:*'] },
    });
  });

  it('encodes the IDs in a path', async () => {
    fetchMock.mockImplementation(async () => new Response('{}'));

    await generateWebSocketTicket({
      entityType: 'workspace' as never,
      entityId: 'a b@c',
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.example.test/core/ws/ticket/workspace/a%20b%40c',
    );
  });

  it.each(['', '.', '..', '../user', 'a\\b', 'a?b', 'a#b', 'a%2Fb', undefined])(
    'refuses %j as an ID',
    async (id) => {
      await expect(
        generateWebSocketTicket({
          entityType: 'workspace' as never,
          entityId: id as string,
        }),
      ).rejects.toThrow('Invalid entityId');
      await expect(
        closeWebSocketConnections({ subscriberId: id as string }),
      ).rejects.toThrow('Invalid subscriberId');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("closes a subscriber's connections with the API key", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ closed: 2 })));

    const result = await closeWebSocketConnections({
      subscriberId: 'user@example.com',
    });

    expect(result).toEqual({ closed: 2 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.example.test/core/ws/subscriber/user%40example.com/connections',
    );
    expect(init).toMatchObject({
      method: 'DELETE',
      headers: { 'x-api-key': 'full-key' },
    });
  });

  it('throws when Core refuses', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 403 }));
    await expect(
      closeWebSocketConnections({ subscriberId: 'staff-1' }),
    ).rejects.toThrow('403');
  });
});
