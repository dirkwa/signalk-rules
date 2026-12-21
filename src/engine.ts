import type {
  RuleT,
  RulesDocT,
  SetSwitchActionT,
  PulseActionT,
  SetValueActionT
} from './shared/schemas.js'
import { DEFAULTS } from './shared/schemas.js'
import { MISSING_VALUE, renderMessage } from './shared/message.js'
import { formatValue } from './shared/units.js'
import type {
  ConditionState,
  Decision,
  EngineState,
  RuleState,
  RuleTestResult,
  Tri
} from './shared/state-types.js'
import {
  coerceSwitchValue,
  combine,
  evalCondition,
  canGoStale,
  initialCondState,
  isPressRule,
  trustedReading,
  type EvalContext,
  type InputReading,
  type Press
} from './conditions.js'
import { RuleRuntime, type RuleEffect } from './rule-runtime.js'
import {
  notificationDelta,
  PulseManager,
  PutExecutor,
  type PutFn
} from './actions.js'
import { SunTracker } from './sun.js'
import { notificationState } from './shared/notifications.js'
import { isRuleSwitchPath } from './shared/switch-paths.js'
import type { PersistedDecision, RulesStore } from './store.js'

const POSITION_PATH = 'navigation.position'

/** A pulse's cooldown keeps a flapping input from firing it again and
 *  again. A person pressing a button is no such input, so a press rule
 *  has none unless one is set. */
function cooldownSecondsOf(rule: RuleT): number {
  return (
    rule.options.cooldownSeconds ??
    (isPressRule(rule) ? 0 : DEFAULTS.cooldownSeconds)
  )
}
const NOTIFICATIONS_PREFIX = 'notifications.'
const POSITION_SAVE_INTERVAL_MS = 10 * 60_000

/** JSON with sorted keys, so the same actions saved in another key
 *  order still match. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const fields = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    return `{${fields.join(',')}}`
  }
  return JSON.stringify(value)
}

/** What a committed decision was carried out with. A decision is only
 *  worth keeping for the same outputs, driven the same way: one made in
 *  dry-run never reached them. */
function actionsKey(rule: RuleT): string {
  return canonical({ actions: rule.actions, dryRun: rule.dryRun })
}

function conditionsKey(rule: RuleT): string {
  return canonical({ combinator: rule.combinator, conditions: rule.conditions })
}

/** Whether a switch already shows the value a PUT would set. Boolean
 *  outputs (a Zigbee relay, say) take 1/0 and report true/false. */
function alreadySet(actual: unknown, desired: number): boolean {
  if (typeof actual === 'number') return actual === desired
  if (typeof actual === 'boolean') {
    return coerceSwitchValue(actual) === coerceSwitchValue(desired)
  }
  return false
}

export interface EngineClock {
  monoMs(): number
  wallMs(): number
  wallDate(): Date
}

const realClock: EngineClock = {
  monoMs: () => performance.now(),
  wallMs: () => Date.now(),
  wallDate: () => new Date()
}

export interface EngineConfig {
  tickSeconds: number
  defaultStaleSeconds: number
  verbose: boolean
}

export interface EngineDeps {
  /** Subscribe to a self path; returns an unsubscriber. */
  subscribe(path: string, cb: (value: unknown) => void): () => void
  /** Current full-model node for a self path (for seeding + actual-state). */
  getCurrent(path: string): unknown
  put: PutFn
  sendDelta(delta: object): void
  /** SI unit of a self path from its metadata, for message values. */
  getUnits?(path: string): string | undefined
  setStatus(msg: string): void
  setError(msg: string): void
  debug(msg: string): void
  store: RulesStore
  /** A rule committed a new decision. Start and reload can commit
   *  decisions too, so a caller still reads them after either. */
  decisionChanged?(): void
  clock?: EngineClock
  /** Tests set false and call tick() manually. */
  scheduleTick?: boolean
}

interface TrackedRule {
  rule: RuleT
  runtime: RuleRuntime
  lastTruths: Tri[]
  /** PUTs not yet confirmed, and the targets whose last PUT for the
   *  committed decision failed or was cut off by a stop. A decision is
   *  carried over only while its outputs are known to match it;
   *  otherwise the rule baselines against the actual state again. */
  unconfirmedPuts: number
  failedTargets: Set<string>
  /** Message each notification action was raised with, by action
   *  index, so its clear carries the same text. */
  raisedMessages: Map<number, string>
  /** Set while the actions after a set-value wait for its value to show
   *  on its path: the index they go on from, and until when to wait.
   *  Counted in `unconfirmedPuts`, since those actions are not out yet. */
  waiting: Waiting | null
  /** The button press the rule acts on: set when it arrives, cleared once
   *  the actions it started are out, so the next press is an edge again. */
  press: Press | null
  /** Actions being sent right now. An output can report its new value
   *  inside its PUT, and the evaluation that report starts must not take
   *  the press for over before a set value later in the list holds it. */
  dispatching: number
}

interface Waiting {
  next: number
  path: string
  value: SetValueActionT['value']
  untilMono: number
  /** The value showed, its PUT failed or the wait ran out. The actions
   *  go once the conditions are known to hold: unknown input acts on
   *  nothing, as everywhere else. */
  ready: boolean
}

