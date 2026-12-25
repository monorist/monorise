import type { Entity } from '@monorise/base';
import { nanoid } from 'nanoid';

export const convertToMap = <T extends Record<string, any>>(
  data: T[],
  mapKey: string,
) => {
  const map = new Map();

  for (const i in data) {
    map.set(data[i][mapKey], data[i]);
  }

  return map;
};

export const getMutualStateKey = (
  byEntity: Entity,
  byEntityId: string | null,
  entity: Entity,
  entityId?: string,
  chainEntityQuery?: string,
) => {
  return `${byEntity}/${byEntityId}/${entity}${entityId ? `/${entityId}` : ''}${chainEntityQuery ? `?${chainEntityQuery}` : ''}`;
};

// inverse of getMutualStateKey — the chain query is stripped off first so that
// it never leaks into the trailing path segment
export const parseMutualStateKey = (stateKey: string) => {
  const queryIndex = stateKey.indexOf('?');
  const path = queryIndex === -1 ? stateKey : stateKey.slice(0, queryIndex);
  const chainEntityQuery =
    queryIndex === -1 ? undefined : stateKey.slice(queryIndex + 1);
  const [byEntity, byEntityId, entity, entityId] = path.split('/');

  return {
    byEntity: byEntity as unknown as Entity,
    byEntityId,
    entity: entity as unknown as Entity,
    entityId,
    chainEntityQuery,
  };
};

export const getTagStateKey = (
  entityType: Entity,
  tagName: string,
  params: Record<string, string | number | undefined> = {},
  // A list read through another URL can hold other entities, so it gets its
  // own key.
  customUrl?: string,
) => {
  const { lastKey, ...stateParams } = params;

  // Escape the path separator without changing ordinary filter values.
  const paramsKey = Object.entries({
    ...stateParams,
    ...(customUrl && { customUrl }),
  })
    .map(
      ([key, value]) =>
        `${key}:${String(value).replace(/[%/]/g, encodeURIComponent)}`,
    )
    .join('/');

  return `${entityType}/${tagName}/${paramsKey}`;
};

export const getUniqueFieldStateKey = (
  fieldName: string,
  fieldValue: string,
) => {
  return `${fieldName}/${fieldValue}`;
};

export const getEntityRequestKey = (
  mode: 'create' | 'upsert' | 'edit' | 'adjust' | 'delete' | 'get' | 'list' | 'search',
  entityType: Entity,
  entityId?: string,
) => {
  return `entity/${entityType}/${mode}${entityId ? `/${entityId}` : ''}`;
};

/**
 * Creates the key for one non-idempotent mutation call. The stable key stays
 * in the prefix for debugging while the nonce prevents an unrelated write
 * from receiving this call's in-flight promise.
 */
export const createMutationCallRequestKey = (requestKey: string) =>
  `${requestKey}#${nanoid()}`;

export const getMutualRequestKey = (
  mode: 'create' | 'update' | 'delete' | 'get' | 'list',
  byEntityType: Entity,
  entityType: Entity,
  byEntityId: string | null,
  entityId?: string,
  chainEntityQuery?: string,
) => {
  return `mutual/${getMutualStateKey(byEntityType, byEntityId, entityType, entityId, chainEntityQuery)}/${mode}`;
};

export const getTagRequestKey = (
  mode: 'list',
  entityType: Entity,
  tagName: string,
  params: Record<string, string | number | undefined> = {},
  customUrl?: string,
) => {
  return `tag/${getTagStateKey(entityType, tagName, params, customUrl)}/${mode}`;
};

export const getUniqueFieldRequestKey = (
  entityType: Entity,
  fieldName: string,
  value: string,
) => {
  return `entity/${entityType}/unique/${getUniqueFieldStateKey(fieldName, value)}`;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Whether two JSON values, such as entity data from the API, hold the same
 * content. Values other than plain objects and arrays, such as dates, are
 * the same only when they are the same value.
 */
export const isSameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => isSameJson(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => key in b && isSameJson(a[key], b[key]))
    );
  }
  return false;
};
