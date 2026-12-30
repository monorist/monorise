import ts from 'typescript';

/**
 * Rewrites a project's entity configs from `createEntityConfig` and
 * `createMutualConfig` to `defineEntity` and `defineMutual`.
 *
 * What it can't tell the meaning of, it leaves out and marks with a
 * `TODO(monorise v2)` comment that holds the old code: a guess that compiles
 * would be harder to find.
 */

const TODO = 'TODO(monorise v2)';

export type CodemodResult = {
  code: string;
  /** Each thing left to do by hand, as `line: what`. */
  todos: string[];
  changed: boolean;
};

type Props = Map<string, ts.Expression>;
type Field = {
  code: string;
  /** What to check by hand, marked once the field is written. */
  notes: { node: ts.Node; what: string }[];
};
type FieldMap = Map<string, Field>;
/** Whether the file declares or imports something of this name. */
const declaresName = (file: ts.SourceFile, name: string) => {
  let isFound = false;
  const visit = (node: ts.Node) => {
    isFound ||=
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isImportClause(node) ||
        ts.isImportSpecifier(node) ||
        ts.isNamespaceImport(node)) &&
      !!node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === name;
    if (!isFound) ts.forEachChild(node, visit);
  };
  visit(file);
  return isFound;
};

type Limits = { min: number; max?: number };
type ListChecks = {
  /** What `.min()`, `.max()` and `.length()` said. Zod 3 holds a list to all three. */
  atLeast?: number;
  atMost?: number;
  exact?: number;
  /** What else it did, which a mutual field can't. */
  lost: string[];
  /** Whether that's everything it did. */
  isWhole: boolean;
};

/** Whether a validator takes a missing value. */
type Presence = 'required' | 'optional' | 'default' | 'unknown';

const kebab = (name: string) => name.toLowerCase().replace(/_/g, '-');

const strip = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) ||
  ts.isParenthesizedExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node)
    ? strip(node.expression)
    : node;

