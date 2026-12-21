# signalk-rules

Simple switching automation for [Signal K](https://signalk.org/):
**WHEN** conditions on Signal K paths **THEN** switch, pulse, set a
value or notify — composed in a friendly webapp, no Node-RED required.

Classic use cases, each a one-minute setup:

- **Solar water heater** — heater on only while the solar charger
  actually delivers current (with hysteresis + hold so clouds don't
  flap the contactor).
- **Anchor light** — on only when nothing is charging, no shore power
  is present, SOG is below 1 kn and it is dark.
- **Generator autostart** — pulse the start circuit for 30 s when SOC
  drops below 25 %, pulse stop at 84 %, with a cooldown so a restart
  loop can never machine-gun the starter.
- **Deck lights on anchor alarm** — on while the anchor alarm
  (`notifications.navigation.anchor`) is raised, and ten minutes
  after it clears.
- **One siren, two sounds** — on an anchor alarm, set a Zigbee siren's
  sound to `siren_emergency` and start it; on motion at night, set it
  to `tone_chirp` and start it.
- **Blinds on a Zigbee button** — button 1 switches the down relay off
  and pulses the up relay for 30 s, button 2 the other way round, a
  double press switches both off.

## How it behaves

- **Edge-triggered.** A rule sends a command only when its decision
  *changes*. Manual overrides (panel, plotter, another app) stick
  until the next transition. Rules that must stay enforced can opt
  into a per-rule *re-assert every N minutes*. A switch can instead be set
  to *stay on*: the rule switches it on and never off, so it stays on
  until someone switches it off. To keep it on only a while after the
  conditions clear, set a hold before switching off instead.
- **Restart-proof.** A rule keeps its decision across a server
  restart and across edits that leave its actions and dry-run setting
  alone, so neither counts as a transition and a manual override
  survives them. A rule that comes back *on* raises its notification
  again, since the server does not keep it.
- **Flap-proof.** Numeric conditions support a separate release
  threshold (hysteresis), and every rule can require its conditions to
  hold for N seconds before acting.
- **Honest about missing data.** A condition whose input is missing or
  stale evaluates to *unknown*: the rule holds its last decision,
  commands nothing, and the Dashboard shows exactly which input
  blocks. Paths from gear that isn't installed yet are a display
  state, not an error.
- **Cautious with pulses.** Pulse records hit disk *before* the output
  energizes; a crash mid-pulse is reverted on the next start, plugin
  disable reverts immediately, and pulses are capped at 60 s.
- **Dry-run.** Any rule can run the full state machine while only
  logging what it *would* do — safe testing against live data.

> **Safety note.** No software can revert an output across a hard
> power loss. For safety-critical momentary loads (engine starters,
> windlass), configure the switching hardware's own momentary/timer
> channel and let the rule merely trigger it.

Actions go through normal Signal K PUTs, so any switching backend that
registers action handlers works (e.g. `signalk-n2k-switching` for
NMEA 2000 relay banks). The editor offers every path that takes a PUT
as an output, and every on/off value (`true`/`false`, such as a
Zigbee motion sensor) under *switch or sensor is…*, read as *is true*
or *is false*. Picking one under *value compares…* turns that
condition into the same. *text value is…* compares a text, such as
`navigation.state` or a Zigbee button's last press; it suggests the
values the path's metadata lists (`meta.enum`), and any other can be
typed. Rules can additionally raise `notifications.*` with a chosen
state and message.

A rule can set a value too: *set value* PUTs one value when the
conditions become true, and nothing when they end. The editor offers
only what the path takes: the values its metadata lists
(`meta.enum`, as signalk-zigbee lists a siren's sounds; an
`{ id, name }` entry shows its name), on or off for a `true`/`false`
value, a number for a numeric one. A path that lists none cannot be
set this way. Actions run in their order, and the ones after a *set
value* wait until the value shows on the path, so a siren started next
plays the sound just set. They go anyway when the PUT fails or the
value has not shown after 10 s, but only while the conditions are known
to hold; they are dropped when the conditions end first. Move an action
up with **↑**.

A rule can react to a **button press** too: *WHEN [Blinds switch
action] [is pressed: 1_single] THEN …*. A press is a moment, not a
state: each report of the value is a press, also the same one twice in
a row, and a value already there when the rule starts is none. Such a
rule acts once per press and switches nothing back afterwards. A
*switch* switches on and a *set value* switches a relay off as well; a
*notification* is refused, since nothing could clear it again. A
*pulse* keeps its time; a press while it runs does nothing, but once
another button has switched its output back and the output reported
it, the next press starts it again. A pulse in such a rule has no
cooldown unless one is set. Other conditions can narrow a press down
with *all* (only at night); with *any*, every condition must be a press
(any of these buttons). Actions held back after a *set value* go only
while the conditions still hold; a press does not wait for an input
that went unknown. The editor offers only buttons, paths named `action` as
Zigbee2MQTT reports them, under *button is pressed…* and *switch or
sensor is…*: many other text paths are sent again every second or two,
and each report would be a press. Use a signalk-zigbee release with the
fix for
[signalk-zigbee#72](https://github.com/dirkwa/signalk-zigbee/issues/72):
earlier ones replay a button's last press after each restart.

A rule can also react to a notification another plugin raises: *WHEN
[Anchor alarm] [is raised at alarm or worse] THEN [Deck lights]
follows*. It is true while the notification's state is at least the
chosen one, and false once it is cleared or was never raised. Since a
notification is sent only when it changes, it never goes stale.

A message can quote a value the rule's conditions read: `{path}` is
replaced when the notification is raised, in the units the editor
shows (`Fridge at {environment.inside.refrigerator.temperature}`
becomes *Fridge at 12.2 °C*). A missing or stale value reads `?`, and
the clearing notification keeps the text it was raised with. Braces
around anything else, including a path no condition reads, stay as
written; the editor warns about the latter.

## Switching rules from a display

Every rule appears in Signal K as two paths, so a display, a
dashboard or the Data Browser can show and switch it like any other
switch:

- `automation.rules.<id>.enabled` is `true` while the rule runs and
  takes a PUT of `true` or `false` (or `1`/`0`), which pauses or
  resumes the rule exactly as the webapp does. It needs a user or
  device with *readwrite* permission.
- `automation.rules.<id>.active` is `true` while the rule is on and
  `false` while it is off or paused. It is empty while the rule has
  not decided yet (it holds a decision once made, even when an input
  goes missing) or while another of the boat's servers runs the rules.

Both carry the rule's name as `meta.displayName` and its description,
written under the rule's name in the editor, as `meta.description`.
The editor also shows the rule's path. They are event paths
(`meta.updateContract: "event"`): they change only when the rule
does, so they never go stale, and the plugin empties them when it
stops or a rule is deleted. The paths use the rule's id, so renaming
a rule keeps every display bound to it. A rule can also read another
rule's paths under *switch or sensor is…*, and they never count as
stale there.

## Several servers on one boat

With [Multihelm](https://github.com/dirkwa/signalk-multihelm) pairing
the boat's servers, Rules runs on each of them but only the master
switches; the others leave every output alone and their Dashboard says
so. Rules edited on any server reach all of them.

When another server becomes the master (by hand, or by taking over
while the master is gone), it measures every rule against the switches
as they are, sends nothing where a switch already agrees, and lets each
pulse wait out its cooldown, since the server before may just have
fired it. The server that hands over stops switching, reverts a pulse
in flight and clears the notifications it raised.

While Multihelm is enabled but has not said which server is the
master, or finds none, no server runs the rules. Disabling Multihelm
on a server makes that one run them alone again.

## Webapp

The **Rules** webapp (Webapps section of the server UI) provides:

- a sentence-style editor: *WHEN all of [Solar current] [is above]
  [2 A] THEN [Water heater] follows* — with live values and truth
  ticks beside every condition while you build it,
- a path picker that shows `meta.displayName` names where set and lets
  you name unnamed switches inline (names are written back as Signal K
  meta, so every app benefits),
- unit-aware inputs — you type knots, percent or °C; rules store raw
  SI units,
- a live Dashboard answering "why isn't my generator starting":
  per-condition values, staleness, hold/pulse/cooldown countdowns and
  the last actions of every rule,
- one-click starter templates (created paused + dry-run).

Editing rules needs a user with *readwrite* permission; viewing the
dashboard needs *readonly* (on servers with access-scoped plugin
routers).

## Install

Install **Rules** from the Signal K Appstore, or:

```bash
cd ~/.signalk
npm install signalk-rules
```

Engine knobs (evaluation interval, staleness TTL, verbose logging)
live in the plugin's server configuration; the rules themselves are
edited only in the webapp and hot-reload without a plugin restart.

## Development

```bash
npm install
npm run dev          # vite dev server, proxies /signalk + /plugins
                     # to $SIGNALK_DEV_URL (default 127.0.0.1:3000)
npm run build:all    # lint + plugin tsc + webapp typecheck+build + tests
```

Repo layout: `src/` is the plugin (rules engine), `webapp/` the React
UI, `src/shared/` the TypeBox schema + validation both sides share.
See [AGENTS.md](AGENTS.md) for architecture invariants.

## License

signalk-rules 2.0.0 and later is **source available, not open source**.
See [LICENSE.md](LICENSE.md).

**You may**, free of charge: run it on your own boat or fleet, private or
commercial; use it for internal company operations; modify it for your own use;
use it in non-commercial education and research; and provide professional
services to others who use it under these terms.

**You may not**: redistribute modified versions or derivative works, or publish
them to npm or anywhere else. Unmodified official releases may be mirrored,
cached and redistributed verbatim as long as the notices stay intact and the
license terms are included.

Versions 1.0.0 and earlier remain available under the Apache-2.0 license
(see [LICENSE-Apache-2.0-through-v1.x.txt](LICENSE-Apache-2.0-through-v1.x.txt)).
