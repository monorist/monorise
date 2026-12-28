import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createEntityConfig } from '../../../base';
import type { Entity as EntityType } from '../../../base';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { handler as replicationHandler } from '../../processors/replication-processor';
import { DependencyContainer } from '../../services/DependencyContainer';

// An entity with a `ttl` processor stores `expiresAt` on its main item and on
// its own copies: its list, unique-value, email and search rows. DynamoDB
// deletes each row by its own `expiresAt`, so when an update moves the
// entity's expiry, its copies have to follow, or they're deleted while the
// entity still exists.

const DAY = 24 * 60 * 60;
const EXPIRING = 'pass' as unknown as EntityType;
const LASTING = 'card' as unknown as EntityType;

const baseSchema = z
  .object({
    name: z.string(),
    handle: z.string(),
    email: z.string(),
    expiresOn: z.number(),
  })
  .partial();
const shared = {
  baseSchema,
  uniqueFields: ['handle'],
  search: { fields: [{ field: 'name' }] },
};
const entityConfig = {
  [EXPIRING]: createEntityConfig({
    name: EXPIRING,
    displayName: 'Expiring',
    ...shared,
    ttl: {
      // An expiry the data names, or a day after each write.
      processor: (entity) =>
        typeof entity.data.expiresOn === 'number'
          ? entity.data.expiresOn
          : Math.floor(Date.parse(entity.updatedAt) / 1000) + DAY,
    },
  }),
  [LASTING]: createEntityConfig({
    name: LASTING,
    displayName: 'Lasting',
    ...shared,
  }),
};

const TABLE_NAME = getTableName();
const client = createDynamoDbClient();
const container = new DependencyContainer({
  EntityConfig: entityConfig as never,
  AllowedEntityTypes: [EXPIRING, LASTING],
  EmailAuthEnabledEntities: [EXPIRING, LASTING],
  tableName: TABLE_NAME,
});
// biome-ignore lint/suspicious/noExplicitAny: test injection
(container as any)._instanceCache.set('DynamoDB', client);
const repo = container.entityRepository;

type Row = Record<string, AttributeValue>;
const pkOf = (type: EntityType, id: string) => `${type}#${id}`;
const mainKey = (type: EntityType, id: string) => ({
  PK: { S: pkOf(type, id) },
  SK: { S: '#METADATA#' },
});
const get = async (Key: Row) =>
  (await client.getItem({ TableName: TABLE_NAME, Key, ConsistentRead: true }))
    .Item;

const searchRows = async (type: EntityType, id: string) =>
  (
    (
      await client.query({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': { S: `SEARCH#${type}` } },
        ConsistentRead: true,
      })
    ).Items ?? []
  ).filter((row) => row.R1PK?.S === pkOf(type, id));

/** The entity's own copies, by name, as they are now. */
const copies = async (type: EntityType, id: string, handle: string) => {
  const rows: Record<string, Row | undefined> = {
    list: await get({ PK: { S: `LIST#${type}` }, SK: { S: pkOf(type, id) } }),
    unique: await get({
      PK: { S: `UNIQUE#handle#${handle}` },
      SK: { S: type as unknown as string },
    }),
    email: await get({
      PK: { S: `EMAIL#${handle}@example.com` },
      SK: { S: pkOf(type, id) },
    }),
  };
  for (const row of await searchRows(type, id)) {
    rows[`search:${row.SK.S?.split('#')[0]}`] = row;
  }
  return rows;
};
/** The `expiresAt` of each of the entity's copies. */
const copyExpiries = async (type: EntityType, id: string, handle: string) =>
  Object.fromEntries(
    Object.entries(await copies(type, id, handle)).map(([name, row]) => {
      expect(row, name).toBeDefined();
      return [name, row?.expiresAt?.N];
    }),
  );
const everyCopy = (expiry: string | undefined, ...words: string[]) => ({
  list: expiry,
  unique: expiry,
  email: expiry,
  ...Object.fromEntries(words.map((word) => [`search:${word}`, expiry])),
});

const create = async (
  type: EntityType,
  handle: string,
  data: Record<string, unknown> = {},
) =>
  (
    await repo.createEntity(type, {
      name: 'Ann Lee',
      handle,
      email: `${handle}@example.com`,
      ...data,
    } as never)
  ).entityId as string;

