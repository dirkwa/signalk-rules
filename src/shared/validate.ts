/**
 * Structural (TypeBox) + semantic validation for a RulesDoc.
 * Shared by the plugin (PUT /rules) and the webapp (edit-time), so
 * both sides reject the same documents with the same messages.
 */
import { Check, Clone, Default, Errors } from 'typebox/value'
import {
  RulesDoc,
  type ConditionT,
  type RuleT,
  type RulesDocT
} from './schemas.js'
import { conditionPaths, placeholderPaths } from './message.js'
import { SWITCH_PREFIX } from './switch-paths.js'

export interface ValidationIssue {
  /** JSON pointer into the document, e.g. "/rules/0/name". */
  path: string
  message: string
  /** The offending rule's id, when the issue is rule-scoped. */
  ruleId?: string
}

export type ValidationResult =
  | { ok: true; doc: RulesDocT; warnings: ValidationIssue[] }
  | { ok: false; errors: ValidationIssue[]; warnings: ValidationIssue[] }

/**
 * Validate an untrusted document. On success returns the document with
 * schema defaults applied (input is never mutated).
 */
export function validateRulesDoc(input: unknown): ValidationResult {
  const doc = Default(RulesDoc, Clone(input))

  if (!Check(RulesDoc, doc)) {
    const errors = [...Errors(RulesDoc, doc)].map((e) => ({
      path: e.instancePath,
      message: e.message,
      ...ruleIdAt(doc, e.instancePath)
    }))
    return { ok: false, errors, warnings: [] }
  }

  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []

  const seenIds = new Map<string, number>()
  doc.rules.forEach((rule, i) => {
    const at = (suffix: string): string => `/rules/${i}${suffix}`
    const issue = (
      list: ValidationIssue[],
      suffix: string,
      message: string
    ): void => {
      list.push({ path: at(suffix), message, ruleId: rule.id })
    }

    const first = seenIds.get(rule.id)
    if (first !== undefined) {
      issue(errors, '/id', `duplicate rule id (also used by rule ${first})`)
    }
    seenIds.set(rule.id, i)

    // A rule that reads or drives its own switch feeds back into itself
    // on every decision.
    const own = `${SWITCH_PREFIX}.${rule.id}.`
    rule.conditions.forEach((cond, ci) => {
      if ('path' in cond && cond.path.startsWith(own)) {
        issue(
          errors,
          `/conditions/${ci}/path`,
          'a rule cannot read its own on/off or active path'
        )
      }
    })
    rule.actions.forEach((action, ai) => {
      if (!('path' in action)) return
      if (action.path.startsWith(own)) {
        issue(
          errors,
          `/actions/${ai}/path`,
          'a rule cannot switch its own on/off path'
        )
      } else if (
        action.path.startsWith(`${SWITCH_PREFIX}.`) &&
        action.path.endsWith('.active')
      ) {
        issue(
          errors,
          `/actions/${ai}/path`,
          "a rule's active path only reports; switch its on/off path"
        )
      }
    })

    rule.conditions.forEach((cond, ci) => {
      checkCondition(cond, (suffix, message, isError) =>
        issue(
          isError ? errors : warnings,
          `/conditions/${ci}${suffix}`,
          message
        )
      )
    })

    // A placeholder reads only what the rule already subscribes to.
    // Any other one stays text, and only warns: a message saved before
    // placeholders existed may hold braces that look like a path, and
    // an error would refuse the whole rules file on upgrade.
    const condPaths = new Set(conditionPaths(rule.conditions))
    rule.actions.forEach((action, ai) => {
      if (action.type !== 'notification') return
      for (const path of placeholderPaths(action.message)) {
        if (!condPaths.has(path)) {
          issue(
            warnings,
            `/actions/${ai}/message`,
            `{${path}} is not read by a condition of this rule, so it stays as written`
          )
        }
      }
    })

    checkPressRule(rule, (suffix, message, isError) =>
      issue(isError ? errors : warnings, suffix, message)
    )

    const hasSetSwitch = rule.actions.some((a) => a.type === 'setSwitch')
    const hasPulse = rule.actions.some((a) => a.type === 'pulse')
    if (rule.options.reassertMinutes !== undefined && !hasSetSwitch) {
      issue(
        errors,
        '/options/reassertMinutes',
        'reassert requires a "set switch" action'
      )
    }
    if (rule.options.cooldownSeconds !== undefined && !hasPulse) {
      issue(
        warnings,
        '/options/cooldownSeconds',
        'cooldown only affects pulse actions — it has no effect here'
      )
    }
    rule.actions.forEach((action, ai) => {
      if (action.type === 'setValue' && action.value === '') {
        issue(errors, `/actions/${ai}/value`, 'choose a value to set')
      }
    })
  })

  checkNotificationLoops(doc.rules, warnings)
  checkRuleSwitchLoops(doc.rules, warnings)

  // A switch driven by more than one enabled rule will fight.
  const targets = new Map<string, RuleT[]>()
  for (const rule of doc.rules) {
    if (!rule.enabled) continue
    for (const action of rule.actions) {
      if (action.type === 'setSwitch' || action.type === 'pulse') {
        const list = targets.get(action.path) ?? []
        list.push(rule)
        targets.set(action.path, list)
      }
    }
  }
  for (const [path, rules] of targets) {
    if (rules.length > 1) {
      warnings.push({
        path: '/rules',
        message: `${path} is driven by ${rules.length} enabled rules (${rules
          .map((r) => `"${r.name}"`)
          .join(', ')}) — they may fight`
      })
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings }
  return { ok: true, doc, warnings }
}

/**
 * A rule that switches another rule on or off, while it reads that
 * rule's paths (directly or through other rules), feeds back: each
 * switch changes what it reads, and the two can flip each other without
 * end. Warns, like a notification loop, since a hold or a condition
 * that settles can make such a chain stable.
 */
function checkRuleSwitchLoops(
  rules: readonly RuleT[],
  warnings: ValidationIssue[]
): void {
  const ruleOf = (path: string): string | undefined => {
    if (!path.startsWith(`${SWITCH_PREFIX}.`)) return undefined
    return path.slice(SWITCH_PREFIX.length + 1).split('.')[0]
  }
  // An edge X -> Y: what X does changes what Y sees.
  const edges = new Map<string, Set<string>>()
  const add = (from: string, to: string): void => {
    const set = edges.get(from) ?? new Set<string>()
    set.add(to)
    edges.set(from, set)
  }
  // Who writes each rule's on/off path; `.active` is refused as a target.
  const writers = new Map<string, Set<string>>()
  for (const rule of rules) {
    for (const action of rule.actions) {
      if (!('path' in action) || !action.path.endsWith('.enabled')) continue
      const other = ruleOf(action.path)
      if (other === undefined) continue
      // Switching a rule on or off changes its decision, so its `.active`.
      add(rule.id, other)
      const set = writers.get(other) ?? new Set<string>()
      set.add(rule.id)
      writers.set(other, set)
    }
  }
  for (const rule of rules) {
    for (const cond of rule.conditions) {
      if (!('path' in cond)) continue
      const other = ruleOf(cond.path)
      if (other === undefined) continue
      if (cond.path.endsWith('.active')) {
        add(other, rule.id)
      } else {
        // `.enabled` follows the document, not the other rule's
        // decision: only the rules that switch it change it.
        for (const writer of writers.get(other) ?? []) add(writer, rule.id)
      }
    }
  }
  const names = new Map(rules.map((r) => [r.id, r.name]))
  const reported = new Set<string>()
  for (const rule of rules) {
    // Depth-first from each rule back to itself; rules are few.
    const seen = new Set<string>()
    const stack = [...(edges.get(rule.id) ?? [])]
    while (stack.length > 0) {
      const next = stack.pop()
      if (next === undefined || seen.has(next)) continue
      if (next === rule.id) {
        if (!reported.has(rule.id)) {
          reported.add(rule.id)
          warnings.push({
            path: '/rules',
            ruleId: rule.id,
            message: `"${names.get(rule.id) ?? rule.id}" switches a rule whose state it also reads, directly or through other rules — they may switch each other in a loop`
          })
        }
        break
      }
      seen.add(next)
      stack.push(...(edges.get(next) ?? []))
    }
  }
}

interface NotificationEdge {
  to: string
  /** The condition is inverted, so the raise follows a clear. */
  inverted: boolean
}

/**
 * A notification condition makes its rule raise the rule's own
 * notifications, so rules chain notifications into a graph. A cycle in
 * it feeds back: with an odd number of inverted conditions on the way,
 * a raise leads to its own clear and the rules flip in a loop; with an
 * even number they can hold each other raised.
 *
 * Only a warning: whether a cycle really flips also depends on states,
 * thresholds and holds, and an error would make the plugin refuse the
 * whole rules file at start. Only rules that send notifications (live
 * and enabled) take part.
 */
function checkNotificationLoops(
  rules: readonly RuleT[],
  warnings: ValidationIssue[]
): void {
  const edges = new Map<string, NotificationEdge[]>()
  for (const rule of rules) {
    if (!rule.enabled || rule.dryRun) continue
    const raises = rule.actions.flatMap((a) =>
      a.type === 'notification' && a.state !== 'normal'
        ? [`notifications.${a.pathSuffix}`]
        : []
    )
    for (const cond of rule.conditions) {
      if (cond.type !== 'notification') continue
      const list = edges.get(cond.path) ?? []
      for (const to of raises) list.push({ to, inverted: cond.negate === true })
      edges.set(cond.path, list)
    }
  }

  rules.forEach((rule, ri) => {
    rule.conditions.forEach((cond, ci) => {
      if (cond.type !== 'notification') return
      const loop = loopThrough(cond.path, edges)
      if (loop === null) return
      const issue = {
        path: `/rules/${ri}/conditions/${ci}/path`,
        ruleId: rule.id
      }
      warnings.push({
        ...issue,
        message:
          loop === 'odd'
            ? `${cond.path} feeds back into itself through the notifications rules raise, and an inverted condition on the way can raise and clear it in a loop`
            : `${cond.path} feeds back into itself through the notifications rules raise, so it can hold itself raised`
      })
    })
  })
}

/** Whether a path reaches itself again, and through an odd number of
 *  inverted conditions if it can. */
function loopThrough(
  start: string,
  edges: ReadonlyMap<string, readonly NotificationEdge[]>
): 'odd' | 'even' | null {
  const seen = new Set<string>()
  const queue: Array<{ path: string; odd: boolean }> = [
    { path: start, odd: false }
  ]
  let even = false
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const edge of edges.get(next.path) ?? []) {
      const odd = next.odd !== edge.inverted
      if (edge.to === start) {
        if (odd) return 'odd'
        even = true
      }
      const key = `${odd ? 1 : 0}${edge.to}`
      if (seen.has(key)) continue
      seen.add(key)
      queue.push({ path: edge.to, odd })
    }
  }
  return even ? 'even' : null
}

