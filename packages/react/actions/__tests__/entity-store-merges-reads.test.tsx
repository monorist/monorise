// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// The entity slice is a cache every read writes into. A read must merge what
// it fetched into the cache as it is when the answer arrives: not replace it,
// and not rebuild it from a copy taken before the request, or entities added
// meanwhile vanish.

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T0 = '2026-12-23T00:00:00.000Z';

const entityConfig = {
  team: { name: 'team', displayName: 'Team', uniqueFields: ['slug'] },
  user: {
    name: 'user',
    displayName: 'User',
    mutual: { mutualFields: { teamIds: { entityType: TEAM } } },
  },
} as never;

const team = (entityId: string, slug = entityId) => ({
  entityType: TEAM,
  entityId,
  data: { name: entityId, slug },
  createdAt: T0,
  updatedAt: T0,
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

// A promise the test resolves itself, to land other writes first.
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig(entityConfig);
  const entityService = {
    getEntity: vi.fn(async (id: string) => ({ data: team(id) })),
    getEntityByUniqueField: vi.fn(async (_field: string, value: string) => ({
      data: team('t-unique', value),
    })),
    listEntities: vi.fn(),
  };
  const mutualService = { getMutual: vi.fn() };
  const coreService = {
    makeEntityService: vi.fn(() => entityService),
    makeMutualService: vi.fn(() => mutualService),
  };
  const actions = initCoreActions(
    store,
    appActions,
    coreService as unknown as CoreService,
  );
  const cachedIds = () => [...store.getState().entity[TEAM].dataMap.keys()];
  return { store, actions, entityService, mutualService, cachedIds };
};

describe('reads merge into the entity cache', () => {
  it('a listing keeps an entity fetched while it was in flight', async () => {
    const h = makeHarness();
    // Only the first listing is slow, so it lands last.
    const answer = deferred<{ data: { data: unknown[] } }>();
    h.entityService.listEntities
      .mockReturnValueOnce(answer.promise)
      .mockResolvedValue({ data: { data: [team('t1')] } });

    renderHook(() => h.actions.useEntities(TEAM));
    await settle();
    await act(async () => {
      await h.actions.getEntity(TEAM, 't-meanwhile');
    });
    await act(async () => {
      answer.resolve({ data: { data: [team('t1')] } });
    });
    await settle();

    expect(h.cachedIds()).toEqual(
      expect.arrayContaining(['t1', 't-meanwhile']),
    );
  });

  it('a listing in a range keeps the rest of the cache, and the hook shows only the range', async () => {
    const h = makeHarness();
    await h.actions.getEntity(TEAM, 't9');
    h.entityService.listEntities.mockResolvedValue({
      data: { data: [team('t2'), team('t3')] },
    });

    const view = renderHook(() =>
      h.actions.useEntities(TEAM, { skRange: { start: 't1', end: 't5' } }),
    );
    await settle();

    expect(h.cachedIds()).toEqual(expect.arrayContaining(['t2', 't3', 't9']));
    expect(view.result.current.entities?.map((e) => e.entityId).sort()).toEqual(
      ['t2', 't3'],
    );
  });

  it('getMutual keeps an entity fetched while it was in flight', async () => {
    const h = makeHarness();
    const answer = deferred<{ data: unknown }>();
    h.mutualService.getMutual.mockReturnValue(answer.promise);

    const reading = h.actions.getMutual(USER, TEAM, 'u1', 't1');
    await h.actions.getEntity(TEAM, 't-meanwhile');
    answer.resolve({
      data: {
        ...team('t1'),
        byEntityType: USER,
        byEntityId: 'u1',
        mutualId: 'm1',
        mutualData: {},
        mutualUpdatedAt: T0,
      },
    });
    await reading;

    expect(h.cachedIds()).toEqual(
      expect.arrayContaining(['t1', 't-meanwhile']),
    );
  });

  // A lookup by unique field also stores the entity under 'field/value'.
  it('useEntities lists each entity once after a unique lookup', async () => {
    const h = makeHarness();
    h.entityService.listEntities.mockResolvedValue({
      data: { data: [team('t-unique', 'kestrels')] },
    });
    renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'kestrels'),
    );
    await settle();

    const view = renderHook(() => h.actions.useEntities(TEAM));
    await settle();

    expect(view.result.current.entities?.map((e) => e.entityId)).toEqual([
      't-unique',
    ]);
  });

  // A range read in full (no lastKey) holds everything in it, so a cached
  // entity in the range that it didn't return was deleted elsewhere.
  it('a range read in full drops what it no longer returns in the range', async () => {
    const h = makeHarness();
    await h.actions.getEntity(TEAM, 't4');
    await h.actions.getEntity(TEAM, 't9');
    h.entityService.listEntities.mockResolvedValue({
      data: { data: [team('t2')] },
    });

    renderHook(() =>
      h.actions.useEntities(TEAM, { skRange: { start: 't1', end: 't5' } }),
    );
    await settle();

    expect(h.cachedIds().sort()).toEqual(['t2', 't9']);
  });
});
