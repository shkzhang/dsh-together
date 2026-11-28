/** Exercise the production loopback transport against the existing stdio MCP entrypoint. */
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { openAcpMcpHttp } from '../src/providers/acp-mcp-http.ts'

const serverPath = fileURLToPath(new URL('../mcp-server/federated-mcp.mjs', import.meta.url))

it('forwards an authenticated MCP connection to the original session-scoped tool list', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-mcp-loopback-'))
  const owner = new AbortController()
  const terminate = vi.fn()
  const context = { subprocess: { spawn: ({ argv }: { argv: string[] }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: ['pipe', 'pipe', 'ignore'] })
    const done = new Promise(resolve => child.once('exit', resolve))
    return { stdin: child.stdin, stdout: child.stdout, done,
      terminate: () => { terminate(); child.kill() }, waitForExit: async () => { await done; return true } }
  } } }
  try {
    const bridge = await openAcpMcpHttp(context as never, 'dsh-federated', { command: process.execPath,
      args: [serverPath, '--handoff', cwd, '--session', 'test-session', '--tools', 'dsh_context_read'],
    }, cwd, owner.signal, 50)
    try {
      const token = bridge.entry.headers[0]!.value
      const post = (method: string, headers: Record<string, string> = {}, params?: object, notification = false) => fetch(bridge.entry.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: 'client-id' }), method, params }),
      })
      expect((await post('tools/list')).status).toBe(403)
      expect((await post('tools/list', { Authorization: 'Bearer forged' })).status).toBe(403)
      expect((await post('tools/list', { Authorization: token, Origin: 'https://untrusted.example' })).status).toBe(403)
      const headers = { Authorization: token, 'MCP-Protocol-Version': '2025-06-18' }
      const initialized = await post('initialize', headers, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
      expect(initialized.status).toBe(200)
      expect(await initialized.json()).toMatchObject({ jsonrpc: '2.0', id: 'client-id', result: { capabilities: { tools: {} } } })
      expect((await post('notifications/initialized', headers, undefined, true)).status).toBe(202)
      const list = await post('tools/list', headers)
      expect(list.status).toBe(200)
      expect(await list.json()).toMatchObject({ result: { tools: [{ name: 'dsh_context_read' }] } })
      const call = await post('tools/call', headers, { name: 'dsh_notes_write', arguments: { content: 'not authorized' } })
      expect(await call.json()).toMatchObject({ result: { isError: true } })
    } finally {
      owner.abort()
      await bridge.close()
    }
    expect(terminate).toHaveBeenCalledTimes(1)
    await expect(fetch(bridge.entry.url)).rejects.toThrow()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
