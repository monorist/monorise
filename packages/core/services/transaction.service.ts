import type {
  AttributeValue,
  DynamoDB,
  TransactWriteItem,
} from '@aws-sdk/client-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type {
  AdjustmentCondition,
  EntitySchemaMap,
  Entity as EntityType,
  UpdateCondition,
  createEntityConfig,
} from '@monorise/base';
import { ulid } from 'ulid';
import { Entity, type EntityRepository } from '../data/Entity';
import type { EventUtils } from '../data/EventUtils';
import {
  STAMP_CONDITION,
  stampAfter,
  stampLost,
  stampValues,
  stampedCondition,
  storedStamp,
} from '../data/utils/commit-ordered-stamp';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { isZodError } from '../errors/zod-error';
import type { publishEvent as publishEventType } from '../helpers/event';
import { hasTags } from '../helpers/has-tags';
import {
  CONFLICT_ATTEMPTS,
  retryOnConflict,
} from '../helpers/retry-on-conflict';
import { toPartialUpdateSchema } from '../helpers/update-schema';
import type { EventDetail } from '../types/event';
import { EVENT } from '../types/event';
import type {
  TransactionAdjustEntity,
  TransactionCreateEntity,
  TransactionCreateMutual,
  TransactionDeleteEntity,
  TransactionDeleteMutual,
  TransactionOperation,
  TransactionResult,
  TransactionResultEntry,
  TransactionUpdateEntity,
  TransactionUpdateMutual,
} from '../types/transaction';
import { adjustmentLimits, bothConditions } from './adjustment-schema';
import type { EntityServiceLifeCycle } from './entity-service-lifecycle';
import type { Mutual } from '../data/Mutual';
import {
  type EntityInTransaction,
  type MutualService,
  entityInTransactionKey,
} from './mutual.service';
import {
  isNamedCondition,
  resolveAdjustmentCondition,
  resolveLegacyAdjustmentConstraints,
  resolveUpdateCondition,
} from './resolve-condition';
import { forLog } from '../helpers/debug';

const MAX_TRANSACTION_ITEMS = 100;

// As the standalone update and adjust routes do: a condition that isn't a
// condition name or { name, args }, such as '' or null, is refused rather
// than taken for none.
const refuseMalformedCondition = (condition: unknown) => {
  if (condition !== undefined && !isNamedCondition(condition)) {
    throw new StandardError(
      StandardErrorCode.INVALID_CONDITION,
      'condition must be a condition name, or { name, args }',
    );
  }
};

type PendingEvent = {
  event: EventDetail;
  payload: Record<string, unknown>;
};

type ProcessedOperation = {
  items: TransactWriteItem[];
  events: PendingEvent[];
  // Work that must run after the commit and before events are published —
  // today only an asEntity mutual's afterCreateEntityHook, matching the
  // order a standalone createMutual runs it in.
  afterCommit?: () => Promise<unknown>;
  // A mutual the operation creates, checked once committed; all of a
  // transaction's go together, so an entity they share is read once.
  // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
  newLink?: Mutual<any, any, any>;
  resultEntry: TransactionResultEntry;
};

// Names the operation in an error that refuses it, so a client can tell which
// one to fix. Any other error, such as DynamoDB's, isn't about the operation.
const namingOperation = async <T>(
  operationIndex: number,
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } catch (err) {
    if (err instanceof StandardError || isZodError(err)) {
      Object.assign(err as Error, { operationIndex });
    }
    throw err;
  }
};

export class TransactionService {
  constructor(
    private EntityConfig: Record<
      EntityType,
      ReturnType<typeof createEntityConfig>
    >,
    private EmailAuthEnabledEntities: EntityType[],
    private entityRepository: EntityRepository,
    private dynamodbClient: DynamoDB,
    private publishEvent: typeof publishEventType,
    private entityServiceLifeCycle: EntityServiceLifeCycle,
    private eventUtils: EventUtils,
    // Optional so a TransactionService built without it (entity-only callers,
    // existing tests) keeps working; createMutual/updateMutual/deleteMutual
    // operations require it. DependencyContainer always passes it.
    private mutualService?: MutualService,
  ) {}

  /**
   * Runs the transaction. One that met another write to the same item at the
   * same moment was cancelled by DynamoDB, writing nothing and sending no
   * events, so it runs again, reads included, up to twice with jittered
   * backoff. Two identical transactions racing for a unique value then end
   * with one committed and the other told UNIQUE_VALUE_EXISTS.
   */
  executeTransaction = (
    operations: TransactionOperation[],
  ): Promise<TransactionResult> => {
    // Commit-ordered `updatedAt` (see commit-ordered-stamp.ts): the stamp an
    // entity's update or adjust must pass, kept across the runs of one call.
    const stampFloors = new Map<string, string>();
    // The last run after a run lost on a stamp is written unordered, as a
    // standalone write is after repeated losses, rather than failing.
    let run = 0;
    return retryOnConflict(() => {
      run += 1;
      const ordered = run < CONFLICT_ATTEMPTS || stampFloors.size === 0;
      if (!ordered) {
        console.warn(
          'Writing a transaction unordered: lost on updatedAt; another write keeps committing first',
        );
      }
      return this.executeTransactionOnce(operations, stampFloors, ordered);
    });
  };

