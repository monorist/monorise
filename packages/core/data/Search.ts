import { withDefaults } from '../helpers/stored-defaults';
import {
  type AttributeValue,
  ConditionalCheckFailedException,
  type DynamoDB,
  type WriteRequest,
} from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import {
  type Entity as EntityType,
  type ResolvedSearchConfig,
  type SearchSettings,
  indexedWords,
  matchesSearch,
  planSearch,
  resolveSearchConfig,
  searchConfigHash,
} from '@monorise/base';
import type { EntityConfigs } from '../helpers/entity-config';
import { Entity, type EntityRepository } from './Entity';

// One marker row per entity type records which config its index was built
// for. Its SK isn't #METADATA#, so stream processors skip it.
const INDEX_STATE_PK = '#SEARCH#';

// Stands in for a config hash in the marker of a type that no longer has a
// `search` config, while its rows are being deleted.
export const NOT_INDEXED = 'not-indexed';

const BATCH_WRITE_LIMIT = 25;
const BATCH_GET_LIMIT = 100;
const MAX_BATCH_RETRIES = 8;

const backOff = (attempt: number) =>
  new Promise((resolve) =>
    setTimeout(resolve, Math.min(1000, 50 * 2 ** attempt)),
  );

type IndexState = { state?: string; configHash?: string; updatedAt?: string };

const toIndexState = (item: Record<string, AttributeValue>): IndexState => ({
  state: item.state?.S,
  configHash: item.configHash?.S,
  updatedAt: item.updatedAt?.S,
});

const ignoreConditionFailed = (err: unknown) => {
  if (!(err instanceof ConditionalCheckFailedException)) throw err;
};

/**
 * Word index for entities configured with `search`. Each word an entity is
 * indexed by is a copy of the entity at PK `SEARCH#<type>`, SK
 * `<word>#<entityId>`. The replication processor works out an entity's rows
 * from its words, to keep their data current and remove them with the entity.
 * So they have no R1SK, which keeps them out of the replication index. R1PK
 * names the entity they belong to.
 */
export class SearchRepository {
  // Entity types whose index matched the config, once seen. The config is
  // fixed for the life of a Lambda instance, so this never goes stale.
  private readyTypes = new Set<string>();

  constructor(
    private readonly EntityConfig: EntityConfigs,
    private readonly TABLE_NAME: string,
    private readonly dynamodbClient: DynamoDB,
    private readonly entityRepository: EntityRepository,
    private readonly searchDefaults?: SearchSettings,
  ) {}

  /** The resolved `search` config, or undefined if the type isn't indexed. */
  searchConfig(entityType: EntityType): ResolvedSearchConfig | undefined {
    const search = this.EntityConfig[entityType]?.search;
    return search
      ? resolveSearchConfig(search, this.searchDefaults)
      : undefined;
  }

  indexedEntityTypes(): EntityType[] {
    return (Object.keys(this.EntityConfig) as unknown as EntityType[]).filter(
      (entityType) => this.EntityConfig[entityType]?.search,
    );
  }

  /** The key of the entity's row for `word`. */
  rowKeys(entityType: EntityType, entityId: string, word: string) {
    return {
      PK: { S: `SEARCH#${entityType}` },
      SK: { S: `${word}#${entityId}` },
    };
  }

  private searchRow<T extends EntityType>(entity: Entity<T>, word: string) {
    return {
      ...entity.toItem(),
      ...this.rowKeys(entity.entityType, entity.entityId as string, word),
      R1PK: entity.keys().PK,
    };
  }

  /** Puts a row for each word in `add` and deletes the rows in `remove`. */
  async writeRows<T extends EntityType>(
    entity: Entity<T>,
    add: string[],
    remove: string[],
  ): Promise<void> {
    const entityId = entity.entityId as string;
    const requests: WriteRequest[] = [
      ...add.map((word) => ({
        PutRequest: { Item: this.searchRow(entity, word) },
      })),
      ...remove.map((word) => ({
        DeleteRequest: {
          Key: this.rowKeys(entity.entityType, entityId, word),
        },
      })),
    ];

    for (let i = 0; i < requests.length; i += BATCH_WRITE_LIMIT) {
      let batch = requests.slice(i, i + BATCH_WRITE_LIMIT);
      for (let attempt = 0; batch.length; attempt++) {
        if (attempt > 0) await backOff(attempt);
        const resp = await this.dynamodbClient.batchWriteItem({
          RequestItems: { [this.TABLE_NAME]: batch },
        });
        batch = resp.UnprocessedItems?.[this.TABLE_NAME] ?? [];
        if (batch.length && attempt === MAX_BATCH_RETRIES) {
          throw new Error(
            `Search index: ${batch.length} writes still unprocessed for ${entity.entityType}#${entityId}`,
          );
        }
      }
    }
  }

