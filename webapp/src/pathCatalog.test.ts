import { describe, it, expect } from 'vitest'
import {
  choicesOf,
  freeEntryPath,
  hasChildren,
  matchesKind,
  numericPathChosen,
  isButtonPath,
  snapshotPaths,
  switchPathChosen,
  textAfterPick,
  textChoices,
  type KnownPath,
  type PickerKind
} from './pathCatalog'
import type {
  NumericConditionT,
  SwitchConditionT
} from '../../src/shared/schemas'

const ts = '2026-10-04T15:00:00.000Z'

// Shaped like GET /signalk/v1/api/vessels/self with signalk-barometer
// running: the pressure node has its own value AND children.
const snapshot = {
  uuid: 'urn:mrn:signalk:uuid:0000',
  name: 'Test',
  environment: {
    outside: {
      pressure: {
        value: 101300,
        timestamp: ts,
        $source: 'bme280.0',
        meta: { units: 'Pa' },
        values: {
          'bme280.0': { value: 101300, timestamp: ts },
          'n2k.can0.1': { value: 101290, timestamp: ts, pgn: 130314 }
        },
        threeHoursDelta: { value: -120, timestamp: ts, $source: 'baro' },
        trend: {
          tendency: { value: 'falling', timestamp: ts, $source: 'trend' },
          severity: { value: 2, timestamp: ts, $source: 'trend' }
        }
      }
    }
  },
  navigation: {
    state: { value: 'anchored', timestamp: ts, $source: 'x' }
  }
}

describe('snapshotPaths', () => {
  const paths = snapshotPaths(snapshot)

  it('keeps a valued node with its meta', () => {
    expect(paths.get('environment.outside.pressure')).toEqual({
      kind: 'number',
      value: 101300,
      meta: { units: 'Pa' }
    })
  })

  it('records children of a valued node (#20)', () => {
    expect(paths.get('environment.outside.pressure.threeHoursDelta')).toEqual({
      kind: 'number',
      value: -120
    })
    expect(paths.get('environment.outside.pressure.trend.severity')?.kind).toBe(
      'number'
    )
    expect(paths.get('environment.outside.pressure.trend.tendency')?.kind).toBe(
      'string'
    )
  })

  it('does not turn per-source copies or node keys into paths', () => {
    expect([...paths.keys()].sort()).toEqual([
      'environment.outside.pressure',
      'environment.outside.pressure.threeHoursDelta',
      'environment.outside.pressure.trend.severity',
      'environment.outside.pressure.trend.tendency',
      'navigation.state'
    ])
  })

  it('walks value-named segments of a branch without a value', () => {
    const tank = snapshotPaths({
      tanks: { value: { currentLevel: { value: 0.5, timestamp: ts } } }
    })
    expect([...tank.keys()]).toEqual(['tanks.value.currentLevel'])
  })

  it('tolerates a missing snapshot', () => {
    expect(snapshotPaths(null).size).toBe(0)
  })
})

describe('freeEntryPath', () => {
  const known: Record<string, KnownPath> = Object.fromEntries(
    (
      [
        ['environment.outside.pressure', 'number'],
        ['environment.outside.pressure.threeHoursDelta', 'number'],
        ['navigation.state', 'string'],
        ['environment.outside.pressure.trend.outage', 'unknown'],
        ['electrical.switches.bank.0.1.state', 'boolean']
      ] as const
    ).map(([path, lastValueKind]) => [path, { path, lastValueKind }])
  )
  const free = (q: string, kind: PickerKind = 'numeric'): string | null =>
    freeEntryPath(q, kind, known)

  it('offers a valid path not seen yet', () => {
    expect(free('  network.providers.starlink.outage.duration ')).toBe(
      'network.providers.starlink.outage.duration'
    )
  })

  it('offers a path known only from metadata', () => {
    expect(free('environment.outside.pressure.trend.outage')).toBe(
      'environment.outside.pressure.trend.outage'
    )
  })

  it('offers nothing for a partial search or a listed path', () => {
    expect(free('pressure')).toBeNull()
    expect(free('environment.')).toBeNull()
    expect(free('environment.outside.pressure')).toBeNull()
  })

  it('refuses a path whose value is of another kind', () => {
    expect(free('navigation.state')).toBeNull()
  })

  it('refuses a differently cased copy of a known path', () => {
    expect(free('Navigation.State', 'string')).toBeNull()
    expect(free('environment.outside.Pressure')).toBeNull()
  })

  it('offers a parent of known paths, which may get a value later', () => {
    expect(free('environment.outside')).toBe('environment.outside')
    expect(hasChildren('environment.outside', known)).toBe(true)
    expect(hasChildren('environment.outside.pressure.trend', known)).toBe(true)
    expect(hasChildren('network.providers', known)).toBe(false)
  })

  it('offers notifications only to the notification picker', () => {
    const anchor = 'notifications.navigation.anchor'
    expect(free(anchor, 'any')).toBeNull()
    expect(free(anchor, 'string')).toBeNull()
    expect(free(anchor, 'notification')).toBe(anchor)
    expect(free('navigation.anchor.state', 'notification')).toBeNull()
  })

  it('offers an output not seen yet anywhere in the tree', () => {
    const relay = 'zigbee.main.deckLight.state'
    expect(free(relay, 'output')).toBe(relay)
    expect(free(relay, 'switch')).toBeNull()
  })

  it('keeps switch and numeric pickers apart', () => {
    const sw = 'electrical.switches.bank.0.2.state'
    expect(free(sw, 'switch')).toBe(sw)
    expect(free(sw)).toBeNull()
    expect(free('electrical.batteries.house.voltage', 'switch')).toBeNull()
  })
})

