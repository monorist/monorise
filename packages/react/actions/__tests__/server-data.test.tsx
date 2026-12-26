// @vitest-environment happy-dom

import type { Entity } from '@monorise/base';
import { act, cleanup, render } from '@testing-library/react';
import { type ReactNode, StrictMode, Suspense, lazy } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerReader } from '../../server';
import type { CoreService } from '../../services/core.service';
import { initMonoriseStore } from '../../store/monorise.store';
import type { Mutual } from '../../types/mutual.type';
import { initAppActions } from '../app.action';
import { initConfigActions } from '../config.action';
import { initCoreActions } from '../core.action';

const USER = 'user' as unknown as Entity;
const TEAM = 'team' as unknown as Entity;
const T1 = '2026-12-20T01:00:00.000Z';
const T2 = '2026-12-20T02:00:00.000Z';

const team = (name: string, entityId = 't1', updatedAt = T1) => ({
  entityType: TEAM,
  entityId,
  data: { name, slug: 'falcons' },
  createdAt: T1,
  updatedAt,
});

const link = (name: string) => ({
  byEntityType: USER,
  byEntityId: 'u1',
  mutualId: 'm1',
  mutualData: { role: 'captain' },
  mutualUpdatedAt: T1,
  ...team(name),
});

const answers = (name: string): Record<string, unknown> => ({
  '/api/core/entity/team/t1': team(name),
  '/api/core/entity/team/unique/slug/falcons': team(name),
  '/api/core/entity/team?limit=20': {
    data: [team(name), team('Hawks', 't2')],
    lastKey: 'next',
  },
  '/api/core/mutual/user/u1/team?limit=5': { entities: [link(name)] },
  '/api/core/mutual/user/u1/team/t1': link(name),
  '/api/core/tag/team/open?group=all': { entities: [team(name)] },
});

const makeReader = (body: Record<string, unknown>) => {
  const handler = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const answer = body[url.pathname + url.search];
    return answer
      ? Response.json(answer)
      : Response.json(
          { code: 'ENTITY_NOT_FOUND', message: 'Not found' },
          { status: 404 },
        );
  });
  return {
    reader: createServerReader({
      proxy: { handle: handler, basePath: '/api/core' },
    }),
  };
};

const readAll = async (name = 'Falcons') => {
  const { reader } = makeReader(answers(name));
  await Promise.all([
    reader.getEntity(TEAM, 't1'),
    reader.getEntityByUniqueField(TEAM, 'slug', 'falcons'),
    reader.listEntities(TEAM),
    reader.listMutuals(USER, TEAM, 'u1', { limit: 5 }),
    reader.getMutual(USER, TEAM, 'u1', 't1'),
    reader.listTaggedEntities(TEAM, 'open', { params: { group: 'all' } }),
  ]);
  return reader.serverData();
};

// One app: on the server, and in a browser, each has its own.
const makeApp = () => {
  const { monoriseStore: store } = initMonoriseStore();
  initConfigActions(store).setConfig({
    team: {
      name: 'team',
      displayName: 'Team',
      tags: [{ name: 'open', processor: () => [{ group: 'all' }] }],
    },
    user: { name: 'user', displayName: 'User' },
  } as never);
  const entityService = {
    getEntity: vi.fn(async (id: string) => ({ data: team('Fetched', id) })),
    getEntityByUniqueField: vi.fn(async () => ({ data: team('Fetched') })),
    listEntities: vi.fn(async () => ({ data: { data: [team('Fetched')] } })),
    listEntitiesByTag: vi.fn(async () => ({
      data: { entities: [team('Fetched')] },
    })),
    deleteEntity: vi.fn(async () => ({ data: {} })),
    createEntity: vi.fn(async () => ({ data: team('Created', 't9') })),
  };
  const mutualService = {
    listEntitiesByEntity: vi.fn(async () => ({
      data: { entities: [link('Fetched')] },
    })),
    getMutual: vi.fn(async () => ({ data: link('Fetched') })),
  };
  const actions = initCoreActions(store, initAppActions(store), {
    makeEntityService: () => entityService,
    makeMutualService: () => mutualService,
  } as unknown as CoreService);
  const calls = () =>
    [...Object.values(entityService), ...Object.values(mutualService)].reduce(
      (sum, fn) => sum + fn.mock.calls.length,
      0,
    );

  const Page = () => {
    const { entity } = actions.useEntity(TEAM, 't1');
    const { entity: bySlug } = actions.useEntityByUniqueField(
      TEAM,
      'slug',
      'falcons',
    );
    const { entities, lastKey } = actions.useEntities(TEAM);
    const { mutuals } = actions.useMutuals(USER, TEAM, 'u1', { limit: 5 });
    const { mutual } = actions.useMutual(USER, TEAM, 'u1', 't1');
    const { entities: tagged } = actions.useTaggedEntities(TEAM, 'open', {
      params: { group: 'all' },
    });
    const name = (item?: { data?: unknown }) =>
      (item?.data as { name?: string } | undefined)?.name ?? '-';
    return (
      <p>
        {[
          name(entity),
          name(bySlug),
          entities?.map(name).join('+') || '-',
          lastKey ?? '-',
          mutuals.map(name).join('+') || '-',
          (mutual?.mutualData as { role?: string })?.role ?? '-',
          tagged.map(name).join('+') || '-',
        ].join(' ')}
      </p>
    );
  };
  return { store, actions, entityService, calls, Page };
};

