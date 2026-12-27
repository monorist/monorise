import type { Entity } from '@monorise/base';

/**
 * Whether the entity type defines tags. Sent as `hasTags` on every
 * entity-created, entity-updated and entity-upserted event: the tag
 * processor's rule skips the ones with `false`, which it would have nothing
 * to do for. Leaving it out of an event is safe, since the rule delivers
 * those.
 */
export const hasTags = (
  EntityConfig: Record<Entity, { tags?: readonly unknown[] } | undefined>,
  entityType: Entity,
): boolean => Boolean(EntityConfig[entityType]?.tags?.length);
