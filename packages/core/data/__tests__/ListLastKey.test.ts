import type { Entity as EntityType } from '@monorise/base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import type { DbUtils } from '../DbUtils';
import { Entity, EntityRepository } from '../Entity';
import { Mutual, MutualRepository } from '../Mutual';
import { TagRepository, TaggedEntity } from '../Tag';

// A proxy rule approves a list by what it reads (a tag's group, range or
// query; a relationship's byEntityId; an entity listing's type and range) but
// can't decode `lastKey`: it's the DynamoDB key the read continues from. These
// tests pin down that a `lastKey` from somewhere else can't move an approved
// read outside what the rule approved: DynamoDB refuses a start key outside
// the query's key condition.

const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const tagRepository = new TagRepository(TABLE_NAME, dynamodbClient);
const entityType = 'store' as unknown as EntityType;

type Row = [
  tagName: string,
  group: string,
  sortValue: string,
  entityId: string,
];

const ROWS: Row[] = [
  ['by-region', 'a', 'a1', 'p1'],
  ['by-region', 'a', 'a2', 'p2'],
  ['by-region', 'a', 'a3', 'p3'],
  ['by-region', 'b', 'b1', 'q1'],
  ['by-region', 'b', 'b2', 'q2'],
  ['secret', 'a', 'a1', 's1'],
  ['secret', 'a', 'a2', 's2'],
];

const tagOf = ([tagName, group, sortValue, entityId]: Row) =>
  new TaggedEntity({ tagName, group, sortValue, entityType, entityId });

// Encoded as Core encodes a lastKey it returns.
const lastKeyOf = (row: Row) => {
  const tag = tagOf(row);
  return Buffer.from(
    JSON.stringify({ PK: { S: tag.pk }, SK: { S: tag.sk } }),
  ).toString('base64');
};

const ids = async (read: ReturnType<typeof tagRepository.listTags>) =>
  (await read).items.map((item) => item.entityId);

