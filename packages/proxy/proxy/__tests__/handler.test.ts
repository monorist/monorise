import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProxyHandler } from '../handler';
import type { ProxyOperation } from '../operations';
import { type ProxyRule, allow, deny } from '../rules';

type Session = { type: 'seller' | 'buyer'; shopId?: string; userId: string };

const config = {
  EntityConfig: {
    learner: {
      mutual: { mutualFields: { courseIds: { entityType: 'course' } } },
    },
  },
};

const sessions: Record<string, Session> = {
  'seller-cookie': { type: 'seller', shopId: 'h1', userId: 'u1' },
  'buyer-cookie': { type: 'buyer', userId: 'u2' },
};
const readSession = (request: Request) =>
  sessions[request.headers.get('cookie') ?? ''];

const isMyShop: ProxyRule<Session> = (operation, { session }) =>
  operation.kind === 'entity' && operation.entityId === session?.shopId;

const proxy = createProxyHandler<Session>({
  config,
  apiBaseUrl: 'https://core.example.com/',
  authenticate: readSession,
  caller: ({ session }) => session?.type ?? 'public',
  callers: {
    seller: {
      apiKey: 'seller-key',
      rules: {
        order: allow,
        shop: { get: isMyShop },
        learner: {
          create: allow,
          update: allow,
          mutuals: { course: { create: allow } },
        },
      },
      routes: {
        'POST /app/invite-member': (operation, { session }) =>
          (operation.body as { shopId?: string })?.shopId === session?.shopId,
      },
    },
    buyer: { apiKey: 'buyer-key', rules: { order: { get: allow } } },
    public: { apiKey: 'public-key', rules: { project: { list: allow } } },
  },
});

const coreFetch = vi.fn<typeof fetch>();
beforeEach(() => {
  coreFetch.mockReset();
  coreFetch.mockResolvedValue(
    Response.json({ ok: true }, { headers: { 'x-core': 'yes' } }),
  );
  vi.stubGlobal('fetch', coreFetch);
});
afterEach(() => vi.unstubAllGlobals());

const request = (
  method: string,
  path: string,
  {
    cookie,
    body,
    headers = {},
  }: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) =>
  new Request(`http://app.example.com${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body:
      body === undefined
        ? undefined
        : typeof body === 'string'
          ? body
          : JSON.stringify(body),
  });

const forwarded = () => {
  expect(coreFetch).toHaveBeenCalledTimes(1);
  const [url, init] = coreFetch.mock.calls[0];
  return {
    url,
    method: init?.method,
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    body:
      init?.body instanceof ArrayBuffer
        ? new TextDecoder().decode(init.body)
        : init?.body,
  };
};

const read = async (response: Response) => ({
  status: response.status,
  body: await response.json(),
});

describe('createProxyHandler: cross-site writes', () => {
  const path = '/api/core/entity/order';
  const write = async (
    headers: Record<string, string>,
    {
      method = 'POST',
      body = '{"total":1}' as string | undefined,
      to = path,
    } = {},
  ) => {
    // A string body gets text/plain, as in a browser, unless a type is given.
    const sent = new Request(`http://app.example.com${to}`, {
      method,
      headers: { cookie: 'seller-cookie', ...headers },
      body,
    });
    return read(await proxy.handle(sent));
  };
  const refused = {
    status: 403,
    body: {
      code: 'CROSS_SITE_REQUEST',
      message:
        'A POST from another origin must send content-type: application/json',
    },
  };
  const json = { 'content-type': 'application/json' };

  it.each([
    ['plain text', { 'sec-fetch-site': 'cross-site' }],
    ['plain text from a sibling subdomain', { 'sec-fetch-site': 'same-site' }],
    [
      'a form',
      {
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/x-www-form-urlencoded',
      },
    ],
    [
      'a type that only mentions JSON',
      {
        'sec-fetch-site': 'cross-site',
        'content-type': 'text/plain; application/json',
      },
    ],
    ['plain text from an older browser', { origin: 'https://evil.example' }],
    ['plain text from a sandboxed page', { origin: 'null' }],
  ])('refuses %s', async (_what, headers) => {
    expect(await write(headers as Record<string, string>)).toEqual(refused);
    expect(coreFetch).not.toHaveBeenCalled();
  });

  it.each(['PUT', 'PATCH', 'DELETE'])(
    'forwards a %s with no body, which a browser always asks about first',
    async (method) => {
      // axios drops content-type when there is no body.
      const res = await write(
        { 'sec-fetch-site': 'cross-site' },
        { method, body: undefined, to: `${path}/o1` },
      );
      expect(res.status).toBe(200);
    },
  );

  it('refuses a cross-site POST with no body', async () => {
    expect(
      await write({ 'sec-fetch-site': 'cross-site' }, { body: undefined }),
    ).toEqual(refused);
  });

  it.each([
    [
      'JSON the browser asked about first',
      { 'sec-fetch-site': 'cross-site', ...json },
    ],
    ['the same origin', { 'sec-fetch-site': 'same-origin' }],
    [
      'the same origin, from an older browser',
      { origin: 'http://app.example.com' },
    ],
    [
      'the same origin, behind a reverse proxy',
      { origin: 'https://shop.example', 'x-forwarded-host': 'shop.example' },
    ],
    [
      'the same origin, behind several proxies',
      {
        origin: 'https://shop.example',
        'x-forwarded-host': 'shop.example, internal.example',
      },
    ],
    ['a server', {}],
  ])('forwards a write from %s', async (_what, headers) => {
    expect((await write(headers as Record<string, string>)).status).toBe(200);
  });

  it('leaves custom routes to take cross-site forms', async () => {
    const res = await write(
      { 'sec-fetch-site': 'cross-site' },
      { to: '/api/core/app/invite-member', body: '{"shopId":"h1"}' },
    );
    expect(res.status).toBe(200);
  });
});

