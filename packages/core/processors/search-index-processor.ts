import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { type Entity as EntityType, searchConfigHash } from '@monorise/base';
import type { Context } from 'aws-lambda';
import { NOT_INDEXED } from '../data/Search';
import type { DependencyContainer } from '../services/DependencyContainer';

export { searchRowsToReplicate, syncSearchIndex } from './search-index-sync';

export type SearchReindexEvent =
  // Sent on deploy: starts a reindex for each indexed type whose index wasn't
  // built for its current config, or for every indexed type with `force`. Also
  // deletes the rows of a type that's no longer indexed.
  | { action: 'start'; force?: boolean }
  | {
      action: 'reindex';
      entityType: EntityType;
      configHash: string;
      // Set once every entity's rows are written: `lastKey` is then a page of
      // the rows, checked for those that shouldn't be there.
      sweep?: boolean;
      lastKey?: string;
      // Times the page at `lastKey` has failed in a row.
      failures?: number;
    };

// Leave time to hand the rest over before the Lambda times out.
const HANDOVER_MS = 2 * 60 * 1000;
const PAGE_SIZE = 100;
// Entities reindexed at once. Each makes up to `maxWords` writes, so this
// bounds the burst the table sees.
const CONCURRENCY = 25;
// A page may fail this many times in a row, retried after a growing wait,
// before the reindex gives up and fails.
const MAX_FAILURES = 3;
const RETRY_WAIT_MS = 5000;

// How long after a start its first page waits. A replicator from before the
// deploy, with the previous config, can still be running a batch, for up to
// its 60 second timeout, and write rows by that config. An earlier reindex
// can be halfway a page. Shorter than HANDOVER_MS, so there's time to wait.
const SETTLE_MS = 90 * 1000;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let lambdaClient: LambdaClient | undefined;
const invokeSelf = async (event: SearchReindexEvent) => {
  lambdaClient ??= new LambdaClient();
  await lambdaClient.send(
    new InvokeCommand({
      FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify(event)),
    }),
  );
};

/**
 * Builds the search index for entities that existed before their `search`
 * config did, or before it changed: writes the rows each entity should have,
 * then deletes the type's rows that shouldn't be there. Search scans every
 * entity until a type is marked ready. Runs as one invocation per entity type, each handing the
 * rest of its type to a new invocation when it runs low on time. Rows are
 * only listed here: each entity is read again before its rows are written.
 *
 * A page that fails is retried by a new invocation from the same page. Once
 * it has failed MAX_FAILURES times in a row the invocation throws, so the
 * function's error alarm fires; the type keeps scanning until a forced start
 * or a config change rebuilds it.
 */
export const handler =
  (container: DependencyContainer, invoke = invokeSelf, pause = wait) =>
  async (
    event: SearchReindexEvent,
    context?: Pick<Context, 'getRemainingTimeInMillis'>,
  ) => {
    const { searchRepository, entityRepository } = container;

    if (event.action === 'start') {
      const indexed = searchRepository.indexedEntityTypes();

      const states = await searchRepository.listIndexStates();

      // The rows of a type without `search` are no longer kept current, or
      // removed with their entity. So they go, and if the type is indexed
      // again later, its index is rebuilt in full. Found by their markers: the
      // type itself may be gone from the config.
      for (const name of states.keys()) {
        const entityType = name as unknown as EntityType;
        if (indexed.includes(entityType)) continue;

        await searchRepository.markIndexBuilding(entityType, NOT_INDEXED);
        await invoke({
          action: 'reindex',
          entityType,
          configHash: NOT_INDEXED,
          sweep: true,
        });
      }

      for (const entityType of indexed) {
        const config = searchRepository.searchConfig(entityType);
        if (!config) continue;

        const configHash = searchConfigHash(config);
        const state = states.get(`${entityType}`);
        if (
          !event.force &&
          state?.state === 'ready' &&
          state.configHash === configHash
        ) {
          continue;
        }

        await searchRepository.markIndexBuilding(entityType, configHash);
        await invoke({ action: 'reindex', entityType, configHash });
      }
      return;
    }

    const { entityType, configHash } = event;
    const config = searchRepository.searchConfig(entityType);
    const ownHash = config ? searchConfigHash(config) : NOT_INDEXED;

    let { lastKey, sweep = false, failures = 0 } = event;
    const handOver = (next?: { failures: number }) =>
      invoke({
        action: 'reindex',
        entityType,
        configHash,
        ...(sweep && { sweep }),
        ...(lastKey && { lastKey }),
        ...next,
      });

    for (;;) {
      let done = false;
      try {
        // Another deploy can change the config while this one's reindex runs,
        // whose config is that of its own deploy. It would delete rows the
        // new config needs.
        let state = await searchRepository.getIndexState(entityType);
        const unsettled =
          Date.parse(state?.updatedAt ?? '') + SETTLE_MS - Date.now();
        if (unsettled > 0) {
          await pause(unsettled);
          state = await searchRepository.getIndexState(entityType);
        }
        if (configHash !== ownHash || state?.configHash !== configHash) {
          console.log('[SEARCH_REINDEX] superseded, stopping', { entityType });
          return;
        }

        if (sweep) {
          lastKey = await searchRepository.sweepRows(
            entityType,
            config,
            lastKey,
            async () =>
              (await searchRepository.getIndexState(entityType))?.configHash ===
              configHash,
          );
          done = !lastKey;
        } else if (config) {
          const page = await entityRepository.listEntities({
            entityType,
            limit: PAGE_SIZE,
            options: { lastKey },
          });
          for (let i = 0; i < page.items.length; i += CONCURRENCY) {
            await Promise.all(
              page.items
                .slice(i, i + CONCURRENCY)
                .map((entity) =>
                  searchRepository.reindexEntity(
                    entityType,
                    entity.entityId as string,
                    config,
                  ),
                ),
            );
          }
          lastKey = page.lastKey;
          // After the rows are written, so it also catches one written for an
          // entity that was changed or deleted meanwhile.
          sweep = !lastKey;
        }
        failures = 0;
      } catch (err) {
        failures++;
        const details = { entityType, sweep, lastKey, failures, err };
        if (failures >= MAX_FAILURES) {
          console.error(
            '[SEARCH_REINDEX] giving up: search scans until rebuilt',
            details,
          );
          throw err;
        }

        console.warn('[SEARCH_REINDEX] page failed, retrying', details);
        // Retried in a new invocation, so the retry gets a full timeout.
        await pause(RETRY_WAIT_MS * 2 ** (failures - 1));
        await handOver({ failures });
        return;
      }

      if (done) break;
      if (context && context.getRemainingTimeInMillis() < HANDOVER_MS) {
        await handOver();
        return;
      }
    }

    if (!config) {
      await searchRepository.clearIndexState(entityType);
      console.log('[SEARCH_REINDEX] rows deleted', { entityType });
      return;
    }
    const ready = await searchRepository.markIndexReady(entityType, configHash);
    console.log('[SEARCH_REINDEX] done', { entityType, ready });
  };
