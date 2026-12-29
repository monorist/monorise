import type * as z from 'zod';
import type {
  AdjustmentConditions,
  ConditionArgsSchema,
  UpdateConditions,
} from '../types/conditions.type';
import type { SearchConfig, SearchSettings } from '../types/monorise.type';
import { validateSearchSettings } from '../utils/search';

/**
 * @description Every entity's name. The CLI augments it from the configs, so
 * a relation or link to an entity that doesn't exist fails to compile.
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by the generated config
export interface EntityNames {}

/** An entity's name; any string until the CLI augments `EntityNames`. */
export type EntityName = keyof EntityNames extends never
  ? string
  : keyof EntityNames | `${Extract<keyof EntityNames, string>}`;

export type Fields = Record<string, z.ZodType>;
/** The stored values of `fields`, with defaults applied. */
export type FieldValues<F extends Fields> = z.output<z.ZodObject<F>>;

const hasOwn = (object: object, key: PropertyKey) =>
  Object.prototype.hasOwnProperty.call(object, key);

const NAME = /^[a-z]+(-[a-z]+)*$/;

/** Refuses a key every object already has, such as `constructor`. */
const checkKeys = (where: string, shape: object) => {
  for (const key of Object.keys(shape)) {
    if (key in Object.prototype) {
      throw new Error(`${where}: '${key}' can't be a field's name`);
    }
  }
};

const checkName = (kind: string, name: string) => {
  if (!NAME.test(name)) {
    throw new Error(
      `${kind} '${name}': a name must be lower-kebab-case, such as 'project-member'`,
    );
  }
};

// ------------------------------------------------------------------- links

type NoData = z.ZodObject<Record<never, never>>;
/**
 * The data of a link stored as an entity: that entity's, which its config
 * checks. Its fields aren't known where the link is defined.
 */
type EntityLinkData = z.ZodObject<Record<never, never>, z.core.$loose>;

/**
 * @description The relationship between two entity types, when it carries data
 * of its own or is stored as an entity too. There is one link per pair.
 */
export interface Link<
  E extends readonly [string, string] = readonly [string, string],
  D extends z.ZodObject = z.ZodObject,
> {
  kind: 'link';
  name: string;
  between: E;
  /** The link's own data, or undefined when `asEntity` gives it. */
  data?: D;
  asEntity?: string;
}

/**
 * @description Defines the relationship between two entity types. Needed only
 * when the link carries data or is stored as an entity: a plain relationship
 * is `relation('user')` in either entity's config.
 *
 * @example
 * ```ts
 * export default defineLink({
 *   name: 'project-member',
 *   between: ['project', 'user'],
 *   data: z.object({ role: z.enum(['viewer', 'editor']).default('viewer') }),
 * });
 * ```
 */
export function defineLink<
  const E extends readonly [EntityName, EntityName],
  D extends z.ZodObject = NoData,
  const A extends EntityName | undefined = undefined,
>(def: {
  /** Lower-kebab-case and unique. Also the link's analytics dataset name. */
  name: string;
  between: E;
  /** The link's own data. A new link gets its defaults. */
  data?: D;
  /**
   * Also store each link as an entity of this type, whose data is the link's.
   * Takes the place of `data`: the entity's fields are the link's data.
   */
  asEntity?: A;
}): Link<E, A extends string ? EntityLinkData : D> {
  checkName('link', def.name);
  if (def.data && def.asEntity) {
    throw new Error(
      `link '${def.name}': 'data' and 'asEntity' can't both be set. With 'asEntity', the link's data is that entity's fields.`,
    );
  }
  if (def.data) {
    checkKeys(`link '${def.name}'`, def.data.shape);
    if (def.data.def.checks?.length) {
      throw new Error(
        `link '${def.name}': a check across the fields of 'data' would be skipped when only some of them change. Store the link 'asEntity', and give that entity 'rules'.`,
      );
    }
  }
  return { kind: 'link', ...def } as Link<
    E,
    A extends string ? EntityLinkData : D
  >;
}

// --------------------------------------------------------------- relations

type LinkInput<D extends z.ZodObject> = Partial<z.input<D>>;