const FILLED =
  '<p>Falcons Falcons Hawks+Falcons next Falcons captain Falcons</p>';
const EMPTY = '<p>- - - - - - -</p>';

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

const hydrate = async (html: string, tree: ReactNode) => {
  const container = document.createElement('div');
  document.body.append(container);
  container.innerHTML = html;
  const onRecoverableError = vi.fn();
  await act(async () => {
    hydrateRoot(container, tree, { onRecoverableError });
  });
  return { container, onRecoverableError };
};

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('ServerDataProvider on the server', () => {
  it('gives data that survives JSON unchanged', async () => {
    const data = await readAll();
    expect(data.reads).toHaveLength(6);
    expect(JSON.parse(JSON.stringify(data))).toStrictEqual(data);
  });

  it('renders every read hook with the data', async () => {
    const { actions, Page } = makeApp();
    const html = renderToString(
      <actions.ServerDataProvider data={await readAll()}>
        <Page />
      </actions.ServerDataProvider>,
    );
    expect(html).toBe(FILLED);
  });

  it("never shows one visitor's data in another's page", async () => {
    const { actions, store, Page } = makeApp();
    const before = store.getState();
    renderToString(
      <actions.ServerDataProvider data={await readAll()}>
        <Page />
      </actions.ServerDataProvider>,
    );

    expect(store.getState()).toBe(before);
    expect(renderToString(<Page />)).toBe(EMPTY);
  });
});