describe('createProxyHandler: forwarding', () => {
  it("forwards to Core under /core with the caller's key and the query string", async () => {
    await proxy.handle(
      request('GET', '/api/core/entity/order/o1?fields=a', {
        cookie: 'seller-cookie',
      }),
    );

    expect(forwarded()).toMatchObject({
      url: 'https://core.example.com/core/entity/order/o1?fields=a',
      method: 'GET',
      headers: { 'x-api-key': 'seller-key' },
      body: undefined,
    });
  });

  it('spells parameter names plainly, so Core reads the ones the rules saw', async () => {
    await proxy.handle(
      request(
        'GET',
        '/api/core/entity/order?qu%65ry=a%26b+c&query=other&limit=5',
        { cookie: 'seller-cookie' },
      ),
    );

    expect(forwarded().url).toBe(
      'https://core.example.com/core/entity/order?query=a%26b+c&query=other&limit=5',
    );
  });

  it("forwards a custom route's query string as the client sent it", async () => {
    await proxy.handle(
      request('POST', '/api/core/app/invite-member?sig=a%7Eb&t%61g', {
        cookie: 'seller-cookie',
        body: { shopId: 'h1' },
      }),
    );

    expect(forwarded().url).toBe(
      'https://core.example.com/core/app/invite-member?sig=a%7Eb&t%61g',
    );
  });

  it('never forwards cookies, authorization, or a key the client sends', async () => {
    await proxy.handle(
      request('PATCH', '/api/core/entity/order/o1', {
        cookie: 'seller-cookie',
        body: { status: 'paid' },
        headers: {
          authorization: 'Bearer abc',
          'x-api-key': 'stolen-admin-key',
          accept: 'application/json',
          'accept-language': 'ms',
          'x-request-id': 'r1',
          'x-forwarded-for': '1.2.3.4',
        },
      }),
    );

    expect(forwarded().headers).toEqual({
      'content-type': 'application/json',
      accept: 'application/json',
      'accept-language': 'ms',
      'x-request-id': 'r1',
      'x-api-key': 'seller-key',
    });
  });

  it('forwards exactly the body it checked', async () => {
    const body = '{"status":"paid","status":"void"}';

    await proxy.handle(
      request('PATCH', '/api/core/entity/order/o1', {
        cookie: 'seller-cookie',
        body,
      }),
    );

    expect(forwarded().body).toBe(body);
  });

  it("passes Core's status, body and headers through", async () => {
    coreFetch.mockResolvedValue(
      new Response(
        JSON.stringify({ code: 'FORBIDDEN_FIELDS', fields: ['x'] }),
        {
          status: 403,
          statusText: 'Forbidden',
          headers: {
            'content-type': 'application/json',
            'x-core': 'yes',
            'content-encoding': 'gzip',
          },
        },
      ),
    );

    const response = await proxy.handle(
      request('GET', '/api/core/entity/order/o1', { cookie: 'seller-cookie' }),
    );

    expect(response.status).toBe(403);
    expect(response.statusText).toBe('Forbidden');
    expect(response.headers.get('x-core')).toBe('yes');
    // fetch has already decoded the body.
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(await response.json()).toEqual({
      code: 'FORBIDDEN_FIELDS',
      fields: ['x'],
    });
  });

  it('answers 502 when Core is unreachable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    coreFetch.mockRejectedValue(new TypeError('fetch failed'));

    expect(
      (
        await proxy.handle(
          request('GET', '/api/core/entity/order/o1', {
            cookie: 'seller-cookie',
          }),
        )
      ).status,
    ).toBe(502);
  });
});