/** Computes a link's data. Runs in Core for each link a write makes or keeps. */
export type LinkDataFn<D extends z.ZodObject = z.ZodObject> = (link: {
  /** The linked entity's ID. */
  id: string;
  /** Every ID the relation has after the write. */
  ids: string[];
  /**
   * The link data as stored, for a link the write keeps. Defaults aren't
   * filled in, so a field that has one can be missing.
   */
  current?: z.input<D>;
  /** The data the body sent with this ID, if any. */
  sent?: LinkInput<D>;
  /** What a tree's processors passed on, if one made this write. */
  context?: Record<string, unknown>;
}) => LinkInput<D>;

export interface Relation<
  T extends string = string,
  One extends boolean = boolean,
  Req extends boolean = boolean,
  D extends z.ZodObject = z.ZodObject,
> {
  kind: 'relation';
  /** The linked entity's type. */
  target: T;
  one: One;
  required: Req;
  min?: number;
  link?: Link<readonly [string, string], D>;
  // A method's parameters are checked bivariantly, so a relation with typed
  // link data still counts as a Relation.
  data?: LinkInput<D> | { bivarianceHack: LinkDataFn<D> }['bivarianceHack'];
}

type RelationOptions<
  D extends z.ZodObject,
  One extends boolean,
  Req extends boolean,
> = {
  /** At most one link: the field takes an ID, or null for none. */
  one?: One;
  /**
   * Must be sent on create. An update may leave it out, but can't clear a
   * required `one`.
   */
  required?: Req;
  /** The fewest links the field takes, on create and update. */
  min?: number;
  /** Data this field gives its links: constant, or computed for each one. */
  data?: LinkInput<D> | LinkDataFn<D>;
};

/**
 * @description A field of an entity's `relations`: which entity it links to,
 * by name, or by the link between the two when the link carries data.
 *
 * @example
 * ```ts
 * relations: {
 *   team: relation('team', { one: true, required: true }),
 *   members: relation(projectMember),
 * }
 * ```
 */
export function relation<
  const T extends EntityName,
  const One extends boolean = false,
  const Req extends boolean = false,
>(
  target: T,
  options?: Omit<RelationOptions<NoData, One, Req>, 'data'>,
): Relation<T, One, Req, NoData>;
export function relation<
  const E extends readonly [string, string],
  D extends z.ZodObject,
  const One extends boolean = false,
  const Req extends boolean = false,
>(
  link: Link<E, D>,
  options?: RelationOptions<D, One, Req>,
): Relation<E[number], One, Req, D>;
export function relation(
  targetOrLink: string | Link,
  options: RelationOptions<z.ZodObject, boolean, boolean> = {},
): Relation {
  const link = typeof targetOrLink === 'string' ? undefined : targetOrLink;
  if (link === undefined && typeof targetOrLink !== 'string') {
    throw new Error(
      'relation: the link is undefined, likely from a circular import between config files',
    );
  }
  if (options.one && options.min !== undefined) {
    throw new Error("relation: 'one' and 'min' can't both be set");
  }
  return {
    kind: 'relation',
    // A link's other end is known once defineEntity says which end this is.
    target: link ? '' : (targetOrLink as string),
    one: !!options.one,
    required: !!options.required,
    ...(options.min !== undefined && { min: options.min }),
    ...(link && { link }),
    ...(options.data !== undefined && { data: options.data }),
  } as Relation;
}

// ------------------------------------------------------------------- rules

/** The fields a rule declared. Any can be missing: a rule sees what's stored. */
type RuleView<F extends Fields, K extends keyof F> = Partial<
  Pick<FieldValues<F>, K & keyof FieldValues<F>>
>;

type RuleBase<K> = {
  /**
   * Every field the rule reads. An update that touches one of them reads the
   * others from the stored entity; an update that touches none skips the rule.
   */
  fields: readonly K[];
  message: string;
  /** The field the error is reported on. Defaults to the last of `fields`. */
  path?: NoInfer<K>;
  /** The writes the rule applies to. Defaults to all of them. */
  on?: readonly RuleOperation[];
};

/** `update` covers edits. An adjustment is `adjust`, so a rule can skip it. */
export type RuleOperation = 'create' | 'update' | 'adjust';

