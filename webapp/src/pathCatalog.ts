import {
  SK_PATH_PATTERN,
  type NumericConditionT,
  type PressConditionT,
  type SwitchConditionT
} from '../../src/shared/schemas'
import type { PathMeta } from './api'

/** `switch`: an on/off input; `output`: something a PUT can switch. */
export type PickerKind =
  'switch' | 'output' | 'numeric' | 'string' | 'press' | 'notification' | 'any'

export type ValueKind = 'number' | 'string' | 'boolean' | 'object' | 'unknown'

export interface SnapshotLeaf {
  kind: ValueKind
  value: unknown
  /** The node's own meta, for when the bulk meta request fails. */
  meta?: PathMeta
}

export interface KnownPath {
  path: string
  lastValueKind: ValueKind
  /** Set in the path's meta by the plugin that handles PUTs on it. */
  supportsPut?: boolean
  /** The values its metadata lists (`meta.enum`). */
  choices?: Choice[]
}

const SWITCH_RE = /^electrical\.switches\..*\.state$/
const NOTIFICATION_PREFIX = 'notifications.'

/** Keys that are never a child path, on any node. */
const META_KEYS = new Set(['meta', 'timestamp', '$source'])

/**
 * Keys a node carries only because it has a value. `values` holds the
 * per-source copies of that value, so walking it would invent paths
 * like `x.values.n2k-on-ve.can0.value`. On a node without a value
 * they are ordinary path segments.
 */
const VALUE_KEYS = new Set(['value', 'values', 'pgn', 'sentence'])

/** Self-level keys that are vessel identity, not data paths. */
const IDENTITY_KEYS = new Set(['uuid', 'mmsi', 'name'])

function kindOf(value: unknown): ValueKind {
  if (typeof value === 'number') return 'number'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'boolean') return 'boolean'
  if (value !== null && typeof value === 'object') return 'object'
  return 'unknown'
}

function walk(
  node: unknown,
  prefix: string,
  out: Map<string, SnapshotLeaf>
): void {
  if (node === null || typeof node !== 'object') return
  const obj = node as Record<string, unknown>
  const valued = 'value' in obj && 'timestamp' in obj
  if (valued && prefix !== '') {
    const meta = obj['meta']
    out.set(prefix, {
      kind: kindOf(obj['value']),
      value: obj['value'],
      meta:
        meta !== null && typeof meta === 'object'
          ? (meta as PathMeta)
          : undefined
    })
  }
  // A valued node can still have children of its own, e.g.
  // environment.outside.pressure.threeHoursDelta beside the
  // pressure reading (#20).
  for (const [key, child] of Object.entries(obj)) {
    if (META_KEYS.has(key)) continue
    if (valued && VALUE_KEYS.has(key)) continue
    if (prefix === '' && IDENTITY_KEYS.has(key)) continue
    walk(child, prefix === '' ? key : `${prefix}.${key}`, out)
  }
}

/** Every valued path in a full self snapshot, with its value's kind. */
export function snapshotPaths(snapshot: unknown): Map<string, SnapshotLeaf> {
  const out = new Map<string, SnapshotLeaf>()
  walk(snapshot, '', out)
  return out
}

export function matchesKind(info: KnownPath, kind: PickerKind): boolean {
  const isNotification = info.path.startsWith(NOTIFICATION_PREFIX)
  if (kind === 'notification') return isNotification
  if (isNotification) return false
  switch (kind) {
    case 'switch':
      // Someone looking for a button looks here; picking one makes the
      // condition a press (switchPathChosen).
      return (
        SWITCH_RE.test(info.path) ||
        info.lastValueKind === 'boolean' ||
        isButtonPath(info)
      )
    case 'output':
      return SWITCH_RE.test(info.path) || info.supportsPut === true
    case 'numeric':
      // On/off values are listed too: someone looking for a motion
      // sensor under "value compares" should find it, and picking one
      // turns the condition into an on/off one (numericPathChosen).
      return (
        (info.lastValueKind === 'number' && !SWITCH_RE.test(info.path)) ||
        info.lastValueKind === 'boolean'
      )
    case 'string':
      // A path without a value yet is listed when its metadata names text
      // values: a Zigbee button not pressed since the server started.
      return (
        info.lastValueKind === 'string' ||
        (info.lastValueKind === 'unknown' && textChoices(info) !== undefined)
      )
    case 'press':
      // Only buttons: every report is a press, and many text paths are sent
      // again every second or two, which would press without end.
      return isButtonPath(info)
    case 'any':
      return true
  }
}

/** A `true`/`false` value, read by a switch condition, not compared. */
export function isOnOffValue(info: KnownPath | undefined): boolean {
  return info?.lastValueKind === 'boolean'
}

/**
 * The condition after a path is picked for a numeric one: an on/off
 * value cannot be compared to a number, so it becomes "is on".
 */
