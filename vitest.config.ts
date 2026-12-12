import { defineConfig } from 'vitest/config'

const TEST_INCLUDE_PATTERNS = ['plugins/*/test/**/*.test.ts', 'tests/integration/**/*.test.ts']

const COVERAGE_REPORTERS = ['text', 'lcov', 'json-summary']
const COVERAGE_INCLUDE_PATTERNS = ['plugins/*/src/**/*.ts']
const COVERAGE_EXCLUDE_PATTERNS = ['**/types.ts', '**/*.d.ts']

const GLOBAL_COVERAGE_THRESHOLDS = {
  lines: 70,
  statements: 70,
  functions: 70,
  branches: 55,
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
