/**
 * Every rule as Signal K paths, so a display can show and switch it
 * like any other switch: `automation.rules.<id>.enabled` takes a PUT,
 * `automation.rules.<id>.active` says whether the rule is on. Paths
 * use the rule id, so renaming a rule keeps every binding; the name
 * travels as `meta.displayName`.
 */
export const SWITCH_PREFIX = 'automation.rules'

export const enabledPath = (id: string): string =>
  `${SWITCH_PREFIX}.${id}.enabled`

/** The rules' own paths change only when a rule does, so their age
 *  says nothing about whether they still hold. */
export const isRuleSwitchPath = (path: string): boolean =>
  path.startsWith(`${SWITCH_PREFIX}.`)

export const activePath = (id: string): string =>
  `${SWITCH_PREFIX}.${id}.active`
