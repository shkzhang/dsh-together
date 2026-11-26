/**
 * Brand marks for the Harness buttons and model rows. The SVGs come from the
 * MIT-licensed lobe-icons set and are inlined as markup so the plugin ships no
 * separate asset requests. Every mark except OpenAI and Kimi carries its own
 * brand fills; those two inherit `currentColor` so they stay visible in both
 * themes.
 * @module dsh-federated-harness/client/icons
 */

import zhipu from './icons/zhipu-color.svg'
import claude from './icons/claude-color.svg'
import codex from './icons/codex.svg'
import deepseek from './icons/deepseek-color.svg'
import dsh from './icons/dsh.svg'
import doubao from './icons/doubao-color.svg'
import gemini from './icons/gemini-color.svg'
import grok from './icons/grok.svg'
import hunyuan from './icons/hunyuan-color.svg'
import kimi from './icons/kimi.svg'
import minimax from './icons/minimax-color.svg'
import mistral from './icons/mistral-color.svg'
import openai from './icons/openai.svg'
import qwen from './icons/qwen-color.svg'
import zcode from './icons/zcode.svg'
import copilot from './icons/copilot.svg'
import opencode from './icons/opencode.svg'
import settingsMark from './icons/settings-mark.svg'
import type { HarnessId } from '../contracts.ts'

/**
 * Harness marks are the product's own brand, not its default model's: DSH
 * carries a brighter whale than the DeepSeek model rows, Codex its own codex
 * glyph (not the ChatGPT blossom), and ZCode its Z-in-square mark (not the
 * GLM/Zhipu one).
 */
const BY_HARNESS: Record<HarnessId, string> = { dsh, codex, claude, zcode, copilot, opencode }

/**
 * Model-id fragments mapped to the mark of the family they belong to. Order
 * matters: the first matching family wins, so a vendor's own alias always
 * beats the catch-all product names below it.
 */
const BY_MODEL: readonly (readonly [string, string])[] = [
  ['claude', claude],
  ['opus', claude],
  ['sonnet', claude],
  ['haiku', claude],
  ['glm', zhipu],
  ['zhipu', zhipu],
  ['chatglm', zhipu],
  ['bigmodel', zhipu],
  ['deepseek', deepseek],
  ['kimi', kimi],
  ['moonshot', kimi],
  ['qwen', qwen],
  ['tongyi', qwen],
  ['hunyuan', hunyuan],
  ['混元', hunyuan],
  ['doubao', doubao],
  ['豆包', doubao],
  ['gemini', gemini],
  ['gemma', gemini],
  ['grok', grok],
  ['minimax', minimax],
  ['abab', minimax],
  ['mistral', mistral],
  ['codestral', mistral],
  ['magistral', mistral],
  ['gpt', openai],
  ['openai', openai],
]

/**
 * Return the mark the plugin draws for itself where a surface has no product
 * mark to show: its own settings navigation row and the shared-prompt scope.
 * @returns Inline SVG markup.
 */
export function settingsMarkIcon(): string {
  return settingsMark
}

/**
 * Return the brand mark for one Harness button.
 * @param harness - Selected Harness id.
 * @returns Inline SVG markup.
 */
export function harnessIcon(harness: HarnessId): string {
  return BY_HARNESS[harness]
}

/**
 * Return the brand mark closest to one model, falling back to its Harness mark.
 * @param model - Model id or display name.
 * @param harness - Harness the model belongs to.
 * @returns Inline SVG markup.
 */
export function modelIcon(model: string, harness: HarnessId): string {
  const value = model.toLowerCase()
  for (const [fragment, mark] of BY_MODEL) {
    if (value.includes(fragment)) return mark
  }
  // OpenAI reasoning models are named `o3`, `o4-mini`, and so on.
  if (/^o\d/u.test(value)) return openai
  return BY_HARNESS[harness]
}

/**
 * Return the mark for one model the client knows by both its selectable id and
 * its display name. The name decides first: a gateway alias can carry a
 * Claude-family id (`opus`, `sonnet`) whose display name is the model actually
 * served (`deepseek-v4.1-flash[1m]`), and the name is the one the person reads —
 * resolving the id first would brand that row with a product that never ran.
 * The id answers for names no family claims, such as a bare alias.
 * @param model - display name and selectable id, either absent.
 * @param harness - Harness the model belongs to.
 * @returns Inline SVG markup.
 */
export function modelIconFor(
  model: { readonly name?: string | undefined; readonly id?: string | undefined },
  harness: HarnessId,
): string {
  const harnessMark = harnessIcon(harness)
  if (model.name !== undefined && model.name !== '') {
    const named = modelIcon(model.name, harness)
    if (named !== harnessMark) return named
  }
  if (model.id !== undefined && model.id !== '') return modelIcon(model.id, harness)
  return harnessMark
}
