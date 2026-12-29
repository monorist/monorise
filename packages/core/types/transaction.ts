import type {
  DraftEntity,
  DraftEntityUpdate,
  EntitySchemaMap,
  Entity as EntityType,
  NamedCondition,
} from '@monorise/base';

// In-process callers may also set `serverOnly` and `immutable` fields. Written
// per entity: an intersection of the unions pairs every entity with every
// other, which is too much for the type checker in a project with many.
export type ServerDraft<T extends EntityType> = T extends EntityType
  ? DraftEntity<T> & Partial<EntitySchemaMap[T]>
  : never;
export type ServerPatch<T extends EntityType> = T extends EntityType
  ? DraftEntityUpdate<T> & Partial<EntitySchemaMap[T]>
  : never;

export type TransactionCreateEntity<T extends EntityType = EntityType> = {
  operation: 'createEntity';
  entityType: T;
  entityId?: string;
  payload: ServerDraft<T>;
};

export type TransactionUpdateEntity<T extends EntityType = EntityType> = {
  operation: 'updateEntity';
  entityType: T;
  entityId: string;
  payload: ServerPatch<T>;
  /** A named update condition: its name, or `{ name, args }`. */
  condition?: NamedCondition;
};

export type TransactionAdjustEntity<T extends EntityType = EntityType> = {
  operation: 'adjustEntity';
  entityType: T;
  entityId: string;
  adjustments: Record<string, number>;
  /** A named adjustment condition: its name, or `{ name, args }`. */
  condition?: NamedCondition;
};

export type TransactionDeleteEntity<T extends EntityType = EntityType> = {
  operation: 'deleteEntity';
  entityType: T;
  entityId: string;
};

export type TransactionCreateMutual<
  B extends EntityType = EntityType,
  T extends EntityType = EntityType,
> = {
  operation: 'createMutual';
  byEntityType: B;
  byEntityId: string;
  entityType: T;
  entityId: string;
  // The mutual's own data, validated against the pair's mutual's data —
  // the same body a standalone POST /mutual/... takes.
  payload?: Record<string, unknown>;
};

export type TransactionUpdateMutual<
  B extends EntityType = EntityType,
  T extends EntityType = EntityType,
> = {
  operation: 'updateMutual';
  byEntityType: B;
  byEntityId: string;
  entityType: T;
  entityId: string;
  // A patch of the mutual's own data, validated against the pair's
  // mutual's data — the same body a standalone PATCH /mutual/... takes.
  payload: Record<string, unknown>;
};

export type TransactionDeleteMutual<
  B extends EntityType = EntityType,
  T extends EntityType = EntityType,
> = {
  operation: 'deleteMutual';
  byEntityType: B;
  byEntityId: string;
  entityType: T;
  entityId: string;
};

export type TransactionOperation =
  | TransactionCreateEntity
  | TransactionUpdateEntity
  | TransactionAdjustEntity
  | TransactionDeleteEntity
  | TransactionCreateMutual
  | TransactionUpdateMutual
  | TransactionDeleteMutual;

export type TransactionResultEntry = {
  operation: string;
  entityType: EntityType;
  entityId: string;
  data?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  // Set on createMutual / updateMutual / deleteMutual entries only. A
  // createMutual or updateMutual entry carries the same fields the standalone
  // call returns (`data` is the target entity's data, as on any mutual).
  byEntityType?: EntityType;
  byEntityId?: string;
  mutualId?: string;
  mutualData?: Record<string, unknown>;
  mutualUpdatedAt?: string;
};

export type TransactionResult = {
  results: TransactionResultEntry[];
};
