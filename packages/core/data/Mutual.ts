import {
  type AttributeValue,
  BatchStatementErrorCodeEnum,
  type DynamoDB,
  type QueryCommandInput,
  type TransactWriteItem,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import type { Entity, EntitySchemaMap } from '@monorise/base';
import { ulid } from 'ulid';
import type { DbUtils } from '../data/DbUtils';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { debugLog } from '../helpers/debug';
import type { EntityConfigs } from '../helpers/entity-config';
import { fromLastKeyQuery } from '../helpers/fromLastKeyQuery';
import { sleep } from '../helpers/sleep';
import { withLinkDefaults } from '../helpers/stored-defaults';
import { toLastKeyResponse } from '../helpers/toLastKeyResponse';
import {
  PROJECTION_EXPRESSION,
  type ProjectionExpressionValues,
} from './ProjectionExpression';
import { Repository } from './abstract/Repository.base';

export class Mutual<
  B extends Entity,
  T extends Entity,
  M extends Record<string, unknown>,
> {
  /**
   * The createdAt of each entity when the link was made. A row's `by` entity
   * is the one it's stored under, so a link stored under an entity whose
   * createdAt differs is one of an entity deleted from under that id. Links
   * made before these were kept have neither.
   */
  public byEntityCreatedAt?: string;
  public entityCreatedAt?: string;

  constructor(
    public byEntityType: B,
    public byEntityId: string,
    public byData: Partial<EntitySchemaMap[B]> | Record<string, any>,
    public entityType: T,
    public entityId: string,
    public data: Partial<EntitySchemaMap[T]> | Record<string, any>,
    public mutualData: M,
    public mutualId?: string,
    private _createdAt?: Date,
    private _updatedAt?: Date,
    private _mutualUpdatedAt?: Date,
    private _expiresAt?: Date,
    // The version of each copy: the copied entity's `updatedAt` when its
    // data was read. A link's own `updatedAt` can be later, the time it was
    // made, so it doesn't say which version its copy is. A row holds one
    // side's copy, so it stores one of them, as `dataUpdatedAt`.
    public dataUpdatedAt?: string,
    public byDataUpdatedAt?: string,
  ) {}

  static fromItem<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(item?: Record<string, AttributeValue>): Mutual<B, T, M> {
    if (!item)
      throw new StandardError(
        StandardErrorCode.MUTUAL_IS_UNDEFINED,
        'Mutual item empty',
      );

    const parsedItem = unmarshall(item);

    const mutual = new Mutual<B, T, M>(
      parsedItem.byEntityType,
      parsedItem.byEntityId,
      parsedItem.byData,
      parsedItem.entityType,
      parsedItem.entityId,
      parsedItem.data,
      parsedItem.mutualData,
      parsedItem.mutualId,
      parsedItem.createdAt ? new Date(parsedItem.createdAt) : undefined,
      parsedItem.updatedAt ? new Date(parsedItem.updatedAt) : undefined,
      parsedItem.mutualUpdatedAt
        ? new Date(parsedItem.mutualUpdatedAt)
        : undefined,
      // expiresAt is stored as epoch seconds (DynamoDB TTL requires type N)
      parsedItem.expiresAt ? new Date(parsedItem.expiresAt * 1000) : undefined,
      parsedItem.dataUpdatedAt,
    );
    mutual.byEntityCreatedAt = parsedItem.byEntityCreatedAt;
    mutual.entityCreatedAt = parsedItem.entityCreatedAt;
    return mutual;
  }

  public mainKeys(): Record<string, AttributeValue> {
    return {
      PK: { S: this.mainPk },
      SK: { S: this.mainSk },
    };
  }

  public subKeys(): Record<string, AttributeValue> {
    return {
      PK: { S: this.byFullEntityId },
      SK: { S: this.fullEntityId },
    };
  }

  get byFullEntityId(): string {
    return `${this.byEntityType}#${this.byEntityId}`;
  }

  get fullEntityId(): string {
    return `${this.entityType}#${this.entityId}`;
  }

  get listEntitySK(): string {
    return this.entityType as unknown as string;
  }

  get mainPk(): string {
    return `MUTUAL#${this.mutualId}`;
  }

  get mainSk(): string {
    return '#METADATA#';
  }

  get createdAt(): string | undefined {
    return this._createdAt?.toISOString();
  }

  get updatedAt(): string | undefined {
    return this._updatedAt?.toISOString();
  }

  get mutualUpdatedAt(): string | undefined {
    return this._mutualUpdatedAt?.toISOString();
  }

  get expiresAt(): number | undefined {
    return this._expiresAt
      ? Math.floor(this._expiresAt.getTime() / 1000)
      : undefined;
  }

  toItem(): Record<string, AttributeValue> {
    return {
      ...marshall(
        {
          ...this.toJSON(),
          byEntityCreatedAt: this.byEntityCreatedAt,
          entityCreatedAt: this.entityCreatedAt,
        },
        { removeUndefinedValues: true },
      ),
      ...this.mainKeys(),
    };
  }

  toReversedItem(): Record<string, AttributeValue> {
    const item = this.toJSON();

    const reversedMutual: Record<string, unknown> = {
      ...item,
      byEntityType: item.entityType,
      byEntityId: item.entityId,
      entityType: item.byEntityType,
      entityId: item.byEntityId,
      data: this.byData,
      dataUpdatedAt: this.byDataUpdatedAt,
      byEntityCreatedAt: this.entityCreatedAt,
      entityCreatedAt: this.byEntityCreatedAt,
    };

    return {
      ...marshall(reversedMutual, { removeUndefinedValues: true }),
      ...this.mainKeys(),
    };
  }

  toJSON(): Record<string, unknown> {
    return {
      byEntityType: this.byEntityType,
      byEntityId: this.byEntityId,
      entityType: this.entityType,
      entityId: this.entityId,
      mutualId: this.mutualId,
      data: this.data,
      mutualData: this.mutualData,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      mutualUpdatedAt: this.mutualUpdatedAt,
      dataUpdatedAt: this.dataUpdatedAt,
      expiresAt: this.expiresAt,
    };
  }
}

// How long a released lock keeps its version. A link an event keeps unchanged
// isn't written, so the version is all that stops an older event from
// deleting it. That can come back from a dead-letter queue, where SQS holds a
// message for up to 14 days.
const RELEASED_LOCK_SECONDS = 14 * 24 * 60 * 60;

export class MutualRepository extends Repository {
  constructor(
    private readonly TABLE_NAME: string,
    private readonly dynamodbClient: DynamoDB,
    private readonly ddbUtils: DbUtils,
    private readonly EntityConfig?: EntityConfigs,
  ) {
    super();
  }

  async listEntitiesByEntity<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    byEntityType: B,
    byEntityId: string,
    entityType: T,
    opts: {
      lastKey?: string;
      ProjectionExpression?: ProjectionExpressionValues | (string & {});
      // Names used in ProjectionExpression, for one DynamoDB reserves, such as
      // `data`: '#data.title' with { '#data': 'data' }.
      ExpressionAttributeNames?: Record<string, string>;
      limit?: number; // if this is not set, retrieve all items
      // Read the latest committed copies, at twice the read capacity: for a
      // read that writes per-link values back, or follows a write.
      consistentRead?: boolean;
      // The mutual data as stored, without the defaults of fields it lacks.
      raw?: boolean;
    } = {},
  ): Promise<{
    items: Mutual<B, T, M>[];
    lastKey?: string;
  }> {
    const mutual = new Mutual(
      byEntityType,
      byEntityId,
      {},
      entityType,
      'list_by_only',
      {},
      {},
    );

    const listAssociationsQuery: QueryCommandInput = {
      TableName: this.TABLE_NAME,
      KeyConditionExpression: '#PK = :PK and begins_with(#SK, :SK)',
      FilterExpression:
        'attribute_not_exists(#expiresAt) or attribute_type(#expiresAt, :nullType)',
      ExpressionAttributeNames: {
        ...opts.ExpressionAttributeNames,
        '#PK': 'PK',
        '#SK': 'SK',
        '#expiresAt': 'expiresAt',
      },
      ExpressionAttributeValues: {
        ':PK': {
          S: mutual.byFullEntityId,
        },
        ':SK': {
          S: `${mutual.listEntitySK}#`,
        },
        ':nullType': { S: 'NULL' },
      },
      ProjectionExpression: opts.ProjectionExpression,
      ScanIndexForward: false,
      ...(opts.consistentRead && { ConsistentRead: true }),
    };
    let lastKey = opts.lastKey;
    let items: Mutual<B, T, M>[] = [];
    let remainingCount = opts.limit ?? 0;
    do {
      const resp = await this.dynamodbClient.query({
        ...listAssociationsQuery,
        ...(remainingCount && { Limit: remainingCount }),
        ...(lastKey && {
          ExclusiveStartKey: fromLastKeyQuery(lastKey),
        }),
      });

      items = items.concat(
        resp.Items?.map((item) => {
          const mutual = Mutual.fromItem<B, T, M>(item);
          return opts.raw
            ? mutual
            : withLinkDefaults(this.EntityConfig, mutual);
        }) || [],
      );

      lastKey = toLastKeyResponse(resp.LastEvaluatedKey);
      if (opts.limit) {
        remainingCount = remainingCount - (resp.Items?.length ?? 0);
      }
    } while (
      // limit is given, haven't reach limit, and there are still items to retrieve
      (opts.limit && remainingCount && lastKey) ||
      // no limit is given and there are still items to retrieve
      (!opts.limit && lastKey)
    );

    return {
      items,
      lastKey,
    };
  }

  async getMutual<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    byEntityType: B,
    byEntityId: string,
    entityType: T,
    entityId: string,
    opts?: {
      // isFromMetadata to prevent race condition by querying #METADATA#
      isFromMetadata?: boolean;
      raw?: boolean;
      ProjectionExpression?: string;
      // Read the latest committed copy, e.g. right after a write.
      consistentRead?: boolean;
    },
  ): Promise<Mutual<B, T, M>> {
    debugLog('[MONORISE_DEBUG] getMutual start:', {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      opts,
    });
    const mutual = new Mutual(
      byEntityType,
      byEntityId,
      {},
      entityType,
      entityId,
      {},
      {},
    );

    debugLog('[MONORISE_DEBUG] getMutual querying:', {
      byFullEntityId: mutual.byFullEntityId,
      fullEntityId: mutual.fullEntityId,
      tableName: this.TABLE_NAME,
    });
    const resp = await this.dynamodbClient.query({
      TableName: this.TABLE_NAME,
      KeyConditionExpression: '#PK = :PK and begins_with(#SK, :SK)',
      FilterExpression:
        'attribute_not_exists(#expiresAt) or attribute_type(#expiresAt, :nullType)',
      ExpressionAttributeNames: {
        '#PK': 'PK',
        '#SK': 'SK',
        '#expiresAt': 'expiresAt',
      },
      ExpressionAttributeValues: {
        ':PK': { S: mutual.byFullEntityId },
        ':SK': { S: mutual.fullEntityId },
        ':nullType': { S: 'NULL' },
      },
      Limit: 1,
      ...(opts?.consistentRead && { ConsistentRead: true }),
    });
    debugLog('[MONORISE_DEBUG] getMutual query result:', {
      hasItems: !!resp.Items?.length,
      itemCount: resp.Items?.length ?? 0,
      hasLastEvaluatedKey: !!resp.LastEvaluatedKey,
    });

    let mutualMetadata: Mutual<B, T, M> | null = null;
    if (opts?.isFromMetadata) {
      const tempMutual = Mutual.fromItem<B, T, M>(resp.Items?.[0]);
      const respMetadataMutual = await this.dynamodbClient.getItem({
        TableName: this.TABLE_NAME,
        Key: tempMutual.mainKeys(),
        ProjectionExpression: opts?.ProjectionExpression,
        ...(opts?.consistentRead && { ConsistentRead: true }),
      });

      mutualMetadata = Mutual.fromItem(respMetadataMutual.Item);
    }

    debugLog('[MONORISE_DEBUG] getMutual fromItem:', {
      hasMutualMetadata: !!mutualMetadata,
      hasFirstItem: !!resp.Items?.[0],
    });
    const result = mutualMetadata || Mutual.fromItem<B, T, M>(resp.Items?.[0]);
    debugLog('[MONORISE_DEBUG] getMutual complete:', {
      mutualId: result.mutualId,
      byEntityType: result.byEntityType,
      entityType: result.entityType,
    });
    return opts?.raw ? result : withLinkDefaults(this.EntityConfig, result);
  }

  async checkMutualExist<B extends Entity, T extends Entity>(
    byEntityType: B,
    byEntityId: string,
    entityType: T,
    entityId: string,
  ): Promise<void> {
    debugLog('[MONORISE_DEBUG] checkMutualExist:', {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
    });
    const mutual = new Mutual(
      byEntityType,
      byEntityId,
      {},
      entityType,
      entityId,
      {},
      {},
    );
    const resp = await this.dynamodbClient.getItem({
      TableName: this.TABLE_NAME,
      Key: mutual.subKeys(),
      ProjectionExpression: 'PK, SK, expiresAt',
    });
    debugLog('[MONORISE_DEBUG] checkMutualExist result:', {
      hasItem: !!resp.Item,
      hasExpiresAt: !!resp.Item?.expiresAt,
    });

    if (resp.Item && !resp.Item?.expiresAt) {
      throw new StandardError(
        StandardErrorCode.MUTUAL_EXISTS,
        'Entities are already linked',
      );
    }

    return;
  }

  /**
   * The rows of a new relationship: its own, and one under each entity.
   *
   * The two entity rows carry R2PK, which says which relationship they belong
   * to, but not R2SK. An item without both keys stays out of
   * MUTUAL_REPLICATION_INDEX, so writing these rows doesn't write that index
   * too. The replication processor finds them by key (`mutualLinkKeys`).
   */
  createMutualTransactItems<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    mutual: Mutual<B, T, M>,
    opts?: {
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
      // The relationship whose two rows these replace. Its own item goes in
      // the same transaction: no row points to it once they're rewritten.
      replacesMutualId?: string;
    },
  ): TransactWriteItem[] {
    debugLog('[MONORISE_DEBUG] createMutualTransactItems:', {
      mutualId: mutual.mutualId,
      byEntityType: mutual.byEntityType,
      byEntityId: mutual.byEntityId,
      entityType: mutual.entityType,
      entityId: mutual.entityId,
      hasOpts: !!opts,
    });
    const TransactItems: TransactWriteItem[] = [
      {
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression:
            opts?.ConditionExpression ||
            'attribute_not_exists(PK) OR attribute_exists(expiresAt)',
          ExpressionAttributeNames: opts?.ExpressionAttributeNames,
          ExpressionAttributeValues: opts?.ExpressionAttributeValues,
          Item: mutual.toItem(),
        },
      },
      {
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression:
            opts?.ConditionExpression ||
            'attribute_not_exists(PK) OR attribute_exists(expiresAt)',
          ExpressionAttributeNames: opts?.ExpressionAttributeNames,
          ExpressionAttributeValues: opts?.ExpressionAttributeValues,
          Item: {
            ...mutual.toItem(),
            PK: { S: mutual.byFullEntityId },
            SK: { S: mutual.fullEntityId },
            R1PK: { S: mutual.fullEntityId },
            R1SK: { S: mutual.byFullEntityId },
            R2PK: { S: mutual.mainPk },
          },
        },
      },
      {
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression:
            opts?.ConditionExpression ||
            'attribute_not_exists(PK) OR attribute_exists(expiresAt)',
          ExpressionAttributeNames: opts?.ExpressionAttributeNames,
          ExpressionAttributeValues: opts?.ExpressionAttributeValues,
          Item: {
            ...mutual.toReversedItem(),
            PK: { S: mutual.fullEntityId },
            SK: { S: mutual.byFullEntityId },
            R1PK: { S: mutual.byFullEntityId },
            R1SK: { S: mutual.fullEntityId },
            R2PK: { S: mutual.mainPk },
          },
        },
      },
      ...(opts?.replacesMutualId
        ? [
            {
              Delete: {
                TableName: this.TABLE_NAME,
                Key: {
                  PK: { S: `MUTUAL#${opts.replacesMutualId}` },
                  SK: { S: '#METADATA#' },
                },
              },
            },
          ]
        : []),
    ];

    return TransactItems;
  }

  async createMutual<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    byEntityType: B,
    byEntityId: string,
    byData: EntitySchemaMap[B] | Record<string, any>,
    entityType: T,
    entityId: string,
    data: EntitySchemaMap[T] | Record<string, any>,
    mutualData: M = {} as M,
    opts?: {
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
      createAndUpdateDatetime?: Date;
      // The `updatedAt` of the entities `data` and `byData` were read from.
      dataUpdatedAt?: string;
      byDataUpdatedAt?: string;
      // The two entities' createdAt, kept on the link's rows.
      byEntityCreatedAt?: string;
      entityCreatedAt?: string;
      replacesMutualId?: string;
    },
  ): Promise<Mutual<B, T, M>> {
    const errorContext: Record<string, unknown> = {};
    const currentDatetime = opts?.createAndUpdateDatetime || new Date();
    const mutual = new Mutual<B, T, M>(
      byEntityType,
      byEntityId,
      byData,
      entityType,
      entityId,
      data,
      mutualData,
      ulid(),
      currentDatetime,
      currentDatetime,
      currentDatetime,
      undefined,
      opts?.dataUpdatedAt,
      opts?.byDataUpdatedAt,
    );
    mutual.byEntityCreatedAt = opts?.byEntityCreatedAt;
    mutual.entityCreatedAt = opts?.entityCreatedAt;
    const TransactItems = this.createMutualTransactItems(mutual, {
      ConditionExpression: opts?.ConditionExpression,
      ExpressionAttributeNames: opts?.ExpressionAttributeNames,
      ExpressionAttributeValues: opts?.ExpressionAttributeValues,
      replacesMutualId: opts?.replacesMutualId,
    });
    errorContext.TransactItems = TransactItems;

    await this.dynamodbClient.transactWriteItems({ TransactItems });

    return mutual;
  }

  /**
   * Rewrites a new link's copy of one of its entities. Only while the copy is
   * as the link was created, or older than the entity: one the replicator has
   * refreshed since is left alone, as is one that has the data already, or a
   * deleted link. The copy's `updatedAt` never goes back, so
   * readers that keep the newer copy take this one. Its `dataUpdatedAt`
   * becomes the entity's `updatedAt`, or goes when the entity has none.
   */
  async refreshCopy<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    link: Mutual<B, T, M>,
    // Whose data: the linked entity's, or the one it's linked from.
    side: 'entity' | 'byEntity',
    entity: { data: unknown; updatedAt?: string },
  ): Promise<void> {
    const linkedAt = link.createdAt ?? '';
    const entityStamp = entity.updatedAt ?? '';
    const afterLink = new Date(Date.parse(linkedAt) + 1).toISOString();
    const [PK, SK] =
      side === 'entity'
        ? [link.byFullEntityId, link.fullEntityId]
        : [link.fullEntityId, link.byFullEntityId];

    try {
      await this.dynamodbClient.updateItem({
        TableName: this.TABLE_NAME,
        Key: { PK: { S: PK }, SK: { S: SK } },
        UpdateExpression: entity.updatedAt
          ? 'SET #data = :data, #updatedAt = :updatedAt, #dataUpdatedAt = :entityStamp'
          : 'SET #data = :data, #updatedAt = :updatedAt REMOVE #dataUpdatedAt',
        ConditionExpression:
          'attribute_exists(PK) AND attribute_not_exists(#expiresAt) AND #data <> :data AND (#updatedAt = :linkedAt OR #updatedAt < :entityStamp)',
        ExpressionAttributeNames: {
          '#data': 'data',
          '#updatedAt': 'updatedAt',
          '#dataUpdatedAt': 'dataUpdatedAt',
          '#expiresAt': 'expiresAt',
        },
        ExpressionAttributeValues: marshall(
          {
            ':data': entity.data,
            ':updatedAt': entityStamp > afterLink ? entityStamp : afterLink,
            ':linkedAt': linkedAt,
            ':entityStamp': entityStamp,
          },
          { removeUndefinedValues: true },
        ),
      });
    } catch (err) {
      if ((err as Error)?.name !== 'ConditionalCheckFailedException') throw err;
    }
  }

  /**
   * Removes a link whose entity is gone, as the replicator does when it finds
   * the link after the entity's delete. Each row goes on its own, and only
   * while it's still this link's: some may be gone, or the pair linked again.
   */
  async removeLink<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(link: Mutual<B, T, M>): Promise<void> {
    await Promise.all(
      [
        link.mainKeys(),
        { PK: { S: link.byFullEntityId }, SK: { S: link.fullEntityId } },
        { PK: { S: link.fullEntityId }, SK: { S: link.byFullEntityId } },
      ].map((Key) =>
        this.dynamodbClient
          .deleteItem({
            TableName: this.TABLE_NAME,
            Key,
            ConditionExpression: '#mutualId = :mutualId',
            ExpressionAttributeNames: { '#mutualId': 'mutualId' },
            ExpressionAttributeValues: {
              ':mutualId': { S: link.mutualId as string },
            },
          })
          .catch((err: unknown) => {
            if ((err as Error)?.name !== 'ConditionalCheckFailedException') {
              throw err;
            }
          }),
      ),
    );
  }

  /**
   * Sets the createdAt a new link keeps of each entity: `byEntity` for the
   * entity it's made by, `entity` for the other. Each goes on the row under
   * that entity as `byEntityCreatedAt`, and on the row under the other as
   * `entityCreatedAt`; the relationship's own item holds them as the row
   * under `byEntity` does. An item that is no longer this link's is left
   * alone.
   */
  async restampLink<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    link: Mutual<B, T, M>,
    createdAt: { byEntity?: string; entity?: string },
  ): Promise<void> {
    const rows = [
      {
        Key: link.mainKeys(),
        own: createdAt.byEntity,
        other: createdAt.entity,
      },
      {
        Key: { PK: { S: link.byFullEntityId }, SK: { S: link.fullEntityId } },
        own: createdAt.byEntity,
        other: createdAt.entity,
      },
      {
        Key: { PK: { S: link.fullEntityId }, SK: { S: link.byFullEntityId } },
        own: createdAt.entity,
        other: createdAt.byEntity,
      },
    ];
    await Promise.all(
      rows.map(({ Key, own, other }) => {
        const values = {
          ...(own !== undefined && { ':own': { S: own } }),
          ...(other !== undefined && { ':other': { S: other } }),
        };
        const sets = [
          own !== undefined && '#own = :own',
          other !== undefined && '#other = :other',
        ].filter(Boolean);
        return this.dynamodbClient
          .updateItem({
            TableName: this.TABLE_NAME,
            Key,
            UpdateExpression: `SET ${sets.join(', ')}`,
            ConditionExpression: '#mutualId = :mutualId',
            ExpressionAttributeNames: {
              '#mutualId': 'mutualId',
              ...(own !== undefined && { '#own': 'byEntityCreatedAt' }),
              ...(other !== undefined && { '#other': 'entityCreatedAt' }),
            },
            ExpressionAttributeValues: {
              ':mutualId': { S: link.mutualId as string },
              ...values,
            },
          })
          .catch((err: unknown) => {
            if ((err as Error)?.name !== 'ConditionalCheckFailedException') {
              throw err;
            }
          });
      }),
    );
  }

  /**
   * @description Resolves the live mutual and builds the TransactWriteItems that update its
   * `mutualData` on all three records, without writing them. `updateMutual` writes them on their
   * own; `TransactionService` folds them into a larger transaction. Throws `MUTUAL_IS_UNDEFINED`
   * when there is no live mutual for the pair.
   */
  async prepareUpdateMutual<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    byEntityType: B,
    byEntityId: string,
    entityType: T,
    entityId: string,
    toUpdate: {
      mutualData: Record<string, unknown>;
      mutualUpdatedAt?: string;
      updatedAt?: string;
    },
    opts?: {
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
      maxObjectUpdateLevel?: number;
    },
  ): Promise<{ mutual: Mutual<B, T, M>; TransactItems: TransactWriteItem[] }> {
    debugLog('[MONORISE_DEBUG] updateMutual fetching mutual...');
    const mutual = await this.getMutual<B, T, M>(
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      { ProjectionExpression: PROJECTION_EXPRESSION.NO_DATA },
    );
    debugLog('[MONORISE_DEBUG] updateMutual mutual found:', {
      mutualId: mutual.mutualId,
      mainPk: mutual.mainPk,
      byFullEntityId: mutual.byFullEntityId,
      fullEntityId: mutual.fullEntityId,
    });

    const currentDatetime = new Date().toISOString();
    const toUpdateExpressions = this.toUpdate(
      {
        mutualUpdatedAt: currentDatetime,
        ...toUpdate,
      },
      { maxLevel: opts?.maxObjectUpdateLevel },
    );
    debugLog('[MONORISE_DEBUG] updateMutual update expression:', {
      UpdateExpression: toUpdateExpressions.UpdateExpression,
      ExpressionAttributeNames: toUpdateExpressions.ExpressionAttributeNames,
      hasExpressionAttributeValues:
        !!toUpdateExpressions.ExpressionAttributeValues,
    });

    const updateExpression = {
      ConditionExpression: opts?.ConditionExpression || 'attribute_exists(PK)',
      UpdateExpression: toUpdateExpressions.UpdateExpression,
      ExpressionAttributeNames: {
        ...toUpdateExpressions.ExpressionAttributeNames,
        ...opts?.ExpressionAttributeNames,
      },
      ExpressionAttributeValues: {
        ...toUpdateExpressions.ExpressionAttributeValues,
        ...opts?.ExpressionAttributeValues,
      },
    };

    const TransactItems: TransactWriteItem[] = [
      {
        Update: {
          TableName: this.TABLE_NAME,
          Key: mutual.mainKeys(),
          ...updateExpression,
        },
      },
      {
        Update: {
          TableName: this.TABLE_NAME,
          Key: {
            PK: { S: mutual.byFullEntityId },
            SK: { S: mutual.fullEntityId },
          },
          ...updateExpression,
        },
      },
      {
        Update: {
          TableName: this.TABLE_NAME,
          Key: {
            PK: { S: mutual.fullEntityId },
            SK: { S: mutual.byFullEntityId },
          },
          ...updateExpression,
        },
      },
    ];
    debugLog('[MONORISE_DEBUG] updateMutual transact items prepared:', {
      itemCount: TransactItems.length,
      tableName: this.TABLE_NAME,
    });

    return { mutual, TransactItems };
  }

  async updateMutual<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    byEntityType: B,
    byEntityId: string,
    entityType: T,
    entityId: string,
    toUpdate: {
      mutualData: Record<string, unknown>;
      mutualUpdatedAt?: string;
      updatedAt?: string;
    },
    opts?: {
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
      returnUpdatedValue?: boolean;
      maxObjectUpdateLevel?: number;
    },
  ): Promise<Mutual<B, T, M> | undefined> {
    debugLog('[MONORISE_DEBUG] updateMutual repository start:', {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      toUpdateKeys: Object.keys(toUpdate),
      opts,
    });
    const returnUpdatedValue = opts?.returnUpdatedValue ?? false;
    const errorContext: Record<string, unknown> = {};

    try {
      const { TransactItems } = await this.prepareUpdateMutual<B, T, M>(
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        toUpdate,
        opts,
      );
      errorContext.TransactItems = TransactItems;

      debugLog('[MONORISE_DEBUG] updateMutual executing transaction...');
      await this.ddbUtils.executeTransactWrite({ TransactItems });
      debugLog('[MONORISE_DEBUG] updateMutual transaction succeeded');

      if (!returnUpdatedValue) {
        debugLog('[MONORISE_DEBUG] updateMutual returning (no value)');
        return;
      }

      debugLog('[MONORISE_DEBUG] updateMutual fetching updated mutual...');
      const updatedMutual = await this.getMutual<B, T, M>(
        byEntityType,
        byEntityId,
        entityType,
        entityId,
      );
      debugLog('[MONORISE_DEBUG] updateMutual repository complete');

      return updatedMutual;
    } catch (err) {
      debugLog('[MONORISE_DEBUG] updateMutual repository error:', {
        errorName: (err as any)?.constructor?.name,
        errorMessage: (err as any)?.message,
        errorCode: (err as any)?.code,
        isStandardError: err instanceof StandardError,
      });
      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.CONDITIONAL_CHECK_FAILED
      ) {
        throw new StandardError(
          StandardErrorCode.MUTUAL_NOT_FOUND,
          'Mutual not found',
          err,
          {
            errorContext,
          },
        );
      }

      throw err;
    }
  }

  /**
   * @description Resolves the live mutual and builds the TransactWriteItems that soft-delete it
   * (all three records get a 10-minute `expiresAt`), without writing them. `deleteMutual` writes
   * them on their own; `TransactionService` folds them into a larger transaction. Throws
   * `MUTUAL_IS_UNDEFINED` when there is no live mutual for the pair.
   */
  async prepareDeleteMutual<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    byEntityType: B,
    byEntityId: string,
    entityType: T,
    entityId: string,
    opts?: {
      // When the delete was asked for, if not now. An event older than this
      // can't create the link again; a newer one can.
      mutualUpdatedAt?: string;
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    },
  ): Promise<{ mutual: Mutual<B, T, M>; TransactItems: TransactWriteItem[] }> {
    const mutual = await this.getMutual<B, T, M>(
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      { ProjectionExpression: PROJECTION_EXPRESSION.NO_DATA },
    );

    const now = new Date().toISOString();
    const tenMinsLater = Math.floor(new Date().getTime() / 1000 + 10 * 60);
    const expressions = {
      UpdateExpression:
        'SET #expiresAt = :expiresAt, #mutualUpdatedAt = :mutualUpdatedAt, #updatedAt = :updatedAt',
      ConditionExpression:
        opts?.ConditionExpression ||
        'attribute_exists(PK) AND attribute_not_exists(#expiresAt)',
      ExpressionAttributeNames: {
        '#expiresAt': 'expiresAt',
        '#mutualUpdatedAt': 'mutualUpdatedAt',
        '#updatedAt': 'updatedAt',
        ...opts?.ExpressionAttributeNames,
      },
      ExpressionAttributeValues: {
        ':expiresAt': { N: String(tenMinsLater) },
        ':mutualUpdatedAt': { S: opts?.mutualUpdatedAt ?? now },
        ':updatedAt': { S: now },
        ...opts?.ExpressionAttributeValues,
      },
    };

    const TransactItems: TransactWriteItem[] = [
      {
        Update: {
          TableName: this.TABLE_NAME,
          Key: mutual.mainKeys(),
          ...expressions,
        },
      },
      {
        Update: {
          TableName: this.TABLE_NAME,
          Key: {
            PK: { S: mutual.byFullEntityId },
            SK: { S: mutual.fullEntityId },
          },
          ...expressions,
        },
      },
      {
        Update: {
          TableName: this.TABLE_NAME,
          Key: {
            PK: { S: mutual.fullEntityId },
            SK: { S: mutual.byFullEntityId },
          },
          ...expressions,
        },
      },
    ];

    return { mutual, TransactItems };
  }

  async deleteMutual<
    B extends Entity,
    T extends Entity,
    M extends Record<string, unknown>,
  >(
    byEntityType: B,
    byEntityId: string,
    entityType: T,
    entityId: string,
    opts?: {
      // When the delete was asked for, if not now. An event older than this
      // can't create the link again; a newer one can.
      mutualUpdatedAt?: string;
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    },
  ): Promise<Mutual<B, T, M>> {
    const errorContext: Record<string, unknown> = {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
    };

    try {
      const { mutual, TransactItems } = await this.prepareDeleteMutual<B, T, M>(
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        opts,
      );
      errorContext.TransactItems = TransactItems;

      await this.dynamodbClient.transactWriteItems({ TransactItems });

      return mutual;
    } catch (err) {
      const isConditionalCheckFailed =
        err instanceof TransactionCanceledException &&
        err.CancellationReasons?.some(
          (reason) =>
            reason.Code === BatchStatementErrorCodeEnum.ConditionalCheckFailed,
        );

      const isMutualIsUndefined =
        err instanceof StandardError &&
        err.code === StandardErrorCode.MUTUAL_IS_UNDEFINED;

      if (isConditionalCheckFailed || isMutualIsUndefined) {
        throw new StandardError(
          StandardErrorCode.MUTUAL_NOT_FOUND,
          'Mutual not found',
          err,
          {
            errorContext,
          },
        );
      }

      throw err;
    }
  }

  /**
   * Takes the lock on a by-entity's relationships of one type, for the
   * mutual-field event published at `version`, and returns an owner token to
   * pass to `deleteMutualLock` or `expireMutualLock`. The lock item stays
   * after release, keeping the last version taken, so older events are
   * skipped.
   *
   * - Free (never taken, or released) and older than `version`: taken.
   * - Expired, held or released: taken for `version` or a newer one. A holder
   *   that stopped without releasing it (a crash or a timeout) can't block
   *   later events, and its own event, retried with the same version, takes
   *   it back.
   * - Held and live, at `version` or older: retried a couple of times, then
   *   RETRYABLE_MUTUAL_LOCK_CONFLICT, so the event is retried later.
   * - Already taken for a newer version: MUTUAL_LOCK_CONFLICT, and the event
   *   is skipped as stale.
   * - Released for this version, and not yet expired: MUTUAL_LOCK_CONFLICT,
   *   and the event is skipped as a duplicate. A run that fails after taking
   *   the lock expires it instead (`expireMutualLock`), so its retry takes it.
   */
  async createMutualLock<B extends Entity, T extends Entity>({
    byEntityType,
    byEntityId,
    entityType,
    version,
    expiresInSeconds = 15 * 60,
  }: {
    byEntityType: B;
    byEntityId: string;
    entityType: T;
    version: string;
    // Must outlast the holder: once it expires, another worker can take it.
    // The default is Lambda's longest timeout. Counted from this call, so a
    // lock taken on a retry below still expires when the caller asked.
    expiresInSeconds?: number;
  }): Promise<string> {
    let retryCount = 2;
    const expiresAt = Math.floor(Date.now() / 1000) + expiresInSeconds;

    const itemKey = {
      PK: {
        S: `MUTUAL#${byEntityType}#${byEntityId}#${entityType}`,
      },
      SK: { S: '#LOCK#' },
    };

    do {
      const now = Math.floor(Date.now() / 1000);
      const owner = ulid();
      try {
        await this.dynamodbClient.putItem({
          TableName: this.TABLE_NAME,
          Item: {
            ...itemKey,
            version: { S: version },
            status: { S: 'LOCK' },
            owner: { S: owner },
            // Also lets DynamoDB's TTL delete a lock nobody released.
            expiresAt: { N: `${expiresAt}` },
          },
          ConditionExpression:
            'attribute_not_exists(PK)' +
            ' OR (attribute_not_exists(#status) AND #version < :version)' +
            ' OR (#expiresAt < :now AND #version <= :version)',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#version': 'version',
            '#expiresAt': 'expiresAt',
          },
          ExpressionAttributeValues: {
            ':version': { S: version },
            ':now': { N: `${now}` },
          },
        });

        return owner;
      } catch (err) {
        console.log('=====CATCHED_MUTUAL_LOCK_CONFLICT=====');

        const lock = await this.dynamodbClient.getItem({
          TableName: this.TABLE_NAME,
          Key: itemKey,
          ConsistentRead: true,
        });

        // This try's put landed, but its response was lost and the SDK's
        // retry of it failed: the lock is this call's.
        if (lock.Item?.owner?.S === owner) {
          return owner;
        }

        const existingVersion = lock.Item?.version?.S ?? '';
        const released = !lock.Item?.status;
        // A newer event took it, or this one ran and released it: skip.
        if (
          lock.Item &&
          (existingVersion > version ||
            (existingVersion === version && released))
        ) {
          throw new StandardError(
            StandardErrorCode.MUTUAL_LOCK_CONFLICT,
            'Lock conflict',
            err,
            { lock: lock.Item },
          );
        }

        // Held by a live worker, or gone since: try again shortly.
        await sleep(2000);
        console.log('=====RETRY_MUTUAL_LOCK=====');
      }
    } while (retryCount-- > 0);

    // catch real unhandled error, so it can reach DLQ for inspection
    throw new StandardError(
      StandardErrorCode.RETRYABLE_MUTUAL_LOCK_CONFLICT,
      'Retryable lock conflict',
    );
  }

  /**
   * Gives up a lock after a run that failed: marks it expired instead of
   * releasing it, so the failed event's retry, which carries the same version,
   * can take it. A released lock at that version would skip the retry as a
   * duplicate of an event that ran. Only while `owner` still holds it.
   */
  async expireMutualLock<B extends Entity, T extends Entity>({
    byEntityType,
    byEntityId,
    entityType,
    owner,
  }: {
    byEntityType: B;
    byEntityId: string;
    entityType: T;
    owner: string;
  }): Promise<void> {
    try {
      await this.dynamodbClient.updateItem({
        TableName: this.TABLE_NAME,
        Key: {
          PK: {
            S: `MUTUAL#${byEntityType}#${byEntityId}#${entityType}`,
          },
          SK: { S: '#LOCK#' },
        },
        UpdateExpression: 'SET #expiresAt = :expired',
        ConditionExpression: '#owner = :owner',
        ExpressionAttributeNames: {
          '#expiresAt': 'expiresAt',
          '#owner': 'owner',
        },
        ExpressionAttributeValues: {
          ':expired': { N: `${Math.floor(Date.now() / 1000) - 1}` },
          ':owner': { S: owner },
        },
      });
    } catch (error) {
      // if the lock is not found, or another worker holds it now, it's okay
    }
  }

  /**
   * Releases the lock, keeping its version for RELEASED_LOCK_SECONDS, so an
   * older event is still skipped. With `owner`, only while that
   * owner still holds it: a holder whose lock expired and was taken over must
   * not release the next holder's lock.
   */
  async deleteMutualLock<B extends Entity, T extends Entity>({
    byEntityType,
    byEntityId,
    entityType,
    owner,
  }: {
    byEntityType: B;
    byEntityId: string;
    entityType: T;
    owner?: string;
  }): Promise<void> {
    try {
      await this.dynamodbClient.updateItem({
        TableName: this.TABLE_NAME,
        Key: {
          PK: {
            S: `MUTUAL#${byEntityType}#${byEntityId}#${entityType}`,
          },
          SK: { S: '#LOCK#' },
        },
        UpdateExpression: 'SET #expiresAt = :keepUntil REMOVE #status',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#expiresAt': 'expiresAt',
          ...(owner && { '#owner': 'owner' }),
        },
        ExpressionAttributeValues: {
          ':keepUntil': {
            N: `${Math.floor(Date.now() / 1000) + RELEASED_LOCK_SECONDS}`,
          },
          ...(owner && { ':owner': { S: owner } }),
        },
        ...(owner && { ConditionExpression: '#owner = :owner' }),
      });

      return;
    } catch (error) {
      // if the lock is not found, or another worker holds it now, it's okay
    }
  }
}
