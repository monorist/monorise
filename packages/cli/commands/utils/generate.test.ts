import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { detectCombinedPackage } from './detect-package';
import {
  generateConfigFile,
  generateFiles,
  generateFunctionEntries,
} from './generate';

const dirname = path.dirname(fileURLToPath(import.meta.url));

// Fixtures are written inside the package tree (not `os.tmpdir()`) so a dynamically-imported
// fixture file's `import { z } from 'zod'` resolves via the ordinary node_modules walk-up —
// `zod` is hoisted to the monorepo root, not duplicated into packages/cli/node_modules, and a
// system tmpdir sits outside that tree entirely.
function makeFixtureDirs() {
  const root = path.join(
    dirname,
    `.generate-test-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const configDir = path.join(root, 'config');
  const outDir = path.join(root, 'out');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  // The project's own `monorise`, with this repository's base build in it.
  const installed = path.join(root, 'node_modules', 'monorise');
  fs.cpSync(
    path.dirname(fileURLToPath(import.meta.resolve('@monorise/base'))),
    path.join(installed, 'base'),
    { recursive: true },
  );
  fs.writeFileSync(
    path.join(installed, 'package.json'),
    JSON.stringify({
      name: 'monorise',
      type: 'module',
      exports: {
        './base': { types: './base/index.d.ts', default: './base/index.js' },
      },
    }),
  );
  return { root, configDir, outDir };
}

test('generateConfigFile names every problem between configs', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    fs.writeFileSync(
      path.join(configDir, 'student.ts'),
      `
      import { defineEntity, defineMutual, mutual } from 'monorise/base';
      import * as z from 'zod';
      export default defineEntity('student', {
        displayName: 'Student',
        fields: { joined: z.date() },
        mutuals: {
          teacherIds: mutual('teacher'),
          courseIds: mutual(
            defineMutual({ name: 'taking', between: ['student', 'course'], asEntity: 'enrollment' }),
          ),
        },
      });
      `,
    );
    writeEntity(configDir, 'course.ts', 'course');

    await assert.rejects(
      () => generateConfigFile(configDir, outDir, root),
      (error: Error) => {
        assert.match(
          error.message,
          /mutual field 'teacherIds': unknown entity 'teacher'/,
        );
        assert.match(
          error.message,
          /'asEntity' names unknown entity 'enrollment'/,
        );
        assert.match(error.message, /field 'joined' can't be stored as JSON/);
        return true;
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateConfigFile points a config from before 2.0 to the codemod', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    fs.writeFileSync(
      path.join(configDir, 'course.ts'),
      "export default { name: 'course', baseSchema: {} };",
    );
    const converted =
      /course\.ts must export what defineEntity\(\) returns.*monorise codemod/;
    await assert.rejects(
      () => generateConfigFile(configDir, outDir, root),
      converted,
    );
    // One that still imports what's gone fails before it's a config at all.
    fs.writeFileSync(
      path.join(configDir, 'course.ts'),
      "import { createEntityConfig } from 'monorise/base';\nexport default createEntityConfig({ name: 'course' });",
    );
    await assert.rejects(
      () => generateConfigFile(configDir, outDir, root),
      converted,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeEntity(configDir: string, file: string, name: string) {
  const fullPath = path.join(configDir, file);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(
    fullPath,
    `
    import { defineEntity } from 'monorise/base';
    import * as z from 'zod';
    export default defineEntity('${name}', {
      displayName: '${name}',
      fields: { title: z.string().optional() },
    });
    `,
  );
}

test('generateConfigFile loads entity configs from subdirectories of configDir', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    writeEntity(configDir, 'user.ts', 'user');
    writeEntity(configDir, 'payment/order.ts', 'order');
    // Same file name as cart/item.ts: the generated import names come from
    // the entity names, so the two don't collide.
    writeEntity(configDir, 'payment/item.ts', 'order-item');
    writeEntity(configDir, 'cart/item.ts', 'cart-item');
    writeEntity(configDir, 'payment/instalment/plan.ts', 'instalment-plan');
    // A barrel file in a subdirectory is not an entity config.
    fs.writeFileSync(
      path.join(configDir, 'payment', 'index.ts'),
      `export { default as order } from './order';\n`,
    );

    const outputPath = await generateConfigFile(configDir, outDir, root);
    const output = fs.readFileSync(outputPath, 'utf8');
    assert.match(
      output,
      /import orderItemConfig from '\.\.\/config\/payment\/item';/,
    );
    assert.match(
      output,
      /import cartItemConfig from '\.\.\/config\/cart\/item';/,
    );
    assert.match(
      output,
      /import instalmentPlanConfig from '\.\.\/config\/payment\/instalment\/plan';/,
    );

    const generated = await import(outputPath);
    assert.deepEqual(Object.keys(generated.EntityConfig).sort(), [
      'cart-item',
      'instalment-plan',
      'order',
      'order-item',
      'user',
    ]);
    assert.equal(generated.EntityConfig['cart-item'].name, 'cart-item');
    assert.equal(generated.EntityConfig['order-item'].name, 'order-item');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateConfigFile names both files when two configs in different directories share an entity name', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    writeEntity(configDir, 'payment/item.ts', 'item');
    writeEntity(configDir, 'cart/item.ts', 'item');

    await assert.rejects(
      () => generateConfigFile(configDir, outDir, root),
      /Duplicate name found: item in payment\/item\.ts and cart\/item\.ts/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateConfigFile skips mutual files, and imports only the types it uses', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    writeEntity(configDir, 'course.ts', 'course');
    const typesOf = async () =>
      /import type \{ (.+) \}/.exec(
        fs.readFileSync(
          await generateConfigFile(configDir, outDir, root),
          'utf8',
        ),
      )?.[1];
    assert.equal(await typesOf(), 'EntityCreate, EntityData, EntityUpdate');

    fs.writeFileSync(
      path.join(configDir, 'taking.ts'),
      `import { defineMutual } from 'monorise/base';
      export default defineMutual({ name: 'taking', between: ['student', 'course'] });
      `,
    );
    fs.writeFileSync(
      path.join(configDir, 'student.ts'),
      `import { defineEntity, mutual } from 'monorise/base';
      import taking from './taking';
      export default defineEntity('student', {
        displayName: 'Student',
        fields: {},
        mutuals: { courseIds: mutual(taking) },
      });
      `,
    );
    assert.equal(
      await typesOf(),
      'EntityCreate, EntityData, EntityUpdate, MutualFieldData',
    );
    const written = fs.readFileSync(path.join(outDir, 'config.ts'), 'utf8');
    assert.match(written, /STUDENT = 'student'/);
    assert.doesNotMatch(written, /TAKING/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateConfigFile explains that a shared module in a subdirectory is loaded as an entity config', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    writeEntity(configDir, 'payment/order.ts', 'order');
    fs.writeFileSync(
      path.join(configDir, 'payment', 'schemas.ts'),
      `export const money = { currency: 'MYR' };\n`,
    );

    await assert.rejects(
      () => generateConfigFile(configDir, outDir, root),
      /payment\/schemas\.ts must default export an entity config or a mutual\. .*keep shared modules outside configDir/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// `generateFiles` is what `monorise dev` and `monorise build` run (cli.ts
// imports it), so the mutual checks reach the shipped CLI, not only
// `generateConfigFile` called directly.
function makeProject(files: Record<string, string>) {
  const { root, configDir } = makeFixtureDirs();
  fs.writeFileSync(
    path.join(root, 'monorise.config.ts'),
    `export default { configDir: './config' };\n`,
  );
  for (const [name, content] of Object.entries(files)) {
    const fullPath = path.join(configDir, name);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }
  return root;
}

const sideOf = (name: string, target: string, link: string) => `
  import { defineEntity, defineMutual, mutual } from 'monorise/base';
  import * as z from 'zod';
  const pair = defineMutual({
    name: '${link}',
    between: ['${name}', '${target}'],
    data: z.object({ role: z.string() }),
  });
  export default defineEntity('${name}', {
    displayName: '${name}',
    fields: {},
    mutuals: { otherIds: mutual(pair) },
  });
`;

test('generateFiles, as the CLI runs it, refuses two mutuals for one pair', async () => {
  const root = makeProject({
    'student.ts': sideOf('student', 'course', 'enrollment'),
    'catalog/course.ts': sideOf('course', 'student', 'attendance'),
  });

  try {
    await assert.rejects(generateFiles(root), /Invalid entity configs:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The generated config.ts augments only the base package the project
// installs: it declares nothing for a React package, which a backend-only
// program that type-checks config.ts may not load or have installed.
test('generateFiles, as the CLI runs it, builds a mutual shared by both sides and augments only the installed base package', async () => {
  const root = makeProject({
    'student.ts': `
      import { defineEntity, mutual } from 'monorise/base';
      import * as z from 'zod';
      import enrollment from '../mutuals/enrollment';
      export default defineEntity('student', {
        displayName: 'Student',
        fields: { name: z.string().default('x'), secret: z.string().optional() },
        mutuals: { courseIds: mutual(enrollment) },
        serverOnly: ['secret'],
      });
    `,
    'course.ts': `
      import { defineEntity, mutual } from 'monorise/base';
      import * as z from 'zod';
      import enrollment from '../mutuals/enrollment';
      export default defineEntity('course', {
        displayName: 'Course',
        fields: { name: z.string().default('x'), secret: z.string().optional() },
        mutuals: { studentIds: mutual(enrollment) },
        serverOnly: ['secret'],
      });
    `,
  });

  try {
    // Outside configDir, which loads every .ts file as an entity config.
    fs.mkdirSync(path.join(root, 'mutuals'));
    fs.writeFileSync(
      path.join(root, 'mutuals', 'enrollment.ts'),
      `
      import { defineMutual } from 'monorise/base';
      import * as z from 'zod';
      export default defineMutual({
        name: 'enrollment',
        between: ['student', 'course'],
        data: z.object({ role: z.string() }),
      });
    `,
    );

    await generateFiles(root);
    const output = fs.readFileSync(
      path.join(root, '.monorise', 'config.ts'),
      'utf-8',
    );
    const base = detectCombinedPackage(root)
      ? 'monorise/base'
      : '@monorise/base';
    const declared = [...output.matchAll(/declare module '([^']+)'/g)].map(
      ([, name]) => name,
    );
    assert.deepEqual(declared, [base]);
    assert.match(output, /STUDENT = 'student'/);
    assert.match(output, /COURSE = 'course'/);
    // The generated file as TypeScript sees it: names, reads and writes.
    const usage = path.join(root, 'usage.ts');
    fs.writeFileSync(
      usage,
      `
      import type { CreatedEntity, DraftEntity, EntityMutualMap, DraftEntityUpdate } from '${base}';
      import { mutual } from '${base}';
      import { Entity, Schemas } from './.monorise/config';
      type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
      const is = <T extends true>() => {};
      is<Same<CreatedEntity<Entity.STUDENT>['data'], { name: string; secret?: string | undefined }>>();
      is<Same<EntityMutualMap[Entity.COURSE][Entity.STUDENT], { role: string }>>();
      const draft: DraftEntity<Entity.STUDENT> = { courseIds: [{ id: 'a', data: { role: 'x' } }] };
      const patch: DraftEntityUpdate<Entity.STUDENT> = { name: 'y' };
      // @ts-expect-error a serverOnly field
      const hidden: DraftEntity<Entity.STUDENT> = { secret: 'x' };
      mutual('course');
      // @ts-expect-error not an entity
      mutual('curse');
      Schemas[Entity.STUDENT].create.parse(draft);
      export { draft, patch, hidden };
      `,
    );
    const program = ts.createProgram([usage], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      types: [],
    });
    assert.deepEqual(
      ts
        .getPreEmitDiagnostics(program)
        .map(
          ({ messageText, file }) =>
            `${path.basename(file?.fileName ?? '')}: ${ts.flattenDiagnosticMessageText(messageText, ' ')}`,
        ),
      [],
    );
    assert.ok(fs.existsSync(path.join(root, '.monorise', 'index.ts')));
    assert.ok(fs.existsSync(path.join(root, '.monorise', 'handle.ts')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// One entry per function, each importing only its own Core entry, so a
// function's bundle carries only what it runs.
test('generateFunctionEntries writes one entry per function, importing only its own Core entry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monorise-entries-'));
  try {
    const out = path.join(root, '.monorise');
    fs.mkdirSync(out);
    const routes = path.join(root, 'services', 'routes.ts');
    const policies = path.join(root, 'monorise', 'api-keys.ts');

    const written = generateFunctionEntries(
      out,
      'monorise/core',
      routes,
      policies,
    );

    const files = written.map((file) => path.basename(file, '.ts')).sort();
    assert.deepEqual(files, [
      'analytics',
      'analytics-backfill',
      'analytics-materialization',
      'analytics-model',
      'analytics-query',
      'analytics-view',
      'app',
      'mutual',
      'replication',
      'search-reindex',
      'tag',
      'tree',
      'ws-broadcast',
      'ws-connect',
      'ws-default',
      'ws-disconnect',
    ]);
    const read = (name: string) =>
      fs.readFileSync(path.join(out, 'handlers', `${name}.ts`), 'utf-8');

    const tag = read('tag');
    assert.match(tag, /from 'monorise\/core\/handlers\/tag'/);
    assert.match(tag, /import config from '\.\.\/config'/);
    assert.match(
      tag,
      /import apiKeyPolicies from '\.\.\/\.\.\/monorise\/api-keys'/,
    );
    assert.match(
      tag,
      /export const handler = createTagHandler\(\{ \.\.\.config, ApiKeyPolicies: apiKeyPolicies \}\)/,
    );
    assert.doesNotMatch(tag, /routes/);

    const app = read('app');
    assert.match(app, /import routes from '\.\.\/\.\.\/services\/routes'/);
    assert.match(app, /createAppHandler\(.*, \{ routes \}\)/);

    assert.match(
      read('ws-connect'),
      /createWsConnect.*from 'monorise\/core\/handlers\/websocket'/,
    );
    assert.match(
      read('analytics-materialization'),
      /import analyticsManifest from '\.\.\/analytics-manifest\.json'/,
    );
    // Analytics clients only in analytics entries.
    for (const name of ['app', 'tag', 'mutual', 'replication']) {
      assert.doesNotMatch(read(name), /analytics/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateFunctionEntries imports scoped packages and leaves out routes and policies when not set', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monorise-entries-'));
  try {
    const out = path.join(root, '.monorise');
    fs.mkdirSync(out);
    generateFunctionEntries(out, '@monorise/core', undefined, undefined);
    const app = fs.readFileSync(path.join(out, 'handlers', 'app.ts'), 'utf-8');
    assert.match(app, /from '@monorise\/core\/handlers\/app'/);
    assert.match(app, /export const handler = createAppHandler\(config\);/);
    assert.doesNotMatch(app, /routes|apiKeyPolicies/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateConfigFile generates valid code for entity names that are reserved words or names it declares', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    // `class`, `new` and `default` are reserved words; `config` and `z` are
    // names the generated file declares itself.
    for (const name of ['class', 'new', 'default', 'config', 'z']) {
      writeEntity(configDir, `${name}.ts`, name);
    }

    const outputPath = await generateConfigFile(configDir, outDir, root);
    const output = fs.readFileSync(outputPath, 'utf8');
    assert.match(output, /import classConfig from '\.\.\/config\/class';/);

    const generated = await import(outputPath);
    assert.deepEqual(Object.keys(generated.EntityConfig).sort(), [
      'class',
      'config',
      'default',
      'new',
      'z',
    ]);
    assert.equal(generated.EntityConfig.class.name, 'class');
    assert.equal(generated.default.EntityConfig.config.name, 'config');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// `monorise dev` regenerates in one long-lived process. Node caches an ES
// module for the life of the process, so each generation must load the
// configs, and what they import, afresh.
test('generateConfigFile reads a config again after it changes', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    writeEntity(configDir, 'course.ts', 'course');
    await generateConfigFile(configDir, outDir, root);
    writeEntity(configDir, 'course.ts', 'lesson');
    const outputPath = await generateConfigFile(configDir, outDir, root);

    const output = fs.readFileSync(outputPath, 'utf8');
    assert.match(output, /LESSON = 'lesson'/);
    assert.doesNotMatch(output, /COURSE = 'course'/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeSharedName(root: string, name: string) {
  fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'shared', 'names.ts'),
    `export const courseName = '${name}';\n`,
  );
}

function writeEntityWithSharedName(configDir: string) {
  fs.writeFileSync(
    path.join(configDir, 'course.ts'),
    `
    import { defineEntity } from 'monorise/base';
    import * as z from 'zod';
    import { courseName } from '../shared/names';
    export default defineEntity(courseName, {
      displayName: courseName,
      fields: { title: z.string().optional() },
    });
    `,
  );
}

test('generateConfigFile reads what a config imports again after it changes', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    writeSharedName(root, 'course');
    writeEntityWithSharedName(configDir);
    await generateConfigFile(configDir, outDir, root);
    writeSharedName(root, 'lesson');
    const outputPath = await generateConfigFile(configDir, outDir, root);

    assert.match(fs.readFileSync(outputPath, 'utf8'), /LESSON = 'lesson'/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateFiles reports the project files the configs import, for monorise dev to watch', async () => {
  const { root, configDir } = makeFixtureDirs();

  try {
    fs.writeFileSync(
      path.join(root, 'monorise.config.ts'),
      `export default { configDir: './config' };\n`,
    );
    writeSharedName(root, 'course');
    writeEntityWithSharedName(configDir);

    const { importedFiles } = await generateFiles(root);

    assert.ok(importedFiles.includes(path.join(root, 'shared', 'names.ts')));
    assert.ok(importedFiles.includes(path.join(configDir, 'course.ts')));
    assert.ok(!importedFiles.some((file) => file.includes('node_modules')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
