import ts from 'typescript';

/**
 * Places in any source file where Zod 4 behaves differently from Zod 3 and
 * the types may not say so, each as `line: what`. Nothing is changed.
 */
export function zod4Notes(source: string, fileName = 'file.ts'): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const zodNames = new Set<string>();
  // Schemas taken from configs, by their names before and after 2.0.
  let readsConfigs =
    /\b(?:FormSchema|finalSchema|baseSchema|createSchema)\b/.test(source);
  const consts = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const isZod = /^zod(\/|$)/.test(node.moduleSpecifier.text);
      const { name, namedBindings } = node.importClause ?? {};
      if (isZod && name) zodNames.add(name.text);
      if (isZod && namedBindings && ts.isNamespaceImport(namedBindings)) {
        zodNames.add(namedBindings.name.text);
      }
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const { name, propertyName } of namedBindings.elements) {
          const imported = (propertyName ?? name).text;
          if (isZod && imported === 'z') zodNames.add(name.text);
          if (['EntityConfig', 'Schemas'].includes(imported)) {
            readsConfigs = true;
          }
        }
      }
    }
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
  if (!zodNames.size && !readsConfigs) return [];

  const notes: string[] = [];
  const note = (node: ts.Node, what: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    notes.push(`${line + 1}: ${what}`);
  };
  /** The `z.something` a validator starts from, or undefined. */
  const startOf = (node: ts.Expression, seen = 0): string | undefined => {
    if (seen > 50) return undefined;
    if (ts.isIdentifier(node)) {
      const value = consts.get(node.text);
      return value && startOf(value, seen + 1);
    }
    if (ts.isCallExpression(node)) return startOf(node.expression, seen + 1);
    if (!ts.isPropertyAccessExpression(node)) return undefined;
    const on = node.expression;
    return ts.isIdentifier(on) && zodNames.has(on.text)
      ? node.name.text
      : startOf(on, seen + 1);
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      ['required_error', 'invalid_type_error'].includes(node.name.text)
    ) {
      note(node.name, `'${node.name.text}' is ignored. Use 'error'`);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const { name, expression: on } = node.expression;
      const [key] = node.arguments;
      if (
        name.text === 'record' &&
        ts.isIdentifier(on) &&
        zodNames.has(on.text) &&
        key
      ) {
        const start = startOf(key);
        if (node.arguments.length === 1) {
          note(name, 'z.record() needs its key too: z.record(z.string(), …)');
        } else if (
          start === undefined ||
          ['enum', 'nativeEnum', 'literal', 'union'].includes(start)
        ) {
          note(
            name,
            `z.record() ${start === undefined ? `needs every key if ${key.getText(file)} is an enum` : 'with an enum as its key needs every key'}. Use z.partialRecord() when some can be missing`,
          );
        }
      }
      if (name.text === 'required') {
        note(
          name,
          ".required() wraps an optional field: a missing value gets Zod's message, not the field's own",
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return notes;
}
