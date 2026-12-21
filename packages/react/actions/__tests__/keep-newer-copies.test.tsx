// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getMutualStateKey, getTagStateKey } from '../../lib/utils';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import type { Mutual } from '../../types/mutual.type';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// After this client gets a copy of an entity from the server (a write, a
// fetch, a tag listing), a later read that returns an older copy, from a
// lagging replica or an index, must not replace it: not in the entity cache,
// a tag list, a mutual list or a unique lookup.

const TEAM = 'team' as unknown as Entity;
const USER = 'user' as unknown as Entity;
const T1 = '2026-12-20T01:00:00.000Z';
const T2 = '2026-12-20T02:00:00.000Z';
const T3 = '2026-12-20T03:00:00.000Z';

const entityConfig = {
  team: {
    name: 'team',
    displayName: 'Team',
    uniqueFields: ['slug'],
    tags: [{ name: 'open', processor: () => [{ group: 'all' }] }],
  },
  user: {
    name: 'user',
    displayName: 'User',
    mutual: { mutualFields: { teamIds: { entityType: TEAM } } },
  },
} as never;

const team = (name: string, updatedAt: string) => ({
  entityType: TEAM,
  entityId: 't1',
  data: { name, slug: 'kestrels' },
  createdAt: T1,
  updatedAt,
});

const link = (name: string, updatedAt: string) =>
  ({
    byEntityType: USER,
    byEntityId: 'u1',
    entityType: TEAM,
    entityId: 't1',
    mutualId: 'm1',
    data: { name, slug: 'kestrels' },
    mutualData: { role: 'captain' },
    createdAt: T1,
    updatedAt,
    mutualUpdatedAt: T1,
  }) as unknown as Mutual;

const tagKey = getTagStateKey(TEAM, 'open', { group: 'all' });
const listKey = getMutualStateKey(USER, 'u1', TEAM);

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig(entityConfig);
  const entityService = {
    getEntity: vi.fn(),
    getEntityByUniqueField: vi.fn(),
    editEntity: vi.fn(),
    listEntities: vi.fn(),
    listEntitiesByTag: vi.fn(),
  };
  const mutualService = { listEntitiesByEntity: vi.fn() };
  const coreService = {
    makeEntityService: vi.fn(() => entityService),
    makeMutualService: vi.fn(() => mutualService),
  };
  const actions = initCoreActions(
    store,
    appActions,
    coreService as unknown as CoreService,
  );

  const save = async (name: string, updatedAt: string) => {
    entityService.editEntity.mockResolvedValue({ data: team(name, updatedAt) });
    await actions.editEntity(TEAM, 't1', { name } as never);
  };
  const cachedName = () =>
    store.getState().entity[TEAM].dataMap.get('t1')?.data.name;
  const tagName = () =>
    store.getState().tag[tagKey]?.dataMap.get('t1')?.data.name;
  const listed = () => store.getState().mutual[listKey]?.dataMap.get('t1');
  // The app clears its entities, as on sign-out.
  const resetStore = () =>
    store.setState((state) => ({
      entity: {
        ...state.entity,
        [TEAM]: { dataMap: new Map(), isFirstFetched: false },
      },
    }));

  return {
    store,
    actions,
    entityService,
    mutualService,
    save,
    cachedName,
    tagName,
    listed,
    resetStore,
  };
};

describe('getEntity', () => {
  it('keeps a saved copy over an older one read straight after', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);
    // The forced read straight after the save reads a lagging replica.
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    const { data } = await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
    });

    expect(data?.data.name).toBe('Falcons');
    expect(h.cachedName()).toBe('Falcons');
  });

  it('forgets remembered copies once the app resets the store', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);
    h.resetStore();
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    const { data } = await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
    });

    expect(data?.data.name).toBe('Kestrels');
    expect(h.cachedName()).toBe('Kestrels');
  });

  it('forgets them even once an entity list stores the entity again', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);
    h.resetStore();
    // The entity list doesn't look at remembered copies.
    h.entityService.listEntities.mockResolvedValue({
      data: { data: [team('Kestrels', T1)] },
    });
    renderHook(() => h.actions.useEntities(TEAM));
    await act(async () => {});
    expect(h.cachedName()).toBe('Kestrels');
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    const { data } = await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
    });

    expect(data?.data.name).toBe('Kestrels');
    expect(h.cachedName()).toBe('Kestrels');
  });

  it('takes a newer copy', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);
    h.entityService.getEntity.mockResolvedValue({ data: team('Hawks', T3) });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.cachedName()).toBe('Hawks');
  });

  it('keeps a saved copy over an older one from a custom URL', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
      customUrl: '/public/team/t1',
    });

    expect(h.cachedName()).toBe('Falcons');
  });

  it('records a later copy after one without an updatedAt', async () => {
    const h = makeHarness();
    // An item written without a timestamp, outside the entity API.
    h.entityService.getEntity.mockResolvedValue({
      data: { ...team('Kestrels', T1), updatedAt: undefined },
    });
    await h.actions.getEntity(TEAM, 't1');
    await h.save('Falcons', T2);
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.cachedName()).toBe('Falcons');
  });
});

