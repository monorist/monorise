import type { Entity as EntityType } from '@monorise/base';
import type { Entity } from '../data/Entity';
import type { EventUtils } from '../data/EventUtils';
import type { EntityConfigs } from '../helpers/entity-config';
import {
  isEventNotSent,
  type publishEvent as publishEventType,
} from '../helpers/event';
import { hasTags } from '../helpers/has-tags';
import { EVENT } from '../types/event';

export class EntityServiceLifeCycle {
  constructor(
    private EntityConfig: EntityConfigs,
    private publishEvent: typeof publishEventType,
    private eventUtils: EventUtils,
  ) {}

  /** `relations`: the relation fields of the parsed create body. */
  async afterCreateEntityHook<T extends EntityType>(
    entity: Entity<T>,
    relations: Record<string, unknown> = {},
  ) {
    // A lost relationship event doesn't stop ENTITY_CREATED: it's thrown
    // once that has been sent too.
    let relationEventsFailure: unknown;
    try {
      await this.eventUtils.publishRelationEvents('create', entity, relations);
    } catch (error) {
      relationEventsFailure = error;
    }

    try {
      await this.publishEvent({
        event: EVENT.CORE.ENTITY_CREATED,
        payload: {
          entityType: entity.entityType,
          entityId: entity.entityId,
          data: entity.data,
          hasTags: hasTags(this.EntityConfig, entity.entityType),
          publishedAt: entity.updatedAt || new Date().toISOString(),
        },
      });
    } catch (error) {
      // When both fail, a failure that isn't a lost event is the one thrown,
      // so a caller that ignores lost events doesn't hide it.
      throw relationEventsFailure && !isEventNotSent(relationEventsFailure)
        ? relationEventsFailure
        : error;
    }

    if (relationEventsFailure) throw relationEventsFailure;
  }
}
