import {
  BatchStatementErrorCodeEnum,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Entity as EntityType } from '../../../base';
import { defineEntity } from '../../../base';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { Entity, EntityRepository } from '../Entity';

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const MEMBER = 'member' as unknown as EntityType;

const baseSchema = z
  .object({ name: z.string(), handle: z.string(), code: z.string() })
  .partial();

// The same table, seen by the API before and after `handle` and `code` were
// made unique.
const beforeUnique = new EntityRepository(
  {
    member: defineEntity('member', {
      displayName: 'Member',
      fields: {
        name: z.string().optional(),
        handle: z.string().optional(),
        code: z.string().optional(),
      },
    }),
  } as never,
  TABLE_NAME,
  dynamodbClient,
  [],
);
const repo = new EntityRepository(
  {
    member: defineEntity('member', {
      displayName: 'Member',
      fields: {
        name: z.string().optional(),
        handle: z.string().optional(),
        code: z.string().optional(),
      },
      unique: ['handle', 'code'],
    }),
  } as never,
  TABLE_NAME,
  dynamodbClient,
  [],
);

const value = (prefix: string) => `${prefix}-${ulid()}`;

async function holderOf(field: string, fieldValue: string) {
  const entity = await repo.getEntityByUniqueField(MEMBER, field, fieldValue);
  return entity.entityId;
}

type Item = {
  Put?: { Item: Record<string, { S?: string }> };
  Update?: { Key: Record<string, { S?: string }> };
  Delete?: { Key: Record<string, { S?: string }> };
};

// The transactions `run` sends, as the items of each.
async function transactionsOf(run: () => Promise<unknown>) {
  const spy = vi.spyOn(dynamodbClient, 'transactWriteItems');
  try {
    await run();
    return spy.mock.calls.map(
      ([input]) => (input.TransactItems ?? []) as unknown as Item[],
    );
  } finally {
    spy.mockRestore();
  }
}

// The PKs of the UNIQUE# rows `items` delete.
const releasedKeys = (items: Item[]) =>
  items.flatMap((item) => (item.Delete ? [item.Delete.Key.PK.S] : []));

// Every row `items` write, as `PK SK`.
const writtenKeys = (items: Item[]) =>
  items.map((item) => {
    const key = item.Put?.Item ?? item.Update?.Key ?? item.Delete?.Key ?? {};
    return `${key.PK?.S} ${key.SK?.S}`;
  });

