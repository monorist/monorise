import type { Entity } from '@monorise/base';
import { type EntityConfigs, entityConfigOf } from './entity-config';

/**
 * Whether the entity type defines tags. Sent as `hasTags` on every
 * entity-created, entity-updated and entity-upserted event: the tag
 * processor's rule skips the ones with `false`, which it would have nothing
 * to do for. Leaving it out of an event is safe, since the rule delivers
 * those.
 */
export const hasTags = (
  EntityConfig: EntityConfigs,
  entityType: Entity,
): boolean =>
  Object.keys(entityConfigOf(EntityConfig, entityType)?.tags ?? {}).length > 0;
