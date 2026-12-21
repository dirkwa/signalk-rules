import type { ActionRecord } from './shared/state-types.js'

/** Shape of app.putSelfPath: promise resolves with the first Reply
 *  (possibly PENDING); the terminal Reply arrives via updateCb. */
export type PutFn = (
  path: string,
  value: unknown,
  updateCb: (reply?: unknown) => void
) => Promise<unknown>

export type DoneFn = (ok: boolean, detail?: string) => void
/** A terminal reply that came after the PUT was given up on: timed out, or the executor disposed. */
export type LateFn = (ok: boolean) => void

interface Job {
  value: unknown
  done: DoneFn
  late?: LateFn
  /** Attempts sent that may still answer, a timed-out one included. */
  open: number
  finished: boolean
}

/** Whether an attempt of a request may still answer: queued, in flight, or timed out unanswered. */
export type MayLand = () => boolean

interface PathState {
  lastSentMono: number
  sending: boolean
  /** The latest desired value not yet transmitted — always replaceable. */
  next: Job | null
  /** No further attempt of it is sent once the executor is disposed. */
  inFlight: Job | null
  flushScheduled: boolean
}

export interface PutExecutorOptions {
  /** Minimum spacing between PUTs to the same path (bus protection). */
  minIntervalMs?: number
  /** How long to wait for a terminal reply (n2k-switching confirms
   *  within ~20 s). */
  timeoutMs?: number
  /** One automatic retry after this delay on failure. */
  retryDelayMs?: number
  monoMs?: () => number
  log?: (msg: string) => void
}

function isTerminalReply(
  reply: unknown
): { ok: boolean; detail?: string } | null {
  if (reply === null || typeof reply !== 'object') return null
  const r = reply as {
    state?: unknown
    statusCode?: unknown
    message?: unknown
  }
  if (r.state !== 'COMPLETED') return null
  const code = typeof r.statusCode === 'number' ? r.statusCode : 500
  const ok = code >= 200 && code < 300
  const message = typeof r.message === 'string' ? r.message : undefined
  return { ok, detail: ok ? undefined : (message ?? `status ${code}`) }
}

function finish(job: Job, ok: boolean, detail?: string): void {
  job.finished = true
  job.done(ok, detail)
}

/**
 * Serializes and throttles PUTs per path: at most one in flight, at
 * least `minIntervalMs` apart, latest-wins queueing, one retry.
 * A misconfigured rule pair can never storm the N2K bus.
 */
export class PutExecutor {
  private readonly states = new Map<string, PathState>()
  private readonly timers = new Set<NodeJS.Timeout>()
  private disposed = false

  private readonly minIntervalMs: number
  /** How long a PUT waits for its terminal reply; after that it counts as failed. */
  readonly timeoutMs: number
  private readonly retryDelayMs: number
  private readonly monoMs: () => number
  private readonly log: (msg: string) => void

  constructor(
    private readonly put: PutFn,
    opts: PutExecutorOptions = {}
  ) {
    this.minIntervalMs = opts.minIntervalMs ?? 2000
    this.timeoutMs = opts.timeoutMs ?? 25_000
    this.retryDelayMs = opts.retryDelayMs ?? 5000
    this.monoMs = opts.monoMs ?? (() => performance.now())
    this.log = opts.log ?? (() => undefined)
  }

  request(path: string, value: unknown, done: DoneFn, late?: LateFn): MayLand {
    if (this.disposed) {
      done(false, 'stopped')
      return () => false
    }
    let st = this.states.get(path)
    if (st === undefined) {
      st = {
        lastSentMono: Number.NEGATIVE_INFINITY,
        sending: false,
        next: null,
        inFlight: null,
        flushScheduled: false
      }
      this.states.set(path, st)
    }
    // Latest wins — an older untransmitted value is obsolete by definition.
    if (st.next) finish(st.next, false, 'superseded')
    const job: Job = { value, done, open: 0, finished: false }
    if (late) job.late = late
    st.next = job
    this.pump(path, st)
    return () => !job.finished || job.open > 0
  }

