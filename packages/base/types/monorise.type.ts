import type * as z from 'zod';
import type { createEntityConfig } from '../utils';
import type {
  AdjustmentConditions,
  ConditionArgsSchema,
  UpdateConditions,
} from './conditions.type';

export enum Entity {}

export interface EntitySchemaMap {
  [key: string]: Record<string, any>;
}

/**
 * @description How a field's value is matched. `words`: split on spaces and
 * symbols, and each word is matched from its start ("jo" finds "John").
 */
export type SearchMatch = 'words';

/**
 * @description Search settings shared by an entity's `search` config and the
 * `search` key of `monorise.config.ts`. An entity's value replaces the
 * global one.
 */
export interface SearchSettings {
  /**
   * @description Most words indexed per entity, counted across `fields` in
   * order after duplicates and `ignoreWords` are dropped. Words past it can't
   * be searched. Each word is a copy of the entity that every update of the
   * entity rewrites. Defaults to `DEFAULT_MAX_WORDS` (8).
   */
  maxWords?: number;
  /**
   * @description Words that are never indexed and are skipped in queries
   * (also known as stop words). Replaces the default list: spread
   * `DEFAULT_IGNORE_WORDS` to extend it, or pass `[]` to ignore nothing.
   */
  ignoreWords?: readonly string[];
}

// Generic over the field names rather than the schema shape, so a config for
// one entity stays assignable to the general config type.
export interface SearchConfig<K extends PropertyKey = string>
  extends SearchSettings {
  /**
   * @description Fields to index, most-searched first: earlier fields fill
   * `maxWords` first.
   */
  fields: { field: K; match?: SearchMatch }[];
}

/**
 * @description Configuration for a mutual relationship between two entities.
 * Defines the schema for mutualData validation. Define once, reference from both entity configs.
 *
 * @example
 * ```ts
 * const enrollmentMutual = createMutualConfig({
 *   entities: [Entity.STUDENT, Entity.COURSE],
 *   mutualDataSchema: z.object({
 *     role: z.enum(['student', 'auditor']),
 *     enrolledAt: z.string().datetime(),
 *   }),
 * });
 * ```
 */
/**
 * @description The shape `createMutualConfig(...)` is CALLED with — looser than the resolved
 * `MutualConfig` it returns. `mutualDataSchema` is optional here (and mutually exclusive with
 * `asEntity`) because `createMutualConfig` resolves it before returning: every OTHER consumer in
 * this codebase (`mutualFields[key].mutual`, `MutualService`, the processors) reads the resolved
 * `MutualConfig` type below, where `mutualDataSchema` stays REQUIRED — the same "loose input,
 * strict resolved output" split `createEntityConfig`/`MonoriseEntityConfig` already use for
 * `finalSchema`/`effectiveMutualSchema`. Import this type only if you're writing something that
 * itself calls `createMutualConfig`; every other call site should keep using `MutualConfig`.
 */
export interface MutualConfigInput<MD extends z.ZodRawShape = z.ZodRawShape> {
  /**
   * Stable analytics dataset name. When provided, it must be lower-kebab-case;
   * the generator validates this so unnamed mutuals remain backwards compatible.
   */
  name?: string;
  entities: [Entity, Entity];
  /** Required unless `asEntity` is set — see `asEntity`'s own doc comment. */
  mutualDataSchema?: z.ZodObject<MD>;

