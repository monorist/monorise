/**
 * A request to Monorise Core, described as the operations rules are written
 * against: one per thing it reads or writes. Rules on operations rather than
 * URLs can't be bypassed by a different request shape: a transaction's
 * `deleteEntity` and a `DELETE /entity/...` are the same operation.
 */

import { changesOnTheWay } from './path-segment';
import type { ApiKeyMutualDataFields, EntitySchemaMap } from '@monorise/base';

/**
 * `adjust` adds an amount to numeric fields (`POST /entity/:type/:id/adjust`).
 * API key policies count it as an update; rules keep it apart, so a rule
 * written for the values an update sets never approves an adjust.
 */
export type EntityAction =
  | 'get'
  | 'list'
  | 'create'
  | 'update'
  | 'adjust'
  | 'delete';

/** Relationships have a single `read`: their listings are bounded by `byEntityId`. */
export type RelationshipAction = 'read' | 'create' | 'update' | 'delete';

/**
 * An entity's fields, from the generated `EntitySchemaMap`. Rules see the
 * payload before Core validates it, so every field may be missing.
 */
export type EntityPayload<T extends string = string> = string extends T
  ? Record<string, unknown>
  : T extends keyof EntitySchemaMap
    ? Partial<EntitySchemaMap[T]>
    : Record<string, unknown>;

/** An entity's numeric fields: what an `adjust` adds amounts to. */
export type EntityAdjustments<T extends string = string> = string extends T
  ? Record<string, number>
  : T extends keyof EntitySchemaMap
    ? {
        [K in keyof EntitySchemaMap[T] as NonNullable<
          EntitySchemaMap[T][K]
        > extends number
          ? K
          : never]?: number;
      }
    : Record<string, number>;

type MutualDataField<
  By extends string,
  To extends string,
> = By extends keyof ApiKeyMutualDataFields
  ? To extends keyof ApiKeyMutualDataFields[By]
    ? Extract<ApiKeyMutualDataFields[By][To], string>
    : string
  : string;

/** A relationship's `mutualData`, with the field names the generated config declares. */
export type MutualDataPayload<
  By extends string = string,
  To extends string = string,
> = { [K in MutualDataField<By, To>]?: unknown };

export type EntityOperation<
  T extends string = string,
  A extends EntityAction = EntityAction,
> = {
  kind: 'entity';
  action: A;
  entityType: T;
  entityId?: string;
  /** The fields a `create` or `update` sets. */
  payload?: A extends 'adjust' ? never : EntityPayload<T>;
  /**
   * The name of the condition an `update` or `adjust` must meet: the body's
   * `$condition`, or a transaction entry's `condition`, whether sent as the
   * name or as `{ name, args }`.
   */
  condition?: string;
  /**
   * The values sent with the condition, from `{ name, args }`. Core checks
   * them against the condition's `args` schema after the rules run, so a rule
   * sees them as the client sent them.
   */
  conditionArgs?: unknown;
  /**
   * An `update`'s legacy `$where`. Core refuses one unless the entity sets
   * `allowLegacyWhere`.
   */
  where?: unknown;
  /** The amount an `adjust` adds to each numeric field. */
  adjustments?: 'adjust' extends A ? EntityAdjustments<T> : never;
  /**
   * The relationship this entity materializes, when creating the relationship
   * also creates it (`asEntity`).
   */
  asEntityOf?: Pick<
    RelationshipOperation,
    'byEntityType' | 'byEntityId' | 'entityType' | 'entityId'
  >;
  /**
   * A `list`'s query, as Core reads it: the search term of an entity listing,
   * trimmed as Core trims it, or the sort value a tag listing matches. A tag
   * listing has none when it sends `start` or `end`, since Core then ignores
   * it.
   */
  query?: string;
  /** The field and value of a get by unique field. */
  unique?: { field: string; value: string };
  /**
   * A `get` that reads the latest write (`?latest=true`): by ID at twice the
   * read capacity, by unique field at about four times.
   */
  latest?: boolean;
  /** The tag a `list` queries. */
  tag?: string;
  /** The tag group a tag listing reads, often what a rule scopes by. */
  group?: string;
  /**
   * The range a `list` reads: Core's `start` and `end` query parameters. An
   * entity listing has them only when both are non-empty and it isn't a search,
   * since Core reads a range only then. A tag listing has either one alone,
   * which Core reads as from `start` or up to `end`.
   */
  start?: string;
  end?: string;
  /**
   * The most a `list` returns: Core's `limit`, as the number Core reads.
   * Absent when the client sent none or 0, which Core doesn't enforce, or
   * when Core ignores it, as for a search (`query` on an entity listing).
   */
  limit?: number;
  /**
   * Where a `list` continues from: Core's `lastKey`, the key the previous page
   * ended on. DynamoDB refuses one from outside the read, so it can't move a
   * read to another tag, group or range. Absent when Core ignores it.
   */
  lastKey?: string;
  /** Position in a transaction's `operations`. */
  operationIndex?: number;
};

