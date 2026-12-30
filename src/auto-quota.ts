/** One quota schedule per Host, independent of the number of open pickers. */
import type { ExternalHarnessId, HarnessProvider } from './contracts.ts'

const MINUTE = 60_000
const COOLDOWN = 5 * MINUTE
const USES = 5

/** Only providers with a way to verify OAuth can participate. */
export class AutoQuota {
  private readonly uses = new Map<ExternalHarnessId, number>()
  private readonly lastAttempt = new Map<ExternalHarnessId, number>()
  private readonly running = new Map<ExternalHarnessId, Promise<void>>()
  private readonly lifetime = new AbortController()
  private timer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly providers: ReadonlyMap<ExternalHarnessId, Pick<HarnessProvider, 'readQuota' | 'refreshOAuthQuota'>>,
    private readonly enabled: (id: ExternalHarnessId) => boolean,
    private readonly withAccount: (id: ExternalHarnessId, work: () => Promise<void>) => Promise<void>,
  ) {}

  /** Arm the next randomized check. A disposed Host must not own a timer or a CLI. */
  start(): () => void {
    const schedule = () => {
      this.timer = setTimeout(() => {
        for (const id of this.providers.keys()) void this.request(id)
        schedule()
      }, (15 + 15 * Math.random()) * MINUTE)
      this.timer.unref?.()
    }
    schedule()
    return () => {
      clearTimeout(this.timer)
      this.lifetime.abort()
    }
  }

  /** Reset the usage count and cooldown when the profile or provider changes. */
  forget(id: ExternalHarnessId): void {
    this.uses.delete(id)
    this.lastAttempt.delete(id)
  }

  /** Count a completed turn, not each tool call or model retry. */
  used(id: ExternalHarnessId): void {
    if (!this.allowed(id)) return
    const count = (this.uses.get(id) ?? 0) + 1
    this.uses.set(id, Math.min(USES, count))
    if (count >= USES) void this.request(id)
  }

  private allowed(id: ExternalHarnessId): boolean {
    if (this.lifetime.signal.aborted || !this.providers.get(id)?.refreshOAuthQuota) return false
    try {
      if (this.enabled(id)) return true
    } catch {
      // Incomplete or unreadable preferences never authorize background traffic.
    }
    this.uses.delete(id)
    return false
  }

  /** Join an existing attempt and let the caller read the latest display-only snapshot. */
  async request(id: ExternalHarnessId): Promise<void> {
    const pending = this.running.get(id)
    if (pending) return pending
    const last = this.lastAttempt.get(id)
    if (!this.allowed(id) || (last !== undefined && Date.now() - last < COOLDOWN)) return
    const provider = this.providers.get(id)
    const work = this.withAccount(id, async () => {
      const snapshot = await provider?.readQuota?.()
      if (snapshot?.status !== 'ready' || snapshot.refreshing || this.providers.get(id) !== provider || !this.allowed(id)) return
      if (!snapshot.windows.length && snapshot.credits === undefined && snapshot.prepaidUsd === undefined) return
      this.lastAttempt.set(id, Date.now())
      this.uses.delete(id)
      await provider?.refreshOAuthQuota?.(this.lifetime.signal)
    }).catch(() => {
      // Account switches, expired credentials and transient failures leave the snapshot intact.
    })
    this.running.set(id, work)
    try { await work } finally { this.running.delete(id) }
  }
}
