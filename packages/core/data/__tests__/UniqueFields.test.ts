import {
  BatchStatementErrorCodeEnum,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Entity as EntityType } from '../../../base';
import { createEntityConfig } from '../../../base';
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
    member: createEntityConfig({
      name: 'member',
      displayName: 'Member',
      baseSchema,
    }),
  } as never,
  TABLE_NAME,
  dynamodbClient,
  [],
);
const repo = new EntityRepository(
  {
    member: createEntityConfig({
      name: 'member',
      displayName: 'Member',
      baseSchema,
      uniqueFields: ['handle', 'code'],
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
    member: createEntityConfig({
      name: 'member',
      displayName: 'Member',
      baseSchema,
      uniqueFields: ['handle', 'code'],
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
});
