import { isDeepStrictEqual } from 'node:util';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type { Entity } from '@monorise/base';
import type { Context, SQSBatchItemFailure } from 'aws-lambda';
import { ulid } from 'ulid';
// import { EntityConfig } from '#/lambda-layer/monorise';
import { Entity as EntityRecord } from '../data/Entity';
import { Mutual } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import {
  type ProcessorEvent,
  deliveredRecords,
  parseSQSBusEvent,
  reportFailures,
} from '../helpers/event';
import { resolveAsEntity } from '../services/mutual.service';
import { refreshNewLinks } from '../services/refresh-new-links';
import type { DependencyContainer } from '../services/DependencyContainer';
import { EVENT } from '../types/event';
import { forLog, jsonForLog } from '../helpers/debug';

export type EventDetailBody = {
  mutualIds: string[];
  byEntityType: Entity;
  byEntityId: string;
  entityType: Entity;
  field: string;
  publishedAt: string;
  customContext?: Record<string, unknown>;
};

const processEntities = async (
  entityIds: string[],
  action: (id: string) => Promise<void>,
) => Promise.allSettled(entityIds.map(action));

// A write the event is too old to make: its conditions compare the link's
// mutualUpdatedAt with the event's time. A transaction cancelled for any
// other reason, such as another write to the same link at that moment, wrote
// nothing and has to be retried.
const isConditionFailed = (err: unknown) =>
  err instanceof TransactionCanceledException &&
  !!err.CancellationReasons?.some(
    ({ Code }) => Code === 'ConditionalCheckFailed',
  );

// An entity the event names doesn't exist, so no retry can link it: there's
// nothing left to do for it, as for an event that arrives out of order.
class EntityGone extends Error {}

// How long a lock outlives the worker that holds it. Lambda stops a worker
// at its deadline, so no worker still runs once its lock expires, and a
// retry of a timed-out worker's event can then take it.
const LOCK_MARGIN_SECONDS = 5;

