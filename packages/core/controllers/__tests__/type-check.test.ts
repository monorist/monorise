import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createApiKeyAuth, parseApiKeys } from '../../middlewares/api-key-auth';
import { setupCommonRoutes } from '../setupRoutes';

// Every controller answers 200, so a 404 can only come from a type check.
const controller = vi.fn((c) => c.json({ ok: true }));
const container = new Proxy(
  {
    config: {
      EntityConfig: {
        user: {
          mutual: {
            mutualFields: {
              orderIds: {
                entityType: 'order',
                mutual: { asEntity: { name: 'secret' } },
              },
            },
          },
        },
        order: {},
        secret: {},
      },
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
    listed: { entities: { user: 'write', order: 'write' } },
    'all-but-one': { entities: { '*': 'write', secret: 'none' } },
    'reads-all-but-one': {
      entities: { '*': 'read', user: { read: '*' }, secret: 'none' },
    },
  };
  const names = Object.keys(policies);
  const scoped = new Hono()
    .use(
      createApiKeyAuth(
        parseApiKeys(
          JSON.stringify(Object.fromEntries(names.map((n) => [n, [n]]))),
          ['full', ...names],
        ),
        policies as never,
      ),
    )
    .route('/', setupCommonRoutes(container as never));
  const answer = async (key: string, route: string, body?: unknown) => {
    const [method, path] = route.split(' ');
    const res = await scoped.request(path, {
      method,
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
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
  const everyOperation = (type: string) => [
    ...['createEntity', 'updateEntity', 'adjustEntity', 'deleteEntity'].map(
      (operation) => ({ operation, entityType: type, entityId: '1' }),
    ),
    ...['createMutual', 'updateMutual', 'deleteMutual'].flatMap((operation) =>
      [
        [type, 'order'],
        ['user', type],
      ].map(([byEntityType, entityType]) => ({
        operation,
        byEntityType,
        byEntityId: '1',
        entityType,
        entityId: '2',
      })),
    ),
  ];

  // `secret` is defined, `nosuch` isn't.
  describe.each(names)('with the policy %s', (key) => {
    it.each(everyRoute('secret').map((route, at) => [route, at] as const))(
      'answers as for an undefined type: %s',
      async (route, at) => {
        const undefinedType = await answer(key, everyRoute('nosuch')[at]);
        expect(await answer(key, route)).toEqual(undefinedType);
        expect(undefinedType.body).not.toContain('nosuch');
      },
    );

    it('answers as for an undefined type in a transaction', async () => {
      const run = (operation: object) =>
        answer(key, 'POST /transaction', { operations: [operation] });
      for (const [at, operation] of everyOperation('secret').entries()) {
        const hidden = await run(operation);
        expect(hidden).toEqual(await run(everyOperation('nosuch')[at]));
        expect(hidden.status).toBe(404);
      }
    });

    it('does not name a hidden type that a relationship also creates', async () => {
      const res = await answer(key, 'POST /mutual/user/1/order/2', {});
      expect(res.status).toBe(403);
      expect(res.body).not.toContain('secret');
    });
  });
});
