import type {
  AnyEntity,
  EntitySchemaMap,
  Entity as EntityType,
  NamedCondition,
} from '@monorise/base';
import * as z from 'zod';
import type { Entity, EntityRepository } from '../data/Entity';
import type { EventUtils } from '../data/EventUtils';
import type { MutualRepository } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { isZodError } from '../errors/zod-error';
import type { EntityConfigs } from '../helpers/entity-config';
import {
  ignoreEventNotSent,
  type publishEvent as publishEventType,
} from '../helpers/event';
import { hasTags } from '../helpers/has-tags';
import { EVENT } from '../types/event';
import type { ServerDraft, ServerPatch } from '../types/transaction';
import { adjustmentLimits, bothConditions } from './adjustment-schema';
import type { EntityServiceLifeCycle } from './entity-service-lifecycle';
import { assertSentLinks } from './link-data';
import { readLinkData } from './mutual.service';
import {
  resolveAdjustmentCondition,
  resolveUpdateCondition,
} from './resolve-condition';
import {
  GUARD_ATTEMPTS,
  guardConflict,
  planGuardedChange,
  writeGuarded,
} from './rule-guard';
import {
  type WriteAccess,
  assertAdjustable,
  parseCreate,
  parseUpdate,
  requireEntity,
} from './write-body';

const isMissing = (err: unknown) =>
  err instanceof StandardError &&
  (err.code === StandardErrorCode.ENTITY_NOT_FOUND ||
    err.code === StandardErrorCode.ENTITY_IS_UNDEFINED);

export class EntityService {
  constructor(
    private EntityConfig: EntityConfigs,
    private EmailAuthEnabledEntities: EntityType[],
    private entityRepository: EntityRepository,
    private publishEvent: typeof publishEventType,
    private entityServiceLifeCycle: EntityServiceLifeCycle,
    private eventUtils: EventUtils,
    // Reads the mutuals a body's mutual data depends on. Without it, that data is
    // only checked when the mutuals are written.
    private mutualRepository?: MutualRepository,
  ) {}

  private assertLinks = (
    entityType: EntityType,
    entityId: string,
    relations: Record<string, unknown>,
    access: WriteAccess,
  ) => {
    const { mutualRepository } = this;
    return assertSentLinks(
      this.EntityConfig,
      entityType,
      relations,
      'update',
      access,
      mutualRepository &&
        ((target, id) =>
          readLinkData(mutualRepository, entityType, entityId, target, id)),
    );
  };

  private readData =
    (entityType: EntityType, entityId: string) =>
    async (opts?: { consistentRead: boolean }) =>
      (
        await this.entityRepository.getEntity(entityType, entityId, {
          ...opts,
          raw: true,
        })
      ).data as Record<string, unknown>;

  private assertEmailAvailable = async (
    entityType: EntityType,
    data: Record<string, unknown>,
  ) => {
    if (
      this.EmailAuthEnabledEntities.includes(entityType) &&
      typeof data.email === 'string'
    ) {
      await this.entityRepository.getEmailAvailability(entityType, data.email);
    }
  };

  createEntity = async <T extends EntityType>({
    entityType,
    entityId,
    entityPayload,
    access = 'server',
    options,
  }: {
    entityType: T;
    entityPayload: ServerDraft<T> | Record<string, any>;
    entityId?: string;
    access?: WriteAccess;
    options?: {
      createAndUpdateDatetime?: string;
      mutualId?: string;
    };
  }) => {
    const { data, relations } = parseCreate(
      requireEntity(this.EntityConfig, entityType),
      entityPayload,
      access,
    );
    await assertSentLinks(
      this.EntityConfig,
      entityType,
      relations,
      'create',
      access,
    );
    await this.assertEmailAvailable(entityType, data);

    const entity = await this.entityRepository.createEntity(
      entityType,
      data as EntitySchemaMap[T],
      entityId,
      {
        ...(options?.mutualId && { mutualId: `MUTUAL#${options.mutualId}` }),
        createAndUpdateDatetime: options?.createAndUpdateDatetime
          ? new Date(options.createAndUpdateDatetime)
          : new Date(),
      },
    );

    // The entity is saved: an event that wasn't sent is logged and counted,
    // not answered as a failure.
    await this.entityServiceLifeCycle
      .afterCreateEntityHook(entity, relations)
      .catch(ignoreEventNotSent);

    return entity;
  };

