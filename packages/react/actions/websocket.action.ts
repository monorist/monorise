import type { CreatedEntity, Entity } from '@monorise/base';
import { useCallback, useEffect, useRef, useState } from 'react';
import { produce } from 'immer';
import { removeFromSearchResults, updateSearchResult } from '../lib/search';
import { parseMutualStateKey } from '../lib/utils';
import type { MonoriseStore } from '../store/monorise.store';
import type {
  ConnectionState,
  ServerMessage,
  WebSocketAuth,
  WebSocketManager,
} from '../websocket';

export interface UseEntitySocketReturn<T extends Entity> {
  entities: CreatedEntity<T>[];
  isLoading: boolean;
  isFetchingMore: boolean;
  isSubscribed: boolean;
  error: Error | null;
  isRefreshing: boolean;
  fetchMore: () => Promise<void>;
  hasMore: boolean;
}

export interface UseMutualSocketReturn<T extends Entity> {
  mutuals: unknown[];
  isLoading: boolean;
  isFetchingMore: boolean;
  isSubscribed: boolean;
  error: Error | null;
  isRefreshing: boolean;
  fetchMore: () => Promise<void>;
  hasMore: boolean;
}

export interface UseEntityFeedOptions {
  entityType: Entity;
  entityId: string;
  ticketEndpoint?: string;
}

export interface UseEntityFeedReturn {
  isConnected: boolean;
  error: { code: string; message: string } | null;
}

let globalWsManager: WebSocketManager | null = null;
let wsEndpoint: string | undefined;

/**
 * Start the shared socket behind `useEntitySocket`, `useMutualSocket` and
 * `useEphemeralSocket`. Pass `{ getTicket }` to connect with a fresh ticket
 * from your server route each time; its grants say what these hooks may
 * subscribe to. A string token is refused unless the deployment allows
 * unverified tokens.
 */
export const initializeWebSocketManager = (
  WebSocketManagerClass: typeof WebSocketManager,
  endpoint: string,
  auth?: WebSocketAuth,
) => {
  if (globalWsManager) return globalWsManager;

  wsEndpoint = endpoint;
  globalWsManager = new WebSocketManagerClass(endpoint, auth || '');
  globalWsManager.connect();

  return globalWsManager;
};

export const getWebSocketManager = () => globalWsManager;

