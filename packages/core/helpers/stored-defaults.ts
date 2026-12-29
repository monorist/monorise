import {
  type Entity as EntityType,
  type MutualDefinition,
  fillDefaults,
} from '@monorise/base';
import {
  type EntityConfigs,
  entityConfigOf,
  linkBetween,
} from './entity-config';

/**
 * Stored data as a reader gets it: a field added to the config since it was
 * written has its default. Data that's compared with what's stored, or copied
 * to another row, is left as it is.
 */
const filled = <T>(
  configs: EntityConfigs | undefined,
  entityType: EntityType | string,
  data: T,
): T => {
  const entity = configs && entityConfigOf(configs, entityType);
  return entity?.fields && data
    ? (fillDefaults(entity, data as Record<string, unknown>) as T)
    : data;
};

/** Fills in the defaults an entity's data lacks. */
export const withDefaults = <
  E extends { entityType: EntityType; data: unknown },
>(
  configs: EntityConfigs | undefined,
  entity: E,
): E => {
  entity.data = filled(configs, entity.entityType, entity.data);
  return entity;
};

// One object for each mutual: `fillDefaults` remembers which fields of it have
// a default.
const linkFields = new WeakMap<MutualDefinition, { fields: unknown }>();
const fieldsOf = (link: MutualDefinition) => {
  const known = linkFields.get(link);
  if (known) return known;
  const fields = { fields: link.data?.shape ?? {} };
  linkFields.set(link, fields);
  return fields;
};

/** Fills in the defaults of a mutual's data, and of both entities' copies. */
export const withLinkDefaults = <
  L extends {
    byEntityType: EntityType;
    byData: unknown;
    entityType: EntityType;
    data: unknown;
    mutualData: unknown;
  },
>(
  configs: EntityConfigs | undefined,
  link: L,
): L => {
  if (!configs) return link;
  link.byData = filled(configs, link.byEntityType, link.byData);
  link.data = filled(configs, link.entityType, link.data);
  const declared = linkBetween(configs, link.byEntityType, link.entityType);
  if (declared?.asEntity) {
    link.mutualData = filled(configs, declared.asEntity, link.mutualData);
  } else if (declared && link.mutualData) {
    link.mutualData = fillDefaults(
      fieldsOf(declared),
      link.mutualData as Record<string, unknown>,
    );
  }
  return link;
};

/**
 * What an adjustment of a field that isn't stored starts from: the default a
 * reader sees, or 0.
 */
export const adjustStart = (
  entity: { fields: unknown } | undefined,
  field: string,
): number => {
  const start = entity?.fields
    ? fillDefaults(entity, {} as Record<string, unknown>)[field]
    : undefined;
  return typeof start === 'number' ? start : 0;
};