export function numericPathChosen(
  cond: NumericConditionT,
  path: string,
  info: KnownPath | undefined
): NumericConditionT | SwitchConditionT {
  if (!isOnOffValue(info)) return { ...cond, path }
  return {
    type: 'switch',
    path,
    equals: 1,
    negate: cond.negate,
    staleSeconds: cond.staleSeconds
  }
}

/** A button as Zigbee2MQTT reports it, on a path named `action` that
 *  holds text: its presses, which its device definition lists in full. */
export function isButtonPath(info: KnownPath | undefined): boolean {
  if (info === undefined || !info.path.endsWith('.action')) return false
  return (
    info.lastValueKind === 'string' ||
    (info.lastValueKind === 'unknown' && textChoices(info) !== undefined)
  )
}

/**
 * The condition after a path is picked for an on/off one: a button has
 * no on or off, so it becomes a press of its first value.
 */
export function switchPathChosen(
  cond: SwitchConditionT,
  path: string,
  info: KnownPath | undefined
): SwitchConditionT | PressConditionT {
  if (!isButtonPath(info)) return { ...cond, path }
  return {
    type: 'press',
    path,
    equals: String(textChoices(info)?.[0]?.value ?? '')
  }
}

const PATH_RE = new RegExp(SK_PATH_PATTERN)

/**
 * A typed path the list does not offer: one not seen since the server
 * started (published only during an event), or one known only from
 * metadata, whose value kind is therefore unknown. The engine accepts
 * any schema-valid path, so the picker must too (#20).
 *
 * Each refusal below is a path a condition could only ever evaluate
 * `unknown` on, which the rule would hold silently.
 */
export function freeEntryPath(
  query: string,
  kind: PickerKind,
  known: Readonly<Record<string, KnownPath>>
): string | null {
  const path = query.trim()
  if (!PATH_RE.test(path)) return null
  if (path.startsWith(NOTIFICATION_PREFIX) !== (kind === 'notification')) {
    return null
  }
  const info = known[path]
  if (info !== undefined) {
    // Listed already, or its value is of another kind.
    if (matchesKind(info, kind) || info.lastValueKind !== 'unknown') return null
  }
  if (kind === 'switch' && !SWITCH_RE.test(path)) return null
  if (kind === 'numeric' && SWITCH_RE.test(path)) return null
  const lower = path.toLowerCase()
  for (const other of Object.keys(known)) {
    // Signal K paths are case-sensitive: a differently cased copy of a
    // known path would subscribe to nothing.
    if (other !== path && other.toLowerCase() === lower) return null
  }
  return path
}

/**
 * Whether known paths sit beneath `path`. Such a path is offered all
 * the same, since a node can carry a value beside its children (#20),
 * but the picker says so: it may just as well be a branch of the tree.
 */
export function hasChildren(
  path: string,
  known: Readonly<Record<string, KnownPath>>
): boolean {
  const branch = `${path}.`
  return Object.keys(known).some((other) => other.startsWith(branch))
}

export interface Choice {
  value: string | number
  label: string
}

/** A `meta.enum` as choices: a name stands for itself, an `{ id, name }`
 *  entry sets its id and shows its name. */
export function choicesOf(list: unknown): Choice[] | undefined {
  if (!Array.isArray(list)) return undefined
  const choices: Choice[] = []
  for (const entry of list) {
    if (typeof entry === 'string' && entry !== '') {
      choices.push({ value: entry, label: entry })
    } else if (entry !== null && typeof entry === 'object') {
      const { id, name } = entry as { id?: unknown; name?: unknown }
      const label = typeof name === 'string' ? name : String(id)
      if (typeof id === 'number' || (typeof id === 'string' && id !== '')) {
        choices.push({ value: id, label })
      }
    }
  }
  return choices.length > 0 ? choices : undefined
}

/** The text values a path's metadata lists (`meta.enum`), such as a
 *  Zigbee button's presses, to suggest for a text condition. The list is
 *  not complete for every path: the server fills it from the Signal K
 *  specification, and devices report values it lacks. Numeric ids cannot
 *  match text, so they are left out. */
export function textChoices(
  info: { choices?: Choice[] } | undefined
): Choice[] | undefined {
  const texts = info?.choices?.filter((c) => typeof c.value === 'string')
  return texts !== undefined && texts.length > 0 ? texts : undefined
}

/** What a text condition compares with once its path is picked. A text
 *  suggested for the path it had belongs to that path, so it gives way to
 *  the first value the new path lists; one the new path lists, or one
 *  typed by hand, stays, since a list may lack values a device reports. */
export function textAfterPick(
  info: { choices?: Choice[] } | undefined,
  current: string,
  suggestedBefore: readonly Choice[]
): string {
  const choices = textChoices(info)
  if (choices === undefined || choices.some((c) => c.value === current)) {
    return current
  }
  if (!suggestedBefore.some((c) => c.value === current)) return current
  return String(choices[0]?.value ?? current)
}
