import {
  type ReactNode,
  createContext,
  createElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
} from 'react';
import { useStore } from 'zustand';
import type { MonoriseStore } from '../store/monorise.store';
import type { ServerData } from '../types/server-data.type';

type StoreState = ReturnType<MonoriseStore['getState']>;

/** The store as the components under a provider see it. */
export type ServerView = {
  /** What they read: the store, with server data not yet written into it. */
  getState: () => StoreState;
  /**
   * What they render with on the server and while hydrating: the server data
   * alone, whatever the store holds, so both render the same HTML.
   */
  getInitialState: () => StoreState;
  save: () => void;
};

// React leaves createContext out for server components, which may still import
// this package, for its request keys say.
const ServerViewContext = createContext?.<ServerView | null>(null);

/** Reads the store in a hook, with the server data given to a provider above. */
export const useStoreView = <T>(
  store: MonoriseStore,
  selector: (state: StoreState) => T,
): T => {
  const view = useContext(ServerViewContext);
  return useStore(
    {
      subscribe: store.subscribe,
      getState: view?.getState ?? store.getState,
      getInitialState: view?.getInitialState ?? store.getInitialState,
    } as MonoriseStore,
    selector,
  );
};

const useBrowserLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect;

export const makeServerDataProvider =
  (makeView: (data: ServerData, parent: ServerView | null) => ServerView) =>
  /**
   * Gives the hooks under it what `createServerReader` read on the server, so
   * they render with it, in the server's HTML too, and don't fetch it again.
   * On the server the data stays in this tree and never enters the shared
   * store, so one visitor's data can't reach another's page.
   */
  ({ data, children }: { data?: ServerData | null; children?: ReactNode }) => {
    const parent = useContext(ServerViewContext);
    // biome-ignore lint/correctness/useExhaustiveDependencies: makeView is fixed for each provider component
    const view = useMemo(
      () => (data ? makeView(data, parent) : parent),
      [data, parent],
    );
    // Every layout effect runs before the effects the hooks fetch in, so by
    // then the store holds the data. Effects never run on the server.
    useBrowserLayoutEffect(() => view?.save(), [view]);
    return createElement(ServerViewContext.Provider, { value: view }, children);
  };
