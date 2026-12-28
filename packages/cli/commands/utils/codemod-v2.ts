import ts from 'typescript';

/**
 * Rewrites a project's entity configs from `createEntityConfig` and
 * `createMutualConfig` to `defineEntity` and `defineLink`.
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
type FieldMap = Map<string, string>;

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

  const edits: { start: number; end: number; text: string }[] = [];
  const todos: string[] = [];
  const used = new Set<string>();
  /** Names in code left in a comment, which whoever finishes it needs. */
  const needed = new Set<string>();

  const text = (node: ts.Node) => node.getText(file);
  const todo = (node: ts.Node, what: string, old: ts.Node = node) => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
    todos.push(`${line + 1}: ${what}`);
    const visit = (child: ts.Node): void => {
      if (ts.isIdentifier(child)) needed.add(child.text);
      ts.forEachChild(child, visit);
    };
    visit(old);
    const code = text(old)
      .split('\n')
      .map((l) => `// ${l.trim()}`)
      .join('\n');
    return `// ${TODO}: ${what}\n${code}`;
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
        comments.set(prop.initializer, commentsAbove(prop));
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        props.set(prop.name.text, prop.name);
        comments.set(prop.name, commentsAbove(prop));
      } else if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name)) {
        return undefined;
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
    if (ts.isPropertyAccessExpression(value)) return kebab(value.name.text);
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

  /** Whether a validator's own text says it may be left out. */
  const isOptional = (code: string) =>
    /\.(optional|nullish|default|prefault|catch)\([^()]*(\([^()]*\)[^()]*)*\)$/.test(
      code.trim(),
    );
  const optional = (code: string) =>
    isOptional(code) ? code : `${code}.optional()`;

  const noteFields = (props: Props) => {
    for (const [field, value] of props) {
      const comment = above(value);
      if (comment) fieldComments.set(field, comment);
    }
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
      if (props) noteFields(props);
      return props && new Map([...props].map(([k, v]) => [k, text(v)]));
    }
    const inner = fieldsOf(on);
    if (!inner) return undefined;
    if (method === 'partial' || method === 'required') {
      const mask = arg && propsOf(resolve(arg));
      if (arg && !mask) return undefined;
      const change =
        method === 'partial'
          ? optional
          : (code: string) => code.replace(/\.optional\(\)$/, '');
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
              if (props) noteFields(props);
              return props && new Map([...props].map(([k, v]) => [k, text(v)]));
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

  /** The one object literal a function returns whatever it's given. */
  const constantResult = (node: ts.Expression): string | undefined => {
    const fn = resolve(node);
    if (!ts.isArrowFunction(fn) || fn.parameters.length) return undefined;
    if (ts.isBlock(fn.body)) return undefined;
    const body = strip(fn.body);
    return ts.isObjectLiteralExpression(body) ? text(body) : undefined;
  };

  const lines = (parts: string[]) => parts.map((part) => `${part}\n`).join('');

  const relationOf = (
    field: string,
    config: ts.Expression,
    schema: string | undefined,
    createSchema: string | undefined,
  ): string => {
    const props = propsOf(resolve(config));
    const type = props?.get('entityType');
    const target = type && entityName(type);
    if (!props || !target) return `${todo(config, `relation '${field}'`)}\n`;

    const notes: string[] = [];
    const options: string[] = [];
    if (createSchema && !isOptional(createSchema)) {
      options.push('required: true');
    } else if (schema && !createSchema && !isOptional(schema)) {
      options.push('required: true');
    }
    const min = /\.(min\((\d+)|nonempty\()/.exec(createSchema ?? schema ?? '');
    if (min) options.push(`min: ${min[2] ?? 1}`);

    if (/\.max\(/.test(createSchema ?? schema ?? '')) {
      notes.push(
        `// ${TODO}: a relation has no 'max'. { one: true } takes at most one, as an ID instead of a list`,
      );
      const line = file.getLineAndCharacterOfPosition(
        config.getStart(file),
      ).line;
      todos.push(
        `${line + 1}: relation '${field}' has no 'max'; { one: true } takes at most one, as an ID instead of a list`,
      );
    }

    const toIds = props.get('toMutualIds');
    if (toIds) {
      notes.push(
        todo(
          toIds,
          `relation '${field}' takes IDs or { id, data } items; send those in place of what toMutualIds read`,
        ),
      );
    }
    const processor = props.get('mutualDataProcessor');
    if (processor) {
      const constant = constantResult(processor);
      if (constant === undefined) {
        notes.push(
          todo(
            processor,
            `write relation '${field}' a data function: ({ id, ids, current, sent, context }) => link data`,
          ),
        );
      } else if (constant.replace(/\s/g, '') !== '{}') {
        options.push(`data: ${constant}`);
      }
    }

    const link = props.get('mutual');
    let to = `'${target}'`;
    if (link) {
      to = rewriteWithin(link);
    }
    used.add('relation');
    return `${notes.map((note) => `${note}\n`).join('')}${key(field)}: relation(${to}${
      options.length ? `, { ${options.join(', ')} }` : ''
    }),`;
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
    const base = baseNode ? fieldsOf(baseNode) : new Map<string, string>();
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
      out.push(`fields: { ${shapes.join(', ')} },`);
    } else {
      const fields = new Map(base);
      for (const [field, code] of create ?? []) fields.set(field, code);
      out.push(
        `${above(baseNode)}${above(createNode)}fields: {\n${lines(
          [...fields].map(
            ([field, code]) =>
              `${fieldComments.get(field) ?? ''}${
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
        out.push(todo(mutual, "write 'relations' for this"));
      } else {
        const schema = schemaNode && fieldsOf(schemaNode);
        const createSchema = createNodeM && fieldsOf(createNodeM);
        if (fieldProps?.size) {
          out.push(
            `${above(mutual)}relations: {\n${lines(
              [...fieldProps].map(
                ([field, config]) =>
                  above(config) +
                  relationOf(
                    field,
                    config,
                    schema?.get(field),
                    createSchema?.get(field),
                  ),
              ),
            )}},`,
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
          out.push(
            `trees: ${text(trees).replace(/\bmutualField\b/g, 'relation')},`,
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
    // Neither has a use: `$where` is gone, and email login is set in
    // monorise.config.ts.
    take('allowLegacyWhere');
    take('authMethod');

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
        ? `name: ${text(nameNode)},`
        : pair.length === 2 && !pair.includes(undefined)
          ? `name: '${pair.join('-')}',`
          : `// ${TODO}: name this link\nname: '',`,
    );
    out.push(
      pair.length === 2 && !pair.includes(undefined)
        ? `between: [${pair.map((n) => `'${n}'`).join(', ')}],`
        : `// ${TODO}: the two entities this links\nbetween: ['', ''],`,
    );
    if (pair.length !== 2 || pair.includes(undefined)) {
      todos.push(
        `${file.getLineAndCharacterOfPosition(call.getStart(file)).line + 1}: name the two entities this links`,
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
          ? `asEntity: '${name}',`
          : todo(asEntity, "'asEntity' is the entity's name, as a string"),
      );
    } else {
      const data = props.get('mutualDataSchema');
      if (data) out.push(`data: ${text(data)},`);
    }
    used.add('defineLink');
    return `defineLink({\n${lines(out)}})`;
  };

  const calls: [ts.CallExpression, string][] = [];
  const rewriteCall = (node: ts.Node): string | undefined => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) {
      return undefined;
    }
    if (node.expression.text === 'createEntityConfig') {
      return entityConfig(node);
    }
    if (node.expression.text === 'createMutualConfig') {
      return mutualConfig(node);
    }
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
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ['createEntityConfig', 'createMutualConfig'].includes(
        node.expression.text,
      )
    ) {
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
      todos.push(`${line + 1}: rewrite this ${node.expression.text} by hand`);
      used.add(node.expression.text);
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
    const old = ['createEntityConfig', 'createMutualConfig'];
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
    const added = ['defineEntity', 'defineLink', 'relation'].filter((name) =>
      used.has(name),
    );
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

const NEW_CONFIG = /\b(?:defineEntity|defineLink)\(/;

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
