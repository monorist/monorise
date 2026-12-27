import type { Entity, createEntityConfig } from '@monorise/base';
import { createMiddleware } from 'hono/factory';
import httpStatus from 'http-status';
import { z } from 'zod';
import type { EntityRepository } from '../../data/Entity';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { flattenZodError, isZodError } from '../../errors/zod-error';
import { forLog } from '../../helpers/debug';
import {
  ignoreEventNotSent,
  type publishEvent as publishEventType,
} from '../../helpers/event';
import { hasTags } from '../../helpers/has-tags';
import { toPartialUpdateSchema } from '../../helpers/update-schema';
import { EVENT } from '../../types/event';
import { jsonBody } from '../json-body';

type EntityConfigOf = ReturnType<typeof createEntityConfig>;

// Built once per entity config, as finalSchema is.
const storedSchemas = new WeakMap<object, z.AnyZodObject>();
const overwriteFinalSchemas = new WeakMap<object, z.ZodTypeAny>();

/**
 * The fields an upsert stores: `createSchema`, plus the fields only
 * `baseSchema` names, with their `baseSchema` rules. `createSchema` alone
 * would drop those, which an update keeps. An upsert can't tell an insert
 * from an overwrite before it writes, so it keeps them in both.
 *
 * Those fields are taken as an update takes them: optional, with no default
 * filled in, so an overwrite that leaves one out doesn't write its default
 * over the stored value. The finalSchema parse still requires the ones
 * `baseSchema` requires.
 */
const storedSchema = (config: EntityConfigOf): z.AnyZodObject => {
  const { baseSchema, createSchema } = config;
  if (!createSchema) return baseSchema;
  let schema = storedSchemas.get(config);
  if (!schema) {
    const baseShape = (
      toPartialUpdateSchema(baseSchema) as { shape?: z.ZodRawShape }
    ).shape;
    // Only a config built by hand gets here without ZodObjects: it's stored
    // by createSchema, as before.
    if (!baseShape || typeof createSchema.extend !== 'function') {
      return createSchema;
    }
    const baseOnly = Object.fromEntries(
      Object.entries(baseShape).filter(
        ([field]) => !(field in createSchema.shape),
      ),
    );
    // createSchema's own handling of unknown keys stays as it was.
    schema = createSchema.extend(baseOnly);
    storedSchemas.set(config, schema);
  }
  return schema;
};

/**
 * The schema an upsert checks its whole body against first, as create checks
 * finalSchema, so the type's `effect` applies. finalSchema holds
 * `createMutualSchema`, so an overwrite of a type that has one is checked
 * against the same schema built with `mutualSchema`: a relationship required
 * only on create isn't required there.
 */
const finalSchemaFor = (
  config: EntityConfigOf,
  isCreate: boolean,
): z.ZodTypeAny => {
  if ((isCreate || !config.mutual?.createMutualSchema) && config.finalSchema) {
    return config.finalSchema;
  }
  let schema = overwriteFinalSchemas.get(config);
  if (!schema) {
    const merged = z.object({
      ...config.baseSchema.shape,
      ...config.createSchema?.shape,
      ...config.mutual?.mutualSchema?.shape,
    });
    schema = config.effect ? config.effect(merged) : merged;
    overwriteFinalSchemas.set(config, schema);
  }
  return schema;
};

/**
 * Parses the body with the final schema. A type's `effect` can throw on a
 * body it wasn't written for, such as one that leaves out a field only create
 * requires, which an overwrite can. That's answered as a refused body, not a
 * server error.
 */
const checkFinalSchema = (schema: z.ZodTypeAny, body: unknown) => {
  try {
    schema.parse(body);
  } catch (err) {
    if (isZodError(err)) throw err;
    console.warn(
      "[monorise] An upsert's body was refused: the entity's effect threw on it.",
      forLog(err),
    );
    throw new z.ZodError([
      {
        code: 'custom',
        path: [],
        message:
          "The entity's effect couldn't check this body, so it was refused.",
      },
    ]);
  }
};

export class UpsertEntityController {
  constructor(
    private EntityConfig: Record<Entity, ReturnType<typeof createEntityConfig>>,
    private entityRepository: EntityRepository,
    private publishEvent: typeof publishEventType,
  ) {}

  controller = createMiddleware(async (c) => {
    const { entityType, entityId } = c.req.param() as {
      entityType: Entity;
      entityId: string;
    };

    try {
      const entityConfig = this.EntityConfig[entityType];
      const mutual = entityConfig.mutual;
      const mutualSchema = mutual?.mutualSchema;

      // A type with no relationships has no mutualSchema, and is upserted
      // like any other: only its entity fields are validated and written.
      if (!entityConfig.baseSchema) {
        throw new StandardError(
          StandardErrorCode.INVALID_ENTITY_TYPE,
          'Invalid entity type',
        );
      }

      const body = await jsonBody(c);

      // An upsert is unconditional. The schemas would drop these, and a
      // client that relies on one would overwrite what it meant to protect.
      const refused = ['$condition', '$where'].find(
        (key) => body[key] !== undefined,
      );
      if (refused) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          code: 'API_VALIDATION_ERROR',
          message: `An upsert takes no ${refused}; update the entity with PATCH to use one`,
        });
      }

