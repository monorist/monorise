// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// A deleted entity must leave the cache once the server says so, and not come
// back from a read that was in flight when it was deleted, or that lags it.

const TEAM = 'team' as unknown as Entity;
const USER = 'user' as unknown as Entity;
const T0 = '2026-12-23T00:00:00.000Z';
const T1 = '2026-12-24T00:00:00.000Z';

const team = (entityId: string, createdAt = T0) => ({
  entityType: TEAM,
  entityId,
  data: { name: entityId, slug: entityId },
  createdAt,
  updatedAt: createdAt,
});
type Row = ReturnType<typeof team>;

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  initConfigActions(store).setConfig({
    team: {
      name: 'team',
      displayName: 'Team',
      uniqueFields: ['slug'],
      tags: [{ name: 'all', processor: () => [{ group: 'g' }] }],
    },
    user: { name: 'user', displayName: 'User' },
  } as never);
  const service = {
    listEntities: vi.fn(),
    listEntitiesByTag: vi.fn(),
    searchEntities: vi.fn(),
    getEntity: vi.fn(async (id: string) => ({ data: team(id) })),
    getEntityByUniqueField: vi.fn(),
    createEntity: vi.fn(async () => ({ data: team('t9') })),
    deleteEntity: vi.fn(async () => ({})),
  };
  const mutualService = { listEntitiesByEntity: vi.fn() };
  const executeTransaction = vi.fn();
  const actions = initCoreActions(store, initAppActions(store), {
    makeEntityService: () => service,
    makeMutualService: () => mutualService,
    executeTransaction,
  } as unknown as CoreService);
  const page = (rows: Row[], lastKey?: string) => ({
    data: { data: rows, lastKey },
  });
  const ids = () =>
    [...(store.getState().entity[TEAM]?.dataMap.keys() ?? [])].sort();
  const mount = async (use: () => unknown) => {
    renderHook(use);
    await settle();
  };
  // The list as a screen reads it: on mount, then again with `refetch()`.
  let list: { current: ReturnType<typeof actions.useEntities> } | undefined;
  const refetch = async () => {
    if (list) return list.current.refetch();
    list = renderHook(() => actions.useEntities(TEAM)).result;
  };
  const load = async (rows: Row[], lastKey?: string) => {
    service.listEntities.mockResolvedValueOnce(page(rows, lastKey));
    await act(refetch);
    await settle();
  };
  return {
    store,
    actions,
    service,
    mutualService,
    executeTransaction,
    page,
    ids,
    load,
    refetch,
    mount,
  };
};
type Harness = ReturnType<typeof makeHarness>;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('reading a list again', () => {
  const [t1, t2, t3] = ['t1', 't2', 't3'].map((id) => team(id));

  it('drops an entity deleted elsewhere', async () => {
    const h = makeHarness();
    await h.load([t3, t2, t1]);
    await h.load([t3, t1]);
    expect(h.ids()).toEqual(['t1', 't3']);
  });

  it('says nothing about entities past the page it read', async () => {
    const h = makeHarness();
    await h.load([t3, t2, t1]);
    // The highest IDs come first.
    await h.load([t3], 'next');
    expect(h.ids()).toEqual(['t1', 't2', 't3']);
    await h.load([t2], 'next');
    expect(h.ids()).toEqual(['t1', 't2']);
  });

  it('drops them all when nothing is left', async () => {
    const h = makeHarness();
    await h.load([t1]);
    await h.load([]);
    expect(h.ids()).toEqual([]);
  });

  it('keeps an entity read or changed while it was in flight', async () => {
    const h = makeHarness();
    await h.load([t3, t2]);
    const answer = deferred<ReturnType<Harness['page']>>();
    h.service.listEntities.mockReturnValueOnce(answer.promise);
    const reading = h.refetch();
    await h.actions.getEntity(TEAM, 't1');
    await h.actions.getEntity(TEAM, 't2', { forceFetch: true });
    answer.resolve(h.page([t3]));
    await reading;
    expect(h.ids()).toEqual(['t1', 't2', 't3']);
  });

  it('keeps an entity just created here until the list has had time', async () => {
    const h = makeHarness();
    await h.load([t1]);
    await h.actions.createEntity(TEAM, {} as never);
    await h.load([t1]);
    expect(h.ids()).toEqual(['t1', 't9']);
    vi.advanceTimersByTime(30_000);
    await h.load([t1]);
    expect(h.ids()).toEqual(['t1']);
  });

  it('keeps what the server never sent, and leaves custom endpoints alone', async () => {
    const h = makeHarness();
    await h.load([t2, t1]);
    await h.actions.updateLocalEntity(TEAM, 'local', { name: 'x' } as never);
    const custom = { forceFetch: true, customUrl: '/mine' };
    h.service.listEntities.mockResolvedValueOnce(h.page([t1]));
    await h.mount(() => h.actions.useEntities(TEAM, {}, custom));
    expect(h.ids()).toEqual(['local', 't1', 't2']);
    await h.load([t1]);
    expect(h.ids()).toEqual(['local', 't1']);
  });
});

