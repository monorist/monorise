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
import {
  initWebSocketActions,
  initializeWebSocketManager,
} from '../websocket.action';

// A relationship record holds a copy of its entity's data. Core stores the
// version of that copy as `dataUpdatedAt`. A record that has it is a server
// copy of the entity at that version: a newer one replaces the cached entity,
// an older one doesn't. A record without it changes nothing, as before: its
// `updatedAt` can be the time the link was made.

const TEAM = 'team' as unknown as Entity;
const USER = 'user' as unknown as Entity;
const T1 = '2026-12-20T01:00:00.000Z';
const T2 = '2026-12-20T02:00:00.000Z';
const T3 = '2026-12-20T03:00:00.000Z';

const entityConfig = {
  team: { name: 'team', displayName: 'Team' },
  user: {
    name: 'user',
    displayName: 'User',
    mutual: { mutualFields: { teamIds: { entityType: TEAM } } },
  },
} as never;

const team = (name: string, updatedAt: string) => ({
  entityType: TEAM,
  entityId: 't1',
  data: { name },
  createdAt: T1,
  updatedAt,
});

// A record linked at T3, so its own `updatedAt` is later than its data.
const link = (name: string, dataUpdatedAt?: string) =>
  ({
    byEntityType: USER,
    byEntityId: 'u1',
    entityType: TEAM,
    entityId: 't1',
    mutualId: 'm1',
    data: { name },
    mutualData: { role: 'captain' },
    createdAt: T3,
    updatedAt: T3,
    mutualUpdatedAt: T3,
    ...(dataUpdatedAt && { dataUpdatedAt }),
  }) as unknown as Mutual;

const listKey = getMutualStateKey(USER, 'u1', TEAM);

// The shared socket, which tests deliver messages through.
const handlers: ((msg: unknown) => void)[] = [];
class FakeSharedSocket {
  connect() {}
  subscribeMutualType() {
    return 'sub';
  }
  unsubscribeMutualType() {}
  onStateChange() {
    return () => {};
  }
  onMessage(handler: (msg: unknown) => void) {
    handlers.push(handler);
    return () => {
      handlers.splice(handlers.indexOf(handler), 1);
    };
  }
  getState() {
    return 'connected';
  }
}
initializeWebSocketManager(FakeSharedSocket as never, 'wss://ws.example.test');

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig(entityConfig);
  const entityService = {
    getEntity: vi.fn(),
    editEntity: vi.fn(),
  };
  const mutualService = {
    listEntitiesByEntity: vi.fn(),
    getMutual: vi.fn(),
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

  const save = async (name: string, updatedAt: string) => {
    entityService.editEntity.mockResolvedValue({ data: team(name, updatedAt) });
    await actions.editEntity(TEAM, 't1', { name } as never);
  };
  // A forced fetch that reads `copy`.
  const fetchEntity = async (copy: ReturnType<typeof team>) => {
    entityService.getEntity.mockResolvedValue({ data: copy });
    return actions.getEntity(TEAM, 't1', { forceFetch: true });
  };
  const cachedName = () =>
    store.getState().entity[TEAM]?.dataMap.get('t1')?.data.name;
  // The link as useMutual shows it: the list's copy, or the link's own slot
  // when it was read on its own and the list doesn't hold it.
  const listed = () =>
    store.getState().mutual[listKey]?.dataMap.get('t1') ??
    store.getState().mutual[`${listKey}/t1`]?.dataMap.get('t1');
  // Read through useMutuals, refetched once its first read is done.
  const list = async (record: Mutual) => {
    mutualService.listEntitiesByEntity.mockResolvedValue({
      data: { entities: [record] },
    });
    const hook = renderHook(() => actions.useMutuals(USER, TEAM, 'u1'));
    await act(async () => {
      await hook.result.current.refetch?.();
    });
    return hook;
  };
  const getMutual = async (record: Mutual) => {
    mutualService.getMutual.mockResolvedValue({ data: record });
    return actions.getMutual(USER, TEAM, 'u1', 't1', { forceFetch: true });
  };
  // Another client deleted it, as a live event says.
  const deletedElsewhere = () => {
    actions.noteDelete(TEAM, 't1');
    store.setState((state) => ({
      entity: {
        ...state.entity,
        [TEAM]: { ...state.entity[TEAM], dataMap: new Map() },
      },
    }));
  };

  return {
    store,
    actions,
    entityService,
    save,
    fetchEntity,
    cachedName,
    listed,
    list,
    getMutual,
    deletedElsewhere,
  };
};

