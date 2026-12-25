import {
  ConditionalCheckFailedException,
  type DynamoDB,
  type QueryCommandInput,
} from '@aws-sdk/client-dynamodb';
import type {
  AttributeValue,
  _Record as DynamoDBStreamEvent,
} from '@aws-sdk/client-dynamodb-streams';
import type { DynamoDBBatchItemFailure } from 'aws-lambda';
import {
  ENTITY_REPLICATION_INDEX,
  MUTUAL_REPLICATION_INDEX,
} from '../configs/service.config';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import type { DependencyContainer } from '../services/DependencyContainer';
import {
  searchRowsToReplicate,
  syncSearchIndex,
} from './search-index-processor';
import { forLog } from '../helpers/debug';

/** Every item the query matches, from all of its pages. */
const queryAll = async (dynamodbClient: DynamoDB, query: QueryCommandInput) => {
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

/** `items`, and those of `others` that aren't among them. */
const withMissing = (
  items: Record<string, AttributeValue>[],
  others: Record<string, AttributeValue>[],
) => {
  const key = ({ PK, SK }: Record<string, AttributeValue>) =>
    JSON.stringify([PK?.S, SK?.S]);
  const found = new Set(items.map(key));
  return [...items, ...others.filter((other) => !found.has(key(other)))];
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

          // default variables
          let targetRPK = 'R1PK';
          const targetData = 'data';
          let targetIndexName = ENTITY_REPLICATION_INDEX;
          const targetUpdatedAt = 'updatedAt';

          let queryExpression: {
            FilterExpression?: string;
            ExpressionAttributeNames: Record<string, string>;
            ExpressionAttributeValues: Record<string, AttributeValue>;
          } = {
            FilterExpression: `#${targetUpdatedAt} < :${targetUpdatedAt}`,
            ExpressionAttributeNames: {
              [`#${targetRPK}`]: targetRPK,
              [`#${targetUpdatedAt}`]: targetUpdatedAt,
            },
            ExpressionAttributeValues: {
              [`:${targetRPK}`]: modifiedItem.PK,
              [`:${targetUpdatedAt}`]: modifiedItem.updatedAt,
            },
          };

          const updateExpession: {
            ConditionExpression: string;
            UpdateExpression: string;
            ExpressionAttributeNames: Record<string, string>;
            ExpressionAttributeValues: Record<string, AttributeValue>;
          } = {
            // A relationship row written by an older version has R2SK, which
            // keeps it in MUTUAL_REPLICATION_INDEX for nothing. No entity
            // copy needs it, so it goes with the next refresh.
            UpdateExpression: `SET #${targetUpdatedAt} = :${targetUpdatedAt}, #${targetData} = :${targetData}${isEntity ? ' REMOVE R2SK' : ''}`,
            ConditionExpression: `#${targetUpdatedAt} < :${targetUpdatedAt}`,
            ExpressionAttributeNames: {
              [`#${targetData}`]: targetData,
              [`#${targetUpdatedAt}`]: targetUpdatedAt,
            },
            ExpressionAttributeValues: {
              [`:${targetData}`]: modifiedItem.data,
              [`:${targetUpdatedAt}`]: modifiedItem.updatedAt,
            },
          };

          if (isMutual) {
            targetRPK = 'R2PK';
            targetIndexName = MUTUAL_REPLICATION_INDEX;

            // condition to only replicate to mutualAsEntity
            queryExpression = {
              FilterExpression: `${queryExpression.FilterExpression} AND #SK = :metadata`, // to replicate to mutualAsEntity only
              ExpressionAttributeNames: {
                '#SK': 'SK',
                [`#${targetRPK}`]: targetRPK,
                [`#${targetUpdatedAt}`]: targetUpdatedAt,
              },
              ExpressionAttributeValues: {
                ':metadata': { S: '#METADATA#' },
                [`:${targetRPK}`]: modifiedItem.PK,
                [`:${targetUpdatedAt}`]: modifiedItem.mutualUpdatedAt,
              },
            };

            updateExpession.ExpressionAttributeValues = {
              [`:${targetData}`]: modifiedItem.mutualData,
              [`:${targetUpdatedAt}`]: modifiedItem.mutualUpdatedAt,
            };
          }

          errorContext.queryExpression = queryExpression;
          errorContext.updateExpession = updateExpession;

          // retrieve all to be replicated items
          const listedItems = await queryAll(dynamodbClient, {
            TableName,
            IndexName: targetIndexName,
            KeyConditionExpression: `#${targetRPK} = :${targetRPK}`,
            ...queryExpression,
          });
          const toBeReplicatedItems = withMissing(
            listedItems,
            searchRowsToReplicate(container, record),
          );
          errorContext.toBeReplicatedItems = toBeReplicatedItems;

          const updatePromises = toBeReplicatedItems.map((item) => {
            const updateParams = {
              TableName,
              Key: {
                PK: item.PK,
                SK: item.SK,
              },
              ...updateExpession,
            };

            return dynamodbClient.updateItem(updateParams);
          });

          const results = await Promise.allSettled(updatePromises);
          errorContext.results = results;

          if (
            results.some(
              (result) =>
                result.status === 'rejected' &&
                !(result.reason instanceof ConditionalCheckFailedException),
            )
          ) {
            throw new StandardError(
              StandardErrorCode.REPLICATION_ERROR,
              'Replication error',
              null,
              errorContext,
            );
          }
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
            KeyConditionExpression: `#${targetRPK} = :${targetRPK}`,
            ExpressionAttributeNames: {
              [`#${targetRPK}`]: targetRPK,
            },
            ExpressionAttributeValues: {
              [`:${targetRPK}`]: removedKeys.PK,
            },
          });

          const linkKeys = isMutual
            ? mutualLinkKeys(record.dynamodb?.OldImage)
            : [];
          // Not a failure: a retry gets the same record.
          if (isMutual && !linkKeys.length) {
            console.warn(
              `Replication: ${removedKeys.PK.S} was removed, but its stream record has no old image naming its entities, so its rows under them may be left behind. The table's stream must be NEW_AND_OLD_IMAGES.`,
            );
          }

          const itemsToDelete = withMissing(listedItems, [
            ...searchRowsToReplicate(container, record),
            ...linkKeys,
          ]);

          const mutualsToDelete = Array.from(
            new Set(
              itemsToDelete
                .filter((item) => item.R2PK?.S?.startsWith('MUTUAL#'))
                .map((filteredItem) => filteredItem.R2PK?.S),
            ),
          );
          // Found through the index, which can lag: a row only while it still
          // belongs to the removed item. A UNIQUE# row freed by the delete
          // may already be another entity's, and must stay theirs.
          const replicaDeletes = itemsToDelete.map((item) =>
            dynamodbClient.deleteItem({
              TableName,
              Key: {
                PK: item.PK,
                SK: item.SK,
              },
              ConditionExpression: '#RPK = :RPK',
              ExpressionAttributeNames: { '#RPK': targetRPK },
              ExpressionAttributeValues: { ':RPK': removedKeys.PK },
            }),
          );
          const mutualDeletes = mutualsToDelete.flatMap((mutual) =>
            mutual
              ? [
                  dynamodbClient.deleteItem({
                    TableName,
                    Key: { PK: { S: mutual }, SK: { S: '#METADATA#' } },
                  }),
                ]
              : [],
          );

          const deleteResults = await Promise.allSettled([
            ...replicaDeletes,
            ...mutualDeletes,
          ]);
          errorContext.deleteResults = deleteResults;

          if (
            deleteResults.some(
              (result) =>
                result.status === 'rejected' &&
                !(result.reason instanceof ConditionalCheckFailedException),
            )
          ) {
            throw new StandardError(
              StandardErrorCode.REPLICATION_ERROR,
              'Replication error',
              null,
              errorContext,
            );
          }
        }
      } catch (error) {
        console.error('====REPLICATION_ERROR', forLog(error));
        console.log(
          '====REPLICATION_ERROR errorContext',
          JSON.stringify(forLog(errorContext), null, 2),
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
