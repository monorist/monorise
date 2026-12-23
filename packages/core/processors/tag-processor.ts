import type { CreatedEntity, Entity as EntityType } from '@monorise/base';
import type { Context, SQSBatchItemFailure } from 'aws-lambda';
import type { Entity } from '../data/Entity';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import {
  type ProcessorEvent,
  deliveredRecords,
  isQueueDelivery,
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

// Delivered directly, each event runs as its own invocation and its retry
// comes a minute later, so a burst of updates to one entity would use up its
// retries and land in the dead-letter queue. Another worker holding the lock
// usually finishes within a second, so a direct event waits for it a few
// times, at most about 4.5 seconds, with jitter so that waiting workers don't
// collide again. Through a queue it fails at once, as it always has: a batch
// runs its records one after another, so waits would add up past the
// function's timeout, and SQS retries the record after its visibility
// timeout.
const LOCK_ATTEMPTS = 4;
const lockWaitMs = (attempt: number) => 500 * attempt * (0.5 + Math.random());
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isLockHeld = (err: unknown) =>
  (err as Error)?.name === 'ConditionalCheckFailedException';

async function takeLock(
  createLock: () => Promise<string>,
  attempts: number,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await createLock();
    } catch (err) {
      if (!isLockHeld(err) || attempt >= attempts) throw err;
      await sleep(lockWaitMs(attempt));
    }
  }
}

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

        // The lifetime is worked out at each attempt, from the time left then.
        const owner = await takeLock(
          () =>
            container.tagRepository.createLock({
              entityType,
              entityId,
              ...(context && {
                expiresInSeconds:
                  Math.ceil(context.getRemainingTimeInMillis() / 1000) +
                  LOCK_MARGIN_SECONDS,
              }),
            }),
          isQueueDelivery(ev) ? 1 : LOCK_ATTEMPTS,
        );

        try {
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
          if (!entity) continue;
          errorContext.entity = entity;

          for (const { name, processor } of tagConfigs) {
            errorContext.tagName = name;
            const existingTags = await container.tagRepository.getExistingTags({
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
        } finally {
          await container.tagRepository.deleteLock({
            entityType,
            entityId,
            owner,
          });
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
