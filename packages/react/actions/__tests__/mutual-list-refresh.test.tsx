// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initAxiosInterceptor, injectAxiosInterceptor } from '../../lib/api';
import initCoreService, { type CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import type { Mutual } from '../../types/mutual.type';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// A refresh of a mutual list used to merge into the list it had, so a link
// that had gone never dropped out. A read from page one now replaces the
// list. A link this client added or removed a moment ago is kept as this
// client left it, since the read can lag it.

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T1 = '2026-12-20T01:00:00.000Z';

const entityConfig = {
  user: {
    name: 'user',
    displayName: 'User',
    mutual: { mutualFields: { teamIds: { entityType: TEAM } } },
  },
  team: {
    name: 'team',
    displayName: 'Team',
    mutual: { mutualFields: { userIds: { entityType: USER } } },
  },
} as never;

const link = (entityId: string) =>
  ({
    byEntityType: USER,
    byEntityId: 'u1',
    entityType: TEAM,
    entityId,
    mutualId: `m-${entityId}`,
    data: { name: entityId },
    mutualData: {},
    createdAt: T1,
    updatedAt: T1,
    mutualUpdatedAt: T1,
  }) as unknown as Mutual;

type Page = { ids: string[]; lastKey?: string };

// `pages` is the server's list, read by read: each read takes the next one.
const makeHarness = (...pages: Page[]) => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig(entityConfig);
  const entityService = { createEntity: vi.fn(), deleteEntity: vi.fn() };
  const executeTransaction = vi.fn();
  const mutualService = {
    listEntitiesByEntity: vi.fn(),
    createMutual: vi.fn(),
    deleteMutual: vi.fn(),
  };
  const coreService = {
    makeEntityService: vi.fn(() => entityService),
    makeMutualService: vi.fn(() => mutualService),
    executeTransaction,
  };
  const actions = initCoreActions(
    store,
    appActions,
    coreService as unknown as CoreService,
  );

  for (const { ids, lastKey } of pages) {
    mutualService.listEntitiesByEntity.mockResolvedValueOnce({
      data: { entities: ids.map(link), lastKey },
    });
  }

  const hook = renderHook(() => actions.useMutuals(USER, TEAM, 'u1'));
  const ids = () => hook.result.current.mutuals.map((m) => m.entityId).sort();
  const refetch = () =>
    act(async () => {
      await hook.result.current.refetch?.();
    });
  const loaded = async () => {
    // The hook's first read.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(1);
  };

  return {
    actions,
    entityService,
    mutualService,
    executeTransaction,
    hook,
    ids,
    refetch,
    loaded,
  };
};

afterEach(() => vi.restoreAllMocks());

