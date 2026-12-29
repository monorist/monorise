import type { AnyEntity, MutualField } from '@monorise/base';
import { linkFields } from '../utils/link-fields';

type ZodLike = {
  _def?: ZodDefinition;
  def?: ZodDefinition;
  shape?: Record<string, ZodLike> | (() => Record<string, ZodLike>);
  description?: string;
  isOptional?: () => boolean;
};

type ZodDefinition = {
  typeName?: string;
  type?: string | ZodLike;
  innerType?: ZodLike;
  schema?: ZodLike;
  out?: ZodLike;
  output?: ZodLike;
  element?: ZodLike;
  getter?: () => ZodLike;
  shape?: Record<string, ZodLike> | (() => Record<string, ZodLike>);
  entries?: Record<string, unknown>;
  values?: unknown[];
  value?: unknown;
  options?: unknown;
  format?: string;
  checks?: unknown[];
  defaultValue?: unknown | (() => unknown);
};

export type DevtoolField = {
  name: string;
  type: string;
  required: boolean;
  relationship: boolean;
  unique: boolean;
  example: unknown;
  timestamp: boolean;
  description?: string;
  values?: unknown[];
};

export type DevtoolEntity = {
  name: string;
  displayName: string;
  searchable: boolean;
  searchFields: string[];
  uniqueFields: string[];
  tags: string[];
  mutuals: DevtoolMutual[];
  fields: DevtoolField[];
  createTemplate: Record<string, unknown>;
};

export type DevtoolMutual = {
  entityType: string;
  fields: string[];
  dataFields: DevtoolField[];
  createTemplate: Record<string, unknown>;
  asEntity?: string;
};

function definition(schema: ZodLike | undefined): ZodDefinition {
  return schema?._def ?? schema?.def ?? {};
}

function typeName(schema: ZodLike | undefined): string {
  const def = definition(schema);
  const raw = def.typeName ?? def.type ?? schema?.constructor?.name ?? '';
  if (typeof raw !== 'string') return '';
  return raw.replace(/^Zod/, '').toLowerCase();
}

function innerSchema(schema: ZodLike): ZodLike | undefined {
  const def = definition(schema);
  return (
    def.innerType ??
    def.schema ??
    // Zod 4 has the type's name here, not an inner schema.
    (typeof def.type === 'string' ? undefined : def.type) ??
    def.out ??
    def.output ??
    def.getter?.()
  );
}

function unwrap(schema: ZodLike): ZodLike {
  let current = schema;
  const seen = new Set<ZodLike>();
  const wrappers = new Set([
    'optional',
    'nullable',
    'default',
    'prefault',
    'nonoptional',
    'catch',
    'branded',
    'readonly',
    'effects',
    'transform',
    'pipeline',
    'pipe',
    'lazy',
  ]);

  while (wrappers.has(typeName(current)) && !seen.has(current)) {
    seen.add(current);
    const inner = innerSchema(current);
    if (!inner || typeof inner !== 'object') break;
    current = inner;
  }
  return current;
}

function shapeOf(schema: ZodLike | undefined): Record<string, ZodLike> {
  if (!schema) return {};
  const unwrapped = unwrap(schema);
  const def = definition(unwrapped);
  const shape = def.shape ?? unwrapped.shape;
  if (typeof shape === 'function') return shape();
  return shape && typeof shape === 'object' ? shape : {};
}

function isOptional(schema: ZodLike): boolean {
  try {
    return schema.isOptional?.() ?? typeName(schema) === 'optional';
  } catch {
    return typeName(schema) === 'optional';
  }
}

function enumValues(schema: ZodLike): unknown[] | undefined {
  const unwrapped = unwrap(schema);
  const def = definition(unwrapped);
  if (Array.isArray(def.values)) return def.values;
  if (def.entries && typeof def.entries === 'object') {
    return [...new Set(Object.values(def.entries))];
  }
  if (typeName(unwrapped) === 'literal') {
    const value = def.value ?? def.values?.[0];
    return value === undefined ? undefined : [value];
  }
  return undefined;
}

