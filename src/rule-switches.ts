import type { RuleT, RulesDocT } from './shared/schemas.js'
import type { Decision } from './shared/state-types.js'
import { activePath, enabledPath } from './shared/switch-paths.js'
import { validateRulesDoc } from './shared/validate.js'

export interface PutReply {
  state: 'COMPLETED'
  statusCode: number
  message?: string
}

export interface RuleSwitchesDeps {
  sendDelta(delta: object): void
  /** Registers a self PUT handler; it stays until the plugin stops.
   *  The handler answers at once by returning the reply, or later
   *  through `reply` when it returns undefined. */
  registerPut(
    path: string,
    handler: (
      value: unknown,
      reply: (r: PutReply) => void
    ) => PutReply | undefined
  ): void
  getDoc(): RulesDocT
  /** Runs one write of the rules document at a time, with every
   *  other writer of it. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>
  /** Saves an already validated document and applies it; called
   *  only inside `exclusive`. */
  save(doc: RulesDocT): Promise<void>
  /** Null while another of the boat's servers runs the rules. */
  decisions(): Map<string, Decision> | null
}

interface Published {
  metaKey: string
  enabled: boolean
  active: boolean | null
}

interface PathValue {
  path: string
  value: unknown
}

export class RuleSwitches {
  private readonly published = new Map<string, Published>()
  /** The server keeps a handler until the plugin stops, even for a
   *  rule deleted since, so each path is registered once per run. */
  private readonly registered = new Set<string>()

  constructor(private readonly deps: RuleSwitchesDeps) {}

  /** Sends what changed since the last call: values only on a change,
   *  as the paths are declared event paths that never go stale. */
  sync(): void {
    const doc = this.deps.getDoc()
    const decisions = this.deps.decisions()
    const meta: PathValue[] = []
    const values: PathValue[] = []
    const present = new Set<string>()

    for (const rule of doc.rules) {
      present.add(rule.id)
      this.ensureHandler(rule.id)
      const prev = this.published.get(rule.id)
      const next: Published = {
        metaKey: JSON.stringify([rule.name, describe(rule)]),
        enabled: rule.enabled,
        active: activeOf(rule, decisions)
      }
      if (prev?.metaKey !== next.metaKey) meta.push(...metaFor(rule))
      if (prev?.enabled !== next.enabled) {
        values.push({ path: enabledPath(rule.id), value: next.enabled })
      }
      if (prev === undefined || prev.active !== next.active) {
        values.push({ path: activePath(rule.id), value: next.active })
      }
      this.published.set(rule.id, next)
    }

    for (const id of [...this.published.keys()]) {
      if (present.has(id)) continue
      this.withdraw(id, meta, values)
    }
    this.send(meta, values)
  }

  /** The value last sent on one of these paths, for seeding the
   *  engine: the server's copy may be one a crashed run left behind,
   *  and the bus does not replay it to a new subscriber. */
  current(path: string): boolean | null | undefined {
    // From the document, not from what was sent: a save reloads the
    // engine before the switches are synced, and a rule added in it
    // must not start on the flag the save just changed.
    // A rule removed in the save is still published until the sync, but
    // its last `.active` must not seed a rule added in the same save.
    for (const rule of this.deps.getDoc().rules) {
      if (path === enabledPath(rule.id)) return rule.enabled
      if (path === activePath(rule.id)) {
        // Paused in this save: report what the sync will send, as
        // `activeOf` does, not the on-state published before.
        if (!rule.enabled) return this.deps.decisions() === null ? null : false
        return this.published.get(rule.id)?.active
      }
    }
    return undefined
  }

  /** Empties every path: an event path keeps its last value, which
   *  would claim a rule state nobody maintains any more. */
  clear(): void {
    const meta: PathValue[] = []
    const values: PathValue[] = []
    for (const id of [...this.published.keys()]) {
      this.withdraw(id, meta, values)
    }
    this.send(meta, values)
  }

  private withdraw(id: string, meta: PathValue[], values: PathValue[]): void {
    meta.push({ path: enabledPath(id), value: { supportsPut: false } })
    values.push(
      { path: enabledPath(id), value: null },
      { path: activePath(id), value: null }
    )
    this.published.delete(id)
  }

  private send(meta: PathValue[], values: PathValue[]): void {
    if (meta.length === 0 && values.length === 0) return
    const update: { meta?: PathValue[]; values?: PathValue[] } = {}
    if (meta.length > 0) update.meta = meta
    if (values.length > 0) update.values = values
    this.deps.sendDelta({ updates: [update] })
  }

  private ensureHandler(id: string): void {
    if (this.registered.has(id)) return
    this.registered.add(id)
    this.deps.registerPut(enabledPath(id), (value, reply) => {
      const wanted = toBoolean(value)
      // Returned, not sent through `reply`: an answer sent before the
      // server has the PENDING one would be overwritten by it.
      if (wanted === null) {
        return {
          state: 'COMPLETED',
          statusCode: 400,
          message: 'expected true or false'
        }
      }
      this.deps
        .exclusive(() => this.setEnabled(id, wanted))
        .then(reply, (err: unknown) => {
          reply({
            state: 'COMPLETED',
            statusCode: 500,
            message: err instanceof Error ? err.message : String(err)
          })
        })
      return undefined
    })
  }

  private async setEnabled(id: string, wanted: boolean): Promise<PutReply> {
    const doc = this.deps.getDoc()
    const rule = doc.rules.find((r) => r.id === id)
    if (rule === undefined) {
      return { state: 'COMPLETED', statusCode: 404, message: 'no such rule' }
    }
    if (rule.enabled === wanted) return { state: 'COMPLETED', statusCode: 200 }
    const result = validateRulesDoc({
      ...doc,
      rules: doc.rules.map((r) => (r.id === id ? { ...r, enabled: wanted } : r))
    })
    if (!result.ok) {
      return {
        state: 'COMPLETED',
        statusCode: 400,
        message: result.errors.map((e) => e.message).join('; ')
      }
    }
    await this.deps.save(result.doc)
    return { state: 'COMPLETED', statusCode: 200 }
  }
}

function activeOf(
  rule: RuleT,
  decisions: Map<string, Decision> | null
): boolean | null {
  if (decisions === null) return null
  if (!rule.enabled) return false
  const decision = decisions.get(rule.id)
  if (decision === 'on') return true
  if (decision === 'off') return false
  return null
}

/** Displays send a boolean; numeric 0/1 is what switch banks use. */
function toBoolean(value: unknown): boolean | null {
  if (value === true || value === 1) return true
  if (value === false || value === 0) return false
  return null
}

/** Empty or blank text reads as no description. */
function describe(rule: RuleT): string | undefined {
  const text = rule.description?.trim()
  return text === undefined || text === '' ? undefined : text
}

function metaFor(rule: RuleT): PathValue[] {
  const description = describe(rule)
  // Event paths never time out: a rule's state changes only when
  // someone or the rule changes it. `timeout: 0` too, as servers
  // 2.31 to 2.37 read the contract only from stored metadata.
  const event = { updateContract: 'event', timeout: 0 }
  return [
    {
      path: enabledPath(rule.id),
      value: {
        ...event,
        displayName: rule.name,
        description: description ?? `Turns the rule "${rule.name}" on or off`,
        supportsPut: true
      }
    },
    {
      path: activePath(rule.id),
      value: {
        ...event,
        displayName: `${rule.name} (active)`,
        description: description ?? `Whether the rule "${rule.name}" is on now`
      }
    }
  ]
}