  /** Reads `attributes` of the items at `keys`, leaving out any not there. */
  private async batchGet(
    keys: Record<string, AttributeValue>[],
    attributes: string[],
    ConsistentRead = false,
  ): Promise<Record<string, AttributeValue>[]> {
    const items: Record<string, AttributeValue>[] = [];
    for (let i = 0; i < keys.length; i += BATCH_GET_LIMIT) {
      let batch = keys.slice(i, i + BATCH_GET_LIMIT);
      for (let attempt = 0; batch.length; attempt++) {
        if (attempt > 0) await backOff(attempt);
        const resp = await this.dynamodbClient.batchGetItem({
          RequestItems: {
            [this.TABLE_NAME]: {
              Keys: batch,
              ConsistentRead,
              ProjectionExpression: attributes.map((_, n) => `#a${n}`).join(),
              ExpressionAttributeNames: Object.fromEntries(
                attributes.map((name, n) => [`#a${n}`, name]),
              ),
            },
          },
        });
        items.push(...(resp.Responses?.[this.TABLE_NAME] ?? []));
        batch = resp.UnprocessedKeys?.[this.TABLE_NAME]?.Keys ?? [];
        // Never taken for missing: the sweep deletes the rows of those.
        if (batch.length && attempt === MAX_BATCH_RETRIES) {
          throw new Error(
            `Search index: ${batch.length} reads still unprocessed`,
          );
        }
      }
    }
    return items;
  }

  async getIndexState(entityType: EntityType): Promise<IndexState | undefined> {
    const resp = await this.dynamodbClient.getItem({
      TableName: this.TABLE_NAME,
      Key: { PK: { S: INDEX_STATE_PK }, SK: { S: `${entityType}` } },
      // A reindex stops if this isn't what it was started with.
      ConsistentRead: true,
    });
    return resp.Item && toIndexState(resp.Item);
  }

  /** Every type with a marker, those no longer in the config included. */
  async listIndexStates(): Promise<Map<string, IndexState>> {
    const resp = await this.dynamodbClient.query({
      TableName: this.TABLE_NAME,
      KeyConditionExpression: 'PK = :PK',
      ExpressionAttributeValues: { ':PK': { S: INDEX_STATE_PK } },
      ConsistentRead: true,
    });
    return new Map(
      (resp.Items ?? []).map((item) => [
        item.SK.S as string,
        toIndexState(item),
      ]),
    );
  }

  async markIndexBuilding(
    entityType: EntityType,
    configHash: string,
  ): Promise<void> {
    await this.dynamodbClient.putItem({
      TableName: this.TABLE_NAME,
      Item: {
        PK: { S: INDEX_STATE_PK },
        SK: { S: `${entityType}` },
        state: { S: 'building' },
        configHash: { S: configHash },
        updatedAt: { S: new Date().toISOString() },
      },
    });
  }

