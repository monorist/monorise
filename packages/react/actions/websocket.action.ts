import type { CreatedEntity, Entity } from '@monorise/base';
import { useCallback, useEffect, useRef, useState } from 'react';
import { produce } from 'immer';
import { removeFromSearchResults, updateSearchResult } from '../lib/search';
import { getMutualStateKey, parseMutualStateKey } from '../lib/utils';
import { useStoreView } from '../lib/server-view';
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
  /**
   * Called each time the feed connects, after it has started refilling the
   * relationship lists it follows. The server doesn't replay broadcasts, so
   * use it to refetch anything else you show that the feed updates, such as
   * a `useEntities` list. `isReconnect` is false on the first connect. Not
   * called when a ticket renewal takes over from a socket that was still
   * open, since nothing was missed.
   */
  onConnected?: (info: { isReconnect: boolean }) => void;
}

export interface UseEntityFeedReturn {
  isConnected: boolean;
  error: { code: string; message: string } | null;
  /**
   * Try to connect again now, with a fresh ticket and a fresh count of
   * attempts, for example from a "Retry" button after `RECONNECT_GAVE_UP`.
   * Does nothing while connected or connecting.
   */
  reconnect: () => void;
}

// A feed's reconnects in a row before it gives up, and how long a connection
// must stay up to count as recovered.
const MAX_RECONNECTS = 5;
const STABLE_AFTER_MS = 5000;
// How long a feed whose socket is still open waits to renew its ticket again.
const RENEW_RETRY_MS = 60_000;
// The most ephemeral sends a feed holds while it has no live socket.
const MAX_HELD_SENDS = 100;

// A relationship whose data carries `expiresAt` has been deleted: deleting
// one sets it, the server's reads leave it out, and so must the store. A
// server from before deletes were broadcast as such sends it as
// `mutual.updated`, with that data.
const isDeletedLink = (data: unknown) =>
  (data as { expiresAt?: unknown } | null | undefined)?.expiresAt != null;

// A deleted relationship leaves its list, and the slot `useMutual` keeps it
// in when read on its own (`getMutualStateKey` with the entity ID).
// biome-ignore lint/suspicious/noExplicitAny: an immer draft of the store
const dropLink = (state: any, mutualKey: string, entityId: string) => {
  state.mutual[mutualKey]?.dataMap?.delete(entityId);
  delete state.mutual[`${mutualKey}/${entityId}`];
};

let globalWsManager: WebSocketManager | null = null;
let wsEndpoint: string | undefined;

/**
 * The ephemeral side of each mounted `useEntityFeed`'s connection, most
 * recently mounted last. With no shared socket, `useEphemeralSocket` uses the
 * last one, so an app with a feed needs no second socket. Kept apart from
 * `globalWsManager`: the entity and relationship hooks must not subscribe on
 * a feed's socket.
 */