  adjustEntity = async <T extends EntityType>({
    entityType,
    entityId,
    adjustments,
    condition,
    access = 'server',
  }: {
    entityType: T;
    entityId: string;
    adjustments: Record<string, number>;
    condition?: NamedCondition;
    access?: WriteAccess;
  }) => {
    const config = requireEntity(this.EntityConfig, entityType);
    assertAdjustable(config, adjustments, access);
    const limits = adjustmentLimits(entityType, config, adjustments);
    const { adjustmentConditions } = config;

    if (adjustmentConditions && !condition) {
      throw new StandardError(
        StandardErrorCode.INVALID_CONDITION,
        'Entity has adjustmentConditions defined; $condition is required for adjustEntity',
      );
    }
    if (condition && !adjustmentConditions) {
      throw new StandardError(
        StandardErrorCode.INVALID_CONDITION,
        `Entity '${entityType}' has no adjustmentConditions defined`,
      );
    }

    const read = this.readData(entityType, entityId);
    const entity = await writeGuarded(
      planGuardedChange(config, 'adjust', adjustments, {
        allowImmutable: access === 'server',
      }),
      read,
      async (guard, stored) => {
        const named =
          condition && adjustmentConditions
            ? await resolveAdjustmentCondition({
                condition,
                conditions: adjustmentConditions,
                adjustments,
                getEntityData: async () => stored ?? read(),
              })
            : undefined;
        return this.entityRepository.adjustEntity(
          entityType,
          entityId,
          adjustments,
          bothConditions(bothConditions(guard, named), limits),
        );
      },
    );

    await this.publishUpdated(entity);
    return entity;
  };

  updateEntity = async <T extends EntityType>({
    entityType,
    entityId,
    entityPayload,
    condition,
    access = 'server',
  }: {
    entityType: T;
    entityId: string;
    entityPayload: ServerPatch<T> | Record<string, any>;
    condition?: NamedCondition;
    access?: WriteAccess;
  }) => {
    const errorContext: Record<string, unknown> = {};
    try {
      const config = requireEntity(this.EntityConfig, entityType);
      const { data, relations } = parseUpdate(config, entityPayload, access);
      errorContext.relations = relations;
      await this.assertLinks(entityType, entityId, relations, access);

      if (condition && !config.updateConditions) {
        throw new StandardError(
          StandardErrorCode.INVALID_CONDITION,
          `Entity '${entityType}' has no updateConditions defined`,
        );
      }
      const entity = await this.writeUpdate(
        config,
        entityType,
        entityId,
        data,
        access,
        condition,
        // After the condition is resolved, so an invalid one is what's
        // reported for a body that holds nothing else.
        () => {
          if (Object.keys(data).length || Object.keys(relations).length) return;
          throw new z.ZodError([
            {
              code: 'custom',
              path: [],
              message: 'The update names no field to change.',
              input: entityPayload,
            },
          ]);
        },
      );
      errorContext.entity = entity;

      // The entity is saved. Every event is sent, and one that wasn't is
      // logged and counted by publishEvent, not answered as a failure.
      await this.eventUtils
        .publishRelationEvents('update', entity, relations, access)
        .catch(ignoreEventNotSent);
      await this.publishUpdated(entity);

      return entity;
    } catch (error) {
      if (error && typeof error === 'object') {
        (error as Record<string, unknown>).context = errorContext;
      }
      throw error;
    }
  };

