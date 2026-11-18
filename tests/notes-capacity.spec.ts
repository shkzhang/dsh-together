import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { registerNativeNotesTools } from '../src/native-notes-tools.ts'

it('warns before capacity, reports full size on filtered reads and checks serialized bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fh-capacity-'))
  const tools = new Map<string, (args: unknown, exec: unknown) => Promise<unknown>>()
  const dispose = registerNativeNotesTools({ tools: { register(tool) { tools.set(tool.name, tool.execute); return () => { tools.delete(tool.name) } } } }, { federatedRoot: root })
  const exec = { agent: { session: { id: 's', header: { cwd: '/workspace' } } } }
  const call = async (name: string, args: object) => (await tools.get(name)!(args, exec) as { text: string }).text
  try {
    const text = '## retain\nsmall\n\n## other\n' + '文'.repeat(17000)
    expect(await call('dsh_notes_write', { content: text })).toContain('compactRecommended=true')
    const meta = JSON.parse((await call('dsh_notes_read', { query: 'retain', limit: 256 })).split('\n')[0]!)
    expect(meta).toMatchObject({ compactRecommended: true, fileBytes: Buffer.byteLength(text + '\n'), hasMore: false })
    expect(meta.bytes).toBeLessThan(meta.fileBytes)
    const { updatedAt: _updatedAt, ...stable } = meta
    expect(stable).toMatchSnapshot()
    expect(meta.nextOffset).toBe(meta.offset + meta.returned)
    expect(await call('dsh_notes_write', { content: 'x'.repeat(65536) })).toContain('capped')
    expect(await readFile(join(root, 'sessions/s/notes.md'), 'utf8')).toBe(text + '\n')
    expect(await call('dsh_notes_write', { content: 'x'.repeat(65535) })).toContain('notes updated')
    expect(await call('dsh_notes_append', { entry: 'overflow' })).toContain('cap')
    expect(Buffer.byteLength(await readFile(join(root, 'sessions/s/notes.md'), 'utf8'))).toBe(65536)
    await expect(tools.get('dsh_notes_write')!({ scope: 'project', content: 'fact' }, { agent: { session: { id: 's', header: {} } } })).rejects.toThrow('workspace')
  } finally { dispose(); await rm(root, { recursive: true, force: true }) }
})