  /**
   * @description (Optional) Materialize this mutual relationship as a real,
   * independently-queryable `Entity` whenever it's created — whether imperatively via
   * `MutualService.createMutual` or automatically via a declarative `mutualFields` entry that
   * references this config — by passing the `createEntityConfig(...)` return value for the
   * entity type it should materialize as.
   *
   * When set, in addition to the mutual edge, a real `Entity` is created:
   * `entityType = asEntity.name`, `entityId = <the mutual's own generated ulid>`,
   * `data = <the mutual's own parsed mutualData>`. This lets the relationship be looked up via
   * monorise's `tags` mechanism (an indexed GSI lookup) instead of scanning and filtering every
   * edge in application code, and lets the synthetic entity carry its own `mutualFields`.
   *
   * `mutualDataSchema` must be OMITTED when `asEntity` is set: it's derived automatically from
   * `asEntity.finalSchema` (that entity's own `baseSchema` + `createSchema` +
   * `effectiveMutualSchema`, merged — the same schema this codebase already validates every
   * normal `createEntity` payload against). Chosen over a narrower `baseSchema`/`createSchema`
   * derivation because `MutualService.createMutual`'s `asEntity` path fires
   * `afterCreateEntityHook` on the synthetic entity — the same hook that wires up an entity's
   * OWN further `mutualFields` — so anything narrower than `finalSchema` would silently break
   * that wiring for any `asEntity`-targeted entity that itself declares further relationships.
   * Providing both `asEntity` and `mutualDataSchema` is a build-time AND runtime error.
   *
   * The synthetic entity is always created SYNCHRONOUSLY, in the same DynamoDB transaction as
   * the mutual write, with its `afterCreateEntityHook` (tags/mutualFields wiring) firing
   * immediately after the commit. There is no asynchronous mode: the entity either exists the
   * moment the mutual does, or neither is written. That costs a `TransactWriteItems` (2x WCU
   * versus a plain write) but leaves no window in which the mutual exists and its projection
   * does not.
   *
   * An explicit `options.asEntity` passed directly at an imperative `createMutual(...)` call
   * site always overrides this config-level value — see `resolveAsEntity` in `@monorise/core`'s
   * `mutual.service`.
   *
   * @example
   * ```ts
   * const enrollmentMutual = createMutualConfig({
   *   entities: [Entity.STUDENT, Entity.COURSE],
   *   asEntity: enrollmentEntityConfig, // the createEntityConfig(...) result for Entity.ENROLLMENT
   * });
   * ```
   */
  asEntity?: ReturnType<typeof createEntityConfig>;
}

/**
 * @description The resolved shape `createMutualConfig(...)` RETURNS, and what every other
 * consumer in this codebase (`mutualFields[key].mutual`, `MutualService`, the mutual processor)
 * actually references. Unlike `MutualConfigInput`, `mutualDataSchema` is REQUIRED here — by the
 * time a `MutualConfig` object exists, `createMutualConfig` has already derived it from
 * `asEntity.finalSchema` when needed, so every existing `.mutualDataSchema` read across this
 * codebase keeps its original, always-defined guarantee regardless of whether the mutual uses
 * `asEntity` or not.
 */
export interface MutualConfig<MD extends z.ZodRawShape = z.ZodRawShape>
  extends Omit<MutualConfigInput<MD>, 'mutualDataSchema'> {
  mutualDataSchema: z.ZodObject<MD>;
}

/**
 * What each entity takes on a create, by name: its fields apart from the
 * `serverOnly` ones, and its relations. The CLI augments it from the configs.
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by the generated config
export interface EntityCreateMap {}

/** What each entity takes on an update, by name. */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by the generated config
export interface EntityUpdateMap {}

/** What a client sends to create an entity. */
export type DraftEntity<T extends Entity = Entity> =
  T extends keyof EntityCreateMap
    ? EntityCreateMap[T]
    : T extends keyof EntitySchemaMap
      ? EntitySchemaMap[T]
      : never;

/** What a client sends to update an entity: only what changes. */
export type EntityPatch<T extends Entity = Entity> =
  T extends keyof EntityUpdateMap ? EntityUpdateMap[T] : Partial<DraftEntity<T>>;

export type NumericFields<T> = {
  [K in keyof T as T[K] extends number ? K : never]?: number;
};

export type CreatedEntity<T extends Entity = Entity> = {
  entityId: string;
  entityType: string;
  data: T extends keyof EntitySchemaMap ? EntitySchemaMap[T] : never;
  createdAt: string;
  updatedAt: string;
};

