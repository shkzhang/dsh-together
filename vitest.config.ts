import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { standardDecoratorPlugin, vitestExecArgv } from '../../vitest.shared.ts'

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url))

const pluginRoot = relative(repositoryRoot, fileURLToPath(new URL('.', import.meta.url))).replaceAll('\\', '/')

export default defineConfig({
  root: repositoryRoot,
  plugins: [
    tsconfigPaths({ projects: [`${repositoryRoot}/tsconfig.base.json`] }),
    standardDecoratorPlugin(),
  ],
  test: {
    include: [`${pluginRoot}/tests/**/*.spec.ts`],
    execArgv: vitestExecArgv,
    pool: 'forks',
  },
})
