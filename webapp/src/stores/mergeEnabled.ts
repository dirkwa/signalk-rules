import type { RulesDocT } from '../../../src/shared/schemas'

export const enabledById = (doc: RulesDocT): Map<string, boolean> =>
  new Map(doc.rules.map((r) => [r.id, r.enabled]))

/**
 * A display can pause or resume a rule while this page is open
 * (`automation.rules.<id>.enabled`). The server's flag wins for every
 * rule it has: this page never edits the flag of a saved rule in its
 * draft (pausing from the list saves at once), so there is no local
 * edit to keep. New rules keep their own. Returns `doc` itself when
 * nothing differs.
 */
export function mergeEnabled(
  doc: RulesDocT,
  server: ReadonlyMap<string, boolean>
): RulesDocT {
  let changed = false
  const rules = doc.rules.map((r) => {
    const now = server.get(r.id)
    if (now === undefined || now === r.enabled) return r
    changed = true
    return { ...r, enabled: now }
  })
  return changed ? { ...doc, rules } : doc
}
