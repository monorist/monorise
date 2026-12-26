import { isDeepStrictEqual } from 'node:util';
import { TransactionConflictException } from '@aws-sdk/client-dynamodb';
import type { Entity as EntityType } from '@monorise/base';
import type { Entity, EntityRepository } from '../data/Entity';
import type { Mutual, MutualRepository } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { retryOnConflict } from '../helpers/retry-on-conflict';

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
 * meanwhile is removed, and returned, so a caller can leave its creation
 * unannounced. Every link is tried before a failure is thrown.
 */
export const refreshNewLinks = async (
  {
    entityRepository,
    mutualRepository,
  }: {
    entityRepository: Pick<EntityRepository, 'getEntity'>;
    mutualRepository: Pick<MutualRepository, 'refreshCopy' | 'removeLink'>;
  },
  links: Link[],
): Promise<Link[]> => {
  // Links made together often share an entity, which is read once.
  const reads = new Map<string, Promise<Entity<EntityType> | undefined>>();
  const latest = (type: EntityType, id: string) => {
    const key = `${type}#${id}`;
    const read =
      reads.get(key) ??
      entityRepository
        .getEntity(type, id, { consistentRead: true })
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
        return link;
      }
      const sides = [
        { side: 'entity', entity, copied: link.data },
        { side: 'byEntity', entity: byEntity, copied: link.byData },
      ] as const;
      await Promise.all(
        sides.map(async ({ side, entity, copied }) => {
          if (isDeepStrictEqual(entity.data, copied)) return;
          await write(() => mutualRepository.refreshCopy(link, side, entity));
        }),
      );
    }),
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.flatMap((result) =>
    result.status === 'fulfilled' && result.value ? [result.value] : [],
  );
};
