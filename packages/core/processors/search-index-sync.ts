import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { _Record as DynamoDBStreamEvent } from '@aws-sdk/client-dynamodb-streams';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { type Entity as EntityType, indexedWords } from '@monorise/base';
import { Entity } from '../data/Entity';
import type { DependencyContainer } from '../services/DependencyContainer';

// The search index's upkeep from stream records, used by the replication
// processor. Apart from the reindex handler, so the replicator's bundle
// doesn't carry the reindex's Lambda client.

/**
 * Keeps an entity's search rows in line with its data, from a stream record
 * of its #METADATA# row. Only words that came or went are written: the
 * replication processor refreshes the data on the rest, and deletes them all
 * when the entity is removed.
 */
export async function syncSearchIndex(
  container: DependencyContainer,
  record: DynamoDBStreamEvent,
): Promise<void> {
  if (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY') return;

  const newImage = record.dynamodb?.NewImage as
    | Record<string, AttributeValue>
    | undefined;
  if (
    !newImage?.SK?.S?.startsWith('#METADATA#') ||
    newImage.PK?.S?.startsWith('MUTUAL#')
  ) {
    return;
  }

  const entity = Entity.fromItem(newImage);
  const config = container.searchRepository.searchConfig(entity.entityType);
  if (!config) return;

  const oldImage = record.dynamodb?.OldImage as
    | Record<string, AttributeValue>
    | undefined;
  const previous = oldImage
    ? indexedWords(unmarshall(oldImage).data, config)
    : [];
  const words = indexedWords(entity.data as Record<string, unknown>, config);

  await container.searchRepository.writeRows(
    entity,
    words.filter((word) => !previous.includes(word)),
    previous.filter((word) => !words.includes(word)),
  );
}

/**
 * The keys of the search rows a change to an entity has to update, those of
 * the words it kept, or that its removal has to delete. They aren't in the
 * replication index. A row of a word from an earlier search config isn't
 * among them: the reindex for the current one deletes it.
 */
export function searchRowsToReplicate(
  container: DependencyContainer,
  record: DynamoDBStreamEvent,
): Record<string, AttributeValue>[] {
  const oldImage = record.dynamodb?.OldImage as
    | Record<string, AttributeValue>
    | undefined;
  if (
    !oldImage?.SK?.S?.startsWith('#METADATA#') ||
    oldImage.PK?.S?.startsWith('MUTUAL#')
  ) {
    return [];
  }

  const { entityType, entityId, data } = Entity.fromItem(oldImage);
  const config = container.searchRepository.searchConfig(entityType);
  if (!config) return [];

  let words = indexedWords(data as Record<string, unknown>, config);
  if (record.eventName === 'MODIFY') {
    const newImage = record.dynamodb?.NewImage as
      | Record<string, AttributeValue>
      | undefined;
    const current = newImage
      ? indexedWords(unmarshall(newImage).data, config)
      : [];
    words = words.filter((word) => current.includes(word));
  }

  return words.map((word) =>
    container.searchRepository.rowKeys(entityType, entityId as string, word),
  );
}