export class Engine {
  private doc: RulesDocT = { version: 1, rules: [] }
  private readonly tracked = new Map<string, TrackedRule>()
  private readonly inputs = new Map<string, InputReading>()
  private readonly subscriptions = new Map<string, () => void>()
  private readonly pathToRuleIds = new Map<string, Set<string>>()
  private readonly sun = new SunTracker()
  private readonly clock: EngineClock
  private readonly putExec: PutExecutor
  private readonly pulses: PulseManager
  private ticker: NodeJS.Timeout | null = null
  private startedAtWall = 0
  private lastPositionSaveMono = 0
  private lastStatus = ''

  constructor(
    private readonly config: EngineConfig,
    private readonly deps: EngineDeps
  ) {
    this.clock = deps.clock ?? realClock
    this.putExec = new PutExecutor(deps.put, {
      monoMs: () => this.clock.monoMs(),
      log: (msg) => deps.debug(msg)
    })
    this.pulses = new PulseManager({
      putExec: this.putExec,
      putDirect: deps.put,
      persist: () => this.persistRuntimeState(),
      monoMs: () => this.clock.monoMs(),
      wallMs: () => this.clock.wallMs(),
      log: (msg) => deps.debug(msg),
      onRecord: (ruleId, rec) =>
        this.tracked.get(ruleId)?.runtime.recordAction(rec)
    })
  }

  /** `takeOver`: this server takes the rules over from another one,
   *  whose decisions it does not know. Its own saved decisions may be
   *  hours old, so every rule measures against the switches afresh, and
   *  a pulse waits out its cooldown as if it had just fired there. */
  start(doc: RulesDocT, opts: { takeOver?: boolean } = {}): void {
    this.startedAtWall = this.clock.wallMs()
    const saved = this.deps.store.loadRuntimeState()
    this.pulses.loadLastPulses(saved.lastPulseAt)
    if (opts.takeOver === true) {
      this.pulses.armCooldowns(
        doc.rules
          .filter((r) => r.actions.some((a) => a.type === 'pulse'))
          .map((r) => r.id)
      )
    }
    if (saved.lastPosition) this.sun.setPosition(saved.lastPosition)
    // Fail-safe first: a pulse record on disk means a previous run died
    // mid-pulse. Revert before evaluating anything.
    this.pulses.restoreAndRevert(saved.pulses)

    const restoredOn = this.install(
      doc,
      opts.takeOver === true ? {} : saved.decisions
    )
    // A server restart drops every notification, so a rule that comes
    // back 'on' raises its own again. Switches keep their state, and a
    // pulse already fired. One that turned off on its first evaluation
    // has nothing to raise.
    for (const t of restoredOn) {
      if (t.runtime.decision !== 'on') continue
      for (const action of t.rule.actions) {
        if (action.type === 'notification') {
          this.applyAction(t, action, 'rising')
        }
      }
    }

    if (this.deps.scheduleTick !== false) {
      this.ticker = setInterval(
        () => this.tick(),
        Math.max(500, this.config.tickSeconds * 1000)
      )
      this.ticker.unref?.()
    }
  }

  /** Hot-swap the rule set. A rule keeps its committed decision when its
   *  actions and dry-run setting are unchanged, as across a restart;
   *  any other starts at 'unknown' (safe: follow edges baseline against
   *  actual state; pulses are cooldown-gated). */
  reload(doc: RulesDocT): void {
    this.install(doc, this.decisions())
  }

  /** Returns the rules that came back 'on'. */
  private install(
    doc: RulesDocT,
    carried: Record<string, PersistedDecision>
  ): TrackedRule[] {
    const nextById = new Map(doc.rules.map((r) => [r.id, r]))

    for (const [id, t] of this.tracked) {
      const next = nextById.get(id)
      const goneOrDisabled = next === undefined || !next.enabled
      if (goneOrDisabled) {
        // A raised notification must not stick around after its rule.
        this.emitNotificationClear(t)
      }
      if (next === undefined) {
        this.pulses.cancelForRule(id, 'rule removed')
      } else if (!next.enabled) {
        this.pulses.cancelForRule(id, 'rule paused')
      }
      // Rules still present keep in-flight pulses (revert timer intact).
    }

    const previous = new Map(this.tracked)
    this.tracked.clear()
    const restoredOn: TrackedRule[] = []
    for (const rule of doc.rules) {
      if (!rule.enabled) continue
      const t: TrackedRule = {
        rule,
        runtime: new RuleRuntime(rule, this.clock),
        lastTruths: rule.conditions.map(() => 'unknown' as Tri),
        unconfirmedPuts: 0,
        failedTargets: new Set(),
        raisedMessages: new Map(),
        waiting: null,
        press: null,
        dispatching: 0
      }
      const prior = Object.hasOwn(carried, rule.id)
        ? carried[rule.id]
        : undefined
      if (prior !== undefined && prior.actionsKey === actionsKey(rule)) {
        const latched =
          prior.conditionsKey === conditionsKey(rule) ? prior.latched : []
        t.runtime.restore(prior.decision, prior.sinceWall, latched)
        if (prior.decision === 'on') restoredOn.push(t)
        // Same actions, so the indexes still name the same notifications.
        const before = previous.get(rule.id)
        if (before !== undefined) t.raisedMessages = before.raisedMessages
      }
      this.tracked.set(rule.id, t)
    }
    this.doc = doc

    this.rebuildSubscriptions()
    this.seedRestoredNotifications(restoredOn)
    for (const t of this.tracked.values()) this.evaluateRule(t)
    this.persistRuntimeState()
    this.updateStatus()
    return restoredOn
  }