/**
 * A press is a moment, not a state: the rule acts once per press and
 * switches nothing back, so what needs a duration or an end does not
 * apply to it.
 */
function checkPressRule(
  rule: RuleT,
  issue: (suffix: string, message: string, isError: boolean) => void
): void {
  const presses = rule.conditions.flatMap((c, i) =>
    c.type === 'press' ? [i] : []
  )
  if (presses.length === 0) return
  presses.forEach((i) => {
    const cond = rule.conditions[i] as { negate?: unknown } | undefined
    if (cond?.negate === true) {
      issue(
        `/conditions/${i}/negate`,
        'a button press cannot be inverted',
        true
      )
    }
  })
  rule.actions.forEach((action, ai) => {
    if (action.type === 'notification') {
      issue(
        `/actions/${ai}`,
        'a button press cannot clear a notification again: raise it from a rule on a state',
        true
      )
    }
  })
  if (rule.combinator === 'any') {
    rule.conditions.forEach((c, i) => {
      if (c.type !== 'press') {
        issue(
          `/conditions/${i}`,
          'with "any", every condition must be a button press: a state would make the rule act without one',
          true
        )
      }
    })
  } else {
    presses
      .slice(1)
      .forEach((i) =>
        issue(
          `/conditions/${i}`,
          'two presses never arrive at the same moment: use "any" for one of several buttons',
          true
        )
      )
  }
  const { holdTrueSeconds, holdFalseSeconds, reassertMinutes } = rule.options
  if ((holdTrueSeconds ?? 0) > 0) {
    issue(
      '/options/holdTrueSeconds',
      'a button press has no duration to hold',
      true
    )
  }
  if ((holdFalseSeconds ?? 0) > 0) {
    issue(
      '/options/holdFalseSeconds',
      'a button press has no duration to hold',
      true
    )
  }
  if (reassertMinutes !== undefined) {
    issue(
      '/options/reassertMinutes',
      'a button press switches nothing back, so there is nothing to reassert',
      true
    )
  }
}

