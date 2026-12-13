import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { availableParallelism } from 'node:os'
import { resolve } from 'path'

/**
 * How many integration files run at once.
 *
 * Capped for two reasons, both measured. Each fork holds a pool against its own
 * database, so the count is also a connection budget: uncapped on a 24-core box
 * that was 23 forks a run, and two runs at once hit the server's ceiling and
 * both failed with `sorry, too many clients already` — surfacing as unrelated
 * assertion failures. And more forks was not even faster: 23 ran the API suite
 * in 41.9s against 37.2s at eight, burning 187s of aggregate CPU against 148s,
 * because every fork also drives a Postgres backend.
 */
const INTEGRATION_FORKS = Math.min(Math.max(availableParallelism() - 1, 1), 8)

/**
 * A group of their own, since `maxWorkers` belongs to the group: sharing one
 * with the uncapped unit projects refuses to start. Both in it rather than one
 * each, so the two suites share the budget instead of taking it apiece.
 */
const INTEGRATION_GROUP = 1

/**
 * The API's suites run the queue, but `@kukan/queue` resolves to its `dist`,
 * which coverage does not count. Read from `src` there so it does. Not for the
 * worker: it also reaches the queue through `@kukan/api`'s `dist`, and would
 * load two copies.
 */
const QUEUE_FROM_SOURCE = {
  '@kukan/queue': resolve(import.meta.dirname, 'packages/queue/src'),
}

