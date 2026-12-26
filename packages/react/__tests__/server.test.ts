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
    expect(reader.serverData()).toEqual({ reads: [] });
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
    expect(reader.serverData()).toEqual({ reads: [] });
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
    expect(reader.serverData()).toEqual({ reads: [] });
  });

  it('says so when the proxy has no basePath', () => {
    expect(() =>
      createServerReader({ proxy: { handle: vi.fn() } as never }),
    ).toThrow('needs a proxy with a basePath');
  });
});

// Type-checked with the package: every read can be taken apart before its
// `error` is looked at.
it('resolves every read with data or an error', async () => {
  const { reader } = makeReader({});
  const { data: one, error: noOne } = await reader.getEntity(TEAM, 't1');
  const { data: unique, error: noUnique } = await reader.getEntityByUniqueField(
    TEAM,
    'slug',
    'falcons',
  );
  const { data: list, error: noList } = await reader.listEntities(TEAM);
  const { data: mutual, error: noMutual } = await reader.getMutual(
    TEAM,
    TEAM,
    't1',
    't2',
  );
  const { data: mutuals, error: noMutuals } = await reader.listMutuals(
    TEAM,
    TEAM,
    't1',
  );
  const { data: tagged, error: noTagged } = await reader.listTaggedEntities(
    TEAM,
    'open',
  );

  expect([
    one?.entityId,
    unique?.entityId,
    list?.entities,
    mutual?.entityId,
    mutuals?.mutuals,
    tagged?.entities,
  ]).toEqual(Array(6).fill(undefined));
  expect(
    [noOne, noUnique, noList, noMutual, noMutuals, noTagged].map(
      (error) => error?.status,
    ),
  ).toEqual(Array(6).fill(404));
});