describe('mutual list refresh', () => {
  it('drops a link that has gone', async () => {
    const h = makeHarness({ ids: ['t1', 't2'] }, { ids: ['t1'] });
    await h.loaded();
    expect(h.ids()).toEqual(['t1', 't2']);

    await h.refetch();

    expect(h.ids()).toEqual(['t1']);
  });

  it('extends the list with a later page', async () => {
    const h = makeHarness({ ids: ['t1'], lastKey: 'k1' }, { ids: ['t2'] });
    await h.loaded();

    await act(async () => {
      h.hook.result.current.listMore?.();
    });

    expect(h.ids()).toEqual(['t1', 't2']);
    expect(h.mutualService.listEntitiesByEntity.mock.calls[1][1]).toMatchObject(
      { params: { lastKey: 'k1' } },
    );
  });

  it('keeps a link this client just added when the read lags it', async () => {
    const h = makeHarness({ ids: ['t1'] }, { ids: ['t1'] });
    await h.loaded();
    h.mutualService.createMutual.mockResolvedValue({ data: link('t3') });
    await h.actions.createMutual(USER, TEAM, 'u1', 't3');

    await h.refetch();

    expect(h.ids()).toEqual(['t1', 't3']);
  });

  // refetchMutuals is how a live feed refills a list on connect: the same
  // read as refetch, so a just-added link survives it too.
  it('refetchMutuals replaces the list as refetch does, keeping a link just added', async () => {
    const h = makeHarness({ ids: ['t1', 't2'] }, { ids: ['t1'] });
    await h.loaded();
    h.mutualService.createMutual.mockResolvedValue({ data: link('t3') });
    await h.actions.createMutual(USER, TEAM, 'u1', 't3');

    await act(async () => {
      await h.actions.refetchMutuals(USER, TEAM, 'u1');
    });

    expect(h.ids()).toEqual(['t1', 't3']);
  });

  // A live feed refills a list it updates with refetchMutuals. Read without
  // the list's own limit, Core returns every item: a list opened with
  // { limit: 10 } came back whole on every connect.
  it("refetchMutuals reads again with the list's own limit and params", async () => {
    const h = makeHarness({ ids: ['t1'] });
    await h.loaded();
    h.hook.unmount();
    h.mutualService.listEntitiesByEntity.mockReset();
    h.mutualService.listEntitiesByEntity.mockResolvedValue({
      data: { entities: [link('t1')], lastKey: 'k1' },
    });
    const limited = renderHook(() =>
      h.actions.useMutuals(USER, TEAM, 'u1', {
        limit: 10,
        params: { role: 'captain' },
        forceFetch: true,
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // A later page, read with its cursor, doesn't change what's remembered.
    await act(async () => {
      limited.result.current.listMore?.();
    });

    await act(async () => {
      await h.actions.refetchMutuals(USER, TEAM, 'u1');
    });

    const calls = h.mutualService.listEntitiesByEntity.mock.calls;
    const refill = calls[calls.length - 1][1];
    expect(refill).toMatchObject({ limit: 10, params: { role: 'captain' } });
    expect(refill.params?.lastKey).toBeUndefined();
  });

  it('keeps out a link this client just removed when the read lags it', async () => {
    const h = makeHarness({ ids: ['t1', 't2'] }, { ids: ['t1', 't2'] });
    await h.loaded();
    h.mutualService.deleteMutual.mockResolvedValue({ data: link('t2') });
    await h.actions.deleteMutual(USER, TEAM, 'u1', 't2');

    await h.refetch();

    expect(h.ids()).toEqual(['t1']);
  });

  it('keeps out an entity this client just deleted when the read lags it', async () => {
    const h = makeHarness({ ids: ['t1', 't2'] }, { ids: ['t1', 't2'] });
    await h.loaded();
    h.entityService.deleteEntity.mockResolvedValue({ data: {} });
    await h.actions.deleteEntity(TEAM, 't2');

    await h.refetch();

    expect(h.ids()).toEqual(['t1']);
  });

  it('keeps out an entity this client just deleted when its own list is loaded too', async () => {
    const h = makeHarness({ ids: ['t1', 't2'] });
    await h.loaded();
    h.mutualService.listEntitiesByEntity.mockResolvedValueOnce({
      data: {
        entities: [
          {
            ...link('u1'),
            byEntityType: TEAM,
            byEntityId: 't2',
            entityType: USER,
          },
        ],
      },
    });
    const team = renderHook(() => h.actions.useMutuals(TEAM, USER, 't2'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(team.result.current.mutuals).toHaveLength(1);
    h.mutualService.listEntitiesByEntity.mockResolvedValueOnce({
      data: { entities: ['t1', 't2'].map(link) },
    });
    h.entityService.deleteEntity.mockResolvedValue({ data: {} });
    await act(async () => {
      await h.actions.deleteEntity(TEAM, 't2');
    });

    await h.refetch();

    expect(h.ids()).toEqual(['t1']);
  });

  it('keeps a created entity linked by its relationship field while the processor catches up', async () => {
    const h = makeHarness({ ids: ['t1'] }, { ids: ['t1'] });
    await h.loaded();
    h.entityService.createEntity.mockResolvedValue({
      data: {
        entityType: TEAM,
        entityId: 't3',
        data: { name: 't3' },
        createdAt: T1,
        updatedAt: T1,
      },
    });
    await h.actions.createEntity(TEAM, {
      name: 't3',
      userIds: ['u1'],
    } as never);
    expect(h.ids()).toEqual(['t1', 't3']);

    await h.refetch();

    expect(h.ids()).toEqual(['t1', 't3']);
  });

  // A transaction sent to a custom endpoint that forwards to Core answers
  // with Core's results, and its links count as this client's changes too.
  it("keeps a link from a custom URL transaction's createMutual", async () => {
    const h = makeHarness({ ids: ['t1'] }, { ids: ['t1'] });
    await h.loaded();
    h.executeTransaction.mockResolvedValue({
      data: {
        results: [
          {
            operation: 'createMutual',
            byEntityType: USER,
            byEntityId: 'u1',
            entityType: TEAM,
            entityId: 't3',
            mutualId: 'm-t3',
            data: { name: 't3' },
            mutualData: {},
            createdAt: T1,
            updatedAt: T1,
            mutualUpdatedAt: T1,
          },
        ],
      },
    });
    await act(async () => {
      await h.actions.executeTransaction(
        [
          {
            operation: 'createMutual',
            byEntityType: USER,
            byEntityId: 'u1',
            entityType: TEAM,
            entityId: 't3',
          },
        ],
        { customUrl: '/app/join-team' },
      );
    });
    expect(h.ids()).toEqual(['t1', 't3']);

    await h.refetch();

    expect(h.ids()).toEqual(['t1', 't3']);
  });

  it('drops a link added here once the grace has passed', async () => {
    const h = makeHarness({ ids: ['t1'] }, { ids: ['t1'] });
    await h.loaded();
    h.mutualService.createMutual.mockResolvedValue({ data: link('t3') });
    await h.actions.createMutual(USER, TEAM, 'u1', 't3');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);

    await h.refetch();

    expect(h.ids()).toEqual(['t1']);
  });

  it('drops a link added here once the server has shown it and then removed it', async () => {
    const h = makeHarness(
      { ids: ['t1'] },
      { ids: ['t1', 't3'] },
      { ids: ['t1'] },
    );
    await h.loaded();
    h.mutualService.createMutual.mockResolvedValue({ data: link('t3') });
    await h.actions.createMutual(USER, TEAM, 'u1', 't3');

    await h.refetch();
    expect(h.ids()).toEqual(['t1', 't3']);
    // Another client unlinked it.
    await h.refetch();

    expect(h.ids()).toEqual(['t1']);
  });
});

// Two reads of one list share a request key, so the HTTP layer hands a read
// made while another is in flight that read's response.
describe('mutual list refresh over HTTP', () => {
  it('reads a new first page when a refresh overlaps a later page', async () => {
    let releasePage!: () => void;
    const waiting = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let firstPage = ['t1'];
    const { monoriseStore: store } = initMonoriseStore();
    const appActions = initAppActions(store);
    const axios = initAxiosInterceptor(store, appActions);
    const adapter = vi.fn(
      async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
        const cursor = config.params.lastKey;
        if (cursor) await waiting;
        return {
          config,
          data: cursor
            ? { entities: [link('t2')] }
            : { entities: firstPage.map(link), lastKey: 'k1' },
          headers: {},
          status: 200,
          statusText: 'OK',
        };
      },
    );
    axios.defaults.adapter = adapter;
    injectAxiosInterceptor(appActions, axios);
    initConfigActions(store).setConfig(entityConfig);
    const actions = initCoreActions(
      store,
      appActions,
      initCoreService(store, axios),
    );
    const hook = renderHook(() => actions.useMutuals(USER, TEAM, 'u1'));
    await act(async () => {});
    expect(hook.result.current.lastKey).toBe('k1');

    await act(async () => {
      hook.result.current.listMore?.();
      const refresh = hook.result.current.refetch?.();
      firstPage = ['t3'];
      releasePage();
      await refresh;
    });

    expect(adapter).toHaveBeenCalledTimes(3);
    expect(adapter.mock.calls[2][0].params.lastKey).toBeUndefined();
    expect(hook.result.current.mutuals.map((m) => m.entityId)).toEqual(['t3']);
    expect(hook.result.current.lastKey).toBe('k1');
  });

  // useMutualSocket reads its next page straight through the service, under
  // the same request key, so this module can't see which page it asked for.
  it("reads a new first page when a refresh overlaps another reader's later page", async () => {
    let releasePage!: () => void;
    const waiting = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let firstPage = ['t1'];
    const { monoriseStore: store } = initMonoriseStore();
    const appActions = initAppActions(store);
    const axios = initAxiosInterceptor(store, appActions);
    const adapter = vi.fn(
      async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
        const cursor = config.params.lastKey;
        if (cursor) await waiting;
        return {
          config,
          data: cursor
            ? { entities: [link('t2')] }
            : { entities: firstPage.map(link), lastKey: 'k1' },
          headers: {},
          status: 200,
          statusText: 'OK',
        };
      },
    );
    axios.defaults.adapter = adapter;
    injectAxiosInterceptor(appActions, axios);
    initConfigActions(store).setConfig(entityConfig);
    const coreService = initCoreService(store, axios);
    const actions = initCoreActions(store, appActions, coreService);
    const hook = renderHook(() => actions.useMutuals(USER, TEAM, 'u1'));
    await act(async () => {});

    await act(async () => {
      const laterPage = coreService
        .makeMutualService(USER, TEAM)
        .listEntitiesByEntity('u1', { params: { lastKey: 'k1' } });
      const refresh = hook.result.current.refetch?.();
      firstPage = ['t3'];
      releasePage();
      await Promise.all([laterPage, refresh]);
    });

    expect(adapter).toHaveBeenCalledTimes(3);
    expect(adapter.mock.calls[2][0].params.lastKey).toBeUndefined();
    expect(hook.result.current.mutuals.map((m) => m.entityId)).toEqual(['t3']);
    expect(hook.result.current.lastKey).toBe('k1');
  });
});
