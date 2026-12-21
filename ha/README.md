# Home Assistant side

Files that live on the Green itself, kept here so they are reviewable and
survive a rebuild. Nothing in this directory is deployed automatically — each
piece is copied into `/config` or pasted into `configuration.yaml` by hand,
through the File editor add-on.

| File | Where it goes | What it is |
| --- | --- | --- |
| `c4_scan.py` | `/config/c4_scan.py` | Finds a device's current IP by MAC (UDP sweep + `/proc/net/arp`), with no add-ons, no root and no nmap. |
| `c4_repoint.py` | `/config/c4_repoint.py` | Rewrites the Control4 config entry's host in place, atomically, keeping credentials and every Stage 5 rename. Finds the address itself with `--mac`, or takes one on the command line. |
| `c4_recovery.yaml` | block in `configuration.yaml` | The watch sensors, the self-baselining IP-drift alerts, and the self-heal automations — for the Control4 Core 3 and, since 2026-09-03, the CoolMaster bridge. Since 2026-12-02 the automations repoint through `c4_repoint.run` (below); the `shell_command`s in the block are the legacy file rewrite, kept for `tools/c4_recover.py --legacy-restart`. |
| `custom_components/c4_repoint/` | `/config/custom_components/c4_repoint/` | The in-memory repoint service, `c4_repoint.run`. The self-heal and the tool both go through it since 2026-12-02. |
| `homekit_covers.yaml` | block in `configuration.yaml` | Deprecated 2026-07-26; see the file's own header. |
| `artframes_keypad.yaml` | block in `configuration.yaml` + one line in `secrets.yaml` | Since 2026-09-16: Night and Morning pressed on the wall keypad, or by Alexa, Siri / Apple Home or the HA dashboard, reach the app's picture-Frame follower. A `knx: event:` on the scene group address(es), a `rest_command` to the app, and one automation on both the KNX bus event and the service call. |

## Installing the Frames relay

Ten minutes, no restart. The app's Frame follower only sees presses made
in the app; the owner presses the wall, and the house also says it to
Alexa and Siri. This makes HA relay all of those.

1. **Capture the addresses.** HA → Settings → Devices & services → KNX →
   open the KNX panel → *Group monitor*. Press **Night** on the wall
   keypad: the new row's *Destination* is the group address, *Source* the
   keypad, *Payload* what it wrote. Press **Morning**; read the same. The
   header of `artframes_keypad.yaml` shows the two shapes this takes (two
   1-bit addresses, or one scene address with a scene number per button)
   and how to write each into the file.
2. **Mint the key.** `openssl rand -hex 32`. Put it on Railway as
   `HA_HOOK_KEY` (docs/DEPLOY_RAILWAY.md) and in `/config/secrets.yaml` as
   `smarthome_hook_key: "<the same string>"`. It is not `APP_KEY` and must
   not be: this key buys one Frame sweep and nothing else.
3. **Paste the block** from `artframes_keypad.yaml` at the end of
   `configuration.yaml` with the addresses, values and the app's host filled
   in. If the file already has a `knx:` or `rest_command:` key, merge the
   items into it rather than adding a second key. The Alexa / Siri /
   dashboard road needs nothing captured; optionally put the smarthome-app
   HA user's id (Settings → People → Users) in `app_user_id` so HA does not
   relay the app's own presses back — left blank, the app answers those
   "duplicate", which is harmless and shows as one Activity line.
4. **Developer tools → YAML → Check configuration**, then reload **KNX**,
   **REST commands** and **Automations** from the same page — all three:
   the new `rest_command` is not loaded by the other two reloads, and an
   automation calling an unknown service fails silently in its trace. (A
   restart does all three at once, if one is due anyway.)
