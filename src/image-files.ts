/**
 * Materialize a turn's image attachments as files beside the handoff state.
 * Inline delivery gives the product's model vision but no file: a harness
 * whose work produces documents cannot place an image it can only see. Saving
 * the bytes under the session's handoff directory and naming the paths in the
 * prompt gives the harness both — the inline image to look at and a stable
 * absolute path to copy from.
 * @module dsh-federated-harness/image-files
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One collected turn image: the bytes and how the attachment named them. */
export interface TurnImageFile {
  readonly mediaType: string
  readonly data: Uint8Array
  readonly name?: string
}

/** Extensions for the media types the attachment vocabulary admits. */
const MEDIA_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

/**
 * One image's stable file name: `<content-hash>-<original name>`. Identical
 * bytes map to one name, so re-sends overwrite in place instead of piling up.
 */
function imageFileName(image: TurnImageFile): string {
  const hash = createHash('sha256').update(image.data).digest('hex').slice(0, 12)
  const extension = MEDIA_EXTENSIONS[image.mediaType] ?? '.png'
  const base = (image.name ?? 'image')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/u, '')
    .slice(-60)
  const stem = base === '' ? 'image' : base.endsWith(extension) ? base : `${base}${extension}`
  return `${hash}-${stem}`
}

/**
 * Write one turn's images into `<directory>/attachments` and return their
 * absolute paths, in the order the prompt will name them.
 * @param images - collected turn images, bytes ready.
 * @param directory - the Session's handoff directory.
 * @returns paths of the written files; empty when the turn carried no images.
 */
export async function saveTurnImages(
  images: readonly TurnImageFile[],
  directory: string,
): Promise<readonly string[]> {
  if (images.length === 0) return []
  const target = join(directory, 'attachments')
  await mkdir(target, { recursive: true, mode: 0o700 })
  const paths: string[] = []
  for (const image of images) {
    const path = join(target, imageFileName(image))
    await writeFile(path, image.data)
    paths.push(path)
  }
  return paths
}

/**
 * Prompt fragment naming the saved files, so the harness can use them as
 * material rather than only looking at the inline copies.
 * @param paths - paths {@link saveTurnImages} returned.
 * @returns the fragment, or an empty string for an image-less turn.
 */
export function attachmentPathNote(paths: readonly string[]): string {
  if (paths.length === 0) return ''
  const listed = paths.map(path => `- ${path}`).join('\n')
  return paths.length === 1
    ? `\n\nThe attached image is also saved as a file (copy it into the workspace to place it in a document):\n${listed}`
    : `\n\nThe attached images are also saved as files (copy them into the workspace to place them in documents):\n${listed}`
}
