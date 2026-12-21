import { useId } from 'react'
import {
  RAISED_STATES,
  type ConditionT,
  type NotificationConditionT,
  type NumericConditionT,
  type PressConditionT,
  type StringConditionT,
  type SwitchConditionT
} from '../../../src/shared/schemas'
import type { ConditionState } from '../../../src/shared/state-types'
import { LiveValue } from './LiveValue'
import { NumberWithUnit } from './NumberWithUnit'
import { PathButton } from './PathPicker'
import { useMetaStore } from '../stores/metaStore'
import { unitFor } from '../unitConvert'
import {
  isOnOffValue,
  isButtonPath,
  numericPathChosen,
  switchPathChosen,
  textAfterPick,
  textChoices
} from '../pathCatalog'

const OPERATOR_LABELS: Record<NumericConditionT['operator'], string> = {
  gt: 'is above',
  gte: 'is at least',
  lt: 'is below',
  lte: 'is at most',
  eq: 'equals',
  ne: 'is not'
}

interface ConditionRowProps {
  cond: ConditionT
  engineState?: ConditionState
  showAdvanced: boolean
  onChange(next: ConditionT): void
  onRemove(): void
  errorFields: Set<string>
}

export function ConditionRow({
  cond,
  engineState,
  showAdvanced,
  onChange,
  onRemove,
  errorFields
}: ConditionRowProps) {
  return (
    <div className="cond-row">
      <div className="cond-main">
        {'negate' in cond && cond.negate === true && (
          <span className="negate-chip">NOT</span>
        )}
        <ConditionInputs
          cond={cond}
          onChange={onChange}
          errorFields={errorFields}
        />
        {'path' in cond && (
          <LiveValue
            path={cond.path}
            truth={engineState?.truth}
            stale={engineState?.stale}
          />
        )}
      </div>
      {/* A press is a moment: it cannot be inverted, and it reads no
          stored value that could go stale. */}
      {showAdvanced && cond.type !== 'press' && (
        <div className="cond-advanced">
          <label className="check">
            <input
              type="checkbox"
              checked={cond.negate === true}
              onChange={(e) =>
                onChange({
                  ...cond,
                  negate: e.target.checked ? true : undefined
                })
              }
            />
            invert (NOT)
          </label>
          {cond.type === 'numeric' && (
            <HysteresisInput
              cond={cond}
              onChange={onChange}
              errorFields={errorFields}
            />
          )}
          {'path' in cond && cond.type !== 'notification' && (
            <label className="mini-field">
              stale after
              <input
                type="number"
                min={0}
                className="input-small"
                value={cond.staleSeconds ?? ''}
                placeholder="default"
                onChange={(e) =>
                  onChange({
                    ...cond,
                    staleSeconds:
                      e.target.value === '' ? undefined : Number(e.target.value)
                  })
                }
              />
              s
            </label>
          )}
        </div>
      )}
      <button
        type="button"
        className="btn-icon cond-remove"
        title="Remove condition"
        onClick={onRemove}
      >
        ✕
      </button>
    </div>
  )
}

