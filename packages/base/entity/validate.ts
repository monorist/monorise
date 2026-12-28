import * as z from 'zod';
import type { AnyEntity, Fields, Link, Relation } from './define';

/** A JSON Schema reduced to the values it allows, to compare two. */
const typesOnly = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(typesOnly);
  if (typeof node !== 'object' || node === null) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(
        ([key]) =>
          !['default', 'required', 'additionalProperties', '$schema'].includes(
            key,
          ),
      )
      .map(([key, value]) => [key, typesOnly(value)]),
  );
};

/** Why a field can't be stored as its validator describes, if it can't. */
const fieldProblem = (schema: z.ZodType): string | undefined => {
  try {
    const [input, output] = (['input', 'output'] as const).map((io) =>
      JSON.stringify(typesOnly(z.toJSONSchema(schema, { io }))),
    );
    return input === output
      ? undefined
      : 'changes type when parsed, so a stored value would fail its own validation';
  } catch (error) {
    return `can't be stored as JSON: ${(error as Error).message.split('\n')[0]}`;
  }
};

/**
 * @description Checks entity configs against each other. Returns one message
 * per problem; an empty array means they're valid. `defineEntity` checks what
 * one config can tell on its own; the CLI runs this at build time.
 */
export function validateEntities(
  entities: Record<string, AnyEntity>,
): string[] {
  const errors: string[] = [];
  const isEntity = (name: unknown) =>
    Object.prototype.hasOwnProperty.call(entities, name as string);
  const linksByName = new Map<string, Link>();
  // The link of each pair, or null when it's a relation by name.
  const linkOfPair = new Map<string, { link: Link | null; where: string }>();

  const checkFields = (where: string, fields: Fields) => {
    for (const [name, schema] of Object.entries(fields)) {
      const problem = fieldProblem(schema);
      if (problem) errors.push(`${where}: field '${name}' ${problem}`);
    }
  };

  for (const [key, entity] of Object.entries(entities)) {
    const where = `entity '${entity.name}'`;
    if (key !== entity.name) {
      errors.push(`${where} is registered as '${key}'`);
    }
    checkFields(where, entity.fields);

    for (const [field, relation] of Object.entries(
      entity.relations as Record<string, Relation>,
    )) {
      const { target, link } = relation;
      const relationWhere = `${where}, relation '${field}'`;
      if (!isEntity(target)) {
        errors.push(`${relationWhere}: unknown entity '${target}'`);
      }
      if (link) {
        const known = linksByName.get(link.name);
        if (!known) {
          linksByName.set(link.name, link);
          checkFields(
            `link '${link.name}'`,
            (link.data?.shape ?? {}) as Fields,
          );
          if (link.asEntity && !isEntity(link.asEntity)) {
            errors.push(
              `link '${link.name}': 'asEntity' names unknown entity '${link.asEntity}'`,
            );
          }
        } else if (known !== link) {
          errors.push(`two links are named '${link.name}'`);
        }
      }

      const pair = [entity.name, target].sort().join('/');
      const other = linkOfPair.get(pair);
      if (!other) {
        linkOfPair.set(pair, { link: link ?? null, where: relationWhere });
      } else if (other.link !== (link ?? null)) {
        errors.push(
          `${relationWhere} and ${other.where} link the same two entities in different ways. Use the same link in both.`,
        );
      }
    }

    for (const name of entity.subscribes) {
      if (!isEntity(name)) {
        errors.push(`${where}: 'subscribes' names unknown entity '${name}'`);
      }
    }
    for (const tree of entity.trees) {
      const relation = entity.relations[tree.relation] as Relation;
      if (relation.target !== tree.targetEntityType) {
        errors.push(
          `${where}: the tree into '${tree.relation}' targets '${tree.targetEntityType}', but the relation links to '${relation.target}'`,
        );
      }
      for (const { entityType } of tree.entityPaths) {
        if (!isEntity(entityType)) {
          errors.push(
            `${where}: the tree into '${tree.relation}' names unknown entity '${entityType}'`,
          );
        }
      }
    }
  }
  return errors;
}
