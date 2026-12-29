import {
  type Entity,
  defineEntity,
  defineMutual,
  mutual,
} from '@monorise/base';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { getMutualStateKey } from '../../lib/utils';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

const TASK = 'task' as unknown as Entity;
const BOARD = 'board' as unknown as Entity;
const T0 = '2026-10-27T00:00:00.000Z';
const T1 = '2026-10-27T01:00:00.000Z';

const placement = defineMutual({
  name: 'task-board',
  between: ['task', 'board'],
  data: z.object({
    role: z.string().default('viewer'),
    note: z.string().optional(),
  }),
});

const setup = (
  relationData?: Record<string, unknown>,
  lane = async () => [{ group: 'a' }],
) => {
  const { monoriseStore: store } = initMonoriseStore();
  initConfigActions(store).setConfig({
    task: defineEntity('task', {
      fields: { name: z.string().optional() },
      mutuals: {
        boardIds: mutual(placement, { data: relationData } as never),
      },
      tags: { lane },
    }),
    board: defineEntity('board', { fields: {} }),
  } as never);
  const entityService = { createEntity: vi.fn(), editEntity: vi.fn() };
  const actions = initCoreActions(store, initAppActions(store), {
    makeEntityService: () => entityService,
  } as unknown as CoreService);
  return { store, actions, entityService };
};

it.each([
  ['the defaults of a bare ID', undefined, 'b1', { role: 'viewer' }],
  [
    'what was sent, with the defaults of the rest',
    undefined,
    { id: 'b1', data: { note: 'n' } },
    { role: 'viewer', note: 'n' },
  ],
  [
    "the mutual field's own data over what was sent",
    { role: 'editor' },
    { id: 'b1', data: { role: 'viewer' } },
    { role: 'editor' },
  ],
])(
  'shows %s on the mutual of a new entity',
  async (_what, data, item, shown) => {
    const { store, actions, entityService } = setup(data);
    const key = getMutualStateKey(BOARD, 'b1', TASK);
    store.setState({
      mutual: { [key]: { dataMap: new Map(), isFirstFetched: true } },
    } as never);
    entityService.createEntity.mockResolvedValue({
      data: {
        entityType: TASK,
        entityId: 't1',
        data: {},
        createdAt: T0,
        updatedAt: T0,
      },
    });

    await actions.createEntity(TASK, { boardIds: [item] } as never);

    expect(store.getState().mutual[key].dataMap.get('t1')?.mutualData).toEqual(
      shown,
    );
  },
);

it('shows an edit in the lists of an async tag that hold the entity', async () => {
  const lane = vi.fn(async () => [{ group: 'a' }]);
  const { store, actions, entityService } = setup(undefined, lane);
  const record = (name: string, updatedAt: string) => ({
    entityType: TASK,
    entityId: 't1',
    data: { name },
    createdAt: T0,
    updatedAt,
  });
  const before = record('Before', T0);
  store.setState({
    entity: { [TASK]: { dataMap: new Map([['t1', before]]) } },
    tag: {
      'task/lane/group:a': {
        dataMap: new Map([['t1', before]]),
        isFirstFetched: true,
      },
      'task/lane/group:b': { dataMap: new Map(), isFirstFetched: true },
    },
  } as never);
  entityService.editEntity.mockResolvedValue({ data: record('After', T1) });

  await actions.editEntity(TASK, 't1', { name: 'After' } as never);

  const { tag } = store.getState();
  expect(tag['task/lane/group:a'].dataMap.get('t1')?.data).toEqual({
    name: 'After',
  });
  expect(tag['task/lane/group:b'].dataMap.size).toBe(0);

  await actions.editEntity(TASK, 't1', { name: 'Again' } as never);
  expect(lane.mock.calls.length).toBeLessThanOrEqual(1);
});
