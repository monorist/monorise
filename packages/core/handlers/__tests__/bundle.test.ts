import path from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

// A function bundled from its entry carries only what it runs, even when the
// app's custom routes import a value from Core's root, as the docs' example
// does with `requires`. Core is marked side-effect free, so the bundler drops
// the processors (and their SDK clients) that only the root re-exports.
const core = path.resolve(__dirname, '../..');

// The SDK clients in a bundle of `source`, resolved from Core's folder.
const sdkClients = async (source: string) => {
  const result = await build({
    stdin: { contents: source, resolveDir: core, loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    metafile: true,
    logLevel: 'silent',
  });
  // What the bundle holds: metafile.inputs also lists files read and then
  // dropped, so count only those with bytes in the output.
  const [output] = Object.values(result.metafile.outputs);
  const clients = new Set<string>();
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    const match = input.match(/@aws-sdk\/client-([a-z-]+)/);
    if (match && bytesInOutput > 0) clients.add(match[1]);
  }
  return clients;
};

describe('a function bundled from its entry', () => {
  it("leaves out the analytics and Lambda clients when routes import from Core's root", async () => {
    const clients = await sdkClients(`
      import { Hono } from 'hono';
      import { requires, StandardError } from './index';
      import { createAppHandler } from './handlers/app';
      const routes = () => new Hono().get('/x', requires('read'), (c) => c.json({ e: StandardError.name }));
      export const handler = createAppHandler({} as never, { routes });
    `);

    for (const client of ['athena', 'firehose', 's3', 'lambda']) {
      expect(clients).not.toContain(client);
    }
    expect(clients).toContain('dynamodb');
  }, 60_000);

  it('keeps the analytics client in an analytics function', async () => {
    const clients = await sdkClients(`
      import { createAnalyticsHandler } from './handlers/analytics';
      export const handler = createAnalyticsHandler({ EntityConfig: {} } as never);
    `);
    expect(clients).toContain('firehose');
    expect(clients).not.toContain('athena');
  }, 60_000);
});
