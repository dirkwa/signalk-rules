# signalk-rules

A Signal K plugin + webapp: a simple rules engine for switching
automation ("WHEN conditions THEN switch/pulse/set value/notify"), configured in
a sentence-style web UI. Two halves in one npm package:

- **Plugin** (`src/`): the engine. Subscribes to self deltas via
  `app.streambundle.getSelfBus`, evaluates rules, issues switch
  commands via `app.putSelfPath` (whatever plugin registered the
  path's action handler executes them — `signalk-n2k-switching` on the
  reference boat), emits `notifications.*` via `app.handleMessage`.
  Compiled by `tsc` to `plugin/` (ESM, node16).
- **Webapp** (`webapp/`): Vite + React 19 + zustand 5. Builds to
  `public/`, served by SignalK at `/signalk-rules/`. Talks to the
  plugin's REST under `/plugins/signalk-rules/` with implicit cookie
  auth.

## Where to start reading

| File                              | Why                                            |
| --------------------------------- | ---------------------------------------------- |
| `src/shared/schemas.ts`           | **Single source of truth**: TypeBox 1.x rule model, shared by plugin AND webapp |
| `src/shared/validate.ts`          | Structural + semantic validation, same errors on both sides |
| `src/rule-runtime.ts`             | Per-rule decision state machine (holds, edges, reassert) |
| `src/conditions.ts`               | Tri-state condition evaluation incl. hysteresis latch |
| `src/actions.ts`                  | PutExecutor (throttle/retry/timeout) + PulseManager (crash-safe pulses) |
| `src/engine.ts`                   | Orchestration: subscriptions, ticker, effects  |
| `src/multihelm.ts`                | Which server runs the rules; the rules dataset |
| `src/rule-switches.ts`            | Each rule as `automation.rules.<id>.enabled` (PUT) / `.active` event paths |
| `webapp/src/stores/`              | zustand stores: rulesStore (draft/save), liveStore (WS + /state poll), metaStore (displayName) |
| `webapp/src/pages/RuleEditorPage.tsx` | The sentence editor                        |

## Architecture invariants

1. **The schema is shared source.** `src/shared/` is compiled by the
   plugin tsconfig (node16, imports use `./x.js`) AND bundled by Vite
   for the webapp. Files there import **only** `typebox` — no
   server-api, no node builtins, or the webapp build breaks.
2. **TypeBox 1.x** (`typebox` package), not `@sinclair/typebox` 0.x.
   Validation: `Check`/`Errors`/`Default`/`Clone` from
   `typebox/value`; errors are ajv-style with `instancePath`.
3. **Edge-triggered semantics.** Rules command only on decision
   *transitions*; manual overrides stick. `applySetSwitch` compares
   against the last observed actual value and skips the PUT when it
   already agrees (this is also the baseline of a rule that starts at
   `unknown`). Only the opt-in reassert timer intentionally overrides
   manual changes.
4. **Unknown holds.** Missing/stale input ⇒ condition `unknown` ⇒
   Kleene combine ⇒ rule holds its committed decision and acts on
   nothing. Never let stale data flap an output.
5. **Durations on monotonic time, timestamps on wall clock.**
   `RuleClock.monoMs` drives holds/cooldowns/pulses so NTP steps can't
   stretch a pulse; wall time is only for display and the time/sun
   conditions.
6. **Pulse safety ordering.** The pulse record is persisted
   synchronously BEFORE the ON-PUT (`PulseManager.start`), start-up
   reverts any record found on disk, `stop()` reverts before
   teardown, and the revert PUT retries forever. Do not reorder.
   An ON-PUT's answer is followed even after it timed out or the
   executor was disposed (`LateFn`): a pulse keeps its record until
   no attempt of its ON may still answer (`MayLand`, from
   `PutExecutor.request`), and an ON that went through late is
   switched off again. A record loaded with `onPending` (its ON's
   answer went to an earlier run) is switched off once more after
   the PUT timeout.
7. **All PUTs go through PutExecutor** — per-path serialization,
   ≥2 s spacing, latest-wins queueing, one retry, 25 s terminal-reply
   timeout. `putSelfPath`'s promise may resolve PENDING; the terminal
   reply arrives via the update callback.
8. **Raw SI units everywhere in the engine and stored rules.** The
   webapp converts (kn/%/°C) only at input widgets and display, and
   the engine only where it writes a value into a notification
   message's `{path}` placeholder. Both use `src/shared/units.ts`.
9. **One WebSocket** in the webapp (liveStore), subscribed to the
   union of draft-referenced paths; engine truth comes from polling
   `GET /state` (2 s). Reconnect with backoff is deliberate (nav
   station monitoring surface) — don't remove it.
10. **displayName is ecosystem meta.** Renames PUT
    `<path>.meta.displayName` to the SK server (persisted in
    baseDeltas.json server-side) — never keep names in local state
    only.
11. **Decisions survive restarts and reloads.** `runtime-state.json`
    keeps each rule's committed decision with the canonical JSON of
    its actions and dry-run flag (`actionsKey`), and its conditions'
    hysteresis latches for the same conditions (`conditionsKey`); a
    rule whose `actionsKey` changed, or with a PUT that failed or is
    unconfirmed, starts at `unknown` instead. A restored decision is
    no edge: no PUT and no pulse, and its reassert waits for known
    input that agrees. Notifications are raised again at start
    because the server drops them on restart.