5. **Test from the wall.** Press Night. Within a few seconds the Frames go
   dark, and the app's Activity shows `system:artframes` /
   `frames_turn_off` with user `ha:1.1.x` (the keypad). Press Morning; the
   Frames come back as art. Then "Alexa, turn on night mode": the same,
   with user `ha:voice-or-ui`. If the app shows nothing, HA → Settings →
   Automations → the relay → *Traces* says whether the press arrived and
   what the app answered (`202 accepted`, `duplicate`, `401`, `503 HA_HOOK_KEY
   is not set`).

**The buttons by the front door** (2026-09-17) ride the same relay. Each
is one or two rows in the yaml's `buttons:` table — a toggle is two rows,
one per value it writes — with a `floor` (6: the Dining sets and the
Lounge TV follow "Lights 6"; 5: the Den TV follows "Lights 5"; none: Exit
takes all five) and `spare: false`, because a press on the way out should
not leave a set lit on the strength of a sensor that sticks. Capture them
the same way, add each different address under `knx: event:`, reload KNX
and Automations. The `light.knx_switch_all_house_exit` switch is in the
`switches:` table too, so an Exit by voice or from the app does the same.
**"Exit floor" on floor 5** (owner, 2026-09-18) is one more row of the same
shape — not a toggle, one value, floor 5, no sparing — so it takes the Den
TV with the floor's lights, as the whole-house Exit already does. Live test
that day: the button switched the Den lights off and left the TV on, so
it was not yet in the relay; its address goes in that row.