  /**
   * Marks the index ready, unless a newer reindex has taken over since: its
   * config hash replaces this one when it starts.
   */
  async markIndexReady(
    entityType: EntityType,
    configHash: string,
  ): Promise<boolean> {
    try {
      await this.dynamodbClient.updateItem({
        TableName: this.TABLE_NAME,
        Key: { PK: { S: INDEX_STATE_PK }, SK: { S: `${entityType}` } },
        UpdateExpression: 'SET #state = :ready, #updatedAt = :now',
        ConditionExpression: '#configHash = :configHash',
        ExpressionAttributeNames: {
          '#state': 'state',
          '#updatedAt': 'updatedAt',
          '#configHash': 'configHash',
        },
        ExpressionAttributeValues: {
          ':ready': { S: 'ready' },
          ':now': { S: new Date().toISOString() },
          ':configHash': { S: configHash },
        },
      });
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }

  /** Whether the index was fully built for the current config. */
  async isIndexReady(
    entityType: EntityType,
    config: ResolvedSearchConfig,
  ): Promise<boolean> {
    if (this.readyTypes.has(`${entityType}`)) return true;

    const state = await this.getIndexState(entityType);
    const ready =
      state?.state === 'ready' && state.configHash === searchConfigHash(config);
    if (ready) this.readyTypes.add(`${entityType}`);

    return ready;
  }

  /**
   * Deletes the marker of a type that's no longer indexed, unless it is again:
   * a reindex has then replaced it.
   */
  async clearIndexState(entityType: EntityType): Promise<void> {
    await this.dynamodbClient
      .deleteItem({
        TableName: this.TABLE_NAME,
        Key: { PK: { S: INDEX_STATE_PK }, SK: { S: `${entityType}` } },
        ConditionExpression: '#configHash = :configHash',
        ExpressionAttributeNames: { '#configHash': 'configHash' },
        ExpressionAttributeValues: { ':configHash': { S: NOT_INDEXED } },
      })
      .catch(ignoreConditionFailed);
  }

  /**
   * Writes the rows an entity should have by its current data and config, and
   * doesn't. It runs alongside the stream, which may write a newer version of
   * the same rows, so each write only goes through over an older copy.
   *
   * Rows it shouldn't have are left for `sweepRows`.
   */
  async reindexEntity(
    entityType: EntityType,
    entityId: string,
    config: ResolvedSearchConfig,
  ): Promise<void> {
    const resp = await this.dynamodbClient.getItem({
      TableName: this.TABLE_NAME,
      Key: new Entity(entityType, entityId).keys(),
      ConsistentRead: true,
    });
    if (!resp.Item) return;

    const entity = Entity.fromItem(resp.Item);
    const updatedAt = entity.updatedAt as string;
    const rows = indexedWords(
      entity.data as Record<string, unknown>,
      config,
    ).map((word) => this.searchRow(entity, word));
    // A write that isn't needed costs far more than this read.
    const current = new Set(
      (
        await this.batchGet(
          rows.map(({ PK, SK }) => ({ PK, SK })),
          ['SK', 'updatedAt'],
        )
      )
        .filter((row) => (row.updatedAt?.S ?? '') >= updatedAt)
        .map((row) => row.SK.S),
    );

    await Promise.all(
      rows
        .filter((row) => !current.has(row.SK.S))
        .map((Item) =>
          this.dynamodbClient
            .putItem({
              TableName: this.TABLE_NAME,
              Item,
              ConditionExpression:
                'attribute_not_exists(PK) OR #updatedAt < :updatedAt',
              ExpressionAttributeNames: { '#updatedAt': 'updatedAt' },
              ExpressionAttributeValues: { ':updatedAt': { S: updatedAt } },
            })
            .catch(ignoreConditionFailed),
        ),
    );
  }

  /**
   * Reads one page of a type's rows and deletes those that shouldn't be there:
   * of a word its entity isn't indexed by, or of an entity that's gone.
   * Without a `config`, that's all of them. Returns where the next page
   * starts, if there is one.
   *
   * The replication processor finds rows by the words of the config it runs
   * with, so it can't reach those of an earlier one. Nothing about a row says
   * so either, hence the check against its entity.
   *
   * `isCurrent` is asked right before deleting: a page read for a config that
   * has been replaced since is left alone.
   */
  async sweepRows(
    entityType: EntityType,
    config: ResolvedSearchConfig | undefined,
    lastKey?: string,
    isCurrent: () => Promise<boolean> = async () => true,
  ): Promise<string | undefined> {
    const PK = { S: `SEARCH#${entityType}` };
    const page = await this.dynamodbClient.query({
      TableName: this.TABLE_NAME,
      KeyConditionExpression: '#PK = :PK',
      ProjectionExpression: '#SK, #updatedAt',
      ExpressionAttributeNames: {
        '#PK': 'PK',
        '#SK': 'SK',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: { ':PK': PK },
      ConsistentRead: true,
      Limit: BATCH_GET_LIMIT,
      ...(lastKey && { ExclusiveStartKey: { PK, SK: { S: lastKey } } }),
    });
    const rows = (page.Items ?? []).map(({ SK, updatedAt }) => {
      // Words are only letters and digits. An ID from before IDs were checked
      // may hold a `#`.
      const [word, ...id] = (SK.S as string).split('#');
      return { SK, updatedAt, word, entityId: id.join('#') };
    });

    // Read after the rows, so an entity these rows were written for is there.
    const entities = new Map(
      config
        ? (
            await this.batchGet(
              [...new Set(rows.map((row) => row.entityId))].map((entityId) =>
                new Entity(entityType, entityId).keys(),
              ),
              ['PK', 'data', 'updatedAt'],
              true,
            )
          ).map((item) => [
            item.PK.S,
            {
              updatedAt: item.updatedAt,
              words: indexedWords(unmarshall({ data: item.data }).data, config),
            },
          ])
        : [],
    );

    const entityOf = (entityId: string) =>
      entities.get(`${entityType}#${entityId}`);
    const unwanted = rows.filter(
      ({ word, entityId }) => !entityOf(entityId)?.words.includes(word),
    );
    if (unwanted.length && (await isCurrent())) {
      await Promise.all(
        unwanted.map(({ SK, updatedAt, entityId }) =>
          this.dynamodbClient
            .deleteItem({
              TableName: this.TABLE_NAME,
              Key: { PK, SK },
              // The stream may have written it again since, for a newer change.
              ConditionExpression: '#updatedAt <= :updatedAt',
              ExpressionAttributeNames: { '#updatedAt': 'updatedAt' },
              ExpressionAttributeValues: {
                ':updatedAt': entityOf(entityId)?.updatedAt ?? updatedAt,
              },
            })
            .catch(ignoreConditionFailed),
        ),
      );
    }

    return page.LastEvaluatedKey?.SK.S;
  }

  private async lookUp<T extends EntityType>(
    entityType: T,
    anchor: string,
  ): Promise<Entity<T>[]> {
    const items: Record<string, AttributeValue>[] = [];
    let lastKey: Record<string, AttributeValue> | undefined;
    do {
      const resp = await this.dynamodbClient.query({
        TableName: this.TABLE_NAME,
        KeyConditionExpression: '#PK = :PK and begins_with(#SK, :SK)',
        ExpressionAttributeNames: { '#PK': 'PK', '#SK': 'SK' },
        ExpressionAttributeValues: {
          ':PK': { S: `SEARCH#${entityType}` },
          ':SK': { S: anchor },
        },
        ExclusiveStartKey: lastKey,
      });
      items.push(...(resp.Items ?? []));
      lastKey = resp.LastEvaluatedKey;
    } while (lastKey);

    return items.map((item) =>
      withDefaults(this.EntityConfig, Entity.fromItem<T>(item)),
    );
  }

  /**
   * Every entity matching `query`, newest first. Reads the rows of the
   * query's longest word, or scans every entity while the index is still
   * being built for the current config. Both give the same matches.
   *
   * There's no `totalCount`: counting every entity of the type would take
   * the scan the index avoids. `filteredCount` is the number of matches.
   */
  async searchEntities<T extends EntityType>(
    entityType: T,
    query: string,
  ): Promise<{
    items: Entity<T>[];
    totalCount?: undefined;
    filteredCount: number;
  }> {
    const config = this.searchConfig(entityType);
    const plan = config && planSearch(query, config.ignoreWords);
    if (!config || !plan?.anchor) {
      return { items: [], filteredCount: 0 };
    }

    const candidates = (await this.isIndexReady(entityType, config))
      ? await this.lookUp(entityType, plan.anchor)
      : (await this.entityRepository.listEntities<T>({ entityType })).items;

    const seen = new Set<string>();
    const items: Entity<T>[] = [];
    for (const entity of candidates) {
      const entityId = entity.entityId as string;
      if (seen.has(entityId)) continue;
      seen.add(entityId);
      if (matchesSearch(entity.data as Record<string, unknown>, plan, config)) {
        items.push(entity);
      }
    }
    // The order the list endpoint (and the scan) returns: newest ID first.
    items.sort((a, b) =>
      (a.entityId as string) < (b.entityId as string) ? 1 : -1,
    );

    return { items, filteredCount: items.length };
  }
}
