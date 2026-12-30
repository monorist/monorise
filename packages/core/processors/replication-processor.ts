import {
  ConditionalCheckFailedException,
  type DynamoDB,
  type QueryCommandInput,
} from '@aws-sdk/client-dynamodb';
import type {
  AttributeValue,
  _Record as DynamoDBStreamEvent,
} from '@aws-sdk/client-dynamodb-streams';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import type { DynamoDBBatchItemFailure } from 'aws-lambda';
import {
  ENTITY_REPLICATION_INDEX,
  MUTUAL_REPLICATION_INDEX,
} from '../configs/service.config';
import { withReplicationIndex } from '../data/utils/with-replication-index';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { forLog, jsonForLog } from '../helpers/debug';
import { retryOnConflict } from '../helpers/retry-on-conflict';
import type { DependencyContainer } from '../services/DependencyContainer';
import { searchRowsToReplicate, syncSearchIndex } from './search-index-sync';

/** Every item of the index that the query matches, from all of its pages. */
const queryAll = (
  dynamodbClient: DynamoDB,
  { IndexName, ...query }: QueryCommandInput & { IndexName: string },
) =>
  withReplicationIndex(IndexName, (indexName) =>
    queryPages(dynamodbClient, { ...query, IndexName: indexName }),
  );

