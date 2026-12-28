// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServerReader } from '../../server';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T1 = '2026-12-20T01:00:00.000Z';
const MINUTE = 60_000;

const team = (name: string, version = 0) => ({
  entityType: TEAM,
  entityId: 't1',
  data: { name, slug: 'falcons' },
  createdAt: T1,
  updatedAt: new Date(Date.parse(T1) + version).toISOString(),
});
const link = (name: string, version = 0) => ({
  byEntityType: USER,
  byEntityId: 'u1',
  mutualId: 'm1',
  mutualData: {},
  mutualUpdatedAt: T1,
  ...team(name, version),
});

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  initConfigActions(store).setConfig({
    team: { name: 'team', displayName: 'Team' },
    user: { name: 'user', displayName: 'User' },
  } as never);
  // Each answer is newer than the last: `v1`, `v2`, ...
  let version = 0;
  const next = <T,>(answer: (name: string, version: number) => T) => {
    version += 1;
    return answer(`v${version}`, version);
  };
  const entityService = {
    getEntity: vi.fn(async () => ({ data: next(team) })),
    getEntityByUniqueField: vi.fn(async () => ({ data: next(team) })),
    listEntities: vi.fn(async () => ({
      data: { data: [next(team)], lastKey: 'k1' },
    })),
    listEntitiesByTag: vi.fn(async () => ({
      data: { entities: [next(team)], lastKey: 'k1' },
    })),
  };
  const mutualService = {
    listEntitiesByEntity: vi.fn(async () => ({
      data: { entities: [next(link)], lastKey: 'k1' },
    })),
    getMutual: vi.fn(async () => ({ data: next(link) })),
    deleteMutual: vi.fn(async () => ({ data: next(link) })),
  };
  const actions = initCoreActions(store, initAppActions(store), {
    makeEntityService: () => entityService,
    makeMutualService: () => mutualService,
  } as unknown as CoreService);
  return { store, actions, ...entityService, ...mutualService };
};
type Harness = ReturnType<typeof makeHarness>;
type Options = {
  refetchAfterMs?: number;
  forceFetch?: boolean;
  defaultMutualData?: object;
};

