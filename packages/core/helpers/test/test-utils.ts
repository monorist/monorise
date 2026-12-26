import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDB,
  type Projection,
  waitUntilTableExists,
  waitUntilTableNotExists,
} from '@aws-sdk/client-dynamodb';
import {
  DescribeStreamCommand,
  DynamoDBStreamsClient,
  GetRecordsCommand,
  GetShardIteratorCommand,
} from '@aws-sdk/client-dynamodb-streams';
import { ulid } from 'ulid';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import {
  EARLIER_INDEX_NAMES,
  ENTITY_REPLICATION_INDEX,
  MUTUAL_REPLICATION_INDEX,
} from '../../constants/table';
import { EntityRepository } from '../../data/Entity';
import type { SearchRepository } from '../../data/Search';
import { handler as replicationHandlerFunction } from '../../processors/replication-processor';
import type { DependencyContainer } from '../../services/DependencyContainer';

// --- Common Enums and Types ---
export enum MockEntityType {
  USER = 'user',
  PRODUCT = 'product',
  ADMIN = 'admin',
  COURSE = 'course',
  WALLET = 'wallet',
  SESSION = 'session',
  LICENSE = 'license',
}

// --- Configuration ---
export const getTableName = () => `monorise-core-test-${ulid()}`; // Unique table name for test isolation
export const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566';

// --- DynamoDB Client Creation ---
export const createDynamoDbClient = () =>
  new DynamoDB({
    endpoint: LOCALSTACK_ENDPOINT,
    region: 'us-east-1', // LocalStack default region
    credentials: {
      accessKeyId: 'test', // LocalStack default credentials
      secretAccessKey: 'test',
    },
  });

export const createStreamClient = () =>
  new DynamoDBStreamsClient({
    endpoint: LOCALSTACK_ENDPOINT,
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });

// --- Entity Config Factory ---
export const createMockEntityConfig = () => ({
  [MockEntityType.USER]: createEntityConfig({
    name: MockEntityType.USER,
    displayName: 'User',
    baseSchema: z
      .object({
        name: z.string(),
        email: z.string().email(),
        role: z.string(),
        username: z.string(),
        age: z.number(),
        newField: z.string(),
        city: z.string(),
      })
      .partial(),
    createSchema: z.object({
      name: z.string(),
      username: z.string(),
    }),
    uniqueFields: ['username'],
    searchableFields: ['name', 'email'],
    authMethod: { email: { tokenExpiresIn: 3600000 } },
    // Opted in so the legacy $where test suite can still exercise its mechanics.
    allowLegacyWhere: true,
  }),
  [MockEntityType.PRODUCT]: createEntityConfig({
    name: MockEntityType.PRODUCT,
    displayName: 'Product',
    baseSchema: z.object({
      name: z.string(),
      description: z.string(),
      price: z.number(),
    }),
    searchableFields: ['name', 'description'],
  }),
  [MockEntityType.ADMIN]: createEntityConfig({
    name: MockEntityType.ADMIN,
    displayName: 'Admin',
    baseSchema: z.object({}), // Empty schema for placeholder
  }),
  [MockEntityType.COURSE]: createEntityConfig({
    name: MockEntityType.COURSE,
    displayName: 'Course',
    baseSchema: z.object({}), // Empty schema for placeholder
  }),
  [MockEntityType.WALLET]: createEntityConfig({
    name: MockEntityType.WALLET,
    displayName: 'Wallet',
    baseSchema: z
      .object({
        balance: z.number(),
        credits: z.number(),
        minBalance: z.number(),
        creditLimit: z.number(),
        score: z.number(),
        status: z.string(),
        version: z.number(),
      })
      .partial(),
    adjustmentConditions: {
      withdraw: (data, adjustments) => ({
        balance: {
          $gte: (data.minBalance ?? 0) + Math.abs(adjustments.balance ?? 0),
        },
      }),
      deposit: (data, adjustments) => ({
        balance: { $lte: 10000 - (adjustments.balance ?? 0) },
      }),
      // Takes args: spends credits only up to the limit, and only while the
      // wallet is still at the version the client saw (has none, when
      // `version` is absent).
      spend: {
        args: z.object({ version: z.number().int().min(0).optional() }),
        where: (data, adjustments, { version }) => ({
          credits: {
            $lte: (data.creditLimit ?? 0) - (adjustments.credits ?? 0),
          },
          version:
            version === undefined ? { $exists: false } : { $eq: version },
        }),
      },
    },
    updateConditions: {
      publish: { status: { $eq: 'draft' } },
      archive: (_data) => ({ status: { $ne: 'archived' } }),
      // Takes args, and branches on the saved data: a missing score fails
      // `<=`, so it needs the score still to be absent.
      scoreWithin: {
        args: z.object({ max: z.number().int().min(0) }),
        where: (data, { max }) =>
          data.score === undefined
            ? { score: { $exists: false } }
            : { score: { $lte: max } },
      },
    },
    // Opted in so the legacy $where test suite can still exercise its mechanics.
    allowLegacyWhere: true,
  }),
  [MockEntityType.SESSION]: createEntityConfig({
    name: MockEntityType.SESSION,
    displayName: 'Session',
    baseSchema: z
      .object({
        token: z.string(),
        expiresInSeconds: z.number(),
      })
      .partial(),
    ttl: {
      // data-driven: no `expiresInSeconds` field means no TTL for that record
      processor: (entity) => {
        const expiresInSeconds = entity.data.expiresInSeconds;
        if (typeof expiresInSeconds !== 'number') return undefined;
        return Math.floor(Date.now() / 1000) + expiresInSeconds;
      },
    },
  }),
  // combines uniqueFields + ttl to cover their interaction (see Entity.test.ts)
  [MockEntityType.LICENSE]: createEntityConfig({
    name: MockEntityType.LICENSE,
    displayName: 'License',
    baseSchema: z
      .object({
        licenseKey: z.string(),
        expiresInSeconds: z.number(),
      })
      .partial(),
    uniqueFields: ['licenseKey'],
    ttl: {
      processor: (entity) => {
        const expiresInSeconds = entity.data.expiresInSeconds;
        if (typeof expiresInSeconds !== 'number') return undefined;
        return Math.floor(Date.now() / 1000) + expiresInSeconds;
      },
    },
  }),
});

