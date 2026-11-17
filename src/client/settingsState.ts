/** Shared settings state; failed saves keep the last confirmed server values. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { BRIDGE_SETTINGS_ROUTE } from '../invocations.ts'
import type { RemoteBridgeSettings } from '../remote-bridge.ts'

/** Confirmed values and partial updates used by the Harness settings panels. */
export interface HarnessSettingsModel {
  readonly settings: RemoteBridgeSettings
  readonly loading: boolean
  readonly saving: boolean
  readonly saved: boolean
  readonly error: 'load' | 'save' | undefined
  /** Retry the settings read; the prior request is aborted. */
  reload(): void
  /** @param patch Fields to update. @returns Whether the server confirmed the save. */
  save(patch: Partial<RemoteBridgeSettings>): Promise<boolean>
}

/**
 * Load settings and save field-level patches without overlapping writes.
 * @returns Confirmed values, operation state, retry, and a save result.
 */
export function useHarnessSettings(): HarnessSettingsModel {
  const [settings, setSettings] = useState<RemoteBridgeSettings>({ dshRemoteMode: 'native' })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<HarnessSettingsModel['error']>()
  const [revision, setRevision] = useState(0)
  const pending = useRef(false)
  const lifecycle = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    setLoading(true)
    setError(undefined)
    void (async () => {
      try {
        const response = await fetch(BRIDGE_SETTINGS_ROUTE, { signal: controller.signal })
        if (!response.ok) throw new Error(`settings read failed: ${String(response.status)}`)
        const body = await response.json() as { settings: RemoteBridgeSettings }
        if (controller.signal.aborted) return
        setSettings(body.settings)
      } catch (failure: unknown) {
        // Aborted reads belong to the previous mount or retry, not this page.
        if (!controller.signal.aborted) setError('load')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => { controller.abort() }
  }, [revision])

  const save = useCallback(async (patch: Partial<RemoteBridgeSettings>): Promise<boolean> => {
    const controller = lifecycle.current
    if (pending.current || controller === undefined || controller.signal.aborted) return false
    pending.current = true
    setSaving(true)
    setSaved(false)
    setError(undefined)
    try {
      const response = await fetch(BRIDGE_SETTINGS_ROUTE, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch), signal: controller.signal,
      })
      if (!response.ok) throw new Error(`settings write failed: ${String(response.status)}`)
      const confirmed = await response.json() as RemoteBridgeSettings
      if (controller.signal.aborted) return false
      setSettings(confirmed)
      setSaved(true)
      return true
    } catch (failure: unknown) {
      // Closing the settings page aborts its request without displaying a failure.
      if (!controller.signal.aborted) setError('save')
      return false
    } finally {
      pending.current = false
      if (!controller.signal.aborted) setSaving(false)
    }
  }, [])

  return { settings, loading, saving, saved, error, save, reload: () => { setRevision(value => value + 1) } }
}