  /** A rule restored 'on' raises its notifications again only after the
   *  first evaluation, and a server restart has dropped them meanwhile.
   *  A rule reading one of them must not see it cleared in between, or
   *  it would turn off and on again and flip its outputs. */
  private seedRestoredNotifications(restoredOn: readonly TrackedRule[]): void {
    for (const t of restoredOn) {
      if (t.rule.dryRun) continue
      for (const action of t.rule.actions) {
        if (action.type !== 'notification') continue
        const path = `notifications.${action.pathSuffix}`
        if (!this.subscriptions.has(path)) continue
        if (notificationState(this.inputs.get(path)?.value) !== null) continue
        this.inputs.set(path, {
          value: {
            state: action.state,
            method: [...action.method],
            message: action.message
          },
          receivedAt: this.clock.wallMs()
        })
      }
    }
  }

  /** Committed decisions worth carrying over, by rule id. */
  private decisions(): Record<string, PersistedDecision> {
    const out: Record<string, PersistedDecision> = {}
    for (const [id, t] of this.tracked) {
      if (
        t.runtime.decision === 'unknown' ||
        t.unconfirmedPuts > 0 ||
        t.failedTargets.size > 0
      ) {
        continue
      }
      out[id] = {
        decision: t.runtime.decision,
        sinceWall: t.runtime.decisionSinceWall,
        actionsKey: actionsKey(t.rule),
        latched: t.runtime.condStates.map((c) => c.latched),
        conditionsKey: conditionsKey(t.rule)
      }
    }
    return out
  }

  stop(): void {
    if (this.ticker !== null) clearInterval(this.ticker)
    this.ticker = null
    // Reverts before executor teardown — a starter must never stay
    // engaged because the plugin was disabled mid-pulse.
    this.pulses.stopAll()
    this.putExec.dispose()
    for (const unsub of this.subscriptions.values()) unsub()
    this.subscriptions.clear()
    this.persistRuntimeState()
  }

  /** Another server runs the rules from now on: clear what this one
   *  raised, since it can no longer clear it. */
  standDown(): void {
    for (const t of this.tracked.values()) this.emitNotificationClear(t)
    if (this.ticker !== null) clearInterval(this.ticker)
    this.ticker = null
    this.pulses.revertAllUntilDone()
    this.putExec.dispose()
    for (const unsub of this.subscriptions.values()) unsub()
    this.subscriptions.clear()
    this.persistRuntimeState()
  }

  /** Stops the reverts a stand-down left running; their records stay on disk. */
  abandonReverts(): void {
    this.pulses.abandonReverts()
  }

  tick(): void {
    // Conditions first, so a rule that ended on this tick drops what it
    // still held back instead of letting it go.
    for (const t of this.tracked.values()) this.evaluateRule(t)
    const mono = this.clock.monoMs()
    for (const t of this.tracked.values()) {
      const waiting = t.waiting
      if (waiting === null || waiting.ready || mono < waiting.untilMono) {
        continue
      }
      // The value may never show (a device that does not report it); the
      // actions after it go out anyway.
      t.runtime.recordAction({
        ts: this.clock.wallMs(),
        kind: 'waitTimedOut',
        target: waiting.path,
        value: waiting.value,
        result: 'ok',
        detail: 'value not seen; went on'
      })
      this.markReady(t)
    }
    if (
      this.sun.position !== null &&
      mono - this.lastPositionSaveMono > POSITION_SAVE_INTERVAL_MS
    ) {
      this.lastPositionSaveMono = mono
      this.persistRuntimeState()
    }
    this.updateStatus()
  }

  // ------------------------------------------------------------------ inputs

  private referencedPaths(): Set<string> {
    const paths = new Set<string>([POSITION_PATH])
    for (const rule of this.doc.rules) {
      // Disabled rules' inputs keep flowing so the dashboard stays live.
      for (const cond of rule.conditions) {
        if ('path' in cond) paths.add(cond.path)
      }
      for (const action of rule.actions) {
        if (
          action.type === 'setSwitch' ||
          action.type === 'pulse' ||
          action.type === 'setValue'
        ) {
          paths.add(action.path)
        }
      }
    }
    return paths
  }

