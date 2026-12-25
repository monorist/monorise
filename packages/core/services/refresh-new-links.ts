import { isDeepStrictEqual } from 'node:util';
import type { Entity as EntityType } from '@monorise/base';
import type { Entity, EntityRepository } from '../data/Entity';
import type { Mutual, MutualRepository } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';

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
 * then on the replicator finds the link.
 */
export const refreshNewLinks = async (
  {
    entityRepository,
    mutualRepository,
  }: {
    entityRepository: Pick<EntityRepository, 'getEntity'>;
    mutualRepository: Pick<MutualRepository, 'refreshCopy'>;
  },
  links: Link[],
): Promise<void> => {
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

  await Promise.all(
    links.flatMap((link) => [
      latest(link.entityType, link.entityId).then(async (entity) => {
        if (entity && !isDeepStrictEqual(entity.data, link.data)) {
          await mutualRepository.refreshCopy(link, 'entity', entity);
        }
      }),
      latest(link.byEntityType, link.byEntityId).then(async (entity) => {
        if (entity && !isDeepStrictEqual(entity.data, link.byData)) {
          await mutualRepository.refreshCopy(link, 'byEntity', entity);
        }
      }),
    ]),
  );
};