describe('createProxyHandler: callers', () => {
  it('uses each caller’s own key and rules', async () => {
    const asBuyer = await proxy.handle(
      request('DELETE', '/api/core/entity/order/o1', {
        cookie: 'buyer-cookie',
      }),
    );

    expect(await read(asBuyer)).toEqual({
      status: 403,
      body: {
        code: 'FORBIDDEN',
        message: "No proxy rule for delete on 'order'",
      },
    });
    expect(coreFetch).not.toHaveBeenCalled();

    await proxy.handle(
      request('DELETE', '/api/core/entity/order/o1', {
        cookie: 'seller-cookie',
      }),
    );
    expect(forwarded().headers['x-api-key']).toBe('seller-key');
  });

  it('uses the public caller for an anonymous visitor', async () => {
    await proxy.handle(request('GET', '/api/core/entity/project'));

    expect(forwarded().headers['x-api-key']).toBe('public-key');
  });

  it('answers 401 to a caller with no entry', async () => {
    const noPublic = createProxyHandler<Session>({
      config,
      apiBaseUrl: 'https://core.example.com',
      authenticate: readSession,
      caller: ({ session }) => session?.type,
      callers: { seller: { apiKey: 'seller-key', rules: { '*': allow } } },
    });

    for (const cookie of [undefined, 'buyer-cookie']) {
      expect(
        await read(
          await noPublic.handle(
            request('GET', '/api/core/entity/order', { cookie }),
          ),
        ),
      ).toEqual({
        status: 401,
        body: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      });
    }
    expect(coreFetch).not.toHaveBeenCalled();
  });

  it('never matches a caller named like an Object.prototype member', async () => {
    const handler = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com',
      caller: () => 'constructor',
      callers: {},
    });

    expect(
      (await handler.handle(request('GET', '/api/core/entity/order'))).status,
    ).toBe(401);
  });

  it('sends a Response from authenticate back, with its headers', async () => {
    const expired = () =>
      new Response(null, {
        status: 401,
        headers: { 'set-cookie': 'session=; Max-Age=0' },
      });
    const handler = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com',
      authenticate: expired,
      apiKey: 'admin-key',
      rules: { '*': allow },
    });

    const response = await handler.handle(
      request('GET', '/api/core/entity/order'),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBe('session=; Max-Age=0');
    expect(coreFetch).not.toHaveBeenCalled();
  });

  it('answers 401 to an anonymous visitor when one kind of caller authenticates', async () => {
    const admin = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com',
      authenticate: (req) =>
        req.headers.get('cookie') === 'admin' ? { admin: true } : null,
      apiKey: 'admin-key',
      rules: { '*': allow },
    });

    expect(
      (await admin.handle(request('GET', '/api/core/entity/order'))).status,
    ).toBe(401);
    await admin.handle(
      request('DELETE', '/api/core/entity/order/o1', { cookie: 'admin' }),
    );
    expect(forwarded().headers['x-api-key']).toBe('admin-key');
  });

  it('forwards every request when one kind of caller has no authenticate', async () => {
    const server = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com',
      apiKey: 'server-key',
      rules: { '*': allow },
    });

    await server.handle(request('GET', '/api/core/entity/order'));

    expect(forwarded().headers['x-api-key']).toBe('server-key');
  });

  it('rejects options that mix both forms', () => {
    expect(() =>
      createProxyHandler({
        config,
        caller: () => 'a',
        callers: {},
        apiKey: 'k',
      } as never),
    ).toThrow('either caller and callers, or apiKey and rules');
  });
});

