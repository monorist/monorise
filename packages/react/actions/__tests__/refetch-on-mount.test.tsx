// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { useMemo } from 'react';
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
    getEntity: vi.fn(async (id: string, _opts?: object) => ({
      data: team('Falcons', T1, id),
    })),
    getEntityByUniqueField: vi.fn(
      async (_field: string, _value: string, _opts?: object) => ({
        data: team('Falcons'),
      }),
    ),
    listEntities: vi.fn(async (_payload: object, _opts?: object) => ({
      data: { data: [team('Falcons')] },
    })),
    listEntitiesByTag: vi.fn(async () => ({
      data: { entities: [team('Falcons')] },
    })),
  };
  const mutualService = {
    listEntitiesByEntity: vi.fn(async (_id: string, _opts?: object) => ({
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

  it('reads again when the ID goes away and comes back', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ id }: { id?: string }) =>
        h.actions.useEntity(TEAM, id, { forceFetch: true }),
      { initialProps: { id: 't1' } as { id?: string } },
    );
    await settle();
    view.rerender({ id: undefined });
    await settle();
    view.rerender({ id: 't1' });
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
  });

  it('reads again when customUrl changes, and not for the same options', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ customUrl }) =>
        h.actions.useEntity(TEAM, 't1', { forceFetch: true, customUrl }),
      { initialProps: { customUrl: '/teams/t1/a' } },
    );
    await settle();
    view.rerender({ customUrl: '/teams/t1/a' });
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);

    view.rerender({ customUrl: '/teams/t1/b' });
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
    expect(h.entityService.getEntity).toHaveBeenLastCalledWith(
      't1',
      expect.objectContaining({ customUrl: '/teams/t1/b', forceFetch: true }),
    );
  });

  it('reads again when memoised options change customUrl', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ customUrl }) => {
        const opts = useMemo(
          () => ({ forceFetch: true, customUrl }),
          [customUrl],
        );
        return h.actions.useEntity(TEAM, 't1', opts);
      },
      { initialProps: { customUrl: '/teams/t1/a' } },
    );
    await settle();
    view.rerender({ customUrl: '/teams/t1/b' });
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
    expect(h.entityService.getEntity).toHaveBeenLastCalledWith(
      't1',
      expect.objectContaining({ customUrl: '/teams/t1/b', forceFetch: true }),
    );
  });
});

describe('useEntityByUniqueField with forceFetch', () => {
  it('reads once per mount with inline options, and again when customUrl changes', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ customUrl }) =>
        h.actions.useEntityByUniqueField(TEAM, 'name', 'Falcons', {
          forceFetch: true,
          customUrl,
        }),
      { initialProps: { customUrl: '/teams/by-name/a' } },
    );
    await settle();
    view.rerender({ customUrl: '/teams/by-name/a' });
    await settle();
    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(1);
    expect(view.result.current.entity?.data.name).toBe('Falcons');

    view.rerender({ customUrl: '/teams/by-name/b' });
    await settle();
    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(2);
    expect(h.entityService.getEntityByUniqueField).toHaveBeenLastCalledWith(
      'name',
      'Falcons',
      expect.objectContaining({
        customUrl: '/teams/by-name/b',
        forceFetch: true,
      }),
    );
  });

  it('reads again when the value goes away and comes back', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ value }: { value?: string }) =>
        h.actions.useEntityByUniqueField(TEAM, 'name', value, {
          forceFetch: true,
        }),
      { initialProps: { value: 'Falcons' } as { value?: string } },
    );
    await settle();
    view.rerender({ value: undefined });
    await settle();
    view.rerender({ value: 'Falcons' });
    await settle();
    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(2);
  });
});

