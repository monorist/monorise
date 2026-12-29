import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ownPackage } from './detect-package';

test('ownPackage pins the monorise the CLI came with', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'monorise-own-'));
  const cli = path.join(root, 'dist', 'cli');
  const name = (value: string) =>
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: value, version: '2.0.0-dev.25' }),
    );
  try {
    fs.mkdirSync(cli, { recursive: true });
    name('monorise');
    assert.equal(ownPackage(cli), 'monorise@2.0.0-dev.25');
    name('@monorise/cli');
    assert.equal(ownPackage(cli), 'monorise');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
