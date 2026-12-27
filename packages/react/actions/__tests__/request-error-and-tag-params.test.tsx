// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import {
  AxiosError,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initAxiosInterceptor, injectAxiosInterceptor } from '../../lib/api';
import initCoreService from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

const USER = 'user' as unknown as Entity;
const CREATED_AT = '2026-10-01T00:00:00.000Z';
const user = (entityId: string, organisation?: string) => ({
  entityType: 'user',
  entityId,
  data: { organisation, rank: '2', email: 'a@example.com', name: 'Before' },
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
});

type Adapter = (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>;

const makeHarness = (adapter: Adapter) => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  const axios = initAxiosInterceptor(store, appActions);
  axios.defaults.adapter = vi.fn(adapter);
  injectAxiosInterceptor(appActions, axios);
  initConfigActions(store).setConfig({
    user: {
      name: 'user',
      displayName: 'User',
      tags: [
        {
          name: 'organisation',
          processor: ({ data }: ReturnType<typeof user>) => [
            { group: data.organisation, sortValue: data.rank },
          ],
        },
      ],
    },
  } as never);
  return {
    actions: initCoreActions(store, appActions, initCoreService(store, axios)),
    adapter: axios.defaults.adapter as ReturnType<typeof vi.fn>,
  };
};

const ok = (config: InternalAxiosRequestConfig, data: unknown) => ({
  config,
  data,
  headers: {},
  status: 200,
  statusText: 'OK',
});

afterEach(() => vi.restoreAllMocks());

describe('request errors', () => {
  it("carry the server's status, code and body", async () => {
    const body = {
      code: 'UNIQUE_VALUE_EXISTS',
      message: "email 'a@b.co' already exists",
    };
    const h = makeHarness(async (config) => {
      throw new AxiosError('conflict', 'ERR_BAD_REQUEST', config, undefined, {
        config,
        data: body,
        headers: {},
        status: 409,
        statusText: 'Conflict',
      });
    });
    const hook = renderHook(() =>
      h.actions.useCreateEntity(USER, { isInterruptive: false }),
    );

    let result!: Awaited<ReturnType<typeof hook.result.current.mutate>>;
    await act(async () => {
      result = await hook.result.current.mutate({ email: 'a@b.co' } as never);
    });

    expect(result.error).toBeInstanceOf(Error);
    expect(result.error).toMatchObject({
      status: 409,
      code: 'UNIQUE_VALUE_EXISTS',
      data: body,
    });
  });

  const failing = (body: unknown, status = 409) =>
    makeHarness(async (config) => {
      throw new AxiosError('failed', 'ERR_BAD_REQUEST', config, undefined, {
        config,
        data: body,
        headers: {},
        status,
        statusText: 'Conflict',
      });
    });

  it("expose the server's details, such as the field of a taken value", async () => {
    const h = failing({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "email 'a@b.co' already exists",
      details: { field: 'email' },
    });
    const hook = renderHook(() =>
      h.actions.useCreateEntity(USER, { isInterruptive: false }),
    );

    let result!: Awaited<ReturnType<typeof hook.result.current.mutate>>;
    await act(async () => {
      result = await hook.result.current.mutate({ email: 'a@b.co' } as never);
    });

    expect(result.error?.details).toEqual({ field: 'email' });
    // A hook's own error has them too.
    expect(hook.result.current.error?.details).toEqual({ field: 'email' });
  });

  it("expose a transaction's details, with the operation", async () => {
    const h = failing({
      code: 'UNIQUE_VALUE_EXISTS',
      message: "email 'a@b.co' already exists",
      operationIndex: 1,
      details: { field: 'email', operationIndex: 1 },
    });

    const { error } = await h.actions.executeTransaction([
      {
        operation: 'createEntity',
        entityType: USER,
        payload: { email: 'a@b.co' },
      } as never,
    ]);

    expect(error?.details).toEqual({ field: 'email', operationIndex: 1 });
  });

  it('have no details when the server sent none', async () => {
    const h = failing({ code: 'ENTITY_NOT_FOUND', message: 'Not found' }, 404);
    const hook = renderHook(() =>
      h.actions.useCreateEntity(USER, { isInterruptive: false }),
    );

    let result!: Awaited<ReturnType<typeof hook.result.current.mutate>>;
    await act(async () => {
      result = await hook.result.current.mutate({ email: 'a@b.co' } as never);
    });

    expect(result.error?.code).toBe('ENTITY_NOT_FOUND');
    expect(result.error).not.toHaveProperty('details');
    expect(hook.result.current.error).not.toHaveProperty('details');
  });
});

