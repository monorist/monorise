import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { AnyEntity, MutualDefinition, MutualField } from '@monorise/base';
import { linkFields } from './link-fields';

// The parts of a zod schema read here.
type ZodSchema = {
  _zod: {
    def: {
      type?: string;
      innerType?: ZodSchema;
      in?: ZodSchema;
      out?: ZodSchema;
      entries?: Record<string, unknown>;
      values?: unknown[];
      checks?: { _zod: { def: { format?: string } } }[];
      format?: string;
    };
  };
};

export type AnalyticsColumn = {
  name: string;
  sourceName: string;
  type: 'boolean' | 'double' | 'string' | 'timestamp' | 'json';
};

export type AnalyticsDataset = {
  kind: 'entity' | 'mutual';
  name: string;
  identifier: string;
  idColumn: string;
  endpoints: AnalyticsEndpoint[];
  currentTable: string;
  historyTable: string;
  columns: AnalyticsColumn[];
  partition: { granularity: 'day' };
};

export type AnalyticsEndpoint = {
  entityName: string;
  column: string;
  role?: 'source' | 'target';
};

export type AnalyticsManifest = {
  version: 2;
  datasets: AnalyticsDataset[];
  unnamedMutuals: string[];
  schemaFingerprint: string;
  /**
   * Columns removed from the schema in earlier builds, by dataset (see `keyOf`),
   * including every column of a removed dataset. The curated tables keep them
   * with their types, so a field that comes back is checked against them.
   * Deployment and materialization read only `datasets`.
   */
  removedColumns?: Record<string, AnalyticsColumn[]>;
};

export type AnalyticsConfig = AnyEntity;

/**
 * What tells a dataset from the others: an entity and the mutual that makes it,
 * through `asEntity`, can share a name.
 */
const keyOf = ({
  kind,
  identifier,
}: Pick<AnalyticsDataset, 'kind' | 'identifier'>) =>
  kind === 'entity' ? identifier : `mutual:${identifier}`;

const lowerKebabCase = /^[a-z]+(?:-[a-z]+)*$/;

export function normalizeSqlIdentifier(name: string): string {
  const normalized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return /^[a-z_]/.test(normalized) ? normalized : `_${normalized}`;
}

// Types whose value is stored as their inner type's is.
const WRAPPERS = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'catch',
  'readonly',
  'nonoptional',
]);

const typeOfValues = (values: unknown[]): AnalyticsColumn['type'] => {
  if (values.every((value) => typeof value === 'string')) return 'string';
  if (values.every((value) => typeof value === 'number')) return 'double';
  if (values.every((value) => typeof value === 'boolean')) return 'boolean';
  return 'json';
};

function athenaType(schema: ZodSchema): AnalyticsColumn['type'] {
  let { def } = schema._zod;
  while (WRAPPERS.has(def.type ?? '')) {
    if (!def.innerType) return 'json';
    def = def.innerType._zod.def;
  }

  switch (def.type) {
    case 'string':
      // `z.iso.datetime()` is a check itself; `z.string().datetime()` holds one.
      return [def, ...(def.checks ?? []).map(({ _zod }) => _zod.def)].some(
        ({ format }) => format === 'datetime',
      )
        ? 'timestamp'
        : 'string';
    case 'template_literal':
      return 'string';
    case 'number':
      return 'double';
    case 'boolean':
      return 'boolean';
    case 'enum': {
      const entries = def.entries ?? {};
      // A numeric TypeScript enum maps its values back to its names too.
      return typeOfValues(
        Object.keys(entries)
          .filter((key) => typeof entries[String(entries[key])] !== 'number')
          .map((key) => entries[key]),
      );
    }
    case 'literal':
      return typeOfValues(def.values ?? []);
    default:
      // Every field stays queryable, without a type its values may not have:
      // a transform's result, for one, isn't known.
      return 'json';
  }
}

function columns(
  fields: Record<string, ZodSchema>,
  path: string,
): AnalyticsColumn[] {
  const names = new Map<string, string>();
  return Object.entries(fields).map(([sourceName, field]) => {
    const name = normalizeSqlIdentifier(sourceName);
    const existing = names.get(name);
    if (existing) {
      throw new Error(
        `Analytics column identifier collision in ${path}: ${existing} and ${sourceName} both normalize to ${name}.`,
      );
    }
    names.set(name, sourceName);
    return {
      name,
      sourceName,
      type: athenaType(field),
    };
  });
}

