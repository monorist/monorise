import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import { EntityServiceLifeCycle } from '../entity-service-lifecycle';

// afterCreateEntityHook sends ENTITY_CREATED even when a relationship event
// before it failed. Callers of a saved write ignore EVENT_NOT_SENT, so when
// both fail, the failure that isn't a lost event is the one thrown.

const POST = 'post' as unknown as EntityType;
const TOPIC = 'topic' as unknown as EntityType;

const lost = (detailType: string) =>
  new StandardError(
    StandardErrorCode.EVENT_NOT_SENT,
    `Event '${detailType}' was not sent: InternalFailure`,
  );

const EntityConfig = {
  [POST]: createEntityConfig({
    name: POST,
    displayName: 'Post',
    baseSchema: z.object({ title: z.string() }).partial(),
    mutual: {
      mutualSchema: z.object({ topicIds: z.string().array() }).partial(),
      mutualFields: { topicIds: { entityType: TOPIC } },
    },
  }),
};

const post = {
  entityType: POST,
  entityId: 'p1',
  data: { title: 'Hello' },
  updatedAt: '2026-01-01T00:00:00.000Z',
} as never;

describe('EntityServiceLifeCycle.afterCreateEntityHook when events fail', () => {
  it('throws a failure that is not a lost event over a lost entity-created', async () => {
    const broken = new TypeError('bad topic ids');
    const eventUtils = {
      publishCreateMutualsEvent: vi.fn().mockRejectedValue(broken),
    };
    const publishEvent = vi.fn().mockRejectedValue(lost('entity-created'));
    const lifecycle = new EntityServiceLifeCycle(
      EntityConfig,
      publishEvent,
      eventUtils as never,
    );

    await expect(
      lifecycle.afterCreateEntityHook(post, { topicIds: ['t1'] }),
    ).rejects.toBe(broken);
    expect(publishEvent).toHaveBeenCalledTimes(1);
  });

  it('throws a failed entity-created that is not a lost event over a lost relationship event', async () => {
    const broken = new TypeError('cannot serialize');
    const eventUtils = {
      publishCreateMutualsEvent: vi
        .fn()
        .mockRejectedValue(lost('entity-mutual-to-create')),
    };
    const publishEvent = vi.fn().mockRejectedValue(broken);
    const lifecycle = new EntityServiceLifeCycle(
      EntityConfig,
      publishEvent,
      eventUtils as never,
    );

    await expect(
      lifecycle.afterCreateEntityHook(post, { topicIds: ['t1'] }),
    ).rejects.toBe(broken);
  });

  it('throws the lost relationship event once entity-created is sent', async () => {
    const relationshipLost = lost('entity-mutual-to-create');
    const eventUtils = {
      publishCreateMutualsEvent: vi.fn().mockRejectedValue(relationshipLost),
    };
    const publishEvent = vi.fn().mockResolvedValue(undefined);
    const lifecycle = new EntityServiceLifeCycle(
      EntityConfig,
      publishEvent,
      eventUtils as never,
    );

    await expect(
      lifecycle.afterCreateEntityHook(post, { topicIds: ['t1'] }),
    ).rejects.toBe(relationshipLost);
    expect(publishEvent).toHaveBeenCalledTimes(1);
  });
});
