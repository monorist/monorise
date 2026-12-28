import type {
  ApiKeyPolicies,
  Entity as EntityType,
  SearchSettings,
  createEntityConfig,
} from '@monorise/base';
import { setupCommonRoutes } from './controllers/setupRoutes';
import { Entity, EntityRepository } from './data/Entity';
import { Mutual, MutualRepository } from './data/Mutual';
import { PROJECTION_EXPRESSION } from './data/ProjectionExpression';
import { SearchRepository } from './data/Search';
import { TagRepository } from './data/Tag';
import { WebSocketRepository } from './data/WebSocket';
import { StandardError, StandardErrorCode } from './errors/standard-error';
import { appHandler } from './handles/app';
import { analyticsQueryHandler } from './handles/analytics-query';
import { handler as createEntityProcessor } from './processors/create-entity-processor';
import { handler as analyticsProcessor } from './processors/analytics-processor';
import {
  handler as analyticsBackfillProcessor,
  startBackfill as startAnalyticsBackfill,
} from './processors/analytics-backfill-processor';
import { handler as analyticsMaterializationProcessor } from './processors/analytics-materialization-processor';
import { handler as analyticsModelProcessor } from './processors/analytics-model-processor';
import { handler as analyticsViewProcessor } from './processors/analytics-view-processor';
import { handler as mutualProcessor } from './processors/mutual-processor';
import { handler as prejoinProcessor } from './processors/prejoin-processor';
import { handler as replicationProcessor } from './processors/replication-processor';
import { handler as searchReindexProcessor } from './processors/search-index-processor';
import { handler as tagProcessor } from './processors/tag-processor';
import {
  BROADCAST_DYNAMODB_RETRIES,
  broadcast as wsBroadcast,
  connect as wsConnect,
  $default as wsDefault,
  disconnect as wsDisconnect,
} from './processors/websocket-processor';
import { DependencyContainer } from './services/DependencyContainer';
import { EntityService } from './services/entity.service';
import { MutualService } from './services/mutual.service';
import {
  type ProcessorEvent,
  deliveredRecords,
  reportFailures,
} from './helpers/event';
import { transactional } from './helpers/transactional';
import { TransactionService } from './services/transaction.service';


class CoreFactory {
  public setupCommonRoutes: ReturnType<typeof setupCommonRoutes>;
  public mutualProcessor: ReturnType<typeof mutualProcessor>;
  public replicationProcessor: ReturnType<typeof replicationProcessor>;
  public searchReindexProcessor: ReturnType<typeof searchReindexProcessor>;
  public createEntityProcessor: ReturnType<typeof createEntityProcessor>;
  public analyticsProcessor: ReturnType<typeof analyticsProcessor>;
  public analyticsBackfillProcessor: ReturnType<typeof analyticsBackfillProcessor>;
  public prejoinProcessor: ReturnType<typeof prejoinProcessor>;
  public tagProcessor: ReturnType<typeof tagProcessor>;
  public appHandler: ReturnType<typeof appHandler>;
  public wsConnect: ReturnType<typeof wsConnect>;
  public wsDisconnect: ReturnType<typeof wsDisconnect>;
  public wsDefault: ReturnType<typeof wsDefault>;
  public wsBroadcast: ReturnType<typeof wsBroadcast>;
  public dependencyContainer: DependencyContainer;

  constructor(
    private config: {
      EntityConfig: Record<EntityType, ReturnType<typeof createEntityConfig>>;
      AllowedEntityTypes: EntityType[];
      EmailAuthEnabledEntities: EntityType[];
      ApiKeyPolicies?: ApiKeyPolicies;
      SearchDefaults?: SearchSettings;
    },
  ) {
    const dependencyContainer = new DependencyContainer(this.config);

    this.dependencyContainer = dependencyContainer;
    this.setupCommonRoutes = setupCommonRoutes(dependencyContainer);
    this.mutualProcessor = mutualProcessor(dependencyContainer);
    this.replicationProcessor = replicationProcessor(dependencyContainer);
    this.searchReindexProcessor = searchReindexProcessor(dependencyContainer);
    this.createEntityProcessor = createEntityProcessor(dependencyContainer);
    this.analyticsProcessor = analyticsProcessor(this.config.EntityConfig);
    this.analyticsBackfillProcessor = analyticsBackfillProcessor(this.config.EntityConfig);
    this.prejoinProcessor = prejoinProcessor(dependencyContainer);
    this.tagProcessor = tagProcessor(dependencyContainer);
    this.appHandler = appHandler(dependencyContainer);
    this.wsConnect = wsConnect(dependencyContainer);
    this.wsDisconnect = wsDisconnect(dependencyContainer);
    this.wsDefault = wsDefault(dependencyContainer);
    // Its own container, whose DynamoDB client retries more (see
    // BROADCAST_DYNAMODB_RETRIES), so the other handlers keep the default.
    this.wsBroadcast = wsBroadcast(
      new DependencyContainer(this.config, {
        dynamodb: BROADCAST_DYNAMODB_RETRIES,
      }),
    );
  }
}

export {
  setupCommonRoutes,
  Entity,
  EntityRepository,
  EntityService,
  Mutual,
  MutualService,
  MutualRepository,
  SearchRepository,
  TagRepository,
  WebSocketRepository,
  PROJECTION_EXPRESSION,
  createEntityProcessor,
  analyticsProcessor,
  analyticsBackfillProcessor,
  analyticsMaterializationProcessor,
  analyticsModelProcessor,
  analyticsViewProcessor,
  startAnalyticsBackfill,
  mutualProcessor,
  prejoinProcessor,
  replicationProcessor,
  searchReindexProcessor,
  tagProcessor,
  appHandler,
  analyticsQueryHandler,
  DependencyContainer,
  TransactionService,
  transactional,
  deliveredRecords,
  reportFailures,
  type ProcessorEvent,
  StandardError,
  StandardErrorCode,
  wsConnect,
  wsDisconnect,
  wsDefault,
  wsBroadcast,
};

export { requires } from './middlewares/authorize';
export type { StandardErrorDetails } from './errors/standard-error';
export type { ApiKeyPrincipal } from './middlewares/api-key-auth';
export type { EntityAction } from './middlewares/authorize';

export default CoreFactory;
