import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Engine, type EngineClock, type EngineDeps } from '../src/engine.js'
import { RulesStore } from '../src/store.js'
import type { RuleT, RulesDocT } from '../src/shared/schemas.js'

class FakeClock implements EngineClock {
  mono = 0
  wall = new Date('2026-08-10T12:00:00Z').getTime()
  monoMs(): number {
    return this.mono
  }
  wallMs(): number {
    return this.wall
  }
  wallDate(): Date {
    return new Date(this.wall)
  }
  advance(ms: number): void {
    this.mono += ms
    this.wall += ms
  }
}

interface Harness {
  engine: Engine
  clock: FakeClock
  push(path: string, value: unknown): void
  puts: Array<{ path: string; value: unknown }>
  deltas: object[]
  model: Record<string, unknown>
  dir: string
}

const SOLAR = 'electrical.solar.258.current'
const HEATER = 'electrical.switches.bank.10.3.state'

function waterHeaterRule(over: Partial<RuleT> = {}): RuleT {
  return {
    id: 'aaaaaaaa-1111-2222-3333-444444444444',
    name: 'Water heater on solar',
    enabled: true,
    dryRun: false,
    combinator: 'all',
    conditions: [
      {
        type: 'numeric',
        path: SOLAR,
        operator: 'gt',
        threshold: 4,
        clearThreshold: 1
      }
    ],
    actions: [{ type: 'setSwitch', path: HEATER }],
    options: {},
    ...over
  }
}

const doc = (...rules: RuleT[]): RulesDocT => ({ version: 1, rules })

interface HarnessOptions {
  /** A previous harness's data dir and clock, to start the plugin again. */
  dir?: string
  clock?: FakeClock
  /** Replaces the switching backend's reply, unless it returns undefined. */
  reply?: (path: string) => Promise<unknown> | undefined
  /** Metadata units by path. */
  units?: Record<string, string>
  decisionChanged?: () => void
}

function harness(
  model: Record<string, unknown> = {},
  opts: HarnessOptions = {}
): Harness {
  const clock = opts.clock ?? new FakeClock()
  const subs = new Map<string, (value: unknown) => void>()
  const puts: Array<{ path: string; value: unknown }> = []
  const deltas: object[] = []
  const dir = opts.dir ?? mkdtempSync(path.join(tmpdir(), 'sk-rules-test-'))

  const deps: EngineDeps = {
    subscribe: (p, cb) => {
      subs.set(p, cb)
      return () => subs.delete(p)
    },
    getCurrent: (p) => {
      const v = model[p]
      return v === undefined ? undefined : { value: v }
    },
    put: async (p, value) => {
      puts.push({ path: p, value })
      const replaced = opts.reply?.(p)
      if (replaced !== undefined) return replaced
      model[p] = value
      // Real switching echoes the new state back as a bus delta.
      subs.get(p)?.(value)
      return { state: 'COMPLETED', statusCode: 200 }
    },
    sendDelta: (d) => deltas.push(d),
    getUnits: (p) => opts.units?.[p],
    setStatus: () => undefined,
    setError: () => undefined,
    debug: () => undefined,
    store: new RulesStore(dir),
    clock,
    scheduleTick: false,
    ...(opts.decisionChanged ? { decisionChanged: opts.decisionChanged } : {})
  }
  const engine = new Engine(
    { tickSeconds: 1, defaultStaleSeconds: 300, verbose: false },
    deps
  )
  return {
    engine,
    clock,
    push: (p, value) => {
      model[p] = value
      subs.get(p)?.(value)
    },
    puts,
    deltas,
    model,
    dir
  }
}

let h: Harness
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  h.engine.stop()
  rmSync(h.dir, { recursive: true, force: true })
  vi.useRealTimers()
})

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0)
}

describe('Engine — follow rules', () => {
  it('drives the water heater from solar current with hysteresis', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    await flush()
    // No solar data yet: decision unknown, nothing sent
    expect(h.puts).toEqual([])

    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])

    // Dip below trigger but above clear threshold: latched, no traffic
    h.clock.advance(5000)
    h.push(SOLAR, 2)
    await flush()
    expect(h.puts).toHaveLength(1)

    // Below clear threshold: off
    h.clock.advance(5000)
    h.push(SOLAR, 0.3)
    await flush()
    expect(h.puts).toEqual([
      { path: HEATER, value: 1 },
      { path: HEATER, value: 0 }
    ])
  })

  it('reports each committed decision as it happens', async () => {
    const seen: string[] = []
    h = harness(
      { [HEATER]: 0 },
      {
        decisionChanged: () =>
          seen.push(
            h.engine.decisionsById().get(waterHeaterRule().id) ?? 'none'
          )
      }
    )
    h.engine.start(doc(waterHeaterRule()))
    await flush()
    expect(seen).toEqual([])
    h.push(SOLAR, 5)
    expect(seen).toEqual(['on'])
    h.clock.advance(5000)
    h.push(SOLAR, 2)
    expect(seen).toEqual(['on'])
    h.clock.advance(5000)
    h.push(SOLAR, 0.3)
    expect(seen).toEqual(['on', 'off'])
  })

  it("reads another rule's flag again on a reload", async () => {
    const flag = 'automation.rules.bbbbbbbb-1111.enabled'
    h = harness({ [HEATER]: 0, [flag]: true })
    const rule = waterHeaterRule({
      enabled: false,
      conditions: [{ type: 'switch', path: flag, equals: 1 }]
    })
    h.engine.start(doc(rule))
    await flush()
    // One save enables this rule and pauses the other; the flag is not
    // published yet when the engine reloads.
    h.model[flag] = false
    h.engine.reload(doc({ ...rule, enabled: true }))
    await flush()
    expect(h.puts).toEqual([])
  })

  it('suppresses the startup PUT when the switch already agrees', async () => {
    h = harness({ [HEATER]: 1, [SOLAR]: 6 })
    h.engine.start(doc(waterHeaterRule()))
    await flush()
    expect(h.puts).toEqual([])
    const state = h.engine.getState()
    expect(state.rules[0]?.decision).toBe('on')
    expect(state.rules[0]?.lastActions[0]?.kind).toBe('skippedAlreadySet')
  })

  it('lets a manual override stick until the next transition', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toHaveLength(1)

    // Someone turns the heater off at the panel; solar keeps shining.
    h.clock.advance(60_000)
    h.push(HEATER, 0)
    h.push(SOLAR, 6)
    h.push(SOLAR, 7)
    await flush()
    expect(h.puts).toHaveLength(1) // no re-PUT: decision didn't change

    // Falling edge finds the switch already off: still no traffic.
    h.clock.advance(5000)
    h.push(SOLAR, 0.2)
    await flush()
    expect(h.puts).toHaveLength(1)
    expect(h.engine.getState().rules[0]?.lastActions[0]?.kind).toBe(
      'skippedAlreadySet'
    )

    // The next rising transition re-takes control.
    h.clock.advance(5000)
    h.push(SOLAR, 6)
    await vi.advanceTimersByTimeAsync(2100) // PUT throttle spacing
    expect(h.puts.at(-1)).toEqual({ path: HEATER, value: 1 })
  })

  it('reasserts on schedule when configured', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule({ options: { reassertMinutes: 1 } })))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toHaveLength(1)

    // Manual off, then the reassert interval elapses.
    h.push(HEATER, 0)
    h.clock.advance(61_000)
    h.engine.tick()
    await vi.advanceTimersByTimeAsync(2100) // PUT throttle spacing
    expect(h.puts.at(-1)).toEqual({ path: HEATER, value: 1 })
  })

  it('holds the last decision while inputs are stale', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toHaveLength(1)

    // Solar path goes silent past the TTL
    h.clock.advance(301_000)
    h.engine.tick()
    await flush()
    const state = h.engine.getState()
    expect(state.rules[0]?.raw).toBe('unknown')
    expect(state.rules[0]?.decision).toBe('on') // held
    expect(state.rules[0]?.conditions[0]?.stale).toBe(true)
    expect(h.puts).toHaveLength(1) // no flapping
  })

  it('dry-run records but never PUTs', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule({ dryRun: true })))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([])
    const state = h.engine.getState()
    expect(state.rules[0]?.lastActions[0]?.kind).toBe('dryRun')
  })
})

