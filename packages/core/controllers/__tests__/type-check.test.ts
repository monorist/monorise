import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createApiKeyAuth, parseApiKeys } from '../../middlewares/api-key-auth';
import { setupCommonRoutes } from '../setupRoutes';

// Every controller answers 200, so a 404 can only come from a type check.
const controller = vi.fn((c) => c.json({ ok: true }));
const container = new Proxy(
  {
    config: {
      EntityConfig: {},
      AllowedEntityTypes: ['user', 'order', 'secret'],
    },
  } as Record<string, unknown>,
  { get: (target, name) => target[name as string] ?? { controller } },
);
const app = new Hono().route('/', setupCommonRoutes(container as never));

const status = async (route: string) => {
  const [method, path] = route.split(' ');
  return (await app.request(path, { method })).status;
};

const routes = (type: string) => [
  `GET /entity/${type}`,
  `POST /entity/${type}`,
  `GET /entity/${type}/1`,
  `PUT /entity/${type}/1`,
  `PATCH /entity/${type}/1`,
  `DELETE /entity/${type}/1`,
  `POST /entity/${type}/1/adjust`,
  `GET /entity/${type}/unique/email/a`,
  `GET /tag/${type}/region`,
  `POST /ws/ticket/${type}/1`,
  ...['', '/2'].flatMap((id) => [
    `GET /mutual/${type}/1/order${id}`,
    `GET /mutual/user/1/${type}${id}`,
  ]),
  ...['POST', 'PATCH', 'DELETE'].flatMap((method) => [
    `${method} /mutual/${type}/1/order/2`,
    `${method} /mutual/user/1/${type}/2`,
  ]),
  `GET /mutual/user/1/order?chainEntityQuery=${type}`,
  `GET /mutual/user/1/order?chainEntityQuery=user,${type}`,
  `POST /mutual/user/1/order/2?asEntity=${type}`,
];

describe('setupCommonRoutes: entity types', () => {
  it.each(routes('user'))(
    'serves a type the project defines: %s',
    async (route) => {
      expect(await status(route)).toBe(200);
    },
  );

  // TICKET#... is a key the table really holds.
  it.each(routes('TICKET'))('answers 404 to any other: %s', async (route) => {
    controller.mockClear();
    expect(await status(route)).toBe(404);
    expect(controller).not.toHaveBeenCalled();
  });
});

describe('setupCommonRoutes: types a scoped key cannot see', () => {
  const policies = {
    scoped: { entities: { user: 'write', order: 'write', group: 'write' } },
  } as const;
  const scoped = new Hono()
    .use(
      createApiKeyAuth(
        parseApiKeys(JSON.stringify({ scoped: ['k'] }), ['full', 'scoped']),
        policies as never,
      ),
    )
    .route('/', setupCommonRoutes(container as never));
  const answer = async (route: string) => {
    const [method, path] = route.split(' ');
    const res = await scoped.request(path, {
      method,
      headers: { 'x-api-key': 'k' },
    });
    return { status: res.status, body: await res.text() };
  };
  const everyRoute = (type: string) => [
    ...routes(type),
    // Parameters these routes don't read.
    ...['GET', 'PATCH', 'DELETE'].flatMap((method) => [
      `${method} /mutual/user/1/order/2?asEntity=${type}`,
      `${method} /mutual/user/1/order/2?chainEntityQuery=${type}`,
    ]),
    `GET /mutual/user/1/order?asEntity=${type}`,
    `POST /mutual/user/1/order/2?chainEntityQuery=${type}`,
  ];

  // `secret` is defined, `nosuch` isn't.
  it.each(everyRoute('secret').map((route, at) => [route, at] as const))(
    'answers as for an undefined type: %s',
    async (route, at) => {
      const hidden = await answer(route);
      const undefinedType = await answer(everyRoute('nosuch')[at]);
      expect(hidden.status).toBe(undefinedType.status);
      expect(hidden.body.replaceAll('secret', 'nosuch')).toBe(
        undefinedType.body,
      );
    },
  );
});
