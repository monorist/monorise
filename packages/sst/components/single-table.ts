import path from 'node:path';
import {
  ENTITY_REPLICATION_INDEX,
  MUTUAL_REPLICATION_INDEX,
} from '../constants/table';

type SingleTableArgs = {
  runtime?: sst.aws.FunctionArgs['runtime'];
  logging?: sst.aws.FunctionArgs['logging'];
  configRoot?: string;
  pointInTimeRecoveryEnabled?: boolean;
  /**
   * Name of an existing DynamoDB table to use instead of creating a new one.
   * The table must already have DynamoDB Streams enabled with NEW_AND_OLD_IMAGES,
   * the GSIs (R1, R2) expected by monorise, and TTL enabled on the `expiresAt`
   * attribute (monorise always uses `expiresAt` as the TTL attribute name). When
   * analytics is enabled it must also have point-in-time recovery enabled; AWS does
   * not expose that setting through DescribeTable, so SST cannot validate it here.
   */
  fromTableName?: $util.Input<string>;
};

export class SingleTable {
  public readonly id: string;
  public readonly table: sst.aws.Dynamo;
  public readonly dlq: sst.aws.Queue;
  public readonly replicatorFunctionName: string;

  constructor(id: string, args?: SingleTableArgs) {
    this.id = id;
    const namePrefix = `${$app.name}-${$app.stage}-${id}`;
    this.replicatorFunctionName = `${namePrefix}-replicator`;
    this.dlq = new sst.aws.Queue(`${id}-core-replicator-dlq`, {
      transform: { queue: { name: `${namePrefix}-replicator-dlq` } },
    });
    this.table = args?.fromTableName
      ? sst.aws.Dynamo.get(`${id}-core-table`, args.fromTableName)
      : new sst.aws.Dynamo(`${id}-core-table`, {
          fields: {
            PK: 'string',
            SK: 'string',
            R1PK: 'string',
            R1SK: 'string',
            R2PK: 'string',
            R2SK: 'string',
          },
          primaryIndex: { hashKey: 'PK', rangeKey: 'SK' },
          globalIndexes: {
            [ENTITY_REPLICATION_INDEX]: {
              hashKey: 'R1PK',
              rangeKey: 'R1SK',
              projection: [
                'PK',
                'SK',
                'R2PK',
                'R2SK',
                'updatedAt',
                'mutualUpdatedAt',
              ],
            },
            [MUTUAL_REPLICATION_INDEX]: {
              hashKey: 'R2PK',
              rangeKey: 'R2SK',
              projection: [
                'PK',
                'SK',
                'R2PK',
                'R2SK',
                'updatedAt',
                'mutualUpdatedAt',
              ],
            },
          },
          stream: 'new-and-old-images',
          // Always 'expiresAt', never configurable: monorise's own internals
          // (mutual/tag locks, entity-level TTL, analytics executions) all write
          // that attribute name. A previous release removed the `ttl`/`tableTtl`
          // args for exactly this reason -- see www/docs/sst.md.
          ttl: 'expiresAt',
          transform: {
            table: (tableArgs, opts) => {
              // New stages get a readable name. ignoreChanges keeps an
              // existing stage's table, as SST does for the names it
              // generates: AWS can't rename a table, so a new name would
              // replace it, deleting the old table and its data unless the
              // stage retains removed resources.
              tableArgs.name = `${namePrefix}-table`;
              opts.ignoreChanges = [...(opts.ignoreChanges ?? []), 'name'];
              if (args?.pointInTimeRecoveryEnabled) {
                tableArgs.pointInTimeRecovery = { enabled: true };
              }
            },
          },
        });

    const environment = {
      CORE_TABLE: this.table.name,
    };

    this.table.subscribe(
      `${id}-core-replicator`,
      {
        name: this.replicatorFunctionName,
        handler: path.join(
          args?.configRoot ?? '',
          '.monorise/handlers/replication.handler',
        ),
        timeout: '60 seconds',
        memory: '512 MB',
        runtime: args?.runtime,
        logging: args?.logging,
        environment,
        link: [this.table, this.dlq],
      },
      {
        // The handler acts only on entities' and mutuals' canonical rows.
        // Without the filter, every other write invokes it too, its own
        // writes to replicas included.
        filters: [
          { dynamodb: { Keys: { SK: { S: [{ prefix: '#METADATA#' }] } } } },
        ],
        transform: {
          eventSourceMapping: {
            startingPosition: 'LATEST',
            // Lambda reads the handler's batchItemFailures only with this;
            // without it, a failed record counts as processed.
            functionResponseTypes: ['ReportBatchItemFailures'],
            bisectBatchOnFunctionError: true,
            // Rides out brief throttling. A record that keeps failing holds
            // up its shard until these run out, then goes to the DLQ.
            maximumRetryAttempts: 10,
            destinationConfig: {
              onFailure: {
                destinationArn: this.dlq.arn,
              },
            },
          },
        },
      },
    );
  }
}