describe('Engine — pulse and notification rules', () => {
  const SOC = 'electrical.batteries.60.capacity.stateOfCharge'
  const STARTER = 'electrical.switches.bank.50.1.state'

  const genRule = (over: Partial<RuleT> = {}): RuleT => ({
    id: 'cccccccc-1111-2222-3333-444444444444',
    name: 'Gen start',
    enabled: true,
    dryRun: false,
    combinator: 'all',
    conditions: [
      {
        type: 'numeric',
        path: SOC,
        operator: 'lt',
        threshold: 0.25,
        clearThreshold: 0.3
      }
    ],
    actions: [
      { type: 'pulse', path: STARTER, seconds: 30 },
      {
        type: 'notification',
        pathSuffix: 'generator.autostart',
        state: 'alert',
        method: ['visual'],
        message: 'Generator autostart'
      }
    ],
    options: { cooldownSeconds: 1800 },
    ...over
  })

  it('pulses on the rising edge, reverts after the duration', async () => {
    h = harness({ [STARTER]: 0 })
    h.engine.start(doc(genRule()))
    h.push(SOC, 0.2)
    await flush()
    expect(h.puts).toEqual([{ path: STARTER, value: 1 }])
    expect(h.deltas).toHaveLength(1) // notification raised

    h.clock.advance(30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.puts.at(-1)).toEqual({ path: STARTER, value: 0 })
  })

  it('enforces cooldown across edges and persists it', async () => {
    h = harness({ [STARTER]: 0 })
    h.engine.start(doc(genRule()))
    h.push(SOC, 0.2)
    await flush()
    h.clock.advance(30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.puts).toHaveLength(2) // on + revert

    // SOC recovers past clear, then drops again inside the cooldown
    h.push(SOC, 0.35)
    await flush()
    h.clock.advance(60_000)
    h.push(SOC, 0.2)
    await flush()
    expect(h.puts).toHaveLength(2) // suppressed
    const state = h.engine.getState()
    expect(
      state.rules[0]?.lastActions.some((a) => a.kind === 'suppressedCooldown')
    ).toBe(true)
    expect(state.rules[0]?.cooldownRemainingMs ?? 0).toBeGreaterThan(0)

    // Past the cooldown it fires again
    h.push(SOC, 0.35)
    await flush()
    h.clock.advance(1800_000)
    h.push(SOC, 0.2)
    await vi.advanceTimersByTimeAsync(2100)
    expect(h.puts.at(-1)).toEqual({ path: STARTER, value: 1 })
  })

  it('clears the notification when the rule is paused via reload', async () => {
    h = harness({ [STARTER]: 0 })
    const rule = genRule()
    h.engine.start(doc(rule))
    h.push(SOC, 0.2)
    await flush()
    expect(h.deltas).toHaveLength(1)

    h.engine.reload(doc({ ...rule, enabled: false }))
    await flush()
    expect(h.deltas).toHaveLength(2)
    const last = h.deltas.at(-1) as {
      updates: Array<{ values: Array<{ value: { state: string } }> }>
    }
    expect(last.updates[0]?.values[0]?.value.state).toBe('normal')
  })

  it('recovers a crashed pulse on the next start', async () => {
    h = harness({ [STARTER]: 1 })
    const store = new RulesStore(h.dir)
    store.saveRuntimeStateSync({
      pulses: [
        {
          ruleId: 'cccccccc-1111-2222-3333-444444444444',
          target: STARTER,
          revertValue: 0,
          deadlineWall: h.clock.wallMs() - 1000
        }
      ],
      lastPulseAt: {},
      lastPosition: null,
      decisions: {}
    })
    h.engine.start(doc(genRule()))
    await flush()
    expect(h.puts[0]).toEqual({ path: STARTER, value: 0 })
  })
})

describe('Engine — reload and state', () => {
  it('reload swaps rules without leaking subscriptions', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toHaveLength(1)

    // Remove the rule; pushing solar must no longer do anything
    h.engine.reload(doc())
    h.push(SOLAR, 0.1)
    h.push(SOLAR, 9)
    await flush()
    expect(h.puts).toHaveLength(1)
    expect(h.engine.getState().rules).toHaveLength(0)
  })

  it('getState reports a paused rule with live condition display', async () => {
    h = harness({ [HEATER]: 0, [SOLAR]: 5 })
    h.engine.start(doc(waterHeaterRule({ enabled: false })))
    await flush()
    expect(h.puts).toEqual([])
    const state = h.engine.getState()
    expect(state.rules[0]?.enabled).toBe(false)
    expect(state.rules[0]?.conditions[0]?.value).toBe(5)
    expect(state.rules[0]?.decision).toBe('unknown')
  })

  it('testRule evaluates without mutating latches or acting', async () => {
    h = harness({ [HEATER]: 0, [SOLAR]: 5 })
    h.engine.start(doc(waterHeaterRule({ dryRun: false })))
    await flush()
    const before = h.puts.length
    const result = h.engine.testRule('aaaaaaaa-1111-2222-3333-444444444444')
    expect(result?.raw).toBe('true')
    expect(result?.wouldDo[0]).toContain('set')
    expect(h.puts).toHaveLength(before)
    expect(h.engine.testRule('nope')).toBe(null)
  })
})