describe('useTaggedEntities', () => {
  const tagged = async () => ({
    data: { entities: [], lastKey: undefined },
    headers: {},
    status: 200,
    statusText: 'OK',
  });

  it('waits while a param is undefined, and fetches once it is set', async () => {
    const h = makeHarness(tagged as never);
    const hook = renderHook(
      ({ group }: { group?: string }) =>
        h.actions.useTaggedEntities(USER, 'organisation', {
          params: { group },
        }),
      { initialProps: { group: undefined as string | undefined } },
    );
    await act(async () => {});

    expect(h.adapter).not.toHaveBeenCalled();

    hook.rerender({ group: 'org-1' });
    await act(async () => {});

    expect(h.adapter).toHaveBeenCalledTimes(1);
    const { url, params } = h.adapter.mock.calls[0][0];
    expect(`${url} ${JSON.stringify(params)}`).toContain('org-1');
  });

  it('does not throw or fetch without params', async () => {
    const h = makeHarness(tagged as never);

    renderHook(() => h.actions.useTaggedEntities(USER, 'organisation'));
    await act(async () => {});

    expect(h.adapter).not.toHaveBeenCalled();
  });

  it('appends the next page and replaces the whole list on refresh', async () => {
    let firstPage = [user('first')];
    const h = makeHarness(async (config) => {
      const cursor = config.params.lastKey;
      return ok(config, {
        entities: cursor ? [user('second')] : firstPage,
        lastKey: cursor || firstPage.length === 0 ? undefined : 'page-2',
      });
    });
    const hook = renderHook(() =>
      h.actions.useTaggedEntities(USER, 'organisation', {
        params: { query: '2', limit: 1 },
      }),
    );
    await act(async () => {});
    expect(hook.result.current.lastKey).toBe('page-2');
    await act(async () => {
      await hook.result.current.listMore();
    });
    expect(hook.result.current.entitiesMap.size).toBe(2);
    expect(h.adapter.mock.calls[1][0].params.lastKey).toBe('page-2');

    firstPage = [];
    await act(async () => {
      await hook.result.current.refetch();
      await hook.result.current.listMore();
    });
    expect(h.adapter).toHaveBeenCalledTimes(3);
    expect(h.adapter.mock.calls[2][0].params.lastKey).toBeUndefined();
    expect(hook.result.current.entities).toEqual([]);
  });

  it('fetches only once on a forced mount with inline options', async () => {
    let indexed = [user('old', 'org-1')];
    const h = makeHarness(async (config) => ok(config, { entities: indexed }));
    const mount = (forceFetch: boolean) =>
      renderHook(() =>
        h.actions.useTaggedEntities(USER, 'organisation', {
          params: { group: 'org-1' },
          forceFetch,
        }),
      );
    const first = mount(false);
    await act(async () => {});
    expect(first.result.current.entities).toHaveLength(1);
    first.unmount();
    indexed = [];

    const hook = mount(true);
    await act(async () => {});
    hook.rerender();
    await act(async () => {});
    expect(h.adapter).toHaveBeenCalledTimes(2);
    expect(hook.result.current.entities).toEqual([]);
  });

  it('requests a new first page when refresh overlaps a page load', async () => {
    let releasePage!: () => void;
    const waiting = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let firstPage = [user('old', 'org-1')];
    const h = makeHarness(async (config) => {
      if (config.params.lastKey) {
        await waiting;
        return ok(config, { entities: [user('page-2', 'org-1')] });
      }
      return ok(config, { entities: firstPage, lastKey: 'page-2' });
    });
    const hook = renderHook(() =>
      h.actions.useTaggedEntities(USER, 'organisation', {
        params: { group: 'org-1' },
      }),
    );
    await act(async () => {});

    await act(async () => {
      const more = hook.result.current.listMore();
      const refresh = hook.result.current.refetch();
      firstPage = [user('fresh', 'org-1')];
      releasePage();
      await Promise.all([more, refresh]);
    });
    expect(h.adapter).toHaveBeenCalledTimes(3);
    expect(hook.result.current.entities.map((row) => row.entityId)).toEqual([
      'fresh',
    ]);
  });

  it.each(['standalone', 'transaction'] as const)(
    'includes a matching %s create on the first read until the index sees it',
    async (mode) => {
      const created = user('new', 'org/1');
      let indexed: ReturnType<typeof user>[] = [];
      const writeResult =
        mode === 'transaction'
          ? { results: [{ ...created, operation: 'createEntity' }] }
          : created;
      const h = makeHarness(async (config) =>
        ok(
          config,
          config.method === 'post' ? writeResult : { entities: indexed },
        ),
      );
      if (mode === 'transaction') {
        await h.actions.executeTransaction([
          {
            operation: 'createEntity',
            entityType: USER,
            payload: created.data as never,
          },
        ]);
      } else {
        await h.actions.createEntity(USER, created.data as never, {
          isInterruptive: false,
        });
      }

      const hook = renderHook(
        ({ group }) =>
          h.actions.useTaggedEntities(USER, 'organisation', {
            params: { group, query: '2' },
          }),
        { initialProps: { group: 'other' } },
      );
      await act(async () => {});
      expect(hook.result.current.entities).toEqual([]);
      hook.rerender({ group: 'org/1' });
      await act(async () => {});
      expect(hook.result.current.entities.map((row) => row.entityId)).toEqual([
        'new',
      ]);

      indexed = [created];
      await act(async () => {
        await hook.result.current.refetch();
      });
      expect(hook.result.current.entities).toHaveLength(1);
      indexed = [];
      await act(async () => {
        await hook.result.current.refetch();
      });
      expect(hook.result.current.entities).toEqual([]);
    },
  );

  it('lets a refresh drop a local create when the indexing grace period expires', async () => {
    const created = user('new', 'org-1');
    const h = makeHarness(async (config) =>
      ok(config, config.method === 'post' ? created : { entities: [] }),
    );
    await h.actions.createEntity(USER, created.data as never, {
      isInterruptive: false,
    });
    const hook = renderHook(() =>
      h.actions.useTaggedEntities(USER, 'organisation', {
        params: { group: 'org-1' },
      }),
    );
    await act(async () => {});
    expect(hook.result.current.entities).toHaveLength(1);

    const later = Date.now() + 31_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await act(async () => {
      await hook.result.current.refetch();
    });
    expect(hook.result.current.entities).toEqual([]);
  });

  it('does not reinsert a recent local create after it is deleted', async () => {
    const created = user('new', 'org-1');
    const h = makeHarness(async (config) => {
      if (config.method === 'post') return ok(config, created);
      if (config.method === 'delete') return ok(config, {});
      return ok(config, { entities: [created] });
    });
    await h.actions.createEntity(USER, created.data as never, {
      isInterruptive: false,
    });
    await h.actions.deleteEntity(USER, created.entityId, {
      isInterruptive: false,
    });

    const hook = renderHook(() =>
      h.actions.useTaggedEntities(USER, 'organisation', {
        params: { group: 'org-1' },
      }),
    );
    await act(async () => {});
    expect(hook.result.current.entities).toEqual([]);
  });
});