const replicate = async (
  type: EntityType,
  id: string,
  OldImage: Row | undefined,
  NewImage: Row | undefined,
) => {
  const result = await replicationHandler(container)({
    Records: [
      {
        eventName: OldImage ? 'MODIFY' : 'INSERT',
        dynamodb: {
          Keys: mainKey(type, id),
          OldImage,
          NewImage,
          SequenceNumber: '1',
        },
      },
    ],
  } as never);
  expect(result.batchItemFailures).toEqual([]);
};
/** Updates the entity, and returns the record of the change, unreplicated. */
const update = async (
  type: EntityType,
  id: string,
  data: Record<string, unknown>,
  updatedAt?: string,
) => {
  const OldImage = await get(mainKey(type, id));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await repo.updateEntity(type, id, { data: data as never, updatedAt });
  return { OldImage, NewImage: await get(mainKey(type, id)) };
};
/** Updates the entity, then runs the replicator on the change. */
const change = async (
  type: EntityType,
  id: string,
  data: Record<string, unknown>,
  updatedAt?: string,
) => {
  const { OldImage, NewImage } = await update(type, id, data, updatedAt);
  await replicate(type, id, OldImage, NewImage);
  return NewImage as Row;
};

const later = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

describe("an entity's copies follow its expiry", () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, client);
  }, 60000);
  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, client);
  });

  it('starts every copy with the entity’s expiry', async () => {
    const expiresOn = later(DAY);
    const id = await create(EXPIRING, 'ava', { expiresOn });
    // Search rows are written from the stream, by the replicator.
    await replicate(EXPIRING, id, undefined, await get(mainKey(EXPIRING, id)));

    expect(await copyExpiries(EXPIRING, id, 'ava')).toEqual(
      everyCopy(String(expiresOn), 'ann', 'lee'),
    );
  });

  it('moves the expiry on every copy when an update moves it later', async () => {
    const id = await create(EXPIRING, 'ben', { expiresOn: later(DAY) });
    await replicate(EXPIRING, id, undefined, await get(mainKey(EXPIRING, id)));

    const expiresOn = later(7 * DAY);
    const entity = await change(EXPIRING, id, { expiresOn });

    expect(entity.expiresAt).toEqual({ N: String(expiresOn) });
    expect(await copyExpiries(EXPIRING, id, 'ben')).toEqual(
      everyCopy(String(expiresOn), 'ann', 'lee'),
    );
  });

  it('gives a new search word’s row and the kept words’ rows the same new expiry', async () => {
    const id = await create(EXPIRING, 'cal', { expiresOn: later(DAY) });
    await replicate(EXPIRING, id, undefined, await get(mainKey(EXPIRING, id)));

    const expiresOn = later(7 * DAY);
    await change(EXPIRING, id, { name: 'Ann Lee Moss', expiresOn });

    expect(await copyExpiries(EXPIRING, id, 'cal')).toEqual(
      everyCopy(String(expiresOn), 'ann', 'lee', 'moss'),
    );
  });

  it('moves the expiry on a unique row the update moved to a new value', async () => {
    const id = await create(EXPIRING, 'dee', { expiresOn: later(DAY) });
    const expiresOn = later(7 * DAY);
    await change(EXPIRING, id, { handle: 'dee2' });
    const entity = await change(EXPIRING, id, { expiresOn });

    expect(entity.expiresAt).toEqual({ N: String(expiresOn) });
    const unique = await get({
      PK: { S: 'UNIQUE#handle#dee2' },
      SK: { S: EXPIRING as unknown as string },
    });
    expect(unique?.expiresAt).toEqual({ N: String(expiresOn) });
  });

  // Same data, a later write: a session kept alive by activity.
  it('moves the expiry on the copies when only the expiry changed', async () => {
    const id = await create(EXPIRING, 'eli');
    await replicate(EXPIRING, id, undefined, await get(mainKey(EXPIRING, id)));
    const before = (await get(mainKey(EXPIRING, id)))?.expiresAt?.N;

    const touchedAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const entity = await change(EXPIRING, id, { name: 'Ann Lee' }, touchedAt);

    const expiry = entity.expiresAt?.N;
    expect(Number(expiry)).toBeGreaterThan(Number(before));
    expect(await copyExpiries(EXPIRING, id, 'eli')).toEqual(
      everyCopy(expiry, 'ann', 'lee'),
    );
  });

  it('removes the expiry from the copies when the entity no longer has one', async () => {
    const id = await create(EXPIRING, 'fay', { expiresOn: later(DAY) });
    await replicate(EXPIRING, id, undefined, await get(mainKey(EXPIRING, id)));

    // The ttl processor can't clear an expiry, but a write can remove it.
    const OldImage = await get(mainKey(EXPIRING, id));
    await client.updateItem({
      TableName: TABLE_NAME,
      Key: mainKey(EXPIRING, id),
      UpdateExpression: 'SET #updatedAt = :updatedAt REMOVE #expiresAt',
      ExpressionAttributeNames: {
        '#updatedAt': 'updatedAt',
        '#expiresAt': 'expiresAt',
      },
      ExpressionAttributeValues: {
        ':updatedAt': { S: new Date(Date.now() + 1000).toISOString() },
      },
    });
    const NewImage = await get(mainKey(EXPIRING, id));
    expect(NewImage?.expiresAt).toBeUndefined();
    await replicate(EXPIRING, id, OldImage, NewImage);

    expect(await copyExpiries(EXPIRING, id, 'fay')).toEqual(
      everyCopy(undefined, 'ann', 'lee'),
    );
  });

  // Lambda retries a batch from its earliest failure, so an older change can
  // be replicated again after a newer one.
  it('keeps the newer expiry when an older change is replicated after it', async () => {
    const id = await create(EXPIRING, 'gus', { expiresOn: later(DAY) });
    await replicate(EXPIRING, id, undefined, await get(mainKey(EXPIRING, id)));

    const older = await update(EXPIRING, id, { expiresOn: later(2 * DAY) });
    const newer = await update(EXPIRING, id, {
      name: 'Ann Lee',
      expiresOn: later(3 * DAY),
    });
    const expiry = newer.NewImage?.expiresAt?.N;
    await replicate(EXPIRING, id, newer.OldImage, newer.NewImage);
    await replicate(EXPIRING, id, older.OldImage, older.NewImage);

    expect(await copyExpiries(EXPIRING, id, 'gus')).toEqual(
      everyCopy(expiry, 'ann', 'lee'),
    );
    const list = (await copies(EXPIRING, id, 'gus')).list;
    expect(list?.updatedAt).toEqual(newer.NewImage?.updatedAt);
  });

  it('writes no expiry on the copies of a type without ttl', async () => {
    const id = await create(LASTING, 'hal');
    await replicate(LASTING, id, undefined, await get(mainKey(LASTING, id)));
    const entity = await change(LASTING, id, { name: 'Ann Lee Moss' });

    expect(entity.expiresAt).toBeUndefined();
    expect(await copyExpiries(LASTING, id, 'hal')).toEqual(
      everyCopy(undefined, 'ann', 'lee', 'moss'),
    );
  });

  // On a relationship's rows, `expiresAt` marks the relationship deleted.
  it("leaves the expiry of the entity's rows under related entities alone", async () => {
    const id = await create(EXPIRING, 'ida', { expiresOn: later(DAY) });
    const mutuals = container.mutualRepository;
    await mutuals.createMutual(LASTING, 'kept', {}, EXPIRING, id, {});
    await mutuals.createMutual(LASTING, 'gone', {}, EXPIRING, id, {});
    await mutuals.deleteMutual(LASTING, 'gone', EXPIRING, id);
    const rowUnder = (by: string) =>
      get({ PK: { S: pkOf(LASTING, by) }, SK: { S: pkOf(EXPIRING, id) } });
    const deletedMark = (await rowUnder('gone'))?.expiresAt;
    expect(deletedMark).toBeDefined();

    await change(EXPIRING, id, {
      name: 'Ann Lee Moss',
      expiresOn: later(DAY * 7),
    });

    const kept = await rowUnder('kept');
    expect(kept?.data?.M?.name).toEqual({ S: 'Ann Lee Moss' });
    expect(kept?.expiresAt).toBeUndefined();
    expect((await rowUnder('gone'))?.expiresAt).toEqual(deletedMark);
  });

  // The email row is found through the replication index, which can lag
  // behind its create. A change right after one still has to reach it.
  describe('before the index lists the email row', () => {
    const emailRow = (id: string, email: string) =>
      get({ PK: { S: `EMAIL#${email}` }, SK: { S: pkOf(EXPIRING, id) } });
    const withoutIndexedEmailRows = async (run: () => Promise<unknown>) => {
      const query = client.query.bind(client);
      const spy = vi.spyOn(client, 'query').mockImplementation((async (input: {
        IndexName?: string;
      }) => {
        const output = await query(input as never);
        return input.IndexName
          ? {
              ...output,
              Items: output.Items?.filter(
                (item) => !item.PK.S?.startsWith('EMAIL#'),
              ),
            }
          : output;
      }) as never);
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
    };

    it('moves the expiry on the email row', async () => {
      const id = await create(EXPIRING, 'jon', { expiresOn: later(DAY) });
      const expiresOn = later(7 * DAY);
      await withoutIndexedEmailRows(() => change(EXPIRING, id, { expiresOn }));

      expect((await emailRow(id, 'jon@example.com'))?.expiresAt).toEqual({
        N: String(expiresOn),
      });
    });

    // The row keeps the address it was created with.
    it('moves it when the change also moved the email, and adds no row', async () => {
      const id = await create(EXPIRING, 'kim', { expiresOn: later(DAY) });
      const expiresOn = later(7 * DAY);
      await withoutIndexedEmailRows(() =>
        change(EXPIRING, id, { email: 'kim2@example.com', expiresOn }),
      );

      expect((await emailRow(id, 'kim@example.com'))?.expiresAt).toEqual({
        N: String(expiresOn),
      });
      expect(await emailRow(id, 'kim2@example.com')).toBeUndefined();
    });
  });
});
