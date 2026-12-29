import assert from 'node:assert/strict';
import test from 'node:test';
import { defineEntity, defineMutual, mutual } from '@monorise/base';
import * as z from 'zod';
import { entityMetadata } from './metadata';

test('entityMetadata describes searchable fields and builds a required create template', () => {
  const membership = defineMutual({
    name: 'team-membership',
    between: ['user', 'team'],
    data: z.object({
      role: z.enum(['owner', 'member']),
      invitedBy: z.string().optional(),
    }),
  });
  const metadata = entityMetadata(
    defineEntity('user', {
      displayName: 'User',
      fields: {
        displayName: z.string().min(1),
        email: z.string().email(),
        nickname: z.string().optional(),
      },
      mutuals: { teamIds: mutual(membership, { required: true }) },
      tags: { active: () => [{}] },
      search: { fields: ['displayName', 'email'] },
      unique: ['email'],
    }),
  );

  assert.equal(metadata.name, 'user');
  assert.equal(metadata.displayName, 'User');
  assert.equal(metadata.searchable, true);
  assert.deepEqual(metadata.searchFields, ['displayName', 'email']);
  assert.deepEqual(metadata.uniqueFields, ['email']);
  assert.deepEqual(metadata.tags, ['active']);
  assert.deepEqual(metadata.mutuals, [
    {
      entityType: 'team',
      fields: ['teamIds'],
      dataFields: [
        {
          name: 'role',
          type: '"owner" | "member"',
          required: true,
          relationship: false,
          unique: false,
          example: 'owner',
          timestamp: false,
          values: ['owner', 'member'],
        },
        {
          name: 'invitedBy',
          type: 'string',
          required: false,
          relationship: false,
          unique: false,
          example: 'Example invitedBy',
          timestamp: false,
        },
      ],
      createTemplate: { role: 'owner' },
    },
  ]);
  assert.deepEqual(metadata.createTemplate, {
    displayName: 'Alex Morgan',
    email: 'example@example.com',
    teamIds: [],
  });
  assert.deepEqual(
    metadata.fields.find(({ name }) => name === 'nickname'),
    {
      name: 'nickname',
      type: 'string',
      required: false,
      relationship: false,
      unique: false,
      example: 'Example name',
      timestamp: false,
    },
  );
  assert.deepEqual(
    metadata.fields.map(({ name, required, relationship, unique }) => ({
      name,
      required,
      relationship,
      unique,
    })),
    [
      {
        name: 'displayName',
        required: true,
        relationship: false,
        unique: false,
      },
      { name: 'email', required: true, relationship: false, unique: true },
      {
        name: 'nickname',
        required: false,
        relationship: false,
        unique: false,
      },
      { name: 'teamIds', required: true, relationship: true, unique: false },
    ],
  );
});

test('entityMetadata supports indexed search and enum values', () => {
  const metadata = entityMetadata(
    defineEntity('order', {
      displayName: 'Order',
      fields: {
        status: z.enum(['draft', 'paid']),
        publishedAt: z.iso.datetime().optional(),
        dueDate: z.iso.date().optional(),
        format: z.string().optional(),
        organisationName: z.string().optional(),
        firstName: z.string().optional(),
        playerName: z.string().optional(),
        contactPhone: z.string().optional(),
        labels: z.string().array().optional(),
      },
      search: { fields: ['status'] },
    }),
  );

  assert.equal(
    metadata.fields.find(({ name }) => name === 'labels')?.type,
    'string[]',
  );
  assert.equal(metadata.searchable, true);
  assert.deepEqual(metadata.tags, []);
  assert.deepEqual(metadata.mutuals, []);
  assert.deepEqual(metadata.searchFields, ['status']);
  assert.deepEqual(metadata.fields[0].values, ['draft', 'paid']);
  assert.equal(metadata.fields[0].type, '"draft" | "paid"');
  assert.deepEqual(metadata.createTemplate, { status: 'draft' });
  assert.equal(
    metadata.fields.find(({ name }) => name === 'publishedAt')?.timestamp,
    true,
  );
  assert.match(
    String(metadata.fields.find(({ name }) => name === 'publishedAt')?.example),
    /^\d{4}-\d{2}-\d{2}T/,
  );
  assert.equal(
    metadata.fields.find(({ name }) => name === 'dueDate')?.timestamp,
    false,
  );
  assert.match(
    String(metadata.fields.find(({ name }) => name === 'dueDate')?.example),
    /^\d{4}-\d{2}-\d{2}$/,
  );
  assert.equal(
    metadata.fields.find(({ name }) => name === 'format')?.timestamp,
    false,
  );
  assert.equal(
    metadata.fields.find(({ name }) => name === 'organisationName')?.example,
    'Example Organisation',
  );
  assert.equal(
    metadata.fields.find(({ name }) => name === 'firstName')?.example,
    'Alex',
  );
  assert.equal(
    metadata.fields.find(({ name }) => name === 'playerName')?.example,
    'Alex Morgan',
  );
  assert.equal(
    metadata.fields.find(({ name }) => name === 'contactPhone')?.example,
    '+1 202-555-0147',
  );
});

test('entityMetadata reads through a wrapper', () => {
  const describe = (role: z.ZodType) =>
    entityMetadata(
      defineEntity('user', { displayName: 'User', fields: { role } }),
    );
  const role = z.enum(['owner', 'member']);

  assert.deepEqual(describe(z.lazy(() => role)), describe(role));
});

test("entityMetadata describes a mutual stored as an entity by that entity's fields", () => {
  const link = defineMutual({
    name: 'enrollment-mutual',
    between: ['student', 'course'],
    asEntity: 'enrollment',
  });
  const student = defineEntity('student', {
    displayName: 'Student',
    fields: {},
    mutuals: { courseIds: mutual(link) },
  });
  const enrollment = defineEntity('enrollment', {
    displayName: 'Enrollment',
    fields: { grade: z.number() },
  });

  const [described] = entityMetadata(student, { student, enrollment }).mutuals;
  assert.equal(described.asEntity, 'enrollment');
  assert.deepEqual(
    described.dataFields.map(({ name }) => name),
    ['grade'],
  );
});
