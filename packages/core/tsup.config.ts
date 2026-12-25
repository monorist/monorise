import { defineConfig } from 'tsup';

export default defineConfig({
  // An entry per function besides the package's, split into shared chunks,
  // so a function bundled from its entry carries only what it uses: the
  // analytics SDK clients stay out of every other function, for example.
  entry: ['index.ts', 'handlers/*.ts'],
  format: ['esm'],
  splitting: true,
  dts: true,
  sourcemap: true,
  clean: true,
});
