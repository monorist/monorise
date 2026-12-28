import {
  type AttributeValue,
  BatchStatementErrorCodeEnum,
  ConditionalCheckFailedException,
  type DynamoDB,
  type QueryCommandInput,
  type TransactWriteItem,
  TransactionCanceledException,
  TransactionConflictException,
  type UpdateItemCommandInput,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import type {
  EntitySchemaMap,
  Entity as EntityType,
  createEntityConfig,
} from '@monorise/base';
import { ulid } from 'ulid';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { fromLastKeyQuery } from '../helpers/fromLastKeyQuery';
import { retryOnConflict } from '../helpers/retry-on-conflict';
import { toLastKeyResponse } from '../helpers/toLastKeyResponse';
import type { ProjectionExpressionValues } from './ProjectionExpression';
import { Item } from './abstract/Item.base';
import { Repository } from './abstract/Repository.base';
import {
  StampLost,
  stampLost,
  stampValues,
  stampedCondition,
  storedStamp,
  withCommitOrderedStamp,
} from './utils/commit-ordered-stamp';
import { assertEntityId } from './utils/entity-id';

// DynamoDB cancels one of two transactions that write the same item at the
// same time, such as two creates claiming one unique value. Retrying is safe.
const transactionConflict = (err: TransactionCanceledException) =>
  err.CancellationReasons?.some(
    (reason) => reason.Code === 'TransactionConflict',
  )
    ? new StandardError(
        StandardErrorCode.TRANSACTION_CONFLICT,
        'Another request wrote the same data at the same time; retry',
        err,
      )
    : undefined;

// Of `fields`, those whose old value can have a UNIQUE# row to release: a
// string, the only value one is written for. A field the entity had no
// value for, or a null, has none, and a Delete of `UNIQUE#<field>#undefined`
// would write a key that every such update of the type shares.
const releasable = (
  fields: string[],
  previousValues: Record<string, unknown>,
): string[] =>
  fields.filter((field) => typeof previousValues[field] === 'string');

export class Entity<T extends EntityType> extends Item {
  public fullId: string;

  constructor(
    public entityType: T,
    public entityId?: string,
    public data: Partial<EntitySchemaMap[T]> = {},
    private _createdAt?: Date,
    private _updatedAt?: Date,
    private _expiresAt?: Date,
  ) {
    super();
    this.fullId = this.pk;
  }

  static fromItem<T extends EntityType>(
    item?: Record<string, AttributeValue>,
  ): Entity<T> {
    if (!item)
      throw new StandardError(
        StandardErrorCode.ENTITY_IS_UNDEFINED,
        'Entity item empty',
      );

    const parsedItem = unmarshall(item);

    return new Entity<T>(
      parsedItem.entityType,
      parsedItem.entityId,
      parsedItem.data,
      parsedItem.createdAt ? new Date(parsedItem.createdAt) : undefined,
      parsedItem.updatedAt ? new Date(parsedItem.updatedAt) : undefined,
      // expiresAt is stored as epoch seconds (DynamoDB TTL requires type N)
      parsedItem.expiresAt ? new Date(parsedItem.expiresAt * 1000) : undefined,
    );
  }

  get pk(): string {
    return `${this.entityType}#${this.entityId}`;
  }

  get sk(): string {
    return '#METADATA#';
  }

  get listActionKey(): string {
    return `LIST#${this.entityType}`;
  }

  get emailKeys(): Record<string, AttributeValue> {
    return {
      PK: {
        S: `EMAIL#${(this.data as Partial<EntitySchemaMap[T]> & { email: string }).email}`,
      },
      SK: {
        S: `${this.entityType}#${this.entityId}`,
      },
    };
  }

  get createdAt(): string | undefined {
    return this._createdAt?.toISOString();
  }

  get updatedAt(): string | undefined {
    return this._updatedAt?.toISOString();
  }

  get expiresAt(): number | undefined {
    return this._expiresAt
      ? Math.floor(this._expiresAt.getTime() / 1000)
      : undefined;
  }

  toItem(): Record<string, AttributeValue> {
    return {
      ...marshall(this.toJSON(), { removeUndefinedValues: true }),
      ...this.keys(),
    };
  }

  toJSON(): Record<string, unknown> {
    return {
      entityType: this.entityType,
      entityId: this.entityId,
      data: this.data,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      expiresAt: this.expiresAt,
    };
  }
}

export class EntityRepository extends Repository {
  constructor(
    private EntityConfig: Record<
      EntityType,
      ReturnType<typeof createEntityConfig>
    >,
    public readonly TABLE_NAME: string,
    private readonly dynamodbClient: DynamoDB,
    private readonly EmailAuthEnabledEntities: EntityType[],
  ) {
    super();
  }

  /**
   * Computes the `expiresAt` Date for an entity via its `ttl.processor` config, if any.
   * When `mergeWithExisting` is true, the processor receives the previous entity's data
   * merged with `incomingData` (falls back to `incomingData` alone if no previous entity
   * exists yet, eg. an upsert-as-create). Transactions use it too.
   */
  async computeExpiresAt<T extends EntityType>(
    entityType: T,
    entityId: string,
    incomingData: Partial<EntitySchemaMap[T]>,
    updatedAt: string,
    opts: { mergeWithExisting: boolean; previousEntity?: Entity<T> },
  ): Promise<Date | undefined> {
    const processor = this.EntityConfig[entityType]?.ttl?.processor;
    if (!processor) return undefined;

    let data: Record<string, any> = incomingData as Record<string, any>;
    let createdAt = updatedAt;

    if (opts.mergeWithExisting) {
      let previous = opts.previousEntity;
      if (!previous) {
        try {
          previous = await this.getEntity(entityType, entityId);
        } catch (err) {
          if (
            !(
              err instanceof StandardError &&
              err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
            )
          ) {
            throw err;
          }
          // entity doesn't exist yet (upsert-as-create) — use incoming data as-is
        }
      }

      if (previous) {
        data = { ...previous.data, ...incomingData };
        createdAt = previous.createdAt || updatedAt;
      }
    }

    const result = processor({
      entityId,
      entityType: entityType as unknown as string,
      data,
      createdAt,
      updatedAt,
    });

    if (result === undefined) return undefined;
    return result instanceof Date ? result : new Date(result * 1000);
  }

  async listEntities<T extends EntityType>({
    entityType,
    limit, // if this is not set, it will return all items
    between,
    options = {},
  }: {
    entityType: T;
    limit?: number;
    between?: {
      start: string;
      end: string;
    };
    options?: {
      lastKey?: string;
      ProjectionExpression?: ProjectionExpressionValues | (string & {});
    };
  }): Promise<{
    items: Entity<T>[];
    totalCount?: number;
    lastKey?: string;
  }> {
    const entity = new Entity(entityType);
    // when query for records that SK are between provided start and end
    const expression: Pick<
      QueryCommandInput,
      | 'KeyConditionExpression'
      | 'ExpressionAttributeNames'
      | 'ExpressionAttributeValues'
    > = between
      ? {
          KeyConditionExpression:
            '#PK = :PK and #SK between :SKStart and :SKEnd',
          ExpressionAttributeNames: {
            '#PK': 'PK',
            '#SK': 'SK',
          },
          ExpressionAttributeValues: {
            ':PK': {
              S: entity.listActionKey,
            },
            ':SKStart': {
              S: `${entityType}#${between.start}`,
            },
            ':SKEnd': {
              S: `${entityType}#${between.end}`,
            },
          },
        }
      : {
          KeyConditionExpression: '#PK = :PK',
          ExpressionAttributeNames: {
            '#PK': 'PK',
          },
          ExpressionAttributeValues: {
            ':PK': {
              S: entity.listActionKey,
            },
          },
        };

    const defaultListQuery: QueryCommandInput = {
      TableName: this.TABLE_NAME,
      Limit: limit,
      ScanIndexForward: false,
      ProjectionExpression: options?.ProjectionExpression,
      ...expression,
    };

    let lastKey = options.lastKey;
    let items: Record<string, AttributeValue>[] = [];
    let remainingCount = limit ?? 0;
    do {
      const resp = await this.dynamodbClient.query({
        ...defaultListQuery,
        ...(remainingCount && { Limit: remainingCount }),
        ...(lastKey && {
          ExclusiveStartKey: fromLastKeyQuery(lastKey),
        }),
      });
      items = items.concat(resp.Items ?? []);

      lastKey = toLastKeyResponse(resp.LastEvaluatedKey);

      if (limit) {
        remainingCount = remainingCount - (resp.Items?.length ?? 0);
      }
    } while (
      // limit is given, haven't reach limit, and there are still items to retrieve
      (limit && remainingCount && lastKey) ||
      // no limit is given and there are still items to retrieve
      (!limit && lastKey)
    );

    return {
      items: (items || []).map(Entity.fromItem<T>),
      totalCount: items.length,
      lastKey,
    };
  }

  async getEntity<T extends EntityType>(
    entityType: T,
    entityId: string,
    opts?: { consistentRead?: boolean },
  ): Promise<Entity<T>> {
    const entity = new Entity(entityType, entityId);
    const resp = await this.dynamodbClient.getItem({
      TableName: this.TABLE_NAME,
      Key: entity.keys(),
      ...(opts?.consistentRead && { ConsistentRead: true }),
    });

    return Entity.fromItem(resp.Item);
  }

  async getEntityByEmail<T extends EntityType>(
    entityType: T,
    email: string,
  ): Promise<Entity<T>> {
    const resp = await this.dynamodbClient.query({
      TableName: this.TABLE_NAME,
      KeyConditionExpression: '#PK = :PK and begins_with(#SK, :SK)',
      ExpressionAttributeNames: {
        '#PK': 'PK',
        '#SK': 'SK',
      },
      ExpressionAttributeValues: {
        ':PK': { S: `EMAIL#${email}` },
        ':SK': { S: entityType as unknown as string },
      },
    });

    return Entity.fromItem(resp.Items?.[0]);
  }

  async getEmailAvailability<T extends EntityType>(
    entityType: T,
    email: string,
  ): Promise<void> {
    const resp = await this.dynamodbClient.query({
      TableName: this.TABLE_NAME,
      KeyConditionExpression: '#PK = :PK and begins_with(#SK, :SK)',
      ExpressionAttributeNames: {
        '#PK': 'PK',
        '#SK': 'SK',
      },
      ExpressionAttributeValues: {
        ':PK': { S: `EMAIL#${email}` },
        ':SK': { S: entityType as unknown as string },
      },
    });

    if (resp.Items?.[0]) {
      throw new StandardError(
        StandardErrorCode.EMAIL_EXISTS,
        'Email already exists',
      );
    }

    return;
  }

  /**
   * The entity holding `value` in `fieldName`. By default, the UNIQUE# row's
   * copy of it, which replication updates after each write, so it can lag.
   * With `consistentRead`, the entity the row points to, both read strongly
   * consistently: its latest write, at about four times the read capacity.
   */
  async getEntityByUniqueField<T extends EntityType>(
    entityType: T,
    fieldName: string,
    value: string,
    opts?: { consistentRead?: boolean },
  ): Promise<Entity<T>> {
    const resp = await this.dynamodbClient.query({
      TableName: this.TABLE_NAME,
      // Exact match: a unique item's SK is the bare entity type, so a prefix
      // match would also return another type whose name starts with this one
      // (e.g. 'user' matching 'user-profile').
      KeyConditionExpression: '#PK = :PK and #SK = :SK',
      ExpressionAttributeNames: {
        '#PK': 'PK',
        '#SK': 'SK',
      },
      ExpressionAttributeValues: {
        ':PK': { S: `UNIQUE#${fieldName}#${value}` },
        ':SK': { S: entityType as unknown as string },
      },
      ...(opts?.consistentRead && { ConsistentRead: true }),
    });

    const row = Entity.fromItem<T>(resp.Items?.[0]);
    if (!opts?.consistentRead) return row;

    const entity = await this.getEntity(entityType, row.entityId as string, {
      consistentRead: true,
    });
    // A value moves with its row in one transaction, so this differs only
    // when the value moved between the two reads, or for a row an older
    // version left behind: the entity doesn't hold the value now.
    if (String((entity.data as Record<string, unknown>)[fieldName]) !== value) {
      throw new StandardError(
        StandardErrorCode.ENTITY_IS_UNDEFINED,
        'Entity is undefined',
      );
    }
    return entity;
  }

  async getUniqueFieldValueAvailability<T extends EntityType>(
    entityType: T,
    fieldName: string,
    value: string,
  ): Promise<void> {
    const resp = await this.dynamodbClient.query({
      TableName: this.TABLE_NAME,
      // Exact match, as in getEntityByUniqueField.
      KeyConditionExpression: '#PK = :PK and #SK = :SK',
      ExpressionAttributeNames: {
        '#PK': 'PK',
        '#SK': 'SK',
      },
      ExpressionAttributeValues: {
        ':PK': { S: `UNIQUE#${fieldName}#${value}` },
        ':SK': { S: entityType as unknown as string },
      },
    });

    if (resp.Items?.[0]) {
      throw new StandardError(
        StandardErrorCode.UNIQUE_VALUE_EXISTS,
        `${fieldName} '${value}' already exists`,
        undefined,
        undefined,
        { field: fieldName },
      );
    }

    return;
  }

  /**
   * The rows of a new entity: its own, and its copies.
   *
   * The list and unique-value copies carry R1PK, which says whose they are,
   * but not R1SK, so they stay out of ENTITY_REPLICATION_INDEX: the
   * replication processor finds them by key (`copyKeys`). An email copy is in
   * the index, as it keeps its key when the entity's email changes.
   */
  createEntityTransactItems<T extends EntityType>(
    entity: Entity<T>,
    opts: {
      mutualId?: string;
      uniqueFieldValues?: Record<string, string>;
    },
  ): TransactWriteItem[] {
    // Every create goes through here.
    assertEntityId(entity.entityId as string);
    const TransactItems: TransactWriteItem[] = [
      {
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression: 'attribute_not_exists(PK)',
          Item: {
            ...entity.toItem(),
            ...(opts?.mutualId && {
              R2PK: { S: opts.mutualId },
              R2SK: { S: entity.pk },
            }),
          },
        },
      },
      {
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression: 'attribute_not_exists(PK)',
          Item: {
            ...entity.toItem(),
            PK: { S: entity.listActionKey },
            SK: entity.keys().PK,
            R1PK: entity.keys().PK,
          },
        },
      },
    ];

    // currently when detected it's an account, create email record
    // TODO: Future improvement, if we introduce multiple ways to register/login,
    // here we should also check if entity has the respective auth method defined
    // in the config file
    if (this.EmailAuthEnabledEntities.includes(entity.entityType)) {
      TransactItems.push({
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression: 'attribute_not_exists(PK)',
          Item: {
            ...entity.toItem(),
            ...entity.emailKeys,
            R1PK: entity.emailKeys.SK,
            R1SK: entity.emailKeys.PK,
          },
        },
      });
    }

    for (const field in opts.uniqueFieldValues || {}) {
      TransactItems.push({
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression: 'attribute_not_exists(PK)',
          Item: {
            ...entity.toItem(),
            PK: {
              S: `UNIQUE#${field}#${(entity.data as Record<string, string>)[field]}`,
            },
            SK: { S: entity.entityType as unknown as string },
            R1PK: entity.keys().PK,
            createdAt: { S: entity.createdAt || new Date().toISOString() },
            updatedAt: { S: entity.updatedAt || new Date().toISOString() },
          },
        },
      });
    }

    return TransactItems;
  }

  async createEntity<T extends EntityType>(
    entityType: T,
    entityPayload: EntitySchemaMap[T],
    entityId?: string,
    opts?: {
      createAndUpdateDatetime?: Date;
      mutualId?: string;
    },
  ): Promise<Entity<T>> {
    return retryOnConflict(() =>
      this.createEntityOnce(entityType, entityPayload, entityId, opts),
    );
  }

  private async createEntityOnce<T extends EntityType>(
    entityType: T,
    entityPayload: EntitySchemaMap[T],
    entityId?: string,
    opts?: {
      createAndUpdateDatetime?: Date;
      mutualId?: string;
    },
  ): Promise<Entity<T>> {
    const currentDatetime = opts?.createAndUpdateDatetime ?? new Date();
    const finalEntityId = entityId || ulid();
    const expiresAt = await this.computeExpiresAt(
      entityType,
      finalEntityId,
      entityPayload,
      currentDatetime.toISOString(),
      { mergeWithExisting: false },
    );
    const entity = new Entity<T>(
      entityType,
      finalEntityId,
      entityPayload,
      currentDatetime,
      currentDatetime,
      expiresAt,
    );

    const uniqueFields = (this.EntityConfig[entityType].uniqueFields ||
      []) as string[];
    const uniqueFieldValues: Record<string, string> = {};

    for (const field of uniqueFields) {
      if (!(field in entityPayload)) continue;

      if (
        typeof (entityPayload as Record<string, string>)[field] !== 'string'
      ) {
        throw new StandardError(
          StandardErrorCode.INVALID_UNIQUE_VALUE_TYPE,
          `Invalid type. ${field} is not a 'string'.`,
        );
      }

      uniqueFieldValues[field] = entityPayload[field];
    }

    const TransactItems = this.createEntityTransactItems<T>(entity, {
      mutualId: opts?.mutualId,
      uniqueFieldValues,
    });

    try {
      await this.dynamodbClient.transactWriteItems({ TransactItems });
    } catch (err) {
      if (err instanceof TransactionCanceledException) {
        let idxUniqueFieldErr = 2;

        if (this.EmailAuthEnabledEntities.includes(entity.entityType)) {
          idxUniqueFieldErr += 1;
        }

        // One Put per field in uniqueFieldValues, in its key order. Not
        // uniqueFields: a field missing from the payload has no Put.
        const fieldsWritten = Object.keys(uniqueFieldValues);
        const uniqueFieldErr =
          err.CancellationReasons?.slice(idxUniqueFieldErr) || [];
        for (let i = 0; i < uniqueFieldErr.length; i++) {
          if (
            uniqueFieldErr[i].Code ===
            BatchStatementErrorCodeEnum.ConditionalCheckFailed
          ) {
            const field = fieldsWritten[i];
            throw new StandardError(
              StandardErrorCode.UNIQUE_VALUE_EXISTS,
              `${field} '${uniqueFieldValues[field]}' already exists`,
              undefined,
              undefined,
              { field },
            );
          }
        }
        const conflict = transactionConflict(err);
        if (conflict) throw conflict;
      }

      throw err;
    }

    return entity;
  }

  async upsertEntity<T extends EntityType>(
    entityType: T,
    entityId: string,
    payload: Partial<EntitySchemaMap[T]>,
  ): Promise<Entity<T>> {
    const currentDatetime = new Date().toISOString();
    const uniqueFields = (this.EntityConfig[entityType].uniqueFields ||
      []) as string[];

    if (Object.keys(payload).some((field) => uniqueFields.includes(field))) {
      // A changed unique value has to be checked for conflicts and its
      // UNIQUE# row moved to the new value. updateEntity does both; a plain
      // update would leave the old value claimed and the new one unchecked.
      try {
        return await this.updateEntity(entityType, entityId, {
          data: payload,
        });
      } catch (err) {
        if (
          !(
            err instanceof StandardError &&
            err.code === StandardErrorCode.ENTITY_NOT_FOUND
          )
        ) {
          throw err;
        }
      }
    } else {
      // Try the update path first (the common case): a nested `data.<field>`
      // SET document path only works if `data` already exists as a Map, so we
      // guard it with `attribute_exists(PK)` and fall back to a fresh create
      // below when it doesn't — rather than merging data ourselves (which
      // would need a read and risks clobbering concurrent partial updates to
      // other fields).
      // Commit-ordered `updatedAt`: see commit-ordered-stamp.ts. Undefined
      // when there's no entity to update, and it's created below.
      const updated = await withCommitOrderedStamp(async (stamp, ordered) => {
        const expiresAtForUpdate = await this.computeExpiresAt(
          entityType,
          entityId,
          payload,
          stamp,
          { mergeWithExisting: true },
        );
        const toUpdateExpressions = this.toUpdate({
          entityType,
          entityId,
          data: payload,
          updatedAt: stamp,
          ...(expiresAtForUpdate && {
            expiresAt: Math.floor(expiresAtForUpdate.getTime() / 1000),
          }),
        });
        const key = new Entity(entityType, entityId).keys();
        const params: UpdateItemCommandInput = {
          TableName: this.TABLE_NAME,
          ReturnValues: 'ALL_NEW',
          ConditionExpression: stampedCondition('attribute_exists(PK)', ordered),
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          Key: key,
          UpdateExpression: toUpdateExpressions.UpdateExpression,
          ExpressionAttributeNames: {
            ...toUpdateExpressions.ExpressionAttributeNames,
          },
          ExpressionAttributeValues: {
            ...toUpdateExpressions.ExpressionAttributeValues,
            ...stampValues(ordered),
          },
        };

        try {
          const resp = await this.dynamodbClient.updateItem(params);
          return Entity.fromItem<T>(resp.Attributes);
        } catch (err) {
          if (!(err instanceof ConditionalCheckFailedException)) {
            throw err;
          }
          // No item: created below. An item that exists either won on the
          // stamp, or was created since this write started: either way,
          // written again past its stamp.
          const found = await this.storedStampAfterFailure(key, err.Item);
          if (!found.exists) return undefined;
          throw new StampLost(found.stamp ?? stamp, err);
        }
      }, currentDatetime);
      if (updated) return updated;
    }

    // entity doesn't exist yet — delegate to createEntity so it gets the same
    // LIST#/UNIQUE#/EMAIL# replica rows, uniqueFields registration, and typed
    // ID-collision error as any other newly created entity. `payload` is
    // only Partial<EntitySchemaMap[T]> here — upsert-as-create treats
    // whatever was given as the entity's complete initial data (matching
    // upsertEntity's pre-existing contract); there's no required-field
    // validation at this repository layer (UpsertEntityController parses
    // against createSchema/baseSchema before calling this).
    //
    // As EntityService.createEntity: an email-auth entity can't take an email
    // another entity of its type already holds. Its EMAIL# row's key is per
    // entity, so the create's own write wouldn't refuse it.
    const email = (payload as { email?: unknown }).email;
    if (
      this.EmailAuthEnabledEntities.includes(entityType) &&
      typeof email === 'string'
    ) {
      await this.getEmailAvailability(entityType, email);
    }
    return this.createEntity(
      entityType,
      payload as EntitySchemaMap[T],
      entityId,
      { createAndUpdateDatetime: new Date(currentDatetime) },
    );
  }

  /**
   * The main row's Update, then a Put claiming each new unique value, in
   * `previousUniqueFieldValues` key order, then a Delete releasing the old
   * value of each field in `releaseFields` whose old value is a string. A
   * field set for the first time, or over a null, has no old row: no Delete.
   *
   * A Delete only goes through when the old value's row is this entity's or
   * already gone. An entity can hold a value without owning its row: one that
   * had the value before the field was made unique, after another entity
   * claimed it.
   */
  updateEntityTransactItems<T extends EntityType>(
    entity: Entity<T>,
    updateParams: UpdateItemCommandInput,
    previousUniqueFieldValues: Record<string, unknown>,
    previousEntity: Entity<T>,
    expiresAt?: Date,
    releaseFields: string[] = Object.keys(previousUniqueFieldValues),
  ) {
    const transactItems: TransactWriteItem[] = [
      {
        Update: {
          ...updateParams,
          UpdateExpression: updateParams.UpdateExpression,
        },
      },
    ];

    for (const field in previousUniqueFieldValues) {
      transactItems.push({
        Put: {
          TableName: this.TABLE_NAME,
          ConditionExpression: 'attribute_not_exists(PK)',
          Item: {
            ...entity.toItem(),
            data: {
              M: {
                ...previousEntity.toItem().data.M,
                ...entity.toItem().data.M,
              },
            },
            PK: {
              S: `UNIQUE#${field}#${(entity.data as Record<string, string>)[field]}`,
            },
            SK: { S: entity.entityType as unknown as string },
            R1PK: entity.keys().PK,
            createdAt: {
              S:
                previousEntity.createdAt ||
                entity.createdAt ||
                new Date().toISOString(),
            },
            updatedAt: { S: entity.updatedAt || new Date().toISOString() },
            ...(expiresAt && {
              expiresAt: {
                N: String(Math.floor(expiresAt.getTime() / 1000)),
              },
            }),
          },
        },
      });
    }

    for (const field of releasable(releaseFields, previousUniqueFieldValues)) {
      transactItems.push({
        Delete: {
          TableName: this.TABLE_NAME,
          Key: {
            PK: { S: `UNIQUE#${field}#${previousUniqueFieldValues[field]}` },
            SK: { S: entity.entityType as unknown as string },
          },
          ConditionExpression: 'attribute_not_exists(PK) OR #R1PK = :owner',
          ExpressionAttributeNames: { '#R1PK': 'R1PK' },
          ExpressionAttributeValues: { ':owner': entity.keys().PK },
        },
      });
    }

    return transactItems;
  }

  async updateEntity<T extends EntityType>(
    entityType: T,
    entityId: string,
    toUpdate: {
      data: Partial<EntitySchemaMap[T]>;
      updatedAt?: string;
    },
    opts?: {
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    },
  ): Promise<Entity<T>> {
    // Commit-ordered `updatedAt`: see commit-ordered-stamp.ts.
    return retryOnConflict(() =>
      withCommitOrderedStamp(
        (stamp, ordered) =>
          this.updateEntityOnce(
            entityType,
            entityId,
            toUpdate,
            opts,
            stamp,
            ordered,
          ),
        toUpdate.updatedAt,
      ),
    );
  }

  /**
   * Whether the entity's main item exists, and its stamp, after a condition
   * failed. Every write that can fail on its stamp asks for the item as it
   * was (`ReturnValuesOnConditionCheckFailure: 'ALL_OLD'`), which DynamoDB
   * returns whenever the item exists, so no read is needed.
   */
  private storedStampAfterFailure(
    _key: Record<string, AttributeValue>,
    returned?: Record<string, AttributeValue>,
  ): { exists: boolean; stamp?: string } {
    return returned
      ? { exists: true, stamp: storedStamp(returned) }
      : { exists: false };
  }

  /**
   * Throws StampLost when an ordered write failed only on its stamp. An
   * unordered write has no stamp condition to fail.
   */
  private throwIfStampLost(
    key: Record<string, AttributeValue>,
    stamp: string,
    ordered: boolean,
    failure: unknown,
    returned?: Record<string, AttributeValue>,
  ): void {
    if (!ordered) return;
    const found = this.storedStampAfterFailure(key, returned);
    if (found.exists && stampLost(found.stamp, stamp)) {
      throw new StampLost(found.stamp as string, failure);
    }
  }

  private async updateEntityOnce<T extends EntityType>(
    entityType: T,
    entityId: string,
    toUpdate: {
      data: Partial<EntitySchemaMap[T]>;
      updatedAt?: string;
    },
    opts:
      | {
          ConditionExpression?: string;
          ExpressionAttributeNames?: Record<string, string>;
          ExpressionAttributeValues?: Record<string, AttributeValue>;
        }
      | undefined,
    stamp: string,
    ordered: boolean,
  ): Promise<Entity<T>> {
    const key = new Entity(entityType, entityId).keys();
    try {
      const currentDatetime = stamp;

      const uniqueFields = (this.EntityConfig[entityType].uniqueFields ||
        []) as string[];

      const hasUniqueFields = Object.keys(toUpdate.data).some((field) =>
        uniqueFields.includes(field),
      );
      const hasTtlProcessor = !!this.EntityConfig[entityType]?.ttl?.processor;

      // Fetched once and shared between TTL merging and uniqueFields
      // diffing below, instead of each doing its own independent read.
      let previousEntity: Entity<T> | undefined;
      if (hasUniqueFields || hasTtlProcessor) {
        try {
          // Strongly consistent when a unique field is sent: which claims to
          // move comes from this read. A stale copy would release the wrong
          // value and leak the real one; a missing one would turn an upsert
          // of a just-created entity into a duplicate create.
          previousEntity = await this.getEntity(entityType, entityId, {
            consistentRead: hasUniqueFields,
          });
        } catch (err) {
          if (
            err instanceof StandardError &&
            err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
          ) {
            throw new StandardError(
              StandardErrorCode.ENTITY_NOT_FOUND,
              'Entity not found',
              err,
              { entityId, toUpdate },
            );
          }
          throw err;
        }
      }

      const expiresAtDate = await this.computeExpiresAt(
        entityType,
        entityId,
        toUpdate.data,
        currentDatetime,
        { mergeWithExisting: true, previousEntity },
      );
      const toUpdateExpressions = this.toUpdate({
        ...toUpdate,
        updatedAt: currentDatetime,
        ...(expiresAtDate && {
          expiresAt: Math.floor(expiresAtDate.getTime() / 1000),
        }),
      });

      const params: UpdateItemCommandInput = {
        TableName: this.TABLE_NAME,
        ReturnValues: 'ALL_NEW',
        Key: key,
        ConditionExpression: stampedCondition(
          opts?.ConditionExpression || 'attribute_exists(PK)',
          ordered,
        ),
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        UpdateExpression: toUpdateExpressions.UpdateExpression,
        ExpressionAttributeNames: {
          ...toUpdateExpressions.ExpressionAttributeNames,
          ...opts?.ExpressionAttributeNames,
        },
        ExpressionAttributeValues: {
          ...toUpdateExpressions.ExpressionAttributeValues,
          ...opts?.ExpressionAttributeValues,
          ...stampValues(ordered),
        },
      };

      // Stamped as the main item is, so a unique value's row never carries a
      // later stamp than the write it copies: the replicator refreshes it
      // from any later write.
      const entity = new Entity(
        entityType,
        entityId,
        toUpdate.data,
        undefined,
        new Date(currentDatetime),
      );

      let updatedUniqueFields: string[] = [];
      let previousUniqueFieldValues: Record<string, unknown> = {};

      if (hasUniqueFields && previousEntity) {
        // check if any of the unique fields has changed
        updatedUniqueFields = uniqueFields.filter(
          (field) =>
            toUpdate.data[field] !== undefined &&
            (toUpdate.data as Record<string, unknown>)[field] !==
              (previousEntity!.data as Record<string, unknown>)[field],
        );

        previousUniqueFieldValues = updatedUniqueFields.reduce(
          (acc, field) => ({
            ...acc,
            [field]: (previousEntity!.data as Record<string, unknown>)[field],
          }),
          {},
        );

        for (const field in previousUniqueFieldValues) {
          if (
            typeof (toUpdate.data as Record<string, unknown>)[field] !==
            'string'
          ) {
            throw new StandardError(
              StandardErrorCode.INVALID_UNIQUE_VALUE_TYPE,
              `Invalid type. ${field} is not a 'string'.`,
            );
          }
        }

        if (updatedUniqueFields.length > 0) {
          // The main row's UpdateExpression leaves `expiresAt` untouched when
          // the processor returns undefined this update (it just omits the
          // SET clause), so it retains its previous value. The new UNIQUE#
          // replica row below is a fresh Put, not an update — it has no
          // "leave untouched" to fall back on, so it needs that same
          // previous value carried over explicitly, or it and the return
          // value would both disagree with what the main row actually holds.
          const effectiveExpiresAtDate =
            expiresAtDate ??
            (previousEntity.expiresAt !== undefined
              ? new Date(previousEntity.expiresAt * 1000)
              : undefined);

          // Only old values that can have a row. The transaction has a Delete for
          // each of these and no other, so the reasons after the Puts line up
          // with this list.
          let releaseFields = releasable(
            updatedUniqueFields,
            previousUniqueFieldValues,
          );
          // Each retry releases at least one value fewer, so this ends.
          for (;;) {
            const TransactItems = this.updateEntityTransactItems(
              entity,
              params,
              previousUniqueFieldValues,
              previousEntity,
              effectiveExpiresAtDate,
              releaseFields,
            );

            try {
              await this.dynamodbClient.transactWriteItems({ TransactItems });
              break;
            } catch (err) {
              if (!(err instanceof TransactionCanceledException)) {
                throw err;
              }

              const [updateErr, ...uniqueFieldErr] =
                err.CancellationReasons || [];
              const failed = (reason?: { Code?: string }) =>
                reason?.Code ===
                BatchStatementErrorCodeEnum.ConditionalCheckFailed;

              if (failed(updateErr)) {
                this.throwIfStampLost(
                  key,
                  currentDatetime,
                  ordered,
                  err,
                  (updateErr as { Item?: Record<string, AttributeValue> })
                    .Item,
                );
                if (opts?.ConditionExpression) {
                  throw new StandardError(
                    StandardErrorCode.CONDITIONAL_CHECK_FAILED,
                    'Conditional check failed',
                    err,
                    { entityId, toUpdate },
                  );
                }
                throw new StandardError(
                  StandardErrorCode.ENTITY_NOT_FOUND,
                  'Entity not found',
                  err,
                  { entityId, toUpdate },
                );
              }

              // One claim (Put) per updated field, then one release (Delete)
              // per field in releaseFields.
              const claimErr = uniqueFieldErr.slice(
                0,
                updatedUniqueFields.length,
              );
              const claimFailed = claimErr.findIndex(failed);
              if (claimFailed >= 0) {
                const field = updatedUniqueFields[claimFailed];
                throw new StandardError(
                  StandardErrorCode.UNIQUE_VALUE_EXISTS,
                  `${field} '${entity.data[field]}' already exists`,
                  undefined,
                  undefined,
                  { field },
                );
              }

              // An old value whose row another entity owns stays theirs:
              // retry without releasing it. A later attempt can find another
              // one, claimed in between, and drops that too.
              const releaseErr = uniqueFieldErr.slice(
                updatedUniqueFields.length,
              );
              const ownedByOthers = releaseFields.filter((_, i) =>
                failed(releaseErr[i]),
              );
              if (ownedByOthers.length > 0) {
                releaseFields = releaseFields.filter(
                  (field) => !ownedByOthers.includes(field),
                );
                continue;
              }

              const conflict = transactionConflict(err);
              if (conflict) throw conflict;

              throw err;
            }
          }

          // transactWriteItems doesn't return item attributes, so construct
          // the result locally instead of re-fetching.
          // A field given as undefined isn't written, so it isn't
          // changed here either.
          const written = Object.fromEntries(
            Object.entries(toUpdate.data).filter(
              ([, value]) => value !== undefined,
            ),
          );
          return new Entity<T>(
            entityType,
            entityId,
            { ...previousEntity.data, ...written },
            previousEntity.createdAt
              ? new Date(previousEntity.createdAt)
              : undefined,
            new Date(currentDatetime),
            effectiveExpiresAtDate,
          );
        }
      }

      const resp = await this.dynamodbClient.updateItem(params);
      const updatedEntity = Entity.fromItem<T>(resp.Attributes);
      return updatedEntity;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        this.throwIfStampLost(key, stamp, ordered, err, err.Item);
        if (opts?.ConditionExpression) {
          throw new StandardError(
            StandardErrorCode.CONDITIONAL_CHECK_FAILED,
            'Conditional check failed',
            err,
            { entityId, toUpdate },
          );
        }
        throw new StandardError(
          StandardErrorCode.ENTITY_NOT_FOUND,
          'Entity not found',
          err,
          {
            entityId,
            toUpdate,
          },
        );
      }

      // A plain UpdateItem rejected because the item is in a transaction in
      // progress. It wrote nothing, as a cancelled transaction writes nothing.
      if (err instanceof TransactionConflictException) {
        throw new StandardError(
          StandardErrorCode.TRANSACTION_CONFLICT,
          'Another request wrote the same data at the same time; retry',
          err,
        );
      }

      throw err;
    }
  }

  async adjustEntity<T extends EntityType>(
    entityType: T,
    entityId: string,
    adjustments: Record<string, number>,
    opts?: {
      ConditionExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, AttributeValue>;
    },
  ): Promise<Entity<T>> {
    // Commit-ordered `updatedAt`: see commit-ordered-stamp.ts.
    return withCommitOrderedStamp((stamp, ordered) =>
      this.adjustEntityOnce(
        entityType,
        entityId,
        adjustments,
        opts,
        stamp,
        ordered,
      ),
    );
  }

  private async adjustEntityOnce<T extends EntityType>(
    entityType: T,
    entityId: string,
    adjustments: Record<string, number>,
    opts:
      | {
          ConditionExpression?: string;
          ExpressionAttributeNames?: Record<string, string>;
          ExpressionAttributeValues?: Record<string, AttributeValue>;
        }
      | undefined,
    stamp: string,
    ordered: boolean,
  ): Promise<Entity<T>> {
    const entity = new Entity(entityType, entityId);
    const { UpdateExpression, ExpressionAttributeNames, ExpressionAttributeValues } =
      this.toAdjustUpdate(adjustments);

    const updatedAtExpression = ', #updatedAt = :updatedAt';
    ExpressionAttributeNames['#updatedAt'] = 'updatedAt';
    ExpressionAttributeValues[':updatedAt'] = { S: stamp };

    try {
      const resp = await this.dynamodbClient.updateItem({
        TableName: this.TABLE_NAME,
        Key: entity.keys(),
        UpdateExpression: UpdateExpression + updatedAtExpression,
        ConditionExpression: stampedCondition(
          opts?.ConditionExpression || 'attribute_exists(PK)',
          ordered,
        ),
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        ExpressionAttributeNames: {
          ...ExpressionAttributeNames,
          ...opts?.ExpressionAttributeNames,
        },
        ExpressionAttributeValues: {
          ...ExpressionAttributeValues,
          ...opts?.ExpressionAttributeValues,
          ...stampValues(ordered),
        },
        ReturnValues: 'ALL_NEW',
      });

      return Entity.fromItem<T>(resp.Attributes);
    } catch (err) {
      // Lost only on the stamp: written again past it. Any other failed
      // condition goes to the caller as before.
      if (err instanceof ConditionalCheckFailedException) {
        this.throwIfStampLost(entity.keys(), stamp, ordered, err, err.Item);
      }
      throw err;
    }
  }

  /** An entity's data, read strongly consistently, if it's there. */
  async latestData<T extends EntityType>(
    entityType: T,
    entityId: string,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      const { data } = await this.getEntity(entityType, entityId, {
        consistentRead: true,
      });
      return data as Record<string, unknown>;
    } catch (err) {
      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
      ) {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * The values `data` holds for its type's unique fields: what the entity's
   * delete frees.
   */
  uniqueValuesOf<T extends EntityType>(
    entityType: T,
    data: Record<string, unknown> = {},
  ): Record<string, string> {
    const uniqueFields = (this.EntityConfig[entityType]?.uniqueFields ||
      []) as string[];
    return Object.fromEntries(
      uniqueFields.flatMap((field) =>
        typeof data[field] === 'string' ? [[field, data[field] as string]] : [],
      ),
    );
  }

  /**
   * The keys of an entity's list row and of the UNIQUE# rows of the values in
   * `data`. The entity may not own such a row: check R1PK when writing it.
   */
  copyKeys(
    entityType: EntityType,
    entityId: string,
    data: Record<string, unknown> = {},
  ): Record<string, AttributeValue>[] {
    const entity = new Entity(entityType, entityId);
    const uniqueFields = (this.EntityConfig[entityType]?.uniqueFields ||
      []) as string[];
    return [
      { PK: { S: entity.listActionKey }, SK: entity.keys().PK },
      ...uniqueFields
        .filter((field) => typeof data[field] === 'string')
        .map((field) => ({
          PK: { S: `UNIQUE#${field}#${data[field]}` },
          SK: { S: entityType as unknown as string },
        })),
    ];
  }

  /**
   * For a type with email login, the key of the entity's email row by the
   * email in `data`. The row keeps its key when the email changes, so the
   * key may name no row: write it only under a condition that needs one.
   */
  emailCopyKey(
    entityType: EntityType,
    entityId: string,
    data: Record<string, unknown> = {},
  ): Record<string, AttributeValue> | undefined {
    if (
      !this.EmailAuthEnabledEntities.includes(entityType) ||
      typeof data.email !== 'string'
    ) {
      return undefined;
    }
    return new Entity(entityType, entityId, data).emailKeys;
  }

  /**
   * Of `uniqueValues`, those whose UNIQUE# row this entity owns, read
   * strongly consistently. An entity can hold a value without owning its
   * row: one it had before the field was made unique, after another entity
   * claimed it.
   */
  async ownedUniqueValues<T extends EntityType>(
    entityType: T,
    entityId: string,
    uniqueValues: Record<string, string>,
  ): Promise<Record<string, string>> {
    const owner = new Entity(entityType, entityId).pk;
    const entries = Object.entries(uniqueValues);
    const rows = await Promise.all(
      entries.map(([field, value]) =>
        this.dynamodbClient.getItem({
          TableName: this.TABLE_NAME,
          Key: {
            PK: { S: `UNIQUE#${field}#${value}` },
            SK: { S: entityType as unknown as string },
          },
          ConsistentRead: true,
          ProjectionExpression: '#R1PK',
          ExpressionAttributeNames: { '#R1PK': 'R1PK' },
        }),
      ),
    );
    return Object.fromEntries(
      entries.filter((_, i) => rows[i].Item?.R1PK?.S === owner),
    );
  }

  /**
   * Deletes the entity and, in the same transaction, the UNIQUE# rows of
   * `uniqueValues`, so another entity can take them at once rather than once
   * replication catches up. A row is deleted only while this entity owns it.
   */
  deleteEntityTransactItems<T extends EntityType>(
    entityType: T,
    entityId: string,
    uniqueValues: Record<string, string>,
  ): TransactWriteItem[] {
    const entity = new Entity(entityType, entityId);
    return [
      {
        Delete: {
          TableName: this.TABLE_NAME,
          Key: entity.keys(),
          ConditionExpression: 'attribute_exists(PK)',
        },
      },
      ...Object.entries(uniqueValues).map(
        ([field, value]): TransactWriteItem => ({
          Delete: {
            TableName: this.TABLE_NAME,
            Key: {
              PK: { S: `UNIQUE#${field}#${value}` },
              SK: { S: entityType as unknown as string },
            },
            ConditionExpression: 'attribute_not_exists(PK) OR #R1PK = :owner',
            ExpressionAttributeNames: { '#R1PK': 'R1PK' },
            ExpressionAttributeValues: { ':owner': entity.keys().PK },
          },
        }),
      ),
    ];
  }

  async deleteEntity<T extends EntityType>(
    entityType: T,
    entityId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const data = this.EntityConfig[entityType]?.uniqueFields?.length
      ? await this.latestData(entityType, entityId)
      : undefined;
    let uniqueValues = this.uniqueValuesOf(entityType, data);
    // Each retry frees at least one value fewer, so this ends.
    while (Object.keys(uniqueValues).length > 0) {
      try {
        await this.dynamodbClient.transactWriteItems({
          TransactItems: this.deleteEntityTransactItems(
            entityType,
            entityId,
            uniqueValues,
          ),
        });
        return data;
      } catch (err) {
        if (!(err instanceof TransactionCanceledException)) throw err;
        const [entityErr, ...uniqueErr] = err.CancellationReasons || [];
        const failed = (reason?: { Code?: string }) =>
          reason?.Code === BatchStatementErrorCodeEnum.ConditionalCheckFailed;
        if (failed(entityErr)) {
          throw new StandardError(
            StandardErrorCode.ENTITY_NOT_FOUND,
            'Entity not found',
            err,
            { entityId },
          );
        }
        // A value whose row another entity owns now stays theirs.
        const fields = Object.keys(uniqueValues);
        const ownedByOthers = fields.filter((_, i) => failed(uniqueErr[i]));
        if (ownedByOthers.length === 0) {
          const conflict = transactionConflict(err);
          if (conflict) throw conflict;
          throw err;
        }
        uniqueValues = Object.fromEntries(
          Object.entries(uniqueValues).filter(
            ([field]) => !ownedByOthers.includes(field),
          ),
        );
      }
    }

    try {
      const entity = new Entity(entityType, entityId);

      const deleted = await this.dynamodbClient.deleteItem({
        TableName: this.TABLE_NAME,
        Key: entity.keys(),
        ConditionExpression: 'attribute_exists(PK)',
        ReturnValues: 'ALL_OLD',
      });
      return deleted?.Attributes
        ? (Entity.fromItem<T>(deleted.Attributes).data as Record<
            string,
            unknown
          >)
        : data;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        throw new StandardError(
          StandardErrorCode.ENTITY_NOT_FOUND,
          'Entity not found',
          err,
          {
            entityId,
          },
        );
      }

      throw err;
    }
  }

  async queryEntities<T extends EntityType>(
    entityType: T,
    query: string,
  ): Promise<{
    items: Entity<T>[];
    totalCount?: number;
    filteredCount?: number;
  }> {
    const results: { items: Entity<T>[]; totalCount: number } = {
      items: [],
      totalCount: 0,
    };
    // let regex be empty if its invalid (eg. +)
    let queryRegex = /(?:)/;
    try {
      queryRegex = new RegExp(query.toLowerCase());
    } catch (err) {
      return results;
    }

    const listResults = await this.listEntities<T>({
      entityType,
    });
    results.items.push(...listResults.items);
    results.totalCount += listResults.totalCount || 0;

    const filteredItems: Entity<T>[] = [];

    const { searchableFields } = this.EntityConfig[entityType];

    for (const item of results.items) {
      const searchTerm = (searchableFields ?? [])
        .map((field) => {
          // Arrays are matched by their elements; numbers as text.
          const value = (item.data as Record<string, unknown>)[field as string];
          return (Array.isArray(value) ? value : [value])
            .filter((v) => typeof v === 'string' || typeof v === 'number')
            .map((v) => String(v).toLowerCase())
            .join(' ');
        })
        .join(' ');
      const isMatched = queryRegex.test(searchTerm);
      if (isMatched) {
        filteredItems.push(item);
      }
    }

    return {
      items: filteredItems,
      totalCount: results.totalCount,
      filteredCount: filteredItems.length,
    };
  }
}
