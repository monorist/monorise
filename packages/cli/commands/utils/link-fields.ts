import type { AnyEntity, MutualDefinition } from '@monorise/base';

/** The fields of a mutual's data: its own, or those of the entity it's stored as. */
export const linkFields = (
  link: MutualDefinition,
  entities: Record<string, AnyEntity>,
): Record<string, unknown> =>
  link.asEntity
    ? (entities[link.asEntity]?.fields ?? {})
    : (link.data?.shape ?? {});
