// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getMutualStateKey } from '../../lib/utils';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import type { Mutual } from '../../types/mutual.type';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// A loaded mutual list holds its own copy of each member entity's data.
// getEntity and upsertEntity must update those copies, as editEntity and
// adjustEntity already do, or the list keeps showing old values until its
// next refetch.

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T0 = '2026-12-19T00:00:00.000Z';
const T1 = '2026-12-19T01:00:00.000Z';
const T2 = '2026-12-19T02:00:00.000Z';

const entityConfig = {
  user: {
    name: 'user',
    displayName: 'User',
    uniqueFields: ['handle'],
    mutual: { mutualFields: { teamIds: { entityType: TEAM } } },
  },
  team: {
    name: 'team',
    displayName: 'Team',
    uniqueFields: ['slug'],
    mutual: { mutualFields: { userIds: { entityType: USER } } },
  },
} as never;

const teamRecord = (data: Record<string, unknown>, updatedAt: string) => ({
  entityType: TEAM,
  entityId: 't1',
  data,
  createdAt: T0,
  updatedAt,
});

const listKey = getMutualStateKey(USER, 'u1', TEAM);

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig(entityConfig);
  const entityService = {
    getEntity: vi.fn(),
    getEntityByUniqueField: vi.fn(),
    upsertEntity: vi.fn(),
    editEntity: vi.fn(),
    adjustEntity: vi.fn(),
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

  // u1's loaded team list holds a copy of t1 with its old name.
  const member = {
    byEntityType: USER,
    byEntityId: 'u1',
    entityType: TEAM,
    entityId: 't1',
    mutualId: 'm1',
    data: { name: 'Kestrels', slug: 'kestrels' },
    mutualData: {},
    createdAt: T0,
    updatedAt: T0,
    mutualUpdatedAt: T0,
  } as unknown as Mutual;
  store.setState((state) => ({
    mutual: {
      ...state.mutual,
      [listKey]: {
        dataMap: new Map([['t1', member]]),
        isFirstFetched: true,
      },
    },
  }));

  const listCopy = () =>
    store.getState().mutual[listKey].dataMap.get('t1')?.data;
  const cached = () => store.getState().entity[TEAM].dataMap.get('t1');

  return { store, actions, entityService, listCopy, cached };
};