describe('TagRepository.listTags: lastKey stays inside the read', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
    for (const row of ROWS) {
      await dynamodbClient.putItem({
        TableName: TABLE_NAME,
        Item: tagOf(row).toItem(),
      });
    }
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('continues a read from its own lastKey', async () => {
    const first = await tagRepository.listTags({
      entityType,
      tagName: 'by-region',
      group: 'a',
      limit: 1,
    });
    expect(first.items.map((item) => item.entityId)).toEqual(['p3']);
    expect(
      await ids(
        tagRepository.listTags({
          entityType,
          tagName: 'by-region',
          group: 'a',
          options: { lastKey: first.lastKey },
        }),
      ),
    ).toEqual(['p2', 'p1']);
  });

  it("refuses another group's lastKey", async () => {
    await expect(
      tagRepository.listTags({
        entityType,
        tagName: 'by-region',
        group: 'a',
        options: { lastKey: lastKeyOf(['by-region', 'b', 'b2', 'q2']) },
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it("refuses another tag's lastKey", async () => {
    await expect(
      tagRepository.listTags({
        entityType,
        tagName: 'by-region',
        group: 'a',
        options: { lastKey: lastKeyOf(['secret', 'a', 'a2', 's2']) },
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it('refuses a lastKey in the group but outside the range read', async () => {
    await expect(
      tagRepository.listTags({
        entityType,
        tagName: 'by-region',
        group: 'a',
        start: 'a2',
        end: 'a3',
        options: { lastKey: lastKeyOf(['by-region', 'a', 'a1', 'p1']) },
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it('refuses a lastKey in the group but outside the query read', async () => {
    await expect(
      tagRepository.listTags({
        entityType,
        tagName: 'by-region',
        group: 'a',
        query: 'a3',
        options: { lastKey: lastKeyOf(['by-region', 'a', 'a1', 'p1']) },
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it('refuses a lastKey with attributes besides the key', async () => {
    const tag = tagOf(['by-region', 'a', 'a3', 'p3']);
    const lastKey = Buffer.from(
      JSON.stringify({
        PK: { S: tag.pk },
        SK: { S: tag.sk },
        R1PK: { S: 'store#s1' },
      }),
    ).toString('base64');
    await expect(
      tagRepository.listTags({
        entityType,
        tagName: 'by-region',
        group: 'a',
        options: { lastKey },
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });
});

describe('MutualRepository.listEntitiesByEntity: lastKey stays inside the read', () => {
  const MUTUAL_TABLE = getTableName();
  // Listing reads no DbUtils.
  const mutualRepository = new MutualRepository(
    MUTUAL_TABLE,
    dynamodbClient,
    {} as DbUtils,
  );
  const user = 'user' as unknown as EntityType;
  const course = 'course' as unknown as EntityType;
  const team = 'team' as unknown as EntityType;

  const link = (byId: string, type: EntityType, id: string) =>
    new Mutual(user, byId, {}, type, id, {}, {});

  // Encoded as Core encodes a lastKey it returns.
  const lastKeyOf = (mutual: Mutual<EntityType, EntityType>) =>
    Buffer.from(
      JSON.stringify({
        PK: { S: mutual.byFullEntityId },
        SK: { S: mutual.fullEntityId },
      }),
    ).toString('base64');

  beforeAll(async () => {
    await createTestTable(MUTUAL_TABLE, dynamodbClient);
    for (const mutual of [
      link('u1', course, 'c1'),
      link('u1', course, 'c2'),
      link('u1', team, 't1'),
      link('u2', course, 'c3'),
    ]) {
      await dynamodbClient.putItem({
        TableName: MUTUAL_TABLE,
        Item: {
          ...mutual.toItem(),
          PK: { S: mutual.byFullEntityId },
          SK: { S: mutual.fullEntityId },
        },
      });
    }
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(MUTUAL_TABLE, dynamodbClient);
  }, 60000);

  it('continues a read from its own lastKey', async () => {
    const first = await mutualRepository.listEntitiesByEntity(
      user,
      'u1',
      course,
      {
        limit: 1,
      },
    );
    expect(first.items).toHaveLength(1);
    const rest = await mutualRepository.listEntitiesByEntity(
      user,
      'u1',
      course,
      {
        lastKey: first.lastKey,
      },
    );
    expect(
      [...first.items, ...rest.items].map((item) => item.entityId).sort(),
    ).toEqual(['c1', 'c2']);
  });

  it("refuses another byEntityId's lastKey", async () => {
    await expect(
      mutualRepository.listEntitiesByEntity(user, 'u1', course, {
        lastKey: lastKeyOf(link('u2', course, 'c3')),
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it("refuses the same byEntityId's lastKey for another entity type", async () => {
    await expect(
      mutualRepository.listEntitiesByEntity(user, 'u1', course, {
        lastKey: lastKeyOf(link('u1', team, 't1')),
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });
});

describe('EntityRepository.listEntities: lastKey stays inside the read', () => {
  const ENTITY_TABLE = getTableName();
  // Listing reads no entity config.
  const entityRepository = new EntityRepository(
    {} as ConstructorParameters<typeof EntityRepository>[0],
    ENTITY_TABLE,
    dynamodbClient,
    [],
  );
  const order = 'order' as unknown as EntityType;
  const invoice = 'invoice' as unknown as EntityType;

  // The item `GET /entity/:type` reads, as createEntity writes it.
  const listItem = (type: EntityType, id: string) => {
    const entity = new Entity(type, id);
    return {
      ...entity.toItem(),
      PK: { S: entity.listActionKey },
      SK: { S: entity.pk },
    };
  };

  // Encoded as Core encodes a lastKey it returns.
  const lastKeyOf = (type: EntityType, id: string) => {
    const { PK, SK } = listItem(type, id);
    return Buffer.from(JSON.stringify({ PK, SK })).toString('base64');
  };

  beforeAll(async () => {
    await createTestTable(ENTITY_TABLE, dynamodbClient);
    for (const [type, id] of [
      [order, 'o1'],
      [order, 'o2'],
      [order, 'o3'],
      [invoice, 'i1'],
    ] as const) {
      await dynamodbClient.putItem({
        TableName: ENTITY_TABLE,
        Item: listItem(type, id),
      });
    }
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(ENTITY_TABLE, dynamodbClient);
  }, 60000);

  it('continues a read from its own lastKey', async () => {
    const first = await entityRepository.listEntities({
      entityType: order,
      limit: 1,
    });
    expect(first.items.map((item) => item.entityId)).toEqual(['o3']);
    const rest = await entityRepository.listEntities({
      entityType: order,
      options: { lastKey: first.lastKey },
    });
    expect(rest.items.map((item) => item.entityId)).toEqual(['o2', 'o1']);
  });

  it("refuses another entity type's lastKey", async () => {
    await expect(
      entityRepository.listEntities({
        entityType: order,
        options: { lastKey: lastKeyOf(invoice, 'i1') },
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });

  it('refuses a lastKey outside the range read', async () => {
    await expect(
      entityRepository.listEntities({
        entityType: order,
        between: { start: 'o2', end: 'o3' },
        options: { lastKey: lastKeyOf(order, 'o1') },
      }),
    ).rejects.toMatchObject({ name: 'ValidationException' });
  });
});
