import type { Entity } from '@monorise/base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProxyHandler } from '../../proxy';
import { createServerReader } from '../server';

// In Node, as on a server: a browser's Request drops cookies.

const TEAM = 'team' as unknown as Entity;

const answers = (name: string): Record<string, unknown> => ({
  '/api/core/entity/team/t1': {
    entityType: TEAM,
    entityId: 't1',
    data: { name },
  },
});

const makeReader = (body: Record<string, unknown>, headers?: HeadersInit) => {
  const handler = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const answer = body[url.pathname + url.search];
    return answer
      ? Response.json(answer)
      : Response.json(
          { code: 'ENTITY_NOT_FOUND', message: 'Not found' },
          { status: 404 },
        );
  });
  return {
    handler,
    reader: createServerReader({
      proxy: { handle: handler, basePath: '/api/core' },
      headers,
    }),
  };
};

describe('createServerReader', () => {
  it("calls the proxy with the visitor's headers, not the page's own", async () => {
    const { reader, handler } = makeReader(answers('Falcons'), {
      cookie: 'session=1',
      'content-length': '12',
      'if-none-match': 'etag',
    });
    const { data } = await reader.getEntity(TEAM, 't1');

    expect(data?.data).toMatchObject({ name: 'Falcons' });
    const { headers } = handler.mock.calls[0][0];
    expect(headers.get('cookie')).toBe('session=1');
    expect(headers.get('content-length')).toBeNull();
    expect(headers.get('if-none-match')).toBeNull();
  });

  it('returns a refusal as an error and leaves it out of the data', async () => {
    const { reader } = makeReader({});
    const { data, error } = await reader.getEntity(TEAM, 'nope');

    expect(data).toBeUndefined();
    expect(error).toMatchObject({ status: 404, code: 'ENTITY_NOT_FOUND' });
    expect(error).not.toHaveProperty('details');
    expect(reader.serverData().reads).toEqual([]);
  });

  it("carries a refusal's details", async () => {
    const details = { formErrors: [], fieldErrors: { limit: ['Too big'] } };
    const reader = createServerReader({
      proxy: {
        handle: async () =>
          Response.json(
            { code: 'API_VALIDATION_ERROR', message: 'Invalid', details },
            { status: 400 },
          ),
        basePath: '/api/core',
      },
    });

    const { error } = await reader.getEntity(TEAM, 't1');

    expect(error).toMatchObject({ code: 'API_VALIDATION_ERROR', details });
  });

  it.each(['', '.', '..', 'a/b', 'a?b', '%2e%2e', undefined])(
    'refuses the ID %j, which would read another route',
    async (id) => {
      const { reader, handler } = makeReader(answers('Falcons'));
      const { error } = await reader.getEntity(TEAM, id as string);

      expect(error?.code).toBe('INVALID_PATH_SEGMENT');
      expect(handler).not.toHaveBeenCalled();
    },
  );
});

describe('createServerReader with a real proxy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const team = { entityType: TEAM, entityId: 't1', data: { name: 'Falcons' } };
  const makeProxy = (get: (entityId?: string) => boolean | Promise<boolean>) =>
    createProxyHandler({
      config: { EntityConfig: { team: {} } },
      basePath: '/api/public/core',
      apiBaseUrl: 'https://core.example.com',
      apiKey: 'key',
      rules: {
        team: {
          get: (op) => get(op.kind === 'entity' ? op.entityId : undefined),
        },
      } as never,
      logMissingRules: false,
    });

  // Core never answers, until the request is given up.
  const stubSilentCore = () => {
    const core = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason),
          );
        }),
    );
    vi.stubGlobal('fetch', core);
    return core;
  };

  it("reads under the proxy's own basePath, by its rules", async () => {
    const core = vi.fn(async (_url: string) => Response.json(team));
    vi.stubGlobal('fetch', core);
    const reader = createServerReader({
      proxy: makeProxy((id) => id === 't1'),
    });

    expect((await reader.getEntity(TEAM, 't1')).data).toEqual(team);
    expect((await reader.getEntity(TEAM, 't2')).error?.status).toBe(403);
    expect(core.mock.calls.map(([url]) => url)).toEqual([
      'https://core.example.com/core/entity/team/t1',
    ]);
  });

  it('gives up on a slow read, and stops the request to Core', async () => {
    const consoleError = vi.spyOn(console, 'error');
    const core = stubSilentCore();
    const reader = createServerReader({
      proxy: makeProxy(() => true),
      timeoutMs: 20,
    });
    const { data, error } = await reader.getEntity(TEAM, 't1');

    expect(data).toBeUndefined();
    expect(error).toMatchObject({ status: 504, code: 'TIMEOUT' });
    expect(core.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reader.serverData().reads).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('counts the time a rule takes, and ignores a late answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(team)),
    );
    const reader = createServerReader({
      proxy: makeProxy(
        () => new Promise((resolve) => setTimeout(() => resolve(true), 50)),
      ),
      timeoutMs: 10,
    });

    expect((await reader.getEntity(TEAM, 't1')).error?.code).toBe('TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(reader.serverData().reads).toEqual([]);
  });

  it('says so when the proxy has no basePath', () => {
    expect(() =>
      createServerReader({ proxy: { handle: vi.fn() } as never }),
    ).toThrow('needs a proxy with a basePath');
  });
});

describe('createServerReader when an answer fails', () => {
  afterEach(() => vi.restoreAllMocks());

  const read = (handle: () => Response | Promise<Response>) =>
    createServerReader({
      proxy: { handle, basePath: '/api/core' },
    }).getEntity(TEAM, 't1');

  it.each([
    [
      'a body that breaks off',
      () =>
        new Response(
          new ReadableStream({
            start: (stream) => stream.error(new Error('reset')),
          }),
        ),
    ],
    [
      'a handle that throws',
      () => {
        throw new Error('broken');
      },
    ],
    ['a page instead of JSON', () => new Response('<html>')],
  ])('resolves with an error for %s', async (_name, handle) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { data, error } = await read(handle);

    expect(data).toBeUndefined();
    expect(error).toMatchObject({ status: 502, code: 'BAD_GATEWAY' });
  });
});

describe('the request a proxy sees', () => {
  const seen = async (headers: HeadersInit, url?: string) => {
    const { handler } = makeReader(answers('Falcons'));
    await createServerReader({
      proxy: { handle: handler, basePath: '/api/core' },
      headers,
      url,
    }).getEntity(TEAM, 't1');
    const request = handler.mock.calls[0][0];
    return [new URL(request.url).origin, request.headers.get('host')];
  };

  it('is at the host the visitor asked for', async () => {
    expect(await seen({ host: 'a.example.com' })).toEqual([
      'http://a.example.com',
      'a.example.com',
    ]);
    expect(
      await seen({ host: 'a.example.com', 'x-forwarded-proto': 'https,http' }),
    ).toEqual(['https://a.example.com', 'a.example.com']);
  });

  it("is at the page's own URL when that is given", async () => {
    expect(
      await seen({ host: 'internal:3000' }, 'https://b.example.com/teams/t1?x'),
    ).toEqual(['https://b.example.com', 'internal:3000']);
    expect(await seen({ host: 'a.example.com' }, '/teams/t1')).toEqual([
      'http://a.example.com',
      'a.example.com',
    ]);
  });

  it('is at localhost when nothing says where', async () => {
    expect((await seen({}))[0]).toBe('http://localhost');
    expect((await seen({ host: 'not a host' }))[0]).toBe('http://localhost');
  });
});
