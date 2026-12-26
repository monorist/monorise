import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

// A page's reads as the type checker sees them. Every read can be taken apart
// before its `error` is looked at, and checking `error` leaves the data.
const page = `
import type { Entity } from '@monorise/base';
import { type ServerReader } from '../server';

declare const reader: ServerReader;
declare const TEAM: Entity;

export const load = async () => {
  const results = await Promise.all([
    reader.getEntity(TEAM, 't1'),
    reader.getEntityByUniqueField(TEAM, 'slug', 'falcons'),
    reader.getMutual(TEAM, TEAM, 't1', 't2'),
  ]);
  for (const { data, error } of results) {
    const id: string | undefined = data?.entityId;
    const code: string | undefined = error?.code;
  }

  const { data: listed, error: notListed } = await reader.listEntities(TEAM);
  const { data: linked, error: notLinked } = await reader.listMutuals(TEAM, TEAM, 't1');
  const { data: tagged, error: notTagged } = await reader.listTaggedEntities(TEAM, 'open');
  const codes: (string | undefined)[] = [notListed?.code, notLinked?.code, notTagged?.code];
  if (notListed || notLinked || notTagged) return;
  return [listed.entities, linked.mutuals, tagged.entities];
};
`;

it('lets every read be destructured into data and error', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const file = path.join(dir, 'page.ts');
  const options: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (name) => name === file || fileExists(name);
  host.readFile = (name) => (name === file ? page : readFile(name));
  host.getSourceFile = (name, version, ...rest) =>
    name === file
      ? ts.createSourceFile(name, page, version)
      : getSourceFile(name, version, ...rest);

  const program = ts.createProgram([file], options, host);
  const errors = program
    .getSemanticDiagnostics(program.getSourceFile(file))
    .map(({ messageText }) =>
      ts.flattenDiagnosticMessageText(messageText, ' '),
    );
  expect(errors).toEqual([]);
}, 60_000);
