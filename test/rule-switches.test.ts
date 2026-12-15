import { describe, it, expect } from 'vitest'
import { RuleSwitches, type PutReply } from '../src/rule-switches.js'
import type { RuleT, RulesDocT } from '../src/shared/schemas.js'
import type { Decision } from '../src/shared/state-types.js'
import { Value } from 'typebox/value'
import { Rule } from '../src/shared/schemas.js'

const ID_A = 'aaaaaaaa-1111-2222-3333-444444444444'
const ID_B = 'bbbbbbbb-1111-2222-3333-444444444444'

function rule(id: string, name: string, extra: Partial<RuleT> = {}): RuleT {
  return {
    id,
    name,
    enabled: true,
    dryRun: false,
    combinator: 'all',
    conditions: [
      {
        type: 'numeric',
        path: 'electrical.batteries.house.capacity.stateOfCharge',
        operator: 'lt',
        threshold: 0.25
      }
    ],
    actions: [{ type: 'setSwitch', path: `electrical.switches.${name}.state` }],
    options: {},
    ...extra
  }
}

interface Update {
  meta?: { path: string; value: Record<string, unknown> }[]
  values?: { path: string; value: unknown }[]
}

function harness(initial: RuleT[]) {
  let doc: RulesDocT = { version: 1, rules: initial }
  let decisions: Map<string, Decision> | null = new Map()
  const updates: Update[] = []
  const handlers = new Map<
    string,
    (value: unknown, reply: (r: PutReply) => void) => PutReply | undefined
  >()
  const saves: RulesDocT[] = []
  let queue: Promise<unknown> = Promise.resolve()
  const switches = new RuleSwitches({
    sendDelta: (delta) =>
      updates.push(...(delta as { updates: Update[] }).updates),
    registerPut: (path, handler) => {
      expect(handlers.has(path)).toBe(false)
      handlers.set(path, handler)
    },
    getDoc: () => doc,
    exclusive: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = queue.then(fn)
      queue = run.catch(() => undefined)
      return run
    },
    // Applies after a turn of the event loop, as a real save does, so
    // two unserialized PUTs would both read the document from before.
    save: async (next) => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      saves.push(next)
      doc = next
    },
    decisions: () => decisions
  })
  const values = (): Record<string, unknown> =>
    Object.fromEntries(
      updates.flatMap((u) => u.values ?? []).map((v) => [v.path, v.value])
    )
  const put = (path: string, value: unknown): Promise<PutReply> =>
    new Promise((resolve) => {
      const handler = handlers.get(path)
      if (handler === undefined) throw new Error(`no handler for ${path}`)
      const now = handler(value, resolve)
      if (now !== undefined) resolve(now)
    })
  return {
    switches,
    updates,
    saves,
    values,
    put,
    handlers,
    setDoc: (rules: RuleT[]) => {
      doc = { version: 1, rules }
    },
    getDoc: () => doc,
    setDecisions: (d: Map<string, Decision> | null) => {
      decisions = d
    }
  }
}

