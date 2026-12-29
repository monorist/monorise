import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { EntitySchemaMap, Entity as EntityType } from '@monorise/base';
import { ulid } from 'ulid';
import type { DbUtils } from '../data/DbUtils';
import { Entity, type EntityRepository } from '../data/Entity';
import { Mutual, type MutualRepository } from '../data/Mutual';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { debugLog } from '../helpers/debug';
import type { EntityConfigs } from '../helpers/entity-config';
import {
  ignoreEventNotSent,
  type publishEvent as publishEventType,
} from '../helpers/event';
import { withLinkDefaults } from '../helpers/stored-defaults';
import { EVENT } from '../types/event';
import type { EntityServiceLifeCycle } from './entity-service-lifecycle';
import { assertSentLinks, linkRules } from './link-data';
import { refreshNewLinks } from './refresh-new-links';
import {
  GUARD_ATTEMPTS,
  assertChange,
  guardConflict,
  planGuardedChange,
} from './rule-guard';
import type { WriteAccess } from './write-body';

/** The condition value that marks a mutual's write as guarded. */
export const LINK_GUARD = ':ruleStamp';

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
  access?: WriteAccess;
  options?: {
    // When set (here, or by the mutual's `defineMutual`), the mutual is also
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

/**
 * An entity a transaction creates: its data, the stamp it's created with, and
 * its createdAt, which a link to it keeps.
 */
export type EntityInTransaction = {
  data: Record<string, unknown>;
  updatedAt?: string;
  createdAt?: string;
};

export const entityInTransactionKey = (
  entityType: EntityType | string,
  entityId: string,
) => `${entityType}#${entityId}`;

export const readLinkData = async (
  mutualRepository: MutualRepository,
  byEntityType: EntityType,
  byEntityId: string,
  entityType: string,
  entityId: string,
): Promise<Record<string, unknown> | undefined> => {
  try {
    const { mutualData } = await mutualRepository.getMutual(
      byEntityType,
      byEntityId,
      entityType as unknown as EntityType,
      entityId,
      { consistentRead: true },
    );
    return (mutualData ?? {}) as Record<string, unknown>;
  } catch (err) {
    if (
      err instanceof StandardError &&
      err.code === StandardErrorCode.MUTUAL_IS_UNDEFINED
    ) {
      return undefined;
    }
    throw err;
  }
};

export class MutualService {
  constructor(
    private EntityConfig: EntityConfigs,
    private entityRepository: EntityRepository,
    private mutualRepository: MutualRepository,
    private publishEvent: typeof publishEventType,
    private ddbUtils: DbUtils,
    private entityServiceLifeCycle: EntityServiceLifeCycle,
  ) {}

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
    access = 'server',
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

    const rules = linkRules(
      this.EntityConfig,
      byEntityType,
      entityType,
      options.asEntity,
    );
    const asEntity = rules.asEntity?.name as unknown as A | undefined;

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

    const { data: parsedMutualPayload, relations } = rules.parseNew(
      mutualPayload,
      access,
    );
    if (rules.asEntity) {
      await assertSentLinks(
        this.EntityConfig,
        rules.asEntity.name,
        relations,
        'create',
        access,
      );
    }
    debugLog(
      '[MONORISE_DEBUG] createMutual payload parsed:',
      parsedMutualPayload,
    );

    debugLog('[MONORISE_DEBUG] createMutual fetching entities...');
    // The link keeps each entity's createdAt as read here. A lagging read can
    // return an entity deleted from under the id; the check after the write,
    // which reads both strongly consistently, corrects it (refreshNewLinks).
    const readEntity = async (
      type: EntityType,
      id: string,
    ): Promise<{
      data: Record<string, unknown>;
      updatedAt?: string;
      createdAt?: string;
    }> =>
      entitiesInTransaction?.get(entityInTransactionKey(type, id)) ??
      this.entityRepository.getEntity(type, id, { raw: true });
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

    return { mutual, entity, relations, transactItems, parsedMutualPayload };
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
    const { byEntityType, byEntityId, entityType, entityId, mutualPayload } =
      params;
    const { mutual, entity, relations, transactItems, parsedMutualPayload } =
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

    // As entityService.createEntity after its write: the mutual fields of the
    // entity the mutual is also stored as.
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
    // As a read returns it; what's stored has no defaults filled in.
    const created = withLinkDefaults(
      this.EntityConfig,
      Object.assign(Object.create(Object.getPrototypeOf(mutual)), mutual),
    ) as typeof mutual;
    if (removed) return { mutual: created, eventPayload };

    const [afterCreate] = await Promise.allSettled([
      entity
        ? this.entityServiceLifeCycle.afterCreateEntityHook(entity, relations)
        : undefined,
    ]);

    const eventPromises = [
      this.publishEvent({
        event: EVENT.CORE.MUTUAL_CREATED(byEntityType, entityType),
        payload: eventPayload,
      }),
    ];

    await Promise.all(eventPromises).catch(ignoreEventNotSent);
    if (afterCreate.status === 'rejected')
      ignoreEventNotSent(afterCreate.reason);
    debugLog('[MONORISE_DEBUG] createMutual service complete');

    return { mutual: created, eventPayload };
  };

  /**
   * Checks a change to a mutual's data. When the mutual is also stored as an
   * entity and the change touches that entity's rules, they're checked on the
   * stored mutual, and the write must hold only while the mutual stays as read.
   */
  private checkLinkPatch = async (
    pair: {
      byEntityType: EntityType;
      byEntityId: string;
      entityType: EntityType;
      entityId: string;
    },
    mutualPayload: Record<string, unknown>,
    access: WriteAccess,
    maxObjectUpdateLevel?: number,
  ) => {
    const { asEntity, parsePatch } = linkRules(
      this.EntityConfig,
      pair.byEntityType,
      pair.entityType,
    );
    const data = parsePatch(mutualPayload, access);
    if (!asEntity) return { data };
    if (maxObjectUpdateLevel && Object.keys(asEntity.rules).length) {
      // The rules are checked on the values as sent, not merged deeper.
      throw new StandardError(
        StandardErrorCode.INVALID_MUTUAL,
        `'maxObjectUpdateLevel' can't be used on a mutual stored as '${asEntity.name}', which has rules: send the whole value`,
      );
    }

    const change = planGuardedChange(asEntity, 'update', data, {
      allowImmutable: access === 'server',
    });
    if (!change.needs.length) {
      assertChange(change);
      return { data };
    }
    const link = await this.getMutual({ ...pair, consistentRead: true });
    assertChange(change, link.mutualData as Record<string, unknown>);
    return {
      data,
      guard: link.mutualUpdatedAt
        ? {
            ConditionExpression: `attribute_exists(PK) AND #mutualUpdatedAt = ${LINK_GUARD}`,
            ExpressionAttributeNames: { '#mutualUpdatedAt': 'mutualUpdatedAt' },
            ExpressionAttributeValues: {
              [LINK_GUARD]: { S: link.mutualUpdatedAt },
            },
          }
        : undefined,
    };
  };

  /** The stored data of an entity's link to another, or undefined for none. */
  readLinkData =
    (byEntityType: EntityType, byEntityId: string) =>
    (entityType: string, entityId: string) =>
      readLinkData(
        this.mutualRepository,
        byEntityType,
        byEntityId,
        entityType,
        entityId,
      );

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
    access = 'server',
    options,
  }: {
    byEntityType: EntityType;
    byEntityId: string;
    entityType: EntityType;
    entityId: string;
    mutualPayload: Record<string, unknown>;
    access?: WriteAccess;
    options?: { maxObjectUpdateLevel?: number };
  }) => {
    try {
      const { data: parsedMutualPayload, guard } = await this.checkLinkPatch(
        { byEntityType, byEntityId, entityType, entityId },
        mutualPayload,
        access,
        options?.maxObjectUpdateLevel,
      );
      const { mutual, TransactItems } =
        await this.mutualRepository.prepareUpdateMutual(
          byEntityType,
          byEntityId,
          entityType,
          entityId,
          { mutualData: parsedMutualPayload },
          { ...options, ...guard },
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
    access = 'server',
    options,
  }: {
    byEntityType: B;
    byEntityId: string;
    entityType: T;
    entityId: string;
    mutualPayload: M;
    access?: WriteAccess;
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

    const pair = { byEntityType, byEntityId, entityType, entityId };
    let parsedMutualPayload: Record<string, unknown> = {};
    const write = async (attempt = 1) => {
      const { data, guard } = await this.checkLinkPatch(
        pair,
        mutualPayload,
        access,
        options?.maxObjectUpdateLevel,
      );
      parsedMutualPayload = data;
      try {
        return await this.mutualRepository.updateMutual(
          byEntityType,
          byEntityId,
          entityType,
          entityId,
          { mutualData: data },
          { ...options, ...guard },
        );
      } catch (err) {
        // The mutual changed since it was read, or is gone, which the next read
        // tells.
        if (
          !guard ||
          !(err instanceof StandardError) ||
          err.code !== StandardErrorCode.MUTUAL_NOT_FOUND
        ) {
          throw err;
        }
        if (attempt === GUARD_ATTEMPTS) throw guardConflict(err);
        return write(attempt + 1);
      }
    };
    // As prepareUpdateMutual: no live mutual answers MUTUAL_NOT_FOUND, as a
    // delete does. Mapped here, not in the repository: the mutual processor
    // retries a mutual its eventually consistent read hasn't seen yet.
    const mutual = await write().catch((err) => {
      if (
        err instanceof StandardError &&
        err.code === StandardErrorCode.MUTUAL_IS_UNDEFINED
      ) {
        throw new StandardError(
          StandardErrorCode.MUTUAL_NOT_FOUND,
          'Mutual not found',
          err,
          pair,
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
