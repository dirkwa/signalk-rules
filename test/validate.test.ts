import { describe, it, expect } from 'vitest'
import { validateRulesDoc } from '../src/shared/validate.js'
import type { RuleT } from '../src/shared/schemas.js'

const baseRule = (over: Partial<RuleT> = {}): RuleT => ({
  id: 'aaaaaaaa-1111-2222-3333-444444444444',
  name: 'Test rule',
  enabled: true,
  dryRun: false,
  combinator: 'all',
  conditions: [
    {
      type: 'numeric',
      path: 'electrical.solar.258.current',
      operator: 'gt',
      threshold: 4
    }
  ],
  actions: [{ type: 'setSwitch', path: 'electrical.switches.bank.10.3.state' }],
  options: {},
  ...over
})

const doc = (...rules: RuleT[]) => ({ version: 1, rules })

describe('validateRulesDoc', () => {
  it('accepts an empty doc', () => {
    const r = validateRulesDoc({ version: 1, rules: [] })
    expect(r.ok).toBe(true)
  })

  it('accepts the three example rules', () => {
    const waterHeater = baseRule({
      name: 'Water heater on solar',
      conditions: [
        {
          type: 'numeric',
          path: 'electrical.solar.258.current',
          operator: 'gt',
          threshold: 4,
          clearThreshold: 1
        }
      ],
      options: { holdTrueSeconds: 60, holdFalseSeconds: 120 }
    })
    const anchorLight = baseRule({
      id: 'bbbbbbbb-1111-2222-3333-444444444444',
      name: 'Anchor light',
      conditions: [
        {
          type: 'numeric',
          path: 'electrical.solar.258.current',
          operator: 'gt',
          threshold: 0.5,
          negate: true
        },
        {
          type: 'numeric',
          path: 'electrical.ac.130.average.lineNeutralVoltage',
          operator: 'lt',
          threshold: 100
        },
        {
          type: 'numeric',
          path: 'navigation.speedOverGround',
          operator: 'lt',
          threshold: 0.514,
          clearThreshold: 0.77
        },
        { type: 'sun', during: 'night' }
      ],
      actions: [
        { type: 'setSwitch', path: 'electrical.switches.bank.11.2.state' }
      ]
    })
    const genStart = baseRule({
      id: 'cccccccc-1111-2222-3333-444444444444',
      name: 'Gen start at 25%',
      conditions: [
        {
          type: 'numeric',
          path: 'electrical.batteries.60.capacity.stateOfCharge',
          operator: 'lt',
          threshold: 0.25,
          clearThreshold: 0.3
        }
      ],
      actions: [
        {
          type: 'pulse',
          path: 'electrical.switches.bank.50.1.state',
          seconds: 30
        },
        {
          type: 'notification',
          pathSuffix: 'generator.autostart',
          state: 'alert',
          method: ['visual'],
          message: 'Generator autostart triggered'
        }
      ],
      options: { holdTrueSeconds: 120, cooldownSeconds: 1800 }
    })
    const r = validateRulesDoc(doc(waterHeater, anchorLight, genStart))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.warnings).toEqual([])
  })

  it('applies schema defaults without mutating the input', () => {
    const input = {
      version: 1,
      rules: [
        {
          id: 'aaaaaaaa-1111-2222-3333-444444444444',
          name: 'No enabled field',
          combinator: 'all',
          conditions: [
            {
              type: 'switch',
              path: 'electrical.switches.bank.6.1.state',
              equals: 1
            }
          ],
          actions: [
            { type: 'setSwitch', path: 'electrical.switches.bank.6.2.state' }
          ]
        }
      ]
    }
    const r = validateRulesDoc(input)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.doc.rules[0]?.enabled).toBe(true)
      expect(r.doc.rules[0]?.dryRun).toBe(false)
      expect(r.doc.rules[0]?.options).toEqual({})
    }
    expect(
      (input.rules[0] as Record<string, unknown>)['enabled']
    ).toBeUndefined()
  })

  it('rejects structurally invalid docs with paths', () => {
    const r = validateRulesDoc({
      version: 1,
      rules: [baseRule({ name: '' })]
    })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.some((e) => e.path.includes('/rules/0'))).toBe(true)
    }
  })

  it('rejects duplicate rule ids', () => {
    const r = validateRulesDoc(doc(baseRule(), baseRule({ name: 'Dup' })))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors[0]?.message).toContain('duplicate rule id')
    }
  })

  it('rejects hysteresis on the wrong side', () => {
    const bad = baseRule({
      conditions: [
        {
          type: 'numeric',
          path: 'a.b',
          operator: 'gt',
          threshold: 1,
          clearThreshold: 2
        }
      ]
    })
    const r = validateRulesDoc(doc(bad))
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors[0]?.message).toContain('below the trigger')
    }

    const badLt = baseRule({
      conditions: [
        {
          type: 'numeric',
          path: 'a.b',
          operator: 'lt',
          threshold: 2,
          clearThreshold: 1
        }
      ]
    })
    const r2 = validateRulesDoc(doc(badLt))
    expect(r2.ok).toBe(false)

    const badEq = baseRule({
      conditions: [
        {
          type: 'numeric',
          path: 'a.b',
          operator: 'eq',
          threshold: 1,
          clearThreshold: 0.5
        }
      ]
    })
    expect(validateRulesDoc(doc(badEq)).ok).toBe(false)
  })

  it('rejects reassert without a setSwitch action', () => {
    const bad = baseRule({
      actions: [
        {
          type: 'pulse',
          path: 'electrical.switches.bank.50.1.state',
          seconds: 5
        }
      ],
      options: { reassertMinutes: 10 }
    })
    const r = validateRulesDoc(doc(bad))
    expect(r.ok).toBe(false)
  })

  it('warns on cooldown without a pulse action', () => {
    const odd = baseRule({ options: { cooldownSeconds: 60 } })
    const r = validateRulesDoc(doc(odd))
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.warnings.some((w) => w.message.includes('cooldown'))).toBe(true)
    }
  })

  it('warns when two enabled rules drive the same switch', () => {
    const a = baseRule({ name: 'A' })
    const b = baseRule({
      id: 'bbbbbbbb-1111-2222-3333-444444444444',
      name: 'B'
    })
    const r = validateRulesDoc(doc(a, b))
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.warnings.some((w) => w.message.includes('may fight'))).toBe(true)
    }

    const bDisabled = { ...b, enabled: false }
    const r2 = validateRulesDoc(doc(a, bDisabled))
    expect(r2.ok).toBe(true)
    if (r2.ok) {
      expect(r2.warnings.some((w) => w.message.includes('may fight'))).toBe(
        false
      )
    }
  })

  it('rejects out-of-range pulse duration', () => {
    const bad = baseRule({
      actions: [
        {
          type: 'pulse',
          path: 'electrical.switches.bank.50.1.state',
          seconds: 300
        }
      ]
    })
    expect(validateRulesDoc(doc(bad)).ok).toBe(false)
  })

  it('warns on a zero-length time window', () => {
    const odd = baseRule({
      conditions: [{ type: 'timeOfDay', from: '10:00', to: '10:00' }]
    })
    const r = validateRulesDoc(doc(odd))
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.warnings.some((w) => w.message.includes('never active'))).toBe(
        true
      )
    }
  })

  describe('notification conditions', () => {
    const onAnchor = (pathSuffix: string): RuleT =>
      baseRule({
        conditions: [
          {
            type: 'notification',
            path: 'notifications.navigation.anchor',
            atLeast: 'alarm'
          }
        ],
        actions: [
          {
            type: 'notification',
            pathSuffix,
            state: 'alarm',
            method: ['sound'],
            message: 'Anchor dragging'
          }
        ]
      })

    it('accepts a rule on another notification', () => {
      const r = validateRulesDoc(doc(onAnchor('anchor.horn')))
      expect(r.ok).toBe(true)
      expect(r.warnings).toEqual([])
    })

    it('warns when a rule reacts to its own notification', () => {
      const r = validateRulesDoc(doc(onAnchor('navigation.anchor')))
      expect(r.ok).toBe(true)
      expect(r.warnings.map((w) => w.path)).toEqual([
        '/rules/0/conditions/0/path'
      ])
    })

    it('warns about an inverted condition on its own notification', () => {
      const rule = onAnchor('navigation.anchor')
      const r = validateRulesDoc(
        doc({
          ...rule,
          conditions: rule.conditions.map((c) => ({ ...c, negate: true }))
        })
      )
      expect(r.ok).toBe(true)
      expect(r.warnings).toHaveLength(1)
      expect(r.warnings[0]?.message).toContain('raise and clear it in a loop')
    })

    const chain = (
      id: string,
      watches: string,
      raises: string,
      negate?: true
    ): RuleT =>
      baseRule({
        id,
        conditions: [
          {
            type: 'notification',
            path: `notifications.${watches}`,
            atLeast: 'alert',
            negate
          }
        ],
        actions: [
          {
            type: 'notification',
            pathSuffix: raises,
            state: 'alert',
            method: ['visual'],
            message: raises
          }
        ]
      })

    it('warns about a loop across rules with an inverted condition', () => {
      const r = validateRulesDoc(
        doc(
          chain('aaaaaaaa-0000-0000-0000-00000000000a', 'b', 'a', true),
          chain('aaaaaaaa-0000-0000-0000-00000000000b', 'a', 'b')
        )
      )
      expect(r.ok).toBe(true)
      expect(r.warnings.map((w) => w.path)).toEqual([
        '/rules/0/conditions/0/path',
        '/rules/1/conditions/0/path'
      ])
      expect(r.warnings[0]?.message).toContain('raise and clear it in a loop')
    })

    it('leaves out rules that send no notification', () => {
      const paused = {
        ...chain('aaaaaaaa-0000-0000-0000-00000000000b', 'a', 'b'),
        enabled: false
      }
      const dryRun = {
        ...chain('aaaaaaaa-0000-0000-0000-00000000000c', 'a', 'b'),
        dryRun: true
      }
      const r = validateRulesDoc(
        doc(
          chain('aaaaaaaa-0000-0000-0000-00000000000a', 'b', 'a', true),
          paused,
          dryRun
        )
      )
      expect(r.ok).toBe(true)
      expect(r.warnings).toEqual([])
    })

    it('warns about a loop across rules that can hold itself raised', () => {
      const r = validateRulesDoc(
        doc(
          chain('aaaaaaaa-0000-0000-0000-00000000000a', 'b', 'a'),
          chain('aaaaaaaa-0000-0000-0000-00000000000b', 'a', 'b')
        )
      )
      expect(r.ok).toBe(true)
      expect(r.warnings.map((w) => w.path)).toEqual([
        '/rules/0/conditions/0/path',
        '/rules/1/conditions/0/path'
      ])
    })

    it('accepts a chain that does not come back', () => {
      const r = validateRulesDoc(
        doc(
          chain('aaaaaaaa-0000-0000-0000-00000000000a', 'b', 'a', true),
          chain('aaaaaaaa-0000-0000-0000-00000000000b', 'a', 'c')
        )
      )
      expect(r.ok).toBe(true)
      expect(r.warnings).toEqual([])
    })

    it('rejects a path outside notifications', () => {
      const r = validateRulesDoc(
        doc(
          baseRule({
            conditions: [
              {
                type: 'notification',
                path: 'navigation.anchor.state',
                atLeast: 'alarm'
              }
            ]
          })
        )
      )
      expect(r.ok).toBe(false)
    })
  })

  describe('notification message placeholders', () => {
    const notify = (message: string): RuleT =>
      baseRule({
        actions: [
          {
            type: 'notification',
            pathSuffix: 'solar.high',
            state: 'alert',
            method: ['visual'],
            message
          }
        ]
      })

    it('accepts a placeholder for a path a condition reads', () => {
      const r = validateRulesDoc(
        doc(notify('Solar at {electrical.solar.258.current}'))
      )
      expect(r.ok).toBe(true)
    })

    it('warns about a placeholder for a path no condition reads', () => {
      // A warning, not an error: a message saved before placeholders
      // existed must not refuse the whole file on upgrade.
      const r = validateRulesDoc(
        doc(notify('Battery {electrical.batteries.house.voltage}'))
      )
      expect(r.ok).toBe(true)
      expect(r.warnings).toEqual([
        {
          path: '/rules/0/actions/0/message',
          message:
            '{electrical.batteries.house.voltage} is not read by a condition of this rule, so it stays as written',
          ruleId: 'aaaaaaaa-1111-2222-3333-444444444444'
        }
      ])
    })

    it('treats braces that are not a path as text', () => {
      const r = validateRulesDoc(doc(notify('Solar {high} {}')))
      expect(r.ok).toBe(true)
    })
  })
})