describe('ServerDataProvider in the browser', () => {
  it('hydrates without a mismatch or a fetch', async () => {
    const consoleError = vi.spyOn(console, 'error');
    const data = await readAll();
    const { actions, store, calls, Page } = makeApp();
    const { container, onRecoverableError } = await hydrate(
      FILLED,
      <StrictMode>
        <actions.ServerDataProvider data={data}>
          <Page />
        </actions.ServerDataProvider>
      </StrictMode>,
    );
    await settle();

    expect(container.innerHTML).toBe(FILLED);
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(calls()).toBe(0);
    expect(store.getState().entity[TEAM].dataMap.has('t1')).toBe(true);
  });

  it('hydrates a late Suspense boundary after the store has moved on', async () => {
    const data = await readAll();
    const { actions, store, Page } = makeApp();
    let load: (module: { default: typeof Page }) => void = () => {};
    const Late = lazy(
      () =>
        new Promise<{ default: typeof Page }>((resolve) => {
          load = resolve;
        }),
    );
    const { container, onRecoverableError } = await hydrate(
      `<!--$-->${FILLED}<!--/$-->`,
      <actions.ServerDataProvider data={data}>
        <Suspense>
          <Late />
        </Suspense>
      </actions.ServerDataProvider>,
    );
    act(() => {
      actions.updateLocalEntity(TEAM, 't1', { name: 'Edited' } as never);
    });
    expect(store.getState().entity[TEAM].dataMap.get('t1')?.data).toMatchObject(
      { name: 'Edited' },
    );
    await act(async () => load({ default: Page }));
    await settle();

    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Edited');
  });

  it('shows the data on the first render of a client navigation', async () => {
    const consoleError = vi.spyOn(console, 'error');
    const { actions, calls, Page } = makeApp();
    const seen: string[] = [];
    const Spy = () => {
      const { entity } = actions.useEntity(TEAM, 't1');
      seen.push((entity?.data as { name: string } | undefined)?.name ?? '-');
      return null;
    };
    // A component outside, already reading the same store.
    const app = (page?: ReactNode) => (
      <>
        <Outside />
        {page}
      </>
    );
    const Outside = () => <i>{actions.useEntityState(TEAM)?.dataMap.size}</i>;
    const view = render(app());
    const data = await readAll();
    view.rerender(
      app(
        <actions.ServerDataProvider data={data}>
          <Page />
          <Spy />
        </actions.ServerDataProvider>,
      ),
    );
    await settle();

    expect(new Set(seen)).toEqual(new Set(['Falcons']));
    expect(view.container.innerHTML).toContain(FILLED);
    expect(calls()).toBe(0);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('takes new data given to a mounted provider, and keeps newer copies', async () => {
    const { actions } = makeApp();
    const Name = () => (
      <p>
        {(actions.useEntity(TEAM, 't1').entity?.data as { name: string })?.name}
      </p>
    );
    const page = async (name: string, updatedAt: string) => {
      const { reader } = makeReader({
        '/api/core/entity/team/t1': team(name, 't1', updatedAt),
      });
      await reader.getEntity(TEAM, 't1');
      return (
        <actions.ServerDataProvider data={reader.serverData()}>
          <Name />
        </actions.ServerDataProvider>
      );
    };
    const view = render(await page('First', T1));
    expect(view.container.textContent).toBe('First');
    view.rerender(await page('Second', T2));
    expect(view.container.textContent).toBe('Second');
    view.rerender(await page('Lagging', T1));
    expect(view.container.textContent).toBe('Second');
  });

  it('keeps a loaded list and a local edit', async () => {
    const { actions, Page } = makeApp();
    const view = render(<Page />);
    await settle();
    act(() => {
      actions.updateLocalEntity(TEAM, 't1', { name: 'Edited' } as never);
    });
    view.rerender(
      <actions.ServerDataProvider data={await readAll()}>
        <Page />
      </actions.ServerDataProvider>,
    );
    await settle();
    expect(view.container.textContent).toContain('Edited');
    expect(view.container.textContent).not.toContain('Hawks');
  });

  it("doesn't bring back a deleted entity when a cached page is shown again", async () => {
    const data = await readAll();
    const { actions, store, Page } = makeApp();
    const page = (
      <actions.ServerDataProvider data={data}>
        <Page />
      </actions.ServerDataProvider>
    );
    const view = render(page);
    await settle();
    view.unmount();
    await act(async () => {
      await actions.deleteEntity(TEAM, 't2');
    });
    render(page);
    await settle();
    expect(store.getState().entity[TEAM].dataMap.has('t2')).toBe(false);
  });

  it('shows an entity just created in a tag list that lags it', async () => {
    const { actions } = makeApp();
    await act(async () => {
      await actions.createEntity(TEAM, { name: 'Created' } as never);
    });
    const Tagged = () => {
      const { entities } = actions.useTaggedEntities(TEAM, 'open', {
        params: { group: 'all' },
      });
      return <p>{entities.map((entity) => entity.entityId).join(' ')}</p>;
    };
    const view = render(
      <actions.ServerDataProvider data={await readAll()}>
        <Tagged />
      </actions.ServerDataProvider>,
    );
    expect(view.container.textContent).toBe('t9 t1');
  });

  it('reads the data of nested providers', async () => {
    const { actions, calls } = makeApp();
    const one = makeReader({ '/api/core/entity/team/t1': team('Outer') });
    const two = makeReader({ '/api/core/entity/team/t2': team('Inner', 't2') });
    await one.reader.getEntity(TEAM, 't1');
    await two.reader.getEntity(TEAM, 't2');
    const Both = () => {
      const names = [
        actions.useEntity(TEAM, 't1').entity,
        actions.useEntity(TEAM, 't2').entity,
      ].map((entity) => (entity?.data as { name: string })?.name);
      return <p>{names.join(' ')}</p>;
    };
    const tree = (
      <actions.ServerDataProvider data={one.reader.serverData()}>
        <actions.ServerDataProvider data={two.reader.serverData()}>
          <Both />
        </actions.ServerDataProvider>
      </actions.ServerDataProvider>
    );
    expect(renderToString(tree)).toBe('<p>Outer Inner</p>');
    const view = render(tree);
    await settle();
    expect(view.container.textContent).toBe('Outer Inner');
    expect(calls()).toBe(0);
  });

  it('shows the same list before and after hydration when nested data differs', async () => {
    const list = async (limit: number, names: string[]) => {
      const { reader } = makeReader({
        [`/api/core/entity/team?limit=${limit}`]: {
          data: names.map((name) => team(name, name)),
          lastKey: `after-${limit}`,
        },
      });
      await reader.listEntities(TEAM, { limit });
      return reader.serverData();
    };
    const outer = await list(1, ['a']);
    const inner = await list(3, ['a', 'b', 'c']);
    const makeTree = ({ actions }: ReturnType<typeof makeApp>) => {
      const List = () => {
        const { entities, lastKey } = actions.useEntities(TEAM);
        return (
          <p>{`${entities?.map((e) => e.entityId).join('')} ${lastKey}`}</p>
        );
      };
      return (
        <actions.ServerDataProvider data={outer}>
          <actions.ServerDataProvider data={inner}>
            <List />
          </actions.ServerDataProvider>
        </actions.ServerDataProvider>
      );
    };
    const html = renderToString(makeTree(makeApp()));
    const browser = makeApp();
    const { container, onRecoverableError } = await hydrate(
      html,
      makeTree(browser),
    );
    await settle();

    expect(html).toBe('<p>a after-1</p>');
    expect(container.innerHTML).toBe(html);
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(browser.calls()).toBe(0);
  });

  it('fetches what the data leaves out', async () => {
    const { actions, entityService } = makeApp();
    const Name = () => (
      <p>
        {(actions.useEntity(TEAM, 't1').entity?.data as { name: string })?.name}
      </p>
    );
    const view = render(
      <actions.ServerDataProvider data={{ reads: [] }}>
        <Name />
      </actions.ServerDataProvider>,
    );
    await settle();
    expect(entityService.getEntity).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toBe('Fetched');
  });
});
