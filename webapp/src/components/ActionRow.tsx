import type {
  ActionT,
  NotificationActionT,
  SetValueActionT
} from '../../../src/shared/schemas'
import { PathButton } from './PathPicker'
import { NumberWithUnit } from './NumberWithUnit'
import { useMetaStore, type PathInfo } from '../stores/metaStore'

const STATES: NotificationActionT['state'][] = [
  'normal',
  'alert',
  'warn',
  'alarm',
  'emergency'
]

interface ActionRowProps {
  action: ActionT
  showAdvanced: boolean
  onChange(next: ActionT): void
  onRemove(): void
  canRemove: boolean
  /** Swaps the action with the one before it; actions run in order. */
  onMoveUp?(): void
  errorFields: Set<string>
  /** Paths the rule's conditions read: the values a message may quote. */
  valuePaths: readonly string[]
  /** The rule acts once per button press and switches nothing back. */
  onPress?: boolean
}

export function ActionRow({
  action,
  showAdvanced,
  onChange,
  onRemove,
  canRemove,
  onMoveUp,
  errorFields,
  valuePaths,
  onPress = false
}: ActionRowProps) {
  return (
    <div className="action-row">
      <div className="action-main">
        <select
          value={action.type}
          onChange={(e) => onChange(defaultAction(e.target.value))}
        >
          <option value="setSwitch">switch</option>
          <option value="pulse">pulse</option>
          {/* A press cannot clear a notification again. */}
          {(!onPress || action.type === 'notification') && (
            <option value="notification">notification</option>
          )}
          <option value="setValue">set value</option>
        </select>
        <ActionInputs
          action={action}
          showAdvanced={showAdvanced}
          onChange={onChange}
          errorFields={errorFields}
          onPress={onPress}
        />
        {action.type === 'notification' && valuePaths.length > 0 && (
          <MessageValues
            paths={valuePaths}
            onInsert={(path) =>
              onChange({ ...action, message: `${action.message} {${path}}` })
            }
          />
        )}
      </div>
      {onMoveUp !== undefined && (
        <button
          type="button"
          className="btn-icon"
          title="Move up: actions run in this order"
          aria-label="Move action up"
          onClick={onMoveUp}
        >
          ↑
        </button>
      )}
      {canRemove && (
        <button
          type="button"
          className="btn-icon"
          title="Remove action"
          onClick={onRemove}
        >
          ✕
        </button>
      )}
    </div>
  )
}

/** Inserts `{path}`, which the engine fills with the value when the
 *  notification is raised. */
function MessageValues({
  paths,
  onInsert
}: {
  paths: readonly string[]
  onInsert(path: string): void
}) {
  const known = useMetaStore((s) => s.paths)
  return (
    <span className="message-values">
      <span className="hint">insert value:</span>
      {paths.map((path) => (
        <button
          key={path}
          type="button"
          className="btn"
          title={`Adds {${path}} — replaced with its value when raised`}
          onClick={() => onInsert(path)}
        >
          {known[path]?.displayName ?? path}
        </button>
      ))}
    </span>
  )
}

function defaultAction(type: string): ActionT {
  switch (type) {
    case 'pulse':
      return {
        type: 'pulse',
        path: 'electrical.switches.bank.0.1.state',
        seconds: 30
      }
    case 'notification':
      return {
        type: 'notification',
        pathSuffix: 'rules.alert',
        state: 'alert',
        method: ['visual'],
        message: 'Rule triggered'
      }
    case 'setValue':
      // No value until a path offers one: the rule cannot be saved before.
      return {
        type: 'setValue',
        path: 'electrical.switches.bank.0.1.state',
        value: ''
      }
    default:
      return { type: 'setSwitch', path: 'electrical.switches.bank.0.1.state' }
  }
}

