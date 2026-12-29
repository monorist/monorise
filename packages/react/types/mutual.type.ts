import type { Entity, EntityMutualMap, EntitySchemaMap } from '@monorise/base';

type MutualDataWithIndex = {
  index: number;
};

// biome-ignore lint/suspicious/noEmptyInterface: To be extended via declare module
interface MutualDataMapping {}

type MutualDataIn<Map, B, T> = B extends keyof Map
  ? T extends keyof Map[B]
    ? Map[B][T]
    : never
  : never;

/**
 * A mutual's data: what `MutualDataMapping` declares, or else the generated
 * config. Any object for a pair neither has, or when either end is any entity,
 * so that a `Mutual` of one pair is a `Mutual`.
 */
type MutualData<B extends Entity, T extends Entity> = [Entity] extends [B]
  ? Record<string, any>
  : [Entity] extends [T]
    ? Record<string, any>
    : [MutualDataIn<MutualDataMapping, B, T>] extends [never]
      ? [MutualDataIn<EntityMutualMap, B, T>] extends [never]
        ? Record<string, any>
        : MutualDataIn<EntityMutualMap, B, T>
      : MutualDataIn<MutualDataMapping, B, T>;

type Mutual<B extends Entity = Entity, T extends Entity = Entity> = {
  entityId: string;
  entityType: T;
  byEntityId: string;
  byEntityType: B;
  mutualId: string;
  data: T extends keyof EntitySchemaMap ? EntitySchemaMap[T] : never;
  mutualData: MutualData<B, T>;
  createdAt: string;
  updatedAt: string;
  mutualUpdatedAt: string;
  /**
   * The version of `data`: the related entity's `updatedAt` when it was
   * copied. Missing on a record Core wrote before it stored this.
   */
  dataUpdatedAt?: string;
};

export type { MutualDataWithIndex, MutualDataMapping, MutualData, Mutual };
