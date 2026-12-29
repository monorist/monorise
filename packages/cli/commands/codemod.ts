import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SKIPPED = new Set(['node_modules', 'dist', 'build', 'out', 'coverage']);
const OLD_CONFIG = /\b(?:createEntityConfig|createMutualConfig)\b/;

const sourceFiles = (target: string): string[] => {
  if (!fs.existsSync(target)) {
    throw new Error(`No such file or folder: ${target}`);
  }
  if (!fs.statSync(target).isDirectory()) return [target];
  return fs
    .readdirSync(target, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.name.startsWith('.') || SKIPPED.has(entry.name)) return [];
      const file = path.join(target, entry.name);
      if (entry.isDirectory()) return sourceFiles(file);
      return entry.isFile() &&
        /\.tsx?$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts')
        ? [file]
        : [];
    })
    .sort();
};

/** Of `files`, those git couldn't restore: changed, ignored or not in it. */
const unrecoverable = (files: string[]): string[] =>
  files.filter((file) => {
    // Literal, or a name such as `[ab].ts` would match other files.
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['--literal-pathspecs', ...args, '--', path.basename(file)],
        {
          cwd: path.dirname(file),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
    try {
      return !git('ls-files') || !!git('status', '--porcelain');
    } catch {
      // No git, or not a repository.
      return true;
    }
  });

/**
 * Rewrites every entity and mutual config under `targets` to the 2.0 model,
 * in place. Returns what's left to do by hand, by file. Writes nothing when a
 * file it would rewrite isn't committed to git as it is, unless `force`.
 */
export async function runCodemodCommand(
  targets: string[],
  root = process.cwd(),
  { force = false } = {},
): Promise<{
  changed: string[];
  todos: Record<string, string[]>;
  /** Where Zod 4 may behave differently, by file. */
  zodNotes: Record<string, string[]>;
}> {
  // Loads the TypeScript compiler, which no other command needs.
  const { codemodV2 } = await import('./utils/codemod-v2');
  const { zod4Notes } = await import('./utils/zod4-notes');
  const converted = new Map<string, string>();
  const todos: Record<string, string[]> = {};
  const zodNotes: Record<string, string[]> = {};

  const files = new Set(
    (targets.length ? targets : ['.']).flatMap((target) =>
      sourceFiles(path.resolve(root, target)),
    ),
  );
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const name = path.relative(root, file);
    if (!OLD_CONFIG.test(source)) {
      const notes = zod4Notes(source, file);
      if (notes.length) zodNotes[name] = notes;
      continue;
    }
    const result = codemodV2(source, file);
    if (result.changed) {
      converted.set(file, result.code);
    }
    if (result.todos.length) todos[name] = result.todos;
    // Of the converted file, whose lines these are.
    const notes = zod4Notes(result.code, file);
    if (notes.length) zodNotes[name] = notes;
  }

  const unsaved = force ? [] : unrecoverable([...converted.keys()]);
  if (unsaved.length) {
    throw new Error(
      `Nothing was converted, as these files aren't committed to git as they are. Commit them first, or pass --force:\n${unsaved.map((file) => `  ${path.relative(root, file)}`).join('\n')}`,
    );
  }
  for (const [file, code] of converted) fs.writeFileSync(file, code);
  const changed = [...converted.keys()].map((file) =>
    path.relative(root, file),
  );

  console.log(`Converted ${changed.length} file(s).`);
  for (const [file, left] of Object.entries(todos)) {
    console.log(`\n${file}\n${left.map((todo) => `  ${todo}`).join('\n')}`);
  }
  if (Object.keys(todos).length) {
    console.log(
      '\nThe above is left to do by hand. Each place is marked TODO(monorise v2).',
    );
  }
  if (Object.keys(zodNotes).length) {
    console.log('\nZod 4 may behave differently here. Nothing was changed:');
    for (const [file, notes] of Object.entries(zodNotes)) {
      console.log(`\n${file}\n${notes.map((note) => `  ${note}`).join('\n')}`);
    }
  }
  return { changed, todos, zodNotes };
}
