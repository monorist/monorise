import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Analytics } from '../analytics';

type Made = { kind: string; name: string; args: any; opts?: any };
let made: Made[] = [];
let root: string;

// Stand-ins for SST's and Pulumi's globals; every resource is recorded.
const placeholder = (path: string): any =>
  new Proxy(() => {}, {
    get: (_target, prop) => {
      if (prop === Symbol.toPrimitive || prop === 'toString') return () => path;
      if (prop === 'then') return undefined;
      return placeholder(`${path}.${String(prop)}`);
    },
    apply: () => placeholder(`${path}()`),
  });
const namespace = (prefix: string): any =>
  new Proxy(
    {},
    {
      get: (_target, prop) => {
        const path = `${prefix}.${String(prop)}`;
        if (typeof prop === 'string' && /^[A-Z]/.test(prop)) {
          return function Resource(name: string, args: any, opts?: any) {
            made.push({ kind: path, name, args, opts });
            return placeholder(`${path}:${name}`);
          };
        }
        if (typeof prop === 'string' && /^(get|assume)/.test(prop)) {
          return () => placeholder(path);
        }
        return namespace(path);
      },
    },
  );

beforeEach(() => {
  made = [];
  root = mkdtempSync(join(tmpdir(), 'monorise-analytics-'));
  mkdirSync(join(root, '.monorise'));
  Object.assign(globalThis, {
    $app: { name: 'shop', stage: 'dev' },
    $interpolate: () => placeholder('interpolated'),
    $resolve: () => placeholder('resolved'),
    $jsonStringify: () => placeholder('json'),
    sst: namespace('sst'),
    aws: namespace('aws'),
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rawTables = (...names: ['entity' | 'mutual', string][]) => {
  made = [];
  const datasets = names.map(([kind, name]) => ({
    kind,
    name,
    identifier: name,
    idColumn: `${name}_id`,
    columns: [],
    endpoints: [],
    partition: { granularity: 'day' },
    currentTable: `${name}_${kind}`,
    historyTable: `${name}_${kind}_changes`,
  }));
  writeFileSync(
    join(root, '.monorise', 'analytics-manifest.json'),
    JSON.stringify({
      version: 2,
      datasets,
      unnamedMutuals: [],
      schemaFingerprint: createHash('sha256')
        .update(JSON.stringify(datasets))
        .digest('hex'),
    }),
  );
  new Analytics('core', {} as never, placeholder('table'), undefined, root);
  return made
    .filter(({ kind }) => kind === 'aws.glue.CatalogTable')
    .map(({ name, opts }) => [name, opts?.aliases]);
};

it("keeps a mutual's raw table when an entity takes its name later", () => {
  // The alias finds the table as it was named before.
  expect(rawTables(['mutual', 'enrollment'])).toEqual([
    ['core-enrollment-mutual-raw', [{ name: 'core-enrollment-raw' }]],
  ]);
  expect(rawTables(['entity', 'enrollment'], ['mutual', 'enrollment'])).toEqual(
    [
      ['core-enrollment-raw', undefined],
      ['core-enrollment-mutual-raw', undefined],
    ],
  );
});
