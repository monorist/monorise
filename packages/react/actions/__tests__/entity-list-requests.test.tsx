// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initAxiosInterceptor, injectAxiosInterceptor } from '../../lib/api';
import initCoreService from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';
import {
  initWebSocketActions,
  initializeWebSocketManager,
} from '../websocket.action';

// Every list read of a type shares one request key, so the HTTP layer can hand
// one read another's answer. These tests go through that layer: a refetched
// list drops what the answer leaves out, so the answer must be its own.

const TEAM = 'team' as unknown as Entity;
const T0 = '2026-12-23T00:00:00.000Z';
const T1 = '2026-12-24T00:00:00.000Z';
const team = (entityId: string, createdAt = T0) => ({
  entityType: TEAM,
  entityId,
  data: { name: entityId },
  createdAt,
  updatedAt: createdAt,
});
const page = (ids: string[], lastKey?: string) => ({
  data: ids.map((id) => team(id)),
  lastKey,
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig({
    team: {
      name: 'team',
      displayName: 'Team',
      tags: [{ name: 'all', processor: () => [{ group: 'g' }] }],
    },
  } as never);
  const axios = initAxiosInterceptor(store, appActions);
  injectAxiosInterceptor(appActions, axios);
  const pending: {
    config: InternalAxiosRequestConfig;
    resolve: (response: AxiosResponse) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const adapter = vi.fn(
    (config: InternalAxiosRequestConfig) =>
      new Promise<AxiosResponse>((resolve, reject) => {
        pending.push({ config, resolve, reject });
      }),
  );
  axios.defaults.adapter = adapter;
  const coreService = initCoreService(store, axios);
  const actions = initCoreActions(store, appActions, coreService);
  // Answers the oldest request waiting, and returns what it asked for.
  const settleNext = async (status: number, data: unknown) => {
    const next = pending.shift();
    if (!next) throw new Error('no request to answer');
    const { config } = next;
    const response = { data, headers: {}, status, statusText: '', config };
    await act(async () => {
      if (status < 400) next.resolve(response);
      else
        next.reject(Object.assign(new Error('failed'), { config, response }));
      await settle();
    });
    return config;
  };
  const answer = (data: unknown) => settleNext(200, data);
  const fail = () => settleNext(500, { code: 'X', message: 'failed' });
  const list = async (params: object, opts: object = {}) => {
    const stable = [params, opts] as const;
    const { result } = renderHook(() =>
      actions.useEntities(TEAM, stable[0] as never, stable[1]),
    );
    await act(settle);
    return result;
  };
  return {
    store,
    actions,
    coreService,
    pending,
    answer,
    fail,
    list,
    ids: () =>
      [...(store.getState().entity[TEAM]?.dataMap.keys() ?? [])].sort(),
  };
};
type Harness = ReturnType<typeof makeHarness>;
const start = (...reads: (() => unknown)[]) =>
  act(async () => {
    for (const read of reads) void read();
    await settle();
  });

afterEach(cleanup);

describe('a refetch made while another list read is in flight', () => {
  it('waits for the next page, then reads page one', async () => {
    const h = makeHarness();
    const list = await h.list({ limit: 2 });
    await h.answer(page(['t4', 't3'], 'k3'));

    await start(
      () => list.current.listMore(),
      () => list.current.refetch(),
    );
    expect(h.pending).toHaveLength(1);
    expect((await h.answer(page(['t2', 't1']))).params.lastKey).toBe('k3');
    expect(h.ids()).toEqual(['t1', 't2', 't3', 't4']);

    // `t3` was deleted elsewhere.
    const own = await h.answer(page(['t4', 't2'], 'k2'));
    expect(own.params.lastKey).toBeUndefined();
    expect(h.ids()).toEqual(['t1', 't2', 't4']);
  });

  it.each([
    ['a range', { skRange: { start: 't1', end: 't2' } }, {}, ['t2', 't1']],
    ['a custom endpoint', { all: true }, { customUrl: '/mine' }, ['t2']],
  ])('waits for %s', async (_name, params, opts, rows) => {
    const h = makeHarness();
    const list = await h.list({ all: true });
    await h.answer(page(['t3', 't2', 't1']));
    const other = await h.list(params, opts);
    if (h.pending.length) await h.answer(page(rows));

    await start(
      () => other.current.refetch(),
      () => list.current.refetch(),
    );
    expect(h.pending).toHaveLength(1);
    await h.answer(page(rows));
    expect(h.ids()).toEqual(['t1', 't2', 't3']);
    await h.answer(page(['t3', 't2', 't1']));
    expect(h.ids()).toEqual(['t1', 't2', 't3']);
    expect(h.pending).toHaveLength(0);
  });

  it("waits for a read this module didn't send", async () => {
    const h = makeHarness();
    const list = await h.list({ all: true });
    await h.answer(page(['t2', 't1']));
    await start(
      () => h.coreService.makeEntityService(TEAM).listEntities({ limit: 1 }),
      () => list.current.refetch(),
    );
    expect(h.pending).toHaveLength(1);
    await h.answer(page(['t2'], 'k2'));
    expect(h.ids()).toEqual(['t1', 't2']);
    expect(h.pending).toHaveLength(1);
  });

  it('sends its own when the read it waited for failed', async () => {
    const h = makeHarness();
    const list = await h.list({ limit: 2 });
    await h.answer(page(['t4', 't3'], 'k3'));

    let refetched: Promise<unknown> | undefined;
    await start(
      () => list.current.listMore(),
      () => {
        refetched = list.current.refetch();
      },
    );
    await h.fail();
    await h.answer(page(['t4'], 'k4'));
    await expect(refetched).resolves.toBeUndefined();
    expect(h.pending).toHaveLength(0);
    expect(list.current.error).toBeUndefined();
  });

  it('drops what is gone even when it joins the first read', async () => {
    const h = makeHarness();
    await start(() => h.actions.getEntity(TEAM, 't9'));
    await h.answer(team('t9'));
    await h.list({ limit: 2 });
    await h.list({ limit: 2 }, { forceFetch: true });
    expect(h.pending).toHaveLength(1);
    await h.answer(page(['t2', 't1']));
    expect(h.ids()).toEqual(['t1', 't2']);
  });

  it.each([
    ['`all` and no limit', [{ all: true }], [{ limit: undefined }]],
    [
      'an empty customUrl and none',
      [{ limit: 2 }, { customUrl: '' }],
      [{ limit: 2 }],
    ],
  ] as [string, [object, object?], [object, object?]][])(
    'shares a request that is the same: %s',
    async (_name, one, other) => {
      const h = makeHarness();
      const first = await h.list(...one);
      await h.answer(page(['t2', 't1']));
      const second = await h.list(...other);
      await start(
        () => first.current.refetch(),
        () => second.current.refetch(),
      );
      await h.answer(page(['t2', 't1']));
      expect(h.pending).toHaveLength(0);
    },
  );

  it('shares a read of the same page', async () => {
    const h = makeHarness();
    const first = await h.list({ limit: 2 });
    const second = await h.list({ limit: 2 }, { forceFetch: true });
    expect(h.pending).toHaveLength(1);
    await h.answer(page(['t2', 't1']));
    expect(h.pending).toHaveLength(0);
    await start(
      () => first.current.refetch(),
      () => second.current.refetch(),
    );
    expect(h.pending).toHaveLength(1);
    await h.answer(page(['t2']));
    expect(h.pending).toHaveLength(0);
    expect(h.ids()).toEqual(['t2']);
  });
});

it("a tag list that lags doesn't bring back what a refetch dropped", async () => {
  const h = makeHarness();
  const list = await h.list({ all: true });
  await h.answer(page(['t2', 't1']));
  await start(() => list.current.refetch());
  await h.answer(page(['t2']));

  const opts = { params: { group: 'g' } };
  renderHook(() => h.actions.useTaggedEntities(TEAM, 'all', opts));
  await act(settle);
  await h.answer({ entities: [team('t2'), team('t1')] });
  expect(h.ids()).toEqual(['t2']);
});

describe('a live delete, through useEntitySocket', () => {
  // The manager is made once for the module, so its handlers are shared.
  const handlers = new Set<(msg: unknown) => void>();
  class FakeManager {
    connect() {}
    onStateChange() {
      return () => {};
    }
    onMessage(handler: (msg: unknown) => void) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }
    subscribeEntityType() {
      return 'k';
    }
    unsubscribeEntityType() {}
    getState() {
      return 'connected';
    }
  }
  initializeWebSocketManager(FakeManager as never, 'ws://x');

  const connect = async (h: Harness, listed: ReturnType<typeof team>[]) => {
    const socket = initWebSocketActions(h.store, {
      receiveServerCopy: h.actions.receiveServerCopy,
      noteDelete: h.actions.noteDelete,
      isDeletedCopy: h.actions.isDeletedCopy as never,
      listEntities: async () => ({ data: listed as never }),
      listEntitiesByEntity: async () => ({ entities: [] }),
    });
    const send = (type: string, payload: object) =>
      act(async () => {
        expect(handlers.size).toBeGreaterThan(0);
        for (const handler of handlers) {
          handler({ type, payload: { entityType: 'team', ...payload } });
        }
        await settle();
      });
    const mount = async (opts: object) => {
      renderHook(() => socket.useEntitySocket(TEAM, opts));
      await act(settle);
    };
    return { send, mount };
  };
  const setUp = async () => {
    const h = makeHarness();
    const list = await h.list({ all: true });
    await h.answer(page(['t2', 't1']));
    const socket = await connect(h, [team('t2'), team('t1')]);
    await socket.mount({ skipInitialFetch: true });
    const refetch = async (rows: ReturnType<typeof team>[]) => {
      await start(() => list.current.refetch());
      await h.answer({ data: rows });
    };
    return { h, socket, refetch };
  };

  it('is kept by a lagging refetch, update and socket list', async () => {
    const { h, socket, refetch } = await setUp();
    await socket.send('entity.deleted', { entityId: 't1' });
    await socket.send('entity.updated', { entityId: 't1', data: team('t1') });
    expect(h.ids()).toEqual(['t2']);
    await socket.mount({});
    expect(h.ids()).toEqual(['t2']);
    await refetch([team('t2'), team('t1')]);
    expect(h.ids()).toEqual(['t2']);
  });

  it('lets an entity created again show, by event or by list', async () => {
    const { h, socket, refetch } = await setUp();
    // The event repeats a delete already known, with nothing cached.
    await socket.send('entity.deleted', { entityId: 't1' });
    expect(h.ids()).toEqual(['t2']);
    await socket.send('entity.deleted', { entityId: 't1' });
    await refetch([team('t2'), team('t1', T1)]);
    expect(h.ids()).toEqual(['t1', 't2']);

    await socket.send('entity.deleted', { entityId: 't2' });
    await socket.send('entity.created', {
      entityId: 't2',
      data: team('t2', T1),
    });
    expect(h.ids()).toEqual(['t1', 't2']);
  });

  it("isn't forgotten when a copy that lags it is received", async () => {
    const { h, socket, refetch } = await setUp();
    await socket.send('entity.deleted', { entityId: 't1' });
    h.actions.receiveServerCopy(TEAM, team('t1') as never);
    await refetch([team('t2'), team('t1')]);
    expect(h.ids()).toEqual(['t2']);
  });
});