export type RelationshipOperation<
  By extends string = string,
  To extends string = string,
  A extends RelationshipAction = RelationshipAction,
> = {
  kind: 'relationship';
  action: A;
  byEntityType: By;
  /**
   * Absent for a relationship field on an entity whose ID Core generates, and
   * for every hop of a chain query after the first.
   */
  byEntityId?: string;
  entityType: To;
  /**
   * Absent when listing, for the relationships an update's new list removes,
   * and for a relationship field whose IDs only Core knows: one with
   * `toMutualIds`, or a value that isn't a list of IDs.
   */
  entityId?: string;
  payload?: MutualDataPayload<By, To>;
  /**
   * The most a listing returns: Core's `limit`, as the number Core reads.
   * Absent when the client sent none or 0, and then Core returns every
   * relationship, and on chain queries, which Core reads in full.
   */
  limit?: number;
  /**
   * Where a listing continues from: Core's `lastKey`. DynamoDB refuses one
   * from another `byEntityId` or entity type. Absent on chain queries.
   */
  lastKey?: string;
  /**
   * A `read` of the latest write (`?latest=true`), at twice the read
   * capacity. On a chain query, every hop is read so.
   */
  latest?: boolean;
  operationIndex?: number;
};

export type RouteOperation = {
  kind: 'route';
  method: string;
  /** The path under `/core`, e.g. `/app/invite-casting`. */
  path: string;
  body?: unknown;
  /** Segments the matching route rule's `:param`s captured. */
  params?: Record<string, string>;
};

export type ProxyOperation =
  | EntityOperation
  | RelationshipOperation
  | RouteOperation;

export type ParseResult =
  | { ok: true; operations: ProxyOperation[] }
  | { ok: false; status: 400 | 404; message: string };

/**
 * The parts of the generated config the parser reads: which payload fields of
 * each entity are relationships, to which entity type, which relationships
 * materialize an entity (`asEntity`), and which fields' IDs Core computes
 * (`toMutualIds`).
 */
export type ProxyEntityConfig = Record<
  string,
  {
    mutual?: {
      mutualFields?: Record<
        string,
        {
          entityType: string;
          mutual?: { asEntity?: { name: string } };
          toMutualIds?: (...args: never[]) => unknown;
        }
      >;
    };
  }
>;

const hasOwn = (object: object, key: string) =>
  Object.prototype.hasOwnProperty.call(object, key);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

type ConditionFields = Pick<EntityOperation, 'condition' | 'conditionArgs'>;

// A name as Core's isNamedCondition accepts it: a string that isn't blank.
const isConditionName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/**
 * A `$condition` or transaction `condition`, as the name or `{ name, args }`.
 * One without a name, or with a blank one, gives no condition: Core refuses
 * it (a transaction entry's empty string reads as none), so a rule never sees
 * a condition Core won't run.
 */
const conditionFields = (value: unknown): ConditionFields => {
  if (isConditionName(value)) return { condition: value };
  if (isRecord(value) && isConditionName(value.name)) {
    return {
      condition: value.name,
      ...(value.args === undefined ? {} : { conditionArgs: value.args }),
    };
  }
  return {};
};

const notFound = (message: string): ParseResult => ({
  ok: false,
  status: 404,
  message,
});

const invalid = (message: string): ParseResult => ({
  ok: false,
  status: 400,
  message,
});

