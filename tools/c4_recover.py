#!/usr/bin/env python3
"""Control4 outage recovery — diagnose and repair the Home Assistant link.

The house has now lost Control4 to a power cut four times (most recently
2026-08-12, 2026-08-21 and 2026-12-02) with the same shape each time: every
Control4-backed entity goes `unavailable` — all the lights, the
underfloor-heating valves, the KNX changeover relays — while the CoolMaster
A/C bridge, the native KNX covers and the media players keep working, because
they do not go through the Core 3. Two faults stack up
(docs/OUTAGE_RECOVERY.md tells the longer story):

  1. Boot-before-internet. Home Assistant comes back before the fibre does,
     the Control4 cloud auth call dies mid-request, and the config entry is
     left in `setup_error` with no retry. A reload fixes it.
  2. An IP change hiding behind it. The Core 3 takes a new DHCP lease during
     the outage, so the reload then fails with "Timeout connecting to
     Control4 controller at <old ip>". The entry's host has to be repointed.

This tool walks that decision tree over the Home Assistant HTTP API. It reads
first, changes nothing without `--yes`, and never deletes the config entry:
the entry holds the Control4 account credentials AND every Stage 5 rename and
Area assignment, so delete-and-re-add is the one move that must not happen.

    export HA_URL=http://10.0.0.69:8123        # or the Nabu Casa URL
    export HA_TOKEN=<long-lived token, ADMIN user — not smarthome-app>
    python3 tools/c4_recover.py diagnose       # read-only, always start here
    python3 tools/c4_recover.py recover --yes  # reload, repoint if needed

The repoint (2026-12-02 lesson). Until that outage the repoint rewrote
/config/.storage/core.config_entries through `shell_command.c4_repoint` and
restarted Home Assistant. That no longer sticks on this install: HA saves
that store FROM MEMORY whenever any config entry changes — SmartThings,
Roborock and the Samsung TVs do so constantly — and a save during the
shutdown wrote the stale host back over the file on two attempts in a row.
The tool also died on the restart call itself ("Remote end closed connection
without response") before its own verify loop ran. So the repoint now goes
through `c4_repoint.run` (ha/custom_components/c4_repoint, installed on the
Green that morning): it updates the entry's host IN MEMORY via HA's own API,
so HA saves the store itself and nothing can clobber it, and schedules a
reload — no restart. The service takes NO address from anyone: `target`
names the box, the host comes from a fresh read of `sensor.c4_ip_watch`.
This tool sends exactly that, then verifies by polling the entry state and
the light count. `--ip` is only what the run EXPECTS the entry to land on.

The old path survives as `--legacy-restart` for a Green where the custom
component is not installed, with the restart call tolerant of the dropped
connection. Without any HA-side bundle the tool still diagnoses the fault and
prints the manual File-editor procedure with the addresses filled in.
"""

import argparse
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

# The Core 3's MAC never changes; only its DHCP lease does. This is the
# anchor every lookup hangs off (Fing, 2026-07-16; unchanged 2026-08-12).
CORE3_MAC = "00:0f:ff:9f:3b:44"
DOMAIN = "control4"

IP_SENSOR = "sensor.c4_ip_watch"           # ARP-observed IP of CORE3_MAC
HOST_SENSOR = "sensor.c4_configured_host"  # host inside the config entry
# In-memory repoint through HA's own API (ha/custom_components/c4_repoint).
# Its only input is which box; the address is never ours to send.
REPOINT_SERVICE = ("c4_repoint", "run")
REPOINT_DATA = {"target": DOMAIN}
# The 2026-08-21 file rewrite, kept for --legacy-restart only (see docstring).
LEGACY_REPOINT_SERVICE = ("shell_command", "c4_repoint")
# apis.control4.com rate-limits fast retries and then drops connections in a
# way that looks exactly like wrong credentials (2026-07-16). A repoint ends
# in a reload, so it keeps the same distance from the reload before it.
RELOAD_SPACING = 8 * 60