/** An invariant of the entity as it will be stored. */
export type CheckRule<F extends Fields, K extends keyof F> = RuleBase<K> & {
  check: (next: RuleView<F, K>) => boolean;
  change?: undefined;
};

/** A rule on the change itself: the values before (none on create) and after. */
export type ChangeRule<F extends Fields, K extends keyof F> = RuleBase<K> & {
  change: (values: {
    prev?: RuleView<F, K>;
    next: RuleView<F, K>;
  }) => boolean;
  check?: undefined;
};

export type Rule<F extends Fields = Fields, K extends keyof F = keyof F> =
  | CheckRule<F, K>
  | ChangeRule<F, K>;

// ------------------------------------------------------------------ entity

/** An entity as `tags` and `ttl` are given it. */
export type StoredEntity<F extends Fields> = {
  entityId: string;
  entityType: string;
  data: FieldValues<F>;
  createdAt: string;
  updatedAt: string;
};

/** One place an entity has in a tag's lists. */
export type TagEntry = { group?: string; sortValue?: string };

export type TagFn<F extends Fields = Fields> = (
  entity: StoredEntity<F>,
) => TagEntry[] | Promise<TagEntry[]>;

/**
 * A relation filled from entities further away: Core walks `entityPaths` from
 * this entity, and links it to the `targetEntityType` entities it reaches.
 */
export type Tree = {
  /** The key of the relation the tree fills. */
  relation: string;
  targetEntityType: EntityName;
  entityPaths: {
    skipCache?: boolean;
    entityType: EntityName;
    // biome-ignore lint/suspicious/noExplicitAny: items of any relationship
    processor?: (items: any[], context: Record<string, any>) => any;
  }[];
};

export interface EntityDefinition<
  N extends string = string,
  F extends Fields = Fields,
  I extends keyof F = keyof F,
  SO extends keyof F = keyof F,
  R extends Record<string, Relation> = Record<string, Relation>,
> {
  kind: 'entity';
  name: N;
  displayName: string;
  fields: F;
  immutable: readonly I[];
  serverOnly: readonly SO[];
  unique: readonly (keyof F)[];
  search?: SearchConfig<keyof F>;
  relations: R;
  rules: Record<string, Rule<F>>;
  tags: Record<string, TagFn<F>>;
  ttl?: (entity: StoredEntity<F>) => Date | number | undefined;
  updateConditions?: UpdateConditions<F, Record<string, ConditionArgsSchema>>;
  adjustmentConditions?: AdjustmentConditions<
    F,
    Record<string, ConditionArgsSchema>
  >;
  subscribes: readonly EntityName[];
  trees: readonly Tree[];
}

/** Any entity, whatever its fields. */
// biome-ignore lint/suspicious/noExplicitAny: the bound for every definition
export type AnyEntity = EntityDefinition<any, any, any, any, any>;

/**
 * @description Defines an entity type. One config is the source of the
 * validation of every write, the TypeScript types, the indexes and the API's
 * invariants.
 *
 * @example
 * ```ts
 * export default defineEntity('project', {
 *   fields: {
 *     name: z.string().min(1),
 *     code: z.string(),
 *     startDate: z.iso.date().optional(),
 *     endDate: z.iso.date().optional(),
 *     taskCount: z.number().int().default(0),
 *   },
 *   immutable: ['code'],
 *   serverOnly: ['taskCount'],
 *   unique: ['code'],
 *   relations: { team: relation('team', { one: true, required: true }) },
 *   rules: {
 *     endAfterStart: {
 *       fields: ['startDate', 'endDate'],
 *       check: ({ startDate, endDate }) =>
 *         !startDate || !endDate || endDate >= startDate,
 *       message: 'endDate is before startDate',
 *     },
 *   },
 * });
 * ```
 */
export function defineEntity<
  const N extends string,
  const F extends Fields,
  const I extends keyof F = never,
  const SO extends keyof F = never,
  const R extends Record<string, Relation> = Record<never, never>,
  const RK extends Record<string, keyof F> = Record<never, never>,
  UA = Record<never, never>,
  AA = Record<never, never>,
