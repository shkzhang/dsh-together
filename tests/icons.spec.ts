import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { harnessIcon, modelIcon, modelIconFor } from '../src/client/icons.ts'

describe('brand marks', () => {
  test('every Harness renders its own mark', () => {
    const marks = [harnessIcon('dsh'), harnessIcon('codex'), harnessIcon('claude')]
    for (const mark of marks) expect(mark.length).toBeGreaterThan(0)
    expect(new Set(marks).size).toBe(3)
  })

  test('a model carries its family mark rather than its Harness mark', () => {
    expect(modelIcon('gpt-5.6-sol', 'dsh')).toBe(modelIcon('openai-x', 'dsh'))
    expect(modelIcon('claude-opus-4-6', 'codex')).toBe(harnessIcon('claude'))
    expect(modelIcon('glm-5.3', 'dsh')).toBe(modelIcon('chatglm-4', 'dsh'))
    // GLM is Zhipu's model line, so the mark is the Zhipu asset rather than
    // the retired ChatGLM avatar.
    expect(modelIcon('glm-5.3', 'dsh')).toContain('Zhipu')
    expect(modelIcon('kimi-k3', 'dsh')).not.toBe(modelIcon('glm-5.3', 'dsh'))
  })

  test('each harness carries its own product mark, distinct from its models', () => {
    // DSH keeps the whale but brighter than the DeepSeek model rows; Codex
    // uses the codex glyph, not the ChatGPT blossom; ZCode the Z-in-square
    // mark, not Zhipu's.
    expect(harnessIcon('dsh')).toContain('DSH')
    expect(harnessIcon('dsh')).not.toBe(modelIcon('deepseek-chat', 'dsh'))
    expect(harnessIcon('codex')).toContain('Codex')
    expect(harnessIcon('codex')).not.toBe(modelIcon('gpt-5.6-sol', 'codex'))
    expect(harnessIcon('zcode')).toContain('ZCode')
    // The mark is the product's own tile: a near-black rounded square that
    // carries the white Z, so the glyph never sits on the host surface.
    // The asset plane carries the hex as text in the bundle and URL-encoded in
    // the test runner's asset import; both spell the same plate.
    expect(harnessIcon('zcode')).toMatch(/#0b0b0b|%230b0b0b/iu)
    expect(harnessIcon('zcode')).not.toBe(modelIcon('glm-5.3', 'zcode'))
  })

  test('an unclaimed model falls back to the Harness mark', () => {
    expect(modelIcon('mystery-1', 'claude')).toBe(harnessIcon('claude'))
  })

  test('a display name decides the mark before a gateway alias id does', () => {
    // Claude Code's native catalogue can list a gateway model under a
    // Claude-family alias: the id says `sonnet`, the name says which model
    // actually answers, and the name is what the row shows.
    const mark = modelIconFor({ id: 'sonnet', name: 'deepseek-v4.1-flash[1m]' }, 'claude')
    expect(mark).toBe(modelIcon('deepseek-v4.1-flash', 'claude'))
    expect(mark).toContain('DeepSeek')
    // With no name, or one no family claims, the id still answers.
    expect(modelIconFor({ id: 'claude-opus-4-6' }, 'claude')).toBe(harnessIcon('claude'))
    expect(modelIconFor({ id: 'glm-5.3' }, 'codex')).toContain('Zhipu')
  })

  // A white glyph renders invisibly on the card's light surface; Kimi ships
  // that way upstream, so the shipped asset must stay recolored.
  test('no shipped mark fills its glyph white', async () => {
    const directory = fileURLToPath(new URL('../src/client/icons/', import.meta.url))
    const names = await readdir(directory)
    expect(names.length).toBeGreaterThan(6)
    for (const name of names) {
      const source = (await readFile(`${directory}${name}`, 'utf8')).toLowerCase()
      // A tile mark draws its glyph on its own filled plate rather than on the
      // page: the white Z inside ZCode's dark square is the brand, not a
      // see-through glyph. The asset plane spells the hex as text in the
      // bundle and URL-encoded in the test runner's asset import.
      if (/fill=["'](?:#0b0b0b|%230b0b0b)["']/u.test(source)) continue
      expect(source).not.toMatch(/fill=["'](?:#f{3,6}|%23f{3,6})["']/u)
      expect(source).not.toMatch(/fill=["']white["']/u)
    }
  })
})