export const handler =
  (container: DependencyContainer) =>
  async (
    ev: ProcessorEvent,
    context?: Pick<Context, 'getRemainingTimeInMillis'>,
  ) => {
    const batchItemFailures: SQSBatchItemFailure[] = [];
    const {
      entityRepository,
      mutualRepository,
      publishEvent,
      dynamodbClient,
      entityServiceLifeCycle,
    } = container;

    // An eventually consistent read can miss an entity just created, so one
    // is gone only once a strongly consistent read misses it too.
    const readEntity = async (
      type: Entity,
      id: string,
      reads: { consistentRead: boolean }[] = [
        { consistentRead: false },
        { consistentRead: true },
      ],
    ) => {
      for (const opts of reads) {
        try {
          return await entityRepository.getEntity(type, id, opts);
        } catch (err) {
          if (
            !(err instanceof StandardError) ||
            err.code !== StandardErrorCode.ENTITY_IS_UNDEFINED
          ) {
            throw err;
          }
        }
      }
      throw new EntityGone(`${type} ${id}`);
    };

    await Promise.allSettled(
      deliveredRecords(ev).map(async (record) => {
        const errorContext: Record<string, unknown> = {};
        // Set once this run holds the lock, to release only its own.
        let lockOwner: string | undefined;
        const body = parseSQSBusEvent<EventDetailBody>(record.body);
        const { detail } = body;
        const {
          mutualIds,
          byEntityType,
          byEntityId,
          entityType,
          field,
          publishedAt,
          customContext,
        } = detail;
        errorContext.body = body;
        // Not an error, but the only trace of a link that was asked for.
        const warnIfGone = (err: unknown) => {
          if (err instanceof EntityGone) {
            console.warn(
              '[monorise] Skipped relationships of an entity that does not exist:',
              { missing: err.message, byEntityType, byEntityId, field },
            );
          }
          throw err;
        };

        try {
          // Validate if mutual configuration exists
          const config =
            container.config.EntityConfig[byEntityType]?.mutual?.mutualFields?.[
              field
            ];

          if (!config) {
            throw new StandardError(
              StandardErrorCode.INVALID_MUTUAL,
              'Invalid mutual',
            );
          }

          const mutualDataProcessor =
            config.mutualDataProcessor ?? (() => ({}));
          const mutualDataSchema = config.mutual?.mutualDataSchema;

          // Resolved once per record — no call-site options exist in this automatic/declarative
          // path, so this always resolves to whatever `createMutualConfig({ asEntity })`
          // declared (or undefined, unchanged from today).
          const asEntity = resolveAsEntity(config.mutual, {});

          // `mutualDataSchema` (finalSchema-derived when `asEntity` is set — see
          // `createMutualConfig`) is kept as-is for `afterCreateEntityHook`'s benefit below (it
          // needs the fuller shape to wire the target entity's own further `mutualFields`).
          // `asEntityStorageSchema`, when present, is what actually gets PARSED AND STORED as
          // this mutual's `mutualData` / the synthetic entity's `data` — narrower on purpose, so
          // the target entity's own further-`mutualFields` keys never get baked into storage. See
          // `MutualService.createMutual`'s matching comment for the full rationale.
          const asEntityStorageSchema = asEntity
            ? (config.mutual?.asEntity?.createSchema ??
              config.mutual?.asEntity?.baseSchema)
            : undefined;

          // Whether the other entity type has a field for this relationship
          // too. The lock turns away this side's older events, but the other
          // side's run under a lock of their own.
          const otherSideEdits = Object.values(
            container.config.EntityConfig[entityType]?.mutual?.mutualFields ??
              {},
          ).some((otherField) => otherField.entityType === byEntityType);

          // A link is stamped with its event's time when it's made.
          const madeByThisEvent = (link: { createdAt?: string }) =>
            link.createdAt === new Date(publishedAt).toISOString();

          // Create a lock to prevent concurrent modifications
          lockOwner = await mutualRepository.createMutualLock({
            byEntityType,
            byEntityId,
            entityType,
            version: publishedAt,
            ...(context && {
              expiresInSeconds:
                Math.ceil(context.getRemainingTimeInMillis() / 1000) +
                LOCK_MARGIN_SECONDS,
            }),
          });

          const goneAsValue = (err: unknown) => {
            if (err instanceof EntityGone) return err;
            throw err;
          };
          // Fetch related entities in parallel. The links are read strongly
          // consistently: a kept link is written back with what the
          // mutualDataProcessor makes of its stored copy, and a lagging copy
          // would undo a direct update made to it just before.
          const [firstRead, mutuals] = await Promise.all([
            readEntity(byEntityType, byEntityId).catch(goneAsValue),
            mutualRepository.listEntitiesByEntity(
              byEntityType,
              byEntityId,
              entityType,
              { consistentRead: true },
            ),
          ]);

          // The entity's createdAt tells its links from those of an entity
          // deleted from under its id. An eventually consistent read can lag
          // behind such a delete and the new create, so the entity is read
          // again, strongly consistently, when a decision rests on its
          // createdAt: a link would count as stale, or a new link, which
          // keeps it, is written. Otherwise the first read does.
          const newMutualIds = new Set(mutualIds ?? []);
          const listedIds = new Set(mutuals.items.map((link) => link.entityId));
          const differsFrom =
            (createdAt?: string) => (link: { byEntityCreatedAt?: string }) =>
              link.byEntityCreatedAt !== undefined &&
              createdAt !== undefined &&
              link.byEntityCreatedAt !== createdAt;
          const byEntity =
            firstRead instanceof EntityGone ||
            !(
              mutuals.items.some(differsFrom(firstRead.createdAt)) ||
              [...newMutualIds].some((id) => !listedIds.has(id))
            )
              ? firstRead
              : await readEntity(byEntityType, byEntityId, [
                  { consistentRead: true },
                ]).catch(goneAsValue);

          if (byEntity instanceof EntityGone) {
            // Its delete removed its links, but not one an earlier attempt of
            // this event wrote just after, then failed before checking.
            await refreshNewLinks(
              { entityRepository, mutualRepository },
              mutuals.items.filter(madeByThisEvent),
            );
            return warnIfGone(byEntity);
          }

          // A link keeps the createdAt of the entity it's stored under. One
          // that differs is the link of an entity deleted from under this id,
          // which its relationship's removal hasn't reached yet. It counts as
          // absent: one the field keeps is made again, replacing that
          // relationship, and one it drops goes with that removal. A link
          // made before links kept it is taken as the entity's.
          const isStale = differsFrom(byEntity.createdAt);
          const links = mutuals.items.filter((link) => !isStale(link));
          const replacedMutualId = (id: string) =>
            mutuals.items.find((link) => link.entityId === id && isStale(link))
              ?.mutualId;

          // Determine which entities were added, removed, or need updates
          const existingEntityIds = new Set(links.map((m) => m.entityId));

          const addedEntityIds = [...newMutualIds].filter(
            (id) => !existingEntityIds.has(id),
          );
          const deletedEntityIds = [...existingEntityIds].filter(
            (id) => !newMutualIds.has(id),
          );
          const toUpdateEntityIds = [...existingEntityIds].filter((id) =>
            newMutualIds.has(id),
          );
          // A link the field keeps is given to the mutualDataProcessor as
          // stored, so the processor can keep what the link carries.
          const storedMutuals = new Map(
            links.map((mutual) => [mutual.entityId, mutual]),
          );

          errorContext.existingEntityIds = [...existingEntityIds];
          errorContext.addedEntityIds = addedEntityIds;
          errorContext.deletedEntityIds = deletedEntityIds;
          errorContext.toUpdateEntityIds = toUpdateEntityIds;

          // What the mutualDataProcessor makes of a new link to `id`, parsed
          // with the full schema: the value the create hook wires an
          // `asEntity` projection's own relationships from.
          const newLinkData = async (id: string) => {
            // Strongly consistent, as the new link keeps its createdAt.
            const entity = await readEntity(entityType, id, [
              { consistentRead: true },
            ]).catch(warnIfGone);
            const processedMutualData = mutualDataProcessor(
              mutualIds,
              new Mutual(
                byEntityType,
                byEntityId,
                byEntity.data,
                entityType,
                id,
                entity.data,
                {},
              ),
              customContext,
            );
            const parsedMutualData = mutualDataSchema
              ? mutualDataSchema.parse(processedMutualData)
              : processedMutualData;
            return { entity, processedMutualData, parsedMutualData };
          };

          // The links this event made, to check once they're all written.
          // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
          const newLinks: Mutual<any, any, any>[] = [];

          const addEntities = await processEntities(
            addedEntityIds,
            async (id) => {
              const { entity, processedMutualData, parsedMutualData } =
                await newLinkData(id);
              // Narrower value for anything actually PERSISTED (mutual.mutualData, the synthetic
              // entity's data) — `parsedMutualData` stays the fuller finalSchema-shaped value for
              // the hook call below. See `asEntityStorageSchema`'s own comment above.
              const storedMutualData = asEntityStorageSchema
                ? asEntityStorageSchema.parse(processedMutualData)
                : parsedMutualData;

              if (!asEntity) {
                // Unchanged path — existing configs (no `asEntity`) are completely unaffected.
                const link = await mutualRepository.createMutual(
                  byEntityType,
                  byEntityId,
                  byEntity.data,
                  entityType,
                  id,
                  entity.data,
                  parsedMutualData,
                  {
                    ConditionExpression:
                      'attribute_not_exists(#mutualUpdatedAt) OR #mutualUpdatedAt < :publishedAt',
                    ExpressionAttributeNames: {
                      '#mutualUpdatedAt': 'mutualUpdatedAt',
                    },
                    ExpressionAttributeValues: {
                      ':publishedAt': { S: publishedAt },
                    },
                    createAndUpdateDatetime: new Date(publishedAt),
                    dataUpdatedAt: entity.updatedAt,
                    byDataUpdatedAt: byEntity.updatedAt,
                    byEntityCreatedAt: byEntity.createdAt,
                    entityCreatedAt: entity.createdAt,
                    replacesMutualId: replacedMutualId(id),
                  },
                );
                newLinks.push(link);
                return;
              }

              // `asEntity` materializes this mutual as a real Entity too — see
              // `MutualConfig.asEntity` (packages/base). Built manually here (rather than
              // delegating to `MutualService.createMutual`) so the mutual Put's idempotency
              // `ConditionExpression` — required because this processor may reprocess/retry
              // events out of order — is preserved unchanged; `MutualService.createMutual` runs
              // an extra `checkMutualExist` guard that would reject exactly the retry/
              // out-of-order scenarios this ConditionExpression is designed to tolerate.
              //
              // NOTE: this branch only ever CREATES the synthetic entity — it does not (and does
              // not need to) handle keeping it in sync afterwards. A later update/delete of THIS
              // mutual (from the `toUpdateEntityIds`/`deletedEntityIds` branches below, or from
              // `MutualService.updateMutual`/`deleteMutual`) is propagated to the synthetic entity
              // by a separate, pre-existing mechanism: DynamoDB Streams replication
              // (`replication-processor.ts`), via the `R2PK` set below (`mutual.mainPk`, i.e.
              // `MUTUAL#<mutualId>`) and the `MUTUAL_REPLICATION_INDEX` GSI. The synthetic entity
              // is therefore a READ-ONLY projection: never `updateEntity`/`deleteEntity` it
              // directly — only ever update/delete the mutual itself. See the "asEntity" section
              // of www/docs/concepts/mutuals.md.
              const currentDatetime = new Date(publishedAt);
              const mutual = new Mutual(
                byEntityType,
                byEntityId,
                byEntity.data,
                entityType,
                id,
                entity.data,
                storedMutualData,
                ulid(),
                currentDatetime,
                currentDatetime,
                currentDatetime,
                undefined,
                entity.updatedAt,
                byEntity.updatedAt,
              );
              mutual.byEntityCreatedAt = byEntity.createdAt;
              mutual.entityCreatedAt = entity.createdAt;

              const mutualTransactItems =
                mutualRepository.createMutualTransactItems(mutual, {
                  ConditionExpression:
                    'attribute_not_exists(#mutualUpdatedAt) OR #mutualUpdatedAt < :publishedAt',
                  ExpressionAttributeNames: {
                    '#mutualUpdatedAt': 'mutualUpdatedAt',
                  },
                  ExpressionAttributeValues: {
                    ':publishedAt': { S: publishedAt },
                  },
                  replacesMutualId: replacedMutualId(id),
                });

              // The synthetic entity always goes into the SAME transaction as the mutual: either
              // both land or neither does, so a committed mutual never exists without its
              // projection. Costs a `TransactWriteItems` (2x WCU, plus some latency) over a plain
              // write; the extra items are ~2 against a 100-item transaction limit.
              const entityRecord = new EntityRecord(
                asEntity,
                mutual.mutualId,
                storedMutualData,
                currentDatetime,
                currentDatetime,
              );
              const entityTransactItems =
                entityRepository.createEntityTransactItems(entityRecord, {
                  mutualId: mutual.mainPk,
                });

              // Raw SDK call (not `dbUtils.executeTransactWrite`) so a benign
              // conditional-check failure surfaces as `TransactionCanceledException` — the
              // shape this handler's catch-all already treats as ignorable out-of-order-event
              // noise (see below), matching `mutualRepository.createMutual`'s own un-wrapped
              // call in the branch above.
              await dynamodbClient.transactWriteItems({
                TransactItems: [...mutualTransactItems, ...entityTransactItems],
              });
              newLinks.push(mutual);

              // `parsedMutualData` (the fuller, mutualDataSchema/finalSchema-shaped value), NOT
              // the narrowed `storedMutualData`: the hook parses what it's given with
              // `effectiveMutualSchema` to wire the synthetic entity's OWN further
              // `mutualFields`, so the narrowed value would silently drop that wiring. Keep
              // `storedMutualData` for what is actually written to storage (`new Mutual(...)` /
              // `new EntityRecord(...)` above).
              await entityServiceLifeCycle.afterCreateEntityHook(
                entityRecord,
                parsedMutualData,
              );
            },
          );

          const deleteEntities = await processEntities(
            deletedEntityIds,
            async (id) => {
              await mutualRepository.deleteMutual(
                byEntityType,
                byEntityId,
                entityType,
                id,
                {
                  // The event's time, not now: a newer event may already be
                  // waiting to add the link again, and must be able to.
                  mutualUpdatedAt: publishedAt,
                  ConditionExpression:
                    'attribute_exists(PK) AND #mutualUpdatedAt < :publishedAt',
                  ExpressionAttributeNames: {
                    '#mutualUpdatedAt': 'mutualUpdatedAt',
                  },
                  ExpressionAttributeValues: {
                    ':publishedAt': { S: publishedAt },
                  },
                },
              );
            },
          );

          const updateEntities = await processEntities(
            toUpdateEntityIds,
            async (id) => {
              // An `asEntity` link this same event created: an earlier
              // attempt wrote it with its projection, then failed, possibly
              // before the create hook sent the projection's events. A
              // successful run's lock skips later copies of an event, so only
              // a retry gets here. Run the hook again; its events can go out
              // twice, as events can. The link's mutualUpdatedAt is already
              // this event's, so there's nothing to update.
              const kept = storedMutuals.get(id);
              const isRetried = !!kept && madeByThisEvent(kept);
              // The earlier attempt may have failed before checking it.
              if (isRetried) newLinks.push(kept);
              if (asEntity && kept?.mutualId && isRetried) {
                const [projection, { parsedMutualData }] = await Promise.all([
                  readEntity(asEntity, kept.mutualId, [
                    { consistentRead: true },
                  ]),
                  newLinkData(id),
                ]);
                await entityServiceLifeCycle.afterCreateEntityHook(
                  projection,
                  parsedMutualData,
                );
                return;
              }

              // Without a mutualDataProcessor there is nothing to recompute:
              // `{}` changes no mutualData keys.
              let storedMutualData: Record<string, unknown> = {};
              if (config.mutualDataProcessor) {
                const stored = kept;
                const toDate = (iso?: string) =>
                  iso ? new Date(iso) : undefined;
                const processedMutualData = mutualDataProcessor(
                  mutualIds,
                  new Mutual(
                    byEntityType,
                    byEntityId,
                    byEntity.data,
                    entityType,
                    id,
                    stored?.data ?? {},
                    // A copy, so a processor that edits it in place doesn't
                    // make it look unchanged below.
                    structuredClone(stored?.mutualData ?? {}),
                    stored?.mutualId,
                    toDate(stored?.createdAt),
                    toDate(stored?.updatedAt),
                    toDate(stored?.mutualUpdatedAt),
                  ),
                  customContext,
                );
                const parsedMutualData = mutualDataSchema
                  ? mutualDataSchema.parse(processedMutualData)
                  : processedMutualData;
                // Same narrowing as the addEntities branch — an update to an `asEntity` mutual
                // must not persist the target entity's own further-`mutualFields` keys either.
                storedMutualData = asEntityStorageSchema
                  ? asEntityStorageSchema.parse(processedMutualData)
                  : parsedMutualData;
              }

              // A link that keeps its data isn't written, unless the other
              // side edits it too: then it gets this event's mutualUpdatedAt,
              // which stops an older event of theirs that arrives late from
              // deleting it. updateMutual writes only the keys it's given.
              const unchanged = Object.entries(storedMutualData).every(
                ([key, value]) =>
                  isDeepStrictEqual(value, kept?.mutualData?.[key]),
              );
              if (unchanged && !otherSideEdits) return;

              await mutualRepository.updateMutual(
                byEntityType,
                byEntityId,
                entityType,
                id,
                {
                  mutualData: storedMutualData,
                  mutualUpdatedAt: publishedAt,
                },
                {
                  ConditionExpression:
                    'attribute_exists(PK) AND #mutualUpdatedAt < :publishedAt',
                  ExpressionAttributeNames: {
                    '#mutualUpdatedAt': 'mutualUpdatedAt',
                  },
                  ExpressionAttributeValues: {
                    ':publishedAt': { S: publishedAt },
                  },
                },
              );
            },
          );

          errorContext.results = {
            addEntities,
            deleteEntities,
            updateEntities,
          };

          // Before the check below: an entity that can never be linked fails
          // every attempt, and mustn't leave the links made with stale data.
          const [refreshed] = await Promise.allSettled([
            refreshNewLinks({ entityRepository, mutualRepository }, newLinks),
          ]);

          // Check for unprocessable errors in processing results
          if (
            [...addEntities, ...deleteEntities, ...updateEntities].some(
              (res) =>
                res.status === 'rejected' &&
                !(
                  isConditionFailed(res.reason) ||
                  res.reason instanceof EntityGone ||
                  (res.reason instanceof StandardError &&
                    res.reason.code === StandardErrorCode.MUTUAL_NOT_FOUND)
                ),
            )
          ) {
            // The error thrown here takes its place.
            if (refreshed.status === 'rejected') {
              errorContext.refreshError = refreshed.reason;
            }
            // errorContext is logged below.
            throw new StandardError(
              StandardErrorCode.MUTUAL_PROCESSOR_ERROR,
              'Mutual processor error',
            );
          }

          if (refreshed.status === 'rejected') throw refreshed.reason;

          await publishEvent({
            event: EVENT.CORE.ENTITY_MUTUAL_PROCESSED,
            payload: {
              byEntityType,
              byEntityId,
              entityType,
              field,
              mutualIds,
              publishedAt,
            },
          });

          // Released only once the whole run has succeeded: the lock keeps
          // this event's version, so a later copy of it is skipped.
          await mutualRepository.deleteMutualLock({
            byEntityType,
            byEntityId,
            entityType,
            owner: lockOwner,
          });
          lockOwner = undefined;
        } catch (err) {
          console.error(
            '=====MUTUAL_PROCESSOR_ERROR=====',
            forLog(err),
            jsonForLog({ errorContext }),
          );

          // Give up the lock, only if this run took it, or it would affect
          // another worker's. Expired rather than released, so this event's
          // retry, at the same version, can take it instead of being skipped
          // as a duplicate.
          if (lockOwner) {
            await mutualRepository.expireMutualLock({
              byEntityType,
              byEntityId,
              entityType,
              owner: lockOwner,
            });
          }

          if (
            // The event's own entity is gone, and its links with it.
            err instanceof EntityGone ||
            (err instanceof StandardError &&
              (err.code === StandardErrorCode.INVALID_MUTUAL ||
                err.code === StandardErrorCode.MUTUAL_LOCK_CONFLICT))
          ) {
            return;
          }

          batchItemFailures.push({ itemIdentifier: record.messageId });
        }
      }),
    );

    return reportFailures(ev, batchItemFailures);
  };
