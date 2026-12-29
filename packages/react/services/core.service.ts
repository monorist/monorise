import type {
  CreatedEntity,
  DraftEntity,
  DraftEntityUpdate,
  Entity,
} from '@monorise/base';
import type { AxiosRequestConfig } from 'axios';
import {
  type NamedCondition,
  type TransactionOperation,
  type TransactionResult,
  createTransactionCallRequestKey,
} from '../helpers/transactional';
import {
  createMutationCallRequestKey,
  getEntityRequestKey,
  getMutualRequestKey,
  getMutualStateKey,
  getTagRequestKey,
  getUniqueFieldRequestKey,
  getUniqueFieldStateKey,
} from '../lib/utils';
import type { MonoriseStore } from '../store/monorise.store';
import type {
  ApplicationRequestError,
  AxiosInterceptor,
} from '../types/api.type';
import type { Mutual, MutualData } from '../types/mutual.type';

const ENTITY_API_BASE_URL = '/api/core/entity';
const MUTUAL_API_BASE_URL = '/api/core/mutual';
const TAG_API_BASE_URL = '/api/core/tag';
const TRANSACTION_API_BASE_URL = '/api/core/transaction';

type ListEntitiesPayload = {
  limit?: number;
  lastKey?: string;
  start?: string;
  end?: string;
};

export type ListEntitiesByTagParams = {
  group?: string;
  query?: string;
  start?: string;
  end?: string;
  limit?: number;
  lastKey?: string;
};

type ConfigOptions = {
  entityApiBaseUrl?: string;
  mutualApiBaseUrl?: string;
  tagApiBaseUrl?: string;
};

export type CommonOptions = Partial<AxiosRequestConfig> & {
  customUrl?: string;
  isInterruptive?: boolean;
  feedback?: {
    success?: string;
    failure?: string;
    loading?: string;
  };
  stateKey?: string;
  forceFetch?: boolean;
  noData?: boolean;
  limit?: number;
  requestKey?: string;
  onError?: (error: ApplicationRequestError | Error) => void;
  entityId?: string;
};

/** What the query hooks take besides `CommonOptions`. */
export type RefetchOptions = {
  /**
   * When a component mounts, or what the hook reads changes, read again if
   * the cached data was read from the server at least this many milliseconds
   * ago, showing it until the answer comes. Without it, cached data is kept
   * until `refetch()`. It isn't a timer: nothing is read while the component
   * stays mounted.
   */
  refetchAfterMs?: number;
};

export type RelationshipReadOptions = CommonOptions & {
  /**
   * Read the latest write, as `getEntity`'s `latest` does: a strongly
   * consistent read, at twice the read capacity. `getMutual` then reads from
   * the server, skipping the cache, unless `forceFetch: false` is passed. On `useMutual` and `useMutuals` it
   * sets how reads are made; pass `forceFetch: true` to read again on mount.
   */
  latest?: boolean;
};

/** Whether a relationship list is read at its latest: `params` can say too. */
export const readsLatest = ({ latest, params }: RelationshipReadOptions) =>
  latest ?? `${params?.latest}` === 'true';

/**
 * A `latest` read's own request key, so it isn't handed the answer of a plain
 * one in flight, which can lag a write.
 */
export const latestRequestKey = (requestKey: string) => `${requestKey}?latest`;

export type GetEntityOptions = CommonOptions & {
  /**
   * Read the latest write: a strongly consistent read, at twice the read
   * capacity. A plain read can lag a write by a moment, so use it when the
   * answer must include writes this client hasn't seen, such as after a lost
   * response or a conflict. `getEntity` then reads from the server, skipping
   * the cache, unless `forceFetch: false` is passed. On `useEntity` it sets
   * how the read is made; pass `forceFetch: true` to read again on mount.
   * With `customUrl`, it's sent to that endpoint as `?latest=true`.
   */
  latest?: boolean;
};