function checkCondition(
  cond: ConditionT,
  issue: (suffix: string, message: string, isError: boolean) => void
): void {
  if (cond.type === 'numeric' && cond.clearThreshold !== undefined) {
    switch (cond.operator) {
      case 'eq':
      case 'ne':
        issue(
          '/clearThreshold',
          'hysteresis is not supported with equals / not-equals',
          true
        )
        break
      case 'gt':
      case 'gte':
        if (cond.clearThreshold >= cond.threshold) {
          issue(
            '/clearThreshold',
            'release value must be below the trigger value',
            true
          )
        }
        break
      case 'lt':
      case 'lte':
        if (cond.clearThreshold <= cond.threshold) {
          issue(
            '/clearThreshold',
            'release value must be above the trigger value',
            true
          )
        }
        break
    }
  }
  if (cond.type === 'timeOfDay' && cond.from === cond.to) {
    issue(
      '/to',
      'start and end are the same — this window is never active',
      false
    )
  }
}

function ruleIdAt(doc: unknown, instancePath: string): { ruleId?: string } {
  const m = /^\/rules\/(\d+)/.exec(instancePath)
  if (!m || m[1] === undefined) return {}
  const rules = (doc as { rules?: unknown }).rules
  if (!Array.isArray(rules)) return {}
  const rule: unknown = rules[Number(m[1])]
  if (rule && typeof rule === 'object' && 'id' in rule) {
    const id = (rule as { id: unknown }).id
    if (typeof id === 'string') return { ruleId: id }
  }
  return {}
}