// Each hook, the request it makes, and the name it shows.
const hooks = {
  useEntity: {
    request: 'getEntity',
    use: (h: Harness, opts?: Options) => {
      const { entity, refetch } = h.actions.useEntity(TEAM, 't1', { ...opts });
      return { data: entity?.data, refetch };
    },
  },
  useEntityByUniqueField: {
    request: 'getEntityByUniqueField',
    use: (h: Harness, opts?: Options) => {
      const { entity, refetch } = h.actions.useEntityByUniqueField(
        TEAM,
        'slug',
        'falcons',
        { ...opts },
      );
      return { data: entity?.data, refetch };
    },
  },
  useEntities: {
    request: 'listEntities',
    use: (h: Harness, opts?: Options) => {
      const { entities, refetch } = h.actions.useEntities(
        TEAM,
        { limit: 20 },
        { ...opts },
      );
      return { data: entities?.[0]?.data, refetch };
    },
  },
  useMutuals: {
    request: 'listEntitiesByEntity',
    use: (h: Harness, opts?: Options) => {
      const { mutuals, refetch } = h.actions.useMutuals(USER, TEAM, 'u1', {
        ...opts,
      });
      return { data: mutuals[0]?.data, refetch };
    },
  },
  useMutual: {
    request: 'getMutual',
    use: (h: Harness, opts?: Options) => {
      const { mutual, refetch } = h.actions.useMutual(USER, TEAM, 'u1', 't1', {
        ...opts,
      });
      return { data: mutual?.data, refetch };
    },
  },
  useTaggedEntities: {
    request: 'listEntitiesByTag',
    use: (h: Harness, opts?: Options) => {
      const { entities, refetch } = h.actions.useTaggedEntities(TEAM, 'open', {
        ...opts,
        params: { group: 'all' },
      });
      return { data: entities[0]?.data, refetch };
    },
  },
} as const;

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe.each(Object.entries(hooks))('%s with refetchAfterMs', (_, hook) => {
  const setUp = () => {
    const h = makeHarness();
    // biome-ignore lint/suspicious/noExplicitAny: one of several requests
    const request = h[hook.request] as any;
    const mount = async (opts?: Options, wrapper?: typeof StrictMode) => {
      const shown: unknown[] = [];
      const view = renderHook(
        () => {
          const result = hook.use(h, opts);
          shown.push((result.data as { name?: string } | undefined)?.name);
          return result;
        },
        { wrapper },
      );
      await settle();
      return { ...view, shown };
    };
    return { h, request, mount };
  };
  const nameIn = (view: { result: { current: { data?: unknown } } }) =>
    (view.result.current.data as { name?: string } | undefined)?.name;
  const opts = { refetchAfterMs: MINUTE };

  it('reads again on mount only once the data is old enough', async () => {
    const { request, mount } = setUp();
    (await mount(opts)).unmount();
    expect(request).toHaveBeenCalledTimes(1);

    pass(MINUTE - 1);
    (await mount(opts)).unmount();
    expect(request).toHaveBeenCalledTimes(1);

    pass(1);
    const view = await mount(opts);
    expect(request).toHaveBeenCalledTimes(2);
    // The old data shows until the answer comes.
    expect(view.shown[0]).toBe('v1');
    expect(nameIn(view)).toBe('v2');
    view.unmount();

    // Which starts the count again.
    pass(MINUTE - 1);
    await mount(opts);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps the data for good without it', async () => {
    const { request, mount } = setUp();
    (await mount()).unmount();
    pass(1000 * MINUTE);
    await mount();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reads nothing while mounted, however often it renders', async () => {
    const { request, mount } = setUp();
    const view = await mount(opts);
    pass(2 * MINUTE);
    view.rerender();
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('counts from the last refetch, by any component', async () => {
    const { request, mount } = setUp();
    const view = await mount();
    pass(MINUTE);
    await act(async () => {
      await view.result.current.refetch?.();
    });
    expect(request).toHaveBeenCalledTimes(2);
    pass(MINUTE - 1);
    await mount(opts);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps the data when the read fails, and waits as long before trying again', async () => {
    const { request, mount } = setUp();
    (await mount(opts)).unmount();
    pass(MINUTE);
    request.mockRejectedValueOnce(new Error('offline'));
    const failed = await mount(opts);
    expect(request).toHaveBeenCalledTimes(2);
    expect(nameIn(failed)).toBe('v1');
    failed.unmount();

    // A screen can mount its content again each time loading ends, so asking
    // on every mount could go on without end.
    pass(MINUTE - 1);
    (await mount(opts)).unmount();
    expect(request).toHaveBeenCalledTimes(2);

    pass(1);
    const view = await mount(opts);
    expect(request).toHaveBeenCalledTimes(3);
    expect(nameIn(view)).toBe('v2');
  });

  it('reads on every mount with forceFetch, whatever the age', async () => {
    const { request, mount } = setUp();
    (await mount({ ...opts, forceFetch: true })).unmount();
    await mount({ ...opts, forceFetch: true });
    expect(request).toHaveBeenCalledTimes(2);
  });
});

// Such as a provider in the app shell, above the screens that come and go.
describe('beside a hook that stays mounted without the option', () => {
  it.each(Object.entries(hooks))(
    '%s still reads old data again when it mounts',
    async (_name, { request, use }) => {
      const h = makeHarness();
      const Screen = () => {
        use(h, { refetchAfterMs: MINUTE });
        return null;
      };
      const Shell = ({ isOpen }: { isOpen: boolean }) => {
        use(h);
        return isOpen ? <Screen /> : null;
      };
      // The mocked service has no HTTP layer to share one request between two
      // hooks that mount together, so the screen opens after the shell.
      const view = render(<Shell isOpen={false} />);
      await settle();
      expect(h[request]).toHaveBeenCalledTimes(1);

      const reopen = async () => {
        view.rerender(<Shell isOpen={false} />);
        await settle();
        view.rerender(<Shell isOpen />);
        await settle();
      };
      pass(MINUTE - 1);
      await reopen();
      expect(h[request]).toHaveBeenCalledTimes(1);
      pass(1);
      await reopen();
      expect(h[request]).toHaveBeenCalledTimes(2);
    },
  );
});

describe('the age of cached data', () => {
  const mount = async (use: () => unknown) => {
    const view = renderHook(use);
    await settle();
    view.unmount();
  };
  const opts = { refetchAfterMs: MINUTE };

  it('is checked again when what the hook reads changes', async () => {
    const h = makeHarness();
    await mount(() => h.actions.useEntity(TEAM, 't1'));
    pass(MINUTE);
    const view = renderHook(
      ({ id }: { id?: string }) => h.actions.useEntity(TEAM, id, opts),
      { initialProps: {} as { id?: string } },
    );
    await settle();
    expect(h.getEntity).toHaveBeenCalledTimes(1);
    view.rerender({ id: 't1' });
    await settle();
    expect(h.getEntity).toHaveBeenCalledTimes(2);
  });

  it('counts an entity read with a list', async () => {
    const h = makeHarness();
    await mount(() => h.actions.useEntities(TEAM));
    await mount(() => h.actions.useEntity(TEAM, 't1', opts));
    expect(h.getEntity).not.toHaveBeenCalled();
    pass(MINUTE);
    await mount(() => h.actions.useEntity(TEAM, 't1', opts));
    expect(h.getEntity).toHaveBeenCalledTimes(1);
  });

  it('counts a relationship read with its list', async () => {
    const h = makeHarness();
    await mount(() => h.actions.useMutuals(USER, TEAM, 'u1'));
    await mount(() => h.actions.useMutual(USER, TEAM, 'u1', 't1', opts));
    expect(h.getMutual).not.toHaveBeenCalled();
  });

  it("isn't reset by a local change", async () => {
    const h = makeHarness();
    await mount(() => h.actions.useEntity(TEAM, 't1'));
    pass(MINUTE);
    act(() => {
      h.actions.updateLocalEntity(TEAM, 't1', { name: 'mine' } as never);
    });
    await mount(() => h.actions.useEntity(TEAM, 't1', opts));
    expect(h.getEntity).toHaveBeenCalledTimes(2);
  });

  it("isn't reset by reading a later page", async () => {
    const h = makeHarness();
    const lists = [
      [() => h.actions.useEntities(TEAM, { limit: 20 }, opts), h.listEntities],
      [
        () => h.actions.useMutuals(USER, TEAM, 'u1', opts),
        h.listEntitiesByEntity,
      ],
      [
        () =>
          h.actions.useTaggedEntities(TEAM, 'open', {
            ...opts,
            params: { group: 'all' },
          }),
        h.listEntitiesByTag,
      ],
    ] as const;
    for (const [use, request] of lists) {
      const view = renderHook(use as () => { listMore?: () => unknown });
      await settle();
      pass(MINUTE);
      await act(async () => {
        await view.result.current.listMore?.();
      });
      await settle();
      view.unmount();
      expect(request).toHaveBeenCalledTimes(2);
      await mount(use);
      expect(request).toHaveBeenCalledTimes(3);
    }
  });

  it('is kept apart for each range of a list', async () => {
    const h = makeHarness();
    const skRange = { start: 'a', end: 'z' };
    await mount(() => h.actions.useEntities(TEAM, { limit: 20 }));
    await mount(() => h.actions.useEntities(TEAM, { skRange }, opts));
    expect(h.listEntities).toHaveBeenCalledTimes(2);
    await mount(() => h.actions.useEntities(TEAM, { skRange }, opts));
    expect(h.listEntities).toHaveBeenCalledTimes(2);
  });

  it('counts a list a WebSocket hook read itself', async () => {
    const h = makeHarness();
    await mount(() => h.actions.useEntities(TEAM));
    await mount(() => h.actions.useMutuals(USER, TEAM, 'u1'));
    pass(MINUTE);
    h.actions.noteEntityListRead(TEAM);
    h.actions.noteMutualListRead(USER, 'u1', TEAM);
    await mount(() => h.actions.useEntities(TEAM, { limit: 20 }, opts));
    await mount(() => h.actions.useMutuals(USER, TEAM, 'u1', opts));
    expect(h.listEntities).toHaveBeenCalledTimes(1);
    expect(h.listEntitiesByEntity).toHaveBeenCalledTimes(1);
  });

  it('starts when server data is put in the cache', async () => {
    const reader = createServerReader({
      proxy: {
        basePath: '/api/core',
        handle: async (request: Request) => {
          const { pathname } = new URL(request.url);
          if (pathname.endsWith('/entity/team')) {
            return Response.json({ data: [team('v0')] });
          }
          if (pathname.endsWith('/mutual/user/u1/team')) {
            return Response.json({ entities: [link('v0')] });
          }
          if (pathname.includes('/tag/')) {
            return Response.json({ entities: [team('v0')] });
          }
          return Response.json(
            pathname.includes('/mutual/') ? link('v0') : team('v0'),
          );
        },
      },
    });
    const skRange = { start: 'a', end: 'z' };
    await reader.getEntity(TEAM, 't1');
    await reader.getEntityByUniqueField(TEAM, 'slug', 'falcons');
    await reader.listEntities(TEAM, { skRange });
    await reader.getMutual(USER, TEAM, 'u1', 't1');
    await reader.listMutuals(USER, TEAM, 'u1');
    await reader.listTaggedEntities(TEAM, 'open', { params: { group: 'all' } });
    const data = reader.serverData();
    expect(data.reads).toHaveLength(6);

    const h = makeHarness();
    const requests = () =>
      Object.values(hooks).map((hook) => h[hook.request].mock.calls.length);
    const Page = () => {
      for (const hook of Object.values(hooks)) {
        if (hook !== hooks.useEntities) hook.use(h, opts);
      }
      h.actions.useEntities(TEAM, { skRange }, opts);
      return null;
    };
    const page = (
      <StrictMode>
        <h.actions.ServerDataProvider data={data}>
          <Page />
        </h.actions.ServerDataProvider>
      </StrictMode>
    );
    const view = render(page);
    await settle();
    expect(requests()).toEqual([0, 0, 0, 0, 0, 0]);

    view.unmount();
    pass(MINUTE);
    render(page);
    await settle();
    // The lists answer for the entity and the relationship read on their own.
    const [entity, unique, list, mutuals, mutual, tagged] = requests();
    expect([entity, mutual]).toEqual([0, 0]);
    for (const count of [unique, list, mutuals, tagged]) {
      expect(count).toBeGreaterThan(0);
    }
  });

  const serverRange = async () => {
    const reader = createServerReader({
      proxy: {
        basePath: '/api/core',
        handle: async () => Response.json({ data: [team('v0')] }),
      },
    });
    const skRange = { start: 'a', end: 'z' };
    await reader.listEntities(TEAM, { skRange });
    return { skRange, data: reader.serverData() };
  };
  const showRange = async (
    h: Harness,
    { skRange, data }: Awaited<ReturnType<typeof serverRange>>,
  ) => {
    const Page = () => {
      h.actions.useEntities(TEAM, { skRange }, opts);
      return null;
    };
    render(
      <h.actions.ServerDataProvider data={data}>
        <Page />
      </h.actions.ServerDataProvider>,
    );
    await settle();
  };

  it("counts a range from the server when the type's list was loaded before", async () => {
    const h = makeHarness();
    await mount(() => h.actions.useEntities(TEAM));
    await showRange(h, await serverRange());
    expect(h.listEntities).toHaveBeenCalledTimes(1);
  });

  it('starts when the server read it, for a page cached since', async () => {
    const h = makeHarness();
    const server = await serverRange();
    pass(MINUTE);
    await showRange(h, server);
    expect(h.listEntities).toHaveBeenCalledTimes(1);
  });

  it("isn't put off by a server clock that runs ahead", async () => {
    const h = makeHarness();
    const server = await serverRange();
    server.data.readAt = Date.now() + 60 * MINUTE;
    await showRange(h, server);
    cleanup();
    pass(MINUTE);
    await showRange(h, server);
    expect(h.listEntities).toHaveBeenCalledTimes(1);
  });

  it('is forgotten when the app resets the store', async () => {
    const h = makeHarness();
    await mount(() => h.actions.useEntity(TEAM, 't1'));
    await mount(() => h.actions.useMutuals(USER, TEAM, 'u1'));
    const { entity, mutual } = h.store.getState();
    h.store.setState({ entity: {}, mutual: {} } as never);
    // Put back by the app, from its own storage say.
    h.store.setState({ entity, mutual });

    await mount(() => h.actions.useEntity(TEAM, 't1', opts));
    await mount(() => h.actions.useMutuals(USER, TEAM, 'u1', opts));
    expect(h.getEntity).toHaveBeenCalledTimes(2);
    expect(h.listEntitiesByEntity).toHaveBeenCalledTimes(2);
  });
});

describe('a list and its rows, mounted together with old data', () => {
  const opts = { refetchAfterMs: MINUTE };
  const kinds = {
    entities: {
      list: 'listEntities',
      row: 'getEntity',
      useList: (h: Harness) =>
        h.actions.useEntities(TEAM, { limit: 20 }, { ...opts }).entities ?? [],
      useRow: (h: Harness, id: string) =>
        h.actions.useEntity(TEAM, id, { ...opts }),
    },
    'tagged entities': {
      list: 'listEntitiesByTag',
      row: 'getEntity',
      useList: (h: Harness) =>
        h.actions.useTaggedEntities(TEAM, 'open', {
          ...opts,
          params: { group: 'all' },
        }).entities,
      useRow: (h: Harness, id: string) =>
        h.actions.useEntity(TEAM, id, { ...opts }),
    },
    relationships: {
      list: 'listEntitiesByEntity',
      row: 'getMutual',
      useList: (h: Harness) =>
        h.actions.useMutuals(USER, TEAM, 'u1', { ...opts }).mutuals,
      useRow: (h: Harness, id: string) =>
        h.actions.useMutual(USER, TEAM, 'u1', id, { ...opts }),
    },
  } as const;

  describe.each(Object.entries(kinds))('%s', (_, kind) => {
    const rowIds = ['t1', 't2', 't3'];
    const setUp = async (wrapper?: typeof StrictMode) => {
      const h = makeHarness();
      // biome-ignore lint/suspicious/noExplicitAny: one of several requests
      const list = h[kind.list] as any;
      // biome-ignore lint/suspicious/noExplicitAny: one of several requests
      const row = h[kind.row] as any;
      const answer = (ids: string[]) => {
        const rows = ids.map((entityId) => ({ ...link('row'), entityId }));
        return { data: { data: rows, entities: rows } };
      };
      list.mockResolvedValue(answer(rowIds));
      const Row = ({ id }: { id: string }) => {
        kind.useRow(h, id);
        return null;
      };
      const List = () =>
        kind
          .useList(h)
          .map(({ entityId }) => <Row key={entityId} id={entityId} />);
      const open = async () => {
        const view = render(<List />, { wrapper });
        await settle();
        view.unmount();
      };
      await open();
      expect([list.mock.calls.length > 0, row.mock.calls.length]).toEqual([
        true,
        0,
      ]);
      pass(MINUTE);
      list.mockClear();
      return { open, list, row, answer };
    };

    it.each([
      ['', undefined],
      [' in StrictMode', StrictMode],
    ])('reads the list only%s', async (_, wrapper) => {
      const { open, list, row } = await setUp(wrapper);
      await open();
      expect(list).toHaveBeenCalled();
      expect(row).not.toHaveBeenCalled();
    });

    it('reads no row the list no longer holds', async () => {
      const { open, list, row, answer } = await setUp();
      list.mockResolvedValue(answer(['t1', 't2']));
      await open();
      // An entity list drops it from the cache, and the others from the list.
      // A tag list says nothing about the entity itself, so that is read.
      expect(row).toHaveBeenCalledTimes(kind.list === 'listEntitiesByTag' ? 1 : 0);
    });

    it("doesn't try every row when the list fails", async () => {
      const { open, list, row } = await setUp();
      list.mockRejectedValue(new Error('offline'));
      await open();
      expect(list).toHaveBeenCalledTimes(1);
      expect(row).not.toHaveBeenCalled();
    });
  });
});

describe('a screen that hides its content while it loads', () => {
  it("doesn't ask without end while the server fails", async () => {
    const h = makeHarness();
    const opts = { refetchAfterMs: MINUTE };
    await h.actions.getEntity(TEAM, 't1');
    pass(MINUTE);
    h.getEntity.mockRejectedValue(new Error('offline'));
    const Content = () => {
      h.actions.useEntity(TEAM, 't1', { ...opts });
      return null;
    };
    // Mounted again each time a read ends, as behind a spinner.
    for (let mounts = 0; mounts < 5; mounts++) {
      const view = render(<Content />);
      await settle();
      view.unmount();
    }
    expect(h.getEntity).toHaveBeenCalledTimes(2);
  });
});

describe('refreshing a relationship', () => {
  it('keeps what was read, not the default, when it fails', async () => {
    const h = makeHarness();
    const view = renderHook(() =>
      h.actions.useMutual(USER, TEAM, 'u1', 't1', {
        defaultMutualData: { role: 'none' },
      }),
    );
    await settle();
    h.getMutual.mockRejectedValueOnce(new Error('offline'));
    let answer: unknown;
    await act(async () => {
      answer = await view.result.current.refetch();
    });
    expect(answer).toBeUndefined();
    expect((view.result.current.mutual?.data as { name: string }).name).toBe(
      'v1',
    );
  });

  it("doesn't bring back one removed while it was read", async () => {
    const h = makeHarness();
    await h.actions.getMutual(USER, TEAM, 'u1', 't1');
    let answer!: (value: unknown) => void;
    h.getMutual.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }) as never,
    );
    const refresh = h.actions.getMutual(USER, TEAM, 'u1', 't1', {
      forceFetch: true,
    });
    await h.actions.deleteMutual(USER, TEAM, 'u1', 't1');
    answer({ data: link('old') });
    await refresh;
    // Neither in its list nor on its own, where a read of it alone goes.
    const { mutual } = h.store.getState();
    expect(mutual['user/u1/team']?.dataMap.has('t1') ?? false).toBe(false);
    expect(mutual['user/u1/team/t1']?.dataMap.has('t1') ?? false).toBe(false);
  });

  it("doesn't replace a newer copy of the entity", async () => {
    const h = makeHarness();
    await h.actions.getMutual(USER, TEAM, 'u1', 't1');
    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });
    h.getMutual.mockResolvedValueOnce({ data: link('old') });
    await h.actions.getMutual(USER, TEAM, 'u1', 't1', { forceFetch: true });
    const state = h.store.getState();
    expect(
      (state.entity[TEAM].dataMap.get('t1')?.data as { name: string }).name,
    ).toBe('v2');
  });
});
