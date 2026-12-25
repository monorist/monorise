// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// A lookup by unique field stores the entity under its ID and under a
// 'field/value' slot. Edits, adjustments, transactions and deletes update
// the ID slot, so a page that reads by unique field must follow it, not keep
// the copy it looked up.

const TEAM = 'team' as unknown as Entity;
const T0 = '2026-12-23T00:00:00.000Z';
const T1 = '2026-12-23T01:00:00.000Z';

const entityConfig = {
  team: { name: 'team', displayName: 'Team', uniqueFields: ['slug'] },
} as never;

const team = (data: Record<string, unknown>, updatedAt = T0) => ({
  entityType: TEAM,
  entityId: 't1',
  data,
  createdAt: T0,
  updatedAt,
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

const makeHarness = (
  hookOpts?: Parameters<
    ReturnType<typeof initCoreActions>['useEntityByUniqueField']
  >[3],
) => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig(entityConfig);
  const entityService = {
    getEntityByUniqueField: vi.fn(async () => ({
      data: team({ name: 'Kestrels', slug: 'kestrels' }),
    })),
    editEntity: vi.fn(),
    deleteEntity: vi.fn(async () => ({ data: {} })),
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
  const view = renderHook(() =>
    actions.useEntityByUniqueField(TEAM, 'slug', 'kestrels', hookOpts),
  );
  return { actions, entityService, view };
};

describe('useEntityByUniqueField', () => {
  it('shows an edit made after the lookup', async () => {
    const h = makeHarness();
    await settle();
    expect(h.view.result.current.entity?.data).toMatchObject({
      name: 'Kestrels',
    });

    h.entityService.editEntity.mockResolvedValue({
      data: team({ name: 'Falcons', slug: 'kestrels' }, T1),
    });
    await act(async () => {
      await h.actions.editEntity(TEAM, 't1', { name: 'Falcons' } as never);
    });

    expect(h.view.result.current.entity?.data).toMatchObject({
      name: 'Falcons',
    });
  });

  it('shows nothing once the entity no longer holds the value', async () => {
    const h = makeHarness();
    await settle();

    h.entityService.editEntity.mockResolvedValue({
      data: team({ name: 'Kestrels', slug: 'falcons' }, T1),
    });
    await act(async () => {
      await h.actions.editEntity(TEAM, 't1', { slug: 'falcons' } as never);
    });

    expect(h.view.result.current.entity).toBeUndefined();
  });

  // Core deletes the value's row with the entity, so asked again it answers
  // 404. A slot whose entity this client deleted isn't an answer: the hook
  // asks again, and shows nothing.
  it('shows nothing once the entity is deleted, and asks the server again', async () => {
    const h = makeHarness();
    await settle();
    expect(h.view.result.current.entity).toBeDefined();

    h.entityService.getEntityByUniqueField.mockRejectedValue(
      Object.assign(new Error('Not Found'), {
        response: { status: 404, data: { code: 'ENTITY_NOT_FOUND' } },
      }),
    );
    await act(async () => {
      await h.actions.deleteEntity(TEAM, 't1');
    });
    await settle();

    expect(h.view.result.current.entity).toBeUndefined();
    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(2);
  });

  it('reads an edited copy from the cache without looking it up again', async () => {
    const h = makeHarness();
    await settle();
    h.entityService.editEntity.mockResolvedValue({
      data: team({ name: 'Falcons', slug: 'kestrels' }, T1),
    });
    await act(async () => {
      await h.actions.editEntity(TEAM, 't1', { name: 'Falcons' } as never);
    });

    const later = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'kestrels'),
    );
    await settle();

    expect(later.result.current.entity?.data).toMatchObject({
      name: 'Falcons',
    });
    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(1);
  });

  // An ordinary lookup can lag a write; `latest` reads the latest one.
  it('reads the latest write with refetch({ latest: true })', async () => {
    const h = makeHarness();
    await settle();

    await act(async () => {
      await h.view.result.current.refetch({ latest: true });
    });

    const calls = h.entityService.getEntityByUniqueField.mock.calls;
    expect(calls[calls.length - 1][2]).toMatchObject({ latest: true });
  });

  it('reads with latest: true on mount, once, with inline options', async () => {
    const h = makeHarness({ latest: true });
    await settle();
    h.view.rerender();
    await settle();

    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(1);
    expect(
      h.entityService.getEntityByUniqueField.mock.calls[0][2],
    ).toMatchObject({ latest: true });
  });

  // `onClick={refetch}` passes an event: only the flag is read from it.
  it("ignores an event passed to refetch, keeping the hook's latest", async () => {
    const h = makeHarness({ latest: true });
    await settle();

    await act(async () => {
      await (
        h.view.result.current.refetch as unknown as (e: unknown) => unknown
      )({ type: 'click', target: {} });
    });

    const calls = h.entityService.getEntityByUniqueField.mock.calls;
    const last = calls[calls.length - 1][2] as Record<string, unknown>;
    expect(last).toMatchObject({ latest: true, forceFetch: true });
    expect(last).not.toHaveProperty('type');
    expect(last).not.toHaveProperty('target');
  });
});

describe('getEntityByUniqueField', () => {
  it('reads the latest write with latest: true, even with a copy cached', async () => {
    const h = makeHarness();
    await settle();
    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(1);

    await act(async () => {
      await h.actions.getEntityByUniqueField(TEAM, 'slug', 'kestrels', {
        latest: true,
      });
    });

    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(2);
    expect(
      h.entityService.getEntityByUniqueField.mock.calls[1][2],
    ).toMatchObject({ latest: true });
  });
  it('keeps the cached copy when forceFetch: false overrides latest', async () => {
    const h = makeHarness();
    await settle();

    await act(async () => {
      await h.actions.getEntityByUniqueField(TEAM, 'slug', 'kestrels', {
        latest: true,
        forceFetch: false,
      });
    });

    expect(h.entityService.getEntityByUniqueField).toHaveBeenCalledTimes(1);
  });
});