describe('Engine — decisions across a restart and a reload', () => {
  const RULE_ID = 'aaaaaaaa-1111-2222-3333-444444444444'
  const SOC = 'electrical.batteries.60.capacity.stateOfCharge'
  const STARTER = 'electrical.switches.bank.50.1.state'
  const genRule = (): RuleT => ({
    id: 'cccccccc-1111-2222-3333-444444444444',
    name: 'Gen start',
    enabled: true,
    dryRun: false,
    combinator: 'all',
    conditions: [
      {
        type: 'numeric',
        path: SOC,
        operator: 'lt',
        threshold: 0.25,
        clearThreshold: 0.3
      }
    ],
    actions: [
      { type: 'pulse', path: STARTER, seconds: 30 },
      {
        type: 'notification',
        pathSuffix: 'generator.autostart',
        state: 'alert',
        method: ['visual'],
        message: 'Generator autostart'
      }
    ],
    options: { cooldownSeconds: 1800 }
  })
  const states = (deltas: object[]): string[] =>
    deltas.map(
      (d) =>
        (
          d as {
            updates: Array<{ values: Array<{ value: { state: string } }> }>
          }
        ).updates[0]?.values[0]?.value.state ?? ''
    )

  /** Stops the plugin and starts it again on the same data and model. */
  const restart = (rules: RuleT[], opts: HarnessOptions = {}): void => {
    const first = h
    first.engine.stop()
    h = harness(first.model, { dir: first.dir, clock: first.clock, ...opts })
    h.engine.start(doc(...rules))
  }

  it('keeps a decision across a restart, so a manual override stays', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])
    const committedAt = h.engine.getState().rules[0]?.decisionSince

    // Someone turns the heater off at the panel, then the server restarts.
    h.push(HEATER, 0)
    h.clock.advance(60_000)
    restart([waterHeaterRule()])
    h.push(SOLAR, 6)
    await flush()
    expect(h.puts).toEqual([])
    const rule = h.engine.getState().rules[0]
    expect(rule?.decision).toBe('on')
    expect(rule?.decisionSince).toBe(committedAt)
  })

  it('follows a transition that happened while it was stopped', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()

    h.model[SOLAR] = 0.3
    restart([waterHeaterRule()])
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 0 }])
    expect(h.engine.getState().rules[0]?.decision).toBe('off')
  })

  it('keeps a latched condition across a restart', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    // Between the clear threshold (1) and the trigger (4): still latched on.
    h.push(SOLAR, 2)
    await flush()

    restart([waterHeaterRule()])
    await flush()
    expect(h.puts).toEqual([])
    expect(h.engine.getState().rules[0]?.decision).toBe('on')
  })

  it('evaluates changed conditions afresh', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    h.push(SOLAR, 2)
    await flush()

    const stricter = waterHeaterRule({
      conditions: [
        {
          type: 'numeric',
          path: SOLAR,
          operator: 'gt',
          threshold: 3,
          clearThreshold: 1
        }
      ]
    })
    restart([stricter])
    await flush()
    // The latch was for other thresholds: 2 is below this trigger.
    expect(h.puts).toEqual([{ path: HEATER, value: 0 }])
  })

  it('starts over when going live, since a dry-run decision never reached the switch', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule({ dryRun: true })))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([])
    expect(h.engine.getState().rules[0]?.decision).toBe('on')

    restart([waterHeaterRule({ dryRun: false })])
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])
  })

  it('starts over when the rule switches something else', async () => {
    const OTHER = 'electrical.switches.bank.10.4.state'
    h = harness({ [HEATER]: 0, [OTHER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()

    restart([
      waterHeaterRule({ actions: [{ type: 'setSwitch', path: OTHER }] })
    ])
    await flush()
    expect(h.puts).toEqual([{ path: OTHER, value: 1 }])
  })

  it('does not keep a decision whose PUT failed', async () => {
    h = harness(
      { [HEATER]: 0 },
      { reply: () => Promise.reject(new Error('no handler')) }
    )
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await vi.advanceTimersByTimeAsync(5100) // first attempt and its retry
    expect(h.puts).toHaveLength(2)
    expect(h.engine.getState().rules[0]?.error).toContain('no handler')

    restart([waterHeaterRule()], { reply: undefined })
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])
  })

  it('keeps a decision again once a failed reassert is followed by one that went through', async () => {
    let failing = false
    h = harness(
      { [HEATER]: 0 },
      {
        reply: () =>
          failing ? Promise.reject(new Error('bus down')) : undefined
      }
    )
    h.engine.start(doc(waterHeaterRule({ options: { reassertMinutes: 1 } })))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toHaveLength(1)

    failing = true
    h.push(HEATER, 0)
    h.clock.advance(61_000)
    h.engine.tick()
    h.clock.advance(5100)
    await vi.advanceTimersByTimeAsync(5100) // the reassert and its retry
    expect(h.puts).toHaveLength(3)

    failing = false
    h.clock.advance(61_000)
    h.engine.tick()
    await flush()
    expect(h.puts).toHaveLength(4)
    expect(h.model[HEATER]).toBe(1)

    h.push(HEATER, 0)
    restart([waterHeaterRule({ options: { reassertMinutes: 1 } })], {
      reply: undefined
    })
    await flush()
    expect(h.puts).toEqual([])
  })

  it('does not keep a decision whose PUT was unanswered at the stop', async () => {
    h = harness({ [HEATER]: 0 }, { reply: () => new Promise(() => undefined) })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toHaveLength(1)

    restart([waterHeaterRule()], { reply: undefined })
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])
  })

  it('raises the notification of a rule that comes back on, without pulsing', async () => {
    h = harness({ [STARTER]: 0 })
    h.engine.start(doc(genRule()))
    h.push(SOC, 0.2)
    await flush()
    h.clock.advance(30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.puts).toHaveLength(2) // pulse on + revert
    expect(states(h.deltas)).toEqual(['alert'])

    restart([genRule()])
    await flush()
    expect(h.puts).toEqual([])
    expect(states(h.deltas)).toEqual(['alert'])
  })

  it('keeps a rule on across a restart when it reads a notification another restored rule raises', async () => {
    const RAISED = 'notifications.solar.high'
    const DECK = 'electrical.switches.bank.10.5.state'
    const raiser = waterHeaterRule({
      actions: [
        {
          type: 'notification',
          pathSuffix: 'solar.high',
          state: 'alert',
          method: ['visual'],
          message: 'Solar high'
        }
      ]
    })
    const follower = waterHeaterRule({
      id: 'bbbbbbbb-1111-2222-3333-444444444444',
      conditions: [{ type: 'notification', path: RAISED, atLeast: 'alert' }],
      actions: [{ type: 'setSwitch', path: DECK }]
    })
    h = harness({ [DECK]: 0 })
    h.engine.start(doc(raiser, follower))
    h.push(SOLAR, 5)
    await flush()
    // The server echoes the raised notification to its readers.
    h.push(RAISED, {
      state: 'alert',
      method: ['visual'],
      message: 'Solar high'
    })
    await flush()
    expect(h.puts).toEqual([{ path: DECK, value: 1 }])

    // A server restart drops every notification.
    delete h.model[RAISED]
    h.clock.advance(60_000)
    restart([raiser, follower])
    await flush()
    expect(h.puts).toEqual([])
    expect(h.engine.getState().rules[1]?.decision).toBe('on')
  })

  it('raises a notification once for a rule that turns on at the start', async () => {
    h = harness({ [STARTER]: 0, [SOC]: 0.35 })
    h.engine.start(doc(genRule()))
    await flush()
    expect(h.engine.getState().rules[0]?.decision).toBe('off')

    h.model[SOC] = 0.2
    restart([genRule()])
    await flush()
    expect(states(h.deltas)).toEqual(['alert'])
  })

  it('saves a latch that moves without a transition, so a crash keeps it', async () => {
    const DOOR = 'electrical.switches.bank.10.9.state'
    const rule = waterHeaterRule({
      conditions: [
        {
          type: 'numeric',
          path: SOLAR,
          operator: 'gt',
          threshold: 4,
          clearThreshold: 1
        },
        { type: 'switch', path: DOOR, equals: 1 }
      ]
    })
    h = harness({ [HEATER]: 0, [SOLAR]: 0.5, [DOOR]: 0 })
    h.engine.start(doc(rule))
    await flush()
    expect(h.engine.getState().rules[0]?.decision).toBe('off')

    // The solar condition latches on while the other keeps the rule off.
    h.push(SOLAR, 5)
    h.push(SOLAR, 2)
    await flush()

    // A crash: no stop(), so only what was saved along the way survives.
    const first = h
    h = harness(first.model, { dir: first.dir, clock: first.clock })
    h.model[DOOR] = 1
    h.engine.start(doc(rule))
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])
  })

  it('never saves a decision ahead of a switch PUT listed after a pulse', async () => {
    const SOC = 'electrical.batteries.60.capacity.stateOfCharge'
    const STARTER = 'electrical.switches.bank.50.1.state'
    const saved = vi.spyOn(RulesStore.prototype, 'saveRuntimeStateSync')
    h = harness(
      { [STARTER]: 0, [HEATER]: 0 },
      {
        // The switch PUT goes out but is never answered.
        reply: (p) => (p === HEATER ? new Promise(() => undefined) : undefined)
      }
    )
    h.engine.start(
      doc(
        waterHeaterRule({
          conditions: [
            { type: 'numeric', path: SOC, operator: 'lt', threshold: 0.25 }
          ],
          actions: [
            { type: 'pulse', path: STARTER, seconds: 30 },
            { type: 'setSwitch', path: HEATER }
          ]
        })
      )
    )
    h.push(SOC, 0.2)
    await flush()
    expect(h.puts.map((p) => p.path)).toContain(HEATER)
    const decisions = saved.mock.calls.map(([state]) => state.decisions)
    expect(decisions.some((d) => RULE_ID in d)).toBe(false)
    saved.mockRestore()
  })

  it('keeps the decision of an unchanged rule across a reload', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    h.push(HEATER, 0)

    h.clock.advance(5000) // past the PUT throttle spacing
    h.engine.reload(doc(waterHeaterRule({ name: 'Heater' })))
    h.push(SOLAR, 6)
    await flush()
    expect(h.puts).toHaveLength(1)
    expect(h.engine.getState().rules[0]?.decision).toBe('on')
    expect(h.engine.getState().rules[0]?.id).toBe(RULE_ID)
  })
})

