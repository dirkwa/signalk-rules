import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ServerAPI } from '@signalk/server-api'
import plugin from '../src/index.js'
import type { RulesDocT } from '../src/shared/schemas.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const GEN_RULE_ID = 'cccccccc-1111-2222-3333-444444444444'
const RULES: RulesDocT = {
  version: 1,
  rules: [
    {
      id: GEN_RULE_ID,
      name: 'Gen start',
      enabled: true,
      dryRun: false,
      combinator: 'all',
      conditions: [
        {
          type: 'numeric',
          path: 'electrical.batteries.60.capacity.stateOfCharge',
          operator: 'lt',
          threshold: 0.25
        }
      ],
      actions: [
        {
          type: 'pulse',
          path: 'electrical.switches.bank.50.1.state',
          seconds: 5
        }
      ],
      options: { cooldownSeconds: 1800 }
    }
  ]
}

function fakeServer(opts: { multihelmEnabled: boolean; dataDir?: string }) {
  const dir =
    opts.dataDir ?? mkdtempSync(path.join(tmpdir(), 'sk-rules-plugin-'))
  dirs.push(dir)
  writeFileSync(path.join(dir, 'rules.json'), JSON.stringify(RULES))
  const history: ({ value: unknown } | undefined)[] = [undefined]
  const listeners: ((v: typeof history) => void)[] = []
  const errors: string[] = []
  const bus = new Map<string, (v: { value: unknown }) => void>()
  const puts: { path: string; value: unknown }[] = []
  const failReverts = { on: false }
  let roleCb: ((role: string) => void) | null = null
  const app = {
    getDataDirPath: () => dir,
    streambundle: {
      getSelfBus: (p: string) => ({
        onValue: (cb: (v: { value: unknown }) => void) => {
          bus.set(p, cb)
          return () => bus.delete(p)
        }
      })
    },
    getSelfPath: () => undefined,
    putSelfPath: (p: string, value: unknown) => {
      puts.push({ path: p, value })
      return value === 0 && failReverts.on
        ? Promise.reject(new Error('bus busy'))
        : Promise.resolve({ state: 'COMPLETED', statusCode: 200 })
    },
    handleMessage: () => undefined,
    registerPutHandler: () => undefined,
    setPluginStatus: () => undefined,
    setPluginError: (msg: string) => errors.push(msg),
    debug: () => undefined,
    error: () => undefined,
    onPropertyValues: (_name: string, cb: (v: typeof history) => void) => {
      listeners.push(cb)
      cb(history)
      return () => undefined
    },
    getPluginsList: () =>
      Promise.resolve([
        { id: 'signalk-multihelm', enabled: opts.multihelmEnabled }
      ])
  }
  return {
    dir,
    app: app as unknown as ServerAPI,
    errors,
    multihelmStarts(role: string) {
      history.push({
        value: {
          apiVersion: 1,
          registerDataset: () => ({
            changed: () => undefined,
            unregister: () => undefined
          }),
          role: () => role,
          onRoleChanged: (cb: (r: string) => void) => {
            roleCb = cb
            return () => undefined
          }
        }
      })
      for (const cb of listeners) cb(history)
    },
    role: (r: string) => roleCb?.(r),
    multihelmStops() {
      history.push({ value: { apiVersion: 1 } })
      for (const cb of listeners) cb(history)
    },
    push: (p: string, value: unknown) => bus.get(p)?.({ value }),
    puts,
    failReverts,
    lastPulseAt: (): Record<string, number> =>
      (
        JSON.parse(
          readFileSync(path.join(dir, 'runtime-state.json'), 'utf-8')
        ) as {
          lastPulseAt: Record<string, number>
        }
      ).lastPulseAt
  }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('the plugin and Multihelm', () => {
  it('takes over with cooldowns armed when a server running alone becomes the master', async () => {
    const s = fakeServer({ multihelmEnabled: false })
    const p = plugin(s.app)
    p.start({}, () => undefined)
    await settle()
    expect(s.lastPulseAt()[GEN_RULE_ID]).toBeUndefined()

    s.multihelmStarts('master')
    expect(s.lastPulseAt()[GEN_RULE_ID]).toBeTypeOf('number')
    void p.stop()
  })

  it('reports a start that fails and runs no half-started engine', async () => {
    const s = fakeServer({ multihelmEnabled: false })
    const broken = {
      ...s.app,
      streambundle: {
        getSelfBus: () => {
          throw new Error('bus gone')
        }
      }
    } as unknown as ServerAPI
    const p = plugin(broken)
    p.start({}, () => undefined)
    await settle()
    expect(s.errors.some((e) => e.includes('bus gone'))).toBe(true)
    void p.stop()
  })

  it('stands down as a member and starts again as the master', async () => {
    vi.useFakeTimers()
    try {
      const s = fakeServer({ multihelmEnabled: true })
      s.multihelmStarts('member')
      const p = plugin(s.app)
      p.start({}, () => undefined)
      await vi.advanceTimersByTimeAsync(0)
      s.role('master')
      expect(s.lastPulseAt()[GEN_RULE_ID]).toBeTypeOf('number')
      s.role('member')
      void p.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a pulse a server stood down from', () => {
  it('stops retrying its revert when the plugin stops, also after Multihelm went away', async () => {
    vi.useFakeTimers()
    try {
      const s = fakeServer({ multihelmEnabled: true })
      s.multihelmStarts('master')
      const p = plugin(s.app)
      p.start({}, () => undefined)
      await vi.advanceTimersByTimeAsync(0)
      // The takeover armed the cooldown; let it pass.
      await vi.advanceTimersByTimeAsync(1800_000)
      s.push('electrical.batteries.60.capacity.stateOfCharge', 0.2)
      await vi.advanceTimersByTimeAsync(0)
      expect(s.puts.at(-1)?.value).toBe(1)

      s.failReverts.on = true
      s.role('member')
      s.multihelmStops()
      await vi.advanceTimersByTimeAsync(0)
      void p.stop()
      const tried = s.puts.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(s.puts.length).toBe(tried)
    } finally {
      vi.useRealTimers()
    }
  })
})

interface FakeRes {
  statusCode: number
  headers: Record<string, string>
  body: unknown
  status(code: number): FakeRes
  set(name: string, value: string): FakeRes
  json(body: unknown): FakeRes
}

function fakeRouter() {
  const routes = new Map<string, (req: unknown, res: FakeRes) => void>()
  const add =
    (method: string) =>
    (p: string, h: (req: unknown, res: FakeRes) => void): void => {
      routes.set(`${method} ${p}`, h)
    }
  const router = { get: add('GET'), put: add('PUT'), post: add('POST') }
  const call = async (
    method: string,
    p: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<FakeRes> => {
    let answered = (): void => undefined
    const done = new Promise<void>((resolve) => {
      answered = resolve
    })
    const res: FakeRes = {
      statusCode: 200,
      headers: {},
      body: undefined,
      status(code) {
        this.statusCode = code
        return this
      },
      set(name, value) {
        this.headers[name] = value
        return this
      },
      json(b) {
        this.body = b
        answered()
        return this
      }
    }
    const req = { body, get: (name: string) => headers[name] }
    const handler = routes.get(`${method} ${p}`)
    if (!handler) throw new Error(`no route ${method} ${p}`)
    handler(req, res)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      done,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`no answer to ${method} ${p}`))
        }, 2000)
      })
    ]).finally(() => clearTimeout(timer))
    return res
  }
  return { router, call }
}

describe('saving rules', () => {
  it('refuses a save built from an older read', async () => {
    const s = fakeServer({ multihelmEnabled: false })
    const p = plugin(s.app)
    const { router, call } = fakeRouter()
    p.registerWithRouter?.(router as never)
    p.start({}, () => undefined)
    await settle()

    const read = await call('GET', '/rules')
    const rev = read.headers['X-Rules-Revision']
    expect(rev).toBeTypeOf('string')
    const doc = read.body as RulesDocT

    const first = await call('PUT', '/rules', doc, {
      'X-Rules-Revision': rev ?? ''
    })
    expect(first.statusCode).toBe(200)
    expect(first.headers['X-Rules-Revision']).toBeTypeOf('string')
    expect(first.headers['X-Rules-Revision']).not.toBe(rev)

    const stale = await call('PUT', '/rules', doc, {
      'X-Rules-Revision': rev ?? ''
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.body).toMatchObject({ ok: false, stale: true })

    const unchecked = await call('PUT', '/rules', doc)
    expect(unchecked.statusCode).toBe(200)
    void p.stop()
  })
})
