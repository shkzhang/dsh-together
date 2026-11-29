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
    {
      name: 'federated-brand-svg',
      enforce: 'pre',
      // Production esbuild loads brand SVGs as inline text rather than URLs.
      resolveId(source, importer) {
        if (importer?.endsWith('/src/client/icons.ts') && source.endsWith('.svg')) {
          return this.resolve(`${source}?raw`, importer, { skipSelf: true })
        }
      },
    },
    tsconfigPaths({ projects: [`${repositoryRoot}/tsconfig.base.json`] }),
    standardDecoratorPlugin(),
  ],
  test: {
    include: [`${pluginRoot}/tests/**/*.spec.ts`],
    execArgv: vitestExecArgv,
    pool: 'forks',
  },
})