export function codemodV2(
  source: string,
  fileName = 'config.ts',
): CodemodResult {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  /** The comments above each field, by its name and code. */
  const fieldComments = new Map<string, string>();
  const consts = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      consts.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);

  // What this file calls the names it imports.
  const configCalls = new Map([
    ['createEntityConfig', 'entity'],
    ['createMutualConfig', 'mutual'],
  ]);
  const enumNames = new Set(['Entity']);
  const zodNames = new Set(['z']);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const { importClause, moduleSpecifier } = statement;
    const bindings = importClause?.namedBindings;
    const isZod =
      ts.isStringLiteral(moduleSpecifier) &&
      /^zod(\/|$)/.test(moduleSpecifier.text);
    if (isZod && importClause?.name) zodNames.add(importClause.name.text);
    if (!bindings) continue;
    if (!ts.isNamedImports(bindings)) {
      if (isZod) zodNames.add(bindings.name.text);
      continue;
    }
    for (const { name, propertyName } of bindings.elements) {
      const kind = propertyName && configCalls.get(propertyName.text);
      if (kind) configCalls.set(name.text, kind);
      if (propertyName?.text === 'Entity') enumNames.add(name.text);
      if (isZod && propertyName?.text === 'z') zodNames.add(name.text);
    }
  }
  const configCall = (node: ts.Node): string | undefined => {
    if (!ts.isCallExpression(node)) return undefined;
    const fn = node.expression;
    if (ts.isIdentifier(fn)) return configCalls.get(fn.text);
    // From a namespace import.
    return ts.isPropertyAccessExpression(fn)
      ? configCalls.get(fn.name.text)
      : undefined;
  };

  const edits: { start: number; end: number; text: string }[] = [];
  const todos: string[] = [];
  const used = new Set<string>();
  // The file's own `mutual`, which the helper of that name would clash with.
  const isMutualTaken = declaresName(file, 'mutual');
  /** Names in code left in a comment, which whoever finishes it needs. */
  const needed = new Set<string>();

  const text = (node: ts.Node) => node.getText(file);
  /** A comment that marks something to do, without the old code. */
  const mark = (node: ts.Node, what: string) => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
    todos.push(`${line + 1}: ${what}`);
    return `// ${TODO}: ${what}`;
  };
  const marked = (notes: Field['notes']) =>
    notes.map(({ node, what }) => mark(node, what));
  const todo = (node: ts.Node, what: string, old: ts.Node = node) => {
    const visit = (child: ts.Node): void => {
      if (ts.isIdentifier(child)) needed.add(child.text);
      ts.forEachChild(child, visit);
    };
    visit(old);
    const code = text(old)
      .split('\n')
      .map((l) => `// ${l.trim()}`)
      .join('\n');
    return `${mark(node, what)}\n${code}`;
  };

  /** Follows an identifier to its value in this file. */
  const resolve = (node: ts.Expression): ts.Expression => {
    const inner = strip(node);
    const value = ts.isIdentifier(inner) ? consts.get(inner.text) : undefined;
    return value ? resolve(value) : inner;
  };

  // The comments above each property, by its value.
  const comments = new Map<ts.Node, string>();
  const commentsAbove = (node: ts.Node) =>
    (ts.getLeadingCommentRanges(source, node.getFullStart()) ?? [])
      // One on the line of the property before belongs to that one.
      .filter(
        ({ pos }) =>
          source.slice(node.getFullStart(), pos).includes('\n') ||
          node.getFullStart() === 0,
      )
      .map(({ pos, end }) => `${source.slice(pos, end)}\n`)
      .join('');
  /** A property's comments, one after it on its line included. */
  const commentsOf = (node: ts.Node) => {
    const comma = /^\s*,/.exec(source.slice(node.end))?.[0].length ?? 0;
    const after = ts.getTrailingCommentRanges(source, node.end + comma) ?? [];
    return (
      commentsAbove(node) +
      after.map(({ pos, end }) => `${source.slice(pos, end)}\n`).join('')
    );
  };
  const above = (node: ts.Node | undefined) =>
    (node && comments.get(node)) ?? '';

  const propsOf = (node: ts.Expression): Props | undefined => {
    const object = strip(node);
    if (!ts.isObjectLiteralExpression(object)) return undefined;
    const props: Props = new Map();
    for (const prop of object.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const { name } = prop;
        const key = ts.isComputedPropertyName(name)
          ? entityName(name.expression)
          : ts.isIdentifier(name) || ts.isStringLiteralLike(name)
            ? name.text
            : undefined;
        if (key === undefined) return undefined;
        props.set(key, prop.initializer);
        comments.set(prop.initializer, commentsOf(prop));
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        props.set(prop.name.text, prop.name);
        comments.set(prop.name, commentsOf(prop));
      } else {
        return undefined;
      }
    }
    return props;
  };

  /** An entity type written as 'user', Entity.USER, or a const of either. */
  function entityName(node: ts.Expression): string | undefined {
    const value = resolve(node);
    if (ts.isStringLiteralLike(value)) return value.text;
    if (ts.isPropertyAccessExpression(value)) {
      const on = strip(value.expression);
      // Another object's keys say nothing about the names in it.
      if (ts.isIdentifier(on) && enumNames.has(on.text)) {
        return kebab(value.name.text);
      }
      const held = propsOf(resolve(on))?.get(value.name.text);
      return held && entityName(held);
    }
    // A helper that only casts what it's given: `as('user')`.
    if (ts.isCallExpression(value) && value.arguments.length === 1) {
      const fn = resolve(value.expression);
      if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) {
        const body = strip(fn.body);
        const [param] = fn.parameters;
        if (ts.isIdentifier(body) && param && text(param.name) === body.text) {
          return entityName(value.arguments[0]);
        }
      }
    }
    return undefined;
  }

  const callee = (node: ts.Expression) =>
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      ? { method: node.expression.name.text, on: node.expression.expression }
      : undefined;

  const key = (name: string) =>
    /^[A-Za-z_$][\w$]*$/.test(name) ? name : `'${name}'`;

  const parse = (code: string): ts.Expression => {
    const [statement] = ts.createSourceFile(
      'field.ts',
      `(${code})`,
      ts.ScriptTarget.Latest,
      true,
    ).statements;
    return strip((statement as ts.ExpressionStatement).expression);
  };
  const isZod = (node: ts.Expression) => {
    const on = strip(node);
    return ts.isIdentifier(on) && zodNames.has(on.text);
  };

  /** A validator, followed through `someSchema.shape.field` too. */
  const validatorOf = (node: ts.Expression): ts.Expression => {
    const value = resolve(node);
    if (
      ts.isPropertyAccessExpression(value) &&
      ts.isPropertyAccessExpression(value.expression) &&
      value.expression.name.text === 'shape'
    ) {
      const field = fieldsOf(value.expression.expression)?.get(value.name.text);
      if (field) return validatorOf(parse(field.code));
    }
    return value;
  };

  const presenceOf = (node: ts.Expression): Presence => {
    const value = validatorOf(node);
    const call = callee(value);
    if (!call) return 'unknown';
    const { method, on } = call;
    if (['optional', 'nullish'].includes(method)) return 'optional';
    if (isZod(on)) {
      // Takes anything, and `.required()` leaves it so.
      if (['any', 'unknown'].includes(method)) return 'default';
      if (['undefined', 'void'].includes(method)) return 'optional';
      if (method === 'nullable') {
        const [inner] = (value as ts.CallExpression).arguments;
        return inner ? presenceOf(inner) : 'unknown';
      }
      return [
        'lazy',
        'union',
        'preprocess',
        'custom',
        'pipe',
        'instanceof',
        'intersection',
      ].includes(method)
        ? 'unknown'
        : 'required';
    }
    if (['default', 'prefault', 'catch'].includes(method)) return 'default';
    if (method === 'array') return 'required';
    if (['or', 'unwrap', 'removeDefault'].includes(method)) return 'unknown';
    return presenceOf(on);
  };

  /** Whether a default is inside an optional, where Zod 3 never applied it. */
  const hidesDefault = (node: ts.Expression): boolean => {
    const value = validatorOf(node);
    const call = callee(value);
    if (!call) return false;
    const inner = isZod(call.on)
      ? (value as ts.CallExpression).arguments[0]
      : call.on;
    if (!inner || call.method === 'array') return false;
    return ['optional', 'nullish'].includes(call.method)
      ? presenceOf(inner) === 'default' &&
          !/\b(any|unknown)\(\)$/.test(inner.getText())
      : !isZod(call.on) && hidesDefault(inner);
  };

  const optional = ({ code, notes }: Field): Field => ({
    code: presenceOf(parse(code)) === 'optional' ? code : `${code}.optional()`,
    notes,
  });
  const required = (field: Field, node: ts.Node): Field => {
    const { code, notes } = field;
    const bare = code.trim().replace(/\.optional\(\)$/, '');
    if (bare !== code.trim()) return required({ code: bare, notes }, node);
    if (/\.nullish\(\)$/.test(bare)) {
      return { code: bare.replace(/\.nullish\(\)$/, '.nullable()'), notes };
    }
    const presence = presenceOf(parse(code));
    if (presence === 'optional')
      return { code: `${code}.nonoptional()`, notes };
    if (presence !== 'unknown') return field;
    return {
      code,
      notes: [
        ...notes,
        {
          node,
          what: `.required() applied to this: make sure ${oneLine(code)} takes no missing value`,
        },
      ],
    };
  };
  const oneLine = (code: string) => code.replace(/\s*\n\s*/g, ' ');

  /** A validator's code without what says whether it may be left out. */
  const coreOf = (node: ts.Expression): string => {
    const value = validatorOf(node);
    const call = callee(value);
    if (call) {
      const { method, on } = call;
      if (isZod(on)) {
        const [inner] = (value as ts.CallExpression).arguments;
        if (method === 'optional' && inner) return coreOf(inner);
      } else if (['optional', 'default', 'prefault'].includes(method)) {
        return coreOf(on);
      } else if (method === 'nullish') {
        return `${coreOf(on)}.nullable()`;
      }
    }
    return value.getText().replace(/\s/g, '');
  };

  /** Whether a validator takes any ID, as a mutual field does. */
  const isAnyId = (node: ts.Expression): boolean => {
    const value = validatorOf(node);
    const call = callee(value);
    if (!call) return false;
    const { method, on } = call;
    if (isZod(on)) return method === 'string';
    const [arg] = (value as ts.CallExpression).arguments;
    const size = arg && resolve(arg);
    const isKept =
      ['describe', 'nonempty', 'brand'].includes(method) ||
      (method === 'min' &&
        !!size &&
        ts.isNumericLiteral(size) &&
        Number(size.text) <= 1);
    return isKept && isAnyId(on);
  };

  const ownMessage = (message: ts.Node) =>
    `had its own error message, ${oneLine(message.getText())}, which it can't have`;

  /** The error messages an ID's validator has of its own. */
  const messagesOf = (node: ts.Expression): string[] => {
    const value = validatorOf(node);
    const call = callee(value);
    if (!call) return [];
    const { method, on } = call;
    const args = (value as ts.CallExpression).arguments;
    const message = isZod(on) || method === 'nonempty' ? args[0] : args[1];
    return [
      ...(isZod(on) ? [] : messagesOf(on)),
      ...(message && !['describe', 'brand'].includes(method)
        ? [ownMessage(message)]
        : []),
    ];
  };

  /** What an array validator checks. */
  const checksOf = (node: ts.Expression): ListChecks | undefined => {
    const value = validatorOf(node);
    const call = callee(value);
    if (!call) return undefined;
    const { method, on } = call;
    const [arg] = (value as ts.CallExpression).arguments;
    if (method === 'array') {
      const item = isZod(on) ? arg : on;
      const message = (value as ts.CallExpression).arguments[isZod(on) ? 1 : 0];
      const lost =
        item && isAnyId(item)
          ? messagesOf(item)
          : [
              `checked its items as ${item ? oneLine(item.getText()) : 'unknown'}. It now takes any ID: check them in your proxy or your own route`,
            ];
      if (message) lost.push(ownMessage(message));
      return { lost, isWhole: true };
    }
    const noNull =
      'took null, which it now refuses: leave it out to change nothing, or send [] for none';
    if (isZod(on)) {
      const inner =
        ['optional', 'nullable', 'nullish'].includes(method) && arg
          ? checksOf(arg)
          : undefined;
      return inner && method !== 'optional'
        ? { ...inner, lost: [...inner.lost, noNull] }
        : inner;
    }
    const inner = checksOf(on);
    if (!inner) return undefined;
    // `.nonempty(message)`, `.max(1, message)`
    const message = (value as ts.CallExpression).arguments[
      method === 'nonempty' ? 0 : 1
    ];
    if (message && ['nonempty', 'min', 'max', 'length'].includes(method)) {
      inner.lost.push(ownMessage(message));
    }
    if (method === 'nonempty') return { ...inner, atLeast: 1 };
    if (['min', 'max', 'length'].includes(method)) {
      const size = arg && resolve(arg);
      const n =
        size && ts.isNumericLiteral(size) ? Number(size.text) : undefined;
      // Not a number that can be read, or one mutual() refuses.
      const isRead = n !== undefined && Number.isInteger(n);
      const limit = isRead ? n : undefined;
      // One of its own kind replaces an earlier one.
      return {
        ...inner,
        ...(method === 'min' && { atLeast: limit }),
        ...(method === 'max' && { atMost: limit }),
        ...(method === 'length' && { exact: limit }),
        isWhole: inner.isWhole && isRead,
      };
    }
    if (['nullable', 'nullish'].includes(method)) {
      return { ...inner, lost: [...inner.lost, noNull] };
    }
    if (method === 'default') {
      const ids = arg && resolve(arg);
      return ids && ts.isArrayLiteralExpression(ids) && !ids.elements.length
        ? inner
        : {
            ...inner,
            lost: [
              ...inner.lost,
              `had the default ${arg ? oneLine(arg.getText()) : ''}, which it can't have: send the IDs, or add them in your own route`,
            ],
          };
    }
    if (['optional', 'describe', 'readonly', 'brand'].includes(method)) {
      return inner;
    }
    // These add to the list's own limits, which still held.
    return [
      'refine',
      'superRefine',
      'check',
      'transform',
      'pipe',
      'catch',
    ].includes(method)
      ? { ...inner, isWhole: false }
      : undefined;
  };

  /** What an array validator says of its length, and what a mutual field can't. */
  const listOf = (node: ts.Expression) => {
    const checks = checksOf(node);
    if (!checks) return undefined;
    const { atLeast, atMost, exact, lost, isWhole } = checks;
    const maxes = [atMost, exact].filter((n) => n !== undefined);
    return {
      min: Math.max(atLeast ?? 0, exact ?? 0),
      max: maxes.length ? Math.min(...maxes) : undefined,
      lost,
      isWhole,
    };
  };

  const noteFields = (props: Props) => {
    for (const [field, value] of props) {
      const comment = above(value);
      if (comment) fieldComments.set(field, comment);
    }
  };

  const asFields = (props: Props): FieldMap => {
    noteFields(props);
    return new Map(
      [...props].map(([k, v]) => [k, { code: text(v), notes: [] }]),
    );
  };

  /** An object schema's fields, or undefined when it can't be told. */
  const fieldsOf = (node: ts.Expression): FieldMap | undefined => {
    const schema = resolve(node);
    if (!ts.isCallExpression(schema)) return undefined;
    const call = callee(schema);
    if (!call) return undefined;
    const { method, on } = call;
    const arg = schema.arguments[0];

    if (
      ['object', 'strictObject', 'looseObject'].includes(method) &&
      ts.isIdentifier(strip(on))
    ) {
      const props = arg && propsOf(resolve(arg));
      return props && asFields(props);
    }
    const inner = fieldsOf(on);
    if (!inner) return undefined;
    if (method === 'partial' || method === 'required') {
      const mask = arg && propsOf(resolve(arg));
      if (arg && !mask) return undefined;
      const change = (field: Field) =>
        method === 'partial' ? optional(field) : required(field, schema);
      return new Map(
        [...inner].map(([k, v]) => [k, !mask || mask.has(k) ? change(v) : v]),
      );
    }
    if (method === 'extend' || method === 'merge') {
      const more =
        method === 'merge'
          ? arg && fieldsOf(arg)
          : arg &&
            (() => {
              const props = propsOf(resolve(arg));
              return props && asFields(props);
            })();
      return more && new Map([...inner, ...more]);
    }
    if (method === 'pick' || method === 'omit') {
      const props = arg && propsOf(arg);
      return (
        props &&
        new Map(
          [...inner].filter(([k]) => props.has(k) === (method === 'pick')),
        )
      );
    }
    if (['strict', 'strip', 'passthrough', 'loose'].includes(method)) {
      return inner;
    }
    return undefined;
  };

  /** What a schema that couldn't be read says of checks across its fields. */
  const wholeObjectChecks = (nodes: (ts.Expression | undefined)[]): string => {
    const found = new Set<string>();
    let unseen = false;
    const follow = (node: ts.Expression): void => {
      const value = resolve(node);
      const call = callee(value);
      if (!call) {
        unseen = true;
        return;
      }
      if (
        ['refine', 'superRefine', 'check', 'transform'].includes(call.method)
      ) {
        found.add(`.${call.method}()`);
      }
      if (isZod(call.on)) return;
      follow(call.on);
      const [arg] = (value as ts.CallExpression).arguments;
      if (call.method === 'merge' && arg) follow(arg);
    };
    for (const node of nodes) if (node) follow(node);
    if (found.size) {
      return `The whole object has a ${[...found].join(' and a ')}, which is not kept: write it as a rule`;
    }
    return unseen
      ? 'Part is in another file: if it has a check on the whole object, write that as a rule'
      : 'It has no check on the whole object to carry over';
  };

  const isLiteral = (node: ts.Expression): boolean => {
    const value = strip(node);
    if (ts.isObjectLiteralExpression(value)) {
      return value.properties.every(
        (prop) =>
          ts.isPropertyAssignment(prop) &&
          !ts.isComputedPropertyName(prop.name) &&
          isLiteral(prop.initializer),
      );
    }
    if (ts.isArrayLiteralExpression(value)) {
      return value.elements.every(isLiteral);
    }
    if (ts.isPrefixUnaryExpression(value)) {
      return ts.isNumericLiteral(value.operand);
    }
    return (
      ts.isStringLiteralLike(value) ||
      ts.isNumericLiteral(value) ||
      [
        ts.SyntaxKind.TrueKeyword,
        ts.SyntaxKind.FalseKeyword,
        ts.SyntaxKind.NullKeyword,
      ].includes(value.kind)
    );
  };

  /**
   * A mutual field's `data` for a function that takes nothing: its result, when
   * it's always the same, or else the function.
   */
  const dataOf = (node: ts.Expression): string | undefined => {
    const fn = resolve(node);
    if (!ts.isArrowFunction(fn) || fn.parameters.length) return undefined;
    if (ts.isBlock(fn.body)) return undefined;
    const body = strip(fn.body);
    if (!ts.isObjectLiteralExpression(body)) return undefined;
    return isLiteral(body) ? text(body) : `() => (${text(body)})`;
  };

  const lines = (parts: string[]) => parts.map((part) => `${part}\n`).join('');

  const limitsOf = (limits?: Limits) => [
    ...(limits?.min ? [`min: ${limits.min}`] : []),
    ...(limits?.max !== undefined ? [`max: ${limits.max}`] : []),
  ];
  const describe = (limits?: Limits) =>
    limitsOf(limits).join(', ') || 'no limits';

  const relationOf = (
    field: string,
    config: ts.Expression,
    /** Its validator, for a create and for an update. */
    schemas: { create?: Field; update?: Field; unread: boolean },
  ): string => {
    const props = propsOf(resolve(config));
    const type = props?.get('entityType');
    const target = type && entityName(type);
    if (!props || !target)
      return `${todo(config, `mutual field '${field}'`)}\n`;

    const notes: string[] = [];
    const options: string[] = [];
    const schema = schemas.create ?? schemas.update;
    if (schemas.unread) {
      notes.push(
        mark(
          config,
          `couldn't read the validator of mutual field '${field}': add 'required: true', 'min' or 'max' if it had them`,
        ),
      );
    } else if (schema) {
      notes.push(...marked(schema.notes));
      const node = parse(schema.code);
      const presence = presenceOf(node);
      if (presence === 'required') options.push('required: true');

      const list = listOf(node);
      const both = schemas.create && schemas.update;
      const updateNode = both && parse(both.code);
      const onUpdate = updateNode && listOf(updateNode);
      // Each limit a create or an update had, the stricter where both had it.
      const maxes = [list?.max, onUpdate?.max].filter((n) => n !== undefined);
      const strictest = {
        min: Math.max(list?.min ?? 0, onUpdate?.min ?? 0),
        max: maxes.length ? Math.min(...maxes) : undefined,
      };
      const canHold = ({ min, max }: Limits) => max === undefined || min <= max;
      const kept = [strictest, list].find((l) => l && canHold(l));
      options.push(...limitsOf(kept));

      if (list && !canHold(list)) {
        notes.push(
          mark(
            config,
            `mutual field '${field}' had ${describe(list)}, which no list meets: set the limits it needs`,
          ),
        );
      }
      if (schemas.create && !schemas.update) {
        notes.push(
          mark(
            config,
            `an update ignored '${field}', which only createMutualSchema had. It now takes it, with the same limits: refuse it in your proxy if clients shouldn't change it`,
          ),
        );
      } else if (updateNode && describe(onUpdate) !== describe(list)) {
        notes.push(
          mark(
            config,
            `mutual field '${field}' had ${describe(list)} on a create and ${describe(onUpdate)} on an update. It now has ${describe(kept)} on both`,
          ),
        );
      }
      for (const lost of new Set([
        ...(list?.lost ?? []),
        ...(onUpdate?.lost ?? []),
      ])) {
        notes.push(mark(config, `mutual field '${field}' ${lost}`));
      }
      const check = (code: string) =>
        notes.push(
          mark(
            config,
            `check mutual field '${field}' against its old validator, ${oneLine(code)}. mutual() has 'one', 'required', 'min' and 'max'; check anything else in your proxy or your own route`,
          ),
        );
      if (presence === 'unknown' || !list?.isWhole) check(schema.code);
      if (
        both &&
        updateNode &&
        !onUpdate?.isWhole &&
        coreOf(updateNode) !== coreOf(node)
      ) {
        check(both.code);
      }
    } else {
      notes.push(
        mark(
          config,
          `mutual field '${field}' had no validator, so creates and updates ignored it. They now take it: refuse it in your proxy if clients shouldn't send it`,
        ),
      );
    }

    const toIds = props.get('toMutualIds');
    if (toIds) {
      notes.push(
        todo(
          toIds,
          `mutual field '${field}' takes IDs or { id, data } items; send those in place of what toMutualIds read`,
        ),
      );
    }
    const processor = props.get('mutualDataProcessor');
    if (processor) {
      const data = dataOf(processor);
      if (data === undefined) {
        notes.push(
          todo(
            processor,
            `write mutual field '${field}' a data function. It was given (ids, current, …) with the data in current.mutualData. It now gets one object, { id, ids, current, sent, context }, and 'current' is the data itself`,
          ),
        );
      } else if (data.replace(/\s/g, '') !== '{}') {
        options.push(`data: ${data}`);
      }
    }

    const link = props.get('mutual');
    let to = `'${target}'`;
    if (link) {
      to = rewriteWithin(link);
    }
    used.add(isMutualTaken ? 'mutual as mutualOf' : 'mutual');
    return `${notes.map((note) => `${note}\n`).join('')}${key(field)}: ${isMutualTaken ? 'mutualOf' : 'mutual'}(${to}${
      options.length ? `, { ${options.join(', ')} }` : ''
    }),`;
  };

  /** A list of prejoins as trees, with the code in their processors as is. */
  const treesOf = (node: ts.Expression): string | undefined => {
    const list = resolve(node);
    if (!ts.isArrayLiteralExpression(list)) return undefined;
    for (const item of list.elements) {
      const tree = resolve(item);
      if (tree !== strip(item) || !ts.isObjectLiteralExpression(tree)) {
        return undefined;
      }
    }
    return text(list);
  };

  const entityConfig = (call: ts.CallExpression): string | undefined => {
    const props = call.arguments[0] && propsOf(call.arguments[0]);
    const nameNode = props?.get('name');
    if (!props || !nameNode) return undefined;
    const name = entityName(nameNode);
    if (!name) return undefined;

    fieldComments.clear();
    const out: string[] = [];
    const known = new Set(['name']);
    const take = (prop: string) => {
      known.add(prop);
      return props.get(prop);
    };

    const displayName = take('displayName');
    if (displayName)
      out.push(`${above(displayName)}displayName: ${text(displayName)},`);

    // Fields: required when a create requires them.
    const baseNode = take('baseSchema');
    const createNode = take('createSchema');
    const base: FieldMap | undefined = baseNode
      ? fieldsOf(baseNode)
      : new Map();
    const create = createNode ? fieldsOf(createNode) : undefined;
    if (!base || (createNode && !create)) {
      // What the old config made of them.
      const shapes = [baseNode, createNode].flatMap((node) => {
        if (!node) return [];
        const code = text(strip(node));
        return ts.isIdentifier(strip(node))
          ? [`...${code}.shape`]
          : [`...(${code}).shape`];
      });
      out.push(
        mark(
          baseNode ?? createNode ?? call,
          `couldn't read every field of these schemas. ${wholeObjectChecks([baseNode, createNode])}${baseNode && createNode ? '. A field in both now has its create validator on updates too' : ''}`,
        ),
        `fields: { ${shapes.join(', ')} },`,
      );
    } else {
      const fields = new Map(base);
      for (const [field, made] of create ?? []) {
        const updated = base.get(field);
        const differs =
          updated && coreOf(parse(updated.code)) !== coreOf(parse(made.code));
        fields.set(
          field,
          differs
            ? {
                code: made.code,
                notes: [
                  ...made.notes,
                  {
                    node: createNode as ts.Node,
                    what: `an update took '${field}' as ${oneLine(updated.code)}. This one now holds for both`,
                  },
                ],
              }
            : made,
        );
      }
      for (const [field, { code, notes }] of fields) {
        if (hidesDefault(parse(code))) {
          fields.set(field, {
            code,
            notes: [
              ...notes,
              {
                node: createNode ?? baseNode ?? call,
                what: `the default of '${field}' never applied, being optional, and now does. Remove it to keep that`,
              },
            ],
          });
        }
      }
      out.push(
        `${above(baseNode)}${above(createNode)}fields: {\n${lines(
          [...fields].map(
            ([field, { code, notes }]) =>
              `${fieldComments.get(field) ?? ''}${lines(marked(notes))}${
                code === field ? `${field},` : `${key(field)}: ${code},`
              }`,
          ),
        )}},`,
      );
    }

    const unique = take('uniqueFields');
    if (unique) out.push(`${above(unique)}unique: ${text(strip(unique))},`);

    const search = take('search');
    const searchable = take('searchableFields');
    if (search) {
      const parts = propsOf(search);
      const list = parts?.get('fields');
      const names =
        list && ts.isArrayLiteralExpression(strip(list))
          ? (strip(list) as ts.ArrayLiteralExpression).elements.map((item) => {
              const field = propsOf(item)?.get('field');
              return field && propsOf(item)?.size === 1
                ? text(field)
                : undefined;
            })
          : [undefined];
      if (!parts || names.some((field) => field === undefined)) {
        out.push(todo(search, "'search' takes a list of field names"));
      } else if (parts.size === 1) {
        out.push(`${above(search)}search: [${names.join(', ')}],`);
      } else {
        const rest = [...parts].filter(([k]) => k !== 'fields');
        out.push(
          `${above(search)}search: { fields: [${names.join(', ')}], ${rest
            .map(([k, v]) => `${k}: ${text(v)}`)
            .join(', ')} },`,
        );
      }
    } else if (searchable) {
      out.push(
        `// ${TODO}: this now matches the start of each word, not any part of the text`,
        `search: ${text(strip(searchable))},`,
      );
      todos.push(
        `${file.getLineAndCharacterOfPosition(searchable.getStart(file)).line + 1}: 'search' replaces searchableFields: it matches the start of each word, not any part of the text`,
      );
    }

    const mutual = take('mutual');
    if (mutual) {
      const parts = propsOf(resolve(mutual));
      const fields = parts?.get('mutualFields');
      const fieldProps = fields && propsOf(resolve(fields));
      const schemaNode = parts?.get('mutualSchema');
      const createNodeM = parts?.get('createMutualSchema');
      if (!parts || (fields && !fieldProps)) {
        out.push(todo(mutual, "write 'mutuals' for this"));
      } else {
        fieldComments.clear();
        const schema = schemaNode && fieldsOf(schemaNode);
        const createSchema = createNodeM && fieldsOf(createNodeM);
        if (fieldProps?.size) {
          out.push(
            `${above(mutual)}mutuals: {\n${lines(
              [...fieldProps].map(
                ([field, config]) =>
                  above(config) +
                  (fieldComments.get(field) ?? '') +
                  relationOf(field, config, {
                    create: createSchema?.get(field),
                    update: schema?.get(field),
                    // The one a create went by, which may have had this field.
                    unread: !!(createNodeM
                      ? !createSchema || (!createSchema.has(field) && !schema)
                      : schemaNode && !schema),
                  }),
              ),
            )}},`,
          );
        }
        for (const [field, { code }] of new Map([
          ...(schema ?? []),
          ...(createSchema ?? []),
        ])) {
          if (fieldProps?.has(field)) continue;
          out.push(
            mark(
              mutual,
              `'${field}' was in the mutual schema but isn't a mutual field. Add it to 'fields' or to a mutual's data if you need it: ${oneLine(code)}`,
            ),
          );
        }
        const subscribes = parts.get('subscribes');
        if (subscribes) {
          const list = strip(subscribes);
          const names = ts.isArrayLiteralExpression(list)
            ? list.elements.map((item) => {
                const type = propsOf(item)?.get('entityType');
                return type && entityName(type);
              })
            : [undefined];
          out.push(
            names.includes(undefined)
              ? todo(subscribes, "'subscribes' takes a list of entity names")
              : `subscribes: [${names.map((n) => `'${n}'`).join(', ')}],`,
          );
        }
        const trees = parts.get('prejoins');
        if (trees) {
          const code = treesOf(trees);
          out.push(
            code
              ? `${above(trees)}trees: ${code},`
              : todo(trees, "write 'trees' as a list of objects"),
          );
        }
      }
    }

    const effect = take('effect');
    if (effect) out.push(todo(effect, "write this check as named 'rules'"));

    const tags = take('tags');
    if (tags) {
      const list = strip(tags);
      const entries = ts.isArrayLiteralExpression(list)
        ? list.elements.map((item) => {
            const tag = propsOf(item);
            const tagName = tag?.get('name');
            const processor = tag?.get('processor');
            if (!tagName || !processor) return undefined;
            const name = ts.isStringLiteralLike(tagName)
              ? key(tagName.text)
              : `[${text(tagName)}]`;
            return `${commentsAbove(item)}${above(tagName)}${above(processor)}${name}: ${text(processor)},`;
          })
        : [undefined];
      out.push(
        entries.includes(undefined)
          ? todo(tags, "'tags' is an object of functions, by tag name")
          : `${above(tags)}tags: {\n${lines(entries as string[])}},`,
      );
    }

    const ttl = take('ttl');
    if (ttl) {
      const processor = propsOf(ttl)?.get('processor');
      out.push(
        processor
          ? `${above(ttl)}${above(processor)}ttl: ${text(processor)},`
          : todo(ttl, "'ttl' is the function itself"),
      );
    }

    for (const same of ['updateConditions', 'adjustmentConditions']) {
      const value = take(same);
      if (value) out.push(`${above(value)}${same}: ${text(value)},`);
    }
    const constraints = take('adjustmentConstraints');
    if (constraints) {
      out.push(
        todo(
          constraints,
          "write these as the fields' .min() and .max(), or as adjustmentConditions",
        ),
      );
    }
    const legacyWhere = take('allowLegacyWhere');
    if (legacyWhere && strip(legacyWhere).kind !== ts.SyntaxKind.FalseKeyword) {
      out.push(
        todo(
          legacyWhere,
          "'$where' is gone: give each condition clients send a name in 'updateConditions'",
        ),
      );
    }
    const authMethod = take('authMethod');
    if (authMethod) {
      out.push(
        todo(
          authMethod,
          "sign-in is up to your auth library. If emails must stay unique, add 'email' to 'unique', and see the upgrade guide for existing records",
        ),
      );
    }

    for (const [prop, value] of props) {
      if (!known.has(prop)) out.push(todo(value, `unknown option '${prop}'`));
    }

    used.add('defineEntity');
    return `defineEntity('${name}', {\n${lines(out)}})`;
  };

  const mutualConfig = (call: ts.CallExpression): string | undefined => {
    const props = call.arguments[0] && propsOf(call.arguments[0]);
    if (!props) return undefined;
    const entities = props.get('entities');
    const pair =
      entities && ts.isArrayLiteralExpression(strip(entities))
        ? (strip(entities) as ts.ArrayLiteralExpression).elements.map(
            entityName,
          )
        : [];
    const asEntity = props.get('asEntity');
    const out: string[] = [];

    const nameNode = props.get('name');
    out.push(
      nameNode
        ? `${above(nameNode)}name: ${text(nameNode)},`
        : pair.length === 2 && !pair.includes(undefined)
          ? `name: '${pair.join('-')}',`
          : `// ${TODO}: name this mutual\nname: '',`,
    );
    if (entities && above(entities)) out.push(above(entities).trimEnd());
    out.push(
      pair.length === 2 && !pair.includes(undefined)
        ? `between: [${pair.map((n) => `'${n}'`).join(', ')}],`
        : `// ${TODO}: the two entities this mutual connects\nbetween: ['', ''],`,
    );
    if (pair.length !== 2 || pair.includes(undefined)) {
      todos.push(
        `${file.getLineAndCharacterOfPosition(call.getStart(file)).line + 1}: name the two entities this mutual connects`,
      );
    }
    if (asEntity) {
      const target = asEntity && resolve(asEntity);
      const nameOf =
        ts.isCallExpression(target) && target.arguments[0]
          ? propsOf(target.arguments[0])?.get('name')
          : undefined;
      const name = nameOf && entityName(nameOf);
      out.push(
        name
          ? `${above(asEntity)}asEntity: '${name}',`
          : todo(asEntity, "'asEntity' is the entity's name, as a string"),
      );
    } else {
      const data = props.get('mutualDataSchema');
      if (data) out.push(`${above(data)}data: ${text(data)},`);
    }
    used.add('defineMutual');
    return `defineMutual({\n${lines(out)}})`;
  };

  const calls: [ts.CallExpression, string][] = [];
  const rewriteCall = (node: ts.Node): string | undefined => {
    const kind = configCall(node);
    if (kind === 'entity') return entityConfig(node as ts.CallExpression);
    if (kind === 'mutual') return mutualConfig(node as ts.CallExpression);
    return undefined;
  };
  /** An expression with any config call in it rewritten. */
  function rewriteWithin(node: ts.Expression): string {
    return rewriteCall(strip(node)) ?? text(node);
  }

  const visit = (node: ts.Node): void => {
    const rewritten = rewriteCall(node);
    if (rewritten !== undefined) {
      calls.push([node as ts.CallExpression, rewritten]);
      return;
    }
    if (configCall(node)) {
      const name = text((node as ts.CallExpression).expression);
      mark(node, `rewrite this ${name} by hand`);
      used.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!calls.length) return { code: source, todos, changed: false };
  for (const [node, code] of calls) {
    edits.push({ start: node.getStart(file), end: node.end, text: code });
  }

  // The imports: what was added, in place of what's no longer called.
  for (const statement of file.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !statement.importClause?.namedBindings ||
      !ts.isNamedImports(statement.importClause.namedBindings)
    ) {
      continue;
    }
    const { elements } = statement.importClause.namedBindings;
    const old = [...configCalls.keys()];
    if (!elements.some(({ name }) => old.includes(name.text))) continue;
    // Still named elsewhere, such as in ReturnType<typeof ...>.
    const rest = edits
      .reduceRight(
        (code, { start, end }) => code.slice(0, start) + code.slice(end),
        source.slice(0),
      )
      .replace(text(statement), '');
    const kept = elements
      .filter(
        ({ name }) =>
          !old.includes(name.text) ||
          new RegExp(`\\b${name.text}\\b`).test(rest),
      )
      .map((element) => text(element));
    const added = [...used].sort();
    const bindings = statement.importClause.namedBindings;
    const isTypeOnly = statement.importClause.isTypeOnly;
    if (isTypeOnly) continue;
    edits.push({
      start: bindings.getStart(file),
      end: bindings.end,
      text: `{ ${[...new Set([...kept, ...added])].join(', ')} }`,
    });
  }

  let code = source;
  for (const { start, end, text: replacement } of edits.sort(
    (a, b) => b.start - a.start,
  )) {
    code = code.slice(0, start) + replacement + code.slice(end);
  }
  return { code: tidy(code, file, fileName, needed), todos, changed: true };
}

