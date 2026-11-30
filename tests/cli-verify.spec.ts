import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { verifyCli } from '../src/cli-verify.ts'
import { COPILOT_ACP } from '../src/providers/acp.ts'

describe('CLI candidate verification', () => {
  it.each([
    ['1.2.3', { result: { protocolVersion: 1 } }, 'ready'],
    ['1.2.4', { result: { protocolVersion: 1 } }, 'version-failed'],
    ['1.2.3', { result: { protocolVersion: 2 } }, 'protocol-failed'],
    ['1.2.3', { error: { code: -32000, message: 'sign-in required' } }, 'authentication-required'],
  ])('checks the exact version and only initializes ACP (%s → %s)', async (reported, reply, expected) => {
    const ctx = new Context()
    const methods: string[] = []
    const stopped = vi.fn()
    const spawn = vi.fn(({ argv }: { argv: readonly string[] }): SubprocessHandle => {
      const checkVersion = argv.includes('--version')
      const input = new PassThrough()
      const output = new PassThrough()
      const text = `GitHub Copilot CLI ${reported}.\n`
      input.setEncoding('utf8').on('data', (line: string) => {
        const frame = JSON.parse(line)
        methods.push(frame.method)
        queueMicrotask(() => { output.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...reply })}\n`) })
      })
      return {
        stdin: input, stdout: output, stderr: undefined, control: undefined,
        collected: checkVersion ? { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } } : {},
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() { stopped(); output.end(); input.end() }, waitForExit: async () => true,
      }
    })
    ctx.provide('subprocess', { spawn })
    try {
      const product = COPILOT_ACP
      const config = { models: [], env: {}, startupTimeoutMs: 1000, steerCancelTimeoutMs: 100, quotaWarmupMs: 0, disposeGraceMs: 50 }
      const signal = new AbortController().signal
      expect(await verifyCli(ctx, { kind: 'acp', product, config }, '/candidate/copilot', '1.2.3', signal)).toBe(expected)
      expect(methods).toEqual(reported === '1.2.3' ? ['initialize'] : [])
      expect(stopped).toHaveBeenCalledTimes(reported === '1.2.3' ? 2 : 1)
    } finally { await ctx.fiber.dispose() }
  })
})