  private rebuildSubscriptions(): void {
    const wanted = this.referencedPaths()

    for (const [path, unsub] of this.subscriptions) {
      if (!wanted.has(path)) {
        unsub()
        this.subscriptions.delete(path)
      }
    }
    for (const path of wanted) {
      // A reload changes rules' on/off flags before they are published:
      // read them again, or a rule would act on the flag just replaced.
      if (this.subscriptions.has(path) && isRuleSwitchPath(path)) {
        this.inputs.delete(path)
        this.seedInput(path)
      }
      if (!this.subscriptions.has(path)) {
        this.seedInput(path)
        this.subscriptions.set(
          path,
          this.deps.subscribe(path, (value) => this.onInput(path, value))
        )
      }
    }

    this.pathToRuleIds.clear()
    for (const t of this.tracked.values()) {
      for (const cond of t.rule.conditions) {
        if ('path' in cond) {
          let set = this.pathToRuleIds.get(cond.path)
          if (set === undefined) {
            set = new Set()
            this.pathToRuleIds.set(cond.path, set)
          }
          set.add(t.rule.id)
        }
      }
    }
  }

  private seedInput(path: string): void {
    if (this.inputs.has(path)) return
    const node = this.deps.getCurrent(path)
    const value =
      node !== null && typeof node === 'object' && 'value' in node
        ? (node as { value: unknown }).value
        : node
    if (value !== undefined && value !== null) {
      this.inputs.set(path, {
        value,
        receivedAt: this.clock.wallMs(),
        receivedMono: this.clock.monoMs()
      })
      if (path === POSITION_PATH) this.sun.setPosition(value)
    }
  }

  private onInput(path: string, value: unknown): void {
    this.inputs.set(path, {
      value,
      receivedAt: this.clock.wallMs(),
      receivedMono: this.clock.monoMs()
    })
    if (path === POSITION_PATH) this.sun.setPosition(value)
    // Only a wait that was there before this value confirms with it: one
    // this very input starts (its rule reads the path) is not answered yet.
    const confirmed: Array<[TrackedRule, Waiting]> = []
    for (const t of this.tracked.values()) {
      if (t.waiting?.path === path && t.waiting.value === value) {
        confirmed.push([t, t.waiting])
      }
    }
    // Conditions first: a rule that reads the path it sets may end with
    // this very value, and its falling edge must drop the held actions.
    for (const id of this.pathToRuleIds.get(path) ?? []) {
      const t = this.tracked.get(id)
      if (t === undefined) continue
      // Only a report that arrives is a press, never a value seeded at
      // start, so a rule does not act on a press made long before it.
      if (
        t.rule.conditions.some(
          (c) => c.type === 'press' && c.path === path && c.equals === value
        )
      ) {
        t.press = { path, value }
      }
      this.evaluateRule(t)
    }
    for (const [t, waiting] of confirmed) {
      if (t.waiting === waiting) this.markReady(t)
    }
  }

  private evalContext(): EvalContext {
    return {
      wallMs: this.clock.wallMs(),
      wallDate: this.clock.wallDate(),
      defaultStaleSeconds: this.config.defaultStaleSeconds,
      getInput: (path) => this.inputs.get(path),
      sun: this.sun
    }
  }

  // -------------------------------------------------------------- evaluation

  private evaluateRule(t: TrackedRule): void {
    const ctx = { ...this.evalContext(), press: t.press }
    let latchMoved = false
    const truths = t.rule.conditions.map((cond, i) => {
      const state = t.runtime.condStates[i]
      if (state === undefined) return 'unknown'
      const before = state.latched
      const truth = evalCondition(cond, state, ctx)
      latchMoved ||= state.latched !== before
      return truth
    })
    t.lastTruths = truths
    const raw = combine(t.rule.combinator, truths)
    const effects = t.runtime.advance(raw)
    let committed = false
    for (const effect of effects) {
      if (effect.kind === 'edge') {
        // A new decision; its own PUTs go out for every target below.
        t.failedTargets.clear()
        committed = true
      }
      // Held unconfirmed while the actions go out: a pulse saves the runtime
      // state before it fires, and that save must not record the decision
      // ahead of a switch PUT listed after the pulse.
      t.unconfirmedPuts++
      this.executeEffect(t, effect)
      t.unconfirmedPuts--
    }
    // After the actions went out: a decision waiting on a PUT is written
    // once the PUT is confirmed. A latch is written when it moves, so a
    // crash cannot bring back one that no longer holds.
    if (committed || latchMoved) this.persistRuntimeState()
    if (committed) this.deps.decisionChanged?.()
    // Held actions that were only waiting for known input.
    if (t.waiting?.ready === true) this.tryRelease(t)
    // Once its actions are out, the press is over and the rule falls back,
    // ready for the next one.
    if (t.press !== null && t.waiting === null && t.dispatching === 0) {
      t.press = null
      this.evaluateRule(t)
    }
  }

  private executeEffect(t: TrackedRule, effect: RuleEffect): void {
    if (effect.kind === 'edge') {
      if (this.config.verbose) {
        this.deps.debug(`rule "${t.rule.name}": ${effect.edge} edge`)
      }
      // A new edge drops what the previous one still held back.
      this.dropWaiting(t)
      // A press rule acts once per press: when the press is over, nothing
      // is switched back and a running pulse keeps its time.
      if (effect.edge === 'falling' && isPressRule(t.rule)) return
      this.runActions(t, effect.edge, 0)
      return
    }
    // Reassert: re-enforce the committed decision on setSwitch targets.
    // Opt-in per rule, and the one case that intentionally overrides a
    // manual change. Not while actions wait for a set-value: they would
    // overtake it.
    if (t.runtime.decision === 'unknown' || t.waiting !== null) return
    const edge = t.runtime.decision === 'on' ? 'rising' : 'falling'
    for (const action of t.rule.actions) {
      if (action.type === 'setSwitch') this.applySetSwitch(t, action, edge)
    }
  }