  /** Whether a PUT to `path` is in flight or queued: until it lands,
   *  the path's reported value says nothing about what it will be. */
  isBusy(path: string): boolean {
    const st = this.states.get(path)
    return st !== undefined && (st.sending || st.next !== null)
  }

  dispose(): void {
    this.disposed = true
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    for (const st of this.states.values()) {
      if (st.next) finish(st.next, false, 'stopped')
      st.next = null
      if (st.inFlight) st.inFlight.finished = true
    }
  }

  private schedule(delayMs: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t)
      if (!this.disposed) fn()
    }, delayMs)
    this.timers.add(t)
  }

  /** Transmit `next` as soon as the in-flight send and the per-path
   *  spacing allow. */
  private pump(path: string, st: PathState): void {
    if (st.sending || st.next === null) return
    const wait = this.minIntervalMs - (this.monoMs() - st.lastSentMono)
    if (wait > 0) {
      if (!st.flushScheduled) {
        st.flushScheduled = true
        this.schedule(wait, () => {
          st.flushScheduled = false
          this.pump(path, st)
        })
      }
      return
    }
    const job = st.next
    st.next = null
    st.sending = true
    st.inFlight = job
    const send = (attempt: number): void => {
      st.lastSentMono = this.monoMs()
      job.open++
      const late = (ok: boolean): void => {
        job.open--
        job.late?.(ok)
      }
      void this.doPut(path, job.value, late).then((result) => {
        // Disposing cleared the timeout, so this is the handler's own answer.
        if (this.disposed) {
          late(result.ok)
          return
        }
        if (!result.timedOut) job.open--
        if (!result.ok && attempt === 0) {
          this.log(
            `PUT ${path}=${String(job.value)} failed (${result.detail ?? ''}), retrying`
          )
          this.schedule(this.retryDelayMs, () => send(1))
          return
        }
        st.sending = false
        st.inFlight = null
        finish(job, result.ok, result.detail)
        this.pump(path, st)
      })
    }
    send(0)
  }

  /** One PUT attempt, resolved on the terminal reply or timeout. */
  private doPut(
    path: string,
    value: unknown,
    late?: LateFn
  ): Promise<{ ok: boolean; detail?: string; timedOut: boolean }> {
    return new Promise((resolve) => {
      let settled = false
      let answered = false
      const settle = (ok: boolean, detail?: string, timedOut = false): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.timers.delete(timer)
        resolve({ ok, detail, timedOut })
      }
      const timer = setTimeout(
        () => settle(false, 'timeout', true),
        this.timeoutMs
      )
      this.timers.add(timer)

      const onReply = (reply?: unknown): void => {
        const terminal = isTerminalReply(reply)
        if (terminal === null) return
        if (!settled) {
          answered = true
          settle(terminal.ok, terminal.detail)
        } else if (!answered && late !== undefined) {
          // Only after a timeout: a handler may send its one answer both ways.
          late(terminal.ok)
          late = undefined
        }
      }
      try {
        this.put(path, value, onReply).then(onReply, (err: unknown) => {
          if (answered) return
          answered = true
          if (!settled) {
            settle(false, err instanceof Error ? err.message : String(err))
          } else if (late !== undefined) {
            late(false)
            late = undefined
          }
        })
      } catch (err) {
        settle(false, err instanceof Error ? err.message : String(err))
      }
    })
  }
}

// ---------------------------------------------------------------------------

export interface PersistedPulse {
  ruleId: string
  target: string
  revertValue: number
  deadlineWall: number
  /** Its ON-PUT had not answered when the record was saved. */
  onPending?: boolean
}

interface ActivePulse extends PersistedPulse {
  pulseTimer: NodeJS.Timeout | null
  revertRetryTimer: NodeJS.Timeout | null
  reverting: boolean
  /** Only the latest revert may release the record or retry. */
  revertGen: number
  /** An attempt of its ON-PUT may still answer. */
  onMayLand: MayLand
  /** An ON-PUT still unanswered may land until then: only an OFF sent from then on is the last. */
  onDeadlineMono: number | null
  /** When its ON was answered in this run (monotonic); unset before,
   *  and for a record read back from disk. */
  onSettledMono?: number
}

