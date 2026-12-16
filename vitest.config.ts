import { defineConfig } from 'vitest/config'

// The lint tools' own tests (the local rules' corpus, the vendored anti-slop rules, the
// string-width fixer on a real file): slow, so only `bun run test:lint` runs them (`lint`).
const lintToolGlobs = [
  '**/*.lint.test.ts',
  'eslint-local-rules/**/*.test.js',
  'tools/oxlint/*.test.js'
]

export default defineConfig({
  // Shared by both projects (`extends: true`).
  test: {
    environment: 'node',
    exclude: [
      '**/node_modules/**',
      'dist/**',
      'tools/oxlint/anti-slop/**',
      'eslint-local-rules/fixtures/**'
    ],
    testTimeout: 30000,
    projects: [
      {
        extends: true,
        test: {
          // Under Bun (`bun run test`), as the service runs: Bun runs Vitest's worker threads, not
          // its default forked children (AGENTS.md, TESTS).
          name: 'unit',
          pool: 'threads',
          include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/*.lint.test.ts'],
          unstubGlobals: true,
          unstubEnvs: true,
          restoreMocks: true
        }
      },
      {
        extends: true,
        test: {
          // Under Node 24 (`bun run test:lint`): the vendored anti-slop suites are Node's own
          // RuleTester runs.
          name: 'lint',
          include: lintToolGlobs,
          testTimeout: 120000
        }
      }
    ]
  }
})