// --- Table Creation and Deletion ---
export const createTestTable = async (
  tableName: string,
  dynamodbClient: DynamoDB,
  opts: {
    enableStream?: boolean;
    // `earlier`: as before the indexes held only keys. `none`: as while a
    // deploy is replacing them.
    indexes?: 'keys-only' | 'earlier' | 'none';
  } = {},
) => {
  const { indexes = 'keys-only' } = opts;
  const indexName = (name: string) =>
    indexes === 'earlier' ? EARLIER_INDEX_NAMES[name] : name;
  const Projection: Projection =
    indexes === 'earlier'
      ? {
          ProjectionType: 'INCLUDE',
          NonKeyAttributes: ['updatedAt', 'mutualUpdatedAt'],
        }
      : { ProjectionType: 'KEYS_ONLY' };
  const command = new CreateTableCommand({
    TableName: tableName,
    KeySchema: [
      { AttributeName: 'PK', KeyType: 'HASH' },
      { AttributeName: 'SK', KeyType: 'RANGE' },
    ],
    AttributeDefinitions: [
      { AttributeName: 'PK', AttributeType: 'S' },
      { AttributeName: 'SK', AttributeType: 'S' },
      ...(indexes === 'none'
        ? []
        : ['R1PK', 'R1SK', 'R2PK', 'R2SK'].map((AttributeName) => ({
            AttributeName,
            AttributeType: 'S' as const,
          }))),
    ],
    BillingMode: 'PAY_PER_REQUEST',
    GlobalSecondaryIndexes:
      indexes === 'none'
        ? undefined
        : [
            {
              IndexName: indexName(ENTITY_REPLICATION_INDEX),
              KeySchema: [
                { AttributeName: 'R1PK', KeyType: 'HASH' },
                { AttributeName: 'R1SK', KeyType: 'RANGE' },
              ],
              Projection,
            },
            {
              IndexName: indexName(MUTUAL_REPLICATION_INDEX),
              KeySchema: [
                { AttributeName: 'R2PK', KeyType: 'HASH' },
                { AttributeName: 'R2SK', KeyType: 'RANGE' },
              ],
              Projection,
            },
          ],
    ...(opts.enableStream && {
      StreamSpecification: {
        StreamEnabled: true,
        StreamViewType: 'NEW_AND_OLD_IMAGES',
      },
    }),
  });

  await dynamodbClient.send(command);
  await waitUntilTableExists(
    { client: dynamodbClient, maxWaitTime: 30 },
    { TableName: tableName },
  );
};

