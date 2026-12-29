import { DynamoDB, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import type { ApiKeyPolicies, Entity, SearchSettings } from '@monorise/base';
import { CORE_TABLE } from '../configs/service.config';
import { getDependencies } from '../helpers/dependencies';
import type { EntityConfigs } from '../helpers/entity-config';
import type { publishEvent as publishEventType } from '../helpers/event';

import { DbUtils } from '../data/DbUtils';
import { EntityRepository } from '../data/Entity';
import { EventUtils } from '../data/EventUtils';
import { MutualRepository } from '../data/Mutual';
import { SearchRepository } from '../data/Search';
import { TagRepository } from '../data/Tag';
import { WebSocketRepository } from '../data/WebSocket';
import { WebSocketService } from './websocket.service';

import { CreateEntityController } from '../controllers/entity/create-entity.controller';
import { DeleteEntityController } from '../controllers/entity/delete-entity.controller';
import { GetEntityByUniqueFieldValueController } from '../controllers/entity/get-entity-by-unique-field-value.controller';
import { GetEntityController } from '../controllers/entity/get-entity.controller';
import { ListEntitiesController } from '../controllers/entity/list-entities.controller';
import { UpdateEntityController } from '../controllers/entity/update-entity.controller';
import { AdjustEntityController } from '../controllers/entity/adjust-entity.controller';
import { UpsertEntityController } from '../controllers/entity/upsert-entity.controller';
import { CreateMutualController } from '../controllers/mutual/create-mutual.controller';
import { DeleteMutualController } from '../controllers/mutual/delete-mutual.controller';
import { GetMutualController } from '../controllers/mutual/get-mutual.controller';
import { ListEntitiesByEntityController } from '../controllers/mutual/list-entities-by-entity.controller';
import { UpdateMutualController } from '../controllers/mutual/update-mutual.controller';
import { EntityService } from './entity.service';
import { MutualService } from './mutual.service';

import { ListTagsController } from '../controllers/tag/list-tags.controller';
import { ExecuteTransactionController } from '../controllers/transaction/execute-transaction.controller';
import { CloseSubscriberConnectionsController } from '../controllers/ws/close-subscriber-connections.controller';
import { CreateTicketController } from '../controllers/ws/create-ticket.controller';
import { EntityServiceLifeCycle } from './entity-service-lifecycle';
import { TransactionService } from './transaction.service';

export class DependencyContainer {
  private _instanceCache: Map<string, any>;
  private _publishEvent: typeof publishEventType | null;
  private _tableName: string;

  constructor(
    public config: {
      EntityConfig: EntityConfigs;
      AllowedEntityTypes: Entity[];
      EmailAuthEnabledEntities: Entity[];
      /** Policies from the file `apiKeys` points to in monorise.config.ts. */
      ApiKeyPolicies?: ApiKeyPolicies;
      // The `search` settings of monorise.config.ts.
      SearchDefaults?: SearchSettings;
      tableName?: string;
    },
    // Settings for this container's DynamoDB client, such as its retries.
    private options: { dynamodb?: DynamoDBClientConfig } = {},
  ) {
    this._instanceCache = new Map();
    this._publishEvent = null;
    this._tableName = config.tableName || CORE_TABLE;
  }

  createCachedInstance<T extends new (...args: any[]) => any>(
    ClassRef: T,
    ...args: ConstructorParameters<T>
  ): InstanceType<T> {
    const cacheKey = ClassRef.name;

    if (this._instanceCache.has(cacheKey)) {
      return this._instanceCache.get(cacheKey) as InstanceType<T>;
    }

    const instance = new ClassRef(...args);
    this._instanceCache.set(cacheKey, instance);
    return instance;
  }

  get coreTable(): string {
    if (this._tableName) return this._tableName;

    this._tableName = CORE_TABLE;
    return this._tableName;
  }

  get publishEvent(): typeof publishEventType {
    // for non class based function you can still have your own way of constructing
    if (this._publishEvent) return this._publishEvent;

    this._publishEvent = getDependencies().publishEvent;
    return this._publishEvent;
  }

  get dynamodbClient(): DynamoDB {
    return this.createCachedInstance(DynamoDB, this.options.dynamodb ?? {});
  }

  get dbUtils(): DbUtils {
    return this.createCachedInstance(DbUtils, this.dynamodbClient);
  }

  get eventUtils(): EventUtils {
    return this.createCachedInstance(
      EventUtils,
      this.config.EntityConfig,
      this.publishEvent,
    );
  }

  get entityRepository(): EntityRepository {
    return this.createCachedInstance(
      EntityRepository,
      this.config.EntityConfig,
      this.coreTable,
      this.dynamodbClient,
      this.config.EmailAuthEnabledEntities,
    );
  }

  get searchRepository(): SearchRepository {
    return this.createCachedInstance(
      SearchRepository,
      this.config.EntityConfig,
      this.coreTable,
      this.dynamodbClient,
      this.entityRepository,
      this.config.SearchDefaults,
    );
  }

  get mutualRepository(): MutualRepository {
    return this.createCachedInstance(
      MutualRepository,
      this.coreTable,
      this.dynamodbClient,
      this.dbUtils,
      this.config.EntityConfig,
    );
  }

  get entityServiceLifeCycle(): EntityServiceLifeCycle {
    return this.createCachedInstance(
      EntityServiceLifeCycle,
      this.config.EntityConfig,
      this.publishEvent,
      this.eventUtils,
    );
  }

  get entityService(): EntityService {
    return this.createCachedInstance(
      EntityService,
      this.config.EntityConfig,
      this.config.EmailAuthEnabledEntities,
      this.entityRepository,
      this.publishEvent,
      this.entityServiceLifeCycle,
      this.eventUtils,
      this.mutualRepository,
    );
  }

  get mutualService(): MutualService {
    return this.createCachedInstance(
      MutualService,
      this.config.EntityConfig,
      this.entityRepository,
      this.mutualRepository,
      this.publishEvent,
      this.dbUtils,
      this.entityServiceLifeCycle,
    );
  }

  get tagRepository(): TagRepository {
    return this.createCachedInstance(
      TagRepository,
      this.coreTable,
      this.dynamodbClient,
      this.config.EntityConfig,
    );
  }

  get websocketRepository(): WebSocketRepository {
    return this.createCachedInstance(
      WebSocketRepository,
      this.coreTable,
      this.dynamodbClient,
    );
  }

  get websocketService(): WebSocketService {
    return this.createCachedInstance(
      WebSocketService,
      this.websocketRepository,
    );
  }

  get getEntityController(): GetEntityController {
    return this.createCachedInstance(
      GetEntityController,
      this.entityRepository,
    );
  }

  get getEntityByUniqueFieldController(): GetEntityByUniqueFieldValueController {
    return this.createCachedInstance(
      GetEntityByUniqueFieldValueController,
      this.entityRepository,
    );
  }

  get listEntitiesController(): ListEntitiesController {
    return this.createCachedInstance(
      ListEntitiesController,
      this.entityRepository,
      this.searchRepository,
    );
  }

  get createEntityController(): CreateEntityController {
    return this.createCachedInstance(
      CreateEntityController,
      this.entityService,
    );
  }

  get upsertEntityController(): UpsertEntityController {
    return this.createCachedInstance(
      UpsertEntityController,
      this.entityService,
    );
  }

  get updateEntityController(): UpdateEntityController {
    return this.createCachedInstance(
      UpdateEntityController,
      this.entityService,
    );
  }

  get adjustEntityController(): AdjustEntityController {
    return this.createCachedInstance(
      AdjustEntityController,
      this.entityService,
    );
  }

  get deleteEntityController(): DeleteEntityController {
    return this.createCachedInstance(
      DeleteEntityController,
      this.entityService,
    );
  }

  get listEntitiesByEntityController(): ListEntitiesByEntityController {
    return this.createCachedInstance(
      ListEntitiesByEntityController,
      this.mutualRepository,
    );
  }

  get getMutualController(): GetMutualController {
    return this.createCachedInstance(
      GetMutualController,
      this.mutualRepository,
    );
  }

  get createMutualController(): CreateMutualController {
    return this.createCachedInstance(
      CreateMutualController,
      this.mutualService,
    );
  }

  get updateMutualController(): UpdateMutualController {
    return this.createCachedInstance(
      UpdateMutualController,
      this.mutualService,
    );
  }

  get deleteMutualController(): DeleteMutualController {
    return this.createCachedInstance(
      DeleteMutualController,
      this.mutualService,
    );
  }

  get listTagsController(): ListTagsController {
    return this.createCachedInstance(ListTagsController, this.tagRepository);
  }

  get transactionService(): TransactionService {
    return this.createCachedInstance(
      TransactionService,
      this.config.EntityConfig,
      this.config.EmailAuthEnabledEntities,
      this.entityRepository,
      this.dynamodbClient,
      this.publishEvent,
      this.entityServiceLifeCycle,
      this.eventUtils,
      this.mutualService,
    );
  }

  get executeTransactionController(): ExecuteTransactionController {
    return this.createCachedInstance(
      ExecuteTransactionController,
      this.transactionService,
    );
  }

  get createTicketController(): CreateTicketController {
    return this.createCachedInstance(CreateTicketController, this);
  }

  get closeSubscriberConnectionsController(): CloseSubscriberConnectionsController {
    return this.createCachedInstance(
      CloseSubscriberConnectionsController,
      this.websocketService,
    );
  }
}