const NEW_CONFIG = /\b(?:defineEntity|defineMutual)\(/;

/** How often each name occurs in the file, in any position. */
const nameCounts = (file: ts.SourceFile): Map<string, number> => {
  const counts = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return counts;
};

/**
 * Removes the constants and imports that only the old config used, such as
 * its schemas, and indents the new one.
 */
function tidy(
  code: string,
  before: ts.SourceFile,
  fileName: string,
  needed: Set<string>,
): string {
  const parse = (source: string) =>
    ts.createSourceFile(
      fileName,
      source,
      ts.ScriptTarget.Latest,
      true,
      before.languageVariant === ts.LanguageVariant.JSX
        ? ts.ScriptKind.TSX
        : ts.ScriptKind.TS,
    );
  const original = nameCounts(before);
  let result = code;
  // What a removed schema's comment says is often about the entity.
  const comments: string[] = [];
  // Removing one can leave another unused, so until none is.
  for (;;) {
    const file = parse(result);
    const counts = nameCounts(file);
    const isLeftOver = (name: ts.Identifier) =>
      counts.get(name.text) === 1 &&
      (original.get(name.text) ?? 0) > 1 &&
      !needed.has(name.text);
    const removed: { start: number; end: number; text: string }[] = [];
    for (const statement of file.statements) {
      const whole = { start: statement.getFullStart(), end: statement.end };
      if (ts.isVariableStatement(statement)) {
        const { declarations } = statement.declarationList;
        if (
          !statement.modifiers?.length &&
          // Read by name from other places, such as a mutual's `asEntity`.
          !NEW_CONFIG.test(statement.getText(file)) &&
          declarations.every(
            ({ name }) => ts.isIdentifier(name) && isLeftOver(name),
          )
        ) {
          comments.push(
            ...(ts.getLeadingCommentRanges(result, whole.start) ?? []).map(
              ({ pos, end }) => result.slice(pos, end),
            ),
          );
          removed.push({ ...whole, text: '' });
        }
        continue;
      }
      if (!ts.isImportDeclaration(statement)) continue;
      const { importClause } = statement;
      const bindings = importClause?.namedBindings;
      if (!importClause) continue;
      if (!bindings) {
        if (importClause.name && isLeftOver(importClause.name)) {
          removed.push({ ...whole, text: '' });
        }
        continue;
      }
      if (!ts.isNamedImports(bindings)) continue;
      const kept = bindings.elements.filter(({ name }) => !isLeftOver(name));
      if (kept.length === bindings.elements.length) continue;
      removed.push(
        !kept.length && importClause.name && !isLeftOver(importClause.name)
          ? { start: importClause.name.end, end: bindings.end, text: '' }
          : kept.length || importClause.name
            ? {
                start: bindings.getStart(file),
                end: bindings.end,
                text: `{ ${kept.map((element) => element.getText(file)).join(', ')} }`,
              }
            : { ...whole, text: '' },
      );
    }
    if (!removed.length) break;
    for (const { start, end, text } of removed.reverse()) {
      result = result.slice(0, start) + text + result.slice(end);
    }
  }
  if (comments.length) {
    const file = parse(result);
    const config = file.statements.find((statement) =>
      NEW_CONFIG.test(statement.getText(file)),
    );
    if (config) {
      const start = config.getStart(file);
      result = `${result.slice(0, start)}${comments.join('\n')}\n${result.slice(start)}`;
    }
  }
  return indent(result.replace(/^\n+/, ''), parse);
}

/** Indents the statements with a new config in them, and leaves the rest. */
function indent(
  code: string,
  parse: (source: string) => ts.SourceFile,
): string {
  const file = parse(code);
  const service = ts.createLanguageService({
    getCompilationSettings: () => ({}),
    getScriptFileNames: () => [file.fileName],
    getScriptVersion: () => '1',
    getScriptSnapshot: (name) =>
      name === file.fileName ? ts.ScriptSnapshot.fromString(code) : undefined,
    getCurrentDirectory: () => '',
    getDefaultLibFileName: () => '',
    fileExists: (name) => name === file.fileName,
    readFile: () => undefined,
  });
  const edits = file.statements
    .filter((statement) => NEW_CONFIG.test(statement.getText(file)))
    .flatMap((statement) =>
      service.getFormattingEditsForRange(
        file.fileName,
        statement.getStart(file),
        statement.end,
        {
          ...ts.getDefaultFormatCodeSettings('\n'),
          indentSize: 2,
          tabSize: 2,
          convertTabsToSpaces: true,
        },
      ),
    )
    .sort((a, b) => b.span.start - a.span.start);
  let result = code;
  for (const { span, newText } of edits) {
    result =
      result.slice(0, span.start) +
      newText +
      result.slice(span.start + span.length);
  }
  return result;
}
