import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['index.ts', 'server.ts'],
  format: ['esm'],
  dts: false,
  sourcemap: true,
  clean: true,
  external: ['zustand', 'zustand/middleware'],
});
