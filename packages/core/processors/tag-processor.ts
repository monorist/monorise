import type {
  Entity as EntityType,
  Fields,
  StoredEntity,
  TagFn,
} from '@monorise/base';
import type { Context, SQSBatchItemFailure } from 'aws-lambda';
import type { Entity } from '../data/Entity';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import {
  type ProcessorEvent,
  deliveredRecords,
  parseSQSBusEvent,
  reportFailures,
} from '../helpers/event';
import type { DependencyContainer } from '../services/DependencyContainer';
import type { Tag } from '../types/entity.type';
import { withDefaults } from '../helpers/stored-defaults';
import { forLog, jsonForLog } from '../helpers/debug';

export type EventDetailBody = {
  entityType: EntityType;
  entityId: string;
  data: Record<string, any>;
};

const tagKey = (tag: Tag) => `${tag.group}#${tag.sortValue}`;

/**
 * `since`: the entity's createdAt. A tag row keeps the createdAt of the
 * entity it was written for. One that differs is the row of an entity
 * deleted from under this id, which that delete's clean-up hasn't removed
 * yet. It counts as absent, so a tag the entity has is written again, and one
 * it hasn't is removed. A row written before tag rows kept it is taken as the
 * entity's.
 */
function compareTags(
  existingTags: (Tag & { createdAt?: string })[],
  newTags: Tag[],
  since?: string,
): {
  old: Tag[];
  new: Tag[];
  remain: Tag[];
} {
  const isCurrent = (tag: { createdAt?: string }) =>
    !since || tag.createdAt === undefined || tag.createdAt === since;
  const newKeys = new Set(newTags.map(tagKey));
  const stale = existingTags.filter(
    (tag) => !isCurrent(tag) && !newKeys.has(tagKey(tag)),
  );
  const oldMap = new Map(
    existingTags.filter(isCurrent).map((item) => [tagKey(item), item]),
  );
  const newMap = new Map(newTags.map((item) => [tagKey(item), item]));

  const remain: Tag[] = [];
  const oldDiff: Tag[] = [];
  const newDiff: Tag[] = [];

  for (const [key, oldItem] of oldMap.entries()) {
    if (newMap.has(key)) {
      remain.push(oldItem);
      newMap.delete(key); // Remove from newMap as it's already in remain
    } else {
      oldDiff.push(oldItem);
    }
  }

  // Remaining entries in newMap are new
  for (const newItem of newMap.values()) {
    newDiff.push(newItem);
  }

  return {
    old: [...oldDiff, ...stale],
    new: newDiff,
    remain,
  };
}

async function batchUpdateTags({
  container,
  tagName,
  entity,
  diff,
}: {
  container: DependencyContainer;
  tagName: string;
  entity: Entity<EntityType>;
  diff: { old: Tag[]; new: Tag[] };
}): Promise<void> {
  if (!entity.entityId) {
    throw new Error('entityId is required');
  }

  const { old: tagsToRemove, new: tagsToAdd } = diff;
  const { entityType, entityId } = entity;

  const removePromises = tagsToRemove.reduce(
    (acc, tag) => [
      ...acc,
      container.tagRepository.deleteTag({
        tagName,
        group: tag.group,
        sortValue: tag.sortValue,
        entityType,
        entityId,
      }),
    ],
    [] as Promise<any>[],
  );
  await Promise.all(removePromises);

  const addPromises = tagsToAdd.reduce(
    (acc, tag) => [
      ...acc,
      container.tagRepository.createTag({
        tagName,
        group: tag.group,
        sortValue: tag.sortValue,
        entity,
      }),
    ],
    [] as Promise<any>[],
  );
  await Promise.all(addPromises);
}

// How long an entity's lock outlives the worker that holds it. Lambda stops
// a worker at its deadline, so no worker still runs once its lock expires.
// A timed-out worker's event becomes visible again about when the worker
// stops (the tag queue's visibility timeout equals the function's timeout),
// so its first retry still finds the lock held and a later one finds it free.
// Delivered directly, without a queue, the event's first retry comes a minute
// later, once the lock has expired.
const LOCK_MARGIN_SECONDS = 5;

// A worker that finds an entity's lock held doesn't wait for it: it marks
// the lock pending and finishes, and the holder processes the entity once
// more before releasing. Nothing waits and nothing is retried, through a
// queue or delivered directly, and a burst of updates costs the holder one
// extra pass per round of marks. The holder clears the mark before reading
// again: a mark after the clear fails its next release, so it goes round
// again, and one before it is in what it reads.
//
// An entity that is still changing after this many passes, or with less
// time left than another pass needs, is left to its event's retry, which
// reads it again. A queue's batch runs its records one after another, so
// the time check keeps a busy record from timing out the whole batch.
const MAX_PASSES = 5;
// A late worker tries to take the lock or mark it up to this many times:
// a mark fails when the lock was just released, and the take that follows
// fails when a third worker got there first.
const TAKE_ROUNDS = 3;
const isLockHeld = (err: unknown) =>
  (err as Error)?.name === 'ConditionalCheckFailedException';

