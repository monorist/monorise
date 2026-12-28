import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type {
  EntitySchemaMap,
  Entity as EntityType,
  MutualConfig,
  createEntityConfig,
} from '@monorise/base';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { DbUtils } from '../data/DbUtils';
import { Entity, type EntityRepository } from '../data/Entity';
import { Mutual, type MutualRepository } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import {
  ignoreEventNotSent,
  type publishEvent as publishEventType,
} from '../helpers/event';
import { EVENT } from '../types/event';
import type { EntityServiceLifeCycle } from './entity-service-lifecycle';
import { refreshNewLinks } from './refresh-new-links';
import { debugLog } from '../helpers/debug';

/**
 * @description Resolves the effective `asEntity` for a `createMutual` call, given the mutual
 * relationship's declarative config (set once via `createMutualConfig({ asEntity })`) and any
 * options passed directly at this call site.
 *
 * Precedence: an explicit call-site `options.asEntity` always overrides the config-level value
 * (nullish-coalescing — a caller that omits `options.asEntity` entirely falls back to the config;
 * a caller that explicitly sets it always wins). This keeps every existing imperative caller that
 * already passes `options.asEntity` completely unaffected by a config also declaring it.
 *
 * `mutualConfig.asEntity` is the full `createEntityConfig(...)` return value (see
 * `MutualConfig.asEntity` in `@monorise/base`) — its `name` field is the entity type identifier
 * (`MonoriseEntityConfig.name: string | T`), not a field literally called `entityType`.
 */
export function resolveAsEntity<A extends EntityType>(
  mutualConfig: Pick<MutualConfig, 'asEntity'> | undefined,
  callOptions: { asEntity?: A } = {},
): A | undefined {
  return (callOptions.asEntity ??
    (mutualConfig?.asEntity?.name as A | undefined)) as A | undefined;
}

type CreateMutualParams<
  B extends EntityType,
  T extends EntityType,
  A extends EntityType,
> = {
  byEntityType: B;
  byEntityId: string;
  entityType: T;
  entityId: string;
  mutualPayload?: Record<string, unknown>;
  options?: {
    // When set (here, or once on the mutual's own `createMutualConfig`), the mutual is also
    // materialized as a real Entity. That entity is always written SYNCHRONOUSLY, in the same
    // DynamoDB transaction as the mutual itself — there is no asynchronous mode. A failure to
    // write the entity therefore rolls the mutual write back too, rather than leaving an edge
    // with no projection behind it.
    asEntity?: A;
    mutualId?: string;
    // only use for migration purpose, for example when mutual is already created,
    // but when you need this mutual to be created as entity, mutual creation can be skipped
    skipMutualCreation?: boolean;
    createAndUpdateDatetime?: Date;
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues?: Record<string, AttributeValue>;
    // Entities a transaction creates alongside this mutual, keyed by
    // `entityInTransactionKey`. They aren't in the table until it commits, so
    // their data comes from here instead of a read.
    entitiesInTransaction?: ReadonlyMap<string, EntityInTransaction>;
  };
};

/** An entity a transaction creates: its data, and the stamp it's created with. */
export type EntityInTransaction = {
  data: Record<string, unknown>;
  updatedAt?: string;
};

export const entityInTransactionKey = (
  entityType: EntityType | string,
  entityId: string,
) => `${entityType}#${entityId}`;

export class MutualService {
  constructor(
    private EntityConfig: Record<
      EntityType,
      ReturnType<typeof createEntityConfig>
    >,
    private entityRepository: EntityRepository,
    private mutualRepository: MutualRepository,
    private publishEvent: typeof publishEventType,
    private ddbUtils: DbUtils,
    private entityServiceLifeCycle: EntityServiceLifeCycle,
  ) {}