// The entity type a relationship materializes (`asEntity`). Its mutual
// config can sit on either side, as in Core.
const asEntityType = (
  entityConfig: ProxyEntityConfig | undefined,
  byEntityType: string,
  entityType: string,
) => {
  const declared = (from: string, to: string) => {
    const fields =
      entityConfig && hasOwn(entityConfig, from)
        ? entityConfig[from].mutual?.mutualFields
        : undefined;
    return Object.values(fields ?? {}).find(
      (field) => field.entityType === to && field.mutual,
    )?.mutual?.asEntity?.name;
  };
  return (
    declared(byEntityType, entityType) ?? declared(entityType, byEntityType)
  );
};

/**
 * A relationship create, followed by a create of the entity it materializes
 * when it has an `asEntity`: the relationship's `mutualData` becomes that
 * entity's data. `requestedAsEntity` is one the request names, which wins
 * over the config's. Updates and deletes reach that entity by replication,
 * so only the create is described. Core also writes the new entity's own
 * relationship fields, when the `mutualData` has them.
 */
const relationshipCreate = (
  entityConfig: ProxyEntityConfig | undefined,
  relationship: RelationshipOperation,
  requestedAsEntity?: string,
): ProxyOperation[] => {
  const { byEntityType, byEntityId, entityType, entityId, payload } =
    relationship;
  const asEntity =
    requestedAsEntity || asEntityType(entityConfig, byEntityType, entityType);
  if (!asEntity) return [relationship];
  return [
    relationship,
    {
      kind: 'entity',
      action: 'create',
      entityType: asEntity,
      ...(payload === undefined ? {} : { payload }),
      asEntityOf: { byEntityType, byEntityId, entityType, entityId },
      ...(relationship.operationIndex === undefined
        ? {}
        : { operationIndex: relationship.operationIndex }),
    },
    ...relationshipFieldOperations(
      entityConfig,
      asEntity,
      undefined,
      payload,
      'create',
      relationship.operationIndex,
    ),
  ];
};

/**
 * A relationship field in an entity payload writes the relationship from that
 * entity to each listed ID. On create it only adds relationships. On update
 * the new list replaces the old one, so it can also remove relationships the
 * request doesn't name: one `delete` without an `entityId` stands for those.
 *
 * Core computes the IDs of a field with `toMutualIds` from the value its
 * schema parses, so the proxy can't know them: one `create` without an
 * `entityId` stands for them all. So does it for anything in the value that
 * isn't an ID, which Core's schema may still accept.
 */
const relationshipFieldOperations = (
  entityConfig: ProxyEntityConfig | undefined,
  entityType: string,
  entityId: string | undefined,
  payload: Record<string, unknown> | undefined,
  write: 'create' | 'update',
  operationIndex: number | undefined,
): ProxyOperation[] => {
  const config =
    entityConfig && hasOwn(entityConfig, entityType)
      ? entityConfig[entityType]
      : undefined;
  const fields = config?.mutual?.mutualFields;
  if (!payload || !fields) return [];

  const operations: ProxyOperation[] = [];
  for (const [field, value] of Object.entries(payload)) {
    if (!hasOwn(fields, field)) continue;
    const base = {
      kind: 'relationship' as const,
      byEntityType: entityType,
      byEntityId: entityId,
      entityType: fields[field].entityType,
      ...(operationIndex === undefined ? {} : { operationIndex }),
    };
    const { toMutualIds, mutual } = fields[field];
    const listed: unknown[] = toMutualIds || !Array.isArray(value) ? [] : value;
    const ids: (string | undefined)[] = listed.filter(
      (id): id is string => typeof id === 'string',
    );
    // Core writes no relationships for null.
    const hasUnknownIds =
      value !== null &&
      (toMutualIds !== undefined ||
        !Array.isArray(value) ||
        ids.length < listed.length);
    if (hasUnknownIds) ids.push(undefined);
    for (const id of ids) {
      operations.push(
        ...relationshipCreate(
          entityConfig,
          {
            ...base,
            action: 'create',
            ...(id === undefined ? {} : { entityId: id }),
          },
          mutual?.asEntity?.name,
        ),
      );
    }
    if (write === 'update') operations.push({ ...base, action: 'delete' });
  }
  return operations;
};

