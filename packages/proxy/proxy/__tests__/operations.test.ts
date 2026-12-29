import { describe, expect, it } from 'vitest';
import { setupCommonRoutes } from '../../../core/controllers/setupRoutes';
import { DependencyContainer } from '../../../core/services/DependencyContainer';
import { type ProxyEntityConfig, parseOperations } from '../operations';

const entityConfig: ProxyEntityConfig = {
  learner: {
    mutuals: {
      courseIds: { target: 'course' },
      cohortIds: { target: 'cohort' },
      // Creating learner→group also creates a membership entity.
      groupIds: { target: 'group', mutual: { asEntity: 'membership' } },
      // The same type again, with its own asEntity.
      ledGroupIds: { target: 'group', mutual: { asEntity: 'leadership' } },
      mentor: { target: 'mentor' },
    },
  },
  membership: { mutuals: { badgeIds: { target: 'badge' } } },
};

const parse = (method: string, url: string, body?: unknown) => {
  const { pathname, searchParams } = new URL(url, 'http://proxy');
  return parseOperations({
    method,
    path: pathname,
    searchParams,
    body,
    entityConfig,
  });
};

const operations = (method: string, url: string, body?: unknown) => {
  const result = parse(method, url, body);
  if (!result.ok) throw new Error(result.message);
  return result.operations;
};

