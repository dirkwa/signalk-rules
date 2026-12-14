import { describe, expect, it } from 'vitest'
import type { RuleT, RulesDocT } from '../../../src/shared/schemas'
import { mergeEnabled } from './mergeEnabled'

const rule = (id: string, enabled: boolean): RuleT => ({
  id,
  name: id,
  enabled,
  dryRun: false,
  combinator: 'all',
  conditions: [{ type: 'switch', path: 'a.b', equals: 1 }],
  actions: [{ type: 'setSwitch', path: 'a.c' }],
  options: {}
})
const docOf = (...rules: RuleT[]): RulesDocT => ({ version: 1, rules })

describe('mergeEnabled', () => {
  const saved = docOf(rule('rule-aaaa', true), rule('rule-bbbb', true))

  it('takes a flag switched elsewhere', () => {
    const merged = mergeEnabled(
      saved,
      new Map([
        ['rule-aaaa', false],
        ['rule-bbbb', true]
      ])
    )
    expect(merged.rules.map((r) => r.enabled)).toEqual([false, true])
  })

  it('leaves a rule the server does not have yet', () => {
    const draft = docOf(rule('rule-aaaa', true), rule('rule-new1', false))
    const merged = mergeEnabled(draft, new Map([['rule-aaaa', true]]))
    expect(merged).toBe(draft)
  })

  it('returns the same document when nothing differs', () => {
    expect(mergeEnabled(saved, new Map([['rule-aaaa', true]]))).toBe(saved)
  })
})