  private executeTransactionOnce = async (
    operations: TransactionOperation[],
    stampFloors: Map<string, string> = new Map(),
    ordered = true,
  ): Promise<TransactionResult> => {
    if (!operations || operations.length === 0) {
      throw new StandardError(
        StandardErrorCode.TRANSACTION_EMPTY,
        'Transaction must contain at least one operation',
      );
    }

    // Every operation writes at least one item, so more can never commit.
    // Checked again below, once the items are known.
    if (operations.length > MAX_TRANSACTION_ITEMS) {
      throw new StandardError(
        StandardErrorCode.TRANSACTION_ITEM_LIMIT_EXCEEDED,
        `Transaction contains ${operations.length} operations, exceeds limit of ${MAX_TRANSACTION_ITEMS} items`,
      );
    }

    const allTransactItems: TransactWriteItem[] = [];
    const pendingEvents: PendingEvent[] = [];
    const resultEntries: TransactionResultEntry[] = [];

    // Phase 1: Validate and build TransactWriteItems for each operation.
    // Operations are independent (each scoped to its own entity/condition read),
    // so build them concurrently rather than one round-trip at a time. Creates
    // go first: a createMutual can link to an entity this transaction creates,
    // which isn't in the table yet, so it takes that entity's data from here.
    const processed: ProcessedOperation[] = new Array(operations.length);
    const isCreate = (op: TransactionOperation) =>
      op?.operation === 'createEntity';
    await Promise.all(
      operations.map(async (op, index) => {
        if (isCreate(op)) {
          processed[index] = await namingOperation(index, () =>
            this.processOperation(op),
          );
        }
      }),
    );
    const entitiesInTransaction = new Map<string, EntityInTransaction>();
    for (const { resultEntry } of processed.filter(Boolean)) {
      if (resultEntry.operation === 'createEntity' && resultEntry.data) {
        entitiesInTransaction.set(
          entityInTransactionKey(resultEntry.entityType, resultEntry.entityId),
          {
            data: resultEntry.data,
            updatedAt: resultEntry.updatedAt,
            createdAt: resultEntry.createdAt,
          },
        );
      }
    }
    await Promise.all(
      operations.map(async (op, index) => {
        if (!isCreate(op)) {
          processed[index] = await namingOperation(index, () =>
            this.processOperation(
              op,
              entitiesInTransaction,
              stampFloors,
              ordered,
            ),
          );
        }
      }),
    );
    const afterCommits: {
      run: () => Promise<unknown>;
      link?: ProcessedOperation['newLink'];
    }[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
    const newLinks: Mutual<any, any, any>[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
    const linkOfEvent = new Map<PendingEvent, Mutual<any, any, any>>();
    // The operation each item came from, to name it in an error.
    const itemOperations: number[] = [];
    for (const [
      index,
      { items, events, afterCommit, newLink, resultEntry },
    ] of processed.entries()) {
      itemOperations.push(...items.map(() => index));
      allTransactItems.push(...items);
      pendingEvents.push(...events);
      if (afterCommit) afterCommits.push({ run: afterCommit, link: newLink });
      if (newLink) {
        newLinks.push(newLink);
        for (const event of events) linkOfEvent.set(event, newLink);
      }
      resultEntries.push(resultEntry);
    }

    // Phase 2: Validate item count
    if (allTransactItems.length > MAX_TRANSACTION_ITEMS) {
      throw new StandardError(
        StandardErrorCode.TRANSACTION_ITEM_LIMIT_EXCEEDED,
        `Transaction contains ${allTransactItems.length} items, exceeds limit of ${MAX_TRANSACTION_ITEMS}`,
      );
    }

    // Phase 3: Execute transaction
    try {
      await this.dynamodbClient.transactWriteItems({
        TransactItems: allTransactItems,
      });
    } catch (err) {
      if (err instanceof TransactionCanceledException) {
        // An update or adjust whose stamp lost to one a write that started
        // later committed: run again, stamped past it.
        const lost = await this.stampsLost(err, allTransactItems);
        if (lost.length > 0) {
          for (const { pk, stored } of lost) stampFloors.set(pk, stored);
          throw new StandardError(
            StandardErrorCode.TRANSACTION_CONFLICT,
            'Another request wrote the same data at the same time; retry',
            err,
          );
        }
        // A unique value another entity already holds: its UNIQUE# row's Put
        // failed `attribute_not_exists(PK)`. Answer as a lone create does,
        // naming the field, rather than as a failed transaction.
        const clash = err.CancellationReasons?.findIndex(
          (reason, index) =>
            reason.Code === 'ConditionalCheckFailed' &&
            allTransactItems[index]?.Put?.Item?.PK?.S?.startsWith('UNIQUE#'),
        );
        if (clash !== undefined && clash >= 0) {
          const [, field, ...value] = (
            allTransactItems[clash].Put?.Item?.PK?.S as string
          ).split('#');
          const operationIndex = itemOperations[clash];
          const details = { field, operationIndex };
          throw Object.assign(
            new StandardError(
              StandardErrorCode.UNIQUE_VALUE_EXISTS,
              `${field} '${value.join('#')}' already exists`,
              err,
              details,
              details,
            ),
            { operationIndex },
          );
        }
        // Cancelled only because another write met one of its items at the
        // same moment, with no condition failed: it wrote nothing, and
        // executeTransaction runs it again.
        const reasons = err.CancellationReasons ?? [];
        if (
          reasons.some((reason) => reason.Code === 'TransactionConflict') &&
          !reasons.some((reason) => reason.Code === 'ConditionalCheckFailed')
        ) {
          throw new StandardError(
            StandardErrorCode.TRANSACTION_CONFLICT,
            'Another request wrote the same data at the same time; retry',
            err,
          );
        }
        throw new StandardError(
          StandardErrorCode.TRANSACTION_FAILED,
          'Transaction failed',
          err,
          {
            reasons: err.CancellationReasons?.map((r, i) => ({
              index: i,
              code: r.Code,
              message: r.Message,
            })),
          },
        );
      }
      // DynamoDB rejects a TransactWriteItems call with >1 operation on the
      // same item (and other request-shape issues) as a plain ValidationException
      // before any cancellation reasons exist — it isn't a TransactionCanceledException.
      if ((err as { name?: string })?.name === 'ValidationException') {
        throw new StandardError(
          StandardErrorCode.TRANSACTION_VALIDATION_ERROR,
          'Transaction request is invalid (e.g. multiple operations on the same item, or an item exceeds a DynamoDB limit)',
          err,
        );
      }
      throw err;
    }

    // Phase 4: Post-commit reads for update/adjust results, and for
    // updateMutual results (a patch, so the stored mutualData is only known
    // after the write — the same read a standalone PATCH /mutual/... returns).
    // These read strongly consistently: an eventually consistent read right
    // after the commit can return the item as it was before it, and the
    // result would then carry the old values under the new updatedAt.
    const readPromises = resultEntries.map(async (entry) => {
      if (
        (entry.operation === 'updateEntity' ||
          entry.operation === 'adjustEntity') &&
        !entry.data
      ) {
        try {
          const entity = await this.entityRepository.getEntity(
            entry.entityType,
            entry.entityId,
            { consistentRead: true },
          );
          entry.data = entity.data as Record<string, unknown>;
        } catch (err) {
          // The write committed, so the result stands without data; logged
          // so the missing data can be traced.
          console.warn(
            `[monorise] transaction: couldn't read back ${entry.entityType} ${entry.entityId} after the commit; its result has no data`,
            err,
          );
        }
      }
      if (entry.operation === 'updateMutual' && this.mutualService) {
        try {
          const mutual = await this.mutualService.getMutual({
            byEntityType: entry.byEntityType as EntityType,
            byEntityId: entry.byEntityId as string,
            entityType: entry.entityType,
            entityId: entry.entityId,
            consistentRead: true,
          });
          entry.mutualId = mutual.mutualId;
          entry.data = mutual.data as Record<string, unknown>;
          entry.mutualData = mutual.mutualData as Record<string, unknown>;
          entry.createdAt = mutual.createdAt;
          entry.updatedAt = mutual.updatedAt;
          entry.mutualUpdatedAt = mutual.mutualUpdatedAt;
        } catch (err) {
          console.warn(
            `[monorise] transaction: couldn't read back the ${entry.byEntityType} ${entry.byEntityId} to ${entry.entityType} ${entry.entityId} relationship after the commit; its result has no stored values`,
            err,
          );
        }
      }
    });
    await Promise.all(readPromises);

    // A createMutual/updateMutual entry's `data` is the target entity as read
    // before the commit (or the mutual's stored copy of it). When the same
    // transaction also updated or adjusted that entity, use its post-commit
    // data instead, so the result describes the committed state whatever the
    // operation order.
    const committedEntityData = new Map<string, Record<string, unknown>>();
    for (const entry of resultEntries) {
      if (
        (entry.operation === 'updateEntity' ||
          entry.operation === 'adjustEntity') &&
        entry.data
      ) {
        committedEntityData.set(
          `${entry.entityType}#${entry.entityId}`,
          entry.data,
        );
      }
    }
    for (const entry of resultEntries) {
      if (
        entry.operation === 'createMutual' ||
        entry.operation === 'updateMutual'
      ) {
        const fresh = committedEntityData.get(
          `${entry.entityType}#${entry.entityId}`,
        );
        if (fresh) entry.data = fresh;
      }
    }

    // Phase 4b: Post-commit hooks. Committed already, so — like event
    // publishing below — a failure is surfaced rather than thrown.
    // New links are checked first: one that was removed because an entity it
    // names is gone isn't announced, and its projection's hook doesn't run.
    // biome-ignore lint/suspicious/noExplicitAny: a link between any two types
    const removed = new Set<Mutual<any, any, any>>();
    const [refreshed] = await Promise.allSettled([
      newLinks.length > 0
        ? this.mutualService?.refreshNewLinks(newLinks, (link) =>
            removed.add(link),
          )
        : undefined,
    ]);
    const afterCommitResults = await Promise.allSettled(
      afterCommits
        .filter(({ link }) => !link || !removed.has(link))
        .map(({ run }) => run()),
    );
    for (const result of [refreshed, ...afterCommitResults]) {
      if (result.status === 'rejected') {
        console.error(
          '[monorise] Post-commit hook failed after transaction commit:',
          { reason: forLog(result.reason) },
        );
      }
    }

    // Phase 5: Publish events. The transaction has already committed, so a
    // publish failure can't be rolled back. publishEvent retries an event
    // EventBridge didn't accept and logs one it still couldn't send
    // (`[monorise] EVENT_NOT_SENT`, with its payload). The response stays a
    // success: unlike an update, a transaction can't be sent again safely, so
    // failing it would give the client nothing it could do.
    const events = pendingEvents.filter((event) => {
      const link = linkOfEvent.get(event);
      return !link || !removed.has(link);
    });
    const eventResults = await Promise.allSettled(
      events.map((ev) => this.publishEvent(ev)),
    );
    for (const [i, result] of eventResults.entries()) {
      if (result.status === 'rejected') {
        console.error(
          '[monorise] Failed to publish event after transaction commit:',
          {
            event: events[i].event,
            // publishEvent has logged it whole.
            payload: forLog(events[i].payload),
            reason: forLog(result.reason),
          },
        );
      }
    }

    return { results: resultEntries };
  };

  /**
   * The entities whose update or adjust lost on its stamp, with the stamp
   * each must pass, from the item each failed condition returned (DynamoDB
   * returns it whenever the item exists).
   */
  private async stampsLost(
    err: TransactionCanceledException,
    items: TransactWriteItem[],
  ): Promise<{ pk: string; stored: string }[]> {
    const reasons = err.CancellationReasons ?? [];
    const lost = await Promise.all(
      reasons.map((reason, index) => {
        const update = items[index]?.Update;
        const stamp = update?.ExpressionAttributeValues?.[':updatedAt']?.S;
        if (
          reason.Code !== 'ConditionalCheckFailed' ||
          !update?.ConditionExpression?.includes(STAMP_CONDITION) ||
          !stamp
        ) {
          return undefined;
        }
        const stored = storedStamp(reason.Item);
        return stampLost(stored, stamp)
          ? { pk: update.Key?.PK?.S as string, stored: stored as string }
          : undefined;
      }),
    );
    return lost.filter((entry) => entry !== undefined);
  }

  private async processOperation(
    op: TransactionOperation,
    entitiesInTransaction?: ReadonlyMap<string, EntityInTransaction>,
    stampFloors?: ReadonlyMap<string, string>,
    ordered = true,
  ): Promise<ProcessedOperation> {
    this.assertTargets(op);
    switch (op.operation) {
      case 'createEntity': {
        const { items, entity } = await this.buildCreateItems(op);
        return {
          items,
          events: this.collectCreateEvents(entity, op.payload),
          resultEntry: {
            operation: 'createEntity',
            entityType: op.entityType,
            entityId: entity.entityId as string,
            data: entity.data as Record<string, unknown>,
            createdAt: entity.createdAt,
            updatedAt: entity.updatedAt,
          },
        };
      }
      case 'updateEntity': {
        const { item, updatedAt } = await this.buildUpdateItem(
          op,
          stampFloors,
          ordered,
        );
        return {
          items: [item],
          events: this.collectUpdateEvents(op, updatedAt),
          resultEntry: {
            operation: 'updateEntity',
            entityType: op.entityType,
            entityId: op.entityId,
            updatedAt,
          },
        };
      }
      case 'adjustEntity': {
        const { item, updatedAt } = await this.buildAdjustItem(
          op,
          stampFloors,
          ordered,
        );
        return {
          items: [item],
          events: [
            {
              event: EVENT.CORE.ENTITY_UPDATED,
              payload: {
                entityType: op.entityType,
                entityId: op.entityId,
                hasTags: hasTags(this.EntityConfig, op.entityType),
                publishedAt: updatedAt,
              },
            },
          ],
          resultEntry: {
            operation: 'adjustEntity',
            entityType: op.entityType,
            entityId: op.entityId,
            updatedAt,
          },
        };
      }
      case 'deleteEntity': {
        const { items, data } = await this.buildDeleteItems(op);
        return {
          items,
          events: [
            {
              event: EVENT.CORE.ENTITY_DELETED,
              payload: {
                entityType: op.entityType,
                entityId: op.entityId,
                data,
              },
            },
          ],
          resultEntry: {
            operation: 'deleteEntity',
            entityType: op.entityType,
            entityId: op.entityId,
          },
        };
      }
      case 'createMutual':
        return this.processCreateMutual(op, entitiesInTransaction);
      case 'updateMutual':
        return this.processUpdateMutual(op);
      case 'deleteMutual':
        return this.processDeleteMutual(op);
      default:
        throw new StandardError(
          StandardErrorCode.TRANSACTION_INVALID_OPERATION,
          `Unknown operation: '${(op as TransactionOperation).operation}'`,
        );
    }
  }

  // Same validation, reads and records as MutualService.createMutual — only
  // the write is deferred into this transaction. A mutual created here
  // publishes the same MUTUAL_CREATED event, and an asEntity mutual's
  // projection is written in the same transaction.
  private async processCreateMutual(
    op: TransactionCreateMutual,
    entitiesInTransaction?: ReadonlyMap<string, EntityInTransaction>,
  ): Promise<ProcessedOperation> {
    this.assertMutualOperation(op);
    const mutualPayload = op.payload ?? {};
    const { mutual, entity, transactItems, parsedMutualPayload } =
      await this.requireMutualService(op).prepareCreateMutual({
        byEntityType: op.byEntityType,
        byEntityId: op.byEntityId,
        entityType: op.entityType,
        entityId: op.entityId,
        mutualPayload,
        options: { entitiesInTransaction },
      });

    return {
      items: transactItems,
      events: [
        {
          event: EVENT.CORE.MUTUAL_CREATED(op.byEntityType, op.entityType),
          payload: {
            byEntityType: op.byEntityType,
            byEntityId: op.byEntityId,
            entityType: op.entityType,
            entityId: op.entityId,
            parsedMutualPayload,
            publishedAt: mutual.createdAt ?? new Date().toISOString(),
          },
        },
      ],
      newLink: mutual,
      afterCommit: entity
        ? () =>
            this.entityServiceLifeCycle.afterCreateEntityHook(
              entity,
              mutualPayload,
            )
        : undefined,
      resultEntry: {
        operation: 'createMutual',
        byEntityType: op.byEntityType,
        byEntityId: op.byEntityId,
        entityType: op.entityType,
        entityId: op.entityId,
        mutualId: mutual.mutualId,
        data: mutual.data as Record<string, unknown>,
        mutualData: mutual.mutualData as Record<string, unknown>,
        createdAt: mutual.createdAt,
        updatedAt: mutual.updatedAt,
        mutualUpdatedAt: mutual.mutualUpdatedAt,
      },
    };
  }

  // Same validation and records as MutualService.updateMutual, and the same
  // MUTUAL_UPDATED event. The stored values are read back after the commit
  // (Phase 4), as a standalone PATCH /mutual/... returns them.
  private async processUpdateMutual(
    op: TransactionUpdateMutual,
  ): Promise<ProcessedOperation> {
    this.assertMutualOperation(op);
    if (!op.payload || typeof op.payload !== 'object') {
      throw new StandardError(
        StandardErrorCode.TRANSACTION_INVALID_OPERATION,
        "'updateMutual' requires a payload object",
      );
    }
    const { mutual, TransactItems, parsedMutualPayload } =
      await this.requireMutualService(op).prepareUpdateMutual({
        byEntityType: op.byEntityType,
        byEntityId: op.byEntityId,
        entityType: op.entityType,
        entityId: op.entityId,
        mutualPayload: op.payload,
      });

    return {
      items: TransactItems,
      events: [
        {
          event: EVENT.CORE.MUTUAL_UPDATED(op.byEntityType, op.entityType),
          payload: {
            byEntityType: op.byEntityType,
            byEntityId: op.byEntityId,
            entityType: op.entityType,
            entityId: op.entityId,
            parsedMutualPayload,
          },
        },
      ],
      resultEntry: {
        operation: 'updateMutual',
        byEntityType: op.byEntityType,
        byEntityId: op.byEntityId,
        entityType: op.entityType,
        entityId: op.entityId,
        mutualId: mutual.mutualId,
      },
    };
  }

  // Same soft delete as MutualService.deleteMutual, and the same event.
  private async processDeleteMutual(
    op: TransactionDeleteMutual,
  ): Promise<ProcessedOperation> {
    this.assertMutualOperation(op);
    const { mutual, TransactItems } = await this.requireMutualService(
      op,
    ).prepareDeleteMutual({
      byEntityType: op.byEntityType,
      byEntityId: op.byEntityId,
      entityType: op.entityType,
      entityId: op.entityId,
    });

    return {
      items: TransactItems,
      events: [
        {
          // As MutualService.deleteMutual sends it.
          event: EVENT.CORE.MUTUAL_DELETED(op.byEntityType, op.entityType),
          payload: {
            byEntityType: op.byEntityType,
            byEntityId: op.byEntityId,
            entityType: op.entityType,
            entityId: op.entityId,
          },
        },
      ],
      resultEntry: {
        operation: 'deleteMutual',
        byEntityType: op.byEntityType,
        byEntityId: op.byEntityId,
        entityType: op.entityType,
        entityId: op.entityId,
        mutualId: mutual.mutualId,
      },
    };
  }

  // Operations come from the request body. An array would still find its
  // entity config and build a key, since JavaScript turns `['order']` into
  // 'order', but a check that compares it by value, such as an API key's
  // grants, would not see the type or ID it names.
  private assertTargets(op: TransactionOperation) {
    if (typeof op !== 'object' || op === null) {
      throw new StandardError(
        StandardErrorCode.TRANSACTION_INVALID_OPERATION,
        'An operation must be an object',
      );
    }
    const types: unknown[] =
      'byEntityType' in op ? [op.byEntityType, op.entityType] : [op.entityType];
    for (const type of types) {
      if (type !== undefined && typeof type !== 'string') {
        throw new StandardError(
          StandardErrorCode.INVALID_ENTITY_TYPE,
          'An entity type must be a string',
        );
      }
      // Its own keys only: `constructor` isn't an entity type.
      if (
        type !== undefined &&
        !Object.prototype.hasOwnProperty.call(this.EntityConfig, type)
      ) {
        throw new StandardError(
          StandardErrorCode.INVALID_ENTITY_TYPE,
          `Unknown entity type: '${type}'`,
        );
      }
    }
    // Only a create may leave its ID out, for a generated one.
    const entityId: unknown = op.entityId;
    if (op.operation === 'createEntity' && !entityId) return;
    if (typeof entityId !== 'string' || entityId.length === 0) {
      throw new StandardError(
        StandardErrorCode.TRANSACTION_INVALID_OPERATION,
        `'${op.operation}' requires a non-empty entityId`,
      );
    }
  }

  private assertMutualOperation(
    op:
      | TransactionCreateMutual
      | TransactionUpdateMutual
      | TransactionDeleteMutual,
  ) {
    for (const type of [op.byEntityType, op.entityType]) {
      if (!this.EntityConfig[type]) {
        throw new StandardError(
          StandardErrorCode.INVALID_ENTITY_TYPE,
          `Unknown entity type: '${type}'`,
        );
      }
    }
    for (const [field, id] of [
      ['byEntityId', op.byEntityId],
      ['entityId', op.entityId],
    ]) {
      if (typeof id !== 'string' || id.length === 0) {
        throw new StandardError(
          StandardErrorCode.TRANSACTION_INVALID_OPERATION,
          `'${op.operation}' requires a non-empty ${field}`,
        );
      }
    }
  }

  private requireMutualService(
    op:
      | TransactionCreateMutual
      | TransactionUpdateMutual
      | TransactionDeleteMutual,
  ): MutualService {
    if (!this.mutualService) {
      throw new StandardError(
        StandardErrorCode.TRANSACTION_INVALID_OPERATION,
        `'${op.operation}' needs a TransactionService constructed with a MutualService`,
      );
    }
    return this.mutualService;
  }

  private async buildCreateItems(
    op: TransactionCreateEntity,
  ): Promise<{ items: TransactWriteItem[]; entity: Entity<EntityType> }> {
    const config = this.EntityConfig[op.entityType];
    if (!config) {
      throw new StandardError(
        StandardErrorCode.INVALID_ENTITY_TYPE,
        `Unknown entity type: '${op.entityType}'`,
      );
    }

    const entitySchema = config.createSchema || config.baseSchema;
    if (!entitySchema) {
      throw new StandardError(
        StandardErrorCode.INVALID_ENTITY_TYPE,
        `No schema defined for entity type: '${op.entityType}'`,
      );
    }

    // Validate with finalSchema first (includes mutual schema if defined)
    if (config.finalSchema) {
      config.finalSchema.parse(op.payload);
    }
    const parsedPayload = entitySchema.parse(
      op.payload,
    ) as EntitySchemaMap[EntityType];

    const currentDatetime = new Date();
    const entityId = op.entityId || ulid();
    // As a plain create: the entity and every copy written with it carry the
    // expiry its type's ttl.processor gives it.
    const expiresAt = config.ttl?.processor
      ? await this.entityRepository.computeExpiresAt(
          op.entityType,
          entityId,
          parsedPayload,
          currentDatetime.toISOString(),
          { mergeWithExisting: false },
        )
      : undefined;
    const entity = new Entity(
      op.entityType,
      entityId,
      parsedPayload,
      currentDatetime,
      currentDatetime,
      expiresAt,
    );

    // Extract unique field values
    const uniqueFields = (config.uniqueFields || []) as string[];
    const uniqueFieldValues: Record<string, string> = {};
    for (const field of uniqueFields) {
      if (!(field in parsedPayload)) continue;
      const value = (parsedPayload as Record<string, unknown>)[field];
      if (typeof value !== 'string') {
        throw new StandardError(
          StandardErrorCode.INVALID_UNIQUE_VALUE_TYPE,
          `Invalid type. ${field} is not a 'string'.`,
        );
      }
      uniqueFieldValues[field] = value;
    }

    const items = this.entityRepository.createEntityTransactItems(entity, {
      uniqueFieldValues,
    });

    return { items, entity };
  }

  private async buildUpdateItem(
    op: TransactionUpdateEntity,
    stampFloors?: ReadonlyMap<string, string>,
    ordered = true,
  ): Promise<{ item: TransactWriteItem; updatedAt: string }> {
    const config = this.EntityConfig[op.entityType];
    if (!config) {
      throw new StandardError(
        StandardErrorCode.INVALID_ENTITY_TYPE,
        `Unknown entity type: '${op.entityType}'`,
      );
    }
    refuseMalformedCondition(op.condition);

    // Reject unique field changes in transactions
    const uniqueFields = (config.uniqueFields || []) as string[];
    for (const field of uniqueFields) {
      if (field in op.payload) {
        throw new StandardError(
          StandardErrorCode.TRANSACTION_UNIQUE_FIELD_UPDATE,
          `Cannot update unique field '${field}' within a transaction. Use a standalone updateEntity call instead.`,
        );
      }
    }

    const entitySchema = config.baseSchema;
    if (!entitySchema) {
      throw new StandardError(
        StandardErrorCode.INVALID_ENTITY_TYPE,
        `No schema defined for entity type: '${op.entityType}'`,
      );
    }

    // Same partial-for-update contract as EntityService.updateEntity; routed
    // through the shared helper so the derived schema is built once per config
    // rather than per operation (executeTransaction can carry up to
    // MAX_TRANSACTION_ITEMS of these in one request).
    const parsedPayload = toPartialUpdateSchema(entitySchema).parse(
      op.payload,
    ) as Partial<EntitySchemaMap[EntityType]>;

    // Past any stamp an earlier run of this call lost to.
    const currentDatetime = stampAfter(
      stampFloors?.get(new Entity(op.entityType, op.entityId).pk),
    );

    // The stored entity, read once if the expiry or the condition needs it.
    // Strongly consistent for a type with ttl, so a read just after the
    // entity's create finds it: the expiry is computed from the whole entity.
    const hasTtl = !!config.ttl?.processor;
    let storedEntity: Promise<Entity<EntityType>> | undefined;
    const readStoredEntity = () => {
      storedEntity ??= hasTtl
        ? this.entityRepository.getEntity(op.entityType, op.entityId, {
            consistentRead: true,
          })
        : this.entityRepository.getEntity(op.entityType, op.entityId);
      return storedEntity;
    };

    // As a plain update: the processor gets the stored data merged with the
    // change. Undefined leaves the stored expiry as it is.
    let expiresAt: Date | undefined;
    if (hasTtl) {
      const previousEntity = await readStoredEntity().catch((err) => {
        if (
          err instanceof StandardError &&
          err.code === StandardErrorCode.ENTITY_IS_UNDEFINED
        ) {
          return undefined;
        }
        throw err;
      });
      // Not found: no expiry from the change alone, which could miss fields
      // the processor reads. The stored expiry stays, and the write's
      // condition refuses an entity that isn't there.
      if (previousEntity) {
        expiresAt = await this.entityRepository.computeExpiresAt(
          op.entityType,
          op.entityId,
          parsedPayload,
          currentDatetime,
          { mergeWithExisting: true, previousEntity },
        );
      }
    }

    const toUpdateExpressions = this.entityRepository.toUpdate({
      updatedAt: currentDatetime,
      data: parsedPayload,
      ...(expiresAt && {
        expiresAt: Math.floor(expiresAt.getTime() / 1000),
      }),
    });

    // Resolve condition if provided
    let conditionOpts:
      | {
          ConditionExpression: string;
          ExpressionAttributeNames: Record<string, string>;
          ExpressionAttributeValues: Record<string, AttributeValue>;
        }
      | undefined;

    if (op.condition) {
      const updateConditions = config.updateConditions as
        | Record<string, UpdateCondition>
        | undefined;
      if (!updateConditions) {
        throw new StandardError(
          StandardErrorCode.INVALID_CONDITION,
          `Entity '${op.entityType}' has no updateConditions defined`,
        );
      }
      conditionOpts = await resolveUpdateCondition({
        condition: op.condition,
        conditions: updateConditions,
        getEntityData: async () => (await readStoredEntity())?.data ?? {},
      });
    }

    const entity = new Entity(op.entityType, op.entityId);
    const item: TransactWriteItem = {
      Update: {
        TableName: this.entityRepository.TABLE_NAME,
        Key: entity.keys(),
        ConditionExpression: stampedCondition(
          conditionOpts?.ConditionExpression || 'attribute_exists(PK)',
          ordered,
        ),
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        UpdateExpression: toUpdateExpressions.UpdateExpression,
        ExpressionAttributeNames: {
          ...toUpdateExpressions.ExpressionAttributeNames,
          ...conditionOpts?.ExpressionAttributeNames,
        },
        ExpressionAttributeValues: {
          ...toUpdateExpressions.ExpressionAttributeValues,
          ...conditionOpts?.ExpressionAttributeValues,
          ...stampValues(ordered),
        },
      },
    };

    return { item, updatedAt: currentDatetime };
  }

  private async buildAdjustItem(
    op: TransactionAdjustEntity,
    stampFloors?: ReadonlyMap<string, string>,
    ordered = true,
  ): Promise<{ item: TransactWriteItem; updatedAt: string }> {
    const config = this.EntityConfig[op.entityType];
    if (!config) {
      throw new StandardError(
        StandardErrorCode.INVALID_ENTITY_TYPE,
        `Unknown entity type: '${op.entityType}'`,
      );
    }
    refuseMalformedCondition(op.condition);

    // Validate all adjustment values are finite numbers
    for (const [key, value] of Object.entries(op.adjustments)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new StandardError(
          StandardErrorCode.TRANSACTION_INVALID_OPERATION,
          `Adjustment field "${key}" must be a finite number`,
        );
      }
    }

    const limits = adjustmentLimits(op.entityType, config, op.adjustments);

    const {
      UpdateExpression,
      ExpressionAttributeNames,
      ExpressionAttributeValues,
    } = this.entityRepository.toAdjustUpdate(op.adjustments);

    // Past any stamp an earlier run of this call lost to.
    const currentDatetime = stampAfter(
      stampFloors?.get(new Entity(op.entityType, op.entityId).pk),
    );
    ExpressionAttributeNames['#updatedAt'] = 'updatedAt';
    ExpressionAttributeValues[':updatedAt'] = { S: currentDatetime };
    const fullUpdateExpression = `${UpdateExpression}, #updatedAt = :updatedAt`;

    // Resolve condition if provided
    let conditionOpts:
      | {
          ConditionExpression: string;
          ExpressionAttributeNames: Record<string, string>;
          ExpressionAttributeValues: Record<string, AttributeValue>;
        }
      | undefined;

    const adjustmentConditions = config.adjustmentConditions as
      | Record<string, AdjustmentCondition>
      | undefined;

    if (adjustmentConditions) {
      if (!op.condition) {
        throw new StandardError(
          StandardErrorCode.INVALID_CONDITION,
          `Entity '${op.entityType}' has adjustmentConditions defined; condition is required`,
        );
      }
      conditionOpts = await resolveAdjustmentCondition({
        condition: op.condition,
        conditions: adjustmentConditions,
        adjustments: op.adjustments,
        getEntityData: async () => {
          const entity = await this.entityRepository.getEntity(
            op.entityType,
            op.entityId,
          );
          return entity?.data ?? {};
        },
      });
    } else if (op.condition) {
      // A condition the entity doesn't define can't be checked. Dropping it
      // would apply the adjustment unchecked, so refuse it, as the standalone
      // adjust does.
      throw new StandardError(
        StandardErrorCode.INVALID_CONDITION,
        `Entity '${op.entityType}' has no adjustmentConditions defined`,
      );
    } else if (config.adjustmentConstraints) {
      // The deprecated constraints, applied as the standalone adjust does.
      conditionOpts = await resolveLegacyAdjustmentConstraints({
        constraints: config.adjustmentConstraints,
        adjustments: op.adjustments,
        getEntityData: async () => {
          const entity = await this.entityRepository.getEntity(
            op.entityType,
            op.entityId,
          );
          return entity?.data ?? {};
        },
      });
    }
    conditionOpts = bothConditions(conditionOpts, limits);

    const entity = new Entity(op.entityType, op.entityId);
    const item: TransactWriteItem = {
      Update: {
        TableName: this.entityRepository.TABLE_NAME,
        Key: entity.keys(),
        UpdateExpression: fullUpdateExpression,
        ConditionExpression: stampedCondition(
          conditionOpts?.ConditionExpression || 'attribute_exists(PK)',
          ordered,
        ),
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        ExpressionAttributeNames: {
          ...ExpressionAttributeNames,
          ...conditionOpts?.ExpressionAttributeNames,
        },
        ExpressionAttributeValues: {
          ...ExpressionAttributeValues,
          ...conditionOpts?.ExpressionAttributeValues,
          ...stampValues(ordered),
        },
      },
    };

    return { item, updatedAt: currentDatetime };
  }

  // The entity's delete, with the deletes of its UNIQUE# rows, so another
  // entity can take its unique values as soon as the transaction commits.
  // Only the rows it owns: unlike a standalone delete, a transaction can't
  // retry without a row whose guarded delete fails.
  private async buildDeleteItems(
    op: TransactionDeleteEntity,
  ): Promise<{ items: TransactWriteItem[]; data?: Record<string, unknown> }> {
    const config = this.EntityConfig[op.entityType];
    if (!config) {
      throw new StandardError(
        StandardErrorCode.INVALID_ENTITY_TYPE,
        `Unknown entity type: '${op.entityType}'`,
      );
    }

    // Read first for the delete event too: a transaction doesn't return what
    // it deleted.
    const data = await this.entityRepository.latestData(
      op.entityType,
      op.entityId,
    );
    const uniqueValues = await this.entityRepository.ownedUniqueValues(
      op.entityType,
      op.entityId,
      this.entityRepository.uniqueValuesOf(op.entityType, data),
    );
    return {
      data,
      items: this.entityRepository.deleteEntityTransactItems(
        op.entityType,
        op.entityId,
        uniqueValues,
      ),
    };
  }

  private collectCreateEvents(
    entity: Entity<EntityType>,
    payload: Record<string, unknown>,
  ): PendingEvent[] {
    const events: PendingEvent[] = [];
    const publishedAt = entity.updatedAt || new Date().toISOString();

    // effectiveMutualSchema is precomputed once by createEntityConfig — see
    // resolveEffectiveMutualSchema (packages/base/utils) for why it's a
    // merge, not a replace; same call site shape as
    // EntityServiceLifeCycle.afterCreateEntityHook (the non-transactional
    // create path). collectUpdateEvents below stays on the ordinary
    // mutualSchema. Fallback to the raw mutualSchema when
    // effectiveMutualSchema is missing (older @monorise/base) — see that
    // method's identical fallback for the full reasoning.
    const config = this.EntityConfig[entity.entityType];
    const mutualSchema =
      config?.effectiveMutualSchema ?? config?.mutual?.mutualSchema;
    if (mutualSchema) {
      const parsedMutualPayload = mutualSchema.parse(payload);
      if (parsedMutualPayload) {
        for (const [fieldKey, fieldConfig] of Object.entries(
          config.mutual?.mutualFields || {},
        )) {
          const toMutualIds = (fieldConfig as any).toMutualIds;
          const mutualPayload = (parsedMutualPayload as Record<string, any>)[
            fieldKey
          ];
          if (!mutualPayload) continue;

          events.push({
            event: EVENT.CORE.ENTITY_MUTUAL_TO_CREATE,
            payload: {
              byEntityType: entity.entityType,
              byEntityId: entity.entityId,
              entityType: (fieldConfig as any).entityType,
              field: fieldKey,
              mutualIds: toMutualIds
                ? toMutualIds(mutualPayload)
                : mutualPayload,
              customContext: toMutualIds ? mutualPayload : {},
              publishedAt,
            },
          });
        }
      }
    }

    // Entity created event
    events.push({
      event: EVENT.CORE.ENTITY_CREATED,
      payload: {
        entityType: entity.entityType,
        entityId: entity.entityId,
        data: entity.data,
        hasTags: hasTags(this.EntityConfig, entity.entityType),
        publishedAt,
      },
    });

    return events;
  }

  private collectUpdateEvents(
    op: TransactionUpdateEntity,
    updatedAt: string,
  ): PendingEvent[] {
    const events: PendingEvent[] = [];

    // Mutual update events.
    //
    // The ordinary `mutualSchema` (never `effectiveMutualSchema` — that one
    // folds in `createMutualSchema` and is create-only, see
    // collectCreateEvents), made partial for the same reason buildUpdateItem
    // above makes the base schema partial: `op.payload` is a patch. Parsing a
    // patch against the un-partialed mutual schema rejected the whole
    // transaction with a `Required` error for every mutual field the update
    // wasn't touching — the caller would have had to re-fetch and re-send
    // every existing relationship id just to change an unrelated field.
    const config = this.EntityConfig[op.entityType];
    const mutualSchema = config?.mutual?.mutualSchema;
    if (mutualSchema) {
      const parsedMutualPayload = toPartialUpdateSchema(mutualSchema).parse(
        op.payload,
      );
      if (parsedMutualPayload) {
        for (const [fieldKey, fieldConfig] of Object.entries(
          config.mutual?.mutualFields || {},
        )) {
          const toMutualIds = (fieldConfig as any).toMutualIds;
          const mutualPayload = (parsedMutualPayload as Record<string, any>)[
            fieldKey
          ];
          if (!mutualPayload) continue;

          events.push({
            event: EVENT.CORE.ENTITY_MUTUAL_TO_UPDATE,
            payload: {
              byEntityType: op.entityType,
              byEntityId: op.entityId,
              entityType: (fieldConfig as any).entityType,
              field: fieldKey,
              mutualIds: toMutualIds
                ? toMutualIds(mutualPayload)
                : mutualPayload,
              customContext: toMutualIds ? mutualPayload : {},
              publishedAt: updatedAt,
            },
          });
        }
      }
    }

    // Entity updated event
    events.push({
      event: EVENT.CORE.ENTITY_UPDATED,
      payload: {
        entityType: op.entityType,
        entityId: op.entityId,
        hasTags: hasTags(this.EntityConfig, op.entityType),
        publishedAt: updatedAt,
      },
    });

    return events;
  }
}