  /**
   * @description Resolves the full `MutualConfig` (not just its `mutualDataSchema`) declared on
   * either side's `mutualFields` for a given entity pair — bidirectional, same lookup
   * `getMutualDataSchema` used inline before being generalized into this shared helper. Used both
   * to resolve the data schema and to resolve `asEntity`.
   *
   * Matches by entity-pair only, not by which specific `fieldKey` a caller meant — safe because
   * `packages/cli/commands/utils/generate.ts`'s `monorise build` step already rejects two
   * DIFFERENT `MutualConfig` object instances declared for the same unordered entity-type pair
   * anywhere in the whole config tree ("Conflicting mutual configs for entity pair..."), so any
   * config that reaches runtime here has at most one distinct config per pair regardless of how
   * many `fieldKey`s reference it. A build that hasn't run `monorise build` (or a hand-assembled
   * `EntityConfig` bypassing it) isn't protected by this — see that check's own comment.
   */
  private getMutualFieldConfig(
    byEntityType: EntityType,
    entityType: EntityType,
  ): MutualConfig | undefined {
    // Check byEntityType → entityType direction first, then reverse
    for (const [from, to] of [
      [byEntityType, entityType],
      [entityType, byEntityType],
    ]) {
      const mutualFields = this.EntityConfig[from]?.mutual?.mutualFields;
      if (!mutualFields) continue;

      for (const config of Object.values(mutualFields)) {
        // Checks the whole `config.mutual` object (not `config.mutual?.mutualDataSchema`, as
        // this used to) because this helper now also needs to resolve `asEntity`, not just the
        // data schema. This is a safe loosening, not a behavior change in practice: by the time
        // a `MutualConfig` reaches here, `mutualDataSchema` is always populated — either
        // authored directly, or derived from `asEntity.finalSchema` by `createMutualConfig` — so
        // every config this used to match (truthy schema) is still matched, and no additional
        // ones are.
        if (config.entityType === to && config.mutual) {
          return config.mutual;
        }
      }
    }
    return undefined;
  }

  private getMutualDataSchema(byEntityType: EntityType, entityType: EntityType) {
    return this.getMutualFieldConfig(byEntityType, entityType)?.mutualDataSchema;
  }