describe('matchesKind', () => {
  it('lists a switch only in the switch picker', () => {
    const sw: KnownPath = {
      path: 'electrical.switches.bank.0.1.state',
      lastValueKind: 'number'
    }
    expect(matchesKind(sw, 'switch')).toBe(true)
    expect(matchesKind(sw, 'output')).toBe(true)
    expect(matchesKind(sw, 'numeric')).toBe(false)
  })

  it('lists a notification only in the notification picker', () => {
    const anchor: KnownPath = {
      path: 'notifications.navigation.anchor',
      lastValueKind: 'object'
    }
    expect(matchesKind(anchor, 'notification')).toBe(true)
    expect(matchesKind(anchor, 'any')).toBe(false)
    const state: KnownPath = {
      path: 'navigation.state',
      lastValueKind: 'string'
    }
    expect(matchesKind(state, 'notification')).toBe(false)
  })

  it('lists an on/off sensor as a switch input, not as an output', () => {
    const motion: KnownPath = {
      path: 'zigbee.main.saloonMotion.occupancy',
      lastValueKind: 'boolean'
    }
    expect(matchesKind(motion, 'switch')).toBe(true)
    expect(matchesKind(motion, 'output')).toBe(false)
  })

  it('also lists an on/off sensor where values are compared', () => {
    const motion: KnownPath = {
      path: 'zigbee.main.kujo.occupancy',
      lastValueKind: 'boolean'
    }
    expect(matchesKind(motion, 'numeric')).toBe(true)
    expect(matchesKind(motion, 'string')).toBe(false)
  })

  it('lists any path that takes a PUT as an output', () => {
    const light: KnownPath = {
      path: 'zigbee.main.deckLight.state',
      lastValueKind: 'boolean',
      supportsPut: true
    }
    expect(matchesKind(light, 'output')).toBe(true)
    expect(matchesKind(light, 'switch')).toBe(true)
    const dimmer: KnownPath = {
      path: 'zigbee.main.deckLight.brightness',
      lastValueKind: 'number',
      supportsPut: true
    }
    expect(matchesKind(dimmer, 'output')).toBe(true)
    expect(matchesKind(dimmer, 'switch')).toBe(false)
  })
})

// A Zigbee button as signalk-zigbee publishes it: text values, listed in
// meta.enum, and no value until it is first pressed.
const button: KnownPath = {
  path: 'zigbee.main.blindsSwitch.action',
  lastValueKind: 'unknown',
  choices: choicesOf(['1_single', '1_double', '2_single'])
}

