import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import { EVENT } from '../../types/event';
import { TransactionService } from '../transaction.service';

enum TestEntity {
  PROJECT = 'project',
  ORGANISATION = 'organisation',
  MULTI_MUTUAL_ENTITY = 'multi-mutual-entity',
  PAGE = 'page',
}

// TransactionService.collectCreateEvents is private — same access pattern
// mutual-data-schema.test.ts already uses for MutualService's own private
// helpers in this package.
describe('TransactionService.collectCreateEvents — createMutualSchema', () => {
  // Built via the real createEntityConfig factory (not a hand-rolled mock)
  // so this also exercises the factory→call-site wiring, matching
  // create-mutual-schema.test.ts's own pattern.
  const projectConfig = createEntityConfig({
    name: TestEntity.PROJECT,
    displayName: 'Project',
    baseSchema: z.object({ name: z.string() }).partial(),
    createSchema: z.object({ name: z.string() }),
    mutual: {
      mutualSchema: z.object({ organisationIds: z.string().array() }).partial(),
      createMutualSchema: z.object({ organisationIds: z.string().array() }),
      mutualFields: {
        organisationIds: { entityType: TestEntity.ORGANISATION as unknown as EntityType },
      },
    },
  });
  // mutualSchema declares TWO fields; createMutualSchema only tightens
  // one — regression coverage for the drop-on-merge bug (see
  // create-mutual-schema.test.ts's own multiMutualConfig for the full
  // rationale).
  const multiMutualConfig = createEntityConfig({
    name: TestEntity.MULTI_MUTUAL_ENTITY,
    displayName: 'Multi Mutual Entity',
    baseSchema: z.object({ name: z.string() }).partial(),
    createSchema: z.object({ name: z.string() }),
    mutual: {
      mutualSchema: z
        .object({
          organisationIds: z.string().array(),
          pageIds: z.string().array(),
        })
        .partial(),
      createMutualSchema: z.object({ organisationIds: z.string().array() }),
      mutualFields: {
        organisationIds: { entityType: TestEntity.ORGANISATION as unknown as EntityType },
        pageIds: { entityType: TestEntity.PAGE as unknown as EntityType },
      },
    },
  });

  const EntityConfig: any = {
    [TestEntity.PROJECT]: projectConfig,
    [TestEntity.MULTI_MUTUAL_ENTITY]: multiMutualConfig,
  };

  const buildService = () =>
    new TransactionService(
      EntityConfig,
      [],
      {} as any, // entityRepository
      {} as any, // dynamodbClient
      vi.fn() as any, // publishEvent
      {} as any, // entityServiceLifeCycle
      {} as any, // eventUtils
    );

  it('throws when a transactional create payload is missing a field required by createMutualSchema', () => {
    const service = buildService();
    const collectCreateEvents = (service as any).collectCreateEvents.bind(
      service,
    );

    expect(() =>
      collectCreateEvents(
        {
          entityType: TestEntity.PROJECT,
          entityId: 'project-1',
          data: {},
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        { name: 'New Website' }, // no organisationIds
      ),
    ).toThrow();
  });

  it('succeeds and emits a mutual-create event when the payload satisfies createMutualSchema', () => {
    const service = buildService();
    const collectCreateEvents = (service as any).collectCreateEvents.bind(
      service,
    );

    const events = collectCreateEvents(
      {
        entityType: TestEntity.PROJECT,
        entityId: 'project-1',
        data: {},
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      { name: 'New Website', organisationIds: ['org-1'] },
    );

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: EVENT.CORE.ENTITY_MUTUAL_TO_CREATE,
          payload: expect.objectContaining({ mutualIds: ['org-1'] }),
        }),
      ]),
    );
  });

  it('emits mutual-create events for a field mutualSchema declares but createMutualSchema omits entirely', () => {
    const service = buildService();
    const collectCreateEvents = (service as any).collectCreateEvents.bind(
      service,
    );

    const events = collectCreateEvents(
      {
        entityType: TestEntity.MULTI_MUTUAL_ENTITY,
        entityId: 'multi-1',
        data: {},
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        name: 'New Website',
        organisationIds: ['org-1'],
        pageIds: ['page-1'],
      },
    );

    // A plain `createMutualSchema || mutualSchema` fallback would parse
    // only against createMutualSchema here (which never declares
    // pageIds), stripping it before this point — so no event for it
    // would ever be produced.
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: EVENT.CORE.ENTITY_MUTUAL_TO_CREATE,
          payload: expect.objectContaining({ mutualIds: ['org-1'] }),
        }),
        expect.objectContaining({
          event: EVENT.CORE.ENTITY_MUTUAL_TO_CREATE,
          payload: expect.objectContaining({ mutualIds: ['page-1'] }),
        }),
      ]),
    );
  });

  it('falls back to config.mutual.mutualSchema when effectiveMutualSchema is absent entirely — e.g. an EntityConfig built by an older @monorise/base', () => {
    // Hand-rolled on purpose: createEntityConfig always attaches
    // effectiveMutualSchema, so building this through the factory would
    // never exercise the `config?.effectiveMutualSchema ?? config?.mutual?.mutualSchema`
    // fallback in collectCreateEvents — the exact branch this regression
    // guards.
    const legacyShapedConfig: any = {
      [TestEntity.PROJECT]: {
        mutual: {
          mutualSchema: z.object({ organisationIds: z.string().array() }).partial(),
          mutualFields: {
            organisationIds: { entityType: TestEntity.ORGANISATION },
          },
        },
        // no effectiveMutualSchema — as an older @monorise/base would build it
      },
    };

    const service = new TransactionService(
      legacyShapedConfig,
      [],
      {} as any, // entityRepository
      {} as any, // dynamodbClient
      vi.fn() as any, // publishEvent
      {} as any, // entityServiceLifeCycle
      {} as any, // eventUtils
    );
    const collectCreateEvents = (service as any).collectCreateEvents.bind(
      service,
    );

    const events = collectCreateEvents(
      {
        entityType: TestEntity.PROJECT,
        entityId: 'project-1',
        data: {},
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      { name: 'New Website', organisationIds: ['org-1'] },
    );

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: EVENT.CORE.ENTITY_MUTUAL_TO_CREATE,
          payload: expect.objectContaining({ mutualIds: ['org-1'] }),
        }),
      ]),
    );
  });
});
