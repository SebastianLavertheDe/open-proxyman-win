import { describe, expect, it } from 'vitest'
import { createDefaultRules } from '../../src/shared/defaultRules'
import { RulesEngine } from '../../src/engine/rules'

describe('default SSL proxying', () => {
  it('decrypts arbitrary domains without a per-domain enable action', () => {
    const engine = new RulesEngine()
    engine.setRules(createDefaultRules())
    expect(engine.shouldIntercept('first.example', 443)).toBe(true)
    expect(engine.shouldIntercept('new.example', 8443)).toBe(true)
  })

  it('upgrades saved profiles once while preserving rules, exclusions and other tools', () => {
    const saved = {
      sslProxyingWildcard: false,
      sslProxyingEnabled: false,
      sslProxying: [{ host: 'existing.example', enabled: true }],
      sslBypassHosts: ['private.example'],
      toolToggles: { sslProxying: false, scripting: false }
    }
    const rules = createDefaultRules(saved)
    const engine = new RulesEngine()
    engine.setRules(rules)
    expect(engine.shouldIntercept('new.example', 443)).toBe(true)
    expect(engine.shouldIntercept('private.example', 443)).toBe(false)
    expect(rules.sslProxying).toEqual(saved.sslProxying)
    expect(rules.toolToggles?.scripting).toBe(false)
    expect(saved.sslProxyingWildcard).toBe(false)
  })

  it('retains manually disabled wildcard and master switches after saving and restarting', () => {
    const rules = createDefaultRules()
    rules.sslProxyingWildcard = false
    rules.sslProxying = [{ host: 'chosen.example', enabled: true }]
    const restored = createDefaultRules(JSON.parse(JSON.stringify(rules)))
    const engine = new RulesEngine()
    engine.setRules(restored)
    expect(engine.shouldIntercept('new.example', 443)).toBe(false)
    expect(engine.shouldIntercept('chosen.example', 443)).toBe(true)
    restored.sslProxyingEnabled = false
    const disabled = createDefaultRules(JSON.parse(JSON.stringify(restored)))
    engine.setRules(disabled)
    expect(engine.shouldIntercept('chosen.example', 443)).toBe(false)
    expect(disabled.sslProxyingEnabled).toBe(false)
  })
})
