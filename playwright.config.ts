import os from 'node:os'
import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'

const TEST_TIMEOUT_MS = 60_000
const EXPECT_TIMEOUT_MS = 10_000
const CI_RETRIES = 1
const LOCAL_RETRIES = 0
const CI_WORKERS = 1
const LOCAL_WORKERS = 2
const OUTPUT_DIR_NAME = 'elysia-playwright-results'

const isCiEnvironment = Boolean(process.env.CI)

/** Playwright headless Chromium configuration for Layer 3 WebUI & MCP Apps E2E specs. */
export default defineConfig({
  testDir: './tests/e2e',
  outputDir: path.join(os.tmpdir(), OUTPUT_DIR_NAME),
  fullyParallel: false,
  forbidOnly: isCiEnvironment,
  retries: isCiEnvironment ? CI_RETRIES : LOCAL_RETRIES,
  workers: isCiEnvironment ? CI_WORKERS : LOCAL_WORKERS,
  timeout: TEST_TIMEOUT_MS,
  expect: {
    timeout: EXPECT_TIMEOUT_MS,
  },
  reporter: isCiEnvironment ? 'list' : 'line',
  use: {
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