export interface PulseManagerDeps {
  putExec: PutExecutor
  /** Raw un-throttled PUT — used only for stop-time fail-safe reverts. */
  putDirect: PutFn
  /** Synchronously persist runtime state (called BEFORE the ON-PUT so a
   *  crash mid-pulse is recoverable on next start). */
  persist: () => void
  monoMs: () => number
  wallMs: () => number
  log: (msg: string) => void
  onRecord: (ruleId: string, rec: ActionRecord) => void
}

const REVERT_RETRY_MS = 5000
const REVERT_REPLY_TIMEOUT_MS = 25_000

/**
 * Owns active pulses and the per-rule cooldown clock. The revert is the
 * one PUT that is never given up on: it retries every 5 s until it
 * succeeds, its record survives restarts, and start-up reverts any
 * record found on disk before doing anything else.
 */
export class PulseManager {
  private readonly active = new Map<string, ActivePulse>()
  private readonly lastPulseAtWall = new Map<string, number>()
  private abandoned = false
  /** Reverts go out directly from now on; one still queued in the executor is left to fail. */
  private direct = false
  private stopped = false

  constructor(private readonly deps: PulseManagerDeps) {}

  private key(ruleId: string, target: string): string {
    return `${ruleId}|${target}`
  }

  snapshot(): PersistedPulse[] {
    return [...this.active.values()].map(
      ({
        ruleId,
        target,
        revertValue,
        deadlineWall,
        onMayLand,
        onDeadlineMono
      }) => ({
        ruleId,
        target,
        revertValue,
        deadlineWall,
        ...(onMayLand() || onDeadlineMono !== null ? { onPending: true } : {})
      })
    )
  }

  lastPulses(): Record<string, number> {
    return Object.fromEntries(this.lastPulseAtWall)
  }

  loadLastPulses(records: Record<string, number>): void {
    for (const [ruleId, ts] of Object.entries(records)) {
      if (typeof ts === 'number') this.lastPulseAtWall.set(ruleId, ts)
    }
  }

  /** Start-up fail-safe: any pulse record on disk means a previous run
   *  died mid-pulse — revert it before the engine does anything else. */
  restoreAndRevert(records: PersistedPulse[]): void {
    for (const rec of records) {
      this.deps.log(
        `reverting pulse left over from previous run: ${rec.target} -> ${rec.revertValue}`
      )
      // Its answer went to the run that sent it; all that is left is to wait out the PUT timeout.
      const pulse: ActivePulse = {
        ...rec,
        pulseTimer: null,
        revertRetryTimer: null,
        revertGen: 0,
        reverting: true,
        onMayLand: () => false,
        onDeadlineMono: rec.onPending === true ? this.onDeadline() : null
      }
      this.active.set(this.key(rec.ruleId, rec.target), pulse)
      this.revert(pulse, 'recovered after restart')
    }
  }

  cooldownRemainingMs(ruleId: string, cooldownSeconds: number): number {
    const last = this.lastPulseAtWall.get(ruleId)
    if (last === undefined) return 0
    return Math.max(0, last + cooldownSeconds * 1000 - this.deps.wallMs())
  }

  armCooldowns(ruleIds: readonly string[]): void {
    for (const ruleId of ruleIds) {
      this.lastPulseAtWall.set(ruleId, this.deps.wallMs())
    }
  }

  markFired(ruleId: string): void {
    this.lastPulseAtWall.set(ruleId, this.deps.wallMs())
    this.deps.persist()
  }

  isActive(ruleId: string, target: string): boolean {
    return this.active.has(this.key(ruleId, target))
  }