12. **Only Multihelm's master switches.** `src/multihelm.ts` follows
    the `multihelm` PropertyValue: without an enabled Multihelm the
    engine runs alone, under it only while the role is `master`, and
    not at all while Multihelm has not said. A server that becomes the
    master starts with `takeOver`: no saved decisions, pulse cooldowns
    armed. One that stops being it calls `standDown()`, whose pulse
    reverts retry until they go through. `rules.json`
    is the `signalk-rules/rules` dataset, put in place byte for byte.

13. **Actions run in their order.** A `setValue` (rising edge only)
    holds back the actions after it (`TrackedRule.waiting`) until its
    value shows on the path, its PUT fails, or
    `DEFAULTS.setValueWaitSeconds` pass: a siren started next must play
    the sound just set. Even then they go only while the rule's
    conditions are known to hold, and conditions are evaluated before a
    release, so a value that ends the rule drops them. The hold counts
    as an unconfirmed PUT, so the decision is not saved while it lasts;
    a new edge drops it, and reassert waits for it. The webapp offers
    only values the path takes (`meta.enum`, names or `{id, name}`,
    on/off, a number), never free text.

14. **Rules are switches on the bus.** `RuleSwitches` publishes
    `automation.rules.<id>.enabled|active` (paths in
    `src/shared/switch-paths.ts`) as event paths: values only on a
    change (`.active` on the engine's `decisionChanged`, no timer),
    emptied on stop and on delete, since an event path keeps its last
    value. A PUT to `.enabled` edits the rules document like
    `PUT /rules` (validate → save → `rulesSaved`); every write of the
    document, from either, runs in `exclusive` in `index.ts` and reads
    the document inside its turn. Conditions on these paths never go
    stale. Handlers stay registered until the plugin stops, so a
    deleted rule's PUT answers 404.

15. **A press is a moment.** A `press` condition is true only while its
    rule acts on a report that arrived (`TrackedRule.press`, set in
    `onInput`, never by a seeded value). Once the actions it started
    are out, the held ones after a set-value included, the press is
    cleared and the rule falls back; that falling edge commands
    nothing, so a press rule switches nothing back and a pulse keeps
    its time. Held actions whose conditions are not known to hold when
    released are dropped, not kept for later. A pulse record that
    outlived its output (switched back by another rule, reported after
    its ON was answered) is released so the next press starts it again
    (`PulseManager.release`). The press stays set while its actions are
    being sent (`TrackedRule.dispatching`): an output may report inside
    its PUT, before a set value further down holds the press. Holds,
    reassert, negation and notifications do not apply, and a pulse in a
    press rule has no cooldown unless one is set.

## REST API (`src/api.ts`)

`GET /status` · `GET /rules` · `PUT /rules` (whole-doc replace,
validate → save → hot `engine.reload`; 409 when its
`X-Rules-Revision` is older than the document) · `GET /state` (live truth,
absolute timestamps for countdowns) · `POST /rules/:id/test`
(side-effect-free dry evaluation). Registered via `router.access()`
when the server supports it (readonly for GETs, readwrite for
mutations), plain admin-only router otherwise.

## Build / dev workflow

```bash
npm install
npm run dev          # vite at :5174, proxies to $SIGNALK_DEV_URL
npm run build:all    # lint + tsc + webapp typecheck + vite build + vitest
```

Gate: `npm run format && npm run build:all && npm run test`.

Testing: vitest from repo root (`vitest.config.ts` overrides the vite
webapp root). The engine is tested with an injected `EngineClock` +
vitest fake timers; `test/engine.test.ts`'s harness echoes PUTs back
as bus deltas because real switching confirms state on the bus.

## Repo conventions

- Strict TS both tsconfigs (`strict`, `noUncheckedIndexedAccess`,
  `verbatimModuleSyntax`). `tsconfig.json` needs `"types": ["node"]` —
  TypeScript 6 no longer auto-includes `node_modules/@types`.
- **Every change goes through a PR** — never commit directly to
  `master`. Branch names use hyphens, never slashes.
- **release-please owns the version.** Never bump `package.json` by
  hand. A push to `master` carrying a releasable commit updates a
  standing `chore(release): X.Y.Z` PR (CodeRabbit skips that title);
  merging it creates the tag and the GitHub Release, and
  `release-please.yml` then dispatches `publish.yml` on the tag, since
  a tag pushed with `GITHUB_TOKEN` starts no workflow and npm's
  trusted publishing is bound to that file. Merging the release PR is
  what publishes to npm, so it needs Dirk's explicit go.
- **The PR title decides the release**, as a conventional commit:
  its type sets whether a release is proposed and how big the bump
  is, and `label-by-title.yml` labels the PR from it for the release
  notes. The exact rules are the `gate` job in `release-please.yml`.
- **Pre-releases are tagged by hand** on a branch that is never
  merged, with `package.json` bumped to the pre-release version on
  that branch; `publish.yml` handles the rest.
- Never auto-commit, never auto-push. No release work unless asked.
- Comments explain WHY, not what. No AI attribution anywhere.
- PRs: succinct, only tests actually performed. No checkboxes.
