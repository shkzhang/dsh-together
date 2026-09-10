import { rm, mkdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = new URL('../', import.meta.url)
const lib = new URL('./lib/', root)

await rm(lib, { recursive: true, force: true })
await mkdir(new URL('./types/', lib), { recursive: true })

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
  entryPoints: [fileURLToPath(new URL('./src/index.ts', root))],
  outfile: fileURLToPath(new URL('./index.js', lib)),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  packages: 'external',
})