const queryPages = async (
  dynamodbClient: DynamoDB,
  query: QueryCommandInput,
) => {
  const items: Record<string, AttributeValue>[] = [];
  let lastKey: Record<string, AttributeValue> | undefined;

  do {
    const page = await dynamodbClient.query({
      ...query,
      ...(lastKey && { ExclusiveStartKey: lastKey }),
    });
    for (const item of page.Items ?? []) items.push(item);
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  return items;
};

const copyKey = ({ PK, SK }: Record<string, AttributeValue>) =>
  JSON.stringify([PK?.S, SK?.S]);

/** `items`, and those of `others` that aren't among them. */
const withMissing = (
  items: Record<string, AttributeValue>[],
  others: Record<string, AttributeValue>[],
) => {
  const found = new Set(items.map(copyKey));
  return [...items, ...others.filter((other) => !found.has(copyKey(other)))];
};

/**
 * The keys of a removed relationship's rows under its two entities. They
 * aren't in MUTUAL_REPLICATION_INDEX, unless written by an older version.
 */
const mutualLinkKeys = (
  mutual?: Record<string, AttributeValue>,
): Record<string, AttributeValue>[] => {
  const { byEntityType, byEntityId, entityType, entityId } = mutual ?? {};
  if (!byEntityType?.S || !byEntityId?.S || !entityType?.S || !entityId?.S) {
    return [];
  }
  const by = { S: `${byEntityType.S}#${byEntityId.S}` };
  const target = { S: `${entityType.S}#${entityId.S}` };
  return [
    { PK: by, SK: target },
    { PK: target, SK: by },
  ];
};

/**
 * A WebSocket connection's or ticket's record. Like an entity's, its SK is
 * #METADATA#, but it has no copies: only a connection's subscriptions, which
 * are in the index.
 */
const isWebSocketRecord = (pk?: string) => /^(CONN|TICKET)#/.test(pk ?? '');

/**
 * Whether a row is one of an entity's own copies: its list, unique-value,
 * email or search row. Each is written from the entity with its `expiresAt`,
 * so DynamoDB deletes it when the entity expires, and has to keep the
 * entity's when it changes. The entity's other rows don't carry it: on a
 * relationship's row, `expiresAt` marks the relationship deleted.
 */
const isOwnCopy = ({ PK }: Record<string, AttributeValue>) =>
  /^(LIST|UNIQUE|EMAIL|SEARCH)#/.test(PK?.S ?? '');

/**
 * The keys of an entity's list and unique-value rows, which aren't in
 * ENTITY_REPLICATION_INDEX (nor are its search rows, see
 * `searchRowsToReplicate`), by its latest data in the record. `brought`: of
 * those, the rows of unique values a change brought.
 */
const entityCopyKeys = (
  container: DependencyContainer,
  record: DynamoDBStreamEvent,
  pk: string,
): { keys: Record<string, AttributeValue>[]; brought: Set<string> } => {
  if (isWebSocketRecord(pk)) return { keys: [], brought: new Set() };

  const dataOf = (image?: Record<string, AttributeValue>) =>
    (image?.data ? unmarshall({ data: image.data }).data : undefined) as
      | Record<string, unknown>
      | undefined;
  const oldData = dataOf(record.dynamodb?.OldImage);
  const newData = dataOf(record.dynamodb?.NewImage);

  const [entityType, ...entityId] = pk.split('#');
  const keysOf = (data?: Record<string, unknown>) =>
    container.entityRepository.copyKeys(
      entityType as unknown as EntityType,
      entityId.join('#'),
      data,
    );
  const changed =
    newData && oldData
      ? Object.fromEntries(
          Object.entries(newData).filter(
            ([field, value]) => oldData[field] !== value,
          ),
        )
      : {};
  return {
    keys: keysOf(newData ?? oldData),
    brought: new Set(
      keysOf(changed)
        .filter(({ PK }) => PK.S?.startsWith('UNIQUE#'))
        .map(copyKey),
    ),
  };
};

/**
 * The keys of a changed entity's email row, by the email before and after
 * the change, for a type with email login. The row is in
 * ENTITY_REPLICATION_INDEX, which can lag behind its create: a change right
 * after one finds it by key instead. The row keeps the key it was created
 * with, so a key can name no row, and the write's condition then fails.
 */
const emailCopyKeys = (
  container: DependencyContainer,
  record: DynamoDBStreamEvent,
  pk: string,
): Record<string, AttributeValue>[] => {
  if (isWebSocketRecord(pk)) return [];
  const [entityType, ...entityId] = pk.split('#');
  const keys = [record.dynamodb?.OldImage, record.dynamodb?.NewImage].flatMap(
    (image) => {
      const key =
        image?.data &&
        container.entityRepository.emailCopyKey(
          entityType as unknown as EntityType,
          entityId.join('#'),
          unmarshall({ data: image.data }).data,
        );
      return key ? [key] : [];
    },
  );
  return [...new Map(keys.map((key) => [copyKey(key), key])).values()];
};

/**
 * When the removed entity's id holds an entity again, that entity's
 * createdAt. A removal's record can run again after the entity was created
 * anew under the same id: Lambda retries it, or the batch from a record
 * before it. The new entity's rows have the same R1PK as the removed one's,
 * but were created at or after it was.
 */
const recreatedAt = async (
  dynamodbClient: DynamoDB,
  TableName: string,
  { PK, SK }: Record<string, AttributeValue>,
): Promise<string | undefined> => {
  const { Item } = await dynamodbClient.getItem({
    TableName,
    Key: { PK, SK },
    ConsistentRead: true,
    ProjectionExpression: '#createdAt',
    ExpressionAttributeNames: { '#createdAt': 'createdAt' },
  });
  return Item?.createdAt?.S;
};

/**
 * A row of the entity created at `:since` under a removed entity's id: a link
 * (with R2PK) by the entity's createdAt it keeps, or by when it was made if
 * it keeps none; a copy by the entity's createdAt it holds.
 */
const RECREATED_ROW =
  '(attribute_exists(#R2PK) AND attribute_exists(#entityCreatedAt) AND #entityCreatedAt = :since) OR (attribute_exists(#R2PK) AND attribute_not_exists(#entityCreatedAt) AND #createdAt >= :since) OR (attribute_not_exists(#R2PK) AND #createdAt = :since)';

/**
 * Throws when a write of these failed. One whose condition didn't hold hasn't:
 * the row is newer, gone or another item's.
 */
const assertWritten = (results: PromiseSettledResult<unknown>[]) => {
  const failed = results.find(
    (result): result is PromiseRejectedResult =>
      result.status === 'rejected' &&
      !(result.reason instanceof ConditionalCheckFailedException),
  );
  if (failed) {
    throw new StandardError(
      StandardErrorCode.REPLICATION_ERROR,
      'Replication error',
      failed.reason,
    );
  }
};

const itemKey = ({ dynamodb }: DynamoDBStreamEvent) => {
  const { PK, SK } = dynamodb?.Keys ?? dynamodb?.NewImage ?? {};
  return JSON.stringify([PK?.S, SK?.S]);
};

export const handler =
  (container: DependencyContainer) =>
  async (event: { Records: DynamoDBStreamEvent[] }) => {
    const TableName = process.env.DDB_TABLE || container.coreTable;
    const batchItemFailures: DynamoDBBatchItemFailure[] = [];
    const { dynamodbClient } = container;

    // Where each item's last record in the batch is. A change with a later
    // record needn't be copied: that record holds the item's whole newer
    // state, or its delete removes the copies.
    const lastRecord = new Map(
      event.Records.map((record, index) => [itemKey(record), index]),
    );

    for (const [index, record] of event.Records.entries()) {
      const errorContext: any = {};
      errorContext.record = record;

      try {
        // Before replicating, so new search rows are written with the new
        // data and replication skips them as already current.
        await syncSearchIndex(container, record);

        if (record.eventName === 'MODIFY') {
          const modifiedItem = record.dynamodb?.NewImage;
          if (!modifiedItem) {
            continue;
          }

          const isMetadata = modifiedItem.SK.S?.startsWith('#METADATA#');
          const isMutual =
            modifiedItem.PK.S?.startsWith('MUTUAL#') && isMetadata;
          const isEntity = isMetadata && !isMutual;

          if (!isEntity && !isMutual) {
            // skip replicated data
            continue;
          }

          if (lastRecord.get(itemKey(record)) !== index) continue;

          // An entity's `data` goes to its copies, and a mutual's
          // `mutualData` to its synthetic entity (`asEntity`).
          const targetRPK = isMutual ? 'R2PK' : 'R1PK';
          const data = isMutual ? modifiedItem.mutualData : modifiedItem.data;
          const updatedAt = isMutual
            ? modifiedItem.mutualUpdatedAt
            : modifiedItem.updatedAt;

          // The index holds only keys, so this lists every copy, and each
          // write's condition decides whether the copy is older.
          const queryExpression = {
            KeyConditionExpression: '#RPK = :RPK',
            ...(isMutual && { FilterExpression: '#SK = :metadata' }),
            ExpressionAttributeNames: {
              '#RPK': targetRPK,
              ...(isMutual && { '#SK': 'SK' }),
            },
            ExpressionAttributeValues: {
              ':RPK': modifiedItem.PK,
              ...(isMutual && { ':metadata': { S: '#METADATA#' } }),
            },
          };

          // An entity's copy also keeps the version it copies, as
          // `dataUpdatedAt`: a relationship row's own `updatedAt` can be
          // later, the time the link was made. A relationship row written
          // by an older version has R2SK, which keeps it in
          // MUTUAL_REPLICATION_INDEX for nothing. No entity copy needs it,
          // so it goes with the next refresh.
          const set = `SET #updatedAt = :updatedAt, #data = :data${isEntity ? ', #dataUpdatedAt = :updatedAt' : ''}`;
          const updateExpession = {
            UpdateExpression: `${set}${isEntity ? ' REMOVE R2SK' : ''}`,
            // Only a copy that is still this item's: a UNIQUE# row found by
            // key can be another entity's.
            ConditionExpression: '#updatedAt < :updatedAt AND #RPK = :RPK',
            ExpressionAttributeNames: {
              '#data': 'data',
              '#updatedAt': 'updatedAt',
              '#RPK': targetRPK,
              ...(isEntity && { '#dataUpdatedAt': 'dataUpdatedAt' }),
            },
            ExpressionAttributeValues: {
              ':data': data,
              ':updatedAt': updatedAt,
              ':RPK': modifiedItem.PK,
            },
          };
          // An entity's own copies also take its `expiresAt`, or lose theirs
          // when it has none. In the same write as the data, under the same
          // condition, so an older change can't move it back.
          const expiresAt = modifiedItem.expiresAt;
          const withExpiry = {
            ...updateExpession,
            UpdateExpression: expiresAt
              ? `${set}, #expiresAt = :expiresAt REMOVE R2SK`
              : `${set} REMOVE R2SK, #expiresAt`,
            ExpressionAttributeNames: {
              ...updateExpession.ExpressionAttributeNames,
              '#expiresAt': 'expiresAt',
            },
            ExpressionAttributeValues: {
              ...updateExpession.ExpressionAttributeValues,
              ...(expiresAt && { ':expiresAt': expiresAt }),
            },
          };

          errorContext.queryExpression = queryExpression;
          errorContext.updateExpession = updateExpession;

          // retrieve all to be replicated items
          const listedItems = await queryAll(dynamodbClient, {
            TableName,
            IndexName: isMutual
              ? MUTUAL_REPLICATION_INDEX
              : ENTITY_REPLICATION_INDEX,
            ...queryExpression,
          });
          const copies = isEntity
            ? entityCopyKeys(container, record, modifiedItem.PK.S as string)
            : { keys: [], brought: new Set<string>() };
          const toBeReplicatedItems = withMissing(listedItems, [
            ...searchRowsToReplicate(container, record),
            ...copies.keys,
            ...(isEntity
              ? emailCopyKeys(container, record, modifiedItem.PK.S as string)
              : []),
          ]);
          errorContext.toBeReplicatedItems = toBeReplicatedItems;

          const updatePromises = toBeReplicatedItems.map((item) => {
            const updateParams = {
              TableName,
              Key: {
                PK: item.PK,
                SK: item.SK,
              },
              ...(isEntity && isOwnCopy(item) ? withExpiry : updateExpession),
              // The change wrote this row itself, with the stamp it gave the
              // item, but from the item as read before it committed. A write
              // with an earlier stamp can commit in between: the row then
              // lacks it, so it takes the item's data at the same stamp.
              ...(copies.brought.has(copyKey(item)) && {
                ConditionExpression: '#updatedAt <= :updatedAt AND #RPK = :RPK',
              }),
            };

            // A transaction can be writing the same row, such as one that
            // removes a relationship.
            return retryOnConflict(() =>
              dynamodbClient.updateItem(updateParams),
            );
          });

          const results = await Promise.allSettled(updatePromises);
          errorContext.results = results;
          // errorContext is logged below.
          assertWritten(results);
        }

        if (record.eventName === 'REMOVE') {
          const removedKeys = record.dynamodb?.Keys || {};
          const isMetadata = removedKeys.SK.S?.startsWith('#METADATA#');
          const isMutual =
            removedKeys.PK.S?.startsWith('MUTUAL#') && isMetadata;
          const isEntity = isMetadata && !isMutual;

          if (!isEntity && !isMutual) {
            continue;
          }

          // default query settings
          let targetRPK = 'R1PK';
          let targetIndexName: string = ENTITY_REPLICATION_INDEX;

          if (isMutual) {
            targetRPK = 'R2PK';
            targetIndexName = MUTUAL_REPLICATION_INDEX;
          }

          const listedItems = await queryAll(dynamodbClient, {
            TableName,
            IndexName: targetIndexName,
            KeyConditionExpression: '#RPK = :RPK',
            ExpressionAttributeNames: { '#RPK': targetRPK },
            ExpressionAttributeValues: { ':RPK': removedKeys.PK },
          });

          const linkKeys = isMutual
            ? mutualLinkKeys(record.dynamodb?.OldImage)
            : [];
          // Not a failure: a retry gets the same record.
          if (isMutual ? !linkKeys.length : !record.dynamodb?.OldImage) {
            console.warn(
              `Replication: ${removedKeys.PK.S} was removed, but its stream record has no old image, so ${isMutual ? 'its rows under its entities' : 'rows of its unique values and search words'} may be left behind. The table's stream must be NEW_AND_OLD_IMAGES.`,
            );
          }

          const itemsToDelete = withMissing(listedItems, [
            ...searchRowsToReplicate(container, record),
            ...linkKeys,
            ...(isEntity
              ? entityCopyKeys(container, record, removedKeys.PK.S as string)
                  .keys
              : []),
          ]);

          // The rows of an entity now under the id stay. A copy holds the
          // createdAt of the entity it was written for. A link under a related
          // entity holds the linked entity's as entityCreatedAt, or, made
          // before links kept it, was made at or after the entity was. Without
          // an entity under the id, every row goes, as before.
          const since =
            isEntity && !isWebSocketRecord(removedKeys.PK.S)
              ? await recreatedAt(dynamodbClient, TableName, removedKeys)
              : undefined;
          const isRecreatedLink = (item?: Record<string, AttributeValue>) =>
            since !== undefined &&
            (item?.entityCreatedAt !== undefined
              ? item.entityCreatedAt.S === since
              : item?.createdAt?.S !== undefined && item.createdAt.S >= since);

          // The relationships of a removed entity go with it. The index
          // doesn't say which they are, so that's read from the entity's row
          // under each related entity.
          const linkRows =
            isEntity && !isWebSocketRecord(removedKeys.PK.S)
              ? itemsToDelete.filter(
                  ({ PK, SK }) =>
                    SK.S === removedKeys.PK.S && !PK.S?.startsWith('LIST#'),
                )
              : [];
          const mutualPks = await Promise.all(
            linkRows.map(async ({ PK, SK }) => {
              const { Item } = await dynamodbClient.getItem({
                TableName,
                Key: { PK, SK },
                ConsistentRead: true,
                ProjectionExpression:
                  'R1PK, R2PK, #createdAt, #entityCreatedAt',
                ExpressionAttributeNames: {
                  '#createdAt': 'createdAt',
                  '#entityCreatedAt': 'entityCreatedAt',
                },
              });
              // A relationship of the entity now under the id stays.
              return Item?.R1PK?.S === removedKeys.PK.S &&
                !isRecreatedLink(Item)
                ? Item?.R2PK?.S
                : undefined;
            }),
          );
          // Before the rows, which a retry needs to find them again.
          await Promise.all(
            [...new Set(mutualPks)]
              .filter((pk) => pk?.startsWith('MUTUAL#'))
              .map((pk) =>
                dynamodbClient.deleteItem({
                  TableName,
                  Key: { PK: { S: pk as string }, SK: { S: '#METADATA#' } },
                }),
              ),
          );

          // Found through the index, which can lag: a row only while it still
          // belongs to the removed item. A UNIQUE# row freed by the delete
          // may already be another entity's, and must stay theirs. With an
          // entity under the id, not a row of its: a link (it has R2PK) as
          // in isRecreatedLink, a copy unless its createdAt is the entity's.
          // A comparison with a missing value is false, so such a row goes.
          // A delete that meets a transaction isn't tried again here: that can
          // be the entity being created again, after `since` was read. The
          // record fails, and its retry reads `since` again.
          const replicaDeletes = itemsToDelete.map((item) =>
            dynamodbClient.deleteItem({
              TableName,
              Key: {
                PK: item.PK,
                SK: item.SK,
              },
              ConditionExpression:
                since === undefined
                  ? '#RPK = :RPK'
                  : `#RPK = :RPK AND NOT (${RECREATED_ROW})`,
              ExpressionAttributeNames: {
                '#RPK': targetRPK,
                ...(since !== undefined && {
                  '#R2PK': 'R2PK',
                  '#createdAt': 'createdAt',
                  '#entityCreatedAt': 'entityCreatedAt',
                }),
              },
              ExpressionAttributeValues: {
                ':RPK': removedKeys.PK,
                ...(since !== undefined && { ':since': { S: since } }),
              },
            }),
          );
          const deleteResults = await Promise.allSettled(replicaDeletes);
          errorContext.deleteResults = deleteResults;
          // errorContext is logged below.
          assertWritten(deleteResults);
        }
      } catch (error) {
        console.error('====REPLICATION_ERROR', forLog(error));
        console.log(
          '====REPLICATION_ERROR errorContext',
          jsonForLog(errorContext),
        );

        // Lambda retries the batch from the earliest failure, so the records
        // after it run again, in order, which is safe. They still run now: if
        // this one keeps failing until its retries run out, Lambda can give
        // up on them along with it.
        batchItemFailures.push({
          itemIdentifier: record.dynamodb?.SequenceNumber || '',
        });
      }
    }

    return { batchItemFailures };
  };