  /**
   * @description Everything `createMutual` does before it writes: validates the payload, reads
   * both entities, checks no live mutual exists, and builds the TransactWriteItems (plus the
   * `asEntity` projection's items, when there is one). Nothing is written. `createMutual` commits
   * the items on their own; `TransactionService` folds them into a larger transaction. Either
   * caller then runs `afterCreateEntityHook` for `entity` (when set) and publishes MUTUAL_CREATED
   * once the write has committed.
   */
  prepareCreateMutual = async <
    B extends EntityType,
    T extends EntityType,
    A extends EntityType,
  >({
    byEntityType,
    byEntityId,
    entityType,
    entityId,
    mutualPayload,
    options = {},
  }: CreateMutualParams<B, T, A>) => {
    const {
      createAndUpdateDatetime,
      mutualId,
      skipMutualCreation = false,
      ConditionExpression,
      ExpressionAttributeNames,
      ExpressionAttributeValues,
      entitiesInTransaction,
    } = options;

    // Config-level `asEntity` (declared once via `createMutualConfig({ asEntity })`) is the
    // default; an explicit call-site `options.asEntity` always wins — see `resolveAsEntity`.
    const mutualFieldConfig = this.getMutualFieldConfig(byEntityType, entityType);
    const asEntity = resolveAsEntity(mutualFieldConfig, options);

    // `mutualFieldConfig.asEntity` here is the CONFIG-declared asEntity target (from
    // `createMutualConfig`), used only to find the storage schema below — NOT the resolved
    // `asEntity` from `resolveAsEntity` above, which may have been overridden by
    // `options.asEntity` to a different entity type with no config of its own to read a schema
    // from. When a call site overrides `asEntity` without also being able to supply its own
    // storage schema, this falls back to the full `mutualDataSchema` below (unchanged, prior
    // behavior) rather than guessing at a schema for an entity type it knows nothing about.
    const asEntityStorageSchema =
      asEntity && mutualFieldConfig?.asEntity?.name === asEntity
        ? (mutualFieldConfig.asEntity.createSchema ??
            mutualFieldConfig.asEntity.baseSchema)
        : undefined;

    const errorContext: Record<string, unknown> = {
      arguments: {
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        mutualPayload,
        options,
      },
    };

    debugLog('[MONORISE_DEBUG] createMutual service start:', {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      mutualPayload,
      options,
    });

    // `asEntityStorageSchema` (createSchema ?? baseSchema), when this is an `asEntity` mutual,
    // deliberately replaces the finalSchema-derived `mutualDataSchema` for what gets PARSED AND
    // STORED here — not just for narrowing an already-full payload after the fact. Parsing
    // against `asEntityStorageSchema` directly both validates (enforces the target entity's own
    // required `createSchema` fields) and strips (drops the target entity's own further
    // `mutualFields` keys, e.g. `courseIds`) in the same step, so `mutual.mutualData` and the
    // synthetic entity's `data` never end up storing values that belong to a DIFFERENT entity's
    // relationships — see `createMutualConfig`'s own comment on why `mutualDataSchema` itself
    // stays as `finalSchema` (still used below via `getMutualFieldConfig`/hook-wiring paths).
    const mutualDataSchema = this.getMutualDataSchema(byEntityType, entityType);
    const schema =
      asEntityStorageSchema ?? mutualDataSchema ?? z.record(z.string(), z.any());
    debugLog('[MONORISE_DEBUG] createMutual schema resolved');

    const parsedMutualPayload = schema.parse(mutualPayload);
    debugLog('[MONORISE_DEBUG] createMutual payload parsed:', parsedMutualPayload);

    debugLog('[MONORISE_DEBUG] createMutual fetching entities...');
    // The link keeps each entity's createdAt as read here. A lagging read can
    // return an entity deleted from under the id; the check after the write,
    // which reads both strongly consistently, corrects it (refreshNewLinks).
    // An entity this transaction creates has none here: its link then counts
    // as the entity's, as one made before links kept it.
    const readEntity = async (
      type: EntityType,
      id: string,
    ): Promise<{
      data: Record<string, unknown>;
      updatedAt?: string;
      createdAt?: string;
    }> =>
      entitiesInTransaction?.get(entityInTransactionKey(type, id)) ??
      this.entityRepository.getEntity(type, id);
    const [byEntity, linkedEntity] = await Promise.all([
      readEntity(byEntityType, byEntityId),
      readEntity(entityType, entityId),
    ]);
    const byEntityData = byEntity.data;
    const entityData = linkedEntity.data;
    debugLog('[MONORISE_DEBUG] createMutual entities fetched:', {
      hasByEntityData: !!byEntityData,
      hasEntityData: !!entityData,
    });
    errorContext.byEntityData = byEntityData;
    errorContext.entityData = entityData;

    debugLog('[MONORISE_DEBUG] createMutual checking mutual exist...');
    await this.mutualRepository.checkMutualExist(
      byEntityType,
      byEntityId,
      entityType,
      entityId,
    );
    debugLog('[MONORISE_DEBUG] createMutual mutual does not exist (ok)');

    const currentDatetime = createAndUpdateDatetime || new Date();

    const mutual = new Mutual(
      byEntityType,
      byEntityId,
      byEntityData,
      entityType,
      entityId,
      entityData,
      parsedMutualPayload,
      mutualId || ulid(),
      currentDatetime,
      currentDatetime,
      currentDatetime,
      undefined,
      linkedEntity.updatedAt,
      byEntity.updatedAt,
    );
    mutual.byEntityCreatedAt = byEntity.createdAt;
    mutual.entityCreatedAt = linkedEntity.createdAt;
    debugLog('[MONORISE_DEBUG] createMutual mutual object created:', {
      mutualId: mutual.mutualId,
    });

    const mutualTransactions = skipMutualCreation
      ? []
      : this.mutualRepository.createMutualTransactItems(mutual, {
          ConditionExpression,
          ExpressionAttributeNames,
          ExpressionAttributeValues,
        });

    const entityTransactions = [];
    let entity: Entity<A> | undefined;

    // NOTE on keeping the synthetic entity in sync after this point: this method only ever
    // CREATES the synthetic entity. It does NOT need to (and does not) handle propagating a
    // later `updateMutual`/`deleteMutual` to this
    // entity — that already happens via a separate, pre-existing mechanism: DynamoDB Streams
    // replication (`replication-processor.ts`). `createEntityTransactItems(entity, { mutualId:
    // mutual.mainPk })` below sets `R2PK` on the synthetic entity to the mutual's own PK
    // (`MUTUAL#<mutualId>`, see `Mutual.mainPk`), which the `MUTUAL_REPLICATION_INDEX` GSI uses to
    // find it whenever that mutual is later updated (`MODIFY` → new `mutualData`) or deleted
    // (`REMOVE`). This makes the synthetic entity a READ-ONLY projection: never call
    // `updateEntity`/`deleteEntity` on it directly — always update/delete the mutual, and
    // replication keeps the entity in sync automatically (asynchronously, eventually
    // consistent) — see the "asEntity" section of www/docs/concepts/mutuals.md.

    // The synthetic entity always goes into the SAME transaction as the mutual: either both
    // land or neither does. That is what makes it safe to read the entity straight after
    // `createMutual` resolves, and it is why there is no "the mutual exists but its projection
    // doesn't" state to reconcile later. The price is a `TransactWriteItems` (2x WCU, plus some
    // latency) rather than a plain write.
    if (asEntity) {
      entity = new Entity(
        asEntity,
        mutual.mutualId,
        parsedMutualPayload as EntitySchemaMap[A],
        currentDatetime,
        currentDatetime,
      );

      entityTransactions.push(
        ...this.entityRepository.createEntityTransactItems(entity, {
          mutualId: mutual.mainPk,
        }),
      );
    }

    // write to db regardless of options
    const transactItems = [...mutualTransactions, ...entityTransactions];
    errorContext.createTransactItems = transactItems;

    return { mutual, entity, transactItems, parsedMutualPayload };
  };