function checkKinds(schema: ZodLike): string[] {
  const { format, checks = [] } = definition(unwrap(schema));
  // `z.email()` is a check itself; `z.string().email()` holds one.
  return [{ format }, ...checks].flatMap((check) => {
    const value = check as {
      kind?: string;
      format?: string;
      _zod?: { def?: { check?: string; format?: string } };
    };
    return [
      value.kind,
      value.format,
      value._zod?.def?.check,
      value._zod?.def?.format,
    ].filter((kind): kind is string => typeof kind === 'string');
  });
}

function hasTimestampName(fieldName: string): boolean {
  return (
    /(?:At|_at|-at)$/.test(fieldName) ||
    fieldName.toLowerCase().includes('timestamp')
  );
}

function isTimestamp(fieldName: string, schema: ZodLike): boolean {
  return (
    typeName(unwrap(schema)) === 'date' ||
    checkKinds(schema).some((kind) => kind.includes('datetime')) ||
    hasTimestampName(fieldName)
  );
}

function describeType(schema: ZodLike): string {
  const unwrapped = unwrap(schema);
  const name = typeName(unwrapped);
  const def = definition(unwrapped);

  if (name === 'array') {
    const item = def.element ?? def.type;
    return `${item && typeof item === 'object' ? describeType(item) : 'unknown'}[]`;
  }
  if (name === 'enum' || name === 'nativeenum' || name === 'literal') {
    return (
      enumValues(unwrapped)
        ?.map((value) => JSON.stringify(value))
        .join(' | ') ?? 'enum'
    );
  }
  if (name === 'union' || name === 'discriminatedunion') {
    const options = Array.isArray(def.options)
      ? (def.options as ZodLike[])
      : def.options &&
          typeof (def.options as { values?: unknown }).values === 'function'
        ? ([
            ...(def.options as { values: () => Iterable<ZodLike> }).values(),
          ] as ZodLike[])
        : [];
    return options.length
      ? options.map((option: ZodLike) => describeType(option)).join(' | ')
      : 'union';
  }
  if (name === 'record' || name === 'map') return 'object';
  if (name === 'object') return 'object';
  if (name === 'date') return 'date';
  if (name === 'boolean' || name === 'number' || name === 'bigint') return name;
  if (name === 'null') return 'null';
  if (name === 'any' || name === 'unknown') return 'unknown';
  return name || 'unknown';
}

function stringExample(fieldName: string, schema: ZodLike): string {
  const lowerName = fieldName.toLowerCase();
  const compactName = lowerName.replaceAll(/[-_]/g, '');
  const kinds = checkKinds(schema);

  if (kinds.some((kind) => kind.includes('email'))) {
    return 'example@example.com';
  }
  if (
    kinds.some((kind) => kind.includes('datetime')) ||
    hasTimestampName(fieldName)
  ) {
    return new Date().toISOString();
  }
  if (
    kinds.some((kind) => kind === 'date') ||
    /(?:Date|_date|-date)$/.test(fieldName)
  ) {
    return new Date().toISOString().slice(0, 10);
  }
  if (kinds.some((kind) => kind.includes('url'))) {
    return 'https://example.com';
  }
  if (lowerName.includes('email')) return 'example@example.com';
  if (lowerName.endsWith('id')) return 'example-id';
  if (
    compactName.includes('organisationname') ||
    compactName.includes('organizationname') ||
    compactName.includes('companyname') ||
    compactName.includes('businessname')
  ) {
    return 'Example Organisation';
  }
  if (compactName.includes('firstname') || compactName.includes('givenname')) {
    return 'Alex';
  }
  if (
    compactName.includes('lastname') ||
    compactName.includes('familyname') ||
    compactName.includes('surname')
  ) {
    return 'Morgan';
  }
  if (
    compactName.includes('displayname') ||
    compactName.includes('fullname') ||
    compactName.includes('personname') ||
    compactName.includes('contactname') ||
    compactName.includes('playername') ||
    compactName.includes('participantname') ||
    compactName.includes('membername') ||
    compactName.includes('guardianname')
  ) {
    return 'Alex Morgan';
  }
  if (
    compactName.includes('phone') ||
    compactName.includes('telephone') ||
    compactName.includes('mobile')
  ) {
    return '+1 202-555-0147';
  }
  if (lowerName.includes('name')) return 'Example name';
  return `Example ${fieldName}`;
}