type FeedEphemeral = {
  subscribe: (
    channel: string,
    handler: (data: unknown, senderId?: string) => void,
  ) => () => void;
  send: (channel: string, data: unknown) => void;
};
const feedEphemerals: FeedEphemeral[] = [];
const feedEphemeralListeners = new Set<() => void>();
const announceFeeds = () => {
  for (const listener of feedEphemeralListeners) listener();
};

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
    /**
     * An entity event's copy is a server copy: remembered, and stored only as
     * the newest copy, so a lagging read after it doesn't replace it.
     */
    receiveServerCopy?: <C extends CreatedEntity<Entity>>(
      entityType: Entity,
      copy: C,
      cached?: C,
    ) => C;
    /**
     * A relationship event's record, on a draft of the store. When it says
     * which version of its entity its data is (`dataUpdatedAt`), that's a
     * server copy too: remembered, and cached in place of an older copy.
     * Returns the record to keep, with a newer copy's data.
     */
    receiveLinkedCopy?: <M>(
      // biome-ignore lint/suspicious/noExplicitAny: an immer draft of the store
      state: any,
      entityType: Entity,
      record: M,
    ) => M;
    /** An entity was deleted. Called before the store drops it. */
    noteDelete?: (entityType: Entity, entityId: string) => void;
    /** Whether a copy is of an entity deleted a moment ago, which it lags. */
    isDeletedCopy?: (
      entityType: Entity,
      copy: { entityId: string; createdAt?: string },
    ) => boolean;
    listEntities: <T extends Entity>(
      entityType: T,
      params?: { limit?: number; lastKey?: string },
    ) => Promise<{ data: CreatedEntity<T>[]; lastKey?: string }>;
    /**
     * A forced page-one read of a relationship list, as `useMutuals`' own
     * `refetch` does. The feed refills the lists it follows with it.
     */
    refetchMutuals?: <B extends Entity, T extends Entity>(
      byEntityType: B,
      entityType: T,
      byEntityId: string,
    ) => Promise<unknown>;
    listEntitiesByEntity: <B extends Entity, T extends Entity>(
      byEntityType: B,
      byEntityId: string,
      entityType: T,
      params?: { limit?: number; lastKey?: string },
    ) => Promise<{ entities: unknown[]; lastKey?: string }>;
  },
) => {
  // An entity event's copy, as the core actions keep it: remembered, and the
  // newest copy to store. As it arrived without them.
  const keepServerCopy = <C extends CreatedEntity<Entity>>(
    entityType: Entity,
    copy: C,
    cached?: C,
  ): C => httpActions?.receiveServerCopy?.(entityType, copy, cached) ?? copy;
  // A relationship event's record, as the core actions keep it. As it arrived
  // without them.
  const keepLinkedCopy = <M,>(
    // biome-ignore lint/suspicious/noExplicitAny: an immer draft of the store
    state: any,
    entityType: string,
    record: M,
  ): M =>
    httpActions?.receiveLinkedCopy?.(
      state,
      entityType as unknown as Entity,
      record,
    ) ?? record;

  const isDeletedCopy = (entityType: Entity, copy: CreatedEntity<Entity>) =>
    httpActions?.isDeletedCopy?.(entityType, copy) ?? false;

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

    const entities = useStoreView(monoriseStore, (state) => {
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

        // Server copies, kept only as the newest: a list read after a live
        // event, as on a reconnect, can lag it. Judged against the copies
        // cached before a refresh clears them.
        const cached = monoriseStore.getState().entity[entityType]?.dataMap;
        const rows = result.data as CreatedEntity<Entity>[];
        const kept = rows
          .filter((entity) => !isDeletedCopy(entityType, entity))
          .map((entity) =>
            keepServerCopy(
              entityType,
              entity,
              cached?.get(entity.entityId) as CreatedEntity<Entity> | undefined,
            ),
          );

        monoriseStore.setState(
          produce((state) => {
            state.entity[entityType as unknown as string] ??= { dataMap: new Map() };
            if (type === 'refresh') {
              state.entity[entityType as unknown as string].dataMap.clear();
            }
            for (const entity of kept) {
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
              // An update can arrive after the delete it came before.
              if (
                payload.data &&
                !(
                  msg.type === 'entity.updated' &&
                  isDeletedCopy(entityType, payload.data)
                )
              ) {
                monoriseStore.setState(
                  produce((state) => {
                    const key = entityType as unknown as string;
                    if (!state.entity[key]) {
                      state.entity[key] = { dataMap: new Map(), isFirstFetched: false, lastKey: undefined };
                    }
                    const kept = keepServerCopy(
                      entityType,
                      payload.data as CreatedEntity<Entity>,
                      state.entity[key].dataMap.get(payload.entityId),
                    );
                    state.entity[key].dataMap.set(payload.entityId, kept);
                    updateSearchResult(
                      state,
                      entityType,
                      kept as CreatedEntity<Entity>,
                    );
                  }),
                );
              }
            } else if (msg.type === 'entity.deleted') {
              httpActions?.noteDelete?.(entityType, payload.entityId);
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

    const mutuals = useStoreView(monoriseStore, (state) => {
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
              if (isDeletedLink(payload.data)) {
                monoriseStore.setState(
                  produce((state) => {
                    dropLink(state, mutualKey, payload.entityId);
                  }),
                );
              } else if (payload.data) {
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
                      keepLinkedCopy(
                        state,
                        payload.mutualEntityType,
                        payload.data!,
                      ),
                    );
                  }),
                );
              }
            } else if (msg.type === 'mutual.deleted') {
              monoriseStore.setState(
                produce((state) => {
                  dropLink(state, mutualKey, payload.entityId);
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
    // The latest handler, so a re-render's handler is the one called.
    const onMessageRef = useRef(opts?.onMessage);
    onMessageRef.current = opts?.onMessage;
    // The feed connection in use, when there's no shared socket.
    const feedRef = useRef<FeedEphemeral | undefined>(undefined);

    useEffect(() => {
      if (!channel) {
        setIsSubscribed(false);
        return;
      }

      if (!globalWsManager) {
        // No shared socket: the most recently mounted feed's connection,
        // followed as feeds mount and unmount. A child's effects run before
        // its parent's, so the feed often mounts after this.
        let attached: FeedEphemeral | undefined;
        let detach: (() => void) | undefined;
        const follow = () => {
          const feed = feedEphemerals[feedEphemerals.length - 1];
          if (feed === attached) return;
          detach?.();
          detach = undefined;
          attached = feed;
          feedRef.current = feed;
          if (feed) {
            detach = feed.subscribe(channel, (data, senderId) =>
              onMessageRef.current?.(data as T, senderId),
            );
          }
          setIsSubscribed(!!feed);
        };
        follow();
        feedEphemeralListeners.add(follow);
        return () => {
          feedEphemeralListeners.delete(follow);
          detach?.();
          feedRef.current = undefined;
          setIsSubscribed(false);
        };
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
            onMessageRef.current?.(payload.data, payload.senderId);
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
        if (!channel) return;
        if (globalWsManager) {
          globalWsManager.sendEphemeral(channel, data);
          return;
        }
        feedRef.current?.send(channel, data);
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

    // The entity types the ticket's feed follows, as the ticket answered.
    const feedTypesRef = useRef<string[] | undefined>(undefined);
    const onConnectedRef = useRef(opts.onConnected);
    onConnectedRef.current = opts.onConnected;

    /**
     * Refill the loaded relationship lists this feed updates.
     *
     * The server doesn't replay broadcasts, so a change made before the socket
     * opened, or while it was down, is only seen by reading again. A list is
     * refilled when it was fetched before (`isFirstFetched`) and the feed can
     * update it: it's keyed by the feed's own entity, or it lists a type the
     * ticket's feed follows (`feedTypes`), so a change to a linked record
     * reaches it. Only plain lists are refilled, single links, chain queries
     * and lists under a custom key aren't. Each refill is the same forced
     * page-one read as `useMutuals`' `refetch`.
     */
    const resyncFromHttp = async () => {
      const refetchMutuals = httpActions?.refetchMutuals;
      if (!refetchMutuals) return;
      const snapshot = monoriseStore.getState();
      const feedTypes = feedTypesRef.current;
      const refills: Promise<unknown>[] = [];

      for (const key of Object.keys(snapshot.mutual ?? {})) {
        const parsed = parseMutualStateKey(key);
        if (parsed.entityId || parsed.chainEntityQuery) continue;
        if (!parsed.byEntityId || !snapshot.mutual[key]?.isFirstFetched) continue;
        if (
          getMutualStateKey(parsed.byEntity, parsed.byEntityId, parsed.entity) !==
          key
        ) {
          continue;
        }
        const followed =
          parsed.byEntityId === entityId ||
          (feedTypes ?? []).includes(parsed.entity as unknown as string);
        if (!followed) continue;

        refills.push(
          refetchMutuals(parsed.byEntity, parsed.entity, parsed.byEntityId).catch(
            () => {
              // A failed refill leaves the existing rows in place, which is
              // the safer of the two wrong answers.
            },
          ),
        );
      }
      await Promise.all(refills);
    };
    const wsManagerRef = useRef<WebSocketManager | null>(null);
    // A ticket renewal's socket, until it opens and takes over from the one
    // in wsManagerRef, which keeps delivering meanwhile.
    const renewalRef = useRef<WebSocketManager | null>(null);
    // The ephemeral channels useEphemeralSocket subscribed on this feed's
    // connection, with their handlers. Every socket the feed opens subscribes
    // them, since each renewal and reconnect opens a new one.
    const ephemeralRef = useRef(
      new Map<string, Set<(data: unknown, senderId?: string) => void>>(),
    );
    // Recent ephemeral message IDs: while a renewal's socket opens beside the
    // old one, both can deliver the same message.
    const seenEphemeralRef = useRef<string[]>([]);
    // Ephemeral sends made while the feed had no live socket: before its
    // first ticket arrives, or after a drop. The next socket it opens sends
    // them once it's open.
    const heldSendsRef = useRef<{ channel: string; data: unknown }[]>([]);
    const isMountedRef = useRef(true);
    const connectingRef = useRef(false);
    const reconnectCountRef = useRef(0);
    const connectRef = useRef<() => void>(() => {});
    // Resets the reconnect count once a connection has stayed up.
    const stableTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const isOpen = () => wsManagerRef.current?.getState() === 'connected';
    const retryIn = (ms: number) => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        // Something else (coming back online, waking up) may have connected.
        if (isMountedRef.current && !connectingRef.current && !isOpen()) {
          connectRef.current();
        }
      }, ms);
    };
    // One failed attempt to connect: a ticket that couldn't be fetched, or a
    // socket that dropped or never opened. Try again after 2, 4, 8, 16 and 32
    // seconds, then stop and say so, so the app can tell the user live updates
    // have paused.
    const retryOrGiveUp = (reason?: string) => {
      if (reconnectCountRef.current < MAX_RECONNECTS) {
        reconnectCountRef.current++;
        retryIn(2000 * 2 ** (reconnectCountRef.current - 1));
        return;
      }
      setError({
        code: 'RECONNECT_GAVE_UP',
        message: `Live updates stopped after ${MAX_RECONNECTS} reconnect attempts${reason ? ` (last: ${reason})` : ''}`,
      });
    };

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
        return {
          data: data as {
            ticket: string;
            wsUrl: string;
            expiresIn: number;
            feedTypes?: string[];
          },
        };
      } catch (err) {
        return { error: { code: 'TICKET_FAILED', message: (err as Error).message } };
      }
    }, [entityType, entityId, ticketEndpoint]);

    const connectWithTicket = useCallback(async () => {
      if (connectingRef.current) return;
      connectingRef.current = true;
      // Renew the ticket again later, while the socket still delivers.
      const renewLater = () => {
        if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = setTimeout(() => {
          if (isMountedRef.current) connectRef.current();
        }, RENEW_RETRY_MS);
      };

      const result = await fetchTicket();
      if (!isMountedRef.current) {
        connectingRef.current = false;
        return;
      }

      if (result.error) {
        connectingRef.current = false;
        if (result.error.code === 'TICKET_UNAUTHORIZED') {
          // Retrying won't help: the app has to sign the user in again. An
          // open socket keeps delivering until it closes, so isConnected
          // stays as it is.
          setError(result.error);
          if (!isOpen()) setIsConnected(false);
          return;
        }
        if (isOpen()) {
          // A ticket renewal failed, but the socket still delivers: renew
          // again later, as the renewal timer does, without counting it
          // toward giving up.
          renewLater();
          return;
        }
        retryOrGiveUp(result.error.message);
        return;
      }

      setError(null);
      const { ticket, wsUrl, expiresIn, feedTypes } = result.data;
      feedTypesRef.current = feedTypes;
      // A renewal replaces a socket that still delivers: the new one opens
      // first, and takes over once open, so no broadcast falls between them.
      // Otherwise the connection is replaced now. The ref is cleared first, so
      // the old manager's `disconnected` reads as its own stale event, not a
      // drop to recover from.
      const renewing = isOpen();
      renewalRef.current?.disconnect();
      renewalRef.current = null;
      if (!renewing) {
        const previous = wsManagerRef.current;
        wsManagerRef.current = null;
        previous?.disconnect();
      }

      const { WebSocketManager: WsManagerClass } = await import('../websocket');

      const wsUrlWithTicket = `${wsUrl}?ticket=${encodeURIComponent(ticket)}`;
      const manager = new WsManagerClass(wsUrlWithTicket, '');
      manager.disableAutoReconnect = true;
      // Sent once the socket opens.
      for (const channel of ephemeralRef.current.keys()) {
        manager.subscribeEphemeral(channel);
      }
      // Deliberately NOT assigned to `globalWsManager`. That global is the
      // shared socket behind `useEntitySocket`/`useMutualSocket` and the public
      // `getWebSocketManager()`. This one is a different connection: ticket
      // -scoped, feed-only, with auto-reconnect disabled. Pointing the shared
      // accessor at it makes those hooks subscribe on the wrong socket while
      // this hook is mounted, and leaves them holding a disconnected manager
      // after it unmounts, since cleanup only clears the local ref.
      // The sends held while the feed had no connected socket, sent once
      // this one is the feed's and connected: a socket that never opens
      // loses what was queued on it.
      const sendHeld = () => {
        for (const { channel, data } of heldSendsRef.current.splice(0)) {
          manager.sendEphemeral(channel, data);
        }
      };
      if (renewing) renewalRef.current = manager;
      else wsManagerRef.current = manager;

      // The manager reports its current state, `disconnected`, as soon as a
      // handler is added: that isn't a drop, so states before `connect()`
      // are ignored.
      let started = false;
      manager.onStateChange((state: ConnectionState) => {
        if (!isMountedRef.current || !started) return;
        const isRenewal = renewalRef.current === manager;
        // Ignore events from old managers (stale callbacks)
        if (wsManagerRef.current !== manager && !isRenewal) return;

        if (state === 'connected') {
          connectingRef.current = false;
          setIsConnected(true);
          setError(null);
          // A connection counts as recovered once it stays up; resetting the
          // count on connect would let one that keeps dropping retry forever.
          if (stableTimerRef.current) clearTimeout(stableTimerRef.current);
          stableTimerRef.current = setTimeout(() => {
            reconnectCountRef.current = 0;
          }, STABLE_AFTER_MS);

          if (!isRenewal) sendHeld();
          if (isRenewal) {
            // The renewal's socket takes over. When the old one was still
            // open, no broadcast fell between them: nothing to read again.
            renewalRef.current = null;
            const old = wsManagerRef.current;
            const seamless = old?.getState() === 'connected';
            wsManagerRef.current = manager;
            sendHeld();
            old?.disconnect();
            if (seamless) return;
          }

          // Broadcasts sent before the socket opened, or while it was down,
          // are gone -- the server doesn't replay them -- so every connect,
          // the first included, refills the lists the feed updates.
          const isReconnect = hasConnectedOnceRef.current;
          hasConnectedOnceRef.current = true;
          void resyncFromHttp();
          onConnectedRef.current?.({ isReconnect });
        } else if (state === 'disconnected') {
          if (!isRenewal && renewalRef.current) {
            // The old socket dropped while a renewal's opens: that one takes
            // over, and refills what this gap may have missed. Still
            // connecting, so nothing else starts a connection meanwhile.
            setIsConnected(false);
            return;
          }
          connectingRef.current = false;
          if (isRenewal) {
            // The renewal's socket didn't open. While the old one delivers,
            // renew again later; if it's gone too, recover as from a drop.
            renewalRef.current = null;
            if (isOpen()) {
              renewLater();
              return;
            }
          }
          setIsConnected(false);
          if (stableTimerRef.current) {
            clearTimeout(stableTimerRef.current);
            stableTimerRef.current = null;
          }

          // Whether or not the connection ever opened.
          retryOrGiveUp();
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
          if (
            payload.data &&
            !(
              msg.type === 'entity.updated' &&
              isDeletedCopy(
                payload.entityType as unknown as Entity,
                payload.data,
              )
            )
          ) {
            monoriseStore.setState(
              produce((state) => {
                const key = payload.entityType;
                if (!state.entity[key]) {
                  state.entity[key] = { dataMap: new Map(), isFirstFetched: false, lastKey: undefined };
                }
                const kept = keepServerCopy(
                  key as unknown as Entity,
                  payload.data,
                  state.entity[key].dataMap.get(payload.entityId),
                );
                state.entity[key].dataMap.set(payload.entityId, kept);
                updateSearchResult(state, key as unknown as Entity, kept);
              }),
            );
          }
        } else if (msg.type === 'entity.deleted') {
          const payload = msg.payload as { entityType: string; entityId: string };
          httpActions?.noteDelete?.(
            payload.entityType as unknown as Entity,
            payload.entityId,
          );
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
          const mutualKey = `${payload.byEntityType}/${payload.byEntityId}/${payload.mutualEntityType}`;
          if (isDeletedLink(payload.data)) {
            monoriseStore.setState(
              produce((state) => {
                dropLink(state, mutualKey, payload.entityId);
              }),
            );
          } else if (payload.data) {
            monoriseStore.setState(
              produce((state) => {
                if (!state.mutual[mutualKey]) {
                  state.mutual[mutualKey] = { dataMap: new Map(), isFirstFetched: false, lastKey: undefined };
                }
                state.mutual[mutualKey].dataMap.set(
                  payload.entityId,
                  keepLinkedCopy(state, payload.mutualEntityType, payload.data),
                );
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
              dropLink(state, mutualKey, payload.entityId);
            }),
          );
        } else if (msg.type === 'ephemeral') {
          const payload = msg.payload as {
            channel: string;
            data: unknown;
            senderId?: string;
          };
          const seen = seenEphemeralRef.current;
          if (seen.includes(msg.id)) return;
          seen.push(msg.id);
          if (seen.length > 50) seen.shift();
          for (const handler of ephemeralRef.current.get(payload.channel) ?? []) {
            handler(payload.data, payload.senderId);
          }
        }
      });

      started = true;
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

    const reconnect = useCallback(() => {
      if (!isMountedRef.current || connectingRef.current || isOpen()) return;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      reconnectCountRef.current = 0;
      setError(null);
      connectRef.current();
    }, []);

    useEffect(() => {
      isMountedRef.current = true;

      // Offer this feed's connection to useEphemeralSocket.
      const channels = ephemeralRef.current;
      const ephemeral: FeedEphemeral = {
        subscribe: (channel, handler) => {
          let handlers = channels.get(channel);
          if (!handlers) {
            handlers = new Set();
            channels.set(channel, handlers);
            wsManagerRef.current?.subscribeEphemeral(channel);
            // And a renewal's socket still opening, which takes over later.
            renewalRef.current?.subscribeEphemeral(channel);
          }
          const subscribed = handlers;
          subscribed.add(handler);
          return () => {
            subscribed.delete(handler);
            if (subscribed.size || channels.get(channel) !== subscribed) return;
            channels.delete(channel);
            // The key WebSocketManager gives an ephemeral subscription.
            wsManagerRef.current?.unsubscribeEphemeral(`ephemeral:${channel}`);
            renewalRef.current?.unsubscribeEphemeral(`ephemeral:${channel}`);
          };
        },
        send: (channel, data) => {
          // A connected socket sends it.
          const current = wsManagerRef.current;
          if (current && current.getState() === 'connected') {
            current.sendEphemeral(channel, data);
            return;
          }
          // None yet, one still opening, or one that dropped: hold it until
          // the feed has a connected socket.
          const held = heldSendsRef.current;
          held.push({ channel, data });
          if (held.length > MAX_HELD_SENDS) held.shift();
        },
      };

      if (entityId) {
        feedEphemerals.push(ephemeral);
        announceFeeds();
        connectRef.current();
      }

      // Detect wake from sleep using periodic check
      let lastCheckTime = Date.now();
      const sleepCheckInterval = setInterval(() => {
        const now = Date.now();
        const elapsed = now - lastCheckTime;
        lastCheckTime = now;

        if (elapsed > 30000 && wsManagerRef.current) {
          // Cleared first, so its `disconnected` isn't taken for a drop.
          const asleep = wsManagerRef.current;
          wsManagerRef.current = null;
          asleep.disconnect();
          const renewal = renewalRef.current;
          renewalRef.current = null;
          renewal?.disconnect();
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
        const offered = feedEphemerals.indexOf(ephemeral);
        if (offered >= 0) {
          feedEphemerals.splice(offered, 1);
          announceFeeds();
        }
        clearInterval(sleepCheckInterval);
        window.removeEventListener('online', handleOnline);
        if (refreshTimerRef.current) {
          clearTimeout(refreshTimerRef.current);
        }
        if (stableTimerRef.current) {
          clearTimeout(stableTimerRef.current);
        }
        if (retryTimerRef.current) {
          clearTimeout(retryTimerRef.current);
        }
        if (wsManagerRef.current) {
          wsManagerRef.current.disconnect();
          wsManagerRef.current = null;
        }
        renewalRef.current?.disconnect();
        renewalRef.current = null;
        heldSendsRef.current = [];
      };
    }, [entityType, entityId]);

    return { isConnected, error, reconnect };
  };

  return {
    useEntitySocket,
    useMutualSocket,
    useEphemeralSocket,
    useEntityFeed,
  };
};

export type WebSocketActions = ReturnType<typeof initWebSocketActions>;