function ConditionInputs({
  cond,
  onChange,
  errorFields
}: {
  cond: ConditionT
  onChange(next: ConditionT): void
  errorFields: Set<string>
}) {
  switch (cond.type) {
    case 'numeric':
      return (
        <>
          <PathButton
            kind="numeric"
            path={cond.path}
            invalid={errorFields.has('path')}
            onChange={(path) =>
              onChange(
                numericPathChosen(
                  cond,
                  path,
                  useMetaStore.getState().paths[path]
                )
              )
            }
          />
          <select
            value={cond.operator}
            onChange={(e) =>
              onChange({
                ...cond,
                operator: e.target.value as NumericConditionT['operator']
              })
            }
          >
            {Object.entries(OPERATOR_LABELS).map(([op, label]) => (
              <option key={op} value={op}>
                {label}
              </option>
            ))}
          </select>
          <NumberWithUnit
            path={cond.path}
            value={cond.threshold}
            invalid={errorFields.has('threshold')}
            onChange={(threshold) => onChange({ ...cond, threshold })}
          />
        </>
      )
    case 'switch':
      return (
        <SwitchInputs
          cond={cond}
          onChange={onChange}
          errorFields={errorFields}
        />
      )
    case 'string':
      return (
        <TextInputs cond={cond} onChange={onChange} errorFields={errorFields} />
      )
    case 'press':
      return (
        <PressInputs
          cond={cond}
          onChange={onChange}
          errorFields={errorFields}
        />
      )
    case 'notification':
      return (
        <>
          <PathButton
            kind="notification"
            path={cond.path}
            invalid={errorFields.has('path')}
            onChange={(path) => onChange({ ...cond, path })}
          />
          <span>is raised at</span>
          <select
            aria-label="Minimum notification state"
            value={cond.atLeast}
            onChange={(e) =>
              onChange({
                ...cond,
                atLeast: e.target.value as NotificationConditionT['atLeast']
              })
            }
          >
            {RAISED_STATES.map((state) => (
              <option key={state} value={state}>
                {state} or worse
              </option>
            ))}
          </select>
        </>
      )
    case 'timeOfDay':
      return (
        <>
          <span>time is between</span>
          <input
            type="time"
            value={cond.from}
            onChange={(e) => onChange({ ...cond, from: e.target.value })}
          />
          <span>and</span>
          <input
            type="time"
            value={cond.to}
            onChange={(e) => onChange({ ...cond, to: e.target.value })}
          />
        </>
      )
    case 'sun':
      return (
        <>
          <span>it is</span>
          <select
            value={cond.during}
            onChange={(e) =>
              onChange({
                ...cond,
                during: e.target.value === 'night' ? 'night' : 'day'
              })
            }
          >
            <option value="day">daytime</option>
            <option value="night">night</option>
          </select>
          <span className="hint">(sunrise/sunset at vessel position)</span>
        </>
      )
  }
}

function HysteresisInput({
  cond,
  onChange,
  errorFields
}: {
  cond: NumericConditionT
  onChange(next: ConditionT): void
  errorFields: Set<string>
}) {
  const units = useMetaStore((s) => s.paths[cond.path]?.units)
  const u = unitFor(units)
  const enabled = cond.clearThreshold !== undefined
  const canHyst = cond.operator !== 'eq' && cond.operator !== 'ne'
  if (!canHyst) return null
  const releaseDefault =
    cond.operator === 'gt' || cond.operator === 'gte'
      ? cond.threshold / 2
      : cond.threshold * 1.2
  return (
    <label className="mini-field" title="Separate release value stops flapping">
      <input
        type="checkbox"
        checked={enabled}
        onChange={(e) =>
          onChange({
            ...cond,
            clearThreshold: e.target.checked ? releaseDefault : undefined
          })
        }
      />
      releases at
      {enabled ? (
        <NumberWithUnit
          path={cond.path}
          value={cond.clearThreshold ?? releaseDefault}
          invalid={errorFields.has('clearThreshold')}
          onChange={(clearThreshold) => onChange({ ...cond, clearThreshold })}
        />
      ) : (
        <span className="hint"> {u.display}</span>
      )}
    </label>
  )
}

function SwitchInputs({
  cond,
  onChange,
  errorFields
}: {
  cond: SwitchConditionT
  onChange(next: ConditionT): void
  errorFields: Set<string>
}) {
  // A sensor reports true/false; calling that on/off would not match
  // what the Data Browser shows for it.
  const onOff = useMetaStore((s) => isOnOffValue(s.paths[cond.path]))
  return (
    <>
      <PathButton
        kind="switch"
        path={cond.path}
        invalid={errorFields.has('path')}
        onChange={(path) =>
          onChange(
            switchPathChosen(cond, path, useMetaStore.getState().paths[path])
          )
        }
      />
      <span>is</span>
      <select
        value={cond.equals}
        onChange={(e) =>
          onChange({
            ...cond,
            equals: Number(e.target.value) === 1 ? 1 : 0
          })
        }
      >
        <option value={1}>{onOff ? 'true' : 'on'}</option>
        <option value={0}>{onOff ? 'false' : 'off'}</option>
      </select>
    </>
  )
}

