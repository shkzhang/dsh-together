/** Expose an existing turn-bound stdio MCP bridge to a local HTTP-only ACP agent. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { RemoteMcpInjection } from '../contracts.ts'
import { AcpConnection, acpObject } from './acp-connection.ts'

// Keep request frames below the stdio RPC reader's frame limit.
const maxBodyBytes = 1024 * 1024
const methods = new Set(['initialize', 'ping', 'tools/list', 'tools/call'])

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > maxBodyBytes) throw new Error('MCP request too large')
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Create an authenticated loopback endpoint for one existing DSH MCP launch.
 * @param ctx - Host scope owning the subprocess.
 * @param name - ACP MCP server name.
 * @param launch - Existing stdio bridge launch with its original tool scope.
 * @param cwd - Turn workspace.
 * @param signal - Turn signal; no further requests are accepted after cancellation.
 * @param graceMs - Subprocess termination grace period.
 * @returns The ACP endpoint and its awaited cleanup.
 */
export async function openAcpMcpHttp(ctx: Context, name: string, launch: RemoteMcpInjection, cwd: string, signal: AbortSignal, graceMs: number) {
  signal.throwIfAborted()
  const secret = Buffer.from(`Bearer ${randomBytes(32).toString('base64url')}`)
  const child = ctx.subprocess.spawn({ argv: [launch.command, ...launch.args], cwd, env: launch.env,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } }, graceMs })
  const lifetime = new AbortController()
  const active = AbortSignal.any([signal, lifetime.signal])
  let connection: AcpConnection | undefined
  let authority: string | undefined
  const server = createServer((req, res) => {
    const credential = Buffer.from(req.headers.authorization ?? '')
    if (active.aborted || authority === undefined || req.headers.host !== authority || req.headers.origin !== undefined
      || req.url !== '/mcp' || credential.length !== secret.length || !timingSafeEqual(credential, secret)) {
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    if (Number(req.headers['content-length']) > maxBodyBytes) {
      res.writeHead(413, { Connection: 'close' }).end()
      return
    }
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true })
    const disconnected = new AbortController()
    res.once('close', () => {
      disconnected.abort()
      void transport.close()
    })
    const requestSignal = AbortSignal.any([active, disconnected.signal])
    transport.onmessage = message => {
      if (!('method' in message)) return
      if (!('id' in message)) {
        if (message.method === 'notifications/initialized' && !requestSignal.aborted) connection?.notify(message.method, message.params)
        return
      }
      void (async () => {
        try {
          if (!methods.has(message.method) || connection === undefined) throw new Error('MCP operation unavailable')
          const result = acpObject(await connection.request(message.method, message.params, requestSignal))
          if (result === undefined) throw new Error('MCP bridge returned an invalid result')
          if (!requestSignal.aborted) await transport.send({ jsonrpc: '2.0', id: message.id, result })
        } catch (_error) {
          if (!requestSignal.aborted) await transport.send({ jsonrpc: '2.0', id: message.id,
            error: { code: -32603, message: 'DSH MCP bridge request failed' } })
        }
      })().catch(() => res.destroy())
    }
    void (async () => {
      const packet = await readBody(req)
      if (acpObject(packet) === undefined) {
        res.writeHead(400).end()
        return
      }
      requestSignal.throwIfAborted()
      await transport.handleRequest(req, res, packet)
    })().catch(() => { if (!res.headersSent) res.writeHead(400, { Connection: 'close' }).end(); else res.destroy() })
  })
  let cleanup: Promise<void> | undefined
  const close = () => cleanup ??= (async () => {
    lifetime.abort()
    signal.removeEventListener('abort', abort)
    const stopped = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    connection?.close()
    child.terminate()
    await stopped
    await child.waitForExit()
  })()
  const abort = () => { void close().catch(() => {}) }
  try {
    if (child.stdin === undefined || child.stdout === undefined) throw new Error('DSH MCP bridge did not expose stdio')
    connection = new AcpConnection(child.stdin, child.stdout, async (_method, _params, isRequest) => {
      if (!isRequest) return undefined
      throw new Error('MCP client operation unavailable')
    })
    void child.done.then(abort, abort)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    server.on('error', abort)
    signal.addEventListener('abort', abort, { once: true })
    active.throwIfAborted()
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('DSH MCP bridge did not bind a TCP port')
    authority = `127.0.0.1:${address.port}`
    return { entry: { type: 'http', name, url: `http://${authority}/mcp`, headers: [{ name: 'Authorization', value: secret.toString() }] }, close }
  } catch (error) {
    await close()
    throw error
  }
}