const entityWrite = (
  entityConfig: ProxyEntityConfig | undefined,
  actions: ('create' | 'update')[],
  entityType: string,
  entityId: string | undefined,
  payload: Record<string, unknown> | undefined,
  operationIndex?: number,
  condition: Pick<
    EntityOperation,
    'condition' | 'conditionArgs' | 'where'
  > = {},
): ProxyOperation[] => {
  const index = operationIndex === undefined ? {} : { operationIndex };
  return [
    ...actions.map(
      (action): EntityOperation => ({
        kind: 'entity',
        action,
        entityType,
        ...(entityId === undefined ? {} : { entityId }),
        ...(payload === undefined ? {} : { payload }),
        ...condition,
        ...index,
      }),
    ),
    ...relationshipFieldOperations(
      entityConfig,
      entityType,
      entityId,
      payload,
      // An upsert can update, so its relationship fields count as an update's.
      actions.includes('update') ? 'update' : 'create',
      operationIndex,
    ),
  ];
};

// Core refuses more than these with a 400, so they're refused here before any
// rule runs: each hop and operation is one more rule to run.
const MAX_CHAIN_TYPES = 10;
const MAX_TRANSACTION_OPERATIONS = 100;

const transactionOperations = (
  entityConfig: ProxyEntityConfig | undefined,
  body: unknown,
): ParseResult => {
  const entries = isRecord(body) ? body.operations : undefined;
  if (!Array.isArray(entries)) {
    return invalid('Request body must contain an "operations" array');
  }
  if (entries.length > MAX_TRANSACTION_OPERATIONS) {
    return invalid(
      `A transaction takes at most ${MAX_TRANSACTION_OPERATIONS} operations`,
    );
  }

  const operations: ProxyOperation[] = [];
  for (const [operationIndex, entry] of entries.entries()) {
    if (!isRecord(entry) || typeof entry.entityType !== 'string') {
      return invalid(`Operation ${operationIndex} has no entityType`);
    }
    const { entityType } = entry;
    const entityId = isId(entry.entityId) ? entry.entityId : undefined;
    const payload = isRecord(entry.payload) ? entry.payload : undefined;
    const condition = conditionFields(entry.condition);

    switch (entry.operation) {
      case 'createEntity':
      case 'updateEntity':
        operations.push(
          ...entityWrite(
            entityConfig,
            [entry.operation === 'createEntity' ? 'create' : 'update'],
            entityType,
            entityId,
            payload,
            operationIndex,
            // Core runs no condition on a create, so it carries none.
            entry.operation === 'updateEntity' ? condition : {},
          ),
        );
        break;
      case 'adjustEntity':
        operations.push({
          kind: 'entity',
          action: 'adjust',
          entityType,
          ...(entityId === undefined ? {} : { entityId }),
          ...(isRecord(entry.adjustments)
            ? { adjustments: entry.adjustments as Record<string, number> }
            : {}),
          ...condition,
          operationIndex,
        });
        break;
      case 'deleteEntity':
        operations.push({
          kind: 'entity',
          action: 'delete',
          entityType,
          ...(entityId === undefined ? {} : { entityId }),
          operationIndex,
        });
        break;
      case 'createMutual':
      case 'updateMutual':
      case 'deleteMutual': {
        if (
          typeof entry.byEntityType !== 'string' ||
          typeof entry.byEntityId !== 'string'
        ) {
          return invalid(
            `Operation ${operationIndex} needs byEntityType and byEntityId`,
          );
        }
        const relationship: RelationshipOperation = {
          kind: 'relationship',
          action:
            entry.operation === 'createMutual'
              ? 'create'
              : entry.operation === 'updateMutual'
                ? 'update'
                : 'delete',
          byEntityType: entry.byEntityType,
          byEntityId: entry.byEntityId,
          entityType,
          ...(entityId === undefined ? {} : { entityId }),
          ...(payload === undefined ? {} : { payload }),
          operationIndex,
        };
        // A transaction's createMutual uses only the config's asEntity.
        operations.push(
          ...(relationship.action === 'create'
            ? relationshipCreate(entityConfig, relationship)
            : [relationship]),
        );
        break;
      }
      default:
        return invalid(
          `Operation ${operationIndex} has an unknown operation '${String(entry.operation)}'`,
        );
    }

    // Core generates an ID for a create without one. Any other entry needs
    // one, and as a string: Core would otherwise act on an ID no rule saw.
    const generatesId = entry.operation === 'createEntity' && !entry.entityId;
    if (!generatesId && entityId === undefined) {
      return invalid(`Operation ${operationIndex} needs a string entityId`);
    }
  }
  return { ok: true, operations };
};

const decode = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
};