describe('Engine — values in a notification message', () => {
  const FRIDGE = 'environment.inside.refrigerator.temperature'
  const OUTAGE = 'network.providers.starlink.outage.duration'

  const fridgeRule = (over: Partial<RuleT> = {}): RuleT => ({
    id: 'dddddddd-1111-2222-3333-444444444444',
    name: 'Fridge warm',
    enabled: true,
    dryRun: false,
    combinator: 'all',
    conditions: [
      { type: 'numeric', path: FRIDGE, operator: 'gt', threshold: 284.15 }
    ],
    actions: [
      {
        type: 'notification',
        pathSuffix: 'fridge.warm',
        state: 'warn',
        method: ['visual'],
        message: 'Fridge at {' + FRIDGE + '}'
      }
    ],
    options: {},
    ...over
  })

  type NotificationDelta = {
    updates: Array<{
      values: Array<{ value: { state: string; message: string } }>
    }>
  }
  const sent = (i: number): { state: string; message: string } | undefined =>
    (h.deltas[i] as NotificationDelta | undefined)?.updates[0]?.values[0]?.value

  it('fills a placeholder in display units on the rising edge', async () => {
    h = harness({}, { units: { [FRIDGE]: 'K' } })
    h.engine.start(doc(fridgeRule()))
    h.push(FRIDGE, 285.35)
    await flush()
    expect(sent(0)).toMatchObject({
      state: 'warn',
      message: 'Fridge at 12.2 °C'
    })
  })

  it('clears with the text it was raised with', async () => {
    h = harness({}, { units: { [FRIDGE]: 'K' } })
    h.engine.start(doc(fridgeRule()))
    h.push(FRIDGE, 285.35)
    await flush()
    h.push(FRIDGE, 290.15)
    await flush()
    expect(h.deltas).toHaveLength(1) // still on: no second raise
    h.push(FRIDGE, 280.15)
    await flush()
    expect(sent(1)).toMatchObject({
      state: 'normal',
      message: 'Fridge at 12.2 °C'
    })
  })

  it('keeps the raised text when a reload pauses the rule', async () => {
    h = harness({}, { units: { [FRIDGE]: 'K' } })
    const rule = fridgeRule()
    h.engine.start(doc(rule))
    h.push(FRIDGE, 285.35)
    await flush()
    h.engine.reload(doc({ ...rule, name: 'Renamed' }))
    h.engine.reload(doc({ ...rule, enabled: false }))
    await flush()
    expect(sent(h.deltas.length - 1)).toMatchObject({
      state: 'normal',
      message: 'Fridge at 12.2 °C'
    })
  })

  it('renders a value that goes stale while held as ?', async () => {
    h = harness()
    const rule = fridgeRule({
      conditions: [
        {
          type: 'numeric',
          path: OUTAGE,
          operator: 'gt',
          threshold: 30,
          staleSeconds: 60
        },
        { type: 'string', path: 'navigation.state', equals: 'anchored' }
      ],
      combinator: 'any',
      actions: [
        {
          type: 'notification',
          pathSuffix: 'starlink.restored',
          state: 'alert',
          method: ['visual'],
          message: 'Restored after {' + OUTAGE + '} s ({navigation.state})'
        }
      ]
    })
    h.engine.start(doc(rule))
    h.push(OUTAGE, 95)
    await flush()
    expect(sent(0)?.message).toBe('Restored after 95 s (?)')

    h.push(OUTAGE, 0)
    h.push('navigation.state', 'moored')
    await flush()
    expect(sent(1)?.state).toBe('normal')
    h.clock.advance(120_000)
    h.push('navigation.state', 'anchored')
    await flush()
    // The outage reading is two minutes old against a 60 s limit.
    expect(sent(2)?.message).toBe('Restored after ? s (anchored)')
  })

  it('leaves braces alone unless a condition reads the path', async () => {
    h = harness()
    const rule = fridgeRule()
    const action = rule.actions[0]
    if (action?.type !== 'notification') throw new Error('fixture')
    action.message = 'Fridge {warm} {} {electrical.batteries.house.voltage}'
    h.engine.start(doc(rule))
    h.push(FRIDGE, 290)
    await flush()
    expect(sent(0)?.message).toBe(
      'Fridge {warm} {} {electrical.batteries.house.voltage}'
    )
  })

  it('shows the filled message in a dry run and in a test', async () => {
    h = harness()
    h.engine.start(doc(fridgeRule({ dryRun: true })))
    h.push(FRIDGE, 290)
    await flush()
    expect(h.deltas).toHaveLength(0)
    const actions = h.engine.getState().rules[0]?.lastActions ?? []
    expect(actions.at(-1)?.detail).toBe('would notify: Fridge at 290')
    expect(
      h.engine.testRule('dddddddd-1111-2222-3333-444444444444')?.wouldDo
    ).toEqual(['raise notifications.fridge.warm (warn): Fridge at 290'])
  })
})

describe('Engine — notification conditions', () => {
  const ANCHOR = 'notifications.navigation.anchor'
  const DECK = 'electrical.switches.bank.10.5.state'
  const deckOnAnchor = (over: Partial<RuleT> = {}): RuleT =>
    waterHeaterRule({
      name: 'Deck lights on anchor alarm',
      conditions: [{ type: 'notification', path: ANCHOR, atLeast: 'alarm' }],
      actions: [{ type: 'setSwitch', path: DECK }],
      ...over
    })
  const alarm = (state: string) => ({
    state,
    method: ['visual', 'sound'],
    message: 'Anchor dragging'
  })

  it('switches on while the anchor alarm is raised, off once cleared', async () => {
    h = harness({ [DECK]: 0 })
    h.engine.start(doc(deckOnAnchor()))
    await flush()
    expect(h.puts).toEqual([])

    h.push(ANCHOR, alarm('emergency'))
    await flush()
    expect(h.puts).toEqual([{ path: DECK, value: 1 }])

    h.clock.advance(5000)
    h.push(ANCHOR, null)
    await flush()
    expect(h.puts).toEqual([
      { path: DECK, value: 1 },
      { path: DECK, value: 0 }
    ])
  })

  it('keeps a raised alarm however long ago it was sent', async () => {
    h = harness({ [DECK]: 0 })
    h.engine.start(doc(deckOnAnchor()))
    h.push(ANCHOR, alarm('alarm'))
    await flush()
    h.clock.advance(3_600_000)
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.puts).toEqual([{ path: DECK, value: 1 }])
    const cond = h.engine.getState().rules[0]?.conditions[0]
    expect(cond?.stale).toBe(false)
    expect(cond?.truth).toBe('true')
  })

  it('ignores a warning below the chosen state', async () => {
    h = harness({ [DECK]: 0 })
    h.engine.start(doc(deckOnAnchor()))
    h.push(ANCHOR, alarm('warn'))
    await flush()
    expect(h.puts).toEqual([])
    expect(h.engine.getState().rules[0]?.conditions[0]?.truth).toBe('false')
  })
})

