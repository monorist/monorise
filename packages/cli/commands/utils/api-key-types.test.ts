import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type MutualField,
  defineEntity,
  defineMutual,
  mutual,
} from '@monorise/base';
import * as z from 'zod';
import { apiKeyTypeDeclarations } from './api-key-types';

const config = (
  name: string,
  relations: Record<string, MutualField> = {},
  tags: Record<string, () => []> = {},
): Parameters<typeof apiKeyTypeDeclarations>[0][number] => ({
  name,
  enumKey: name.toUpperCase().replace(/-/g, '_'),
  config: defineEntity(name, {
    displayName: name,
    fields: {},
    mutuals: relations,
    tags,
  }),
});

test('apiKeyTypeDeclarations declares tag names, and never for an entity without tags', () => {
  const declarations = apiKeyTypeDeclarations([
    config('order', {}, { region: () => [], 'placed-at': () => [] }),
    config('user-profile'),
  ]);

  assert.match(
    declarations,
    /export interface ApiKeyEntityTags \{\n {4}\[Entity\.ORDER\]: "region" \| "placed-at";\n {4}\[Entity\.USER_PROFILE\]: never;\n {2}\}/,
  );
});

test('apiKeyTypeDeclarations declares mutualData fields for both directions of a configured pair', () => {
  const enrollment = defineMutual({
    name: 'enrollment',
    between: ['learner', 'course'],
    data: z.object({ role: z.string(), appliedAt: z.string() }),
  });
  const declarations = apiKeyTypeDeclarations([
    config('learner', {
      courseIds: mutual(enrollment),
      // A plain mutual field has no data.
      organisationIds: mutual('organisation'),
    }),
    config('course'),
    config('organisation'),
  ]);

  assert.match(
    declarations,
    /export interface ApiKeyMutualDataFields \{\n {4}\[Entity\.LEARNER\]: \{\n {6}\[Entity\.COURSE\]: "role" \| "appliedAt";\n {4}\};\n {4}\[Entity\.COURSE\]: \{\n {6}\[Entity\.LEARNER\]: "role" \| "appliedAt";\n {4}\};\n {2}\}/,
  );
  assert.doesNotMatch(declarations, /ORGANISATION\]: \{/);
});

test('apiKeyTypeDeclarations skips a relationship to an entity that has no config', () => {
  const declarations = apiKeyTypeDeclarations([
    config('learner', {
      ghostIds: mutual(
        defineMutual({
          name: 'haunting',
          between: ['learner', 'ghost'],
          data: z.object({ x: z.string() }),
        }),
      ),
    }),
  ]);

  assert.doesNotMatch(declarations, /ghost|undefined/i);
});
