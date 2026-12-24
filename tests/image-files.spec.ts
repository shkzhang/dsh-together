import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachmentPathNote, saveTurnImages } from '../src/image-files.ts'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('saveTurnImages', () => {
  it('writes each image under attachments with a content-hash name and returns the paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-federated-images-'))
    try {
      const paths = await saveTurnImages([
        { mediaType: 'image/png', data: PNG_BYTES, name: 'cover draft.png' },
        { mediaType: 'image/jpeg', data: new Uint8Array([1, 2, 3]) },
      ], directory)
      expect(paths).toHaveLength(2)
      const [first, second] = paths
      expect(first).toMatch(/attachments[\\/][0-9a-f]{12}-cover_draft\.png$/u)
      expect(second).toMatch(/attachments[\\/][0-9a-f]{12}-image\.jpg$/u)
      expect([...await readFile(first!)]).toEqual([...PNG_BYTES])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('maps identical content to one file, so a re-send overwrites in place', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-federated-images-'))
    try {
      const first = await saveTurnImages([{ mediaType: 'image/png', data: PNG_BYTES }], directory)
      const second = await saveTurnImages([{ mediaType: 'image/png', data: PNG_BYTES }], directory)
      expect(second).toEqual(first)
      // A second image in the same turn still lands beside the first.
      const both = await saveTurnImages([
        { mediaType: 'image/png', data: PNG_BYTES },
        { mediaType: 'image/png', data: new Uint8Array([9]) },
      ], directory)
      expect(both).toHaveLength(2)
      expect(both[0]).toBe(first[0])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps an explicit extension and appends the media-type one when the name lacks it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-federated-images-'))
    try {
      const [named, bare] = await saveTurnImages([
        { mediaType: 'image/png', data: new Uint8Array([1]), name: 'shot.png' },
        { mediaType: 'image/webp', data: new Uint8Array([2]), name: 'render' },
      ], directory)
      expect(named).toMatch(/-shot\.png$/u)
      expect(bare).toMatch(/-render\.webp$/u)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('returns no paths for an image-less turn without touching the filesystem', async () => {
    await expect(saveTurnImages([], '/nonexistent-root')).resolves.toEqual([])
  })
})

describe('attachmentPathNote', () => {
  it('stays empty without images', () => {
    expect(attachmentPathNote([])).toBe('')
  })

  it('names each saved file for the harness to copy from', () => {
    expect(attachmentPathNote(['/handoff/attachments/ab12-city.png'])).toBe(
      '\n\nThe attached image is also saved as a file (copy it into the workspace to place it in a document):\n- /handoff/attachments/ab12-city.png',
    )
    expect(attachmentPathNote(['/a.png', '/b.jpg'])).toContain('images are also saved as files')
    expect(attachmentPathNote(['/a.png', '/b.jpg'])).toContain('- /a.png\n- /b.jpg')
  })
})