describe('Engine — boolean inputs and outputs', () => {
  const MOTION = 'zigbee.main.saloonMotion.occupancy'
  const LIGHT = 'zigbee.main.deckLight.state'
  const lightOnMotion = (): RuleT =>
    waterHeaterRule({
      name: 'Deck light on motion',
      conditions: [
        { type: 'switch', path: MOTION, equals: 1, staleSeconds: 0 }
      ],
      actions: [{ type: 'setSwitch', path: LIGHT }]
    })

  it('follows a true/false sensor', async () => {
    h = harness({ [LIGHT]: false })
    h.engine.start(doc(lightOnMotion()))
    h.push(MOTION, true)
    await flush()
    expect(h.puts).toEqual([{ path: LIGHT, value: 1 }])
    h.clock.advance(5000)
    h.push(MOTION, false)
    await flush()
    expect(h.puts).toEqual([
      { path: LIGHT, value: 1 },
      { path: LIGHT, value: 0 }
    ])
  })

  it('takes a true/false output that already agrees as set', async () => {
    h = harness({ [LIGHT]: true, [MOTION]: true })
    h.engine.start(doc(lightOnMotion()))
    await flush()
    expect(h.puts).toEqual([])
  })
})

describe('Engine — a decision that turns while its PUT is pending', () => {
  it('sends the off value although the switch still reads off', async () => {
    h = harness(
      { [HEATER]: 0 },
      {
        // The relay never confirms, so the ON stays in flight.
        reply: (p) =>
          p === HEATER ? Promise.resolve({ state: 'PENDING' }) : undefined
      }
    )
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])

    h.clock.advance(5000)
    h.push(SOLAR, 0.3)
    await flush()
    // Timeout, retry and timeout again release the queue.
    for (let i = 0; i < 30; i++) {
      h.clock.advance(2000)
      await vi.advanceTimersByTimeAsync(2000)
    }
    expect(h.puts.at(-1)).toEqual({ path: HEATER, value: 0 })
  })
})

describe('Engine — switches that stay on', () => {
  const keepOnRule = (over: Partial<RuleT> = {}): RuleT =>
    waterHeaterRule({
      actions: [{ type: 'setSwitch', path: HEATER, keepOn: true }],
      ...over
    })

  it('switches on, and leaves the switch on when the conditions clear', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(keepOnRule()))
    h.push(SOLAR, 5)
    await flush()
    h.clock.advance(5000)
    h.push(SOLAR, 0.3)
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])
    expect(h.engine.getState().rules[0]?.decision).toBe('off')
  })

  it('never reasserts off', async () => {
    h = harness({ [HEATER]: 1, [SOLAR]: 0.3 })
    h.engine.start(doc(keepOnRule({ options: { reassertMinutes: 1 } })))
    await flush()
    h.clock.advance(61_000)
    h.engine.tick()
    await vi.advanceTimersByTimeAsync(2100)
    expect(h.puts).toEqual([])
  })

  it('says in a test that it leaves the switch alone', async () => {
    h = harness({ [HEATER]: 1, [SOLAR]: 0.3 })
    h.engine.start(doc(keepOnRule()))
    await flush()
    expect(
      h.engine.testRule('aaaaaaaa-1111-2222-3333-444444444444')?.wouldDo
    ).toEqual([`leave ${HEATER} as it is`])
  })
})

