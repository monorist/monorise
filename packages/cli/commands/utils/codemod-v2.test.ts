import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCodemodCommand } from '../codemod';
import { codemodV2 } from './codemod-v2';

const flat = (code: string) => code.replace(/\s+/g, ' ');

const ORDER = `
import { createEntityConfig } from 'monorise/base';
import type { Entity } from 'monorise/base';
import { z } from 'zod';
import orderItem from '../mutuals/order-item';

const baseSchema = z
  .object({
    // Shown on the receipt.
    title: z.string(),
    note: z.string(),
  })
  .partial();

const createSchema = baseSchema.extend({ title: z.string() });

export default createEntityConfig({
  name: 'order',
  displayName: 'Order',
  baseSchema,
  createSchema,
  uniqueFields: ['title'],
  mutual: {
    mutualSchema: z.object({ productIds: z.string().array() }).partial(),
    mutualFields: {
      productIds: { entityType: 'product' as unknown as Entity, mutual: orderItem },
    },
  },
  tags: [{ name: 'region', processor: () => [{ group: 'x' }] }],
  effect: (schema) => schema.refine((v) => v.title !== 'x'),
});
`;

test('codemodV2 converts an entity config, and marks what it leaves', () => {
  const { code, todos, changed } = codemodV2(ORDER, 'order.ts');

  assert.equal(changed, true);
  const result = flat(code);
  assert.match(result, /defineEntity\('order', \{/);
  assert.match(result, /Shown on the receipt/);
  assert.match(result, /title: z\.string\(\),/);
  assert.match(result, /note: z\.string\(\)\.optional\(\)/);
  assert.match(result, /productIds: relation\(orderItem/);
  assert.match(result, /unique: \['title'\]/);
  assert.match(result, /region:/);
  assert.match(result, /TODO\(monorise v2\)/);
  assert.equal(todos.length, 1);
  // What only the old config used is gone, and the new one is indented.
  assert.doesNotMatch(
    result,
    /createEntityConfig|mutualFields|as unknown as|baseSchema|createSchema|\bEntity\b/,
  );
  assert.match(code, /\n {2}fields: \{\n(?: {4}\S.*\n)+ {2}\},\n/);
});

test('codemodV2 converts a mutual config', () => {
  const { code } = codemodV2(
    `
import { createMutualConfig } from 'monorise/base';
import { z } from 'zod';
export default createMutualConfig({
  name: 'order-item',
  entities: ['order', 'product'] as never,
  mutualDataSchema: z.object({ quantity: z.number() }),
});
`,
    'order-item.ts',
  );
  const result = flat(code);
  assert.match(result, /defineLink\(\{/);
  assert.match(result, /name: 'order-item'/);
  assert.match(result, /between: \['order', 'product'\]/);
  assert.match(result, /data: z\.object\(\{ quantity: z\.number\(\) \}\)/);
});

test('codemodV2 keeps constants and imports that something else uses', () => {
  const { code } = codemodV2(
    `${ORDER}\nexport type Draft = z.infer<typeof createSchema>;\nconst unused = 1;\n`,
    'order.ts',
  );
  assert.match(code, /const createSchema = baseSchema\.extend/);
  assert.match(code, /const baseSchema = z/);
  assert.match(code, /const unused = 1/);
});

test('codemodV2 leaves a file without configs alone', () => {
  const source = "export const a = { name: 'order' };\n";
  assert.deepEqual(codemodV2(source, 'a.ts'), {
    code: source,
    todos: [],
    changed: false,
  });
});

test('monorise codemod converts a project once, and skips node_modules', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monorise-codemod-'));
  const log = console.log;
  console.log = () => {};
  try {
    const files = ['monorise/configs/order.ts', 'node_modules/x/order.ts'];
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), ORDER);
    }

    const { changed, todos } = await runCodemodCommand([], root);
    assert.deepEqual(changed, [files[0]]);
    assert.deepEqual(Object.keys(todos), [files[0]]);
    assert.equal(fs.readFileSync(path.join(root, files[1]), 'utf8'), ORDER);
    assert.deepEqual((await runCodemodCommand([], root)).changed, []);
  } finally {
    console.log = log;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
