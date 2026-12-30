/** Host-side durable storage for the last ready native quota of each Harness. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseNativeQuota, type NativeQuota, type NativeQuotaSlot } from './native-quota.ts'

/**
 * Keeps each Harness's last ready quota in one JSON file so a restarted Host can show it before
 * its first probe finishes. Writes are serialized and replace the file atomically.
 */
export class NativeQuotaStore {
  private entries: Promise<Map<string, NativeQuota>> | undefined
  private writing: Promise<void> = Promise.resolve()

  /**
   * @param file - JSON file holding the entries.
   * @param onError - Receives read and write failures; the cache keeps working in memory.
   */
  constructor(private readonly file: string, private readonly onError: (error: unknown) => void) {}

  /** @param harness - Harness ID. @returns Durable storage for that Harness's quota. */
  slot(harness: string): NativeQuotaSlot {
    return {
      load: async () => (await this.read().catch(() => undefined))?.get(harness),
      clear: () => this.update(entries => entries.delete(harness)),
      save: quota => {
        const keep = quota.status === 'ready'
        if (!keep && !(quota.status === 'unavailable' && quota.reason !== undefined)) return
        void this.update(entries => keep ? entries.set(harness, quota) : entries.delete(harness))
      },
    }
  }

  /** Wait until the writes already queued by this store have settled. */
  flush(): Promise<void> { return this.writing }

  private read(): Promise<Map<string, NativeQuota>> {
    this.entries ??= readFile(this.file, 'utf8').then(text => {
      let body: { version?: unknown; quotas?: Record<string, unknown> }
      try {
        body = JSON.parse(text) as typeof body
      } catch (error) {
        // A damaged file is replaced by the next write.
        this.onError(error)
        return new Map<string, NativeQuota>()
      }
      if (body.version !== 1 || typeof body.quotas !== 'object' || body.quotas === null) return new Map<string, NativeQuota>()
      return new Map(Object.entries(body.quotas).flatMap(([harness, value]) => {
        try {
          const quota = parseNativeQuota(value)
          return quota.status === 'ready' ? [[harness, quota] as const] : []
        } catch (error) {
          // One damaged entry does not discard the others.
          return []
        }
      }))
    }, (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map<string, NativeQuota>()
      throw error
    }).catch((error: unknown) => {
      this.onError(error)
      throw error
    })
    // A failed read is retried later instead of being cached as empty, so a
    // transient error never makes the next write drop the other entries.
    const entries = this.entries
    void entries.catch(() => { if (this.entries === entries) this.entries = undefined })
    return entries
  }

  private update(change: (entries: Map<string, NativeQuota>) => unknown): Promise<void> {
    const updated = this.writing.then(async () => {
      const entries = await this.read()
      change(entries)
      await mkdir(dirname(this.file), { recursive: true })
      const temp = `${this.file}.${randomUUID()}.tmp`
      await writeFile(temp, `${JSON.stringify({ version: 1, quotas: Object.fromEntries(entries) })}\n`, { mode: 0o600 })
      await rename(temp, this.file)
    })
    // A failed save must not poison the queue. A switch must still see a failed clear.
    this.writing = updated.catch(this.onError)
    return updated
  }
}