      // Upsert has no separate create/update controller of its own — it's
      // one endpoint that inserts or overwrites depending on whether
      // entityId already exists (entityRepository.upsertEntity itself
      // decides this via a conditional update, falling back to create()
      // only on failure). To apply createMutualSchema on the insert case
      // (matching EntityService.createEntity's own behavior), we need to
      // know which case this is BEFORE validating — a plain existence check
      // here, distinct from (and racing with, in principle) the actual
      // upsert below.
      //
      // Only paid for entity types that actually opted into
      // createMutualSchema — upsertEntity itself deliberately avoids this
      // exact read (see its own comment), so every other entity type keeps
      // that single-round-trip behavior unchanged.
      //
      // The race is accepted, but is a little more real than it might look:
      // getEntity is an eventually-consistent read (no ConsistentRead), so a
      // create immediately followed by an upsert within the replication
      // window can read empty, take the strict branch, and 400 a legitimate
      // update. Rarer than a true concurrent-write race, and confining the
      // extra read to opt-in entity types keeps the blast radius small.
      const isCreate = mutual?.createMutualSchema
        ? await this.entityRepository
            .getEntity(entityType, entityId)
            .then(() => false)
            .catch((err) => {
              if (
                err instanceof StandardError &&
                err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
              ) {
                return true;
              }
              throw err;
            })
        : false;

      // Falls back to mutualSchema if effectiveMutualSchema somehow wasn't
      // computed — it never is in practice, since createEntityConfig always
      // derives it from the same mutualSchema.
      const effectiveMutualSchema = isCreate
        ? (entityConfig.effectiveMutualSchema ?? mutualSchema)
        : mutualSchema;

      checkFinalSchema(finalSchemaFor(entityConfig, isCreate), body);
      const parsedEntityPayload = storedSchema(entityConfig).parse(body);
      const parsedMutualPayload = effectiveMutualSchema?.parse(body);

      const entity = await this.entityRepository.upsertEntity(
        entityType,
        entityId,
        parsedEntityPayload,
      );

      // As EntityService.updateEntity: the entity is saved, so every event is
      // sent, and one that wasn't is logged and counted, not answered as a
      // failure.
      if (parsedMutualPayload) {
        const byEntityType = entityType;
        const byEntityId = entity.entityId;
        const publishEventPromises = [];

        for (const [fieldKey, config] of Object.entries(
          mutual?.mutualFields || {},
        )) {
          // Only the fields the body names. The processor takes an event's
          // list as the whole set of links, so an event for a field left out
          // would remove every link in it. That includes a value the schema
          // filled in, such as a .default([]); PATCH avoids it by parsing
          // with a partial schema. An empty list the body sends is still
          // sent: it's how a body removes them.
          if ((body as Record<string, unknown>)[fieldKey] === undefined) {
            continue;
          }
          const mutualPayload = (
            parsedMutualPayload as Record<string, unknown>
          )[fieldKey];
          if (!mutualPayload) continue;
          const toMutualIds = config.toMutualIds;

          publishEventPromises.push(
            this.publishEvent({
              event: EVENT.CORE.ENTITY_MUTUAL_TO_UPDATE,
              payload: {
                byEntityType,
                byEntityId,
                entityType: config.entityType,
                field: fieldKey,
                mutualIds: toMutualIds
                  ? toMutualIds(mutualPayload)
                  : mutualPayload,
                customContext: toMutualIds ? mutualPayload : {},
                publishedAt: entity.updatedAt || new Date().toISOString(),
              },
            }),
          );
        }
        for (const result of await Promise.allSettled(publishEventPromises)) {
          if (result.status === 'rejected') ignoreEventNotSent(result.reason);
        }
      }

      // The tag processor takes this event as it takes entity-created and
      // entity-updated, and its rule skips the ones with hasTags: false.
      await this.publishEvent({
        event: EVENT.CORE.ENTITY_UPSERTED,
        payload: {
          entityType,
          entityId: entity.entityId,
          payload: body,
          hasTags: hasTags(this.EntityConfig, entityType),
        },
      }).catch(ignoreEventNotSent);

      return c.json(entity);
    } catch (err) {
      if (isZodError(err)) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          code: 'API_VALIDATION_ERROR',
          message: 'API validation failed',
          details: flattenZodError(err),
        });
      }

      if (
        err instanceof StandardError &&
        (err.code === StandardErrorCode.EMAIL_EXISTS ||
          err.code === StandardErrorCode.INVALID_ENTITY_ID ||
          err.code === StandardErrorCode.INVALID_ENTITY_TYPE)
      ) {
        c.status(httpStatus.BAD_REQUEST);
        return c.json({
          ...err.toJSON(),
        });
      }

      if (
        err instanceof StandardError &&
        (err.code === StandardErrorCode.UNIQUE_VALUE_EXISTS ||
          err.code === StandardErrorCode.TRANSACTION_CONFLICT)
      ) {
        c.status(httpStatus.CONFLICT);
        return c.json({
          ...err.toJSON(),
        });
      }

      throw err;
    }
  });
}
