import type { CreatedEntity, Entity, EntitySchemaMap } from '@monorise/base';
import type { Mutual, MutualData } from '../types/mutual.type';

/**
 * A local copy of an entity: this client's guess, not a version from the
 * server. It keeps the timestamps of the copy it replaces, so `updatedAt`
 * still names the server version it was made on, and keep-newer checks treat
 * it as that version: a later server copy replaces it. With no copy before,
 * `updatedAt` is empty, which no server copy loses to.
 */
export const constructLocal = (
  entityType: Entity,
  entityId: string,
  data: any,
  existing?: { createdAt?: string; updatedAt?: string },
): CreatedEntity<Entity> => {
  return {
    entityType: entityType as unknown as string,
    entityId,
    data,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: existing?.updatedAt ?? '',
  };
};

/**
 * A local copy of a link. Over an existing link it keeps that link's ID and
 * timestamps, so anything ordered or timed by them doesn't move and no update
 * time is invented. A new local link is stamped now.
 */
export const constructMutual = <B extends Entity, T extends Entity>(
  byEntityType: B,
  byEntityId: string,
  entityType: T,
  entityId: string,
  mutualData: Partial<MutualData<B, T>>,
  data: EntitySchemaMap[T],
  existing?: Pick<
    Partial<Mutual>,
    'mutualId' | 'createdAt' | 'updatedAt' | 'mutualUpdatedAt'
  >,
): Mutual => {
  const now = new Date().toISOString();
  return {
    mutualId: existing?.mutualId ?? `${byEntityId}-${entityId}`,
    byEntityType,
    byEntityId,
    entityType,
    entityId,
    mutualData,
    data,
    createdAt: existing?.createdAt ?? now,
    updatedAt: existing?.updatedAt ?? now,
    mutualUpdatedAt: existing?.mutualUpdatedAt ?? now,
  };
};

// A mutual is stored under two cache keys — one per direction. When we mirror
// a record from the `BY/byId/OTHER` side to the `OTHER/otherId/BY` side, the
// `data` field has to be substituted: on the original side `data` describes
// the OTHER entity (the one at `entityType/entityId`); after flipping, the
// new `entityType/entityId` points to what *was* the BY entity, so `data`
// must now describe that entity. Callers look up the BY entity from the
// entity store and pass its data in here. `{}` is an accepted fallback for
// the case where the BY entity hasn't been hydrated locally yet — better to
// surface an empty record than to leak the OTHER entity's fields onto a
// record that no longer describes it.
export const flipMutual = (
  mutual: Mutual,
  byEntityData: Record<string, unknown>,
): Mutual => {
  // The version of the OTHER entity's data, which doesn't describe this.
  const { dataUpdatedAt: _otherVersion, ...link } = mutual;
  return {
    ...link,
    entityId: mutual.byEntityId,
    entityType: mutual.byEntityType,
    byEntityId: mutual.entityId,
    byEntityType: mutual.entityType,
    data: byEntityData as Mutual['data'],
  };
};

export const byMutualIndex = (a: Mutual<any, any>, b: Mutual<any, any>) => {
  return a.mutualData.index - b.mutualData.index;
};

export const byEntityId = (a: CreatedEntity<any>, b: CreatedEntity<any>) => {
  if (b.entityId < a.entityId) return -1;
  return 1;
};

export const isNewerEntity = (
  a: CreatedEntity<Entity>,
  b: CreatedEntity<Entity>,
) => new Date(a.updatedAt).getTime() > new Date(b.updatedAt).getTime();

export const constructOrderByIndex = (mutuals: Mutual<any, any>[]) => {
  return mutuals.sort(byMutualIndex).map((mutual) => mutual.entityId);
};

export const injectFields = <T extends Entity>(
  entity: CreatedEntity<T> | undefined,
  fields: Record<string, any>,
): CreatedEntity<T> | undefined => {
  return entity
    ? {
        ...entity,
        data: {
          ...entity.data,
          ...fields,
        },
      }
    : undefined;
};
