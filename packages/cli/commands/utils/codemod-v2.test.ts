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

/** What someone buys at once. */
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
  assert.match(
    result,
    /What someone buys at once\. \*\/ export default defineEntity/,
  );
  assert.match(result, /title: z\.string\(\),/);
  assert.match(result, /note: z\.string\(\)\.optional\(\)/);
  assert.match(result, /productIds: mutual\(orderItem/);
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
  assert.match(result, /defineMutual\(\{/);
  assert.match(result, /name: 'order-item'/);
  assert.match(result, /between: \['order', 'product'\]/);
  assert.match(result, /data: z\.object\(\{ quantity: z\.number\(\) \}\)/);
});

test('codemodV2 converts schemas it reads in part, constant tag names and masks', () => {
  const convert = (config: string, before = '') =>
    flat(
      codemodV2(
        `import { createEntityConfig } from 'monorise/base';
import { z } from 'zod';
import shared, { fields, TAG, tagsOf } from './shared';
${before}
export default createEntityConfig({ name: 'order', displayName: 'Order', ${config} });
`,
        'order.ts',
      ).code,
    );

  // Fields spread from elsewhere: the same shapes the old config merged.
  const spread = convert(
    'baseSchema, createSchema: baseSchema.extend({ a: shared })',
    'const baseSchema = z.object({ ...fields }).partial();',
  );
  assert.match(
    spread,
    /fields: \{ \.\.\.baseSchema\.shape, \.\.\.\(baseSchema\.extend\(\{ a: shared \}\)\)\.shape \}/,
  );
  assert.match(spread, /const baseSchema = z\.object/);

  const masked = convert(
    'baseSchema, createSchema: baseSchema.required().partial({ b: true }), tags: [{ name: TAG, processor: tagsOf }]',
    'const baseSchema = z.object({ a: z.string(), b: z.string() }).partial();',
  );
  assert.match(masked, /a: z\.string\(\), b: z\.string\(\)\.optional\(\)/);
  assert.match(masked, /\[TAG\]: tagsOf/);
  // What's no longer used goes from an import, and its braces with it.
  const { code } = codemodV2(
    `import { createEntityConfig } from 'monorise/base';
import link, { linkIds } from './link';
export default createEntityConfig({
  name: 'order',
  displayName: 'Order',
  mutual: {
    mutualSchema: linkIds,
    mutualFields: { ids: { entityType: 'item', mutual: link } },
  },
});
`,
    'order.ts',
  );
  assert.match(code, /import link from '\.\/link';/);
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

    const { changed, todos } = await runCodemodCommand([], root, {
      force: true,
    });
    assert.deepEqual(changed, [files[0]]);
    assert.deepEqual(Object.keys(todos), [files[0]]);
    assert.equal(fs.readFileSync(path.join(root, files[1]), 'utf8'), ORDER);
    assert.deepEqual((await runCodemodCommand([], root)).changed, []);
  } finally {
    console.log = log;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const convertOrder = (config: string, before = '') => {
  const { code, todos } = codemodV2(
    `import { createEntityConfig } from 'monorise/base';
import { z } from 'zod';
import { Entity } from '#/monorise/entity';
import shared from './shared';
${before}
export default createEntityConfig({ name: 'order', displayName: 'Order', ${config} });
`,
    'order.ts',
  );
  return { code: flat(code), todos: todos.join('\n') };
};
const relationWith = (schemas: string, field = '', before = '') =>
  convertOrder(
    `mutual: { ${schemas}, mutualFields: { ids: { entityType: Entity.ITEM, ${field} } } }`,
    before,
  );

test('codemodV2 marks what a create and an update validated differently', () => {
  const { code, todos } = convertOrder(
    'baseSchema, createSchema: baseSchema.extend({ a: z.string().min(3), b: z.string() })',
    'const baseSchema = z.object({ a: z.string(), b: z.string() }).partial();',
  );
  assert.match(code, /a: z\.string\(\)\.min\(3\), b: z\.string\(\),/);
  assert.match(todos, /an update took 'a' as z\.string\(\)\.optional\(\)/);
  assert.doesNotMatch(todos, /'b'/);

  const refined = convertOrder(
    'baseSchema: z.object({ a: z.string() }).refine((v) => v.a)',
  );
  assert.match(refined.todos, /has a \.refine\(\), which is not kept/);
  const spread = 'const base = z.object({ ...shared }).partial();';
  assert.match(
    convertOrder('baseSchema: base', spread).todos,
    /no check on the whole object to carry over/,
  );
  assert.match(
    convertOrder('baseSchema: shared').todos,
    /Part is in another file/,
  );
});

test('codemodV2 marks nothing for a field a later part replaces', () => {
  const { code, todos } = convertOrder(
    'baseSchema, createSchema: baseSchema.required().extend({ a: baseSchema.shape.a })',
    'const baseSchema = z.object({ a: shared.nullable() }).partial();',
  );
  assert.match(code, /a: baseSchema\.shape\.a/);
  assert.equal(todos, '');
});

test('codemodV2 reads whether a field may be missing from its whole validator', () => {
  const { code, todos } = convertOrder(
    'baseSchema: base.required()',
    `const maybe = z.string().optional();
const base = z.object({
  a: z.string().optional().describe('x'), b: z.optional(z.string()), c: maybe,
  d: z.string().optional(), e: z.string().default('x'), f: shared,
});`,
  );
  assert.match(code, /describe\('x'\)\.nonoptional\(\)/);
  assert.match(code, /z\.optional\(z\.string\(\)\)\.nonoptional\(\)/);
  assert.match(code, /c: maybe\.nonoptional\(\)/);
  assert.match(code, /d: z\.string\(\),/);
  assert.match(code, /e: z\.string\(\)\.default\('x'\),/);
  assert.match(todos, /make sure shared takes no missing value/);
  assert.equal(todos.split('\n').length, 1);

  assert.match(
    convertOrder(
      "baseSchema: z.object({ a: z.string().default('x') }).partial()",
    ).todos,
    /the default of 'a' never applied/,
  );
});

test("codemodV2 keeps a mutual field's limits, or says it can't", () => {
  const ids = 'z.array(z.string().min(1))';
  const plain = relationWith(`mutualSchema: z.object({ ids: ${ids} })`);
  assert.match(plain.code, /mutual\('item', \{ required: true \}\)/);
  assert.equal(plain.todos, '');

  const optionalIds = relationWith(
    'mutualSchema: z.object({ ids: maybe })',
    '',
    `const maybe = ${ids}.min(2).optional().describe('x');`,
  );
  assert.match(optionalIds.code, /mutual\('item', \{ min: 2 \}\)/);

  for (const [checks, options] of [
    ['.max(1)', 'max: 1'],
    ['.min(1).max(3)', 'min: 1, max: 3'],
    ['.length(2)', 'min: 2, max: 2'],
    ['.length(3).max(5)', 'min: 3, max: 3'],
    ['.length(3).min(1)', 'min: 3, max: 3'],
    ['.length(3).nonempty()', 'min: 3, max: 3'],
    ['.length(3).length(4)', 'min: 4, max: 4'],
    ['.min(1).max(5).length(3)', 'min: 3, max: 3'],
    ['.max(5).max(2)', 'max: 2'],
    ['.max(2).max(5)', 'max: 5'],
    ['.nonempty()', 'min: 1'],
  ]) {
    const { code, todos } = relationWith(
      `mutualSchema: z.object({ ids: ${ids}${checks} }).partial()`,
    );
    assert.ok(code.includes(`mutual('item', { ${options} })`), code);
    assert.equal(todos, '');
  }

  assert.match(
    relationWith(
      `mutualSchema: z.object({ ids: ${ids} }).partial(), createMutualSchema: z.object({ ids: ${ids}.min(1) })`,
    ).todos,
    /no limits on an update\. It now has min: 1 on both/,
  );
  assert.match(
    relationWith('mutualSchema: z.object({}), createMutualSchema: shared')
      .todos,
    /couldn't read the validator of mutual field 'ids'/,
  );
  assert.match(
    relationWith(
      `mutualSchema: z.object({ ids: ${ids}, lastReadAt: z.string() })`,
    ).todos,
    /'lastReadAt' was in the mutual schema but isn't a mutual field/,
  );
});

test("codemodV2 marks what a mutual field's validator checked and mutual() can't", () => {
  const todos = (validator: string) =>
    relationWith(`mutualSchema: z.object({ ids: ${validator} })`).todos;
  const list = 'z.array(z.string())';

  assert.match(todos('z.array(z.string().uuid())'), /checked its items as/);
  assert.match(todos('z.string().regex(/^u/).array()'), /checked its items as/);
  assert.match(todos("z.array(z.enum(['a', 'b']))"), /checked its items as/);
  assert.equal(todos("z.array(z.string().nonempty().describe('x'))"), '');

  assert.match(todos(`${list}.refine((v) => v[0])`), /against its old valid/);
  assert.match(todos(`${list}.superRefine(check)`), /against its old valid/);
  assert.match(todos(`${list}.max(LIMIT)`), /against its old validator/);

  for (const validator of [
    `${list}.max(1, 'one')`,
    `${list}.nonempty('one')`,
    "z.array(z.string(), 'one')",
    "z.string().array('one')",
    "z.array(z.string('one'))",
    "z.array(z.string().min(1, 'one'))",
  ]) {
    assert.match(todos(validator), /its own error message, 'one'/);
  }
  assert.match(todos(`${list}.nullable()`), /took null/);
  assert.match(todos(`${list}.default(['a'])`), /had the default \['a'\]/);
  assert.equal(todos(`${list}.default([])`), '');
});

test('codemodV2 writes only limits mutual() takes, and keeps those it can read', () => {
  const list = 'z.array(z.string())';
  for (const [checks, options] of [
    ['.max(1.5)', ''],
    ['.max(1).min(2)', ''],
    ['.length(3).max(2)', ''],
    ['.max(2).length(3)', ''],
    ['.length(3).max(LIMIT)', ', min: 3, max: 3'],
    ['.length(3).length(LIMIT)', ''],
    ['.min(1).max(5).length(LIMIT)', ', min: 1, max: 5'],
    ['.min(1).max(LIMIT)', ', min: 1'],
    ['.max(1).refine(check)', ', max: 1'],
    ['.max(2).optional().catch([])', ', max: 2'],
  ]) {
    const { code, todos } = relationWith(
      `mutualSchema: z.object({ ids: ${list}${checks} })`,
    );
    const required = checks.includes('catch') ? '' : ', required: true';
    const expected = `{ ${`${required}${options}`.slice(2)} }`;
    assert.ok(code.includes(`mutual('item', ${expected})`), code);
    assert.match(todos, /which no list meets|against its old validator/);
  }
});

test('codemodV2 marks a mutual field that updates limited in another way', () => {
  const list = 'z.array(z.string())';
  const both = (update: string, create: string) =>
    relationWith(
      `mutualSchema: z.object({ ${update} }), createMutualSchema: z.object({ ${create} })`,
    );

  const capped = both(`ids: ${list}.max(1)`, `ids: ${list}`);
  assert.match(
    capped.todos,
    /no limits on a create and max: 1 on an update\. It now has max: 1 on both/,
  );
  assert.match(capped.code, /\{ required: true, max: 1 \}/);
  assert.match(
    both(`ids: ${list}.length(1)`, `ids: ${list}.min(1)`).code,
    /\{ required: true, min: 1, max: 1 \}/,
  );
  const clash = both(`ids: ${list}.max(1)`, `ids: ${list}.min(2)`);
  assert.match(clash.code, /\{ required: true, min: 2 \}/);
  assert.match(clash.todos, /max: 1 on an update\. It now has min: 2 on both/);
  assert.match(
    both(`ids: ${list}`, `ids: ${list}.min(1)`).todos,
    /no limits on an update\. It now has min: 1 on both/,
  );
  assert.match(
    both(`ids: ${list}.refine(check)`, `ids: ${list}`).todos,
    /old validator, z\.array\(z\.string\(\)\)\.refine\(check\)/,
  );
  assert.equal(
    both(`ids: ${list}.max(1).optional()`, `ids: ${list}.max(1)`).todos,
    '',
  );
  assert.match(both('', `ids: ${list}`).todos, /an update ignored 'ids'/);
  assert.match(both('', '').todos, /'ids' had no validator/);
});

test('codemodV2 keeps mutual data that is worked out on each write a function', () => {
  const data = (result: string) =>
    relationWith(
      'mutualSchema: z.object({ ids: z.string().array() }).partial()',
      `mutualDataProcessor: () => (${result})`,
    ).code;
  assert.match(data("{ role: 'a', n: -1 }"), /data: \{ role: 'a', n: -1 \}/);
  assert.match(
    data('{ at: new Date().toISOString() }'),
    /data: \(\) => \(\{ at: new Date\(\)\.toISOString\(\) \}\)/,
  );
});

test('codemodV2 marks options that are gone', () => {
  const { todos } = convertOrder(
    'authMethod: { email: { tokenExpiresIn: 1 } }, allowLegacyWhere: true',
  );
  assert.match(todos, /sign-in is up to your auth library/);
  assert.match(todos, /'\$where' is gone/);
  assert.equal(convertOrder('allowLegacyWhere: false').todos, '');
});

test('codemodV2 reads names only from the entity enum and local objects', () => {
  const target = (type: string) =>
    convertOrder(
      `mutual: { mutualFields: { ids: { entityType: ${type} } } }`,
      "const NAMES = { orderItem: 'order-item' };",
    );
  assert.match(target('NAMES.orderItem').code, /mutual\('order-item'\)/);
  assert.match(target('shared.orderItem').todos, /mutual field 'ids'/);
});

test('codemodV2 renames only the key of a prejoin', () => {
  const { code } = convertOrder(
    'mutual: { mutualFields: {}, prejoins }',
    `const prejoins = [{
  mutualField: 'ids', targetEntityType: 'item', entityPaths: [],
  processor: (items) => ({ items, context: { mutualField: 1 } }),
}];`,
  );
  assert.match(code, /trees: \[\{ mutualField: 'ids'/);
  assert.match(code, /context: \{ mutualField: 1 \}/);
});

test('codemodV2 follows aliases, and keeps comments and configs in one file', () => {
  const { code } = codemodV2(
    `import { createEntityConfig as entity, createMutualConfig } from 'monorise/base';
import { z } from 'zod';
const ticket = entity({
  name: 'ticket', displayName: 'Ticket',
  baseSchema: z.object({
    month: z.string(), // YYYY-MM
  }),
});
export default createMutualConfig({
  // The one mutual of the two.
  entities: ['guest', 'show'],
  asEntity: ticket,
});
`,
    'ticket.ts',
  );
  assert.match(code, /const ticket = defineEntity\('ticket'/);
  assert.match(code, /YYYY-MM/);
  assert.match(code, /The one mutual of the two/);
  assert.match(code, /asEntity: 'ticket'/);
  assert.match(code, /import \{ defineEntity, defineMutual \}/);
});

test('monorise codemod names a path that is not there', async () => {
  await assert.rejects(
    runCodemodCommand(['nowhere'], os.tmpdir()),
    /No such file or folder/,
  );
});

test('codemodV2 imports the helper under another name when `mutual` is taken', () => {
  const { code } = codemodV2(
    `import { createEntityConfig } from 'monorise/base';
import mutual from './order-item';
export default createEntityConfig({
  name: 'order',
  baseSchema: z.object({}),
  mutual: {
    mutualSchema: z.object({ ids: z.array(z.string()).optional() }),
    mutualFields: { ids: { entityType: 'item', mutual } },
  },
});
`,
    'order.ts',
  );
  assert.match(code, /import \{ defineEntity, mutual as mutualOf \}/);
  assert.match(code, /ids: mutualOf\(mutual\)/);
  assert.match(code, /import mutual from '\.\/order-item';/);
});