  /** Runs a rule's actions in their order from `from`. A set-value holds
   *  back the ones after it until its value shows (`release`). */
  private runActions(
    t: TrackedRule,
    edge: 'rising' | 'falling',
    from: number
  ): void {
    t.dispatching++
    try {
      const actions = t.rule.actions
      for (let i = from; i < actions.length; i++) {
        const action = actions[i]
        if (action === undefined) continue
        if (action.type === 'setValue') {
          if (edge === 'rising' && this.applySetValue(t, action, i + 1)) return
          continue
        }
        this.applyAction(t, action, edge)
      }
    } finally {
      t.dispatching--
    }
  }

  /** The set-value is done waiting for its value; its held actions go
   *  out as soon as the conditions are known to hold. */
  private markReady(t: TrackedRule): void {
    if (t.waiting === null) return
    t.waiting.ready = true
    // Fresh truths, not the last tick's: an input may have gone stale or
    // a time window closed since. evaluateRule ends in tryRelease.
    if (this.tracked.get(t.rule.id) === t) this.evaluateRule(t)
    else this.tryRelease(t)
  }

  /** Lets the held actions go out, unless the rule's conditions are not
   *  known to hold right now. */
  private tryRelease(t: TrackedRule): void {
    const waiting = t.waiting
    if (waiting === null || !waiting.ready) return
    const replaced = this.tracked.get(t.rule.id) !== t
    if (!replaced && combine(t.rule.combinator, t.lastTruths) !== 'true') {
      // A press is a moment: what it held back goes now or never, not when
      // an input that went unknown comes back an hour later.
      if (isPressRule(t.rule)) this.dropWaiting(t)
      return
    }
    t.waiting = null
    // A rule replaced by a reload has a new tracked entry of its own.
    if (replaced) {
      t.unconfirmedPuts--
      return
    }
    // Still counted while the held actions go out, as in evaluateRule: a
    // pulse among them saves the state before a switch after it is sent.
    this.runActions(t, 'rising', waiting.next)
    t.unconfirmedPuts--
    this.persistRuntimeState()
  }

  private dropWaiting(t: TrackedRule): void {
    if (t.waiting === null) return
    t.waiting = null
    t.unconfirmedPuts--
  }

  /** PUTs the value; returns whether the actions from `next` wait for it. */
  private applySetValue(
    t: TrackedRule,
    action: SetValueActionT,
    next: number
  ): boolean {
    const actual = this.inputs.get(action.path)?.value
    if (!this.putExec.isBusy(action.path) && actual === action.value) {
      t.runtime.recordAction({
        ts: this.clock.wallMs(),
        kind: 'skippedAlreadySet',
        target: action.path,
        value: action.value,
        result: 'ok'
      })
      return false
    }
    if (t.rule.dryRun) {
      t.runtime.recordAction({
        ts: this.clock.wallMs(),
        kind: 'dryRun',
        target: action.path,
        value: action.value,
        result: 'ok',
        detail: 'would set value'
      })
      return false
    }
    const holds = next < t.rule.actions.length
    let waiting: Waiting | null = null
    if (holds) {
      waiting = {
        next,
        path: action.path,
        value: action.value,
        untilMono: this.clock.monoMs() + DEFAULTS.setValueWaitSeconds * 1000,
        ready: false
      }
      t.waiting = waiting
      t.unconfirmedPuts++
    }
    t.unconfirmedPuts++
    this.putExec.request(action.path, action.value, (ok, detail) => {
      t.unconfirmedPuts--
      t.runtime.recordAction({
        ts: this.clock.wallMs(),
        kind: 'put',
        target: action.path,
        value: action.value,
        result: ok ? 'ok' : 'failed',
        detail
      })
      if (ok) {
        // Another output of the rule may still be failing.
        t.failedTargets.delete(action.path)
        if (t.failedTargets.size === 0) t.runtime.error = null
      } else if (detail !== 'superseded') {
        t.failedTargets.add(action.path)
        if (detail !== 'stopped') {
          t.runtime.error = `PUT ${action.path} failed: ${detail ?? 'unknown error'}`
          this.updateStatus()
        }
      }
      if (
        ok &&
        waiting !== null &&
        t.waiting === waiting &&
        this.inputs.get(action.path)?.value === action.value
      ) {
        // The value showed before this PUT went out, and may not show again.
        this.markReady(t)
      }
      if (waiting !== null && t.waiting === waiting && !ok) {
        // A failed set still lets the rest go: a siren in the wrong sound
        // beats none. A stopped engine sends nothing more.
        if (detail === 'stopped') this.dropWaiting(t)
        else if (detail !== 'superseded') this.markReady(t)
      }
      if (detail !== 'superseded') this.persistRuntimeState()
    })
    return holds
  }

