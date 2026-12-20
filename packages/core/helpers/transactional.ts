import type {
  EntitySchemaMap,
  Entity as EntityType,
  NamedCondition,
} from '@monorise/base';
import type {
  TransactionAdjustEntity,
  TransactionCreateEntity,
  TransactionCreateMutual,
  TransactionDeleteEntity,
  TransactionDeleteMutual,
  TransactionOperation,
  TransactionUpdateEntity,
  TransactionUpdateMutual,
} from '../types/transaction';

// NOTE: packages/react/helpers/transactional.ts is a browser-safe copy of
// this builder. Both emit the same wire format for the execute-transaction
// endpoint — keep operation shapes in sync when changing either file.
export const transactional = {
  createEntity: <T extends EntityType>(
    entityType: T,
    payload: EntitySchemaMap[T] & { entityId?: string },
  ): TransactionCreateEntity<T> => {
    const { entityId, ...rest } = payload as EntitySchemaMap[T] & {
      entityId?: string;
    };
    return {
      operation: 'createEntity',
      entityType,
      payload: rest as EntitySchemaMap[T],
      ...(entityId && { entityId }),
    };
  },

  updateEntity: <T extends EntityType>(
    entityType: T,
    entityId: string,
    payload: Partial<EntitySchemaMap[T]> & { $condition?: NamedCondition },
  ): TransactionUpdateEntity<T> => {
    const { $condition, ...rest } = payload as Partial<EntitySchemaMap[T]> & {
      $condition?: NamedCondition;
    };
    return {
      operation: 'updateEntity',
      entityType,
      entityId,
      payload: rest as Partial<EntitySchemaMap[T]>,
      ...($condition && { condition: $condition }),
    };
  },

  adjustEntity: <T extends EntityType>(
    entityType: T,
    entityId: string,
    adjustments: Record<string, number>,
    options: { condition?: NamedCondition } = {},
  ): TransactionAdjustEntity<T> => {
    // The condition goes in `options`: a `$condition` key among the amounts
    // can't be typed, since every key there is a number. One is still read.
    const { $condition, ...rest } = adjustments as Record<string, number> & {
      $condition?: NamedCondition;
    };
    const condition = options.condition ?? $condition;
    return {
      operation: 'adjustEntity',
      entityType,
      entityId,
      adjustments: rest,
      ...(condition && { condition }),
    };
  },

  deleteEntity: <T extends EntityType>(
    entityType: T,
    entityId: string,
  ): TransactionDeleteEntity<T> => ({
    operation: 'deleteEntity',
    entityType,
    entityId,
  }),

  // Same argument order as the client's standalone createMutual / editMutual
  // / deleteMutual.
  createMutual: <B extends EntityType, T extends EntityType>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    payload?: Record<string, unknown>,
  ): TransactionCreateMutual<B, T> => ({
    operation: 'createMutual',
    byEntityType,
    byEntityId,
    entityType,
    entityId,
    ...(payload && { payload }),
  }),

  updateMutual: <B extends EntityType, T extends EntityType>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
    payload: Record<string, unknown>,
  ): TransactionUpdateMutual<B, T> => ({
    operation: 'updateMutual',
    byEntityType,
    byEntityId,
    entityType,
    entityId,
    payload,
  }),

  deleteMutual: <B extends EntityType, T extends EntityType>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
  ): TransactionDeleteMutual<B, T> => ({
    operation: 'deleteMutual',
    byEntityType,
    byEntityId,
    entityType,
    entityId,
  }),
};

export type { TransactionOperation };
