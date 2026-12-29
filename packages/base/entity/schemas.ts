import * as z from 'zod';
import type {
  AnyEntity,
  EntityCreate,
  EntityData,
  EntityServerCreate,
  EntityServerUpdate,
  EntityUpdate,
  Fields,
  MutualDefinition,
  MutualField,
} from './define';
import { withRules } from './rules';

type RelationKeys<E extends AnyEntity, T> = Pick<
  T,
  Extract<keyof T, keyof E['mutuals']>
>;

export type EntitySchemas<E extends AnyEntity = AnyEntity> = {
  /**
   * What's stored and read. Has no rules, so forms can `.pick()` from it, and
   * add the rules back with `withRules`.
   */
  stored: z.ZodObject<E['fields']>;
  /** A client's create body: rules checked, defaults filled in. */
  create: z.ZodType<
    Omit<EntityData<E>, E['serverOnly'][number]> &
      RelationKeys<E, EntityCreate<E>>,
    EntityCreate<E>
  >;
  /**
   * A client's update body. Rules aren't checked, since they may need stored
   * values (see `planChange`), and defaults aren't filled in. An `immutable`
   * field is accepted here: the write must check that it's unchanged.
   */
  update: z.ZodType<
    Partial<Omit<EntityData<E>, E['serverOnly'][number]>> &
      RelationKeys<E, EntityUpdate<E>>,
    EntityUpdate<E>
  >;
  /** `create` for Core services: takes `serverOnly` fields too. */
  serverCreate: z.ZodType<
    EntityData<E> & RelationKeys<E, EntityServerCreate<E>>,
    EntityServerCreate<E>
  >;
  /** `update` for Core services: takes every field. */
  serverUpdate: z.ZodType<
    Partial<EntityData<E>> & RelationKeys<E, EntityServerUpdate<E>>,
    EntityServerUpdate<E>
  >;
};

/** `inner` with the refinements that were added to `wrapper` around it. */
const withChecksOf = (wrapper: z.ZodType, inner: z.ZodType): z.ZodType => {
  const checks = wrapper.def.checks ?? [];
  return checks.length
    ? inner.check(...(checks as z.core.$ZodCheck<unknown>[]))
    : inner;
};

/**
 * A field's validator without its defaults, at any depth of wrappers: zod
 * fills a default in even under `.optional()`, which on an update would write
 * it over the stored value. Defaults inside an object field's value stay:
 * an update replaces that value whole. A `.catch()` goes too, so an update
 * refuses a bad value instead of writing the fallback over a good one.
 */
const withoutDefaults = (schema: z.ZodType): z.ZodType => {
  if (
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch
  ) {
    return withChecksOf(
      schema,
      withoutDefaults(schema.def.innerType as z.ZodType),
    );
  }
  if (schema instanceof z.ZodPipe) {
    const input = withoutDefaults(schema.def.in as z.ZodType);
    return input === schema.def.in
      ? schema
      : (schema.clone({ ...schema.def, in: input }) as z.ZodType);
  }
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodReadonly
  ) {
    const inner = withoutDefaults(schema.def.innerType as z.ZodType);
    return inner === schema.def.innerType
      ? schema
      : (schema.clone({
          ...schema.def,
          innerType: inner,
        } as never) as z.ZodType);
  }
  return schema;
};

/**
 * What a field, as the one in `body`, gets when a body leaves it out: its
 * default, or nothing. A coerced field, which would turn a missing value into
 * text, gets nothing.
 */
const valueWhenMissing = (body: z.ZodObject<{ field: z.ZodType }>): unknown => {
  try {
    return body.safeParse({}).data?.field;
  } catch {
    // An async check, which can't run here.
    return undefined;
  }
};

/**
 * A field as an update takes it: left out, it stays left out. A value it
 * would still give itself, from a default `withoutDefaults` can't reach, such
 * as one inside a union or a preprocess, is dropped.
 */
const patchField = (field: z.ZodType): z.ZodType => {
  const schema = withoutDefaults(field);
  const optional = schema.optional();
  let leftOut: unknown;
  try {
    leftOut = optional.safeParse(undefined).data;
  } catch {
    // An async check: it fails on the value itself.
  }
  if (leftOut === undefined) return optional;
  return z
    .unknown()
    .transform((value, ctx) => {
      if (value === undefined) return undefined;
      const parsed = schema.safeParse(value);
      if (parsed.success) return parsed.data;
      for (const issue of parsed.error.issues) {
        ctx.issues.push({ ...issue, input: value } as z.core.$ZodRawIssue);
      }
      return z.NEVER;
    })
    .optional();
};

const linkItem = (data: z.ZodObject | undefined) => {
  const id = z.string().min(1);
  // Only the keys sent are checked here. The whole of the mutual's data is
  // parsed once its defaults and the mutual field's own data are merged in.
  const sent = data
    ? z.strictObject(
        Object.fromEntries(
          Object.entries(data.shape).map(([key, field]) => [
            key,
            patchField(field as z.ZodType),
          ]),
        ),
      )
    : z.record(z.string(), z.unknown());
  return z.union([id, z.strictObject({ id, data: sent.optional() })]);
};

