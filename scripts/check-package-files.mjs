// Fails when a package's dist/ holds files that aren't its own to publish, or
// types that import a file that isn't there. Run it after a build.
import fs from 'node:fs';
import path from 'node:path';

const STRAY = /(^|\/)(\.sst|__tests__)\/|\.test\.|(^|\/)(tsup|vitest)\.config\./;
const problems = [];

for (const name of fs.readdirSync('packages')) {
  const dist = path.join('packages', name, 'dist');
  if (!fs.existsSync(dist)) {
    problems.push(`${dist}: not built`);
    continue;
  }
  for (const entry of fs.readdirSync(dist, { recursive: true })) {
    const file = path.join(dist, entry);
    if (!fs.statSync(file).isFile()) continue;
    if (STRAY.test(entry)) problems.push(`${file}: shouldn't be published`);
    if (!entry.endsWith('.d.ts')) continue;
    // Comments aside: their examples import an app's own files.
    const source = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    for (const [, target] of source.matchAll(
      /(?:from\s*|import\s*\(?\s*)["'](\.[^"']*)["']/g,
    )) {
      const base = path.resolve(path.dirname(file), target).replace(/\.js$/, '');
      if (![`${base}.d.ts`, `${base}/index.d.ts`].some(fs.existsSync)) {
        problems.push(`${file}: imports ${target}, which isn't there`);
      }
    }
  }
}

if (problems.length) {
  console.error(problems.slice(0, 20).join('\n'));
  console.error(`${problems.length} problems in the built packages`);
  process.exit(1);
}
