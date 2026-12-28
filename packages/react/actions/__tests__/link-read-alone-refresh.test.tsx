// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, render, renderHook } from '@testing-library/react';
import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { produce } from 'immer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initAxiosInterceptor, injectAxiosInterceptor } from '../../lib/api';
import { createServerReader } from '../../server';
import initCoreService from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';
import {
  initWebSocketActions,
  initializeWebSocketManager,
} from '../websocket.action';

// useMutual reads one link from the slot useMutuals fills page by page, and a
// read of page one replaces that slot. A link read on its own that isn't on
// page one was dropped by every refresh: useMutual showed nothing for a
// moment, then read it again. It now stays, unless the server shows it has
// gone.

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T1 = '2026-12-20T01:00:00.000Z';
const LIST_URL = '/api/core/mutual/user/u1/team';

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

const teamId = (n: number) => `t${String(n).padStart(2, '0')}`;
const teamIds = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => teamId(from + i));

const link = (entityId: string) => ({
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
});

const answer = (
  config: InternalAxiosRequestConfig,
  data: unknown,
  status = 200,
): AxiosResponse => ({
  config,
  data,
  headers: {},
  status,
  statusText: status === 200 ? 'OK' : 'NOT_FOUND',
});

// A server whose list for user u1 holds `server.ids`, in that order, read in
// pages of `limit` with the last ID as the cursor. A read of a link it
// doesn't hold answers 404, as Core does, and a delete of a link or a team
// takes it out of the list.
const makeHarness = (ids: string[]) => {
  const server = {
    ids: [...ids],
    holdList: undefined as Promise<void> | undefined,
  };
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  const axios = initAxiosInterceptor(store, appActions);
  const adapter = vi.fn(
    async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
      const url = config.url ?? '';
      if (url.startsWith(`${LIST_URL}/`)) {
        const id = url.slice(LIST_URL.length + 1);
        if (config.method === 'delete') {
          server.ids = server.ids.filter((held) => held !== id);
          return answer(config, link(id));
        }
        if (!server.ids.includes(id)) {
          const response = answer(config, { code: 'MUTUAL_NOT_FOUND' }, 404);
          throw new AxiosError(
            'Not found',
            'ERR_BAD_REQUEST',
            config,
            undefined,
            response,
          );
        }
        return answer(config, link(id));
      }
      if (url.startsWith('/api/core/entity/team/')) {
        const id = url.slice('/api/core/entity/team/'.length);
        server.ids = server.ids.filter((held) => held !== id);
        return answer(config, {});
      }
      await server.holdList;
      const { limit, lastKey } = config.params ?? {};
      const start = lastKey ? server.ids.indexOf(lastKey) + 1 : 0;
      const end = limit ? start + Number(limit) : server.ids.length;
      const page = server.ids.slice(start, end);
      return answer(config, {
        entities: page.map(link),
        ...(end < server.ids.length && { lastKey: page[page.length - 1] }),
      });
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

  const listReads = () =>
    adapter.mock.calls.filter(([config]) => config.url === LIST_URL).length;
  const linkReads = (id: string) =>
    adapter.mock.calls.filter(
      ([config]) =>
        config.url === `${LIST_URL}/${id}` && config.method === 'get',
    ).length;

  const useList = () =>
    renderHook(() => actions.useMutuals(USER, TEAM, 'u1', { limit: 20 }));
  const listIds = (list: ReturnType<typeof useList>) =>
    list.result.current.mutuals.map((m) => m.entityId).sort();

  // What useMutual shows on each render.
  const useOne = (id: string) => {
    const shown: (string | undefined)[] = [];
    const hook = renderHook(() => {
      const result = actions.useMutual(USER, TEAM, 'u1', id);
      shown.push(result.mutual?.entityId);
      return result;
    });
    return { hook, shown };
  };

  return {
    store,
    actions,
    server,
    adapter,
    listReads,
    linkReads,
    useList,
    listIds,
    useOne,
  };
};

// Past the moment a finished request still counts as loading, in which a
// read of the same thing returns what's cached rather than ask again.
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(600);
  });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a link read on its own, when its list refreshes', () => {
  it('stays shown through a refresh of page one, with no second read', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    expect(list.result.current.lastKey).toBe('t20');
    const one = h.useOne('t30');
    await settle();
    expect(one.hook.result.current.mutual?.entityId).toBe('t30');
    expect(h.linkReads('t30')).toBe(1);
    one.shown.length = 0;

    await act(async () => {
      await list.result.current.refetch?.();
    });
    await settle();

    expect(h.listReads()).toBe(2);
    expect(one.shown).not.toContain(undefined);
    expect(h.linkReads('t30')).toBe(1);
    expect(h.listIds(list)).toEqual([...teamIds(1, 20), 't30']);
  });

  it('stays when page one lands after it', async () => {
    const h = makeHarness(teamIds(1, 40));
    let release!: () => void;
    h.server.holdList = new Promise((resolve) => {
      release = resolve;
    });
    const list = h.useList();
    const one = h.useOne('t30');
    await settle();
    expect(one.hook.result.current.mutual?.entityId).toBe('t30');

    release();
    await settle();

    expect(list.result.current.isFirstFetched).toBe(true);
    // Never empty again once shown.
    expect(one.shown.slice(one.shown.indexOf('t30'))).not.toContain(undefined);
    expect(h.linkReads('t30')).toBe(1);
    expect(h.listIds(list)).toEqual([...teamIds(1, 20), 't30']);
  });

  it('stays when read with getMutual, through every refresh', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    await act(async () => {
      await h.actions.getMutual(USER, TEAM, 'u1', 't30');
    });

    for (let i = 0; i < 2; i += 1) {
      await act(async () => {
        await h.actions.refetchMutuals(USER, TEAM, 'u1');
      });
    }

    expect(h.listIds(list)).toEqual([...teamIds(1, 20), 't30']);
  });

  it('stays when a page read it on the server', async () => {
    const h = makeHarness(teamIds(1, 40));
    const reader = createServerReader({
      proxy: {
        basePath: '/api/core',
        handle: async (request: Request) =>
          new URL(request.url).pathname === `${LIST_URL}/t30`
            ? Response.json(link('t30'))
            : Response.json({
                entities: teamIds(1, 20).map(link),
                lastKey: 't20',
              }),
      },
    });
    await reader.listMutuals(USER, TEAM, 'u1', { limit: 20 });
    await reader.getMutual(USER, TEAM, 'u1', 't30');
    const shown: (string | undefined)[] = [];
    const Page = () => {
      h.actions.useMutuals(USER, TEAM, 'u1', { limit: 20 });
      shown.push(h.actions.useMutual(USER, TEAM, 'u1', 't30').mutual?.entityId);
      return null;
    };
    render(
      <h.actions.ServerDataProvider data={reader.serverData()}>
        <Page />
      </h.actions.ServerDataProvider>,
    );
    await settle();
    expect(h.adapter).not.toHaveBeenCalled();
    expect(shown).not.toContain(undefined);

    await act(async () => {
      await h.actions.refetchMutuals(USER, TEAM, 'u1');
    });
    await settle();

    expect(h.listReads()).toBe(1);
    expect(shown).not.toContain(undefined);
    expect(h.linkReads('t30')).toBe(0);
  });

  it('drops out when the whole list leaves it out', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    const one = h.useOne('t30');
    await settle();
    // Another client unlinked most of the list, t30 among them.
    h.server.ids = teamIds(1, 10);

    await act(async () => {
      await list.result.current.refetch?.();
    });
    await settle();

    expect(list.result.current.lastKey).toBeUndefined();
    expect(h.listIds(list)).toEqual(teamIds(1, 10));
    // useMutual looks again, and the server has no such link.
    expect(h.linkReads('t30')).toBe(2);
    expect(one.hook.result.current.mutual).toBeUndefined();
    expect(one.hook.result.current.error?.status).toBe(404);
  });

  it('drops out once a later read of it finds nothing', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    const one = h.useOne('t30');
    await settle();
    // Another client unlinked it, and no event said so.
    h.server.ids = h.server.ids.filter((id) => id !== 't30');
    await act(async () => {
      await one.hook.result.current.refetch();
    });

    await act(async () => {
      await list.result.current.refetch?.();
    });
    await settle();

    expect(h.listIds(list)).toEqual(teamIds(1, 20));
    expect(one.hook.result.current.mutual).toBeUndefined();
    expect(h.linkReads('t30')).toBe(2);
  });

  it('is not brought back once this client unlinks it', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    await act(async () => {
      await h.actions.getMutual(USER, TEAM, 'u1', 't30');
    });
    await act(async () => {
      await h.actions.deleteMutual(USER, TEAM, 'u1', 't30');
    });

    await act(async () => {
      await list.result.current.refetch?.();
    });

    expect(h.listIds(list)).toEqual(teamIds(1, 20));
  });

  it('is not brought back once this client deletes the entity', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    await act(async () => {
      await h.actions.getMutual(USER, TEAM, 'u1', 't30');
    });
    await act(async () => {
      await h.actions.deleteEntity(TEAM, 't30');
    });

    await act(async () => {
      await list.result.current.refetch?.();
    });

    expect(h.listIds(list)).toEqual(teamIds(1, 20));
  });

  // The live feed reports an entity's delete with noteDelete, and drops the
  // entity, but not the links to it.
  it('is not brought back after its entity was deleted elsewhere', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    await act(async () => {
      await h.actions.getMutual(USER, TEAM, 'u1', 't30');
    });
    h.server.ids = h.server.ids.filter((id) => id !== 't30');
    act(() => {
      h.actions.noteDelete(TEAM, 't30');
      h.store.setState(
        produce((state) => {
          state.entity.team?.dataMap.delete('t30');
        }),
      );
    });
    // Past the moment a delete is remembered for.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });

    await act(async () => {
      await list.result.current.refetch?.();
    });

    expect(h.listIds(list)).toEqual(teamIds(1, 20));
  });

  it('is not brought back after a live event says it was deleted', async () => {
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
        return () => {};
      }
      getState() {
        return 'connected';
      }
    }
    initializeWebSocketManager(
      FakeSharedSocket as never,
      'wss://ws.example.test',
    );
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    await act(async () => {
      await h.actions.getMutual(USER, TEAM, 'u1', 't30');
    });
    const socket = initWebSocketActions(h.store, {
      listEntities: vi.fn(),
      listEntitiesByEntity: vi.fn(),
    });
    renderHook(() =>
      socket.useMutualSocket(USER, 'u1', TEAM, { skipInitialFetch: true }),
    );
    await settle();
    await act(async () => {
      for (const handler of handlers) {
        handler({
          type: 'mutual.deleted',
          id: 'e1',
          payload: {
            byEntityType: 'user',
            byEntityId: 'u1',
            mutualEntityType: 'team',
            entityId: 't30',
          },
        });
      }
    });
    expect(h.listIds(list)).not.toContain('t30');

    await act(async () => {
      await list.result.current.refetch?.();
    });

    expect(h.listIds(list)).toEqual(teamIds(1, 20));
  });
});

describe('links read by list pages, when the list refreshes', () => {
  it('follow page one: one it no longer lists drops out', async () => {
    const h = makeHarness(teamIds(1, 40));
    const list = h.useList();
    await settle();
    await act(async () => {
      await h.actions.getMutual(USER, TEAM, 'u1', 't30');
    });
    h.server.ids = h.server.ids.filter((id) => id !== 't05');

    await act(async () => {
      await list.result.current.refetch?.();
    });

    expect(h.listIds(list)).toEqual(
      [...teamIds(1, 4), ...teamIds(6, 21), 't30'].sort(),
    );
  });

  it('drop the pages listMore read', async () => {
    const h = makeHarness(teamIds(1, 50));
    const list = h.useList();
    await settle();
    await act(async () => {
      list.result.current.listMore?.();
    });
    await settle();
    expect(h.listIds(list)).toEqual(teamIds(1, 40));

    await act(async () => {
      await list.result.current.refetch?.();
    });

    expect(h.listIds(list)).toEqual(teamIds(1, 20));
    expect(list.result.current.lastKey).toBe('t20');
  });
});