describe('entity fetches and mutual list copies', () => {
  // A 409 on an adjust means its condition failed, usually because another
  // write just changed the entity. An eventually consistent re-read can
  // still return the copy from before that write.
  it('re-reads the latest write after an adjust is refused with a 409', async () => {
    const h = makeHarness();
    h.entityService.adjustEntity.mockRejectedValue(
      Object.assign(new Error('Conflict'), {
        response: { status: 409, data: { code: 'CONDITIONAL_CHECK_FAILED' } },
      }),
    );
    h.entityService.getEntity.mockResolvedValue({
      data: teamRecord({ name: 'Falcons', slug: 'kestrels' }, T1),
    });

    await h.actions.adjustEntity(TEAM, 't1', { score: -1 } as never, {
      onError: () => {},
    });

    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);
    expect(h.entityService.getEntity.mock.calls[0][1]).toMatchObject({
      latest: true,
    });
  });

  it('getEntity updates the copy in a loaded mutual list', async () => {
    const h = makeHarness();
    const renamed = { name: 'Falcons', slug: 'kestrels' };
    h.entityService.getEntity.mockResolvedValue({
      data: teamRecord(renamed, T1),
    });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.cached()?.data).toEqual(renamed);
    expect(h.listCopy()).toEqual(renamed);
  });

  it('getEntity replaces a local copy, whatever its timestamp', async () => {
    const h = makeHarness();
    // updateLocalEntity stamps the client's clock on partial data.
    await h.actions.updateLocalEntity(TEAM, 't1', { name: 'Draft' } as never);
    const server = teamRecord({ name: 'Kestrels', slug: 'kestrels' }, T0);
    h.entityService.getEntity.mockResolvedValue({ data: server });

    const { data } = await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
    });

    expect(data).toEqual(server);
    expect(h.cached()).toEqual(server);
    expect(h.listCopy()).toEqual(server.data);
  });

  it('getEntity replaces a cached mutual record with the entity', async () => {
    const h = makeHarness();
    // A mutual-list fetch caches mutual records in the entity map. Their
    // timestamps are the mutual's, usually later than the entity's.
    h.store.setState((state) => ({
      entity: {
        ...state.entity,
        [TEAM]: {
          ...state.entity[TEAM],
          dataMap: new Map([
            [
              't1',
              {
                ...teamRecord({ name: 'Kestrels', slug: 'kestrels' }, T2),
                mutualId: 'm1',
              },
            ],
          ]),
        },
      },
    }));
    const server = teamRecord({ name: 'Falcons', slug: 'kestrels' }, T1);
    h.entityService.getEntity.mockResolvedValue({ data: server });

    const { data } = await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
    });

    expect(data).toEqual(server);
    expect(h.cached()).toEqual(server);
  });

  it('a fetch fills a list copy whatever its timestamp', async () => {
    const h = makeHarness();
    // A copy built on the client, or flipped from the other side of a link,
    // can hold no data under the mutual's later time.
    h.store.setState((state) => {
      const list = state.mutual[listKey];
      const copy = list.dataMap.get('t1');
      return {
        mutual: {
          ...state.mutual,
          [listKey]: {
            ...list,
            dataMap: new Map([
              ['t1', { ...copy, data: {}, updatedAt: T2 } as Mutual],
            ]),
          },
        },
      };
    });
    const server = teamRecord({ name: 'Kestrels', slug: 'kestrels' }, T1);
    h.entityService.getEntity.mockResolvedValue({ data: server });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.listCopy()).toEqual(server.data);
  });

  it('a repeat fetch leaves an up-to-date list as it is', async () => {
    const h = makeHarness();
    h.entityService.getEntity.mockImplementation(async () => ({
      data: teamRecord({ name: 'Falcons', slug: 'kestrels' }, T1),
    }));
    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });
    const list = h.store.getState().mutual[listKey];

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    // Same objects, so useMutuals consumers don't re-render.
    expect(h.store.getState().mutual[listKey]).toBe(list);
    expect(h.store.getState().mutual[listKey].dataMap).toBe(list.dataMap);
  });

  it('a write and then a stale fetch leave the lists as the write did', async () => {
    const h = makeHarness();
    const edited = teamRecord({ name: 'Falcons', slug: 'kestrels' }, T2);
    h.entityService.editEntity.mockResolvedValue({ data: edited });
    await h.actions.editEntity(TEAM, 't1', { name: 'Falcons' } as never);
    // A refetch right after the save reads a lagging replica.
    h.entityService.getEntity.mockResolvedValue({
      data: teamRecord({ name: 'Kestrels', slug: 'kestrels' }, T1),
    });

    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.listCopy()).toEqual(edited.data);
  });

  it('a fetch that raced a write leaves the lists as the write did', async () => {
    const h = makeHarness();
    let respond!: (value: unknown) => void;
    h.entityService.getEntity.mockReturnValue(
      new Promise((resolve) => {
        respond = resolve;
      }),
    );
    const fetching = h.actions.getEntity(TEAM, 't1', { forceFetch: true });
    const edited = teamRecord({ name: 'Falcons', slug: 'kestrels' }, T2);
    h.entityService.editEntity.mockResolvedValue({ data: edited });
    await h.actions.editEntity(TEAM, 't1', { name: 'Falcons' } as never);

    // The fetch read t1 before the edit and resolves after it.
    respond({ data: teamRecord({ name: 'Kestrels', slug: 'kestrels' }, T1) });
    await fetching;

    expect(h.listCopy()).toEqual(edited.data);
  });

  it('a fetch from a custom URL leaves the lists alone', async () => {
    const h = makeHarness();
    // A custom endpoint can return any shape.
    h.entityService.getEntity.mockResolvedValue({
      data: { entityType: TEAM, entityId: 't1', name: 'Falcons' },
    });

    await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
      customUrl: '/public/team/t1',
    });

    expect(h.listCopy()).toEqual({ name: 'Kestrels', slug: 'kestrels' });
  });

  it('getEntity returns a null response without an error', async () => {
    const h = makeHarness();
    h.entityService.getEntity.mockResolvedValue({ data: null });

    const result = await h.actions.getEntity(TEAM, 't1', {
      forceFetch: true,
      customUrl: '/custom/team/t1',
    });

    expect(result).toEqual({ data: null });
    expect(h.listCopy()).toEqual({ name: 'Kestrels', slug: 'kestrels' });
  });

  it('a write response without data leaves the lists alone', async () => {
    const h = makeHarness();
    // A custom endpoint can answer without a `data` object.
    h.entityService.editEntity.mockResolvedValue({
      data: { entityType: TEAM, entityId: 't1', name: 'Falcons' },
    });

    await h.actions.editEntity(TEAM, 't1', { name: 'Falcons' } as never, {
      customUrl: '/custom/team/t1',
    });

    expect(h.listCopy()).toEqual({ name: 'Kestrels', slug: 'kestrels' });
  });

  it("an upsert to a custom URL doesn't touch lists or count as the server's copy", async () => {
    const h = makeHarness();
    // A custom endpoint's answer: partial data, stamped by its own clock.
    h.entityService.upsertEntity.mockResolvedValue({
      data: teamRecord({ name: 'Falcons' }, T2),
    });
    await h.actions.upsertEntity(TEAM, 't1', { name: 'Falcons' } as never, {
      customUrl: '/custom/team',
    });
    expect(h.listCopy()).toEqual({ name: 'Kestrels', slug: 'kestrels' });

    // A later fetch from the entity API isn't taken as stale.
    const server = teamRecord({ name: 'Falcons', slug: 'kestrels' }, T1);
    h.entityService.getEntity.mockResolvedValue({ data: server });
    await h.actions.getEntity(TEAM, 't1', { forceFetch: true });

    expect(h.listCopy()).toEqual(server.data);
  });

  it('a unique-field lookup leaves the lists alone', async () => {
    const h = makeHarness();
    // Unique rows are replicas, updated after the entity, so they can lag.
    h.entityService.getEntityByUniqueField.mockResolvedValue({
      data: teamRecord({ name: 'Falcons', slug: 'kestrels' }, T1),
    });

    const hook = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'kestrels'),
    );
    await act(async () => {
      await hook.result.current.refetch();
    });

    expect(h.listCopy()).toEqual({ name: 'Kestrels', slug: 'kestrels' });
  });

  it('upsertEntity updates the copy in a loaded mutual list', async () => {
    const h = makeHarness();
    const renamed = { name: 'Falcons', slug: 'kestrels' };
    h.entityService.upsertEntity.mockResolvedValue({
      data: teamRecord(renamed, T1),
    });

    await h.actions.upsertEntity(TEAM, 't1', renamed as never);

    expect(h.listCopy()).toEqual(renamed);
  });
});
