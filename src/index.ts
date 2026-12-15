import type { Delta, Path, Plugin, ServerAPI } from '@signalk/server-api'
import type { IRouter } from 'express'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { Engine } from './engine.js'
import { RulesStore } from './store.js'
import { registerApiRoutes, StaleRulesError } from './api.js'
import { RuleSwitches } from './rule-switches.js'
import { isRuleSwitchPath } from './shared/switch-paths.js'
import {
  followMultihelm,
  rulesDataset,
  type Mode,
  type MultihelmFollower,
  type MultihelmHost
} from './multihelm.js'
import { EMPTY_RULES_DOC, type RulesDocT } from './shared/schemas.js'

const runsRules = (mode: Mode): boolean =>
  mode === 'standalone' || mode === 'master'

const PLUGIN_ID = 'signalk-rules'

const version = ((): string => {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(
      readFileSync(join(here, '..', 'package.json'), 'utf-8')
    ) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

interface PluginConfig {
  tickSeconds?: number
  defaultStaleSeconds?: number
  verboseLog?: boolean
}

/**
 * signalk-rules — a simple rules engine for switching automation.
 *
 * The engine lives entirely server-side: it subscribes to the self
 * vessel's deltas, evaluates user-authored rules (conditions ->
 * switch/pulse/notification actions), and issues PUTs that whatever
 * switching plugin registered the path's action handler executes.
 * The webapp (served from public/) edits rules via the REST routes in
 * api.ts and never talks to the bus directly.
 */
const plugin = (app: ServerAPI): Plugin => {
  let engine: Engine | null = null
  /** The last engine to stand down, while its pulse reverts may still retry. */
  let steppedDown: Engine | null = null
  let store: RulesStore | null = null
  let doc: RulesDocT = EMPTY_RULES_DOC
  let mode: Mode = 'waiting'
  let follower: MultihelmFollower | null = null
  let startedAt = 0
  let switches: RuleSwitches | null = null

  let switchSyncQueued = false
  const scheduleSwitchSync = (): void => {
    if (switchSyncQueued) return
    switchSyncQueued = true
    setImmediate(() => {
      switchSyncQueued = false
      switches?.sync()
    })
  }

  // Which start of the plugin a write was queued by: a write still
  // queued when the plugin restarts must not land on the new run.
  let generation = 0
  // Changes with every document the plugin adopts; the webapp sends it
  // back with a save so one built from an older read is refused.
  let revisionCount = 0
  const revision = (): string => `${startedAt}-${revisionCount}`

  const rulesSaved = (next: RulesDocT): void => {
    revisionCount++
    doc = next
    engine?.reload(next)
    follower?.changed()
    switches?.sync()
  }

  // The webapp and the rule switches both write the whole document:
  // one write at a time, each reading the document inside its turn, or
  // one would save a copy missing the other's change, and both would
  // race on the same temp file.
  let rulesWrites: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = rulesWrites.then(fn)
    rulesWrites = run.catch(() => undefined)
    return run
  }
  const saveRules = (
    next: RulesDocT,
    expectedRevision?: string
  ): Promise<void> => {
    const queuedBy = generation
    return exclusive(async () => {
      if (store === null || queuedBy !== generation) {
        throw new Error('plugin not started')
      }
      if (expectedRevision !== undefined && expectedRevision !== revision()) {
        throw new StaleRulesError()
      }
      await store.saveRules(next)
      // The plugin restarted while the file was written; the new run
      // reads the file again once this write is done.
      if (queuedBy !== generation) throw new Error('plugin restarted')
      rulesSaved(next)
    })
  }

  return {
    id: PLUGIN_ID,
    name: 'Rules',
    description:
      'Simple switching-automation rules: WHEN conditions on Signal K paths THEN switch, pulse or notify',

    schema: () => ({
      type: 'object',
      properties: {
        tickSeconds: {
          type: 'number',
          title: 'Evaluation interval (seconds)',
          description:
            'How often rules re-evaluate between deltas (timers, staleness, time windows)',
          default: 1,
          minimum: 0.5
        },
        defaultStaleSeconds: {
          type: 'number',
          title: 'Input staleness TTL (seconds)',
          description:
            'A condition input older than this counts as missing; 0 disables. Rules can override per condition.',
          default: 300,
          minimum: 0
        },
        verboseLog: {
          type: 'boolean',
          title: 'Verbose decision logging',
          description: 'Log every rule edge to the plugin debug log',
          default: false
        }
      }
    }),

    start: (config: object) => {
      const cfg = config as PluginConfig
      const engineConfig = {
        tickSeconds: cfg.tickSeconds ?? 1,
        defaultStaleSeconds: cfg.defaultStaleSeconds ?? 300,
        verbose: cfg.verboseLog ?? false
      }
      generation++
      const runGeneration = generation
      const rulesStore = new RulesStore(app.getDataDirPath())
      store = rulesStore
      const loaded = rulesStore.loadRules()
      if (loaded.error !== undefined) app.setPluginError(loaded.error)
      doc = loaded.doc
      startedAt = Date.now()
      // A write from the previous run may still be renaming its file
      // over the one just read: read it once more after any such write.
      void exclusive(() => {
        if (runGeneration !== generation) return Promise.resolve()
        const again = rulesStore.loadRules()
        if (
          again.error === undefined &&
          JSON.stringify(again.doc) !== JSON.stringify(doc)
        ) {
          rulesSaved(again.doc)
        }
        return Promise.resolve()
      })

      const runEngine = (takeOver: boolean): void => {
        // The new engine reverts any pulse still on disk itself.
        steppedDown?.abandonReverts()
        steppedDown = null
        const started = new Engine(engineConfig, {
          subscribe: (path, cb) =>
            app.streambundle
              .getSelfBus(path as Path)
              .onValue((normalized) => cb(normalized.value)),
          getCurrent: (path) => {
            if (!isRuleSwitchPath(path)) return app.getSelfPath(path)
            const value = switches?.current(path)
            return value === undefined ? undefined : { value }
          },
          put: (path, value, cb) => app.putSelfPath(path, value, cb),
          sendDelta: (delta) => app.handleMessage(PLUGIN_ID, delta as Delta),
          getUnits: (path) => {
            // The boat's own meta first, as the webapp reads it; the
            // spec's lookup wants a context-qualified path.
            const node: unknown = app.getSelfPath(path)
            const own =
              node !== null && typeof node === 'object' && 'meta' in node
                ? (node.meta as { units?: unknown } | undefined)?.units
                : undefined
            // Optional so an older server without getMetadata cannot fail a raise.
            const spec = (
              app.getMetadata as typeof app.getMetadata | undefined
            )?.(`vessels.self.${path}`)
            const units = own ?? spec?.units
            return typeof units === 'string' ? units : undefined
          },
          setStatus: (msg) => app.setPluginStatus(msg),
          setError: (msg) => app.setPluginError(msg),
          debug: (msg) => app.debug(msg),
          store: rulesStore,
          // Deferred: a rule may read another rule's path, and sending it
          // from inside the evaluation would re-enter the engine.
          decisionChanged: () => scheduleSwitchSync()
        })
        try {
          started.start(doc, { takeOver })
          engine = started
        } catch (err) {
          started.stop()
          app.setPluginError(
            `cannot start the rules: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }

      const standDown = (): void => {
        // Without a running engine, the one that stood down last keeps its reverts.
        if (engine === null) return
        engine.standDown()
        steppedDown?.abandonReverts()
        steppedDown = engine
        engine = null
      }

      const setMode = (next: Mode): void => {
        // A server running alone that Multihelm now makes the master
        // takes over like any other: another may have run the rules.
        const takesOver = mode === 'standalone' && next === 'master'
        mode = next
        if (!runsRules(next) || takesOver) standDown()
        if (runsRules(next) && engine === null) runEngine(next === 'master')
        switches?.sync()
        if (next === 'member') {
          app.setPluginStatus("Another of the boat's servers runs the rules")
        } else if (next === 'waiting') {
          app.setPluginStatus(
            'Waiting for Multihelm to say which server runs the rules'
          )
        }
      }

      const ruleSwitches = new RuleSwitches({
        sendDelta: (delta) => app.handleMessage(PLUGIN_ID, delta as Delta),
        registerPut: (path, handler) =>
          app.registerPutHandler(
            'vessels.self',
            path,
            (_context, _path, value, callback) =>
              handler(value, callback) ?? { state: 'PENDING' },
            PLUGIN_ID
          ),
        getDoc: () => doc,
        exclusive,
        save: async (next) => {
          if (runGeneration !== generation) throw new Error('plugin stopped')
          try {
            await rulesStore.saveRules(next)
          } catch (err) {
            app.setPluginError(
              `cannot save rules: ${err instanceof Error ? err.message : String(err)}`
            )
            throw err
          }
          if (runGeneration !== generation) throw new Error('plugin stopped')
          rulesSaved(next)
        },
        decisions: () => engine?.decisionsById() ?? null
      })
      switches = ruleSwitches

      mode = 'waiting'
      ruleSwitches.sync()
      follower = followMultihelm(
        app as MultihelmHost,
        rulesDataset({
          rulesFile: () => rulesStore.rulesFile(),
          // A peer's rules that arrive for a stopped run are not written:
          // the next run gets them from Multihelm again.
          exclusive: (fn) =>
            exclusive(() =>
              runGeneration === generation
                ? fn()
                : Promise.reject(new Error('plugin stopped'))
            ),
          rulesReplaced: (next) => {
            if (runGeneration !== generation) return
            revisionCount++
            doc = next
            engine?.reload(next)
            switches?.sync()
            app.debug('rules taken over from another server')
          }
        }),
        setMode,
        { debug: (msg) => app.debug(msg), error: (msg) => app.error(msg) }
      )
    },

    stop: () => {
      generation++
      switches?.clear()
      switches = null
      follower?.stop()
      follower = null
      steppedDown?.abandonReverts()
      steppedDown = null
      engine?.stop()
      engine = null
      store = null
      mode = 'waiting'
    },

    registerWithRouter: (router: IRouter) => {
      registerApiRoutes(router, {
        pluginId: PLUGIN_ID,
        version,
        getEngine: () => engine,
        getStore: () => store,
        getDoc: () => doc,
        standbyState: () => ({
          rules: [],
          tickSeconds: 0,
          defaultStaleSeconds: 0,
          inputCount: 0,
          staleInputCount: 0,
          now: Date.now(),
          startedAt,
          standby: mode === 'member' ? 'member' : 'waiting'
        }),
        saveRules,
        revision,
        onError: (msg) => app.setPluginError(msg)
      })
    }
  }
}

export default plugin