describe('createProxyHandler: refusals', () => {
  it('needs rules of their own for an adjust and an asEntity create', async () => {
    const handler = createProxyHandler({
      config: {
        EntityConfig: {
          learner: {
            mutual: {
              mutualFields: {
                groupIds: {
                  entityType: 'group',
                  mutual: { asEntity: { name: 'membership' } },
                },
              },
            },
          },
        },
      },
      apiBaseUrl: 'https://core.example.com',
      apiKey: 'k',
      rules: {
        order: { update: allow },
        learner: { mutuals: { group: { create: allow } } },
      },
    });
    const message = async (method: string, path: string, body: unknown) =>
      (await read(await handler.handle(request(method, path, { body })))).body
        .message;

    expect(
      await message('POST', '/api/core/entity/order/o1/adjust', { total: -5 }),
    ).toBe("No proxy rule for adjust on 'order'");
    expect(
      await message('POST', '/api/core/mutual/learner/l1/group/g1', {}),
    ).toBe("No proxy rule for create on 'membership'");
    expect(coreFetch).not.toHaveBeenCalled();
  });

  it('runs rules with the session, and refuses without forwarding', async () => {
    expect(
      (
        await proxy.handle(
          request('GET', '/api/core/entity/shop/h2', {
            cookie: 'seller-cookie',
          }),
        )
      ).status,
    ).toBe(403);
    expect(coreFetch).not.toHaveBeenCalled();

    await proxy.handle(
      request('GET', '/api/core/entity/shop/h1', {
        cookie: 'seller-cookie',
      }),
    );
    expect(forwarded().url).toBe(
      'https://core.example.com/core/entity/shop/h1',
    );
  });

  it('lets a rule cap the page a listing reads', async () => {
    const capped = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com/',
      apiKey: 'key',
      rules: {
        // A tag listing: one group, at most 50 at a time.
        store: {
          list: (operation) =>
            operation.kind === 'entity' &&
            operation.group === 'g1' &&
            operation.limit !== undefined &&
            operation.limit <= 50,
        },
        // An entity listing: searches, which have no page, or at most 50.
        order: {
          list: (operation) =>
            operation.kind === 'entity' &&
            (operation.query !== undefined ||
              (operation.limit !== undefined && operation.limit <= 50)),
        },
        learner: {
          mutuals: {
            course: {
              read: (operation) =>
                operation.kind === 'relationship' &&
                (operation.limit ?? Number.POSITIVE_INFINITY) <= 50,
            },
          },
        },
      },
    });

    for (const path of [
      '/api/core/tag/store/by-region?group=g1&limit=500',
      '/api/core/tag/store/by-region?group=g1',
      '/api/core/tag/store/by-region?group=g1&limit=abc',
      '/api/core/tag/store/by-region?group=g2&limit=10',
      '/api/core/tag/store/by-region?group=g1&limit=0',
      // Core trims the query, so this lists every order rather than searching.
      '/api/core/entity/order?query=%20',
      '/api/core/mutual/learner/l1/course?limit=51',
      '/api/core/mutual/learner/l1/course',
      // Core caps nothing at 0, and returns every relationship.
      '/api/core/mutual/learner/l1/course?limit=0',
    ]) {
      const response = await capped.handle(request('GET', path));
      expect(response.status, path).toBe(403);
    }
    expect(coreFetch).not.toHaveBeenCalled();

    for (const path of [
      '/api/core/tag/store/by-region?group=g1&limit=50&lastKey=abc',
      '/api/core/entity/order?query=ann',
      '/api/core/entity/order?limit=50',
      '/api/core/mutual/learner/l1/course?limit=20',
    ]) {
      coreFetch.mockClear();
      const response = await capped.handle(request('GET', path));
      expect(response.status, path).toBe(200);
      forwarded();
    }
  });

  it("lets a rule limit an entity listing's range to what Core reads", async () => {
    const recentOnly = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com/',
      apiKey: 'key',
      rules: {
        order: {
          list: (operation) =>
            operation.kind === 'entity' &&
            operation.start !== undefined &&
            operation.start >= '2026-01',
        },
      },
    });

    for (const path of [
      // Core reads no range from a lone `start`: it lists every order.
      '/api/core/entity/order?start=2026-01',
      // A search reads every match, whatever the range.
      '/api/core/entity/order?query=ann&start=2026-01&end=2026-12',
      '/api/core/entity/order?start=2025-01&end=2026-12',
    ]) {
      const response = await recentOnly.handle(request('GET', path));
      expect(response.status, path).toBe(403);
    }
    expect(coreFetch).not.toHaveBeenCalled();

    const response = await recentOnly.handle(
      request('GET', '/api/core/entity/order?start=2026-01&end=2026-12'),
    );
    expect(response.status).toBe(200);
    forwarded();
  });

  it('refuses a relationship field the rules do not allow', async () => {
    expect(
      await read(
        await proxy.handle(
          request('PATCH', '/api/core/entity/learner/l1', {
            cookie: 'seller-cookie',
            body: { courseIds: ['c1'] },
          }),
        ),
      ),
    ).toEqual({
      status: 403,
      body: {
        code: 'FORBIDDEN',
        message: 'No proxy rule for delete on learner→course',
      },
    });
  });

  it('refuses a whole transaction for one refused operation, naming its index', async () => {
    expect(
      await read(
        await proxy.handle(
          request('POST', '/api/core/transaction', {
            cookie: 'seller-cookie',
            body: {
              operations: [
                {
                  operation: 'updateEntity',
                  entityType: 'order',
                  entityId: 'o1',
                },
                {
                  operation: 'deleteEntity',
                  entityType: 'project',
                  entityId: 'p1',
                },
              ],
            },
          }),
        ),
      ),
    ).toEqual({
      status: 403,
      body: {
        code: 'FORBIDDEN',
        message: "No proxy rule for delete on 'project'",
        operationIndex: 1,
      },
    });
    expect(coreFetch).not.toHaveBeenCalled();
  });

  it('checks custom routes against their body', async () => {
    const invite = (shopId: string) =>
      proxy.handle(
        request('POST', '/api/core/app/invite-member', {
          cookie: 'seller-cookie',
          body: { shopId },
        }),
      );

    expect((await invite('h2')).status).toBe(403);
    await invite('h1');
    expect(forwarded().url).toBe(
      'https://core.example.com/core/app/invite-member',
    );
  });

  it.each<[string, string, string | undefined, number, string]>([
    [
      'a path outside basePath',
      '/api/other/entity/order',
      undefined,
      404,
      'NOT_FOUND',
    ],
    [
      'a path Core does not serve',
      '/api/core/nope',
      undefined,
      404,
      'NOT_FOUND',
    ],
    [
      'the WebSocket ticket route',
      '/api/core/ws/ticket/user/u1',
      '{}',
      404,
      'NOT_FOUND',
    ],
    [
      'a body that is not JSON',
      '/api/core/entity/order',
      'not json',
      400,
      'BAD_REQUEST',
    ],
  ])('answers %s with %i', async (_, path, body, status, code) => {
    const response = await proxy.handle(
      request(body === undefined ? 'GET' : 'POST', path, {
        cookie: 'seller-cookie',
        body,
      }),
    );

    expect(await read(response)).toMatchObject({ status, body: { code } });
    expect(coreFetch).not.toHaveBeenCalled();
  });

  it('answers 500 when the chosen caller has no key, or Core has no URL', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const noKey = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com',
      caller: () => 'seller',
      callers: { seller: { apiKey: undefined, rules: { '*': allow } } },
    });
    vi.stubEnv('API_BASE_URL', '');
    const noUrl = createProxyHandler({
      config,
      apiKey: 'k',
      rules: { '*': allow },
    });

    expect(
      await read(await noKey.handle(request('GET', '/api/core/entity/order'))),
    ).toEqual({
      status: 500,
      body: {
        code: 'PROXY_MISCONFIGURED',
        message: "No apiKey is set for caller 'seller'",
      },
    });
    expect(
      (await noUrl.handle(request('GET', '/api/core/entity/order'))).status,
    ).toBe(500);
    vi.unstubAllEnvs();
  });
});

