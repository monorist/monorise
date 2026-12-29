import * as z from 'zod';
import type {
  AnyEntity,
  Fields,
  MutualDefinition,
  MutualField,
} from './define';

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The values a JSON Schema node lists, if it lists any. */
const valuesOf = (node: Node): unknown[] | undefined =>
  Array.isArray(node.enum)
    ? node.enum
    : 'const' in node
      ? [node.const]
      : undefined;

const typesOf = (node: Node): string => {
  if (node.type !== undefined) return [node.type].flat().sort().join();
  const types = valuesOf(node)?.map((value) =>
    value === null ? 'null' : typeof value,
  );
  return [...new Set(types)].sort().join();
};

const SHAPES = ['properties', 'patternProperties', '$defs'];
const LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
const NODES = ['items', 'additionalProperties', 'propertyNames'];
const STRUCTURE = [
  'type',
  'enum',
  'const',
  '$ref',
  ...SHAPES,
  ...LISTS,
  ...NODES,
];

/**
 * Whether what a schema stores is of the types it takes, going by its output
 * and input as JSON Schemas. Limits and formats don't count: a value that
 * passed them once passes them again.
 */
const fits = (output: unknown, input: unknown): boolean => {
  // `true`, `false` or none: no types to compare.
  if (!isNode(input) || !isNode(output)) return !isNode(input);
  if (!STRUCTURE.some((key) => key in input)) return true;

  const [from, to] = [typesOf(output), typesOf(input)];
  if (from !== to && !(from === 'integer' && to === 'number')) return false;
  const taken = valuesOf(input);
  if (taken && !valuesOf(output)?.every((value) => taken.includes(value))) {
    return false;
  }
  if (output.$ref !== input.$ref) return false;

  return (
    SHAPES.every((key) => {
      const [a, b] = [output[key] ?? {}, input[key] ?? {}] as [Node, Node];
      return (
        Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every(
          (name) => Object.keys(b).includes(name) && fits(a[name], b[name]),
        )
      );
    }) &&
    LISTS.every((key) => {
      const [a, b] = [output[key] ?? [], input[key] ?? []] as unknown[][];
      return a.length === b.length && a.every((node, i) => fits(node, b[i]));
    }) &&
    NODES.every((key) => fits(output[key], input[key]))
  );
};

/** Why a field can't be stored as its validator describes, if it can't. */
const fieldProblem = (schema: z.ZodType): string | undefined => {
  try {
    schema.safeParse(undefined);
  } catch {
    return 'has an async check, which fields and their defaults take none of';
  }
  try {
    const [input, output] = (['input', 'output'] as const).map((io) =>
      z.toJSONSchema(schema, { io }),
    );
    return fits(output, input)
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
  const linksByName = new Map<string, MutualDefinition>();
  // The mutual of each pair, or null when it's a mutual field by name.
  const linkOfPair = new Map<
    string,
    { link: MutualDefinition | null; where: string }
  >();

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
      entity.mutuals as Record<string, MutualField>,
    )) {
      const { target, mutual: link } = relation;
      const relationWhere = `${where}, mutual field '${field}'`;
      if (!isEntity(target)) {
        errors.push(`${relationWhere}: unknown entity '${target}'`);
      }
      if (link) {
        const known = linksByName.get(link.name);
        if (!known) {
          linksByName.set(link.name, link);
          checkFields(
            `mutual '${link.name}'`,
            (link.data?.shape ?? {}) as Fields,
          );
          if (link.asEntity && !isEntity(link.asEntity)) {
            errors.push(
              `mutual '${link.name}': 'asEntity' names unknown entity '${link.asEntity}'`,
            );
          }
        } else if (known !== link) {
          errors.push(`two mutuals are named '${link.name}'`);
        }
      }

      const pair = [entity.name, target].sort().join('/');
      const other = linkOfPair.get(pair);
      if (!other) {
        linkOfPair.set(pair, { link: link ?? null, where: relationWhere });
      } else if (other.link !== (link ?? null)) {
        errors.push(
          `${relationWhere} and ${other.where} link the same two entities in different ways. Use the same mutual in both.`,
        );
      }
    }

    for (const name of entity.subscribes) {
      if (!isEntity(name)) {
        errors.push(`${where}: 'subscribes' names unknown entity '${name}'`);
      }
    }
    for (const tree of entity.trees) {
      const relation = entity.mutuals[tree.mutualField] as MutualField;
      if (relation.target !== tree.targetEntityType) {
        errors.push(
          `${where}: the tree into '${tree.mutualField}' targets '${tree.targetEntityType}', but the mutual field links to '${relation.target}'`,
        );
      }
      for (const { entityType } of tree.entityPaths) {
        if (!isEntity(entityType)) {
          errors.push(
            `${where}: the tree into '${tree.mutualField}' names unknown entity '${entityType}'`,
          );
        }
      }
    }
  }
  return errors;
}
