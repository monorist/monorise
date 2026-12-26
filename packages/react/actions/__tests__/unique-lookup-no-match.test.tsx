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

// A value's row lags its entity, so a lookup can answer with an entity that
// has since changed the value. That's an answer, that there is no match, and
// not a reason to ask again on every render. Through the real request layer,
// whose loading signal also re-renders the hook.

const TEAM = 'team' as unknown as Entity;
const T0 = '2026-12-23T00:00:00.000Z';
const T1 = '2026-12-23T01:00:00.000Z';
const T2 = '2026-12-23T02:00:00.000Z';

const team = (slug: string, updatedAt = T0, entityId = 't1') => ({
  entityType: TEAM,
  entityId,
  data: { slug },
  createdAt: T0,
  updatedAt,
});

// Longer than the loading signal lingers after a request, twice over.
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_100));
  });

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig({
    team: { name: 'team', displayName: 'Team', uniqueFields: ['slug'] },
  } as never);
  const axios = initAxiosInterceptor(store, appActions);
  injectAxiosInterceptor(appActions, axios);
  // What each slug's row holds, and what an edit answers.
  const rows: Record<string, ReturnType<typeof team>> = {};
  const lookups = vi.fn();
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const slug = config.url?.split('/').pop() ?? '';
    if (config.method === 'get') lookups(slug, config.url);
    return {
      data:
        config.method === 'get' ? rows[slug] : JSON.parse(config.data ?? '{}'),
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    } as AxiosResponse;
  };
  const actions = initCoreActions(
    store,
    appActions,
    initCoreService(store, axios),
  );
  return { actions, rows, lookups };
};

afterEach(cleanup);

describe('useEntityByUniqueField when the answer no longer holds the value', () => {
  it('asks once, and shows nothing', async () => {
    const h = makeHarness();
    h.rows.old = team('new');
    const view = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'old'),
    );
    await settle();
    view.rerender();
    await settle();

    expect(view.result.current.entity).toBeUndefined();
    expect(view.result.current.isLoading).toBe(false);
    expect(h.lookups).toHaveBeenCalledTimes(1);
  });

  it('asks once with forceFetch and a customUrl, written inline', async () => {
    const h = makeHarness();
    h.rows.old = team('new');
    renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'old', {
        customUrl: '/public/team/old',
        forceFetch: true,
      }),
    );
    await settle();

    expect(h.lookups).toHaveBeenCalledTimes(1);
  });

  it('asks once more after an edit here changes the value shown', async () => {
    const h = makeHarness();
    h.rows.old = team('old');
    const view = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'old'),
    );
    await settle();
    expect(view.result.current.entity).toBeDefined();
    await act(async () => {
      await h.actions.editEntity(TEAM, 't1', team('new', T1) as never);
    });
    await settle();

    expect(view.result.current.entity).toBeUndefined();
    expect(h.lookups).toHaveBeenCalledTimes(2);
  });

  // The options every render shares, and those written inline.
  const shared = {};
  it.each([
    ['inline', undefined],
    ['memoised', shared],
  ])(
    'shows the entity once it holds the value again, with %s options',
    async (_name, opts) => {
      const h = makeHarness();
      h.rows.old = team('old');
      const view = renderHook(() =>
        h.actions.useEntityByUniqueField(TEAM, 'slug', 'old', opts),
      );
      await settle();
      const edit = async (slug: string, updatedAt: string) => {
        await act(async () => {
          await h.actions.editEntity(
            TEAM,
            't1',
            team(slug, updatedAt) as never,
          );
        });
        await settle();
      };
      await edit('new', T1);
      expect(view.result.current.entity).toBeUndefined();
      await edit('old', T2);

      expect(view.result.current.entity?.updatedAt).toBe(T2);
    },
    10_000,
  );

  it('shows an entity whose lagging lookup came before its live update', async () => {
    const h = makeHarness();
    h.rows.old = team('new');
    const view = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'old'),
    );
    await settle();
    await act(async () => {
      await h.actions.editEntity(TEAM, 't1', team('old', T1) as never);
    });

    expect(view.result.current.entity?.entityId).toBe('t1');
  });

  it("doesn't ask, or bring a deleted entity back, with memoised options", async () => {
    const h = makeHarness();
    h.rows.old = team('old');
    const view = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'old', shared),
    );
    await settle();
    // Its row lags the delete.
    await act(async () => {
      await h.actions.deleteEntity(TEAM, 't1');
    });
    await settle();

    expect(view.result.current.entity).toBeUndefined();
    expect(h.lookups).toHaveBeenCalledTimes(1);
  });

  it('still asks for another value, on refetch and on a new mount', async () => {
    const h = makeHarness();
    h.rows.old = team('new');
    h.rows.other = team('other', T0, 't2');
    const view = renderHook(
      ({ slug }) => h.actions.useEntityByUniqueField(TEAM, 'slug', slug),
      { initialProps: { slug: 'old' } },
    );
    await settle();
    view.rerender({ slug: 'other' });
    await settle();
    expect(view.result.current.entity?.entityId).toBe('t2');

    // Another team takes the value.
    h.rows.old = team('old', T1, 't3');
    view.rerender({ slug: 'old' });
    await settle();
    expect(view.result.current.entity?.entityId).toBe('t3');
    expect(h.lookups).toHaveBeenCalledTimes(3);

    h.rows.gone = team('new');
    const first = renderHook(() =>
      h.actions.useEntityByUniqueField(TEAM, 'slug', 'gone'),
    );
    await settle();
    h.rows.gone = team('gone', T1, 't4');
    await act(async () => {
      await first.result.current.refetch();
    });
    expect(first.result.current.entity?.entityId).toBe('t4');
  }, 10_000);

  it('asks again when mounted again', async () => {
    const h = makeHarness();
    h.rows.old = team('new');
    const mount = () =>
      renderHook(() => h.actions.useEntityByUniqueField(TEAM, 'slug', 'old'));
    mount().unmount();
    await settle();
    h.rows.old = team('old', T1, 't3');
    const later = mount();
    await settle();

    expect(later.result.current.entity?.entityId).toBe('t3');
  });
});
