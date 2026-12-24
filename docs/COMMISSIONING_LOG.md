# Commissioning Log

Running record of the physical installation and commissioning of the Home Assistant Green. Companion to the [installation runbook](INSTALLATION_RUNBOOK.md).

## 2026-07-16 — Green brought online (runbook Stage 1)

### Outcome

Home Assistant Green is online at `http://10.0.0.69:8123`. Owner account created via the iOS companion app. Onboarding completed; auto-discovered media devices (Apple TV, Google Cast, Sonos, Samsung TV, MusicCast, DLNA, IPP) were intentionally skipped — media integrations come after the Control4 core per the product plan.

### Network findings (important for future work)

- Home network is `10.0.0.x`; router at `10.0.0.138` (unusual gateway address, dealer-installed network).
- Rack contains: 24-port patch panel, UCY 24-port PoE switch, fiber termination box, and a white router with antennas (DSL-labeled uplink port, numbered LAN ports).
- **Wall jack failed**: the first RJ45 jack tried gave link lights but no connectivity. Likely unpatched or on an isolated segment.
- **UCY switch port also failed**: with the Green on a free switch port, it never appeared on the network (subnet scan of `10.0.0.1-254` on port 8123 found nothing, mDNS silent). The switch has VLAN/Extend DIP switches; port isolation is the leading suspect. Not yet investigated.
- **Router LAN port 2 worked immediately**: Green was discovered by the companion app within minutes of moving it there and power-cycling.
- Control4 hardware is on the same network — Fing scan shows multiple devices with MAC prefix `00:0F:FF` (Control4's OUI). One of these is the Core 3; exact IP not yet identified.

### Decisions

- The Green's permanent home is a LAN port directly on the router, not the UCY switch, until the switch's isolation behavior is understood.
- Remote access deliberately NOT enabled yet (runbook Stage 7 does this via Home Assistant Cloud later).

### Follow-ups

- [ ] Get a DHCP reservation for the Green at `10.0.0.69` (may require dealer, who manages the router).
- [ ] Identify the Core 3's IP among the `00:0F:FF` devices for the Control4 integration.
- [ ] Optional, later: investigate UCY switch VLAN DIP configuration if the Green should move to the switch.

### Next runbook stage

Stage 2 — connect Control4: install pending Home Assistant updates, then add the Control4 integration with the Core 3 local IP and homeowner credentials. Record the entity count by domain.

## 2026-07-16 — Control4 integration connected (runbook Stage 2)

### Controller identification

Three Control4 devices on the network (Fing, MAC OUI `00:0F:FF`):

| IP | Hostname | Role |
| --- | --- | --- |
| `10.0.0.29` | `000FFF9F3B44-CO` | **Core 3 — primary Director** (`control4_core3_000FFF9F3B44`) |
| `10.0.0.36` | `000FFF9F3B0E-CO` | Core-series satellite (rejects Director token) |
| `10.0.0.6` | `000FFF972A54-EA` | EA-series satellite (rejects Director token) |

All three answer HTTP 200 on port 443, so port-probing cannot identify the Director; only the cloud-issued token (or the account's `controllerCommonName`) can.

### Setup failure and resolution

Initial attempts against `10.0.0.29` failed with `aiohttp ServerDisconnectedError` during the **cloud** call to `apis.control4.com/authentication/v1/rest/authorization` (the Director-token grant in `pyControl4.account.getDirectorBearerToken`). Credentials were never the problem — the same flow reached the local-rejection stage on the satellite IPs minutes apart, so the cloud endpoint was dropping connections intermittently, most likely rate-limiting after several rapid auth attempts.

**Fix:** restart Home Assistant (clears the shared aiohttp connection pool), wait ~20–30 minutes, then attempt setup once. Worked on the first try. Lesson for future re-auth events: avoid rapid-fire setup retries against the Control4 cloud.

### Notable hardware finding

Climate is not native Control4: multiple **CoolAutomation "HVAC + UFH Zone"** bridge devices (AC + underfloor heating) are proxied through Control4 and appear in Home Assistant. Several share the default name "AC - Heating" — renaming required in the Stage 5 normalization pass.

### Integration result

**179 devices / 178 entities** created by the Control4 integration. Per-domain breakdown deferred to the Stage 4 inventory export (to be done from a desktop browser).

## 2026-07-16 — First control verified (runbook Stage 3, partial)

**Cover control works end-to-end**: study blinds lowered and raised from the Home Assistant iOS app. Chain proven: phone → Home Assistant Green (`10.0.0.69`) → Core 3 Director (`10.0.0.29`) → physical device, all local. This is the vertical slice the architecture depends on.

### Follow-ups

- [x] Stage 4: full entity inventory export with per-domain counts.
- [x] Stage 5: rename entities, assign Areas.
- [ ] Finish Stage 3 safe tests: one light/dimmer, one thermostat read (verify displayed state matches reality before touching set-points).
- [ ] DHCP reservations for the Green (`10.0.0.69`) and Core 3 (`10.0.0.29`).

## 2026-07-16 — Inventory, mapping, and normalization (runbook Stages 4-5)

### Stage 4 — inventory

Exported via Claude Cowork on the LAN (this cloud session cannot reach the Green): 239 entities, of which 184 controllable (144 light / 26 sensor / 14 media_player / 13 climate / 13 cover / ...). Raw data in `inventory/entities.json`, counts in `inventory/SUMMARY.md`.

**Architecture finding:** the Control4 project fronts a **KNX bus**. Many KNX relay channels arrive as `light` entities but are actually fans, vents, towel rails, floor-heating valves, appliance sockets, scene group-switches, boiler relays (defunct — boilers removed from the house), a pump, and a TV lift. Whole-house scene switches (Morning/Night/Exit/Welcome) exist as KNX group switches, giving scene control despite the integration not exposing Control4 scenes.

### Mapping decisions (owner-approved)

- Nothing is excluded; entities get an app **group** (Lighting 97 / Climate & Comfort 39 / Media 14 / Shades 13 / Utilities 8 / Appliances 7 / Scenes 6).
- 30 behind-the-scenes entities are **hidden** (floor-heating valve relays, appliance sockets, defunct boiler relays, pump, HVAC master cutoffs, rack cooling): present in the map with `visible:false`.
- Owner-confirmed floor plan encoded: **Floor 5** and **Floor 6** (penthouse), 25 real areas + virtual "Whole House". Dining split from Lounge; Hall folded into Entrance; Stairs+Landing merged; separate balconies per floor plus Master Bedroom Balcony.
- Source of truth: `data/entity_map.json`, generated by `tools/build_entity_map.py`.

### Stage 5 — normalization applied

Applied by Claude Cowork via the HA WebSocket registry API (backup `74aa5f38` first): 2 floors + 25 areas created/aligned, 184/184 entities assigned, renamed, and visibility-set, zero failures. Full report: `inventory/NORMALIZATION_REPORT.md`.

Notable: `media_player.balcony` ("Balcony Speakers 1") is a VSSL A3x via Google Cast, not Control4; its true location (5th vs 6th balcony) is still to be confirmed by ear, then renamed.

### Next

- Stage 6: dedicated HA user + long-lived token for the app (owner task).
- Stage 7: remote access via Home Assistant Cloud.
- Then: application backend + PWA against `data/entity_map.json`.

## 2026-07-16 — Stage 6 done; vertical slice proven (Loop 2)

- Dedicated `smarthome-app` HA user created (non-admin, local-network-only)
  with a long-lived token, stored in the owner's password manager and in
  `web/.env.local` on the development Mac only.
- Vertical slice verified end-to-end on the LAN (via Claude Cowork):
  health OK, 154 visible devices with live state, and
  `light.knx_dimmer_daniel_study_lights` physically switched on and off from
  the backend. Round trips ~3.7-4.0s, inside the 5s budget. HA history
  confirmed the physical transitions.
- **Finding:** KNX state feedback takes ~3.7s to reach HA (Control4
  integration polls the Director on a 5s interval), so the original fixed
  1.2s read-back returned stale state while the response claimed
  "confirmed". Fixed: the backend now polls read-back up to 8s and returns
  "confirmed" only when the observed state proves the command's intent;
  otherwise it returns "sent" with the observed state. If latency ever needs
  to shrink: lower the Control4 integration scan interval, then consider the
  HA WebSocket stream (Phase E).
- KLAFS sauna integrated as a virtual device via the existing sauna service
  (safety tier: confirm-required, 40-100°C bounds). Committed follow-up:
  promote the sauna to HA entities so automations/scenes can target it.
- Owner requirement recorded: room synonyms for natural language
  (`data/room_aliases.json`).

## 2026-07-17 — Climate setpoints: root cause found, CoolMaster bridge mapped

Owner symptom: the app turned the gym A/C on/off fine, but showed a wrong
setpoint (placeholder 24) and +/- changed nothing — the unit woke at its last
wall-panel setpoint (16°C).

### Root cause (verified live)

The Control4→CoolAutomation proxy neither reports nor applies setpoints:

- Every one of the 13 `climate.*` zone entities reports `temperature: null`
  when off and a bogus `0` when running — HA never receives a real setpoint,
  house-wide. (`supported_features` still claims target-temperature support,
  so nothing errors.)
- A direct `climate.set_temperature` to the gym zone returned HTTP 200 and
  was silently dropped: the entity's attributes and `last_updated` never
  moved, and the wall unit stayed at 16°C. On/off (hvac-mode) commands do
  propagate — which is why only setpoints looked broken.

### CoolMaster bridge found and mapped

The CoolAutomation bridge the zones hang off is a **CoolMaster, S/N 05116051,
firmware 1.2.2, at `10.0.0.90:10102`** (ASCII protocol; found by a LAN sweep
for the CoolMasterNet port). Its `ls` console reads and writes every unit's
real setpoint — including the gym's stranded 16°C.

Room→unit mapping established by (a) instant-of-time temperature correlation
between HA zone entities and the bridge console, then (b) confirming the
ambiguous ones by toggling zones via HA while watching the console live:

| Unit(s) | Zone |
|---|---|
| L1.101 | Den |
| L1.102 | Medium Guest Room |
| L1.103 | Sauna |
| L1.104 | Daniel's Study (confirmed by toggle) |
| L1.105 | Daniella's Study |
| L1.106 | Gym (setpoint 16 = owner's test) |
| L1.107 | Small Guest Room |
| L1.108 | Large Guest Room |
| L1.109 | Rack cooling (name "Rack UNIT 109") |
| L1.110 | Utility Room |
| L1.111 + L1.114 + L1.115 | Kitchen (confirmed by toggle; open plan, 3 units) |
| L1.112 | Master Bedroom |
| L1.201 + L1.202 | Lounge (confirmed by toggle) |

The mapping lives in `tools/build_entity_map.py` (`COOLMASTER_UNITS`) and
flows into `data/entity_map.json` as `coolmaster_units` per climate row.

### Fix shape

Home Assistant's native **`coolmaster` integration** talks to the bridge
directly and gets working on/off and setpoint read/write per unit. The app
routes **all climate commands** to a zone's unit entities (one service call
fans out to every unit; kitchen sets 3 at once). Zone state and current
temperature are still read from the Control4 entity, which mirrors the bridge
within ~4s and keeps multi-unit zones grouped; the target temperature is read
from the zone's first unit. Zones with no mapped units — and any install
where the coolmaster integration is missing — degrade to the old behavior.

### Owner action (done same day, see next entry)

The `smarthome-app` token is deliberately non-admin, so the integration had
to be added with an owner login: HA → Settings → Devices & Services → Add
Integration → "CoolMasterNet" → host `10.0.0.90`. (Attempted via browser
automation from the dev Mac first — blocked by macOS's per-app Local Network
permission, worth granting to Chrome one day.)

## 2026-07-17 — CoolMaster integration live; climate verified end-to-end

- Owner added the CoolMasterNet integration (host `10.0.0.90`, all modes,
  no swing). All 16 unit entities appeared with the exact predicted ids
  (`climate.l1_101` … `climate.l1_202`), each reporting a real target
  temperature — including the gym's stranded 16°C from the owner's test.
- Write path verified live: `climate.set_temperature` on `climate.l1_106`
  to 22.5° changed the physical bridge setpoint within ~3s (bridge console
  read back 22°); restored to 24°. Note: wall units display whole degrees,
  so half-degree setpoints round on the physical display.
- Owner decision: route climate **on/off** through the CoolMaster units as
  well, not just setpoints — Control4 is now fully out of the A/C command
  path (it remains the state/telemetry source for zone cards).
- Security note recorded (SECURITY_AND_OPERATIONS §7): the bridge's port
  10102 console is unauthenticated on the LAN.

## 2026-07-17 — Owner-verified two-way climate sync; deployment gotcha found

### Live verification with the owner (Daniel's Study, L1.104)

- App **+/−** → CoolMaster bridge: setpoint landed within seconds, every time.
- App **Off** → unit off instantly; watched the bridge for 3½ minutes —
  **no re-assert from Control4/KNX**. Bypassing Control4 for on/off is safe.
- App setpoint → **KNX wall panel display followed** (via
  CoolAutomation→Control4 state sync).
- **Wall panel +/−** → bridge, HA, and app all followed within seconds. The
  panel→zone path was never broken — only Home Assistant's write path
  through the Control4 climate entity was.
- Net result: the CoolMaster bridge is the single source of truth; app, wall
  panels, HA, and the bridge console stay in agreement in both directions.
- CoolMaster console screen (electricity cupboard) refreshes its display
  lazily — up to ~a minute behind. Cosmetic only.

### Deployment gotcha: Railway does not deploy `main`

Why the fix "didn't work" at first: the Railway service builds the
**`claude/home-assistant-setup-sskcuf` branch**, not `main`. The climate fix
sat merged on main while the phone kept getting the stale branch build (the
service had also been crash-looping 06:52–12:15 and serving its last healthy
deploy; resolved by the branch's own 698818b deploy at 14:50). Fixed by
merging main into the branch (`c4e860a`, deployed SUCCESS, then merged back
as PR #19).

**Resolved same day:** the owner pointed the Railway service at `main`
(first main deploy `de3837f`, SUCCESS) — "merged to main" and "deployed"
now mean the same thing.

## 2026-07-17 (later) — Sauna live in the app

The sauna card's "unavailable"/"Command failed" saga ended as a token
mismatch: the Sauna app's `/api/quick/*` endpoints authenticate against its
`API_TOKEN` env var (fail-closed — an UNSET token also answers
"Invalid token"), and Railway's `SAUNA_API_TOKEN` didn't match it. Owner
aligned the two; card reports live cabin state and hold-to-start works.

Two related fixes shipped on the way to the diagnosis:
- Gateway timeouts during `/api/quick/start` are reported as "sent —
  watchdog verifying" (amber), not failure: the Sauna app verifies real
  heating for up to ~2 minutes, longer than its serverless platform
  allows, and arms a watchdog cron BEFORE verifying — the start
  survives the killed HTTP call by design.
- Error surfacing: the card now shows the server's actual reason
  (`unavailable — Invalid token` is what cracked the case) instead of a
  mute label. Diagnosability is a feature.

## 2026-07-22/23 — Media capability: from dead cards to whole-home Spotify

Full topology survey and findings in **docs/AUDIO_SYSTEM.md**. Summary:

- Room media cards were dead because Control4 matrix zones support no
  `turn_on`/`play_media` — a zone wakes by source selection. App now has
  select_source/play/pause commands and a real MediaCard (PRs #58/#59).
- Owner's live test (Lounge): source selection audibly switches the matrix.
  TuneIn/My Music/Digital Media are unconfigured C4 apps → hidden.
- Physical survey: Den cabinet = VSSL A.1x (sauna audio, healthy) + Yamaha
  RX-V4A; Lounge cabinet = VSSL A.3x (outdoor zones; powered but NO
  ethernet — its streaming has been dead since install) + Core 3 + Yamaha
  RX-V6A. 5th-floor KNX "Controlled Socket" tested (5 min on, restored
  off): not the amps' feed.
- Den & Lounge Yamahas were on the LAN, never in HA — integrated
  2026-07-23, in-app as "Receiver" cards with Spotify/AirPlay/Bluetooth/TV
  chips (PR #60). Den's C4 audio routes through the RX-V4A (HDMI2).
- **Discovery that reshaped the plan: the Core 3 has native per-zone
  Spotify Connect ("Spotify C4 <Room>" in the Spotify picker) — indoor +
  outdoor Spotify with zero new hardware.** Verified live: Kitchen zone
  reported the playing track's title in `media_title`.

## 2026-07-26 — Per-floor heat/cool changeover in the app; Eight Sleep confirmed done

The house's one HVAC truth the app never knew: each floor has ONE central
VRF unit, so rooms on a floor cannot mix heating and cooling — the MBR
can't heat while any 6th-floor zone cools. The changeover is a KNX relay
per floor (`light.knx_switch_ac_heat_5th/6th`, **on = heating,
off = cooling**), which also gives free read-back of a floor's mode.

The installer's Control4 "AC 5th / Heating 5th" macros (owner screenshots)
decode to: command a sacrificial unit to the OPPOSITE of the target mode,
3s, flip the relay, 7s, flip it again (KNX reliability), 3s, unit off —
~13s. Sacrificial units: 5th = Rack UNIT 109 (`climate.l1_109`),
6th = Utility Room (`climate.l1_110`). The opposite-mode step looks wrong
but is field-tested dealer programming — replicated verbatim, not
second-guessed (`web/src/lib/changeover.ts`, 7 tests pin the sequence).
App surface: `POST /api/climate/mode {floor, mode}` (fire-and-forget,
one per floor at a time, audited), `floorModes` in `/api/home`, and a
confirm-guarded Cool|Heat toggle under the Home floor tabs. The Home
"Heating" system card became "Underfloor heating" — with Climate now
covering both directions, the old name read as a second way to heat air.

Eight Sleep: confirmed fully live in production (all `EIGHTSLEEP_*` envs
set on Railway; away-mode sync ships with `/api/away` → `bed_away_on/off`
in Activity). The owner's "greyed-out test" was the leftover DISABLED
`eight_sleep_rollout_test` automation from the 2026-07-25 field test —
deleted from `/data/automations.json` via `railway ssh` (backup:
`automations.json.bak-20260726`). Owner scope decision: away sync is the
ONLY Eight Sleep wiring wanted; no further bed features.

Smaller strokes, same day:
- Sauna follower: A/C at 18° (was 20) and fan "high" — the CoolMaster
  unit's max (modes checked live: low/medium/high/auto). Overridable via
  SAUNA_AC_TEMP / SAUNA_AC_FAN.
- Automations page split into **"If → then"** (Sleep sense, Sauna
  follower, auto-off timers — moved up from the bottom) and **"Time
  switches"** (the scheduled list), matching how the owner reads the
  rules. Sleep sense's card now states it is home-only by design — the
  owner went looking for a "When home" selector it never needed.
- Whole House devices (the all-rooms closet strip, a `scene_switch`)
  group under "Several rooms" with real labels — display lookups now
  resolve every device, not just the builder's filtered target list.

## 2026-07-29 — Perceived latency: instant taps, CoolMaster-truth A/C state

Owner symptom: "the app takes a while to respond" — both the UI (cards
spinning/reverting for seconds) and reality (A/C apparently slow to react).
Diagnosis: three stacked lags, none of them the devices themselves.

1. The command route blocked its HTTP response on read-back polling (up to
   8s; ~4s typical, since the Control4 integration polls the Director on a
   5s interval). Every tap held a spinner for that long. Fixed: the route
   answers `sent` the moment HA accepts the service call and runs the same
   read-back loop in the background (`void`, like lib/changeover); the
   verified/`(unverified)` verdict still lands in the audit log. API
   contract updated — `confirmed` in a response now only comes from the
   sauna and white-noise paths, which verify inline on purpose.
2. Cards showed no optimistic state: a toggle looked ignored until
   `/api/home` (3s poll) caught up with the ~4s Control4 mirror. Fixed:
   `page.tsx` overlays the expected result at tap time (per-command
   patches; 12s hold so a stale poll can't flip the card back; dropped the
   moment the server proves the state, rolled back if the command fails).
   Room fan-outs get the same treatment. Sauna, noise, and bed cards stay
   non-optimistic deliberately (safety tier / listener ground-truth).
3. A/C on/off state displayed from the Control4 zone entity, which lags
   the CoolMaster bridge by ~4s — the A/C was often already running while
   the app said off. Fixed: `/api/home` derives climate state from the
   zone's CoolMaster unit entities (on if any unit runs; Control4 entity
   remains the fallback when units are absent), matching how setpoint and
   fan already read. Background read-back for climate also targets the
   unit entity now.

Also: `/api/home` awaited the white-noise status serially after the
parallel block — moved into the `Promise.all`, shaving its round trip off
every poll. Still open if latency needs to shrink further: lower the
Control4 integration scan interval, then the HA WebSocket stream (both
flagged 2026-07-16).

## 2026-07-30 — Light commands re-assert: KNX drops turn-ons, silently

Owner symptom (Daniel's Study): "despite trying a couple of times, the spots
and strip aren't coming on. If I try a few times the strip comes on but the
spots still don't." And the decisive detail: **once they're on (from the wall
switch) they obey off and dim reliably** — it is the on-from-cold that gets
lost. The room's plain KNX *switch* channels (desk light, closet LED) were
never affected; only the dimmer channels.

Two failures were stacked, and the second is what made the first feel random.

1. **The telegram goes missing.** Nothing new about this bus: the installer's
   own changeover macro flips its relay twice "for KNX reliability"
   (2026-07-26), and `holdUntil` exists because automation lights come back
   off. The interactive path had no such belt — one telegram, one hope. Fixed:
   a light command is now an intent, not a telegram (`web/src/lib/knxLights.ts`).
   The command route sends, watches the read-back, and re-sends while the
   light disagrees — up to 3 attempts, ~4.2s apart (longer than the ~3.7s
   Control4 feedback lag, or every command would re-assert against its own
   stale read), then stands down. The retry **escalates** for dimmers: a bare
   `light.turn_on` reaches these Control4-fronted KNX dimmers as an unnamed
   ramp to full, so attempt 2+ names `brightness_pct: 100` instead — the same
   shape the slider sends, and the slider is the control the owner reports as
   reliable. Same treatment for the "Room lights" fan-out, which is one
   request but many telegrams (`verifyLightSweep`, background, per-fixture).
2. **The card lied about it.** The optimistic overlay flipped the toggle to
   "on" at tap time and the route answered `sent` immediately; the background
   read-back knew the light never came on but told only the audit log. So the
   card showed a lit light over a dark room — and the owner's *next* tap sent
   `turn_off`. That is precisely the "I tried a few times, sometimes it works"
   pattern: alternate taps were switching off a light that was already off.
   Fixed: a command that is re-asserted and still never proven is remembered
   (in-memory, 90s TTL, same single-service assumption as `changeoverStatus`),
   published per device as `unverifiedAt` in `/api/home`. The card retires its
   overlay the moment the server refutes it and says **"off · didn't answer —
   try again"** rather than showing a state nobody asked for.

Only positive evidence acts, in both directions (the hold loop's rule): a
light reading `unavailable` is never re-commanded, and never counted as
proof that the command landed.

Two rules the re-assert loop needs to be safe rather than merely persistent
(both from the Codex review on PR #97):

- **A newer command wins.** A verifier runs for up to 16s in the background,
  which is ample time to change your mind — and a loop re-asserting a
  superseded intent doesn't waste a telegram, it *undoes* the newer command
  (tap on, tap off, and the stale `turn_on` verifier reads "off" as a
  contradiction and relights the room). Every light command now claims the
  device before it goes out; each re-assert and each verdict is gated on
  still holding that claim, single-device and room-sweep alike.
- **"On" is not proof of a dim.** A fixture already alight satisfies a state
  check the instant a `set_brightness` is sent, so a dropped level telegram
  would have counted as success and never been re-asserted. Verification
  reads the brightness attribute back too (±2% for HA's 0-255 round trip),
  and a light that reports no level at all is still taken at its word on
  state — better than re-asserting forever at an integration that simply
  doesn't echo levels.

Still open — the real fix is upstream of the app. These dimmers are Control4
proxies of KNX dimming actuators; the app can only re-send what Control4 will
carry. If the on-from-cold keeps needing three tries, the questions for the
integrator are (a) whether the dimming actuator is parameterised to switch on
when it receives a brightness value while off, and (b) whether native HA `knx`
light entities on the dimmers' own switch + brightness GAs would bypass the
Control4 driver entirely — the tunnel and the pattern already exist for the
shades (`knx/README.md`), and light actuators here *do* transmit status
(cmd `2/0/14` → status `7/1/84`), which the shades never did.

## 2026-08-12 — Control4 down after power outage; controller IP changed

### Symptom

A power outage (owner away from home) left every Control4-backed entity
`unavailable` — all lights and the Control4 climate entities — while KNX
covers, CoolMaster climate, and media players kept working. So the fault was
isolated to Home Assistant's Control4 integration, not the controller (the
native Control4 app worked throughout). Fixed entirely remotely via the Nabu
Casa UI and the File editor add-on.

### Two faults in sequence

1. **Boot-before-internet.** The first log (09:42) showed setup crashing
   inside `pyControl4.account._send_account_auth_request` — the cloud auth call
   died mid-request and left the entry in a dead `setup_error` state with no
   retry. This is the same cloud-auth fragility recorded on 2026-07-16, but
   this time it hard-failed rather than retried. A single **reload** of the
   config entry got past auth (internet was back by then)…

2. **…which exposed an IP change.** The reload then failed with
   `Timeout connecting to Control4 controller at 10.0.0.29`. The Core 3 had
   taken a new DHCP lease during the outage — the exact failure the still-open
   reservation follow-up was meant to prevent. **The Core 3 is now at
   `10.0.0.33`** (MAC unchanged, `00:0f:ff:9f:3b:44`).

### Finding the new IP remotely

No device on the LAN self-announces the Core 3, there is no router integration
in HA, and `/hassio` (add-on store) 404s on this install — so no terminal to
scan from. Used the **Nmap Tracker** integration instead (UI-only setup, scan
range `10.0.0.0/24`, ARP ping): it created a `device_tracker` per host with the
`mac` attribute, and the one matching `00:0f:ff:9f:3b:44` reported
`ip: 10.0.0.33`. Integration removed afterward.

### The repoint (no Control4 password needed)

HA stores the controller host **and** the homeowner credentials inside the
config entry (`.storage/core.config_entries`). Only the `host` was stale, so a
delete-and-re-add (which would have needed the Control4 account password and
destroyed all the Stage 5 renames/Area assignments) was avoided. Instead a
throwaway `command_line` sensor ran a Python one-liner that rewrote the
Control4 entry's `host` from `10.0.0.29` → `10.0.0.33` atomically, then two
restarts (the first runs the rewrite; config entries are only read from
`.storage` at boot, so the second boot picks up the corrected file). Verified:
integration back with 179 devices / 178 entities, and a KNX-proxied dimmer
("Restroom Spots") toggled off→on end-to-end from HA. Temp sensor removed.

### Guardrail added — `sensor.c4_ip_watch` + "Control4 IP drift alert"

A permanent, low-risk **detector** now lives in `configuration.yaml` (validated
clean, loaded via reload — no restart). Daily and at each HA start it ARP-scans
for `00:0f:ff:9f:3b:44` and reports the IP; an automation fires a persistent
notification **and** an iPhone push if the IP is ever anything other than
`10.0.0.33`. It only detects and alerts — a human still applies the repoint —
so no auto-rewrite/auto-restart machinery runs unattended. Currently reads
`10.0.0.33`, silent.

### Follow-ups

- [ ] **DHCP reservation for the Core 3 at `10.0.0.33`** (router at
  `10.0.0.138`, reachable only from on-site; may need the dealer). This removes
  the failure mode entirely and makes the drift monitor a quiet backstop. This
  supersedes the 2026-07-16 reservation follow-up, whose `10.0.0.29` is now
  stale.
- [ ] Revoke the long-lived access token that was shared to seed this session
  (Profile → Security → Long-lived access tokens).
- [ ] Post-outage, the Eight Sleep and Alexa integrations were logging
  connection errors; expected to self-heal after the restarts — check
  Settings → Logs if either misbehaves.

## 2026-08-21 — Second power outage, same fault; recovery made one command

### Symptom

The same signature as 2026-08-12, nine days later: the app reported **139
devices not responding**, the header read "lights not responding", every
underfloor-heating valve and both KNX changeover relays were `unavailable`,
while the CoolMaster A/C ("4 zones active"), the native KNX shades and the
media players carried on. Owner's message: "a power outage again left the
system not working... you did a fix last time, do it again."

The cause is not in doubt and never was: the **DHCP reservation follow-up for
the Core 3 was still open**, so a power cut can hand the controller a new
lease while Home Assistant's Control4 entry keeps dialling the old address.
The 2026-08-12 entry predicted this failure in the sentence that opened the
follow-up.

### Live repair was not possible from this session

The cloud session's egress proxy refuses `*.ui.nabu.casa` outright (policy
denial, HTTP 403 to CONNECT), so the owner-supplied Nabu Casa URL and admin
token could not be used from here — unlike 2026-08-12, when the session could
reach the Green. Nothing was routed around; the token was reported as needing
revocation instead. **The repair therefore has to run from a machine that can
see the house** — the dev Mac on the LAN, or anywhere the Nabu Casa URL
resolves.

So the deliverable became the thing that makes "do it again" not need a
session at all.

### `tools/c4_recover.py` — the whole 2026-08-12 investigation, as one command

```
export HA_URL=http://10.0.0.69:8123   # or the Nabu Casa URL
export HA_TOKEN=<admin long-lived token>
python3 tools/c4_recover.py diagnose      # read-only
python3 tools/c4_recover.py recover --yes
```

It walks the same two faults in the same order — reload the config entry
(boot-before-internet kills the Control4 cloud auth and leaves the entry in
`setup_error`), then repoint the host if the reload times out — and refuses
to guess: with no observed IP it says so and points at Nmap Tracker; with the
configured host already matching where the controller answers, it says this
is not a drift and to check the Core 3 itself. Writes need `--yes`;
`diagnose` touches nothing. 30 stdlib tests (`tools/test_c4_recover.py`)
drive the whole tree against a fake Home Assistant on localhost, including
the write-clobbered-by-a-save case that made the manual fix need two boots.

The host rewrite stays surgical for the same reason as last time: the config
entry holds the Control4 credentials and, through the entity registry, all
184 Stage 5 renames and Area assignments. `ha/c4_repoint.py` changes the one
`host` field, atomically, after a timestamped backup, and refuses anything it
does not recognise — never a delete-and-re-add.

### Guardrail rebuilt to survive its own fix

The 2026-08-12 drift alert compared the scanned IP to a **hardcoded
`10.0.0.33`** — correct until the first repoint, after which it cries wolf
forever or needs hand-editing mid-outage. Replaced (`ha/c4_recovery.yaml`) by
a pair of sensors and a template binary sensor that compare **where the
controller answers ARP** (`sensor.c4_ip_watch`) against **the host inside the
config entry** (`sensor.c4_configured_host`), so a repoint re-baselines the
alert by itself. Still detect-only: nothing rewrites or restarts unattended.
`ha/c4_scan.py` does the MAC lookup with a UDP sweep plus `/proc/net/arp` —
no root, no nmap, no add-on store (which 404s on this install).

Install is one paste-and-reload, `ha/README.md`. Until it is installed the
recovery tool still diagnoses fully — it reads the stale host out of the
integration's own "Timeout connecting to Control4 controller at ..." error —
and prints the File-editor procedure with the addresses filled in.

### Two app lies the outage exposed

Both visible in the owner's screenshot, both the same class as the ones fixed
on 2026-08-12, both in surfaces that pass had not reached:

- **"Underfloor heating — all off"** while all 14 valve relays were
  unreachable. `lib/systemSummary.ts` now owns the tile line for Lighting,
  Climate and Underfloor heating on both the Home view and the Systems index,
  so a system that cannot answer says **"not responding"** and a partial
  outage is named alongside the live count. One helper, six call sites, six
  tests — the three tiles can no longer disagree about the same house.
- **The A/C mode toggle still took taps** with its changeover relay dead
  ("floor 6 mode unknown", Cool | Heat live). That is not a harmless no-op:
  HA answers 200 for an unavailable entity, so the 13-second installer
  sequence would still command the sacrificial CoolMaster unit (alive on its
  own bridge), flip nothing, and audit `ok: true`. `startChangeover` now
  reads the relay first and refuses (503, not 409, when it is an outage
  rather than a busy floor); `/api/home` publishes
  `floorModes[n].unreachable`; the card says "floor 6 mode not responding"
  and disables both buttons. The refusal keeps the reachability rule — only
  positive evidence blocks, so a failed read or a transient `unknown` after a
  restart still commands.

### Two fixes from the Codex review (PR #101)

- **The repoint service was a shell.** `shell_command: c4_repoint: "python3
  /config/c4_repoint.py {{ ip }}"` looked like a parameter and was not: Home
  Assistant renders service data into a `shell_command` and runs the result
  through a shell, so `{"ip": "10.0.0.42; …"}` was arbitrary command execution
  in the HA container — reachable by anything that can call a service,
  including the non-admin `smarthome-app` token that lives in an
  internet-facing app's environment. The script's own IP validation was
  downstream of the split and never saw it. Fixed by removing the template
  entirely: the service is a fixed argv, `--mac 00:0f:ff:9f:3b:44`, and
  `c4_repoint.py` resolves the address from the ARP table itself. It now takes
  no caller input at all, so the worst it can do is point the entry at the
  machine owning that MAC — and it is a no-op when that is already the host.
  Repointing somewhere the scan cannot see is a deliberate by-hand act. Rule
  recorded in SECURITY_AND_OPERATIONS §7, and a test asserts the YAML never
  regrows a `{{`.

- **`recover` acted behind its own advice.** `diagnose` said "a partial fault,
  not the whole integration — look at those devices before touching the
  entry", and then `recover --yes` reloaded the entry anyway, because it only
  stopped for a fully healthy house. Both now share one `outage_verdict`:
  healthy / house-wide / partial, with house-wide at 80%+ of the Control4
  lights down rather than every last one (the entity map can carry a row the
  integration no longer owns, and one stale light must not block a real
  recovery). A partial fault is refused unless `--force`.

Also from re-reading the diff: the changeover's new reachability read is an
`await`, which opened a window where two taps could both start a sequence on
one floor — the claim is now taken before the read. And `c4_scan.py` derives
the subnet from the Green's own address instead of assuming `10.0.0`.

### Follow-ups

- [ ] **DHCP reservation for the Core 3** at the router (`10.0.0.138`,
  dealer-managed, on-site only). Third time asking. Everything above is a
  workaround for not having it.
- [ ] Install the HA-side bundle (`ha/README.md`) and delete the old
  "Control4 IP drift alert" automation, or the house alerts twice.
- [ ] **Revoke the long-lived token shared into this session** — it went into
  a chat transcript and was never usable from here (Profile → Security →
  Long-lived access tokens).
- [ ] Run `python3 tools/c4_recover.py recover --yes` from the Mac and record
  the outcome here — including the Core 3's new address, so the next reader
  knows where it landed.

## 2026-08-23 — The house recovered, and was taught to recover itself

### Closing out 2026-08-21: where the Core 3 landed

The repair ran on the evening of 2026-08-21 from the Mac, and this entry is the
record the previous follow-up asked for. Both faults were present, in the
predicted order: the reload cleared the boot-before-internet cloud-auth
timeout, which exposed the drift underneath it. **The Core 3 is now at
`10.0.0.38`** (was `10.0.0.33`, before that `10.0.0.29`; MAC unchanged at
`00:0f:ff:9f:3b:44`). Repointed via `shell_command.c4_repoint`, one restart.
Verified: 179 devices / 178 entities, 0 of 168 lights unavailable,
`sensor.c4_ip_watch` and `sensor.c4_configured_host` in agreement,
`binary_sensor.c4_ip_drift` off. The HA-side bundle is installed on the Green
and the old hardcoded drift automation is gone from `configuration.yaml`.

It could not use `tools/c4_recover.py`. macOS grants computer-use Terminal in
click-only mode, and the device shell is sandboxed away from both the LAN and
GitHub, so the whole repair went through the Home Assistant frontend —
`hass.callService` / `callWS` / `callApi` for the reload, repoint and restart,
and the File editor add-on's own ingress API for byte-exact writes into
`/config`. That route, and the traps in it, are written down in
`docs/OUTAGE_RECOVERY_RUNBOOK.md`.

### Self-heal — the automations now act, not just alert

Three occurrences of the same two faults, each needing the same two hands-on
repairs, while the one permanent fix stayed an unticked checkbox behind a
dealer visit. So `ha/c4_recovery.yaml` gained two automations that mirror the
two faults (details and the full condition table: `ha/README.md`):

- **`c4_reload_after_boot`** — on `homeassistant.start`, wait three minutes for
  the boot to settle, force a refresh of both address sensors, then reload the
  Control4 config entry up to three times at eight-minute spacing. That spacing
  is the 2026-07-16 rule, not padding: `apis.control4.com` rate-limits fast
  retries and then drops connections in a way that looks exactly like wrong
  credentials. It notifies only when all three attempts failed — a reload that
  fixed the house at 04:51 is not worth waking anyone for.

- **`c4_auto_repoint`** — drift on for thirty minutes, **and** 80%+ of the
  Control4 entities `unavailable`, **and** both address sensors reading real
  IPv4 that disagree, **and** no auto-repoint in the last six hours. Then
  rewrite the host and restart.

The interesting part is the conditions, because this rewrites a config entry
and restarts the house unattended:

- **Thirty minutes, not five.** The reload automation needs twenty-seven to
  exhaust its attempts. Overlapping them would restart the house in the middle
  of a recovery that was about to work on its own.
- **The six-hour brake survives the restart it causes.**
  `input_datetime.c4_last_auto_repoint` is stamped *before* the rewrite, so a
  repoint that dies half way still burns the window. Without it, a controller
  answering ARP at an address it cannot actually be reached on would
  rewrite-and-reboot forever.
- **The same 80% line `tools/c4_recover.py` refuses below.** One dead KNX
  channel plus a stale scan must never be able to restart the house.
- **`input_boolean.c4_self_heal`** switches both off from the phone. Turn it
  off before deliberate maintenance that makes the house look like an outage.

Eight tests were added (51 total). They assert the properties rather than the
text: the kill switch gates both, the repoint refuses a partial fault, the
brake exists and is stamped first, the repoint's hold exceeds the reload's
budget, the restart only happens on a zero exit code, and the reload cannot
index an empty entity list on a rebuilt Green.

Also corrected: the repo copy of the drift alert still said
`notify.mobile_app_iphone`, a placeholder the installed copy on the Green never
had. It now names the house's real service, `notify.mobile_app_daniel_iphone_17`.

### This is insurance, not the fix

Self-heal that runs on every outage is a fire alarm that keeps going off, not a
building that stopped catching fire. The permanent fix is still the router: a
DHCP reservation for every device this stack reaches at a fixed address, all
seven of them, listed in `docs/OUTAGE_RECOVERY.md`.

### Follow-ups

- [ ] **DHCP reservations at the router** (`10.0.0.138`) for all seven devices
  this stack reaches at a fixed address — the Core 3
  (`00:0f:ff:9f:3b:44` → `10.0.0.38`), the Green (`10.0.0.69`), the KNX IP
  interface (`10.0.0.70`), the CoolMaster bridge (`10.0.0.90`) and the three
  Yamahas (`10.0.0.35`, `10.0.0.14`, `10.0.0.76`) — plus owner-level admin
  access to that router. Fourth time asking. The router being dealer-managed
  and on-site-only is the reason a five-minute change has cost three outages —
  treat the access request as the real deliverable. *2026-09-03: one of seven
  done (the Core 3); the Green's was made for a wrong MAC; the two RX-V6As
  are not where this list says. See that day's entry.*
- [ ] **UPS on the comms cabinet** — ONT, router, switch, Green. Ends fault 1
  for any cut shorter than its runtime, and it is the only fix that also covers
  the collateral: the 2026-08-21 boot left 28 Alexa entities, 6 Cast players
  and Eight Sleep broken, none of which is Control4 or fixed by any of the
  above.
- [x] **Install this bundle update on the Green** and turn
  `input_boolean.c4_self_heal` on — it defaults to off, and a reload is not
  enough this time because the helpers are only created at boot. *Done
  2026-09-03 from a laptop on the LAN; see that day's entry.*
- [ ] **Revoke the long-lived token shared into the 2026-08-21 session.** Still
  open, still in a chat transcript (Profile → Security → Long-lived access
  tokens). *2026-09-03: revoke the `laptop-claude` token from that day's
  install too — it was passed inline to shell commands, so it sits in that
  local session's transcript.*

### Amendment, same day — the notifications lied about their own success

Codex caught it on review, and it was real: the repoint automation sent
"Control4 repointed automatically" **before** running `c4_repoint.py`. On a
non-zero exit the house was still down while the phone said it had been fixed
— and the runbook had just been written to send a reader to exactly that
notification to decide whether they were done.

Following it up exposed a second one underneath. Persistent notifications live
in memory and do not survive a restart, so on the path where the repoint
*worked* that message was erased seconds after it was created. The runbook was
pointing at something that could only ever be visible when it was wrong.

The fix is structural rather than a reordering, because
`homeassistant.restart` ends that script and never returns — there is no point
inside it where success can honestly be reported:

- The repoint now sends `Control4 — repointing now`, an attempt, not a result.
- Failure replaces it with `Control4 auto-repoint failed`, carrying the exit
  code, on both the dashboard and the phone. The phone needed its own
  correction: a persistent notification can be replaced by id, a push cannot,
  so all four messages now share one push `tag` and the latest replaces the
  last rather than stacking under it.
- Success is reported on the way back up, by `c4_reload_after_boot`, which
  reads `input_datetime.c4_last_auto_repoint` to recognise that this boot was
  the repoint's own restart. That reading has to happen before the retry loop
  — twenty-seven minutes later it would be outside its own fifteen-minute
  window.
- The reload automation's health check became a `choose` to make room for it,
  which is also how a healthy routine restart still stays silent.

The runbook now carries a table of the four messages and what each one means,
including the one that says a repoint had just been applied and did not help —
which is the signal that the address is not the problem. Three tests added
(56 total), both new guards mutation-checked.

## 2026-08-29 — TV follower: the MBR TV mirrors its ceiling lift again

### Owner report

The master-bedroom TV has always come on when its ceiling lift lowered and
gone off when the lift went back up. It now does neither.

### Findings

- The old link never lived in this stack: no HA automation, no app rule,
  nothing in the repo implements it. It was evidently Control4-side
  programming (like the retired shade automations), and whatever broke it
  is not visible from here — the repo can't say whether it was the August
  outage, a Director change, or a dealer edit.
- Everything needed to own the rule ourselves is already proven in
  production: the lift relay is `light.knx_switch_mbr_tv_lift`, whose state
  Sleep sense has armed on nightly since July (so the Control4 integration
  reports it regardless of what moved the lift — keypad, app, or C4
  programming, ~3.7s feedback lag). The TV is `media_player.55_qled`
  (Samsung), which advertises `turn_on`/`turn_off`
  (supported_features 152461).

### Fix

**`lib/liftwatch.ts` — "TV follower — bedroom lift"**, a standing house
rule on the scheduler's 30s tick, modeled on the Sauna follower: edges
only (lift up→down commands `media_player.turn_on`, down→up `turn_off`),
unknown relay state holds instead of inventing an edge, the first readable
state after a restart is a baseline and never an action, and a human's
remote-control choice mid-session is never fought. Card + toggle on the
Automations page ("If → then"), switchboard at `/api/liftwatch`, state in
`liftwatch.json` (`LIFTWATCH_PATH`). Relay polarity rides the same
`SLEEPWATCH_LIFT_STATE` knob as Sleep sense — one knob, the two rules
can't disagree.

### Verify on site (can't be proven from this cloud session)

- [ ] Lower the lift: TV should be on within ~35s of the relay flipping
  (30s tick + feedback lag). Raise it: TV off the same way. Activity logs
  `lift_tv_on` / `lift_tv_off` either way, with the error if the command
  failed.
- [ ] If the TV does NOT wake: the 2026-07-22 note that hid the MBR media
  cards ("zone rejects turn_on") was about the Control4 zone, but the
  Samsung's own network wake (Wake-on-LAN from the `samsungtv`
  integration) is unverified — check the audit row and the TV's network
  standby setting.

## 2026-08-30 — TV follower field test: off side hardened

### Owner report (first live cycle after PR #103 deployed)

Lowering the lift turns the TV on. Raising it does NOT turn the TV off —
not while rising, and apparently not once stowed either: on the next
lowering the TV "seems to have just come on", i.e. it had been playing
inside the ceiling the whole time.

### Diagnosis

The off side was edge-only, so it acted exactly once, on the transition
it happened to observe — and there were two ways to lose that one shot,
either sufficient to explain the report:

- **The deploy raced the test.** The merge itself triggered a Railway
  deploy right around the live test, and a restart mid-episode re-learns
  the baseline: first readable state is "baseline only, never an action",
  so a relay already reading "off" when the app came back stranded the TV
  on with no edge ever to fire. (Without `LIFTWATCH_PATH` on the volume,
  every deploy also wipes the baseline.)
- **A single failed/ignored `media_player.turn_off`** spent the edge with
  no retry.

What the report also establishes, usefully: the relay LATCHES while the
lift is down (had it rested "off" mid-viewing, our own next tick would
have read an on→off edge and killed the TV a minute after lowering —
never observed), so "relay off" genuinely means the lift is up or on its
way up. That makes level semantics safe for the off direction.

### Fix (asymmetric semantics)

- ON stays an edge: exactly once per lowering; a remote-control off with
  the lift down is never fought.
- OFF is the edge PLUS bounded enforcement: while the lift is up and the
  TV still affirmatively reads "on", the follower keeps commanding
  turn_off — MAX_OFF_ATTEMPTS (3) per stow episode, one per tick, every
  attempt audited with its number, then it stands down until the next
  lowering resets the budget. Rationale: a TV that is ON inside the
  ceiling is never a human's choice, so re-asserting fights a failure,
  not a person. This also closes the restart hole (a baseline re-learned
  as "up" no longer strands a playing TV) and out-stubborns a dropped
  network command.
- The tick now reads both entities (`Promise.allSettled` — each read
  fails alone); the enforcement never acts on an unknown TV state.

### Verify on site

- [ ] Raise the lift with the TV playing: it should switch off within
  ~35s of the relay flipping (Activity: `lift_tv_off`, `attempt: 1`).
- [ ] If attempts 1–3 all show errors in Activity, the Samsung is
  refusing network `turn_off` — that becomes an integration question
  (KEY_POWER handling / network standby), and the audit rows are the
  evidence to bring.
- [ ] `LIFTWATCH_PATH=/data/liftwatch.json` on Railway (runbook table) —
  still worth setting so baselines and a paused toggle survive deploys.

## 2026-08-30 — REVERTED: the held-power-press escalation (PR #105)

Owner report after #105 deployed: on OPENING, the lift itself oscillated —
partially closing and reopening repeatedly for ~4–5 minutes before
settling — and the off-on-close problem was still not solved. Owner
called for the build to be undone; #105 is reverted (PR #106), returning
the follower to the #104 behavior (plain `media_player.turn_off`,
edge + bounded enforcement).

Note for the next attempt: nothing in the reverted code commands the lift
relay — the follower only ever addresses `media_player.55_qled` /
`remote.55_qled`. The leading theory is INDIRECT: the held power press
made the TV emit power/HDMI-CEC events that Control4 — which may still
carry its own old TV↔lift coupling programming — reacted to by driving
the lift. If true, (a) the "dead" C4 lift programming is not dead, just
one-directional or broken, and the REAL fix may be repairing it C4-side
(or removing it and keeping the app rule); (b) any TV power path that C4
observes can feed back into the lift, so future off-mechanism changes
need the lift watched during the test. Before any further change: pull
the Activity rows (`lift_tv_off` attempt/method/error) from the failed
test, and establish in C4 Composer what lift/TV programming still exists.

## 2026-09-03 — Self-heal live on the Green; Bezeq's reservations checked from inside the house

PR #102 merged (`de8b6d2`) and, the same morning, installed on the Green and
armed. The install and the network checks ran from a Claude Code session on
a laptop on the home wifi, because the cloud session cannot reach `10.0.0.x`
at all.

### The install

`configuration.yaml` on the Green (14351 bytes) was backed up, then rebuilt as
a pure function of the backup: the 2026-08-23 `automation manual_c4:` block
replaced by the current one, and `input_boolean:`, `input_datetime:` and
`automation manual_c4_selfheal:` appended — repo lines 79–400 verbatim. The
diff was two hunks, both expected; `shell_command` byte-identical, no `{{`;
the house's own additions under `command_line:` and `template:` untouched.
Written through the File editor add-on's API, read back byte-exact (28365
bytes), `check_config` valid, one restart. API back in 31 s, `homeassistant
started` at +165 s once all 77 config entries had loaded.

After the restart: the three automations present exactly once each and on
(`c4_ip_drift_alert`, `c4_reload_after_boot`, `c4_auto_repoint`); both
helpers created; `sensor.c4_ip_watch` = `sensor.c4_configured_host` =
`10.0.0.38`, drift off; 0 of 178 Control4 entities unavailable, same as
before. `c4_reload_after_boot` fired on that start, sat out its 3-minute
settle and exited without reloading — the designed no-op on a healthy house.
`input_boolean.c4_self_heal` on at 11:38:26Z. **Fault 1 now has an
unattended fix in place.**

Route note: `POST /api/hassio/ingress/session` over REST returns an empty
401 even for an owner token; the same call over the websocket
(`supervisor/api`) works. Written into `OUTAGE_RECOVERY_RUNBOOK.md` §5.

### Bezeq's reply, checked against the ARP table

Bezeq manage the router. It is a **FortiGate** — login page at
`https://10.0.0.138`, and we hold no credentials. They reported two
reservations made and "port 80 opened". On-site:

- `10.0.0.38` → `00:0f:ff:9f:3b:44`. Correct: the Core 3 is reserved.
- `10.0.0.69` → the Green really is `20:f8:3b:03:d4:19` (Nabu Casa OUI,
  answers the HA API). Bezeq reserved `f8:3b:03:d4:19:20` — the same six
  octets rotated by one. No device has that MAC, so **the Green is not
  reserved**; it has simply kept its lease. Must be corrected.
- Port 80 redirects to the HTTPS login page, as it always did. Nothing was
  gained; admin access is still the ask.

The five-device remainder of the 2026-08-23 table was also wrong in two
rows. `10.0.0.35` holds a Sonos (`c4:38:75:1d:1c:d0`) and `10.0.0.14` a
Control4 device (`00:0f:ff:97:2a:54`) — not the two RX-V6As documented
there since 2026-07-23. Either the receivers took new leases (the exact
fault this whole effort exists for) or the audio table was never right;
they have to be found before Bezeq can be asked. Confirmed: CoolMaster
`28:3b:96:11:60:51` at `.90`; RX-V4A `4c:22:f3:72:54:e3` at `.76`, its YXC
API answering. At `.70`, `00:1e:06:4b:80:08` serving a "Maestro Controller"
page — plausibly the KNX interface, not proven.

Unrelated but noted: all 13 KNX blind covers went `unavailable` at
11:12:28Z, before anything was touched. 222 non-Control4 entities were
unavailable after the restart; of 34 sampled, 33 already were before it
(Alexa, Roborock, iPhone sensors, Cast — the usual collateral).

### Follow-ups

- [x] **Find the two RX-V6As** (LAN sweep for YXC responders) and confirm
  what `.70` is. *Done later the same day; see the next entry.*
- [ ] **One message to Bezeq**: correct the Green's MAC, add the other five,
  and ask again for admin access to the FortiGate. Draft ready.
- [x] **Check the KNX shades** — 13 covers unavailable since 11:12:28Z.
  *Cause found the same day, and it is not the network; see the next entry.*
- [ ] **Revoke the `laptop-claude` token** used for the install.

## 2026-09-03 (later) — Receivers found; the shades broke on an HA update, not the network

A second read-only pass from the laptop, an hour after the install.

### The two RX-V6As had moved, and Home Assistant followed them

A LAN sweep for Yamaha's YXC API found all three receivers:

| Receiver | Now | When added (2026-07-23) | MAC |
| --- | --- | --- | --- |
| RX-V6A, master bedroom | `10.0.0.7` | `10.0.0.35` | `c0:d7:aa:8e:5d:b0` |
| RX-V6A, lounge | `10.0.0.4` | `10.0.0.14` | `4c:22:f3:a4:9e:9c` |
| RX-V4A, den | `10.0.0.76` | `10.0.0.76` | `4c:22:f3:72:54:e3` |

The config entries are still titled with the addresses they were added at,
which is how we know the receivers moved rather than the audio table being
wrong. Nobody noticed because the MusicCast integration rediscovers by SSDP
and updated its own host: all three entries loaded, players polling. So the
house has had at least two silent DHCP moves besides the Core 3's three.
Integrations that dial a stored address (Control4, KNX, CoolMaster) do not
get this for free.

### `.70` is the KNX gateway, confirmed

It answers a KNXnet/IP search request as individual address `1.1.127`, MAC
`00:1e:06:4b:80:08` — a CDInnovation "Maestro Controller" gateway (web UI on
port 80), not a Weinzierl or Gira box. HA's tunnel to it was up (established
11:37:01Z after the restart, 0 errors). Because it answers search, HA's
"automatic" connection mode is available for it, which would make its
address stop mattering.

### The 13 shades: an HA core update, not the outage work

All 13 KNX covers have been `unavailable` since 11:12:28Z. The cause is in
HA's own log. Core went from `2026.8.1` to `2026.9.0` at about 11:09–11:15Z
(pre-update backup 11:08:48Z, stop 11:12:27Z, started 11:15:17Z — before the
laptop session began; whether by hand or by auto-update is not recorded).
2026.9.0's KNX cover schema no longer accepts `device_class` under `entity`,
and every one of the 13 UI-created covers carries `device_class: shade`
there, so none were set up: repair issue `entity_validation_error_cover` at
11:14:24Z, not auto-fixable; the entities still visible are restored
registry orphans. The tunnel, the gateway and the network are fine.

Fix: open each of the 13 covers in Settings → Devices & services → KNX →
entities and re-save; the form drops the stale key. Or wait for a 2026.9.x
KNX patch. Until then the shades still work through the Control4 covers and
the `cover.*_shades` groups. Worth deciding separately whether an unattended
core update is something this house should do to itself: today it took the
shades down while nobody was watching, and it is a fault class none of the
outage tooling covers.

### Follow-ups

- [x] **Re-save the 13 KNX covers** (or take the 2026.9.x patch) and confirm
  they come back. *Done the same night — by delete/create, since re-saving
  throws on 2026.9.0; see the night entry.*
- [x] **Decide on core auto-update.** *It was never on: the morning's update
  was a manual click. Nothing to change.*
- [ ] **Bezeq message** with all seven MACs; draft ready.

## 2026-09-03 (evening) — Living without Bezeq: CoolMaster self-heal, KNX to automatic

Bezeq managed one correct reservation out of two, the router is a FortiGate
we cannot log in to, and the owner does not expect more from them. So the
question became: which integrations actually break when a box takes a new
lease, and can each of those be made to follow the box instead?

| Integration | Follows a move? | Plan |
| --- | --- | --- |
| Control4 | No | Repoint self-heal — done 2026-08-23, live since this morning |
| CoolMaster | No | Repoint self-heal — **this entry** |
| KNX | No, but the gateway answers KNXnet/IP search | Switch the connection to Automatic — in progress from the laptop |
| MusicCast (3 Yamahas) | Yes, SSDP | Nothing; it already moved twice unnoticed |
| The Green itself | n/a | Nothing: the app and remote access go through Nabu Casa, only humans dial its address |

Reservations at the router stay the tidy answer where Bezeq will do them
(the short message asks for the correction, `.70` and `.90`), but nothing
above depends on it. Device-side static addresses were considered and
rejected: without router access we do not know the DHCP pool, and a static
address inside it is a collision waiting for the next lease.

### CoolMaster repoint (`ha/c4_recovery.yaml`)

`c4_repoint.py` already took `--domain`, so the bridge gets the same
machinery with no script change: `shell_command.cm_repoint` (fixed argv,
`--domain coolmaster --mac 28:3b:96:11:60:51`), `sensor.cm_ip_watch`,
`sensor.cm_configured_host`, `binary_sensor.cm_ip_drift`,
`input_datetime.cm_last_auto_repoint`, and `automation manual_cm_selfheal:`
with `cm_ip_drift_alert`, `cm_auto_repoint` and `cm_after_boot`. Two
differences from the Control4 set, both about the two repoints sharing one
house: the CoolMaster hold is 35 minutes, longer than the Control4 repoint's
30 and the reload's 27, and it stands down while `binary_sensor.c4_ip_drift`
is on. So when both boxes move on the same boot the Control4 one restarts
the house first and the CoolMaster one fires on the boot that follows —
never two rewrites racing to restart. `cm_after_boot` also forces both
sensors three minutes into every boot, the 2026-08-21 lesson applied to the
second device. Same kill switch.

Tests: `tools/test_c4_recover.py` now checks both services for templates,
both repoints for the kill switch, the 80% line, the six-hour brake, the
hold, restart-only-on-success and honest notifications, plus the ordering
guarantee between them. 6 automation ids.

Not yet on the Green: this needs a merge into the existing
`command_line:` / `template:` / `shell_command:` / `input_datetime:` keys
plus one appended block, then a restart. Next laptop session.

### Follow-ups

- [x] **Install the CoolMaster self-heal on the Green** (merge, check_config,
  restart, verify `binary_sensor.cm_ip_drift` off and both CM sensors reading
  `10.0.0.90`). *Done the same night; see the night entry.*
- [x] **KNX to Automatic** — *done the same night; see the night entry.*
- [ ] **UPS on the comms cabinet.** Still the only fix for the boot-timing
  collateral (Alexa, Cast, Eight Sleep) and now the biggest remaining item.

### Codex review on #109, addressed the same evening

Two findings, both real. (1) `cm_ip_drift_alert` had no kill-switch gate
while the block's header claimed all three automations did. Kept the alert
always-on — detection is not maintenance, and Control4's alert works the
same way — and fixed the claim; the alert's message now says whether
self-heal is on instead of promising a repoint that may be switched off.
(2) A drift that begins while the switch is off fires the timed trigger
once, into a closed switch, and is then lost; turning the switch back on
never re-evaluated it. That gap was in `c4_auto_repoint` too, since
2026-08-23. Both repoints now also trigger on the switch coming back on,
with the hold moved onto a `for:` state condition so the wait is the same
on either path. On the Green, the Control4 block installed this morning
keeps the gap until the next install replaces
`automation manual_c4_selfheal:`; the laptop hand-over now does that.

## 2026-09-03 (night) — Shades back, KNX on Automatic, CoolMaster self-heal live

All from the laptop session, in Manual permission mode after its auto mode
had refused the write step: that mode decides silently instead of asking,
so "I will approve the prompts" never got a prompt.

### The 13 shades

`knx/update_entity` — the command the entity editor itself uses — throws
`KeyError` on 2026.9.0 for an entity that failed setup: it removes the
entity before saving, and there is nothing to remove. So "re-save each
cover" was never going to work here. What did: for each cover,
`knx/delete_entity` then `knx/create_entity` from the backed-up stored
config minus `entity.device_class`, one cover proven before the other
twelve. Every re-read diffed to exactly that one key removed. All 13
reclaimed their entity_id slugs, so the `cover.*_shades` groups, the app's
entity map and recorder history are untouched; unique_ids changed
(`knx_es_01M1…`); Google / Alexa / Assist expose flags re-applied. The
repair issue `entity_validation_error_cover` still lists the old unique_ids
and does not retract itself — dismiss it in the UI. Shade test: the study
blind moved on command, twice, the KNX telegram counter advancing each
time.

### KNX connection → Automatic

Reconfigure ran through the API: flow start → connection-type menu →
`automatic`. The flow offered Automatic at all, which is the Green finding
the gateway by search. Tunnel re-established one second after submit,
`1.1.127` via Tunnel UDP, 0 of 13 covers unavailable. From now on a DHCP
move of the gateway does not matter; the `10.0.0.70` reservation Bezeq say
they made is belt-and-braces.

### CoolMaster self-heal installed

Same route as the morning: backup (byte-identical to the morning's write,
so nothing had drifted in between), five insertions plus one appended
block, 271 lines added and none removed, every one verbatim from the repo
at `53a082a`, PyYAML assertions, read-back exact (40531 bytes),
`check_config` valid, one restart, API back in 31 s. After: `sensor.cm_ip_watch`
= `sensor.cm_configured_host` = `10.0.0.90`, drift off, all six automations
present once and on, `cm_after_boot` fired on that start and ended
silently, 0 of 16 coolmaster climate entities unavailable, Control4 0 of
178, KNX 0 of 13, kill switch still on.

Installed from `53a082a`, which predates the Codex fix in `f25550a`: both
repoints on the Green still lose a drift that began while the kill switch
was off. Part 3b of the laptop hand-over replaces both automation blocks;
one more restart.

Core updates, settled: Core and OS auto-update are off, only the Supervisor
updates itself. This morning's 2026.8.1 → 2026.9.0 was a manual click.

### Where this leaves the house

| Box | Follows a DHCP move? | Since |
| --- | --- | --- |
| Control4 Core 3 | Yes — repoint self-heal, plus Bezeq's reservation | 2026-09-03 morning |
| CoolMaster bridge | Yes — repoint self-heal | 2026-09-03 evening |
| KNX gateway | Yes — HA finds it by search | 2026-09-03 evening |
| Yamahas | Yes — MusicCast rediscovers by SSDP | always |
| The Green | Address does not matter; app and remote access use Nabu Casa | — |

None of it depends on Bezeq. The boot-timing collateral (Alexa, Cast, Eight
Sleep) is untouched by any of this; the UPS is what covers that.

### Follow-ups

- [x] **Part 3b** — replace both automation blocks from `f25550a` (or main
  once #110 merges), restart, verify. Closes the kill-switch gap on the Green.
  *Written, config-checked and restarted the same afternoon; the
  post-restart verification is the owner's — see below.*
- [x] **Part 4** — DHCP DISCOVER check of Bezeq's reservations. The line that
  matters is what the router offers the wrong MAC `f8:3b:03:d4:19:20`.
  *Done: it offers `.51`. The bad entry is gone. See below.*
- [ ] **Verify Part 3b from the app**: Settings → Automations shows six
  entries, all on; `input_boolean.c4_self_heal` on; no "did not come back"
  notification on the phone.
- [ ] **Dismiss the stale KNX repair issue.**
- [ ] **Check the 13 covers' area and name assignments** survived the
  delete/create — the report confirmed expose flags, not areas.
- [ ] **Revoke the `laptop-claude` token** once Part 3b is done.
- [ ] **UPS on the comms cabinet.** Now the only item on this list that
  changes what the house does in a power cut.

### Part 3b and Part 4, later the same afternoon

**Part 3b.** Both automation blocks replaced on the Green from `f25550a`.
The diff was six hunks, all inside the two blocks, and the new file was
exactly the Green's first 442 lines (the house's own `command_line:` and
`template:` additions included) followed by repo lines 194–699 verbatim.
Read-back matched, `check_config` valid, restart issued. The laptop session
was on an overloaded API by then and its post-restart verification never
arrived, so that check is the owner's: six automations on, kill switch on,
no "did not come back" notification. Nothing about the write itself is in
doubt — every gate before the restart passed.

**Part 4.** Six DHCP DISCOVERs from the laptop (`en8`), one per MAC, no
REQUEST ever sent, all answered by `10.0.0.138`:

| Probe | MAC | Offered |
| --- | --- | --- |
| RANDOM (never seen) | `02:00:5e:aa:bb:01` | `10.0.0.44` |
| BOGUS (Bezeq's first, wrong entry) | `f8:3b:03:d4:19:20` | `10.0.0.51` |
| Green | `20:f8:3b:03:d4:19` | `10.0.0.69` |
| KNX gateway | `00:1e:06:4b:80:08` | `10.0.0.70` |
| CoolMaster | `28:3b:96:11:60:51` | `10.0.0.90` |
| Core 3 | `00:0f:ff:9f:3b:44` | `10.0.0.38` |

The wrong entry is gone: the bogus MAC gets an ordinary pool address, not
`.69`. The four real devices are offered exactly their addresses, which is
what reservations would do and also what their existing leases would do —
consistent with Bezeq's claim, not proof of it; proof is a lease turnover
or a screenshot of their table. The pool hands new devices `.44` and `.51`,
in among the fixed addresses, which is why pinning addresses on the
devices themselves was rejected.

### Day's end

Three outages taught the house two faults; today it learned to fix both
without a person, for every box that cannot follow a DHCP move, and the
one dependency on the ISP that remained was checked from inside. What a
power cut does now: the Core 3 and the CoolMaster come back on their own
addresses or get repointed; the shades' gateway is found by search; the
Yamahas follow themselves. Still true: none of this covers the boot-timing
collateral (Alexa, Cast, Eight Sleep), and the next real outage is the
test that counts.
## 2026-09-04 — TV follower: the off goes through Control4's Room Off; a breaker

### Reading the three 2026-08-30 rounds together

- Samsung-direct `media_player.turn_off` reaches the TV (screen flashes)
  and the panel comes back on. The held power press (#105, reverted)
  changed nothing on the off side.
- After #105 the LIFT oscillated for ~4–5 min on an opening. Nothing in
  the follower has ever commanded the lift relay — it only addresses TV
  entities — so that oscillation was Control4 reacting to TV power events
  with residual TV↔lift programming of its own.
- Together: Control4 still owns the TV's power in that room (the TV is a
  source of the `media_player.master_bedroom` zone — "Smart TV", per
  AUDIO_SYSTEM.md). Turning the Samsung off over the network fights the
  room's active state; the historical off — what the original lift
  programming did — was Control4's Room Off.

### Change (TV follower: Room Off + breaker)

- OFF now = `turn_off` on the Control4 zone `media_player.master_bedroom`
  (Room Off; the zone advertises `turn_off`, AUDIO_SYSTEM.md quirks
  table), through the typed command layer — no new service passthrough.
  `LIFTWATCH_OFF_ENTITY` overrides (Samsung entity = old behavior). The
  ON stays the Samsung network `turn_on`, which has worked every time.
  The TV's own entity remains the truth for "does the panel read on?".
- CIRCUIT BREAKER: six lift edges inside five minutes trips it — no
  commands for ten minutes, one `lift_breaker_trip` audit row, baseline
  tracking continues. Whatever the loop's real cause, the follower is
  provably not a link in it.
- Scheduler order: the follower now ticks BEFORE Sleep sense, so at
  bedtime Room Off lands before the sleep watcher (arming on the same
  stowed lift) starts the noise, not after. (Sleep sense would have
  retried an early death anyway; this removes the collision.)
- Audit rows carry `via` (the entity commanded), so Activity shows which
  path each attempt took.

### Verify on site — watch the LIFT as much as the TV

- [ ] Raise the lift with the TV playing: Room Off within ~35s; TV
  powers down; the lift does NOT move again. Activity: `lift_tv_off`
  with `via: media_player.master_bedroom`.
- [ ] Lower it: TV on (unchanged path). Lift does not move again.
- [ ] If the lift ever oscillates, Activity should show a
  `lift_breaker_trip` row within three cycles, and the follower goes
  quiet for ten minutes. If the lift keeps oscillating with the follower
  quiet — or with it paused on the Automations card — the loop is
  entirely inside Control4, and that is where it must be fixed.
- [ ] If Room Off does NOT power the TV down: the C4 room's TV driver
  isn't controlling power (IR emitter / IP driver) — a dealer question,
  and the strongest evidence yet that the C4 side needs repair.

## 2026-09-04 — TV follower round four: Room Off did nothing; one Samsung off per stow

### Owner report

With the Room Off build live: the TV does not go off when the lift rises.

### What that tells us

- Control4's Room Off is a no-op here — and in hindsight had to be:
  Control4 only powers down what it believes is on, and the follower's
  ON goes straight to the Samsung over the network, so the room was
  never "on" in Control4's eyes. (It also points at the ORIGINAL
  breakage: if Control4's own Samsung driver lost its authorization to
  the TV, C4's lift programming would stop moving the TV in either
  direction while still reacting to the TV's power events — exactly the
  2026-08-30 oscillation. Dealer/Composer question, still open.)
- The Samsung network path is therefore the only one proven to reach
  the TV (ON works every time; the OFF is received — the screen flashes).
  The open question is why one network off produces a flash instead of
  a shutdown, and there are two candidates the app cannot distinguish:
  (a) our own enforcement retries — a power key is a TOGGLE, and a retry
  against an integration state that lags could relight the panel;
  (b) the TV being held on locally, almost always HDMI-CEC ("Anynet+"):
  a connected source re-waking it the instant it goes to standby.

### Change

- OFF default back to the Samsung entity (`LIFTWATCH_OFF_ENTITY`, Room
  Off stays available for when the ON also goes through Control4).
- `LIFTWATCH_OFF_ATTEMPTS` (1–3, default **1**): exactly one off command
  per stow, no retries, nothing to Control4. This makes the next lift
  raise the isolating experiment for (a) vs (b). `3` restores the
  still-reads-on enforcement (the restart-hole cover) once the TV is
  proven to honor a single off.
- Breaker and scheduler order unchanged.

### Verify on site

- [ ] Raise the lift with the TV playing, watch for ~90s. Exactly one
  `lift_tv_off` in Activity (`via: media_player.55_qled`, attempt 1).
  - TV goes off and STAYS off → (a): the retries were the culprit. Done;
    leave `LIFTWATCH_OFF_ATTEMPTS` at 1.
  - Single flash, stays on → (b): the TV is held on locally. Next step is
    ON THE TV, not in the app: Settings → General → External Device
    Manager → Anynet+ (HDMI-CEC) → OFF, then repeat the test. If that
    fixes it, nothing else changes; if not, try in HA Developer Tools →
    Actions: `remote.send_command` on `remote.55_qled` with
    `command: KEY_POWEROFF` (discrete off) — if THAT works, the app can
    be pointed at it deliberately (with the lift watched, per the #105
    lesson).

## 2026-09-04 — TV follower round five: it was the Cast receiver all along

### The owner's photo

A single Samsung off didn't do it either — and the TV comes on to the
**Home Assistant Cast idle screen** (blue, HA logo, device icons).

### What that means

`media_player.55_qled` is the TV's **Google Cast receiver**, not the
Samsung's TV control. Its feature bits (turn_on/off, play_media, stop,
browse — 152461) are the Cast integration's signature, and the discovered
*Samsung TV* integration was deliberately skipped at commissioning
(2026-07-16 entry) while Google Cast was set up later. So:

- Cast "on" launches the receiver and HDMI-CEC wakes the TV onto it —
  which is why lowering works and lands on the HA screen.
- Cast "off" merely quits the cast app. It cannot power a TV down. Every
  off so far — plain, retried, held-key (which fell back to the same
  thing, the remote entity being absent), Room Off, single — was the
  wrong lever. The rounds two through four diagnoses stand corrected:
  nothing was "fighting" the Samsung; the Samsung was never addressed.
- Consequently the 2026-08-30 lift oscillation was NOT caused by the
  follower's commands (a cast quit each time). Whatever moved the lift is
  Control4's own, and stays an open C4 question.

### Change (PR: LIFTWATCH_TV_ENTITY)

`LIFTWATCH_TV_ENTITY` names the Samsung TV integration's media_player
once it exists. It becomes the OFF target and the power TRUTH (the Cast
entity only knows whether it is casting). If the entity isn't in the
entity map yet, the follower synthesizes a minimal media_player device
for it (env-named server-side entity, same trust as
`WHITENOISE_MEDIA_ENTITY`; the typed command layer still gates it). The
ON stays on the Cast receiver by design — the household likes landing on
that screen. No behavior change until the variable is set.

### To do on site (~5 min)

- [ ] HA → Settings → Devices & services → the discovered **Samsung TV**
  card (or Add integration → *Samsung Smart TV*) → Configure; accept the
  "Allow" prompt on the TV (lift down, TV on).
- [ ] Note the new entity id (the device's media_player). Set
  `LIFTWATCH_TV_ENTITY=<that id>` on Railway — or hand it over to be
  baked into the entity map as the default.
- [ ] Raise the lift: `lift_tv_off` via the new entity, TV powers down.

## 2026-09-04 — TV follower: self-configuring, so the house has one step left

Follow-up to round five. Two of the three remaining on-site steps were
app-side chores, so the app now does them:

- **State file on the volume by default.** `storePath()` prefers
  `/data/liftwatch.json` whenever the volume is mounted; `LIFTWATCH_PATH`
  is now an override, not a requirement. (The owner noticed the Cast
  "flash" stopped after some rollback — most likely every recent test
  came minutes after a deploy, and a deploy wiped the baseline, so the
  first raise sent nothing at all.)
- **The TV's own entity is discovered.** While nothing names it, the tick
  reads HA's states at most every five minutes and looks for a
  media_player that is not the Cast receiver, is named for this TV
  ("55 … QLED"), and advertises turn_off + select_source — the Samsung TV
  integration's signature. Found once, it is remembered in the state file
  (`tvPower`), audited (`lift_tv_power_found`), and becomes the off
  target and the power truth. Forgotten again if HA stops having it.
  `LIFTWATCH_TV_ENTITY` still pins one explicitly.
- **The Automations card says what is missing.** Until the entity
  exists, the TV follower card explains that the off cannot work yet and
  names the integration to add.

### The one step only the house can do

- [ ] HA → Settings → Devices & services → the discovered **Samsung TV**
  card (or Add integration → *Samsung Smart TV*) → Configure; with the
  lift down and the TV on, accept the "Allow" prompt on the TV. Within
  five minutes the card flips to the full description and Activity shows
  `lift_tv_power_found`; the next raise sends `lift_tv_off` via that
  entity and the TV powers down.

### Addendum (same day): the house has two 55" QLEDs

HA's Discovered list shows two Samsung Smart TVs, both named
`55" QLED` (QE55Q70DATXSQ and QE55Q60DAUXSQ), so name-based discovery is
ambiguous. The follower now never guesses between several matches: it
lists them, the Automations card asks "which one is on the lift?", and
the owner's pick (validated against the scan's own list, audited as
`liftwatch_tv_pick`) becomes the TV. Until picked, the off still goes to
the Cast receiver (harmless). To tell the two apart from the TV itself:
Settings → Support → About This TV shows the model code.

## 2026-09-04 — RESOLVED: the TV follows the lift again

The owner added the Samsung TV integration for the bedroom set — device
name **Master Bedroom Lift TV** (QE55Q70DATXSQ; the second discovered
55" QLED, QE55Q60DAUXSQ, deliberately not added) — the follower discovered
it on its next scan, and the first raise afterwards powered the TV down.
Lowering still lands on the HA Cast screen, which the household likes.

### What it took, in one paragraph (for the next reader)

The lift relay side was right from day one (`light.knx_switch_mbr_tv_lift`,
Sleep sense's own signal). The TV side was wrong for five rounds because
`media_player.55_qled` — the only bedroom TV entity HA had, discovered
as Google Cast in July while the Samsung TV integration was skipped — is
the TV's Cast receiver: it can wake the TV (HDMI-CEC) but its "off" only
quits the cast. Everything tried against it (retries, a held power key,
Control4 Room Off, a single clean off) was the wrong lever, and every
"Control4 still owns the TV" theory in the 2026-08-30 / 2026-09-04
entries above is superseded by that fact. The lift oscillation of
2026-08-30 was never caused by this rule (a cast quit each time) and
remains a Control4-side question. What finally mattered: the owner's
photo of the HA Cast idle screen.

### What is in place now

- `lib/liftwatch`: ON via the Cast receiver (edge); OFF via the Samsung
  entity (one command per stow by default, `LIFTWATCH_OFF_ATTEMPTS`
  up to 3 with still-reads-on enforcement); the Samsung entity is the
  power truth; discovered automatically (a pick on the Automations card
  if several TVs match; `LIFTWATCH_TV_ENTITY` pins one); circuit breaker
  on six lift edges in five minutes; state on the `/data` volume by
  default; the follower ticks before Sleep sense.
- Automations card "TV follower — bedroom lift" with a pause toggle;
  `GET|POST /api/liftwatch` (API_CONTRACT); Railway variables all
  optional (DEPLOY_RAILWAY table); the two-entity fact recorded in
  AUDIO_SYSTEM.md and the expansion doc.

### Follow-ups

- [ ] Next inventory/entity-map refresh (`tools/build_entity_map.py`
  from a fresh HA export): the new Samsung entity will appear — keep it
  hidden in the Master Bedroom like `media_player.55_qled` (the follower
  drives it; no card yet). Discovery keeps working either way.
- [ ] Control4: whatever moved the lift on its own on 2026-08-30 is still
  in the Director's programming, as is the dead original TV↔lift link —
  a dealer/Composer clean-up when convenient. Not urgent while the app
  owns the rule.
- [ ] The second 55" QLED sits in HA's Discovered list; Ignore it there
  if the card annoys, or add it when a card for that room is wanted.

## 2026-09-09 — The Dining Frames are in HA; mapped from a screenshot

The owner asked where the three Samsung Frame screens in the Dining area
were. Nothing in the repo knew them: the inventory is the frozen July
snapshot, and the entity map had no Dining media device at all. The
owner's screenshot of HA → Settings → Devices & services → Samsung TV
settled it — the integration now holds six Frames, each with 2 entities
(media_player + remote):

| Config entry | Device (area) | Model |
|---|---|---|
| Left 32 | **Dining Left** (Dining) | QE32LS03CBUXIL, 32" |
| Middle 32 | **Dining Middle** (Dining) | QE32LS03CBUXIL, 32" |
| Right 32 | **Dining Right** (Dining) | QE32LS03CBUXIL, 32" |
| Den TV | Den TV (Den, 4 entities) | QE75LS03DAUXSQ, 75" |
| Lounge TV | Lounge TV (Lounge) | QE85LS03DAUXSQ, 85" |
| TV in master bedroom wall | (Master Bedroom) | QE43LS03BGUXSQ, 43" |

### What changed

- `data/entity_map.json` (+ `web/data/`): three rows appended at the end,
  room Dining, floor 6, group Media — `media_player.dining_left`,
  `media_player.dining_middle`, `media_player.dining_right`. They get the
  standard MediaCard (power, volume, source chips from the TV's own
  `source_list`) like every other media_player.
- **`entity_aliases`** (new optional map field): the screenshot shows the
  devices renamed from "Left 32" → "Dining Left", but not whether HA's
  "rename entity ids too?" was accepted, so each row also lists
  `media_player.left_32` etc. `reconcileEntityIds` (lib/registry) runs on
  every home snapshot: a device whose mapped id is missing from HA's
  states while an alias is present switches to the alias (logged once,
  `[registry] entity id settled`), and all later commands/audits use it.
  Neither id present = untouched (an outage, not a rename).

### Follow-ups

- [x] ~~First home load after deploy: check the deploy log for
  `entity id settled` lines~~ — moot: neither id existed (2026-09-10
  below). The map now carries the ids HA actually has.
- [x] ~~Map the Den, Lounge and master-bedroom-wall Frames when cards for
  those rooms are wanted (same recipe; get the entity ids from the
  device page, or run `tools/export_inventory.py` from the house LAN).~~
  Den and Lounge 2026-09-10; the wall Frame 2026-09-24 (below), as a plain
  media card and deliberately not an art frame.
- [ ] The Den TV's 4 entities suggest its soundbar/`dlna_dmr` pair — check
  before mapping it that the media_player chosen is the TV, not the bar.

## 2026-09-10 — The Dining Frames, for real: ids settled, turn_on made an intent

Driven from HA's own Developer tools (Actions in YAML mode, then States),
over the Nabu Casa URL, with the owner away from the screens.

### What HA actually has

Neither of the 2026-09-09 guesses exists. `media_player.dining_left|
middle|right` match nothing, and of the `*_32` form only `left_32` and
`right_32` exist — and they are not the Samsung TV integration. The three
Frames are:

| Device (area Dining) | media_player | remote | Companion entity |
|---|---|---|---|
| Dining Left | `media_player.left_32_qe32ls03cbuxil` | `remote.left_32_qe32ls03cbuxil` | `media_player.left_32` |
| Dining Middle | `media_player.middle_32_qe32ls03cbuxil` | `remote.middle_32_qe32ls03cbuxil` | `media_player.dining_dinning_middle` (sic) |
| Dining Right | `media_player.right_32_qe32ls03cbuxil` | `remote.right_32_qe32ls03cbuxil` | `media_player.right_32` |

The `_qe32ls03cbuxil` entities are the Samsung TV integration's (device
name Dining Left/Middle/Right, `device_class: tv`, `source_list: TV, HDMI`,
`supported_features 24509` — TURN_ON included, so the MAC is known and
turn_on is Wake-on-LAN). The companion entities (devices "Left 32",
"Right 32", "Dinning Middle"; `sound_mode_list: FactoryDefaults`, shuffle /
repeat, features 217663) belong to a second integration's view of the same
sets; they read `idle` while the TV is up and drop to `unavailable` the
moment it powers down, so they are not a control path.

### What the screens did

| Step | Left | Middle | Right |
|---|---|---|---|
| `media_player.turn_off` (all three) | off within 15 s | off within 15 s | off within 15 s |
| `media_player.turn_on` #1, +45 s | **on** | off | off |
| `media_player.turn_on` #2, +40 s | on | **on** | off |

turn_off is reliable. turn_on is one magic packet over Wi-Fi and lands
maybe half the time — exactly the KNX dimmer symptom of 2026-07-30, on a
different bus. The right screen never woke in two tries; whether a third
packet, a longer wait, or an HDMI-CEC / SmartThings path would have done it
is untested (the owner was not on site to look at the panel).

### What changed

- `data/entity_map.json` (+ `web/data/`): the three rows now carry the
  `_qe32ls03cbuxil` ids. `entity_aliases` dropped from them (nothing to
  alias; the companion entities are a different integration and must not
  be settled onto). New optional row field **`retry_power: true`** on all
  three.
- **`retry_power` → `retryPolicy` (lib/knxLights)**: the KNX light belt is
  now a policy the command route asks for on every command. Lights keep
  their timings (3 sends, 4.2 s apart, 16 s window, level-aware read).
  A flagged media player's turn_on/turn_off gets TV timings — 3 sends,
  7 s apart, 30 s window — and `mediaAgrees`: awake is anything but
  off/standby (unavailable and unknown prove nothing), asleep is off or
  standby. Same claim/stand-down rules, same `(unverified)` audit mark,
  same "didn't answer — try again" on the card.
- The alias machinery (`reconcileEntityIds`) stays, unused by any row, for
  the next device mapped from a screenshot.

### On-site test, same morning (owner at the screens, app open)

All three powered off and on from their cards on harakevet.app (the
Railway deploy of PR #120), owner watching the panels.

| Card tap | Left | Middle | Right | Audit line |
|---|---|---|---|---|
| Off | off | off | off | all three `ok: false` "This operation was aborted", ~5.2 s |
| On | on, `reasserted: 1`, 10.3 s | on, `reasserted: 1`, 9.9 s | **off (unverified)**, `reasserted: 2`, 30.5 s | card: "didn't answer — try again" |

- **The retry belt works.** Both screens that ignored the first packet got
  a second one 7 s later without anyone tapping twice, and came up.
- **The off was a false failure.** Every Frame off was logged as failed
  and never verified, yet the screens obeyed. The Samsung TV integration
  turns a Frame off with a *held* power key (a short press only toggles
  art mode) — a 3 s hold inside HA's service handler — and the app's HA
  adapter aborts every call at 5 s. Fixed the same morning: `callService`
  takes a `timeoutMs`, and a `retry_power` device's power sends use
  `SLOW_SERVICE_TIMEOUT_MS` (12 s, past HA's own 10 s cap) so HA's answer
  is what gets recorded. Lights and everything else keep the 5 s.
- **The companion entities are DLNA.** HA's device list shows them under
  DLNA Digital Media Renderer (devices "Left 32", "Right 32", "Dinning
  Middle"), linked to the Samsung TV devices. Not a control path; they
  drop to `unavailable` the moment a set powers down.
- **Right does not wake on magic packets at all.** Its HA device page
  shows MAC `94:E6:BA:F1:BF:FE`; a broadcast ping from the Mac on the LAN
  found that MAC at **10.0.0.24**, answering ping while the set was "off",
  so it is in network standby with the right address on file. From the
  Mac: one magic packet unicast to 10.0.0.24 (ports 9 and 7) — nothing;
  a 10 s burst of 150 packets, unicast + subnet broadcast + limited
  broadcast, ports 9 and 7 — nothing. A second off/on cycle from the card
  after the set had been switched on at the panel: off obeyed, on ignored
  three more packets. The owner checked the set's own menu (Connection →
  Network → Expert Settings): **Power On with Mobile was already On**,
  and the set is on **Wi‑Fi**. So the address is right, the packets
  arrive, the wake feature is enabled, and the set still ignores them:
  Samsung's wake-over-Wi‑Fi simply does not work on this unit, while the
  other two (network path unconfirmed) wake on the second packet.

### Follow-ups

- [ ] **Right Frame needs a different wake path** — in progress, see the
  SmartThings section below. (Ethernet ruled out as the explanation:
  Middle is on Wi‑Fi too and wakes on the second packet.)
- [ ] The HA Settings badge went 1 → 4 during the test — three new
  repairs/notifications appeared as the sets cycled. Not investigated.
- [ ] Rename the "Dinning Middle" DLNA device in HA (typo), or remove the
  three DLNA renderers to stop the `unavailable` noise.

## 2026-09-10 — SmartThings linked to HA; its media players blocked by an HA bug

Why: the right Frame ignores every magic packet (above), and the forums'
one working alternative for a Wi‑Fi Samsung set is SmartThings' cloud
standby channel. Plan: `wake_entity` on the map row — first send stays
the local Wake-on-LAN, every re-assert goes through the SmartThings
media_player's turn_on (lib/knxLights `reassertCall`, same escalation
shape as the dimmers' explicit level). Code and tests are in.

### Linking (owner at the Mac)

HA → Settings → Devices & services → SmartThings → Add account. The
external step is a three-hop chain: account-link.nabucasa.com →
api.smartthings.com/oauth/authorize → account.samsung.com sign-in →
account.smartthings.com/ssoCallback → back through Nabu Casa to HA. Two
gotchas cost us three attempts:

- Samsung's sign-in page **always** asks for the password again, even
  with a live Samsung session in the same browser.
- The chain must run in **one browser**: opening only the
  account.samsung.com hop in a different browser signs in fine but then
  `ssoCallback` fails with "An unexpected error occurred" (Reference IDs
  b94aa7ce…, c265026f…) because the SmartThings cookie from the hop before
  it is missing. The `state` parameter carries the api.smartthings.com
  authorize URL base64-encoded after a 64-hex prefix, so the second hop
  can be reconstructed and the chain restarted from there.

Linked as location **My home**. HA created 14 devices / 71 entities —
sensors (energy, power, TV channel) and the Frames' light/sound sensor
sub-devices — and assigned the Frames to HA's **Dining** area. Entity ids are
prefixed `living_room_` from SmartThings' own room label
(`sensor.living_room_right_32_tv_channel_name` = `art`, which is the
art-mode tell).

### No media players — an HA bug, not a capability gap

`system_log`: *"Error while setting up smartthings platform for
media_player: argument of type 'NoneType' is not a container or
iterable"*. The platform sets up every device in one pass
(`media_player.py` `async_setup_entry`), and `_determine_features` does
`"play" in playback_commands` unguarded. One device in the account,
**"Samsung TV 3072"** (no model, every attribute `null` — an old set that
is gone), returns `supportedPlaybackCommands: null`, the comprehension
throws, and *no* TV gets a media_player — not the Frames, not the Lounge
or Den TV either. Diagnostics confirm the Frames themselves are fine:
`audioMute`/`audioVolume`/`switch`/`mediaPlayback` present,
`supportsPowerOnByOcf: true` on all three, nothing relevant in
`custom.disabledCapabilities`.

Workaround: remove "Samsung TV 3072" from the SmartThings account (the
phone app; my.smartthings.com is a beta dashboard that neither lists it
nor deletes), then reload the SmartThings entry. Worth an upstream issue:
guard `playback_commands` (and the other `get_attribute_value` reads)
against `None` so one dead device cannot take the platform down.

### Unblocked, and the cloud wake proven

The owner deleted "Samsung TV 3072" in the SmartThings app; a reload of
the SmartThings entry then created the media players:
`media_player.living_room_left_32`, `…_middle_32`, `…_right_32` (plus
Lounge TV, Den TV, and the four offline/other sets).

Proof, driven from HA's frontend with the right Frame as the subject:

| Step | Samsung TV entity | SmartThings entity |
|---|---|---|
| `turn_off` on `media_player.right_32_qe32ls03cbuxil` | off within 20 s | off |
| `turn_on` on `media_player.living_room_right_32` | **on within 10 s** | on; `tv_channel_name` = art |

The set that ignored single packets, unicast, and a 150-packet burst all
morning woke on the first cloud command, into art mode.

### What changed

- `data/entity_map.json` (+ `web/data/`): `wake_entity` on all three
  Frame rows → their `media_player.living_room_*_32`.
- **`wake_entity` → `wakeEntityId`** (lib/registry) and
  `reassertCall` (lib/knxLights): attempt 0 of a turn_on is still the
  Samsung TV entity's own Wake-on-LAN (local, works with the internet
  down); every re-assert (7 s later, then again) goes through the wake
  entity's turn_on instead. turn_off, the read-back and the card's state
  stay on the Samsung TV entity. Same shape as the dimmers' explicit-level
  escalation and the lift TV's Cast-for-ON / Samsung-for-OFF split.
  Expected from the card: Left/Middle on the first or second send, Right
  on the second (~7 s + boot).

### Follow-ups

- [x] Retested from the card once Railway had the deploy (06:40Z):
  Right `turn_off` → off in 8.2 s (no more false "aborted"); Right
  `turn_on` → **on, `reasserted: 1`, 17.4 s** — the magic packet at 0 s
  ignored as always, the SmartThings re-assert at 7 s, the set up ten
  seconds later. A cycle a few minutes earlier, while the previous deploy
  was still live, had also woken it (`reasserted: 2`, 19 s), so the set
  is not entirely deaf to WoL after a recent cloud wake — but the cloud
  path is the one that is reliable. Left and Middle unchanged.
- [x] ~~HA area "Living room"~~ — checked: the assign dialog put the
  SmartThings Frames and their sensor sub-devices in **Dining** (Lounge
  TV in Lounge, Den TV in Den); no stray area exists. Only the entity ids
  carry a `living_room_` prefix, from SmartThings' own room label.
- [ ] File the `None` guard bug against home-assistant/core (smartthings
  media_player `_determine_features`: `"play" in playback_commands` with
  `supportedPlaybackCommands: null` on a dead device takes the whole
  platform down).

## 2026-09-10 — Picture Frames follow Night and Morning; Den and Lounge TVs mapped

Owner's brief: the Frames are photo frames. All five — the three Dining
32" sets plus the Den TV and the Lounge TV, which show art whenever
nobody is watching them — go dark in Night mode and come back on, as art,
in Day mode. Refinements (home/away, "only when not being watched", the
floor 6 all-lights-off keypad) deliberately deferred until the owner has
lived with the simple rule.

### The morning's proof, all three in turn from the app

| Frame | Off | On | Mode after |
|---|---|---|---|
| Left | off in 7.8 s | on in 3.6 s, first packet | art |
| Middle | off in 7.8 s | on in 3.6 s, first packet | art |
| Right | off in 8.2 s | on in 11.3 s, one re-assert via SmartThings | art |

"Mode after" is SmartThings' `tvChannelName` (HA:
`sensor.living_room_*_32_tv_channel_name`), the same field the SmartThings
app labels "Art Mode". It only changes when the mode changes, which is why
it read `art` with a 06:30 timestamp all morning: the sets never left art,
power cycles included. Every wake this house has seen lands in art, so
"on as art" is just "on". An Art-API adapter (force art, choose photos) is
not needed for this rule; parked.

### What "Night mode" and "Day mode" are

Not app scenes. `light.knx_switch_all_house_night` and
`light.knx_switch_all_house_morning` are KNX scene switches (map category
`scene_switch`, group Scenes) — the app's Night / Morning buttons send them
`turn_on`. Their HA state is not a mode: 7-day history shows Night flip on
at 19:17 on 09-03 and never return to off; both have read `on` since. So
the only usable signal is the press itself.

### What changed

- **`art_frame`** map flag (→ `Device.artFrame`) on the three Dining rows
  and two new rows: **Lounge TV** (`media_player.lounge_tv_qe85ls03dauxsq`,
  `retry_power`, `wake_entity: media_player.living_room_lounge_tv`, Lounge,
  floor 6) and **Den TV** (`media_player.den_den_tv` — the SmartThings
  entity, see below — `retry_power`, Den, floor 5). Both get the standard
  MediaCard in their rooms.
- **lib/artframes**: `artFrameFollow(device, cmd)` — a `turn_on` to the
  Night switch means Frames `turn_off`, to the Morning switch means
  Frames `turn_on`; nothing else moves them. `artFrames()` = the flagged
  rows.
- **lib/execute `followArtFrames`**: fans the follow command across the
  Frames and writes one audit line (`system:artframes`,
  `frames_turn_off` / `frames_turn_on`, targets + failures). Hooked in the
  command route right after a press is accepted, and in `executeAction`'s
  device branch, so an automation step that presses Night at 23:00 darkens
  the Frames too.
- **lib/execute `executeOnDevice`**: the batch path has no read-back, so a
  Frame's `turn_on` now sends the local packet *and* the cloud wake
  (`wake_entity`) together, and a `retry_power` device's sends use the
  slow HA timeout. The interactive route keeps escalating instead.
- Tests: `artframes.test.ts`, `execute.frames.test.ts` (450 pass).

### Den TV: reachable from the LAN, not from HA

`media_player.den_tv_qe75ls03dauxsq` (Samsung TV integration, host
10.0.0.3, MAC bc:45:5b:b5:6c:b0) has read `unavailable` since 2026-09-04
14:22Z. The IP is right: the Mac finds that MAC at 10.0.0.3 and the set
answers `https://10.0.0.3:8002/api/v2/` (PowerState on, FrameTVSupport
true). A reload of the entry did not help; HA's log shows it failing to
connect to 10.0.0.3 on 8009 (Cast) and 9197 (DLNA) as well, so HA (Green,
10.0.0.69) cannot reach that host at all while a laptop on the same /24
can. Mapped through SmartThings for now (cloud on/off, art state), with
the Samsung entity to be swapped back once the path is found.

### Not seen: the wall keypad

A Night press on a KNX keypad bypasses the app, and the switch's HA state
does not change, so the Frames do not follow it. Catching that needs the
KNX bus event (`knx_event` on the scene group address) → an HA automation
that presses the app's hook, or reads of the scene GA. First refinement
if the owner uses the keypad more than the app.

### Follow-ups

- [ ] Live check after deploy: press Morning and Night in the app (owner's
  call — they switch the house lights) and read `system:artframes` in the
  activity log; Den TV's SmartThings off/on is unproven.
- [ ] Why can HA not reach 10.0.0.3? Check the FortiGate for an isolation
  rule or a stale ARP/lease for that address; then swap Den TV's row back
  to the Samsung entity with `wake_entity: media_player.den_den_tv`.
- [x] Wall-keypad presses (above) — relayed by HA since 2026-09-16 (entry below).
- [x] "Not while being watched" — added the same afternoon (below).
- [ ] Refinements the owner asked to defer: home/away gating, the floor 6
  all-lights-off keypad, the bedroom-wall Frame. (The wall Frame got a
  plain media card on 2026-09-24 but is still deliberately outside every
  sweep — its own handling is the deferred part.)

### Same day — a Night press spares a set that is showing television

Owner: "on a Night press, a Den or Lounge set that is not in art mode is
left alone." How the house knows: SmartThings' `tvChannelName` — `art` in
art mode, the channel or input name when the set is used as a television
(`sensor.den_den_tv_tv_channel_name`,
`sensor.living_room_lounge_tv_tv_channel_name`). Named on the two rows as
**`art_mode_entity`**; the Dining sets have none (never televisions).
`followArtFrames` takes one bulk state read on a Night press and
`spareWatched` (lib/artframes) drops any Frame whose sensor reads
something other than art. Only positive evidence spares: an unavailable
or unknown sensor, or a failed read, darkens the set as before — a missing
signal must never leave a Frame lit all night. The audit line lists
`spared`. Morning is unchanged: turning on a set that is on changes
nothing. The "abandoned for hours with the receiver off" tail discussed
was not asked for and is not in.

## 2026-09-10 — Den TV experiment: out of art via SmartThings, back via the Frame's local Art API

Owner next to the Den TV (QE75LS03DAUXSQ, 10.0.0.3). Question: can the
house put a Frame into television mode at one time and back into art at
another? Yes — and the experiment also showed a limit of the sensor the
"being watched" rule relies on.

| Step | Channel | What happened | Owner saw |
|---|---|---|---|
| `art().get_artmode()` from the Mac (`samsungtvws` 3.0.5, port 8002, name "HomeApp") | local Art API | "Allow" prompt on the set; then `artmode: on`, current artwork `MY_F0043` (category `myphoto`, matte `shadowbox_polar`) | the prompt, art unchanged |
| `media_player.select_source hdmi3` on `media_player.den_den_tv` | SmartThings cloud | set left art mode (local API read `artmode: off` 30 s later) | screen went dark, then **HDMI 3 "No Signal"** |
| `art().set_artmode(True)` from the Mac | local Art API | `artmode: on` within 8 s | back to the sunset |

Findings:

- **Selecting an input pulls a Frame out of art; the local Art API puts
  it back.** Both are a single call. Nothing on HDMI 3 was live, hence
  "No Signal" — the schedule the owner has in mind ("come on to TV mode
  at 19:00") needs a source that is actually on, which in this house is
  Control4's Den zone (`media_player.den`, source_list from the matrix)
  rather than a bare HDMI number.
- **The SmartThings `tvChannelName` sensor did not move.** 15 minutes of
  history: `art` throughout, while the set spent ~30 s on HDMI 3. It is a
  *tuner* channel name; an HDMI input does not change it. So the
  "spare a set that is being watched" rule (PR #125) only sees
  television watched through the built-in tuner. The authoritative signal
  is the local Art API's `get_artmode`, which nothing in the stack can
  currently call for the Den: the app runs on Railway (no LAN), and HA
  cannot reach 10.0.0.3 (open follow-up). The SmartThings `media_player`
  `source` attribute is no help either: it read `hdmi3` while in art.
- The local Art API from the Mac saved no token file — the Frame's
  art channel accepted the connection after "Allow" without one;
  `send_key` on the remote channel would.

### Follow-ups

- [ ] Decide where the local Art API lives for the house: it must be on
  the LAN, so on the Green — a small service or custom integration
  exposing `artmode` as a sensor + `set_artmode` as a service, per Frame.
  That gives the app a truthful "in art?" read for every Frame and the
  "back to art" command the schedule needs. Blocked for the Den by
  HA → 10.0.0.3 reachability.
- [ ] What feeds Den HDMI 3? (Control4 matrix output / Apple TV / cable
  box.) Needed to define "TV mode" for the schedule.
- [ ] Until the Art API sensor exists, note in the owner's mind that the
  Night sparing rule does not see HDMI viewing.

## 2026-09-11 — Jewish holidays follow Shabbat

Owner ask: the Friday-sunset and Saturday automations (lights on at
sunset, the sauna and gym lights on and off through the day, the
"Shabbat is over" offs) are exactly what a Yom Tov needs on whatever
weekday it falls — this Sunday is the second day of Rosh Hashanah. Could
the app know the Israeli holidays and run them as Friday/Saturday?

### What was built

- **Weekday substitution, not copying.** Nothing is duplicated onto
  holiday dates. The scheduler's due-check now sees an *effective*
  weekday (`lib/yomtov.ts`): a holy day reports Saturday, the day before
  it reports Friday, and every `days`-restricted step follows untouched.
  Holy days = every Saturday + the Israeli Yom Tov days + owner-added
  dates. Ordinary weeks map to themselves, so nothing changes for a
  week without a holiday.
- **The double day.** When a holy day runs into another (Rosh Hashanah's
  two days; a Shabbat into a Sunday Yom Tov; a Friday Yom Tov into
  Shabbat) the evening belongs to the next one: from an hour before
  sunset the weekday flips to Friday, so "lights on at sunset" fires and
  "Shabbat over, lights off at 20:30" stays quiet — otherwise the house
  would go dark on a Yom Tov night that nobody can undo by hand. The
  flip uses HA's real sunset; if HA is unreachable it assumes an early
  sunset (16:30) on purpose — flipping early costs a late-afternoon
  Saturday step, flipping late fires the offs into the holiday.
- **The calendar is the runtime's own.** Node's Intl Hebrew calendar
  (full ICU) gives the Hebrew date of any civil date — no library, no
  network, no key. Israel's rule (one day per festival): Rosh Hashanah
  I–II, Yom Kippur, Sukkot, Shemini Atzeret, Pesach, seventh day of
  Pesach, Shavuot. Chol ha-moed, Purim, Chanukah and fast days are
  ordinary. The 5787 dates were checked against a printed luach.
- **A card on the Automations tab**, under Time switches: "Jewish
  holidays follow Shabbat". Collapsed it says what today is doing
  ("today runs as Saturday — Rosh Hashanah II") or which holiday comes
  next; open, it lists the year with a switch per holiday and a date
  field to add a holy day by hand. Every Yom Tov is on by default
  except Yom Kippur, which starts off: the strictures match Shabbat,
  but the sauna and gym cycling through the fast is odd (owner's call,
  the same afternoon). Its switch turns it on like any other.
- First look on the iPad found the card's title squeezed to a word per
  line: the "Holidays" button reused the Home screen's `expander` style,
  which is width:100% for drill-down rows. The header is now the tap
  target itself, like an automation row.
- The next-fire hints walk the same effective weekdays (a Sunday-only
  automation now shows its next real Sunday, 27 Sep, rather than the
  holiday), and hints more than a week out name their date.

### This weekend (Rosh Hashanah 5787)

| Day | Runs as | Why |
|---|---|---|
| Fri 11 Sep | Friday | precedes a holy day, as every Friday does |
| Sat 12 Sep | Saturday by day, Friday from ~17:40 | Shabbat leading into Rosh Hashanah II |
| Sun 13 Sep | Saturday, all day and evening | the holiday; its "Shabbat over" offs replay here |
| Mon 14 Sep | Monday | ordinary |
| Sun 20 Sep | Sunday | Yom Kippur starts switched off (owner, same day): the sauna and gym stay quiet through the fast. Its switch on the card turns it on. |
| Mon 21 Sep | Monday | Yom Kippur, off by default |

Not covered: anything programmed on the Control4 or KNX side (the
"Gym AC Shabbat" KNX programme, for one) knows nothing of this — only
app automations follow the holiday.

## 2026-09-16 — The Frames did not follow the wall: Night and Morning relayed by HA

Owner: "When I turn on night mode the screens don't go off, and when I
turn on day mode they don't come on." Asked how: "I press the button on
the wall usually."

### Why

The 09-10 follower rides the app's own press (a card tap, an automation
step) and nothing else — the 09-10 entry says so under "Not seen: the
wall keypad", and defers it. A wall press is a KNX telegram on the scene
group address: Control4 acts on it, the scene switch's HA state stays
`on` (it has since 09-03), and the app never hears. No bug in what
shipped; the one path the owner actually uses was the deferred one.

### How the wall now reaches the follower

HA's own KNX tunnel sees native keypad telegrams (it is Control4-ORIGINATED
traffic it misses, knx/README.md) — so a `knx: event:` on the scene
address turns each wall press into a `knx_event`, an HA automation relays
it to the app, and the app runs the follower it already has.

- **`ha/artframes_keypad.yaml`** (new; install walk in `ha/README.md`):
  `knx: event:` for the Night/Morning group address(es); a `rest_command`
  that POSTs `{ press, source }` to the app with an `x-hook-key` header;
  the automation, whose `variables:` hold the four things to capture (two
  addresses, two payloads — the header explains the two shapes a keypad
  scene takes: 1-bit per button, or one scene address with a scene number
  per button). Payload matching is on the raw value, so no DPT has to be
  guessed before the capture.
- **`POST /api/artframes`** (new; API_CONTRACT): body
  `{ press: "night"|"morning", source? }`; runs `followArtFrames` on the
  matching scene-switch device exactly as the command route does, answers
  `202` at once (HA's rest_command timeout is short; a held power key
  alone is ~8 s), and the sweep audits itself as `system:artframes` with
  user `ha:<keypad address>` so Activity says which wall did it. A repeat
  of the same press within 10 s is answered `duplicate` and dropped
  (keypad double telegrams; an automation reload).
- **`HA_HOOK_KEY`** (new Railway variable; DEPLOY_RAILWAY, .env.example,
  SECURITY §2): the key HA presents. Deliberately not `APP_KEY` — that one
  acts as admin, and the Green's configuration.yaml is read by every
  add-on and backup. This key buys a Frame sweep and nothing else. A
  signed-in programmer can also POST it by hand.
- **lib/artframesHook** + tests (key compare, press parsing, source
  sanitising, scene-switch lookup, duplicate window).

No double sweep from an app press: the app's press goes through Control4,
whose telegram reaches HA's tunnel only as a CON frame the KNX
integration drops. Here that 07-26 blind spot is the feature.

### The two steps only the house can do

- [ ] Capture the addresses: KNX panel → Group monitor → press Night on
  the wall, read Destination / Source / Payload; press Morning, same.
  Record them in the table at the end of `knx/README.md` and in the yaml's
  `variables:` (and `knx: event:`).
- [ ] Mint `HA_HOOK_KEY` (`openssl rand -hex 32`) → Railway variable +
  `secrets.yaml` `smarthome_hook_key`; paste the block; Check
  configuration; reload KNX, REST commands and Automations; press Night on the wall;
  read `system:artframes` in Activity.

### Same day — Alexa, Siri and the dashboard too

Owner: "Let's do for Alexa, Siri etc too." Those press the switch through
HA's service bus (`light.turn_on` on the scene switch — Alexa via the
cloud skill, Siri via the HomeKit bridge, a dashboard tap), which fires a
`call_service` event. The same automation now has a second trigger family
(`light.turn_on` and `homeassistant.turn_on`), and one template names the
press from whichever event arrived: destination + payload for the keypad,
`service_data.entity_id` (a string or a list) for a service call. Nothing
to capture for this road. The source reaches the audit line as
`ha:voice-or-ui` — HA cannot tell Alexa from Siri from a tap.

The service road also carries the **app's own press** back to the app a
second later (the app's HA user calls the same service). So "one press,
one sweep" moved from the hook endpoint into the follower itself
(`recordPress` in lib/artframes, used by `followArtFrames`): a repeat of
the same press inside 10 s is dropped and written to Activity as
`frames_duplicate`, whoever sent it. Night after Morning is never a
repeat. The hook still answers `duplicate` to HA so the automation trace
says so. Optional: the smarthome-app user's id in the yaml's
`app_user_id` stops HA relaying the app's own presses at all.

### Follow-ups

- [ ] Once a press from the wall and one from Alexa have each been seen
  end to end (`frames_turn_off` with user `ha:1.1.x` and `ha:voice-or-ui`
  in Activity), this entry is closed.

## 2026-09-18 — The Lounge TV survives Night: a stuck sensor was sparing it

Owner: "the big TV in the lounge is still not going off." Asked for a
one-time off to test the set — not possible from the cloud session (no HA
token, no LAN); the owner can send it from the Lounge TV card in the app
or from HA (`media_player.turn_off` on `media_player.lounge_tv_qe85ls03dauxsq`),
and Activity distinguishes the two ways this fails.

### Why

The 09-10 "spare a set that is being watched" rule reads SmartThings'
`tvChannelName` for the Den and Lounge TVs and spares any set whose
reading is not `art`. That sensor is known to stick — on 09-17 the Lounge
TV's read a video app for four days while the set showed art — and the
rule took the stale reading as evidence every night. The door buttons
were already told to ignore it (`spare: false`, 09-17); Night, Alexa and
the app's own button were not. Expected in Activity: every
`frames_turn_off` from those roads carrying `spared: ["lounge__lounge_tv"]`.

### What changed

- **Evidence must be fresh.** `beingWatched` now takes the reading *and*
  its `last_changed` (HA sends both in the bulk state read), and a non-art
  reading spares a set only if it changed within
  `WATCHED_EVIDENCE_MAX_AGE_MS` — four hours, enough for a film or a match
  started that evening. A stale reading, a missing or unparseable
  timestamp, an unavailable sensor: all read as art, as before. Night with
  a genuinely watched set (sensor changed this evening) is unchanged.
- Tests: the four-day-old `YouTube` reading no longer spares; the edge of
  the window; readings without a timestamp.

### Reading the Activity log after the next Night

- `frames_turn_off` with `targets` including `lounge__lounge_tv` and no
  `failed` → the set was commanded and should be dark; if it stayed lit,
  the set ignored the held power key (not seen on the Dining sets; a
  first for the 85").
- `failed` naming the Lounge TV → HA refused or timed out: the Samsung TV
  entity is unreachable (compare the Den TV, 09-10) — swap the row's
  `entity_id` for the SmartThings `media_player.living_room_lounge_tv`
  and keep the Samsung one as `wake_entity`.
- `spared` still naming it → the sensor changed within four hours; check
  its history in HA and, if it flapped without anyone watching, shorten
  the window or drop `art_mode_entity` from the Lounge row.

### Follow-ups

- [ ] The real fix for "is it in art?" is still the local Art API sensor
  (09-10 follow-up); the window is a stopgap that makes the stuck sensor
  harmless.

## 2026-09-24 — The master bedroom wall Frame: a plain media card, not an art frame

The sixth Frame — config entry "TV in master bedroom wall", QE43LS03BGUXSQ,
43", HA area Master Bedroom — was the only one missing from the entity map.
It now has a card, "Wall TV", in the Master Bedroom's Media group.

### The ids, read not guessed

Read by the owner from HA → Settings → Devices & services → Samsung TV →
the device "TV in master bedroom wall (QE43LS03BGUXSQ)" → its media player →
settings: **`media_player.tv_in_master_bedroom_wall_qe43ls03bguxsq`**. The
device's Controls hold only that media_player and its remote — no second
media_player of the kind the Dining and Lounge rows use as `wake_entity`
(those are SmartThings entities on separate devices), so the row has none.
(The first value offered was the entity's registry ULID; HA's service calls
and the app's state reads need the `media_player.` id.)

### The row

Appended to `data/entity_map.json` and `web/data/entity_map.json` (kept
byte-identical): media_player, original name "TV in master bedroom wall",
display "Wall TV", room Master Bedroom, floor 6, category media, group
Media, visible, **`retry_power: true`** (the Frames' turn_on is a
Wake-on-LAN packet that lands about half the time; the command route
re-sends while the set disagrees, 2026-09-10).

**Deliberately no `art_frame` and no `art_mode_entity`.** Those flags are
what put a screen into the Night, Morning and Exit sweeps and the
floor-scoped "Lights 6" press (`artFrames()`, lib/artframes). The owner
wants this TV out of all of it until it gets handling of its own. Leaving
the flags off is the whole mechanism; `ha/artframes_keypad.yaml` names no
TVs and was not touched. Do not add the flag to make the six consistent.

### Checks

- Registry: loads as `master_bedroom__wall_tv`, visible, capabilities
  on_off / volume / select_source / transport, `retryPower`.
- In no art-frame set: whole house, floor 5, floor 6, each of Night /
  Morning / Exit — the sweeps still hold exactly the five other Frames.
- The lift TV follower (lib/liftwatch) finds the bedroom lift TV by a name
  pattern; "TV in master bedroom wall (QE43LS03BGUXSQ)" does not match it,
  so the wall set can never appear as a lift-TV candidate. (A rename to
  something like "Master Bedroom Wall TV" would match — harmless while the
  follower remembers the lift TV, since it only scans when it doesn't, and
  it never picks between several candidates.)
- `npm run typecheck` clean; `npm test` 595/595.

### Follow-ups

- [ ] Live check from the card: off and on, owner at the set. If turn_on
  misses even with the re-sends (as the right Dining Frame did), the next
  step is a `wake_entity` — only if SmartThings exposes this set.
- [ ] Its own handling (whatever the owner decides it should follow) —
  deferred by design; see the 2026-09-10 refinements list.

## 2026-09-25 — Lowering the lift TV turns the wall Frame off

Owner request: when the master bedroom lift TV comes down, the wall TV
("Wall TV", mapped 2026-09-24) should go off — one screen at a time in the
room. Built into the existing TV follower (lib/liftwatch) rather than as a
scheduled automation: the follower already owns the lift's down edge, its
restart baseline, its pause switch and its circuit breaker, and a second
reader of the same relay would need all four again.

### Behaviour

- **Down edge only.** On the tick the follower sends the lift TV its
  `turn_on`, it then reads the wall set (`wallTvOffOnLower`). A lift that
  was already down at a restart is a baseline, not an edge — nothing sent.
- **Only if it reads on.** The Frame's off is a held power key
  (`retry_power`, 12 s slow-service timeout); sent at a set that is already
  off or unreadable it is at best wasted and at worst a toggle. `off`,
  `standby`, `unavailable`, `unknown` or an HA error → no command.
- **After the lift TV's own on**, so the screen coming down is never held
  up by the Frame's multi-second off.
- **One command, no retries**; a failure is audited (`lift_wall_tv_off`,
  device `master_bedroom__wall_tv`, `ok: false`) and logged, never thrown.
- **One direction.** Raising the lift never turns the wall TV back on.
- **Same switches.** Pausing the TV follower (Automations card) pauses this
  too, including a pause flipped mid-tick; an open breaker sends nothing.
- A wall TV switched on while the lift is already down is left alone —
  the rule is "the lift coming down", not "never both on".

Still **not** an art frame: no `art_frame`, no `art_mode_entity`; Night,
Morning, Exit and "Lights 6" still skip it. The Automations card's TV
follower description now says "and the wall TV off if it's on".

### Checks

- New vitest cases (liftwatch.test.ts): the wall device resolves from the
  real entity map as `master_bedroom__wall_tv` with no art-frame flag; lift
  down + wall on → `[lift TV turn_on, wall turn_off]` in that order; wall
  off/standby/unavailable/unknown/HA error → no wall command; lift already
  down or going up → no wall command; restart baseline and open breaker →
  nothing; a failed wall off doesn't throw; a pause wins.
- `npm run typecheck` clean; `npm test` 607/607.

### Follow-ups

- [ ] Live check, owner in the room: wall TV on, lower the lift — the lift
  TV comes on and the wall TV goes off within a tick (~30 s). The audit log
  shows `lift_tv_on` then `lift_wall_tv_off`.


## 2026-09-25 — Lights 6: Dining Left and Middle ignored the off; the cloud now takes it

Owner: "'Lights 6' turns off the lounge and dining screens when the lights
go off, but the 4 screens don't come back on when the same button is
toggled." Watched live from HA state reads plus the owner's Activity
screenshots, in two rounds.

### What the house showed (house time)

- **Round 1.** Lights 6 on at 16:24:15; the Lounge TV read on 15 s later,
  Dining Left / Middle ~50 s, Right ~55 s. Then at 16:26:05 keypad
  **1.1.24** (the Kitchen+Lounge keypad) sent an off *and* an on in the same
  second, lights untouched. Both were relayed: the on sweep (1.0 s, a
  no-op — the sets were on) and the off sweep (held power key, 5.9 s)
  started together, the slower off landed last, and all four went dark.
  The on sweep then owned the sets and chased them for three minutes
  (`frames_turn_on_verify` FAILED, "never obeyed turn_on", all four off):
  a set just held off does not answer a wake for a while.
- **Round 2** (owner: all four on by hand, then Lights 6 off, then on).
  HA saw only the Lounge TV and Dining Right come on; **Left and Middle
  kept reading "off" (unchanged since 16:26) although they were lit.**
  Lights 6 off at 16:36:01 → Lounge and Right off at 16:36:03; the
  sweep's `frames_turn_off` line listed Left and Middle as **failed** (HA's
  local link could not deliver the held power key) and a verify line
  followed. The verify took their "off" reading as obedience, so nothing
  chased them; HA only caught up at 16:36:25 ("on", lights still off).
  Lights 6 on at 16:36:49 → all four on within 7 s, and they stayed on.

So the relay and the on side work. The off side trusted one road — HA's
local Samsung TV link — which for Left and Middle lags about a minute
behind reality after they are switched on, both in what it reads and in
whether a command gets through.

### What changed (lib/execute)

- **A failed off goes through SmartThings.** After a Frames off sweep, any
  set whose local off failed and that has a `wake_entity` gets
  `media_player.turn_off` on that SmartThings entity. It is a plain switch
  off, not a power key, so at a set that is already off it does nothing.
  (The Den TV has gone dark through its SmartThings entity on every Night
  since 09-10.) The audit line lists such sets under `viaCloud` with the
  local error, and they no longer count as `failed`. A set that failed both
  roads still does.
- **"Off" needs SmartThings' agreement too.** The sweep's read-back no
  longer believes a local "off" while the set's SmartThings entity
  positively reads it on. Such a set is chased with the cloud off, not the
  held key: the local link that misreads it would not carry the key
  either. A set that reads on locally is chased with the held key as
  before. An unavailable or unknown SmartThings entity proves nothing. A
  set that never settles is reported as `"off, SmartThings on"`.
- The on side and each Frame's own card are unchanged.
- **One command at a time per Frame** (Codex review of #147 and #148,
  three rounds). A held power key, its cloud fallback and the read-back's
  re-sends can each take up to 12 s. A newer press in that window (Lights
  6 off and on in quick succession, or keypad 1.1.24's paired telegrams)
  could have an older command overtake it: first a late cloud off, then an
  off in flight, then a corrective on in flight. Patching each race drew
  the next, so the fix is at the root. Every Frames send (sweep, cloud
  fallback, read-back re-send) queues behind the set's previous one, and
  when its turn comes it checks that its sweep still owns the set. The
  cloud fallback runs inside the same turn as the local off it replaces,
  so nothing can slip in between. A newer on now waits for the older off
  to finish (up to ~12 s longer in the rare overlap) instead of racing it.
  A press claims its Frames the moment it arrives, before a Night's
  watched-sensor read, so sets are owned in arrival order.
- Tests: execute.frames (cloud off on a local failure; not on success; not
  for an on sweep; both roads down still fails) and execute.framesVerify
  (cloud contradiction chased via the cloud; unavailable cloud proves
  nothing; local "on" still gets the held key; the unsettled verdict;
  on sweeps ignore the cloud). `npm run typecheck` clean; `npm test` 604/604.

### Follow-ups

- [ ] Live check after deploy: all four on, Lights 6 off within a minute.
  Expect all four dark. If the local link fails again, the sweep line shows
  `viaCloud` naming Left and Middle.
- [ ] **Keypad 1.1.24 sends an off and an on together** (16:26:05, lights
  unchanged). Find out which of its buttons writes to an address the
  relay maps (KNX Group monitor while pressing its buttons), and either
  drop that address from the relay's rows or give it its own row.
  Collapsing an off/on pair to the later press would have saved round 1,
  but it would also wake the screens at night if the pair is not a real
  press. Decide once the button is known.
- [ ] Why HA's local link lags on Dining Left and Middle only (Right and
  the Lounge TV read within 7–15 s): compare their Samsung TV entries (IP
  lease, token) with Right's.

## 2026-09-25 (evening) — REVERTED: the wall TV off on lift-down (#146)

Owner, about two hours after #146 deployed: "the bedside table button for
TV Lift has stopped working." HA state at 18:00 house time: the wall TV
went `off` at 17:59:21, the lift relay went `off` (up) at 17:59:28, seven
seconds later, and the room's lights were re-set at 17:59:23. The lift came
down, the follower turned the wall TV off, and the lift went back up.

This is the 2026-08-30 lesson again (the reverted held-power-press
escalation, #105): **a held power key at a TV that Control4 can observe
feeds back into the lift.** Control4 still carries TV↔lift coupling
programming. The Frame's off *is* a held power key (`retry_power`), so
switching the wall Frame off at the moment the lift lowers made Control4
drive the lift back up. Nothing in the app commands the lift relay; the
effect is indirect, exactly as in August.

Reverted in full: `wallTvOffOnLower` and its call, its tests, the
Automations card wording, and the AUDIO_SYSTEM / API_CONTRACT lines. The
09-25 entry above stays as the record of what was tried.

### Before any retry

- Establish in Control4 Composer which programming ties the MBR TVs to the
  lift (the 08-30 follow-up, still open). The wall Frame appears to be
  part of it.
- Any future "wall TV off" must use a road Control4 does not observe or
  react to (a SmartThings switch off is the candidate), and the test must
  watch the lift relay itself.

### Aftermath: the lift locked out; a power cycle cleared it (2026-09-26)

After the 17:59 reversal the lift stopped responding. The bedside buttons
and the app both switched the relay, which HA read latched `on` from 18:12:56.
The app's TV follower duly switched the lift TV on (the owner heard it inside
the ceiling), but the lift motor did not move. So the command path (keypad or
app → KNX relay) was intact and the lift's own controller had locked out.
The relay was returned to `off` from the app (18:14:46) so the house again
matched the lift, which was still up and stowed. Next morning the owner
unplugged the lift and plugged it back in (the room's KNX devices re-reported
at 08:49:55), and the lift came down on the next press.

**Reassessed (2026-09-26): the revert may have been unnecessary.** The
17:59 trace (relay down, wall TV off at :21, lights re-set at :23, relay up
at :28) fits two stories equally: Control4 reacting to the wall Frame's held
power key, or a lift that was *already* locked out, pressed once, not moving,
and pressed again. The owner thinks they "probably" pressed twice, and the
lockout that only a power cycle cleared fits the second story better. The
feedback theory rests on the August precedent, not on anything seen on 09-25.
HA's state does not record which device wrote a KNX telegram; the KNX Group
monitor (Source column) would. So #146's rule is not proven guilty. If it
comes back, test it with the owner watching the lift and the Group monitor
open, so a relay write shows whether it came from the bedside keypad or from
Control4. (The wall Frame has no SmartThings entity, so a non-power-key off is
not available for it; the held key is the only off.)

**If the lift ever stops moving while the relay toggles:** the lift's
controller has locked out, typically after an interrupted move or a quick
reversal. Set the relay to match where the lift physically is: `off` only
if it is really up and stowed, `on` if it is down or stuck part-way. Sleep
sense treats `off` as "stowed for sleep" and the TV follower reads the relay
as the lift's position, so a relay that lies misleads both. If you can't
tell where the lift is, pause the TV follower on the Automations card until
it is fixed. Then power-cycle the lift. No automation in the app commands
the relay (the TV follower and Sleep sense only read it); only a person
does, from the bedside buttons or the lift's card in the app. So a relay
change that nobody made came from Control4 or KNX, not from the app.

## 2026-09-26 — REINSTATED: the wall TV off on lift-down (#146), pending a watched test

The 09-25 revert rested on the theory that the wall Frame's held power key
made Control4 send the lift back up. The owner now thinks they "probably"
pressed the lift button twice at 17:59, which explains the relay's down/up
pair with no feedback at all, and fits the lockout that followed (cleared
only by a power cycle) better. So the rule is back unchanged: when the lift
comes down and the wall TV reads on, one held-power-key off, after the lift
TV's on. (The wall Frame has no SmartThings entity, so there is no other
road for its off.)

### The test that settles it

- Wall TV on, lift up. Press the lift button **once** and leave it.
- Watch the relay (`light.knx_switch_mbr_tv_lift`) and, ideally, the KNX
  Group monitor.
- Lift comes down and stays down while the wall TV goes off → the rule is
  cleared.
- Relay flips back to `off` with no second press → it is Control4 feedback.
  Remove the rule for good and record the Group monitor's source address.

## 2026-09-27 — The Gym TV goes on and off with the gym lights

Owner: "Can you make the TV in the gym go on and off with the lights?" The
Gym TV was not in the map; the "Gym" media player is the Sonos Arc Ultra
(playing its "TV" input). The TV's id was read from HA by the owner:
**`media_player.gym_gym_tv`**, now a Gym media card, "Gym TV" (id
`gym__gym_tv`; no `retry_power`, since its make is not yet known).

### The rule (lib/gymwatch, scheduler tick, card "Gym TV follower")

- **Edges of `light.knx_dimmer_gym_lights`:** off→on sends the TV
  `turn_on`; on→off sends `turn_off`. Dimming is not an edge, and neither
  is an unreadable light. The last lights state is kept on the volume, so
  a change during a deploy is still followed; only with no stored state
  (first run, or just re-enabled) is the first reading baseline-only.
- **The off only at a TV that reads on.** Some TVs' network off is a
  power-key toggle (the lesson of the Frames and the lift TV), so sent at a
  set that is already off it could switch it on. The TV is read only once
  the off edge is known, right before the send, so a set switched off by
  hand a moment earlier isn't toggled back on from a stale reading. A
  skipped off is audited with the TV's reading.
- **A TV switched by hand is left alone**: off with the lights on stays
  off, until the lights next go off and on.
- Pause switch on the Automations page (`/api/gymwatch`); a pause flipped
  mid-tick wins. State in `GYMWATCH_PATH` (default `/data/gymwatch.json`).
- One pass at a time: the scheduler doesn't wait for a slow pass, so an
  overlapping gym tick is skipped, and an off whose edge was overtaken while
  the TV was being read (lights back on) is dropped rather than sent late.
- Tests: `gymwatch.test.ts` (map row, state mapping, edges, tick incl. the
  guarded off, hand-switched TV, failure, pause). `npm run typecheck`
  clean; `npm test` 635/635.

### Live check (with the lift lesson in mind)

- [ ] Owner in the gym, lights off, TV off: switch the lights on. The TV
  comes on within ~30 s (Activity `gym_tv_on`). Switch them off: the TV goes
  off (`gym_tv_off`). Watch that the **lights** stay as switched. A TV
  power command that Control4 reacts to (as feared for the lift) would show
  as the lights changing on their own.

### After the merge, and Apple Fitness (same day)

The first live off worked: the lights went off at 07:51:30 house time and
the TV followed at 07:51:36. The TV now reads through the app: a Samsung
(`samsungtv`), source list only `TV`/`HDMI` — it does not report its apps.

Owner: "Can you make it start in Apple fitness app?" Fitness runs in the
**Apple TV app on the Samsung itself** (owner, same day). So after the rule
switches the TV on, it opens that app by its Tizen id, **`3201807016597`**
(`media_player.play_media`, `media_content_type: app`). This opens the Apple
TV app; whether it lands on Fitness depends on where the app last was.

- Only on a TV **this rule woke**: the TV is read at the on edge, and a set
  already on (or unreadable) is left showing what it shows.
- It waits for the TV to read on (polls every 3 s, up to 60 s), because a
  Samsung won't take an app launch while it wakes. It runs apart from the
  tick, so the scheduler never waits on it; one launcher at a time.
- It gives up if the lights go off or the rule is paused meanwhile. The
  lights themselves are read just before the launch (the stored state lags
  by up to a tick), and a pause flipped while the TV is read at the on edge
  stops the on too. Every pause / re-enable bumps a generation counter in
  the state file (`gen`), so a launch still waiting from before a toggle is
  cancelled even if the fresh baseline reads "on" again.
- Audited as `gym_tv_app` (ok, failed, or `skipped` with why).
- [ ] Live check: lights on → TV on → Apple TV app within ~5–15 s of the
  TV coming on. If the TV answers the launch with an error, the id is
  wrong for this model; read the right one off the TV before changing it.


## 2026-11-23 — Master Bathroom and Entrance+Kitchen floor-heating relays swapped (refuted 2026-12-07, see that entry)

Owner: the relay marked "Master Bathroom" on the panel (and in HA as
`light.knx_switch_6th_fh_master_bathroom`) seems to warm the **kitchen**
floor, not the master bathroom. Working assumption, to be confirmed by a
live test: the two labels are crossed, so the "Entrance+Kitchen" relay
(`light.knx_switch_6th_fh_entrance_kitchen`) is the master bathroom floor.

What changed — app side only, in `data/entity_map.json` (and the identical
`web/data/` copy): the two rows' `room` values were swapped.

| HA entity (name on the panel) | Was filed under | Now filed under |
| --- | --- | --- |
| `light.knx_switch_6th_fh_master_bathroom` ("FH - Master Bathroom") | Master Bathroom | Entrance |
| `light.knx_switch_6th_fh_entrance_kitchen` ("FH - Entrance+Kitchen") | Entrance | Master Bathroom |

So the app's "Master Bathroom · Underfloor heating" control (device id
`master_bathroom__underfloor_heating`) now fires the Entrance+Kitchen relay,
and "Entrance · Underfloor heating" (`entrance__underfloor_heating`) fires the
Master Bathroom relay. Device ids are room-derived, so they did not change.
No automation or auto-off timer referenced either relay at the time.

Not changed: the HA entity ids and friendly names, the KNX group addresses,
and the panel labels all still carry the old (suspected wrong) names. If the
test confirms the swap, rename the two switches in HA / on the panel and
drop this note's "suspected"; if it refutes it, revert this commit.

### Live check

- [ ] Floors cold: turn on **Master Bathroom** underfloor heating in the app.
  After the floor has had time to warm, the master bathroom floor is warm and
  the kitchen/entrance floor is not.
- [ ] Turn it off, turn on **Entrance** underfloor heating: the kitchen /
  entrance floor warms, the master bathroom floor does not.

### Same day — the Kitchen gets its own underfloor-heating control

Owner, after the swap: the Kitchen had no underfloor-heating toggle. The
panel in the electricity cupboard marks the kitchen and the corridor
(entrance) as **one unit** — one valve relay, two rooms — and the map had
filed that relay under Entrance only. A second registry row (appended at the
end, as the map convention requires) now registers the same entity under
Kitchen, so the room has its own "Underfloor heating" control
(`kitchen__underfloor_heating`). It drives the same relay as
`entrance__underfloor_heating` and shows the same state; the
Underfloor-heating tile counts rooms, so it reads "2 rooms" when the pair is
warm, which is true. A whole-system "All heating off" commands a shared
relay once (`systemTargets` dedupes by entity).

Two other relays also serve two rooms and are still filed under the first
one only: "Lounge+Dining" (under Lounge) and "Guest Bathroom+Small Guest
room" (under Guest Bathroom). Same fix applies if those rooms want a toggle.

## 2026-12-02 — Fourth power outage: the file-rewrite repoint stopped sticking; the repoint now goes through HA's own API

### Symptom

Power cut on the afternoon of 2026-12-01; the Green booted at 16:23 house
time. The app showed **143 devices not responding**: all 115 Control4 lights
and all 15 underfloor-heating zones `unavailable`, while the 12 CoolMaster
A/C zones and the 13 native KNX shades kept working — the house-wide
Control4 signature of 2026-08-12 and 2026-08-21, once more. Collateral on the
same boot: 26 of 63 media players, 54 of 55 Eight Sleep entities and one
vacuum `unavailable`. Twelve hours later nothing had healed itself, so the
owner handed the repair to a session on the dev Mac (on the LAN, so
`http://10.0.0.69:8123` was reachable and the Nabu Casa URL was not needed).

### What `diagnose` showed

```
Control4 lights unavailable : 145/145
config entry               : 01KXNFCWBT03Q8AYV6W97R90P1 (setup_error)
configured host            : 10.0.0.38  [sensor.c4_configured_host]
controller answering ARP at: 10.0.0.34
VERDICT: the Core 3 moved — 10.0.0.38 -> 10.0.0.34. The entry needs a repoint.
```

Both faults again, in the usual order: cloud auth died at the boot-before-
internet (`setup_error`), and the Core 3 had taken a new lease behind it.
**The 2026-09-03 DHCP reservation for the Core 3 did not hold** — the router
handed `00:0f:ff:9f:3b:44` `10.0.0.34`, confirmed from the Mac's own ARP
table, not just from `sensor.c4_ip_watch`.

### What `recover --yes` did, and why it failed twice

1. The tool saw the drift, skipped the reload, called
   `shell_command.c4_repoint` and issued the restart — then **exited on the
   restart call itself** ("Remote end closed connection without response"),
   before its own wait-and-verify loop ran. HA did restart. It came back with
   the entry in `setup_retry`, reason "Timeout connecting to Control4
   controller at 10.0.0.38": cloud auth now passed (fault 1 gone), but the
   stored host was `.38` again.
2. The documented second attempt, by hand (§3b): the repoint service was
   called with `return_response`, and 27 seconds later confirmed the file —
   `unchanged: control4 already points at 10.0.0.34`. Restart immediately.
   The boot came up dialling `.38` again.

So the write lands and is then **overwritten from memory**. Home Assistant
saves `core.config_entries` as a whole whenever any entry changes, and this
install now changes entries constantly: SmartThings refreshes its token
~40 s into every boot, Roborock does the same periodically, and the Samsung
TVs are updated on every SSDP announcement. A save during the shutdown that
followed each write put the in-memory `.38` back over the file. The
2026-08-21 repair worked by the same mechanism only because fewer things
were saving the store then. This is the clobber the tool's "attempt 2/2" was
written for, and two attempts in a row were not enough.

The other in-memory routes were checked and closed: the Control4 integration
(core, 2026.9.0) has **no reconfigure or reauth flow**, and its user flow
calls `_abort_if_unique_id_configured()` with no `updates=`, so re-adding
would only abort as already configured. `python_script` was tried next and
refused — its sandbox exposes `hass.states`, `hass.services` and `hass.bus`
only ("Not allowed to access HomeAssistant.config_entries"). It is removed
again.

### The repair that worked: `custom_components/c4_repoint`

A twelve-line custom integration (`ha/custom_components/c4_repoint/`,
installed via the File editor API with byte-exact read-back) that registers
one service, **`c4_repoint.run`**. It takes **no address** from the caller:
`target` picks `control4` or `coolmaster`, the host always comes from that
box's ARP sensor (`sensor.c4_ip_watch` / `sensor.cm_ip_watch`), and it
refuses anything that is not an IPv4 address. It then calls
`hass.config_entries.async_update_entry(...)` and schedules a reload — so HA
saves the store itself, nothing can clobber it, and **no restart is needed
for the repoint**. `configuration.yaml` gained one key, `c4_repoint:`.

Sequence, house time: 07:05 restart (to load the component; the fourth boot
of the morning, each ≥ 8 minutes apart for the cloud-auth rule), 07:08
`c4_repoint.run` → `{"changed": true, "old": "10.0.0.38", "host":
"10.0.0.34"}`, entry `loaded` ten seconds later.

### Core 3 address: before `10.0.0.38`, after `10.0.0.34`

Runbook §0 and §8 updated. MAC unchanged, `00:0f:ff:9f:3b:44`.

### Verification (runbook §4)

```
entry=loaded devices=179 entities=178 light=0/168 climate=0/31 cover=0/48
observed=10.0.0.34 configured=10.0.0.34 drift=off
```

`sensor.c4_configured_host` was forced after the repoint and read `.34` from
`.storage` — the proof that HA persisted it. Exactly one Control4 drift
automation (`automation.control4_ip_drift_alert`; the CoolMaster one is its
own). No persistent notifications left. Round trip on
**`light.knx_dimmer_left_corridor_lights` (Left Corridor lights)**: on at
07:10:37 with brightness 255, off at 07:11:28, both confirmed by state
feedback from the director. (A first `turn_on` without a brightness did not
change the state; with `brightness_pct: 100` it did.) **Physical confirmation:**
at 07:31 the owner, in his study, watched `light.knx_switch_daniel_study_desk_light`
come on and go off on command — the bulb moved.

### Why self-heal did not run

Not the kill switch — `input_boolean.c4_self_heal` was `on` throughout. Both
automations fired exactly when designed and ended in `failed_conditions`:

| Automation | Fired | Result |
| --- | --- | --- |
| `c4_reload_after_boot` | 16:24:20 on 12-01 (and on every boot since) | `failed_conditions` |
| `c4_auto_repoint` | 04:54:49 on 12-02, the 30-minute mark | `failed_conditions` |

The condition both share is `integration_entities('control4') | count > 0`.
In this HA version `integration_entities()` matches a **config entry title**
first (ours is `control4_core3_000FFF9F3B44`, not `control4`) and otherwise
falls back to the entities currently **loaded** — which is zero while the
entry is in `setup_error` / `setup_retry`. So the "rebuilt Green" guard
disables the self-heal in exactly the fault it exists for, and the 80 %
house-wide tests in the same automations have the same hole. It passed on
2026-09-03 only because the house was healthy that day. Checked live:
`{{ integration_entities('control4') | count }}` → `0` while down, `178`
once loaded. **Not fixed in this session**; see follow-ups. The CoolMaster
set (`cm_auto_repoint`, `cm_after_boot`) uses the same template and has the
same hole.

### Collateral (not Control4, not touched)

| Integration | Before | After the restarts |
| --- | --- | --- |
| Eight Sleep | entry `setup_error`, 54/55 entities unavailable | **loaded**, 2/55 unavailable |
| Media players | 26/63 unavailable | 16/63 unavailable — the Alexa players (Kitchen, Lounge, Master Bedroom, Master Bathroom, Terrace, Den, balcony) came back; still down: both VSSL A3x amps, Balcony/MBR balcony/BBQ Cast targets, the 65" and both bedroom QLEDs (powered off), Den TV, Gym, the two Lemonade/TLV/J-Lem players |
| Roborock | entry loaded, `vacuum.floor_6` unavailable | unchanged — the robot itself is off the network |
| CoolMaster | fine | fine, 0/31 climate unavailable |

Nothing was reloaded or re-added. The "Login attempt failed from 10.0.0.11"
notification at 06:15 was this session's own Mac after a clipboard slip
during the token hand-over; harmless.

### Operational notes for the next time

- `tools/c4_recover.py recover` **no longer repairs this house**: its repoint
  path (file rewrite + restart) is clobbered, and it crashes on the restart
  call before verifying. Until it is rewritten, the repair is
  `c4_recover.py diagnose`, then `c4_repoint.run` (Developer tools →
  Actions, or `POST /api/services/c4_repoint/run?return_response`), then §4.
- The admin token was handed over via the clipboard and read into the
  environment with `pbpaste` for each command — never on a visible command
  line, never in a file, never in the transcript. Revoke it anyway.
- Cloud-auth count this morning: four boots plus one reload, all ≥ 8 minutes
  apart. No rate-limiting seen.

### Follow-ups

- [x] **Rewrite the self-heal conditions** in `ha/c4_recovery.yaml` so they
  work while the entry is *not* loaded: count from the entity registry (or
  `integration_entities('control4_core3_000FFF9F3B44')`, the title form,
  which goes through the registry) instead of the loaded-entities fallback;
  make `c4_auto_repoint` call `c4_repoint.run` instead of
  `shell_command.c4_repoint` + restart; same for the CoolMaster set. Tests in
  `tools/test_c4_recover.py` must assert the property against a *not-loaded*
  entry — the existing ones all passed with the hole in place. *Done in the
  repo the same day; see the note below. Not yet on the Green.*
- [x] **Rewrite `tools/c4_recover.py`** to repoint via `c4_repoint.run` (no
  restart), and to survive the connection drop on `homeassistant.restart` if
  a restart is ever still needed. Record this entry's lesson in its docstring.
  *Done the same day; see the note below.*
- [ ] **DHCP reservations at the router — again.** The one reservation that
  was made (Core 3 → `.38`) did not survive this outage; find out whether it
  was lost, overridden, or never applied. Fifth time asking; the fix that
  ends this is still `OUTAGE_RECOVERY_RUNBOOK.md` §9.
- [ ] **Revoke the admin long-lived token** created for this repair
  (Profile → Security → Long-lived access tokens).
- [x] Owner confirmed a bulb moved (study desk light, 07:31).
- [ ] Look at `vacuum.floor_6` and the two VSSL amps, which did not come back on
  their own.

### 2026-12-02, later — the self-heal and the tool rewired in the repo

Follow-up PR, same day, repo only (nothing on the Green changed yet).

- `ha/c4_recovery.yaml`: every self-heal condition now counts
  `integration_entities('control4_core3_000FFF9F3B44')` — the title form,
  answered from the entity registry whether or not the entry is loaded —
  instead of the bare domain form that read 0 in the fault. The CoolMaster
  set counts the fixed `climate.l1_*` units (the coolmaster entry's title is
  just the address it was added at). The 80% house-wide line, the kill
  switch and the six-hour brake are unchanged. `c4_auto_repoint` and
  `cm_auto_repoint` call `c4_repoint.run` with `target` only, with
  `continue_on_error`, then refresh the configured-host sensor, wait up to
  three minutes on the same 80% line and report `is back` / `did not come
  back` / `auto-repoint failed` themselves. No automation restarts Home
  Assistant or calls a `shell_command` any more; the `shell_command`s stay
  defined as the tool's `--legacy-restart` fallback.
- `tools/c4_recover.py`: `recover` / `repoint` call
  `POST /api/services/c4_repoint/run?return_response` with `{"target":
  "control4"}`, keep eight minutes between the reload and the repoint's
  reload, and verify by polling the entry state and the light count. The file
  rewrite + restart survives only as `--legacy-restart`, with the restart
  call tolerant of the dropped connection.
- `tools/test_c4_recover.py`: 66 tests stdlib-only (88 with pyyaml). New:
  the automations' templates are rendered with jinja2 against a model of HA's
  `integration_entities()` and a config entry that is NOT loaded; the old
  YAML fails nine of them. The fake HA gained `c4_repoint.run`, a dropped
  connection on restart, and a stale host-sensor reading.
- **Installed on the Green 08:23 house time, same day.** The two self-heal
  automation blocks (`automation manual_c4_selfheal:` and
  `automation manual_cm_selfheal:`) in `configuration.yaml` were replaced by
  the repo versions through the File editor API, byte-exact read-back,
  `check_config` valid, `automation.reload`. The live copies had matched the
  previous repo versions exactly, so nothing else in the file moved; the
  Green's extra `shell_command`s and `template` covers are untouched. All
  six Control4/CoolMaster automations are `on`;
  `{{ integration_entities('control4_core3_000FFF9F3B44') | count }}` reads
  178. **Do not rename the Control4 config entry in the UI** from now on —
  the count depends on its title.
- Unplanned confirmation: Home Assistant restarted at 07:53 house time —
  a core update, 2026.9.0 → 2026.11.3 (Supervisor auto-update is on) — and
  the Control4 entry came back `loaded` on
  `10.0.0.34` with no repoint — the in-memory update had been persisted by
  HA's own save, as designed. That boot also loaded the refreshed
  `c4_repoint` (ARP sensor forced before reading). Everything verified after
  08:23 — the installed self-heal, the title-form count of 178, the
  `c4_repoint.run` service — was therefore checked on 2026.11.3.

## 2026-12-04 — The lift TV stopped switching off: the follower forgot its TV during the outage boots

**Symptom (owner, 2026-12-04):** since the 2026-12-01 power outage the bedroom
button that stows the TV lift no longer switches the TV off with it. The lift
moves, and the TV still comes on when the lift lowers.

### Where the rule lives, and what the logbook said

The TV↔lift coupling is the app's TV follower (`web/src/lib/liftwatch.ts`,
2026-08-29 … 2026-09-04 above), not Control4 or an HA automation. HA's logbook,
with trigger context, for four stows:

| Stow (UTC) | What followed |
|---|---|
| 2026-11-29 21:37:18 | `media_player.turn_off` on `media_player.master_bedroom_master_bedroom_lift_tv` from the app's HA user, +10 s; TV `off` |
| 2026-11-30 20:02:03 | same, +25 s |
| 2026-12-02 20:51:21 | app user started the sleep noise (+17 s) — **no turn_off on the Samsung entity**; TV read `off` +32 s with no HA context |
| 2026-12-03 20:16:09 | same: noise +26 s, **no turn_off**; TV `off` +49 s, no context (a remote, most likely) |

So the follower was alive, saw the stow, and sent its off somewhere that left
no trace: the Cast receiver `media_player.55_qled`, already `off`, whose
"off" only quits a cast (the 2026-09-04 lesson). Nothing else moved: the
Samsung entry for the lift set is `loaded` at `10.0.0.39` (its ARP entry and
its own REST API agree, `PowerState: standby`), the relay
`light.knx_switch_mbr_tv_lift` is fine, and the lift-down side works because
it goes through the Cast receiver.

### Root cause

`tickLiftwatch` forgot the remembered Samsung entity (`tvPower`) the first
time `GET /api/states/<entity>` answered 404 — written for "the integration
was removed". While Home Assistant boots, its API is up before most
integrations have loaded and answers exactly that for every not-yet-loaded
entity; the follower ticks every 30 s and the boots of 2026-12-01/02 (the
outage, the recovery restarts, the core update to 2026.11.3, the OS reboot)
each lasted minutes. Once forgotten, rediscovery by name found **two**
Samsung sets matching the bedroom pattern — "Master Bedroom Lift TV" and the
gym's `55" QLED 1`, in HA since 2026-09-27 — and, by design, refused to
guess; the Automations card has been asking "which one is on the lift?" since,
and the off went to the Cast receiver meanwhile. The state file on Railway's
volume could not be read from the LAN, so this last step is inferred from the
code and HA's data; the card is the visible confirmation.

### Fix (this PR, `web/`)

- A 404 for the remembered entity starts a clock (`tvPowerMissingSince`);
  the entity is forgotten only after `TV_POWER_FORGET_MS` (15 min) of
  continuous "not found". A state coming back clears the clock; a failed
  read (HA unreachable) changes nothing. Pure function `tvPowerAfterRead`.
- When it is forgotten, the id is kept as `tvPowerLast`; rediscovery
  re-adopts it the moment it is among the candidates (`reason:
  "readopted"` in the `lift_tv_power_found` audit).
- Among several candidates with nothing remembered, exactly one named for
  the lift (`\blift\b` — the owner's own "Master Bedroom Lift TV") is taken
  (`reason: "named_lift"`). Two lift-named sets, or none, still means the
  owner picks. `resolveTvPowerCandidate` holds the order: unique →
  readopted → named_lift → ask.
- An entity coming back after an absence gets a fresh off budget: a stow
  during the absence spent its one attempt on an entity HA did not have,
  and without the reset a TV reading "on" inside the ceiling would wait for
  the next lift cycle (Codex review on the PR).
- The Automations pause/resume carries `tvPowerLast` through like `tvPower`.
- Tests: 9 new in `liftwatch.test.ts` (clock, grace, re-adoption, the
  lift-name tie-break, the whole incident through the tick, and a pre-change
  state file with no `tvPowerLast`, a stow during a 404 window); the old "forgotten on first 404" test
  now expects the hold. 667 tests, `tsc --noEmit` clean.

### What happens on deploy

Railway redeploys `main`. The live state file has no `tvPower` and no
`tvPowerLast` (the field is new) and two remembered candidates, so the first
scan window after the deploy (≤ 5 min) adopts "Master Bedroom Lift TV" by its
name, audits `lift_tv_power_found` with `reason: named_lift`, and the next
stow sends `turn_off` to the Samsung entity again. No pick on the card and no
Railway variable needed; `LIFTWATCH_TV_ENTITY` still pins one if ever wanted.

### Follow-ups

- [ ] Owner: watch one stow after the deploy — the TV should go dark within
  about 30 s, and Activity should show `lift_tv_off` via
  `media_player.master_bedroom_master_bedroom_lift_tv`.
- [ ] The Cast receiver is still the ON path and the fallback off; nothing
  changed there.

## 2026-12-07 — 6th-floor underfloor heating: relays, thermostats and floors tested; the 23 November swap was wrong

The system is **electric** (the installer's plan is titled "electric heating
zones"). Each KNX relay feeds one dial thermostat in the electricity cupboard
(switch I/O, dial 10–40 °C, red lamp when live and calling for heat); the
thermostat then feeds the floor. So a cold floor has three possible causes:
wrong mapping, thermostat switch at O, or dial below floor temperature.

### Relay → thermostat (lamp test, 2026-12-06 morning)

All relays off, all 6th-floor thermostats at I and max, one relay on at a
time; the owner read which lamp lit.

| HA relay | Thermostat that lit |
| --- | --- |
| `light.knx_switch_6th_fh_mbr` | "MBR" |
| `light.knx_switch_6th_fh_master_bathroom` | "MBR bathroom" |
| `light.knx_switch_6th_fh_entrance_kitchen` | TH4 "kitchen and corridor" |
| `light.knx_switch_6th_fh_lounge_dining` | TH3 "lounge and dining area" |

Relay names and panel labels agree. The TH numbers seen (3, 4) match the
plan's zone numbers.

### Thermostat → floor (barefoot, one relay at a time)

| Relay on alone | Period | Floor felt |
| --- | --- | --- |
| `…6th_fh_master_bathroom` | 12-06 07:22 → 20:47 | Only the walk-in closet warm; bathroom not |
| `…6th_fh_entrance_kitchen` | 12-06 20:47 → 12-07 11:44 | Bathroom cold at 12:28 |
| `…6th_fh_mbr` added | 12-07 11:44 → | By evening: bedroom and bathroom warm, closet cool |

Conclusions:

- The thermostat labelled "MBR bathroom" heats the **walk-in closet** (the
  wardrobe room between the kitchen corridor and the bathroom, entered from
  the bedroom). The panel label is wrong.
- The **MBR** relay heats the master bedroom **and** the master bathroom.
  The bathroom has no control of its own.
- The 23 November swap is refuted: Entrance+Kitchen does not heat the
  bathroom. The kitchen floor that seemed to follow the "Master Bathroom"
  relay then is not explained by this; the closet shares a wall with the
  kitchen corridor.

### App change (`data/entity_map.json` and the `web/data/` copy)

| HA relay | Was filed under | Now filed under |
| --- | --- | --- |
| `…6th_fh_entrance_kitchen` | Master Bathroom | Entrance and Kitchen |
| `…6th_fh_master_bathroom` | Entrance and Kitchen | Master Corridor (the closet lives there in the map) |
| `…6th_fh_mbr` | Master Bedroom | Master Bedroom and Master Bathroom (second row appended) |

New device id `master_corridor__underfloor_heating`. The ids
`master_bathroom__`, `entrance__` and `kitchen__underfloor_heating` keep
their names but now drive different relays.

### Still open

- [ ] Kitchen and corridor floor not yet confirmed by feel with TH4 on, and
  TH4's switch/lamp was not re-checked after the lamp test.
- [ ] Lounge+Dining not floor-tested (lounge end vs dining end).
- [ ] Utility Room: the owner reports its floor is wired to its own separate
  panel; what `light.knx_switch_6th_fh_utility` drives is unknown.
- [ ] 5th floor: nothing tested. The plan has 9 zones for 9 relays but the
  grouping differs (plan zones 6 and 7 are separate, the relay is "Guest
  Bathroom+Small Guest room"; relays exist for both Sauna and Downstairs
  toilet where the plan shows one small zone, 11).
- [ ] Relabel the "MBR bathroom" thermostat on the panel and rename the HA
  entity once the owner agrees.

## 2026-12-08 — Underfloor heating by level: Off / Low / Medium / High on the 6th floor

The dial thermostats sit in the electricity cupboard and are awkward to
reach, so the owner asked for the heating to be adjustable from the app.

### What the house can measure (read-only survey)

- No floor temperature anywhere, and nothing on the KNX bus but A/C
  setpoints (`10/3/x`, sent by the wall controllers; no measured values).
- Room air from the Echo devices in the Master Bedroom, Lounge and Kitchen
  (`sensor.*_alexa_temperature`, via Amazon's cloud). They track the floor
  heating, but go `unavailable` for 5-10 minutes many times a day, once for
  70 minutes in the week checked.
- Room air from the A/C units. Not usable: the bedroom unit reads 25-28 °C
  where the Echo reads 19-22 °C, and one lounge unit sits about 4 °C above
  the other.
- Nothing at all for the Master Bathroom, the walk-in closet, the Entrance,
  or the 5th-floor Guest Bathroom and Downstairs Toilet.

### Tried and withdrawn the same day: Echo-fed thermostats

Two `generic_thermostat` helpers (bedroom, lounge) on the Echo readings,
with a stale-reading cut-off. They worked — the bedroom one switched TH1 off
by itself at 23.9 °C — but the owner judged a thermostat on an unreliable
reading the wrong tool and asked for fixed levels instead. Helpers, wrapper
switches and the cut-off automation were deleted; nothing of them remains.

### Built in Home Assistant (UI helpers, not in this repository)

| Selector (`input_select`, options Off / Low / Medium / High) | Relay | Panel | Offset |
| --- | --- | --- | --- |
| `master_bedroom_floor_heating_level` | `light.knx_switch_6th_fh_mbr` | TH1 (bedroom + bathroom) | 0 |
| `lounge_floor_heating_level` | `light.knx_switch_6th_fh_lounge_dining` | TH3 | 20 |
| `kitchen_floor_heating_level` | `light.knx_switch_6th_fh_entrance_kitchen` | TH4 | 40 |
| `walk_in_closet_floor_heating_level` | `light.knx_switch_6th_fh_master_bathroom` | TH2 | 30 |

`automation.floor_heating_levels` (id `floor_heating_levels`) runs every
minute, on any selector change, and at Home Assistant start. For each zone
the relay is on while `(minute + offset) mod 60` is below 20 (Low), 40
(Medium) or 60 (High). The offsets stagger the zones through the hour so
they do not all draw power together. Off switches the relay off once, when
the level is set, and then leaves the relay alone — so a relay can still be
switched by hand (a lamp test, the live app's old buttons) while its level
is Off. On any other level the automation puts the relay back within a
minute.

The Utility Room relay is left out (its floor is on its own panel). The 5th
floor is unchanged: plain relays.

Tested on the closet zone: High switched the relay on, Low in the resting
part of its hour switched it off, Off left it off, and a relay switched on
by hand under level Off was still on a tick later. Setting the bedroom to
Medium switched TH1 on. Starting levels: bedroom Medium, lounge High (its
floor test is still running), kitchen High (TH4 was already on; the floor
does not heat — contractor memo), closet Off.

The dials stay at I as the floor-temperature ceiling and should be set once
to about 28-30 (they were at 40).

### App change

`level_entity` on the six 6th-floor `floor_heating` rows
(`data/entity_map.json`). For such a device every command goes to the
selector, never the relay (`web/src/lib/floorLevel.ts`): a new
`set_heat_level` command (off / low / medium / high), `turn_off` = Off,
`turn_on` = Medium. "On" now means a level is set; the card
(`FloorLevelCard`) shows the four-way segment and "heating now" / "resting"
from the relay. Device ids are unchanged. Auto-off timers count from when
the level was set. Agents (assistant, MCP) send the level as a number 0-3.

Checked in the app against a stand-in Home Assistant serving a capture of
the live states (a local run starts a second scheduler, which must not
command the real house): Systems → Underfloor heating and the Master
Bedroom room view show the levels, and tapping Low (lounge) and High
(closet) sent `input_select.select_option` to the right selectors, both
read back verified.

### Still open

- [ ] Deploy: until this is merged the live app's heating buttons still
  switch the relays directly, and on a zone whose level is not Off the
  automation will undo them within a minute.
- [ ] Whether Low / Medium feel right (20 / 40 minutes an hour), and
  whether a fourth level is wanted.
- [ ] Shelly H&T Gen3 sensors were bought for the bathroom, closet and
  entrance; with levels they are for display only.
- [ ] Floor temperature proper needs the buried probes read on KNX — a
  question for the installer (probe type, compatible input module).
- [ ] The A/C and the floor heating can run against each other (the bedroom
  A/C cooled overnight on 7-8 December with TH1 on). The owner accepts this.

## 2026-12-08 (evening) — Underfloor heating by level: the 5th floor too

The owner asked for the same Off / Low / Medium / High control on floor 5.

- Home Assistant: nine more selectors, `input_select.<zone>_floor_heating_level`
  for `daniel_s_study`, `daniella_s_study`, `den`, `downstairs_toilet`,
  `guest_bathroom` (the "Guest Bathroom+Small Guest room" relay), `gym`,
  `large_guest_room`, `medium_guest_room` and `sauna` (the sauna room's floor,
  not the heater). `automation.floor_heating_levels` now cycles 13 zones;
  the 5th-floor offsets are 10, 50, 15, 35, 55, 5, 25, 45 and 52 minutes.
- Daniel's Study was set to High, because its relay had been on since
  6 December; the other eight start at Off.
- App: `level_entity` on the nine 5th-floor `floor_heating` rows. Only the
  Utility Room (its own panel) is still a plain relay.

Still open: no 5th-floor floor has been tested by feel, and the plan's zones
do not line up with the relays there (see 2026-12-07), so a room's control
may heat a different floor than its name says.

## 2026-12-09 — Swipe an automation to delete it; the sauna A/C "follow rule" is a follower, not an automation

Owner: "Delete the automation that turns the air conditioning on in the
sauna." Two things came out of it.

**It isn't an automation.** The two Saturday Sauna time switches do include
an A/C step, but the rule the owner meant is the **Sauna follower** (sauna
on → Sauna A/C on at 18°, fan high; sauna off → A/C off), a standing house
rule in `lib/saunawatch`, switched from its own card on the Automations
screen ("Sauna follower — room A/C"). The house connector (MCP) exposes
only time switches and timers, so the follower can't be paused from a
conversation — only from that card. Left for the owner to flip; nothing was
deleted.

**Swipe to delete.** Automation rows now swipe left (`SwipeToDelete` in
`app/automations/page.tsx`): a short drag reveals a red Delete behind the
row for a tap, a long drag past 55% of the row deletes outright. Both go
through the same `confirm()` as the footer's Delete button, which stays.
Pointer events with `touch-action: pan-y`, so the page still scrolls
vertically; a drag that moved the row swallows the tap that would have
expanded it, and tapping an open row closes it. Only rows the user may
delete swipe (`canDelete` — admins anything, others their own). Thresholds
are pure (`lib/swipe.ts`) and tested; `npm test` 703/703, typecheck clean.

- [ ] Live check on the phone: swipe a row left, see Delete, tap it, cancel
  the confirm — row snaps back. Vertical scroll over a row still scrolls.

### Same day — the follower cards swipe too (to Pause)

Owner, after the deploy: "I have the sauna follower for AC, which is still
on, and I still can't swipe to delete it." The follower cards (Sauna, Gym
TV, TV, Sleep sense) are standing house rules with no delete — only the
toggle at the right of the card pauses them — and the swipe applied to
automation rows only. Now the same gesture works on those cards and reveals
an accent-coloured **Pause** instead of a red Delete; a tap or a long swipe
does what the toggle does (no confirm — it's reversible). A paused follower
doesn't swipe; its toggle brings it back. Same `SwipeToDelete`, with a
`label` prop.

The connector (MCP) still can't pause a follower; the owner's "still on"
means the toggle wasn't found or didn't register — worth a look at the card
on the phone (the toggle is the pill at the right edge; it is disabled for
accounts that can't program).

- [ ] Live check: swipe the Sauna follower card left → Pause → the card
  dims and reads "paused"; the toggle re-enables it.

## 2026-12-11 — The app lost the house for five hours while Home Assistant was fine: Railway could not reach the Nabu Casa address

### Symptom

Friday morning. The "Blinds Up (open spaces)" sunrise step did not run.
Day mode from the wall keypad lit the rooms, but the TVs did not follow.
The Home view showed a red banner — Safari's own
"The string did not match the expected pattern." — over a house reading
"0 lights on", every tile "all off", "0 shades", the floor's A/C mode
"unknown" and the mode chips gone; only the two custom scenes survived.
Nothing was wrong with the house: the wall panels, Home Assistant's own UI
on the LAN **and** its Nabu Casa URL all worked throughout.

Everything that failed goes through one link — the app's server on Railway
→ the Nabu Casa remote address → Home Assistant. The sunrise automation
runs in the app's scheduler, the TV follower polls Home Assistant from the
app, and the mode chips come with the home snapshot. The custom scenes live
in the app's own store, which is why they alone were still there.

### What the logs showed

The Railway export (filtered to errors) told the whole timeline:

| When (UTC) | What |
| --- | --- |
| 2026-12-09 13:22 | PR #164 deployed; one `fetch failed` pair at boot, then clean for 36 hours |
| 2026-12-11 01:12:09 | `[scheduler] timers tick failed: TypeError: fetch failed`, `[sleepwatch] tick failed`, `[sun] refresh failed` — and the same three every 30 s from then on |
| 2026-12-11 06:39 | 1,964 such lines, same replica, and not one of them said *why* |

So the link died at **03:12 house time**, well after the deploy, and the
deployment was not involved. `fetch failed` is Node's wording for a
failure before any HTTP happened — a name that would not resolve, a
refused or reset connection, a bad certificate — and the reason lives in
`err.cause`, which nothing here logged.

Meanwhile, from a cloud session (not on Railway), an unauthenticated
`GET /api/` to the house's `*.ui.nabu.casa` address answered Home
Assistant's own `401 Unauthorized` at 06:43:28Z. The remote link was up for
the internet at large. It was only Railway that could not get through. (That
probe is the "Login attempt failed from 160.79.106.147" notification in
Home Assistant — the session's exit address, not an intruder.)

### What was tried, in order

1. **Restarting the Railway service** (about 06:40Z): no effect. The MCP
   connector's `get_home_state` still answered "Home Assistant is not
   answering: fetch failed" afterwards. The app appeared to load once, which
   was a cached page.
2. **Nabu Casa's 2026-12-10 notice** — remote access being disabled for
   Home Assistant ≤ 2026.12.1 over a vulnerability, the very update the Green
   was offering that morning — was the leading theory for a few minutes,
   and wrong: the remote URL answered from outside, so nothing had been cut.
3. **The Home Assistant core update** (restart at 06:43Z). The first
   successful snapshot carries timestamps from 06:43:47Z, seconds after
   "Home Assistant has started". Whole house back: 115 lights, 16 floor
   zones, 12 A/C zones, 13 shades, both beds. Still unavailable afterwards:
   the three outdoor speakers (6th-floor balcony, master balcony, terrace)
   and the 6th-floor Roborock — separate integrations, not this fault.

### Verdict (probable, not proven)

A path problem between Railway's US West region and the Nabu Casa node the
house was attached to. Nabu Casa's status page had an open incident on its
Oregon node since 2026-12-09 20:34Z — connection problems from some
networks — whose mitigation "takes effect when Home Assistant next starts",
because a restart reconnects the instance to a different node. The
restart did exactly that and the path came back at once. It cannot be
proven from the logs because the logs had no cause; that is the first fix
below.

### What changed

- `lib/ha.ts` — `haFetch` now rethrows a pre-HTTP failure with the cause in
  the message (`fetch failed: getaddrinfo ENOTFOUND …`,
  `fetch failed: CERT_HAS_EXPIRED …`, both halves of a happy-eyeballs
  `AggregateError`), and our own 5 s abort as "Home Assistant did not answer
  within 5s". Every logger and `/api/health` get it for free.
- `lib/fetchError.ts` — `networkError` also translates a body that would
  not parse, so the home page says "the house server didn't answer
  properly" instead of quoting Safari. The home page's refresh path now
  uses `errorFrom` / `networkError` like the rest of the app (it was the one
  caller still doing `(await res.json()).error` on an error response — the
  2026-08-30 Terrace Music bug, never fixed here).
- `lib/systemSummary.ts` — zero devices reads "not loaded", never "all
  off". The Home view's header says "not connected" under an error, and the
  room cards and the Shades tile say "not loaded" until the first snapshot.
- `OUTAGE_RECOVERY_RUNBOOK.md` §1 — a line telling this fault apart from the
  Control4 one.

### Same morning — the Frames stopped answering Day mode: Home Assistant dropped the Samsung Wake-on-LAN

With the house back, Day mode on the wall still left the 6th-floor Frames
dark. A `turn_on` sent to each of the four sets through the app's own road
(the house connector's `control_device`) answered, for every one of them:

```
service media_player.turn_on failed: HTTP 400
{"message":"Entity media_player.lounge_tv_qe85ls03dauxsq does not support action media_player.turn_on"}
```

That is new. On 2026-09-16 the same entities advertised
`supported_features 24509` with TURN_ON, and the follower's first wake has
always been the Samsung integration's own magic packet. Upstream removed
that implicit Wake-on-LAN from the Samsung TV integration (core issue
#166226, "Samsung TV integration implicit Wake-On-LAN deprecated"; the
removal is reported as shipping in 2026.10.0); on this install the refusal
appeared with the core update applied at 08:43 today. Whatever the exact
release, the result is the same: the Frames' own entities no longer accept
`turn_on`, and the follower died on that refusal **before** it reached its
second road, the SmartThings cloud wake entity (`wake_entity` on the row,
`media_player.living_room_*`), which the Right set has needed since
September because it ignores magic packets anyway.

Fixed in the app: both command roads (`lib/execute` for scenes,
automations, the follower and the connector; the card route for a tap)
fall through to the cloud wake when Home Assistant refuses the local send
as unsupported. Any other failure still fails the command. Whether the
cloud wake alone brings a set up from a long standby is the open question
— Right has done it since September; the others have never had to.

Not done, and the proper fix on the Home Assistant side if the cloud road
proves unreliable: the standalone **Wake-on-LAN integration** plus one
`samsungtv.turn_on` *trigger* automation per set sending a magic packet to
its MAC (the upstream-recommended replacement). Needs the four MACs from
each set's device page.

### The alert that was missing

`lib/hawatch`, on the scheduler's 30 s tick: `GET /api/` on Home
Assistant; after **15 minutes** of unbroken failure, **one email** to every
admin user through Resend (the only channel the app has that does not go
through Home Assistant), naming the cause and the fix; on recovery, one
email and one persistent notification inside Home Assistant saying what
window was missed. One alert per outage, re-armed on recovery, in-memory
(a restart while down restarts the fifteen minutes). `/api/health` now
carries `downSince`, `alertedAt`, `lastOkAt` and `lastError`. If
`RESEND_API_KEY` is not set on Railway the watcher can only log that it
could not send — set it, or there is still nobody to tell.

### Follow-ups

- [x] **Nobody was told.** The house ran five hours without its scheduler
  and followers and the first sign was blinds that stayed down. → the
  watcher above; confirm `RESEND_API_KEY` is set on Railway.
- [ ] **Frames: confirm the cloud wake brings all four 6th-floor sets up
  from standby** on the next Day mode. If not, the Wake-on-LAN integration
  route above.
- [ ] If it happens again: restart Home Assistant first (it reconnects to
  a different Nabu Casa node), then compare the remote URL from a phone off
  Wi-Fi against `/api/health` on the app, which now names the cause.
- [ ] The cloud environment "smarthome" (personal, one allowed host: the
  house's Nabu Casa address, no credentials) was created for the probe and
  can stay for future sessions or be deleted in Settings.

## 2026-12-13 — Morning woke two of the four 6th-floor Frames; the wake is now chased for ten minutes

Morning (house lights on at 07:20:37) brought up Dining Right and the
Lounge TV at 07:21:20 and left Dining Left and Middle dark. At 07:56 both
still read `off`, and a `turn_on` through the connector was refused as on
2026-12-11 ("does not support action media_player.turn_on") — PR #166 with
the cloud-wake fallback was not yet merged, so production still fails the
first send.

What woke the two that did wake is the existing read-back
(`verifyFrameSweep`): its re-sends already go to the SmartThings wake
entity, 30 s apart, three sends in all inside three minutes. Right and the
Lounge TV answered the first of those. Left and Middle did not answer
either — the two sets that in September woke on the magic packet, which
Home Assistant no longer sends.

Changed: an ON sweep now sends up to ten times over ten minutes (30 s
apart for the first re-sends, then every minute), stopping for each set the
moment it reads on; an off keeps its three sends in three minutes. If Left
and Middle still stay dark after ten cloud wakes, the cloud road does not
reach them from standby and the answer is the Wake-on-LAN integration on
the Green (2026-12-11 entry), not more sends.

## 2026-12-13 — Seven Shelly H&T Gen3 room sensors commissioned and shown in the app

Seven Shelly H&T Gen3 sensors were added to Home Assistant one at a time,
numbered in the order they came up, and each given a room. All are on USB
power and on DHCP.

| # | Shelly id | Label ends | Room |
| --- | --- | --- | --- |
| 1 | `shellyhtg3-9070694e4f94` | 4E4F94 | Daniel's Study |
| 2 | `shellyhtg3-9070695acbac` | 5ACBAC | Lounge |
| 3 | `shellyhtg3-70af09e50d48` | E50D48 | Master Bedroom |
| 4 | `shellyhtg3-9070695ae30c` | 5AE30C | Master Bathroom |
| 5 | `shellyhtg3-9070695ae2e4` | 5AE2E4 | Gym |
| 6 | `shellyhtg3-9070695b5864` | 5B5864 | Den |
| 7 | `shellyhtg3-9070695b5064` | 5B5064 | Daniella's Study |

Numbers 6 and 7 differ by one character. The id is the tail of the MAC,
printed on the back label and the box.

What we learned:

- **Entity ids are not stable.** Home Assistant renames a sensor's entities
  when the device is given an area, so the app never stores an entity id for
  these. It finds each sensor by the Shelly id inside the entity id
  (`…shellyhtg3_<id>_temperature`, `_humidity`, `_last_seen`).
- **The H&T sleeps even on USB power.** It ignores incoming connections
  between reports. A probe of every address on the LAN through the Shelly
  config flow found none of them, sensor 1 included. Adding one means
  pressing its button and tapping Add on the Discovered card.
- **No static address needed.** The sensor pushes to Home Assistant; nothing
  dials it. What matters is the Green staying on `10.0.0.69`, and its router
  reservation is still against the wrong MAC (September entry).
- **Area and name edits are websocket-only.** They cannot be made over the
  REST API, so the areas were set by hand in the Home Assistant UI. The
  devices still carry their Shelly ids as names there.

In the app: `data/room_sensors.json` holds the table above. The home
snapshot and the connector's `get_home_state` carry a `roomSensors` map,
room → number, temperature, humidity, last seen and a stale flag (no report
for six hours). A room card shows the sensor's reading in place of the A/C's
own thermometer, and the room page shows temperature, humidity and the
sensor number under the title, or says the sensor is not reporting. Display
only: nothing is driven from these readings yet.

## 2026-12-13 (midday) — Two sensors on flat-looking batteries; the first rule on a room sensor: the shower follower

**Batteries.** Sensors 4 (Master Bathroom) and 5 (Gym) run on batteries; the
other five are on USB. After being placed in their rooms both went silent
for three hours while their displays showed a healthy reading with full
signal. The display is e-ink: it keeps its last image with no power at all,
so it proves nothing. The batteries were not seated correctly. Once they
were, both reported within a minute, and Home Assistant showed
`external_power` off and battery 100 %. To tell a frozen display from a live
one: breathe on the vents and press the button; the humidity should jump.
On batteries the H&T reports only when the reading moves or on an
occasional check-in, so a reading an hour or two old is normal there.

**Shower follower** (`web/src/lib/steamwatch.ts`, owner request). When the
Master Bathroom's humidity rises 8 points over the room's own normal, on a
report no older than ten minutes, the vent and the mirror (its light also
heats the glass) are switched on. When the humidity is back within 3 points
they are switched off.

- The normal is a slow-moving baseline learned from the sensor's reports,
  frozen while a shower runs. The first reading after a start or a
  re-enable is a baseline, never an action.
- It switches off only what it switched on, and only if that still reads
  on. A mirror already on stays on; a vent switched off by hand is not
  switched back.
- 45 minutes at most. After a time-limit stop it waits for the air to clear
  before it will start again; if the air never clears, after three hours
  the current level becomes the new normal.
- An unreadable sensor changes nothing, except that the time limit still
  applies.
- Pause it on the Automations page (If → then), or `POST /api/steamwatch`.
  A pause mid-shower leaves the vent and mirror as they are.

The thresholds (8, 3, ten minutes, 45 minutes) are first guesses, not yet
tested against a real shower. The audit log records humidity and baseline
on every start and stop, which is what to read when tuning them. The towel
rail is not part of the rule.

## 2026-12-13 (afternoon) — Fifth outage: Core 3 moved to 10.0.0.40; repaired remotely in 13 seconds

Power went out and came back; Home Assistant booted at 16:05 house time.
Control4 came up in `setup_retry` ("Timeout connecting to Control4
controller at 10.0.0.34"), all 146 Control4 lights and every A/C zone
unavailable. The self-heal reload fired at 16:06 and did not take. The
self-heal repoint never fired: `sensor.c4_ip_watch` had read `unknown`
during the boot and would not have scanned again for twelve hours (the §7
trap in the runbook, again).

Repair, at 16:27, from a cloud session through the Nabu Casa URL with an
admin token held by the session's proxy:

1. `homeassistant.update_entity` on `sensor.c4_ip_watch` → `10.0.0.40`.
2. `tools/c4_recover.py diagnose` → "the Core 3 moved — 10.0.0.34 -> 10.0.0.40".
3. `tools/c4_recover.py repoint --ip 10.0.0.40 --yes` → entry loaded,
   146/146 lights back, 13 seconds, no Home Assistant restart.

Afterwards: `sensor.c4_configured_host` 10.0.0.40, drift off, all covers
available. Eight Sleep was in `setup_error` and loaded on one reload.

Still down when this was written: **CoolMaster** (`10.0.0.90`), in
`setup_retry` with "Unexpected status line format: ['No', 'UID']" before
and after one reload, so all 16 A/C zones are unavailable. The gateway
answers but lists no indoor units. Not diagnosed; one reading is that the
A/C system itself has no power (the house may be on the generator, which
nothing here can see). Twenty media players (Samsung TVs, outdoor and
kitchen speakers, VSSL) are also unavailable.

Two things this outage adds to the list in runbook §9:

- The self-heal repoint depends on a sensor that can be empty for twelve
  hours after exactly the boot it exists for. It should refresh
  `sensor.c4_ip_watch` itself a few minutes after start, and again before
  giving up.
- Nothing tells grid from generator. A sensor on a circuit the generator
  does not back would answer it.

## 2026-12-13 (evening) — Grid or generator: read from the A/C gateway

The house's generator carries most circuits but not the air conditioning.
Nothing measures the supply. During this afternoon's outage, with the
house confirmed on the generator, the only thing down that had been up on
grid power was the A/C: the CoolMaster gateway (`10.0.0.90`) answered but
listed no indoor units ("No UID"), so all sixteen of its lines
(`climate.l1_101` … `climate.l1_202`) were unavailable, from 15:56 house
time. Lights, shades, floor heating and the room sensors were all up. The
Control4 thermostats behind the app's A/C cards
(`climate.ac_heating_a_c_*`) kept reading normally, so the cards looked
healthy while their commands could do nothing.

The owner took that as the fingerprint. `web/src/lib/powerwatch.ts` reads
it on the scheduler tick:

- every CoolMaster line unavailable → generator; any line readable → grid;
  no lines at all, or Home Assistant unreachable → unknown, hold.
- Generator must hold three minutes before it counts (a Home Assistant
  restart on grid power also blanks the lines briefly); grid, one minute.
- One email to the admins and one Home Assistant notification per change.
- The home page shows "Probably running on the generator since HH:MM" and
  says the A/C controls will not do anything. `/api/health` and the
  connector's `get_home_state` report `power.source` and `power.since`.

It is an inference from one outage. A CoolMaster fault on grid power reads
the same, which is why the wording says "probably". The owner notes the
generator itself starts within seconds; the nine minutes between the A/C
dropping (15:56) and Home Assistant's boot (16:05) is the gateways and
Wi-Fi coming back. The app's own A/C entities do not show the outage;
greying out the A/C cards while on the generator is not built.

## 2026-12-13 (17:00) — Grid back; the return was seen nine minutes late; CoolMaster reload automation added

The grid returned at 16:59:47 house time (every Control4 light dropped out
of Home Assistant then and was back at 17:07; Control4 reloaded by itself,
still on `10.0.0.40`). The app kept saying "generator" until 17:09,
because the CoolMaster entry was still in `setup_retry` ("No UID") and
Home Assistant retries it at growing intervals. One manual reload at 17:09
brought all sixteen lines back, and `powerwatch` read "grid" within the
minute. So the fingerprint holds in both directions, but the way back is
only as fast as Home Assistant's next retry.

The app cannot reload the entry itself (its token is not an admin's). The
fix is inside Home Assistant, created through
`POST /api/config/automation/config/coolmaster_self_heal_reload`:

- **CoolMaster self-heal: reload while every A/C line is unavailable**
  (`automation.coolmaster_self_heal_reload_while_every_a_c_line_is_unavailable`).
  Every two minutes, if every `climate.l<n>_<nnn>` line is unavailable, it
  calls `homeassistant.reload_config_entry` on `climate.l1_101`'s entry.
  On the generator the reload just fails again.

Tested by firing its action once with the condition skipped: the entry
reloaded and all sixteen lines stayed available. Its condition has not yet
been seen firing in a real outage. With it, the app should show the grid
back within about three minutes of the A/C system having power.

## 2026-12-13 (evening) — Load shedding on the generator

Owner request, the same day the generator reading went in: while the house
is on the generator, switch off the heavy electric heating, and put it
back when the grid returns. `web/src/lib/loadshed.ts`, called by
`powerwatch` on its two edges.

- **Off on the generator:** every underfloor-heating zone (a level zone is
  set to Off through its selector and its level remembered; a plain relay
  zone is switched off), both towel rails, both water boilers
  (`light.knx_switch_boiler_6th_floor`, `light.knx_switch_boiler_roof`),
  and the sauna heater if it is heating.
- **Back on the grid:** everything it switched off, floors at their
  remembered level — only what still reads off, so a setting someone chose
  during the outage stands. The sauna is never restarted.
- It acts on the edges only. Something switched on by hand or by a
  schedule during an outage is left alone.
- What it shed is kept on the volume (`/data/loadshed.json`), and the
  generator and grid notifications list what was switched off and on.
- Pause it on the Automations page ("Generator — shed heavy heating") or
  `POST /api/loadshed`. Pausing while loads are shed restores them at once.

Known limits. Nobody has confirmed which of these loads the generator
carries; the rule switches them off either way. The shed happens when the
app confirms the generator, which after a real cut is ten minutes or more
in (Home Assistant and the network reboot first, then three minutes of
confirmation). A broken A/C gateway on grid power reads as the generator
and would switch the heating and hot water off; the notification says what
was switched off, and pausing the rule puts it back. Not yet seen in a real
outage.

## 2026-12-13 (evening) — Floor levels do not survive a Home Assistant restart on the 5th floor; relays left on at Off

Found while checking the load-shedding rule against the live house.

- **Levels reset.** `input_select.large_guest_room_floor_heating_level` and
  `…downstairs_toilet…` went Low → Off at 2026-12-11 06:42 UTC, and
  `…daniel_s_study…` Low → Off at 2026-12-13 13:56 UTC. Both moments are
  Home Assistant restarts (the 2026.12.2 update; this afternoon's power
  cut), and neither change has a logbook entry, so nobody made them. The
  6th-floor selectors (Master Bedroom, Kitchen) kept their levels through
  the same restarts. Cause not found.
- **Relays left on.** The "Floor heating levels" automation switches a
  relay off once when its level is set to Off, then leaves it alone. A
  level that becomes Off by a restart is not such an event. The Downstairs
  Toilet and Large Guest Room relays have read on without a break since
  2026-12-11 06:39 UTC, and Daniel's Study since this afternoon, each with
  its level at Off. Only the cupboard dial limits them. Left as found,
  pending the owner's choice between Off and their old Low.

What changed in the app (`loadshed.ts`), because an outage is exactly a
restart: while the house is plainly on grid power the app notes each
zone's level on its own volume. When it sheds, a zone whose selector reads
Off but was at a level on grid power is restored to that level afterwards,
and a relay still on at level Off is switched off directly.

Still to fix in Home Assistant: why those selectors reset, and the levels
automation should switch a relay off whenever its level is Off, not only
on the change.

## 2026-12-13 (evening) — Floor levels: stuck relays cleared, the automation fixed, and a safety net for restarts

Follow-up to the entry above, with the owner at the thermostat panel.

- **Rooms.** The owner's photo of the 5th-floor panel showed TH10 (Large
  Guest Room), TH9 (Daniel's Study) and TH11 lit while the app showed all
  three at Off. All three relays were switched off at 17:53. Settled with
  the owner: Daniel's Study and the Guest Bathroom at Low, Large Guest Room
  and Downstairs Toilet at Off. The Guest Bathroom had been set to Low on
  8 December and was reset to Off by the 11 December restart with its relay
  off, so it had been cold since. TH11 is assumed, not verified, to be the
  relay Home Assistant calls Downstairs Toilet.
- **Automation.** "Floor heating levels" gained a trigger (any zone relay
  going from unavailable to on) and now also switches a relay off at level
  Off when Home Assistant starts or a relay comes back from unavailable.
  It still leaves a relay alone at Off otherwise.
- **Safety net** (`web/src/lib/levelkeeper.ts`). While the house is
  plainly on grid power the app notes every zone's level on its volume
  (`/data/floorlevels.json`). A restart stamps every selector with the same
  `last_changed`; a zone that reads Off, was at a level in the note, and
  shares that stamp with at least five selectors is set back to its level,
  and a notification inside Home Assistant says which. A floor a person
  switches off has its own stamp and is left alone. Nothing is put back on
  the generator. `loadshed.ts` now reads the same note.

Known gap: a floor switched off by hand during an outage, followed by a
restart when the grid returns, would be put back to its earlier level.

Still open: why the nine 5th-floor selectors reset at all. Unconfirmed
guess: they were created with an initial value of Off ("the other eight
start at Off", 2026-12-08), which Home Assistant re-applies at boot.
Checking needs the websocket API (`input_select/list`, `input_select/update`).
The safety net has not yet seen a real restart.

## 2026-12-13 (night) — Floor levels: the reset is confirmed, the fix is not yet made

Read from the selectors' history over REST (8 to 13 December):

- All nine 5th-floor selectors were written as Off at every Home Assistant
  start: 2026-12-11 06:42:46 UTC, 2026-12-13 13:56:00 and 14:05:15. The
  four 6th-floor selectors kept their level at each of the three.
- Daniel's Study was not an exception. It was reset on the 11th like the
  rest and was set to Low again by hand on the 12th at 15:18 UTC.
- The 11 December restart wiped six rooms that had been at Low: Daniel's
  Study, Daniella's Study, Den, Downstairs Toilet, Guest Bathroom, Large
  Guest Room and Medium Guest Room (seven with the study).
- All thirteen are storage helpers (`editable: true`), none in YAML.

This is what an `initial: Off` on the nine would do: Home Assistant applies
an initial value at every start and skips restoring the last state. The
stored config itself was not read, because `input_select/list` and
`input_select/update` are websocket-only and the cloud session's token is
injected into HTTP headers, which the websocket does not use. The fix
(clear `initial` on the nine, then one restart to prove it) needs a session
on the house network with an admin token. Until then
`web/src/lib/levelkeeper.ts` puts a reset floor back.

## 2026-12-13 (night) — Floor levels: the cause was `initial: Off` on the nine 5th-floor helpers; cleared and proven by a restart

Done from the dev Mac on the house LAN, over the websocket API, with the
owner's go-ahead for the change and for the restart.

**Cause.** The nine 5th-floor selectors were created with an initial value
of Off. Home Assistant applies an initial value at every start and only
restores the last state when there is none.

**Evidence.**

- `input_select/list` (Home Assistant 2026.12.2) returned 13 helpers, the
  13 floor levels. The nine 5th-floor ones each carried `"initial": "Off"`;
  the four 6th-floor ones had no `initial`. All 13 are storage helpers,
  none in YAML.
- History, 8 to 13 December: every 5th-floor selector that was at Low went
  to Off at 2026-12-11 06:42:46 UTC, and Daniel's Study (set back to Low by
  hand on the 12th at 15:18) again at 2026-12-13 13:56:00. The four
  6th-floor selectors have no row at either moment.

**Change.** `input_select/update` on each of the nine, sending its stored
name, options and icon and no `initial`. On this version an update replaces
the stored item, so a field left out is dropped (`_update_data` in
`input_select`; confirmed on the Gym helper before the other eight).
Afterwards none of the 13 has an `initial`, and id, name, options and icon
are otherwise identical. No helper was deleted or recreated, nothing under
`.storage` was edited by hand, and no automation was touched. All 13 levels
read the same before and after: Daniel's Study and Guest Bathroom at Low,
the other seven 5th-floor zones at Off, the four 6th-floor zones at Low.

**Restart.** `homeassistant.restart` requested at 16:15:13 UTC; down at
16:15:44, answering again at 16:16:05.

- Each of the 13 selectors has one new history row at 16:16:16 with the
  level it had before. Daniel's Study and Guest Bathroom came back as Low
  with no Off row, so the safety net (`levelkeeper.ts`) had nothing to put
  back.
- No `smarthome_floor_levels` notification; no persistent notifications at
  all.
- 168 lights and 31 climate entities available, none unavailable. 46
  switches and covers read unavailable or unknown two minutes after the
  start; 45 of them read the same just before the restart. The other,
  `switch.lounge_alexa_do_not_disturb`, was off before; the Lounge and
  Kitchen Alexa entities have gone unavailable and come back every few
  minutes since the 13:56 power cut (six times before this restart), so
  that is the Alexa integration, not this change. Not looked into.

A level helper made in future must be created without an initial value.

## 2026-12-17 — Shower follower retuned after its first three days

From the Master Bathroom sensor and the vent and mirror history, 13 to 16
December:

- The follower fired on all three evenings (13th 17:25, 14th 18:02, 15th
  20:51 house time) at 59 to 63 % humidity. Each time the vent ran to the
  45-minute limit: the room took two to four hours to come back within 3
  points of normal, so "air cleared" never ended a run.
- It missed a short morning shower on the 14th (60 % at 10:16, back to 55 %
  four minutes later) and fired 22 minutes late on the 15th (53.3 % at
  20:29, a rise of about 6, then 58.8 % at 20:51).
- The mirror went off 25 minutes after each start. That is not this rule
  and has not been traced.

Changed in `web/src/lib/steamwatch.ts`: `START_RISE` 8 to 6 points and
`MAX_RUN_MS` 45 to 90 minutes. Not yet seen against a real shower.

## 2026-12-17 — The Sauna room's A/C is retired

Owner: the Sauna room's A/C "isn't working and won't ever". Remove
whatever switches it on with the sauna or the Pre-workout routine, and
switch it off whenever it is switched on.

- **Removed:** the sauna follower of 2026-07-26 (`lib/saunawatch`, its
  route, its card on the Automations page, `SAUNAWATCH_PATH`). The sauna
  starting or stopping no longer touches any A/C.
- **Retired devices** (`web/src/lib/retired.ts`): a short list, today
  `climate.ac_heating_a_c_sauna` (CoolMaster unit L1.103).
  `executeOnDevice` drops every command for a retired device except
  `turn_off`, quietly, so a scene or automation that still names it runs
  clean for the rest. Scene capture skips it.
- **Watcher** (`web/src/lib/retiredwatch.ts`), on the 30 s tick: if the
  thermostat or the unit reads anything but off, it sends off, audited as
  `retired_off`; at most one command per ten minutes while it still reads
  on. On its first tick it also deletes the device's steps from every
  stored scene, which is how Pre-workout loses its Sauna A/C step.
- No pause switch: un-retiring is a code change.

The unit read `cool` in Home Assistant from 07:00 house time today, before
this change. The device still shows in the app; switching it on there is
undone within about half a minute.

## 2026-12-18 — Frames stayed dark on Day mode: SmartThings refuses the cloud wake; local Wake-on-LAN restored

Owner, 06:40 house time: Day mode left the four floor-6 Frames dark, and
Lights 6 off then on did not bring them back either.

**Cause.** Since the 2026-12-11 core update the only wake was SmartThings'
cloud "switch on". Home Assistant's four SmartThings TV entities last
changed on 2026-12-16 at 05:46 UTC and still read "on" after the Night
press of the 17th darkened every set. Reloading the SmartThings entry on
the 18th at 04:39 UTC produced the reason: `setup_retry`, "SmartThings API
quota exceeded. SmartThings requires an active API plan with remaining API
usage quotas". The relay automation and the app's follower both ran
(04:02 call_service, 04:37 knx_event ×3); their sends went to a cloud that
no longer acts on them. Dining Right and the Lounge TV did come on at
04:39:13 and 04:39:15, cause not established (a late cloud command or a
remote). Since the reload the SmartThings entities read unavailable; the
entry retries by itself.

**Fix in Home Assistant** (made over REST, 2026-12-18 04:41 UTC):

- Added the Wake on LAN integration (one entry, the Lounge TV's MAC,
  broadcast 10.0.0.255), which registers `wake_on_lan.send_magic_packet`.
- New automation `frames_wake_on_lan`, "Frames: wake over the network when
  Home Assistant is asked to turn one on": a `samsungtv.turn_on` trigger
  per floor-6 Frame, sending three rounds of magic packets to each of the
  set's MAC addresses (Left 2c:99:75:d3:18:c9 and 94:e6:ba:f1:bf:1c, Middle
  2c:99:75:d3:18:c4 and 94:e6:ba:f7:9b:ba, Right 94:e6:ba:f1:bf:fe, Lounge
  28:e6:a9:c7:1a:ec). With it the Frames' own entities support turn_on
  again (features 24381 → 24509).
- Proof: `media_player.turn_on` on Dining Left and Middle at 04:41:49 UTC;
  they read on at 04:41:54 and 04:42:00. Right and Lounge were already on,
  so the packet is unproven for those two.

**Fix in the app.** `executeOnDevice` already sends the local turn_on
first, so a press now wakes by the network. `reassertCall`
(`lib/knxLights.ts`) sent every re-assert to the cloud entity; re-asserts
now alternate local, cloud, local.

Not done: the Den TV (unavailable in Home Assistant, no MAC on record) and
the other Samsung sets have no wake automation. SmartThings' quota is the
owner's account matter. Day mode itself has not yet been pressed with this
in place.

## 2026-12-20 — Sixth outage: Core 3 back on 10.0.0.33; the self-heal sat idle for six hours, and why

Times are UTC; house time is two hours ahead.

**What happened.** Power cut in the afternoon. Home Assistant booted at
13:39. Control4 came up in `setup_retry` ("Timeout connecting to Control4
controller at 10.0.0.40"); all 168 lights, the underfloor zones and the
changeover relays were unavailable. The app's server could not reach the
house from 13:38 to 14:37. The owner found the house still down in the
evening.

**Why the automatic repair did nothing.**

- `c4_reload_after_boot` ran as designed: it forced the address sensors
  three minutes into the boot, reloaded the entry three times and gave up at
  15:03 with "Control4 did not come back". (The run took 83 minutes, not 27;
  the reload calls were slow while the internet was out.)
- `c4_auto_repoint` never ran. It acts on `binary_sensor.c4_ip_drift`, which
  needs `sensor.c4_ip_watch` to hold an address. The scan at boot (13:39:57)
  and the forced one three minutes later both read `unknown`: the Core 3 was
  not on the network yet. Nothing looked again; the sensor's own interval is
  twelve hours. The drift sensor stayed off for six hours with the Core 3
  sitting at a new address.
- This is the fault the 2026-12-13 (afternoon) entry named and left open.
  The address `10.0.0.40` had meanwhile gone to another device, so pings to
  it answered, which proves nothing.

**Repair, at about 19:48,** from the dev Mac on the house LAN with the admin
token from the Mac's keychain:

1. `tools/c4_recover.py diagnose`: 146/146 lights down, entry `setup_retry`,
   observed address `unknown`.
2. A ping sweep from the Mac put the Core 3's MAC at `10.0.0.33`;
   `homeassistant.update_entity` on `sensor.c4_ip_watch` then read the same.
3. `tools/c4_recover.py repoint --ip 10.0.0.33 --yes`: "repointed 10.0.0.40
   -> 10.0.0.33; entry loaded; 146/146 lights back". No restart.

Runbook §4 afterwards: entry `loaded`, 179 devices, 178 entities, 0/168
lights and 0/31 climate unavailable, both addresses `10.0.0.33`, drift off.
No physical light was checked by a person.

Collateral from the same boot: Eight Sleep was in `setup_error` and loaded
on one reload; Yale's five entities came back on a reload. The stale
"Control4 did not come back" notification was dismissed.

**The fix: keep looking.** New automation `c4_keep_looking`
("Self-heal — keep looking for a box that is down") in
`ha/c4_recovery.yaml`. Every five minutes, while 80%+ of the Control4
entities or of the `climate.l1_*` units are unavailable and the kill switch
is on, it refreshes the four address sensors. A Core 3 or CoolMaster that
joins the network late is now seen within five minutes, the drift sensor
turns on, and the existing repoint takes over on its unchanged thirty-minute
hold. It reads only: 254 UDP datagrams on the LAN and `/proc/net/arp`. The
"did not come back" message now says the house keeps looking and quotes the
current reading.

Installed on the Green the same evening through the File editor API from
the Mac: backup `configuration.yaml.bak-2026-12-20` in `/config`
(byte-verified), write, byte-exact read-back, `check_config` valid,
`automation.reload`, no restart. The live self-heal blocks were compared
with the repo first and matched.

Tested: its condition renders false on the healthy house (178 Control4
entities, 16 units, none unavailable); the 19:55 run ended in
`failed_conditions`; a run forced past the condition finished without
error. **Not tested: the real path**, a boot with the Core 3 arriving late
at a new address. That needs an outage; the next one is the test. Expected
then: "Control4 — repointing now" about 35 minutes after the Core 3 is back
on the network, then "Control4 is back".

Still unavailable and not part of this fault: SmartThings (`setup_retry`,
API quota exceeded on the owner's account, as on 2026-12-18), the Floor 6
Roborock, the Gym Sonos (since 19:43), and the Echo and VSSL devices that
are not in this house. The three Echoes in the house are online.

Runbook §9 is unchanged: a DHCP reservation for `00:0f:ff:9f:3b:44` on the
router ends this, and the reservation Bezeq reported on 2026-09-03 is
evidently not holding (four addresses since).

## 2026-12-18 to 12-21 — Dining Right lost its photos; `frame_art.py` can no longer hang

Owner, 2026-12-18 about 06:39 house time: Dining Right came on showing its
menu, not art. `shell_command.frame_art_dining_right` hung twice until Home
Assistant killed it at 60 s. A short KEY_POWER through
`remote.send_command` switched the set over, and it then showed "No Photos
Yet". Left and Middle, same model, came up in art with their photos.

**The photos (read-only, 2026-12-18 05:30 UTC).** Asked through each set's
own Art API on port 8002, with the token Home Assistant holds, by a
temporary helper on the Green (`/config/frame_probe.py` and two
`shell_command` lines; both removed again, `configuration.yaml` byte-equal
to its backup, Shell commands reloaded, no restart):

| | Dining Right | Dining Left |
| --- | --- | --- |
| Art mode | on | on |
| Current artwork | `MY_F0029`, my photo | `MY_F0097`, my photo |
| My photos (`MY-C0002`) | 36, `MY_F0001`–`MY_F0036` | 104, up to `MY_F0104` |
| Dates on them | all 2026-12-18, 06:49–06:52 | 2025-09-10 to 2026-09-13 |

So on Right it was nothing there, not nothing selected: no photo older than
that morning exists on the set and the numbering had started again at 1.
The 36 are a phone upload made ten minutes after the wake. The earlier
library is gone from the set.

**Cause: not established.** Device information on port 8001 is identical
on Right, Left and Middle (QE32LS03CBUXIL, `23_KANTSU2E_FTV_OS80`, API
2.0.25, Art API 4.3.4.0; `firmwareVersion` reads "Unknown" on all three, so
no firmware number can be compared locally). Right kept its name, its Smart
Hub agreement and Home Assistant's pairing, so it was not a factory reset
of the whole set. History and logbook from 2026-12-17 19:30 to 12-18 05:00
UTC show one difference: Right came on by itself at 04:39:13 UTC, Left and
Middle by Wake-on-LAN at 04:41:54 and 04:42:00. Nothing sent that morning
uploads or deletes content. When the store was emptied, and by what, cannot
be read from anything reachable here.

**What hung.** samsungtvws 3.0.7 applies its `timeout` to each socket read
and reads in a loop until the reply it wants arrives, so the script's 8 s
did not bound the art query on a set that was on and not answering it.

**What changed in `ha/frame_art.py`** (deployed to `/config` through the
File editor API on 2026-12-18 05:36 UTC, byte-exact read-back; the same
file was still there after the reboot of 12-20):

- A watchdog ends the process at 25 s whatever any thread is doing, with
  one word printed. Every call into the library runs in its own thread on
  its own connection and is given 4 s; one that does not come back is
  abandoned.
- New road, result word `key`: the Art API silent twice a few seconds
  apart, or `set_artmode` refused, on a set that is powered on → one short
  KEY_POWER, then ask again (and send the art switch if the set now says
  "not in art"). `failed: key`, exit 1, if it still does not answer.
- Powered on means the set's own device information on port 8001 answered
  `PowerState: "on"` immediately before the press. Anything else — no
  answer, `standby`, an empty field — and no key is sent. Never at a set
  that said art in that run, never under `--check`, at most once per run.
- Unchanged: host and token from the config entry, token never printed,
  one word, exit 0 unless the switch failed. New words besides `key`:
  `timeout` (limit hit, nothing sent) and `failed: timeout`.

**Tests.**

- Against a stand-in for the library (ten cases, each with and without
  `--check`): a set in art, no key, `art`; a set that is off and hangs or
  errors, no key, `unreachable` in 4 s; art query hanging on a powered set,
  one key, `key` in 12 s; `set_artmode` failing on a powered set, one key,
  `key`; the same on a set not known to be on, no key, `failed:
  set_artmode`; a set in art but silent, one key, then the art switch,
  `key`; every call hanging, one key, `failed: key` at 24.1 s; `--check`
  in every case no key, at most 9.7 s. Watchdog alone: `timeout`.
- On the sets, 12-18 05:36 UTC, all in art: Dining Left `art` in 2.2 s and
  still in art; both `--check` commands `art` in about 2.3 s.
- 12-21, first real Morning with the new script (04:16 UTC, relay trace):
  pass one Lounge `art`, Left `art`, Middle `unreachable` in 6.4 s (not yet
  on), Right `art`; pass two `art` four times, each about 3.5 s. No key.
- 12-21 04:18 UTC, all four by hand: Lounge `art` 3.4 s, Left `art` 3.5 s,
  Middle `art` 3.5 s, **Right `set` in 5.6 s**, then `art` when asked
  again.

**Not proven: the key road on a real set.** The owner pressed Home on
Dining Right's remote on 12-21 (time not given) and afterwards reported
"It's showing my art now". By the time that press was known here (04:21
UTC) the set already answered `art` (3.5 s and 2.2 s, nothing sent), so no
run was made on a set known to be on its menu. The only run that found
Right out of art is the one at 04:18:43: the Art API answered at once and
took the switch (`set`, 5.6 s), and no key was needed. Whether the Home
press came before that run is not known. The 12-18 case — art query
silent on a powered set — has not recurred, and the key road is proven
only against the stand-in library.

Second four-set run, 04:21 UTC: `art` four times, 3.5 s each, all four
`PowerState: on` (the Lounge TV had come on by then).

**Found on 12-21 and not changed.**

- A set in standby answers `art`. The Lounge TV read `PowerState: standby`
  and off in Home Assistant (since 12-20 19:35 UTC; the two Wake-on-LAN
  rounds at 04:16 did not bring it on), and the script said `art` for it
  each time. Right answered `art` to both relay passes (04:16:37, 04:17:11)
  and turned on at 04:17:23 — out of art, which is what the hand run at
  04:18:43 found and set right. So `art` from this script does not mean the
  screen is lit, and both passes can be over before a slow set is up. The
  port 8001 power state would tell the two apart; a later third pass is a
  change to the relay. Neither is made here.
- After the 12-20 power cut the sets hold new addresses (Lounge 10.0.0.22,
  Left .25, Middle .9; Right still .29). The script follows the config
  entry, so nothing needed doing.

## 2026-12-21 — Day mode left the Lounge TV dark: it ignores Wake-on-LAN; a power key now follows

Owner, morning of the 21st: Day mode brought up the Dining sets; the Lounge
TV "did not come on at all".

**Evidence** (UTC; house time +2). The press reached Home Assistant at
04:16:03 and the app answered 202. `frames_wake_on_lan` ran for the Lounge
TV at 04:16:46 and 04:18:23, three rounds of magic packets each to
28:e6:a9:c7:1a:ec. At 04:20 the set answered ping and its own device
information on port 8001: `PowerState: standby`, `networkType: wireless`.
SmartThings was still `setup_retry` (quota), so the cloud road did
nothing. On 12-18 the packet had been left "unproven" for this set; it is
now shown not to wake it. Left, Middle and Right woke by packet
(04:16:10, 04:16:49, 04:17:23). Both art passes of the relay answered `art`
for the Lounge TV while it was in standby, so the trace looked healthy.

**Immediate repair.** One `remote.send_command` KEY_POWER through Home
Assistant at about 04:21:30; the set read on at 04:21:43 and answered `art`.

**Fix** (live on the Green, no restart; copy in `ha/frames_wake.yaml`):

- `frame_art.py --power`: read-only, prints the set's own PowerState word
  (`on`, `standby`) or `unreachable`. `shell_command.frame_power_lounge`.
- New automation `frames_wake_key_lounge`: ten seconds after the packets,
  ask the set; only on `standby` send one short KEY_POWER. Mode single with
  a 30 s closing delay: at most one press per 40 s.
- `frames_wake_on_lan` now ends by firing `frames_wake_sent`; the key
  automation triggers on that. A first version triggered on
  `samsungtv.turn_on` directly and made the turn_on call take 44 s, because
  the caller waits for the trigger's actions; with the event it returns in 3 s.
- `/config/configuration.yaml.bak-2026-12-21` is the config before the one
  added shell_command line; `check_config` valid.

**Tests on the Lounge TV.**

| Case | Result |
| --- | --- |
| Set on, turn_on called (04:30:03) | probe `on`, no key, still `art` — PASS |
| Set in standby, two turn_on calls 7 s apart (04:31:42, 04:31:49) | first run: probe `standby`, one key; second run dropped (`failed_single`); `PowerState: on` by 04:31:57, `art` — PASS |

The set was switched off twice for these tests, about a minute each.

**Not covered.** The standby in the tests was 30 s old, not a night's; the
key woke the set after eight hours of standby in the immediate repair, but
through a manual call, not the automation. Dining Right has a single Wi-Fi
MAC too and woke by packet today; it has no key fallback. The relay still
reads `art` from a set in standby. Nobody has confirmed the screen by eye.

## 2026-12-21 — Sauna room A/C: a second, local guard; the follower is confirmed gone

Owner: "I don't want under any circumstances the air conditioning in the
sauna room to go on, either automatically or manually. It's faulty."

- **The follower is gone** since 12-17: no `saunawatch` in `web/src`. Its
  leftover settings (`SAUNAWATCH_PATH`, `SAUNA_AC_TEMP`, `SAUNA_AC_FAN`)
  are now removed from `web/.env.example` and `docs/DEPLOY_RAILWAY.md`.
  Pull request 165, an older removal of the same follower, conflicts with
  main and is superseded.
- **History:** neither `climate.ac_heating_a_c_sauna` nor `climate.l1_103`
  has read anything but off (or unavailable) since 2026-12-17 07:05 UTC.
- **New, in Home Assistant** (`sauna_ac_keep_off`, copy in
  `ha/sauna_ac_keep_off.yaml`, no restart): whenever either entity reads
  anything but off, switch both off; also checked at start and every five
  minutes. The app's watcher needs the app and its link to the house; this
  one does not.
- **Tested:** forced run on the unit while off finished without error and
  both entities still read off. The real path (the unit reading on) was
  not tested: that would mean switching a faulty unit on.
- **Limit:** the app, and now Home Assistant, switch the unit off after it
  reads on. A press on its wall controller still starts it for the seconds
  that takes. Only isolating its power stops that.

## 2026-12-21 — Dining Right ignores Wake-on-LAN too; it gets the same power key

Owner: "add the key fallback for Dining Right too".

**Measured first** (UTC). Dining Right (10.0.0.29, single Wi-Fi MAC) was
switched off at 04:41:43 and `media_player.turn_on` sent the packets at
about 04:42:14. From 04:43:12 to 04:43:38 its port 8001 still answered
`PowerState: standby`: 85 s after the packets it had not woken. What
brought it on at 04:17:23 this morning is not established.

**Added** (live, no restart; `ha/frames_wake.yaml`):
`shell_command.frame_power_dining_right` and automation
`frames_wake_key_right`, the Lounge TV's automation with the set changed.

| Case | Result |
| --- | --- |
| Standby, turn_on (04:44:07) | probe `standby` at 04:44:17, one key at 04:44:18, `PowerState: on` by 04:44:23, art script answered `art` — PASS |
| On, turn_on (04:45:23) | probe `on`, no key, still `art` — PASS |

Not covered: a night's standby; the 12-18 case of this set waking on its
menu. Left and Middle (wired MAC as well) have no key fallback and woke by
packet today. Nobody has confirmed the screen by eye.

## 2026-12-21 — Dining Left and Middle get the key automation too, as a net

Owner: "add the key fallback for Dining Left and Middle too".

**Measured first** (UTC). Both switched off; at 05:13:17 each answered
`unreachable` to `--power` (off, these two do not answer on port 8001 at
all, unlike Right and the Lounge TV, which sit in `standby`). `turn_on` at
about 05:13:17; both read `on` at 05:13:22. They wake by packet in five
seconds.

**Added** (live, no restart; `ha/frames_wake.yaml`):
`shell_command.frame_power_dining_left` / `_middle` and automations
`frames_wake_key_left` / `frames_wake_key_middle`, the same as Right's.

| Case | Result |
| --- | --- |
| On, turn_on (05:14:15) | both probe `on`, no key — PASS |
| Off, turn_on (05:15:49) | both woke by packet; probe `on` at +10 s, no key; both `art` — PASS |

The key itself has never fired for these two: the state it guards against
(`standby` ten seconds after the packets) was not produced. If one of them
is off rather than in standby and ignores the packets, the probe reads
`unreachable` and no key is sent.

## 2026-12-21 — Gym TV: the off now follows the lights within three seconds

Owner: the Gym TV does not go off when the gym lights go off.

**It did, late.** Owner switched the lights off at 06:00:14 UTC; Home
Assistant read the TV off at 06:00:23 and the set (QE55Q60D, 10.0.0.23)
answered `PowerState: standby`. The owner saw the screen still on in those
nine seconds, then confirmed it off. The app's follower acts on its 30 s
tick, so the gap runs to about 40 s (20 s on 12-17), and it does nothing
while the app's link to the house is down.

**Added** in Home Assistant (`gym_tv_off_with_lights`, copy in
`ha/gym_tv_off.yaml`, no restart): on the lights changing on -> off, if the
TV reads on, `media_player.turn_off`. No app change: the follower's own off
stays as a backstop and finds the TV already off. A double power key would
need the app to read the TV in the milliseconds between the lights' change
and this automation's call.

**Test** (lights and TV switched on from Home Assistant, then lights off):
lights off 06:04:41.65, automation ran 06:04:41.65, TV state off
06:04:42.17, set `standby` by 06:04:44. Still off at 06:05:37, after the
app's next tick. One run.

**Seen in passing, not fixed.** The on half is slow or dead: lights on at
04:26:35, TV on at 04:37:53. The Gym TV has no wake automation and the
SmartThings wake is refused; a KEY_POWER through `remote.gym_gym_tv` woke
it from standby in seven seconds. The app's pause switch does not pause the
new automation.

## 2026-12-21 — Gym TV: a power key wakes it when the gym lights come on

Owner asked for the wake offered in the entry above.

**Added** in Home Assistant (`gym_tv_on_with_lights`, copy in
`ha/gym_tv_on.yaml`; one line `shell_command.frame_power_gym` in
`/config/configuration.yaml`, config check valid, shell commands reloaded,
no restart): on the lights changing off -> on, ask the set its own
PowerState; only on `standby`, one KEY_POWER through `remote.gym_gym_tv`;
then, once the TV reads on and the lights are still on, open the Apple TV
app (the follower opens it only on a TV it woke itself, and by its tick
this automation has already woken the set). No app change.

**Tests** (lights switched from Home Assistant, UTC):
- TV in standby: lights on 07:12:01, probe `standby`, key 07:12:02, set
  answered `on` by 07:12:05, Home Assistant read it on at 07:12:12, app
  launch sent 07:12:15. Still on at 07:13:22, after the app's tick.
- TV already on: lights on 07:16:37, probe `on`, no key, TV stayed on past
  the app's tick (07:17:29).
- Lights off after each: TV off within seconds (the off automation).

**Not proven / seen.** Nobody looked at the screen, so the Apple TV app
opening is the service call returning without error, no more. A key sent
by hand eight seconds after the set went off was ignored (set still
`standby` 20 s later): lights off and straight on again can leave the TV
off. A wake after a full night's standby is untested. The app's pause
switch does not pause this automation.

## 2026-12-23 — The generator's controller, read through Datakom's cloud

Owner found that Datakom's phone app ("datakom", Rainbow Scada) shows and
controls the generator, and asked for it in the app. This entry is the
read-only half. Starting and stopping from the app is not built.

**What is there.** The controller is a Datakom D-500 (Rainbow Scada model
code `DK0CD500`, device 12945, site name "Daniel Schreiber"). It is not on
the house network: nothing on `10.0.0.x` answers on the Modbus port or
serves a Datakom page. It reports through its own GSM modem to Datakom's
server, so it keeps reporting when the house internet is down. The same
account works in a browser at `https://rm.datakom.com.tr`.

**How the app reads it.** Datakom publishes no API. `web/src/lib/generator.ts`
speaks the protocol the web page speaks, worked out from the page's own
script: a WebSocket to `wss://rm.datakom.com.tr:464`; the server opens with
a line of arithmetic whose total goes back at sign-in (parsed, never
evaluated; anything of another shape is refused); then `usr_login`,
`devx_list` per folder, `devx_pump` to start the feed. One binary frame per
device arrives about once a minute (47, 59 and 58 seconds apart when
watched). The field offsets come from Datakom's definition file for the
model, `/def/DK_DEVM_datakom_DK0CD500.json`.

- One connection, kept up from the scheduler tick; the latest reading is on
  the volume (`/data/generator.json`).
- Read-only: the file never sends `dev_click`, the message behind the
  page's Stop / Auto / Run / Test buttons.
- A refused sign-in is not retried for fifteen minutes. No frame for five
  minutes drops the connection and starts again.
- Sign-in: `RAINBOW_USER` and the matching password variable on Railway
  (`docs/DEPLOY_RAILWAY.md`). Without them the app shows nothing and
  behaves exactly as before.

**Where it shows.** A Generator card on Systems, always; on Home only when
there is something to know (running, a fault, not in Auto, or no reading
for five minutes). `/api/home`, `/api/health` and the connector's
`get_home_state` carry `generator`. A reading older than five minutes is
shown as "no reading since HH:MM", never as current. Out of Auto and
stopped reads "will not start by itself".

**Grid or generator.** The controller knows whether the engine is running.
It does not measure the grid: mains voltage reads 0.0 V on all three phases
with the house on grid power. Nor the load: 1.3 kWh over 33 engine hours.
A test run therefore looks the same to it as an outage, so it does not
replace the A/C-gateway fingerprint of 2026-12-13, it settles it
(`refineSource` in `lib/powerwatch.ts`), using only a reading under 150
seconds old:

- engine stopped and Home Assistant answering: grid, at once;
- engine running and every CoolMaster line unavailable: generator, at once;
- engine running and the A/C has power: grid (a test run);
- no fresh reading: the fingerprint alone, with its three-minute hold.

This ends two limits recorded on 2026-12-13: a broken A/C gateway on grid
power no longer reads as the generator (and no longer sheds the heating),
and the way back no longer waits for Home Assistant to reload the gateway.

**Seen on 2026-12-23, about 10:00 house time.** Engine stopped, Auto mode,
the controller's mains light on, no alarms; battery 13.4 V, fuel 28.9 %,
33.46 engine hours, 230 hours to the next service. The app's decoded values
matched Datakom's own page figure for figure.

**Not proven.**
- Nothing here has been seen with the engine running. "Running" is RPM
  above zero or alternator voltage above 50 V, read from the definition
  file, not from a real run. The next outage or test run is the check.
- What the controller's mains light means with no mains voltage measured is
  not known, so nothing depends on it.
- Not deployed when this was written. The reader needs Node 22 or later
  for its WebSocket; on an older Node it logs one line and does nothing.
  Railway's Node version was not checked.
- It is Datakom's private interface and can change without notice. The
  card then goes stale and the power reading falls back to the fingerprint.
- The account cannot create users (it lacks Rainbow Scada's "firm manager"
  right), so the app signs in as the owner's own user. A separate user for
  the app would have to come from whoever administers the account.

`tools/rainbow_probe.mjs` is the stand-alone version, for checking the
link from a Mac: it reads the sign-in from the login keychain (service
`rainbow-scada`) and prints every frame decoded.

## 2026-12-23 — Generator: Run, Auto and Stop from the app

Owner request, the same day as the read-only entry above: "build the full
control into the app so we can toggle the generator on/off/automatic."

**What a button press is.** Datakom's page sends one message for each of
its round buttons: `{"Request":"dev_click","did":<device>,"cls":"CTRL",
"job":"BR"}` — `BT` Test, `BR` Run, `BS` Stop, `BA` Auto for this
controller type (53762, the D-500; other types draw other buttons, so
only a type listed in `BUTTONS` in `lib/generator.ts` can be commanded).
The page refuses clicks under 1.7 s apart. `sendGeneratorCommand` is the
only sender, over the link the reader already holds, and sends Run, Auto
and Stop only. Test and the page's contactor switches are not sent.

**The guard**, modelled on the front-door lock (`docs/YALE_LOCK_SETUP.md`):

- `POST /api/generator` — guests refused; `confirm: true` required; Run
  and Stop re-verify the account password and share the sign-in lockout;
  Auto, the resting mode, needs only the hold. Every attempt, refused or
  not, is a flagged audit line (`generator_run` / `_auto` / `_stop`).
- The sender refuses rather than commands blind: no live link, no reading
  within five minutes, an unknown controller type, or a press within five
  seconds of the last.
- It is not a registry device, so scenes, automations, the assistant and
  the connector have no path to it. They can still read it.
- The card: pick Run / Auto / Stop, read the warning, press and hold, then
  the password for Run and Stop. Stop says what it means: in Stop the
  generator will not start by itself in a power cut.

**Confirmed means the controller said so.** The route waits up to 25 s
for a frame newer than the press that shows the mode asked for. Otherwise
it answers "sent" and the card says to check the reading in a minute.

**More from the same packet.** The mode now comes from the controller's
mode word (offset 103: 1 Stop, 2 Run, 4 Auto, 8 Test), the lights only as
a fallback. The sequence step (offset 105, 0 "at rest" … 5 "cranking" …
13 "on load" … 22 "cooling down") is the card's headline when it is doing
something, and steps 6–23 count as engine running. Starts (offset 503: 75)
and hours to service are read too. Also in the definition but not used:
per-phase volts, amps, frequency and power, charge voltage, oil pressure
and temperatures (no sensor on this unit), and 96 alarm bytes at 407.

**Not proven.**

- No `dev_click` had been sent to the real controller when this was
  written. The message shape is read from Datakom's page, not observed on
  the wire. The first real press is the test; do it standing by the
  generator, with Auto first.
- Whether the controller reports a mode change within 25 s. Frames arrive
  about once a minute at rest; if a press does not prompt an early one,
  honest presses will read "sent" and confirm on the next frame.
- Whether Datakom answers a refused click with an `ErrCode` message, which
  is what the route would pass on.
- The account has Rainbow Scada's command right (access bit 2), read from
  the sign-in reply; that it suffices for `dev_click` is untested.


## 2026-12-23 — Alerts: generator trouble, fuel, and the lock's batteries

Owner request: know when power has dropped, whether the generator failed
to start or needs fuel, and when the front-door lock is low on power.

**What was already there, and why nobody heard it.** `lib/hawatch`
("the app can't reach the house") and `lib/powerwatch` ("probably running
on the generator") both email the admins through Resend. Production has
never had `RESEND_API_KEY`, so each alert became a log line: four on
2026-12-20 alone (house unreachable 13:54 UTC, back 14:37, on the
generator 14:41, grid restored 15:16). **Until the key is set on Railway,
nothing below reaches a person either.**

**New: `lib/alertwatch.ts`**, on the scheduler tick after the generator
reading and the power source. Each rule is bad / fine / unknown per tick,
must stay bad for its hold, and alerts once; "unknown" changes nothing.

| Rule | Bad when | Hold |
| --- | --- | --- |
| Generator alarm | controller condition is alarm; the note names the alarms | none |
| Did not start | Home Assistant unreachable and a fresh reading says engine not running | 3 min |
| Fuel low / very low | under 25% / under 15% (re-arms 5 points above) | none |
| Not in Auto | mode is not Auto and the engine is stopped | 10 min |
| Starter battery | under 11.8 V (fine again at 12.2 V) | 10 min |
| Controller quiet | no reading within five minutes | 15 min |
| Lock / keypad battery | at or under 20%, and again at or under 10% | none |

Alarm, not-in-Auto and controller-quiet also send a note when they clear.
State is `alertwatch.json` on the volume (`ALERTWATCH_PATH` to override),
so a redeploy does not repeat an alert.

**Alarm names** come from the packet itself: 96 bytes of text at offset
407, names separated by "|" (`alarms` on the reading).

**Lock batteries** are the lock's own sensor (the map's `battery_entity`)
and its keypad's, `sensor.<lock>_keypad_battery`. At the time of writing:
lock 81%, keypad 50%.

**Limits.**

- "Did not start" cannot tell a power cut from an internet fault with the
  grid up: the controller does not measure the grid, so both look like
  "house unreachable, engine stopped". The note says so. A controller
  alarm is the unambiguous signal.
- Not seen for real: an alarm frame, the alarm text with a name in it, or
  any reading with the engine running. The offsets are from Datakom's
  definition file; the next outage or a test run is the check.
- Readings arrive about once a minute, so that is the floor on speed.


## 2026-12-24 — Alerts reach the phone: Pushover

Owner chose Pushover over SMS and WhatsApp as the loud channel.

- `lib/push.ts` posts to Pushover when `PUSHOVER_APP` and `PUSHOVER_USER`
  are set. `notifyAdmins` (lib/hawatch) now sends on every channel that is
  set up, email and phone independently; one failing or missing does not
  stop the other. With neither, the alert is one log line, as before.
- Every alert from hawatch, powerwatch and alertwatch goes to the phone at
  normal priority. Three are urgent and go at Pushover's emergency
  priority (sounds through silent mode, repeats every 60 s for up to an
  hour until acknowledged): generator alarm, house unreachable with the
  engine not running, fuel under 15%. "Cleared" notes are never urgent.
- Fixed from the first alerts deploy: the first tick after the deploy
  failed once (`alertwatch tick failed: TypeError`) because the generator
  reading on disk had been saved by the previous build, without an alarm
  list. `generatorStatus` now gives such a reading an empty list.

**Not verified.** No push has been sent to a real phone; the form is
checked against Pushover's documented fields in tests only.

## 2026-12-24 — "Send test alert"

Resend and Pushover keys went onto Railway today, and nothing proved
either road until a real fault. Systems now has an Alerts row, admins
only, with a "Send test" button: `POST /api/alerts/test` sends one
ordinary (not urgent) alert through `alertAdmins` and answers per
channel: sent, failed, or not set up. At most one a minute; each is an
audit line (`test_alert`).

**Not verified.** No test alert has been sent from the live app yet.
