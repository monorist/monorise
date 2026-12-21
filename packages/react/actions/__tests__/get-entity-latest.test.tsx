// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

// `latest` asks for the latest write, so getEntity reads from the server
// rather than return the cache. On useEntity it only sets how the read is
// made, so options written inline don't read on every render.

const ORDER = 'order' as unknown as Entity;
const order = (status: string) => ({
  entityType: ORDER,
  entityId: 'o1',
  data: { status },
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
});

const makeHarness = () => {
  const { monoriseStore: store } = initMonoriseStore();
  const appActions = initAppActions(store);
  initConfigActions(store).setConfig({
    order: { name: 'order', displayName: 'Order' },
  } as never);
  const entityService = {
    getEntity: vi.fn(async () => ({ data: order('paid') })),
  };
  const actions = initCoreActions(store, appActions, {
    makeEntityService: vi.fn(() => entityService),
    makeMutualService: vi.fn(),
  } as unknown as CoreService);
  return { actions, entityService };
};

describe('getEntity with latest', () => {
  it('reads from the server even when the entity is cached', async () => {
    const h = makeHarness();
    await h.actions.getEntity(ORDER, 'o1');
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);

    await h.actions.getEntity(ORDER, 'o1');
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);

    await h.actions.getEntity(ORDER, 'o1', { latest: true });
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
    expect(h.entityService.getEntity).toHaveBeenLastCalledWith(
      'o1',
      expect.objectContaining({ latest: true }),
    );
  });

  it('returns the cache with an explicit forceFetch: false', async () => {
    const h = makeHarness();
    await h.actions.getEntity(ORDER, 'o1');

    await h.actions.getEntity(ORDER, 'o1', {
      latest: true,
      forceFetch: false,
    });

    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);
  });
});

describe('useEntity with latest', () => {
  it('reads once, not on every render, with inline options', async () => {
    const h = makeHarness();
    const view = renderHook(() =>
      h.actions.useEntity(ORDER, 'o1', { latest: true }),
    );
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });

    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);
    expect(view.result.current.entity?.data.status).toBe('paid');
  });

  it('reads the latest write, and refetch reads it again', async () => {
    const h = makeHarness();
    const view = renderHook(() =>
      h.actions.useEntity(ORDER, 'o1', { latest: true }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(h.entityService.getEntity).toHaveBeenCalledTimes(1);
    expect(h.entityService.getEntity).toHaveBeenLastCalledWith(
      'o1',
      expect.objectContaining({ latest: true }),
    );

    // The entity is cached now, but refetch still reads from the server.
    await act(async () => {
      await view.result.current.refetch();
    });

    expect(h.entityService.getEntity).toHaveBeenCalledTimes(2);
    expect(h.entityService.getEntity).toHaveBeenLastCalledWith(
      'o1',
      expect.objectContaining({ latest: true }),
    );
  });
});
