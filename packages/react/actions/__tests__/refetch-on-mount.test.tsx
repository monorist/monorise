// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import type { Mutual } from '../../types/mutual.type';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// `forceFetch: true` on a hook reads again each time a component mounts, and
// shows what was read before until the answer comes: stale-while-revalidate.
// It reads once per mount, also when the options are written inline, as most
// components write them.

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T1 = '2026-12-20T01:00:00.000Z';
const T2 = '2026-12-20T02:00:00.000Z';

const entityConfig = {
  team: {
    name: 'team',
    displayName: 'Team',
    tags: [{ name: 'open', processor: () => [{ group: 'all' }] }],
  },
  user: {
    name: 'user',
    displayName: 'User',
    mutual: { mutualFields: { teamIds: { entityType: TEAM } } },
  },
} as never;

const team = (name: string, updatedAt = T1, entityId = 't1') => ({
  entityType: TEAM,
  entityId,
  data: { name },
  createdAt: T1,
  updatedAt,
});

const link = (name: string) =>
  ({
    byEntityType: USER,
    byEntityId: 'u1',
    entityType: TEAM,
    entityId: 't1',
    mutualId: 'm1',
    data: { name },
    mutualData: {},
    createdAt: T1,
    updatedAt: T1,
    mutualUpdatedAt: T1,
  }) as unknown as Mutual;

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig(entityConfig);
  // Every answer is a new object, as from the network.
  const entityService = {
    getEntity: vi.fn(async (id: string) => ({
      data: team('Falcons', T1, id),
    })),
    listEntitiesByTag: vi.fn(async () => ({
      data: { entities: [team('Falcons')] },
    })),
  };
  const mutualService = {
    listEntitiesByEntity: vi.fn(async () => ({
      data: { entities: [link('Falcons')] },
    })),
  };
  const coreService = {
    makeEntityService: vi.fn(() => entityService),
    makeMutualService: vi.fn(() => mutualService),
  };
  const actions = initCoreActions(
    store,
    appActions,
    coreService as unknown as CoreService,
  );
  return { store, actions, entityService, mutualService };
};

describe('useEntity with forceFetch', () => {
  it('reads once per mount with inline options', async () => {
    const h = makeHarness();
    const view = renderHook(() =>
      h.actions.useEntity(TEAM, 't1', { forceFetch: true }),
    );
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);
    expect(view.result.current.entity?.data.name).toBe('Falcons');

    // Opening the screen again reads again, showing the last copy meanwhile.
    view.unmount();
    let answer!: (value: unknown) => void;
    h.entityService.getEntity.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }) as never,
    );
    const again = renderHook(() =>
      h.actions.useEntity(TEAM, 't1', { forceFetch: true }),
    );
    expect(again.result.current.entity?.data.name).toBe('Falcons');
    await act(async () => {
      answer({ data: team('Hawks', T2) });
    });
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
    expect(again.result.current.entity?.data.name).toBe('Hawks');
  });

  it('reads again when the ID changes', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ id }) => h.actions.useEntity(TEAM, id, { forceFetch: true }),
      { initialProps: { id: 't1' } },
    );
    await settle();
    view.rerender({ id: 't2' });
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
  });
});

describe('useMutuals with forceFetch', () => {
  it('reads once per mount with inline options', async () => {
    const h = makeHarness();
    const view = renderHook(() =>
      h.actions.useMutuals(USER, TEAM, 'u1', { forceFetch: true }),
    );
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(1);
    expect(view.result.current.mutuals).toHaveLength(1);

    view.unmount();
    renderHook(() =>
      h.actions.useMutuals(USER, TEAM, 'u1', { forceFetch: true }),
    );
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(2);
  });
});

describe('useTaggedEntities with forceFetch', () => {
  it('reads once per mount, showing the list read before meanwhile', async () => {
    const h = makeHarness();
    const options = () => ({ params: { group: 'all' }, forceFetch: true });
    const view = renderHook(() =>
      h.actions.useTaggedEntities(TEAM, 'open', options()),
    );
    await settle();
    expect(h.entityService.listEntitiesByTag).toHaveBeenCalledTimes(1);

    view.unmount();
    let answer!: (value: unknown) => void;
    h.entityService.listEntitiesByTag.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }) as never,
    );
    const again = renderHook(() =>
      h.actions.useTaggedEntities(TEAM, 'open', options()),
    );
    expect(again.result.current.entities.map((e) => e.data.name)).toEqual([
      'Falcons',
    ]);
    // It left the group: the read replaces the list.
    await act(async () => {
      answer({ data: { entities: [] } });
    });
    await settle();
    expect(h.entityService.listEntitiesByTag).toHaveBeenCalledTimes(2);
    expect(again.result.current.entities).toEqual([]);
  });
});