/**
 * @description Configuration for a monorise entity, a shared configuration that is used across frontend and backend.
 * This can be served as a single source of truth for the entity configuration.
 * It is used to define the schema, and mutual relationships between this entity and other entities.
 *
 * @example
 * ```ts
 * const baseSchema = z.object({
 *   title: z.string(),
 * }).partial();
 *
 * const createSchema = baseSchema.extend({
 *   title: z.string(),
 * })
 *
 * const config = createEntityConfig({
 *   name: 'learner',
 *   displayName: 'Learner',
 *   baseSchema,
 *   createSchema,
 * });
 * ```
 */
export interface MonoriseEntityConfig<
  T extends Entity = Entity,
  B extends z.ZodRawShape = z.ZodRawShape,
  C extends z.ZodRawShape = z.ZodRawShape,
  M extends z.ZodRawShape = z.ZodRawShape,
  CO extends z.ZodObject<C> | undefined = undefined,
  MO extends z.ZodObject<M> | undefined = undefined,
  CMO extends z.ZodObject | undefined = undefined,
  // Each named condition's `args` schema, inferred from the config so a
  // condition's `where` gets its args typed.
  AA = Record<string, ConditionArgsSchema>,
  UA = Record<string, ConditionArgsSchema>,
> {
  /**
   * @description Name of the entity. Must be in **lower-kebab-case** and **unique** across all entities
   *
   * @example `learner`, `learning-activity`
   */
  name: string | T;

  /**
   * @description Display name of the entity. It is not required to be unique
   */
  displayName: string;

  /**
   * @description (DEPRECATED) Use `uniqueFields` instead, Monorise should not handle auth mechanism
   * @description (Optional) Specify the authentication method to be used for the entity
   */
  authMethod?: {
    /**
     * @description Authentication method using email
     *
     * Note: The email used for authentication is unique per entity.
     * For example, if `johndoe@mail.com` is used for `learner` entity,
     * it can be reused again on `admin` entity. However, the same email
     * address cannot be repeated for the same entity.
     */
    email: {
      /**
       * @description Number of milliseconds before the token expires
       */
      tokenExpiresIn: number;
    };
  };

  /**
   * @description Base schema for the entity
   */
  baseSchema: z.ZodObject<B>;

  /**
   * @description Minimal schema required to create an entity
   */
  createSchema?: CO;
  /**
   * @description (Optional) Fields `?query=` matches against, by scanning every
   * entity of this type. Use `search` instead to look matches up by word
   * without the scan. Can't be combined with `search`.
   */
  searchableFields?: (keyof B)[];
  /**
   * @description (Optional) Index these fields by word, so `?query=` reads
   * only the entities that contain the words searched for. Can't be combined
   * with `searchableFields`.
   *
   * `maxWords` and `ignoreWords` fall back to the `search` settings in
   * `monorise.config.ts`, then to the built-in defaults.
   *
   * @example
   * ```ts
   * search: {
   *   fields: [{ field: 'displayName' }, { field: 'email' }],
   * },
   * ```
   */
  search?: SearchConfig<keyof B>;
  uniqueFields?: (keyof B)[];

  /**
   * @description Define mutual relationship of this entity with other entities
   */
  mutual?: {
    /**
     * @description Subscribes to update events from specified entities in the array.
     * These events will be used to run prejoin processor.
     */
    subscribes?: { entityType: Entity }[];
    /**
     * @description Virtual schema for mutual relationship. The schema is only used for validation purpose, but these fields are not stored in the database.
     * Used to validate mutual fields on create, and — derived to a partial — on update. You do NOT need to author this `.partial()`: the SDK partials it for the update path, so an update that doesn't touch every mutual relationship stays valid regardless of how this is declared.
     */
    mutualSchema: MO;

    /**
     * @description (Optional) Stricter schema applied ONLY when the entity is created — falls back to `mutualSchema` if not provided, so existing configs are unaffected. When provided, its shape is merged over `mutualSchema` for create; fields only `mutualSchema` declares (and `createMutualSchema` doesn't mention) are still validated and wired, not dropped.
     *
     * Use this when a mutual relationship must always be wired at creation time (e.g. every comment must belong to a post from the start). It does not affect updates either way — the update path derives a partial from `mutualSchema` itself, so a required-at-create relationship never has to be resent on an unrelated patch.
     *
     * Without this, a create silently succeeds even if a required mutual link is omitted from the payload — the entity is created but never gets wired to the relationship, with no error anywhere.
     *
     * Note: this only strengthens the *runtime* validation on create — `EntitySchemaMap` (the type callers see back from a read, generated from `finalSchema`) stays `MO`-shaped regardless, since mutual fields are never stored and a read can never actually return one. Don't expect a `createMutualSchema`-required field to show up as required in generated read types.
     *
     * The same-named `PUT /entity/:type/:id` upsert endpoint applies this schema only when the entity doesn't already exist — the same call is strict or lenient purely depending on whether that ID was already there.
     *
     * @example
     * ```ts
     * const mutualSchema = z.object({ postIds: z.string().array() }).partial();
     * const createMutualSchema = z.object({ postIds: z.string().array() }); // required on create
     * ```
     */
    createMutualSchema?: CMO;
    // Deliberately typed via its own `CMO` generic rather than `MO` — the
    // whole point is that it's allowed to be a DIFFERENT (stricter) shape
    // than `mutualSchema`, e.g. built via `mutualSchema.required({ field:
    // true })`, which is a structurally different ZodObject type, not `MO`
    // itself. Only the runtime merge (`resolveEffectiveMutualSchema` /
    // `effectiveMutualSchema`, see `packages/base/utils`) combines `MO` and
    // `CMO` — `finalSchema`'s TYPE deliberately stays `MO`-based; see the
    // note above and `makeSchema`'s own comment for why.

    /**
     * @description Keys of `mutualFields` are fields defined in `mutualSchema`.
     * Each field is a mutual relationship between this entity and another entity.
     */
    mutualFields: {
      [key: string]: {
        entityType: Entity;
        toMutualIds?: (context: any) => string[];
        /**
         * @description (Optional) Custom function to process `mutualData`. If not provided, a new mutual's `mutualData` is empty, and the `mutualData` of the mutuals an update keeps isn't written.
         *
         * `currentMutual` is the mutual being written: for one the update keeps, the stored mutual with its current `mutualData`; for a new one, `mutualData` is `{}`.
         *
         * @returns the `mutualData` to store. Must be an object. If the field's `mutual` config has a `mutualDataSchema` (every `createMutualConfig` does) or `asEntity`, the result is parsed by it first: keys it doesn't declare are dropped, its defaults are filled in, and a value it refuses (a required key left out, or `null` where a key isn't nullable) fails the update on every retry, until the event reaches the dead-letter queue. For a new mutual, the parsed result becomes the whole `mutualData`. For one the update keeps, it's merged one level deep: each top-level key replaces that key's stored value whole (a nested object isn't merged), and a key left out is kept, if the schema lets it be left out and gives it no default. A key can't be removed: `null` is stored as `null` where the schema allows it, and a key set to `undefined` fails the update the same way unless the schema drops it or fills a default. To keep a value, return it from `currentMutual.mutualData`.
         */
        mutualDataProcessor?: (
          mutualIds: string[],
          currentMutual: any,
          customContext?: Record<string, any>,
        ) => Record<string, any>;
        /**
         * @description (Optional) Reference to a mutual config created by `createMutualConfig`.
         * Provides mutualData schema validation for create/update operations on this mutual relationship.
         */
        mutual?: MutualConfig;
      };
    };

    /**
     * @description (Optional) Better known as tree processor
     * This is used to prejoin entities that are not directly related as mutual.
     * For example, if `learner` entity is related to `course` entity, and `course` entity is related to `module` entity,
     * prejoins can be used to join `learner` and `module` entities.
     * With this, the `learner` entity can access the `module` entity without having to go through the `course` entity,
     * hence reducing the number of queries.
     *
     * DynamoDB best practices: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-general-normalization.html
     *
     */
    prejoins?: {
      mutualField: string;
      targetEntityType: Entity;
      entityPaths: {
        skipCache?: boolean;
        entityType: Entity;
        processor?: (items: any[], context: Record<string, any>) => any;
      }[];
    }[];
  };
  /**
   * Use this function to perform side effects on the final schema for example refine/superRefine the schema
   *
   * @param schema The final schema of the entity (the combination of `baseSchema`/`createSchema` and `mutualSchema` if specified)
   * @returns void
   *
   * @example
   * ```ts
   * effect: (schema) => {
   *   schema.refine(
   *     // refinement logic here
   *   )
   * }
   */
  effect?: (
    schema: z.ZodObject<z.ZodRawShape>,
  ) => z.ZodObject<z.ZodRawShape>;

  /**
   * @description (Optional) Use tags to create additional access patterns for the entity.
   * Time complexity for retrieving tagged entities is O(1).
   *
   * The following configuration will create a tag named `region` for the `organization` entity grouped by `region`.
   * You would then be able to retrieve all organizations in a specific region by:
   * GET `/core/tag/organization/region?group={region_name}`
   *
   * @example
   *
   * ```ts
   * {
   *   name: 'organization',
   *   tags: [
   *    {
   *      name: 'region',
   *      processor: (entity) => {
   *        return [
   *          {
   *            group: entity.data.region
   *          }
   *        ]
   *      },
   *    }
   *   ]
   * }
   * ```
   *
   * @description
   *
   * The following configuration will create a tag named `dob` for the `user` entity sorted by `dob`.
   * You would then be able to retrieve all users sorted by `dob` by:
   * GET `/core/tag/user/dob?start=2000-01-01&end=2020-12-31`
   *
   * @example
   * ```ts
   * {
   *   name: 'user',
   *   tags: [
   *    {
   *      name: 'dob',
   *      processor: (entity) => {
   *        return [
   *          {
   *            sortValue: entity.data.dob
   *          }
   *        ]
   *      },
   *    }
   *   ]
   * }
   * ```
   */
  tags?: {
    name: string;
    processor: (entity: {
      entityId: string;
      entityType: string;
      data: Record<string, any>;
      createdAt: string;
      updatedAt: string;
    }) => {
      group?: string;
      sortValue?: string;
    }[];
  }[];

  /**
   * @description (Optional) Configure a DynamoDB TTL for this entity. When set, `expiresAt`
   * is computed via `processor` on create, and recomputed on every update/upsert. Once past,
   * DynamoDB automatically deletes the item (and its derived index rows, since they all carry
   * the same `expiresAt`).
   *
   * `processor` returning `undefined` means "no TTL" for that record. On updates, an `undefined`
   * result leaves any existing `expiresAt` untouched rather than clearing it.
   *
   * @example
   * ```ts
   * // fixed 30-day TTL from creation/each update
   * ttl: {
   *   processor: () => Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
   * }
   * ```
   *
   * @example
   * ```ts
   * // data-driven TTL, eg. expire when a subscription ends
   * ttl: {
   *   processor: (entity) => {
   *     return entity.data.subscriptionEndsAt
   *       ? new Date(entity.data.subscriptionEndsAt)
   *       : undefined;
   *   },
   * }
   * ```
   */
  ttl?: {
    /**
     * @description Returns the expiry as epoch seconds (absolute) or a `Date`.
     * Return `undefined` for no expiry.
     */
    processor: (entity: {
      entityId: string;
      entityType: string;
      data: Record<string, any>;
      createdAt: string;
      updatedAt: string;
    }) => number | Date | undefined;
  };

  /**
   * @description (Optional) Constraints for `adjustEntity` operations.
   * When adjusting numeric fields, these constraints are enforced at the database level.
   * If an adjustment would violate a constraint, the operation is rejected.
   *
   * @deprecated Use `conditions` instead. Will be removed in a future version.
   *
   * @example
   * ```ts
   * {
   *   adjustmentConstraints: {
   *     // Static: same for all entities of this type
   *     balance: { min: 0 },
   *     credits: { min: 0, max: 10000 },
   *
   *     // Dynamic: reads constraint value from entity's own data
   *     balance: { minField: 'minBalance' },
   *     credits: { min: 0, maxField: 'creditLimit' },
   *   }
   * }
   * ```
   */
  adjustmentConstraints?: {
    [fieldName: string]: {
      /** Static minimum value */
      min?: number;
      /** Static maximum value */
      max?: number;
      /** Field name on the entity whose value is used as the minimum (must be a numeric field) */
      minField?: keyof {
        [K in keyof B as B[K] extends z.ZodNumber | z.ZodOptional<z.ZodNumber>
          ? K
          : never]: K;
      } extends never
        ? string
        : keyof {
            [K in keyof B as B[K] extends
              | z.ZodNumber
              | z.ZodOptional<z.ZodNumber>
              ? K
              : never]: K;
          };
      /** Field name on the entity whose value is used as the maximum (must be a numeric field) */
      maxField?: keyof {
        [K in keyof B as B[K] extends z.ZodNumber | z.ZodOptional<z.ZodNumber>
          ? K
          : never]: K;
      } extends never
        ? string
        : keyof {
            [K in keyof B as B[K] extends
              | z.ZodNumber
              | z.ZodOptional<z.ZodNumber>
              ? K
              : never]: K;
          };
    };
  };

  /**
   * @description Named conditions for adjustEntity operations.
   * Each condition is one of:
   * - a static `WhereConditions` object;
   * - a function `(data, adjustments) => WhereConditions`, given the entity's
   *   saved data and the adjustment deltas;
   * - `{ args, where }`, for a condition that takes values from the client:
   *   `args` is a zod object the client's values must match, and `where` is
   *   `(data, adjustments, args) => WhereConditions`.
   *
   * When defined, `$condition` is **required** in the adjustEntity request body.
   * The client sends the condition's name, or `{ name, args }`, and the server
   * resolves it to a DynamoDB ConditionExpression. Only a condition that
   * declares `args` accepts them.
   *
   * @example
   * ```ts
   * {
   *   adjustmentConditions: {
   *     withdraw: (data, adjustments) => ({
   *       balance: { $gte: (data.minBalance ?? 0) + Math.abs(adjustments?.balance ?? 0) },
   *     }),
   *     deposit: (data, adjustments) => ({
   *       balance: { $lte: 1000000 - (adjustments.balance ?? 0) },
   *     }),
   *     // $condition: { name: 'spend', args: { budget: 500 } }
   *     spend: {
   *       args: z.object({ budget: z.number().int().min(0) }),
   *       where: (data, adjustments, { budget }) => ({
   *         spent: { $lte: budget - (adjustments.spent ?? 0) },
   *       }),
   *     },
   *   }
   * }
   * ```
   */
  adjustmentConditions?: AdjustmentConditions<B, AA>;

  /**
   * @description Named conditions for updateEntity operations.
   * Each condition is one of:
   * - a static `WhereConditions` object;
   * - a function `(data) => WhereConditions`, given the entity's saved data;
   * - `{ args, where }`, for a condition that takes values from the client:
   *   `args` is a zod object the client's values must match, and `where` is
   *   `(data, args) => WhereConditions`.
   *
   * `$condition` is always **optional** for updateEntity.
   * The client sends the condition's name, or `{ name, args }`, and the server
   * resolves it to a DynamoDB ConditionExpression. Only a condition that
   * declares `args` accepts them. Replaces raw `$where` (deprecated).
   *
   * @example
   * ```ts
   * {
   *   updateConditions: {
   *     publish: { status: { $eq: 'draft' } },
   *     archive: (data) => ({ status: { $ne: 'archived' } }),
   *     // $condition: { name: 'unchangedSince', args: { version: 3 } }
   *     unchangedSince: {
   *       args: z.object({ version: z.number().int().min(0) }),
   *       where: (data, { version }) => ({ version: { $eq: version } }),
   *     },
   *   }
   * }
   * ```
   */
  updateConditions?: UpdateConditions<B, UA>;

  /**
   * @description (Optional) Opt in to accepting legacy raw `$where` on updateEntity.
   * Disabled by default: raw DynamoDB condition operators must never be
   * client-facing — an authenticated client could otherwise probe field
   * existence or guess values via the 200-vs-409 response status.
   *
   * Only enable this if you trust the caller (e.g. server-to-server) or have
   * your own validation in front of it. Prefer `updateConditions` instead.
   *
   * @default false
   */
  allowLegacyWhere?: boolean;
}