describe('createProxyHandler: caching', () => {
  it('keeps every response out of shared caches unless Core says otherwise', async () => {
    const cacheControl = async (path: string, cookie?: string) =>
      (await proxy.handle(request('GET', path, { cookie }))).headers.get(
        'cache-control',
      );

    expect(
      await cacheControl('/api/core/entity/order/o1', 'seller-cookie'),
    ).toBe('private, no-store');
    expect(
      await cacheControl('/api/core/entity/order/o1', 'buyer-cookie'),
    ).toBe('private, no-store');
    expect(await cacheControl('/api/core/nope', 'seller-cookie')).toBe(
      'private, no-store',
    );

    coreFetch.mockResolvedValue(
      Response.json({}, { headers: { 'cache-control': 'max-age=60' } }),
    );
    expect(
      await cacheControl('/api/core/entity/order/o1', 'seller-cookie'),
    ).toBe('max-age=60');
  });
});

describe('createProxyHandler: callbacks that throw', () => {
  it('answers 500 without forwarding, naming what threw', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = (options: object) =>
      createProxyHandler({
        config,
        apiBaseUrl: 'https://core.example.com',
        ...options,
      } as never);

    const responses = await Promise.all([
      failing({
        authenticate: () => {
          throw new Error('session store down');
        },
        apiKey: 'k',
        rules: { '*': allow },
      }).handle(request('GET', '/api/core/entity/order')),
      failing({
        caller: () => {
          throw new Error('bad session');
        },
        callers: {},
      }).handle(request('GET', '/api/core/entity/order')),
      failing({
        apiKey: 'k',
        rules: {
          order: () => {
            throw new Error('lookup failed');
          },
        },
      }).handle(request('GET', '/api/core/entity/order/o1')),
    ]);

    expect(
      await Promise.all(responses.map((response) => read(response))),
    ).toEqual([
      {
        status: 500,
        body: { code: 'PROXY_ERROR', message: 'authenticate threw' },
      },
      { status: 500, body: { code: 'PROXY_ERROR', message: 'caller threw' } },
      {
        status: 500,
        body: {
          code: 'PROXY_ERROR',
          message: "The rule for get on 'order' threw",
        },
      },
    ]);
    expect(coreFetch).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(3);
  });
});

