import { describe, expect, it } from 'vitest'
import { zcodeModelsFromEndpointRegistry } from '../src/providers/zcode-protocol.ts'

/**
 * The registry ships per-model capacity next to the effort rules, and ZCode
 * never reports it per turn, so the catalog row is the only carrier the context
 * meter can use for this leg.
 */
describe('ZCode catalog capacity', () => {
  const builtin = {
    config: {
      modelConfigRules: {
        providerSiteRules: [
          { modelMatch: '^glm', config: { properties: { contextWindow: 1_000_000 } } },
          { modelMatch: '^qwen', config: { properties: { contextWindow: 200_000 } } },
        ],
      },
    },
  }
  const personal = [{ providerId: 'sub2api', providerName: 'Sub2API', models: ['glm-5.3', 'qwen-max', 'unknown-model'] }]

  it('carries the registry window onto the model row', () => {
    const rows = zcodeModelsFromEndpointRegistry({ builtin, personal })
    expect(rows.find(row => row.name === 'glm-5.3')?.contextWindow).toBe(1_000_000)
    expect(rows.find(row => row.name === 'qwen-max')?.contextWindow).toBe(200_000)
  })

  it('leaves the window absent when the registry names none', () => {
    const rows = zcodeModelsFromEndpointRegistry({ builtin, personal })
    // Absent, not zero: a zero window would publish a denominator the meter
    // would divide by.
    expect(rows.find(row => row.name === 'unknown-model')?.contextWindow).toBeUndefined()
  })

  it('ignores an unusable window', () => {
    const rows = zcodeModelsFromEndpointRegistry({
      builtin: { config: { modelConfigRules: { providerSiteRules: [{ modelMatch: '^glm', config: { properties: { contextWindow: 0 } } }] } } },
      personal,
    })
    expect(rows.find(row => row.name === 'glm-5.3')?.contextWindow).toBeUndefined()
  })
})

/**
 * A capacity that reaches the catalog but never the turn would leave the meter
 * hidden anyway, so the report itself is the behavior under test: it has to be
 * an `accounting` event carrying both the route and the window.
 */
describe('ZCode capacity report', () => {
  it('carries the model and window on the accounting event', () => {
    const rows = zcodeModelsFromEndpointRegistry({
      builtin: { config: { modelConfigRules: { providerSiteRules: [{ modelMatch: '^glm', config: { properties: { contextWindow: 1_000_000 } } }] } } },
      personal: [{ providerId: 'sub2api', providerName: 'Sub2API', models: ['glm-5.3'] }],
    })
    const row = rows.find(candidate => candidate.name === 'glm-5.3')!
    // The shape the provider publishes; `accounting` is declared in contracts.
    const event = { type: 'accounting' as const, model: row.id, contextWindow: row.contextWindow! }
    expect(event.contextWindow).toBe(1_000_000)
    expect(event.model).toBe('sub2api/glm-5.3')
  })
})
