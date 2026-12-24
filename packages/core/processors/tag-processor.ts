import type { CreatedEntity, Entity as EntityType } from '@monorise/base';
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

export type EventDetailBody = {
  entityType: EntityType;
  entityId: string;
  data: Record<string, any>;
};

function compareTags(
  existingTags: Tag[],
  newTags: Tag[],
): {
  old: Tag[];
  new: Tag[];
  remain: Tag[];
} {
  const oldMap = new Map(
    existingTags.map((item) => [`${item.group}#${item.sortValue}`, item]),
  );
  const newMap = new Map(
    newTags.map((item) => [`${item.group}#${item.sortValue}`, item]),
  );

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
    old: oldDiff,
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
// An entity that is still changing after this many passes is left to its
// event's retry, which reads it again.
const MAX_PASSES = 5;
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
        const tagConfigs = container.config.EntityConfig[entityType]?.tags;

        if (!tagConfigs || !tagConfigs.length) {
          // skip if entity has no tag configs
          continue;
        }

        const { tagRepository } = container;
        const lock = { entityType, entityId };
        // The lifetime is worked out at each attempt, from the time left then.
        // Other workers may mark the lock only until a margin before this one
        // stops: a queue can redeliver an event while its first worker is
        // still running, since the visibility timeout starts before the
        // worker does, and that copy mustn't be acknowledged on the strength
        // of a worker about to time out. Past that, or without a Lambda
        // context, a held lock fails the event, which is retried, as before.
        const takeLock = () => {
          const remainingMs = context?.getRemainingTimeInMillis();
          return tagRepository.createLock({
            ...lock,
            ...(remainingMs !== undefined && {
              expiresInSeconds:
                Math.ceil(remainingMs / 1000) + LOCK_MARGIN_SECONDS,
              stopsAt:
                Math.floor((Date.now() + remainingMs) / 1000) -
                LOCK_MARGIN_SECONDS,
            }),
          });
        };

        let owner: string;
        try {
          owner = await takeLock();
        } catch (err) {
          if (!isLockHeld(err)) throw err;
          // Another worker holds it: have it process the entity again.
          if (await tagRepository.markLockPending(lock)) continue;
          // Released in between: take it. Held again, this fails the event,
          // which is retried, as before.
          owner = await takeLock();
        }

        const writeTags = async () => {
          // An eventually consistent read can also miss a just-created entity.
          // Only acknowledge a missing entity after reading its canonical row.
          const entity = await container.entityRepository
            .getEntity(entityType, entityId, { consistentRead: true })
            .catch((err: unknown) => {
              if (
                err instanceof StandardError &&
                err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
              ) {
                return undefined;
              }
              throw err;
            });
          if (!entity) return;
          errorContext.entity = entity;

          for (const { name, processor } of tagConfigs) {
            errorContext.tagName = name;
            const existingTags = await tagRepository.getExistingTags({
              entityType,
              entityId,
              tagName: name,
            });
            errorContext.existingTags = existingTags;

            const newTags = await processor(
              entity as unknown as CreatedEntity<EntityType>,
            );
            errorContext.newTags = newTags;

            const diff = compareTags(existingTags, newTags);
            errorContext.diff = diff;

            await batchUpdateTags({ container, tagName: name, entity, diff });
          }
        };

        try {
          for (let pass = 1; ; pass++) {
            await writeTags();
            if (await tagRepository.releaseLock({ ...lock, owner })) break;
            if (pass === MAX_PASSES) {
              throw new Error(
                `The entity kept changing over ${MAX_PASSES} passes; its retry reads it again`,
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
          err,
          JSON.stringify({ errorContext }, null, 2),
        );

        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return reportFailures(ev, batchItemFailures);
  };