describe('useEntities with forceFetch', () => {
  it('reads once per mount with inline options, and again when customUrl changes', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ customUrl }) =>
        h.actions.useEntities(
          TEAM,
          { limit: 20 },
          { forceFetch: true, customUrl },
        ),
      { initialProps: { customUrl: '/teams/a' } },
    );
    await settle();
    view.rerender({ customUrl: '/teams/a' });
    await settle();
    expect(h.entityService.listEntities).toHaveBeenCalledTimes(1);
    expect(view.result.current.entities).toHaveLength(1);

    view.rerender({ customUrl: '/teams/b' });
    await settle();
    expect(h.entityService.listEntities).toHaveBeenCalledTimes(2);
    expect(h.entityService.listEntities).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ customUrl: '/teams/b', forceFetch: true }),
    );
  });

  it('reads again when the limit changes', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ limit }) =>
        h.actions.useEntities(TEAM, { limit }, { forceFetch: true }),
      { initialProps: { limit: 20 } },
    );
    await settle();
    view.rerender({ limit: 50 });
    await settle();
    expect(h.entityService.listEntities).toHaveBeenCalledTimes(2);
    expect(h.entityService.listEntities).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 50 }),
      expect.objectContaining({ forceFetch: true }),
    );
  });

  it("refetch reads again with the hook's limit", async () => {
    const h = makeHarness();
    const view = renderHook(() =>
      h.actions.useEntities(TEAM, { limit: 20 }, { forceFetch: true }),
    );
    await settle();
    await act(async () => {
      await view.result.current.refetch();
    });
    expect(h.entityService.listEntities).toHaveBeenCalledTimes(2);
    expect(h.entityService.listEntities).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 20 }),
      expect.objectContaining({ forceFetch: true }),
    );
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

  it('reads again when the ID goes away and comes back', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ id }: { id?: string }) =>
        h.actions.useMutuals(USER, TEAM, id, { forceFetch: true }),
      { initialProps: { id: 'u1' } as { id?: string } },
    );
    await settle();
    view.rerender({ id: undefined });
    await settle();
    view.rerender({ id: 'u1' });
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(2);
  });

  it('takes BigInt params, and reads again when they change', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ min }) =>
        h.actions.useMutuals(USER, TEAM, 'u1', {
          forceFetch: true,
          params: { min },
        }),
      { initialProps: { min: BigInt(1) } },
    );
    await settle();
    view.rerender({ min: BigInt(1) });
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(1);

    view.rerender({ min: BigInt(2) });
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(2);
  });

  it('reads once for the same params, whatever their order', async () => {
    const h = makeHarness();
    const view = renderHook(
      ({ params }) =>
        h.actions.useMutuals(USER, TEAM, 'u1', { forceFetch: true, params }),
      { initialProps: { params: { status: 'open', region: 'eu' } } },
    );
    await settle();
    view.rerender({ params: { status: 'open', region: 'eu' } });
    await settle();
    view.rerender({ params: { region: 'eu', status: 'open' } });
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(1);
  });

  it('reads again when params, limit or customUrl change', async () => {
    const h = makeHarness();
    const view = renderHook(
      (opts: { params: object; limit: number; customUrl?: string }) =>
        h.actions.useMutuals(USER, TEAM, 'u1', { forceFetch: true, ...opts }),
      { initialProps: { params: { status: 'open' }, limit: 20 } },
    );
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(1);

    view.rerender({ params: { status: 'closed' }, limit: 20 });
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(2);
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenLastCalledWith(
      'u1',
      expect.objectContaining({
        params: { status: 'closed' },
        forceFetch: true,
      }),
      undefined,
    );

    view.rerender({ params: { status: 'closed' }, limit: 50 });
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(3);

    view.rerender({
      params: { status: 'closed' },
      limit: 50,
      customUrl: '/users/u1/teams',
    });
    await settle();
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenCalledTimes(4);
    expect(h.mutualService.listEntitiesByEntity).toHaveBeenLastCalledWith(
      'u1',
      expect.objectContaining({
        customUrl: '/users/u1/teams',
        limit: 50,
        forceFetch: true,
      }),
      undefined,
    );
  });
});

describe('forceFetch under StrictMode', () => {
  // StrictMode runs each effect twice on mount; that is still one mount.
  it('useEntity reads once when a mount runs its effects twice', async () => {
    const h = makeHarness();
    const first = renderHook(() =>
      h.actions.useEntity(TEAM, 't1', { forceFetch: true }),
    );
    await settle();
    first.unmount();

    renderHook(() => h.actions.useEntity(TEAM, 't1', { forceFetch: true }), {
      reactStrictMode: true,
    });
    await settle();
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
  });

  it('useMutuals reads once when a mount runs its effects twice', async () => {
    const h = makeHarness();
    const first = renderHook(() =>
      h.actions.useMutuals(USER, TEAM, 'u1', { forceFetch: true }),
    );
    await settle();
    first.unmount();

    renderHook(
      () => h.actions.useMutuals(USER, TEAM, 'u1', { forceFetch: true }),
      { reactStrictMode: true },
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
