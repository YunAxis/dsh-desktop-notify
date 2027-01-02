import { defineConfig } from 'vitest/config'

const ci = process.env.CI === 'true' || process.env.CI === '1'

/**
 * CI runs the full suite on a 2–4 core runner. One worker per file starves the
 * main thread, and a fast test can measure past its timeout while it waits for
 * a slot. Capping the pool fixes that at the cause; a wider per-test timeout
 * keeps a loaded runner from being reported as a hang. Locally both keep the
 * vitest defaults.
 */
// Windows integration suites start PowerShell and compile Add-Type helpers.
// Run them without a competing file on the same small Windows runner.
const ciLimits = ci ? { maxWorkers: process.platform === 'win32' ? 1 : 2, testTimeout: 15_000 } : {}

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    ...ciLimits,
    coverage: {
      provider: 'v8',
      // The written contract is domain line coverage >= 90%. Measuring every
      // layer here would gate UI/IO seams that are covered by their own
      // contract tests; the domain truth tables are the release invariant.
      include: ['src/domain/**/*.ts'],
      reporter: ['text', 'lcov'],
      thresholds: {
        lines: 90,
      },
    },
  },
})
