import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@superagent/core': resolve(import.meta.dirname, 'packages/core/src/index.ts'),
      '@superagent/sources': resolve(import.meta.dirname, 'packages/sources/src/index.ts'),
      '@superagent/executor': resolve(import.meta.dirname, 'packages/executor/src/index.ts'),
      '@superagent/daemon': resolve(import.meta.dirname, 'packages/daemon/src/index.ts'),
      '@superagent/panel': resolve(import.meta.dirname, 'packages/panel/src/index.ts'),
      '@superagent/watchdog': resolve(import.meta.dirname, 'packages/watchdog/src/index.ts'),
      '@superagent/adapter-dsh': resolve(import.meta.dirname, 'packages/adapter-dsh/src/index.ts'),
      '@superagent/adapters-ide': resolve(import.meta.dirname, 'packages/adapters-ide/src/index.ts'),
      '@superagent/cli': resolve(import.meta.dirname, 'packages/cli/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/tests/**/*.spec.ts', 'tests/**/*.spec.ts'],
    testTimeout: 15_000,
  },
})
