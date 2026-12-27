import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../../base';
import type { Entity as EntityType } from '../../../../base';
import { UpsertEntityController } from '../upsert-entity.controller';

// An upsert sends a relationship event only for the relationship fields its
// body names, as an update does. The processor treats an event's list as the
// whole set of links, so an event for a field the body left out would remove
// every link in it.
const TEAM = 'team' as unknown as EntityType;
const PERSON = 'person' as unknown as EntityType;
const LABEL = 'label' as unknown as EntityType;

const teamConfig = createEntityConfig({
  name: 'team',
  displayName: 'Team',
  baseSchema: z.object({ name: z.string() }).partial(),
  mutual: {
    mutualSchema: z
      .object({
        memberIds: z.string().array(),
        labels: z.object({ id: z.string() }).array(),
      })
      .partial(),
    mutualFields: {
      memberIds: { entityType: PERSON },
      labels: {
        entityType: LABEL,
        toMutualIds: (labels: { id: string }[]) => labels.map((l) => l.id),
      },
    },
  },
});

const EntityConfig = { [TEAM]: teamConfig } as never;

const context = (body: object) => {
  let statusCode = 200;
  return {
    req: {
      header: () => undefined,
      param: () => ({ entityType: TEAM, entityId: 'team-1' }),
      json: async () => body,
    },
    status: (code: number) => {
      statusCode = code;
    },
    json: (data: unknown) => ({ status: statusCode, data }),
  } as never;
};

const upsert = async (body: object) => {
  const publishEvent = vi.fn().mockResolvedValue(undefined);
  const entityRepository = {
    getEntity: vi.fn(),
    upsertEntity: vi.fn().mockResolvedValue({
      entityId: 'team-1',
      updatedAt: '2026-12-27T00:00:00.000Z',
    }),
  };
  const { controller } = new UpsertEntityController(
    EntityConfig,
    entityRepository as never,
    publishEvent,
  );
  const result = (await controller(context(body), async () => {})) as {
    status: number;
  };
  const relationshipEvents = publishEvent.mock.calls
    .map(([e]) => e)
    .filter((e) => e.event.DetailType === 'entity-mutual-to-update')
    .map((e) => e.payload);
  return { status: result.status, relationshipEvents };
};

// A relationship field whose schema fills in a default when the body leaves
// it out.
const SHELF = 'shelf' as unknown as EntityType;
const shelfConfig = createEntityConfig({
  name: 'shelf',
  displayName: 'Shelf',
  baseSchema: z.object({ title: z.string() }).partial(),
  mutual: {
    mutualSchema: z.object({ itemIds: z.string().array().default([]) }),
    mutualFields: { itemIds: { entityType: PERSON } },
  },
});

describe('UpsertEntityController — relationship fields', () => {
  it('sends no relationship event for fields the body leaves out', async () => {
    const { status, relationshipEvents } = await upsert({ name: 'Renamed' });

    expect(status).toBe(200);
    expect(relationshipEvents).toEqual([]);
  });

  it('sends an event only for the field the body names', async () => {
    const { relationshipEvents } = await upsert({
      name: 'Renamed',
      memberIds: ['p1', 'p2'],
    });

    expect(relationshipEvents).toHaveLength(1);
    expect(relationshipEvents[0]).toMatchObject({
      field: 'memberIds',
      entityType: PERSON,
      mutualIds: ['p1', 'p2'],
    });
  });

  it('still sends an empty list, which removes the field links', async () => {
    const { relationshipEvents } = await upsert({ memberIds: [] });

    expect(relationshipEvents).toHaveLength(1);
    expect(relationshipEvents[0]).toMatchObject({
      field: 'memberIds',
      mutualIds: [],
    });
  });

  it('sends no event for a field the schema defaulted but the body left out', async () => {
    const publishEvent = vi.fn().mockResolvedValue(undefined);
    const { controller } = new UpsertEntityController(
      { [SHELF]: shelfConfig } as never,
      {
        getEntity: vi.fn(),
        upsertEntity: vi.fn().mockResolvedValue({
          entityId: 'shelf-1',
          updatedAt: '2026-12-27T00:00:00.000Z',
        }),
      } as never,
      publishEvent,
    );
    const shelfContext = {
      req: {
        header: () => undefined,
        param: () => ({ entityType: SHELF, entityId: 'shelf-1' }),
        json: async () => ({ title: 'Renamed' }),
      },
      status: () => {},
      json: (data: unknown) => ({ status: 200, data }),
    } as never;

    await controller(shelfContext, async () => {});

    const relationshipEvents = publishEvent.mock.calls.filter(
      ([e]) => e.event.DetailType === 'entity-mutual-to-update',
    );
    expect(relationshipEvents).toEqual([]);
  });

  it("applies a field's toMutualIds, keeping the payload as context", async () => {
    const labels = [{ id: 'l1' }, { id: 'l2' }];
    const { relationshipEvents } = await upsert({ labels });

    expect(relationshipEvents).toHaveLength(1);
    expect(relationshipEvents[0]).toMatchObject({
      field: 'labels',
      entityType: LABEL,
      mutualIds: ['l1', 'l2'],
      customContext: labels,
    });
  });
});