describe('a path that lists text values', () => {
  it('is listed for a text condition before it has a value', () => {
    expect(matchesKind(button, 'string')).toBe(true)
    expect(matchesKind(button, 'numeric')).toBe(false)
    expect(matchesKind(button, 'output')).toBe(false)
  })

  it('is not listed for a text condition when its value is not text', () => {
    const numbered: KnownPath = { ...button, lastValueKind: 'number' }
    expect(matchesKind(numbered, 'string')).toBe(false)
  })

  it('suggests only its text values', () => {
    expect(textChoices(button)?.map((c) => c.value)).toEqual([
      '1_single',
      '1_double',
      '2_single'
    ])
    const mixed: KnownPath = {
      ...button,
      choices: choicesOf([
        { id: 1, name: 'one' },
        { id: 'auto', name: 'Automatic' },
        'off'
      ])
    }
    expect(textChoices(mixed)).toEqual([
      { value: 'auto', label: 'Automatic' },
      { value: 'off', label: 'off' }
    ])
    const numbered: KnownPath = {
      ...button,
      choices: choicesOf([{ id: 1, name: 'one' }])
    }
    expect(textChoices(numbered)).toBeUndefined()
    expect(textChoices(undefined)).toBeUndefined()
  })

  it('replaces only a text suggested for the path it had', () => {
    const states = choicesOf(['anchored', 'moored']) ?? []
    expect(textAfterPick(button, '1_double', states)).toBe('1_double')
    expect(textAfterPick(button, 'anchored', states)).toBe('1_single')
    // Typed by hand: the new path's list may lack what its device reports.
    expect(textAfterPick(button, 'inverting', states)).toBe('inverting')
    expect(textAfterPick(undefined, 'anchored', states)).toBe('anchored')
  })
})

describe('a button', () => {
  it('is offered where switches are, and becomes a press there', () => {
    expect(isButtonPath(button)).toBe(true)
    expect(matchesKind(button, 'switch')).toBe(true)
    expect(matchesKind(button, 'press')).toBe(true)
    const cond: SwitchConditionT = {
      type: 'switch',
      path: 'electrical.switches.bank.0.1.state',
      equals: 1,
      negate: true
    }
    expect(switchPathChosen(cond, button.path, button)).toEqual({
      type: 'press',
      path: button.path,
      equals: '1_single'
    })
  })

  it('is only a text path named action', () => {
    const mode: KnownPath = {
      path: 'zigbee.main.sonoffAlert.alarmSoundType',
      lastValueKind: 'string',
      choices: choicesOf(['siren_classic', 'tone_chirp'])
    }
    expect(isButtonPath(mode)).toBe(false)
    expect(matchesKind(mode, 'switch')).toBe(false)
    expect(matchesKind(mode, 'press')).toBe(false)
    expect(matchesKind(mode, 'string')).toBe(true)
    const numbered: KnownPath = { ...button, lastValueKind: 'number' }
    expect(isButtonPath(numbered)).toBe(false)
    const motion: KnownPath = {
      path: 'zigbee.main.kujo.occupancy',
      lastValueKind: 'boolean'
    }
    const cond: SwitchConditionT = {
      type: 'switch',
      path: 'electrical.switches.bank.0.1.state',
      equals: 1
    }
    expect(switchPathChosen(cond, motion.path, motion)).toEqual({
      ...cond,
      path: motion.path
    })
  })
})

describe('numericPathChosen', () => {
  const cond: NumericConditionT = {
    type: 'numeric',
    path: 'navigation.speedOverGround',
    operator: 'lt',
    threshold: 0.514,
    negate: true,
    staleSeconds: 30
  }

  it('turns an on/off sensor into an "is true" condition', () => {
    const occupancy = 'zigbee.main.kujo.occupancy'
    expect(
      numericPathChosen(cond, occupancy, {
        path: occupancy,
        lastValueKind: 'boolean'
      })
    ).toEqual({
      type: 'switch',
      path: occupancy,
      equals: 1,
      negate: true,
      staleSeconds: 30
    })
  })

  it('keeps the comparison for a number or an unseen path', () => {
    const depth = 'environment.depth.belowKeel'
    expect(
      numericPathChosen(cond, depth, { path: depth, lastValueKind: 'number' })
    ).toEqual({ ...cond, path: depth })
    expect(numericPathChosen(cond, depth, undefined)).toEqual({
      ...cond,
      path: depth
    })
  })
})

describe('choicesOf', () => {
  it('offers each name as itself', () => {
    expect(choicesOf(['siren_classic', 'tone_chirp'])).toEqual([
      { value: 'siren_classic', label: 'siren_classic' },
      { value: 'tone_chirp', label: 'tone_chirp' }
    ])
  })

  it('sets the id of an id/name entry and shows its name', () => {
    expect(
      choicesOf([
        { id: 'siren_emergency', name: 'Emergency' },
        { id: 3, name: 'Three' }
      ])
    ).toEqual([
      { value: 'siren_emergency', label: 'Emergency' },
      { value: 3, label: 'Three' }
    ])
  })

  it('offers nothing for an empty or unusable list', () => {
    expect(choicesOf(undefined)).toBeUndefined()
    expect(choicesOf([])).toBeUndefined()
    expect(choicesOf(['', { name: 'no id' }, null, 7])).toBeUndefined()
  })
})
