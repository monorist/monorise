// Fails when a built package would publish a file that isn't its own, lacks a
// file its package.json points to, or has types that import a missing file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STRAY =
  /(^|\/)(\.sst|__tests__)\/|\.test\.|(^|\/)(tsup|vitest)\.config\.|(^|\/)sst\.config\.d\.ts/;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packages = path.join(root, 'packages');
const problems = [];

// Every path in a package.json field, however its conditions are nested.
const targets = (field) =>
  typeof field === 'string'
    ? [field]
    : Object.values(field ?? {}).flatMap(targets);

// A target with a `*` stands for every file that matches it.
const exists = (dir, target) => {
  const [before, after] = path.join(dir, target).split('*');
  if (after === undefined) return fs.existsSync(before);
  const parent = path.dirname(`${before}_`);
  return (
    fs.existsSync(parent) &&
    fs.readdirSync(parent).some((file) => file.endsWith(after))
  );
};

for (const name of fs.readdirSync(packages)) {
  const dir = path.join(packages, name);
  const manifest = path.join(dir, 'package.json');
  if (!fs.existsSync(manifest)) continue;

  const { main, module, types, exports, typesVersions, bin } = JSON.parse(
    fs.readFileSync(manifest, 'utf8'),
  );
  const entries = [main, module, types, exports, typesVersions, bin];
  for (const target of new Set(entries.flatMap(targets))) {
    if (!exists(dir, target)) {
      problems.push(`packages/${name}/package.json: ${target} isn't there`);
    }
  }

  const dist = path.join(dir, 'dist');
  if (!fs.existsSync(dist)) continue;
  for (const entry of fs.readdirSync(dist, { recursive: true })) {
    const file = path.join(dist, entry);
    const shown = path.relative(root, file);
    if (!fs.statSync(file).isFile()) continue;
    if (STRAY.test(entry)) problems.push(`${shown}: shouldn't be published`);
    if (!entry.endsWith('.d.ts')) continue;
    // Comments aside: their examples import an app's own files.
    const source = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    for (const [, target] of source.matchAll(
      /(?:from\s*|import\s*\(?\s*)["'](\.[^"']*)["']/g,
    )) {
      const base = path
        .resolve(path.dirname(file), target)
        .replace(/\.js$/, '');
      if (![`${base}.d.ts`, `${base}/index.d.ts`].some(fs.existsSync)) {
        problems.push(`${shown}: imports ${target}, which isn't there`);
      }
    }
  }
}

if (problems.length) {
  console.error(problems.slice(0, 20).join('\n'));
  console.error(`${problems.length} problems in the built packages`);
  process.exit(1);
}