describe('relationship lists', () => {
  it("take a record's copy as the server's, so an older fetch after it doesn't replace it", async () => {
    const h = makeHarness();
    await h.save('Falcons', T1);

    await h.list(link('Hawks', T3));
    expect(h.cachedName()).toBe('Hawks');
    const { data } = await h.fetchEntity(team('Kestrels', T2));

    expect(data?.data.name).toBe('Hawks');
    expect(h.cachedName()).toBe('Hawks');
  });

  it("don't replace a newer cached copy with a record's older one", async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);

    const hook = await h.list(link('Kestrels', T1));

    expect(h.cachedName()).toBe('Falcons');
    expect(hook.result.current.mutuals[0].data.name).toBe('Falcons');
    expect(h.listed()).toMatchObject({
      data: { name: 'Falcons' },
      dataUpdatedAt: T2,
      // The link's own fields stay, and its updatedAt doesn't go back.
      mutualData: { role: 'captain' },
      updatedAt: T3,
    });
  });

  it("don't take a record without dataUpdatedAt as the server's copy, as before", async () => {
    const h = makeHarness();
    await h.save('Falcons', T1);

    await h.list(link('Hawks'));
    expect(h.cachedName()).toBe('Hawks');
    await h.fetchEntity(team('Kestrels', T2));

    expect(h.cachedName()).toBe('Kestrels');
  });
});

describe("a record's copy of its entity", () => {
  // A copy of the entity created again after a delete has a later
  // createdAt than the one deleted, which a record's copy doesn't say.
  it("keeps the entity's createdAt, so a copy of it created again isn't taken as deleted", async () => {
    const h = makeHarness();
    await h.fetchEntity(team('Falcons', T1));
    await h.list(link('Hawks', T2));

    h.deletedElsewhere();

    expect(
      h.actions.isDeletedCopy(TEAM, { entityId: 't1', createdAt: T3 }),
    ).toBe(false);
    expect(
      h.actions.isDeletedCopy(TEAM, { entityId: 't1', createdAt: T1 }),
    ).toBe(true);
  });

  // The cache then holds the record in the entity's place, with the link's
  // timestamps, which a read of the entity replaces.
  it("isn't a read of the entity, so refetchAfterMs reads it", async () => {
    const h = makeHarness();
    await h.list(link('Hawks', T3));
    h.entityService.getEntity.mockResolvedValue({ data: team('Hawks', T3) });

    renderHook(() =>
      h.actions.useEntity(TEAM, 't1', { refetchAfterMs: 60_000 }),
    );
    await act(async () => {});

    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);
  });
});

describe('getMutual', () => {
  it("doesn't bring back an entity deleted a moment ago", async () => {
    const h = makeHarness();
    await h.fetchEntity(team('Falcons', T1));
    h.deletedElsewhere();

    await h.getMutual(link('Hawks', T2));

    expect(h.store.getState().entity[TEAM]?.dataMap.has('t1')).toBe(false);
    // The link itself is kept.
    expect(h.listed()?.data.name).toBe('Hawks');
  });

  it("takes a record's copy as the server's", async () => {
    const h = makeHarness();
    await h.save('Falcons', T1);

    await h.getMutual(link('Hawks', T3));
    await h.fetchEntity(team('Kestrels', T2));

    expect(h.cachedName()).toBe('Hawks');
  });

  it("doesn't replace a newer cached copy with a record's older one", async () => {
    const h = makeHarness();
    await h.save('Falcons', T2);

    const { data } = await h.getMutual(link('Kestrels', T1));

    expect(data?.data.name).toBe('Falcons');
    expect(h.cachedName()).toBe('Falcons');
  });
});

describe('live relationship updates', () => {
  const setup = async () => {
    const h = makeHarness();
    const socket = initWebSocketActions(h.store, {
      listEntities: vi.fn(),
      listEntitiesByEntity: vi.fn().mockResolvedValue({
        entities: [],
        lastKey: undefined,
      }),
      receiveServerCopy: h.actions.receiveServerCopy,
      receiveLinkedCopy: h.actions.receiveLinkedCopy,
    } as never);
    const hook = renderHook(() => socket.useMutualSocket(USER, 'u1', TEAM));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await h.fetchEntity(team('Falcons', T2));
    const deliver = (record: Mutual) =>
      act(async () => {
        for (const handler of [...handlers]) {
          handler({
            type: 'mutual.updated',
            id: `${Math.random()}`,
            payload: {
              byEntityType: USER,
              byEntityId: 'u1',
              mutualEntityType: TEAM,
              entityId: 't1',
              data: record,
            },
          });
        }
      });
    return { ...h, hook, deliver };
  };

  it('replace the cached entity with a newer copy', async () => {
    const h = await setup();

    await h.deliver(link('Hawks', T3));
    expect(h.cachedName()).toBe('Hawks');
    await h.fetchEntity(team('Kestrels', T2));

    expect(h.cachedName()).toBe('Hawks');
    h.hook.unmount();
  });

  it("don't replace it with an older copy, in the list either", async () => {
    const h = await setup();

    await h.deliver(link('Kestrels', T1));

    expect(h.cachedName()).toBe('Falcons');
    expect(h.listed()?.data.name).toBe('Falcons');
    h.hook.unmount();
  });

  it('change nothing else without dataUpdatedAt, as before', async () => {
    const h = await setup();

    await h.deliver(link('Hawks'));

    expect(h.cachedName()).toBe('Falcons');
    expect(h.listed()?.data.name).toBe('Hawks');
    h.hook.unmount();
  });
});
