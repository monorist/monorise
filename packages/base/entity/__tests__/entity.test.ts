import { describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import {
  checkRules,
  defineEntity,
  defineMutual,
  deriveSchemas,
  fillDefaults,
  mutual,
  mutualDataSchema,
  planChange,
  validateEntities,
  withRules,
} from '..';
import { entities, project, projectMember, team, user } from './configs';

const { stored, create, update, serverCreate, serverUpdate } =
  deriveSchemas(project);
const body = { name: 'Apollo', code: 'APL', team: 't1' };
const problems = (schema: z.ZodType, value: unknown) =>
  schema.safeParse(value).error?.issues.map(({ code, path, message }) => ({
    code,
    path: path.join('.'),
    message,
  })) ?? [];
const text = z.object({ a: z.string() });

describe('create', () => {
  it('fills in defaults', () => {
    expect(create.parse(body)).toEqual({
      ...body,
      status: 'draft',
      revision: 0,
    });
  });

  it('needs required fields and mutual fields', () => {
    expect(problems(create, {}).map(({ path }) => path)).toEqual([
      'name',
      'code',
      'team',
    ]);
    expect(problems(create, { ...body, team: null })).toHaveLength(1);
    expect(problems(create, { ...body, members: [] })).toMatchObject([
      { code: 'too_small', path: 'members' },
    ]);
  });

  it('refuses unknown and serverOnly keys', () => {
    expect(
      problems(create, { ...body, nmae: 'x', taskCount: 2 }),
    ).toMatchObject([{ code: 'unrecognized_keys' }]);
    expect(serverCreate.parse({ ...body, taskCount: 2 })).toMatchObject({
      taskCount: 2,
    });
  });

  it('checks rules, for Core services too', () => {
    const dates = { startDate: '2026-02-01', endDate: '2026-01-01' };
    for (const schema of [create, serverCreate]) {
      expect(
        problems(schema, { ...body, ...dates, status: 'published' }),
      ).toEqual([
        {
          code: 'custom',
          path: 'endDate',
          message: 'endDate is before startDate',
        },
        {
          code: 'custom',
          path: 'status',
          message: 'A project is created as a draft',
        },
      ]);
    }
  });

  it('takes a mutual as an ID, or with data when the mutual has some', () => {
    const members = ['u1', { id: 'u2', data: { role: 'editor' } }];
    expect(create.parse({ ...body, members })).toMatchObject({ members });
    expect(
      problems(create, {
        ...body,
        members: [{ id: 'u2', data: { rol: 'x' } }],
      }),
    ).toHaveLength(1);
    // A mutual with no data of its own takes an ID in either form.
    for (const team of ['t1', { id: 't1' }, { id: 't1', data: {} }]) {
      expect(problems(create, { ...body, team })).toEqual([]);
    }
    expect(
      problems(create, { ...body, team: { id: 't1', data: { role: 'x' } } }),
    ).toHaveLength(1);
  });
});

describe('update', () => {
  it('writes only what is sent', () => {
    expect(update.parse({ endDate: '2026-03-01' })).toEqual({
      endDate: '2026-03-01',
    });
    expect(update.parse({})).toEqual({});
  });

  it('leaves defaults out at any depth of wrappers', () => {
    const text = z.string();
    const entity = defineEntity('wrapped', {
      fields: {
        plain: text.default('x'),
        optional: text.default('x').optional(),
        nullable: text.default('x').nullable().optional(),
        prefault: text.prefault('x'),
        readonly: text.default('x').readonly(),
        caught: text.catch('x'),
        piped: text.default('x').pipe(text),
        nested: z.object({ a: text.default('x') }).optional(),
      },
    });
    const { update } = deriveSchemas(entity);
    expect(update.parse({})).toEqual({});
    // A nested value is replaced whole, so its own defaults apply.
    expect(update.parse({ nested: {}, nullable: null })).toEqual({
      nested: { a: 'x' },
      nullable: null,
    });
    expect(problems(update, { caught: 1 })).toHaveLength(1);
  });

  it('keeps refinements added around a default', () => {
    const entity = defineEntity('refined', {
      fields: {
        a: z
          .string()
          .default('x')
          .refine((value) => value !== 'no'),
      },
    });
    const { update } = deriveSchemas(entity);
    expect(problems(update, { a: 'no' })).toHaveLength(1);
    expect(update.parse({ a: 'yes' })).toEqual({ a: 'yes' });
  });

  it('refuses unknown and serverOnly keys', () => {
    expect(problems(update, { nmae: 'x' })).toHaveLength(1);
    expect(problems(update, { taskCount: 2 })).toHaveLength(1);
    expect(serverUpdate.parse({ taskCount: 2 })).toEqual({ taskCount: 2 });
  });

  it("can't clear a required or min mutual field", () => {
    expect(problems(update, { team: null })).toHaveLength(1);
    expect(problems(update, { members: [] })).toHaveLength(1);
  });

  it('clears an optional one', () => {
    const { update } = deriveSchemas(
      defineEntity('desk', {
        fields: {},
        mutuals: { seat: mutual('user', { one: true }) },
      }),
    );
    expect(update.parse({ seat: null })).toEqual({ seat: null });
  });
});

describe('planChange', () => {
  it('needs nothing when no rule is touched', () => {
    expect(planChange(project, 'update', ['code'])).toEqual({
      rules: [],
      needs: [],
    });
  });

  it('needs the fields of a check rule that the change leaves out', () => {
    expect(planChange(project, 'update', ['endDate'])).toEqual({
      rules: ['endAfterStart'],
      needs: ['startDate'],
    });
    expect(
      planChange(project, 'update', ['startDate', 'endDate']).needs,
    ).toEqual([]);
  });

  it('needs every field of a change rule', () => {
    expect(planChange(project, 'update', ['name', 'revision'])).toEqual({
      rules: ['renameBumpsRevision'],
      needs: ['name', 'revision'],
    });
  });

  it('plans adjustments unless a rule opts out', () => {
    const counter = defineEntity('counter', {
      fields: { used: z.number(), limit: z.number() },
      rules: {
        withinLimit: {
          fields: ['used', 'limit'],
          check: ({ used = 0, limit = 0 }) => used <= limit,
          message: 'over the limit',
        },
        notOnAdjust: {
          fields: ['used'],
          on: ['create', 'update'],
          check: () => true,
          message: '',
        },
      },
    });
    expect(planChange(counter, 'adjust', ['used'])).toEqual({
      rules: ['withinLimit'],
      needs: ['used', 'limit'],
    });
  });
});

describe('checkRules', () => {
  it('compares the change with what was stored', () => {
    const prev = { name: 'Apollo', revision: 1 };
    const check = (next: Record<string, unknown>) =>
      checkRules(project, 'update', { prev, next: { ...prev, ...next } });
    expect(check({ name: 'Zeus', revision: 2 })).toEqual([]);
    expect(check({ name: 'Zeus' })).toEqual([
      {
        code: 'custom',
        message: 'Renaming a project must bump its revision',
        path: ['revision'],
        params: { rule: 'renameBumpsRevision' },
      },
    ]);
  });

  it('gives a rule only the fields it declares', () => {
    const check = vi.fn(() => true);
    const entity = defineEntity('seen', {
      fields: { a: z.string(), b: z.string() },
      rules: { onlyA: { fields: ['a'], check, message: '' } },
    });
    checkRules(entity, 'create', { next: { a: '1', b: '2' } });
    expect(check).toHaveBeenCalledWith({ a: '1' });
  });

  it('refuses the write when a rule throws', () => {
    const error = new Error('bug');
    const entity = defineEntity('thrower', {
      fields: { a: z.string() },
      rules: {
        broken: {
          fields: ['a'],
          check: () => {
            throw error;
          },
          message: 'broken',
        },
      },
    });
    const onThrow = vi.fn();
    expect(
      checkRules(entity, 'create', { next: { a: '1' } }, { onThrow }),
    ).toMatchObject([{ message: 'broken', params: { rule: 'broken' } }]);
    expect(onThrow).toHaveBeenCalledWith('broken', error);
  });
});

it('withRules adds the rules a form has every field of', () => {
  const form = withRules(
    project,
    stored.pick({ startDate: true, endDate: true }),
  );
  expect(
    problems(form, { startDate: '2026-02-01', endDate: '2026-01-01' }),
  ).toHaveLength(1);
  const one = withRules(project, stored.pick({ endDate: true }));
  expect(problems(one, { endDate: '2026-01-01' })).toEqual([]);
});

it('fillDefaults adds only the defaults that are missing', () => {
  const data = { name: '', status: 'published', extra: 1 };
  expect(fillDefaults(project, data)).toEqual({
    ...data,
    revision: 0,
    taskCount: 0,
  });
  const complete = { status: 'draft', revision: 1, taskCount: 1 };
  expect(fillDefaults(project, complete)).toBe(complete);
});

describe('defineEntity', () => {
  const define =
    (def: Record<string, unknown>, name = 'project') =>
    () =>
      defineEntity(name, { fields: { a: z.string() }, ...def } as never);
  const rule = { fields: ['a'], check: () => true, message: '' };

  it.each([
    ['a bad name', define({}, 'Project'), /lower-kebab-case/],
    [
      'a reserved field',
      define({ fields: { entityId: z.string() } }),
      /kept by monorise/,
    ],
    [
      'an unknown unique field',
      define({ unique: ['b'] }),
      /'unique' names unknown field 'b'/,
    ],
    [
      'an unknown search field',
      define({ search: ['b'] }),
      /'search' names unknown field/,
    ],
    ['an empty search', define({ search: [] }), /at least one field/],
    [
      'bad search settings',
      define({ search: { fields: ['a'], maxWords: 0 } }),
      /maxWords/,
    ],
    [
      'a mutual field named as a field',
      define({ mutuals: { a: mutual('user') } }),
      /both a field and a mutual field/,
    ],
    [
      'two mutual fields to one entity',
      define({ mutuals: { b: mutual('user'), c: mutual('user') } }),
      /have one mutual/,
    ],
    [
      "a mutual that isn't its own",
      define({ mutuals: { b: mutual(projectMember) } }, 'team'),
      /between 'project' and 'user'/,
    ],
    [
      'a rule without fields',
      define({ rules: { r: { ...rule, fields: [] } } }),
      /at least one field/,
    ],
    [
      'a rule with both kinds',
      define({ rules: { r: { ...rule, change: () => true } } }),
      /either 'check' or 'change'/,
    ],
    [
      'a rule reporting elsewhere',
      define({ rules: { r: { ...rule, path: 'b' } } }),
      /not one of its fields/,
    ],
    [
      'a tree into no mutual field',
      define({
        trees: [
          { mutualField: 'b', targetEntityType: 'user', entityPaths: [] },
        ],
      }),
      /unknown mutual field 'b'/,
    ],
  ])('refuses %s', (_name, run, message) => {
    expect(run).toThrow(message);
  });

  it("takes a mutual's other end as the target, from both sides", () => {
    expect(project.mutuals.members.target).toBe('user');
    const other = defineEntity('user', {
      fields: {},
      mutuals: { projects: mutual(projectMember) },
    });
    expect(other.mutuals.projects.target).toBe('project');
  });
});

describe('mutuals', () => {
  it("can't have both data and asEntity", () => {
    expect(() =>
      defineMutual({
        name: 'a-b',
        between: ['a', 'b'],
        data: text,
        asEntity: 'c',
      }),
    ).toThrow(/can't both be set/);
  });

  it('take their data from the asEntity entity', () => {
    const link = defineMutual({
      name: 'a-b',
      between: ['a', 'b'],
      asEntity: 'team',
    });
    expect(mutualDataSchema(link, entities).parse({ name: 'x' })).toEqual({
      name: 'x',
    });
    expect(() => mutualDataSchema(link, {})).toThrow(/unknown entity 'team'/);
    expect(mutualDataSchema(projectMember, entities).parse({})).toEqual({
      role: 'viewer',
    });
  });

  it('explain an undefined mutual', () => {
    expect(() => mutual(undefined as never)).toThrow(/circular import/);
  });
});

describe('validateEntities', () => {
  it('passes valid configs', () => {
    expect(validateEntities(entities)).toEqual([]);
  });

  it('finds unknown entities', () => {
    expect(validateEntities({ project, user })).toEqual([
      "entity 'project', mutual field 'team': unknown entity 'team'",
    ]);
  });

  it('refuses two different mutuals for one pair', () => {
    const plain = defineEntity('user', {
      fields: {},
      mutuals: { projects: mutual('project') },
    });
    expect(validateEntities({ project, team, user: plain })).toMatchObject([
      expect.stringMatching(/link the same two entities in different ways/),
    ]);
  });

  it('refuses values that change type or are not JSON', () => {
    const fields = {
      trimmed: z.string().trim(),
      coerced: z.coerce.number(),
      defaulted: z.object({ a: z.string().default('x') }).default({ a: 'y' }),
      date: z.date(),
      length: z.string().transform((value) => value.length),
      codec: z.codec(z.string(), z.number(), {
        decode: Number,
        encode: String,
      }),
    };
    const errors = validateEntities({ odd: defineEntity('odd', { fields }) });
    expect(errors.map((error) => error.match(/field '(\w+)'/)?.[1])).toEqual([
      'date',
      'length',
      'codec',
    ]);
  });
});

describe('configs with unusual schemas', () => {
  const only = (field: z.ZodType, options = {}) =>
    defineEntity('thing', { fields: { field }, ...options } as never);

  it.each([
    ['a lazy field', z.lazy(() => z.string().default('x'))],
    ['a union', z.union([z.string().default('x'), z.number()])],
    ['a preprocessed field', z.preprocess((v) => v, z.string().default('x'))],
    [
      'an overwritten one',
      z
        .string()
        .optional()
        .overwrite((v) => v ?? 'x'),
    ],
  ])('fills no default in on an update for %s', (_what, field) => {
    expect(deriveSchemas(only(field)).update.parse({})).toEqual({});
  });

  it("doesn't make a value of a missing coerced field", () => {
    expect(fillDefaults(only(z.coerce.string()), {})).toEqual({});
  });

  it('refuses names that every object has', () => {
    expect(() =>
      defineEntity('thing', { fields: { constructor: z.string() } } as never),
    ).toThrow('constructor');
  });

  it('refuses a check over the whole of a mutual’s data', () => {
    expect(() =>
      defineMutual({
        name: 'a-b',
        between: ['a', 'b'],
        data: z
          .object({ from: z.number(), to: z.number() })
          .refine(({ from, to }) => from <= to),
      }),
    ).toThrow();
  });

  it('refuses a rule that answers with a promise', () => {
    const entity = defineEntity('thing', {
      fields: { field: z.string() },
      rules: {
        later: {
          fields: ['field'],
          check: (async () => false) as never,
          message: 'no',
        },
      },
    });
    expect(checkRules(entity, 'create', { next: { field: 'a' } })).toHaveLength(
      1,
    );
  });

  it('reports an async check, and keeps a pipe that narrows the same type', () => {
    expect(
      validateEntities({
        thing: only(
          z
            .string()
            .optional()
            .refine(async () => true),
        ),
      }),
    ).not.toEqual([]);
    expect(
      validateEntities({ thing: only(z.string().trim().pipe(z.email())) }),
    ).toEqual([]);
  });
});

it('an update refuses a value that a create would replace with its .catch()', () => {
  const { create, update } = deriveSchemas(
    defineEntity('note', { fields: { size: z.number().catch(1) } }),
  );
  expect(create.parse({ size: 'big' } as never)).toEqual({ size: 1 });
  expect(update.safeParse({ size: 'big' } as never).success).toBe(false);
  expect(update.parse({})).toEqual({});
});

describe("a mutual field's limits", () => {
  const { create, update } = deriveSchemas(
    defineEntity('team', {
      fields: {},
      mutuals: { ids: mutual('user', { min: 1, max: 2 }) },
    }),
  );
  it.each([
    [[], false],
    [['a'], true],
    [['a', { id: 'b' }], true],
    [['a', 'b', 'c'], false],
  ])('hold for a create and an update: %j', (ids, isValid) => {
    expect(create.safeParse({ ids }).success).toBe(isValid);
    expect(update.safeParse({ ids }).success).toBe(isValid);
  });

  it.each([
    [{ one: true, min: 1 }, /'one' and 'min' can't both be set/],
    [{ one: true, max: 1 }, /'one' and 'max' can't both be set/],
    [{ min: 2, max: 1 }, /'min' \(2\) is more than 'max' \(1\)/],
    [{ max: -1 }, /'max' must be a whole number/],
    [{ min: 0.5 }, /'min' must be a whole number/],
  ])('refuses %j', (options, message) => {
    expect(() => mutual('user', options)).toThrow(message);
  });
});