function endpoints(entities: [string, string]): AnalyticsEndpoint[] {
  const [first, second] = entities;
  if (first === second) {
    const identifier = normalizeSqlIdentifier(first);
    return [
      { entityName: first, column: `${identifier}_source_id`, role: 'source' },
      { entityName: second, column: `${identifier}_target_id`, role: 'target' },
    ];
  }

  return [first, second].sort().map((entityName) => ({
    entityName,
    column: `${normalizeSqlIdentifier(entityName)}_id`,
  }));
}

function fingerprint(datasets: AnalyticsDataset[]): string {
  return createHash('sha256').update(JSON.stringify(datasets)).digest('hex');
}

const typeChangeAdvice =
  "Analytics columns can't change type in place: add a field with a name this dataset has never used. If this project has never deployed analytics, delete .monorise/analytics-manifest.json and run the generator again.";

/**
 * Compares a manifest with the one this machine generated last. Removing a
 * dataset or field leaves the data already written in place, so it returns a
 * warning and remembers the removed columns. A column can't change type in
 * place, so that throws, including for a removed field that comes back.
 */
export function validateSchemaEvolution(
  previous: AnalyticsManifest,
  next: AnalyticsManifest,
): { warnings: string[]; removedColumns: Record<string, AnalyticsColumn[]> } {
  const warnings: string[] = [];
  const removedColumns: Record<string, AnalyticsColumn[]> = {};
  for (const [identifier, columns] of Object.entries(
    previous.removedColumns ?? {},
  )) {
    removedColumns[identifier] = [...columns];
  }
  const remember = (identifier: string, columns: AnalyticsColumn[]) => {
    const known = removedColumns[identifier] ?? [];
    removedColumns[identifier] = [
      ...known,
      ...columns.filter(
        (column) => !known.some((existing) => existing.name === column.name),
      ),
    ];
  };

  const nextDatasets = new Map(
    next.datasets.map((dataset) => [keyOf(dataset), dataset]),
  );
  for (const previousDataset of previous.datasets) {
    const nextDataset = nextDatasets.get(keyOf(previousDataset));
    if (!nextDataset) {
      warnings.push(
        `Analytics dataset ${previousDataset.name} was removed. If analytics is deployed, the next deploy drops its raw table; its S3 data and curated tables are kept.`,
      );
      remember(keyOf(previousDataset), previousDataset.columns);
      continue;
    }
    const nextColumns = new Map(
      nextDataset.columns.map((column) => [column.name, column]),
    );
    for (const previousColumn of previousDataset.columns) {
      const nextColumn = nextColumns.get(previousColumn.name);
      if (!nextColumn) {
        warnings.push(
          `Analytics field ${previousDataset.name}.${previousColumn.sourceName} was removed or renamed. Its column stays: new history records leave it empty, and in the current table existing rows keep their last value. A renamed field starts a new column.`,
        );
        remember(keyOf(previousDataset), [previousColumn]);
        continue;
      }
      if (nextColumn.type !== previousColumn.type) {
        throw new Error(
          `Analytics field ${previousDataset.name}.${previousColumn.sourceName} changed from ${previousColumn.type} to ${nextColumn.type}. ${typeChangeAdvice}`,
        );
      }
    }
  }

  // A removed field or dataset that comes back must keep its old types.
  for (const nextDataset of next.datasets) {
    const removed = removedColumns[keyOf(nextDataset)];
    if (!removed) continue;
    for (const column of nextDataset.columns) {
      const old = removed.find((candidate) => candidate.name === column.name);
      if (!old) continue;
      if (old.type !== column.type) {
        throw new Error(
          `Analytics field ${nextDataset.name}.${column.sourceName} was removed earlier as ${old.type}, and its column still has that type, so it can't come back as ${column.type}. ${typeChangeAdvice}`,
        );
      }
    }
    const stillRemoved = removed.filter(
      (old) => !nextDataset.columns.some((column) => column.name === old.name),
    );
    if (stillRemoved.length) removedColumns[keyOf(nextDataset)] = stillRemoved;
    else delete removedColumns[keyOf(nextDataset)];
  }
  return { warnings, removedColumns };
}

