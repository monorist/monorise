import type {
  AnyEntity,
  Entity as EntityType,
  Link,
  Relation,
} from '@monorise/base';

/** The project's entities, by name. */
export type EntityConfigs = Record<EntityType, AnyEntity>;

/** An entity's config, or undefined for a name the project doesn't define. */
export const entityConfigOf = (
  configs: EntityConfigs,
  entityType: EntityType | string,
): AnyEntity | undefined =>
  // Names come from requests: `constructor` isn't an entity type.
  Object.prototype.hasOwnProperty.call(configs, entityType)
    ? configs[entityType as EntityType]
    : undefined;

export const relationsOf = (
  entity: AnyEntity | undefined,
): Record<string, Relation> =>
  (entity?.relations ?? {}) as Record<string, Relation>;

/** The key and relation through which `from` links to `to`, if it has one. */
export const relationTo = (
  configs: EntityConfigs,
  from: EntityType | string,
  to: EntityType | string,
): [string, Relation] | undefined =>
  Object.entries(relationsOf(entityConfigOf(configs, from))).find(
    ([, { target }]) => target === to,
  );

/**
 * The link between two types, when it carries data or is stored as an entity.
 * Either side's relation can name it, and a pair has one at most.
 */
export const linkBetween = (
  configs: EntityConfigs,
  a: EntityType | string,
  b: EntityType | string,
): Link | undefined =>
  relationTo(configs, a, b)?.[1].link ?? relationTo(configs, b, a)?.[1].link;

/** A body's fields, apart from its relations. */
export const splitBody = (
  entity: AnyEntity,
  body: Record<string, unknown>,
): { data: Record<string, unknown>; relations: Record<string, unknown> } => {
  const relations = relationsOf(entity);
  const isRelation = (key: string) =>
    Object.prototype.hasOwnProperty.call(relations, key);
  const entries = Object.entries(body);
  return {
    data: Object.fromEntries(entries.filter(([key]) => !isRelation(key))),
    relations: Object.fromEntries(entries.filter(([key]) => isRelation(key))),
  };
};

/**
 * A relation's value in a body, as the IDs it names and the link data sent
 * with them. `null` is a `one` relation with no link.
 */
export const linksIn = (
  value: unknown,
): { ids: string[]; sent: Record<string, Record<string, unknown>> } => {
  // Also given bodies not parsed yet: anything that isn't a link is left out.
  const items = (Array.isArray(value) ? value : [value]).filter(
    (item): item is string | { id: string; data?: Record<string, unknown> } =>
      typeof item === 'string' || typeof item?.id === 'string',
  );
  // No prototype: an ID can be `__proto__`.
  const sent: Record<string, Record<string, unknown>> = Object.create(null);
  const ids = items.map((item) => {
    if (typeof item === 'string') return item;
    if (item.data) sent[item.id] = item.data;
    return item.id;
  });
  return { ids: [...new Set(ids)], sent };
};