describe('createProxyHandler: rule context', () => {
  it("gives rules a Core client with the caller's key", async () => {
    const inMyOrganization: ProxyRule<Session> = async (
      operation,
      { session, core },
    ) =>
      operation.kind === 'entity' &&
      (
        await core.get(
          `/mutual/shop/${session?.shopId}/${operation.entityType}/${operation.entityId}`,
        )
      ).ok;
    const handler = createProxyHandler<Session>({
      config,
      apiBaseUrl: 'https://core.example.com',
      authenticate: readSession,
      caller: ({ session }) => session?.type,
      callers: {
        seller: {
          apiKey: 'seller-key',
          rules: { project: { get: inMyOrganization } },
        },
      },
    });

    await handler.handle(
      request('GET', '/api/core/entity/project/p1', {
        cookie: 'seller-cookie',
      }),
    );

    expect(coreFetch).toHaveBeenCalledTimes(2);
    const [url, init] = coreFetch.mock.calls[0];
    expect(url).toBe('https://core.example.com/core/mutual/shop/h1/project/p1');
    expect(new Headers(init?.headers).get('x-api-key')).toBe('seller-key');
  });

  it('leaves the request readable for authenticate and rules', async () => {
    const handler = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com',
      authenticate: async (req) => ({ body: await req.clone().json() }),
      apiKey: 'k',
      rules: {
        order: async (_, { request: original }) =>
          (await original.json()).total === 5,
      },
    });

    await handler.handle(
      request('POST', '/api/core/entity/order', { body: { total: 5 } }),
    );

    expect(forwarded().body).toBe('{"total":5}');
  });
});

