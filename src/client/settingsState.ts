/**
 * Shared settings state. Every edit reaches the server through one serialized
 * queue, so a person never has to press save and a failed write keeps both the
 * confirmed document and the value it could not store.
 * @module dsh-federated-harness/client/settingsState
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { mergeAppearance } from '../appearance.ts'
import { mergeModelAvailability } from '../selection-availability.ts'
import { BRIDGE_SETTINGS_ROUTE, DESKTOP_RUNTIME_PATH_HEADER, isDesktopRuntimeEditor } from '../invocations.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'
import type { RemoteBridgeSettings } from '../remote-bridge.ts'
import { mergeDshPromptSelectionsPatch, type DshPromptSelectionsPatch, type PromptAppend } from '../system-prompts.ts'
import { TEXT_SAVE_DELAY_MS, useQueuedWrite } from './useQueuedWrite.ts'
import { RUNTIME_PATH_CHANGED } from './model-catalog-events.ts'

/** One field-level patch as the panels post it. */
export type SettingsPatch = Omit<Partial<RemoteBridgeSettings>, 'dshPromptSections'> & {
  readonly dshPromptSections?: DshPromptSelectionsPatch
}

/** Confirmed values and the writes the Harness settings panels perform. */
export interface HarnessSettingsModel {
  readonly settings: RemoteBridgeSettings
  readonly loading: boolean
  readonly saving: boolean
  /** True for a moment after a write lands. */
  readonly saved: boolean
  readonly error: 'load' | 'save' | 'team-conflict' | undefined
  /** Retry the settings read; the prior request is aborted. */
  reload(): void
  /** Publish current Host discovery without reloading drafts. */
  refreshDiscovery(): Promise<void>
  /** Write a switch or a pick now. */
  save(patch: SettingsPatch): void
  /** Write typed text after a pause. */
  saveSoon(patch: SettingsPatch): void
  /** Send whatever text is still waiting. */
  flush(): void
  /** Send again what a failed write lost. */
  retry(): void
}

/**
 * Merge a page patch onto another that has not been sent yet, so a quick second
 * edit cannot drop the first one's nested fields.
 * @param pending - patch waiting to be sent.
 * @param next - patch just produced.
 * @returns one patch carrying both.
 */
function mergePatch(pending: SettingsPatch, next: SettingsPatch): SettingsPatch {
  const shared = pending.systemPromptAppend !== undefined && next.systemPromptAppend !== undefined
    ? { systemPromptAppend: { ...pending.systemPromptAppend, ...next.systemPromptAppend } }
    : {}
  const prompts = pending.harnessSystemPrompts
  const incoming = next.harnessSystemPrompts
  let harnessSystemPrompts: Record<string, PromptAppend> | undefined
  if (prompts !== undefined && incoming !== undefined) {
    harnessSystemPrompts = { ...prompts }
    for (const [harness, value] of Object.entries(incoming)) {
      harnessSystemPrompts[harness] = { ...harnessSystemPrompts[harness], ...value }
    }
  }
  const dshPromptSections = mergeDshPromptSelectionsPatch(pending.dshPromptSections, next.dshPromptSections)
  const sharedTools = pending.sharedTools !== undefined && next.sharedTools !== undefined
    ? { sharedTools: { ...pending.sharedTools, ...next.sharedTools } } : {}
  const appearance = mergeAppearance(pending.appearance, next.appearance)
  const modelAvailability = mergeModelAvailability(pending.modelAvailability, next.modelAvailability)
  const runtimePaths = pending.runtimePaths !== undefined && next.runtimePaths !== undefined
    ? { runtimePaths: { ...pending.runtimePaths, ...next.runtimePaths } } : {}
  const modelEfforts = pending.modelEfforts !== undefined && next.modelEfforts !== undefined
    ? { modelEfforts: { ...pending.modelEfforts, ...next.modelEfforts } } : {}
  return {
    ...pending,
    ...next,
    ...shared,
    ...sharedTools,
    ...runtimePaths,
    ...modelEfforts,
    ...(appearance === undefined ? {} : { appearance }),
    ...(modelAvailability === undefined ? {} : { modelAvailability }),
    ...(harnessSystemPrompts === undefined ? {} : { harnessSystemPrompts }),
    ...(dshPromptSections === undefined ? {} : { dshPromptSections }),
  }
}

/** Browser event carrying confirmed settings to an open composer menu. */
export const HARNESS_SETTINGS_CHANGED = 'dsh-federated-harness:settings-changed'

class TeamConflict extends Error {}

/**
 * Write one patch and return the document the server confirmed.
 * @param patch - fields to change.
 * @param signal - lifetime of the settings write.
 * @returns the stored document.
 */