export const handler =
  (container: DependencyContainer) =>
  async (
    ev: ProcessorEvent,
    context?: Pick<Context, 'getRemainingTimeInMillis'>,
  ) => {
    const batchItemFailures: SQSBatchItemFailure[] = [];

    for (const record of deliveredRecords(ev)) {
      const body = parseSQSBusEvent<EventDetailBody>(record.body);
      const { detail } = body;
      const { entityType, entityId } = detail;

      const errorContext: Record<string, unknown> = {};
      errorContext.body = body;

      try {
        const tags = Object.entries(
          container.config.EntityConfig[entityType]?.tags ?? {},
        ) as [string, TagFn][];

        if (!tags.length) {
          // skip if entity has no tag configs
          continue;
        }

        const { tagRepository } = container;
        const lock = { entityType, entityId };
        // The lifetime is worked out at each attempt, from the time left
        // then. The lock names this event, so a redelivery of it, which a
        // queue can make while the first attempt still runs, doesn't mark it.
        const takeLock = () =>
          tagRepository.createLock({
            ...lock,
            eventId: record.messageId,
            ...(context && {
              expiresInSeconds:
                Math.ceil(context.getRemainingTimeInMillis() / 1000) +
                LOCK_MARGIN_SECONDS,
            }),
          });

        // The lock's owner, or undefined once another worker's lock is
        // marked, so that worker processes the entity again.
        const takeOrMark = async (): Promise<string | undefined> => {
          for (let round = 1; ; round++) {
            try {
              return await takeLock();
            } catch (err) {
              if (!isLockHeld(err)) throw err;
              const marked = await tagRepository.markLockPending({
                ...lock,
                eventId: record.messageId,
              });
              if (marked) return undefined;
              // Still held, by this event's earlier attempt or a lock it
              // can't mark: fail the event, which is retried, as before.
              if (round === TAKE_ROUNDS) throw err;
            }
          }
        };
        const owner = await takeOrMark();
        if (owner === undefined) continue;

        // An eventually consistent read can also miss a just-created entity.
        // Only acknowledge a missing entity after reading its canonical row.
        const readEntity = () =>
          container.entityRepository
            .getEntity(entityType, entityId, {
              consistentRead: true,
              raw: true,
            })
            .catch((err: unknown) => {
              if (
                err instanceof StandardError &&
                err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
              ) {
                return undefined;
              }
              throw err;
            });

        const writeTags = async () => {
          const entity = await readEntity();
          if (!entity) return;
          errorContext.entity = entity;

          const added: (Tag & { tagName: string })[] = [];
          for (const [name, tagsOf] of tags) {
            errorContext.tagName = name;
            const existingTags = await tagRepository.getExistingTags({
              entityType,
              entityId,
              tagName: name,
            });
            errorContext.existingTags = existingTags;

            const newTags = await tagsOf(
              withDefaults(container.config.EntityConfig, {
                ...entity.toJSON(),
                entityType,
                data: entity.data,
              }) as unknown as StoredEntity<Fields>,
            );
            errorContext.newTags = newTags;

            const diff = compareTags(existingTags, newTags, entity.createdAt);
            errorContext.diff = diff;

            await batchUpdateTags({ container, tagName: name, entity, diff });
            added.push(...diff.new.map((tag) => ({ ...tag, tagName: name })));
          }
          if (!added.length) return;

          // The new rows hold the entity as it was read above. If it has
          // changed or been deleted since, the replicator may have run for
          // that before the rows existed, and that change's own event leaves
          // the tags it keeps as they are.
          const latest = await readEntity();
          if (latest?.updatedAt === entity.updatedAt) return;
          await Promise.all(
            added.map((tag) =>
              latest
                ? tagRepository.refreshTag({ ...tag, entity: latest })
                : tagRepository.deleteTag({ ...tag, entityType, entityId }),
            ),
          );
        };

        try {
          for (let pass = 1; ; pass++) {
            const passStarted = Date.now();
            await writeTags();
            if (await tagRepository.releaseLock({ ...lock, owner })) break;
            const timeShort =
              context &&
              context.getRemainingTimeInMillis() <
                Date.now() - passStarted + LOCK_MARGIN_SECONDS * 1000;
            if (pass === MAX_PASSES || timeShort) {
              throw new Error(
                `The entity kept changing after ${pass} passes; its retry reads it again`,
              );
            }
            // Throws if the lock was lost, which fails the event.
            await tagRepository.clearLockPending({ ...lock, owner });
          }
        } catch (err) {
          // Released as before, pending or not: this event is retried, and
          // its retry reads the entity again.
          await tagRepository.deleteLock({ ...lock, owner });
          throw err;
        }
      } catch (err) {
        console.log(
          '===TAG-PROCESSOR ERROR===',
          forLog(err),
          jsonForLog({ errorContext }),
        );

        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return reportFailures(ev, batchItemFailures);
  };
