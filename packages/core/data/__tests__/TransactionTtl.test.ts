import { ulid } from 'ulid';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';
import { type Entity as EntityType, createEntityConfig } from '../../../base';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { DependencyContainer } from '../../services/DependencyContainer';

// An entity written in a transaction gets the expiry its type's ttl.processor
// gives it, as it does written on its own: a create stores it on the entity
// and on every copy written with it, and an update recomputes it from the
// stored data merged with the change. An adjust doesn't recompute it, on its
// own or in a transaction.

const TICKET = 'ticket' as unknown as EntityType;
const NOTE = 'note' as unknown as EntityType;

const ENDS_AT = '2031-01-01T00:00:00.000Z';
const ENDS_AT_SECONDS = Math.floor(Date.parse(ENDS_AT) / 1000);
const LATER_ENDS_AT = '2032-01-01T00:00:00.000Z';

const EntityConfig = {
  ticket: createEntityConfig({
    name: 'ticket',
    displayName: 'Ticket',
    baseSchema: z
      .object({
        code: z.string(),
        email: z.string(),
        endsAt: z.string(),
        graceSeconds: z.number(),
        status: z.string(),
      })
      .partial(),
    uniqueFields: ['code'],
    updateConditions: {
      notClosed: (_data) => ({ status: { $ne: 'closed' } }),
    },
    ttl: {
      // Reads two fields, so an update that sends one of them only gets the
      // right expiry from the stored data merged with the change. An open
      // ticket returns undefined: no expiry on create, and on update the
      // stored expiry is left as it is.
      processor: ({ data }) =>
        data.status === 'open' || typeof data.endsAt !== 'string'
          ? undefined
          : Math.floor(Date.parse(data.endsAt) / 1000) +
            (data.graceSeconds ?? 0),
    },
  }),
  note: createEntityConfig({
    name: 'note',
    displayName: 'Note',
    baseSchema: z.object({ title: z.string(), ref: z.string() }).partial(),
    uniqueFields: ['ref'],
  }),
} as unknown as Record<EntityType, ReturnType<typeof createEntityConfig>>;
// The ticket's ttl config, the object the repository reads its processor from.
const ticketTtl = EntityConfig[TICKET].ttl as NonNullable<
  ReturnType<typeof createEntityConfig>['ttl']
