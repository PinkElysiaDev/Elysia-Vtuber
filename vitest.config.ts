import { defineConfig } from 'vitest/config'

const TEST_INCLUDE_PATTERNS = ['plugins/*/test/**/*.test.ts', 'tests/integration/**/*.test.ts']

const COVERAGE_REPORTERS = ['text', 'lcov', 'json-summary']
const COVERAGE_INCLUDE_PATTERNS = ['plugins/*/src/**/*.ts']
const COVERAGE_EXCLUDE_PATTERNS = ['**/types.ts', '**/*.d.ts']

const GLOBAL_COVERAGE_THRESHOLDS = {
  lines: 75,
  statements: 75,
  functions: 75,
  branches: 65,
  'plugins/plugin-live2d/src/model-validator.ts': {
    lines: 80,
    statements: 80,
    functions: 80,
    branches: 70,
  },
  'plugins/plugin-jukebox/src/ssrf-guard.ts': {
    lines: 80,
    statements: 80,
    functions: 80,
    branches: 70,
  },
}

export default defineConfig({
  test: {
    include: TEST_INCLUDE_PATTERNS,
    environment: 'node',
    passWithNoTests: false,
    coverage: {
      provider: 'v8',
      reporter: COVERAGE_REPORTERS,
      include: COVERAGE_INCLUDE_PATTERNS,
      exclude: COVERAGE_EXCLUDE_PATTERNS,
      thresholds: GLOBAL_COVERAGE_THRESHOLDS,
    },
  },
})
