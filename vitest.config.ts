import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { standardDecoratorPlugin, vitestExecArgv } from '../../vitest.shared.ts'

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url))

const pluginRoot = relative(repositoryRoot, fileURLToPath(new URL('.', import.meta.url))).replaceAll('\\', '/')
const require = createRequire(import.meta.url)

export default defineConfig({
  define: { __TOGETHER_VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version) },
  root: repositoryRoot,
  // Host components loaded from source must share the plugin test renderer's React.
  resolve: { alias: ['react', 'react-dom'].map(name => ({ find: new RegExp(`^${name}$`, 'u'), replacement: require.resolve(name) })) },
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
