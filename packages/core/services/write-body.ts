import {
  type AnyEntity,
  type Entity as EntityType,
  deriveSchemas,
  fillDefaults,
} from '@monorise/base';
import * as z from 'zod';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import {
  type EntityConfigs,
  entityConfigOf,
  splitBody,
} from '../helpers/entity-config';
import { assertCreateRules } from './rule-guard';

type Data = Record<string, unknown>;

/**
 * Who a write is for. A `client`, such as a request with a scoped API key,
 * can't write `serverOnly` fields or change `immutable` ones. Core services
 * called from an app's own code are `server` unless told otherwise.
 */
export type WriteAccess = 'client' | 'server';

/** The entity's config. Throws INVALID_ENTITY_TYPE for an unknown type. */
export const requireEntity = (
  configs: EntityConfigs,
  entityType: EntityType | string,
): AnyEntity => {
  const entity = entityConfigOf(configs, entityType);
  if (!entity) {
    throw new StandardError(
      StandardErrorCode.INVALID_ENTITY_TYPE,
      `Unknown entity type: '${entityType}'`,
    );
  }
  return entity;
};

/** Parses a create body into the data to store and its mutual fields. */
export const parseCreate = (
  entity: AnyEntity,
  body: unknown,
  access: WriteAccess,
) => {
  const { create, serverCreate } = deriveSchemas(entity);
  if (access === 'server') {
    return splitBody(entity, serverCreate.parse(body) as Data);
  }

  const { data, relations } = splitBody(entity, create.parse(body) as Data);
  if (!entity.serverOnly.length) return { data, relations };

  // The fields the client can't send take their defaults, and the rules are
  // checked on what's stored.
  const filled = fillDefaults(entity, data);
  for (const field of entity.serverOnly) {
    if (filled[field] !== undefined) continue;
    const { success } = entity.fields[field].safeParse(undefined);
    if (!success) {
      throw new z.ZodError([
        {
          code: 'custom',
          path: [field],
          message: `'${String(field)}' is required and can only be written by the server`,
          input: body,
        },
      ]);
    }
  }
  assertCreateRules(entity, filled);
  return { data: filled, relations };
};

/** Parses an update body into the fields to write and its mutual fields. */
export const parseUpdate = (
  entity: AnyEntity,
  body: unknown,
  access: WriteAccess,
) => {
  const { update, serverUpdate } = deriveSchemas(entity);
  const schema = access === 'client' ? update : serverUpdate;
  const parsed = schema.parse(body) as Data;
  // A field sent as undefined isn't written.
  return splitBody(
    entity,
    Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => value !== undefined),
    ),
  );
};

/** Refuses an adjustment of a field the caller can't write. */
export const assertAdjustable = (
  entity: AnyEntity,
  adjustments: Record<string, number>,
  access: WriteAccess,
) => {
  if (access === 'server') return;
  const refused = Object.keys(adjustments).find((field) =>
    entity.serverOnly.includes(field),
  );
  if (refused) {
    throw new StandardError(
      StandardErrorCode.INVALID_ADJUSTMENT,
      `'${refused}' can only be written by the server`,
    );
  }
};