function exampleValue(fieldName: string, schema: ZodLike): unknown {
  const originalDef = definition(schema);
  if (typeName(schema) === 'default') {
    const defaultValue = originalDef.defaultValue;
    return typeof defaultValue === 'function' ? defaultValue() : defaultValue;
  }

  const unwrapped = unwrap(schema);
  const def = definition(unwrapped);
  const name = typeName(unwrapped);
  const values = enumValues(unwrapped);
  if (values?.length) return values[0];

  if (name === 'string') return stringExample(fieldName, unwrapped);
  if (name === 'number') return 0;
  if (name === 'bigint') return 0;
  if (name === 'boolean') return false;
  if (name === 'date') return new Date().toISOString();
  if (name === 'array') return [];
  if (name === 'object') {
    return Object.fromEntries(
      Object.entries(shapeOf(unwrapped))
        .filter(([, child]) => !isOptional(child))
        .map(([childName, child]) => [
          childName,
          exampleValue(childName, child),
        ]),
    );
  }
  if (name === 'record' || name === 'map') return {};
  if (name === 'tuple') return [];
  if (name === 'union') {
    const option = Array.isArray(def.options)
      ? (def.options[0] as ZodLike | undefined)
      : undefined;
    return option ? exampleValue(fieldName, option) : null;
  }
  return null;
}

function fieldsMetadata(
  shape: Record<string, ZodLike>,
  relationshipFields = new Set<string>(),
  uniqueFields = new Set<string>(),
) {
  return Object.entries(shape).map(([name, schema]) => ({
    name,
    type: describeType(schema),
    required: !isOptional(schema),
    relationship: relationshipFields.has(name),
    unique: uniqueFields.has(name),
    example: exampleValue(name, schema),
    timestamp: isTimestamp(name, schema),
    ...(schema.description ? { description: schema.description } : {}),
    ...(enumValues(schema) ? { values: enumValues(schema) } : {}),
  }));
}

function templateFor(shape: Record<string, ZodLike>) {
  return Object.fromEntries(
    Object.entries(shape)
      .filter(([, schema]) => !isOptional(schema))
      .map(([name, schema]) => [name, exampleValue(name, schema)]),
  );
}

// A mutual field as a create body has it: IDs, or an ID when it takes one.
const relationField = (
  name: string,
  { one, required }: MutualField,
): DevtoolField => ({
  name,
  type: one ? 'string' : 'string[]',
  required: !!required,
  relationship: true,
  unique: false,
  example: one ? 'example-id' : [],
  timestamp: false,
});

/** `entities`: every config, by name, for the mutuals stored as one of them. */
export function entityMetadata(
  config: AnyEntity,
  entities: Record<string, AnyEntity> = {},
): DevtoolEntity {
  const shape = config.fields as Record<string, ZodLike>;
  const relations = config.mutuals as Record<string, MutualField>;
  const uniqueFields = config.unique.map(String);
  const relationFields = Object.entries(relations).map(([name, relation]) =>
    relationField(name, relation),
  );
  const fields = [
    ...fieldsMetadata(shape, new Set(), new Set(uniqueFields)),
    ...relationFields,
  ];
  const createTemplate = {
    ...templateFor(shape),
    ...Object.fromEntries(
      relationFields
        .filter(({ required }) => required)
        .map(({ name, example }) => [name, example]),
    ),
  };
  const searchFields = (config.search?.fields ?? []).map(({ field }) =>
    String(field),
  );
  const mutuals = Object.entries(relations).map(([field, relation]) => {
    const { target, mutual: link } = relation;
    const dataShape = (link ? linkFields(link, entities) : {}) as Record<
      string,
      ZodLike
    >;
    return {
      entityType: String(target),
      fields: [field],
      dataFields: fieldsMetadata(dataShape),
      createTemplate: templateFor(dataShape),
      ...(link?.asEntity && { asEntity: String(link.asEntity) }),
    };
  });

  return {
    name: String(config.name),
    displayName: config.displayName || String(config.name),
    searchable: searchFields.length > 0,
    searchFields,
    uniqueFields,
    tags: Object.keys(config.tags),
    mutuals,
    fields,
    createTemplate,
  };
}
