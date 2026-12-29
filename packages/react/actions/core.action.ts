import type {
  AnyEntity,
  CreatedEntity,
  DraftEntity,
  DraftEntityUpdate,
  Entity,
  EntitySchemaMap,
  MutualField,
  MutualItem,
  TagEntry,
} from '@monorise/base';
import { fillDefaults } from '@monorise/base';
import { produce } from 'immer';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type NamedCondition,
  type TransactionCreateEntity,
  type TransactionOperation,
  createTransactionCallRequestKey,
  getTransactionOperationRequestKeys,
  getTransactionRequestKey,
} from '../helpers/transactional';
import {
  byEntityId,
  constructLocal,
  constructMutual,
  flipMutual,
  isNewerEntity,
} from '../lib/entity';
import { detailsOf } from '../lib/error-details';
import {
  applySearchResults,
  canSearch,
  removeFromSearchResults,
  updateSearchResult,
} from '../lib/search';
import {
  type ServerView,
  makeServerDataProvider,
  useStoreView,
} from '../lib/server-view';
import {
  convertToMap,
  createMutationCallRequestKey,
  getEntityRequestKey,
  getMutualRequestKey,
  getMutualStateKey,
  getTagRequestKey,
  getTagStateKey,
  getUniqueFieldRequestKey,
  getUniqueFieldStateKey,
  isSameJson,
  parseMutualStateKey,
} from '../lib/utils';
import type {
  CommonOptions,
  CoreService,
  GetEntityOptions,
  ListEntitiesByTagParams,
  RefetchOptions,
  RelationshipReadOptions,
} from '../services/core.service';
import { latestRequestKey, readsLatest } from '../services/core.service';
import type { MonoriseStore } from '../store/monorise.store';
import type { ApplicationRequestError, RequestError } from '../types/api.type';
import type { CommonStore } from '../types/monorise.type';
import type { Mutual, MutualData } from '../types/mutual.type';
import type { ServerData, ServerRead } from '../types/server-data.type';
import type { AppActions } from './app.action';

// ===== Important tips ======
// Should we use store.getState() or store()?
// USE store.getState() WHEN using within an action such as getEntity, getProfile
// USE store() WHEN using within a react hook so that it gets the benefit of reactivity, such as useEntity

// The map a hook reads before the store has a slice for it: one shared
// instance, so the arrays built from it keep their identity across renders.
// Hooks hand it out as `entitiesMap` / `mutualsMap`, so it must never be
// mutated: anything set on it would show in every hook without a slice.
const EMPTY_MAP = new Map<never, never>();

// The entity type's cache slice, made if it isn't there yet: before
// config(), for a type the config doesn't name, or after an app empties
// state.entity (as on sign-out). Call inside a store update.
// biome-ignore lint/suspicious/noExplicitAny: an immer draft of the store, as the other store helpers take it
const entitySlice = (state: any, entityType: Entity) => {
  state.entity[entityType] ??= {
    dataMap: new Map(),
    isFirstFetched: false,
    lastKey: undefined,
  };
  return state.entity[entityType];
};

type TagListOptions = CommonOptions & { params?: ListEntitiesByTagParams };
type TagListResult = {
  data?: { entities: CreatedEntity<Entity>[]; lastKey?: string | null };
  error?: ApplicationRequestError | RequestError;
};
type PendingTagCreate = { expiresAt: number; indexedLists: Set<string> };

// Keep recent local creates visible while the asynchronous tag index catches
// up. A later refresh must still be able to drop an entity that never appears.
const TAG_CREATE_GRACE_MS = 30_000;

// A mutual list read straight after this client adds or removes a link can
// lag the change: keep it as this client left it for this long.
const LINK_CHANGE_GRACE_MS = 30_000;

// How long an entity just created may be missing from a list that lags, and
// one just deleted may still be in it.
const ENTITY_CHANGE_GRACE_MS = 30_000;
type LinkChange = { linked: boolean; expiresAt: number };

const tagSortKey = (
  entityType: Entity | string,
  entityId: string,
  sortValue?: string,
) => `${sortValue ? `${sortValue}#` : ''}${entityType}#${entityId}`;

const matchesTagQuery = (
  entity: CreatedEntity<Entity>,
  tag: { group?: string; sortValue?: string },
  { group, query, start, end }: ListEntitiesByTagParams = {},
) => {
  if ((tag.group || '') !== (group || '')) return false;

  // Match the Core tag key: query is a sort-key prefix and ranges compare
  // against the encoded boundaries, including the trailing separator.
  const key = tagSortKey(entity.entityType, entity.entityId, tag.sortValue);
  if (query && !start && !end) return key.startsWith(`${query}#`);
  return (!start || key >= `${start}#`) && (!end || key <= `${end}#`);
};

// The original error, with the server's status, error code, details and body
// copied onto it when the server answered.
const toRequestError = (err: unknown): RequestError => {
  const error: RequestError =
    err instanceof Error ? err : new Error('Unknown error occurred');
  const response = (
    err as { response?: { status?: unknown; data?: unknown } } | undefined
  )?.response;
  if (response) {
    if (typeof response.status === 'number') error.status = response.status;
    error.data = response.data;
    const code = (response.data as { code?: unknown } | null | undefined)?.code;
    if (typeof code === 'string') error.code = code;
    const details = detailsOf(response.data);
    if (details) error.details = details;
  }
  return error;
};

const defaultOnError = (error: ApplicationRequestError | Error) => {
  if (!(error instanceof Error) && error.status >= 500) {
    // we only want server error to be captured by error tracking service
    throw error;
  }
};

// JSON with each object's keys in sorted order, so the same values give the
// same string whatever order they were written in. JSON can't write a BigInt,
// which a query param may hold, so it's written as its digits.
const stableKey = (value: unknown) =>
  JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return item.toString();
    return item && typeof item === 'object' && !Array.isArray(item)
      ? Object.keys(item)
          .sort()
          .reduce<Record<string, unknown>>((sorted, key) => {
            sorted[key] = item[key];
            return sorted;
          }, {})
      : item;
  });

// The slot of a relationship read on its own, beside its list's slot. The
// same key as getMutualStateKey(byType, byId, type, id).
const aloneKey = (listKey: string, id: string) => `${listKey}/${id}`;

// Whether an entity ID is in a listing's range. Core compares the list rows'
// `type#id` sort keys, which orders IDs the same way.
const inRange = (id: string, range: { start: string; end: string }) =>
  id >= range.start && id <= range.end;