describe('useEntityByUniqueField', () => {
  it.each([false, true])(
    'preserves the newer entity (unique value changed: %s)',
    async (changed) => {
      const replica = user('u1', 'org-1');
      const newer = {
        ...replica,
        data: {
          ...replica.data,
          name: 'After',
          email: changed ? 'b@example.com' : replica.data.email,
        },
        updatedAt: '2026-10-02T00:00:00.000Z',
      };
      let releaseReplica!: () => void;
      const waiting = new Promise<void>((resolve) => {
        releaseReplica = resolve;
      });
      const h = makeHarness(async (config) => {
        if (config.url?.includes('/unique/')) {
          await waiting;
          return ok(config, replica);
        }
        return ok(config, newer);
      });
      const opts = { isInterruptive: false };
      const hook = renderHook(() =>
        h.actions.useEntityByUniqueField(
          USER,
          'email',
          replica.data.email,
          opts,
        ),
      );
      await act(async () => {
        await h.actions.getEntity(USER, replica.entityId);
        releaseReplica();
      });

      expect(hook.result.current.entity).toEqual(changed ? undefined : newer);
      expect(await h.actions.getEntity(USER, replica.entityId)).toEqual({
        data: newer,
      });
      expect(h.adapter).toHaveBeenCalledTimes(2);
    },
  );
});