  /** Brings links just written up to date; see refreshNewLinks. */
  refreshNewLinks = (
    // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
    mutuals: Mutual<any, any, any>[],
    // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
    onRemoved?: (mutual: Mutual<any, any, any>) => void,
  ) =>
    refreshNewLinks(
      {
        entityRepository: this.entityRepository,
        mutualRepository: this.mutualRepository,
      },
      mutuals,
      onRemoved,
    );

  createMutual = async <
    B extends EntityType,
    T extends EntityType,
    A extends EntityType,
  >(
    params: CreateMutualParams<B, T, A>,
  ) => {
    const {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      mutualPayload,
    } = params;
    const { mutual, entity, transactItems, parsedMutualPayload } =
      await this.prepareCreateMutual(params);

    debugLog('[MONORISE_DEBUG] createMutual executing transaction:', {
      transactItemCount: transactItems.length,
    });
    await this.ddbUtils.executeTransactWrite({
      TransactItems: transactItems,
    });
    debugLog('[MONORISE_DEBUG] createMutual transaction succeeded');
    let removed = false;
    if (!params.options?.skipMutualCreation) {
      try {
        await this.refreshNewLinks([mutual], () => {
          removed = true;
        });
      } catch (error) {
        // The link is saved, so a failure here isn't the caller's.
        console.error(
          '[monorise] Could not check a new relationship for changes to its entities:',
          error,
        );
      }
    }

    // duplicated behaviour from entityService.createEntity after write success.
    // `mutualPayload` (raw, unnarrowed) — NOT `parsedMutualPayload`/`mutual.mutualData`, which
    // are deliberately storage-narrowed above. The hook parses what it's given with
    // `effectiveMutualSchema` to wire the synthetic entity's OWN further `mutualFields`, so the
    // narrowed value would silently drop that wiring.
    //
    // The mutual is saved, so MUTUAL_CREATED is sent even when the hook fails
    // (say, a relationship event of the projection wasn't sent). An event that
    // wasn't sent is logged and counted, not answered as a failure; any other
    // failure of the hook is thrown after MUTUAL_CREATED.
    //
    // An entity deleted while it was being linked took the link with it, so
    // there's nothing to announce. The caller gets the same answer as when the
    // delete comes just after.
    const eventPayload = {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      parsedMutualPayload,
      publishedAt: new Date().toISOString(),
    };
    if (removed) return { mutual, eventPayload };

    const [afterCreate] = await Promise.allSettled([
      entity
        ? this.entityServiceLifeCycle.afterCreateEntityHook(
            entity,
            mutualPayload,
          )
        : undefined,
    ]);

    const eventPromises = [
      this.publishEvent({
        event: EVENT.CORE.MUTUAL_CREATED(byEntityType, entityType),
        payload: eventPayload,
      }),
    ];

    await Promise.all(eventPromises).catch(ignoreEventNotSent);
    if (afterCreate.status === 'rejected') ignoreEventNotSent(afterCreate.reason);
    debugLog('[MONORISE_DEBUG] createMutual service complete');

    return { mutual, eventPayload };
  };

