import type { AnyEntity, Link } from '@monorise/base';

/** The fields of a link's data: its own, or those of the entity it's stored as. */
export const linkFields = (
  link: Link,
  entities: Record<string, AnyEntity>,
): Record<string, unknown> =>
  link.asEntity
    ? (entities[link.asEntity]?.fields ?? {})
    : (link.data?.shape ?? {});
