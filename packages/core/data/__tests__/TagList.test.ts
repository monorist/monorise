import type { Entity as EntityType } from '@monorise/base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDynamoDbClient,
  createTestTable,
  deleteTestTable,
  getTableName,
} from '../../helpers/test/test-utils';
import { Entity } from '../Entity';
import { TagRepository } from '../Tag';

// A tag processor may return entries without a group, such as
// [{ sortValue }]. Such a tag is listed whole when no group, query or range
// is given.
const TABLE_NAME = getTableName();
const dynamodbClient = createDynamoDbClient();
const tagRepository = new TagRepository(TABLE_NAME, dynamodbClient);
const entityType = 'item' as unknown as EntityType;

describe('TagRepository.listTags', () => {
  beforeAll(async () => {
    await createTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  afterAll(async () => {
    await deleteTestTable(TABLE_NAME, dynamodbClient);
  }, 60000);

  it('lists a tag with no group when no group, query or range is given', async () => {
    for (const [id, sortValue] of [
      ['i1', '2026-12-01'],
      ['i2', '2026-12-02'],
    ]) {
      await tagRepository.createTag({
        tagName: 'recent',
        sortValue,
        entity: new Entity(entityType, id, { name: id }),
      });
    }

    const { items } = await tagRepository.listTags({
      entityType,
      tagName: 'recent',
    });

    expect(items.map((item) => item.entityId).sort()).toEqual(['i1', 'i2']);
  });
});
