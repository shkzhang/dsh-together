import { rm, mkdir, readFile, copyFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = new URL('../', import.meta.url)
const lib = new URL('./lib/', root)
const { name: packageName, version: packageVersion } = JSON.parse(await readFile(new URL('./package.json', root), 'utf8'))
const versionDefine = { __TOGETHER_VERSION__: JSON.stringify(packageVersion) }

await rm(lib, { recursive: true, force: true })
await mkdir(new URL('./types/', lib), { recursive: true })

// The federated MCP server ships as plain zero-dependency Node: harnesses
// launch it directly, so it must not depend on the bundled plugin output.
await copyFile(
  fileURLToPath(new URL('./mcp-server/federated-mcp.mjs', root)),
  fileURLToPath(new URL('./federated-mcp.js', lib)),
)

await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('./node_modules/typescript/bin/tsc', root)),
    '-p', fileURLToPath(new URL('./tsconfig.json', root)),
    '--emitDeclarationOnly',
  ], { cwd: root, stdio: 'inherit' })
  child.once('error', reject)
  child.once('exit', code => code === 0
    ? resolve()
    : reject(new Error(`TypeScript declaration build exited with ${String(code)}`)))
})

await build({
  entryPoints: ['index.ts', 'permission-preset.ts'].map(file => fileURLToPath(new URL(`./src/${file}`, root))),
  outdir: fileURLToPath(lib),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  packages: 'external',
  define: versionDefine,
})

const cssModules = {
  name: 'federated-css-modules',
  setup(build) {
    build.onLoad({ filter: /\.module\.css$/ }, async args => {
      const source = await readFile(args.path, 'utf8')
      const names = [...source.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)\s*\{/g)].map(match => match[1])
      // Scope every class by its own stylesheet: two plugin modules may both
      // declare `.row`, and a shared prefix would let the first injected rule
      // win for the other module's elements.
      const file = basename(args.path)
        .replace(/\.module\.css$/u, '')
        .replace(/[^A-Za-z0-9]+/gu, '')
      const scope = file === '' ? 'style' : file
      const classes = Object.fromEntries(names.map(name => [name, `dsh-federated-${scope}-${name}`]))
      const rewritten = source.replace(/\.([A-Za-z_][A-Za-z0-9_-]*)/g, (_, name) => `.${classes[name] ?? name}`)
      return {
        contents: `if (typeof document !== 'undefined') { const style = document.createElement('style'); style.dataset.pluginCss = ${JSON.stringify(`federated-harness/${scope}`)}; style.textContent = ${JSON.stringify(rewritten)}; document.head.appendChild(style); } export default ${JSON.stringify(classes)};`,
        loader: 'js',
        resolveDir: dirname(args.path),
      }
    })
  },
}

await build({
  entryPoints: [fileURLToPath(new URL('./src/client/index.tsx', root))],
  outfile: fileURLToPath(new URL('./client.js', lib)),
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  define: versionDefine,
  sourcemap: true,
  // Platform modules come from the shell's frozen module table; bundling them
  // would duplicate React, the slot runtime, and every shared primitive.
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-store',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-dockkit',
  ],
  // Plain CSS pulled in by reused client components (katex and friends) is the
  // platform's job; only this plugin's `.module.css` files are bundled, and the
  // module plugin below intercepts those before this loader applies.
  loader: { '.css': 'empty', '.svg': 'text' },
  banner: { js: `var module = { exports: {} }; var exports = module.exports; window.__ModuleLoader__.load({ id: ${JSON.stringify(packageName)}, factory: (require) => {` },
  footer: { js: 'return module.exports; } });' },
  plugins: [cssModules],
})
