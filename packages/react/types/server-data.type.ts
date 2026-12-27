import type { CreatedEntity, Entity } from '@monorise/base';
import type { Mutual } from './mutual.type';

export type ServerEntitiesParams = {
  skRange?: { start: string; end: string };
  all?: boolean;
  limit?: number;
};

export type ServerMutualsOptions = {
  limit?: number;
  params?: Record<string, string | number | boolean | undefined>;
  noData?: boolean;
};

/** One answered read, with what the matching hook needs to find it. */
export type ServerRead =
  | { type: 'entity'; entity: CreatedEntity<Entity>; entityType: Entity }
  | {
      type: 'uniqueField';
      entity: CreatedEntity<Entity>;
      entityType: Entity;
      fieldName: string;
      value: string;
    }
  | {
      type: 'entities';
      entities: CreatedEntity<Entity>[];
      lastKey?: string;
      entityType: Entity;
      isRange: boolean;
      skRange?: { start: string; end: string };
    }
  | {
      type: 'mutual';
      mutual: Mutual;
      byEntityType: Entity;
      byEntityId: string;
      entityType: Entity;
    }
  | {
      type: 'mutuals';
      mutuals: Mutual[];
      lastKey?: string;
      byEntityType: Entity;
      byEntityId: string;
      entityType: Entity;
      chainEntityQuery?: string;
      options: ServerMutualsOptions;
    }
  | {
      type: 'taggedEntities';
      entities: CreatedEntity<Entity>[];
      lastKey?: string;
      entityType: Entity;
      tagName: string;
      params: Record<string, string | number | undefined>;
    };

/**
 * What a server reader read for one request, as plain JSON: safe to return
 * from a loader or pass from a server component to a client one.
 */
export type ServerData = {
  reads: ServerRead[];
  /** When it was read, by the server's clock, in milliseconds. */
  readAt?: number;
};