describe('tag lists', () => {
  // Read through useTaggedEntities, refetched once its first read is done.
  const list = async (
    h: ReturnType<typeof makeHarness>,
    name: string,
    at: string,
    customUrl?: string,
    rows = 1,
  ) => {
    h.entityService.listEntitiesByTag.mockResolvedValue({
      data: { entities: Array.from({ length: rows }, () => team(name, at)) },
    });
    const hook = renderHook(() =>
      h.actions.useTaggedEntities(TEAM, 'open', {
        params: { group: 'all' },
        ...(customUrl && { customUrl }),
      }),
    );
    let result: Awaited<
      ReturnType<NonNullable<typeof hook.result.current.refetch>>
    >;
    await act(async () => {
      result = await hook.result.current.refetch?.();
    });
    return { ...result, hook };
  };

  it('show a saved copy over an older one from the index', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);

    const { data, hook } = await list(h, 'Kestrels', T1);

    expect(h.tagName()).toBe('Falcons');
    expect(hook.result.current.entities[0].data.name).toBe('Falcons');
    expect(h.cachedName()).toBe('Falcons');
    expect(data?.entities[0].data.name).toBe('Falcons');
  });

  it('show a newer copy from the index', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);

    await list(h, 'Hawks', T3);

    expect(h.tagName()).toBe('Hawks');
    expect(h.cachedName()).toBe('Hawks');
  });

  it("count as the server's copy for a later stale fetch", async () => {
    const h = makeHarness();
    // Another client renamed it: this client sees it first in a listing.
    await list(h, 'Hawks', T3);
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.cachedName()).toBe('Hawks');
  });

  it("count as the server's copy when the index has several rows for it", async () => {
    const h = makeHarness();
    // A processor can tag an entity more than once under one name, with a
    // row for each sort value.
    await list(h, 'Hawks', T3, undefined, 2);
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.cachedName()).toBe('Hawks');
  });

  it("through a custom URL don't count as the server's copy", async () => {
    const h = makeHarness();
    // A custom endpoint's rows may be stamped by its own clock.
    await list(h, 'Hawks', T3, '/public/team/open');
    h.entityService.getEntity.mockResolvedValue({ data: team('Kestrels', T1) });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.cachedName()).toBe('Kestrels');
  });
});

describe('mutual lists', () => {
  // Read through useMutuals, refetched once its first read is done.
  const list = async (h: ReturnType<typeof makeHarness>, record: Mutual) => {
    h.mutualService.listEntitiesByEntity.mockResolvedValue({
      data: { entities: [record] },
    });
    const hook = renderHook(() => h.actions.useMutuals(USER, TEAM, 'u1'));
    let result: Awaited<
      ReturnType<NonNullable<typeof hook.result.current.refetch>>
    >;
    await act(async () => {
      result = await hook.result.current.refetch?.();
    });
    return { ...result, hook };
  };

  it('take the data of a saved copy newer than the record', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);

    const { data, hook } = await list(h, link('Kestrels', T1));

    expect(hook.result.current.mutuals[0].data.name).toBe('Falcons');
    expect(h.listed()).toMatchObject({
      data: { name: 'Falcons' },
      updatedAt: T2,
      // The link's own fields stay.
      mutualId: 'm1',
      mutualData: { role: 'captain' },
    });
    expect(data?.entities[0].data.name).toBe('Falcons');
    expect(h.cachedName()).toBe('Falcons');
  });

  it('ignore a copy remembered before the app reset the store', async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);
    h.resetStore();

    await list(h, link('Kestrels', T1));

    expect(h.listed()).toMatchObject({
      data: { name: 'Kestrels' },
      updatedAt: T1,
    });
  });

  it("keep a record's data when the record is newer", async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);

    await list(h, link('Hawks', T3));

    expect(h.listed()).toMatchObject({
      data: { name: 'Hawks' },
      updatedAt: T3,
    });
  });
});

describe('unique lookups', () => {
  it('keep a saved copy over an older one, through a custom URL too', async () => {
    for (const customUrl of [undefined, '/public/team/by-slug/kestrels']) {
      const h = makeHarness();
      await h.save('Falcons', T2);
      h.entityService.getEntityByUniqueField.mockResolvedValue({
        data: team('Kestrels', T1),
      });

      const hook = renderHook(() =>
        h.actions.useEntityByUniqueField(TEAM, 'slug', 'kestrels', {
          ...(customUrl && { customUrl }),
        }),
      );
      let fetched: Awaited<ReturnType<typeof hook.result.current.refetch>>;
      await act(async () => {
        fetched = await hook.result.current.refetch();
      });

      expect(fetched?.data.name, customUrl).toBe('Falcons');
      expect(hook.result.current.entity?.data.name, customUrl).toBe('Falcons');
      expect(h.cachedName(), customUrl).toBe('Falcons');
    }
  });

  it("count as the server's copy for a later stale fetch, but not through a custom URL", async () => {
    for (const customUrl of [undefined, '/public/team/by-slug/kestrels']) {
      const h = makeHarness();
      // Another client renamed it: this client sees it first in a lookup.
      h.entityService.getEntityByUniqueField.mockResolvedValue({
        data: team('Hawks', T3),
      });
      const hook = renderHook(() =>
        h.actions.useEntityByUniqueField(TEAM, 'slug', 'kestrels', {
          ...(customUrl && { customUrl }),
        }),
      );
      await act(async () => {
        await hook.result.current.refetch();
      });
      h.entityService.getEntity.mockResolvedValue({
        data: team('Kestrels', T1),
      });

      await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

      expect(h.cachedName(), customUrl).toBe(customUrl ? 'Kestrels' : 'Hawks');
    }
  });
});