>(
  /** Lower-kebab-case, and unique across the entities. */
  name: N,
  def: {
    /** Defaults to the name. */
    displayName?: string;
    /**
     * Every stored field. One that is neither optional nor defaulted is
     * required on create. An update may leave any of them out.
     */
    fields: F;
    /**
     * Fields set on create and never changed after, except with a `full` API
     * key or by Core services. Sending the stored value again is accepted.
     */
    immutable?: readonly I[];
    /**
     * Fields only a `full` API key or Core services write. No API key policy
     * can grant them.
     */
    serverOnly?: readonly SO[];
    /** Fields no two entities of this type can share a value of. */
    unique?: readonly (keyof F)[];
    /**
     * Fields `?query=` finds entities by, most-searched first. The object form
     * also sets `maxWords` and `ignoreWords`.
     */
    search?:
      | readonly (keyof F)[]
      | ({ fields: readonly (keyof F)[] } & SearchSettings);
    /** Fields that link to other entities. A read doesn't return them. */
    relations?: R;
    /**
     * Named rules across fields. They hold for every write, by every caller,
     * and must be fast and depend only on what they're given.
     */
    rules?: { [K in keyof RK]: Rule<F, RK[K]> };
    /** Extra lookups: each tag's groups and sort values, from the entity. */
    tags?: Record<string, TagFn<F>>;
    /**
     * When the entity expires: a `Date`, epoch seconds, or undefined for no
     * change. Computed on create and every update.
     */
    ttl?: (entity: StoredEntity<F>) => Date | number | undefined;
    /** Named conditions an update can ask for with `$condition`. */
    updateConditions?: UpdateConditions<F, UA>;
    /** Named conditions for adjustments. With any, each must name one. */
    adjustmentConditions?: AdjustmentConditions<F, AA>;
    /** Entity types whose changes make this entity's trees run again. */
    subscribes?: readonly EntityName[];
    /** Relations filled from entities further away, by way of those between. */
    trees?: readonly Tree[];
  },
): EntityDefinition<N, F, I, SO, R> {
  checkName('entity', name);
  const fail = (problem: string): never => {
    throw new Error(`entity '${name}': ${problem}`);
  };
  const isField = (key: PropertyKey) => hasOwn(def.fields, key);
  const checkFields = (where: string, keys: readonly PropertyKey[] = []) => {
    for (const key of keys) {
      if (!isField(key)) fail(`${where} names unknown field '${String(key)}'`);
    }
  };

  checkKeys(`entity '${name}'`, def.fields);
  checkKeys(`entity '${name}'`, def.relations ?? {});
  for (const key of ['entityId', 'createdAt', 'updatedAt']) {
    if (isField(key)) fail(`'${key}' is kept by monorise and can't be a field`);
  }
  checkFields("'immutable'", def.immutable);
  checkFields("'serverOnly'", def.serverOnly);
  checkFields("'unique'", def.unique);

  let search: SearchConfig<keyof F> | undefined;
  if (def.search) {
    const {
      fields,
      ...settings
    }: { fields: readonly (keyof F)[] } & SearchSettings =
      'fields' in def.search ? def.search : { fields: def.search };
    if (!fields.length) fail("'search' needs at least one field");
    checkFields("'search'", fields);
    validateSearchSettings(settings, `entity '${name}'`);
    search = { ...settings, fields: fields.map((field) => ({ field })) };
  }

  const targets = new Map<string, string>();
  const relations = Object.fromEntries(
    Object.entries(def.relations ?? {}).map(([key, value]) => {
      if (isField(key)) fail(`'${key}' is both a field and a relation`);
      const { link } = value;
      let { target } = value;
      if (link) {
        const [a, b] = link.between;
        if (a !== name && b !== name) {
          fail(
            `relation '${key}' uses link '${link.name}', which is between '${a}' and '${b}'`,
          );
        }
        target = a === name ? b : a;
      }
      const other = targets.get(target);
      if (other !== undefined) {
        // Each field's list is all of the pair's links, so one would remove
        // the other's.
        fail(
          `relations '${other}' and '${key}' both link to '${target}'. Two entities have one link; tell its kinds apart by the link's data.`,
        );
      }
      targets.set(target, key);
      return [key, { ...value, target }];
    }),
  ) as unknown as R;

  for (const [key, rule] of Object.entries(def.rules ?? {}) as [
    string,
    Rule<F>,
  ][]) {
    if (!rule.fields?.length) fail(`rule '${key}' needs at least one field`);
    checkFields(`rule '${key}'`, rule.fields);
    if (rule.path !== undefined && !rule.fields.includes(rule.path)) {
      fail(
        `rule '${key}' reports on '${String(rule.path)}', not one of its fields`,
      );
    }
    if (!rule.check === !rule.change) {
      fail(`rule '${key}' needs either 'check' or 'change'`);
    }
  }

  for (const { relation: key } of def.trees ?? []) {
    if (!hasOwn(relations, key)) {
      fail(`a tree names unknown relation '${key}'`);
    }
  }

  return {
    kind: 'entity',
    name,
    displayName: def.displayName ?? name,
    fields: def.fields,
    immutable: def.immutable ?? [],
    serverOnly: def.serverOnly ?? [],
    unique: def.unique ?? [],
    ...(search && { search }),
    relations,
    rules: (def.rules ?? {}) as Record<string, Rule<F>>,
    tags: def.tags ?? {},
    ...(def.ttl && { ttl: def.ttl }),
    ...(def.updateConditions && {
      updateConditions: def.updateConditions as EntityDefinition<
        N,
        F
      >['updateConditions'],
    }),
    ...(def.adjustmentConditions && {
      adjustmentConditions: def.adjustmentConditions as EntityDefinition<
        N,
        F
      >['adjustmentConditions'],
    }),
    subscribes: def.subscribes ?? [],
    trees: def.trees ?? [],
  };
}

