import { isDeepStrictEqual } from 'node:util';
import { TransactionConflictException } from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import type { Entity, EntityRepository } from '../data/Entity';
import type { Mutual, MutualRepository } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { retryOnConflict } from '../helpers/retry-on-conflict';
import { sleep } from '../helpers/sleep';

// Another write met the same row at the same moment, so this one wrote
// nothing: it's tried again.
const write = (run: () => Promise<void>) =>
  retryOnConflict(() =>
    run().catch((err: unknown) => {
      if (err instanceof TransactionConflictException) {
        throw new StandardError(
          StandardErrorCode.TRANSACTION_CONFLICT,
          'Another request wrote the same data at the same time; retry',
          err,
        );
      }
      throw err;
    }),
  );

// A link that keeps the createdAt of an entity deleted from under the id
// goes with that entity's clean-up, so its correction is tried a few times
// before failing. It writes the same values each time.
const RESTAMP_ATTEMPTS = 3;
const restamp = async (run: () => Promise<void>) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write(run);
    } catch (err) {
      if (attempt >= RESTAMP_ATTEMPTS) throw err;
      await sleep(50 * attempt);
    }
  }
};

// biome-ignore lint/suspicious/noExplicitAny: a link between any two types
type Link = Mutual<any, any, any>;

/**
 * Brings relationships just written up to date with the entities they copy.
 *
 * A link holds each entity's data as it was read before the write. When an
 * entity changes in between, the replicator can run for that change before
 * the link exists, or skip the link because it was stamped later, and nothing
 * would refresh it until the entity's next change. So each entity is read
 * again, after the write, and its copy rewritten if the data moved on. From
 * then on the replicator finds the link. A link whose entity was deleted
 * meanwhile is removed, and given to `onRemoved`, so a caller can leave its
 * creation unannounced even when another link fails. Every link is tried
 * before a failure is thrown.
 */
export const refreshNewLinks = async (
  {
    entityRepository,
    mutualRepository,
  }: {
    entityRepository: Pick<EntityRepository, 'getEntity'>;
    mutualRepository: Pick<
      MutualRepository,
      'refreshCopy' | 'removeLink' | 'restampLink'
    >;
  },
  links: Link[],
  onRemoved?: (link: Link) => void,
): Promise<void> => {
  // Links made together often share an entity, which is read once.
  const reads = new Map<string, Promise<Entity<EntityType> | undefined>>();
  const latest = (type: EntityType, id: string) => {
    const key = `${type}#${id}`;
    const read =
      reads.get(key) ??
      entityRepository
        .getEntity(type, id, { consistentRead: true, raw: true })
        .catch((err: unknown) => {
          if (
            err instanceof StandardError &&
            err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
          ) {
            return undefined;
          }
          throw err;
        });
    reads.set(key, read);
    return read;
  };

  const results = await Promise.allSettled(
    links.map(async (link) => {
      const [entity, byEntity] = await Promise.all([
        latest(link.entityType, link.entityId),
        latest(link.byEntityType, link.byEntityId),
      ]);
      if (!entity || !byEntity) {
        await write(() => mutualRepository.removeLink(link));
        onRemoved?.(link);
        return;
      }
      const sides = [
        { side: 'entity', entity, copied: link.data },
        { side: 'byEntity', entity: byEntity, copied: link.byData },
      ] as const;
      // The link keeps each entity's createdAt as read before the write. A
      // lagging read can return an entity deleted from under the id; this
      // read can't, so it corrects that.
      const corrected = (stored: string | undefined, current?: string) =>
        stored !== undefined && current !== undefined && stored !== current
          ? current
          : undefined;
      const createdAt = {
        byEntity: corrected(link.byEntityCreatedAt, byEntity.createdAt),
        entity: corrected(link.entityCreatedAt, entity.createdAt),
      };
      await Promise.all([
        ...sides.map(async ({ side, entity, copied }) => {
          if (isDeepStrictEqual(entity.data, copied)) return;
          await write(() => mutualRepository.refreshCopy(link, side, entity));
        }),
        ...(createdAt.byEntity || createdAt.entity
          ? [restamp(() => mutualRepository.restampLink(link, createdAt))]
          : []),
      ]);
    }),
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
};
