import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCodemodCommand } from './codemod';

const config = `import { createEntityConfig } from 'monorise/base';
import { z } from 'zod';
export default createEntityConfig({
  name: 'user',
  displayName: 'User',
  baseSchema: z.object({ name: z.string() }).partial(),
});
`;

test('codemod leaves files git could not restore alone unless forced', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monorise-codemod-'));
  const file = path.join(root, 'user.ts');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: root,
        stdio: 'ignore',
      },
    );
  try {
    fs.writeFileSync(file, config);
    await assert.rejects(
      runCodemodCommand([], root),
      /aren't committed/,
      'outside a repository',
    );
    git('init');
    await assert.rejects(runCodemodCommand([], root), /user\.ts/);
    assert.equal(fs.readFileSync(file, 'utf8'), config);

    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '-m', 'x');
    assert.deepEqual((await runCodemodCommand([], root)).changed, ['user.ts']);
    // Nothing left to convert, so its own changes don't stop a second run.
    assert.deepEqual((await runCodemodCommand([], root)).changed, []);

    fs.writeFileSync(file, config);
    git('add', '.');
    const forced = await runCodemodCommand([], root, { force: true });
    assert.deepEqual(forced.changed, ['user.ts']);

    // As a pattern, this name would match the committed `user.ts`.
    git('-c', 'commit.gpgsign=false', 'commit', '-am', 'y');
    fs.writeFileSync(path.join(root, '.gitignore'), '\\[u\\]ser.ts');
    fs.writeFileSync(path.join(root, '[u]ser.ts'), config);
    await assert.rejects(runCodemodCommand([], root), /\[u\]ser\.ts/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
