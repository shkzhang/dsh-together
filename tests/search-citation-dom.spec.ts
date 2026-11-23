// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { observeSearchCitations } from '../src/client/searchCitationDom.ts'

const label = '（来源链接不可用）'
const citation = '\uE200cite\uE202turn713538search12\uE202turn713538academia37\uE201'
const marker = '\uE200cite\uE202turn238007academia32\uE201'
const disposers: (() => void)[] = []

function conversation(body: string): Element {
  const root = document.createElement('main')
  root.setAttribute('data-conversation-content', '')
  root.innerHTML = body
  document.body.append(root)
  disposers.push(observeSearchCitations(root, label))
  return root
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.replaceChildren()
})

describe('unresolved search citations in assistant prose', () => {
  it('replaces single and grouped markers in replayed body and table cells without changing real links', () => {
    const root = conversation(`<section data-chat-flow-kind="assistant-step">
      <p>更多证据${marker}，见 <a href="https://example.org/paper">论文</a>。</p>
      <table><tbody><tr><td>选题 V1${citation}</td><td>选题 V2${marker}</td></tr></tbody></table>
    </section>`)
    expect(root.querySelector('p')?.textContent).toBe(`更多证据${label}，见 论文。`)
    expect([...root.querySelectorAll('td')].map(cell => cell.textContent)).toEqual([`选题 V1${label}`, `选题 V2${label}`])
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.org/paper')
  })

  it('keeps ordinary lookalikes and markers in code, reasoning, tools, user text and nested conversations', () => {
    const root = conversation(`<div data-chat-flow-kind="user"><span>${marker}</span></div>
      <section data-chat-flow-kind="assistant-step">
        <p>※cite※turn42search1, turn42search1; \uE200cite\uE202other\uE201</p>
        <pre><code>${marker}</code></pre><p><code>${marker}</code></p>
        <div data-markdown-variant="compact"><span>${marker}</span></div>
        <div data-tool><span>${marker}</span></div>
        <div data-genui-surface><span>${marker}</span></div>
        <div data-conversation-content><div data-chat-flow-kind="assistant-step"><span>${marker}</span></div></div>
      </section>`)
    expect(root.textContent).not.toContain(label)
    expect(root.textContent?.split(marker)).toHaveLength(8)
    expect(root.textContent).toContain('※cite※turn42search1')
  })

  it('handles rows added later and markers completed by a streamed text update, then restores on disposal', async () => {
    const root = conversation('')
    const row = document.createElement('section')
    row.setAttribute('data-chat-flow-kind', 'assistant-step')
    const text = document.createTextNode(`旧标记${marker}，新标记${citation.slice(0, -1)}`)
    row.append(text)
    root.append(row)
    await Promise.resolve()
    expect(text.data).toBe(`旧标记${label}，新标记${citation.slice(0, -1)}`)
    text.data = `旧标记${marker}，新标记${citation}`
    await Promise.resolve()
    expect(text.data).toBe(`旧标记${label}，新标记${label}`)
    disposers.pop()?.()
    expect(text.data).toBe(`旧标记${marker}，新标记${citation}`)
  })
})