>;

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const container = new DependencyContainer({
  EntityConfig,
  AllowedEntityTypes: [TICKET, NOTE],
  // So a create writes the email copy too.
  EmailAuthEnabledEntities: [TICKET],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', dynamodbClient);
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._publishEvent = vi.fn().mockResolvedValue(undefined);

const row = async (PK: string, SK: string) => {
  const { Item } = await dynamodbClient.getItem({
    TableName: TABLE_NAME,
    Key: { PK: { S: PK }, SK: { S: SK } },
  });
  expect(Item, `row ${PK} / ${SK}`).toBeDefined();
  return Item as NonNullable<typeof Item>;
};

const expiresAtOf = async (PK: string, SK: string) => {
  const value = (await row(PK, SK)).expiresAt?.N;
  return value === undefined ? undefined : Number(value);
};

// Every row a ticket's create writes: the entity, its list copy, its unique
// value's row and its email copy.
const ticketRows = (id: string, code: string, email: string) => [
  [`ticket#${id}`, '#METADATA#'],
  ['LIST#ticket', `ticket#${id}`],
  [`UNIQUE#code#${code}`, 'ticket'],
  [`EMAIL#${email}`, `ticket#${id}`],
];

const ticketPayload = (extra: Record<string, unknown> = {}) => {
  const tag = ulid();
  return {
    code: `code-${tag}`,
    email: `${tag.toLowerCase()}@example.com`,
    ...extra,
  };
};

const createInTransaction = async (
  entityType: EntityType,
  payload: Record<string, unknown>,
) => {
  const { results } = await container.transactionService.executeTransaction([
    { operation: 'createEntity', entityType, payload },
  ] as never);
  return results[0].entityId;
};

const createPlain = async (payload: Record<string, unknown>) =>
  (await container.entityRepository.createEntity(TICKET, payload as never))
    .entityId as string;

const mainExpiresAt = (id: string) => expiresAtOf(`ticket#${id}`, '#METADATA#');

describe('ttl.processor in a transaction', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createEntity', () => {
    it('stores the expiry a plain create stores, on the entity and every copy written with it', async () => {
      const expected = ENDS_AT_SECONDS + 60;

      const plain = ticketPayload({ endsAt: ENDS_AT, graceSeconds: 60 });
      const plainId = await createPlain(plain);
      for (const [PK, SK] of ticketRows(plainId, plain.code, plain.email)) {
        expect(await expiresAtOf(PK, SK), `plain ${PK}`).toBe(expected);
      }

      const transactional = ticketPayload({
        endsAt: ENDS_AT,
        graceSeconds: 60,
      });
      const id = await createInTransaction(TICKET, transactional);
      for (const [PK, SK] of ticketRows(
        id,
        transactional.code,
        transactional.email,
      )) {
        expect(await expiresAtOf(PK, SK), `transactional ${PK}`).toBe(expected);
      }
    });

    it('stores no expiry when the processor returns undefined', async () => {
      const payload = ticketPayload();
      const id = await createInTransaction(TICKET, payload);
      for (const [PK, SK] of ticketRows(id, payload.code, payload.email)) {
        expect(await expiresAtOf(PK, SK), PK).toBeUndefined();
      }
    });

    it('stores no expiry for a type without ttl', async () => {
      const ref = `ref-${ulid()}`;
      const id = await createInTransaction(NOTE, { title: 'Plain', ref });
      for (const [PK, SK] of [
        [`note#${id}`, '#METADATA#'],
        ['LIST#note', `note#${id}`],
        [`UNIQUE#ref#${ref}`, 'note'],
      ]) {
        expect(await expiresAtOf(PK, SK), PK).toBeUndefined();
      }
    });
  });

  describe('updateEntity', () => {
    it('moves the expiry when the change alters what the processor reads, as a plain update does', async () => {
      const plainId = await createPlain(ticketPayload({ endsAt: ENDS_AT }));
      const id = await createPlain(ticketPayload({ endsAt: ENDS_AT }));
      expect(await mainExpiresAt(id)).toBe(ENDS_AT_SECONDS);

      // Sends graceSeconds alone: the processor needs the stored endsAt.
      await container.entityRepository.updateEntity(TICKET, plainId, {
        data: { graceSeconds: 3600 },
      });
      await container.transactionService.executeTransaction([
        {
          operation: 'updateEntity',
          entityType: TICKET,
          entityId: id,
          payload: { graceSeconds: 3600 },
        },
      ] as never);

      expect(await mainExpiresAt(plainId)).toBe(ENDS_AT_SECONDS + 3600);
      expect(await mainExpiresAt(id)).toBe(ENDS_AT_SECONDS + 3600);
    });

    it('sets an expiry on an entity that had none', async () => {
      const id = await createPlain(ticketPayload());
      expect(await mainExpiresAt(id)).toBeUndefined();

      await container.transactionService.executeTransaction([
        {
          operation: 'updateEntity',
          entityType: TICKET,
          entityId: id,
          payload: { endsAt: ENDS_AT },
        },
      ] as never);

      expect(await mainExpiresAt(id)).toBe(ENDS_AT_SECONDS);
    });

    it('leaves the expiry as it is when the processor returns undefined, as a plain update does', async () => {
      const plainId = await createPlain(ticketPayload({ endsAt: ENDS_AT }));
      const id = await createPlain(ticketPayload({ endsAt: ENDS_AT }));

      await container.entityRepository.updateEntity(TICKET, plainId, {
        data: { status: 'open' },
      });
      await container.transactionService.executeTransaction([
        {
          operation: 'updateEntity',
          entityType: TICKET,
          entityId: id,
          payload: { status: 'open' },
        },
      ] as never);

      expect(await mainExpiresAt(plainId)).toBe(ENDS_AT_SECONDS);
      expect(await mainExpiresAt(id)).toBe(ENDS_AT_SECONDS);
    });

    it('reads the entity once, strongly consistently, for both its condition and its expiry', async () => {
      const id = await createPlain(ticketPayload({ endsAt: ENDS_AT }));
      const getEntity = vi.spyOn(container.entityRepository, 'getEntity');
      // The result's read comes after the commit: count those before it.
      let readsBeforeCommit: unknown[][] = [];
      const write = dynamodbClient.transactWriteItems.bind(dynamodbClient);
      vi.spyOn(dynamodbClient, 'transactWriteItems').mockImplementation(((
        input: Parameters<typeof write>[0],
      ) => {
        readsBeforeCommit = [...getEntity.mock.calls];
        return write(input);
      }) as never);

      await container.transactionService.executeTransaction([
        {
          operation: 'updateEntity',
          entityType: TICKET,
          entityId: id,
          payload: { graceSeconds: 120 },
          condition: 'notClosed',
        },
      ] as never);

      expect(readsBeforeCommit).toEqual([
        [TICKET, id, { consistentRead: true }],
      ]);
      expect(await mainExpiresAt(id)).toBe(ENDS_AT_SECONDS + 120);
    });

    it('leaves the expiry as it is when its read misses the entity', async () => {
      const id = await createPlain(
        ticketPayload({ endsAt: ENDS_AT, graceSeconds: 3600 }),
      );
      // As a stale read just after the create would: computed from the
      // change alone, the expiry would lose graceSeconds.
      vi.spyOn(container.entityRepository, 'getEntity').mockRejectedValueOnce(
        new StandardError(
          StandardErrorCode.ENTITY_IS_UNDEFINED,
          'Entity item empty',
        ),
      );

      await container.transactionService.executeTransaction([
        {
          operation: 'updateEntity',
          entityType: TICKET,
          entityId: id,
          payload: { endsAt: LATER_ENDS_AT },
        },
      ] as never);

      const stored = await row(`ticket#${id}`, '#METADATA#');
      expect(stored.data?.M?.endsAt?.S).toBe(LATER_ENDS_AT);
      expect(await mainExpiresAt(id)).toBe(ENDS_AT_SECONDS + 3600);
    });

    it('refuses an entity that isn’t there with TRANSACTION_FAILED, without calling the processor', async () => {
      const processor = vi.spyOn(ticketTtl, 'processor');

      const error = await container.transactionService
        .executeTransaction([
          {
            operation: 'updateEntity',
            entityType: TICKET,
            entityId: `missing-${ulid()}`,
            payload: { graceSeconds: 60 },
          },
        ] as never)
        .catch((err: unknown) => err);

      expect(error).toMatchObject({
        code: StandardErrorCode.TRANSACTION_FAILED,
      });
      expect(processor).not.toHaveBeenCalled();
    });

    it('leaves a type without ttl with no expiry', async () => {
      const id = await createInTransaction(NOTE, {
        title: 'Plain',
        ref: `ref-${ulid()}`,
      });

      await container.transactionService.executeTransaction([
        {
          operation: 'updateEntity',
          entityType: NOTE,
          entityId: id,
          payload: { title: 'Changed' },
        },
      ] as never);

      expect(await expiresAtOf(`note#${id}`, '#METADATA#')).toBeUndefined();
    });
  });

  describe('adjustEntity', () => {
    it('leaves the expiry as it is, as a plain adjust does', async () => {
      const plainId = await createPlain(ticketPayload({ endsAt: ENDS_AT }));
      const id = await createPlain(ticketPayload({ endsAt: ENDS_AT }));

      // graceSeconds is read by the processor, but an adjust doesn't run it.
      await container.entityRepository.adjustEntity(TICKET, plainId, {
        graceSeconds: 60,
      });
      await container.transactionService.executeTransaction([
        {
          operation: 'adjustEntity',
          entityType: TICKET,
          entityId: id,
          adjustments: { graceSeconds: 60 },
        },
      ] as never);

      expect(await mainExpiresAt(plainId)).toBe(ENDS_AT_SECONDS);
      expect(await mainExpiresAt(id)).toBe(ENDS_AT_SECONDS);
    });
  });
});
