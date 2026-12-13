import { defineConfig, devices } from '@playwright/test'
import { BASE_URL as baseURL, USER_FILE } from './apps/web/src/__tests__/e2e/helpers'
import { E2E_ENV, E2E_PORT, E2E_WORKER_PORT } from './apps/web/src/__tests__/e2e/e2e-env'

export default defineConfig({
  testDir: './apps/web/src/__tests__/e2e',
  testMatch: '*.e2e.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'html',
  globalSetup: './apps/web/src/__tests__/e2e/global-setup.ts',
  globalTeardown: './apps/web/src/__tests__/e2e/global-teardown.ts',

  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  projects: [
    {
      name: 'setup',
      testMatch: /auth\.setup\.ts/,
    },
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        storageState: USER_FILE,
      },
      dependencies: ['setup'],
    },
  ],

  // A server and a worker of their own, beside the development ones
  // (e2e-env.ts), started in this order: the first recreates the database. The
  // server is built rather than run with `next dev`, which runs only once per
  // directory; `next start` warns about the standalone output but serves it.
  webServer: [
    {
      command: [
        'tsx apps/web/src/__tests__/e2e/prepare.ts',
        `pnpm --filter @kukan/web start -p ${E2E_PORT}`,
      ].join(' && '),
      env: E2E_ENV,
      url: baseURL,
      reuseExistingServer: !process.env.CI,
      timeout: 300_000,
    },
    {
      command: 'pnpm --filter @kukan/worker exec tsx src/index.ts',
      env: E2E_ENV,
      url: `http://localhost:${E2E_WORKER_PORT}/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
})