export const initWebSocketActions = (
  monoriseStore: MonoriseStore,
  httpActions?: {
    listEntities: <T extends Entity>(
      entityType: T,
      params?: { limit?: number; lastKey?: string },
    ) => Promise<{ data: CreatedEntity<T>[]; lastKey?: string }>;
    listEntitiesByEntity: <B extends Entity, T extends Entity>(
      byEntityType: B,
      byEntityId: string,
      entityType: T,
      params?: { limit?: number; lastKey?: string },
    ) => Promise<{ entities: unknown[]; lastKey?: string }>;
  },
) => {
  const useEntitySocket = <T extends Entity>(
    entityType: T,
    opts: { limit?: number; skipInitialFetch?: boolean } = {},
  ): UseEntitySocketReturn<T> => {
    const { limit = 20, skipInitialFetch = false } = opts;
    const [isLoading, setIsLoading] = useState(!skipInitialFetch);
    const [isFetchingMore, setIsFetchingMore] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isSubscribed, setIsSubscribed] = useState(false);
    const [error, setError] = useState<Error | null>(null);
    const [hasMore, setHasMore] = useState(true);
    const lastKeyRef = useRef<string | undefined>(undefined);
    const isFirstFetchRef = useRef(true);

    const entities = monoriseStore((state) => {
      const entityState = state.entity[entityType];
      return Array.from(entityState?.dataMap?.values() || []);
    });

    const fetchData = async (type: 'initial' | 'more' | 'refresh') => {
      if (!httpActions) return;
      if (type === 'more') {
        setIsFetchingMore(true);
      } else if (type === 'refresh') {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      setError(null);

      try {
        const fetchLastKey = type === 'refresh' ? undefined : lastKeyRef.current;
        const result = await httpActions.listEntities(entityType, {
          limit,
          lastKey: fetchLastKey,
        });

        monoriseStore.setState(
          produce((state) => {
            if (type === 'refresh') {
              state.entity[entityType as unknown as string].dataMap.clear();
            }
            for (const entity of result.data) {
              state.entity[entityType as unknown as string].dataMap.set(entity.entityId, entity);
            }
            state.entity[entityType as unknown as string].isFirstFetched = true;
            state.entity[entityType as unknown as string].lastKey = result.lastKey;
          }),
        );

        lastKeyRef.current = result.lastKey;
        setHasMore(!!result.lastKey);
      } catch (err) {
        setError(err instanceof Error ? err : new Error('Failed to fetch'));
      } finally {
        setIsLoading(false);
        setIsFetchingMore(false);
        setIsRefreshing(false);
      }
    };

    useEffect(() => {
      if (skipInitialFetch) return;
      fetchData('initial');
    }, [entityType, limit, skipInitialFetch]);

    useEffect(() => {
      if (!globalWsManager) {
        setIsSubscribed(false);
        return;
      }

      const subKey = globalWsManager.subscribeEntityType(entityType as unknown as string);
      setIsSubscribed(true);

      let wasConnected = false;
      const unsubscribeState = globalWsManager.onStateChange((state) => {
        if (state === 'connected' && wasConnected === false && !isFirstFetchRef.current) {
          fetchData('refresh');
        }
        wasConnected = state === 'connected';
        isFirstFetchRef.current = false;
      });

      const unsubscribeMessage = globalWsManager.onMessage(
        (msg: ServerMessage) => {
          if (
            msg.type === 'entity.created' ||
            msg.type === 'entity.updated' ||
            msg.type === 'entity.deleted'
          ) {
            const payload = msg.payload as {
              entityType: string;
              entityId: string;
              data?: CreatedEntity<T>;
            };

            if (payload.entityType !== (entityType as unknown as string)) return;

            if (msg.type === 'entity.created' || msg.type === 'entity.updated') {
              if (payload.data) {
                monoriseStore.setState(
                  produce((state) => {
                    const key = entityType as unknown as string;
                    if (!state.entity[key]) {
                      state.entity[key] = { dataMap: new Map(), isFirstFetched: false, lastKey: undefined };
                    }
                    state.entity[key].dataMap.set(
                      payload.entityId,
                      payload.data!,
                    );
                    updateSearchResult(
                      state,
                      entityType,
                      payload.data as CreatedEntity<Entity>,
                    );
                  }),
                );
              }
            } else if (msg.type === 'entity.deleted') {
              monoriseStore.setState(
                produce((state) => {
                  const key = entityType as unknown as string;
                  if (state.entity[key]?.dataMap) {
                    state.entity[key].dataMap.delete(payload.entityId);
                  }
                  removeFromSearchResults(state, entityType, payload.entityId);
                }),
              );
            }
          }
        },
      );

      return () => {
        globalWsManager?.unsubscribeEntityType(subKey);
        unsubscribeState();
        unsubscribeMessage();
        setIsSubscribed(false);
      };
    }, [entityType]);

    const fetchMore = async () => {
      if (!hasMore || isFetchingMore) return;
      await fetchData('more');
    };

    return {
      entities,
      isLoading,
      isFetchingMore,
      isSubscribed,
      error,
      isRefreshing,
      fetchMore,
      hasMore,
    };
  };

  const useMutualSocket = <B extends Entity, T extends Entity>(
    byEntityType: B,
    byEntityId: string | undefined,
    mutualEntityType: T,
    opts: { limit?: number; skipInitialFetch?: boolean } = {},
  ): UseMutualSocketReturn<T> => {
    const { limit = 20, skipInitialFetch = false } = opts;
    const [isLoading, setIsLoading] = useState(
      !skipInitialFetch && !!byEntityId,
    );
    const [isFetchingMore, setIsFetchingMore] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isSubscribed, setIsSubscribed] = useState(false);
    const [error, setError] = useState<Error | null>(null);
    const [hasMore, setHasMore] = useState(true);
    const lastKeyRef = useRef<string | undefined>(undefined);
    const isFirstFetchRef = useRef(true);

    const mutualKey = byEntityId
      ? `${byEntityType}/${byEntityId}/${mutualEntityType}`
      : '';

    const mutuals = monoriseStore((state) => {
      return Array.from(state.mutual[mutualKey]?.dataMap?.values() || []);
    });

    const fetchData = async (type: 'initial' | 'more' | 'refresh') => {
      if (!byEntityId || !httpActions) return;

      if (type === 'more') {
        setIsFetchingMore(true);
      } else if (type === 'refresh') {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      setError(null);

      try {
        const fetchLastKey = type === 'refresh' ? undefined : lastKeyRef.current;
        const result = await httpActions.listEntitiesByEntity(
          byEntityType,
          byEntityId,
          mutualEntityType,
          { limit, lastKey: fetchLastKey },
        );

        monoriseStore.setState(
          produce((state) => {
            if (!state.mutual[mutualKey]) {
              state.mutual[mutualKey] = {
                dataMap: new Map(),
                isFirstFetched: true,
                lastKey: undefined as unknown as string,
              };
            }
            if (type === 'refresh') {
              state.mutual[mutualKey].dataMap.clear();
            }
            for (const entity of result.entities) {
              const e = entity as any;
              state.mutual[mutualKey].dataMap.set(e.entityId, entity);
            }
            state.mutual[mutualKey].lastKey = result.lastKey;
          }),
        );

        lastKeyRef.current = result.lastKey;
        setHasMore(!!result.lastKey);
      } catch (err) {
        setError(err instanceof Error ? err : new Error('Failed to fetch'));
      } finally {
        setIsLoading(false);
        setIsFetchingMore(false);
        setIsRefreshing(false);
      }
    };

    useEffect(() => {
      if (skipInitialFetch || !byEntityId) {
        setIsLoading(false);
        return;
      }
      lastKeyRef.current = undefined;
      setHasMore(true);
      isFirstFetchRef.current = true;
      fetchData('initial');
    }, [byEntityType, byEntityId, mutualEntityType, limit, skipInitialFetch]);

    useEffect(() => {
      if (!globalWsManager || !byEntityId) {
        setIsSubscribed(false);
        return;
      }

      const subKey = globalWsManager.subscribeMutualType(
        byEntityType as unknown as string,
        byEntityId,
        mutualEntityType as unknown as string,
      );
      setIsSubscribed(true);

      let wasConnected = false;
      const unsubscribeState = globalWsManager.onStateChange((state) => {
        if (state === 'connected' && wasConnected === false && !isFirstFetchRef.current) {
          fetchData('refresh');
        }
        wasConnected = state === 'connected';
        isFirstFetchRef.current = false;
      });

      const unsubscribeMessage = globalWsManager.onMessage(
        (msg: ServerMessage) => {
          if (
            msg.type === 'mutual.created' ||
            msg.type === 'mutual.updated' ||
            msg.type === 'mutual.deleted'
          ) {
            const payload = msg.payload as {
              byEntityType: string;
              byEntityId: string;
              mutualEntityType: string;
              entityId: string;
              data?: unknown;
            };

            if (
              payload.byEntityType !== (byEntityType as unknown as string) ||
              payload.byEntityId !== byEntityId ||
              payload.mutualEntityType !== (mutualEntityType as unknown as string)
            ) {
              return;
            }

            if (
              msg.type === 'mutual.created' ||
              msg.type === 'mutual.updated'
            ) {
              if (payload.data) {
                monoriseStore.setState(
                  produce((state) => {
                    if (!state.mutual[mutualKey]) {
                      state.mutual[mutualKey] = {
                        dataMap: new Map(),
                        isFirstFetched: true,
                        lastKey: undefined as unknown as string,
                      };
                    }
                    state.mutual[mutualKey].dataMap.set(
                      payload.entityId,
                      payload.data!,
                    );
                  }),
                );
              }
            } else if (msg.type === 'mutual.deleted') {
              monoriseStore.setState(
                produce((state) => {
                  state.mutual[mutualKey]?.dataMap.delete(payload.entityId);
                }),
              );
            }
          }
        },
      );

      return () => {
        globalWsManager?.unsubscribeMutualType(subKey);
        unsubscribeState();
        unsubscribeMessage();
        setIsSubscribed(false);
      };
    }, [byEntityType, byEntityId, mutualEntityType, mutualKey]);

    const fetchMore = async () => {
      if (!hasMore || isFetchingMore) return;
      await fetchData('more');
    };

    return {
      mutuals,
      isLoading,
      isFetchingMore,
      isSubscribed,
      error,
      isRefreshing,
      fetchMore,
      hasMore,
    };
  };

  const useEphemeralSocket = <T = unknown>(
    channel: string | undefined,
    opts?: {
      onMessage?: (data: T, senderId?: string) => void;
    },
  ): {
    isSubscribed: boolean;
    send: (data: T) => void;
  } => {
    const [isSubscribed, setIsSubscribed] = useState(false);

    useEffect(() => {
      if (!globalWsManager || !channel) {
        setIsSubscribed(false);
        return;
      }

      const subKey = globalWsManager.subscribeEphemeral(channel);
      setIsSubscribed(true);

      const unsubscribeMessage = globalWsManager.onMessage(
        (msg: ServerMessage) => {
          if (msg.type === 'ephemeral') {
            const payload = msg.payload as {
              channel: string;
              data: T;
              senderId?: string;
            };
            if (payload.channel !== channel) return;
            opts?.onMessage?.(payload.data, payload.senderId);
          }
        },
      );

      return () => {
        globalWsManager?.unsubscribeEphemeral(subKey);
        unsubscribeMessage();
        setIsSubscribed(false);
      };
    }, [channel]);

    const send = useCallback(
      (data: T) => {
        if (!globalWsManager || !channel) return;
        globalWsManager.sendEphemeral(channel, data);
      },
      [channel],
    );

    return { isSubscribed, send };
  };

  /**
   * Subscribe to an entity's real-time feed.
   *
   * Fetches a ticket (via ticketEndpoint or default monorise route through catch-all proxy),
   * establishes a WebSocket connection, and auto-updates entity/mutual stores.
   * Handles ticket refresh and auto-resync on reconnect.
   *
   * @example
   * ```tsx
   * // Internal app (uses catch-all proxy)
   * useEntityFeed({ entityType: Entity.USER, entityId: userId });
   *
   * // Client-facing app (custom auth endpoint)
   * useEntityFeed({ entityType: Entity.USER, entityId: userId, ticketEndpoint: '/api/ws/ticket' });
   * ```
   */
  const useEntityFeed = (opts: UseEntityFeedOptions): UseEntityFeedReturn => {
    const { entityType, entityId, ticketEndpoint } = opts;
    const [isConnected, setIsConnected] = useState(false);
    const [error, setError] = useState<{ code: string; message: string } | null>(null);
    const refreshTimerRef = useRef<NodeJS.Timeout | null>(null);
    const hasConnectedOnceRef = useRef(false);

    /**
     * Refill the mutual lists this feed's subject already has loaded.
     *
     * Deliberately only refetches slices that were fetched before
     * (`isFirstFetched`): a reconnect should close gaps in what the caller is
     * already showing, not start pulling lists nobody asked for. Single-mutual
     * entries (those with a trailing entityId) are skipped -- they are one row,
     * not a paginated list.
     */
    const resyncFromHttp = async () => {
      if (!httpActions) return;
      const snapshot = monoriseStore.getState();
      const keys = Object.keys(snapshot.mutual ?? {});

      for (const key of keys) {
        const parsed = parseMutualStateKey(key);
        if (parsed.entityId) continue;
        if (parsed.byEntityId !== entityId) continue;
        if (!snapshot.mutual[key]?.isFirstFetched) continue;

        try {
          const result = await httpActions.listEntitiesByEntity(
            parsed.byEntity,
            parsed.byEntityId as string,
            parsed.entity,
          );
          if (!isMountedRef.current) return;
          monoriseStore.setState(
            produce((draft) => {
              const slice = draft.mutual[key];
              if (!slice) return;
              slice.dataMap.clear();
              for (const mutual of result.entities as {
                entityId: string;
              }[]) {
                slice.dataMap.set(mutual.entityId, mutual);
              }
              slice.lastKey = result.lastKey;
            }),
          );
        } catch {
          // A failed refill leaves the existing rows in place, which is the
          // safer of the two wrong answers.
        }
      }
    };
    const wsManagerRef = useRef<WebSocketManager | null>(null);
    const isMountedRef = useRef(true);
    const connectingRef = useRef(false);
    const reconnectCountRef = useRef(0);
    const connectRef = useRef<() => void>(() => {});
    const lastConnectedAtRef = useRef(0);

    const fetchTicket = useCallback(async () => {
      try {
        const url = ticketEndpoint
          || `/api/core/ws/ticket/${entityType}/${entityId}`;

        const fetchOpts: RequestInit = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        };

        // Only send body for custom endpoints (default route gets params from URL)
        if (ticketEndpoint) {
          fetchOpts.body = JSON.stringify({ entityType, entityId });
        }

        const response = await fetch(url, fetchOpts);

        if (response.status === 401 || response.status === 403) {
          return { error: { code: 'TICKET_UNAUTHORIZED', message: 'Unauthorized' } };
        }

        if (!response.ok) {
          return { error: { code: 'TICKET_FAILED', message: `HTTP ${response.status}` } };
        }

        const data = await response.json();
        return { data: data as { ticket: string; wsUrl: string; expiresIn: number } };
      } catch (err) {
        return { error: { code: 'TICKET_FAILED', message: (err as Error).message } };
      }
    }, [entityType, entityId, ticketEndpoint]);

    const connectWithTicket = useCallback(async () => {
      if (connectingRef.current) return;
      connectingRef.current = true;

      // Retry ticket fetch with backoff
      let result: Awaited<ReturnType<typeof fetchTicket>> | null = null;
      const maxRetries = 3;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        result = await fetchTicket();

        if (!isMountedRef.current) {
          connectingRef.current = false;
          return;
        }

        if (!result.error) break;

        // Don't retry auth errors
        if (result.error.code === 'TICKET_UNAUTHORIZED') break;

        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
          if (!isMountedRef.current) {
            connectingRef.current = false;
            return;
          }
        }
      }

      if (result!.error) {
        setError(result!.error);
        setIsConnected(false);
        connectingRef.current = false;
        return;
      }

      setError(null);
      const { ticket, wsUrl, expiresIn } = result!.data!;
      // Disconnect existing connection
      if (wsManagerRef.current) {
        wsManagerRef.current.disconnect();
      }

      const { WebSocketManager: WsManagerClass } = await import('../websocket');

      const wsUrlWithTicket = `${wsUrl}?ticket=${encodeURIComponent(ticket)}`;
      const manager = new WsManagerClass(wsUrlWithTicket, '');
      manager.disableAutoReconnect = true;
      // Deliberately NOT assigned to `globalWsManager`. That global is the
      // shared socket behind `useEntitySocket`/`useMutualSocket` and the public
      // `getWebSocketManager()`. This one is a different connection: ticket
      // -scoped, feed-only, with auto-reconnect disabled. Pointing the shared
      // accessor at it makes those hooks subscribe on the wrong socket while
      // this hook is mounted, and leaves them holding a disconnected manager
      // after it unmounts, since cleanup only clears the local ref.
      wsManagerRef.current = manager;

      manager.onStateChange((state: ConnectionState) => {
        if (!isMountedRef.current) return;
        // Ignore events from old managers (stale callbacks)
        if (wsManagerRef.current !== manager) return;

        if (state === 'connected') {
          connectingRef.current = false;
          reconnectCountRef.current = 0;
          lastConnectedAtRef.current = Date.now();
          setIsConnected(true);
          setError(null);

          // Broadcasts sent while the socket was down are gone -- the server
          // does not replay them -- so a reconnect has to refill from HTTP or
          // the stores silently keep stale rows. Skipped on the FIRST connect,
          // where whatever loaded the list has already fetched it.
          if (hasConnectedOnceRef.current) {
            void resyncFromHttp();
          }
          hasConnectedOnceRef.current = true;
        } else if (state === 'disconnected') {
          connectingRef.current = false;
          setIsConnected(false);

          // Only auto-reconnect if we were connected for >5s (stable connection)
          // and haven't exceeded max reconnect attempts
          // `hasConnectedOnceRef` is load-bearing here, not belt-and-braces:
          // `lastConnectedAtRef` starts at 0, so `Date.now() - 0` is ~1.8e12
          // and the >5s test passes for a socket that never opened -- burning
          // all five reconnect attempts on exactly the first-connect failure
          // this guard exists to suppress.
          const wasStable =
            hasConnectedOnceRef.current &&
            Date.now() - lastConnectedAtRef.current > 5000;
          if (wasStable && reconnectCountRef.current < 5) {
            reconnectCountRef.current++;
            const delay = 2000 * Math.pow(2, reconnectCountRef.current - 1);
            setTimeout(() => {
              if (isMountedRef.current && !connectingRef.current) {
                connectRef.current();
              }
            }, delay);
          }
        }
      });

      // Route feed messages into stores
      manager.onMessage((msg: ServerMessage) => {
        if (!isMountedRef.current) return;

        if (msg.type === 'entity.created' || msg.type === 'entity.updated') {
          const payload = msg.payload as {
            entityType: string;
            entityId: string;
            data?: any;
          };
          if (payload.data) {
            monoriseStore.setState(
              produce((state) => {
                const key = payload.entityType;
                if (!state.entity[key]) {
                  state.entity[key] = { dataMap: new Map(), isFirstFetched: false, lastKey: undefined };
                }
                state.entity[key].dataMap.set(payload.entityId, payload.data);
                updateSearchResult(
                  state,
                  key as unknown as Entity,
                  payload.data,
                );
              }),
            );
          }
        } else if (msg.type === 'entity.deleted') {
          const payload = msg.payload as { entityType: string; entityId: string };
          monoriseStore.setState(
            produce((state) => {
              state.entity[payload.entityType]?.dataMap?.delete(payload.entityId);
              removeFromSearchResults(
                state,
                payload.entityType as unknown as Entity,
                payload.entityId,
              );
            }),
          );
        } else if (msg.type === 'mutual.created' || msg.type === 'mutual.updated') {
          const payload = msg.payload as {
            byEntityType: string;
            byEntityId: string;
            mutualEntityType: string;
            entityId: string;
            data?: any;
          };
          if (payload.data) {
            const mutualKey = `${payload.byEntityType}/${payload.byEntityId}/${payload.mutualEntityType}`;
            monoriseStore.setState(
              produce((state) => {
                if (!state.mutual[mutualKey]) {
                  state.mutual[mutualKey] = { dataMap: new Map(), isFirstFetched: false, lastKey: undefined };
                }
                state.mutual[mutualKey].dataMap.set(payload.entityId, payload.data);
              }),
            );
          }
        } else if (msg.type === 'mutual.deleted') {
          const payload = msg.payload as {
            byEntityType: string;
            byEntityId: string;
            mutualEntityType: string;
            entityId: string;
          };
          const mutualKey = `${payload.byEntityType}/${payload.byEntityId}/${payload.mutualEntityType}`;
          monoriseStore.setState(
            produce((state) => {
              state.mutual[mutualKey]?.dataMap?.delete(payload.entityId);
            }),
          );
        }
      });

      manager.connect();

      // Schedule proactive ticket refresh
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
      }
      const refreshMs = Math.max((expiresIn - 120) * 1000, 60000); // refresh 2 min before expiry, minimum 1 min
      refreshTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) {
          connectRef.current();
        }
      }, refreshMs);
    }, [fetchTicket]);

    connectRef.current = connectWithTicket;

    useEffect(() => {
      isMountedRef.current = true;

      if (entityId) {
        connectRef.current();
      }

      // Detect wake from sleep using periodic check
      let lastCheckTime = Date.now();
      const sleepCheckInterval = setInterval(() => {
        const now = Date.now();
        const elapsed = now - lastCheckTime;
        lastCheckTime = now;

        if (elapsed > 30000 && wsManagerRef.current) {
          wsManagerRef.current.disconnect();
          wsManagerRef.current = null;
          connectingRef.current = false;
          reconnectCountRef.current = 0;
          connectRef.current();
        }
      }, 5000);

      // Reconnect when network comes back online
      const handleOnline = () => {
        if (!isMountedRef.current) return;
        if (wsManagerRef.current?.getState() === 'connected') return;
        if (connectingRef.current) return;
        reconnectCountRef.current = 0;
        connectRef.current();
      };
      window.addEventListener('online', handleOnline);

      return () => {
        isMountedRef.current = false;
        clearInterval(sleepCheckInterval);
        window.removeEventListener('online', handleOnline);
        if (refreshTimerRef.current) {
          clearTimeout(refreshTimerRef.current);
        }
        if (wsManagerRef.current) {
          wsManagerRef.current.disconnect();
          wsManagerRef.current = null;
        }
      };
    }, [entityType, entityId]);

    return { isConnected, error };
  };

  return {
    useEntitySocket,
    useMutualSocket,
    useEphemeralSocket,
    useEntityFeed,
  };
};

export type WebSocketActions = ReturnType<typeof initWebSocketActions>;