function ActionInputs({
  action,
  showAdvanced,
  onChange,
  errorFields,
  onPress
}: {
  action: ActionT
  showAdvanced: boolean
  onChange(next: ActionT): void
  errorFields: Set<string>
  onPress: boolean
}) {
  switch (action.type) {
    case 'setSwitch':
      return (
        <>
          <PathButton
            kind="output"
            path={action.path}
            invalid={errorFields.has('path')}
            onChange={(path) => onChange({ ...action, path })}
          />
          <span className="hint">
            {onPress
              ? 'switches on with each press; use set value to switch off'
              : action.keepOn === true
                ? 'switches on when true and stays on until switched off'
                : 'follows the conditions (on when true, off when false)'}
          </span>
          {!onPress && (
            <label className="check">
              <input
                type="checkbox"
                checked={action.keepOn === true}
                onChange={(e) =>
                  onChange({
                    ...action,
                    keepOn: e.target.checked ? true : undefined
                  })
                }
              />
              stay on
            </label>
          )}
          {showAdvanced && (
            <span className="mini-field">
              on=
              <input
                type="number"
                className="input-small"
                value={action.onValue ?? 1}
                onChange={(e) =>
                  onChange({ ...action, onValue: Number(e.target.value) })
                }
              />
              {action.keepOn !== true && (
                <>
                  off=
                  <input
                    type="number"
                    className="input-small"
                    value={action.offValue ?? 0}
                    onChange={(e) =>
                      onChange({ ...action, offValue: Number(e.target.value) })
                    }
                  />
                </>
              )}
            </span>
          )}
        </>
      )
    case 'pulse':
      return (
        <>
          <PathButton
            kind="output"
            path={action.path}
            invalid={errorFields.has('path')}
            onChange={(path) => onChange({ ...action, path })}
          />
          <span>on for</span>
          <input
            type="number"
            min={1}
            max={60}
            className={`input-small ${errorFields.has('seconds') ? 'input-invalid' : ''}`}
            value={action.seconds}
            onChange={(e) =>
              onChange({ ...action, seconds: Number(e.target.value) })
            }
          />
          <span>s, {onPress ? 'once per press' : 'once per rising edge'}</span>
        </>
      )
    case 'setValue':
      return (
        <>
          <PathButton
            kind="output"
            path={action.path}
            invalid={errorFields.has('path')}
            onChange={(path) =>
              onChange({
                ...action,
                path,
                value: firstChoice(useMetaStore.getState().paths[path])
              })
            }
          />
          <span>to</span>
          <ValueChoice
            action={action}
            invalid={errorFields.has('value')}
            onChange={onChange}
          />
          <span className="hint">
            when true; the actions after it wait until the value shows
          </span>
        </>
      )
    case 'notification':
      return (
        <>
          <span>notifications.</span>
          <input
            type="text"
            className={errorFields.has('pathSuffix') ? 'input-invalid' : ''}
            value={action.pathSuffix}
            onChange={(e) =>
              onChange({ ...action, pathSuffix: e.target.value })
            }
          />
          <select
            value={action.state}
            onChange={(e) =>
              onChange({
                ...action,
                state: e.target.value as NotificationActionT['state']
              })
            }
          >
            {STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <input
            type="text"
            className={`input-wide ${errorFields.has('message') ? 'input-invalid' : ''}`}
            placeholder="Message"
            value={action.message}
            onChange={(e) => onChange({ ...action, message: e.target.value })}
          />
          {showAdvanced && (
            <>
              <label className="check">
                <input
                  type="checkbox"
                  checked={action.method.includes('sound')}
                  onChange={(e) =>
                    onChange({
                      ...action,
                      method: e.target.checked
                        ? ['visual', 'sound']
                        : ['visual']
                    })
                  }
                />
                sound
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={action.clearOnFalse ?? true}
                  onChange={(e) =>
                    onChange({
                      ...action,
                      clearOnFalse: e.target.checked ? undefined : false
                    })
                  }
                />
                clear when conditions end
              </label>
            </>
          )}
        </>
      )
  }
}

/** What a set-value starts with once its path is picked: the first value
 *  the path offers, or nothing to choose from yet. */
function firstChoice(info: PathInfo | undefined): SetValueActionT['value'] {
  if (info?.choices !== undefined) return info.choices[0]?.value ?? ''
  if (info?.lastValueKind === 'boolean') return true
  if (info?.lastValueKind === 'number') {
    return typeof info.snapshotValue === 'number' ? info.snapshotValue : 0
  }
  return ''
}

/** Only what the path takes: the names its metadata lists, on/off for a
 *  true/false value, a number for a numeric one. Never free text. */
function ValueChoice({
  action,
  invalid,
  onChange
}: {
  action: SetValueActionT
  invalid: boolean
  onChange(next: ActionT): void
}) {
  const info = useMetaStore((s) => s.paths[action.path])
  const loaded = useMetaStore((s) => s.loaded)
  const { value } = action

  if (info?.choices !== undefined) {
    const { choices } = info
    const offered = choices.findIndex((c) => c.value === value)
    return (
      <select
        aria-label="Value to set"
        className={invalid || offered < 0 ? 'input-invalid' : ''}
        value={offered < 0 ? '' : String(offered)}
        onChange={(e) => {
          const choice = choices[Number(e.target.value)]
          if (choice !== undefined) onChange({ ...action, value: choice.value })
        }}
      >
        {offered < 0 && (
          <option value="" disabled>
            {value === '' ? 'choose…' : `${String(value)} (not offered)`}
          </option>
        )}
        {choices.map((choice, i) => (
          <option key={i} value={String(i)}>
            {choice.label}
          </option>
        ))}
      </select>
    )
  }
  if (info?.lastValueKind === 'boolean') {
    return (
      <select
        aria-label="Value to set"
        className={invalid ? 'input-invalid' : ''}
        value={value === true ? 'true' : value === false ? 'false' : ''}
        onChange={(e) =>
          onChange({ ...action, value: e.target.value === 'true' })
        }
      >
        {typeof value !== 'boolean' && (
          <option value="" disabled>
            choose…
          </option>
        )}
        <option value="true">on (true)</option>
        <option value="false">off (false)</option>
      </select>
    )
  }
  if (info?.lastValueKind === 'number') {
    return (
      <NumberWithUnit
        path={action.path}
        value={typeof value === 'number' ? value : 0}
        invalid={invalid || typeof value !== 'number'}
        onChange={(raw) => onChange({ ...action, value: raw })}
      />
    )
  }
  return (
    <span className={`hint ${invalid ? 'input-invalid' : ''}`}>
      {loaded
        ? 'this path lists no values to choose from'
        : 'loading the values…'}
    </span>
  )
}
