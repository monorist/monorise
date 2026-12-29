import { isDeepStrictEqual } from 'node:util';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type { Entity } from '@monorise/base';
import type { Context, SQSBatchItemFailure } from 'aws-lambda';
import { ulid } from 'ulid';
import { ZodError } from 'zod';
// import { EntityConfig } from '#/lambda-layer/monorise';
import { Entity as EntityRecord } from '../data/Entity';
import { Mutual } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { forLog, jsonForLog } from '../helpers/debug';
import {
  entityConfigOf,
  relationTo,
  relationsOf,
} from '../helpers/entity-config';
import {
  type ProcessorEvent,
  deliveredRecords,
  parseSQSBusEvent,
  reportFailures,
} from '../helpers/event';
import type { DependencyContainer } from '../services/DependencyContainer';
import {
  immutableIssues,
  linkRules,
  relationLinkData,
} from '../services/link-data';
import { refreshNewLinks } from '../services/refresh-new-links';
import {
  GUARD_ATTEMPTS,
  assertChange,
  guardConflict,
  planGuardedChange,
} from '../services/rule-guard';
import { EVENT } from '../types/event';

export type EventDetailBody = {
  mutualIds: string[];
  byEntityType: Entity;
  byEntityId: string;
  entityType: Entity;
  field: string;
  publishedAt: string;
  /** The mutual data the body sent, by the linked entity's ID. */
  sent?: Record<string, Record<string, unknown>>;
  /** Set when a client sent it, which can't change `immutable` fields. */
  access?: 'client';
  /** What a tree's processors passed on. */
  treeContext?: Record<string, unknown>;
  /**
   * `treeContext` in an event sent before 2.0's entity configs, which can
   * still be queued during a deploy. Can go in the next release.
   */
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

const isLinkNotFound = (err: unknown) =>
  err instanceof StandardError &&
  err.code === StandardErrorCode.MUTUAL_NOT_FOUND;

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
          return await entityRepository.getEntity(type, id, {
            ...opts,
            raw: true,
          });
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
          sent,
          access,
          customContext,
          treeContext = customContext,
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
          const { EntityConfig } = container.config;
          // Or by its target, for an event queued before a deploy that renamed
          // the mutual field: an entity has one mutual field to a type.
          const config =
            relationsOf(entityConfigOf(EntityConfig, byEntityType))[field] ??
            relationTo(EntityConfig, byEntityType, entityType)?.[1];

          if (!config) {
            throw new StandardError(
              StandardErrorCode.INVALID_MUTUAL,
              'Invalid mutual',
            );
          }

          const rules = linkRules(
            container.config.EntityConfig,
            byEntityType,
            entityType,
          );
          const asEntity = rules.asEntity?.name as unknown as
            | Entity
            | undefined;
          // The event's JSON has a prototype, and an ID can be `constructor`.
          const sentFor = (id: string) =>
            sent && Object.hasOwn(sent, id) ? sent[id] : undefined;
          const linkData = (id: string, current?: Record<string, unknown>) =>
            relationLinkData(config, {
              id,
              ids: mutualIds ?? [],
              // A copy, so a function that edits it in place doesn't make it
              // look unchanged.
              ...(current && { current: structuredClone(current) }),
              sent: sentFor(id),
              context: treeContext,
            });

          // Whether the other entity type has a field for this relationship
          // too. The lock turns away this side's older events, but the other
          // side's run under a lock of their own.
          const otherSideEdits = !!relationTo(
            container.config.EntityConfig,
            entityType,
            byEntityType,
          );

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
          // mutual field's `data` makes of its stored copy, and a lagging copy
          // would undo a direct update made to it just before.
          const [firstRead, mutuals] = await Promise.all([
            readEntity(byEntityType, byEntityId).catch(goneAsValue),
            mutualRepository.listEntitiesByEntity(
              byEntityType,
              byEntityId,
              entityType,
              { consistentRead: true, raw: true },
            ),
          ]);

          // The entity's createdAt tells its links from those of an entity
          // deleted from under its id. An eventually consistent read can lag
          // behind such a delete and the new create, so the entity is read
          // again, strongly consistently, before a link counts as stale. A
          // new link keeps the createdAt read here; the check after it's
          // written (refreshNewLinks) reads strongly and corrects it.
          const newMutualIds = new Set(mutualIds ?? []);
          const differsFrom =
            (createdAt?: string) => (link: { byEntityCreatedAt?: string }) =>
              link.byEntityCreatedAt !== undefined &&
              createdAt !== undefined &&
              link.byEntityCreatedAt !== createdAt;
          const byEntity =
            firstRead instanceof EntityGone ||
            !mutuals.items.some(differsFrom(firstRead.createdAt))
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
          // A mutual the field keeps is given to the mutual field's `data` as stored,
          // so it can keep what the mutual carries.
          const storedMutuals = new Map(
            links.map((mutual) => [mutual.entityId, mutual]),
          );

          errorContext.existingEntityIds = [...existingEntityIds];
          errorContext.addedEntityIds = addedEntityIds;
          errorContext.deletedEntityIds = deletedEntityIds;
          errorContext.toUpdateEntityIds = toUpdateEntityIds;

          // A new mutual's data, with the mutual fields of the entity it's also
          // stored as.
          const newLinkData = async (id: string) => {
            const entity = await readEntity(entityType, id).catch(warnIfGone);
            return { entity, ...rules.parseNew(linkData(id), 'server') };
          };

          // The links this event made, to check once they're all written.
          // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
          const newLinks: Mutual<any, any, any>[] = [];

          const addEntities = await processEntities(
            addedEntityIds,
            async (id) => {
              const {
                entity,
                data: storedMutualData,
                relations,
              } = await newLinkData(id);

              if (!asEntity) {
                const link = await mutualRepository.createMutual(
                  byEntityType,
                  byEntityId,
                  byEntity.data,
                  entityType,
                  id,
                  entity.data,
                  storedMutualData,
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
              // `defineMutual`'s `asEntity` (packages/base). Built manually here (rather than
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

              await entityServiceLifeCycle.afterCreateEntityHook(
                entityRecord,
                relations,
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

          // Gives a kept mutual what the mutual field's `data` makes of it. When
          // the mutual is also stored as an entity, that entity's rules are
          // checked on the mutual as read, and the write holds only while it
          // stays so: one changed meanwhile is read and checked again.
          const updateKeptLink = async (
            id: string,
            read?: { mutualData?: unknown; mutualUpdatedAt?: string },
          ) => {
            let kept = read;
            for (let attempt = 1; ; attempt++) {
              const current = kept?.mutualData as
                | Record<string, unknown>
                | undefined;
              // `{}` changes nothing: a mutual field with no data of its own, for a
              // mutual the body sent none for.
              const computed = linkData(id, current);
              for (const [key, value] of Object.entries(computed)) {
                // Copied from a mutual stored before the field was removed.
                if (
                  !rules.declares(key) &&
                  isDeepStrictEqual(value, current?.[key])
                ) {
                  delete computed[key];
                }
              }
              const storedMutualData = rules.parsePatch(computed, 'server');

              // The request checked this on the mutual as it was then.
              const own = sentFor(id);
              if (access === 'client' && rules.asEntity && own) {
                const issues = immutableIssues(
                  rules.asEntity,
                  own,
                  current ?? {},
                );
                if (issues.length) throw new ZodError(issues);
              }

              // A mutual that keeps its data isn't written, unless the other
              // side edits it too: then it gets this event's mutualUpdatedAt,
              // which stops an older event of theirs that arrives late from
              // deleting it. updateMutual writes only the keys it's given.
              const unchanged = Object.entries(storedMutualData).every(
                ([key, value]) => isDeepStrictEqual(value, current?.[key]),
              );
              if (unchanged && !otherSideEdits) return;

              const change =
                rules.asEntity && !unchanged
                  ? planGuardedChange(
                      rules.asEntity,
                      'update',
                      storedMutualData,
                      {
                        allowImmutable: true,
                      },
                    )
                  : undefined;
              if (change) assertChange(change, current);
              const guardedAt = change?.needs.length
                ? kept?.mutualUpdatedAt
                : undefined;

              try {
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
                    ConditionExpression: `attribute_exists(PK) AND #mutualUpdatedAt < :publishedAt${
                      guardedAt ? ' AND #mutualUpdatedAt = :guardedAt' : ''
                    }`,
                    ExpressionAttributeNames: {
                      '#mutualUpdatedAt': 'mutualUpdatedAt',
                    },
                    ExpressionAttributeValues: {
                      ':publishedAt': { S: publishedAt },
                      ...(guardedAt && { ':guardedAt': { S: guardedAt } }),
                    },
                  },
                );
                return;
              } catch (err) {
                if (!guardedAt) throw err;
                if (!isConditionFailed(err) && !isLinkNotFound(err)) throw err;
                const latest = await mutualRepository
                  .getMutual(byEntityType, byEntityId, entityType, id, {
                    consistentRead: true,
                    raw: true,
                  })
                  .catch((readErr) => {
                    if (
                      readErr instanceof StandardError &&
                      readErr.code === StandardErrorCode.MUTUAL_IS_UNDEFINED
                    ) {
                      return undefined;
                    }
                    throw readErr;
                  });
                const latestAt = latest?.mutualUpdatedAt;
                // Gone, or written by something newer than this event.
                if (!latestAt || latestAt >= publishedAt) throw err;
                if (attempt === GUARD_ATTEMPTS) throw guardConflict(err);
                kept = latest;
              }
            }
          };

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
                const [projection, { relations }] = await Promise.all([
                  readEntity(asEntity, kept.mutualId, [
                    { consistentRead: true },
                  ]),
                  newLinkData(id),
                ]);
                await entityServiceLifeCycle.afterCreateEntityHook(
                  projection,
                  relations,
                );
                return;
              }

              await updateKeptLink(id, kept);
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
                  isLinkNotFound(res.reason)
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
