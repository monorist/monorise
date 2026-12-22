import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listConfigFiles } from './config-files';

const isEntityFile = (file: string) =>
  file.endsWith('.ts') && file !== 'index.ts';

function makeConfigDir(files: string[]) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monorise-configs-'));
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(configDir, file)), { recursive: true });
    fs.writeFileSync(path.join(configDir, file), '');
  }
  return configDir;
}

test('lists config files in subdirectories at any depth, sorted', () => {
  const configDir = makeConfigDir([
    'user.ts',
    'payment/refund.ts',
    'payment/order.ts',
    'payment/instalment/plan.ts',
    'catalog/product.ts',
  ]);
  try {
    assert.deepEqual(listConfigFiles(configDir, isEntityFile), [
      'catalog/product.ts',
      'payment/instalment/plan.ts',
      'payment/order.ts',
      'payment/refund.ts',
      'user.ts',
    ]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('applies the filter to file names at every level', () => {
  const configDir = makeConfigDir([
    'index.ts',
    'user.ts',
    'notes.md',
    'payment/index.ts',
    'payment/order.ts',
    'payment/README.md',
  ]);
  try {
    assert.deepEqual(listConfigFiles(configDir, isEntityFile), [
      'payment/order.ts',
      'user.ts',
    ]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('skips dot-prefixed files and directories', () => {
  const configDir = makeConfigDir([
    'user.ts',
    '.draft.ts',
    '.archive/order.ts',
  ]);
  try {
    assert.deepEqual(listConfigFiles(configDir, isEntityFile), ['user.ts']);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('follows symlinked files', () => {
  const configDir = makeConfigDir(['user.ts']);
  try {
    fs.symlinkSync(
      path.join(configDir, 'user.ts'),
      path.join(configDir, 'member.ts'),
    );
    assert.deepEqual(listConfigFiles(configDir, isEntityFile), [
      'member.ts',
      'user.ts',
    ]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('ignores a dangling symlink the filter rejects', () => {
  const configDir = makeConfigDir(['user.ts']);
  try {
    fs.symlinkSync(
      path.join(configDir, 'missing.md'),
      path.join(configDir, 'README.md'),
    );
    assert.deepEqual(listConfigFiles(configDir, isEntityFile), ['user.ts']);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('names a symlinked config file whose target is missing', () => {
  const configDir = makeConfigDir(['user.ts']);
  try {
    fs.mkdirSync(path.join(configDir, 'payment'));
    fs.symlinkSync(
      path.join(configDir, 'moved.ts'),
      path.join(configDir, 'payment', 'order.ts'),
    );
    assert.throws(
      () => listConfigFiles(configDir, isEntityFile),
      /payment\/order\.ts in configDir is a symlink to .*moved\.ts, which doesn't exist/,
    );
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