  // Same `asEntity`-aware narrowing as `createMutual` — an update to an `asEntity` mutual must
  // not re-introduce the target entity's own further `mutualFields` keys into stored
  // `mutualData` any more than the initial create does (see `createMutual`'s own comment).
  // Shared by `updateMutual` and `prepareUpdateMutual` so both validate a patch identically.
  private getMutualUpdateSchema(
    byEntityType: EntityType,
    entityType: EntityType,
  ) {
    const mutualFieldConfig = this.getMutualFieldConfig(
      byEntityType,
      entityType,
    );
    const asEntityStorageSchema = mutualFieldConfig?.asEntity
      ? (mutualFieldConfig.asEntity.createSchema ??
        mutualFieldConfig.asEntity.baseSchema)
      : undefined;
    return (
      asEntityStorageSchema ??
      mutualFieldConfig?.mutualDataSchema ??
      z.record(z.string(), z.any())
    );
  }

  /**
   * @description Reads the live mutual for a pair, with its stored `data` and `mutualData` —
   * the same read `updateMutual` returns with `returnUpdatedValue`. Throws `MUTUAL_IS_UNDEFINED`
   * when there is none.
   */
  getMutual = ({
    byEntityType,
    byEntityId,
    entityType,
    entityId,
    consistentRead,
  }: {
    byEntityType: EntityType;
    byEntityId: string;
    entityType: EntityType;
    entityId: string;
    consistentRead?: boolean;
  }) =>
    this.mutualRepository.getMutual(
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      { consistentRead },
    );