describe('parseOperations: a deployed Core reads the path decoded once', () => {
  // API Gateway decodes the path, then Core parses it as a URL and decodes each
  // segment. A rule must see the ID that comes out of that.
  const asCoreReadsIt = (path: string) =>
    new URL(`http://core${decodeURIComponent(path)}`).pathname
      .split('/')
      .slice(1)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment; // as Core's router does
        }
      });

  it.each([
    ['another ID, encoded twice', 'adm%69n'],
    ['a longer path', 'x\\..\\..\\..\\app\\pay'],
    ['a query', 'o1?latest=true'],
    ['a fragment', 'o1#x'],
    ['a control character', 'o\t1'],
    ['a space at its end', 'o1 '],
    ['the segment before', '..'],
    ['the same segment', '.'],
  ])('refuses an ID that becomes %s', (_what, id) => {
    // As the client encodes it, dots included.
    const segment = encodeURIComponent(id).replaceAll('.', '%2E');
    const path = `/entity/order/${segment}`;
    expect(asCoreReadsIt(path)).not.toEqual(['entity', 'order', id]);

    const refused = { ok: false, status: 400, message: 'Malformed path' };
    for (const each of [
      path,
      `/mutual/order/${segment}/item`,
      `/app/${segment}`,
    ]) {
      expect(
        parseOperations({
          method: 'GET',
          path: each,
          searchParams: new URLSearchParams(),
          body: undefined,
          entityConfig,
        }),
      ).toEqual(refused);
    }
  });

  it.each(['a b', 'ann@x.com', 'a:b', 'a+b', 'é', 'a&b=c', '50%', 'v1.2'])(
    'takes an ID that comes out the same: %s',
    (id) => {
      const path = `/entity/order/${encodeURIComponent(id)}`;
      expect(asCoreReadsIt(path)).toEqual(['entity', 'order', id]);
      expect(operations('GET', path)).toMatchObject([{ entityId: id }]);
    },
  );

  // A rule may look up an ID from a body with `core.get`.
  it.each<[string, string, string, unknown]>([
    ['a create', 'POST', '/entity/order', { entityId: 'mine?x' }],
    [
      'a relationship field',
      'PATCH',
      '/entity/learner/u1',
      { courseIds: ['c1', 'mine?x'] },
    ],
    [
      'a transaction entry',
      'POST',
      '/transaction',
      {
        operations: [
          {
            operation: 'updateEntity',
            entityType: 'order',
            entityId: 'mine?x',
            payload: {},
          },
        ],
      },
    ],
    [
      "a transaction entry's owner",
      'POST',
      '/transaction',
      {
        operations: [
          {
            operation: 'deleteMutual',
            byEntityType: 'user',
            byEntityId: 'mine?x',
            entityType: 'order',
            entityId: 'o1',
          },
        ],
      },
    ],
  ])('refuses such an ID in %s', (_what, method, path, body) => {
    expect(
      parseOperations({
        method,
        path,
        searchParams: new URLSearchParams(),
        body,
        entityConfig,
      }),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

describe('parseOperations: entities', () => {
  it.each<[string, string, unknown, unknown[]]>([
    [
      'GET',
      '/entity/order',
      undefined,
      [{ kind: 'entity', action: 'list', entityType: 'order' }],
    ],
    [
      'GET',
      '/entity/order?query=%20ann%20&start=2026-01&end=2026-02',
      undefined,
      [
        {
          kind: 'entity',
          action: 'list',
          entityType: 'order',
          // Trimmed, as ListEntitiesController reads it. A search reads
          // every match, so it has no range.
          query: 'ann',
        },
      ],
    ],
    [
      'GET',
      '/entity/order?start=2026-01&end=2026-02&limit=10',
      undefined,
      [
        {
          kind: 'entity',
          action: 'list',
          entityType: 'order',
          start: '2026-01',
          end: '2026-02',
          limit: 10,
        },
      ],
    ],
    // ListEntitiesController reads a range only with both ends non-empty, so
    // a lone `start` or `end` lists as if neither were sent.
    [
      'GET',
      '/entity/order?start=2026-01',
      undefined,
      [{ kind: 'entity', action: 'list', entityType: 'order' }],
    ],
    [
      'GET',
      '/entity/order?end=2026-02',
      undefined,
      [{ kind: 'entity', action: 'list', entityType: 'order' }],
    ],
    // An empty end is no end, to Core as to the proxy.
    [
      'GET',
      '/entity/order?start=&end=2026-12',
      undefined,
      [{ kind: 'entity', action: 'list', entityType: 'order' }],
    ],
    // A blank query isn't a search (Core trims it), so the range stands.
    [
      'GET',
      '/entity/order?query=%20&start=2026-01&end=2026-02',
      undefined,
      [
        {
          kind: 'entity',
          action: 'list',
          entityType: 'order',
          start: '2026-01',
          end: '2026-02',
        },
      ],
    ],
    [
      'GET',
      '/entity/order/o1',
      undefined,
      [{ kind: 'entity', action: 'get', entityType: 'order', entityId: 'o1' }],
    ],
    [
      'GET',
      '/entity/order/o1?latest=true',
      undefined,
      [
        {
          kind: 'entity',
          action: 'get',
          entityType: 'order',
          entityId: 'o1',
          latest: true,
        },
      ],
    ],
    [
      'GET',
      // As Core reads it: only `true` reads the latest write.
      '/entity/order/o1?latest=1',
      undefined,
      [{ kind: 'entity', action: 'get', entityType: 'order', entityId: 'o1' }],
    ],
    [
      'GET',
      '/entity/user/unique/email/a%40b.co?latest=true',
      undefined,
      [
        {
          kind: 'entity',
          action: 'get',
          entityType: 'user',
          unique: { field: 'email', value: 'a@b.co' },
          latest: true,
        },
      ],
    ],
    [
      'GET',
      '/entity/user/unique/email/a%40b.co',
      undefined,
      [
        {
          kind: 'entity',
          action: 'get',
          entityType: 'user',
          unique: { field: 'email', value: 'a@b.co' },
        },
      ],
    ],
    [
      'GET',
      '/tag/order/region?group=eu&start=a&end=m&limit=5',
      undefined,
      [
        {
          kind: 'entity',
          action: 'list',
          entityType: 'order',
          tag: 'region',
          group: 'eu',
          start: 'a',
          end: 'm',
          limit: 5,
        },
      ],
    ],
    [
      'POST',
      '/entity/order',
      { total: 5, entityId: 'chosen' },
      [
        {
          kind: 'entity',
          action: 'create',
          entityType: 'order',
          entityId: 'chosen',
          payload: { total: 5, entityId: 'chosen' },
        },
      ],
    ],
    [
      'PATCH',
      '/entity/order/o1',
      { status: 'paid', $condition: 'unpaid' },
      [
        {
          kind: 'entity',
          action: 'update',
          entityType: 'order',
          entityId: 'o1',
          payload: { status: 'paid' },
          condition: 'unpaid',
        },
      ],
    ],
    [
      'POST',
      '/entity/order/o1/adjust',
      { quantity: -1, $condition: 'inStock' },
      [
        {
          kind: 'entity',
          action: 'adjust',
          entityType: 'order',
          entityId: 'o1',
          adjustments: { quantity: -1 },
          condition: 'inStock',
        },
      ],
    ],
    [
      'DELETE',
      '/entity/order/o1',
      undefined,
      [
        {
          kind: 'entity',
          action: 'delete',
          entityType: 'order',
          entityId: 'o1',
        },
      ],
    ],
  ])('%s %s', (method, url, body, expected) => {
    expect(operations(method, url, body)).toEqual(expected);
  });

  it('describes an upsert as both a create and an update', () => {
    expect(
      operations('PUT', '/entity/order/o1', { status: 'paid' }).map(
        (operation) => operation.kind === 'entity' && operation.action,
      ),
    ).toEqual(['create', 'update']);
  });
});

describe('parseOperations: relationship fields', () => {
  it('adds a relationship create for each ID in a create payload', () => {
    expect(
      operations('POST', '/entity/learner', {
        name: 'Ann',
        courseIds: ['c1', 'c2'],
      }).slice(1),
    ).toEqual([
      {
        kind: 'relationship',
        action: 'create',
        byEntityType: 'learner',
        byEntityId: undefined,
        entityType: 'course',
        entityId: 'c1',
      },
      {
        kind: 'relationship',
        action: 'create',
        byEntityType: 'learner',
        byEntityId: undefined,
        entityType: 'course',
        entityId: 'c2',
      },
    ]);
  });

  it('adds a delete on update, since the new list replaces the old one', () => {
    expect(
      operations('PATCH', '/entity/learner/l1', { cohortIds: [] }).slice(1),
    ).toEqual([
      {
        kind: 'relationship',
        action: 'delete',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'cohort',
      },
    ]);
  });

  it('describes an upsert relationship field once, as an update would', () => {
    const relationships = operations('PUT', '/entity/learner/l1', {
      courseIds: ['c1'],
    }).filter((operation) => operation.kind === 'relationship');

    expect(
      relationships.map(
        (operation) => operation.kind === 'relationship' && operation.action,
      ),
    ).toEqual(['create', 'delete']);
  });

  it("carries the data sent with an ID, as the relationship's payload", () => {
    const create = {
      kind: 'relationship',
      action: 'create',
      byEntityType: 'learner',
      entityType: 'course',
    };
    expect(
      operations('POST', '/entity/learner', {
        courseIds: ['c1', { id: 'c2', data: { role: 'lead' } }],
      }).slice(1),
    ).toEqual([
      { ...create, entityId: 'c1' },
      { ...create, entityId: 'c2', payload: { role: 'lead' } },
    ]);
    // A mutual field that takes one ID.
    for (const mentor of ['m1', { id: 'm1' }]) {
      expect(
        operations('POST', '/entity/learner', { mentor }).slice(1),
      ).toEqual([{ ...create, entityType: 'mentor', entityId: 'm1' }]);
    }
    expect(
      operations('PATCH', '/entity/learner/l1', { mentor: null }).slice(1),
    ).toEqual([
      {
        ...create,
        action: 'delete',
        byEntityId: 'l1',
        entityType: 'mentor',
      },
    ]);
  });

  it('names the update of a kept mutual that data sent with an ID makes', () => {
    for (const method of ['PATCH', 'PUT'] as const) {
      expect(
        operations(method, '/entity/learner/l1', {
          courseIds: ['c1', { id: 'c2', data: { role: 'lead' } }],
        }).filter(
          (operation) =>
            operation.kind === 'relationship' && operation.action === 'update',
        ),
      ).toEqual([
        {
          kind: 'relationship',
          action: 'update',
          byEntityType: 'learner',
          byEntityId: 'l1',
          entityType: 'course',
          entityId: 'c2',
          payload: { role: 'lead' },
        },
      ]);
    }
  });

  it('describes a list with anything but IDs in it, rather than leave it out', () => {
    const ids = (courseIds: unknown) =>
      operations('POST', '/entity/learner', { courseIds })
        .slice(1)
        .map((operation) => (operation as { entityId?: string }).entityId);

    expect(ids(['c1', ['c2'], { ID: 'c3' }])).toEqual(['c1', undefined]);
    expect(ids(5)).toEqual([undefined]);
    expect(ids([])).toEqual([]);
    // Core reads null as no relationships.
    expect(ids(null)).toEqual([]);
  });

  it('ignores fields that are not relationships, and entity types without a config', () => {
    expect(
      operations('POST', '/entity/order', { courseIds: ['c1'] }),
    ).toHaveLength(1);
  });
});

describe('parseOperations: relationships', () => {
  it.each<[string, string, string]>([
    ['GET', '/mutual/learner/l1/course/c1', 'read'],
    ['POST', '/mutual/learner/l1/course/c1', 'create'],
    ['PATCH', '/mutual/learner/l1/course/c1', 'update'],
    ['DELETE', '/mutual/learner/l1/course/c1', 'delete'],
  ])('%s %s is a relationship %s', (method, url, action) => {
    expect(operations(method, url, { role: 'student' })).toEqual([
      {
        kind: 'relationship',
        action,
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'course',
        entityId: 'c1',
        ...(action === 'create' || action === 'update'
          ? { payload: { role: 'student' } }
          : {}),
      },
    ]);
  });

  it('marks a relationship read of the latest write, as Core reads it', () => {
    expect(
      operations('GET', '/mutual/learner/l1/course/c1?latest=true'),
    ).toEqual([
      {
        kind: 'relationship',
        action: 'read',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'course',
        entityId: 'c1',
        latest: true,
      },
    ]);
    expect(operations('GET', '/mutual/learner/l1/course?latest=true')).toEqual([
      {
        kind: 'relationship',
        action: 'read',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'course',
        latest: true,
      },
    ]);
    expect(
      operations(
        'GET',
        '/mutual/learner/l1/video?chainEntityQuery=course&latest=true',
      ).map((op) => (op as { latest?: boolean }).latest),
    ).toEqual([true, true]);
    // Only `true`, and never on a write.
    expect(
      operations('GET', '/mutual/learner/l1/course/c1?latest=1')[0],
    ).not.toHaveProperty('latest');
    expect(
      operations('DELETE', '/mutual/learner/l1/course/c1?latest=true')[0],
    ).not.toHaveProperty('latest');
  });

  it('describes a listing of related entities as a read without entityId', () => {
    expect(operations('GET', '/mutual/learner/l1/course')).toEqual([
      {
        kind: 'relationship',
        action: 'read',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'course',
      },
    ]);
  });

  it('reads every hop of a chain query; only the first knows its byEntityId', () => {
    expect(
      operations(
        'GET',
        // Core reads a chain in full, whatever the page asks for.
        '/mutual/learner/l1/video?chainEntityQuery=course,module&limit=5&lastKey=k',
      ),
    ).toEqual([
      {
        kind: 'relationship',
        action: 'read',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'course',
      },
      {
        kind: 'relationship',
        action: 'read',
        byEntityType: 'course',
        entityType: 'module',
      },
      {
        kind: 'relationship',
        action: 'read',
        byEntityType: 'module',
        entityType: 'video',
      },
    ]);
  });
});

describe('parseOperations: list pages', () => {
  const list = (url: string) => {
    const [operation, ...others] = operations('GET', url);
    expect(others).toEqual([]);
    return operation;
  };

  it("carries a tag listing's query, limit and lastKey", () => {
    expect(
      list('/tag/store/by-region?group=g1&query=g1a&limit=20&lastKey=abc%3D'),
    ).toEqual({
      kind: 'entity',
      action: 'list',
      entityType: 'store',
      tag: 'by-region',
      group: 'g1',
      query: 'g1a',
      limit: 20,
      lastKey: 'abc=',
    });
  });

  it("leaves out a tag listing's query when Core ignores it for a range", () => {
    for (const range of ['start=a&end=m', 'start=a', 'end=m']) {
      expect(
        list(`/tag/store/by-region?group=g1&query=zzz&${range}`),
      ).not.toHaveProperty('query');
    }
  });

  it("carries an entity listing's limit and lastKey", () => {
    expect(list('/entity/order?limit=10&lastKey=k1')).toEqual({
      kind: 'entity',
      action: 'list',
      entityType: 'order',
      limit: 10,
      lastKey: 'k1',
    });
  });

  it('leaves out the page of a search, which returns every match', () => {
    const search = list('/entity/order?query=ann&limit=10&lastKey=k1');
    expect(search).toMatchObject({ query: 'ann' });
    expect(search).not.toHaveProperty('limit');
    expect(search).not.toHaveProperty('lastKey');
    // Core trims the query, so a blank one lists: it's no search, and it has
    // a page.
    expect(list('/entity/order?query=%20+&limit=10')).toEqual({
      kind: 'entity',
      action: 'list',
      entityType: 'order',
      limit: 10,
    });
  });

  it("carries a relationship listing's limit and lastKey", () => {
    expect(list('/mutual/learner/l1/course?limit=5&lastKey=k2')).toEqual({
      kind: 'relationship',
      action: 'read',
      byEntityType: 'learner',
      byEntityId: 'l1',
      entityType: 'course',
      limit: 5,
      lastKey: 'k2',
    });
  });

  it('reads limit as Core does', () => {
    // The first of a repeated parameter, as Core's router takes it.
    expect(
      list('/tag/store/by-region?group=g1&limit=10&limit=1000'),
    ).toMatchObject({ limit: 10 });
    expect(list('/tag/store/by-region?group=g1&limit=abc')).toMatchObject({
      limit: Number.NaN,
    });
    // Empty: Core reads no limit, and returns every match.
    expect(list('/tag/store/by-region?group=g1&limit=')).not.toHaveProperty(
      'limit',
    );
    // 0 caps nothing: a relationship listing then returns every match.
    for (const zero of ['0', '-0', '%20', '0x0']) {
      expect(
        list(`/mutual/learner/l1/course?limit=${zero}`),
        zero,
      ).not.toHaveProperty('limit');
      expect(
        list(`/tag/store/by-region?group=g1&limit=${zero}`),
        zero,
      ).not.toHaveProperty('limit');
    }
  });
});

describe('parseOperations: conditions', () => {
  it("carries a transaction entry's condition on its update or adjust", () => {
    expect(
      operations('POST', '/transaction', {
        operations: [
          {
            operation: 'updateEntity',
            entityType: 'order',
            entityId: 'o1',
            payload: { status: 'paid' },
            condition: 'unpaid',
          },
          {
            operation: 'adjustEntity',
            entityType: 'order',
            entityId: 'o1',
            adjustments: { quantity: -1 },
            condition: 'inStock',
          },
          {
            operation: 'adjustEntity',
            entityType: 'order',
            entityId: 'o1',
            adjustments: { quantity: 1 },
          },
        ],
      }).map((operation) =>
        operation.kind === 'entity' ? operation.condition : undefined,
      ),
    ).toEqual(['unpaid', 'inStock', undefined]);
  });

  const conditionOf = (operation: unknown) => {
    const { condition, conditionArgs } = operation as Record<string, unknown>;
    return { condition, conditionArgs };
  };

  it('carries the name and args of a $condition sent as { name, args }', () => {
    const [update] = operations('PATCH', '/entity/order/o1', {
      status: 'paid',
      $condition: { name: 'totalWithin', args: { max: 3 } },
    });
    expect(update).toEqual({
      kind: 'entity',
      action: 'update',
      entityType: 'order',
      entityId: 'o1',
      payload: { status: 'paid' },
      condition: 'totalWithin',
      conditionArgs: { max: 3 },
    });

    const [adjust] = operations('POST', '/entity/order/o1/adjust', {
      quantity: -1,
      $condition: { name: 'unchangedSince', args: { version: 1 } },
    });
    expect(adjust).toEqual({
      kind: 'entity',
      action: 'adjust',
      entityType: 'order',
      entityId: 'o1',
      adjustments: { quantity: -1 },
      condition: 'unchangedSince',
      conditionArgs: { version: 1 },
    });
  });

  it('carries the name and args of a transaction entry sent as { name, args }', () => {
    expect(
      operations('POST', '/transaction', {
        operations: [
          {
            operation: 'updateEntity',
            entityType: 'order',
            entityId: 'o1',
            payload: { status: 'paid' },
            condition: { name: 'totalWithin', args: { max: 0 } },
          },
          {
            operation: 'adjustEntity',
            entityType: 'order',
            entityId: 'o2',
            adjustments: { quantity: -1 },
            condition: { name: 'unchangedSince' },
          },
        ],
      }).map(conditionOf),
    ).toEqual([
      { condition: 'totalWithin', conditionArgs: { max: 0 } },
      { condition: 'unchangedSince', conditionArgs: undefined },
    ]);
  });

  it("carries no condition on a transaction's create, which Core runs none on", () => {
    for (const condition of ['inStock', { name: 'totalWithin', args: {} }]) {
      const [create] = operations('POST', '/transaction', {
        operations: [
          {
            operation: 'createEntity',
            entityType: 'order',
            payload: { status: 'new' },
            condition,
          },
        ],
      });
      expect(create).toEqual({
        kind: 'entity',
        action: 'create',
        entityType: 'order',
        payload: { status: 'new' },
        operationIndex: 0,
      });
    }
  });

  // Core refuses each of these (isNamedCondition), or in a transaction reads
  // an empty name as none, so no rule sees them as a condition.
  const nameless = [
    { args: { max: 1 } },
    3,
    ['totalWithin'],
    '',
    '  ',
    { name: '' },
    { name: ' ', args: { max: 1 } },
  ];

  it('carries no condition for one without a name, or with a blank one', () => {
    for (const $condition of nameless) {
      const [update] = operations('PATCH', '/entity/order/o1', {
        status: 'paid',
        $condition,
      });
      expect(conditionOf(update), JSON.stringify($condition)).toEqual({
        condition: undefined,
        conditionArgs: undefined,
      });

      const [adjust] = operations('POST', '/entity/order/o1/adjust', {
        quantity: -1,
        $condition,
      });
      expect(conditionOf(adjust), JSON.stringify($condition)).toEqual({
        condition: undefined,
        conditionArgs: undefined,
      });
    }

    expect(
      operations('POST', '/transaction', {
        operations: nameless.map((condition) => ({
          operation: 'adjustEntity',
          entityType: 'order',
          entityId: 'o1',
          adjustments: { quantity: -1 },
          condition,
        })),
      }).map(conditionOf),
    ).toEqual(
      nameless.map(() => ({ condition: undefined, conditionArgs: undefined })),
    );
  });
});

describe('parseOperations: asEntity', () => {
  const membership = (
    asEntityOf: object,
    extra: object = {},
  ): Record<string, unknown> => ({
    kind: 'entity',
    action: 'create',
    entityType: 'membership',
    asEntityOf,
    ...extra,
  });

  it("describes the entity a relationship's config materializes, with its mutualData", () => {
    expect(
      operations('POST', '/mutual/learner/l1/group/g1', { role: 'lead' }),
    ).toEqual([
      {
        kind: 'relationship',
        action: 'create',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'group',
        entityId: 'g1',
        payload: { role: 'lead' },
      },
      membership(
        {
          byEntityType: 'learner',
          byEntityId: 'l1',
          entityType: 'group',
          entityId: 'g1',
        },
        { payload: { role: 'lead' } },
      ),
    ]);
  });

  it('finds the config on either side of the relationship', () => {
    expect(operations('POST', '/mutual/group/g1/learner/l1')[1]).toEqual(
      membership({
        byEntityType: 'group',
        byEntityId: 'g1',
        entityType: 'learner',
        entityId: 'l1',
      }),
    );
  });

  it('describes an asEntity the request names, which wins over the config', () => {
    expect(
      operations('POST', '/mutual/learner/l1/course/c1?asEntity=payment')[1],
    ).toMatchObject({
      kind: 'entity',
      action: 'create',
      entityType: 'payment',
    });
    expect(
      operations('POST', '/mutual/learner/l1/group/g1?asEntity=payment')[1],
    ).toMatchObject({ entityType: 'payment' });
  });

  it('describes it for relationship fields and transactions too, but not for other actions', () => {
    expect(
      operations('POST', '/entity/learner', { groupIds: ['g1'] }).map(
        (operation) =>
          `${operation.kind}:${'action' in operation ? operation.action : ''}`,
      ),
    ).toEqual(['entity:create', 'relationship:create', 'entity:create']);
    expect(
      operations('POST', '/transaction', {
        operations: [
          {
            operation: 'createMutual',
            byEntityType: 'learner',
            byEntityId: 'l1',
            entityType: 'group',
            entityId: 'g1',
          },
        ],
      })[1],
    ).toMatchObject({ entityType: 'membership', operationIndex: 0 });
    expect(operations('DELETE', '/mutual/learner/l1/group/g1')).toHaveLength(1);
    expect(
      operations('GET', '/mutual/learner/l1/group/g1?asEntity=payment'),
    ).toHaveLength(1);
  });
});

describe('parseOperations: what an asEntity create also writes', () => {
  it("describes the new entity's own relationship fields, sent in mutualData", () => {
    const badge = {
      kind: 'relationship',
      action: 'create',
      byEntityType: 'membership',
      entityType: 'badge',
      entityId: 'b1',
    };
    expect(
      operations('POST', '/mutual/learner/l1/group/g1', {
        badgeIds: ['b1'],
      })[2],
    ).toEqual(badge);
    expect(
      operations('POST', '/transaction', {
        operations: [
          {
            operation: 'createMutual',
            byEntityType: 'learner',
            byEntityId: 'l1',
            entityType: 'group',
            entityId: 'g1',
            payload: { badgeIds: ['b1'] },
          },
        ],
      })[2],
    ).toEqual({ ...badge, operationIndex: 0 });
  });

  it("uses the field's own asEntity when two fields relate to the same type", () => {
    expect(
      operations('POST', '/entity/learner', { ledGroupIds: ['g1'] })[2],
    ).toMatchObject({ kind: 'entity', entityType: 'leadership' });
  });
});

describe('parseOperations: IDs that are not strings', () => {
  const entry = { entityType: 'order', payload: {}, adjustments: {} };

  it.each([
    'createEntity',
    'updateEntity',
    'adjustEntity',
    'deleteEntity',
    'createMutual',
    'updateMutual',
    'deleteMutual',
  ])("refuses a transaction's %s with one", (operation) => {
    for (const entityId of [['victim'], { id: 'victim' }, 5]) {
      expect(
        parse('POST', '/transaction', {
          operations: [
            {
              ...entry,
              byEntityType: 'learner',
              byEntityId: 'l1',
              operation,
              entityId,
            },
          ],
        }),
      ).toMatchObject({ ok: false, status: 400 });
    }
  });

  it('refuses a transaction entry without one, except a create', () => {
    for (const operation of ['updateEntity', 'adjustEntity', 'deleteEntity']) {
      expect(
        parse('POST', '/transaction', {
          operations: [{ ...entry, operation }],
        }),
      ).toMatchObject({ ok: false, status: 400 });
    }
    // Core generates an ID for an empty one.
    for (const entityId of [undefined, null, '']) {
      expect(
        operations('POST', '/transaction', {
          operations: [{ ...entry, operation: 'createEntity', entityId }],
        })[0],
      ).not.toHaveProperty('entityId');
    }
  });

  it('refuses one chosen in a create body', () => {
    expect(
      parse('POST', '/entity/order', { entityId: ['victim'] }),
    ).toMatchObject({ ok: false, status: 400 });
  });
});

describe('parseOperations: transactions', () => {
  it('describes every operation, with its index', () => {
    expect(
      operations('POST', '/transaction', {
        operations: [
          {
            operation: 'createEntity',
            entityType: 'learner',
            payload: { courseIds: ['c1'] },
          },
          {
            operation: 'updateEntity',
            entityType: 'order',
            entityId: 'o1',
            payload: { status: 'paid' },
          },
          {
            operation: 'adjustEntity',
            entityType: 'order',
            entityId: 'o1',
            adjustments: { quantity: 1 },
          },
          { operation: 'deleteEntity', entityType: 'order', entityId: 'o2' },
          {
            operation: 'createMutual',
            byEntityType: 'learner',
            byEntityId: 'l1',
            entityType: 'course',
            entityId: 'c1',
            payload: { role: 'student' },
          },
          {
            operation: 'deleteMutual',
            byEntityType: 'learner',
            byEntityId: 'l1',
            entityType: 'course',
            entityId: 'c2',
          },
        ],
      }),
    ).toEqual([
      {
        kind: 'entity',
        action: 'create',
        entityType: 'learner',
        payload: { courseIds: ['c1'] },
        operationIndex: 0,
      },
      {
        kind: 'relationship',
        action: 'create',
        byEntityType: 'learner',
        byEntityId: undefined,
        entityType: 'course',
        entityId: 'c1',
        operationIndex: 0,
      },
      {
        kind: 'entity',
        action: 'update',
        entityType: 'order',
        entityId: 'o1',
        payload: { status: 'paid' },
        operationIndex: 1,
      },
      {
        kind: 'entity',
        action: 'adjust',
        entityType: 'order',
        entityId: 'o1',
        adjustments: { quantity: 1 },
        operationIndex: 2,
      },
      {
        kind: 'entity',
        action: 'delete',
        entityType: 'order',
        entityId: 'o2',
        operationIndex: 3,
      },
      {
        kind: 'relationship',
        action: 'create',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'course',
        entityId: 'c1',
        payload: { role: 'student' },
        operationIndex: 4,
      },
      {
        kind: 'relationship',
        action: 'delete',
        byEntityType: 'learner',
        byEntityId: 'l1',
        entityType: 'course',
        entityId: 'c2',
        operationIndex: 5,
      },
    ]);
  });

  it.each<[string, unknown, string]>([
    ['a body without operations', {}, 'must contain an "operations" array'],
    [
      'an operation without entityType',
      { operations: [{ operation: 'deleteEntity' }] },
      'Operation 0 has no entityType',
    ],
    [
      'an unknown operation',
      { operations: [{ operation: 'dropTable', entityType: 'order' }] },
      "unknown operation 'dropTable'",
    ],
    [
      'a mutual operation without byEntityId',
      {
        operations: [
          {
            operation: 'createMutual',
            entityType: 'course',
            byEntityType: 'learner',
          },
        ],
      },
      'needs byEntityType and byEntityId',
    ],
  ])('rejects %s with 400', (_, body, message) => {
    const result = parse('POST', '/transaction', body);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.status).toBe(400);
    expect(!result.ok && result.message).toContain(message);
  });
});

describe('parseOperations: custom routes and unknown paths', () => {
  it('describes /app/... as a route operation', () => {
    expect(operations('POST', '/app/invite-member', { shopId: 'h1' })).toEqual([
      {
        kind: 'route',
        method: 'POST',
        path: '/app/invite-member',
        body: { shopId: 'h1' },
      },
    ]);
  });

  it.each<[string, string]>([
    ['GET', '/nope'],
    ['POST', '/ws/ticket/learner/l1'],
    ['PATCH', '/entity/order'],
    ['GET', '/entity/order/o1/extra'],
    ['PUT', '/mutual/learner/l1/course/c1'],
  ])('answers 404 to %s %s', (method, url) => {
    const result = parse(method, url);

    expect(result).toMatchObject({ ok: false, status: 404 });
  });

  it.each([
    ['does not decode', '/entity/%E0%A4%A'],
    ['decodes a segment to contain /', '/app/projects/a%2Fb'],
    ['has an empty segment', '/entity//order'],
    ['ends with a slash', '/entity/order/'],
  ])('answers 400 to a path that %s', (_, path) => {
    expect(parse('GET', path)).toMatchObject({ ok: false, status: 400 });
  });
});

describe('parseOperations: every Core route', () => {
  // Every route the built-in API serves must parse, so a route added to Core
  // without parser support fails here instead of being unreachable or
  // unchecked. Only the WebSocket ticket route is deliberately not proxied.
  const routes = setupCommonRoutes(
    new DependencyContainer({
      // biome-ignore lint/suspicious/noExplicitAny: no entity configs are needed to list routes
      EntityConfig: {} as any,
      AllowedEntityTypes: [],
      EmailAuthEnabledEntities: [],
    }),
  ).routes.filter((route) => route.method !== 'ALL');

  const unique = [
    ...new Set(routes.map((route) => `${route.method} ${route.path}`)),
  ];

  it.each(unique)('%s', (route) => {
    const [method, pattern] = route.split(' ');
    const path = pattern.replace(/:[^/]+/g, 'x');
    const result = parse(
      method,
      path,
      method === 'POST' && path === '/transaction'
        ? { operations: [] }
        : undefined,
    );

    // Tickets and closing a subscriber's connections take a `full` key, so an
    // app calls them from its own server route, never through the proxy.
    if (path.startsWith('/ws/')) {
      expect(result).toMatchObject({ ok: false, status: 404 });
    } else {
      expect(result.ok).toBe(true);
    }
  });
});

describe('parseOperations: requests larger than Core takes', () => {
  const chain = (count: number) =>
    parse(
      'GET',
      `/mutual/learner/l1/video?chainEntityQuery=${Array(count).fill('course').join(',')}`,
    );
  const transaction = (count: number) =>
    parse('POST', '/transaction', {
      operations: Array(count).fill({
        operation: 'deleteEntity',
        entityType: 'order',
        entityId: 'o1',
      }),
    });

  it('refuses a chain of more than 10 types', () => {
    const longest = chain(10);
    expect(longest.ok && longest.operations).toHaveLength(11);
    expect(chain(11)).toEqual({
      ok: false,
      status: 400,
      message: 'chainEntityQuery takes at most 10 entity types',
    });
  });

  it('refuses a transaction of more than 100 operations', () => {
    const longest = transaction(100);
    expect(longest.ok && longest.operations).toHaveLength(100);
    expect(transaction(101)).toEqual({
      ok: false,
      status: 400,
      message: 'A transaction takes at most 100 operations',
    });
  });
});