async function writeSettings(patch: SettingsPatch, signal: AbortSignal, expectedTeamRevision?: string): Promise<RemoteBridgeSettings & { teamRevision?: string }> {
  const response = await fetch(BRIDGE_SETTINGS_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      ...clientLocaleHeaders(),
      ...(isDesktopRuntimeEditor(window.location) ? { [DESKTOP_RUNTIME_PATH_HEADER]: '1' } : {}),
    },
    body: JSON.stringify(patch.team === undefined ? patch : { ...patch, expectedTeamRevision }),
    signal,
  })
  if (response.status === 409) throw new TeamConflict()
  if (!response.ok) throw new Error(`settings write failed: ${String(response.status)}`)
  return await response.json() as RemoteBridgeSettings
}

/**
 * Load settings and write field-level patches as the person edits.
 * @returns Confirmed values, operation state, retry, and the write entry points.
 */
export function useHarnessSettings(): HarnessSettingsModel {
  const [settings, setSettings] = useState<RemoteBridgeSettings>({ dshRemoteMode: 'native' })
  const [loading, setLoading] = useState(true)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<HarnessSettingsModel['error']>()
  const [revision, setRevision] = useState(0)
  const lifecycle = useRef<AbortController | undefined>(undefined)
  const savedTimer = useRef<number | undefined>(undefined)

  const teamRevision = useRef<string | undefined>(undefined)
  const [conflict, setConflict] = useState(false)
  const send = useCallback(async (patch: SettingsPatch): Promise<SettingsPatch> => {
    const controller = lifecycle.current
    if (controller === undefined || controller.signal.aborted) {
      return Promise.reject(new Error('settings page closed'))
    }
    try {
      const { teamRevision: confirmed, team, ...rest } = await writeSettings(patch, controller.signal, teamRevision.current)
      if (!controller.signal.aborted && (patch.runtimePaths || patch.claudeRuntime)) {
        const changed = Object.keys(patch.runtimePaths ?? {})
        if (patch.claudeRuntime) changed.push('claude')
        for (const id of changed) window.dispatchEvent(new CustomEvent(RUNTIME_PATH_CHANGED, { detail: id }))
      }
      if (patch.team === undefined) return rest
      teamRevision.current = confirmed
      return { ...rest, ...(team === undefined ? {} : { team }) }
    } catch (cause) {
      if (cause instanceof TeamConflict) setConflict(true)
      throw cause
    }
  }, [])

  const written = useCallback((document: SettingsPatch): void => {
    setSettings(current => ({ ...current, ...(document as Partial<RemoteBridgeSettings>) }))
    window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: document }))
    setError(undefined)
    setSaved(true)
    if (savedTimer.current !== undefined) window.clearTimeout(savedTimer.current)
    savedTimer.current = window.setTimeout(() => { setSaved(false) }, 1800)
  }, [])

  const queue = useQueuedWrite(send, written, mergePatch)

  useEffect(() => {
    if (queue.busy) setSaved(false)
  }, [queue.busy])
  useEffect(() => {
    if (queue.failed) setError('save')
  }, [queue.failed])
  useEffect(() => () => {
    if (savedTimer.current !== undefined) window.clearTimeout(savedTimer.current)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    lifecycle.current = controller
    setLoading(true)
    setError(undefined)
    void (async () => {
      try {
        const response = await fetch(BRIDGE_SETTINGS_ROUTE, { headers: clientLocaleHeaders(), signal: controller.signal })
        if (!response.ok) throw new Error(`settings read failed: ${String(response.status)}`)
        const body = await response.json() as { settings: RemoteBridgeSettings; teamRevision: string }
        if (controller.signal.aborted) return
        teamRevision.current = body.teamRevision
        setSettings(body.settings)
      } catch (failure: unknown) {
        // Aborted reads belong to the previous mount or retry, not this page.
        if (!controller.signal.aborted) setError('load')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    })()
    return () => {
      controller.abort()
    }
  }, [revision])

  const refreshDiscovery = useCallback(async () => {
    const signal = lifecycle.current?.signal
    if (signal === undefined || signal.aborted) return
    try {
      const response = await fetch(BRIDGE_SETTINGS_ROUTE, { headers: clientLocaleHeaders(), signal })
      if (!response.ok) return
      const { settings: confirmed } = await response.json() as { settings: RemoteBridgeSettings }
      if (signal.aborted || confirmed.detectedHarnesses === undefined) return
      const detectedHarnesses = confirmed.detectedHarnesses
      setSettings(current => ({ ...current, detectedHarnesses }))
      window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: confirmed }))
    } catch (error) {
      // An install can succeed before a settings refresh becomes reachable.
      void error
    }
  }, [])

  const save = useCallback((patch: SettingsPatch): void => { queue.push(patch) }, [queue.push])
  const saveSoon = useCallback((patch: SettingsPatch): void => {
    queue.push(patch, TEXT_SAVE_DELAY_MS)
  }, [queue.push])
  const flush = useCallback((): void => { queue.flush() }, [queue.flush])
  const retry = useCallback((): void => { queue.retry() }, [queue.retry])

  return {
    settings,
    loading,
    saving: queue.busy,
    saved,
    error: conflict ? 'team-conflict' : error,
    save,
    saveSoon,
    flush,
    retry,
    refreshDiscovery,
    reload: () => { setRevision(value => value + 1) },
  }
}