describe('unique fields', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  describe('createEntity', () => {
    it('names the field that clashed when another unique field is missing from the payload', async () => {
      const code = value('code');
      await repo.createEntity(MEMBER, { handle: value('handle'), code });

      await expect(repo.createEntity(MEMBER, { code })).rejects.toThrow(
        `code '${code}' already exists`,
      );
    });
  });

  describe('updateEntity', () => {
    // A field given as undefined isn't written, so the entity returned
    // still has it, as stored.
    it('returns a field given as undefined unchanged', async () => {
      const member = await repo.createEntity(MEMBER, {
        name: 'Ada',
        handle: value('handle'),
      });

      const updated = await repo.updateEntity(
        MEMBER,
        member.entityId as string,
        {
          data: { handle: value('handle'), name: undefined },
        },
      );

      expect(updated.data.name).toBe('Ada');
    });

    it('releases the old value when the entity owned it', async () => {
      const [oldHandle, newHandle] = [value('handle'), value('handle')];
      const member = await repo.createEntity(MEMBER, { handle: oldHandle });

      await repo.updateEntity(MEMBER, member.entityId as string, {
        data: { handle: newHandle },
      });

      expect(await holderOf('handle', newHandle)).toBe(member.entityId);
      await expect(
        repo.getUniqueFieldValueAvailability(MEMBER, 'handle', oldHandle),
      ).resolves.toBeUndefined();
    });

    it('claims a value set for the first time without releasing any old one', async () => {
      const member = await repo.createEntity(MEMBER, { name: 'Draft' });
      const handle = value('handle');

      const [items, ...more] = await transactionsOf(() =>
        repo.updateEntity(MEMBER, member.entityId as string, {
          data: { handle },
        }),
      );

      expect(more).toEqual([]);
      expect(releasedKeys(items)).toEqual([]);
      expect(await holderOf('handle', handle)).toBe(member.entityId);
    });

    it('claims a value over a stored null without releasing any old one', async () => {
      // Stored before `handle` was unique; a unique field refuses null.
      const member = await beforeUnique.createEntity(MEMBER, {
        handle: null,
      } as never);
      const handle = value('handle');

      const [items, ...more] = await transactionsOf(() =>
        repo.updateEntity(MEMBER, member.entityId as string, {
          data: { handle },
        }),
      );

      expect(more).toEqual([]);
      expect(releasedKeys(items)).toEqual([]);
      expect(await holderOf('handle', handle)).toBe(member.entityId);
    });

    // LocalStack doesn't raise TransactionConflict, so this checks that the
    // two transactions write no row in common, which is what would make
    // DynamoDB cancel one of them.
    it('sets a value for the first time on two entities at once, sharing no row', async () => {
      const [first, second] = await Promise.all([
        repo.createEntity(MEMBER, { name: 'First' }),
        repo.createEntity(MEMBER, { name: 'Second' }),
      ]);
      const [firstHandle, secondHandle] = [value('handle'), value('handle')];

      const transactions = await transactionsOf(() =>
        Promise.all([
          repo.updateEntity(MEMBER, first.entityId as string, {
            data: { handle: firstHandle },
          }),
          repo.updateEntity(MEMBER, second.entityId as string, {
            data: { handle: secondHandle },
          }),
        ]),
      );

      expect(transactions).toHaveLength(2);
      const [a, b] = transactions.map(writtenKeys);
      expect(a.filter((key) => b.includes(key))).toEqual([]);
      expect(await holderOf('handle', firstHandle)).toBe(first.entityId);
      expect(await holderOf('handle', secondHandle)).toBe(second.entityId);
    });

    it('releases only the value it held when it also sets another for the first time', async () => {
      const [oldHandle, newHandle, code] = [
        value('handle'),
        value('handle'),
        value('code'),
      ];
      const member = await repo.createEntity(MEMBER, { handle: oldHandle });

      const [items] = await transactionsOf(() =>
        repo.updateEntity(MEMBER, member.entityId as string, {
          data: { handle: newHandle, code },
        }),
      );

      expect(releasedKeys(items)).toEqual([`UNIQUE#handle#${oldHandle}`]);
      expect(await holderOf('handle', newHandle)).toBe(member.entityId);
      expect(await holderOf('code', code)).toBe(member.entityId);
      await expect(
        repo.getUniqueFieldValueAvailability(MEMBER, 'handle', oldHandle),
      ).resolves.toBeUndefined();
    });

    // A unique field can't be cleared: null isn't a value it takes.
    it('refuses null for a unique field, keeping the stored value claimed', async () => {
      const handle = value('handle');
      const member = await repo.createEntity(MEMBER, { handle });

      const transactions = await transactionsOf(() =>
        expect(
          repo.updateEntity(MEMBER, member.entityId as string, {
            data: { handle: null } as never,
          }),
        ).rejects.toMatchObject({ code: 'INVALID_UNIQUE_VALUE_TYPE' }),
      );

      expect(transactions).toEqual([]);
      const fetched = await repo.getEntity(MEMBER, member.entityId as string);
      expect(fetched.data.handle).toBe(handle);
      expect(await holderOf('handle', handle)).toBe(member.entityId);
    });

    it("keeps another entity's claim on the old value when the updated entity never owned it", async () => {
      const [handle, newHandle] = [value('handle'), value('handle')];
      // Had the value before `handle` was unique, so it has no UNIQUE# row.
      const early = await beforeUnique.createEntity(MEMBER, { handle });
      // Claimed the same value after `handle` was made unique.
      const claimant = await repo.createEntity(MEMBER, { handle });

      const updated = await repo.updateEntity(
        MEMBER,
        early.entityId as string,
        { data: { handle: newHandle } },
      );

      expect(updated.data.handle).toBe(newHandle);
      expect(await holderOf('handle', handle)).toBe(claimant.entityId);
      expect(await holderOf('handle', newHandle)).toBe(early.entityId);
    });

    it('reports a clash on the new value, leaving the entity unchanged', async () => {
      const [taken, own] = [value('handle'), value('handle')];
      await repo.createEntity(MEMBER, { handle: taken });
      const member = await repo.createEntity(MEMBER, { handle: own });

      await expect(
        repo.updateEntity(MEMBER, member.entityId as string, {
          data: { handle: taken },
        }),
      ).rejects.toThrow(`handle '${taken}' already exists`);

      const fetched = await repo.getEntity(MEMBER, member.entityId as string);
      expect(fetched.data.handle).toBe(own);
      expect(await holderOf('handle', own)).toBe(member.entityId);
    });

    it('reports a clash on the new value when the old value is also owned by another entity', async () => {
      const [shared, taken] = [value('handle'), value('handle')];
      const early = await beforeUnique.createEntity(MEMBER, { handle: shared });
      await repo.createEntity(MEMBER, { handle: shared });
      await repo.createEntity(MEMBER, { handle: taken });

      await expect(
        repo.updateEntity(MEMBER, early.entityId as string, {
          data: { handle: taken },
        }),
      ).rejects.toThrow(`handle '${taken}' already exists`);
    });
  });

  describe('upsertEntity', () => {
    it('moves the unique value of an existing entity', async () => {
      const [oldHandle, newHandle] = [value('handle'), value('handle')];
      const member = await repo.createEntity(MEMBER, {
        name: 'Member',
        handle: oldHandle,
      });

      const upserted = await repo.upsertEntity(
        MEMBER,
        member.entityId as string,
        { handle: newHandle },
      );

      expect(upserted.data).toEqual({ name: 'Member', handle: newHandle });
      expect(await holderOf('handle', newHandle)).toBe(member.entityId);
      await expect(
        repo.getUniqueFieldValueAvailability(MEMBER, 'handle', oldHandle),
      ).resolves.toBeUndefined();
    });

    it('rejects a value another entity holds, leaving the entity unchanged', async () => {
      const [taken, own] = [value('handle'), value('handle')];
      await repo.createEntity(MEMBER, { handle: taken });
      const member = await repo.createEntity(MEMBER, { handle: own });

      await expect(
        repo.upsertEntity(MEMBER, member.entityId as string, {
          handle: taken,
        }),
      ).rejects.toThrow(`handle '${taken}' already exists`);

      const fetched = await repo.getEntity(MEMBER, member.entityId as string);
      expect(fetched.data.handle).toBe(own);
    });

    it('updates an entity created just before, sending its unique value unchanged', async () => {
      const handle = value('handle');
      const member = await repo.createEntity(MEMBER, {
        name: 'Before',
        handle,
      });

      const upserted = await repo.upsertEntity(
        MEMBER,
        member.entityId as string,
        { name: 'After', handle },
      );

      expect(upserted.data).toEqual({ name: 'After', handle });
      expect(await holderOf('handle', handle)).toBe(member.entityId);
    });

    it('claims a value set for the first time on an existing entity without releasing any old one', async () => {
      const member = await repo.createEntity(MEMBER, { name: 'Draft' });
      const handle = value('handle');

      const [items, ...more] = await transactionsOf(() =>
        repo.upsertEntity(MEMBER, member.entityId as string, { handle }),
      );

      expect(more).toEqual([]);
      expect(releasedKeys(items)).toEqual([]);
      expect(await holderOf('handle', handle)).toBe(member.entityId);
    });

    it('creates the entity, claiming its unique values, when it does not exist', async () => {
      const entityId = ulid();
      const handle = value('handle');

      const upserted = await repo.upsertEntity(MEMBER, entityId, { handle });

      expect(upserted.entityId).toBe(entityId);
      expect(await holderOf('handle', handle)).toBe(entityId);
    });
  });
});