  /**
   * @description Everything `updateMutual` does before it writes: validates the patch with the
   * same schema, resolves the live mutual and builds the TransactWriteItems. Nothing is written —
   * for `TransactionService`, which publishes the same MUTUAL_UPDATED event once its transaction
   * commits. Throws `MUTUAL_NOT_FOUND` when there is no live mutual for the pair.
   */
  prepareUpdateMutual = async ({
    byEntityType,
    byEntityId,
    entityType,
    entityId,
    mutualPayload,
    options,
  }: {
    byEntityType: EntityType;
    byEntityId: string;
    entityType: EntityType;
    entityId: string;
    mutualPayload: Record<string, unknown>;
    options?: { maxObjectUpdateLevel?: number };
  }) => {
    const parsedMutualPayload = this.getMutualUpdateSchema(
      byEntityType,
      entityType,
    ).parse(mutualPayload) as Record<string, unknown>;

    try {
      const { mutual, TransactItems } =
        await this.mutualRepository.prepareUpdateMutual(
          byEntityType,
          byEntityId,
          entityType,
          entityId,
          { mutualData: parsedMutualPayload },
          options,
        );
      return { mutual, TransactItems, parsedMutualPayload };
    } catch (err) {
      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.MUTUAL_IS_UNDEFINED
      ) {
        throw new StandardError(
          StandardErrorCode.MUTUAL_NOT_FOUND,
          'Mutual not found',
          err,
          { byEntityType, byEntityId, entityType, entityId },
        );
      }
      throw err;
    }
  };

  updateMutual = async <
    B extends EntityType,
    T extends EntityType,
    M extends Record<string, unknown>,
  >({
    byEntityType,
    byEntityId,
    entityType,
    entityId,
    mutualPayload,
    options,
  }: {
    byEntityType: B;
    byEntityId: string;
    entityType: T;
    entityId: string;
    mutualPayload: M;
    options?: {
      maxObjectUpdateLevel?: number;
      returnUpdatedValue?: boolean;
    };
  }) => {
    debugLog('[MONORISE_DEBUG] updateMutual service start:', {
      byEntityType,
      byEntityId,
      entityType,
      entityId,
      mutualPayload,
      options,
    });

    const schema = this.getMutualUpdateSchema(byEntityType, entityType);
    debugLog('[MONORISE_DEBUG] updateMutual schema resolved');

    const parsedMutualPayload = schema.parse(mutualPayload);
    debugLog('[MONORISE_DEBUG] updateMutual payload parsed:', parsedMutualPayload);

    debugLog('[MONORISE_DEBUG] updateMutual calling repository...');
    // As prepareUpdateMutual: no live link answers MUTUAL_NOT_FOUND, as a
    // delete does. Mapped here, not in the repository: the mutual processor
    // retries a link its eventually consistent read hasn't seen yet.
    const mutual = await this.mutualRepository
      .updateMutual(
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        { mutualData: parsedMutualPayload },
        options,
      )
      .catch((err) => {
        if (
          err instanceof StandardError &&
          err.code === StandardErrorCode.MUTUAL_IS_UNDEFINED
        ) {
          throw new StandardError(
            StandardErrorCode.MUTUAL_NOT_FOUND,
            'Mutual not found',
            err,
            { byEntityType, byEntityId, entityType, entityId },
          );
        }
        throw err;
      });
    debugLog('[MONORISE_DEBUG] updateMutual repository result:', {
      hasMutual: !!mutual,
      mutualId: mutual?.mutualId,
    });

    await this.publishEvent({
      event: EVENT.CORE.MUTUAL_UPDATED(byEntityType, entityType),
      payload: {
        byEntityType,
        byEntityId,
        entityType,
        entityId,
        parsedMutualPayload,
      },
    }).catch(ignoreEventNotSent);
    debugLog('[MONORISE_DEBUG] updateMutual service complete');

    return mutual;
  };

  /**
   * @description Resolves the live mutual and builds the TransactWriteItems that delete it,
   * without writing — for `TransactionService`. Throws `MUTUAL_NOT_FOUND` (same as
   * `deleteMutual`) when there is no live mutual for the pair.
   */
  prepareDeleteMutual = async ({
    byEntityType,
    byEntityId,
    entityType,
    entityId,
  }: {
    byEntityType: EntityType;
    byEntityId: string;
    entityType: EntityType;
    entityId: string;
  }) => {
    try {
      return await this.mutualRepository.prepareDeleteMutual(
        byEntityType,
        byEntityId,
        entityType,
        entityId,
      );
    } catch (err) {
      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.MUTUAL_IS_UNDEFINED
      ) {
        throw new StandardError(
          StandardErrorCode.MUTUAL_NOT_FOUND,
          'Mutual not found',
          err,
          { byEntityType, byEntityId, entityType, entityId },
        );
      }
      throw err;
    }
  };

  deleteMutual = async ({
    byEntityType,
    byEntityId,
    entityType,
    entityId,
  }: {
    byEntityType: EntityType;
    byEntityId: string;
    entityType: EntityType;
    entityId: string;
  }) => {
    const mutual = await this.mutualRepository.deleteMutual(
      byEntityType,
      byEntityId,
      entityType,
      entityId,
    );

    // Its own event: sent as MUTUAL_UPDATED, a delete could be told apart
    // from an update only by its missing parsedMutualPayload.
    await this.publishEvent({
      event: EVENT.CORE.MUTUAL_DELETED(byEntityType, entityType),
      payload: {
        byEntityType,
        byEntityId,
        entityType,
        entityId,
      },
    }).catch(ignoreEventNotSent);

    return mutual;
  };
}
