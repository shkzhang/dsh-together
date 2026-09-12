import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { harnessIcon, modelIcon } from '../src/client/icons.ts'

describe('brand marks', () => {
  test('every Harness renders its own mark', () => {
    const marks = [harnessIcon('dsh'), harnessIcon('codex'), harnessIcon('claude')]
    for (const mark of marks) expect(mark.length).toBeGreaterThan(0)
    expect(new Set(marks).size).toBe(3)
  })

  test('a model carries its family mark rather than its Harness mark', () => {
    expect(modelIcon('gpt-5.6-sol', 'dsh')).toBe(harnessIcon('codex'))
    expect(modelIcon('claude-opus-4-6', 'codex')).toBe(harnessIcon('claude'))
    expect(modelIcon('glm-5.3', 'dsh')).toBe(modelIcon('chatglm-4', 'dsh'))
    // GLM is Zhipu's model line, so the mark is the Zhipu asset rather than
    // the retired ChatGLM avatar.
    expect(modelIcon('glm-5.3', 'dsh')).toContain('Zhipu')
    expect(modelIcon('kimi-k3', 'dsh')).not.toBe(modelIcon('glm-5.3', 'dsh'))
  })

  test('an unclaimed model falls back to the Harness mark', () => {
    expect(modelIcon('mystery-1', 'claude')).toBe(harnessIcon('claude'))
  })

  // A white glyph renders invisibly on the card's light surface; Kimi ships
  // that way upstream, so the shipped asset must stay recolored.
  test('no shipped mark fills its glyph white', async () => {
    const directory = fileURLToPath(new URL('../src/client/icons/', import.meta.url))
    const names = await readdir(directory)
    expect(names.length).toBeGreaterThan(6)
    for (const name of names) {
      const source = (await readFile(`${directory}${name}`, 'utf8')).toLowerCase()
      expect(source).not.toMatch(/fill="#f{3,6}"/u)
      expect(source).not.toMatch(/fill="white"/u)
    }
  })
})
