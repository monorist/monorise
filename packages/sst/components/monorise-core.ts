import fs from 'node:fs';
import path from 'node:path';
import { EVENT, SOURCE } from '../constants/event';
import { createFunctionWidgets } from './dashboard';
import { Analytics, type AnalyticsArgs } from './analytics';
import { QFunction } from './q-function';
import { SingleTable } from './single-table';

type CloudWatchLogRetention = NonNullable<
  Extract<sst.aws.FunctionArgs['logging'], { retention?: unknown }>['retention']
>;

type WebSocketHandlerArgs = {
  memory?: sst.aws.FunctionArgs['memory'];
  timeout?: sst.aws.FunctionArgs['timeout'];
};

type WebSocketConfig = {
  enabled: true;
  handler?: WebSocketHandlerArgs;
  /**
   * The entity types to broadcast, e.g. `['workspace', 'channel', 'message']`.
   * A relationship is broadcast when both its types are listed, since its
   * record carries the other entity's data. The broadcast function reads only
   * these types' records from the table stream, so other writes never invoke
   * it. Leave it out to broadcast every entity type, with every write invoking
   * the function.
   */
  entityTypes?: string[];
  /**
   * Accept `?token=<id>` connections, which take the token as the
   * subscriber's ID without checking it and may subscribe to anything.
   * Off by default: connections need a ticket. Only for local development.
   */
  allowUnverifiedTokens?: boolean;
};

export type MonoriseCoreArgs = {
  fromTableName?: $util.Input<string>;
  slackWebhook?: string;
  allowHeaders?: string[];
  allowOrigins?: string[];
  configRoot?: string;
  link?: any[];
  cloudwatchLogRetention?: CloudWatchLogRetention;
  /** Disabled by default. */
  cloudwatchDashboard?: {
    enabled?: boolean;
  };
  /** Disabled by default. Requires `.monorise/analytics-manifest.json`. */
  analytics?: AnalyticsArgs;
  /**
   * CloudWatch alarms on the dead-letter queues, events Core couldn't send,
   * search reindex errors and analytics delivery, sent to `alarmTopic`. On by default. AWS bills each
   * alarm, so stages that don't need them can turn them off:
   * `alarms: $app.stage === 'production'`.
   */
  alarms?: boolean;
  webSocket?: WebSocketConfig;
};

// Written by the Monorise generator when an entity uses `search`.
function loadSearchManifest(
  configRoot?: string,
): { entities: Record<string, string> } | undefined {
  const manifestPath = path.join(
    configRoot ?? '',
    '.monorise',
    'search-manifest.json',
  );
  if (!fs.existsSync(manifestPath)) return undefined;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest?.version !== 1 || typeof manifest.entities !== 'object') {
    throw new Error(
      `Search manifest at ${manifestPath} is invalid. Run the Monorise generator before deploying.`,
    );
  }
  return manifest;
}

export class MonoriseCore {
  public readonly id: string;
  public readonly api: sst.aws.ApiGatewayV2;
  public readonly devtool: sst.Linkable<{
    kind: string;
    coreId: string;
    apiUrl: $util.Output<string>;
  }>;
  public readonly bus: sst.aws.Bus;
  public readonly table: SingleTable;
  public readonly alarmTopic: sst.aws.SnsTopic;
  public readonly analytics?: Analytics;
  public readonly websocket?: sst.aws.ApiGatewayWebSocket;

