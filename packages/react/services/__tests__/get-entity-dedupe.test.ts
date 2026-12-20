import type { Entity } from '@monorise/base';
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { expect, it, vi } from 'vitest';
import { initAppActions } from '../../actions/app.action';
import { initConfigActions } from '../../actions/config.action';
import { initAxiosInterceptor } from '../../lib/api';
import { getEntityRequestKey } from '../../lib/utils';
import { initMonoriseStore } from '../../store/monorise.store';
import initCoreService from '../core.service';

const TEAM = 'team' as unknown as Entity;

const makeHarness = () => {
  const { monoriseStore } = initMonoriseStore();
  const appActions = initAppActions(monoriseStore);
  initConfigActions(monoriseStore).setConfig({
    team: { name: 'team', displayName: 'Team' },
  } as never);
  const axios = initAxiosInterceptor(monoriseStore, appActions);
  const responses: Array<(response: AxiosResponse) => void> = [];
  const adapter = vi.fn(
    (config: InternalAxiosRequestConfig) =>
      new Promise<AxiosResponse>((resolve) => {
        responses.push((response) => resolve({ ...response, config }));
      }),
  );
  axios.defaults.adapter = adapter;
  const ok = (data: unknown) =>
    ({ data, headers: {}, status: 200, statusText: 'OK' }) as AxiosResponse;

  return {
    adapter,
    responses,
    ok,
    monoriseStore,
    entityService: initCoreService(monoriseStore, axios).makeEntityService(
      TEAM,
    ),
  };
};

it("doesn't hand a plain fetch a custom endpoint's response", async () => {
  const h = makeHarness();
  const custom = h.entityService.getEntity('t1', {
    customUrl: '/public/team/t1',
  });
  // It still reports loading under the get key, but isn't registered there
  // as a request to share.
  const getKey = getEntityRequestKey('get', TEAM, 't1');
  const { app } = h.monoriseStore.getState();
  expect(app.loadStack.get(getKey)).toBe(1);
  expect(app.ongoingRequests.has(getKey)).toBe(false);

  const plain = h.entityService.getEntity('t1');

  expect(h.adapter).toHaveBeenCalledTimes(2);
  h.responses[0](h.ok({ entityId: 't1', data: { name: 'Falcons' } }));
  h.responses[1](
    h.ok({ entityId: 't1', data: { name: 'Falcons', slug: 'falcons' } }),
  );
  expect((await custom).data.data).toEqual({ name: 'Falcons' });
  expect((await plain).data.data).toEqual({
    name: 'Falcons',
    slug: 'falcons',
  });
});

it('shares a plain fetch with another plain fetch in flight', async () => {
  const h = makeHarness();
  const first = h.entityService.getEntity('t1');
  const second = h.entityService.getEntity('t1');

  expect(h.adapter).toHaveBeenCalledTimes(1);
  h.responses[0](h.ok({ entityId: 't1', data: { name: 'Falcons' } }));
  expect(await second).toBe(await first);
});