  /**
   * A press rule's pulse keeps its time when the press ends, so its record
   * can outlive the output: another button's set value may have switched
   * it back, and the blind it moved has stopped. The next press then
   * starts it again instead of finding it "already active".
   */
  private pulseSwitchedBack(t: TrackedRule, action: PulseActionT): boolean {
    if (!isPressRule(t.rule)) return false
    const reading = this.inputs.get(action.path)
    if (reading === undefined) return false
    const revert = action.revertValue ?? DEFAULTS.pulseRevert
    const actual = coerceSwitchValue(reading.value)
    const back =
      actual !== null && coerceSwitchValue(revert) !== null
        ? actual === coerceSwitchValue(revert)
        : reading.value === revert
    return (
      back &&
      reading.receivedMono !== undefined &&
      this.pulses.release(t.rule.id, action.path, reading.receivedMono)
    )
  }

  private applyAction(
    t: TrackedRule,
    action: RuleT['actions'][number],
    edge: 'rising' | 'falling'
  ): void {
    switch (action.type) {
      case 'setSwitch':
        this.applySetSwitch(t, action, edge)
        break
      case 'pulse': {
        if (edge === 'falling') {
          // End an active pulse early when the condition clears.
          this.pulses.cancelForRule(t.rule.id, 'condition cleared')
          break
        }
        const cooldownSeconds = cooldownSecondsOf(t.rule)
        const remaining = this.pulses.cooldownRemainingMs(
          t.rule.id,
          cooldownSeconds
        )
        if (remaining > 0) {
          t.runtime.recordAction({
            ts: this.clock.wallMs(),
            kind: 'suppressedCooldown',
            target: action.path,
            result: 'ok',
            detail: `cooldown, ${Math.ceil(remaining / 1000)}s left`
          })
          break
        }
        if (
          this.pulses.isActive(t.rule.id, action.path) &&
          !this.pulseSwitchedBack(t, action)
        ) {
          t.runtime.recordAction({
            ts: this.clock.wallMs(),
            kind: 'suppressedCooldown',
            target: action.path,
            result: 'ok',
            detail: 'pulse already active'
          })
          break
        }
        if (t.rule.dryRun) {
          t.runtime.recordAction({
            ts: this.clock.wallMs(),
            kind: 'dryRun',
            target: action.path,
            value: action.value ?? DEFAULTS.pulseValue,
            result: 'ok',
            detail: `would pulse for ${action.seconds}s`
          })
          break
        }
        this.pulses.markFired(t.rule.id)
        this.pulses.start(
          t.rule.id,
          action.path,
          action.value ?? DEFAULTS.pulseValue,
          action.revertValue ?? DEFAULTS.pulseRevert,
          action.seconds
        )
        break
      }
      case 'notification': {
        const clearOnFalse = action.clearOnFalse ?? true
        if (edge === 'falling' && !clearOnFalse) break
        const index = t.rule.actions.indexOf(action)
        const message =
          edge === 'rising'
            ? this.renderMessage(t.rule, action.message)
            : (t.raisedMessages.get(index) ?? action.message)
        const value = {
          state: edge === 'rising' ? action.state : 'normal',
          method: edge === 'rising' ? [...action.method] : [],
          message
        }
        if (t.rule.dryRun) {
          t.runtime.recordAction({
            ts: this.clock.wallMs(),
            kind: 'dryRun',
            target: `notifications.${action.pathSuffix}`,
            value: value.state,
            result: 'ok',
            detail: `would notify: ${message}`
          })
          break
        }
        if (edge === 'rising') t.raisedMessages.set(index, message)
        else t.raisedMessages.delete(index)
        this.deps.sendDelta(notificationDelta(action.pathSuffix, value))
        t.runtime.recordAction({
          ts: this.clock.wallMs(),
          kind: 'notify',
          target: `notifications.${action.pathSuffix}`,
          value: value.state,
          result: 'ok'
        })
        break
      }
      case 'setValue':
        // Ordered with the actions after it, in runActions.
        break
    }
  }

  private applySetSwitch(
    t: TrackedRule,
    action: SetSwitchActionT,
    edge: 'rising' | 'falling'
  ): void {
    if (edge === 'falling' && action.keepOn === true) return
    const desired =
      edge === 'rising'
        ? (action.onValue ?? DEFAULTS.setSwitchOn)
        : (action.offValue ?? DEFAULTS.setSwitchOff)
    const actual = this.inputs.get(action.path)?.value
    if (!this.putExec.isBusy(action.path) && alreadySet(actual, desired)) {
      // Edge-triggered semantics: never re-PUT what's already true, so
      // manual overrides stick between transitions.
      t.runtime.recordAction({
        ts: this.clock.wallMs(),
        kind: 'skippedAlreadySet',
        target: action.path,
        value: desired,
        result: 'ok'
      })
      return
    }
    if (t.rule.dryRun) {
      t.runtime.recordAction({
        ts: this.clock.wallMs(),
        kind: 'dryRun',
        target: action.path,
        value: desired,
        result: 'ok',
        detail: 'would set switch'
      })
      return
    }
    t.unconfirmedPuts++
    this.putExec.request(action.path, desired, (ok, detail) => {
      t.unconfirmedPuts--
      t.runtime.recordAction({
        ts: this.clock.wallMs(),
        kind: 'put',
        target: action.path,
        value: desired,
        result: ok ? 'ok' : 'failed',
        detail
      })
      if (ok) {
        // Another output of the rule may still be failing.
        t.failedTargets.delete(action.path)
        if (t.failedTargets.size === 0) t.runtime.error = null
      } else if (detail !== 'superseded') {
        t.failedTargets.add(action.path)
        if (detail !== 'stopped') {
          t.runtime.error = `PUT ${action.path} failed: ${detail ?? 'unknown error'}`
          this.updateStatus()
        }
      }
      if (detail !== 'superseded') this.persistRuntimeState()
    })
  }