  /**
   * Lets go of a pulse whose output someone already switched back, so a
   * new one can start: its revert would only repeat what is there.
   * `backSinceMono` is when the output was seen at its revert value; a
   * report from before the ON was answered may predate the ON taking
   * effect. Only once no attempt of its ON can still land and no revert
   * is under way; returns whether the record is gone. Its cooldown stays
   * consumed.
   */
  release(ruleId: string, target: string, backSinceMono: number): boolean {
    const key = this.key(ruleId, target)
    const pulse = this.active.get(key)
    if (pulse === undefined) return true
    if (
      pulse.onSettledMono === undefined ||
      backSinceMono <= pulse.onSettledMono ||
      pulse.reverting ||
      pulse.onDeadlineMono !== null ||
      pulse.onMayLand()
    ) {
      return false
    }
    if (pulse.pulseTimer !== null) clearTimeout(pulse.pulseTimer)
    this.active.delete(key)
    this.deps.persist()
    return true
  }

  activeForRule(
    ruleId: string
  ): { target: string; activeUntilWall: number } | undefined {
    for (const p of this.active.values()) {
      if (p.ruleId === ruleId && !p.reverting) {
        return { target: p.target, activeUntilWall: p.deadlineWall }
      }
    }
    return undefined
  }

  start(
    ruleId: string,
    target: string,
    value: number,
    revertValue: number,
    seconds: number
  ): void {
    const key = this.key(ruleId, target)
    if (this.active.has(key)) return

    const pulse: ActivePulse = {
      ruleId,
      target,
      revertValue,
      deadlineWall: this.deps.wallMs() + seconds * 1000,
      pulseTimer: null,
      revertRetryTimer: null,
      revertGen: 0,
      reverting: false,
      onMayLand: () => true,
      onDeadlineMono: null
    }
    // Record on disk BEFORE energizing the output: if we die between
    // these two lines the next start reverts a switch that never went
    // on — harmless. The other order leaves a starter engaged.
    this.active.set(key, pulse)
    this.deps.persist()

    pulse.onMayLand = this.deps.putExec.request(
      target,
      value,
      (ok, detail) => {
        // Answered, or never sent when the executor was disposed with it still queued.
        pulse.onDeadlineMono = null
        const current = this.active.get(key)
        if (current !== pulse) return
        if (!ok) {
          // A revert under way, started by a stand-down, owns the record and deletes it on success;
          // an earlier attempt that may still land leaves the pulse to end as timed.
          if (pulse.reverting || pulse.onMayLand()) return
          // Never energized: no revert needed. Cooldown stays consumed —
          // under-firing a starter is safer than double-firing it.
          if (pulse.pulseTimer !== null) clearTimeout(pulse.pulseTimer)
          this.active.delete(key)
          this.deps.persist()
          this.deps.onRecord(ruleId, {
            ts: this.deps.wallMs(),
            kind: 'put',
            target,
            value,
            result: 'failed',
            detail
          })
          return
        }
        pulse.onSettledMono = this.deps.monoMs()
        this.deps.persist()
        this.deps.onRecord(ruleId, {
          ts: this.deps.wallMs(),
          kind: 'pulseStart',
          target,
          value,
          result: 'ok'
        })
      },
      (ok) => {
        this.onAnsweredLate(pulse, ok)
      }
    )

    pulse.pulseTimer = setTimeout(() => {
      pulse.pulseTimer = null
      this.revert(pulse, 'pulse complete')
    }, seconds * 1000)
  }

  /** Falling edge, rule deleted/disabled: end any active pulse early. */
  cancelForRule(ruleId: string, reason: string): void {
    for (const pulse of [...this.active.values()]) {
      if (pulse.ruleId === ruleId && !pulse.reverting) {
        if (pulse.pulseTimer !== null) {
          clearTimeout(pulse.pulseTimer)
          pulse.pulseTimer = null
        }
        this.revert(pulse, reason)
      }
    }
  }

  ruleIdsWithActivePulses(): Set<string> {
    return new Set([...this.active.values()].map((p) => p.ruleId))
  }