  constructor(id: string, args?: MonoriseCoreArgs) {
    const runtime: sst.aws.FunctionArgs['runtime'] = 'nodejs22.x';
    const configRootCommand = args?.configRoot
      ? `--config-root ${args?.configRoot}`
      : '';
    const dotMonorisePath = path.join(args?.configRoot ?? '', '.monorise');
    const logging = args?.cloudwatchLogRetention
      ? { retention: args.cloudwatchLogRetention }
      : undefined;

    new sst.x.DevCommand('Monorise', {
      dev: {
        autostart: true,
        command: `npx monorise dev ${configRootCommand}`,
      },
    });

    this.id = id;
    // App first, then stage, as in SST's generated names, so a stage's
    // resources sort together in the AWS console.
    const namePrefix = `${$app.name}-${$app.stage}-${id}`;

    // AWS renames an API in place: its ID and URL don't change.
    this.api = new sst.aws.ApiGatewayV2(`${id}-monorise-api`, {
      transform: {
        api: { name: `${namePrefix}-api` },
        // SST keeps an existing stage's log group, so this names new ones.
        logGroup: { name: `/aws/vendedlogs/apis/${namePrefix}-api` },
      },
      cors: {
        allowMethods: ['*'],
        allowCredentials: true,
        allowHeaders: [
          ...(args?.allowHeaders ? args.allowHeaders : []),
          'Content-Type',
          'Authorization',
        ],
        allowOrigins: args?.allowOrigins,
      },
    });
    this.devtool = new sst.Linkable(`${id}-monorise-devtool`, {
      properties: {
        kind: 'monorise-devtool',
        coreId: id,
        apiUrl: this.api.url,
      },
    });

    // EventBridge can't rename a bus, so an existing stage's bus is
    // replaced; the rules below are recreated on the new one.
    this.bus = new sst.aws.Bus(`${id}-monorise-bus`, {
      transform: { bus: { name: `${namePrefix}-bus` } },
    });
    const analyticsEnabled = Boolean(args?.analytics && args.analytics.enabled !== false);
    this.table = new SingleTable(id, {
      runtime,
      configRoot: args?.configRoot,
      fromTableName: args?.fromTableName,
      logging,
      pointInTimeRecoveryEnabled: analyticsEnabled,
    });

    // Keys under `default` can do everything until the project defines a
    // `default` policy, which then narrows them without changing the keys.
    const secretApiKeys = new sst.Secret(
      'API_KEYS',
      '{"default": ["secret1", "secret2"]}',
    );

    const appHandlerName = `${namePrefix}-app-handler`;
    const appHandlerEnvironment: Record<string, any> = {
      API_KEYS: secretApiKeys.value,
      CORE_TABLE: this.table.table.name,
      CORE_EVENT_BUS: this.bus.name,
    };
    const appHandlerLinks: any[] = [
      this.table.table,
      this.bus,
      secretApiKeys,
      ...(args?.link ?? []),
    ];

    const alarms = args?.alarms !== false;
    this.alarmTopic = new sst.aws.SnsTopic(`${id}-monorise-dlq-alarm-topic`, {
      transform: {
        topic: (topicArgs, opts) => {
          // New stages get a readable name. ignoreChanges keeps an existing
          // stage's topic: SNS can't rename a topic, and a new one would
          // drop the subscriptions people added to receive alarms.
          topicArgs.name = `${namePrefix}-alarms`;
          opts.ignoreChanges = [...(opts.ignoreChanges ?? []), 'name'];
        },
      },
    });

    // An event Core couldn't send after retrying: the write it followed is
    // saved, but the work the event drives (relationships, tags) didn't run.
    // Core logs it as `[monorise] EVENT_NOT_SENT` and counts it in this
    // metric, from any Lambda that sends events to this bus.
    if (alarms) {
      new aws.cloudwatch.MetricAlarm(`${id}-events-not-sent`, {
        name: `${namePrefix}-events-not-sent`,
        namespace: 'Monorise',
        metricName: 'EventsNotSent',
        dimensions: { EventBus: this.bus.name },
        statistic: 'Sum',
        period: 300,
        evaluationPeriods: 1,
        threshold: 1,
        comparisonOperator: 'GreaterThanOrEqualToThreshold',
        treatMissingData: 'notBreaching',
        alarmActions: [this.alarmTopic.arn],
      });
    }

    if (analyticsEnabled && args?.analytics) {
      if (
        args.fromTableName &&
        args.analytics.importedTable?.pointInTimeRecoveryEnabled !== true
      ) {
        throw new Error(
          'Analytics backfill requires point-in-time recovery on fromTableName. Enable it on the imported table and set analytics.importedTable.pointInTimeRecoveryEnabled to true.',
        );
      }
      this.analytics = new Analytics(
        id,
        args.analytics,
        this.table.table,
        alarms ? this.alarmTopic : undefined,
        args.configRoot,
        logging,
      );
    }

    const environment = {
      CORE_TABLE: this.table.table.name,
      CORE_EVENT_BUS: this.bus.name,
    };

    /**
     * Event Processors
     */
    const mutualProcessorName = `${namePrefix}-mutual-processor`;
    const tagProcessorName = `${namePrefix}-tag-processor`;
    const treeProcessorName = `${namePrefix}-tree-processor`;

    const mutualProcessor = new QFunction('mutual', {
      name: mutualProcessorName,
      queueName: `${namePrefix}-mutual-queue`,
      dlqName: `${namePrefix}-mutual-dlq`,
      handler: `${dotMonorisePath}/handle.mutualHandler`,
      memory: '512 MB',
      timeout: '30 seconds',
      visibilityTimeout: '30 seconds',
      alarmTopic: alarms ? this.alarmTopic : undefined,
      runtime,
      environment,
      link: [this.table.table, this.bus],
      logging,
    });

    const tagProcessor = new QFunction('tag', {
      name: tagProcessorName,
      queueName: `${namePrefix}-tag-queue`,
      dlqName: `${namePrefix}-tag-dlq`,
      handler: `${dotMonorisePath}/handle.tagHandler`,
      memory: '512 MB',
      timeout: '30 seconds',
      visibilityTimeout: '30 seconds',
      alarmTopic: alarms ? this.alarmTopic : undefined,
      runtime,
      environment,
      link: [this.table.table],
      logging,
    });

    const treeProcessor = new QFunction('tree', {
      name: treeProcessorName,
      queueName: `${namePrefix}-tree-queue`,
      dlqName: `${namePrefix}-tree-dlq`,
      handler: `${dotMonorisePath}/handle.treeHandler`,
      memory: '512 MB',
      timeout: '30 seconds',
      visibilityTimeout: '30 seconds',
      alarmTopic: alarms ? this.alarmTopic : undefined,
      runtime,
      environment,
      link: [this.table.table],
      logging,
    });

    this.bus.subscribeQueue(`${id}-mutual-queue-rule`, mutualProcessor.queue, {
      transform: { rule: { name: `${namePrefix}-mutual-rule` } },
      pattern: {
        source: [SOURCE.CORE],
        detailType: [
          EVENT.CORE.ENTITY_MUTUAL_TO_CREATE.DetailType,
          EVENT.CORE.ENTITY_MUTUAL_TO_UPDATE.DetailType,
        ],
      },
    });

    this.bus.subscribeQueue(`${id}-tag-queue-rule`, tagProcessor.queue, {
      transform: { rule: { name: `${namePrefix}-tag-rule` } },
      pattern: {
        source: [SOURCE.CORE],
        detailType: [
          EVENT.CORE.ENTITY_CREATED.DetailType,
          EVENT.CORE.ENTITY_UPDATED.DetailType,
        ],
      },
    });

    this.bus.subscribeQueue(`${id}-tree-queue-rule`, treeProcessor.queue, {
      transform: { rule: { name: `${namePrefix}-tree-rule` } },
      pattern: {
        source: [SOURCE.CORE],
        detailType: [
          EVENT.CORE.ENTITY_MUTUAL_PROCESSED.DetailType,
          EVENT.CORE.PREJOIN_RELATIONSHIP_SYNC.DetailType,
        ],
      },
    });

    /**
     * Search index: builds the index for entities that existed before their
     * `search` config (or before it changed). The invocation's input holds the
     * config hashes, so it reruns on deploy only when one changes.
     */
    const searchManifest = loadSearchManifest(args?.configRoot);
    if (searchManifest && Object.keys(searchManifest.entities).length) {
      const searchReindexName = `${namePrefix}-search-reindex`;
      const searchReindex = new sst.aws.Function(`${id}-search-reindex`, {
        name: searchReindexName,
        handler: `${dotMonorisePath}/handle.searchReindexHandler`,
        runtime,
        timeout: '15 minutes',
        memory: '1024 MB',
        environment,
        link: [this.table.table],
        logging,
        // it hands the rest of a large type to a new invocation of itself
        permissions: [
          {
            actions: ['lambda:InvokeFunction'],
            resources: [`arn:aws:lambda:*:*:function:${searchReindexName}`],
          },
        ],
      });
      // It retries a failing page itself, so Lambda's own retries would only
      // repeat a reindex that has already given up.
      const searchReindexRetries = new aws.lambda.FunctionEventInvokeConfig(
        `${id}-search-reindex-retries`,
        { functionName: searchReindex.name, maximumRetryAttempts: 0 },
      );
      // A reindex that gives up leaves search scanning with no other sign.
      if (alarms) new aws.cloudwatch.MetricAlarm(`${id}-search-reindex-errors`, {
        name: `${searchReindexName}-errors`,
        namespace: 'AWS/Lambda',
        metricName: 'Errors',
        statistic: 'Sum',
        period: 300,
        evaluationPeriods: 1,
        threshold: 1,
        comparisonOperator: 'GreaterThanOrEqualToThreshold',
        treatMissingData: 'notBreaching',
        alarmActions: [this.alarmTopic.arn],
        dimensions: { FunctionName: searchReindexName },
      });
      new aws.lambda.Invocation(
        `${id}-search-reindex-launch`,
        {
          functionName: searchReindex.name,
          input: JSON.stringify({
            action: 'start',
            entities: searchManifest.entities,
          }),
        },
        { dependsOn: [searchReindexRetries] },
      );
    }

    /**
     * Optional WebSocket Setup
     */
    if (args?.webSocket?.enabled) {
      const memory = args.webSocket.handler?.memory ?? '512 MB';
      const timeout = args.webSocket.handler?.timeout ?? '30 seconds';

      // WebSocket API Gateway
      this.websocket = new sst.aws.ApiGatewayWebSocket(`${id}-websocket`, {
        transform: {
          api: { name: `${namePrefix}-websocket` },
          // SST keeps an existing stage's log group, so this names new ones.
          accessLog: { name: `/aws/vendedlogs/apis/${namePrefix}-websocket` },
        },
      });

      const wsEnvironment = {
        CORE_TABLE: this.table.table.name,
        WEBSOCKET_MANAGEMENT_ENDPOINT: this.websocket.managementEndpoint,
        ...(args.webSocket.allowUnverifiedTokens && {
          WEBSOCKET_ALLOW_UNVERIFIED_TOKENS: 'true',
        }),
      };
      const broadcastTypes = args.webSocket.entityTypes;
      if (broadcastTypes && !broadcastTypes.length) {
        throw new Error(
          'webSocket.entityTypes is empty, so nothing would be broadcast. List the entity types to broadcast, or leave it out to broadcast them all.',
        );
      }
      // An entity's record has PK `{type}#{id}` and SK `#METADATA#`; a
      // relationship's has PK `{type}#{id}` and SK `{otherType}#{otherId}`.
      const typePrefixes = broadcastTypes?.map((type) => ({
        prefix: `${type}#`,
      }));

      // $connect handler
      const connectHandler = new sst.aws.Function(`${id}-ws-connect`, {
        name: `${namePrefix}-ws-connect`,
        handler: `${dotMonorisePath}/handle.wsConnect`,
        runtime,
        memory,
        timeout,
        environment: wsEnvironment,
        link: [this.table.table, this.websocket],
      });

      // $disconnect handler
      const disconnectHandler = new sst.aws.Function(`${id}-ws-disconnect`, {
        name: `${namePrefix}-ws-disconnect`,
        handler: `${dotMonorisePath}/handle.wsDisconnect`,
        runtime,
        memory,
        timeout,
        environment: wsEnvironment,
        link: [this.table.table],
      });

      // $default handler
      const defaultHandler = new sst.aws.Function(`${id}-ws-default`, {
        name: `${namePrefix}-ws-default`,
        handler: `${dotMonorisePath}/handle.wsDefault`,
        runtime,
        memory,
        timeout,
        environment: wsEnvironment,
        link: [this.table.table, this.websocket],
      });

      // Set WebSocket routes
      this.websocket.route('$connect', connectHandler.arn);
      this.websocket.route('$disconnect', disconnectHandler.arn);
      this.websocket.route('$default', defaultHandler.arn);

      // Subscribe broadcast handler to DynamoDB Stream
      this.table.table.subscribe(
        `${id}-ws-broadcast`,
        {
          name: `${namePrefix}-ws-broadcast`,
          handler: `${dotMonorisePath}/handle.wsBroadcast`,
          runtime,
          memory: args.webSocket.handler?.memory ?? '1024 MB',
          timeout: args.webSocket.handler?.timeout ?? '60 seconds',
          environment: {
            ...wsEnvironment,
            ...(broadcastTypes && {
              WEBSOCKET_ENTITY_TYPES: broadcastTypes.join(','),
            }),
          },
          link: [this.table.table, this.websocket],
        },
        {
          ...(typePrefixes && {
            filters: [
              {
                dynamodb: {
                  Keys: {
                    PK: { S: typePrefixes },
                    SK: { S: ['#METADATA#', ...typePrefixes] },
                  },
                },
              },
            ],
          }),
          transform: {
            eventSourceMapping: {
              startingPosition: 'LATEST',
              bisectBatchOnFunctionError: true,
              maximumRetryAttempts: 1,
            },
          },
        },
      );
    }

    // Add WebSocket URL to app handler if WebSocket is enabled
    if (this.websocket) {
      appHandlerEnvironment.WEBSOCKET_URL = this.websocket.url;
      // Closing a subscriber's connections calls the management API.
      appHandlerEnvironment.WEBSOCKET_MANAGEMENT_ENDPOINT =
        this.websocket.managementEndpoint;
      appHandlerLinks.push(this.websocket);
    }

    this.api.route('ANY /core/{proxy+}', {
      name: appHandlerName,
      handler: `${dotMonorisePath}/handle.appHandler`,
      link: appHandlerLinks,
      environment: appHandlerEnvironment,
      logging,
    });

    /**
     * CloudWatch Dashboard
     */
    if (args?.cloudwatchDashboard?.enabled) {
      new aws.cloudwatch.Dashboard(`${id}-monorise-dashboard`, {
        dashboardName: `${namePrefix}-monorise`,
        dashboardBody: $resolve([
          aws.getRegionOutput().name,
          this.table.table.name,
          mutualProcessor.dlq.nodes.queue.name,
          tagProcessor.dlq.nodes.queue.name,
          treeProcessor.dlq.nodes.queue.name,
          this.table.dlq.nodes.queue.name,
        ]).apply(
          ([region, tableName, mutualDlq, tagDlq, treeDlq, replicatorDlq]) => {
            const dynamoDbUrl = `https://${region}.console.aws.amazon.com/dynamodbv2/home?region=${region}#table?name=${tableName}&tab=monitoring`;

            return JSON.stringify({
              widgets: [
                {
                  type: 'text',
                  x: 0,
                  y: 0,
                  width: 24,
                  height: 2,
                  properties: {
                    markdown: `### Related Resources\n[View DynamoDB Table Metrics](${dynamoDbUrl})`,
                  },
                },
                ...createFunctionWidgets(
                  'API Handler',
                  appHandlerName,
                  2,
                  region,
                ),
                ...createFunctionWidgets(
                  'Replicator',
                  this.table.replicatorFunctionName,
                  9,
                  region,
                  replicatorDlq,
                ),
                ...createFunctionWidgets(
                  'Mutual Processor',
                  mutualProcessorName,
                  16,
                  region,
                  mutualDlq,
                ),
                ...createFunctionWidgets(
                  'Tag Processor',
                  tagProcessorName,
                  23,
                  region,
                  tagDlq,
                ),
                ...createFunctionWidgets(
                  'Tree Processor',
                  treeProcessorName,
                  30,
                  region,
                  treeDlq,
                ),
              ],
            });
          },
        ),
      });
    }
  }
}