describe('set-value actions', () => {
  const SOUND = 'zigbee.main.sonoffAlert.alarmSoundType'
  const withValue = (value: unknown) =>
    doc(
      baseRule({
        actions: [
          { type: 'setValue', path: SOUND, value } as RuleT['actions'][number],
          { type: 'setSwitch', path: 'zigbee.main.sonoffAlert.sirenOn' }
        ]
      })
    )

  it('takes a name, a number or true/false', () => {
    for (const value of ['siren_emergency', 10, 0.5, true, false]) {
      expect(validateRulesDoc(withValue(value)).ok).toBe(true)
    }
  })

  it('refuses a missing value and anything else', () => {
    for (const value of [undefined, null, { id: 1 }, ['a']]) {
      expect(validateRulesDoc(withValue(value)).ok).toBe(false)
    }
  })

  it('asks once for a value not chosen yet', () => {
    const r = validateRulesDoc(withValue(''))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors).toEqual([
      expect.objectContaining({
        path: '/rules/0/actions/0/value',
        message: 'choose a value to set'
      })
    ])
  })

  it('does not count two rules setting one value as a fight', () => {
    const r = validateRulesDoc({
      version: 1,
      rules: [
        baseRule({
          actions: [{ type: 'setValue', path: SOUND, value: 'tone_chirp' }]
        }),
        baseRule({
          id: 'bbbbbbbb-1111-2222-3333-444444444444',
          actions: [{ type: 'setValue', path: SOUND, value: 'siren_rising' }]
        })
      ]
    })
    expect(r.ok).toBe(true)
    expect(r.warnings).toEqual([])
  })
})