describe('Engine — taking the rules over from another server', () => {
  const SOC = 'electrical.batteries.60.capacity.stateOfCharge'
  const STARTER = 'electrical.switches.bank.50.1.state'
  const genRule = (): RuleT => ({
    id: 'cccccccc-1111-2222-3333-444444444444',
    name: 'Gen start',
    enabled: true,
    dryRun: false,
    combinator: 'all',
    conditions: [
      { type: 'numeric', path: SOC, operator: 'lt', threshold: 0.25 }
    ],
    actions: [
      { type: 'pulse', path: STARTER, seconds: 30 },
      {
        type: 'notification',
        pathSuffix: 'generator.autostart',
        state: 'alert',
        method: ['visual'],
        message: 'Generator autostart'
      }
    ],
    options: { cooldownSeconds: 1800 }
  })

  it('waits out the cooldown before it pulses, as the old master may just have', async () => {
    h = harness({ [STARTER]: 0, [SOC]: 0.2 })
    h.engine.start(doc(genRule()), { takeOver: true })
    await flush()
    expect(h.puts).toEqual([])
    expect(h.engine.getState().rules[0]?.cooldownRemainingMs).toBe(1800_000)

    h.push(SOC, 0.4)
    await flush()
    h.clock.advance(1800_000)
    h.push(SOC, 0.2)
    await vi.advanceTimersByTimeAsync(2100)
    expect(h.puts[0]).toEqual({ path: STARTER, value: 1 })
  })

  it('measures against the switches, not a decision it saved long ago', async () => {
    h = harness({ [HEATER]: 0 })
    h.engine.start(doc(waterHeaterRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([{ path: HEATER, value: 1 }])

    // Another server ran the rules for an hour; the heater is still on.
    const first = h
    first.engine.stop()
    first.clock.advance(3600_000)
    h = harness(first.model, { dir: first.dir, clock: first.clock })
    h.engine.start(doc(waterHeaterRule()), { takeOver: true })
    await flush()
    expect(h.puts).toEqual([])
    const rule = h.engine.getState().rules[0]
    expect(rule?.decision).toBe('on')
    expect(rule?.decisionSince).toBe(h.clock.wallMs())
    expect(rule?.lastActions[0]?.kind).toBe('skippedAlreadySet')
  })

  it('keeps reverting a pulse after it stood down until the revert goes through', async () => {
    let refused = 0
    h = harness(
      { [STARTER]: 0 },
      {
        reply: (p) =>
          p === STARTER && h.model[STARTER] === 1 && refused++ === 0
            ? Promise.reject(new Error('bus busy'))
            : undefined
      }
    )
    h.engine.start(doc(genRule()))
    h.push(SOC, 0.2)
    await flush()
    expect(h.puts).toEqual([{ path: STARTER, value: 1 }])

    h.engine.standDown()
    await flush()
    expect(h.model[STARTER]).toBe(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.model[STARTER]).toBe(0)
    expect(new RulesStore(h.dir).loadRuntimeState().pulses).toEqual([])
  })

  it('clears what it raised when it stands down', async () => {
    h = harness({ [STARTER]: 0 })
    h.engine.start(doc(genRule()))
    h.push(SOC, 0.2)
    await flush()
    expect(h.deltas).toHaveLength(1)

    h.engine.standDown()
    const last = h.deltas.at(-1) as {
      updates: Array<{ values: Array<{ value: { state: string } }> }>
    }
    expect(last.updates[0]?.values[0]?.value.state).toBe('normal')
    // The pulse in flight is reverted, as at every stop.
    await flush()
    expect(h.puts.at(-1)).toEqual({ path: STARTER, value: 0 })
  })
})

describe('Engine — set value', () => {
  const SOUND = 'zigbee.main.sonoffAlert.alarmSoundType'
  const SIREN = 'zigbee.main.sonoffAlert.sirenOn'

  function sirenRule(over: Partial<RuleT> = {}): RuleT {
    return waterHeaterRule({
      name: 'Anchor alarm siren',
      actions: [
        { type: 'setValue', path: SOUND, value: 'siren_emergency' },
        { type: 'setSwitch', path: SIREN }
      ],
      ...over
    })
  }

  /** A device that answers the PUT but reports the value later. */
  const slowSound = (p: string): Promise<unknown> | undefined =>
    p === SOUND
      ? Promise.resolve({ state: 'COMPLETED', statusCode: 200 })
      : undefined

  it('starts the siren only once the sound shows', async () => {
    h = harness({ [SOUND]: 'tone_chirp', [SIREN]: false }, { reply: slowSound })
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([{ path: SOUND, value: 'siren_emergency' }])

    h.push(SOUND, 'siren_emergency')
    await flush()
    expect(h.puts).toEqual([
      { path: SOUND, value: 'siren_emergency' },
      { path: SIREN, value: 1 }
    ])
  })

  it('does not wait when the value is already set', async () => {
    h = harness({ [SOUND]: 'siren_emergency', [SIREN]: false })
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([{ path: SIREN, value: 1 }])
  })

  it('goes on when the value never shows', async () => {
    h = harness({ [SOUND]: 'tone_chirp', [SIREN]: false }, { reply: slowSound })
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    await flush()
    h.clock.advance(9_000)
    h.engine.tick()
    await flush()
    expect(h.puts).toHaveLength(1)

    h.clock.advance(1_000)
    h.engine.tick()
    await flush()
    expect(h.puts.at(-1)).toEqual({ path: SIREN, value: 1 })
    const kinds = h.engine.getState().rules[0]?.lastActions.map((a) => a.kind)
    expect(kinds).toContain('waitTimedOut')
  })

  it('goes on when the PUT fails', async () => {
    h = harness(
      { [SOUND]: 'tone_chirp', [SIREN]: false },
      {
        reply: (p) =>
          p === SOUND ? Promise.reject(new Error('no handler')) : undefined
      }
    )
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    // The first attempt and its retry, then the rest goes out.
    await vi.advanceTimersByTimeAsync(5_100)
    expect(h.puts.at(-1)).toEqual({ path: SIREN, value: 1 })
    const failed = h.engine
      .getState()
      .rules[0]?.lastActions.find((a) => a.result === 'failed')
    expect(failed).toMatchObject({ kind: 'put', target: SOUND })
    // The siren went through, but the sound did not: still an error.
    expect(h.engine.getState().rules[0]?.error).toContain(SOUND)
  })

  it('drops the held actions when the conditions end first', async () => {
    h = harness({ [SOUND]: 'tone_chirp', [SIREN]: false }, { reply: slowSound })
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    await flush()
    h.clock.advance(1_000)
    h.push(SOLAR, 0)
    await flush()
    h.push(SOUND, 'siren_emergency')
    h.clock.advance(20_000)
    h.engine.tick()
    await flush()
    expect(h.puts).toEqual([{ path: SOUND, value: 'siren_emergency' }])
  })

  it('does not carry the decision over while actions wait', async () => {
    h = harness({ [SOUND]: 'tone_chirp', [SIREN]: false }, { reply: slowSound })
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    await flush()
    // Saving the rules while the siren waits: the rule starts over.
    h.engine.reload(doc(sirenRule()))
    h.push(SOUND, 'siren_emergency')
    await vi.advanceTimersByTimeAsync(2_100)
    expect(h.puts.filter((p) => p.path === SIREN)).toEqual([
      { path: SIREN, value: 1 }
    ])
  })

  it('only describes the PUT in dry-run', async () => {
    h = harness({ [SOUND]: 'tone_chirp', [SIREN]: false })
    h.engine.start(doc(sirenRule({ dryRun: true })))
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([])
    const kinds = h.engine.getState().rules[0]?.lastActions.map((a) => a.kind)
    expect(kinds?.filter((k) => k === 'dryRun')).toHaveLength(2)
  })

  it('sets nothing on the falling edge', async () => {
    h = harness({ [SOUND]: 'tone_chirp', [SIREN]: false })
    h.engine.start(
      doc(
        sirenRule({
          actions: [{ type: 'setValue', path: SOUND, value: 'siren_rising' }]
        })
      )
    )
    h.push(SOLAR, 5)
    await flush()
    // Someone picks another sound; the falling edge must leave it.
    h.push(SOUND, 'tone_chirp')
    h.clock.advance(5_000)
    h.push(SOLAR, 0)
    await vi.advanceTimersByTimeAsync(2_100)
    expect(h.puts).toEqual([{ path: SOUND, value: 'siren_rising' }])
  })

  it('goes on once its PUT is answered when the value already showed', async () => {
    // The device answers after 4 s and reports only changes.
    h = harness(
      { [SOUND]: 'tone_chirp', [SIREN]: false },
      {
        reply: (p) =>
          p === SOUND
            ? new Promise((resolve) =>
                setTimeout(
                  () => resolve({ state: 'COMPLETED', statusCode: 200 }),
                  4_000
                )
              )
            : undefined
      }
    )
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    await flush()
    h.push(SOUND, 'siren_emergency')
    await flush()
    // Off and on again while the first PUT is still unanswered: the sound
    // shows already, and no new report will come.
    h.clock.advance(1_000)
    h.push(SOLAR, 0)
    h.clock.advance(1_000)
    h.push(SOLAR, 5)
    // No tick: only the answer to the PUT can let the siren go.
    for (let i = 0; i < 15; i++) {
      h.clock.advance(1_000)
      await vi.advanceTimersByTimeAsync(1_000)
    }
    const siren = h.puts.filter((p) => p.path === SIREN).map((p) => p.value)
    expect(siren).toEqual([1, 0, 1])
  })

  it('does not run the held actions of a rule saved meanwhile', async () => {
    h = harness(
      { [SOUND]: 'tone_chirp', [SIREN]: false },
      {
        reply: (p) =>
          p === SOUND ? Promise.reject(new Error('no handler')) : undefined
      }
    )
    h.engine.start(doc(sirenRule()))
    h.push(SOLAR, 5)
    await flush()
    // Switched to dry-run while the siren waits; the old PUT fails later.
    h.engine.reload(doc(sirenRule({ dryRun: true })))
    await vi.advanceTimersByTimeAsync(5_100)
    expect(h.puts.filter((p) => p.path === SIREN)).toEqual([])
  })

  it('drops the held actions when the value it sets ends the rule', async () => {
    // The rule reads the path it sets: the echo itself ends it.
    const LEVEL = 'tanks.freshWater.0.pumpMode'
    h = harness(
      { [LEVEL]: 5, [SIREN]: false },
      {
        reply: (p) =>
          p === LEVEL
            ? Promise.resolve({ state: 'COMPLETED', statusCode: 200 })
            : undefined
      }
    )
    h.engine.start(
      doc(
        sirenRule({
          conditions: [
            { type: 'numeric', path: LEVEL, operator: 'gt', threshold: 4 }
          ],
          actions: [
            { type: 'setValue', path: LEVEL, value: 0 },
            { type: 'setSwitch', path: SIREN, keepOn: true }
          ]
        })
      )
    )
    await flush()
    expect(h.puts).toEqual([{ path: LEVEL, value: 0 }])
    h.push(LEVEL, 0)
    await vi.advanceTimersByTimeAsync(2_100)
    expect(h.puts.filter((p) => p.path === SIREN)).toEqual([])
  })

  it('keeps the held actions while a condition is unknown', async () => {
    h = harness({ [SOUND]: 'tone_chirp', [SIREN]: false }, { reply: slowSound })
    h.engine.start(
      doc(
        sirenRule({
          conditions: [
            {
              type: 'numeric',
              path: SOLAR,
              operator: 'gt',
              threshold: 4,
              staleSeconds: 5
            }
          ]
        })
      )
    )
    h.push(SOLAR, 5)
    await flush()
    // The solar reading goes stale, then the wait runs out.
    h.clock.advance(11_000)
    h.engine.tick()
    await flush()
    expect(h.puts.filter((p) => p.path === SIREN)).toEqual([])
    // Known again and still true: now the siren goes.
    h.push(SOLAR, 6)
    await flush()
    expect(h.puts.filter((p) => p.path === SIREN)).toEqual([
      { path: SIREN, value: 1 }
    ])
  })

  describe('with a condition that went stale since the last tick', () => {
    const staleRule = (): RuleT =>
      sirenRule({
        conditions: [
          {
            type: 'numeric',
            path: SOLAR,
            operator: 'gt',
            threshold: 4,
            staleSeconds: 5
          }
        ]
      })

    it('holds when the value shows', async () => {
      h = harness(
        { [SOUND]: 'tone_chirp', [SIREN]: false },
        { reply: slowSound }
      )
      h.engine.start(doc(staleRule()))
      h.push(SOLAR, 5)
      await flush()
      h.clock.advance(6_000)
      h.push(SOUND, 'siren_emergency')
      await flush()
      expect(h.puts.filter((p) => p.path === SIREN)).toEqual([])
    })

    it('holds when the PUT fails', async () => {
      h = harness(
        { [SOUND]: 'tone_chirp', [SIREN]: false },
        {
          reply: (p) =>
            p === SOUND
              ? Promise.resolve({
                  state: 'COMPLETED',
                  statusCode: 400,
                  message: 'nope'
                })
              : undefined
        }
      )
      h.engine.start(doc(staleRule()))
      h.push(SOLAR, 5)
      h.clock.advance(6_000)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(h.puts.filter((p) => p.path === SIREN)).toEqual([])
    })
  })

  it('does not take the input that starts a wait as its answer', async () => {
    // Sound PUTs stay unanswered, so the path stays busy.
    h = harness(
      { [SOUND]: 'tone_chirp', [SIREN]: false },
      {
        reply: (p) =>
          p === SOUND ? new Promise<unknown>(() => undefined) : undefined
      }
    )
    const chirp = waterHeaterRule({
      name: 'Chirp on solar',
      actions: [{ type: 'setValue', path: SOUND, value: 'tone_pulse' }]
    })
    const emergency = sirenRule({
      id: 'bbbbbbbb-1111-2222-3333-444444444444',
      conditions: [{ type: 'string', path: SOUND, equals: 'siren_emergency' }]
    })
    h.engine.start(doc(chirp, emergency))
    h.push(SOLAR, 5)
    await flush()
    // Someone picks the emergency sound while the other PUT is still out:
    // the rule rises and sets the same value, which is not answered yet.
    h.push(SOUND, 'siren_emergency')
    await flush()
    expect(h.puts.filter((p) => p.path === SIREN)).toEqual([])
    // It does wait, and the wait ends.
    h.clock.advance(10_000)
    h.engine.tick()
    await flush()
    expect(h.puts.filter((p) => p.path === SIREN)).toEqual([
      { path: SIREN, value: 1 }
    ])
  })
})

describe('Engine — button presses', () => {
  const ACTION = 'zigbee.main.blindsSwitch.action'
  const UP = 'electrical.switches.blindsUp.state'
  const DOWN = 'electrical.switches.blindsDown.state'

  function blindUp(over: Partial<RuleT> = {}): RuleT {
    return {
      id: 'eeeeeeee-1111-2222-3333-444444444444',
      name: 'Blind up',
      enabled: true,
      dryRun: false,
      combinator: 'all',
      conditions: [{ type: 'press', path: ACTION, equals: '1_single' }],
      actions: [{ type: 'pulse', path: UP, seconds: 5 }],
      options: {},
      ...over
    }
  }

  it('acts on every press, the same one twice too', async () => {
    h = harness({ [UP]: 0 })
    h.engine.start(doc(blindUp()))
    h.push(ACTION, '1_single')
    await flush()
    expect(h.puts).toEqual([{ path: UP, value: 1 }])
    h.clock.advance(5_000)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.puts.at(-1)).toEqual({ path: UP, value: 0 })

    // No cooldown unless one is set: a person pressing is no flapping input.
    // (PUTs to one path are spaced 2 s apart.)
    h.clock.advance(2_000)
    h.push(ACTION, '1_single')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.puts.at(-1)).toEqual({ path: UP, value: 1 })
    expect(h.puts).toHaveLength(3)
  })

  it('does not act on a press already in the tree when it starts', async () => {
    h = harness({ [ACTION]: '1_single', [UP]: 0 })
    h.engine.start(doc(blindUp()))
    await flush()
    h.engine.tick()
    await flush()
    expect(h.puts).toEqual([])
  })

  it('switches nothing back and keeps a pulse running when the press ends', async () => {
    h = harness({ [UP]: 0, [DOWN]: 0 })
    h.engine.start(
      doc(
        blindUp({
          actions: [
            { type: 'setSwitch', path: DOWN },
            { type: 'pulse', path: UP, seconds: 30 }
          ]
        })
      )
    )
    h.push(ACTION, '1_single')
    await flush()
    h.push(ACTION, '2_single')
    h.clock.advance(10_000)
    h.engine.tick()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.puts).toEqual([
      { path: DOWN, value: 1 },
      { path: UP, value: 1 }
    ])
    h.clock.advance(20_000)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.puts.at(-1)).toEqual({ path: UP, value: 0 })
  })

  it('holds the press until the actions after a set value go out', async () => {
    // The relay answers the PUT but reports its state a little later.
    h = harness(
      { [UP]: 0, [DOWN]: true },
      {
        reply: (p) =>
          p === DOWN
            ? Promise.resolve({ state: 'COMPLETED', statusCode: 200 })
            : undefined
      }
    )
    h.engine.start(
      doc(
        blindUp({
          actions: [
            { type: 'setValue', path: DOWN, value: false },
            { type: 'pulse', path: UP, seconds: 30 }
          ]
        })
      )
    )
    h.push(ACTION, '1_single')
    await flush()
    expect(h.puts).toEqual([{ path: DOWN, value: false }])

    h.clock.advance(1_000)
    h.push(DOWN, false)
    await flush()
    expect(h.puts).toEqual([
      { path: DOWN, value: false },
      { path: UP, value: 1 }
    ])
    // The press is over now: the next one is an edge again.
    expect(h.engine.getState().rules[0]?.decision).toBe('off')
  })

  it('acts only while the other conditions hold, and not on unknown ones', async () => {
    h = harness({ [UP]: 0 })
    h.engine.start(
      doc(
        blindUp({
          conditions: [
            { type: 'press', path: ACTION, equals: '1_single' },
            { type: 'numeric', path: SOLAR, operator: 'gt', threshold: 4 }
          ]
        })
      )
    )
    h.push(ACTION, '1_single')
    await flush()
    h.push(SOLAR, 1)
    h.clock.advance(1_000)
    h.push(ACTION, '1_single')
    await flush()
    expect(h.puts).toEqual([])

    h.push(SOLAR, 5)
    h.clock.advance(1_000)
    h.push(ACTION, '1_single')
    await flush()
    expect(h.puts).toEqual([{ path: UP, value: 1 }])
  })

  it('acts on any of several presses', async () => {
    h = harness({ [UP]: 0 })
    h.engine.start(
      doc(
        blindUp({
          combinator: 'any',
          conditions: [
            { type: 'press', path: ACTION, equals: '1_single' },
            { type: 'press', path: ACTION, equals: '1_double' }
          ],
          actions: [{ type: 'setValue', path: UP, value: 1 }]
        })
      )
    )
    h.push(ACTION, '1_double')
    await flush()
    expect(h.puts).toEqual([{ path: UP, value: 1 }])
    h.push(UP, 0)
    h.clock.advance(3_000)
    h.push(ACTION, '1_single')
    await flush()
    expect(h.puts).toEqual([
      { path: UP, value: 1 },
      { path: UP, value: 1 }
    ])
  })

  // Blinds on a relay that reports its state a little after the PUT.
  const slowRelay = (p: string): Promise<unknown> | undefined =>
    p === UP || p === DOWN
      ? Promise.resolve({ state: 'COMPLETED', statusCode: 200 })
      : undefined
  const up = (): RuleT =>
    blindUp({
      actions: [
        { type: 'setValue', path: DOWN, value: false },
        { type: 'pulse', path: UP, seconds: 30 }
      ]
    })
  const stop = (): RuleT =>
    blindUp({
      id: 'ffffffff-1111-2222-3333-444444444444',
      name: 'Blind stop',
      conditions: [{ type: 'press', path: ACTION, equals: '1_double' }],
      actions: [
        { type: 'setValue', path: UP, value: false },
        { type: 'setValue', path: DOWN, value: false }
      ]
    })

  it('ignores a press while its pulse still runs', async () => {
    h = harness({ [UP]: false, [DOWN]: false })
    h.engine.start(doc(up()))
    h.push(ACTION, '1_single')
    await flush()
    h.push(UP, 1)
    h.clock.advance(3_000)
    h.push(ACTION, '1_single')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(h.puts).toEqual([{ path: UP, value: 1 }])
    const kinds = h.engine.getState().rules[0]?.lastActions.map((a) => a.detail)
    expect(kinds).toContain('pulse already active')
  })

  it('starts a pulse again once another button switched it back', async () => {
    h = harness({ [UP]: false, [DOWN]: false }, { reply: slowRelay })
    h.engine.start(doc(up(), stop()))
    h.push(ACTION, '1_single')
    await flush()
    expect(h.puts).toEqual([{ path: UP, value: 1 }])
    h.push(UP, 1)

    // Stop, then up again, well within the 30 s of the first pulse.
    h.clock.advance(5_000)
    h.push(ACTION, '1_double')
    await vi.advanceTimersByTimeAsync(2_000)
    h.push(UP, false)
    h.clock.advance(5_000)
    h.push(ACTION, '1_single')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.puts.filter((p) => p.path === UP)).toEqual([
      { path: UP, value: 1 },
      { path: UP, value: false },
      { path: UP, value: 1 }
    ])
  })

  it('drops what a press held back once an input went unknown', async () => {
    h = harness({ [UP]: 0, [DOWN]: true }, { reply: slowRelay })
    h.engine.start(
      doc(
        blindUp({
          conditions: [
            { type: 'press', path: ACTION, equals: '1_single' },
            {
              type: 'numeric',
              path: SOLAR,
              operator: 'gt',
              threshold: 4,
              staleSeconds: 5
            }
          ],
          actions: [
            { type: 'setValue', path: DOWN, value: false },
            { type: 'pulse', path: UP, seconds: 30 }
          ]
        })
      )
    )
    h.push(SOLAR, 5)
    h.push(ACTION, '1_single')
    await flush()
    expect(h.puts).toEqual([{ path: DOWN, value: false }])
    // SOLAR goes stale, and the relay never shows the value.
    h.clock.advance(10_000)
    h.engine.tick()
    await flush()
    expect(h.engine.getState().rules[0]?.decision).toBe('off')
    // Back an hour later: nothing goes out for the old press.
    h.clock.advance(3_600_000)
    h.push(SOLAR, 5)
    await flush()
    expect(h.puts).toEqual([{ path: DOWN, value: false }])
    // A new press acts again.
    h.push(ACTION, '1_single')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.puts).toHaveLength(2)
  })

  it('keeps what a press held back when another input of the rule reports', async () => {
    h = harness({ [UP]: 0, [DOWN]: true }, { reply: slowRelay })
    h.engine.start(
      doc(
        blindUp({
          conditions: [
            { type: 'press', path: ACTION, equals: '1_single' },
            { type: 'numeric', path: SOLAR, operator: 'gt', threshold: 4 }
          ],
          actions: [
            { type: 'setValue', path: DOWN, value: false },
            { type: 'pulse', path: UP, seconds: 30 }
          ]
        })
      )
    )
    h.push(SOLAR, 5)
    h.push(ACTION, '1_single')
    await flush()
    h.push(SOLAR, 6)
    h.push(DOWN, false)
    await flush()
    expect(h.puts).toEqual([
      { path: DOWN, value: false },
      { path: UP, value: 1 }
    ])
  })

  it('does not start a pulse again before its output reported the ON', async () => {
    // The relay answers the PUT but has not reported its new state yet.
    h = harness({ [UP]: false, [DOWN]: false }, { reply: slowRelay })
    h.engine.start(doc(up()))
    h.push(ACTION, '1_single')
    await flush()
    h.clock.advance(3_000)
    h.push(ACTION, '1_single')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(h.puts).toEqual([{ path: UP, value: 1 }])
  })

  it('orders that report on monotonic time, not the wall clock', async () => {
    h = harness({ [UP]: false, [DOWN]: false }, { reply: slowRelay })
    h.engine.start(doc(up()))
    h.clock.advance(1_000)
    h.push(UP, false)
    // NTP steps the wall clock back before the press.
    h.clock.wall -= 10_000
    h.clock.advance(1_000)
    h.push(ACTION, '1_single')
    await flush()
    h.clock.advance(3_000)
    h.push(ACTION, '1_single')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(h.puts).toEqual([{ path: UP, value: 1 }])
  })

  it('keeps the press while its actions are still going out', async () => {
    // G reports its new value inside the PUT, before the set value after
    // it has installed its wait.
    const G = 'electrical.switches.blindsLight.state'
    h = harness(
      { [G]: 0, [DOWN]: true, [UP]: 0 },
      {
        reply: (p) =>
          p === DOWN
            ? Promise.resolve({ state: 'COMPLETED', statusCode: 200 })
            : undefined
      }
    )
    h.engine.start(
      doc(
        blindUp({
          conditions: [
            { type: 'press', path: ACTION, equals: '1_single' },
            { type: 'numeric', path: G, operator: 'gt', threshold: -1 }
          ],
          actions: [
            { type: 'setSwitch', path: G },
            { type: 'setValue', path: DOWN, value: false },
            { type: 'pulse', path: UP, seconds: 30 }
          ]
        })
      )
    )
    h.push(ACTION, '1_single')
    await flush()
    h.push(DOWN, false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.puts).toEqual([
      { path: G, value: 1 },
      { path: DOWN, value: false },
      { path: UP, value: 1 }
    ])
  })

  it('describes no switching back when tested', async () => {
    h = harness({ [UP]: 0 })
    h.engine.start(doc(blindUp({ actions: [{ type: 'setSwitch', path: UP }] })))
    await flush()
    expect(
      h.engine.testRule('eeeeeeee-1111-2222-3333-444444444444')?.wouldDo
    ).toEqual([`leave ${UP} as it is`])
  })

  it('does not act again after a restart', async () => {
    h = harness({ [UP]: 0 })
    h.engine.start(doc(blindUp()))
    h.push(ACTION, '1_single')
    await flush()
    h.clock.advance(5_000)
    await vi.advanceTimersByTimeAsync(5_000)
    h.engine.stop()
    const { dir, clock } = h
    h = harness({ [UP]: 0, [ACTION]: '1_single' }, { dir, clock })
    h.engine.start(doc(blindUp()))
    await flush()
    h.engine.tick()
    await flush()
    expect(h.puts).toEqual([])
  })
})
