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
 * What each entity takes on a create, by name: its fields apart from the
 * `serverOnly` ones, and its mutual fields. The CLI augments it from the configs.
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by the generated config
export interface EntityCreateMap {}

/** What each entity takes on an update, by name. */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by the generated config
export interface EntityUpdateMap {}

/**
 * The data of the mutual from each entity to each other, as a read returns it.
 * The CLI augments it from the configs, for both directions of a mutual.
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by the generated config
export interface EntityMutualMap {}

/** What a client sends to create an entity. */
export type DraftEntity<T extends Entity = Entity> =
  T extends keyof EntityCreateMap
    ? EntityCreateMap[T]
    : T extends keyof EntitySchemaMap
      ? EntitySchemaMap[T]
      : never;

/** What a client sends to update an entity: only what changes. */
export type DraftEntityUpdate<T extends Entity = Entity> =
  T extends keyof EntityUpdateMap
    ? EntityUpdateMap[T]
    : Partial<DraftEntity<T>>;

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