  /**
   * The ON-PUT's own answer, after it was given up on. An ON that went
   * through is switched off again, also when its record is long gone.
   */
  private onAnsweredLate(pulse: ActivePulse, ok: boolean): void {
    const key = this.key(pulse.ruleId, pulse.target)
    const recorded = this.active.get(key) === pulse
    // A failed attempt says nothing of another that may still land. Once none may,
    // a record kept for them after its OFF is switched off a last time and released.
    if (!ok && (pulse.onMayLand() || !recorded || !pulse.reverting)) return
    if (pulse.pulseTimer !== null) clearTimeout(pulse.pulseTimer)
    pulse.pulseTimer = null
    if (this.abandoned || this.stopped) {
      // Another engine owns the records now, or none runs: switch off without touching them.
      if (ok) this.offUntracked(pulse)
      return
    }
    this.deps.log(
      ok
        ? `pulse ON ${pulse.target} went through late, switching off again`
        : `pulse ON ${pulse.target} cannot land any more, switching off a last time`
    )
    if (!recorded) {
      if (this.active.has(key)) return
      this.active.set(key, pulse)
      this.deps.persist()
    }
    if (pulse.revertRetryTimer !== null) clearTimeout(pulse.revertRetryTimer)
    pulse.revertRetryTimer = null
    if (this.direct) this.revertDirect(pulse)
    else this.revert(pulse, 'ON went through late')
  }

  /** When an ON-PUT sent by now can no longer land: its terminal reply would have timed out. */
  private onDeadline(): number {
    return this.deps.monoMs() + this.deps.putExec.timeoutMs
  }

  /**
   * An OFF sent before an unanswered ON may land is not the last: switch off
   * again once it can no longer, and keep the record until then.
   */
  private offAgainLater(
    pulse: ActivePulse,
    sentMono: number,
    again: () => void
  ): boolean {
    const deadline = pulse.onDeadlineMono
    if (deadline === null || sentMono >= deadline) return false
    pulse.revertRetryTimer = setTimeout(
      () => {
        pulse.revertRetryTimer = null
        again()
      },
      Math.max(0, deadline - this.deps.monoMs())
    )
    return true
  }

  private revert(pulse: ActivePulse, reason: string): void {
    pulse.reverting = true
    const gen = ++pulse.revertGen
    const sentMono = this.deps.monoMs()
    this.deps.putExec.request(pulse.target, pulse.revertValue, (ok, detail) => {
      const key = this.key(pulse.ruleId, pulse.target)
      if (
        this.direct ||
        pulse.revertGen !== gen ||
        this.active.get(key) !== pulse
      )
        return
      if (ok && this.waitForOn(pulse)) return
      if (
        ok &&
        this.offAgainLater(pulse, sentMono, () => this.revert(pulse, reason))
      )
        return
      if (ok) {
        this.active.delete(key)
        this.deps.persist()
        this.deps.onRecord(pulse.ruleId, {
          ts: this.deps.wallMs(),
          kind: 'pulseEnd',
          target: pulse.target,
          value: pulse.revertValue,
          result: 'ok',
          detail: reason
        })
        return
      }
      // Reverting is the one thing we must not give up on.
      this.deps.log(
        `pulse revert ${pulse.target} -> ${pulse.revertValue} failed (${detail ?? ''}), retrying`
      )
      pulse.revertRetryTimer = setTimeout(() => {
        pulse.revertRetryTimer = null
        this.revert(pulse, reason)
      }, REVERT_RETRY_MS)
    })
  }

  /**
   * Another server runs the rules from now on, and this one starts no
   * engine that would revert from disk: revert every pulse directly and
   * keep trying until each went through, or `abandonReverts()`.
   */
  revertAllUntilDone(): void {
    this.direct = true
    for (const pulse of this.active.values()) {
      if (pulse.pulseTimer !== null) clearTimeout(pulse.pulseTimer)
      if (pulse.revertRetryTimer !== null) clearTimeout(pulse.revertRetryTimer)
      pulse.pulseTimer = null
      pulse.revertRetryTimer = null
      this.revertDirect(pulse)
    }
  }

  /** A new engine takes the records over from disk, or the plugin stops. */
  abandonReverts(): void {
    this.abandoned = true
    for (const pulse of this.active.values()) {
      if (pulse.revertRetryTimer !== null) clearTimeout(pulse.revertRetryTimer)
      pulse.revertRetryTimer = null
    }
  }

