import type { Entity as EntityType } from '@monorise/base';
import {
  type EntityConfigs,
  entityConfigOf,
  linksIn,
  relationsOf,
} from '../helpers/entity-config';
import {
  type publishEvent as publishEventType,
  throwFirstFailure,
} from '../helpers/event';
import type { WriteAccess } from '../services/write-body';
import { EVENT, type EventDetail } from '../types/event';
import type { Entity } from './Entity';

export type PendingEvent = {
  event: EventDetail;
  payload: Record<string, unknown>;
};

export class EventUtils {
  constructor(
    public EntityConfig: EntityConfigs,
    private publishEvent: typeof publishEventType,
  ) {}

  /**
   * The events that make an entity's mutuals match the mutual fields a body sent:
   * one for each mutual field the body names. On an update the processor takes an
   * event's IDs as the whole set of mutuals, so a mutual field left out has none.
   */
  relationEvents(
    write: 'create' | 'update',
    entity: { entityType: EntityType; entityId: string; updatedAt?: string },
    relations: Record<string, unknown>,
    access: WriteAccess = 'server',
  ): PendingEvent[] {
    const publishedAt = entity.updatedAt || new Date().toISOString();
    return Object.entries(
      relationsOf(entityConfigOf(this.EntityConfig, entity.entityType)),
    ).flatMap(([field, { target }]) => {
      const value = relations[field];
      if (value === undefined || (write === 'create' && value === null)) {
        return [];
      }
      const { ids, sent } = linksIn(value);
      return [
        {
          event:
            write === 'create'
              ? EVENT.CORE.ENTITY_MUTUAL_TO_CREATE
              : EVENT.CORE.ENTITY_MUTUAL_TO_UPDATE,
          payload: {
            byEntityType: entity.entityType,
            byEntityId: entity.entityId,
            entityType: target,
            field,
            mutualIds: ids,
            sent,
            ...(access === 'client' && { access }),
            publishedAt,
          },
        },
      ];
    });
  }

  /** Sends them all, then throws the first failure, if any. */
  publishRelationEvents = async <T extends EntityType>(
    write: 'create' | 'update',
    entity: Entity<T>,
    relations: Record<string, unknown>,
    access?: WriteAccess,
  ) => {
    const events = this.relationEvents(
      write,
      {
        entityType: entity.entityType,
        entityId: entity.entityId as string,
        updatedAt: entity.updatedAt,
      },
      relations,
      access,
    );
    throwFirstFailure(
      await Promise.allSettled(events.map((event) => this.publishEvent(event))),
    );
  };
}
