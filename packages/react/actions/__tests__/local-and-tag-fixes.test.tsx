// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

const TEAM = 'team' as unknown as Entity;
// A type the config doesn't name, so the store has no slice for it.
const GHOST = 'ghost' as unknown as Entity;
const T0 = '2026-12-24T00:00:00.000Z';

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig({
    team: {
      name: 'team',
      displayName: 'Team',
      tags: [{ name: 'open', processor: () => [{ group: 'all' }] }],
    },
  } as never);
  const entityService = {
    editEntity: vi.fn(async (id: string, data: object) => ({
      data: {
        entityType: GHOST,
        entityId: id,
        data,
        createdAt: T0,
        updatedAt: T0,
      },
    })),
    listEntitiesByTag: vi.fn(async () => ({ data: { entities: [] } })),
    getEntityByUniqueField: vi.fn(async () => ({
      data: {
        entityType: GHOST,
        entityId: 'g1',
        data: { slug: 'casper' },
        createdAt: T0,
        updatedAt: T0,
      },
    })),
  };
  const coreService = {
    makeEntityService: vi.fn(() => entityService),
    makeMutualService: vi.fn(),
  };
  const actions = initCoreActions(
    store,
    appActions,
    coreService as unknown as CoreService,
  );
  return { store, actions, entityService };
};

describe('updateLocalEntity', () => {
  // A local update is usually partial, as in { name: 'Alice (edited)' }.
  it('merges into the entity it changes', async () => {
    const h = makeHarness();
    h.store.setState((state) => ({
      entity: {
        ...state.entity,
        [TEAM]: {
          ...state.entity[TEAM],
          dataMap: new Map([
            [
              't1',
              {
                entityType: TEAM,
                entityId: 't1',
                data: { name: 'Kestrels', slug: 'kestrels' },
                createdAt: T0,
                updatedAt: T0,
              } as never,
            ],
          ]),
        },
      },
    }));

    await h.actions.updateLocalEntity(TEAM, 't1', { name: 'Falcons' } as never);

    expect(h.store.getState().entity[TEAM].dataMap.get('t1')?.data).toEqual({
      name: 'Falcons',
      slug: 'kestrels',
    });
  });
});

// Before config(), for a type the config doesn't name, or after an app
// empties state.entity on sign-out, there's no slice for the type yet.
describe('an entity type with no cache slice yet', () => {
  it('takes a local update', async () => {
    const h = makeHarness();

    await h.actions.updateLocalEntity(GHOST, 'g1', { name: 'Ghost' } as never);

    expect(h.store.getState().entity[GHOST]?.dataMap.get('g1')?.data).toEqual({
      name: 'Ghost',
    });
  });

  it('takes an edit', async () => {
    const h = makeHarness();

    const result = await h.actions.editEntity(GHOST, 'g1', {
      name: 'Ghost',
    } as never);

    expect(result).not.toHaveProperty('error');
    expect(h.store.getState().entity[GHOST]?.dataMap.get('g1')?.data).toEqual({
      name: 'Ghost',
    });
  });
});

describe('useTaggedEntities', () => {
  // A list read through another URL can hold other entities, so it isn't
  // the cached list of the same tag and params.
  it('reads again when only customUrl changes', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ customUrl }) =>
        h.actions.useTaggedEntities(TEAM, 'open', {
          params: { group: 'all' },
          customUrl,
        }),
      { initialProps: { customUrl: '/api/open-teams/a' } },
    );
    await settle();
    view.rerender({ customUrl: '/api/open-teams/b' });
    await settle();

    expect(h.entityService.listEntitiesByTag).toHaveBeenCalledTimes(2);
    expect(h.entityService.listEntitiesByTag).toHaveBeenLastCalledWith(
      'open',
      expect.objectContaining({ customUrl: '/api/open-teams/b' }),
    );
  });
});

// Found in review: a customUrl keys its tag list apart, and the local
// helpers built the key without it.
describe('local tagged updates and a customUrl tag list', () => {
  const team = (name: string) => ({
    entityType: TEAM,
    entityId: 't1',
    data: { name },
    createdAt: T0,
    updatedAt: T0,
  });
  const loadCustomList = async (h: ReturnType<typeof makeHarness>) => {
    h.entityService.listEntitiesByTag.mockResolvedValue({
      data: { entities: [team('Kestrels')] },
    } as never);
    renderHook(() =>
      h.actions.useTaggedEntities(TEAM, 'open', {
        params: { group: 'all' },
        customUrl: '/api/open-teams',
      }),
    );
    await settle();
    const keys = Object.keys(h.store.getState().tag);
    expect(keys).toHaveLength(1);
    return () => h.store.getState().tag[keys[0]].dataMap.get('t1');
  };

  it('updates the entity in it', async () => {
    const h = makeHarness();
    const listed = await loadCustomList(h);

    h.actions.updateLocalTaggedEntity(
      TEAM,
      't1',
      'open',
      { name: 'B' } as never,
      {
        group: 'all',
      },
    );

    expect(listed()?.data.name).toBe('B');
  });

  it('removes the entity from it', async () => {
    const h = makeHarness();
    const listed = await loadCustomList(h);

    h.actions.deleteLocalTaggedEntity(TEAM, 't1', 'open', { group: 'all' });

    expect(listed()).toBeUndefined();
  });
});

describe('a unique lookup for a type with no cache slice yet', () => {
  it('shows the entity', async () => {
    const h = makeHarness();

    const view = renderHook(() =>
      h.actions.useEntityByUniqueField(GHOST, 'slug', 'casper'),
    );
    await settle();

    expect(view.result.current.entity?.data).toEqual({ slug: 'casper' });
  });
});
