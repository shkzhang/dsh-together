import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { standardDecoratorPlugin, vitestExecArgv } from '../../vitest.shared.ts'

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url))

export default defineConfig({
  root: repositoryRoot,
  plugins: [
    tsconfigPaths({ projects: [`${repositoryRoot}/tsconfig.base.json`] }),
    standardDecoratorPlugin(),
  ],
  test: {
    include: ['plugins/federated-harness/tests/**/*.spec.ts'],
    execArgv: vitestExecArgv,
    pool: 'forks',
  },
})