type ProxyRequest = {
  method: string;
  path: string;
  searchParams: URLSearchParams;
  body: unknown;
  entityConfig?: ProxyEntityConfig;
};

const describeRequest = ({
  method,
  path,
  searchParams,
  body,
  entityConfig,
}: ProxyRequest): ParseResult => {
  // An empty segment, or one that Core would read differently, would be
  // described as another route or ID than the one Core acts on.
  const decoded = (path === '/' ? [] : path.split('/').slice(1)).map(decode);
  if (decoded.some((segment) => !segment || changesOnTheWay(segment))) {
    return invalid('Malformed path');
  }
  const [root, ...rest] = decoded as string[];
  const verb = method.toUpperCase();
  const payload = isRecord(body) ? body : undefined;
  const unknown = notFound(`Monorise Core has no route ${verb} ${path}`);
  const one = (operation: ProxyOperation): ParseResult => ({
    ok: true,
    operations: [operation],
  });
  // Present query parameters only, so operations stay comparable. Like
  // Core's router, `get` takes the first of a repeated parameter.
  const params = (...names: ('query' | 'group' | 'start' | 'end')[]) =>
    Object.fromEntries(
      names.flatMap((name) => {
        const value = searchParams.get(name);
        return value ? [[name, value]] : [];
      }),
    );
  // The page a listing reads. `Number`, as Core reads `limit`: a value that
  // isn't a number comes through as NaN, which fails any comparison. Core
  // caps nothing at 0 (a relationship listing then returns every match), so
  // 0, like an empty or missing limit, is absent.
  const page = (): { limit?: number; lastKey?: string } => {
    const limit = Number(searchParams.get('limit') ?? '');
    const lastKey = searchParams.get('lastKey');
    return {
      ...(limit !== 0 ? { limit } : {}),
      ...(lastKey ? { lastKey } : {}),
    };
  };

  if (root === 'entity') {
    const [entityType, second, third, fourth] = rest;
    if (rest.length === 1 && verb === 'GET') {
      // ListEntitiesController trims the query and searches when it's
      // non-empty, so a blank one lists. A search returns every match: no
      // page and no range. A listing reads a range only with both `start`
      // and `end` non-empty; with one alone it lists as if neither were sent.
      const query = searchParams.get('query')?.trim();
      const range =
        !query && searchParams.get('start') && searchParams.get('end')
          ? params('start', 'end')
          : {};
      return one({
        kind: 'entity',
        action: 'list',
        entityType,
        ...(query ? { query } : {}),
        ...range,
        ...(query ? {} : page()),
      });
    }
    if (rest.length === 1 && verb === 'POST') {
      // Core generates an ID for a falsy one.
      if (payload?.entityId && !isId(payload.entityId)) {
        return invalid('entityId must be a string');
      }
      const entityId = isId(payload?.entityId) ? payload.entityId : undefined;
      return {
        ok: true,
        operations: entityWrite(
          entityConfig,
          ['create'],
          entityType,
          entityId,
          payload,
        ),
      };
    }
    if (rest.length === 4 && second === 'unique' && verb === 'GET') {
      return one({
        kind: 'entity',
        action: 'get',
        entityType,
        unique: { field: third, value: fourth },
        // As GetEntityByUniqueFieldValueController reads it.
        ...(searchParams.get('latest') === 'true' ? { latest: true } : {}),
      });
    }
    if (rest.length === 3 && third === 'adjust' && verb === 'POST') {
      // As AdjustEntityController reads the body.
      const { $condition: condition, ...adjustments } = payload ?? {};
      return one({
        kind: 'entity',
        action: 'adjust',
        entityType,
        entityId: second,
        ...(payload === undefined
          ? {}
          : { adjustments: adjustments as Record<string, number> }),
        ...conditionFields(condition),
      });
    }
    if (rest.length === 2) {
      const write = (
        actions: ('create' | 'update')[],
        data = payload,
        condition?: ConditionFields & { where?: unknown },
      ): ParseResult => ({
        ok: true,
        operations: entityWrite(
          entityConfig,
          actions,
          entityType,
          second,
          data,
          undefined,
          condition,
        ),
      });
      if (verb === 'GET') {
        return one({
          kind: 'entity',
          action: 'get',
          entityType,
          entityId: second,
          // As GetEntityController reads it.
          ...(searchParams.get('latest') === 'true' ? { latest: true } : {}),
        });
      }
      if (verb === 'PUT') return write(['create', 'update']);
      if (verb === 'PATCH') {
        // As UpdateEntityController reads the body: these aren't data.
        if (payload === undefined) return write(['update']);
        const { $condition: condition, $where: where, ...data } = payload;
        return write(['update'], data, {
          ...conditionFields(condition),
          ...(where === undefined ? {} : { where }),
        });
      }
      if (verb === 'DELETE') {
        return one({
          kind: 'entity',
          action: 'delete',
          entityType,
          entityId: second,
        });
      }
    }
    return unknown;
  }

  if (root === 'mutual') {
    const [byEntityType, byEntityId, entityType, entityId] = rest;
    // As the relationship controllers read it.
    const latest =
      verb === 'GET' && searchParams.get('latest') === 'true'
        ? { latest: true }
        : {};
    if (rest.length === 3 && verb === 'GET') {
      // A chain query reads every relationship along the chain. Only the
      // first hop's byEntityId is known before Core runs the query.
      const chain = searchParams.get('chainEntityQuery');
      const chainTypes = chain ? chain.split(',') : [];
      if (chainTypes.length > MAX_CHAIN_TYPES) {
        return invalid(
          `chainEntityQuery takes at most ${MAX_CHAIN_TYPES} entity types`,
        );
      }
      const types = [byEntityType, ...chainTypes, entityType];
      return {
        ok: true,
        operations: types.slice(1).map(
          (to, hop): RelationshipOperation => ({
            kind: 'relationship',
            action: 'read',
            byEntityType: types[hop],
            ...(hop === 0 ? { byEntityId } : {}),
            entityType: to,
            // A chain query reads every hop in full.
            ...(chain ? {} : page()),
            ...latest,
          }),
        ),
      };
    }
    if (rest.length === 4) {
      const action: RelationshipAction | undefined =
        verb === 'GET'
          ? 'read'
          : verb === 'POST'
            ? 'create'
            : verb === 'PATCH'
              ? 'update'
              : verb === 'DELETE'
                ? 'delete'
                : undefined;
      if (action) {
        const relationship: RelationshipOperation = {
          kind: 'relationship',
          action,
          byEntityType,
          byEntityId,
          entityType,
          entityId,
          ...(payload === undefined || action === 'read' || action === 'delete'
            ? {}
            : { payload }),
          ...latest,
        };
        return {
          ok: true,
          operations:
            action === 'create'
              ? // CreateMutualController passes ?asEntity= to the service.
                relationshipCreate(
                  entityConfig,
                  relationship,
                  searchParams.get('asEntity') ?? undefined,
                )
              : [relationship],
        };
      }
    }
    return unknown;
  }

  if (root === 'tag' && rest.length === 2 && verb === 'GET') {
    return one({
      kind: 'entity',
      action: 'list',
      entityType: rest[0],
      tag: rest[1],
      // TagRepository.listTags reads `query` only without `start` and `end`.
      ...(searchParams.get('start') || searchParams.get('end')
        ? params('group', 'start', 'end')
        : params('group', 'query')),
      ...page(),
    });
  }

  if (root === 'transaction' && rest.length === 0 && verb === 'POST') {
    return transactionOperations(entityConfig, body);
  }

  if (root === 'app') {
    return one({
      kind: 'route',
      method: verb,
      path: `/${decoded.join('/')}`,
      ...(body === undefined ? {} : { body }),
    });
  }

  return unknown;
};

/**
 * Describes a request to Monorise Core as operations. `path` is the path
 * under `/core`, e.g. `/entity/order/123`. Paths Core doesn't serve, and the
 * WebSocket ticket route, which stays on its own route with a `full` key,
 * fail with 404 so no request reaches Core unchecked.
 */
export const parseOperations = (request: ProxyRequest): ParseResult => {
  const result = describeRequest(request);
  if (!result.ok) return result;
  // An ID from the body too: a rule that puts one in a `core.get` path would
  // look up another ID than the one Core acts on.
  for (const operation of result.operations) {
    for (const key of ['entityId', 'byEntityId'] as const) {
      const id = (operation as { entityId?: string; byEntityId?: string })[key];
      if (id && changesOnTheWay(id)) {
        return invalid(`${key} has characters that a path can't carry`);
      }
    }
  }
  return result;
};