  /** Writes an update that keeps the entity's rules. */
  private writeUpdate = <T extends EntityType>(
    config: AnyEntity,
    entityType: T,
    entityId: string,
    data: Record<string, unknown>,
    access: WriteAccess,
    condition?: NamedCondition,
    beforeWrite?: () => void,
  ): Promise<Entity<T>> => {
    const read = this.readData(entityType, entityId);
    return writeGuarded(
      planGuardedChange(config, 'update', data, {
        allowImmutable: access === 'server',
      }),
      read,
      async (guard, stored) => {
        const named =
          condition && config.updateConditions
            ? await resolveUpdateCondition({
                condition,
                conditions: config.updateConditions,
                getEntityData: async () => stored ?? read(),
              })
            : undefined;
        beforeWrite?.();
        return this.entityRepository.updateEntity(
          entityType,
          entityId,
          { data: data as Partial<EntitySchemaMap[T]> },
          bothConditions(guard, named),
        );
      },
    );
  };

  /**
   * Updates the entity as `updateEntity` does or, when there's none with the
   * ID, creates it as `createEntity` does. A body that leaves out a field only
   * a create requires is refused in the second case alone.
   */
  upsertEntity = async <T extends EntityType>({
    entityType,
    entityId,
    entityPayload,
    access = 'server',
  }: {
    entityType: T;
    entityId: string;
    entityPayload: Record<string, any>;
    access?: WriteAccess;
  }) => {
    const config = requireEntity(this.EntityConfig, entityType);
    const { data, relations } = parseUpdate(config, entityPayload, access);
    await this.assertLinks(entityType, entityId, relations, access);

    const read = this.readData(entityType, entityId);
    const exists = () =>
      read({ consistentRead: true }).then(
        () => true,
        (err) => {
          if (isMissing(err)) return false;
          throw err;
        },
      );
    const update = async () => {
      try {
        return await this.writeUpdate(
          config,
          entityType,
          entityId,
          data,
          access,
        );
      } catch (err) {
        // Rules for updates alone say nothing about an entity to create.
        if (isMissing(err) || (isZodError(err) && !(await exists()))) {
          return undefined;
        }
        throw err;
      }
    };
    const create = async () => {
      const created = parseCreate(config, entityPayload, access);
      // Every mutual is new, so each needs its whole data.
      await assertSentLinks(
        this.EntityConfig,
        entityType,
        created.relations,
        'create',
        access,
      );
      await this.assertEmailAvailable(entityType, created.data);
      try {
        return await this.entityRepository.createEntity(
          entityType,
          created.data as EntitySchemaMap[T],
          entityId,
        );
      } catch (err) {
        // Another request created it since: update that one.
        if (await exists()) return undefined;
        throw err;
      }
    };

    let entity: Entity<T> | undefined;
    for (let attempt = 1; !entity; attempt++) {
      if (attempt > GUARD_ATTEMPTS) throw guardConflict();
      entity = (await update()) ?? (await create());
    }

    await this.eventUtils
      .publishRelationEvents('update', entity, relations, access)
      .catch(ignoreEventNotSent);
    // The tag processor takes this event as it takes entity-created and
    // entity-updated, and its rule skips the ones with hasTags: false.
    await this.publishEvent({
      event: EVENT.CORE.ENTITY_UPSERTED,
      payload: {
        entityType,
        entityId: entity.entityId,
        payload: entityPayload,
        hasTags: hasTags(this.EntityConfig, entityType),
      },
    }).catch(ignoreEventNotSent);

    return entity;
  };

  private publishUpdated = <T extends EntityType>(entity: Entity<T>) =>
    this.publishEvent({
      event: EVENT.CORE.ENTITY_UPDATED,
      payload: {
        entityType: entity.entityType,
        entityId: entity.entityId,
        data: entity.data,
        hasTags: hasTags(this.EntityConfig, entity.entityType),
        publishedAt: entity.updatedAt || new Date().toISOString(),
      },
    }).catch(ignoreEventNotSent);

  deleteEntity = async <T extends EntityType>({
    entityType,
    entityId,
  }: {
    entityType: T;
    entityId: string;
  }) => {
    const data = await this.entityRepository.deleteEntity(entityType, entityId);

    await this.publishEvent({
      event: EVENT.CORE.ENTITY_DELETED,
      payload: {
        entityType,
        entityId,
        // For a consumer that can no longer read it.
        data,
      },
    }).catch(ignoreEventNotSent);
  };
}