export function writeAnalyticsManifest(
  monoriseOutputDir: string,
  configs: AnalyticsConfig[],
): void {
  const analyticsManifestPath = path.join(
    monoriseOutputDir,
    'analytics-manifest.json',
  );
  const manifest = createAnalyticsManifest(configs);
  if (manifest.unnamedMutuals.length) {
    console.warn(
      `Skipping unnamed mutual analytics datasets: ${manifest.unnamedMutuals.join(', ')}.`,
    );
  }
  // The previous manifest is this machine's last build: .monorise/ is
  // gitignored, so a fresh clone or a CI build has nothing to compare.
  let removedColumns: Record<string, AnalyticsColumn[]> = {};
  if (fs.existsSync(analyticsManifestPath)) {
    const evolution = validateSchemaEvolution(
      JSON.parse(
        fs.readFileSync(analyticsManifestPath, 'utf8'),
      ) as AnalyticsManifest,
      manifest,
    );
    for (const warning of evolution.warnings) console.warn(warning);
    removedColumns = evolution.removedColumns;
  }
  const written: AnalyticsManifest = Object.keys(removedColumns).length
    ? { ...manifest, removedColumns }
    : manifest;
  fs.writeFileSync(
    analyticsManifestPath,
    `${JSON.stringify(written, null, 2)}\n`,
  );
}

export function createAnalyticsManifest(
  configs: AnalyticsConfig[],
): AnalyticsManifest {
  const datasets: AnalyticsDataset[] = [];
  const unnamedMutuals = new Set<string>();
  const identifiers = new Map<string, string>();
  const links = new Set<MutualDefinition>();
  const entities = Object.fromEntries(
    configs.map((config) => [config.name, config]),
  );
  const mutualPairs = new Map<string, string>();

  const addDataset = (
    kind: AnalyticsDataset['kind'],
    name: string,
    fields: unknown,
    mutualEntities?: [string, string],
  ) => {
    if (!lowerKebabCase.test(name)) {
      throw new Error(
        `Invalid analytics ${kind} name: ${name}. Must be lower-kebab-case.`,
      );
    }
    const identifier = normalizeSqlIdentifier(name);
    const key = keyOf({ kind, identifier });
    const existing = identifiers.get(key);
    if (existing) {
      throw new Error(
        `Analytics dataset identifier collision: ${existing} and ${name} both normalize to ${identifier}.`,
      );
    }
    identifiers.set(key, name);
    const idColumn = `${identifier}_id`;
    const datasetEndpoints =
      kind === 'mutual' && mutualEntities ? endpoints(mutualEntities) : [];
    const datasetColumns = columns(
      fields as Record<string, ZodSchema>,
      `${kind} ${name}`,
    );
    const reservedNames = new Set([
      idColumn,
      ...datasetEndpoints.map((endpoint) => endpoint.column),
      'event_id',
      'idempotency_key',
      'ordering_key',
      'sequence_number',
      'operation',
      'occurred_at',
      'before_json',
      'after_json',
    ]);
    const collision = datasetColumns.find((column) =>
      reservedNames.has(column.name),
    );
    if (collision) {
      throw new Error(
        `Analytics field ${kind} ${name}.${collision.sourceName} conflicts with generated column ${collision.name}.`,
      );
    }
    datasets.push({
      kind,
      name,
      identifier,
      idColumn,
      endpoints: datasetEndpoints,
      currentTable: `${identifier}_${kind === 'entity' ? 'entities' : 'mutuals'}`,
      historyTable: `${identifier}_${kind === 'entity' ? 'entity_changes' : 'mutual_changes'}`,
      columns: datasetColumns,
      partition: { granularity: 'day' },
    });
  };

  for (const config of configs) {
    addDataset('entity', config.name, config.fields);
    for (const { target, mutual: link } of Object.values(
      config.mutuals as Record<string, MutualField>,
    )) {
      if (!link) {
        unnamedMutuals.add(`${config.name}.${target}`);
        continue;
      }
      if (links.has(link)) continue;
      links.add(link);
      const between = [...link.between] as [string, string];
      const pair = [...between].sort().join('::');
      const existing = mutualPairs.get(pair);
      if (existing) {
        throw new Error(
          `Analytics mutual ${link.name} conflicts with ${existing}: both use the ${pair} entity pair.`,
        );
      }
      mutualPairs.set(pair, link.name);
      addDataset('mutual', link.name, linkFields(link, entities), between);
    }
  }

  return {
    version: 2,
    datasets,
    unnamedMutuals: [...unnamedMutuals].sort(),
    schemaFingerprint: fingerprint(datasets),
  };
}