export const deleteTestTable = async (
  tableName: string,
  dynamodbClient: DynamoDB,
) => {
  const command = new DeleteTableCommand({ TableName: tableName });
  try {
    await dynamodbClient.send(command);
    await waitUntilTableNotExists(
      { client: dynamodbClient, maxWaitTime: 30 },
      { TableName: tableName },
    );
  } catch (error) {
    console.error(`Error deleting table ${tableName}:`, error);
    if ((error as Error).name !== 'ResourceNotFoundException') {
      throw error;
    }
  }
};

// --- Stream Handling ---
export const waitForStreamReady = async (
  tableName: string,
  dynamodbClient: DynamoDB,
  streamClient: DynamoDBStreamsClient,
  timeoutMs = 10000,
) => {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const { Table } = await dynamodbClient.describeTable({
      TableName: tableName,
    });

    if (!Table?.LatestStreamArn || !Table?.LatestStreamLabel) {
      continue;
    }

    const streamArn = Table.LatestStreamArn;

    const { StreamDescription } = await streamClient.send(
      new DescribeStreamCommand({ StreamArn: streamArn }),
    );

    if (StreamDescription?.StreamStatus === 'ENABLED') {
      return streamArn;
    }

    await new Promise((resolve) => setTimeout(resolve, 500)); // wait 0.5s before retry
  }

  throw new Error(
    `Stream for table ${tableName} did not become ready within ${timeoutMs}ms`,
  );
};

export class StreamHandler {
  private shardIterator?: string;
  private readonly streamClient: DynamoDBStreamsClient;
  private readonly dynamodbClient: DynamoDB;
  private streamArn?: string;
  private tableName: string;

  constructor(
    tableName: string,
    dynamodbClient: DynamoDB,
    streamClient: DynamoDBStreamsClient,
  ) {
    this.tableName = tableName;
    this.dynamodbClient = dynamodbClient;
    this.streamClient = streamClient;
  }

  async initialize() {
    const { Table } = await this.dynamodbClient.describeTable({
      TableName: this.tableName,
    });
    this.streamArn = Table?.LatestStreamArn;

    const { StreamDescription } = await this.streamClient.send(
      new DescribeStreamCommand({ StreamArn: this.streamArn }),
    );

    const shardId = StreamDescription?.Shards?.[0]?.ShardId;

    const { ShardIterator } = await this.streamClient.send(
      new GetShardIteratorCommand({
        StreamArn: this.streamArn,
        ShardId: shardId,
        ShardIteratorType: 'LATEST',
      }),
    );

    this.shardIterator = ShardIterator;
  }

  async getNextRecords() {
    if (!this.shardIterator) throw new Error('Stream not initialized yet.');

    const { Records, NextShardIterator } = await this.streamClient.send(
      new GetRecordsCommand({ ShardIterator: this.shardIterator }),
    );

    this.shardIterator = NextShardIterator; // 👉 move forward
    return Records;
  }
}

export const createReplicationHandler = (
  TABLE_NAME: string,
  dynamodbClient: DynamoDB,
  // Without one, no entity type is search-indexed.
  searchRepository: Pick<
    SearchRepository,
    'searchConfig' | 'writeRows' | 'rowKeys'
  > = {
    searchConfig: () => undefined,
    writeRows: async () => {},
    rowKeys: () => ({ PK: { S: '' }, SK: { S: '' } }),
  },
) =>
  replicationHandlerFunction({
    dynamodbClient,
    coreTable: TABLE_NAME,
    searchRepository,
    entityRepository: new EntityRepository(
      createMockEntityConfig() as never,
      TABLE_NAME,
      dynamodbClient,
      [],
    ),
  } as unknown as DependencyContainer);

export const replicateData = async (
  streamHandler: StreamHandler,
  replicationHandler: ReturnType<typeof createReplicationHandler>,
) => {
  const records = await streamHandler.getNextRecords();
  await replicationHandler({ Records: records || [] });
};
