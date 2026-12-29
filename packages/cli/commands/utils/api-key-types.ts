import type { AnyEntity, MutualField } from '@monorise/base';
import { linkFields } from './link-fields';

type ApiKeyTypeEntity = { name: string; enumKey: string; config: AnyEntity };

type Direction = { from: string; to: string; owner: string; field: string };

/**
 * Both directions of every pair with a mutual, and a mutual field that names it:
 * one on either side covers both.
 */
const linkDirections = (entities: ApiKeyTypeEntity[]): Direction[] => {
  const known = new Set(entities.map(({ name }) => name));
  const directions = new Map<string, Direction>();
  const add = (direction: Direction) => {
    const key = `${direction.from}/${direction.to}`;
    if (!directions.has(key)) directions.set(key, direction);
  };
  for (const { name, config } of entities) {
    for (const [field, { target, mutual: link }] of Object.entries(
      config.mutuals as Record<string, MutualField>,
    )) {
      if (!link || !known.has(target)) continue;
      add({ from: name, to: target, owner: name, field });
      add({ from: target, to: name, owner: name, field });
    }
  }
  return [...directions.values()];
};

/** An interface's body with one entry per direction, grouped by its start. */
const directionEntries = (
  entities: ApiKeyTypeEntity[],
  typeOf: (relation: MutualField, direction: Direction) => string,
): string => {
  const byName = new Map(entities.map((entity) => [entity.name, entity]));
  const groups = new Map<string, string[]>();
  for (const direction of linkDirections(entities)) {
    const { from, to, owner, field } = direction;
    const relation = byName.get(owner)?.config.mutuals[field] as MutualField;
    const lines = groups.get(from) ?? [];
    lines.push(
      `      [Entity.${byName.get(to)?.enumKey}]: ${typeOf(relation, direction)};`,
    );
    groups.set(from, lines);
  }
  return [...groups]
    .map(
      ([from, lines]) =>
        `[Entity.${byName.get(from)?.enumKey}]: {\n${lines.join('\n')}\n    };`,
    )
    .join('\n    ');
};

/**
 * Declares the data of each direction's mutual on EntityMutualMap, so reads of a
 * relationship are typed. `variableOf` names an entity's config in the
 * generated file.
 */
export function linkDataDeclarations(
  entities: ApiKeyTypeEntity[],
  variableOf: (entity: string) => string,
): string {
  return `
  export interface EntityMutualMap {
    ${directionEntries(entities, ({ mutual: link }, { owner, field }) =>
      link?.asEntity
        ? `EntityData<typeof ${variableOf(link.asEntity)}>`
        : `MutualFieldData<(typeof ${variableOf(owner)})['mutuals'][${JSON.stringify(field)}]>`,
    )}
  }`;
}

const literalUnion = (names: string[]) =>
  names.length
    ? names.map((name) => JSON.stringify(name)).join(' | ')
    : 'never';

/**
 * Declares each entity's tag names and each direction's mutualData field
 * names on @monorise/base's ApiKeyEntityTags and ApiKeyMutualDataFields, so a
 * policy's `tags` and relationship field lists are typed. The names are read
 * from the configs here, at build time. Goes inside the generated
 * `declare module` block for @monorise/base, where `Entity` is in scope.
 */
export function apiKeyTypeDeclarations(entities: ApiKeyTypeEntity[]): string {
  const configs = Object.fromEntries(
    entities.map(({ name, config }) => [name, config]),
  );

  const tagEntries = entities.map(
    ({ enumKey, config }) =>
      `[Entity.${enumKey}]: ${literalUnion(Object.keys(config.tags))};`,
  );

  const mutualEntries = directionEntries(entities, ({ mutual: link }) =>
    literalUnion(link ? Object.keys(linkFields(link, configs)) : []),
  );

  return `
  export interface ApiKeyEntityTags {
    ${tagEntries.join('\n    ')}
  }

  export interface ApiKeyMutualDataFields {
    ${mutualEntries}
  }`;
}