// LocalStack's DynamoDB reads are always strongly consistent, so these use a
// stubbed client to check what updateEntity asks DynamoDB for.
describe('unique fields: requests sent to DynamoDB', () => {
  const uniqueConfig = {
    member: defineEntity('member', {
      displayName: 'Member',
      fields: {
        name: z.string().optional(),
        handle: z.string().optional(),
        code: z.string().optional(),
      },
      unique: ['handle', 'code'],
    }),
  } as never;

  function stubClient(data: Record<string, string>) {
    const item = new Entity(
      MEMBER,
      'm-1',
      data,
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-01T00:00:00.000Z'),
    ).toItem();
    return {
      getItem: vi.fn().mockResolvedValue({ Item: item }),
      updateItem: vi.fn().mockResolvedValue({ Attributes: item }),
      transactWriteItems: vi.fn().mockResolvedValue({}),
    };
  }

  const canceled = (...codes: string[]) =>
    new TransactionCanceledException({
      message: 'Transaction cancelled',
      $metadata: {},
      CancellationReasons: codes.map((Code) => ({ Code })),
    });
  const OK = 'None';
  const FAILED = BatchStatementErrorCodeEnum.ConditionalCheckFailed;

  it('reads the entity strongly consistently when a unique field is sent', async () => {
    const client = stubClient({ handle: 'h1' });
    const stubbed = new EntityRepository(
      uniqueConfig,
      TABLE_NAME,
      client as never,
      [],
    );

    await stubbed.upsertEntity(MEMBER, 'm-1', { handle: 'h1' });

    expect(client.getItem).toHaveBeenCalledWith(
      expect.objectContaining({ ConsistentRead: true }),
    );
  });

  it('keeps dropping releases another entity owns until the update commits', async () => {
    const client = stubClient({ handle: 'h1', code: 'c1' });
    // Items: Update, Put handle, Put code, then a Delete per release.
    client.transactWriteItems
      // `handle`'s old value is owned by another entity.
      .mockRejectedValueOnce(canceled(OK, OK, OK, FAILED, OK))
      // `code`'s old value was claimed in between.
      .mockRejectedValueOnce(canceled(OK, OK, OK, FAILED))
      .mockResolvedValueOnce({});
    const stubbed = new EntityRepository(
      uniqueConfig,
      TABLE_NAME,
      client as never,
      [],
    );

    const updated = await stubbed.updateEntity(MEMBER, 'm-1', {
      data: { handle: 'h2', code: 'c2' },
    });

    expect(updated.data).toEqual({ handle: 'h2', code: 'c2' });
    const deletes = client.transactWriteItems.mock.calls.map(
      ([{ TransactItems }]) =>
        TransactItems.filter((item: { Delete?: unknown }) => item.Delete)
          .length,
    );
    expect(deletes).toEqual([2, 1, 0]);
  });

  // A field the entity had no value for has no Delete, so the reasons after
  // the Puts are for the fields that do have one.
  it('drops the release another entity owns when another field had no value', async () => {
    const client = stubClient({ code: 'c1' });
    // Items: Update, Put handle, Put code, then Delete code.
    client.transactWriteItems
      .mockRejectedValueOnce(canceled(OK, OK, OK, FAILED))
      .mockResolvedValueOnce({});
    const stubbed = new EntityRepository(
      uniqueConfig,
      TABLE_NAME,
      client as never,
      [],
    );

    const updated = await stubbed.updateEntity(MEMBER, 'm-1', {
      data: { handle: 'h2', code: 'c2' },
    });

    expect(updated.data).toEqual({ handle: 'h2', code: 'c2' });
    const released = client.transactWriteItems.mock.calls.map(
      ([{ TransactItems }]) => releasedKeys(TransactItems as Item[]),
    );
    expect(released).toEqual([['UNIQUE#code#c1'], []]);
  });

  it('builds no release for an old value that is missing or null', () => {
    const stubbed = new EntityRepository(
      uniqueConfig,
      TABLE_NAME,
      stubClient({}) as never,
      [],
    );
    const entity = new Entity(MEMBER, 'm-1', { handle: 'h2', code: 'c2' });

    const items = stubbed.updateEntityTransactItems(
      entity,
      { TableName: TABLE_NAME, Key: entity.keys() },
      { handle: undefined, code: null } as never,
      new Entity(MEMBER, 'm-1', {}),
    );

    expect(releasedKeys(items as Item[])).toEqual([]);
    expect(
      (items as Item[]).flatMap((item) =>
        item.Put ? [item.Put.Item.PK.S] : [],
      ),
    ).toEqual(['UNIQUE#handle#h2', 'UNIQUE#code#c2']);
  });
});
