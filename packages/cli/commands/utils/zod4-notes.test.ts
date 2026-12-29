import assert from 'node:assert/strict';
import test from 'node:test';
import { zod4Notes } from './zod4-notes';

test('zod4Notes finds what Zod 4 does differently without a type error', () => {
  const notes = zod4Notes(`import { z } from 'zod';
import { imported } from './keys';
const side = z.enum(['a', 'b']);
const a = z.record(side, z.number());
const b = z.record(z.string().min(1), z.number());
const c = z.record(z.unknown());
const d = z.record(imported, z.number());
const e = z
  .string({
    required_error: 'Enter a name.',
  });
const f = z.object({ e }).partial().required();
`);
  assert.deepEqual(
    notes.map((note) => note.split(':')[0]),
    ['4', '6', '7', '10', '12'],
  );
  assert.match(notes[0], /with an enum as its key needs every key/);
  assert.match(notes[2], /if imported is an enum/);
});

test('zod4Notes reads files that take schemas from the configs, and no others', () => {
  const pick = 'S[E.A].stored.pick({ name: true }).required();';
  assert.equal(
    zod4Notes(`import { Schemas as S } from '#/monorise';\n${pick}`).length,
    1,
  );
  for (const from of ['FormSchema[E.A]', 'config.finalSchema']) {
    assert.equal(
      zod4Notes(`const form = ${from}\n  .pick({ name: true })\n  .required();`)
        .length,
      1,
    );
  }
  assert.deepEqual(zod4Notes(`import { S } from './form';\n${pick}`), []);
});