**Gym TV off with the lights** (`gym_tv_off.yaml`, a copy of an automation
kept in Home Assistant's own automations file). The app's gym follower acts
on a 30 s tick; this switches the TV off at once when the gym lights go
from on to off, if the TV reads on.

**Gym TV on with the lights** (`gym_tv_on.yaml`, likewise a copy). The set
ignores the network wake, so when the gym lights go from off to on Home
Assistant asks the set its power state (`frame_art.py --power`) and sends
one short KEY_POWER only if it says `standby`, then opens the Apple TV app
once the TV reads on. The app's pause switch pauses neither gym automation.

**Waking the Frames** (`frames_wake.yaml`, a copy of five automations kept
in Home Assistant's own automations file). Each floor-6 Frame's turn_on
sends Wake-on-LAN packets. The Lounge TV and Dining Right, both on Wi-Fi
only, ignore them in standby (2026-12-21), so ten seconds later an
automation per set asks that set its power state (`frame_art.py --power`) and sends one short KEY_POWER only if
it says `standby`. Dining Left and Middle have the same automation as a
net; they wake by packet and it has never fired for them.

**Back to art after a wake** (owner, 2026-09-20: Day Mode brought the Lounge
TV up as a television). A Frame wakes into whatever it showed when it went
off, and SmartThings has no "show art" command. `frame_art.py` goes in
`/config`; the relay runs it after a Morning press that reaches floor 6, for
the Lounge TV and the three Dining sets (`shell_command.frame_art_*`), in
two passes at 20 s and about 45 s because a set still waking answers
`unreachable`. It asks the set's own Art API (port 8002) first and leaves
a set already in art alone, and it reads host and token from HA's Samsung TV
config entry, so the TV shows no second "Allow" prompt.
Since 2026-12-18 no run can hang: a watchdog ends it at 25 s, and a set
that is powered on (its port 8001 says `PowerState: on`) but will not
answer the Art API gets one short KEY_POWER and is asked again (`key` in
the trace; never at a set that said `art`, never under `--check`).
`shell_command.frame_art_lounge_check` only reports (`art` / `tv` /
`unreachable`) — the honest "is someone watching" signal the sticking
SmartThings sensor is not. After adding the `shell_command:` lines, reload
**Shell commands** as well. The Den TV is reachable the same way (HA's
second Samsung entry for that set; `frame_art_den_check` answers `art` /
`tv`), but no press switches it on since 2026-09-22 — it is
`art_frame_off_only` in the app's map: Night, Exit and Exit floor darken
it, Morning and Lights 5 leave it off — so the Morning step does not ask it.

One press is one sweep, whichever roads it takes. A press in the app is
not seen on the KNX road — it goes through Control4, whose telegrams reach
HA's tunnel only as confirmation frames that the KNX integration drops
(knx/README.md, "the blind spot"; here the feature). It *is* seen on the
service road, a second after the app has already swept, and the app drops
that repeat (10 s window, `frames_duplicate` in Activity).

## Installing the Control4 recovery bundle

One-time, ~5 minutes, no restart needed until the last step.

1. **File editor → `/config`**: create `c4_scan.py` and `c4_repoint.py`, pasting
   this directory's copies verbatim.
2. **`configuration.yaml`**: paste the whole `c4_recovery.yaml` block at the
   end. If the file already has a `template:` or `command_line:` key, merge the
   list items into the existing one rather than adding a second key.
3. **Delete the old drift automation.** The 2026-08-12 guardrail compared the
   scanned IP to a hardcoded `10.0.0.33`; the new `binary_sensor.c4_ip_drift`
   compares it to the address the config entry is actually dialling, so the old
   automation would now alert in parallel — and wrongly, after any repoint.
4. **Rename the push service** in the automation's second action to whichever
   `notify.mobile_app_*` this house uses.
5. **Developer tools → YAML → Check configuration**, then restart once. A
   reload is no longer enough: the block now defines `input_boolean` and
   `input_datetime` helpers, and those are only created at boot.
6. **Turn `input_boolean.c4_self_heal` on.** It defaults to off after a fresh
   install, and nothing below acts while it is off.
7. **Install the in-memory repoint** (next section). Since 2026-12-02 both
   repoint automations call `c4_repoint.run`; without the component they
   fail cleanly ("auto-repoint failed", nothing changed) and the house waits
   for a human.

Do not add a template to the `shell_command` while merging. Home Assistant
runs a templated `shell_command` through a shell, which would hand every
service caller — including the non-admin app token — arbitrary command
execution in the HA container. The service is deliberately a fixed argv that
resolves the controller by MAC and takes no input
(docs/SECURITY_AND_OPERATIONS.md §7). To repoint at an address the scan
cannot see, run it directly instead:

```
python3 /config/c4_repoint.py 10.0.0.42
```

Verify: `sensor.c4_ip_watch` and `sensor.c4_configured_host` should read the
same address, and `binary_sensor.c4_ip_drift` should be `off`.

## Installing the in-memory repoint (2026-12-02)

`custom_components/c4_repoint/` is the repoint that replaced the file rewrite
after two rewrites in a row were clobbered by Home Assistant's own saves of
`core.config_entries` (`docs/COMMISSIONING_LOG.md`, 2026-12-02). It registers
one service, `c4_repoint.run`, which updates the Control4 (or, with
`target: coolmaster`, the CoolMaster) config entry's host **in memory** through
`hass.config_entries.async_update_entry` and schedules a reload. HA then saves
the store itself; no restart is involved and nothing can overwrite the change.
It takes no address from the caller — the host always comes from
`sensor.c4_ip_watch` / `sensor.cm_ip_watch` — so the worst any caller can do is
point the entry at the machine owning the box's MAC (the §7 rule in
`SECURITY_AND_OPERATIONS.md`, same as the fixed-argv `shell_command`).

1. **File editor → `/config/custom_components/c4_repoint/`**: create the
   folder and copy `__init__.py`, `manifest.json` and `services.yaml` from
   `ha/custom_components/c4_repoint/` byte-for-byte (read back and compare).
2. Add `c4_repoint:` at the top level of `configuration.yaml`.
3. Check configuration — it will warn "Integration 'c4_repoint' not found"
   until the restart, because custom integrations are scanned at boot — then
   restart once. `c4_repoint.run` appears under Developer tools → Actions.

The service forces the ARP sensor to refresh and waits for it before reading
the address, so a reading up to twelve hours old is never the destination.

Installed on the Green 2026-12-02 (that day's outage was repaired with it); the
refresh step was copied there the same morning and loads at the next restart.

**Updating the self-heal to use it** (the repo change of 2026-12-02, not yet
on the Green at the time of writing): replace the `automation
manual_c4_selfheal:` and `automation manual_cm_selfheal:` blocks in
`configuration.yaml` with the ones in `c4_recovery.yaml` (the two blocks are
the only thing that changed; the sensors, helpers and the two alerts are as
they were), **Developer tools → YAML → Check configuration**, then reload
**Automations**. No restart. Then read the next section's "how it counts"
bullet before touching the Control4 entry in the UI.

## The self-heal automations

Added 2026-08-23, after the third occurrence. They act unattended, so the
conditions matter more than the actions:

| | `c4_reload_after_boot` | `c4_auto_repoint` |
| --- | --- | --- |
| Fault | Cloud auth died while the fibre was still coming up | Core 3 took a new DHCP lease |
| Fires on | `homeassistant.start`, after a 3-minute settle | `binary_sensor.c4_ip_drift` on for 30 minutes |
| Does | Refreshes both address sensors, then — only if 80%+ of the Control4 entities are `unavailable` — reloads the config entry up to 3× at 8-minute spacing | Calls `c4_repoint.run` (`target: control4`, **no address**), which moves the entry's host in memory to the ARP-observed one and reloads it; then refreshes `sensor.c4_configured_host` and waits up to 3 minutes for the entities |
| Refuses unless | Control4 entities exist in the registry (title form, so the answer is the same loaded or not) | 80%+ of them are `unavailable`, both addresses are real IPv4 and disagree, and no auto-repoint in the last 6 hours |
| Notifies | Only if all three reloads failed | `repointing now` before; then `Control4 is back` (with old → new), `did not come back` (entities still down after the reload) or `auto-repoint failed` (the service refused; nothing changed) |

**How it counts (2026-12-02).** Every condition used to read
`integration_entities('control4')`. Home Assistant resolves that by config
entry **title** first and otherwise falls back to the entities currently
**loaded** — and our entry's title is `control4_core3_000FFF9F3B44`, so the
fallback was always taken, and it is empty while the entry sits in
`setup_error`. Both automations fired on time on every outage boot since the
install and ended in `failed_conditions`. They now count
`integration_entities('control4_core3_000FFF9F3B44')`, which goes through the
entity registry and is 178 whether or not the entry is loaded; the CoolMaster
set counts the fixed `climate.l1_*` unit population instead, because the
coolmaster entry's title is just the address it was added at. Two
consequences: **do not rename the Control4 config entry in the UI** (the
count would be empty again and the self-heal silently off), and the tests in
`tools/test_c4_recover.py` now render every condition against a model of a
*not-loaded* entry, so a template that only works on a healthy house fails
the suite.

Four things to know about the shape of it:

- **The eight-minute spacing is not padding.** `apis.control4.com` rate-limits
  fast retries and then drops connections in a way that looks exactly like
  wrong credentials (2026-07-16). One attempt, then wait.
- **The repoint waits out the reload.** Its 30-minute hold is longer than the
  reload's 27-minute budget on purpose — the repoint ends in a reload of its
  own, and a second cloud-auth attempt on the heels of the first is the fast
  retry the eight-minute rule forbids.
- **The six-hour brake is stamped first.** Without it, a controller that
  answers ARP at an address it cannot actually be reached on would
  repoint-and-reload forever. `input_datetime.c4_last_auto_repoint` is stamped
  *before* the service call, so an attempt that dies half way still burns the
  window.
- **No message claims success before anything has happened — and the result
  is reported right after the reload.** Until 2026-12-02 the repoint ended at
  `homeassistant.restart`, which never returned and erased every persistent
  notification, so success could only be confirmed by `c4_reload_after_boot`
  on the boot that followed. Nothing restarts now: the automation calls
  `c4_repoint.run` with `continue_on_error`, so a refusal is reported rather
  than left as the last word, waits for the entities on the same 80% line,
  and sends `Control4 is back` or `Control4 did not come back` itself. Every
  message on this fault shares one push `tag`, so the phone always holds the
  latest one rather than a stack ending in the most optimistic.

### CoolMaster (2026-09-03)

The same drift fault for the other box whose integration dials a stored
address and cannot follow a move. Three more automations in
`automation manual_cm_selfheal:`, driven by `sensor.cm_ip_watch`,
`sensor.cm_configured_host` and `binary_sensor.cm_ip_drift`:

| | Does |
| --- | --- |
| `cm_ip_drift_alert` | Detects, 5-minute debounce. |
| `cm_auto_repoint` | Acts: same conditions as `c4_auto_repoint` on the `climate.l1_*` population, a 35-minute hold, and it stands down while `binary_sensor.c4_ip_drift` is on — so when both boxes move on one boot the Control4 repair goes first and this one follows once its drift has cleared. Calls `c4_repoint.run` with `target: coolmaster`, refreshes `sensor.cm_configured_host`, waits for the units, reports under the `cm_auto_repoint` tag. |
| `cm_after_boot` | Refreshes both CoolMaster sensors three minutes into every boot. (It also used to confirm a repoint on the boot that followed it; the repoint no longer restarts and reports for itself.) |
| `c4_keep_looking` | Added 2026-12-20. Every five minutes, while 80%+ of the Control4 entities or of the `climate.l1_*` units are unavailable, refreshes `sensor.c4_ip_watch`, `sensor.c4_configured_host`, `sensor.cm_ip_watch` and `sensor.cm_configured_host`. The repoints act on the drift sensors, which need the scan to have seen the box; the scan at boot can come too early (2026-12-13, 2026-12-20). Reads only; rides the kill switch. |

The two that act ride the kill switch; the alert, like Control4's, always
fires and says whether self-heal is on. Both repoints also re-evaluate when
the switch is turned back on, so a drift that began during maintenance is
picked up once the switch returns. The bridge is local, so there is no
cloud-auth reload to mirror; only the repoint. Installing it is a merge, not
a paste: two
`- sensor:` items into the existing `command_line:` list, one `- name:` into
the existing `template:` binary_sensor list, one `cm_repoint:` line under
`shell_command:`, one helper under `input_datetime:`, and the whole
`automation manual_cm_selfheal:` block appended.

`input_boolean.c4_self_heal` switches all of it off from the phone. Turn it off
before any deliberate maintenance that makes the house look like an outage —
pulling the Core 3's power, moving it between switch ports, or a KNX
commissioning session that takes the lights down.

`tools/c4_recover.py` is the same repair driven by hand, and since 2026-12-02
it repoints the same way: `recover` reloads once, then calls `c4_repoint.run`
(sending `target` only — never an address), keeps the eight minutes between
the two cloud-auth attempts, and verifies by polling the entry state and the
light count. No restart. The file rewrite survives only as
`--legacy-restart`, for a Green without the component, and its restart call
now tolerates the dropped connection that used to kill the tool. An outage is
one command from anywhere the Green is reachable:

```
export HA_URL=http://10.0.0.69:8123        # or the Nabu Casa URL
export HA_TOKEN=<admin long-lived token>
python3 tools/c4_recover.py diagnose
python3 tools/c4_recover.py recover --yes
```

Tests: `python3 -m unittest tools.test_c4_recover` (stdlib only; with
`pyyaml` installed the structural YAML checks run too, e.g.
`uv run --with pyyaml python -m unittest tools.test_c4_recover`).

The full story and the by-hand fallback: [docs/OUTAGE_RECOVERY.md](../docs/OUTAGE_RECOVERY.md).
