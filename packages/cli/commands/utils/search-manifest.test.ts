import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeSearchManifest } from './search-manifest';

// The reindex function deletes the index of entities that used `search`
// before, so the deploy still needs a manifest.
test('writeSearchManifest writes a manifest without entities when none uses search', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monorise-search-'));
  const file = path.join(dir, 'search-manifest.json');
  try {
    fs.writeFileSync(file, '{"version":1,"entities":{"member":"hash"}}');
    await writeSearchManifest(dir, dir, [{ name: 'member' }], undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      version: 1,
      entities: {},
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