  /** An ON still unanswered may land after this OFF: keep the record until it answers. */
  private waitForOn(pulse: ActivePulse): boolean {
    return pulse.onMayLand()
  }

  private offUntracked(pulse: ActivePulse): void {
    this.directOnce(pulse.target, pulse.revertValue, (ok) => {
      if (ok) return
      setTimeout(() => {
        this.offUntracked(pulse)
      }, REVERT_RETRY_MS).unref?.()
    })
  }

  /** One direct PUT, settled once by its terminal reply, a failure, or no reply in time. */
  private directOnce(
    target: string,
    value: number,
    settle: (ok: boolean, detail?: string) => void
  ): void {
    let settled = false
    const once = (ok: boolean, detail?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(noReply)
      settle(ok, detail)
    }
    // A PENDING reply ends in the update callback; one that never comes is a failure.
    const noReply = setTimeout(() => {
      once(false, 'no reply')
    }, REVERT_REPLY_TIMEOUT_MS)
    noReply.unref?.()
    const onReply = (reply?: unknown): void => {
      const terminal = isTerminalReply(reply)
      if (terminal !== null) once(terminal.ok, terminal.detail)
    }
    try {
      this.deps
        .putDirect(target, value, onReply)
        .then(onReply, (err: unknown) => {
          once(false, err instanceof Error ? err.message : String(err))
        })
    } catch (err) {
      once(false, err instanceof Error ? err.message : String(err))
    }
  }

  private revertDirect(pulse: ActivePulse): void {
    pulse.reverting = true
    const gen = ++pulse.revertGen
    const key = this.key(pulse.ruleId, pulse.target)
    const sentMono = this.deps.monoMs()
    this.directOnce(pulse.target, pulse.revertValue, (ok, detail) => {
      if (
        this.abandoned ||
        pulse.revertGen !== gen ||
        this.active.get(key) !== pulse
      )
        return
      if (ok && this.waitForOn(pulse)) return
      if (
        ok &&
        this.offAgainLater(pulse, sentMono, () => this.revertDirect(pulse))
      )
        return
      if (ok) {
        this.active.delete(key)
        this.deps.persist()
        return
      }
      this.deps.log(
        `pulse revert ${pulse.target} -> ${pulse.revertValue} failed (${detail ?? ''}), retrying`
      )
      pulse.revertRetryTimer = setTimeout(() => {
        pulse.revertRetryTimer = null
        this.revertDirect(pulse)
      }, REVERT_RETRY_MS)
    })
  }

  /**
   * Plugin stop: cancel all timers and issue one direct fail-safe
   * revert per still-active pulse. Failed reverts stay on disk and are
   * retried by the next start's restoreAndRevert.
   */
  stopAll(): void {
    this.direct = true
    this.stopped = true
    for (const pulse of this.active.values()) {
      if (pulse.pulseTimer !== null) clearTimeout(pulse.pulseTimer)
      if (pulse.revertRetryTimer !== null) clearTimeout(pulse.revertRetryTimer)
      pulse.pulseTimer = null
      pulse.revertRetryTimer = null
      const key = this.key(pulse.ruleId, pulse.target)
      this.deps
        .putDirect(pulse.target, pulse.revertValue, () => undefined)
        .then(() => {
          this.active.delete(key)
          this.deps.persist()
        })
        .catch((err: unknown) => {
          this.deps.log(
            `stop-time pulse revert failed, will retry on next start: ${String(err)}`
          )
        })
    }
  }
}

// ---------------------------------------------------------------------------

export interface NotificationValue {
  state: string
  method: string[]
  message: string
}

/** Delta payload for a notifications.* emission (zones.ts pattern —
 *  works even when the server's Notification manager is disabled). */
export function notificationDelta(
  pathSuffix: string,
  value: NotificationValue
): object {
  return {
    updates: [
      {
        values: [{ path: `notifications.${pathSuffix}`, value }]
      }
    ]
  }
}