describe('RuleSwitches', () => {
  it('publishes each rule as event paths with its name and description', () => {
    const h = harness([
      rule(ID_A, 'heater', { description: 'Water heater on solar' })
    ])
    h.setDecisions(new Map([[ID_A, 'on']]))
    h.switches.sync()
    const meta = h.updates[0]?.meta ?? []
    const enabledMeta = meta.find(
      (m) => m.path === `automation.rules.${ID_A}.enabled`
    )?.value
    expect(enabledMeta).toEqual({
      updateContract: 'event',
      timeout: 0,
      displayName: 'heater',
      description: 'Water heater on solar',
      supportsPut: true
    })
    const activeMeta = meta.find(
      (m) => m.path === `automation.rules.${ID_A}.active`
    )?.value
    expect(activeMeta?.['updateContract']).toBe('event')
    expect(activeMeta?.['supportsPut']).toBeUndefined()
    expect(h.values()).toEqual({
      [`automation.rules.${ID_A}.enabled`]: true,
      [`automation.rules.${ID_A}.active`]: true
    })
    expect([...h.handlers.keys()]).toEqual([`automation.rules.${ID_A}.enabled`])
  })

  it('sends nothing when nothing changed, and only what changed', () => {
    const h = harness([rule(ID_A, 'heater')])
    h.setDecisions(new Map([[ID_A, 'off']]))
    h.switches.sync()
    const before = h.updates.length
    h.switches.sync()
    expect(h.updates.length).toBe(before)

    h.setDecisions(new Map([[ID_A, 'on']]))
    h.switches.sync()
    expect(h.updates.at(-1)).toEqual({
      values: [{ path: `automation.rules.${ID_A}.active`, value: true }]
    })
  })

  it('reads a paused rule as not active and an unknown decision as null', () => {
    const h = harness([
      rule(ID_A, 'heater', { enabled: false }),
      rule(ID_B, 'anchor')
    ])
    h.setDecisions(new Map([[ID_B, 'unknown']]))
    h.switches.sync()
    expect(h.values()[`automation.rules.${ID_A}.active`]).toBe(false)
    expect(h.values()[`automation.rules.${ID_B}.active`]).toBeNull()
  })

  it('serves the current values, for seeding the engine', () => {
    const h = harness([rule(ID_A, 'heater', { enabled: false })])
    // A paused rule is off before anything was sent.
    expect(h.switches.current(`automation.rules.${ID_A}.active`)).toBe(false)
    h.switches.sync()
    expect(h.switches.current(`automation.rules.${ID_A}.enabled`)).toBe(false)
    expect(h.switches.current(`automation.rules.${ID_A}.active`)).toBe(false)
    expect(h.switches.current('automation.rules.other.active')).toBe(undefined)
    // A saved document counts before it is synced.
    h.setDoc([rule(ID_A, 'heater', { enabled: true })])
    expect(h.switches.current(`automation.rules.${ID_A}.enabled`)).toBe(true)
    // Paused in a save: off at once, not the on-state sent before.
    h.setDecisions(new Map([[ID_A, 'on']]))
    h.switches.sync()
    expect(h.switches.current(`automation.rules.${ID_A}.active`)).toBe(true)
    h.setDoc([rule(ID_A, 'heater', { enabled: false })])
    expect(h.switches.current(`automation.rules.${ID_A}.active`)).toBe(false)
    // A rule removed from it no longer counts, though not yet withdrawn.
    h.setDoc([])
    expect(h.switches.current(`automation.rules.${ID_A}.active`)).toBe(
      undefined
    )
  })

  it('reads every rule as null while another server runs the rules', () => {
    const h = harness([rule(ID_A, 'heater')])
    h.setDecisions(null)
    h.switches.sync()
    expect(h.values()[`automation.rules.${ID_A}.active`]).toBeNull()
    expect(h.values()[`automation.rules.${ID_A}.enabled`]).toBe(true)
  })

  it('switches a rule off and on through a PUT and saves the document', async () => {
    const h = harness([rule(ID_A, 'heater'), rule(ID_B, 'anchor')])
    h.switches.sync()
    const path = `automation.rules.${ID_A}.enabled`
    await expect(h.put(path, false)).resolves.toEqual({
      state: 'COMPLETED',
      statusCode: 200
    })
    expect(h.getDoc().rules.map((r) => r.enabled)).toEqual([false, true])
    await expect(h.put(path, 1)).resolves.toMatchObject({ statusCode: 200 })
    expect(h.getDoc().rules[0]?.enabled).toBe(true)
    expect(h.saves).toHaveLength(2)
  })

  it('does not save when the rule already has the wanted state', async () => {
    const h = harness([rule(ID_A, 'heater')])
    h.switches.sync()
    await h.put(`automation.rules.${ID_A}.enabled`, true)
    expect(h.saves).toHaveLength(0)
  })

  it('refuses a value that is not on or off', async () => {
    const h = harness([rule(ID_A, 'heater')])
    h.switches.sync()
    await expect(
      h.put(`automation.rules.${ID_A}.enabled`, 'yes')
    ).resolves.toMatchObject({ statusCode: 400 })
    expect(h.saves).toHaveLength(0)
    // Answered by returning, before the server records the PUT as pending.
    const handler = h.handlers.get(`automation.rules.${ID_A}.enabled`)
    expect(handler?.('yes', () => undefined)).toMatchObject({ statusCode: 400 })
  })

  it('keeps two quick PUTs from overwriting each other', async () => {
    const h = harness([rule(ID_A, 'heater'), rule(ID_B, 'anchor')])
    h.switches.sync()
    await Promise.all([
      h.put(`automation.rules.${ID_A}.enabled`, false),
      h.put(`automation.rules.${ID_B}.enabled`, false)
    ])
    expect(h.getDoc().rules.map((r) => r.enabled)).toEqual([false, false])
  })

  it('empties and withdraws a deleted rule, and answers its PUT with 404', async () => {
    const h = harness([rule(ID_A, 'heater'), rule(ID_B, 'anchor')])
    h.switches.sync()
    h.setDoc([rule(ID_B, 'anchor')])
    h.switches.sync()
    const last = h.updates.at(-1)
    expect(last?.meta).toEqual([
      {
        path: `automation.rules.${ID_A}.enabled`,
        value: { supportsPut: false }
      }
    ])
    expect(last?.values).toEqual([
      { path: `automation.rules.${ID_A}.enabled`, value: null },
      { path: `automation.rules.${ID_A}.active`, value: null }
    ])
    await expect(
      h.put(`automation.rules.${ID_A}.enabled`, true)
    ).resolves.toMatchObject({ statusCode: 404 })

    // Back again: the handler from before still serves it.
    h.setDoc([rule(ID_A, 'heater'), rule(ID_B, 'anchor')])
    h.switches.sync()
    expect(h.values()[`automation.rules.${ID_A}.enabled`]).toBe(true)
  })

  it('sends the meta again when a rule is renamed', () => {
    const h = harness([rule(ID_A, 'heater')])
    h.switches.sync()
    h.setDoc([rule(ID_A, 'boiler')])
    h.switches.sync()
    const last = h.updates.at(-1)
    expect(last?.values).toBeUndefined()
    expect(last?.meta?.[0]?.value['displayName']).toBe('boiler')
  })

  it('empties every path on clear', () => {
    const h = harness([rule(ID_A, 'heater')])
    h.switches.sync()
    h.switches.clear()
    expect(h.values()).toEqual({
      [`automation.rules.${ID_A}.enabled`]: null,
      [`automation.rules.${ID_A}.active`]: null
    })
  })
})

describe('Rule description', () => {
  it('is optional and limited to 200 characters', () => {
    expect(Value.Check(Rule, rule(ID_A, 'heater'))).toBe(true)
    expect(
      Value.Check(Rule, rule(ID_A, 'heater', { description: 'x'.repeat(200) }))
    ).toBe(true)
    expect(
      Value.Check(Rule, rule(ID_A, 'heater', { description: 'x'.repeat(201) }))
    ).toBe(false)
  })
})