describe('createProxyHandler: checkRequest', () => {
  it('runs every step but forwarding', async () => {
    expect(
      await proxy.checkRequest(
        request('GET', '/api/core/entity/order/o1', {
          cookie: 'buyer-cookie',
        }),
      ),
    ).toEqual({
      allowed: true,
      caller: 'buyer',
      session: sessions['buyer-cookie'],
      operations: [
        { kind: 'entity', action: 'get', entityType: 'order', entityId: 'o1' },
      ],
    });

    const refused = await proxy.checkRequest(
      request('DELETE', '/api/core/entity/order/o1', {
        cookie: 'buyer-cookie',
      }),
    );
    expect(refused.allowed).toBe(false);
    expect(!refused.allowed && refused.response.status).toBe(403);
    expect(coreFetch).not.toHaveBeenCalled();
  });
});

describe('createProxyHandler: frameworks', () => {
  const handler = createProxyHandler({
    config,
    apiBaseUrl: 'https://core.example.com',
    apiKey: 'k',
    rules: { order: { get: allow, create: allow }, '*': deny },
  });

  it('works as Next.js route exports, called with a second argument', async () => {
    const { GET, POST } = handler;
    const next = { params: Promise.resolve({ path: ['entity', 'order'] }) };

    await (GET as (r: Request, c: unknown) => Promise<Response>)(
      request('GET', '/api/core/entity/order/o1'),
      next,
    );
    await (POST as (r: Request, c: unknown) => Promise<Response>)(
      request('POST', '/api/core/entity/order', { body: { total: 1 } }),
      next,
    );

    expect(coreFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://core.example.com/core/entity/order/o1',
      'https://core.example.com/core/entity/order',
    ]);
  });

  it('works as a React Router resource route', async () => {
    const loader = ({ request: req }: { request: Request }) =>
      handler.handle(req);
    const action = ({ request: req }: { request: Request }) =>
      handler.handle(req);

    await loader({ request: request('GET', '/api/core/entity/order/o1') });
    expect(
      (
        await action({
          request: request('DELETE', '/api/core/entity/order/o1'),
        })
      ).status,
    ).toBe(403);

    expect(coreFetch).toHaveBeenCalledTimes(1);
  });

  it('works behind a Hono route, with any basePath', async () => {
    const mounted = createProxyHandler({
      config,
      apiBaseUrl: 'https://core.example.com',
      basePath: '/monorise/',
      apiKey: 'k',
      rules: { order: { get: allow } },
    });
    const app = new Hono();
    app.all('/monorise/*', (c) => mounted.handle(c.req.raw));

    const response = await app.request('/monorise/entity/order/o1');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(forwarded().url).toBe(
      'https://core.example.com/core/entity/order/o1',
    );
  });
});

describe('createProxyHandler: an open proxy in production', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const open = { config, apiKey: 'admin-key', rules: { '*': allow } };

  it('warns, and still forwards', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'production');
    const handler = createProxyHandler({
      ...open,
      apiBaseUrl: 'https://core.example.com',
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('without signing anyone in');
    const res = await handler.handle(request('GET', '/api/core/entity/order'));
    expect(res.status).toBe(200);
  });

  it('says nothing in development, or once it checks anything', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'development');
    createProxyHandler(open);
    vi.stubEnv('NODE_ENV', 'production');
    createProxyHandler({ ...open, authenticate: () => ({ id: 'u1' }) });
    createProxyHandler({ ...open, rules: { order: allow } });

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('a request given up by its caller', () => {
  it.each([
    ['GET', '/api/core/entity/project', undefined, true],
    ['PATCH', '/api/core/entity/order/o1', { note: 'x' }, false],
  ])('%s stops at Core: %s', async (method, path, body, stops) => {
    const controller = new AbortController();
    await proxy.handle(
      new Request(`https://app.example.com${path}`, {
        method,
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          ...(body && { cookie: 'seller-cookie' }),
        },
        body: body && JSON.stringify(body),
      }),
    );
    controller.abort();
    const init = coreFetch.mock.calls[0][1];
    expect(init?.signal?.aborted ?? false).toBe(stops);
  });

  it('takes a request without a signal, as a polyfill may give', async () => {
    const plain = new Request('https://app.example.com/api/core/entity/project');
    Object.defineProperty(plain, 'signal', { value: undefined });
    coreFetch.mockRejectedValue(new Error('down'));
    const consoleError = vi.spyOn(console, 'error').mockReturnValue();

    expect((await proxy.handle(plain)).status).toBe(502);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('exposes the prefix it serves', () => {
    expect(proxy.basePath).toBe('/api/core');
  });
});
