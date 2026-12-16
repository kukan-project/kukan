import { defineConfig } from 'tsup'

export default defineConfig({
  // The reconciliation is a second entry rather than a `scripts/` file: the
  // image carries `dist` and production dependencies only, so a script there
  // would have neither a copy in the container nor a `tsx` to run it (ADR-045
  // open issue 1). It is the container that can reach the real bucket.
  //
  // The heavy process is a third (ADR-059), at `dist/heavy/child.js` where the
  // worker looks for it. Dropping the shared lake catalog is a one-off like the
  // reconciliation (ADR-067 §6).
  entry: [
    'src/index.ts',
    'src/reconcile-orphans.ts',
    'src/drop-shared-lake-catalog.ts',
    'src/heavy/child.ts',
  ],
  format: ['esm'],
  target: 'node26',
  platform: 'node',
  // Bundle workspace packages to resolve ESM extensionless imports
  noExternal: [/^@kukan\//],
  // pino uses dynamic require() for Node built-ins — must stay external
  // croner uses Node.js timer APIs — keep external to avoid bundling issues
  // @opensearch-project/opensearch uses CommonJS require('events') etc.
  // @duckdb/node-api (via @kukan/lake) loads a platform-specific .node binding
  // at runtime; bundling it makes esbuild resolve every platform's binary.
  // lindera-wasm-ipadic-nodejs (via @kukan/text-analysis) reads its .wasm
  // beside itself through __dirname, which an ESM bundle has not got (ADR-061).
  external: [
    'pino',
    'pino-pretty',
    'croner',
    '@opensearch-project/opensearch',
    /^@duckdb\/node-/,
    'lindera-wasm-ipadic-nodejs',
  ],
  splitting: false,
  clean: true,
  sourcemap: true,
})