export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/cdk.out/**', '**/dist/**', '**/.next/**', 'site/**'],
    // Off unless asked for: `pnpm test:coverage`, every project in one run.
    // Measured over the source of every app and package, not only the files a
    // run happened to load, so a module no test reaches counts as uncovered.
    // A package read through another's `dist` (db) is not attributed to its
    // `src` and reads low; the queue is read from `src` (QUEUE_FROM_SOURCE).
    // Under `--project` the patterns are read from that project's root and
    // match nothing, so a filtered run reports none.
    coverage: {
      provider: 'v8',
      include: [
        'apps/*/src/**/*.{ts,tsx}',
        'packages/*/src/**/*.{ts,tsx}',
        'packages/adapters/*/src/**/*.{ts,tsx}',
        'infra/lib/**/*.ts',
      ],
      exclude: ['**/__tests__/**', '**/*.d.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      // A failing run still reports: the figure for the code that did run
      reportOnFailure: true,
      // Not `autoAttachSubprocess`: the query and heavy children run their
      // source through tsx, not vitest's transform, and their V8 ranges merged
      // with this process's put the counts in the wrong places. What they run
      // is counted by tests that call it here (`csv.test.ts`).
    },
    projects: [
      {
        test: {
          name: 'shared',
          root: './packages/shared',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'db-scripts',
          root: './packages/db',
          include: ['scripts/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'tooling',
          root: './eslint-rules',
          include: ['__tests__/**/*.test.js'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'infra',
          root: './infra',
          include: ['lib/**/__tests__/**/*.test.ts'],
          environment: 'node',
          // A CDK synth of the multi-site stage takes 1-1.5s on its own and
          // runs over the 5s default under CPU contention: two unit runs side
          // by side failed it four times out of four, one run passed three
          // times out of three. Raised like `lake` below, for the same reason
          // — these snapshots are the guard on the ADR-041 site layout, and a
          // timeout that passes on rerun would have them ignored. Not higher:
          // a case running long is a sign the asset hashing walks more of the
          // tree than it should (see the .env.example line in .dockerignore).
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'adapter-search',
          root: './packages/adapters/search',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'queue',
          root: './packages/queue',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'vocabulary',
          root: './packages/vocabulary',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'text-analysis',
          root: './packages/text-analysis',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'adapter-ai',
          root: './packages/adapters/ai',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'adapter-storage',
          root: './packages/adapters/storage',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'lake',
          root: './packages/lake',
          include: ['src/__tests__/**/*.test.ts'],
          environment: 'node',
          // The `.ducklake.test.ts` cases drive a real catalog and a real data
          // directory — hundreds of Parquet writes, expiry and compaction — and
          // the whole file runs well inside 5s alone. Under the other projects
          // it does not, and the default turned a slow machine into a failure
          // that passed on rerun. Raised rather than skipped: what these pin is
          // someone else's implementation, so losing them to flakiness would
          // lose the only thing holding the design's measurements. hookTimeout
          // too — the beforeEach does the same real work (instance + ATTACH).
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'worker',
          root: './apps/worker',
          include: ['src/__tests__/**/*.test.ts'],
          exclude: ['src/__tests__/**/*.integration.test.ts'],
          environment: 'node',
          // Raised like `lake` and `infra`: the cases that stream megabytes
          // through a decoder run fast alone, but the weekly coverage run in CI
          // wraps those loops and runs every project at once. One that takes
          // 0.2s took 3.7s with coverage alone, and over 5s in that run.
          testTimeout: 30_000,
        },
        resolve: {
          alias: {
            '@': resolve(import.meta.dirname, 'apps/worker/src'),
          },
        },
      },
      {
        // The worker's raw SQL — the step tracker's parking CTEs, the orphan
        // sweep's reference check — against a real Postgres, in a database of
        // its own so it and the API's suites cannot truncate each other's rows.
        test: {
          name: 'worker-integration',
          root: './apps/worker',
          include: ['src/__tests__/**/*.integration.test.ts'],
          environment: 'node',
          globalSetup: ['src/__tests__/test-helpers/global-setup.ts'],
          setupFiles: ['src/__tests__/test-helpers/setup-integration.ts'],
          pool: 'forks',
          maxWorkers: INTEGRATION_FORKS,
          sequence: { groupOrder: INTEGRATION_GROUP },
        },
        resolve: {
          alias: {
            '@': resolve(import.meta.dirname, 'apps/worker/src'),
          },
        },
      },
      {
        // Migrations against a real Postgres, in a database made empty — the
        // migrated template the other suites copy cannot show what two runners
        // do to a database that still has work to do. Under db-testing rather
        // than db, whose migrations it exercises: db-testing owns the harness
        // and depends on db, so the test could not import it from there.
        test: {
          name: 'migrate-integration',
          root: './packages/db-testing',
          include: ['src/__tests__/**/*.integration.test.ts'],
          environment: 'node',
          globalSetup: ['src/__tests__/test-helpers/global-setup.ts'],
          pool: 'forks',
          maxWorkers: INTEGRATION_FORKS,
          sequence: { groupOrder: INTEGRATION_GROUP },
          // Creating a database and migrating it twice, against a server the
          // rest of the run is already working
          testTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'api-unit',
          root: './packages/api',
          include: ['src/__tests__/**/*.test.ts'],
          exclude: ['src/__tests__/**/*.integration.test.ts'],
          environment: 'node',
        },
        resolve: { alias: QUEUE_FROM_SOURCE },
      },
      {
        test: {
          name: 'api-integration',
          root: './packages/api',
          include: ['src/__tests__/**/*.integration.test.ts'],
          environment: 'node',
          globalSetup: ['src/__tests__/test-helpers/global-setup.ts'],
          setupFiles: ['src/__tests__/test-helpers/setup-integration.ts'],
          pool: 'forks',
          maxWorkers: INTEGRATION_FORKS,
          sequence: { groupOrder: INTEGRATION_GROUP },
          // Raised like `lake` above, for the same reason: the lake services'
          // cases run DuckDB against a real catalog and bucket, and
          // `lake-rebuild` (29 cases) takes 9–13s in CI. A case near 5s went
          // over it twice in a day, on a runner busy with the other jobs, and
          // passed on rerun.
          testTimeout: 30_000,
        },
        resolve: { alias: QUEUE_FROM_SOURCE },
      },
      {
        plugins: [react()],
        test: {
          name: 'web',
          root: './apps/web',
          /**
           * `threads`, not `vmThreads`, and the difference is a module registry
           * per file rather than one carried across them.
           *
           * vmThreads was 44% faster on this suite and the saving was real, but
           * it was paid for with state these files do not survive: a VM context
           * keeps the module cache between files, so file N's unsettled work
           * lands during file N+1 and its DOM is still mounted when N+1 queries
           * for a button. It passed only while the node projects were
           * interleaved between web files, holding both cores long enough for
           * the previous file to quiesce — measured in #634: jsdom alone on two
           * cores failed at any worker count, and passed at 24.
           *
           * That made green a property of the schedule rather than of the
           * suite, and the issue named what would break it: more web test
           * files. A single one did, and `unit` died twice with `Worker exited
           * unexpectedly`, at the same point in the run both times, while
           * develop stayed green.
           *
           * It costs back the time the VM pool saved, and the `unit` job is
           * where that lands — enough to make it the run's ceiling instead of
           * lint and typecheck. Buying it back means running this project in a
           * job of its own, which needs a filter vitest does not have: two
           * negated `--project` flags union rather than intersect, so
           * `!*-integration !web` selects everything. Left to the issue rather
           * than bought with a list of project names that a new project would
           * silently fall off.
           *
           * Not for worker/lake either way — native addons and VM contexts do
           * not mix.
           */
          pool: 'threads',
          /**
           * happy-dom rather than jsdom, because a registry per file is also a
           * DOM per file: what `environment` costs went from 2.56s under the VM
           * pool to 104s of aggregate work here, the second largest bucket in
           * the suite. happy-dom builds one in about half the time and runs the
           * tests themselves faster — 1008 tests pass on either.
           *
           * It implements less of the platform than jsdom does. Nothing under
           * test needed the difference; something added later might, and the
           * failure would name the missing API.
           */
          environment: 'happy-dom',
          globals: true,
          setupFiles: ['./src/__tests__/setup.ts'],
          // A brand's own tests sit beside it (brands/<name>/__tests__)
          include: ['src/**/__tests__/**/*.test.{ts,tsx}', 'brands/*/__tests__/**/*.test.{ts,tsx}'],
        },
        resolve: {
          alias: {
            // Brand resolves to the default brand; must precede '@' so '@/brand/*'
            // is not swallowed by the general '@' → src mapping (ADR-042).
            '@/brand': resolve(import.meta.dirname, 'apps/web/brands/default'),
            '@': resolve(import.meta.dirname, 'apps/web/src'),
            '@kukan/ui': resolve(import.meta.dirname, 'packages/ui/src'),
            '@kukan/shared': resolve(import.meta.dirname, 'packages/shared/src'),
            '@kukan/lake/settled': resolve(import.meta.dirname, 'packages/lake/src/settled'),
            '@kukan/lake/sql': resolve(import.meta.dirname, 'packages/lake/src/sql'),
          },
        },
      },
    ],
  },
})
