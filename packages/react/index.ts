import type { Entity, MonoriseEntityConfig } from '@monorise/base';
import type { AxiosResponse } from 'axios';
import { initAppActions } from './actions/app.action';
import { initConfigActions } from './actions/config.action';
import { initCoreActions } from './actions/core.action';
import {
  initWebSocketActions,
  initializeWebSocketManager,
  getWebSocketManager,
} from './actions/websocket.action';
import {
  WebSocketManager,
  type ConnectionState,
  type ClientMessage,
  type ServerMessage,
  type WebSocketAuth,
} from './websocket';
import { initAxiosInterceptor, injectAxiosInterceptor } from './lib/api';
import {
  getEntityRequestKey,
  getMutualRequestKey,
  getTagRequestKey,
  getUniqueFieldRequestKey,
} from './lib/utils';
import initCoreService from './services/core.service';
import initFilestoreService from './services/filestore.service';
import { initMonoriseStore } from './store/monorise.store';
import {
  Mutual,
  MutualData,
  MutualDataMapping,
  MutualDataWithIndex,
} from './types/mutual.type';

type Options<T extends Record<string, React.ComponentType<any>>> = {
  filestoreBaseUrl?: string;
  entityBaseUrl?: string;
  mutualBaseUrl?: string;
  tagBaseUrl?: string;
  modals?: T;
  entityConfig: Record<Entity, MonoriseEntityConfig>;
  onApiSuccess?: <T>(
    response: AxiosResponse<T>,
    feedbackSuccess:
      | ((data: AxiosResponse<T>['data']) => React.ReactNode)
      | string
      | boolean,
  ) => void;
};

const initMonorise = () => {
  const { monoriseStore: store, setOptions: setMonoriseOptions } =
    initMonoriseStore();
  const appActions = initAppActions(store);
  const configActions = initConfigActions(store);
  const axios = initAxiosInterceptor(store, appActions);

  const filestoreService = initFilestoreService(axios);
  const coreService = initCoreService(store, axios);

  const coreActions = initCoreActions(store, appActions, coreService);
  // The socket hooks need an HTTP read path, not just the socket: they fetch
  // the initial page on mount and re-fetch on reconnect to recover whatever
  // was missed while the connection was down. `httpActions` is optional on
  // `initWebSocketActions`, and omitting it fails quietly rather than loudly —
  // `fetchData` early-returns, so `isLoading` never leaves its initial `true`
  // and the documented resync-on-reconnect never happens.
  //
  // Note the argument order: `coreService`'s own `listEntitiesByEntity` takes
  // (byEntityType, entityType, byEntityId) while the socket actions pass
  // (byEntityType, byEntityId, entityType). They are adapted here rather than
  // passed straight through.
  const websocketActions = initWebSocketActions(store, {
    // The feed refills the lists it follows with the same read as `refetch`.
    refetchMutuals: coreActions.refetchMutuals,
    // An entity event's copy is remembered and kept only as the newest.
    receiveServerCopy: coreActions.receiveServerCopy,
    // So is a relationship event's copy of its entity, when it says which
    // version it is.
    receiveLinkedCopy: coreActions.receiveLinkedCopy,
    noteDelete: coreActions.noteDelete,
    isDeletedCopy: coreActions.isDeletedCopy,
    listEntities: async (entityType, params) => {
      const { data } = await coreService
        .makeEntityService(entityType)
        .listEntities({ limit: params?.limit, lastKey: params?.lastKey });
      if (!params?.lastKey) coreActions.noteEntityListRead(entityType);
      return { data: data.data, lastKey: data.lastKey };
    },
    listEntitiesByEntity: async (
      byEntityType,
      byEntityId,
      entityType,
      params,
    ) => {
      const { data } = await coreService
        .makeMutualService(byEntityType, entityType)
        .listEntitiesByEntity(byEntityId, {
          limit: params?.limit,
          params: { lastKey: params?.lastKey },
        });
      if (!params?.lastKey) {
        coreActions.noteMutualListRead(byEntityType, byEntityId, entityType);
      }
      return { entities: data.entities, lastKey: data.lastKey };
    },
  });

  const axiosInterceptor = injectAxiosInterceptor(appActions, axios);

  const config = <T extends Record<string, React.ComponentType<any>>>(
    opts: Options<T>,
  ) => {
    setMonoriseOptions({
      modals: opts.modals,
    });
    configActions.setConfig(opts.entityConfig);
    filestoreService.setOptions({
      apiBaseUrl: opts.filestoreBaseUrl,
    });
    coreService.setOptions({
      entityApiBaseUrl: opts.entityBaseUrl,
      mutualApiBaseUrl: opts.mutualBaseUrl,
      tagApiBaseUrl: opts.tagBaseUrl,
    });
    axiosInterceptor.setOptions({
      onApiSuccess: opts.onApiSuccess,
    });
  };

  return {
    config,
    store,
    axios,
    filestoreService,
    coreService,
    ...configActions,
    ...appActions,
    ...coreActions,
    ...websocketActions,
  };
};

const Monorise = initMonorise();

const {
  store,
  axios,
  filestoreService,
  coreService,
  setConfig,
  getConfig,
  useConfig,
  startLoading,
  endLoading,
  setError,
  getError,
  clearError,
  openModal,
  closeModal,
  useLoadStore,
  useInterruptiveLoadStore,
  useErrorStore,
  useModalStore,
  listMoreEntities,
  refetchMutuals,
  createEntity,
  upsertEntity,
  editEntity,
  adjustEntity,
  updateLocalEntity,
  deleteEntity,
  executeTransaction,
  getMutual,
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
  getEntity,
  getEntityByUniqueField,
  updateLocalTaggedEntity,
  deleteLocalTaggedEntity,
  useEntitySocket,
  useMutualSocket,
  useEphemeralSocket,
  useEntityFeed,
  ServerDataProvider,
} = Monorise;

export {
  store,
  axios,
  filestoreService,
  coreService,
  setConfig,
  getConfig,
  useConfig,
  startLoading,
  endLoading,
  setError,
  getError,
  clearError,
  openModal,
  closeModal,
  useLoadStore,
  useInterruptiveLoadStore,
  useErrorStore,
  useModalStore,
  listMoreEntities,
  refetchMutuals,
  createEntity,
  upsertEntity,
  editEntity,
  adjustEntity,
  updateLocalEntity,
  deleteEntity,
  executeTransaction,
  getMutual,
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
  getEntityRequestKey,
  getMutualRequestKey,
  getTagRequestKey,
  getUniqueFieldRequestKey,
  getEntity,
  getEntityByUniqueField,
  updateLocalTaggedEntity,
  deleteLocalTaggedEntity,
  useEntitySocket,
  useMutualSocket,
  useEphemeralSocket,
  useEntityFeed,
  ServerDataProvider,
  initializeWebSocketManager,
  getWebSocketManager,
  WebSocketManager,
  type ConnectionState,
  type ClientMessage,
  type ServerMessage,
  type WebSocketAuth,
};

export default Monorise;

export { transactional } from './helpers/transactional';
export { MutualDataWithIndex, MutualDataMapping, MutualData, Mutual };

export type {
  CreatedEntity,
  DraftEntity,
  Entity,
  EntitySchemaMap,
  NumericFields,
} from '@monorise/base';
export type {
  NamedCondition,
  TransactionOperation,
  TransactionResult,
  TransactionResultEntry,
} from './helpers/transactional';
export type {
  RequestError,
  RequestErrorDetails,
} from './types/api.type';
export type { ServerData } from './types/server-data.type';
