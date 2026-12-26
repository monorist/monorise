// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { renderHook } from '@testing-library/react';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { initAppActions } from '../../actions/app.action';
import { initConfigActions } from '../../actions/config.action';
import { initCoreActions } from '../../actions/core.action';
import { initAxiosInterceptor } from '../../lib/api';
import { getMutualRequestKey } from '../../lib/utils';
import { initMonoriseStore } from '../../store/monorise.store';
import initCoreService from '../core.service';

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T0 = '2026-12-23T00:00:00.000Z';

const link = (entityId: string) => ({
  byEntityType: USER,
  byEntityId: 'u1',
  entityType: TEAM,
  entityId,
  mutualId: `u1-${entityId}`,
  data: { name: entityId },
  mutualData: {},
  createdAt: T0,
  updatedAt: T0,
  mutualUpdatedAt: T0,
});

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig({
    user: { name: 'user', displayName: 'User' },
    team: { name: 'team', displayName: 'Team' },
  } as never);
  const axios = initAxiosInterceptor(store, appActions);
  const answers: ((data: unknown) => void)[] = [];
  const adapter = vi.fn(
    (config: InternalAxiosRequestConfig) =>
      new Promise<AxiosResponse>((resolve) => {
        answers.push((data) =>
          resolve({ data, headers: {}, status: 200, statusText: 'OK', config }),
        );
      }),
  );
  axios.defaults.adapter = adapter;
  const coreService = initCoreService(store, axios);
  return {
    store,
    adapter,
    answers,
    actions: initCoreActions(store, appActions, coreService),
    service: coreService.makeMutualService(USER, TEAM),
    listed: () => [
      ...(store.getState().mutual['user/u1/team']?.dataMap.keys() ?? []),
    ],
  };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('a relationship read with `latest`', () => {
  it.each([
    [
      'a list',
      'list',
      (h: ReturnType<typeof makeHarness>, opts?: object) =>
        h.service.listEntitiesByEntity('u1', opts),
    ],
    [
      'one relationship',
      'get',
      (h: ReturnType<typeof makeHarness>, opts?: object) =>
        h.service.getMutual('u1', 't1', opts),
    ],
  ] as const)('asks for it apart from a plain one: %s', (_n, mode, read) => {
    const h = makeHarness();
    void read(h);
    void read(h, { latest: true });
    void read(h, { latest: true });

    expect(h.adapter).toHaveBeenCalledTimes(2);
    expect(h.adapter.mock.calls[0][0].params?.latest).toBeUndefined();
    expect(h.adapter.mock.calls[1][0].params?.latest).toBe(true);
    // The hooks' loading state follows both.
    const key = getMutualRequestKey(
      mode,
      USER,
      TEAM,
      'u1',
      mode === 'get' ? 't1' : undefined,
    );
    expect(h.store.getState().app.loadStack.get(key)).toBeGreaterThan(1);
  });

  it("is told by a list's `params` too", () => {
    const h = makeHarness();
    void h.service.listEntitiesByEntity('u1');
    void h.service.listEntitiesByEntity('u1', { params: { latest: true } });
    expect(h.adapter).toHaveBeenCalledTimes(2);
  });

  it('skips the cache in getMutual, unless told not to', async () => {
    const h = makeHarness();
    const first = h.actions.getMutual(USER, TEAM, 'u1', 't1');
    await settle();
    h.answers[0](link('t1'));
    await first;

    await h.actions.getMutual(USER, TEAM, 'u1', 't1', {
      latest: true,
      forceFetch: false,
    });
    expect(h.adapter).toHaveBeenCalledTimes(1);
    void h.actions.getMutual(USER, TEAM, 'u1', 't1', { latest: true });
    await settle();
    expect(h.adapter).toHaveBeenCalledTimes(2);
  });

  it('waits for a plain refresh, whose answer can lag, to land first', async () => {
    const h = makeHarness();
    // The list is loaded, so the hook sends nothing on mount.
    h.store.setState({
      mutual: { 'user/u1/team': { dataMap: new Map(), isFirstFetched: true } },
    } as never);
    const opts = { latest: true };
    const { result } = renderHook(() =>
      h.actions.useMutuals(USER, TEAM, 'u1', opts),
    );
    const plain = h.actions.refetchMutuals(USER, TEAM, 'u1');
    await settle();
    const latest = result.current.refetch?.();
    await settle();
    expect(h.adapter).toHaveBeenCalledTimes(1);

    h.answers[0]({ entities: [link('t1')] });
    await plain;
    await settle();
    expect(h.adapter).toHaveBeenCalledTimes(2);
    // A plain refresh meanwhile takes the latest one's answer.
    const joined = h.actions.refetchMutuals(USER, TEAM, 'u1');
    h.answers[1]({ entities: [link('t1'), link('t2')] });
    await Promise.all([latest, joined]);
    expect(h.adapter).toHaveBeenCalledTimes(2);
    expect(h.listed()).toEqual(['t1', 't2']);
  });
});