const relationSchema = (
  relation: MutualField,
  operation: 'create' | 'update',
): z.ZodType => {
  const { mutual: link } = relation;
  // With `asEntity`, that entity's config checks the data, which isn't known
  // here. A mutual without either has no data to send.
  const item = linkItem(
    link?.data ?? (link?.asEntity ? undefined : z.object({})),
  );

  let schema: z.ZodType;
  if (relation.one) {
    schema = relation.required ? item : item.nullable();
  } else {
    const { min, max } = relation;
    let list = z.array(item);
    if (min !== undefined) list = list.min(min);
    if (max !== undefined) list = list.max(max);
    schema = list;
  }
  return operation === 'create' && relation.required
    ? schema
    : schema.optional();
};

const cache = new WeakMap<AnyEntity, EntitySchemas>();

/**
 * @description The schemas of an entity's stored data and of each write. This
 * is the one place they come from.
 *
 * A write's schema refuses a key it doesn't know, rather than drop it: a
 * misspelt field, or a `serverOnly` one from a client.
 */
export function deriveSchemas<E extends AnyEntity>(
  entity: E,
): EntitySchemas<E> {
  const cached = cache.get(entity);
  if (cached) return cached as unknown as EntitySchemas<E>;

  const fields = entity.fields as Fields;
  const relationShape = (operation: 'create' | 'update') =>
    Object.fromEntries(
      Object.entries(entity.mutuals as Record<string, MutualField>).map(
        ([key, relation]) => [key, relationSchema(relation, operation)],
      ),
    );
  const createOf = (names: string[]) =>
    withRules(
      entity,
      z.strictObject({
        ...Object.fromEntries(names.map((name) => [name, fields[name]])),
        ...relationShape('create'),
      }),
    );
  const updateOf = (names: string[]) =>
    z.strictObject({
      ...Object.fromEntries(
        names.map((name) => [name, patchField(fields[name])]),
      ),
      ...relationShape('update'),
    });

  const all = Object.keys(fields);
  const client = all.filter((name) => !entity.serverOnly.includes(name));
  const schemas = {
    stored: z.object(fields),
    create: createOf(client),
    update: updateOf(client),
    serverCreate: createOf(all),
    serverUpdate: updateOf(all),
  };
  cache.set(entity, schemas as unknown as EntitySchemas);
  return schemas as unknown as EntitySchemas<E>;
}

const defaulted = new WeakMap<
  object,
  [string, z.ZodObject<{ field: z.ZodType }>][]
>();

/**
 * @description Fills in the defaults of fields stored data lacks, as an entity
 * written before a field was added does. Nothing else is checked or changed.
 *
 * A default that's a function runs on every read, so one that gives a
 * different value each time, such as a new ID, reads differently each time.
 */
export function fillDefaults<T extends Record<string, unknown>>(
  entity: { fields: unknown },
  data: T,
): T {
  let fields = defaulted.get(entity);
  if (!fields) {
    fields = Object.entries(entity.fields as Fields)
      .map(([name, field]): [string, z.ZodObject<{ field: z.ZodType }>] => [
        name,
        z.object({ field }),
      ])
      .filter(([, body]) => valueWhenMissing(body) !== undefined);
    defaulted.set(entity, fields);
  }

  const missing: Record<string, unknown> = {};
  for (const [name, body] of fields) {
    if (data[name] !== undefined) continue;
    const value = valueWhenMissing(body);
    if (value !== undefined) missing[name] = value;
  }
  return Object.keys(missing).length ? { ...data, ...missing } : data;
}

/**
 * @description The schemas of the data a mutual carries of its own: `create`
 * fills defaults in, and `update` takes any of its keys and fills in none.
 * Both refuse unknown keys. A mutual with `asEntity` takes that entity's instead.
 */
export function mutualSchemas(link: MutualDefinition): {
  create: z.ZodObject;
  update: z.ZodObject;
} {
  const data = link.data ?? z.object({});
  return {
    create: data.strict(),
    update: z.strictObject(
      Object.fromEntries(
        Object.entries(data.shape).map(([key, field]) => [
          key,
          patchField(field as z.ZodType),
        ]),
      ),
    ),
  };
}

/**
 * @description The schema of a mutual's own data, given every entity by name:
 * with `asEntity`, that entity's fields.
 */
export function mutualDataSchema(
  link: MutualDefinition,
  entities: Record<string, AnyEntity>,
): z.ZodObject {
  if (!link.asEntity) return link.data ?? z.object({});
  const entity = entities[link.asEntity];
  if (!entity) {
    throw new Error(
      `mutual '${link.name}': 'asEntity' names unknown entity '${link.asEntity}'`,
    );
  }
  return z.object(entity.fields as Fields);
}
