import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
  return { root, configDir, outDir };
}

test('generateConfigFile throws when a mutual config has both asEntity and an independently-authored mutualDataSchema (bypassing createMutualConfig)', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    fs.writeFileSync(
      path.join(configDir, 'student.ts'),
      `
      import { z } from 'zod';
      // Hand-rolled mutual object bypassing createMutualConfig's own runtime guard — this
      // exercises generate.ts's own build-time defense-in-depth check, which must catch a
      // mutual config that satisfies the MutualConfig shape without going through the factory.
      const badMutual = {
        entities: ['student', 'course'],
        mutualDataSchema: z.object({ role: z.string() }),
        asEntity: { name: 'enrollment', finalSchema: z.object({ role: z.string() }) },
      };
      export default {
        name: 'student',
        displayName: 'Student',
        baseSchema: z.object({ name: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
          mutualFields: {
            courseIds: { entityType: 'course', mutual: badMutual },
          },
        },
      };
      `,
    );
    fs.writeFileSync(
      path.join(configDir, 'course.ts'),
      `
      import { z } from 'zod';
      export default {
        name: 'course',
        displayName: 'Course',
        baseSchema: z.object({ title: z.string() }).partial(),
      };
      `,
    );

    await assert.rejects(
      () => generateConfigFile(configDir, outDir),
      /both 'asEntity' and an independently-authored 'mutualDataSchema'/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateConfigFile throws when a mutual config has asEntity set but mutualDataSchema is entirely omitted (bypassing createMutualConfig)', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    fs.writeFileSync(
      path.join(configDir, 'student.ts'),
      `
      import { z } from 'zod';
      // Hand-rolled mutual object bypassing createMutualConfig's own runtime guard — asEntity is
      // set but mutualDataSchema is not just mismatched, it's OMITTED entirely. This must still
      // be caught at build time (and must not silently skip mutualPairs codegen either).
      const badMutual = {
        entities: ['student', 'course'],
        asEntity: { name: 'enrollment', finalSchema: z.object({ role: z.string() }) },
      };
      export default {
        name: 'student',
        displayName: 'Student',
        baseSchema: z.object({ name: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
          mutualFields: {
            courseIds: { entityType: 'course', mutual: badMutual },
          },
        },
      };
      `,
    );
    fs.writeFileSync(
      path.join(configDir, 'course.ts'),
      `
      import { z } from 'zod';
      export default {
        name: 'course',
        displayName: 'Course',
        baseSchema: z.object({ title: z.string() }).partial(),
      };
      `,
    );

    await assert.rejects(
      () => generateConfigFile(configDir, outDir),
      /'asEntity' set but 'mutualDataSchema' is missing/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateConfigFile does not throw for a mutual config built through createMutualConfig with asEntity set (mutualDataSchema === asEntity.finalSchema by reference)', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    fs.writeFileSync(
      path.join(configDir, 'student.ts'),
      `
      import { z } from 'zod';
      // Mirrors what createMutualConfig itself produces: mutualDataSchema is the exact SAME
      // object reference as asEntity.finalSchema, not an independently-authored one.
      const enrollmentFinalSchema = z.object({ role: z.string() });
      const goodMutual = {
        entities: ['student', 'course'],
        asEntity: { name: 'enrollment', finalSchema: enrollmentFinalSchema },
        mutualDataSchema: enrollmentFinalSchema,
      };
      export default {
        name: 'student',
        displayName: 'Student',
        baseSchema: z.object({ name: z.string() }).partial(),
        // generateConfigFile also feeds every config into the analytics manifest writer, which
        // expects a real createEntityConfig(...)-shaped module (i.e. carrying finalSchema) —
        // matching the fixture style analytics-manifest.test.ts itself uses.
        finalSchema: z.object({ name: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
          mutualFields: {
            courseIds: { entityType: 'course', mutual: goodMutual },
          },
        },
      };
      `,
    );
    fs.writeFileSync(
      path.join(configDir, 'course.ts'),
      `
      import { z } from 'zod';
      export default {
        name: 'course',
        displayName: 'Course',
        baseSchema: z.object({ title: z.string() }).partial(),
        finalSchema: z.object({ title: z.string() }).partial(),
      };
      `,
    );

    const outputPath = await generateConfigFile(configDir, outDir);
    assert.equal(outputPath, path.join(outDir, 'config.ts'));
    assert.ok(fs.existsSync(outputPath));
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
    import { z } from 'zod';
    export default {
      name: '${name}',
      displayName: '${name}',
      baseSchema: z.object({ title: z.string() }).partial(),
      finalSchema: z.object({ title: z.string() }).partial(),
    };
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

    const outputPath = await generateConfigFile(configDir, outDir);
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
      () => generateConfigFile(configDir, outDir),
      /Duplicate name found: item in payment\/item\.ts and cart\/item\.ts/,
    );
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
      () => generateConfigFile(configDir, outDir),
      /payment\/schemas\.ts must default export an entity config\. .*keep shared modules outside configDir/,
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