  private emitNotificationClear(t: TrackedRule): void {
    if (t.runtime.decision !== 'on' || t.rule.dryRun) return
    t.rule.actions.forEach((action, index) => {
      if (action.type === 'notification' && (action.clearOnFalse ?? true)) {
        this.deps.sendDelta(
          notificationDelta(action.pathSuffix, {
            state: 'normal',
            method: [],
            message: t.raisedMessages.get(index) ?? action.message
          })
        )
      }
    })
  }

  /** Fills a message's placeholders with the values the rule's own
   *  conditions read: a value counts as long as one of them would
   *  still trust it. A path no condition reads stays as written. */
  private renderMessage(rule: RuleT, message: string): string {
    const ctx = this.evalContext()
    return renderMessage(message, (path) => {
      const readers = rule.conditions.filter(
        (c) => 'path' in c && c.path === path
      )
      if (readers.length === 0) return `{${path}}`
      for (const cond of readers) {
        const reading = trustedReading(cond, ctx)
        if (reading !== null) return this.formatReading(path, reading.value)
      }
      return MISSING_VALUE
    })
  }

  private formatReading(path: string, value: unknown): string {
    if (value === undefined || value === null) return MISSING_VALUE
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return MISSING_VALUE
    }
    let units: string | undefined
    try {
      units = this.deps.getUnits?.(path)
    } catch {
      // A unit lookup is cosmetic: it must never keep a message from
      // going out.
      units = undefined
    }
    // Without a unit there is nothing to convert, and a count or a
    // switch state reads better as 3 than as 3.0.
    if (
      units === undefined &&
      typeof value === 'number' &&
      Number.isInteger(value)
    ) {
      return String(value)
    }
    return formatValue(value, units)
  }

  // ------------------------------------------------------------------ status

  private updateStatus(): void {
    const total = this.doc.rules.length
    const enabled = this.tracked.size
    let blocked = 0
    let failing = 0
    for (const t of this.tracked.values()) {
      if (t.runtime.lastRaw === 'unknown') blocked++
      if (t.runtime.error !== null) failing++
    }
    let status = `${total} rule${total === 1 ? '' : 's'} (${enabled} enabled)`
    if (blocked > 0) status += `, ${blocked} waiting on missing data`
    if (failing > 0) status += `, ${failing} failing PUTs`
    if (status !== this.lastStatus) {
      this.lastStatus = status
      if (failing > 0) this.deps.setError(status)
      else this.deps.setStatus(status)
    }
  }

  private persistRuntimeState(): void {
    this.deps.store.saveRuntimeStateSync({
      pulses: this.pulses.snapshot(),
      lastPulseAt: this.pulses.lastPulses(),
      lastPosition: this.sun.position,
      decisions: this.decisions()
    })
  }

  // ------------------------------------------------------------------- state

  /** Committed decision of every rule the engine runs, by id; paused
   *  rules are absent. Cheap enough to read on every tick. */
  decisionsById(): Map<string, Decision> {
    const out = new Map<string, Decision>()
    for (const [id, t] of this.tracked) out.set(id, t.runtime.decision)
    return out
  }

  getDoc(): RulesDocT {
    return this.doc
  }

  getState(): EngineState {
    const wallNow = this.clock.wallMs()
    let staleInputs = 0
    const ttlMs = this.config.defaultStaleSeconds * 1000
    for (const [path, reading] of this.inputs) {
      if (path.startsWith(NOTIFICATIONS_PREFIX) || isRuleSwitchPath(path))
        continue
      if (ttlMs > 0 && wallNow - reading.receivedAt > ttlMs) staleInputs++
    }
    return {
      rules: this.doc.rules.map((rule) => this.ruleState(rule, wallNow)),
      tickSeconds: this.config.tickSeconds,
      defaultStaleSeconds: this.config.defaultStaleSeconds,
      inputCount: this.inputs.size,
      staleInputCount: staleInputs,
      now: wallNow,
      startedAt: this.startedAtWall
    }
  }

  private ruleState(rule: RuleT, wallNow: number): RuleState {
    const t = this.tracked.get(rule.id)
    const ctx = this.evalContext()

    const conditions: ConditionState[] = rule.conditions.map((cond, i) => {
      const path = 'path' in cond ? cond.path : undefined
      const reading = path !== undefined ? this.inputs.get(path) : undefined
      const ttl =
        ('staleSeconds' in cond ? cond.staleSeconds : undefined) ??
        this.config.defaultStaleSeconds
      const stale =
        canGoStale(cond) &&
        (reading === undefined ||
          (ttl > 0 && wallNow - reading.receivedAt > ttl * 1000))
      let truth: Tri
      if (t !== undefined) {
        truth = t.lastTruths[i] ?? 'unknown'
      } else {
        // Paused rule: evaluate on throwaway state for display only.
        truth = evalCondition(cond, initialCondState(), ctx)
      }
      return {
        path,
        value: reading?.value,
        ageSeconds:
          reading !== undefined
            ? Math.round((wallNow - reading.receivedAt) / 1000)
            : undefined,
        stale,
        truth
      }
    })

    if (t === undefined) {
      return {
        id: rule.id,
        name: rule.name,
        enabled: rule.enabled,
        dryRun: rule.dryRun,
        decision: 'unknown',
        decisionSince: 0,
        raw: combine(
          rule.combinator,
          conditions.map((c) => c.truth)
        ),
        conditions,
        lastActions: []
      }
    }

    const holdRemaining = t.runtime.pendingHoldRemainingMs()
    const reassertRemaining = t.runtime.nextReassertRemainingMs()
    const pulse = this.pulses.activeForRule(rule.id)
    const hasPulseAction = rule.actions.some((a) => a.type === 'pulse')
    const cooldownRemaining = hasPulseAction
      ? this.pulses.cooldownRemainingMs(rule.id, cooldownSecondsOf(rule))
      : undefined

    return {
      id: rule.id,
      name: rule.name,
      enabled: rule.enabled,
      dryRun: rule.dryRun,
      decision: t.runtime.decision,
      decisionSince: t.runtime.decisionSinceWall,
      raw: t.runtime.lastRaw,
      pending:
        t.runtime.pending !== null && holdRemaining !== null
          ? { to: t.runtime.pending.to, firesAt: wallNow + holdRemaining }
          : undefined,
      conditions,
      pulse:
        pulse !== undefined
          ? { target: pulse.target, activeUntil: pulse.activeUntilWall }
          : undefined,
      cooldownRemainingMs:
        cooldownRemaining !== undefined && cooldownRemaining > 0
          ? cooldownRemaining
          : undefined,
      nextReassertAt:
        reassertRemaining !== null ? wallNow + reassertRemaining : undefined,
      lastActions: t.runtime.lastActions,
      error: t.runtime.error ?? undefined
    }
  }

  /** One-shot dry evaluation for POST /rules/:id/test — no latch
   *  mutation, no actions. */
  testRule(id: string): RuleTestResult | null {
    const rule = this.doc.rules.find((r) => r.id === id)
    if (rule === undefined) return null
    const t = this.tracked.get(id)
    const ctx = this.evalContext()
    const truths = rule.conditions.map((cond, i) => {
      const state = t?.runtime.condStates[i]
      // Clone so the latch is untouched by a test.
      return evalCondition(cond, { latched: state?.latched ?? false }, ctx)
    })
    const raw = combine(rule.combinator, truths)
    const wallNow = this.clock.wallMs()
    const conditions: ConditionState[] = rule.conditions.map((cond, i) => {
      const path = 'path' in cond ? cond.path : undefined
      const reading = path !== undefined ? this.inputs.get(path) : undefined
      return {
        path,
        value: reading?.value,
        ageSeconds:
          reading !== undefined
            ? Math.round((wallNow - reading.receivedAt) / 1000)
            : undefined,
        stale: truths[i] === 'unknown' && canGoStale(cond),
        truth: truths[i] ?? 'unknown'
      }
    })
    const wouldDo: string[] = []
    for (const action of rule.actions) {
      if (action.type === 'setSwitch') {
        const desired =
          raw === 'true'
            ? (action.onValue ?? DEFAULTS.setSwitchOn)
            : (action.offValue ?? DEFAULTS.setSwitchOff)
        wouldDo.push(
          raw === 'unknown'
            ? `hold ${action.path} (missing data)`
            : raw === 'false' && (action.keepOn === true || isPressRule(rule))
              ? `leave ${action.path} as it is`
              : `set ${action.path} to ${desired}`
        )
      } else if (action.type === 'pulse') {
        wouldDo.push(
          raw === 'true'
            ? `pulse ${action.path} to ${action.value ?? DEFAULTS.pulseValue} for ${action.seconds}s`
            : `no pulse (conditions not met)`
        )
      } else if (action.type === 'setValue') {
        wouldDo.push(
          raw === 'true'
            ? `set ${action.path} to ${String(action.value)}`
            : `leave ${action.path} as it is`
        )
      } else {
        wouldDo.push(
          raw === 'true'
            ? `raise notifications.${action.pathSuffix} (${action.state}): ${this.renderMessage(rule, action.message)}`
            : `clear notifications.${action.pathSuffix}`
        )
      }
    }
    return { ruleId: id, raw, conditions, wouldDo }
  }
}
