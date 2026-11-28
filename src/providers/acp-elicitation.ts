/** Session-scoped ACP forms rendered through the DSH question service. */
import { z } from 'zod'
import type { HarnessInteractionBridge } from '../contracts.ts'

const text = z.string().max(4096).refine(value => value.trim() !== '')
const choice = z.object({ const: text, title: text, description: text.nullish() })
const choices = z.array(choice).min(1).max(100)
const plainChoices = z.array(text).min(1).max(100)
const fields = z.object({
  type: z.enum(['string', 'array']).optional(), title: text.nullish(), description: text.nullish(),
  enum: plainChoices.optional(), oneOf: choices.optional(),
  items: z.union([z.object({ enum: plainChoices }).strict(), z.object({ anyOf: choices }).strict()]).optional(),
  minLength: z.number().int().nonnegative().nullish(), maxLength: z.number().int().nonnegative().nullish(),
  minItems: z.number().int().nonnegative().nullish(), maxItems: z.number().int().nonnegative().nullish(),
  default: z.union([text, plainChoices]).nullish(),
}).passthrough()
const schema = z.object({ type: z.literal('object').optional(), properties: z.record(text, fields), required: z.array(text).nullish() })
const secret = /password|passphrase|secret|token|api[_ -]?key|credential|private[_ -]?key|verification code|验证码|密码|密钥/iu

type Field = z.infer<typeof fields>
function fieldChoices(field: Field) {
  const labelled = field.items && 'anyOf' in field.items ? field.items.anyOf : field.oneOf
  const plain = field.items && 'enum' in field.items ? field.items.enum : field.enum
  return labelled === undefined ? plain?.map(value => ({ const: value, title: value, description: undefined })) : labelled
}

/**
 * Ask only for representable, non-secret fields in the current session. A
 * custom answer to an OpenCode choice is returned in its companion field.
 * @param frame - ACP elicitation parameters.
 * @param id - Unique DSH question ID for the incoming form.
 * @param ask - DSH user interaction callback.
 * @param signal - Active turn lifetime.
 * @returns The native accept, decline, or cancel response.
 */
export async function askAcpForm(frame: Record<string, unknown>, id: string, ask: HarnessInteractionBridge['ask'], signal: AbortSignal) {
  const message = text.safeParse(frame.message)
  const form = schema.safeParse(frame.requestedSchema)
  if (frame.mode !== 'form' || !message.success || secret.test(message.data) || !form.success) return { action: 'decline' }
  const { properties, required = [] } = form.data
  const entries = Object.entries(properties)
  const requiredKeys = new Set(required ?? [])
  if (entries.length === 0 || entries.length > 24 || [...requiredKeys].some(key => !Object.hasOwn(properties, key))) return { action: 'decline' }
  const descriptors = entries.map(([key, field]) => ({ key, field, options: fieldChoices(field) }))
  const companions = new Map<string, Field>()
  for (const { key, field, options } of descriptors) {
    const supportedKeys = new Set(['type', 'title', 'description', 'enum', 'oneOf', 'items', 'minLength', 'maxLength', 'minItems', 'maxItems', 'default', '_meta'])
    if (Object.keys(field).some(key => !supportedKeys.has(key)) || secret.test([key, field.title, field.description].join(' '))
      || (field.type !== 'string' && field.type !== 'array') || (field.type === 'array') !== (field.items !== undefined)
      || (field.enum !== undefined && field.oneOf !== undefined)
      || (field.type === 'array' && (field.enum !== undefined || field.oneOf !== undefined))
      || (field.minLength ?? 0) > (field.maxLength ?? Infinity) || (field.minItems ?? 0) > (field.maxItems ?? Infinity)
      || (options !== undefined && (options.some(option => secret.test([option.title, option.description].join(' ')))
        || new Set(options.map(option => option.title)).size !== options.length
        || new Set(options.map(option => option.const)).size !== options.length))) return { action: 'decline' }
    const customKey = `${key}_custom`
    const other = Object.hasOwn(properties, customKey) ? properties[customKey] : undefined
    if (options !== undefined && other?.type === 'string' && fieldChoices(other) === undefined && !requiredKeys.has(customKey)) {
      companions.set(key, other)
    }
  }
  const answers: Array<[string, string | string[]]> = []
  for (const { key, field, options } of descriptors) {
    if (key.endsWith('_custom') && companions.has(key.slice(0, -7))) continue
    if (signal.aborted) return { action: 'cancel' }
    const answer = await ask({ id: `${id}:${key}`,
      ...(field.title == null ? {} : { header: field.title }),
      question: field.description ?? field.title ?? (entries.length === 1 ? message.data : key),
      ...(field.description === message.data || field.title === message.data ? {} : { detail: message.data }),
      ...(options === undefined ? {} : { options: options.map(option => ({ label: option.title, ...(option.description == null ? {} : { description: option.description }) })) }),
      multiSelect: field.type === 'array', signal,
    })
    if (signal.aborted) return { action: 'cancel' }
    const other = companions.get(key)
    const custom = answer.custom?.trim()
    const hasCustom = custom !== undefined && custom !== ''
    const strings = [...new Set(answer.selected)].map(label => options?.find(option => option.title === label)?.const)
    if (strings.some(value => value === undefined)
      || (field.type === 'string' && strings.length > 1)
      || (hasCustom && (options === undefined || other !== undefined)
        && (custom.length < ((other ?? field).minLength ?? 0) || custom.length > Math.min(4096, (other ?? field).maxLength ?? Infinity)))) return { action: 'decline' }
    if (hasCustom && options === undefined) answers.push([key, custom])
    else {
      if (hasCustom && other === undefined) return { action: 'decline' }
      const values = strings.filter((value): value is string => value !== undefined)
      if (values.length === 0 && !hasCustom) {
        if (requiredKeys.has(key)) return { action: 'cancel' }
        continue
      }
      if (field.type === 'array' && (values.length < (field.minItems ?? 0) || values.length > (field.maxItems ?? Infinity))) return { action: 'decline' }
      if (values.length > 0) answers.push([key, field.type === 'array' ? values : values[0]!])
      if (hasCustom) answers.push([`${key}_custom`, custom])
    }
  }
  return answers.length === 0 ? { action: 'cancel' } : { action: 'accept', content: Object.fromEntries(answers) }
}