describe('rule switch paths', () => {
  const own = 'automation.rules.aaaaaaaa-1111-2222-3333-444444444444'

  it('refuses a rule that reads its own switch', () => {
    const r = validateRulesDoc(
      doc(
        baseRule({
          conditions: [{ type: 'switch', path: `${own}.active`, equals: 0 }]
        })
      )
    )
    expect(r.ok).toBe(false)
  })

  it('refuses a rule that switches itself', () => {
    const r = validateRulesDoc(
      doc(
        baseRule({ actions: [{ type: 'setSwitch', path: `${own}.enabled` }] })
      )
    )
    expect(r.ok).toBe(false)
  })

  it("lets a rule read another rule's switch", () => {
    const r = validateRulesDoc(
      doc(
        baseRule({
          conditions: [
            {
              type: 'switch',
              path: 'automation.rules.bbbbbbbb-1111.active',
              equals: 1
            }
          ]
        })
      )
    )
    expect(r.ok).toBe(true)
  })
  it('warns when two rules switch each other', () => {
    const a = 'aaaaaaaa-1111-2222-3333-444444444444'
    const b = 'bbbbbbbb-1111-2222-3333-444444444444'
    const r = validateRulesDoc(
      doc(
        baseRule({
          id: a,
          name: 'A',
          conditions: [
            { type: 'switch', path: `automation.rules.${b}.active`, equals: 1 }
          ],
          actions: [
            { type: 'setSwitch', path: `automation.rules.${b}.enabled` }
          ]
        }),
        baseRule({
          id: b,
          name: 'B',
          actions: [
            { type: 'setSwitch', path: `automation.rules.${a}.enabled` }
          ]
        })
      )
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(
        r.warnings.filter((w) => w.message.includes('in a loop')).length
      ).toBeGreaterThan(0)
    }
  })

  it("refuses an action on another rule's active path", () => {
    const r = validateRulesDoc(
      doc(
        baseRule({
          actions: [
            {
              type: 'setSwitch',
              path: 'automation.rules.bbbbbbbb-1111.active'
            }
          ]
        })
      )
    )
    expect(r.ok).toBe(false)
  })

  it("does not warn when rules only read each other's on/off flag", () => {
    const a = 'aaaaaaaa-1111-2222-3333-444444444444'
    const b = 'bbbbbbbb-1111-2222-3333-444444444444'
    const r = validateRulesDoc(
      doc(
        baseRule({
          id: a,
          conditions: [
            { type: 'switch', path: `automation.rules.${b}.enabled`, equals: 1 }
          ]
        }),
        baseRule({
          id: b,
          conditions: [
            { type: 'switch', path: `automation.rules.${a}.enabled`, equals: 1 }
          ],
          actions: [{ type: 'setSwitch', path: 'electrical.switches.x.state' }]
        })
      )
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.warnings.some((w) => w.message.includes('in a loop'))).toBe(
        false
      )
    }
  })

  it('does not warn about a one-way switch', () => {
    const r = validateRulesDoc(
      doc(
        baseRule({
          actions: [
            {
              type: 'setSwitch',
              path: 'automation.rules.bbbbbbbb-1111.enabled'
            }
          ]
        })
      )
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.warnings.some((w) => w.message.includes('in a loop'))).toBe(
        false
      )
    }
  })

  describe('button presses', () => {
    const press = (equals = '1_single') => ({
      type: 'press' as const,
      path: 'zigbee.main.blinds.action',
      equals
    })
    const messages = (rule: RuleT) => {
      const r = validateRulesDoc(doc(rule))
      return r.ok ? [] : r.errors.map((e) => `${e.path}: ${e.message}`)
    }

    it('accepts a press narrowed down by a state, and any of several presses', () => {
      expect(
        messages(
          baseRule({
            conditions: [press(), ...baseRule().conditions],
            actions: [
              {
                type: 'pulse',
                path: 'electrical.switches.blindsPortUp.state',
                seconds: 30
              }
            ]
          })
        )
      ).toEqual([])
      expect(
        messages(
          baseRule({
            combinator: 'any',
            conditions: [press('1_single'), press('2_single')]
          })
        )
      ).toEqual([])
    })

    it('refuses a state beside a press under any, and two presses under all', () => {
      expect(
        messages(
          baseRule({
            combinator: 'any',
            conditions: [press(), ...baseRule().conditions]
          })
        )
      ).toEqual([
        '/rules/0/conditions/1: with "any", every condition must be a button press: a state would make the rule act without one'
      ])
      expect(
        messages(
          baseRule({ conditions: [press('1_single'), press('2_single')] })
        )
      ).toEqual([
        '/rules/0/conditions/1: two presses never arrive at the same moment: use "any" for one of several buttons'
      ])
    })

    it('refuses a notification, which a press cannot clear again', () => {
      expect(
        messages(
          baseRule({
            conditions: [press()],
            actions: [
              {
                type: 'notification',
                pathSuffix: 'blinds.pressed',
                state: 'alert',
                method: ['visual'],
                message: 'Blinds button'
              }
            ]
          })
        )
      ).toEqual([
        '/rules/0/actions/0: a button press cannot clear a notification again: raise it from a rule on a state'
      ])
    })

    it('refuses a negated press', () => {
      expect(
        messages(
          baseRule({
            conditions: [
              { ...press(), negate: true } as RuleT['conditions'][number]
            ]
          })
        )
      ).toEqual([
        '/rules/0/conditions/0/negate: a button press cannot be inverted'
      ])
    })

    it('refuses holds and reassert, which need a duration or an end', () => {
      expect(
        messages(
          baseRule({
            conditions: [press()],
            options: {
              holdTrueSeconds: 5,
              holdFalseSeconds: 5,
              reassertMinutes: 10
            }
          })
        )
      ).toEqual([
        '/rules/0/options/holdTrueSeconds: a button press has no duration to hold',
        '/rules/0/options/holdFalseSeconds: a button press has no duration to hold',
        '/rules/0/options/reassertMinutes: a button press switches nothing back, so there is nothing to reassert'
      ])
    })
  })
})