const initCoreService = (
  monoriseStore: MonoriseStore,
  axios: AxiosInterceptor,
  opts?: ConfigOptions,
) => {
  let options: ConfigOptions = opts || {};

  const getMutationRequestConfig = (
    stateKey: string,
    opts: CommonOptions,
    compatibilityStateKeys: string[] = [],
  ) => ({
    requestKey: opts.requestKey ?? createMutationCallRequestKey(stateKey),
    // Keep the stable mutation key reactive while requestKey remains unique
    // per write. An explicit key and any legacy observation keys remain
    // observable for backwards compatibility with useLoadStore/useErrorStore.
    stateKeys: Array.from(
      new Set([
        stateKey,
        ...compatibilityStateKeys,
        ...(opts.requestKey ? [opts.requestKey] : []),
      ]),
    ),
  });

  const listEntities = <T extends Entity>(
    entityType: T,
    payload?: ListEntitiesPayload,
    opts: CommonOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    return axios.get<{
      data: CreatedEntity<T>[];
      lastKey?: string;
      totalCount: number;
    }>(opts.customUrl || `${entityApiBaseUrl}/${entityType}`, {
      requestKey: getEntityRequestKey('list', entityType),
      params: payload ?? undefined,
      isInterruptive: opts.isInterruptive,
      feedback: opts.feedback,
    });
  };

  const searchEntities = <T extends Entity>(
    entityType: T,
    query: string,
    opts: CommonOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    return axios.get<{ data: CreatedEntity<T>[] }>(
      opts.customUrl || `${entityApiBaseUrl}/${entityType}`,
      {
        // Keyed by query, so a search sent while another is in flight isn't
        // handed the earlier query's request. The type's search key still
        // reports loading and errors.
        requestKey: `${getEntityRequestKey('search', entityType)}?query=${query}`,
        stateKeys: [getEntityRequestKey('search', entityType)],
        params: { query },
        isInterruptive: opts.isInterruptive,
        feedback: opts.feedback,
      },
    );
  };

  const listEntitiesByTag = <T extends Entity>(
    entityType: T,
    tagName: string,
    opts: CommonOptions & { params?: ListEntitiesByTagParams } = {},
  ) => {
    const { tagApiBaseUrl = TAG_API_BASE_URL } = options;
    return axios.get<{ entities: CreatedEntity<T>[]; lastKey: string }>(
      opts.customUrl || `${tagApiBaseUrl}/${entityType}/${tagName}`,
      {
        requestKey:
          opts.requestKey ||
          getTagRequestKey(
            'list',
            entityType,
            tagName,
            opts.params,
            opts.customUrl,
          ),
        params: opts.params,
        isInterruptive: opts.isInterruptive,
        feedback: opts.feedback,
      },
    );
  };

  const getEntity = <T extends Entity>(
    entityType: T,
    id: string,
    opts: GetEntityOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    const stateKey = getEntityRequestKey('get', entityType, id);
    // A custom endpoint's response can differ from the entity API's, and a
    // plain read can lag a write that a `latest` one sees, so neither is
    // shared with a plain fetch in flight. The get key still reports loading
    // and errors.
    const variant = [
      opts.customUrl && `customUrl=${encodeURIComponent(opts.customUrl)}`,
      opts.latest && 'latest',
    ]
      .filter(Boolean)
      .join('&');
    return axios.get<CreatedEntity<T>>(
      opts.customUrl || `${entityApiBaseUrl}/${entityType}/${id}`,
      {
        requestKey: variant ? `${stateKey}?${variant}` : stateKey,
        ...(variant && { stateKeys: [stateKey] }),
        // Only the flag: as for a plain fetch, other `params` aren't sent,
        // and the request key wouldn't tell fetches that differ in them apart.
        ...(opts.latest && { params: { latest: true } }),
        isInterruptive: opts.isInterruptive,
        feedback: {
          loading: `Retrieving ${entityType}`,
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const getEntityByUniqueField = <T extends Entity>(
    entityType: T,
    fieldName: string,
    value: string,
    opts: GetEntityOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    const stateKey = getUniqueFieldRequestKey(entityType, fieldName, value);
    // As for getEntity: a custom endpoint's response can differ, and a plain
    // lookup reads the unique row's copy, which can lag a write that a
    // `latest` one sees, so neither is shared with a plain lookup in flight.
    // The plain key still reports loading and errors.
    const variant = [
      opts.customUrl && `customUrl=${encodeURIComponent(opts.customUrl)}`,
      opts.latest && 'latest',
    ]
      .filter(Boolean)
      .join('&');
    return axios.get<CreatedEntity<T>>(
      opts.customUrl ||
        `${entityApiBaseUrl}/${entityType}/unique/${getUniqueFieldStateKey(fieldName, value)}`,
      {
        requestKey: variant ? `${stateKey}?${variant}` : stateKey,
        ...(variant && { stateKeys: [stateKey] }),
        ...(opts.latest && { params: { latest: true } }),
        isInterruptive: opts.isInterruptive,
        feedback: {
          loading: `Retrieving ${entityType}`,
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const createEntity = <T extends Entity>(
    entityType: T,
    values: DraftEntity<T>,
    opts: CommonOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    const entityConfig = monoriseStore.getState().config;
    const stateKey = getEntityRequestKey('create', entityType);
    return axios.post<CreatedEntity<T>>(
      opts.customUrl || `${entityApiBaseUrl}/${entityType}`,
      { ...values, ...(opts.entityId && { entityId: opts.entityId }) },
      {
        ...getMutationRequestConfig(stateKey, opts),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: `Creating ${entityConfig[entityType].displayName}`,
          success: `${entityConfig[entityType].displayName} created`,
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const upsertEntity = <T extends Entity>(
    entityType: T,
    id: string,
    values: DraftEntity<T>,
    opts: CommonOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    const entityConfig = monoriseStore.getState().config;
    const stateKey = getEntityRequestKey('upsert', entityType, id);
    return axios.put<CreatedEntity<T>>(
      opts.customUrl || `${entityApiBaseUrl}/${entityType}/${id}`,
      values,
      {
        ...getMutationRequestConfig(stateKey, opts),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: `Updating ${entityConfig[entityType].displayName}`,
          success: `${entityConfig[entityType].displayName} updated`,
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const editEntity = <T extends Entity>(
    entityType: T,
    id: string,
    values: DraftEntityUpdate<T> & { $condition?: NamedCondition },
    opts: CommonOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    const entityConfig = monoriseStore.getState().config;
    const stateKey = getEntityRequestKey('edit', entityType, id);
    return axios.patch<CreatedEntity<T>>(
      opts.customUrl || `${entityApiBaseUrl}/${entityType}/${id}`,
      values,
      {
        ...getMutationRequestConfig(stateKey, opts),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: `Updating ${entityConfig[entityType].displayName}`,
          success: `${entityConfig[entityType].displayName} updated`,
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const adjustEntity = <T extends Entity>(
    entityType: T,
    id: string,
    adjustments: Record<string, number>,
    opts: CommonOptions & { condition?: NamedCondition } = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    const entityConfig = monoriseStore.getState().config;
    const stateKey = getEntityRequestKey('adjust', entityType, id);
    const body = opts.condition
      ? { ...adjustments, $condition: opts.condition }
      : adjustments;
    return axios.post<CreatedEntity<T>>(
      opts.customUrl || `${entityApiBaseUrl}/${entityType}/${id}/adjust`,
      body,
      {
        ...getMutationRequestConfig(stateKey, opts),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: `Updating ${entityConfig[entityType].displayName}`,
          success: `${entityConfig[entityType].displayName} updated`,
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const deleteEntity = <T extends Entity>(
    entityType: T,
    id: string,
    opts: CommonOptions = {},
  ) => {
    const { entityApiBaseUrl = ENTITY_API_BASE_URL } = options;
    const entityConfig = monoriseStore.getState().config;
    const stateKey = getEntityRequestKey('delete', entityType, id);
    return axios.delete(
      opts.customUrl || `${entityApiBaseUrl}/${entityType}/${id}`,
      {
        ...getMutationRequestConfig(stateKey, opts),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: `Deleting ${entityConfig[entityType].displayName}`,
          success: `${entityConfig[entityType].displayName} deleted`,
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const executeTransaction = (
    operations: TransactionOperation[],
    opts: CommonOptions = {},
  ) => {
    const { transactionApiBaseUrl = TRANSACTION_API_BASE_URL } = options as any;
    return axios.post<TransactionResult>(
      opts.customUrl || transactionApiBaseUrl,
      { operations },
      {
        // A hardcoded requestKey would collide across concurrent transaction
        // calls, sharing one loading/error slot. Using a single operation's
        // own key (e.g. operations[0]'s) would collide the OTHER way — with
        // a standalone editEntity/createEntity call on that same target,
        // via lib/api.ts's `ongoingRequests` dedupe, which would hand either
        // caller the other's differently-shaped response. The joined key is
        // namespaced so it can never match a single-entity key and unique per
        // call so non-idempotent transaction writes cannot be silently
        // deduplicated. Callers can pass opts.requestKey to opt into dedupe.
        requestKey:
          opts.requestKey ?? createTransactionCallRequestKey(operations),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: 'Processing transaction',
          success: 'Transaction completed',
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const listEntitiesByEntity = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    opts: RelationshipReadOptions = {},
    chainEntityQuery?: string,
  ) => {
    const { mutualApiBaseUrl = MUTUAL_API_BASE_URL } = options;
    const stateKey = getMutualRequestKey(
      'list',
      byEntityType,
      entityType,
      byEntityId,
      undefined,
      chainEntityQuery,
    );
    const latest = readsLatest(opts);
    return axios.get<{ entities: Mutual<B, T>[]; lastKey: string }>(
      opts.customUrl ||
        `${mutualApiBaseUrl}/${byEntityType}/${byEntityId}/${entityType}`,
      {
        // The plain key still reports loading and errors.
        requestKey: latest ? latestRequestKey(stateKey) : stateKey,
        ...(latest && { stateKeys: [stateKey] }),
        isInterruptive: opts.isInterruptive,
        feedback: opts.feedback,
        params: {
          chainEntityQuery,
          limit: opts.limit,
          ...opts.params,
          ...(opts.noData && { projection: 'no-data' }),
          ...(latest && { latest: true }),
        },
      },
    );
  };

  const getMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    opts: RelationshipReadOptions = {},
  ) => {
    const { mutualApiBaseUrl = MUTUAL_API_BASE_URL } = options;
    const stateKey = getMutualRequestKey(
      'get',
      byEntityType,
      entityType,
      byEntityId,
      entityId,
    );
    return axios.get<Mutual<B, T>>(
      opts.customUrl ||
        `${mutualApiBaseUrl}/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
      {
        requestKey: opts.latest ? latestRequestKey(stateKey) : stateKey,
        ...(opts.latest && {
          stateKeys: [stateKey],
          params: { latest: true },
        }),
        isInterruptive: opts.isInterruptive ?? false,
        feedback: opts.feedback,
      },
    );
  };

  const createMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    payload: MutualData<B, T> | Record<string, unknown>,
    opts: CommonOptions = {},
  ) => {
    const { mutualApiBaseUrl = MUTUAL_API_BASE_URL } = options;
    const stateKey = getMutualRequestKey(
      'create',
      byEntityType,
      entityType,
      byEntityId,
      entityId,
    );
    const legacyStateKey = getMutualRequestKey(
      'create',
      byEntityType,
      entityType,
      byEntityId,
    );
    return axios.post<Mutual<B, T>>(
      opts.customUrl ||
        `${mutualApiBaseUrl}/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
      payload,
      {
        ...getMutationRequestConfig(stateKey, opts, [legacyStateKey]),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: 'Creating linkage',
          success: 'Linkage created',
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const editMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    payload: MutualData<B, T> | Record<string, unknown>,
    opts: CommonOptions = {},
  ) => {
    const { mutualApiBaseUrl = MUTUAL_API_BASE_URL } = options;
    const stateKey = getMutualRequestKey(
      'update',
      byEntityType,
      entityType,
      byEntityId,
      entityId,
    );
    return axios.patch<Mutual<B, T>>(
      opts.customUrl ||
        `${mutualApiBaseUrl}/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
      payload,
      {
        ...getMutationRequestConfig(stateKey, opts),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: 'Updating linkage',
          success: 'Linkage updated',
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const deleteMutual = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    opts: CommonOptions = {},
  ) => {
    const { mutualApiBaseUrl = MUTUAL_API_BASE_URL } = options;
    const stateKey = getMutualRequestKey(
      'delete',
      byEntityType,
      entityType,
      byEntityId,
      entityId,
    );
    return axios.delete(
      opts.customUrl ||
        `${mutualApiBaseUrl}/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId)}`,
      {
        ...getMutationRequestConfig(stateKey, opts),
        isInterruptive: opts.isInterruptive ?? true,
        feedback: {
          loading: 'Removing linkage',
          success: 'Linkage removed',
          ...(opts.feedback || {}),
        },
      },
    );
  };

  const makeEntityService = <T extends Entity>(entityType: T) => ({
    listEntities: (payload: ListEntitiesPayload, opts: CommonOptions = {}) =>
      listEntities(entityType, payload, opts),
    searchEntities: (query: string, opts: CommonOptions = {}) =>
      searchEntities(entityType, query, opts),
    listEntitiesByTag: (tagName: string, opts: CommonOptions = {}) =>
      listEntitiesByTag(entityType, tagName, opts),
    getEntity: (id: string, opts: GetEntityOptions = {}) =>
      getEntity(entityType, id, opts),
    getEntityByUniqueField: (
      fieldName: string,
      value: string,
      opts: CommonOptions = {},
    ) => getEntityByUniqueField(entityType, fieldName, value, opts),
    createEntity: (values: DraftEntity<T>, opts: CommonOptions = {}) =>
      createEntity(entityType, values, opts),
    upsertEntity: (
      id: string,
      values: DraftEntity<T>,
      opts: CommonOptions = {},
    ) => upsertEntity(entityType, id, values, opts),
    editEntity: (
      id: string,
      values: DraftEntityUpdate<T> & { $condition?: NamedCondition },
      opts: CommonOptions = {},
    ) => editEntity(entityType, id, values, opts),
    updateEntity: (
      id: string,
      values: DraftEntityUpdate<T>,
      opts: CommonOptions = {},
    ) => editEntity(entityType, id, values, opts),
    adjustEntity: (
      id: string,
      adjustments: Record<string, number>,
      opts: CommonOptions & { condition?: NamedCondition } = {},
    ) => adjustEntity(entityType, id, adjustments, opts),
    deleteEntity: (id: string, opts: CommonOptions = {}) =>
      deleteEntity(entityType, id, opts),
  });

  const makeMutualService = <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
  ) => ({
    listEntitiesByEntity: (
      byEntityId: string,
      opts: CommonOptions = {},
      chainEntityQuery?: string,
    ) =>
      listEntitiesByEntity(
        byEntityType,
        entityType,
        byEntityId,
        opts,
        chainEntityQuery,
      ),
    getMutual: (
      byEntityId: string,
      entityId: string,
      opts: CommonOptions = {},
    ) => getMutual(byEntityType, entityType, byEntityId, entityId, opts),
    createMutual: (
      byEntityId: string,
      entityId: string,
      payload: MutualData<B, T> | Record<string, unknown>,
      opts = {},
    ) =>
      createMutual(
        byEntityType,
        entityType,
        byEntityId,
        entityId,
        payload,
        opts,
      ),
    editMutual: (
      byEntityId: string,
      entityId: string,
      payload: MutualData<B, T> | Record<string, unknown>,
      opts = {},
    ) =>
      editMutual(byEntityType, entityType, byEntityId, entityId, payload, opts),
    deleteMutual: (
      byEntityId: string,
      entityId: string,
      opts: CommonOptions = {},
    ) => deleteMutual(byEntityType, entityType, byEntityId, entityId, opts),
  });

  const setOptions = (opts: ConfigOptions) => {
    options = {
      ...options,
      ...opts,
    };
  };

  return {
    makeEntityService,
    makeMutualService,
    executeTransaction,
    /** @deprecated use `executeTransaction` — kept as an alias since `coreService` is a public export and this method already existed under this name. */
    transaction: executeTransaction,
    setOptions,
  };
};

export default initCoreService;

export type CoreService = ReturnType<typeof initCoreService>;