// navigation.state has no metadata listing its values.
const VESSEL_STATES = ['anchored', 'moored', 'sailing', 'motoring']

/** Any text can be typed: a path's metadata may not list every value its
 *  device reports. The values it does list are offered to pick from. */
function TextInputs({
  cond,
  onChange,
  errorFields
}: {
  cond: StringConditionT
  onChange(next: ConditionT): void
  errorFields: Set<string>
}) {
  const info = useMetaStore((s) => s.paths[cond.path])
  const listId = useId()
  const suggestions =
    textChoices(info) ??
    (cond.path === 'navigation.state'
      ? VESSEL_STATES.map((state) => ({ value: state, label: state }))
      : [])
  return (
    <>
      <PathButton
        kind="string"
        path={cond.path}
        invalid={errorFields.has('path')}
        onChange={(path) =>
          onChange({
            ...cond,
            path,
            equals:
              path === cond.path
                ? cond.equals
                : textAfterPick(
                    useMetaStore.getState().paths[path],
                    cond.equals,
                    suggestions
                  )
          })
        }
      />
      <span>is</span>
      <input
        type="text"
        aria-label="Value to compare with"
        className={errorFields.has('equals') ? 'input-invalid' : ''}
        value={cond.equals}
        list={suggestions.length > 0 ? listId : undefined}
        onChange={(e) => onChange({ ...cond, equals: e.target.value })}
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.map((s, i) => (
            <option key={i} value={String(s.value)}>
              {s.label === String(s.value) ? undefined : s.label}
            </option>
          ))}
        </datalist>
      )}
    </>
  )
}

/** A button's presses come from its device definition, complete, so they
 *  are chosen from a list; any other path takes the text it reports. */
function PressInputs({
  cond,
  onChange,
  errorFields
}: {
  cond: PressConditionT
  onChange(next: ConditionT): void
  errorFields: Set<string>
}) {
  const info = useMetaStore((s) => s.paths[cond.path])
  const listId = useId()
  const choices = textChoices(info) ?? []
  const invalid = errorFields.has('equals')
  const offered = choices.findIndex((c) => c.value === cond.equals)
  return (
    <>
      <PathButton
        kind="press"
        path={cond.path}
        invalid={errorFields.has('path')}
        onChange={(path) =>
          onChange({
            ...cond,
            path,
            equals:
              path === cond.path
                ? cond.equals
                : textAfterPick(
                    useMetaStore.getState().paths[path],
                    cond.equals,
                    choices
                  )
          })
        }
      />
      <span>is pressed:</span>
      {isButtonPath(info) && choices.length > 0 ? (
        <select
          aria-label="Press"
          className={invalid || offered < 0 ? 'input-invalid' : ''}
          value={offered < 0 ? '' : String(offered)}
          onChange={(e) => {
            const choice = choices[Number(e.target.value)]
            if (choice !== undefined) {
              onChange({ ...cond, equals: String(choice.value) })
            }
          }}
        >
          {offered < 0 && (
            <option value="" disabled>
              {cond.equals === '' ? 'choose…' : cond.equals}
            </option>
          )}
          {choices.map((choice, i) => (
            <option key={i} value={String(i)}>
              {choice.label}
            </option>
          ))}
        </select>
      ) : (
        <>
          <input
            type="text"
            aria-label="Press"
            className={invalid ? 'input-invalid' : ''}
            value={cond.equals}
            list={choices.length > 0 ? listId : undefined}
            onChange={(e) => onChange({ ...cond, equals: e.target.value })}
          />
          {choices.length > 0 && (
            <datalist id={listId}>
              {choices.map((c, i) => (
                <option key={i} value={String(c.value)} />
              ))}
            </datalist>
          )}
        </>
      )}
    </>
  )
}