// ---------------------------------------------------------- inferred types

/** One link in a body: the linked entity's ID, alone or with the link's data. */
export type LinkItem<D extends z.ZodObject = z.ZodObject> =
  | string
  | { id: string; data?: LinkInput<D> };

type DataOf<R> = R extends Relation<string, boolean, boolean, infer D>
  ? D
  : never;

type RelationInput<R> = R extends { one: true }
  ? LinkItem<DataOf<R>> | (R extends { required: true } ? never : null)
  : LinkItem<DataOf<R>>[];

type RequiredRelations<R> = {
  [K in keyof R]: R[K] extends { required: true } ? K : never;
}[keyof R];

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** An entity's data as a read returns it: the stored fields, not relations. */
export type EntityData<E extends AnyEntity> = FieldValues<E['fields']>;

type CreateInput<E extends AnyEntity, Hidden extends PropertyKey> = Simplify<
  Omit<z.input<z.ZodObject<E['fields']>>, Hidden> & {
    [K in RequiredRelations<E['relations']>]: RelationInput<E['relations'][K]>;
  } & {
    [K in Exclude<
      keyof E['relations'],
      RequiredRelations<E['relations']>
    >]?: RelationInput<E['relations'][K]>;
  }
>;

type UpdateInput<E extends AnyEntity, Hidden extends PropertyKey> = Simplify<
  Partial<Omit<z.input<z.ZodObject<E['fields']>>, Hidden>> & {
    [K in keyof E['relations']]?: RelationInput<E['relations'][K]>;
  }
>;

/** What a client sends to create an entity. */
export type EntityCreate<E extends AnyEntity> = CreateInput<
  E,
  E['serverOnly'][number]
>;

/** What a client sends to update an entity. */
export type EntityUpdate<E extends AnyEntity> = UpdateInput<
  E,
  E['serverOnly'][number] | E['immutable'][number]
>;

/** What Core services take: a client's body, with `serverOnly` fields too. */
export type EntityServerCreate<E extends AnyEntity> = CreateInput<E, never>;
/** What Core services take: any field, `immutable` and `serverOnly` included. */
export type EntityServerUpdate<E extends AnyEntity> = UpdateInput<E, never>;

/** The data of a relation's links as a read returns it. */
export type RelationData<R> = R extends { link?: infer L }
  ? LinkData<Extract<L, Link>>
  : never;

/** A link's own data as a read returns it. */
export type LinkData<L extends Link> = L extends Link<
  readonly [string, string],
  infer D
>
  ? z.output<D>
  : never;