MAP_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        "data", "entity_map.json")
IPV4 = re.compile(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$")
# "Timeout connecting to Control4 controller at 10.0.0.33" — the integration
# names the stale host in its own setup error, which is the fallback when the
# HOST_SENSOR half of the guardrail isn't installed yet.
LOG_HOST = re.compile(r"Control4 controller at (\d+\.\d+\.\d+\.\d+)")


class HaError(RuntimeError):
    pass


class HaDisconnected(HaError):
    """Home Assistant closed the connection without answering — what a
    restart looks like from the outside (2026-12-02)."""


def valid_ip(value):
    m = IPV4.match(value or "")
    return bool(m) and all(0 <= int(g) <= 255 for g in m.groups())


class Ha:
    """Thin Home Assistant REST client (stdlib only, same shape as
    tools/export_inventory.py)."""

    def __init__(self, base, token, timeout=30):
        self.base = base.rstrip("/")
        self.token = token
        self.timeout = timeout

    def request(self, path, payload=None, timeout=None):
        req = urllib.request.Request(
            self.base + path,
            data=json.dumps(payload).encode() if payload is not None else None,
            headers={"Authorization": f"Bearer {self.token}",
                     "Content-Type": "application/json"},
            method="POST" if payload is not None else "GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
                return resp.status, resp.read().decode()
        except urllib.error.HTTPError as exc:
            body = exc.read().decode(errors="replace")
            if exc.code in (401, 403):
                raise HaError(
                    f"HTTP {exc.code} on {path} — this needs a long-lived token of an "
                    "ADMIN user. The smarthome-app token is deliberately non-admin and "
                    "cannot reload config entries or restart Home Assistant."
                ) from exc
            return exc.code, body
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            if isinstance(reason, (http.client.RemoteDisconnected, ConnectionResetError,
                                   BrokenPipeError)):
                raise HaDisconnected(f"{self.base} dropped the connection: {reason}") from exc
            raise HaError(f"cannot reach {self.base}: {exc}") from exc

    def json(self, path, payload=None, timeout=None):
        status, body = self.request(path, payload, timeout)
        if status >= 400:
            raise HaError(f"HTTP {status} on {path}: {body[:200]}")
        return json.loads(body) if body.strip() else None

    def alive(self, timeout=5):
        try:
            return self.request("/api/", timeout=timeout)[0] == 200
        except HaError:
            return False

    def states(self):
        return {s["entity_id"]: s for s in self.json("/api/states")}

    def has_service(self, domain, service):
        """Is this service registered? Asked up front, because HA answers a
        bare 400 both for an unknown service and for a refused call, and the
        two need different advice."""
        for row in self.json("/api/services") or []:
            if row.get("domain") == domain:
                return service in (row.get("services") or {})
        return False

    def state_of(self, entity_id):
        status, body = self.request(f"/api/states/{entity_id}")
        return json.loads(body)["state"] if status == 200 else None

    def error_log(self):
        status, body = self.request("/api/error_log")
        return body if status == 200 else ""

    def call(self, domain, service, data, return_response=False):
        """Call a service. With `return_response` the service's own answer
        (the `service_response` half of HA's reply) comes back as a dict."""
        path = f"/api/services/{domain}/{service}"
        if return_response:
            path += "?return_response"
        status, body = self.request(path, data)
        if status >= 400:
            raise HaError(f"{domain}.{service} failed: HTTP {status} {body[:200]}")
        if not return_response:
            return body
        try:
            return json.loads(body).get("service_response") or {}
        except (ValueError, AttributeError) as exc:
            raise HaError(f"{domain}.{service} answered something that is not JSON: "
                          f"{body[:200]}") from exc

    def restart(self):
        """`homeassistant.restart` — and the dropped connection that follows
        it is the expected answer, not a failure (2026-12-02: the tool exited
        here, before its own verify loop ran)."""
        try:
            self.call("homeassistant", "restart", {})
        except HaDisconnected:
            print("  (Home Assistant closed the connection as it went down — expected)")


def control4_light_entities():
    """The Control4-proxied KNX lights, from the generated entity map — the
    population whose availability IS the health of the integration. Covers are
    native KNX and climate rides the CoolMaster bridge, so neither belongs
    here: both stayed up through both outages."""
    try:
        with open(MAP_PATH) as f:
            rows = json.load(f)
    except OSError:
        return None
    rows = rows.get("devices", rows) if isinstance(rows, dict) else rows
    return [r["entity_id"] for r in rows if r.get("domain") == "light"]


# A device or a KNX channel can die on its own; the integration takes the
# whole house with it. The line between them is a ratio, not "every single
# one": the entity map can carry a row the integration no longer owns, and one
# stale row must not stop a real recovery.
OUTAGE_RATIO = 0.8


def outage_verdict(down, total):
    """healthy | house-wide | partial | unknown — the one place that decides."""
    if not total:
        return "unknown"
    if down == 0:
        return "healthy"
    return "house-wide" if down / total >= OUTAGE_RATIO else "partial"


def health(ha):
    """How much of Control4 is answering, as a (down, total) count."""
    states = ha.states()
    ids = control4_light_entities()
    if not ids:  # no entity map to hand — fall back to every light HA knows
        ids = [e for e in states if e.startswith("light.")]
    down = sum(1 for e in ids
               if e not in states or states[e]["state"] == "unavailable")
    return down, len(ids), states


def find_entry_id(ha):
    """The Control4 config entry id, by whichever route this HA build offers.

    The REST config view and the `config_entry_id` template function have both
    moved around between releases, so try both and let the caller pass
    --entry-id if a future version drops them both."""
    status, body = ha.request("/api/config/config_entries/entry")
    if status == 200:
        try:
            for entry in json.loads(body):
                if entry.get("domain") == DOMAIN:
                    return entry.get("entry_id"), entry.get("state")
        except (ValueError, TypeError):
            pass
    ids = control4_light_entities() or []
    for entity_id in ids[:5]:  # any Control4 entity resolves to the same entry
        status, body = ha.request(
            "/api/template", {"template": "{{ config_entry_id('%s') }}" % entity_id})
        if status == 200 and body.strip() and body.strip() not in ("None", "null", ""):
            return body.strip(), None
    return None, None


def configured_host(ha, log=None):
    """The host Home Assistant is actually dialling — from the guardrail
    sensor if installed, otherwise from the integration's own setup error."""
    host = ha.state_of(HOST_SENSOR)
    if host and valid_ip(host):
        return host, HOST_SENSOR
    found = LOG_HOST.findall(log if log is not None else ha.error_log())
    return (found[-1], "error log") if found else (None, None)


def observed_ip(ha):
    """Where the Core 3 actually answers ARP right now."""
    ip = ha.state_of(IP_SENSOR)
    return ip if ip and valid_ip(ip) else None


def diagnose(ha):
    down, total, _ = health(ha)
    entry_id, entry_state = find_entry_id(ha)
    log = ha.error_log()
    host, host_src = configured_host(ha, log)
    ip = observed_ip(ha)

    print(f"Control4 lights unavailable : {down}/{total}")
    print(f"config entry               : {entry_id or 'NOT FOUND'}"
          f"{f' ({entry_state})' if entry_state else ''}")
    print(f"configured host            : {host or 'unknown'}"
          f"{f'  [{host_src}]' if host else ''}")
    print(f"controller answering ARP at: {ip or f'unknown ({IP_SENSOR} not installed?)'}")

    c4_errors = [ln for ln in log.splitlines()
                 if "control4" in ln.lower() or "pyControl4" in ln][-4:]
    if c4_errors:
        print("recent Control4 log lines  :")
        for line in c4_errors:
            print(f"  {line[:160]}")

    verdict = outage_verdict(down, total)
    healthy = verdict == "healthy"
    drifted = bool(ip and host and ip != host)
    print()
    if healthy and drifted:
        print("VERDICT: Control4 is up, but the two address readings disagree")
        print(f"         (answering at {ip}, entry dialling {host}). Nothing is broken yet,")
        print("         so nothing is changed here — re-check before repointing a working house.")
    elif healthy:
        print("VERDICT: Control4 is up. Nothing to recover.")
    elif verdict == "partial":
        print(f"VERDICT: {down} of {total} lights are unavailable — a partial fault, not the")
        print("         whole integration. Look at those devices before touching the entry.")
        if drifted:
            print(f"         (the address readings also disagree: {host} vs {ip}.)")
    elif drifted:
        print(f"VERDICT: the Core 3 moved — {host} -> {ip}. The entry needs a repoint.")
        print(f"         run: c4_recover.py repoint --ip {ip} --yes")
    else:
        print("VERDICT: Control4 is down house-wide.")
        print("         run: c4_recover.py recover --yes   (reload first, repoint if that times out)")
    return {"down": down, "total": total, "entry_id": entry_id, "host": host,
            "ip": ip, "healthy": healthy, "drifted": drifted, "verdict": verdict}


def reload_entry(ha, entry_id, polls=9, every=5):
    """Reload the config entry — fault 1 on its own (auth died at boot,
    internet is back now) needs nothing more than this."""
    print(f"reloading config entry {entry_id} …")
    ha.call("homeassistant", "reload_config_entry", {"entry_id": entry_id})
    for _ in range(polls):
        time.sleep(every)
        down, total, _ = health(ha)
        print(f"  {total - down}/{total} lights back")
        if total and down == 0:
            return True
    return False


def wait_for_restart(ha, polls=30, every=10):
    """Home Assistant drops the API while it restarts; wait for it to answer
    again, then give the Control4 setup a moment to run."""
    print("  waiting for Home Assistant to come back …", end="", flush=True)
    time.sleep(15)
    for _ in range(polls):
        if ha.alive():
            print(" up")
            time.sleep(20)  # config entry setup runs a little after the API
            return True
        print(".", end="", flush=True)
        time.sleep(every)
    print(" TIMED OUT")
    return False


def service_missing(exc):
    """HA answers 400 'Service not found' for a service nobody registered."""
    text = str(exc).lower()
    return "not found" in text or "400" in text


def install_repoint_component(host, ip):
    """What to do when c4_repoint.run is not registered on this Home
    Assistant: install the custom component (the repair that works), or fall
    back to the legacy restart knowingly."""
    print()
    print("c4_repoint.run is not defined on this Home Assistant, so the in-memory")
    print("repoint cannot run. Two ways forward:")
    print()
    print("  1. Install the custom component (ha/README.md, \"Installing the in-memory")
    print("     repoint\"): copy ha/custom_components/c4_repoint/ into /config, add")
    print("     `c4_repoint:` to configuration.yaml, restart once, re-run this tool.")
    print("  2. Re-run with --legacy-restart to rewrite .storage via")
    print("     shell_command.c4_repoint and restart. Know that this was clobbered by")
    print("     Home Assistant's own saves twice on 2026-12-02 (docs/COMMISSIONING_LOG.md).")
    if host:
        print()
        print(f"  (host in the entry: {host}    controller now at: {ip or 'unknown'})")


def manual_repoint(host, ip):
    """What to do by hand when no HA-side bundle at all is installed. This is
    the 2026-08-12 procedure, with the addresses filled in."""
    print()
    print("The shell_command isn't installed on this Home Assistant, so the repoint")
    print("has to be done by hand — File editor add-on, Settings → Add-ons:")
    print()
    print("  1. Install the HA-side bundle once (ha/README.md in this repo) and re-run")
    print("     this tool, OR do it the 2026-08-12 way:")
    print("  2. Edit /config/configuration.yaml, add:")
    print()
    print("       command_line:")
    print("         - sensor:")
    print("             name: c4 repoint once")
    print("             command: >-")
    print("               python3 -c \"import json;p='/config/.storage/core.config_entries';"
          f"d=json.load(open(p));[e['data'].__setitem__('host','{ip or '<NEW-IP>'}') "
          f"for e in d['data']['entries'] if e['domain']=='{DOMAIN}'];"
          "json.dump(d,open(p+'.tmp','w'));import os;os.replace(p+'.tmp',p);print('ok')\"")
    print()
    print("  3. Restart Home Assistant TWICE (the first boot runs the rewrite; config")
    print("     entries are only read from .storage at boot, so the second picks it up).")
    print("  4. Delete the throwaway sensor, and check Settings → Devices & Services:")
    print("     Control4 should be back with 179 devices / 178 entities.")
    if host:
        print()
        print(f"  (host in the entry: {host}    controller now at: {ip or 'unknown'})")


def keep_reload_spacing(reloaded_at):
    """A repoint ends in a reload of the entry, which is a Control4 cloud auth
    attempt. If this run has already reloaded once, keep the eight minutes the
    2026-07-16 rule demands between the two (at most two per incident)."""
    if reloaded_at is None:
        return
    remaining = RELOAD_SPACING - (time.time() - reloaded_at)
    if remaining > 0:
        print(f"  waiting {int(remaining)} s: eight minutes between cloud-auth attempts "
              "(the 2026-07-16 rule) …")
        time.sleep(remaining)


def repoint(ha, ip, reloaded_at=None, polls=18, every=10):
    """Repoint the entry IN MEMORY through c4_repoint.run and wait for the
    reload it schedules. No file is rewritten and nothing restarts.

    Returns True when Control4 is back, False when it is not, and None when
    the service is not registered on this Home Assistant (the caller then
    says how to install it). `ip` is what this run EXPECTS the entry to land
    on — the service itself reads the address from sensor.c4_ip_watch and
    takes none from us, by design (docs/SECURITY_AND_OPERATIONS.md §7)."""
    if not ha.has_service(*REPOINT_SERVICE):
        print(f"{REPOINT_SERVICE[0]}.{REPOINT_SERVICE[1]} is not defined here.")
        return None
    keep_reload_spacing(reloaded_at)
    print(f"repointing the {DOMAIN} entry via {REPOINT_SERVICE[0]}.{REPOINT_SERVICE[1]} "
          f"(expecting it to land on {ip}) …")
    # A refusal (sensor not an address, two entries) comes back as an HaError
    # with HA's message and ends the run — the right outcome, since the
    # service changed nothing and says why.
    answer = ha.call(*REPOINT_SERVICE, dict(REPOINT_DATA), return_response=True)
    host = answer.get("host")
    if answer.get("changed"):
        print(f"  repointed {answer.get('old') or '?'} -> {host}; reload scheduled")
    else:
        print(f"  unchanged: the entry already points at {host}")
    # HA saves core.config_entries itself within seconds; the host sensor
    # reads that file hourly. Force it so the drift sensor clears by itself
    # and the next diagnose reads what HA actually persisted.
    ha.call("homeassistant", "update_entity", {"entity_id": HOST_SENSOR})
    if host != ip:
        # The service points at whatever owns the Core 3's MAC. Somewhere
        # neither expected nor previous means the scan saw another machine;
        # calling again would only write it again.
        print(f"  the entry landed on {host}, not the {ip} this run expected.")
        return False
    if not answer.get("changed"):
        print("  so the drift was a stale reading, and no reload was scheduled. If the")
        print("  house is still down this is fault 1, not an address: `reload --yes`,")
        print("  eight minutes after the last reload.")
        return False
    for _ in range(polls):
        time.sleep(every)
        _, state = find_entry_id(ha)
        down, total, _ = health(ha)
        print(f"  entry {state or 'state unknown'}; {total - down}/{total} lights back")
        if total and down == 0:
            return True
    print("  host is correct but Control4 still won't set up.")
    return False


def repoint_legacy(ha, ip, attempts=2):
    """The 2026-08-21 repoint: rewrite the entry's host in .storage and
    restart, up to twice. --legacy-restart only.

    Twice because Home Assistant holds config entries in memory and rewrites
    .storage on its own schedule: if it saves between our write and the
    restart, our edit is gone. On 2026-12-02 it did so on BOTH attempts,
    which is why this is no longer the default (see the module docstring).
    Returns None when the shell_command is not registered."""
    before, _ = configured_host(ha)
    for attempt in range(1, attempts + 1):
        print(f"repointing the {DOMAIN} entry to {ip} (attempt {attempt}/{attempts}, "
              "legacy file rewrite + restart) …")
        try:
            # No service data: the shell_command is a fixed argv that resolves
            # the controller's address from ARP itself, precisely so nothing a
            # caller sends can reach a shell (ha/c4_recovery.yaml). `ip` here
            # is what we EXPECT it to land on, and what we verify below.
            out = ha.call(*LEGACY_REPOINT_SERVICE, {})
            print(f"  {out.strip()[:200] or 'shell_command accepted'}")
        except HaError as exc:
            if service_missing(exc):
                print(f"  {LEGACY_REPOINT_SERVICE[0]}.{LEGACY_REPOINT_SERVICE[1]} "
                      "is not defined here.")
                return None
            raise
        print("  restarting Home Assistant …")
        ha.restart()
        if not wait_for_restart(ha):
            return False
        host, _ = configured_host(ha)
        down, total, _ = health(ha)
        print(f"  host now {host or 'unknown'}; {total - down}/{total} lights back")
        if total and down == 0:
            return True
        if host == ip:
            # The host took but the entities didn't come back: not a drift
            # problem any more — the controller itself isn't answering.
            print("  host is correct but Control4 still won't set up.")
            return False
        if host and host != before and valid_ip(host):
            # A third address: the service repoints to whatever owns the Core
            # 3's MAC, so this means the scan saw something else entirely.
            # Retrying would just write it again.
            print(f"  the entry landed on {host}, not the {ip} this run expected.")
            return False
        # Host unchanged — the write was accepted and then lost to one of
        # Home Assistant's own .storage saves. That is the case worth retrying.
    return False


def recover(ha, yes, force=False, legacy=False):
    state = diagnose(ha)
    print()
    if state["healthy"]:
        return 0
    # A reload drops every Control4 device for a few seconds and a repoint
    # changes the config entry and reloads it too (restarts Home Assistant
    # outright, with --legacy-restart). Neither is a proportionate answer to
    # one dead channel, and diagnose has just said so — so don't do it behind
    # its own advice (Codex review, PR #101).
    if state["verdict"] == "partial" and not force:
        print(f"Refusing: {state['down']} of {state['total']} lights are down, which is a")
        print("partial fault. Reloading the entry would interrupt every device that is")
        print("still working, and a repoint reloads it as well. Fix the named devices,")
        print("or pass --force if you are sure the integration is the problem.")
        return 2
    if not state["entry_id"]:
        print("Cannot continue: no Control4 config entry found. Pass --entry-id, or check")
        print("Settings → Devices & Services to confirm the integration is still added.")
        return 2
    if not yes:
        print("Dry run — nothing changed. Re-run with --yes to reload"
              + (" and repoint." if state["drifted"] else "."))
        return 0

    # Fault 1 first: it is the cheap one, and it is also what exposes fault 2
    # (the reload's own timeout is what names the stale host).
    reloaded_at = None
    if not state["drifted"]:
        reloaded_at = time.time()
        if reload_entry(ha, state["entry_id"]):
            print("\nRecovered by reload. Control4 is back.")
            return 0
        print("  reload did not bring it back — re-reading the fault …")
        state = diagnose(ha)
        print()

    ip, host = state["ip"], state["host"]
    if not ip:
        print(f"Cannot find where the Core 3 is: {IP_SENSOR} is missing or unknown.")
        print("Install the HA-side bundle (ha/README.md) — it ARP-scans for "
              f"{CORE3_MAC} — or add the Nmap Tracker integration temporarily, scan range")
        print("10.0.0.0/24, and read the ip attribute of the tracker with that MAC.")
        return 2
    if host and ip == host:
        print(f"The entry already points at {host} and that is where the controller")
        print("answers ARP, so this is not an IP drift. Check that the Core 3 itself is")
        print("healthy (the native Control4 app), then reload again.")
        return 2

    result = (repoint_legacy(ha, ip) if legacy
              else repoint(ha, ip, reloaded_at=reloaded_at))
    if result:
        print(f"\nRecovered by repoint: {host or '?'} -> {ip}. Control4 is back.")
        print("Follow-up: give the Core 3 a DHCP reservation at the router (10.0.0.138)")
        print("so this cannot happen a fifth time.")
        return 0
    if result is None:
        (manual_repoint if legacy else install_repoint_component)(host, ip)
    else:
        print("\nNot recovered. docs/OUTAGE_RECOVERY_RUNBOOK.md §3 from here, by hand.")
    return 1


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("action", choices=["diagnose", "reload", "repoint", "recover"])
    ap.add_argument("--url", default=os.environ.get("HA_URL"))
    ap.add_argument("--token", default=os.environ.get("HA_TOKEN"))
    ap.add_argument("--entry-id", help="skip config-entry lookup")
    ap.add_argument("--ip", help="repoint: the address to EXPECT the entry to land on. "
                                 "It is never sent — the service resolves the Core 3 by "
                                 "MAC itself; to force a different one, run "
                                 "ha/c4_repoint.py on the Green directly")
    ap.add_argument("--yes", action="store_true",
                    help="actually change things (without it, everything is a dry run)")
    ap.add_argument("--force", action="store_true",
                    help="recover: act even on a partial fault, where most devices "
                         "are still working")
    ap.add_argument("--legacy-restart", action="store_true",
                    help="repoint/recover: rewrite .storage via shell_command.c4_repoint "
                         "and restart Home Assistant instead of calling c4_repoint.run. "
                         "Only for a Green without the custom component: HA's own saves "
                         "clobbered this twice on 2026-12-02")
    args = ap.parse_args()

    if not args.url or not args.token:
        sys.exit("Set HA_URL and HA_TOKEN (admin long-lived token), or pass --url/--token.")
    ha = Ha(args.url, args.token)
    if not ha.alive(timeout=15):
        sys.exit(f"No answer from {args.url}. On the LAN try http://10.0.0.69:8123; "
                 "from outside, the Nabu Casa URL.")

    try:
        if args.action == "diagnose":
            diagnose(ha)
            return 0
        if args.action == "reload":
            entry_id = args.entry_id or find_entry_id(ha)[0]
            if not entry_id:
                sys.exit("No Control4 config entry found; pass --entry-id.")
            if not args.yes:
                print(f"Dry run: would reload config entry {entry_id}. Re-run with --yes.")
                return 0
            return 0 if reload_entry(ha, entry_id) else 1
        if args.action == "repoint":
            ip = args.ip or observed_ip(ha)
            if not ip or not valid_ip(ip):
                sys.exit(f"Need a target address: pass --ip, or install {IP_SENSOR}.")
            if not args.yes:
                host, _ = configured_host(ha)
                if args.legacy_restart:
                    print(f"Dry run: would rewrite .storage to move {host or 'the entry'} -> "
                          f"{ip} via shell_command.c4_repoint and restart Home Assistant. "
                          "Re-run with --yes.")
                else:
                    print(f"Dry run: would call c4_repoint.run (target control4, no address "
                          f"sent), expect the entry to move {host or '?'} -> {ip}, and wait "
                          "for the reload. Re-run with --yes.")
                return 0
            result = repoint_legacy(ha, ip) if args.legacy_restart else repoint(ha, ip)
            if result:
                print(f"\nControl4 is back on {ip}.")
                return 0
            if result is None:
                (manual_repoint if args.legacy_restart
                 else install_repoint_component)(configured_host(ha)[0], ip)
            return 1
        return recover(ha, args.yes, args.force, args.legacy_restart)
    except HaError as exc:
        sys.exit(str(exc))


if __name__ == "__main__":
    sys.exit(main() or 0)