const initCoreActions = (
  monoriseStore: MonoriseStore,
  appActions: AppActions,
  coreService: CoreService,
) => {
  const { makeEntityService, makeMutualService } = coreService;
  // The query each type was last searched for. A response for an older one
  // arrives too late to show.
  const latestSearchQueries = new Map<Entity, string>();
  const tagListRequests = new Map<
    string,
    { cursor?: string; promise: Promise<TagListResult> }
  >();
  const pendingTagCreates = new Map<Entity, Map<string, PendingTagCreate>>();
  // The entities that came or went a moment ago, by this client or a live
  // event. A deleted one keeps its `createdAt`: a copy created later is of a
  // new entity with the same ID.
  type EntityChange = {
    deleted: boolean;
    createdAt?: string;
    expiresAt: number;
  };
  const entityChanges = new Map<string, EntityChange>();
  const recentChange = (entityType: Entity, entityId: string) => {
    const change = entityChanges.get(`${entityType}/${entityId}`);
    return change && change.expiresAt > Date.now() ? change : undefined;
  };
  const rememberEntityChange = (
    entityType: Entity,
    entityId: string,
    change: Omit<EntityChange, 'expiresAt'>,
  ) => {
    const now = Date.now();
    for (const [key, { expiresAt }] of entityChanges) {
      if (expiresAt <= now) entityChanges.delete(key);
    }
    entityChanges.set(`${entityType}/${entityId}`, {
      ...change,
      expiresAt: now + ENTITY_CHANGE_GRACE_MS,
    });
  };
  const noteCreate = (entityType: Entity, entityId: string) =>
    rememberEntityChange(entityType, entityId, { deleted: false });
  // Whether a read's copy is of an entity deleted a moment ago: the read was
  // in flight then, or lags the delete.
  const isDeletedCopy = (
    entityType: Entity,
    copy: { entityId: string; createdAt?: string },
  ) => {
    const change = recentChange(entityType, copy.entityId);
    if (
      !change?.deleted ||
      monoriseStore.getState().entity[entityType]?.dataMap?.has(copy.entityId)
    ) {
      return false;
    }
    return !(
      new Date(copy.createdAt ?? Number.NaN) >
      new Date(change.createdAt ?? Number.NaN)
    );
  };
  // When the client last read each thing from the server, for the hooks'
  // `refetchAfterMs`. Beside the store, as nothing renders from it. An entity
  // counts however its server copy came, and a list when its first page is
  // read. Local changes don't count.
  type StoreState = ReturnType<MonoriseStore['getState']>;
  type ReadRef = { key: string; isHeld: (state: StoreState) => boolean };
  const readTimes = new Map<string, { at: number; ref: ReadRef }>();
  // When a hook last asked because data was due. Until it's due again since
  // then too, another mount doesn't ask: if the read fails, a screen that
  // mounts its content again each time loading ends would ask without end.
  const dueReadTimes = new Map<string, number>();
  const noteRead = (ref: ReadRef, at = Date.now()) => {
    const known = readTimes.get(ref.key)?.at ?? 0;
    readTimes.set(ref.key, { at: Math.max(at, known), ref });
  };
  const readRef = {
    entity: (entityType: Entity, id: string): ReadRef => ({
      key: `entity/${entityType}/${id}`,
      isHeld: ({ entity }) => !!entity?.[entityType]?.dataMap?.has(id),
    }),
    uniqueField: (
      entityType: Entity,
      fieldName: string,
      value: string,
    ): ReadRef => ({
      key: getUniqueFieldRequestKey(entityType, fieldName, value),
      isHeld: ({ entity }) =>
        !!entity?.[entityType]?.dataMap?.has(
          getUniqueFieldStateKey(fieldName, value),
        ),
    }),
    // By range: other lists of a type share the cache, but reading one range
    // says nothing about the rest.
    list: (
      entityType: Entity,
      range?: { start: string; end: string },
    ): ReadRef => ({
      key: `list/${entityType}${range ? `/${range.start}/${range.end}` : ''}`,
      isHeld: ({ entity }) => !!entity?.[entityType]?.isFirstFetched,
    }),
    mutual: (stateKey: string, id: string): ReadRef => ({
      key: `mutual/${stateKey}/${id}`,
      isHeld: ({ mutual }) =>
        !!mutual?.[stateKey]?.dataMap?.has(id) ||
        !!mutual?.[aloneKey(stateKey, id)]?.dataMap?.has(id),
    }),
    mutualList: (stateKey: string): ReadRef => ({
      key: `mutual-list/${stateKey}`,
      isHeld: ({ mutual }) => !!mutual?.[stateKey]?.isFirstFetched,
    }),
    tagList: (stateKey: string): ReadRef => ({
      key: `tag-list/${stateKey}`,
      isHeld: ({ tag }) => !!tag?.[stateKey]?.isFirstFetched,
    }),
  };
  // Forgotten once the store no longer holds what was read, as when an app
  // resets it on sign-out: data put back later has a time of its own. Checked
  // only for a store that changed since, as some reads are noted just before
  // they're stored.
  monoriseStore.subscribe((state, previous) => {
    if (
      state.entity === previous.entity &&
      state.mutual === previous.mutual &&
      state.tag === previous.tag
    ) {
      return;
    }
    for (const [key, { ref }] of readTimes) {
      if (ref.isHeld(state)) continue;
      readTimes.delete(key);
      dueReadTimes.delete(key);
    }
  });
  // Whether data last read under any of `refs` is due to be read again. Data
  // with no known time, as put in the store by the app, is.
  const isDue = (refs: ReadRef[], refetchAfterMs: number) => {
    const times = refs.flatMap(({ key }) => [
      readTimes.get(key)?.at ?? 0,
      dueReadTimes.get(key) ?? 0,
    ]);
    return Date.now() - Math.max(...times) >= refetchAfterMs;
  };
  // The same, for a hook that reads it if so.
  const takeDue = (refs: ReadRef[], refetchAfterMs: number) => {
    const due = isDue(refs, refetchAfterMs);
    if (due) dueReadTimes.set(refs[0].key, Date.now());
    return due;
  };

  // The lists being read, by what else reading them reads: an entity type, for
  // its entities, or a mutual list's state key, for its relationships.
  type ReadResult = { error?: unknown } | undefined;
  const listReads = new Map<string, Set<Promise<ReadResult>>>();
  const trackListRead = <R extends Promise<ReadResult>>(
    covers: string,
    read: R,
  ): R => {
    const reads = listReads.get(covers) ?? new Set();
    listReads.set(covers, reads.add(read));
    const end = () => {
      reads.delete(read);
      if (!reads.size) listReads.delete(covers);
    };
    read.then(end, end);
    return read;
  };
  // Reads one item that was due, unless a list that holds it is being read
  // too: a list and its rows often mount together, and each row would make a
  // request of its own. The rows' effects run before the list's, so it looks
  // a moment later. An item the list turned out not to hold is still read,
  // but not after a list failed: its rows would likely fail too.
  const readUnlessListed = async (
    covers: string,
    refs: ReadRef[],
    read: () => unknown,
  ) => {
    const before = refs.map(({ key }) => readTimes.get(key));
    await Promise.resolve();
    const results = await Promise.all(
      [...(listReads.get(covers) ?? [])].map((list) =>
        list.catch((error: unknown) => ({ error })),
      ),
    );
    if (results.some((result) => result?.error)) return;
    if (refs.some(({ key }, i) => readTimes.get(key) !== before[i])) return;
    if (refs[0].isHeld(monoriseStore.getState())) read();
  };

  const {
    checkIsLoading,
    getError,
    useLoadStore,
    useErrorStore,
    startLoading,
    endLoading,
    setError,
    clearError,
  } = appActions;

  const readEntityList = async <T extends Entity>(
    entityType: T,
    params: {
      skRange?: { start: string; end: string };
      all?: boolean;
      limit?: number;
    } = { limit: 20 },
    opts: CommonOptions = {},
    // Whether to drop what the server no longer lists: a refetch that joins
    // this read turns it on.
    read: { drops: boolean } = { drops: !!opts.forceFetch },
  ) => {
    const store = monoriseStore.getState();
    const entityState = store.entity[entityType] ?? {};
    const { isFirstFetched, dataMap: cachedBefore } = entityState;
    const entityService = makeEntityService(entityType);
    const { skRange } = params;
    const requestKey = getEntityRequestKey('list', entityType);
    const isLoading = checkIsLoading(requestKey);
    const error = getError(requestKey);
    const onError = opts.onError ?? defaultOnError;

    // A forced read is how to try again after an error.
    if (error && !opts.forceFetch) {
      onError(error);
      return;
    }

    if (
      !opts.forceFetch &&
      ((isFirstFetched && !params.skRange) || isLoading)
    ) {
      return;
    }

    try {
      const { data: result } = await entityService.listEntities(
        {
          ...(params?.all ? {} : { limit: params?.limit }),
          start: skRange?.start,
          end: skRange?.end,
        },
        opts,
      );
      const newEntityMap = convertToMap<CreatedEntity<T>>(
        result.data.filter((fetched) => !isDeletedCopy(entityType, fetched)),
        'entityId',
      );

      // A list's copies are server copies, remembered as the other reads'
      // are. Not from a customUrl, whose response may have any shape.
      if (!opts.customUrl) {
        for (const fetched of newEntityMap.values()) {
          noteServerCopy(entityType, fetched);
        }
      }

      // Read again from the start: what the server sent before and no longer
      // lists is gone. The list goes from the highest ID down, so a page
      // answers for the IDs from its last one up. An entity that changed since
      // the read began, or was created a moment ago, may be missing only
      // because the list lags.
      const lowest = result.lastKey ? result.data.at(-1)?.entityId : '';
      const current = monoriseStore.getState().entity[entityType]?.dataMap;
      const gone =
        read.drops && !skRange && !opts.customUrl && lowest !== undefined
          ? [...(cachedBefore ?? [])].flatMap(([key, cached]) =>
              key === cached.entityId &&
              key >= lowest &&
              !newEntityMap.has(key) &&
              current?.get(key) === cached &&
              rememberedCopy(entityType, key) &&
              !recentChange(entityType, key)
                ? [key]
                : [],
            )
          : [];
      // A tag list, say, can lag the delete too.
      for (const id of gone) noteDelete(entityType, id);

      // Into the cache as it is now, so entities read or written while this
      // was in flight stay, and so do those outside a range.
      monoriseStore.setState(
        produce((state) => {
          state.entity[entityType] ??= { dataMap: new Map() };
          const slice = state.entity[entityType];
          for (const [id, fetched] of newEntityMap) {
            if (opts.customUrl) {
              // A custom endpoint's rows may be partial and aren't server
              // copies: as before, a copy already cached is kept, and a
              // range takes the endpoint's.
              if (skRange || !slice.dataMap.has(id)) {
                slice.dataMap.set(id, fetched);
              }
            } else {
              // The newest copy: a cached one stays only if it's newer.
              slice.dataMap.set(
                id,
                newestCopy(entityType, fetched, slice.dataMap.get(id)),
              );
            }
          }
          // A range read in full: what it didn't return in the range is gone.
          if (skRange && !result.lastKey) {
            for (const [key, cached] of slice.dataMap) {
              if (
                key === cached.entityId &&
                inRange(key, skRange) &&
                !newEntityMap.has(key)
              ) {
                slice.dataMap.delete(key);
              }
            }
          }
          for (const id of gone) {
            slice.dataMap.delete(id);
            removeFromSearchResults(state, entityType, id);
          }
          slice.isFirstFetched = true;
          slice.lastKey = result.lastKey;
        }),
        undefined,
        `mr/entity/list/${entityType}`,
      );
      noteRead(readRef.list(entityType, skRange));
    } catch (err) {
      const error = toRequestError(err);

      return { error };
    }
  };

  // The read of each type's list in flight, and the page it asked for.
  const entityListRequests = new Map<
    Entity,
    {
      page: string;
      read: { drops: boolean };
      promise: ReturnType<typeof readEntityList>;
    }
  >();

  // Every list read of a type shares one request key, so the HTTP layer hands
  // a read made while another is in flight that read's answer: another page, a
  // range or a custom endpoint's rows. A forced read needs its own, as it
  // drops what the answer leaves out. It joins a read of the same page, and
  // waits for any other, the WebSocket hooks' included.
  const readOrJoinEntityList = async (
    entityType: Entity,
    params: Parameters<typeof readEntityList>[1] = { limit: 20 },
    opts: CommonOptions = {},
  ): Promise<Awaited<ReturnType<typeof readEntityList>>> => {
    const requestKey = getEntityRequestKey('list', entityType);
    const ongoing = () =>
      monoriseStore.getState().app.ongoingRequests.get(requestKey);
    // By what's sent: `all` sends no limit.
    const page = JSON.stringify([
      params.skRange?.start,
      params.skRange?.end,
      params.all ? undefined : params.limit,
      opts.customUrl || undefined,
    ]);
    while (opts.forceFetch) {
      const active = entityListRequests.get(entityType);
      if (active?.page === page) {
        active.read.drops = true;
        return active.promise;
      }
      const pending = active?.promise ?? ongoing();
      if (!pending) break;
      // Only another reader's request can reject.
      await pending.catch(() => undefined);
    }

    const before = ongoing();
    const read = { drops: !!opts.forceFetch };
    const promise = readEntityList(entityType, params, opts, read).finally(
      () => {
        if (entityListRequests.get(entityType)?.promise === promise) {
          entityListRequests.delete(entityType);
        }
      },
    );
    // An unforced read may have had nothing to send.
    if (opts.forceFetch || ongoing() !== before) {
      entityListRequests.set(entityType, { page, read, promise });
    }
    return promise;
  };

  const listEntities = (
    ...args: Parameters<typeof readOrJoinEntityList>
  ): ReturnType<typeof readOrJoinEntityList> =>
    trackListRead(`${args[0]}`, readOrJoinEntityList(...args));

  const listMoreEntities = async <T extends Entity>(
    entityType: T,
    opts: CommonOptions = {},
  ) => {
    const requestKey = getEntityRequestKey('list', entityType);
    const store = monoriseStore.getState();
    const { dataMap = EMPTY_MAP, lastKey } = store.entity[entityType] ?? {};
    const entityService = makeEntityService(entityType);
    const error = getError(requestKey);
    const onError = opts.onError ?? defaultOnError;

    if (!lastKey) {
      return;
    }

    if (error) {
      onError(error);
      return;
    }

    try {
      const { data: result } = await entityService.listEntities(
        {
          limit: opts.limit ?? 20,
          lastKey,
        },
        opts,
      );

      const page = result.data.filter(
        (fetched) => !isDeletedCopy(entityType, fetched),
      );
      if (!opts.customUrl) {
        for (const fetched of page) noteServerCopy(entityType, fetched);
      }

      monoriseStore.setState(
        produce((state) => {
          const slice = entitySlice(state, entityType);
          slice.isFirstFetched = true;
          slice.lastKey = result.lastKey;
          for (const fetched of page) {
            slice.dataMap.set(
              fetched.entityId,
              newestCopy(
                entityType,
                fetched,
                slice.dataMap.get(fetched.entityId),
              ),
            );
          }
        }),
        undefined,
        `mr/entity/list-more/${entityType}`,
      );
    } catch (err) {
      const error = toRequestError(err);

      return { error };
    }
  };

  const searchEntities = async <T extends Entity>(
    entityType: T,
    query: string,
    opts: CommonOptions = {},
  ) => {
    const entityService = makeEntityService(entityType);
    latestSearchQueries.set(entityType, query);

    // Nothing the server could look up: skip the request.
    if (!canSearch(monoriseStore.getState(), entityType, query)) {
      monoriseStore.setState(
        produce((state) => {
          applySearchResults(state, entityType, query, []);
        }),
      );
      return;
    }

    try {
      const { data: result } = await entityService.searchEntities(query, opts);
      if (latestSearchQueries.get(entityType) !== query) return;

      // A search reads an index that lags writes. Its results are server
      // copies, remembered as the other reads' are (not from a customUrl),
      // and each is shown as the newest copy, judged by the row's own
      // version against the cached copy, so a local change made on a newer
      // copy stays.
      const found = (result.data as CreatedEntity<Entity>[]).filter(
        (copy) => !isDeletedCopy(entityType, copy),
      );
      if (!opts.customUrl) {
        for (const copy of found) noteServerCopy(entityType, copy);
      }
      monoriseStore.setState(
        produce((state) => {
          const dataMap = state.entity[entityType]?.dataMap;
          const results = opts.customUrl
            ? found
            : found.map((copy) =>
                newestCopy(entityType, copy, dataMap?.get(copy.entityId)),
              );
          applySearchResults(state, entityType, query, results);
        }),
      );
    } catch (err) {
      const error = toRequestError(err);

      return { error };
    }
  };

  const getPendingTagCreates = (entityType: Entity) => {
    const pending = pendingTagCreates.get(entityType);
    if (!pending) return;

    const now = Date.now();
    for (const [id, entry] of pending) {
      if (entry.expiresAt <= now) pending.delete(id);
    }
    return pending;
  };

  // By mutual list key, the links this client added (`linked`) or removed a
  // moment ago. A page-one read replaces a list, and could otherwise drop a
  // link just added, or bring back one just removed, while it lags.
  const linkChanges = new Map<string, Map<string, LinkChange>>();
  const getLinkChanges = (listKey: string) => {
    const changes = linkChanges.get(listKey);
    if (!changes) return;

    const now = Date.now();
    for (const [id, change] of changes) {
      if (change.expiresAt <= now) changes.delete(id);
    }
    if (!changes.size) linkChanges.delete(listKey);
    return changes.size ? changes : undefined;
  };
  let linkChangesSweptAt = 0;
  const rememberListChange = (
    listKey: string,
    entityId: string,
    linked: boolean,
  ) => {
    // A list that isn't read again would keep its changes: drop the ones
    // that have expired, at most once per grace period.
    if (Date.now() - linkChangesSweptAt >= LINK_CHANGE_GRACE_MS) {
      linkChangesSweptAt = Date.now();
      for (const key of linkChanges.keys()) getLinkChanges(key);
    }
    const changes = getLinkChanges(listKey) ?? new Map<string, LinkChange>();
    changes.set(entityId, {
      linked,
      expiresAt: Date.now() + LINK_CHANGE_GRACE_MS,
    });
    linkChanges.set(listKey, changes);
  };
  // Both lists a link is in.
  const rememberLinkChange = (
    byEntityType: Entity,
    byEntityId: string,
    entityType: Entity,
    entityId: string,
    linked: boolean,
  ) => {
    rememberListChange(
      getMutualStateKey(byEntityType, byEntityId, entityType),
      entityId,
      linked,
    );
    rememberListChange(
      getMutualStateKey(entityType, entityId, byEntityType),
      byEntityId,
      linked,
    );
  };

  // How many mounted useMutual hooks show each relationship, by the key of
  // its slot on its own. A read of page one keeps a link one shows, on its
  // own beside the list, as the link may be on a later page.
  const linkWatchers = new Map<string, number>();
  // A relationship's cached copy: in its list, or on its own.
  const cachedLink = (listKey: string, id: string): Mutual | undefined => {
    const { mutual } = monoriseStore.getState();
    return (
      mutual[listKey]?.dataMap?.get(id) ??
      mutual[aloneKey(listKey, id)]?.dataMap?.get(id)
    );
  };

  const rememberTagCreate = (entityType: Entity, entityId: string) => {
    const { tags = {} } = monoriseStore.getState().config[entityType] ?? {};
    if (!Object.keys(tags).length) return;

    const pending =
      getPendingTagCreates(entityType) ?? new Map<string, PendingTagCreate>();
    pending.set(entityId, {
      expiresAt: Date.now() + TAG_CREATE_GRACE_MS,
      indexedLists: new Set(),
    });
    pendingTagCreates.set(entityType, pending);
  };

  const asyncTags = new WeakSet<AnyEntity['tags'][string]>();
  // An entity's entries of one tag, worked out here. None for a tag function
  // that's async: its lists catch up on their next read. It's called once to
  // find that out, and not again.
  const localTags = (
    tagsOf: AnyEntity['tags'][string],
    entity: CreatedEntity<Entity>,
  ): TagEntry[] | undefined => {
    if (asyncTags.has(tagsOf)) return undefined;
    const entries = tagsOf(entity);
    if (Array.isArray(entries)) return entries;
    asyncTags.add(tagsOf);
    entries.catch(() => {});
    return undefined;
  };

  // Into page one of a tag list, the entities this client just created that
  // belong in it and that its index hasn't shown yet.
  const addPendingTagCreates = (
    dataMap: Map<string, CreatedEntity<Entity>>,
    entityMap: Map<string, CreatedEntity<Entity>>,
    entityType: Entity,
    tagName: string,
    tagKey: string,
    params?: ListEntitiesByTagParams,
  ) => {
    const { tags } = monoriseStore.getState().config[entityType] ?? {};
    if (!tags || !Object.prototype.hasOwnProperty.call(tags, tagName)) return;
    for (const [id, entry] of getPendingTagCreates(entityType) ?? []) {
      if (entry.indexedLists.has(tagKey) || dataMap.has(id)) continue;

      const created = entityMap.get(id);
      if (!created) continue;
      const entries = localTags(tags[tagName], created);
      if (entries?.some((tag) => matchesTagQuery(created, tag, params))) {
        dataMap.set(id, created);
      }
    }
  };

  const listEntitiesByTag = async (
    entityType: Entity,
    tagName: string,
    opts: TagListOptions = {},
  ): Promise<TagListResult> => {
    const tagKey = getTagStateKey(
      entityType,
      tagName,
      opts.params,
      opts.customUrl,
    );
    const cursor = opts.params?.lastKey;
    const active = tagListRequests.get(tagKey);
    if (active) {
      // A refresh needs its own first page, even while a cursor is in flight.
      if (!cursor && active.cursor && opts.forceFetch) {
        await active.promise;
        return listEntitiesByTag(entityType, tagName, opts);
      }
      return active.promise;
    }

    const requestKey = getTagRequestKey(
      'list',
      entityType,
      tagName,
      opts.params,
      opts.customUrl,
    );
    const stateBeforeRequest = monoriseStore.getState();
    if (!opts.forceFetch) {
      const error = getError(requestKey);
      if (error) {
        (opts.onError ?? defaultOnError)(error);
        return { error };
      }

      const cached = stateBeforeRequest.tag[tagKey];
      if (cached?.isFirstFetched) {
        return {
          data: {
            entities: Array.from(cached.dataMap.values()),
            lastKey: cached.lastKey,
          },
        };
      }
    }

    const fetchPage = async () => {
      try {
        const { data } = await makeEntityService(entityType).listEntitiesByTag(
          tagName,
          { ...opts, requestKey },
        );
        const { entities, lastKey } = data;
        const pending = getPendingTagCreates(entityType);
        const entitiesBeforeRequest =
          stateBeforeRequest.entity[entityType]?.dataMap;
        // A tag row's `updatedAt` is the entity's version, so it counts as a
        // server copy. A custom endpoint's rows may have any shape, as for
        // getEntity. The index can lag a copy this client already got from
        // the server: the list shows the newer one.
        if (!opts.customUrl) {
          for (const entity of entities) {
            if (!isDeletedCopy(entityType, entity)) {
              noteServerCopy(entityType, entity);
            }
          }
        }
        const kept = new Map(
          entities.map((entity) => [
            entity.entityId,
            keepNewer(entityType, entity),
          ]),
        );

        monoriseStore.setState(
          produce((state: ReturnType<MonoriseStore['getState']>) => {
            const entityMap = entitySlice(state, entityType).dataMap;
            const dataMap = cursor
              ? new Map(state.tag[tagKey]?.dataMap)
              : new Map<string, CreatedEntity<Entity>>();
            for (const entity of entities) {
              const cached = entityMap.get(entity.entityId);
              // The index might still have a row for a local deletion.
              if (
                !cached &&
                (pending?.has(entity.entityId) ||
                  entitiesBeforeRequest?.has(entity.entityId) ||
                  isDeletedCopy(entityType, entity))
              ) {
                continue;
              }
              const newest = kept.get(entity.entityId) ?? entity;
              // Judged by the row's own version: a stale row says nothing
              // newer than what's cached, even if the newest copy this
              // client remembers is as new as the cached one. So a local
              // copy made on that version stays.
              if (!cached || !isNewerEntity(cached, entity)) {
                entityMap.set(entity.entityId, newest);
              }
              dataMap.set(entity.entityId, newest);
            }
            if (!cursor) {
              addPendingTagCreates(
                dataMap,
                entityMap,
                entityType,
                tagName,
                tagKey,
                opts.params,
              );
            }
            state.tag[tagKey] = { dataMap, isFirstFetched: true, lastKey };
          }),
        );
        if (!cursor) noteRead(readRef.tagList(tagKey));
        for (const entity of entities) {
          pending?.get(entity.entityId)?.indexedLists.add(tagKey);
        }

        return {
          data: {
            ...data,
            entities: entities.map(
              (entity) => kept.get(entity.entityId) ?? entity,
            ),
          },
        };
      } catch (err) {
        return { error: toRequestError(err) };
      }
    };

    const promise = fetchPage().finally(() => tagListRequests.delete(tagKey));
    tagListRequests.set(tagKey, { cursor, promise });
    return trackListRead(`${entityType}`, promise);
  };

  const getEntity = async <T extends Entity>(
    entityType: T,
    id: string,
    opts: GetEntityOptions = {},
  ): Promise<{
    data?: CreatedEntity<T>;
    error?: ApplicationRequestError | RequestError;
  }> => {
    const store = monoriseStore.getState();
    const { dataMap = EMPTY_MAP } = store.entity[entityType] ?? {};
    const entityService = makeEntityService(entityType);
    const entity = dataMap.get(id);
    const requestKey = getEntityRequestKey('get', entityType, id);
    const isLoading = checkIsLoading(requestKey);
    const error = getError(requestKey);
    // `latest` asks for the latest write, so it reads from the server rather
    // than return the cache, unless `forceFetch: false` is passed explicitly.
    const forceFetch = opts.forceFetch ?? opts.latest;
    const onError = opts.onError ?? defaultOnError;

    if (!forceFetch) {
      if (error) {
        // If there's an existing error, handle it and return the error.
        onError?.(error);
        return { error };
      }

      if (entity) {
        // If entity already exists and no force fetch, return it.
        return { data: entity };
      }

      if (isLoading) {
        // If already loading, return undefined data and error to indicate ongoing operation.
        return {};
      }
    }

    try {
      const { data: fetched } = await entityService.getEntity(id, opts);
      // A custom endpoint may return any shape, and a fetch older than a
      // copy this client already got from the server is stale: neither
      // updates lists.
      const fromEntityApi = !opts.customUrl && !!fetched;
      const updatesLists =
        fromEntityApi &&
        !isOlderThanServerCopy(entityType, fetched.entityId, fetched.updatedAt);
      if (fromEntityApi) noteServerCopy(entityType, fetched);
      // A stale fetch, a forced one straight after a save included, doesn't
      // replace a newer copy from the server.
      const kept = fetched ? keepNewer(entityType, fetched) : fetched;

      monoriseStore.setState(
        produce((state) => {
          entitySlice(state, entityType).dataMap.set(fetched?.entityId, kept);
          if (updatesLists) {
            propagateEntityDataToMutuals(
              state,
              entityType,
              fetched.entityId,
              fetched.data,
            );
          }
        }),
        undefined,
        `mr/entity/get/${entityType}/${id}`,
      );
      noteRead(readRef.entity(entityType, id));

      return { data: kept };
    } catch (err) {
      const error = toRequestError(err);

      return { error };
    }
  };

  // A lookup by unique field stores the entity under a 'field/value' slot as
  // well as its ID. Edits, adjustments, transactions, deletes and live events
  // update only the ID slot, so read through to it: nothing once the entity
  // is deleted, or no longer holds the value.
  const readUniqueSlot = <T extends Entity>(
    dataMap: Map<string, CreatedEntity<T>> | undefined,
    fieldName: string,
    value: string,
  ): CreatedEntity<T> | undefined => {
    const looked = dataMap?.get(getUniqueFieldStateKey(fieldName, value));
    const current = looked && dataMap?.get(looked.entityId);
    if (!current) return undefined;
    const held = (current.data as Record<string, unknown>)[fieldName];
    return typeof held !== 'string' || held === value ? current : undefined;
  };

  const getEntityByUniqueField = async <T extends Entity>(
    entityType: T,
    fieldName: string,
    value: string,
    opts: GetEntityOptions = {},
  ) => {
    const store = monoriseStore.getState();
    const { dataMap = EMPTY_MAP } = store.entity[entityType] ?? {};
    const entityService = makeEntityService(entityType);
    const stateKey = getUniqueFieldStateKey(fieldName, value);
    let entity = readUniqueSlot(dataMap, fieldName, value);
    const requestKey = getUniqueFieldRequestKey(entityType, fieldName, value);
    const isLoading = checkIsLoading(requestKey);
    const error = getError(requestKey);
    // `latest` reads the entity's latest write rather than the unique row's
    // copy, so it reads from the server unless `forceFetch: false` is passed.
    const forceFetch = opts.forceFetch ?? opts.latest;
    const onError = opts.onError ?? defaultOnError;

    if (!forceFetch) {
      if (error) {
        onError?.(error);
        return { error };
      }

      if (entity) {
        return { data: entity };
      }

      if (isLoading) {
        return {};
      }
    }

    try {
      const { data: fetched } = await entityService.getEntityByUniqueField(
        fieldName,
        value,
        opts,
      );
      // The unique row of an entity deleted a moment ago can outlast it. No
      // match, rather than the entity shown again.
      if (!opts.latest && isDeletedCopy(entityType, fetched)) {
        return { data: undefined };
      }
      if (!opts.customUrl) noteServerCopy(entityType, fetched);
      // A unique row is a replica, so it can lag a copy this client already
      // has. Through a custom URL too.
      const newest = keepNewer(entityType, fetched);
      const cached = monoriseStore
        .getState()
        .entity[entityType]?.dataMap.get(fetched.entityId);
      // Judged by the row's own version, as tag lists do.
      entity = cached && isNewerEntity(cached, fetched) ? cached : newest;
      const matchedValue = (entity.data as Record<string, unknown>)[fieldName];
      // A stale unique row may still point to an entity that changed the
      // unique value. That's no match for its old value.
      const matches =
        typeof matchedValue !== 'string' || matchedValue === value;

      monoriseStore.setState(
        produce((state) => {
          const entities = entitySlice(state, entityType).dataMap;
          entities.set(fetched.entityId, entity);
          // Even when it doesn't match: readUniqueSlot hides the entity until
          // it holds the value again.
          entities.set(stateKey, entity);
        }),
        undefined,
        `mr/entity/unique/${entityType}/${stateKey}`,
      );
      noteRead(readRef.uniqueField(entityType, fieldName, value));

      return { data: matches ? entity : undefined };
    } catch (err) {
      const error = toRequestError(err);

      return { error };
    }
  };

  // Populate already-loaded mutual-list caches for a freshly created entity —
  // e.g. so a `refund-line-item` created via `createEntity` or `executeTransaction`
  // immediately appears in an already-fetched
  // `useMutuals(Entity.REFUND, Entity.REFUND_LINE_ITEM, ...)` list, instead of
  // only showing up after that list's next refetch. `payload` is the raw
  // create payload (its mutual fields live there, not necessarily on the
  // server's returned `data.data`).
  const populateMutualsForCreatedEntity = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    state: any,
    entityType: Entity,
    data: CreatedEntity<Entity>,
    payload: Record<string, any>,
  ) => {
    const relations: Record<string, MutualField> =
      state.config[entityType]?.mutuals ?? {};

    for (const [field, relation] of Object.entries(relations)) {
      const { target, mutual: link } = relation;
      const byEntityType = target as unknown as Entity;
      const sent = payload[field];
      if (!sent) continue;

      for (const item of (Array.isArray(sent)
        ? sent
        : [sent]) as MutualItem[]) {
        const byEntityId = typeof item === 'string' ? item : item.id;
        // As Core stores it: the mutual field's own data over what was sent, and
        // defaults for the rest. What a function computes is only known there.
        const mutualData = fillDefaults(
          {
            fields:
              (link?.asEntity
                ? state.config[link.asEntity]?.fields
                : link?.data?.shape) ?? {},
          },
          {
            ...(typeof item === 'string' ? {} : item.data),
            ...(typeof relation.data === 'object' && relation.data),
          },
        );
        const mutualKey = getMutualStateKey(
          byEntityType,
          byEntityId,
          entityType,
        );
        if (state.mutual[mutualKey] && state.mutual[mutualKey].isFirstFetched) {
          // The mutual processor links it a moment after the create.
          rememberListChange(mutualKey, data.entityId, true);
          state.mutual[mutualKey].dataMap.set(data.entityId, {
            entityId: data.entityId,
            entityType,
            byEntityId,
            byEntityType,
            mutualId: '',
            data: data.data,
            mutualData,
            createdAt: data.createdAt,
            updatedAt: data.updatedAt,
            mutualUpdatedAt: data.updatedAt,
          });
        }
      }
    }
  };

  const createEntity = async <T extends Entity>(
    entityType: T,
    entity: DraftEntity<T>,
    opts: CommonOptions = {},
  ) => {
    const entityService = makeEntityService(entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      const { data } = await entityService.createEntity(entity, opts);
      if (!opts.customUrl) noteServerCopy(entityType, data);

      monoriseStore.setState(
        produce((state) => {
          // The newest copy: a live event for the entity can arrive before
          // this response.
          const { dataMap } = entitySlice(state, entityType);
          dataMap.set(
            data.entityId,
            opts.customUrl
              ? data
              : newestCopy(entityType, data, dataMap.get(data.entityId)),
          );

          reconcileTaggedEntityStore(state, entityType, data.entityId, data);

          // auto-populate mutual store based on entity config
          populateMutualsForCreatedEntity(
            state,
            entityType,
            data as CreatedEntity<Entity>,
            entity as Record<string, any>,
          );
        }),
        undefined,
        `mr/entity/create/${entityType}`,
      );

      rememberTagCreate(entityType, data.entityId);
      noteCreate(entityType, data.entityId);
      return { data };
    } catch (err) {
      const error = toRequestError(err);

      onError?.(error);

      return { error };
    }
  };

  const upsertEntity = async <T extends Entity>(
    entityType: T,
    id: string,
    entity: DraftEntity<T>,
    opts: CommonOptions = {},
  ) => {
    const entityService = makeEntityService(entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      const { data } = await entityService.upsertEntity(id, entity, opts);
      // A custom endpoint's response may have any shape, as for getEntity.
      if (!opts.customUrl) noteServerCopy(entityType, data);

      monoriseStore.setState(
        produce((state) => {
          entitySlice(state, entityType).dataMap.set(data.entityId, data);
          if (!opts.customUrl) {
            propagateEntityDataToMutuals(state, entityType, id, data.data);
          }
          updateSearchResult(state, entityType, data as CreatedEntity<Entity>);
        }),
        undefined,
        `mr/entity/upsert/${entityType}/${id}`,
      );
      noteCreate(entityType, id);
      return { data };
    } catch (err) {
      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  // Reconcile membership in loaded tag lists after a local write, while the
  // backend tag processor catches up.
  const reconcileTaggedEntityStore = (
    state: ReturnType<MonoriseStore['getState']>,
    entityType: Entity,
    id: string,
    data: CreatedEntity<Entity>,
  ) => {
    const tags = state.config[entityType]?.tags ?? {};

    for (const [name, tagsOf] of Object.entries(tags)) {
      // None for an async tag: which lists it's in waits for the next read,
      // but the lists that hold it show its new data.
      const processorResults = localTags(tagsOf, data);

      for (const tagKey of Object.keys(state.tag)) {
        const [tagEntityType, tagName, ...paramParts] = tagKey.split('/');
        if (
          (tagEntityType as unknown as Entity) !== entityType ||
          tagName !== name
        ) {
          continue;
        }

        const slice = state.tag[tagKey];
        if (!slice?.dataMap) {
          continue;
        }

        if (!processorResults) {
          if (slice.dataMap.has(id)) slice.dataMap.set(id, data);
          continue;
        }

        // parse params (group/start/end/query/...) back out of the key
        const keyParams: Record<string, string> = {};
        for (const part of paramParts) {
          const colonIdx = part.indexOf(':');
          if (colonIdx > 0) {
            keyParams[part.substring(0, colonIdx)] = decodeURIComponent(
              part.substring(colonIdx + 1),
            );
          }
        }

        const matches = processorResults.some((tag) =>
          matchesTagQuery(data, tag, keyParams),
        );

        if (matches) {
          // keep/patch existing members, and add to newly-matching loaded
          // slices (appended; a later fetch restores exact sort order)
          if (slice.isFirstFetched || slice.dataMap.has(id)) {
            slice.dataMap.set(id, data);
          }
        } else if (slice.dataMap.has(id)) {
          // no longer belongs here — drop the stale member (the re-bucket)
          slice.dataMap.delete(id);
        }
      }
    }
  };

  // The newest copy of each entity this client got from the server whose
  // `updatedAt` is the entity's own version: from getEntity, a write, a tag
  // listing or a unique lookup, none through a custom URL. A copy older than
  // that read a lagging replica or raced a write, so the newer one is kept.
  // Kept apart from the entity map, whose entries can be local copies or
  // mutual records. A mutual record's data counts only at the version its
  // `dataUpdatedAt` says (see `linkedCopy`): its `updatedAt` is the time the
  // link was made when that's later than the entity's last change, so it
  // isn't always its data's version.
  const serverCopies = new Map<Entity, Map<string, CreatedEntity<Entity>>>();
  // Whether a copy was noted since the store last changed.
  let copiesNoted = false;
  const versionOf = (copy?: { updatedAt?: string }) =>
    copy?.updatedAt ? new Date(copy.updatedAt).getTime() : Number.NaN;
  // A remembered copy counts only while the store holds its entity. Once an
  // app resets the store (on sign-out, say) or the entity leaves it, the copy
  // is forgotten. That happens at once, so a later read that stores the entity
  // again doesn't bring the copy back, even one that doesn't look at copies
  // (an entity list, a local change). A read notes its copy just before it
  // stores it, so copies are checked when the store next changes.
  monoriseStore.subscribe((state, previous) => {
    if (!copiesNoted && state.entity === previous.entity) return;
    for (const [entityType, copies] of serverCopies) {
      const held = state.entity?.[entityType]?.dataMap;
      if (!copiesNoted && held === previous.entity?.[entityType]?.dataMap) {
        continue;
      }
      for (const entityId of copies.keys()) {
        if (!held?.has(entityId)) copies.delete(entityId);
      }
    }
    copiesNoted = false;
  });
  const rememberedCopy = (entityType: Entity, entityId: string) =>
    serverCopies.get(entityType)?.get(entityId);
  const noteServerCopy = (
    entityType: Entity,
    copy?: CreatedEntity<Entity>,
    readAt?: number,
  ) => {
    if (!copy?.entityId || !copy.data || typeof copy.data !== 'object') return;
    noteRead(readRef.entity(entityType, copy.entityId), readAt);
    rememberCopy(entityType, copy);
  };
  // Remembers a server copy when it's the newest. Not a read of the entity
  // by itself: see `noteLinkedCopy`.
  const rememberCopy = (entityType: Entity, copy: CreatedEntity<Entity>) => {
    // Without a version it can't be compared, and would stop a later copy
    // from being recorded.
    const version = versionOf(copy);
    if (Number.isNaN(version)) return;
    const known = rememberedCopy(entityType, copy.entityId);
    if (!known || version > versionOf(known)) {
      const copies = serverCopies.get(entityType) ?? new Map();
      serverCopies.set(entityType, copies.set(copy.entityId, copy));
      copiesNoted = true;
    }
  };
  // An entity was deleted, by this client or, in a live event, by another.
  // Called before the store drops it, for its `createdAt`. A relationship
  // record cached in its place has the link's.
  const noteDelete = (entityType: Entity, entityId: string) => {
    const cached = monoriseStore
      .getState()
      .entity[entityType]?.dataMap.get(entityId);
    // A copy from a relationship record has no `createdAt` of the entity's.
    const known = rememberedCopy(entityType, entityId);
    const entity = cached && !('mutualId' in cached) ? cached : undefined;
    rememberEntityChange(entityType, entityId, {
      deleted: true,
      // A live event can repeat this client's own delete, when nothing is
      // cached any more.
      createdAt:
        known?.createdAt ??
        entity?.createdAt ??
        recentChange(entityType, entityId)?.createdAt,
    });
    serverCopies.get(entityType)?.delete(entityId);
    // A link to it shown on its own goes too: a live update drops only the
    // entity.
    const gone = Object.keys(monoriseStore.getState().mutual).filter((key) => {
      const parsed = parseMutualStateKey(key);
      return parsed.entity === entityType && parsed.entityId === entityId;
    });
    if (gone.length) {
      monoriseStore.setState(
        produce((state) => {
          for (const key of gone) delete state.mutual[key];
        }),
        undefined,
        `mr/entity/delete/${entityType}/${entityId}/links`,
      );
    }
  };
  const isOlderThanServerCopy = (
    entityType: Entity,
    entityId: string,
    updatedAt?: string,
  ) =>
    versionOf({ updatedAt }) < versionOf(rememberedCopy(entityType, entityId));
  // The copy to keep: `copy`, or the newest server copy when that is newer.
  // A copy without an `updatedAt` is kept as it is.
  const keepNewer = <C extends { entityId?: string; updatedAt?: string }>(
    entityType: Entity,
    copy: C,
  ): C => {
    if (!copy?.entityId) return copy;
    const known = rememberedCopy(entityType, copy.entityId);
    if (!known || !(versionOf(known) > versionOf(copy))) return copy;
    // A copy from a relationship record has no `createdAt` of the entity's.
    return (known.createdAt === undefined
      ? { ...known, createdAt: (copy as { createdAt?: string }).createdAt }
      : known) as unknown as C;
  };
  // The copy to store for a server copy just read: the newer of it and the
  // newest server copy, unless the cached copy is newer still. A local change
  // keeps the version of the copy it was made on, so the next server copy
  // read after it replaces it, as documented.
  const newestCopy = <C extends CreatedEntity<Entity>>(
    entityType: Entity,
    copy: C,
    cached?: C,
  ): C => {
    const newest = keepNewer(entityType, copy);
    return cached && isNewerEntity(cached, copy) ? cached : newest;
  };
  // A server copy from elsewhere, such as a live event: remembered, and
  // returned as the copy to store. The WebSocket hooks call it.
  const receiveServerCopy = <C extends CreatedEntity<Entity>>(
    entityType: Entity,
    copy: C,
    cached?: C,
  ): C => {
    // Not over a delete just seen: the copy may only lag it.
    if (!cached && !isDeletedCopy(entityType, copy)) {
      noteCreate(entityType, copy.entityId);
    }
    noteServerCopy(entityType, copy);
    return newestCopy(entityType, copy, cached);
  };

  // A relationship record's data, as a server copy of its entity at the
  // version `dataUpdatedAt` says. Core stores that with each copy; a record
  // written before then doesn't have it, and isn't one.
  const linkedCopy = (
    entityType: Entity,
    record?: Partial<Mutual>,
  ): CreatedEntity<Entity> | undefined =>
    record?.dataUpdatedAt &&
    record.entityId &&
    record.data &&
    typeof record.data === 'object'
      ? ({
          entityType,
          entityId: record.entityId,
          data: record.data,
          updatedAt: record.dataUpdatedAt,
        } as unknown as CreatedEntity<Entity>)
      : undefined;
  // Remembers a relationship record's copy of its entity, when it's one.
  // The record has only the link's `createdAt`, so the copy takes the
  // entity's from the copy it replaces, or from the cached entity: a delete
  // keeps it, to tell a copy of the entity created again from a lagging one.
  // It isn't a read of the entity: the cache can then hold the relationship
  // record in the entity's place, which `refetchAfterMs` still replaces.
  const noteLinkedCopy = (
    entityType: Entity,
    record?: Partial<Mutual>,
    cached: { createdAt?: string } | undefined = monoriseStore
      .getState()
      .entity[entityType]?.dataMap.get(record?.entityId ?? ''),
  ) => {
    const copy = linkedCopy(entityType, record);
    if (!copy || isDeletedCopy(entityType, copy)) return;
    const createdAt =
      rememberedCopy(entityType, copy.entityId)?.createdAt ??
      (cached && !('mutualId' in cached) ? cached.createdAt : undefined);
    rememberCopy(entityType, createdAt ? { ...copy, createdAt } : copy);
  };
  // The version of the entity a cached entry holds: a relationship record's
  // `dataUpdatedAt`, or an entity's `updatedAt`. NaN when it doesn't say.
  const cachedVersionOf = (cached?: {
    updatedAt?: string;
    dataUpdatedAt?: string;
  }) =>
    versionOf(
      cached && 'mutualId' in cached
        ? { updatedAt: cached.dataUpdatedAt }
        : cached,
    );
  // Whether the cached entry holds a newer version of the entity than a
  // relationship record's copy, which mustn't replace it then. A record
  // without `dataUpdatedAt` replaces it, as before.
  const isNewerThanLinkedCopy = (
    cached: { updatedAt?: string; dataUpdatedAt?: string } | undefined,
    record: Partial<Mutual>,
  ) => cachedVersionOf(cached) > versionOf({ updatedAt: record.dataUpdatedAt });
  // A relationship record from a live event, on a draft of the store. Its
  // copy of an entity this client holds is remembered, and replaces the
  // cached one unless that's newer or holds the same data. Returns the
  // record to keep, with a newer copy's data. A record without
  // `dataUpdatedAt` is kept as it came.
  const receiveLinkedCopy = <M>(
    // biome-ignore lint/suspicious/noExplicitAny: an immer draft of the store, as the other store helpers take it
    state: any,
    entityType: Entity,
    record: M,
  ): M => {
    const copy = linkedCopy(entityType, record as Partial<Mutual>);
    const entityMap = state.entity?.[entityType]?.dataMap;
    const cached = copy && entityMap?.get(copy.entityId);
    if (!copy || !cached) return record;
    noteLinkedCopy(entityType, record as Partial<Mutual>, cached);
    const kept = withNewestData(entityType, record as unknown as Mutual);
    if (
      !isNewerThanLinkedCopy(cached, record as Partial<Mutual>) &&
      !isSameJson(cached.data, copy.data)
    ) {
      entityMap.set(
        copy.entityId,
        'mutualId' in cached
          ? kept
          : { ...cached, data: copy.data, updatedAt: copy.updatedAt },
      );
    }
    return kept as unknown as M;
  };

  // Copies an entity's `.data` into every loaded mutual list it appears in
  // (the entity's OWN dataMap entry is set by the caller). Shared by getEntity
  // and the writes (editEntity/adjustEntity/upsertEntity/executeTransaction's
  // update/adjust branch), kept as one place so these paths can't drift
  // apart. A list whose copy already holds that data is left as it is, so a
  // repeat fetch doesn't re-render its consumers. A response without a data
  // object, e.g. from a custom endpoint, changes nothing.
  const propagateEntityDataToMutuals = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    state: any,
    entityType: Entity,
    entityId: string,
    data: Record<string, any>,
  ) => {
    if (!data || typeof data !== 'object') return;
    for (const key of Object.keys(state.mutual)) {
      const { entity: mutualEntityType } = parseMutualStateKey(key);
      if (mutualEntityType === entityType) {
        const mutual = state.mutual[key].dataMap.get(entityId);
        if (mutual && !isSameJson(mutual.data, data)) {
          state.mutual[key].dataMap = new Map(state.mutual[key].dataMap).set(
            entityId,
            { ...mutual, data },
          );
        }
      }
    }
  };

  // Removes a deleted entity's own dataMap entry, its forward-side mutual
  // entries (lists it's a MEMBER of — the reverse side, lists keyed BY this
  // entity, is deleteLocalMutualsByEntity's job, since that needs full entity
  // config), and its tag-store entries. Shared by deleteEntity/
  // executeTransaction's delete branch.
  const deleteEntityFromStores = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    state: any,
    entityType: Entity,
    entityId: string,
  ) => {
    state.entity[entityType]?.dataMap.delete(entityId);
    removeFromSearchResults(state, entityType, entityId);

    for (const key of Object.keys(state.mutual)) {
      const { entity: mutualEntityType } = parseMutualStateKey(key);
      if (mutualEntityType === entityType) {
        if (state.mutual[key].dataMap.has(entityId)) {
          rememberListChange(key, entityId, false);
        }
        state.mutual[key].dataMap.delete(entityId);
      }
    }

    for (const tagKey of Object.keys(state.tag)) {
      const [tagEntityType] = tagKey.split('/');
      if ((tagEntityType as unknown as Entity) === entityType) {
        state.tag[tagKey]?.dataMap?.delete(entityId);
      }
    }
  };

  const editEntity = async <T extends Entity>(
    entityType: T,
    id: string,
    entity: DraftEntityUpdate<T> & { $condition?: NamedCondition },
    opts: CommonOptions = {},
  ) => {
    const entityService = makeEntityService(entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      const { data } = await entityService.editEntity(id, entity, opts);
      if (!opts.customUrl) noteServerCopy(entityType, data);

      monoriseStore.setState(
        produce((state) => {
          entitySlice(state, entityType).dataMap.set(data.entityId, data);

          propagateEntityDataToMutuals(state, entityType, id, data.data);

          // re-bucket across loaded tag slices (add where now matches, drop
          // where it no longer does) instead of only patching in place
          reconcileTaggedEntityStore(
            state,
            entityType,
            id,
            data as CreatedEntity<Entity>,
          );
          updateSearchResult(state, entityType, data as CreatedEntity<Entity>);
        }),
        undefined,
        `mr/entity/edit/${entityType}/${id}`,
      );
      return { data };
    } catch (err) {
      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  const adjustEntity = async <T extends Entity>(
    entityType: T,
    id: string,
    adjustments: Record<string, number>,
    opts: CommonOptions & { condition?: NamedCondition } = {},
  ) => {
    const entityService = makeEntityService(entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      const { data } = await entityService.adjustEntity(id, adjustments, opts);
      if (!opts.customUrl) noteServerCopy(entityType, data);

      // Update local store with server response
      monoriseStore.setState(
        produce((state) => {
          entitySlice(state, entityType).dataMap.set(data.entityId, data);

          propagateEntityDataToMutuals(state, entityType, id, data.data);

          // Propagate to tag stores — re-bucket across loaded slices (an
          // adjustment can move an entity between groups when group/sortValue
          // derive from the adjusted fields), not just patch in place.
          reconcileTaggedEntityStore(
            state,
            entityType,
            id,
            data as CreatedEntity<Entity>,
          );
          updateSearchResult(state, entityType, data as CreatedEntity<Entity>);
        }),
        undefined,
        `mr/entity/adjust/${entityType}/${id}`,
      );

      return { data };
    } catch (err: any) {
      // Condition failed, usually because another write just changed the
      // entity: read the latest write, as a plain read can still return the
      // copy from before it.
      if (err?.response?.status === 409) {
        await getEntity(entityType, id, { latest: true });
      }

      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  const deleteEntity = async <T extends Entity>(
    entityType: T,
    id: string,
    opts: CommonOptions = {},
  ) => {
    const entityService = makeEntityService(entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      await entityService.deleteEntity(id, opts);
      noteDelete(entityType, id);
      deleteLocalMutualsByEntity(entityType, id);

      monoriseStore.setState(
        produce((state) => {
          deleteEntityFromStores(state, entityType, id);
        }),
        undefined,
        `mr/entity/delete/${entityType}/${id}`,
      );
      return { data: { entityId: id } }; // Indicate success with the deleted ID
    } catch (err) {
      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  // Runs a multi-entity atomic write (`coreService.executeTransaction`,
  // backed by a real DynamoDB TransactWriteItems) and folds each op's result
  // back into the local store — the same cache guarantee createEntity/
  // editEntity/adjustEntity/deleteEntity already give a single-entity call,
  // so a caller doesn't have to hand-roll cache patching (or force a
  // refetch) just because their write happened to span more than one entity.
  const executeTransaction = (
    operations: TransactionOperation[],
    opts: CommonOptions = {},
  ) => runTransaction(operations, opts);

  // `hookKey`: the key of the useExecuteTransaction that made the call, which
  // reports its loading and errors whatever operations it sent.
  const runTransaction = async (
    operations: TransactionOperation[],
    opts: CommonOptions = {},
    hookKey?: string,
  ) => {
    const onError = opts.onError ?? defaultOnError;
    const isInterruptive = opts.isInterruptive ?? true;
    const stateRequestKeys = Array.from(
      new Set([
        ...(hookKey ? [hookKey] : []),
        getTransactionRequestKey(operations),
        ...operations.flatMap(getTransactionOperationRequestKeys),
      ]),
    );
    // The joined key is namespaced under `transaction/` so it can never
    // match a single-entity action's own key — using e.g. one operation key
    // directly would let a standalone editEntity/createEntity call on that
    // same target collide with this transaction via lib/api.ts's
    // `ongoingRequests` dedupe, handing either caller the other's
    // differently-shaped response. Unique per call rather than deterministic,
    // because a transaction is a batch of non-idempotent writes -- see
    // createTransactionCallRequestKey for why deduping them silently loses
    // writes. Pass `opts.requestKey` explicitly to opt back into dedupe.
    const callRequestKey =
      opts.requestKey ?? createTransactionCallRequestKey(operations);
    const callPromise = coreService.executeTransaction(operations, {
      ...opts,
      requestKey: callRequestKey,
    });
    const loadingMessage = opts.feedback?.loading ?? 'Processing transaction';

    // Drive the transaction hook's key plus the same per-target loading/error
    // signal a standalone
    // createEntity/editEntity/adjustEntity/deleteEntity call on each op's
    // target would have driven, so a component checking any op's target via
    // useLoadStore/getError sees "mutating" during a transaction too. `request`
    // is deliberately omitted here — passing it would register these keys in
    // `ongoingRequests` too, letting a concurrent standalone call on the same
    // target dedupe onto (and never actually send) its own write. These keys
    // exist purely for loading/error *signaling*, not for de-duplicating this
    // HTTP call — that's callRequestKey's job.
    for (const requestKey of stateRequestKeys) {
      startLoading({ requestKey, isInterruptive, message: loadingMessage });
    }

    // Tracks whether the network call itself has already resolved and had
    // its success-path loading/error signaling run — so if the cache-fold
    // below throws (a tag processor, a bad payload, ...), the catch block
    // doesn't ALSO run the failure-path signaling for keys that were already
    // correctly cleared, which would both mis-decrement stacks shared with
    // other concurrent calls on those same keys and report a transaction
    // that actually committed as failed.
    let settled = false;

    try {
      const { data } = await callPromise;

      for (const requestKey of stateRequestKeys) {
        endLoading({ requestKey, isInterruptive, skipDedupe: true });
        clearError(requestKey);
      }
      settled = true;

      const deletedEntities: { entityType: Entity; entityId: string }[] = [];
      for (const { operation, entityType, entityId } of data.results) {
        if (operation === 'deleteEntity') noteDelete(entityType, entityId);
      }

      monoriseStore.setState(
        produce((state) => {
          data.results.forEach((entry, index) => {
            const { entityType, entityId } = entry;

            if (entry.operation === 'deleteEntity') {
              deleteEntityFromStores(state, entityType, entityId);
              deletedEntities.push({ entityType, entityId });
              return;
            }

            // createMutual / updateMutual / deleteMutual: the same store
            // updates the standalone createMutual / editMutual / deleteMutual
            // actions make, on both sides of the link.
            if (
              entry.operation === 'createMutual' ||
              entry.operation === 'updateMutual' ||
              entry.operation === 'deleteMutual'
            ) {
              const byEntityType = entry.byEntityType as Entity;
              const byEntityId = entry.byEntityId as string;
              const bySide = getMutualStateKey(
                byEntityType,
                byEntityId,
                entityType,
              );
              const side = getMutualStateKey(
                entityType,
                entityId,
                byEntityType,
              );

              rememberLinkChange(
                byEntityType,
                byEntityId,
                entityType,
                entityId,
                entry.operation !== 'deleteMutual',
              );
              if (entry.operation === 'deleteMutual') {
                state.mutual[bySide]?.dataMap.delete(entityId);
                state.mutual[side]?.dataMap.delete(byEntityId);
                delete state.mutual[aloneKey(bySide, entityId)];
                delete state.mutual[aloneKey(side, byEntityId)];
                return;
              }

              // An updateMutual whose post-commit read failed carries no
              // stored values — leave the cache alone rather than guess at
              // the merge, as for updateEntity below.
              if (entry.operation === 'updateMutual' && !entry.mutualData) {
                return;
              }

              const mutual = {
                byEntityType,
                byEntityId,
                entityType,
                entityId,
                mutualId: entry.mutualId,
                data: entry.data ?? {},
                mutualData: entry.mutualData ?? {},
                createdAt: entry.createdAt,
                updatedAt: entry.updatedAt,
                mutualUpdatedAt: entry.mutualUpdatedAt,
              } as unknown as Mutual;

              if (!state.mutual[bySide]) {
                state.mutual[bySide] = { dataMap: new Map() };
              }
              state.mutual[bySide].dataMap = new Map(
                state.mutual[bySide]?.dataMap,
              ).set(entityId, mutual);

              if (!state.mutual[side]) {
                state.mutual[side] = { dataMap: new Map() };
              }
              const byEntityData =
                state.entity[byEntityType]?.dataMap.get(byEntityId)?.data ?? {};
              state.mutual[side].dataMap = new Map(
                state.mutual[side]?.dataMap,
              ).set(byEntityId, flipMutual(mutual, byEntityData));
              return;
            }

            if (entry.operation === 'createEntity') {
              const createdEntity = {
                entityId,
                entityType,
                data: entry.data ?? {},
                createdAt: entry.createdAt,
                updatedAt: entry.updatedAt,
              } as unknown as CreatedEntity<Entity>;

              entitySlice(state, entityType).dataMap.set(
                entityId,
                createdEntity,
              );

              const op = operations[index] as TransactionCreateEntity;
              populateMutualsForCreatedEntity(
                state,
                entityType,
                createdEntity,
                op?.payload as Record<string, any>,
              );
              reconcileTaggedEntityStore(
                state,
                entityType,
                entityId,
                createdEntity,
              );
              return;
            }

            // updateEntity / adjustEntity. `entry.data` is populated either
            // by the write itself or by transaction.service.ts's Phase 4
            // read-back — only patch the cache when we actually have fresh
            // data to patch it with, rather than guessing at a partial merge.
            const existing = state.entity[entityType]?.dataMap.get(entityId);
            if (!existing && !entry.data) return;

            if (!entry.data) {
              // No fresh data, but we do know the write landed — bump the
              // timestamp so at least `updatedAt` isn't stale, without
              // touching `.data` (and so without needing to re-bucket tags).
              if (entry.updatedAt) {
                entitySlice(state, entityType).dataMap.set(entityId, {
                  ...existing,
                  updatedAt: entry.updatedAt,
                });
              }
              return;
            }

            const updated = {
              ...(existing ?? { entityId, entityType }),
              data: entry.data,
              updatedAt: entry.updatedAt ?? existing?.updatedAt,
            } as unknown as CreatedEntity<Entity>;

            entitySlice(state, entityType).dataMap.set(entityId, updated);
            // From the response, not the draft, which is revoked after this.
            noteServerCopy(entityType, {
              entityType,
              entityId,
              data: entry.data,
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
            } as unknown as CreatedEntity<Entity>);
            propagateEntityDataToMutuals(
              state,
              entityType,
              entityId,
              updated.data,
            );
            reconcileTaggedEntityStore(state, entityType, entityId, updated);
            updateSearchResult(state, entityType, updated);
          });
        }),
        undefined,
        'mr/entity/execute-transaction',
      );

      for (const entry of data.results) {
        if (entry.operation === 'createEntity') {
          rememberTagCreate(entry.entityType, entry.entityId);
          noteCreate(entry.entityType, entry.entityId);
        }
      }

      // Reverse-side mutual cleanup for deletes (lists keyed BY the deleted
      // entity itself) — mirrors deleteEntity's own use of this helper, which
      // needs full entity config and does its own separate setState.
      for (const { entityType, entityId } of deletedEntities) {
        deleteLocalMutualsByEntity(entityType, entityId);
      }

      return { data };
    } catch (err) {
      if (!settled) {
        // The axios interceptor already ran its own error handling for
        // callRequestKey (endLoading + setError) — read back whatever
        // appError it computed and mirror it onto every op's key, rather
        // than re-deriving the AxiosError → ApplicationRequestError shaping
        // logic here.
        const callAppError = getError(callRequestKey);
        for (const requestKey of stateRequestKeys) {
          endLoading({ requestKey, isInterruptive, skipDedupe: true });
          if (callAppError) {
            setError({ requestKey, error: callAppError });
          }
        }
        // A generated key cannot be recomputed by a consumer or reused by a
        // later success, so retaining its interceptor error would leak one
        // unreachable errorStack entry per failed transaction. Explicit keys
        // remain observable and are therefore left intact.
        if (!opts.requestKey) {
          clearError(callRequestKey);
        }
      }

      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  // The options each relationship list's first page was read with, by state
  // key: what shapes the request (limit, params, customUrl, noData), so a
  // refill (refetchMutuals) reads the same page again. Without them Core
  // returns the whole list.
  const listReadOptions = new Map<
    string,
    Pick<
      RelationshipReadOptions,
      'limit' | 'params' | 'customUrl' | 'noData' | 'latest'
    >
  >();

  // A server copy newer than a record's data replaces it. The data's version
  // is the record's `dataUpdatedAt`. A record without it has only its
  // `updatedAt`, which is the data's version or the time the link was made
  // when that's later: a server copy newer than that holds newer data, but
  // one older may not, and the record's data is kept. The record's own
  // `updatedAt` doesn't go back.
  const withNewestData = <M extends Mutual>(
    entityType: Entity,
    record: M,
  ): M => {
    const known = record?.entityId
      ? rememberedCopy(entityType, record.entityId)
      : undefined;
    const version = versionOf({
      updatedAt: record?.dataUpdatedAt ?? record?.updatedAt,
    });
    if (!known || !(versionOf(known) > version)) return record;
    return {
      ...record,
      data: known.data,
      updatedAt:
        versionOf(record) > versionOf(known)
          ? record.updatedAt
          : known.updatedAt,
      ...(record.dataUpdatedAt !== undefined && {
        dataUpdatedAt: known.updatedAt,
      }),
    };
  };

  // The list after a page of it was read. Page one replaces the list; a later
  // page extends it. Links this client changed a moment ago stay as it left
  // them.
  const mergeMutualPage = (
    page: Mutual[],
    existing: { dataMap: Map<string, Mutual> } | undefined,
    changes: Map<string, LinkChange> | undefined,
    isLaterPage: boolean,
  ) => {
    const dataMap = new Map<string, Mutual>(
      isLaterPage && existing ? existing.dataMap : [],
    );
    for (const record of page) {
      // Removed here a moment ago: the read lags the removal.
      if (changes?.get(record.entityId)?.linked === false) continue;
      dataMap.set(record.entityId, record);
    }
    if (!isLaterPage && existing) {
      // Added here a moment ago: the read lags the link.
      for (const [id, change] of changes ?? []) {
        const kept = existing.dataMap.get(id);
        if (change.linked && kept && !dataMap.has(id)) dataMap.set(id, kept);
      }
    }
    return dataMap;
  };

  // The relationships shown on their own beside a list, after a page of it
  // was read. One the page lists is shown from the list. Page one may leave
  // out one a mounted useMutual shows, which may be on a later page: it's
  // kept, or moved out of the list, on its own. The others go, as from the
  // list. Page one with no page after it is the whole list, so one it leaves
  // out has gone.
  const settleLinksAlone = (
    // biome-ignore lint/suspicious/noExplicitAny: an immer draft of the store, as the other store helpers take it
    state: any,
    listKey: string,
    page: Mutual[],
    before: { dataMap?: Map<string, Mutual> } | undefined,
    { isPageOne, isWholeList }: { isPageOne: boolean; isWholeList: boolean },
  ) => {
    for (const { entityId } of page) {
      delete state.mutual[aloneKey(listKey, entityId)];
    }
    if (!isPageOne) return;

    const prefix = aloneKey(listKey, '');
    for (const key of Object.keys(state.mutual)) {
      if (!key.startsWith(prefix) || key.includes('/', prefix.length)) continue;
      if (isWholeList || !linkWatchers.has(key)) delete state.mutual[key];
    }
    if (isWholeList) return;
    const listed = state.mutual[listKey].dataMap;
    for (const key of linkWatchers.keys()) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      const link = before?.dataMap?.get(id);
      if (link && !listed.has(id)) {
        state.mutual[key] = { dataMap: new Map([[id, link]]) };
      }
    }
  };

  const readEntitiesByEntity = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    id: string,
    opts: RelationshipReadOptions = {},
    chainEntityQuery?: string,
  ) => {
    const onError = opts.onError ?? defaultOnError;
    const selfKey =
      opts.stateKey ??
      getMutualStateKey(
        byEntityType,
        id,
        entityType,
        undefined,
        chainEntityQuery,
      );
    const mutualService = makeMutualService(byEntityType, entityType);
    const store = monoriseStore.getState();
    const mutualState = store.mutual[selfKey] || {};
    const { isFirstFetched } = mutualState;
    const requestKey = getMutualRequestKey(
      'list',
      byEntityType,
      entityType,
      id,
      undefined,
      chainEntityQuery,
    );
    const isLoading = checkIsLoading(requestKey);
    const error = getError(requestKey);
    // As for getEntity, `latest` reads from the server rather than return the
    // cache, unless `forceFetch: false` is passed.
    const forceFetch = opts.forceFetch ?? opts.latest;

    if (!forceFetch) {
      if (error) {
        onError(error);
        return { error };
      }

      if (isFirstFetched || isLoading) {
        return {
          data: {
            entities: Array.from(mutualState.dataMap?.values() || []),
            lastKey: mutualState.lastKey,
          },
        };
      }
    }

    try {
      const { data } = await mutualService.listEntitiesByEntity(
        id,
        opts,
        chainEntityQuery,
      );
      if (!opts.params?.lastKey) {
        const { lastKey: _cursor, ...params } = opts.params ?? {};
        listReadOptions.set(selfKey, {
          ...(opts.limit !== undefined && { limit: opts.limit }),
          ...(Object.keys(params).length > 0 && { params }),
          ...(opts.customUrl && { customUrl: opts.customUrl }),
          ...(opts.noData !== undefined && { noData: opts.noData }),
          ...(opts.latest !== undefined && { latest: opts.latest }),
        });
      }
      const { entities: fetched, lastKey } = data;
      // A record that says which version of its entity its data is counts
      // as a server copy of it. A custom endpoint's rows may have any shape.
      if (!opts.customUrl) {
        for (const record of fetched) noteLinkedCopy(entityType, record);
      }
      const entities = fetched.map((record) =>
        withNewestData(entityType, record),
      );
      const newEntityDataMap = new Map();

      for (const i in entities) {
        newEntityDataMap.set(entities[i].entityId, entities[i]);
      }

      // A read from page one replaces the list, so a link that has gone
      // drops out. A later page (`lastKey`) extends it.
      const cursor = opts.params?.lastKey;
      const changes = getLinkChanges(selfKey);
      const listed = new Set<string>(
        entities.map((entity: { entityId: string }) => entity.entityId),
      );

      monoriseStore.setState(
        produce((state) => {
          for (const [key, value] of newEntityDataMap) {
            // By ID alone: a relationship record's `createdAt` is the link's.
            if (isDeletedCopy(entityType, { entityId: key })) continue;
            const entityMap = state.entity[entityType]?.dataMap;
            if (isNewerThanLinkedCopy(entityMap?.get(key), value)) continue;
            entityMap?.set(key, value);
          }

          const existing = state.mutual[selfKey];
          state.mutual[selfKey] = {
            ...existing,
            dataMap: mergeMutualPage(entities, existing, changes, !!cursor),
            isFirstFetched: true,
            lastKey,
          };
          // useMutual reads a plain list, not one under a custom key or with
          // a chain query.
          if (selfKey === getMutualStateKey(byEntityType, id, entityType)) {
            settleLinksAlone(state, selfKey, entities, existing, {
              isPageOne: !cursor,
              isWholeList: !cursor && !lastKey,
            });
          }
        }),
        undefined,
        `mr/mutual/list/${selfKey}`,
      );
      if (!cursor) noteRead(readRef.mutualList(selfKey));

      // Once the server's list shows a change, it needn't be kept. A removal
      // shows only in a whole list: page one with no page after it.
      for (const [id, change] of changes ?? []) {
        if (
          change.linked
            ? listed.has(id)
            : !cursor && !lastKey && !listed.has(id)
        ) {
          changes?.delete(id);
        }
      }

      return { data: { ...data, entities } };
    } catch (err) {
      const error = toRequestError(err);

      return { error };
    }
  };

  // The forced read of each mutual list in flight, by request key, and the
  // page it asked for.
  const mutualListRequests = new Map<
    string,
    {
      cursor?: string;
      latest: boolean;
      promise: ReturnType<typeof readEntitiesByEntity>;
    }
  >();

  const readOrJoinMutualList = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    id: string,
    opts: RelationshipReadOptions = {},
    chainEntityQuery?: string,
  ) => {
    if (!(opts.forceFetch ?? opts.latest)) {
      return readEntitiesByEntity(
        byEntityType,
        entityType,
        id,
        opts,
        chainEntityQuery,
      );
    }

    // Every page of a list shares one request key, so the HTTP layer hands a
    // read made while another is in flight that read's response. A refresh
    // needs its own first page: it waits for a later page to land, and for a
    // read this module didn't send (useMutualSocket's), whose page it can't
    // tell. A `latest` one waits for a plain refresh too, which can lag a
    // write and, landing last, would replace its answer.
    const requestKey = getMutualRequestKey(
      'list',
      byEntityType,
      entityType,
      id,
      undefined,
      chainEntityQuery,
    );
    const cursor = opts.params?.lastKey;
    const latest = readsLatest(opts);
    let active = mutualListRequests.get(requestKey);
    while (
      !cursor &&
      !(active && !active.cursor && (active.latest || !latest))
    ) {
      const { ongoingRequests } = monoriseStore.getState().app;
      const pending =
        active?.promise ??
        ongoingRequests.get(requestKey) ??
        ongoingRequests.get(latestRequestKey(requestKey));
      if (!pending) break;
      // Only another reader's request can reject.
      await pending.catch(() => undefined);
      active = mutualListRequests.get(requestKey);
    }
    if (active) return active.promise;

    const promise = readEntitiesByEntity(
      byEntityType,
      entityType,
      id,
      opts,
      chainEntityQuery,
    ).finally(() => mutualListRequests.delete(requestKey));
    mutualListRequests.set(requestKey, { cursor, latest, promise });
    return promise;
  };

  const listEntitiesByEntity = (
    ...args: Parameters<typeof readOrJoinMutualList>
  ): ReturnType<typeof readOrJoinMutualList> => {
    const [byEntityType, entityType, id, opts, chainEntityQuery] = args;
    const stateKey =
      opts?.stateKey ??
      getMutualStateKey(
        byEntityType,
        id,
        entityType,
        undefined,
        chainEntityQuery,
      );
    return trackListRead(stateKey, readOrJoinMutualList(...args));
  };

  // todo: list more mutuals by entity
  // const listMoremutualsByEntity = async (
  //   entityType: Entity,
  //   otherEntityType: Entity,
  //   id: string,
  // ) =>

  const getMutual = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string | null,
    entityId: string,
    opts: RelationshipReadOptions & {
      // if failed to retrieve, would still set a default mutual data
      defaultMutualData?: Record<string, any>;
    } = {},
  ) => {
    const forceFetch = opts.forceFetch ?? opts.latest;
    const selfKey = getMutualStateKey(byEntityType, byEntityId, entityType);
    const mutualService = makeMutualService(byEntityType, entityType);
    const requestKey = getMutualRequestKey(
      'get',
      byEntityType,
      entityType,
      byEntityId,
      entityId,
    );
    const isLoading = checkIsLoading(requestKey);
    const error = getError(requestKey);
    const onError = opts.onError ?? defaultOnError;
    const linkKey = aloneKey(selfKey, entityId);
    const cached = cachedLink(selfKey, entityId) as Mutual<B, T>;

    if (!byEntityId) {
      return { data: cached };
    }

    if (!forceFetch) {
      if (error) {
        onError?.(error);
        return { error };
      }

      if (isLoading || cached) {
        return { data: cached };
      }
    }

    let mutual: Omit<Mutual<B, T>, 'data'>;
    let hasRequestFailed = false;

    try {
      ({ data: mutual } = await mutualService.getMutual(
        byEntityId,
        entityId,
        opts,
      ));
    } catch (err) {
      const error = toRequestError(err);
      // The server has no such link. One shown from its list follows the
      // list.
      if (error.status === 404 && monoriseStore.getState().mutual[linkKey]) {
        monoriseStore.setState(
          produce((state) => {
            delete state.mutual[linkKey];
          }),
          undefined,
          `mr/mutual/get/${linkKey}`,
        );
      }
      // A failed refresh leaves what was read before, not the default.
      if (!opts.defaultMutualData || cached) {
        return { error };
      }

      hasRequestFailed = true;
      mutual = {
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        mutualId: `${byEntityId}-${entityId}`,
        mutualUpdatedAt: new Date().toISOString(),
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        mutualData: opts.defaultMutualData,
      };
    }

    // Removed here a moment ago: a refresh can lag the removal.
    const isRemoved =
      forceFetch &&
      !opts.latest &&
      getLinkChanges(selfKey)?.get(entityId)?.linked === false;
    if (!hasRequestFailed && !isRemoved) {
      if (!opts.customUrl) noteLinkedCopy(entityType, mutual as Mutual<B, T>);
      mutual = withNewestData(entityType, mutual as Mutual<B, T>);
      noteRead(readRef.mutual(selfKey, entityId));
      // Into the store as it is now, not a copy from before the request.
      // Into the list when it holds the link. Otherwise on its own, so the
      // list shows only what its pages read.
      monoriseStore.setState(
        produce((state) => {
          if (state.mutual[selfKey]?.dataMap?.has(mutual.entityId)) {
            state.mutual[selfKey].dataMap.set(mutual.entityId, mutual);
            delete state.mutual[linkKey];
          } else {
            state.mutual[linkKey] = {
              dataMap: new Map([[mutual.entityId, mutual]]),
            };
          }
          state.entity[entityType] ??= { dataMap: new Map() };
          const entityMap = entitySlice(state, entityType).dataMap;
          // Nor over a delete just seen, which the read may lag, as for a
          // list. By ID alone: the record's `createdAt` is the link's.
          if (
            !isDeletedCopy(entityType, { entityId: mutual.entityId }) &&
            !isNewerThanLinkedCopy(entityMap.get(mutual.entityId), mutual)
          ) {
            entityMap.set(mutual.entityId, mutual);
          }
        }),
        undefined,
        `mr/mutual/get/${getMutualStateKey(
          byEntityType,
          byEntityId,
          entityType,
          entityId,
        )}`,
      );
    }
    return { data: mutual as Mutual<B, T> };
  };

  const createMutual = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    payload: MutualData<B, T> | Record<string, any> = {},
    opts: CommonOptions = {},
  ) => {
    const mutualService = makeMutualService(byEntityType, entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      const { data: mutual } = await mutualService.createMutual(
        byEntityId,
        entityId,
        payload,
        opts,
      );

      monoriseStore.setState(
        produce((state) => {
          const bySide = getMutualStateKey(
            byEntityType,
            byEntityId,
            entityType,
          );
          const side = getMutualStateKey(entityType, entityId, byEntityType);

          if (!state.mutual[bySide]) {
            state.mutual[bySide] = {
              dataMap: new Map(),
            };
          }

          state.mutual[bySide].dataMap = new Map(
            state.mutual[bySide]?.dataMap,
          ).set(mutual.entityId, mutual);

          if (!state.mutual[side]) {
            state.mutual[side] = {
              dataMap: new Map(),
            };
          }

          const byEntityData =
            state.entity[mutual.byEntityType]?.dataMap.get(mutual.byEntityId)
              ?.data ?? {};
          state.mutual[side].dataMap = new Map(state.mutual[side]?.dataMap).set(
            mutual.byEntityId,
            flipMutual(mutual, byEntityData),
          );
        }),
        undefined,
        `mr/mutual/create/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
      );
      rememberLinkChange(byEntityType, byEntityId, entityType, entityId, true);
      return { data: mutual };
    } catch (err) {
      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  const createLocalMutual = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    mutualData: MutualData<B, T>,
    data: EntitySchemaMap[T] | Record<string, any>,
  ) => {
    const mutual = constructMutual(
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      mutualData,
      data as EntitySchemaMap[T],
      cachedLink(
        getMutualStateKey(byEntityType, byEntityId, entityType),
        entityId,
      ),
    );

    monoriseStore.setState(
      produce((state) => {
        const bySide = getMutualStateKey(byEntityType, byEntityId, entityType);
        const side = getMutualStateKey(entityType, entityId, byEntityType);

        if (!state.mutual[bySide]) {
          state.mutual[bySide] = {
            dataMap: new Map(),
          };
        }

        state.mutual[bySide].dataMap = new Map(
          state.mutual[bySide]?.dataMap,
        ).set(mutual.entityId, mutual);

        if (!state.mutual[side]) {
          state.mutual[side] = {
            dataMap: new Map(),
          };
        }

        const byEntityData =
          state.entity[mutual.byEntityType]?.dataMap.get(mutual.byEntityId)
            ?.data ?? {};
        state.mutual[side].dataMap = new Map(state.mutual[side]?.dataMap).set(
          mutual.byEntityId,
          flipMutual(mutual, byEntityData),
        );
      }),
      undefined,
      `mr/mutual/create/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
    );
    rememberLinkChange(byEntityType, byEntityId, entityType, entityId, true);
  };

  const updateLocalEntity = async <T extends Entity>(
    entityType: Entity,
    entityId: string,
    data: Partial<CreatedEntity<T>['data']> = {},
  ) => {
    const existing = monoriseStore
      .getState()
      .entity[entityType]?.dataMap.get(entityId);
    // A local update is usually partial: merged into the entity's data.
    const createdEntity = constructLocal(
      entityType,
      entityId,
      { ...existing?.data, ...data },
      existing,
    );

    monoriseStore.setState(
      produce((state) => {
        entitySlice(state, entityType).dataMap.set(entityId, createdEntity);
        updateSearchResult(
          state,
          entityType,
          createdEntity as CreatedEntity<Entity>,
        );
      }),
      undefined,
      `mr/entity/local-update/${entityType}/${entityId}`,
    );
  };

  const upsertLocalMutual = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    mutualData: MutualData<B, T>,
    data: EntitySchemaMap[T] | Record<string, any> = {},
  ) => {
    const mutual = constructMutual(
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      mutualData,
      data as EntitySchemaMap[T],
      cachedLink(
        getMutualStateKey(byEntityType, byEntityId, entityType),
        entityId,
      ),
    );

    monoriseStore.setState(
      produce((state) => {
        const bySide = getMutualStateKey(byEntityType, byEntityId, entityType);
        const side = getMutualStateKey(entityType, entityId, byEntityType);

        if (!state.mutual[bySide]) {
          state.mutual[bySide] = {
            dataMap: new Map(),
          };
        }

        state.mutual[bySide].dataMap = new Map(
          state.mutual[bySide]?.dataMap,
        ).set(entityId, mutual);

        if (!state.mutual[side]) {
          state.mutual[side] = {
            dataMap: new Map(),
          };
        }

        const byEntityData =
          state.entity[mutual.byEntityType]?.dataMap.get(mutual.byEntityId)
            ?.data ?? {};
        state.mutual[side].dataMap = new Map(state.mutual[side]?.dataMap).set(
          byEntityId,
          flipMutual(mutual, byEntityData),
        );
      }),
      undefined,
      `mr/mutual/local-update/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
    );
    rememberLinkChange(byEntityType, byEntityId, entityType, entityId, true);
  };

  const editMutual = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    payload: MutualData<B, T> | Record<string, any> = {},
    opts: CommonOptions = {},
  ) => {
    const mutualService = makeMutualService(byEntityType, entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      const { data: mutual } = await mutualService.editMutual(
        byEntityId,
        entityId,
        payload,
        opts,
      );

      monoriseStore.setState(
        produce((state) => {
          const bySide = getMutualStateKey(
            byEntityType,
            byEntityId,
            entityType,
          );
          const side = getMutualStateKey(entityType, entityId, byEntityType);

          if (!state.mutual[bySide]) {
            state.mutual[bySide] = {
              dataMap: new Map(),
            };
          }

          state.mutual[bySide].dataMap = new Map(
            state.mutual[bySide]?.dataMap,
          ).set(mutual.entityId, mutual);

          if (!state.mutual[side]) {
            state.mutual[side] = {
              dataMap: new Map(),
            };
          }

          const byEntityData =
            state.entity[mutual.byEntityType]?.dataMap.get(mutual.byEntityId)
              ?.data ?? {};
          state.mutual[side].dataMap = new Map(state.mutual[side]?.dataMap).set(
            mutual.byEntityId,
            flipMutual(mutual, byEntityData),
          );
        }),
        undefined,
        `mr/mutual/edit/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
      );
      return { data: mutual };
    } catch (err) {
      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  const deleteMutual = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId = '',
    opts: CommonOptions = {},
  ) => {
    const mutualService = makeMutualService(byEntityType, entityType);
    const onError = opts.onError ?? defaultOnError;

    try {
      const { data } = await mutualService.deleteMutual(
        byEntityId,
        entityId,
        opts,
      );

      monoriseStore.setState(
        produce((state) => {
          const bySide = getMutualStateKey(
            byEntityType,
            byEntityId,
            entityType,
          );
          const side = getMutualStateKey(entityType, entityId, byEntityType);

          // Either list may never have been fetched; the delete still
          // succeeded, so don't report it as failed.
          state.mutual[bySide]?.dataMap.delete(data.entityId);
          state.mutual[side]?.dataMap.delete(data.byEntityId);
          delete state.mutual[aloneKey(bySide, data.entityId)];
          delete state.mutual[aloneKey(side, data.byEntityId)];
        }),
        undefined,
        `mr/mutual/delete/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
      );
      rememberLinkChange(byEntityType, byEntityId, entityType, entityId, false);
      return { data };
    } catch (err) {
      const error = toRequestError(err);
      onError(error);
      return { error };
    }
  };

  const deleteLocalMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
  ) => {
    monoriseStore.setState(
      produce((state) => {
        const bySide = getMutualStateKey(byEntityType, byEntityId, entityType);
        const side = getMutualStateKey(entityType, entityId, byEntityType);
        const bySideDataMap = new Map(state.mutual[bySide]?.dataMap);
        const sideDataMap = new Map(state.mutual[side]?.dataMap);
        bySideDataMap.delete(entityId);
        sideDataMap.delete(byEntityId);

        if (state.mutual[bySide]) {
          state.mutual[bySide].dataMap.delete(entityId);
        }
        if (state.mutual[side]) {
          state.mutual[side].dataMap.delete(byEntityId);
        }
        delete state.mutual[aloneKey(bySide, entityId)];
        delete state.mutual[aloneKey(side, byEntityId)];
      }),
      undefined,
      `mr/mutual/local-delete/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
    );
    rememberLinkChange(byEntityType, byEntityId, entityType, entityId, false);
  };

  const deleteLocalMutualsByEntity = <T extends Entity>(
    entityType: T,
    id: string,
  ) => {
    const store = monoriseStore.getState();
    const entityConfig = store.config; // Assuming store.config holds mutual related configurations
    let mutuals: Mutual[] = [];
    for (const i of Object.keys(entityConfig)) {
      const mutualState = store.mutual[`${entityType}/${id}/${i}`];
      mutuals = [
        ...mutuals,
        ...Array.from(mutualState?.dataMap.values() || []),
      ];
    }

    const updatedState = mutuals.reduce(
      (acc, mutual) => {
        const side = getMutualStateKey(
          mutual.entityType,
          mutual.entityId,
          mutual.byEntityType,
        );
        const dataMap = new Map(store.mutual[side]?.dataMap); // Use optional chaining
        // A read straight after can lag the delete.
        if (dataMap.delete(id)) rememberListChange(side, id, false);
        acc[side] = {
          ...store.mutual[side],
          dataMap,
        };
        return acc;
      },
      {} as Record<string, CommonStore<Mutual>>,
    );

    monoriseStore.setState(
      produce((state) => {
        // This is a full replacement, might not be desired for partial updates.
        // If state.mutual can contain other keys, this might clear them.
        // Consider a more granular update if needed.
        for (const key in updatedState) {
          state.mutual[key] = updatedState[key];
        }
      }),
      undefined,
      `mr/mutual/local-delete-by-entity/${entityType}/${id}`,
    );
  };

  const mergeMutationOptions = <O extends CommonOptions>(
    hookOptions: O,
    mutateOptions: O,
  ): O => ({
    ...hookOptions,
    ...mutateOptions,
    ...((hookOptions.feedback || mutateOptions.feedback) && {
      feedback: {
        ...hookOptions.feedback,
        ...mutateOptions.feedback,
      },
    }),
  });

  // The store as a data hook reads it, server data from a provider included.
  const useView = <T>(
    selector: (state: ReturnType<MonoriseStore['getState']>) => T,
  ) => useStoreView(monoriseStore, selector);

  const useLatestRef = <T>(value: T) => {
    const ref = useRef(value);
    ref.current = value;
    return ref;
  };

  // `forceFetch` on a data hook reads again once each time the component
  // mounts, and again when what it reads changes, showing what was read
  // before until the answer comes. `reads` holds everything that decides the
  // request, such as its key, `customUrl` and query params; it's compared by
  // value. Options are often written inline, a new object each render, so
  // without this a forced read would repeat on every render, each answer
  // causing the next. Returns, for an effect run, whether this run should
  // force the read, and why. Call it on every run, also one that reads nothing yet, so
  // an ID that goes away and comes back reads again.
  //
  // `refetchAfterMs` does the same, but only for cached data read that long
  // ago. `getCached` gives what's cached, for its read times, or nothing when
  // there's no cached data, which the hook reads anyway.
  const useForceOnce = (
    reads: unknown[],
    opts: (CommonOptions & RefetchOptions) | undefined,
    getCached: () => ReadRef[] | undefined | false,
  ) => {
    const { forceFetch, refetchAfterMs } = opts ?? {};
    const forcedFor = useRef<string | undefined>(undefined);
    const checkedFor = useRef<string | undefined>(undefined);
    // Without either option the key is never read, so it isn't built.
    const key =
      forceFetch || refetchAfterMs !== undefined ? stableKey(reads) : '';
    const latest = useLatestRef({
      key,
      forceFetch,
      refetchAfterMs,
      getCached,
    });
    // Stable, so effects can list it without running on every render.
    return useCallback((): false | 'forced' | 'due' => {
      const { key, forceFetch, refetchAfterMs, getCached } = latest.current;
      if (forceFetch) {
        const force = forcedFor.current !== key;
        forcedFor.current = key;
        return force && 'forced';
      }
      if (refetchAfterMs === undefined || checkedFor.current === key) {
        return false;
      }
      checkedFor.current = key;
      const cached = getCached();
      return !!cached && takeDue(cached, refetchAfterMs) && 'due';
    }, [latest]);
  };

  const useMutationState = (requestKey: string) => {
    const isLoading = useLoadStore(requestKey);
    // Mutation errors are shared state. Unlike useErrorStore, this must not
    // clear on effect cleanup: replacing one error with the next runs cleanup
    // for the old value, and unmounting one observer must not affect another.
    const error = monoriseStore((state) =>
      state.app.errorStack.get(requestKey),
    );
    const clearMutationError = useCallback(
      () => clearError(requestKey),
      [requestKey],
    );

    return {
      isLoading,
      error,
      requestKey,
      clearError: clearMutationError,
    };
  };

  const useCreateEntity = <T extends Entity>(
    entityType: T,
    opts: CommonOptions = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ?? getEntityRequestKey('create', entityType),
    );
    const mutate = useCallback(
      (entity: DraftEntity<T>, mutateOpts: CommonOptions = {}) =>
        createEntity(
          entityType,
          entity,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [entityType, optsRef],
    );

    return { mutate, ...mutation };
  };

  const useUpsertEntity = <T extends Entity>(
    entityType: T,
    id: string,
    opts: CommonOptions = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ?? getEntityRequestKey('upsert', entityType, id),
    );
    const mutate = useCallback(
      (entity: DraftEntity<T>, mutateOpts: CommonOptions = {}) =>
        upsertEntity(
          entityType,
          id,
          entity,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [entityType, id, optsRef],
    );

    return { mutate, ...mutation };
  };

  const useEditEntity = <T extends Entity>(
    entityType: T,
    id: string,
    opts: CommonOptions = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ?? getEntityRequestKey('edit', entityType, id),
    );
    const mutate = useCallback(
      (
        entity: DraftEntityUpdate<T> & { $condition?: NamedCondition },
        mutateOpts: CommonOptions = {},
      ) =>
        editEntity(
          entityType,
          id,
          entity,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [entityType, id, optsRef],
    );

    return { mutate, ...mutation };
  };

  const useAdjustEntity = <T extends Entity>(
    entityType: T,
    id: string,
    opts: CommonOptions & { condition?: NamedCondition } = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ?? getEntityRequestKey('adjust', entityType, id),
    );
    const mutate = useCallback(
      (
        adjustments: Record<string, number>,
        mutateOpts: CommonOptions & { condition?: NamedCondition } = {},
      ) =>
        adjustEntity(
          entityType,
          id,
          adjustments,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [entityType, id, optsRef],
    );

    return { mutate, ...mutation };
  };

  const useDeleteEntity = <T extends Entity>(
    entityType: T,
    id: string,
    opts: CommonOptions = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ?? getEntityRequestKey('delete', entityType, id),
    );
    const mutate = useCallback(
      (mutateOpts: CommonOptions = {}) =>
        deleteEntity(
          entityType,
          id,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [entityType, id, optsRef],
    );

    return { mutate, ...mutation };
  };

  const useCreateMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    opts: CommonOptions = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ??
        getMutualRequestKey(
          'create',
          byEntityType,
          entityType,
          byEntityId,
          entityId,
        ),
    );
    const mutate = useCallback(
      (
        payload: MutualData<B, T> | Record<string, any> = {},
        mutateOpts: CommonOptions = {},
      ) =>
        createMutual(
          byEntityType,
          entityType,
          byEntityId,
          entityId,
          payload,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [byEntityType, entityType, byEntityId, entityId, optsRef],
    );

    return { mutate, ...mutation };
  };

  const useEditMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    opts: CommonOptions = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ??
        getMutualRequestKey(
          'update',
          byEntityType,
          entityType,
          byEntityId,
          entityId,
        ),
    );
    const mutate = useCallback(
      (
        payload: MutualData<B, T> | Record<string, any> = {},
        mutateOpts: CommonOptions = {},
      ) =>
        editMutual(
          byEntityType,
          entityType,
          byEntityId,
          entityId,
          payload,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [byEntityType, entityType, byEntityId, entityId, optsRef],
    );

    return { mutate, ...mutation };
  };

  const useDeleteMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    opts: CommonOptions = {},
  ) => {
    const optsRef = useLatestRef(opts);
    const mutation = useMutationState(
      opts.requestKey ??
        getMutualRequestKey(
          'delete',
          byEntityType,
          entityType,
          byEntityId,
          entityId,
        ),
    );
    const mutate = useCallback(
      (mutateOpts: CommonOptions = {}) =>
        deleteMutual(
          byEntityType,
          entityType,
          byEntityId,
          entityId,
          mergeMutationOptions(optsRef.current, mutateOpts),
        ),
      [byEntityType, entityType, byEntityId, entityId, optsRef],
    );

    return { mutate, ...mutation };
  };

  // `mutate()` sends the operations given here at render; `mutate(operations)`
  // sends the ones it's given, so a handler can build them when it runs. The
  // hook's loading and errors follow every call made through it: they're
  // keyed by the render-time operations, as before, or, without any, by a
  // key of this hook's own.
  const useExecuteTransaction = (
    operations: TransactionOperation[] = [],
    opts: CommonOptions = {},
  ) => {
    const operationsRef = useLatestRef(operations);
    const optsRef = useLatestRef(opts);
    const ownKey = useRef<string | undefined>(undefined);
    if (!operations.length && !ownKey.current) {
      ownKey.current = createMutationCallRequestKey('transaction/hook');
    }
    const hookKey = operations.length
      ? getTransactionRequestKey(operations)
      : (ownKey.current as string);
    const hookKeyRef = useLatestRef(hookKey);
    const mutation = useMutationState(hookKey);
    // Nothing can reach this hook's own key once the hook is gone, so an
    // error stored under it would never be cleared: drop it on unmount, and
    // drop one from a call still running then, once it fails. Keys made from
    // operations are shared with other observers and stay.
    const isMounted = useRef(false);
    useEffect(() => {
      isMounted.current = true;
      return () => {
        isMounted.current = false;
        if (ownKey.current) clearError(ownKey.current);
      };
    }, []);
    const mutate = useCallback(
      (
        operationsOrOpts?: TransactionOperation[] | CommonOptions,
        mutateOpts: CommonOptions = {},
      ) => {
        const sent = Array.isArray(operationsOrOpts)
          ? operationsOrOpts
          : operationsRef.current;
        const callOpts = Array.isArray(operationsOrOpts)
          ? mutateOpts
          : (operationsOrOpts ?? {});
        return runTransaction(
          sent,
          mergeMutationOptions(optsRef.current, callOpts),
          hookKeyRef.current,
        ).finally(() => {
          if (!isMounted.current && ownKey.current) {
            clearError(ownKey.current);
          }
        });
      },
      [operationsRef, optsRef, hookKeyRef],
    ) as {
      (opts?: CommonOptions): ReturnType<typeof runTransaction>;
      (
        operations: TransactionOperation[],
        opts?: CommonOptions,
      ): ReturnType<typeof runTransaction>;
    };

    return { mutate, ...mutation };
  };

  const useEntity = <T extends Entity>(
    entityType: T,
    id?: string,
    opts: GetEntityOptions & RefetchOptions = {},
  ): {
    entity: CreatedEntity<T> | undefined;
    isLoading: boolean;
    error?: ApplicationRequestError;
    requestKey: string;
    isFirstFetched?: boolean;
    refetch: () => Promise<CreatedEntity<T> | undefined>;
  } => {
    const dataMap = useView(
      (state) => state.entity[entityType]?.dataMap || new Map(),
    );
    const isFirstFetched = useView(
      (state) => state.entity[entityType]?.isFirstFetched,
    );
    const requestKey = getEntityRequestKey('get', entityType, id);
    const isLoading = useLoadStore(requestKey);
    const error = useErrorStore(requestKey);
    const takeForce = useForceOnce([requestKey, opts?.customUrl], opts, () => {
      const ref = id && readRef.entity(entityType, id);
      return !!ref && ref.isHeld(monoriseStore.getState()) && [ref];
    });

    useEffect(() => {
      const force = takeForce();
      const forceFetch = !!force;
      if (id && force === 'due') {
        void readUnlessListed(
          `${entityType}`,
          [readRef.entity(entityType, id)],
          () => getEntity(entityType, id, { ...opts, forceFetch }),
        );
      } else if (id) {
        // `forceFetch` is always a boolean here, so `latest` alone sets how
        // the read is made and doesn't force one on every render.
        getEntity(entityType, id, { ...opts, forceFetch });
      }
    }, [id, entityType, opts, takeForce]);

    return {
      entity: id ? dataMap.get(id) : undefined,
      isLoading,
      error,
      requestKey,
      isFirstFetched,
      refetch: async () => {
        if (id) {
          const { data, error: fetchError } = await getEntity(entityType, id, {
            ...opts,
            forceFetch: true,
          });
          if (fetchError) {
            // Handle refetch error if necessary, e.g., throw or set local state
          }
          return data;
        }
      },
    };
  };

  const useEntityByUniqueField = <T extends Entity>(
    entityType: T,
    fieldName: string,
    value?: string,
    opts: GetEntityOptions & RefetchOptions = {},
  ): {
    entity: CreatedEntity<T> | undefined;
    isLoading: boolean;
    error?: ApplicationRequestError;
    requestKey: string;
    isFirstFetched?: boolean;
    // Overloaded, so `onClick={refetch}` still type-checks: an event isn't
    // an options object.
    refetch: {
      (): Promise<CreatedEntity<T> | undefined>;
      (opts: { latest?: boolean }): Promise<CreatedEntity<T> | undefined>;
    };
  } => {
    const dataMap = useView(
      (state) => state.entity[entityType]?.dataMap || new Map(),
    );
    const isFirstFetched = useView(
      (state) => state.entity[entityType]?.isFirstFetched,
    );
    const stateKey = getUniqueFieldStateKey(fieldName, value || '');
    const requestKey = getUniqueFieldRequestKey(
      entityType,
      fieldName,
      value || '',
    );
    const isLoading = useLoadStore(requestKey);
    const error = useErrorStore(requestKey);

    const takeForce = useForceOnce(
      [requestKey, opts?.customUrl],
      opts,
      () =>
        !!value &&
        !!readUniqueSlot(
          monoriseStore.getState().entity[entityType]?.dataMap,
          fieldName,
          value,
        ) && [readRef.uniqueField(entityType, fieldName, value)],
    );

    const entity = value
      ? readUniqueSlot(dataMap, fieldName, value)
      : undefined;
    // The lookup that answered with an entity that no longer holds the value.
    // The cache shows nothing for it, and options written inline run the effect
    // on every render, so without this it would be asked again without end.
    const lookup = `${requestKey}?${opts?.customUrl ?? ''}`;
    const unmatched = useRef<string | undefined>(undefined);

    // `entity` isn't a dependency: losing a match is no reason of its own to
    // ask, as a lagging row could bring a deleted entity back.
    // biome-ignore lint/correctness/useExhaustiveDependencies: see above
    useEffect(() => {
      const forceFetch = !!takeForce();
      if (entity || unmatched.current !== lookup) {
        unmatched.current = undefined;
      } else if (!forceFetch) {
        return;
      }
      if (value) {
        getEntityByUniqueField(entityType, fieldName, value, {
          ...opts,
          forceFetch,
        }).then((result) => {
          // One still loading elsewhere has no `data` key: not an answer yet.
          if ('data' in result && !result.data) unmatched.current = lookup;
        });
      }
    }, [fieldName, value, entityType, opts, takeForce, lookup]);

    return {
      entity,
      isLoading,
      error,
      requestKey,
      isFirstFetched,
      // `{ latest: true }` reads the entity's latest write, e.g. right after
      // changing it: a plain lookup reads the unique row's copy, which lags.
      // Only the flag is read, so an event passed as `onClick={refetch}`
      // adds nothing to the request.
      refetch: async (refetchOpts?: { latest?: boolean }) => {
        if (value) {
          const { data, error: fetchError } = await getEntityByUniqueField(
            entityType,
            fieldName,
            value,
            {
              ...opts,
              latest: refetchOpts?.latest ?? opts?.latest,
              forceFetch: true,
            },
          );
          if (fetchError) {
            // Handle refetch error if necessary
          }
          return data;
        }
      },
    };
  };

  const useEntities = <T extends Entity>(
    entityType: T,
    params: {
      skRange?: {
        start: string;
        end: string;
      };
      all?: boolean;
      limit?: number;
    } = { limit: 20 },
    opts: CommonOptions & RefetchOptions & { searchInterval?: number } = {},
  ): {
    isLoading: boolean;
    entities?: CreatedEntity<T>[];
    entitiesMap: Map<string, CreatedEntity<T>>;
    error?: ApplicationRequestError;
    requestKey: string;
    searchField: {
      value: string;
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
    };
    lastKey?: string;
    isFirstFetched?: boolean;
    listMore: () => void;
    refetch: () => void;
  } => {
    const requestKey = getEntityRequestKey('list', entityType);
    const isListing = useLoadStore(requestKey);
    const error = useErrorStore(requestKey);
    const state = useView((state) => state.entity[entityType]);
    const { dataMap, searchResults, isFirstFetched, lastKey } = state ?? {
      dataMap: EMPTY_MAP,
    };
    const [query, setQuery] = useState<string>('');
    const [skRange, setBetween] = useState(params.skRange);
    const [all, setAll] = useState(params.all);
    const [limit, setLimit] = useState(params.limit);
    const [isSearching, setIsSearching] = useState(false);
    const isLoading = isListing || isSearching;

    useEffect(() => {
      if (
        params?.skRange &&
        skRange?.start !== params.skRange.start &&
        skRange?.end !== params.skRange.end
      ) {
        setBetween(params.skRange);
      }
    }, [skRange?.end, skRange?.start, params.skRange]);

    useEffect(() => {
      if (params?.all !== all) {
        setAll(params.all);
      }
    }, [all, params.all]);

    useEffect(() => {
      if (params?.limit !== limit) {
        setLimit(params.limit);
      }
    }, [limit, params.limit]);

    const takeForce = useForceOnce(
      [entityType, skRange, all, limit, opts?.customUrl],
      opts,
      () =>
        monoriseStore.getState().entity[entityType]?.isFirstFetched && [
          readRef.list(entityType, skRange),
        ],
    );

    useEffect(() => {
      const force = !!takeForce();
      if (!isFirstFetched || force) {
        listEntities(
          entityType,
          { skRange, all, limit },
          { ...opts, forceFetch: force },
        );
      }
    }, [
      all,
      entityType,
      skRange,
      opts,
      isFirstFetched,
      opts?.forceFetch,
      limit,
      takeForce,
    ]);

    // Whether the query can find anything: a type that uses `search` needs a
    // word of two or more letters. Until then the list is shown, unsearched.
    const searchable = useMemo(
      () => canSearch(monoriseStore.getState(), entityType, query),
      [entityType, query],
    );

    useEffect(() => {
      // Clearing the query cancels a pending search, so it's no longer searching.
      if (!searchable) {
        setIsSearching(false);
        return;
      }
      setIsSearching(true);
      // A search for an earlier query mustn't end the newer one's loading.
      let superseded = false;
      const queryTimeout = setTimeout(async () => {
        await searchEntities(entityType, query);
        if (!superseded) setIsSearching(false);
      }, opts.searchInterval ?? 700);
      return () => {
        superseded = true;
        clearTimeout(queryTimeout);
      };
    }, [entityType, query, searchable]);

    // Read from the store during render, so `entities` is always in step with
    // `isFirstFetched` and `entitiesMap`. Memoised on the store's map, so the
    // array keeps its identity until the store replaces that map, which it
    // does on any write to the slice, including a refetch that returns the
    // same data.
    // Entities by ID only: a lookup by unique field also stores one under
    // its 'field/value'. With a range, those in the range: the cache also
    // holds entities read elsewhere.
    const rangeStart = skRange?.start;
    const rangeEnd = skRange?.end;
    const listed = useMemo(
      () =>
        Array.from(dataMap.entries())
          .filter(
            ([key, entity]) =>
              key === entity.entityId &&
              (rangeStart === undefined ||
                rangeEnd === undefined ||
                inRange(key, { start: rangeStart, end: rangeEnd })),
          )
          .map(([, entity]) => entity)
          .sort(byEntityId) as CreatedEntity<T>[],
      [dataMap, rangeStart, rangeEnd],
    );
    const entities = searchable
      ? (searchResults as CreatedEntity<T>[] | undefined)
      : listed;

    const handleQueryChange = (event: React.ChangeEvent<HTMLInputElement>) => {
      setQuery(event.target.value);
    };

    const searchField = {
      value: query,
      onChange: handleQueryChange,
    };

    return {
      entities,
      entitiesMap: dataMap,
      searchField,
      isLoading,
      error,
      requestKey,
      isFirstFetched,
      lastKey,
      refetch: async () => {
        if (entityType && searchable) {
          await searchEntities(entityType, query);
          return;
        }
        await listEntities(
          entityType,
          { skRange, all, limit },
          {
            ...opts,
            forceFetch: true,
          },
        );
      },
      listMore: async () => {
        if (!lastKey) return;

        await listMoreEntities(entityType, {
          ...opts,
          limit,
          forceFetch: true,
        });
      },
    };
  };

  // The reads that read a cached relationship, for refetchAfterMs: reading
  // the list it's in reads it too. One held on its own has a read time of its
  // own.
  const cachedLinkRefs = (listKey: string, id: string) => {
    const held = monoriseStore.getState().mutual;
    if (held[listKey]?.dataMap?.has(id)) {
      return [readRef.mutual(listKey, id), readRef.mutualList(listKey)];
    }
    return (
      !!held[aloneKey(listKey, id)]?.dataMap?.has(id) && [
        readRef.mutual(listKey, id),
      ]
    );
  };

  // Reads a cached relationship that was due, unless a read of its list
  // covers it. One held on its own is covered only by a list read that lists
  // it: a page that leaves it out doesn't read it.
  const readLinkUnlessListed = (
    listKey: string,
    id: string,
    read: () => unknown,
  ) => {
    const list = readRef.mutualList(listKey);
    const isListed = () =>
      !!monoriseStore.getState().mutual[listKey]?.dataMap?.has(id);
    if (isListed()) {
      return readUnlessListed(
        listKey,
        [readRef.mutual(listKey, id), list],
        read,
      );
    }
    const listReadAt = readTimes.get(list.key)?.at;
    return readUnlessListed(listKey, [readRef.mutual(listKey, id)], () => {
      if (!isListed() || readTimes.get(list.key)?.at === listReadAt) read();
    });
  };
  const useMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byId: string | null,
    id: string,
    opts: RelationshipReadOptions &
      RefetchOptions & {
        // if failed to retrieve, would still set a default mutual data
        defaultMutualData?: Record<string, any>;
      } = {},
  ): {
    mutual?: Mutual<B, T>;
    isLoading: boolean;
    error?: ApplicationRequestError;
    requestKey: string;
    refetch: () => Promise<Mutual<B, T> | undefined>;
  } => {
    const stateKey = getMutualStateKey(byEntityType, byId, entityType);
    const linkKey = aloneKey(stateKey, id);
    const state = useView((state) => state.mutual[stateKey]);
    // Read on its own, as the list doesn't hold it.
    const alone = useView((state) => state.mutual[linkKey]);
    const requestKey = getMutualRequestKey(
      'get',
      byEntityType,
      entityType,
      byId,
      id,
    );
    const isLoading = useLoadStore(requestKey);
    const error = useErrorStore(requestKey);

    const mutual = (state?.dataMap?.get(id) ?? alone?.dataMap?.get(id)) as
      | Mutual<B, T>
      | undefined;

    // While mounted, a read of the list's page one keeps the link.
    useEffect(() => {
      if (!byId) return;
      linkWatchers.set(linkKey, (linkWatchers.get(linkKey) ?? 0) + 1);
      return () => {
        const count = (linkWatchers.get(linkKey) ?? 1) - 1;
        if (count) linkWatchers.set(linkKey, count);
        else linkWatchers.delete(linkKey);
      };
    }, [byId, linkKey]);

    const takeForce = useForceOnce([requestKey, opts?.customUrl], opts, () =>
      cachedLinkRefs(stateKey, id),
    );

    useEffect(() => {
      const force = takeForce();
      const read = () =>
        getMutual(byEntityType, entityType, byId, id, {
          ...opts,
          forceFetch: !!force,
        });
      if (force === 'due') {
        void readLinkUnlessListed(stateKey, id, read);
      } else if (force || !mutual) {
        read();
      }
    }, [byEntityType, byId, entityType, id, opts, mutual, stateKey, takeForce]);

    return {
      mutual,
      isLoading,
      error,
      requestKey,
      refetch: async () => {
        const { data } = await getMutual(byEntityType, entityType, byId, id, {
          ...opts,
          forceFetch: true,
        });
        return data;
      },
    };
  };

  const useMutuals = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byId?: string,
    opts: RelationshipReadOptions & RefetchOptions = {},
    chainEntityQuery?: string, // chain entity query, refer to list-entities-by-entity.controller.ts
  ): {
    mutuals: Mutual<B, T>[];
    mutualsMap: Map<string, Mutual<B, T>>;
    isLoading: boolean;
    requestKey: string;
    error?: ApplicationRequestError;
    isFirstFetched?: boolean;
    lastKey?: string;
    listMore?: () => void;
    refetch?: () => Promise<any>;
  } => {
    const stateKey = getMutualStateKey(
      byEntityType,
      byId || '',
      entityType,
      undefined,
      chainEntityQuery,
    );
    const state = useView((state) => state.mutual[stateKey]);
    const { dataMap, isFirstFetched, lastKey } = state || {
      dataMap: EMPTY_MAP,
    };
    // Read from the store during render, so `mutuals` is always in step with
    // `isFirstFetched` and `mutualsMap` (see useEntities).
    const mutuals = useMemo(
      () => Array.from(dataMap.values()) as Mutual<B, T>[],
      [dataMap],
    );
    const requestKey = getMutualRequestKey(
      'list',
      byEntityType,
      entityType,
      byId || '',
      undefined,
      chainEntityQuery,
    );
    const isLoading = useLoadStore(requestKey);
    const error = useErrorStore(requestKey);

    const takeForce = useForceOnce(
      [stateKey, opts?.customUrl, opts?.limit, opts?.params, opts?.noData],
      opts,
      () =>
        monoriseStore.getState().mutual[stateKey]?.isFirstFetched &&
        !opts?.params?.lastKey && [readRef.mutualList(stateKey)],
    );

    useEffect(() => {
      const force = !!takeForce();
      if (byEntityType && entityType && byId && (!isFirstFetched || force)) {
        listEntitiesByEntity(
          byEntityType,
          entityType,
          byId,
          { ...opts, forceFetch: force, stateKey },
          chainEntityQuery,
        );
      }
    }, [
      isFirstFetched,
      byEntityType,
      byId,
      entityType,
      opts,
      chainEntityQuery,
      stateKey,
      opts?.forceFetch,
      opts?.noData,
      takeForce,
    ]);

    return {
      mutuals,
      mutualsMap: dataMap as Map<string, Mutual<B, T>>,
      isLoading,
      requestKey,
      error,
      isFirstFetched,
      lastKey,
      refetch: async () => {
        if (byEntityType && entityType && byId) {
          return await listEntitiesByEntity(
            byEntityType,
            entityType,
            byId,
            {
              ...opts,
              forceFetch: true,
              stateKey,
            },
            chainEntityQuery,
          );
        }
      },
      ...(lastKey && {
        listMore: () => {
          if (byEntityType && entityType && byId) {
            listEntitiesByEntity(
              byEntityType,
              entityType,
              byId,
              {
                ...opts,
                forceFetch: true,
                params: { ...opts.params, lastKey },
                stateKey,
              },
              chainEntityQuery,
            );
          }
        },
      }),
    };
  };

  // Order a loaded tag slice the same way the server does, so optimistic
  // edits/adjusts land in their true position instead of appending to the end.
  // The backend queries tags with ScanIndexForward:false — i.e. descending by
  // the tag sort key `${sortValue}#${entityType}#${entityId}` (see
  // TaggedEntity.get sk()). We rebuild that exact key per entity from the tag's
  // processor and sort descending, reproducing DynamoDB's ordering (sortValue
  // first, entityId tiebreak, identical string coercion). This only re-orders
  // the loaded window; on a paginated list an item whose new sortValue belongs
  // on an unfetched page may sit at the boundary until the next fetch — a
  // per-user, self-healing approximation, strictly better than not sorting.
  const sortTaggedEntitiesLikeServer = <T extends Entity>(
    arr: CreatedEntity<T>[],
    entityType: Entity,
    tagName: string,
    group?: string,
  ): CreatedEntity<T>[] => {
    const { tags } = monoriseStore.getState().config[entityType] ?? {};
    const tagsOf =
      tags && Object.prototype.hasOwnProperty.call(tags, tagName)
        ? tags[tagName]
        : undefined;
    const entries = arr.map((entity) =>
      tagsOf ? localTags(tagsOf, entity) : [],
    );
    // Without the sort values, the order the server gave is the best there is.
    if (entries.includes(undefined)) return arr;

    return arr
      .map((entity, i) => {
        const results = entries[i];
        const match = group
          ? results?.find((entry) => entry.group === group)
          : results?.[0];
        return {
          entity,
          key: tagSortKey(entityType, entity.entityId, match?.sortValue),
        };
      })
      .sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? 1 : -1))
      .map((x) => x.entity);
  };

  const useTaggedEntities = <T extends Entity>(
    entityType: T,
    tagName: string,
    opts: TagListOptions & RefetchOptions = {},
  ) => {
    const { params, customUrl } = opts || {};
    const stateKey = getTagStateKey(entityType, tagName, params, customUrl);
    const state = useView((state) => state.tag[stateKey]);
    const { dataMap, isFirstFetched, lastKey } = state || {
      dataMap: EMPTY_MAP,
    };
    const group = params?.group;
    // Read from the store during render, so `entities` is always in step with
    // `isFirstFetched` and `entitiesMap` (see useEntities).
    const entities = useMemo(
      () =>
        sortTaggedEntitiesLikeServer(
          Array.from(dataMap.values()) as CreatedEntity<T>[],
          entityType,
          tagName,
          group,
        ),
      [dataMap, entityType, tagName, group],
    );
    const requestKey = getTagRequestKey(
      'list',
      entityType,
      tagName,
      params,
      customUrl,
    );
    const isLoading = useLoadStore(requestKey);
    const error = useErrorStore(requestKey);
    const latestOptions = useLatestRef(opts);

    // Wait while a param is still undefined, such as a group that comes from
    // data not loaded yet, as useEntity waits for its ID.
    const paramsReady =
      !!params &&
      Object.keys(params).length > 0 &&
      Object.values(params).every((value) => value !== undefined);

    useEffect(() => {
      if (entityType && tagName && paramsReady) {
        // It runs only on mount and when what it reads changes, so there's no
        // need to remember that the time was checked (see useForceOnce).
        const { refetchAfterMs, ...options } = latestOptions.current ?? {};
        const isRefetchDue =
          refetchAfterMs !== undefined &&
          !options.forceFetch &&
          !options.params?.lastKey &&
          monoriseStore.getState().tag[stateKey]?.isFirstFetched &&
          takeDue([readRef.tagList(stateKey)], refetchAfterMs);
        void listEntitiesByTag(entityType, tagName, {
          ...options,
          forceFetch: options.forceFetch || isRefetchDue,
        });
      }
    }, [
      entityType,
      tagName,
      stateKey,
      paramsReady,
      latestOptions,
      opts?.customUrl,
      opts?.forceFetch,
      params?.lastKey,
    ]);

    return {
      entities,
      entitiesMap: dataMap as Map<string, CreatedEntity<T>>,
      isLoading,
      requestKey,
      error,
      isFirstFetched,
      lastKey,
      refetch: async () => {
        if (entityType && tagName && paramsReady) {
          return await listEntitiesByTag(entityType, tagName, {
            ...opts,
            forceFetch: true,
            params: { ...params, lastKey: undefined },
          });
        }
      },
      listMore: async () => {
        const cursor = monoriseStore.getState().tag[stateKey]?.lastKey;
        if (entityType && tagName && paramsReady && cursor) {
          return await listEntitiesByTag(entityType, tagName, {
            ...opts,
            forceFetch: true,
            params: { ...params, lastKey: cursor },
          });
        }
      },
    };
  };

  const useEntityState = <T extends Entity>(entityType: T) => {
    return useView((state) => state.entity[entityType]);
  };

  // The loaded lists of a tag with these params, read from the default URL
  // or through any customUrl (which keys its list apart).
  const tagListKeys = (
    state: { tag: Record<string, unknown> },
    entityType: Entity,
    tagName: string,
    params?: ListEntitiesByTagParams,
  ): string[] => {
    const tagParams = params as Record<string, string>;
    const plain = getTagStateKey(entityType, tagName, tagParams);
    // The key through a customUrl, up to the URL itself.
    const custom = getTagStateKey(entityType, tagName, tagParams, 'x').slice(
      0,
      -1,
    );
    return Object.keys(state.tag).filter(
      (key) => key === plain || key.startsWith(custom),
    );
  };

  const updateLocalTaggedEntity = <T extends Entity>(
    entityType: T,
    entityId: string,
    tagName: string,
    data: Partial<CreatedEntity<T>['data']> = {},
    params?: ListEntitiesByTagParams,
  ) => {
    monoriseStore.setState(
      produce((state) => {
        for (const tagKey of tagListKeys(state, entityType, tagName, params)) {
          const entity = state.tag[tagKey].dataMap?.get(entityId);
          if (entity) {
            state.tag[tagKey].dataMap.set(entityId, {
              ...entity,
              data: { ...entity.data, ...data },
            });
          }
        }
      }),
      undefined,
      `mr/tag/local-update/${entityType}/${entityId}`,
    );
  };

  const deleteLocalTaggedEntity = <T extends Entity>(
    entityType: T,
    entityId: string,
    tagName: string,
    params?: ListEntitiesByTagParams,
  ) => {
    monoriseStore.setState(
      produce((state) => {
        for (const tagKey of tagListKeys(state, entityType, tagName, params)) {
          state.tag[tagKey].dataMap?.delete(entityId);
        }
      }),
      undefined,
      `mr/tag/local-delete/${entityType}/${entityId}`,
    );
  };

  /**
   * Read a relationship list's first page again and replace the list with it,
   * as `useMutuals`' own `refetch` does: with the options its first page was
   * read with (`limit`, `params`, `customUrl`), links this client changed a
   * moment ago kept as it left them, and a newer copy of an entity kept.
   */
  const refetchMutuals = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
  ) =>
    listEntitiesByEntity(byEntityType, entityType, byEntityId, {
      ...listReadOptions.get(
        getMutualStateKey(byEntityType, byEntityId, entityType),
      ),
      forceFetch: true,
    });

  // Puts what the server read into a state. A list already loaded stays, as it
  // does when a hook mounts again, and so does a cached copy of an entity
  // unless the server's is newer. `isLive` is off for the state a page
  // hydrates with, which must match the server's HTML and so ignores what else
  // this client knows.
  const putServerRead = (
    // biome-ignore lint/suspicious/noExplicitAny: an immer draft of the store, as the other store helpers take it
    state: any,
    read: ServerRead,
    isLive: boolean,
  ) => {
    const { entityType } = read;
    const { dataMap: entityMap } = entitySlice(state, entityType);
    const putEntity = (entity: CreatedEntity<Entity>) => {
      const cached = entityMap.get(entity.entityId);
      // A relationship read with `noData` caches a copy without its data.
      if (cached?.data && !isNewerEntity(entity, cached)) return false;
      entityMap.set(
        entity.entityId,
        isLive ? keepNewer(entityType, entity) : entity,
      );
      return true;
    };
    const putMutualEntity = (mutual: Mutual) => {
      if (mutual.data && !entityMap.has(mutual.entityId)) {
        entityMap.set(mutual.entityId, mutual);
      }
    };

    switch (read.type) {
      case 'entity':
      case 'uniqueField': {
        const { entity } = read;
        if (putEntity(entity) && isLive) {
          propagateEntityDataToMutuals(
            state,
            entityType,
            entity.entityId,
            entityMap.get(entity.entityId).data,
          );
        }
        if (read.type === 'uniqueField') {
          const slot = getUniqueFieldStateKey(read.fieldName, read.value);
          if (!readUniqueSlot(entityMap, read.fieldName, read.value)) {
            entityMap.set(slot, entity);
          }
        }
        return;
      }
      case 'entities': {
        const slice = state.entity[entityType];
        for (const entity of read.entities) {
          // Gone from a loaded list, such as one deleted here a moment ago.
          if (
            slice.isFirstFetched &&
            !read.isRange &&
            !entityMap.has(entity.entityId)
          ) {
            continue;
          }
          putEntity(entity);
        }
        if (!slice.isFirstFetched) {
          slice.isFirstFetched = true;
          slice.lastKey = read.lastKey;
        }
        return;
      }
      case 'mutual': {
        const { mutual } = read;
        const key = getMutualStateKey(
          read.byEntityType,
          read.byEntityId,
          entityType,
        );
        const removed =
          isLive && getLinkChanges(key)?.get(mutual.entityId)?.linked === false;
        if (removed || readRef.mutual(key, mutual.entityId).isHeld(state)) {
          return;
        }
        // On its own, as getMutual keeps it.
        state.mutual[aloneKey(key, mutual.entityId)] = {
          dataMap: new Map([
            [
              mutual.entityId,
              isLive ? withNewestData(entityType, mutual) : mutual,
            ],
          ]),
        };
        putMutualEntity(mutual);
        return;
      }
      case 'mutuals': {
        const key = getMutualStateKey(
          read.byEntityType,
          read.byEntityId,
          entityType,
          undefined,
          read.chainEntityQuery,
        );
        const existing = state.mutual[key];
        if (existing?.isFirstFetched) return;
        state.mutual[key] = {
          dataMap: isLive
            ? mergeMutualPage(
                read.mutuals.map((mutual) =>
                  withNewestData(entityType, mutual),
                ),
                existing,
                getLinkChanges(key),
                false,
              )
            : mergeMutualPage(read.mutuals, undefined, undefined, false),
          isFirstFetched: true,
          lastKey: read.lastKey,
        };
        for (const mutual of read.mutuals) putMutualEntity(mutual);
        return;
      }
      case 'taggedEntities': {
        const key = getTagStateKey(entityType, read.tagName, read.params);
        if (state.tag[key]?.isFirstFetched) return;
        const dataMap = new Map<string, CreatedEntity<Entity>>();
        const pending = isLive ? getPendingTagCreates(entityType) : undefined;
        for (const entity of read.entities) {
          // Created here, then deleted: the index still has its row.
          if (
            pending?.has(entity.entityId) &&
            !entityMap.has(entity.entityId)
          ) {
            continue;
          }
          putEntity(entity);
          dataMap.set(
            entity.entityId,
            isLive ? keepNewer(entityType, entity) : entity,
          );
        }
        if (isLive) {
          addPendingTagCreates(
            dataMap,
            entityMap,
            entityType,
            read.tagName,
            key,
            read.params,
          );
        }
        state.tag[key] = {
          dataMap,
          isFirstFetched: true,
          lastKey: read.lastKey,
        };
      }
    }
  };

  const noteServerRead = (read: ServerRead, readAt: number) => {
    if ('entity' in read) {
      noteServerCopy(read.entityType, read.entity, readAt);
    }
    if ('entities' in read) {
      for (const entity of read.entities) {
        noteServerCopy(read.entityType, entity, readAt);
      }
    }
    // When it was read, unless it was loaded here before and so isn't used.
    const state = monoriseStore.getState();
    if (read.type === 'uniqueField') {
      noteRead(
        readRef.uniqueField(read.entityType, read.fieldName, read.value),
        readAt,
      );
    }
    if (
      read.type === 'entities' &&
      // A range's entities are used even when a list was loaded before.
      (read.skRange || !state.entity[read.entityType]?.isFirstFetched)
    ) {
      noteRead(readRef.list(read.entityType, read.skRange), readAt);
    }
    if (read.type === 'taggedEntities') {
      const key = getTagStateKey(read.entityType, read.tagName, read.params);
      if (!state.tag[key]?.isFirstFetched) {
        noteRead(readRef.tagList(key), readAt);
      }
    }
    if (read.type === 'mutual') {
      const { byEntityType, byEntityId, entityType, mutual } = read;
      const key = getMutualStateKey(byEntityType, byEntityId, entityType);
      const ref = readRef.mutual(key, mutual.entityId);
      if (!ref.isHeld(state)) noteRead(ref, readAt);
    }
    if (read.type === 'mutuals') {
      const { limit, params, noData } = read.options;
      const key = getMutualStateKey(
        read.byEntityType,
        read.byEntityId,
        read.entityType,
        undefined,
        read.chainEntityQuery,
      );
      // How the list was read, unless it was loaded here before.
      if (!state.mutual[key]?.isFirstFetched) {
        noteRead(readRef.mutualList(key), readAt);
        listReadOptions.set(key, {
          ...(limit !== undefined && { limit }),
          ...(params && { params }),
          ...(noData !== undefined && { noData }),
        });
      }
    }
  };

  // The first page of a list, read by a WebSocket hook itself.
  const noteEntityListRead = (entityType: Entity) =>
    noteRead(readRef.list(entityType));
  const noteMutualListRead = (
    byEntityType: Entity,
    byEntityId: string,
    entityType: Entity,
  ) =>
    noteRead(
      readRef.mutualList(
        getMutualStateKey(byEntityType, byEntityId, entityType),
      ),
    );

  // Server data goes into the store once. Showing it again, as a framework
  // that caches pages does, mustn't bring back what has been deleted since.
  const savedServerData = new WeakSet<ServerData>();
  const makeServerView = (
    data: ServerData,
    parent: ServerView | null,
  ): ServerView => {
    type State = ReturnType<MonoriseStore['getState']>;
    // React compares states by identity, so each is filled only once.
    const makeFill = (isLive: boolean) => {
      const filled = new WeakMap<State, State>();
      return (state: State) => {
        let result = filled.get(state);
        if (!result) {
          result = produce(state, (draft) => {
            for (const read of data.reads) putServerRead(draft, read, isLive);
          }) as State;
          filled.set(state, result);
        }
        return result;
      };
    };
    const fillLive = makeFill(true);
    const fillInitial = makeFill(false);

    return {
      getState: () => {
        const state = (parent ?? monoriseStore).getState();
        return savedServerData.has(data) ? state : fillLive(state);
      },
      getInitialState: () =>
        fillInitial((parent ?? monoriseStore).getInitialState()),
      save: () => {
        // Effects run from the inside out, but data is rendered from the
        // outside in. In that order here too, the page stays as it was.
        parent?.save();
        if (savedServerData.has(data)) return;
        savedServerData.add(data);
        // Its age is that of the server's read, which a cached page can show
        // much later. A server clock ahead of this one can't make it newer.
        const now = Date.now();
        const readAt = Math.min(data.readAt ?? now, now);
        for (const read of data.reads) noteServerRead(read, readAt);
        monoriseStore.setState(
          fillLive(monoriseStore.getState()),
          undefined,
          'mr/server-data',
        );
      },
    };
  };
  const ServerDataProvider = makeServerDataProvider(makeServerView);

  return {
    ServerDataProvider,
    listMoreEntities,
    refetchMutuals,
    createEntity,
    upsertEntity,
    getEntity,
    getEntityByUniqueField,
    receiveServerCopy,
    receiveLinkedCopy,
    noteDelete,
    isDeletedCopy,
    noteEntityListRead,
    noteMutualListRead,
    editEntity,
    adjustEntity,
    deleteEntity,
    executeTransaction,
    getMutual,
    updateLocalEntity,
    createMutual,
    createLocalMutual,
    upsertLocalMutual,
    editMutual,
    deleteMutual,
    deleteLocalMutual,
    useCreateEntity,
    useUpsertEntity,
    useEditEntity,
    useAdjustEntity,
    useDeleteEntity,
    useExecuteTransaction,
    useCreateMutual,
    useEditMutual,
    useDeleteMutual,
    useEntity,
    useEntityByUniqueField,
    useEntities,
    useMutual,
    useMutuals,
    useTaggedEntities,
    useEntityState,
    updateLocalTaggedEntity,
    deleteLocalTaggedEntity,
  };
};

export { initCoreActions };

export type CoreActions = ReturnType<typeof initCoreActions>;
