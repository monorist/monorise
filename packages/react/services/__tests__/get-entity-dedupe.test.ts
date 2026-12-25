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

it('reads the latest write with `latest`, apart from a plain fetch in flight', async () => {
  const h = makeHarness();
  const plain = h.entityService.getEntity('t1');
  // A plain read can lag a write that a latest one sees, so it isn't shared.
  const latest = h.entityService.getEntity('t1', { latest: true });

  expect(h.adapter).toHaveBeenCalledTimes(2);
  expect(h.adapter.mock.calls[0][0].params).toBeUndefined();
  expect(h.adapter.mock.calls[1][0].params).toEqual({ latest: true });
  const getKey = getEntityRequestKey('get', TEAM, 't1');
  expect(h.monoriseStore.getState().app.loadStack.get(getKey)).toBe(2);

  h.responses[0](h.ok({ entityId: 't1', data: { name: 'Kestrels' } }));
  h.responses[1](h.ok({ entityId: 't1', data: { name: 'Falcons' } }));
  expect((await plain).data.data).toEqual({ name: 'Kestrels' });
  expect((await latest).data.data).toEqual({ name: 'Falcons' });
});

it('shares a latest fetch with another latest fetch in flight', async () => {
  const h = makeHarness();
  const first = h.entityService.getEntity('t1', { latest: true });
  const second = h.entityService.getEntity('t1', { latest: true });

  expect(h.adapter).toHaveBeenCalledTimes(1);
  h.responses[0](h.ok({ entityId: 't1', data: { name: 'Falcons' } }));
  expect(await second).toBe(await first);
});

it('sends only the `latest` flag, as a plain fetch sends no params', async () => {
  const h = makeHarness();
  h.entityService.getEntity('t1', {
    latest: true,
    params: { fields: 'name' },
  });

  expect(h.adapter.mock.calls[0][0].params).toEqual({ latest: true });
});

it('sends `latest` to a custom endpoint, apart from a custom fetch without it', async () => {
  const h = makeHarness();
  const custom = h.entityService.getEntity('t1', {
    customUrl: '/public/team/t1',
  });
  const latest = h.entityService.getEntity('t1', {
    customUrl: '/public/team/t1',
    latest: true,
  });

  expect(h.adapter).toHaveBeenCalledTimes(2);
  expect(h.adapter.mock.calls[1][0].url).toBe('/public/team/t1');
  expect(h.adapter.mock.calls[1][0].params).toEqual({ latest: true });
  const getKey = getEntityRequestKey('get', TEAM, 't1');
  expect(h.monoriseStore.getState().app.loadStack.get(getKey)).toBe(2);

  h.responses[0](h.ok({ entityId: 't1', data: { name: 'Kestrels' } }));
  h.responses[1](h.ok({ entityId: 't1', data: { name: 'Falcons' } }));
  expect((await custom).data.data).toEqual({ name: 'Kestrels' });
  expect((await latest).data.data).toEqual({ name: 'Falcons' });
});

// A unique row's copy lags a write; `latest` asks Core for the entity's
// latest write instead, so it isn't shared with a plain lookup in flight.
it('reads a unique field with `latest`, apart from a plain lookup in flight', async () => {
  const h = makeHarness();
  const plain = h.entityService.getEntityByUniqueField('slug', 'kestrels');
  const latest = h.entityService.getEntityByUniqueField('slug', 'kestrels', {
    latest: true,
  });

  expect(h.adapter).toHaveBeenCalledTimes(2);
  expect(h.adapter.mock.calls[0][0].params).toBeUndefined();
  expect(h.adapter.mock.calls[1][0].params).toEqual({ latest: true });
  h.responses[0](h.ok({ entityId: 't1', data: { name: 'Kestrels' } }));
  h.responses[1](h.ok({ entityId: 't1', data: { name: 'Falcons' } }));
  expect((await plain).data.data).toEqual({ name: 'Kestrels' });
  expect((await latest).data.data).toEqual({ name: 'Falcons' });
});

// A custom endpoint's response can differ, so a latest lookup there isn't
// shared with a default-URL latest lookup in flight.
it('keeps a custom-endpoint latest lookup apart from a default one', async () => {
  const h = makeHarness();
  const custom = h.entityService.getEntityByUniqueField('slug', 'kestrels', {
    latest: true,
    customUrl: '/custom/team/kestrels',
  });
  const plainLatest = h.entityService.getEntityByUniqueField(
    'slug',
    'kestrels',
    { latest: true },
  );

  expect(h.adapter).toHaveBeenCalledTimes(2);
  expect(h.adapter.mock.calls[0][0].url).toBe('/custom/team/kestrels');
  h.responses[0](h.ok({ entityId: 't1', data: { name: 'Kestrels' } }));
  h.responses[1](h.ok({ entityId: 't1', data: { name: 'Falcons' } }));
  expect((await custom).data.data).toEqual({ name: 'Kestrels' });
  expect((await plainLatest).data.data).toEqual({ name: 'Falcons' });
});