test('generateFiles, as the CLI runs it, refuses conflicting mutual configs for one pair', async () => {
  const root = makeProject({
    'student.ts': `
      import { z } from 'zod';
      const studentSide = { entities: ['student', 'course'], mutualDataSchema: z.object({ role: z.string() }) };
      export default {
        name: 'student',
        displayName: 'Student',
        baseSchema: z.object({ name: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
          mutualFields: { courseIds: { entityType: 'course', mutual: studentSide } },
        },
      };
    `,
    // In a subdirectory, so the error names the file by its path in configDir.
    'catalog/course.ts': `
      import { z } from 'zod';
      const courseSide = { entities: ['course', 'student'], mutualDataSchema: z.object({ role: z.string() }) };
      export default {
        name: 'course',
        displayName: 'Course',
        baseSchema: z.object({ title: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ studentIds: z.string().array() }).partial(),
          mutualFields: { studentIds: { entityType: 'student', mutual: courseSide } },
        },
      };
    `,
  });

  try {
    await assert.rejects(
      generateFiles(root),
      /Conflicting mutual configs for entity pair \[student, course\]: found in student\.ts \(field: courseIds\) and catalog\/course\.ts \(field: studentIds\)\. Use the same createMutualConfig instance for both sides\./,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generateFiles, as the CLI runs it, refuses a mutual whose declared entities differ from its wiring', async () => {
  const root = makeProject({
    'student.ts': `
      import { z } from 'zod';
      const tutoring = { entities: ['student', 'teacher'], mutualDataSchema: z.object({ role: z.string() }) };
      export default {
        name: 'student',
        displayName: 'Student',
        baseSchema: z.object({ name: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
          mutualFields: { courseIds: { entityType: 'course', mutual: tutoring } },
        },
      };
    `,
    'course.ts': `
      import { z } from 'zod';
      export default {
        name: 'course',
        displayName: 'Course',
        baseSchema: z.object({ title: z.string() }).partial(),
      };
    `,
  });

  try {
    await assert.rejects(
      generateFiles(root),
      /Mutual config entities mismatch in student\.ts \(field: courseIds\): declared entities \[student, teacher\] but wired as \[student, course\]/,
    );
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
      import { createEntityConfig } from '@monorise/base';
      import { z } from 'zod';
      import enrollment from '../mutuals/enrollment';
      export default createEntityConfig({
        name: 'student',
        displayName: 'Student',
        baseSchema: z.object({ name: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ courseIds: z.string().array() }).partial(),
          mutualFields: { courseIds: { entityType: 'course', mutual: enrollment } },
        },
      });
    `,
    'course.ts': `
      import { createEntityConfig } from '@monorise/base';
      import { z } from 'zod';
      import enrollment from '../mutuals/enrollment';
      export default createEntityConfig({
        name: 'course',
        displayName: 'Course',
        baseSchema: z.object({ title: z.string() }).partial(),
        mutual: {
          mutualSchema: z.object({ studentIds: z.string().array() }).partial(),
          mutualFields: { studentIds: { entityType: 'student', mutual: enrollment } },
        },
      });
    `,
  });

  try {
    // Outside configDir, which loads every .ts file as an entity config.
    fs.mkdirSync(path.join(root, 'mutuals'));
    fs.writeFileSync(
      path.join(root, 'mutuals', 'enrollment.ts'),
      `
      import { createMutualConfig } from '@monorise/base';
      import { z } from 'zod';
      export default createMutualConfig({
        entities: ['student', 'course'],
        mutualDataSchema: z.object({ role: z.string() }),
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

    const outputPath = await generateConfigFile(configDir, outDir);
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
    await generateConfigFile(configDir, outDir);
    writeEntity(configDir, 'course.ts', 'lesson');
    const outputPath = await generateConfigFile(configDir, outDir);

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
    import { z } from 'zod';
    import { courseName } from '../shared/names';
    export default {
      name: courseName,
      displayName: courseName,
      baseSchema: z.object({ title: z.string() }).partial(),
      finalSchema: z.object({ title: z.string() }).partial(),
    };
    `,
  );
}

test('generateConfigFile reads what a config imports again after it changes', async () => {
  const { root, configDir, outDir } = makeFixtureDirs();

  try {
    writeSharedName(root, 'course');
    writeEntityWithSharedName(configDir);
    await generateConfigFile(configDir, outDir);
    writeSharedName(root, 'lesson');
    const outputPath = await generateConfigFile(configDir, outDir);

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