describe('a read that still has an entity deleted a moment ago', () => {
  const deletes: Record<string, (h: Harness) => unknown> = {
    deleteEntity: (h) => h.actions.deleteEntity(TEAM, 't1'),
    'a transaction': (h) => {
      h.executeTransaction.mockResolvedValueOnce({
        data: {
          results: [
            { operation: 'deleteEntity', entityType: TEAM, entityId: 't1' },
          ],
        },
      });
      return h.actions.executeTransaction([
        { operation: 'deleteEntity', entityType: TEAM, entityId: 't1' },
      ] as never);
    },
    'a live event': (h) => {
      h.actions.noteDelete(TEAM, 't1');
      const { entity } = h.store.getState();
      const dataMap = new Map(entity[TEAM].dataMap);
      dataMap.delete('t1');
      h.store.setState({
        entity: { ...entity, [TEAM]: { ...entity[TEAM], dataMap } },
      } as never);
    },
  };
  const reads: Record<string, (h: Harness, row: Row) => Promise<unknown>> = {
    'an entity list': (h, row) => {
      h.service.listEntities.mockResolvedValueOnce(h.page([row]));
      return act(h.refetch);
    },
    'the next page': (h, row) => {
      h.service.listEntities.mockResolvedValueOnce(h.page([row]));
      return h.actions.listMoreEntities(TEAM);
    },
    'a tag list': (h, row) => {
      h.service.listEntitiesByTag.mockResolvedValueOnce({
        data: { entities: [row] },
      });
      return h.mount(() =>
        h.actions.useTaggedEntities(TEAM, 'all', { params: { group: 'g' } }),
      );
    },
    'a unique lookup': (h, row) => {
      h.service.getEntityByUniqueField.mockResolvedValueOnce({ data: row });
      return h.actions.getEntityByUniqueField(TEAM, 'slug', 't1');
    },
  };
  const sent = ({ service }: Harness) =>
    [
      service.listEntities,
      service.listEntitiesByTag,
      service.getEntityByUniqueField,
    ].reduce((count, { mock }) => count + mock.calls.length, 0);
  const each = Object.entries(deletes).flatMap(([by, remove]) =>
    Object.entries(reads).map(
      ([name, read]) => [name, by, read, remove] as const,
    ),
  );

  it.each(each)('is refused: %s, after %s', async (_n, _b, read, remove) => {
    const h = makeHarness();
    await h.load([team('t2'), team('t1')], 'next');
    await remove(h);
    const before = sent(h);
    await read(h, team('t1'));
    expect(sent(h)).toBe(before + 1);
    expect(h.ids()).not.toContain('t1');
  });

  it.each(Object.entries(reads))(
    'is taken when the entity was created again: %s',
    async (_name, read) => {
      const h = makeHarness();
      await h.load([team('t2'), team('t1')], 'next');
      await deletes.deleteEntity(h);
      await read(h, team('t1', T1));
      expect(h.ids()).toContain('t1');
    },
  );

  it('is refused by a list already in flight at the delete', async () => {
    const h = makeHarness();
    await h.load([team('t1')]);
    const answer = deferred<ReturnType<Harness['page']>>();
    h.service.listEntities.mockReturnValueOnce(answer.promise);
    const reading = h.refetch();
    await h.actions.deleteEntity(TEAM, 't1');
    answer.resolve(h.page([team('t1')]));
    await reading;
    expect(h.ids()).toEqual([]);
  });

  it("isn't put back by a relationship list", async () => {
    const h = makeHarness();
    await h.load([team('t1')]);
    await h.actions.deleteEntity(TEAM, 't1');
    const link = { ...team('t1', T1), byEntityType: USER, byEntityId: 'u1' };
    h.mutualService.listEntitiesByEntity.mockResolvedValueOnce({
      data: { entities: [link] },
    });
    await h.mount(() => h.actions.useMutuals(USER, TEAM, 'u1'));
    expect(h.ids()).toEqual([]);
  });

  it('is left out of search results', async () => {
    const h = makeHarness();
    await h.load([team('t1')]);
    await h.actions.deleteEntity(TEAM, 't1');
    h.service.searchEntities.mockResolvedValueOnce({
      data: { data: [team('t1')] },
    });
    const { result } = renderHook(() => h.actions.useEntities(TEAM));
    act(() =>
      result.current.searchField.onChange({ target: { value: 't1' } } as never),
    );
    await act(() => vi.advanceTimersByTimeAsync(700));
    expect(h.service.searchEntities).toHaveBeenCalledTimes(1);
    expect(result.current.entities ?? []).toEqual([]);
  });

  it('is trusted again after a while', async () => {
    const h = makeHarness();
    await h.load([team('t1')]);
    await h.actions.deleteEntity(TEAM, 't1');
    vi.advanceTimersByTime(30_000);
    await h.load([team('t1')]);
    expect(h.ids()).toEqual(['t1']);
  });

  it("isn't shown by useEntityByUniqueField with inline options, asking once", async () => {
    const h = makeHarness();
    h.service.getEntityByUniqueField.mockResolvedValue({ data: team('t1') });
    const { result, rerender } = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 't1', {}),
    );
    await settle();
    expect(result.current.entity?.entityId).toBe('t1');

    await act(async () => {
      await h.actions.deleteEntity(TEAM, 't1');
    });
    await settle();
    rerender();
    await settle();
    expect(result.current.entity).toBeUndefined();
    expect(h.service.getEntityByUniqueField).toHaveBeenCalledTimes(2);
  });
});
