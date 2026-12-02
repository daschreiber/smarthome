#!/usr/bin/env python3
"""Tests for the Control4 outage recovery tooling.

Stdlib only, no test framework to install — the point is that this runs on
the machine that is standing in front of a broken house:

    python3 tools/test_c4_recover.py

A fake Home Assistant answers on localhost so the whole decision tree
(diagnose → reload → repoint via c4_repoint.run → verify, and the legacy
rewrite-and-restart behind --legacy-restart) is exercised against real HTTP,
with the real entity map, without touching the Green.

The self-heal automations in ha/c4_recovery.yaml are checked two ways: their
structure (pyyaml, optional) and their TEMPLATES, rendered with jinja2
(optional) against a model of Home Assistant's own template functions and a
config entry that is NOT loaded — the fault the automations exist for, and
the one every earlier version of these tests passed through with the hole in
place (2026-12-02).
"""

import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

try:                       # optional: the structural YAML assertions below
    import yaml            # degrade to skips rather than break stdlib-only.
except ImportError:        # pragma: no cover
    yaml = None
try:                       # optional: rendering the automations' templates
    import jinja2
except ImportError:        # pragma: no cover
    jinja2 = None

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


c4 = load(os.path.join(HERE, "c4_recover.py"), "c4_recover")
repoint = load(os.path.join(ROOT, "ha", "c4_repoint.py"), "c4_repoint")
scan = load(os.path.join(ROOT, "ha", "c4_scan.py"), "c4_scan")

LIGHTS = c4.control4_light_entities() or []
ENTRY_ID = "01HQZC4ENTRY"
OLD_HOST = "10.0.0.33"
NEW_HOST = "10.0.0.42"
# The Control4 config entry's title (runbook §0). integration_entities()
# matches a TITLE before it falls back to loaded entities, which is the whole
# 2026-12-02 lesson — see SelfHealTemplateTest.
ENTRY_TITLE = "control4_core3_000FFF9F3B44"
YAML_PATH = os.path.join(ROOT, "ha", "c4_recovery.yaml")


class FakeHouse:
    """The Green, as far as this tool can tell.

    `down` is how many of the Control4 lights are unavailable — all of them by
    default, which is what an integration outage looks like. The fake clears
    it exactly when the real one would: on a reload that gets past cloud auth,
    or on a restart once the entry's host finally matches where the controller
    answers.
    """

    def __init__(self, *, down=None, host=OLD_HOST, observed=NEW_HOST,
                 controller_at=None, reload_fixes=False, has_shell_command=True,
                 has_c4_repoint=True, clobber_writes=0, stale_host_reading=None,
                 drops_on_restart=False):
        self.down = len(LIGHTS) if down is None else down
        self.host = host
        self.observed = observed          # what the ARP scan reports
        self._controller_at = controller_at
        self.reload_fixes = reload_fixes
        self.has_shell_command = has_shell_command   # legacy file rewrite
        self.has_c4_repoint = has_c4_repoint         # custom_components/c4_repoint
        self.clobber_writes = clobber_writes  # HA saving .storage over our edit
        # sensor.c4_configured_host reads the file hourly, so it can lag the
        # entry; homeassistant.update_entity brings it back in step.
        self.stale_host_reading = stale_host_reading
        # The real thing: HA closes the socket mid-request as it goes down.
        self.drops_on_restart = drops_on_restart
        self.calls = []

    @property
    def lights_up(self):
        return self.down == 0

    @property
    def controller_at(self):
        """Where the controller REALLY is — normally whatever the scan
        reports, including when a test moves it mid-run. They part company
        only when a test says so, to model a scan latching onto some other
        machine."""
        return self._controller_at or self.observed

    def service(self, domain, service, data, return_response=False):
        self.calls.append((domain, service, data))
        if (domain, service) == ("homeassistant", "reload_config_entry"):
            if self.reload_fixes:
                self.down = 0
            return 200, "[]"
        if (domain, service) == ("homeassistant", "update_entity"):
            ids = data.get("entity_id", [])
            if c4.HOST_SENSOR in ([ids] if isinstance(ids, str) else ids):
                self.stale_host_reading = None
            return 200, "[]"
        if (domain, service) == ("c4_repoint", "run"):
            if not self.has_c4_repoint:
                return 400, '{"message": "Service c4_repoint.run not found."}'
            # The real service's schema is `target` only. An address in the
            # data is the one thing it must never accept, so the fake treats
            # it as the schema violation it would be.
            if set(data) - {"target"}:
                return 400, json.dumps({"message": f"extra keys not allowed: {sorted(data)}"})
            if data.get("target", "control4") != "control4":
                return 200, json.dumps({"changed_states": [], "service_response": {
                    "changed": False, "domain": data["target"], "host": "10.0.0.90"}})
            old, self.host = self.host, self.observed
            if old == self.host:
                answer = {"changed": False, "domain": "control4", "host": self.host}
            else:
                answer = {"changed": True, "domain": "control4", "old": old, "host": self.host}
                if self.host == self.controller_at:  # the reload it schedules
                    self.down = 0
            if not return_response:
                return 200, "[]"
            return 200, json.dumps({"changed_states": [], "service_response": answer})
        if (domain, service) == ("shell_command", "c4_repoint"):
            if not self.has_shell_command:
                return 400, '{"message": "Service shell_command.c4_repoint not found"}'
            if self.clobber_writes > 0:
                self.clobber_writes -= 1  # write accepted, then lost to a save
                return 200, "[]"
            # The real service takes no data: it resolves the controller by
            # MAC and points the entry there. Anything sent is ignored.
            self.host = self.observed
            return 200, "[]"
        if (domain, service) == ("homeassistant", "restart"):
            if self.host == self.controller_at:
                self.down = 0
            return 200, "[]"
        return 200, "[]"

    def states(self):
        out = [{"entity_id": e,
                "state": "unavailable" if i < self.down else "off",
                "attributes": {}} for i, e in enumerate(LIGHTS)]
        out.append({"entity_id": c4.IP_SENSOR, "state": self.observed or "unknown",
                    "attributes": {}})
        out.append({"entity_id": c4.HOST_SENSOR,
                    "state": self.stale_host_reading or self.host or "none",
                    "attributes": {}})
        return out

    def error_log(self):
        if self.lights_up:
            return "INFO (MainThread) [homeassistant.setup] Setup of control4 took 1.2s\n"
        return (
            "ERROR (MainThread) [homeassistant.config_entries] Config entry for control4 "
            f"not ready yet: Timeout connecting to Control4 controller at {self.host}\n"
        )


class Handler(BaseHTTPRequestHandler):
    house = None

    def log_message(self, *args):
        pass

    def _send(self, status, body, content_type="application/json"):
        payload = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        house = Handler.house
        if self.path == "/api/":
            return self._send(200, '{"message": "API running."}')
        if self.path == "/api/states":
            return self._send(200, json.dumps(house.states()))
        if self.path.startswith("/api/states/"):
            wanted = self.path.rsplit("/", 1)[1]
            for state in house.states():
                if state["entity_id"] == wanted:
                    return self._send(200, json.dumps(state))
            return self._send(404, '{"message": "Entity not found."}')
        if self.path == "/api/error_log":
            return self._send(200, house.error_log(), "text/plain")
        if self.path == "/api/services":
            rows = [{"domain": "homeassistant", "services": {
                "reload_config_entry": {}, "restart": {}, "update_entity": {}}}]
            if house.has_c4_repoint:
                rows.append({"domain": "c4_repoint", "services": {"run": {}}})
            if house.has_shell_command:
                rows.append({"domain": "shell_command", "services": {"c4_repoint": {}}})
            return self._send(200, json.dumps(rows))
        if self.path == "/api/config/config_entries/entry":
            return self._send(200, json.dumps([
                {"entry_id": "other", "domain": "coolmaster", "state": "loaded"},
                {"entry_id": ENTRY_ID, "domain": "control4",
                 "state": "loaded" if house.lights_up else "setup_retry"},
            ]))
        return self._send(404, '{"message": "not found"}')

    def do_POST(self):
        house = Handler.house
        length = int(self.headers.get("Content-Length") or 0)
        data = json.loads(self.rfile.read(length) or "{}")
        path, _, query = self.path.partition("?")
        if path.startswith("/api/services/"):
            domain, service = path[len("/api/services/"):].split("/", 1)
            answer = house.service(domain, service, data,
                                   return_response="return_response" in query)
            if (domain, service) == ("homeassistant", "restart") and house.drops_on_restart:
                # Home Assistant is going down: the socket closes with no
                # status line, and the client sees "Remote end closed
                # connection without response" (2026-12-02).
                self.close_connection = True
                self.connection.shutdown(socket.SHUT_RDWR)
                return None
            return self._send(*answer)
        if self.path == "/api/template":
            return self._send(200, ENTRY_ID, "text/plain")
        return self._send(404, '{"message": "not found"}')


@contextlib.contextmanager
def serving(house):
    Handler.house = house
    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()


def run_cli(url, *args, sleeps=None):
    """Drive the CLI exactly as a person would, and capture what they'd see.
    `sleeps` collects every wait the tool asked for, in seconds."""
    out = io.StringIO()
    argv = ["c4_recover.py", *args, "--url", url, "--token", "test-token"]
    with mock.patch.object(sys, "argv", argv), \
         mock.patch("time.sleep", side_effect=sleeps.append if sleeps is not None else None), \
         contextlib.redirect_stdout(out):
        try:
            code = c4.main() or 0
        except SystemExit as exc:  # argparse / explicit sys.exit
            code = exc.code if isinstance(exc.code, int) else 1
    return code, out.getvalue()


class DiagnoseTest(unittest.TestCase):
    def test_healthy_house_needs_nothing(self):
        with serving(FakeHouse(down=0, host=NEW_HOST)) as url:
            code, out = run_cli(url, "diagnose")
        self.assertEqual(code, 0)
        self.assertIn("Control4 is up", out)
        self.assertIn(f"0/{len(LIGHTS)}", out)

    def test_names_the_drift_and_the_command_that_fixes_it(self):
        with serving(FakeHouse(host=OLD_HOST, observed=NEW_HOST)) as url:
            code, out = run_cli(url, "diagnose")
        self.assertIn(f"{OLD_HOST} -> {NEW_HOST}", out)
        self.assertIn(f"repoint --ip {NEW_HOST}", out)

    def test_house_wide_outage_without_drift_reads_as_reload_first(self):
        with serving(FakeHouse(host=OLD_HOST, observed=OLD_HOST)) as url:
            code, out = run_cli(url, "diagnose")
        self.assertIn("down house-wide", out)
        self.assertIn("recover --yes", out)

    def test_a_few_dead_lights_is_not_an_integration_outage(self):
        with serving(FakeHouse(down=1, host=OLD_HOST, observed=OLD_HOST)) as url:
            code, out = run_cli(url, "diagnose")
        self.assertIn("partial fault", out)

    def test_a_partial_fault_reads_as_partial_even_when_addresses_disagree(self):
        with serving(FakeHouse(down=1, host=OLD_HOST, observed=NEW_HOST)) as url:
            code, out = run_cli(url, "diagnose")
        self.assertIn("partial fault", out)
        self.assertIn("also disagree", out)

    def test_a_handful_of_stragglers_is_still_a_house_wide_outage(self):
        """The entity map can carry a row the integration no longer owns; one
        stale light must not read as "partial" and block a real recovery."""
        with serving(FakeHouse(down=len(LIGHTS) - 3, host=OLD_HOST,
                               observed=OLD_HOST)) as url:
            code, out = run_cli(url, "diagnose")
        self.assertIn("down house-wide", out)

    def test_a_working_house_with_disagreeing_sensors_is_not_touched(self):
        with serving(FakeHouse(down=0, host=OLD_HOST, observed=NEW_HOST)) as url:
            code, out = run_cli(url, "diagnose")
        self.assertIn("Control4 is up", out)
        self.assertIn("disagree", out)
        self.assertNotIn("VERDICT: the Core 3 moved", out)

    def test_falls_back_to_the_error_log_when_the_host_sensor_is_absent(self):
        """The guardrail's host sensor is new; the integration has always
        named the stale host in its own setup error."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST)
        real_states = house.states
        house.states = lambda: [s for s in real_states()
                                if s["entity_id"] != c4.HOST_SENSOR]
        with serving(house) as url:
            code, out = run_cli(url, "diagnose")
        self.assertIn("[error log]", out)
        self.assertIn(f"{OLD_HOST} -> {NEW_HOST}", out)

    def test_diagnose_changes_nothing(self):
        house = FakeHouse()
        with serving(house) as url:
            run_cli(url, "diagnose")
        self.assertEqual(house.calls, [])


class RecoverTest(unittest.TestCase):
    def test_dry_run_by_default(self):
        house = FakeHouse(host=OLD_HOST, observed=OLD_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover")
        self.assertIn("Dry run", out)
        self.assertEqual(house.calls, [])

    def test_reload_alone_fixes_fault_one(self):
        house = FakeHouse(host=OLD_HOST, observed=OLD_HOST, reload_fixes=True)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 0)
        self.assertIn("Recovered by reload", out)
        self.assertEqual([(d, s) for d, s, _ in house.calls],
                         [("homeassistant", "reload_config_entry")])

    def test_drift_goes_straight_to_the_repoint(self):
        """A reload cannot fix a moved controller, so it isn't attempted. The
        repoint is c4_repoint.run — in memory, no restart — followed by a
        refresh of the host sensor so the drift clears by itself."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 0)
        self.assertIn("Recovered by repoint", out)
        self.assertIn(f"repointed {OLD_HOST} -> {NEW_HOST}", out)
        self.assertEqual(house.host, NEW_HOST)
        self.assertEqual([(d, s) for d, s, _ in house.calls],
                         [("c4_repoint", "run"), ("homeassistant", "update_entity")])
        # The service picks its own destination: the only thing the tool
        # sends is which box (docs/SECURITY_AND_OPERATIONS.md §7).
        self.assertEqual(house.calls[0][2], {"target": "control4"})

    def test_the_default_path_never_restarts_or_touches_storage(self):
        """The 2026-12-02 lesson in one assertion: the file rewrite is
        clobbered by HA's own saves, and the restart dropped the tool's
        connection. Neither is on the default path any more."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, _ = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 0)
        self.assertNotIn(("homeassistant", "restart"), [(d, s) for d, s, _ in house.calls])
        self.assertNotIn("shell_command", [d for d, _, _ in house.calls])

    def test_the_expected_address_is_never_sent(self):
        """`--ip` is what the run expects the entry to land on; the service
        must still resolve the Core 3 by MAC itself."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "repoint", "--ip", NEW_HOST, "--yes")
        self.assertEqual(code, 0)
        run = next(data for d, s, data in house.calls if (d, s) == ("c4_repoint", "run"))
        self.assertEqual(run, {"target": "control4"})
        self.assertNotIn(NEW_HOST, json.dumps(run))

    def test_reload_that_uncovers_a_drift_then_repoints(self):
        """The 2026-08-12 sequence exactly: the reload gets past cloud auth
        and its own timeout is what reveals the new address. The repoint's
        reload is the second cloud-auth attempt of the run, so it keeps the
        eight-minute spacing from the first."""
        house = FakeHouse(host=OLD_HOST, observed=OLD_HOST)

        def reveal(domain, service, data, **kw):
            if (domain, service) == ("homeassistant", "reload_config_entry"):
                house.observed = NEW_HOST  # the drift sensor catches up
            return FakeHouse.service(house, domain, service, data, **kw)

        house.service = reveal
        sleeps = []
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes", sleeps=sleeps)
        self.assertEqual(code, 0)
        self.assertEqual(house.host, NEW_HOST)
        self.assertIn("Recovered by repoint", out)
        self.assertIn("eight minutes between cloud-auth attempts", out)
        self.assertGreaterEqual(max(sleeps), c4.RELOAD_SPACING - 60)
        self.assertEqual([s for _, s, _ in house.calls],
                         ["reload_config_entry", "run", "update_entity"])

    def test_a_stale_host_reading_is_not_a_second_reload(self):
        """The host sensor reads the file hourly, so it can lag an entry that
        is already right. The service says `changed: false`; the tool refreshes
        the sensor and stops — a reload here would be the fast cloud-auth
        retry the 2026-07-16 rule forbids."""
        house = FakeHouse(host=NEW_HOST, observed=NEW_HOST, stale_host_reading=OLD_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 1)
        self.assertIn("unchanged", out)
        self.assertIn("stale reading", out)
        self.assertEqual([s for _, s, _ in house.calls], ["run", "update_entity"])
        self.assertIsNone(house.stale_host_reading)

    def test_landing_on_a_third_address_stops_rather_than_rewriting(self):
        """The service points at whatever owns the MAC. If that turns out to
        be somewhere neither expected nor previous, calling again would just
        write it again — say so instead."""
        house = FakeHouse(host=OLD_HOST, observed="10.0.0.77", controller_at=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "repoint", "--ip", NEW_HOST, "--yes")
        self.assertEqual(code, 1)
        self.assertIn("landed on 10.0.0.77", out)
        self.assertEqual(sum(1 for _, s, _ in house.calls if s == "run"), 1)

    def test_without_the_component_it_says_how_to_install_it(self):
        """No c4_repoint.run on this Home Assistant: the tool must not fall
        back to the clobbered file rewrite by itself."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST, has_c4_repoint=False)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 1)
        self.assertIn("custom component", out)
        self.assertIn("--legacy-restart", out)
        self.assertEqual(house.calls, [], "nothing is called on a Green without the service")

    def test_a_refusal_by_the_service_ends_the_run_with_its_message(self):
        """sensor.c4_ip_watch not an address, two control4 entries: the
        service raises and changes nothing. The tool must relay that, not
        read the error as 'service not installed'."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST)
        real = house.service

        def refuse(domain, service, data, **kw):
            if (domain, service) == ("c4_repoint", "run"):
                house.calls.append((domain, service, data))
                return 500, json.dumps({"message": "sensor.c4_ip_watch is not an IPv4 "
                                                   "address: 'unknown'; nothing changed"})
            return real(domain, service, data, **kw)

        house.service = refuse
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 1)
        self.assertEqual(house.host, OLD_HOST)
        self.assertNotIn("custom component", out)

    def test_dry_run_names_the_service_and_sends_nothing(self):
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "repoint")
        self.assertEqual(code, 0)
        self.assertIn("c4_repoint.run", out)
        self.assertIn("no address", out)
        self.assertEqual(house.calls, [])

    # --- the legacy file rewrite, behind --legacy-restart only -------------

    def test_legacy_restart_uses_the_shell_command_and_restarts(self):
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes", "--legacy-restart")
        self.assertEqual(code, 0)
        self.assertEqual(house.host, NEW_HOST)
        self.assertEqual([(d, s) for d, s, _ in house.calls],
                         [("shell_command", "c4_repoint"), ("homeassistant", "restart")])
        # Nothing caller-controlled reaches the shell_command: the service
        # resolves the controller by MAC itself (Codex review, PR #101).
        self.assertEqual(house.calls[0][2], {})

    def test_legacy_restart_survives_the_dropped_connection(self):
        """Home Assistant closes the socket as it goes down. On 2026-12-02
        the tool died right there, before its own verify loop ran."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST, drops_on_restart=True)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes", "--legacy-restart")
        self.assertEqual(code, 0)
        self.assertIn("expected", out)
        self.assertIn("Recovered by repoint", out)
        self.assertEqual([s for _, s, _ in house.calls], ["c4_repoint", "restart"])

    def test_a_clobbered_legacy_write_is_retried_once(self):
        """Home Assistant holds config entries in memory and saves .storage on
        its own schedule — the reason the manual fix needed two boots, and
        the reason this path is no longer the default."""
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST, clobber_writes=1)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes", "--legacy-restart")
        self.assertEqual(code, 0)
        self.assertEqual(house.host, NEW_HOST)
        self.assertEqual(sum(1 for d, s, _ in house.calls if s == "restart"), 2)

    def test_without_the_shell_command_legacy_prints_the_by_hand_procedure(self):
        house = FakeHouse(host=OLD_HOST, observed=NEW_HOST, has_shell_command=False)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes", "--legacy-restart")
        self.assertEqual(code, 1)
        self.assertIn("File editor", out)
        self.assertIn(NEW_HOST, out)
        self.assertIn("TWICE", out)
        self.assertNotIn("restart", [s for _, s, _ in house.calls])

    def test_no_observed_ip_refuses_rather_than_guessing(self):
        house = FakeHouse(host=OLD_HOST, observed=None)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 2)
        self.assertIn("Nmap Tracker", out)
        self.assertNotIn("c4_repoint", [s for _, s, _ in house.calls])

    def test_right_address_but_still_down_is_not_a_drift_problem(self):
        house = FakeHouse(host=OLD_HOST, observed=OLD_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 2)
        self.assertIn("not an IP drift", out)
        self.assertIn("native Control4 app", out)

    def test_refuses_a_partial_fault_rather_than_reloading_the_house(self):
        """diagnose says "look at those devices"; recover must not then reload
        the whole integration behind its own advice."""
        house = FakeHouse(down=1, host=OLD_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 2)
        self.assertIn("partial fault", out)
        self.assertEqual(house.calls, [])

    def test_force_overrides_the_partial_refusal(self):
        house = FakeHouse(down=1, host=OLD_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes", "--force")
        self.assertEqual(code, 0)
        self.assertEqual(house.host, NEW_HOST)

    def test_a_healthy_house_is_left_alone(self):
        house = FakeHouse(down=0, host=NEW_HOST, observed=NEW_HOST)
        with serving(house) as url:
            code, out = run_cli(url, "recover", "--yes")
        self.assertEqual(code, 0)
        self.assertEqual(house.calls, [])


class RepointScriptTest(unittest.TestCase):
    """ha/c4_repoint.py — the one thing here that writes to .storage."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.store = os.path.join(self.dir, "core.config_entries")
        self.write({
            "version": 1, "minor_version": 1, "key": "core.config_entries",
            "data": {"entries": [
                {"entry_id": "aaa", "domain": "coolmaster",
                 "data": {"host": "10.0.0.90", "port": 10102}},
                {"entry_id": ENTRY_ID, "domain": "control4",
                 "data": {"host": OLD_HOST, "username": "owner@example.com",
                          "password": "secret"}},
            ]},
        })
        repoint.STORE = self.store

    def write(self, payload):
        with open(self.store, "w") as handle:
            json.dump(payload, handle)

    def read(self):
        with open(self.store) as handle:
            return json.load(handle)

    def run_it(self, *args):
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["c4_repoint.py", *args]), \
             contextlib.redirect_stdout(out):
            return repoint.main(), out.getvalue()

    def test_finds_the_controller_by_mac_and_points_at_it(self):
        """How the shell_command invokes it: no caller input at all, so
        nothing a service caller sends can reach a shell."""
        with mock.patch.object(repoint, "resolve", return_value=(NEW_HOST, None)):
            code, out = self.run_it("--mac", "00:0f:ff:9f:3b:44")
        self.assertEqual(code, 0)
        self.assertEqual(self.entry()["data"]["host"], NEW_HOST)
        self.assertIn(f"{OLD_HOST} -> {NEW_HOST}", out)

    def test_a_mac_that_does_not_answer_changes_nothing(self):
        with mock.patch.object(repoint, "resolve", return_value=(None, "no answer")):
            code, out = self.run_it("--mac", "00:0f:ff:9f:3b:44")
        self.assertEqual(code, 1)
        self.assertIn("refused", out)
        self.assertEqual(self.entry()["data"]["host"], OLD_HOST)

    def test_wants_exactly_one_of_host_or_mac(self):
        for args in ((), (NEW_HOST, "--mac", "00:0f:ff:9f:3b:44")):
            code, out = self.run_it(*args)
            self.assertEqual(code, 1, args)
            self.assertIn("exactly one", out)
        self.assertEqual(self.entry()["data"]["host"], OLD_HOST)

    def test_a_resolved_address_is_validated_too(self):
        """The scan reads /proc/net/arp; a garbled line must not be written."""
        with mock.patch.object(repoint, "resolve", return_value=("not-an-ip", None)):
            code, out = self.run_it("--mac", "00:0f:ff:9f:3b:44")
        self.assertEqual(code, 1)
        self.assertIn("refused", out)
        self.assertEqual(self.entry()["data"]["host"], OLD_HOST)

    def entry(self, domain="control4"):
        return next(e for e in self.read()["data"]["entries"] if e["domain"] == domain)

    def test_rewrites_only_the_host(self):
        code, out = self.run_it(NEW_HOST)
        self.assertEqual(code, 0)
        self.assertEqual(self.entry()["data"]["host"], NEW_HOST)
        self.assertIn(f"{OLD_HOST} -> {NEW_HOST}", out)

    def test_keeps_the_credentials_and_every_other_entry(self):
        """Losing these is exactly what delete-and-re-add would cost."""
        self.run_it(NEW_HOST)
        self.assertEqual(self.entry()["data"]["username"], "owner@example.com")
        self.assertEqual(self.entry()["data"]["password"], "secret")
        self.assertEqual(self.entry("coolmaster")["data"]["host"], "10.0.0.90")
        self.assertEqual(self.read()["version"], 1)
        self.assertEqual(self.read()["key"], "core.config_entries")

    def test_leaves_a_backup(self):
        self.run_it(NEW_HOST)
        backups = [f for f in os.listdir(self.dir) if ".bak-" in f]
        self.assertEqual(len(backups), 1)
        with open(os.path.join(self.dir, backups[0])) as handle:
            self.assertEqual(json.load(handle)["data"]["entries"][1]["data"]["host"],
                             OLD_HOST)

    def test_already_correct_is_a_no_op_success(self):
        code, out = self.run_it(OLD_HOST)
        self.assertEqual(code, 0)
        self.assertIn("unchanged", out)
        self.assertEqual([f for f in os.listdir(self.dir) if ".bak-" in f], [])

    def test_refuses_anything_that_is_not_an_address(self):
        # "10.0.0.1; …" is the shell-injection payload the service can no
        # longer carry (Codex review, PR #101). Defence in depth: even reached
        # by hand, the script writes nothing.
        for bad in ("", "10.0.0", "999.1.1.1", "10.0.0.1; rm -rf /", "localhost",
                    "$(id)", "10.0.0.1 && curl evil"):
            code, out = self.run_it(bad)
            self.assertEqual(code, 1, bad)
            self.assertIn("refused", out)
            self.assertEqual(self.entry()["data"]["host"], OLD_HOST)

    def test_refuses_an_ambiguous_or_absent_entry(self):
        store = self.read()
        store["data"]["entries"].append(
            {"entry_id": "dup", "domain": "control4", "data": {"host": "10.0.0.7"}})
        self.write(store)
        code, out = self.run_it(NEW_HOST)
        self.assertEqual(code, 1)
        self.assertIn("found 2", out)

    def test_refuses_a_store_it_does_not_recognise(self):
        self.write({"data": {"nope": []}})
        code, out = self.run_it(NEW_HOST)
        self.assertEqual(code, 1)
        self.assertIn("not shaped like", out)


class ScanScriptTest(unittest.TestCase):
    """ha/c4_scan.py — the MAC → IP lookup, without touching the network."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.table = os.path.join(self.dir, "arp")
        scan.ARP_TABLE = self.table

    def write(self, body):
        with open(self.table, "w") as handle:
            handle.write("IP address       HW type     Flags       HW address"
                         "            Mask     Device\n" + body)

    def test_finds_the_controller(self):
        self.write("10.0.0.42        0x1         0x2         00:0f:ff:9f:3b:44"
                   "     *        end0\n")
        self.assertEqual(scan.arp_lookup("00:0f:ff:9f:3b:44"), "10.0.0.42")

    def test_ignores_other_hosts_and_unresolved_entries(self):
        self.write("10.0.0.90        0x1         0x2         00:11:22:33:44:55     *        end0\n"
                   "10.0.0.99        0x1         0x0         00:00:00:00:00:00     *        end0\n")
        self.assertIsNone(scan.arp_lookup("00:0f:ff:9f:3b:44"))

    def test_a_missing_table_is_unknown_not_a_crash(self):
        scan.ARP_TABLE = os.path.join(self.dir, "nope")
        self.assertIsNone(scan.arp_lookup("00:0f:ff:9f:3b:44"))

    def test_a_bad_mac_prints_unknown_and_never_sweeps(self):
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["c4_scan.py", "not-a-mac"]), \
             mock.patch.object(scan, "sweep") as sweeper, \
             contextlib.redirect_stdout(out):
            code = scan.main()
        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue().strip(), "unknown")
        sweeper.assert_not_called()

    def test_sweeps_when_the_table_is_cold_then_reports(self):
        self.write("")
        rows = ["10.0.0.42        0x1         0x2         00:0f:ff:9f:3b:44     *        end0\n"]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["c4_scan.py", "00:0F:FF:9F:3B:44"]), \
             mock.patch.object(scan, "sweep", side_effect=lambda p: self.write(rows[0])), \
             mock.patch("time.sleep"), contextlib.redirect_stdout(out):
            scan.main()
        self.assertEqual(out.getvalue().strip(), "10.0.0.42")


class RecoveryYamlTest(unittest.TestCase):
    """The service definition itself, since a template there is a shell."""

    def setUp(self):
        with open(os.path.join(ROOT, "ha", "c4_recovery.yaml")) as handle:
            self.text = handle.read()
        self.commands = {
            key: line.split(":", 1)[1].strip().strip('"')
            for line in self.text.splitlines()
            for key in ("c4_repoint", "cm_repoint")
            if line.strip().startswith(key + ":")
        }
        self.command = self.commands["c4_repoint"]

    def test_the_shell_command_carries_no_template(self):
        """Home Assistant runs a templated shell_command through a shell, so
        any {{ }} here is a command-execution hole for every service caller."""
        self.assertEqual(sorted(self.commands), ["c4_repoint", "cm_repoint"])
        for name, command in self.commands.items():
            self.assertNotIn("{{", command, name)
            self.assertNotIn("{%", command, name)

    def test_it_resolves_the_controller_by_mac_instead(self):
        self.assertIn("--mac", self.command)
        self.assertIn(c4.CORE3_MAC, self.command)

    def test_the_coolmaster_service_is_the_same_fixed_argv_for_its_own_entry(self):
        """Second device, same rule: the service names its config entry and
        its MAC and takes nothing from the caller."""
        command = self.commands["cm_repoint"]
        self.assertIn("--domain coolmaster", command)
        self.assertIn("--mac 28:3b:96:11:60:51", command)


def walk(node):
    """Every dict reachable inside a script block, however nested."""
    if isinstance(node, dict):
        yield node
        for value in node.values():
            yield from walk(value)
    elif isinstance(node, list):
        for item in node:
            yield from walk(item)


def walk_actions(node):
    """Every `action:` name reachable inside a script block, however nested."""
    if isinstance(node, dict):
        if isinstance(node.get("action"), str):
            yield node["action"]
        for value in node.values():
            yield from walk_actions(value)
    elif isinstance(node, list):
        for item in node:
            yield from walk_actions(item)


class SelfHealYamlTest(unittest.TestCase):
    """The self-heal automations act unattended: they reload a config entry
    and, since 2026-12-02, repoint it in memory through c4_repoint.run. These
    are the conditions that keep that from happening on anything except the
    one fault it is for — and the shape that makes the repoint report for
    itself now that no restart follows it."""

    @classmethod
    def setUpClass(cls):
        if yaml is None:
            raise unittest.SkipTest("pyyaml not installed")
        with open(YAML_PATH) as handle:
            cls.doc = yaml.safe_load(handle)
        autos = []
        for key, value in cls.doc.items():
            if key.split()[0] == "automation":
                autos.extend(value)
        cls.autos = {a["id"]: a for a in autos}

    def conditions(self, automation_id):
        return json.dumps(self.autos[automation_id].get("condition", []))

    REPOINTS = {"c4_auto_repoint": "c4", "cm_auto_repoint": "cm"}
    TARGETS = {"c4_auto_repoint": "control4", "cm_auto_repoint": "coolmaster"}
    ACTORS = ("c4_reload_after_boot", "c4_auto_repoint", "cm_auto_repoint", "cm_after_boot")

    def test_the_custom_component_is_declared(self):
        """`c4_repoint.run` exists only once `c4_repoint:` is in the config."""
        self.assertIn("c4_repoint", self.doc)

    def test_no_self_heal_condition_counts_loaded_entities_only(self):
        """2026-12-02: `integration_entities('control4')` is resolved by TITLE
        first and otherwise falls back to the entities currently LOADED — zero
        while the entry is in setup_error, i.e. in the fault. Every count must
        go through the registry (the title form) or a fixed population."""
        for auto_id in self.ACTORS:
            blob = json.dumps(self.autos[auto_id])
            self.assertNotIn("integration_entities('control4')", blob, auto_id)
            self.assertNotIn("integration_entities('coolmaster')", blob, auto_id)
            for call in re.findall(r"integration_entities\('([^']*)'\)", blob):
                self.assertEqual(call, ENTRY_TITLE, auto_id)
        for auto_id in ("cm_auto_repoint",):
            self.assertIn("climate\\\\.l1_", json.dumps(self.autos[auto_id]), auto_id)

    def test_nothing_in_the_self_heal_restarts_or_rewrites_storage(self):
        """The file rewrite was clobbered by HA's own saves and the restart
        erased every message; neither has a place in the self-heal now."""
        for auto_id in self.ACTORS:
            names = list(walk_actions(self.autos[auto_id]["action"]))
            self.assertNotIn("homeassistant.restart", names, auto_id)
            self.assertFalse([n for n in names if n.startswith("shell_command.")], auto_id)

    def test_the_repoint_is_c4_repoint_run_with_no_address(self):
        """The service picks its own destination from the ARP sensor; the
        automation names the box and nothing else."""
        for auto_id, target in self.TARGETS.items():
            call = next(a for a in self.autos[auto_id]["action"]
                        if a.get("action") == "c4_repoint.run")
            self.assertEqual(call["data"], {"target": target}, auto_id)
            self.assertEqual(call["response_variable"], "repoint", auto_id)
            self.assertTrue(call.get("continue_on_error"), auto_id +
                            ": a refusal must be reported below, not left as 'repointing now'")

    def test_every_self_heal_automation_is_gated_on_the_kill_switch(self):
        """One toggle in the app has to be able to stop all of this."""
        for auto_id in self.ACTORS:
            self.assertIn("input_boolean.c4_self_heal", self.conditions(auto_id), auto_id)

    def test_the_repoint_refuses_anything_short_of_a_house_wide_outage(self):
        """A partial fault plus a stale scan must not restart the house — the
        same line tools/c4_recover.py refuses without --force."""
        for auto_id in self.REPOINTS:
            self.assertIn(">= 0.8", self.conditions(auto_id), auto_id)

    def test_the_repoint_is_rate_limited_across_restarts(self):
        """Without this, a controller answering ARP at an address it cannot
        actually be reached on rewrites and reboots forever."""
        for auto_id, prefix in self.REPOINTS.items():
            conditions = self.conditions(auto_id)
            self.assertIn(f"input_datetime.{prefix}_last_auto_repoint", conditions, auto_id)
            self.assertIn("21600", conditions, auto_id)
            stamp = json.dumps(self.autos[auto_id]["action"][0])
            self.assertIn("input_datetime.set_datetime", stamp,
                          "the window must be burned before the restart, not after")

    def hold(self, automation_id):
        held = self.autos[automation_id]["trigger"][0]["for"]
        hours, minutes, seconds = (int(p) for p in held.split(":"))
        return hours * 3600 + minutes * 60 + seconds

    def test_the_repoint_waits_out_the_reload_before_it_acts(self):
        """Overlap would restart the house in the middle of a recovery that
        was about to work on its own."""
        reload_budget = 3 * 60 + 3 * 8 * 60      # settle + three attempts
        for auto_id in self.REPOINTS:
            self.assertGreater(self.hold(auto_id), reload_budget, auto_id)

    def test_the_two_repoints_can_never_fire_together(self):
        """Two rewrites racing to restart the house would lose one of them:
        the CoolMaster repoint holds longer AND stands down while the Core 3
        is drifted, so the Control4 one always goes first."""
        self.assertGreater(self.hold("cm_auto_repoint"), self.hold("c4_auto_repoint"))
        gate = next(c for c in self.autos["cm_auto_repoint"]["condition"]
                    if c.get("entity_id") == "binary_sensor.c4_ip_drift")
        self.assertEqual(gate["state"], "off")

    def test_the_repoints_re_evaluate_when_the_kill_switch_comes_back_on(self):
        """A drift that begins while self-heal is off fires the timed trigger
        once, into a closed switch, and is gone. Re-enabling the switch has to
        be a trigger too — with the same hold, moved onto the condition."""
        for auto_id, prefix in self.REPOINTS.items():
            auto = self.autos[auto_id]
            switch = [t for t in auto["trigger"]
                      if t.get("entity_id") == "input_boolean.c4_self_heal"]
            self.assertEqual(len(switch), 1, auto_id)
            self.assertEqual(switch[0]["to"], "on", auto_id)
            held = next(c for c in auto["condition"]
                        if c.get("entity_id") == f"binary_sensor.{prefix}_ip_drift")
            self.assertEqual(held["state"], "on", auto_id)
            self.assertEqual(held["for"], auto["trigger"][0]["for"], auto_id)

    def test_the_coolmaster_alert_does_not_promise_a_self_heal_that_is_off(self):
        """The alert fires with the switch off on purpose (detection is not
        maintenance), so its message must not then promise a repoint."""
        self.assertNotIn("input_boolean.c4_self_heal", self.conditions("cm_ip_drift_alert"))
        blob = json.dumps(self.autos["cm_ip_drift_alert"]["action"])
        self.assertIn("is_state('input_boolean.c4_self_heal','on')", blob)

    def outcome(self, auto_id):
        """The repoint's fork on the service's answer: (then, else)."""
        branch = next(a for a in self.autos[auto_id]["action"] if "if" in a)
        self.assertIn("repoint is defined", json.dumps(branch["if"]), auto_id)
        return branch["then"], branch["else"]

    def test_the_repoint_reports_right_after_the_reload(self):
        """No restart follows the repoint any more, so nothing erases a
        message sent from here — and nothing else runs afterwards to send
        one. The automation waits for the reload on the same 80% line and
        says which way it went, under the one shared tag."""
        for auto_id in self.REPOINTS:
            then, _ = self.outcome(auto_id)
            waiting = next(a for a in then if "wait_template" in a)
            self.assertIn("< 0.8", waiting["wait_template"], auto_id)
            self.assertIn("timeout", waiting, auto_id)
            self.assertTrue(waiting.get("continue_on_timeout"), auto_id)
            verdict = next(a for a in then if "if" in a)
            self.assertIn("wait.completed", json.dumps(verdict["if"]), auto_id)
            self.assertIn("is back", json.dumps(verdict["then"]), auto_id)
            self.assertIn("did not come back", json.dumps(verdict["else"]), auto_id)
            pushes = [a for a in walk(self.autos[auto_id]["action"])
                      if isinstance(a, dict) and str(a.get("action", "")).startswith("notify.")]
            self.assertGreaterEqual(len(pushes), 4, auto_id)
            for push in pushes:
                self.assertEqual(push["data"]["data"]["tag"], auto_id, auto_id)

    def test_the_repoint_refreshes_the_host_sensor_after_the_change(self):
        """The host sensor reads core.config_entries hourly; without a forced
        read the drift sensor would stay on for up to an hour after a repoint
        that worked, and the CoolMaster repoint would keep standing down."""
        for auto_id, prefix in self.REPOINTS.items():
            then, _ = self.outcome(auto_id)
            refresh = next(a for a in then if a.get("action") == "homeassistant.update_entity")
            self.assertIn(f"sensor.{prefix}_configured_host", json.dumps(refresh), auto_id)

    def test_the_reload_cannot_index_an_empty_entity_list(self):
        """The reload target is `integration_entities(<title>) | first`; on a
        rebuilt Green that list is empty and `first` would raise."""
        self.assertIn("count > 0", self.conditions("c4_reload_after_boot"))
        target = next(a for a in walk(self.autos["c4_reload_after_boot"]["action"])
                      if isinstance(a, dict) and a.get("action") == "homeassistant.reload_config_entry")
        self.assertIn(ENTRY_TITLE, json.dumps(target), "the reload target must resolve "
                      "through the registry, loaded or not")

    def test_the_reload_refreshes_the_address_sensors_before_anything_reads_them(self):
        """A 12-hour scan_interval means a post-boot reading can be hours old,
        or empty from a scan that ran while the network was coming up."""
        actions = json.dumps(self.autos["c4_reload_after_boot"]["action"])
        self.assertIn("homeassistant.update_entity", actions)
        self.assertIn("sensor.c4_ip_watch", actions)

    def test_the_reload_leaves_a_healthy_house_alone(self):
        """A reload blips all 179 devices and spends a Control4 cloud auth
        call, so the retry loop must be unreachable on a routine restart: a
        house-wide-outage condition stands before the first reload."""
        actions = self.autos["c4_reload_after_boot"]["action"]
        gate_at = next(i for i, a in enumerate(actions)
                       if a.get("condition") == "template" and ">= 0.8" in a["value_template"])
        reload_at = next(i for i, a in enumerate(actions)
                         if "reload_config_entry" in json.dumps(a))
        self.assertLess(gate_at, reload_at)

    def test_the_reload_no_longer_speaks_for_the_repoint(self):
        """Until 2026-12-02 the boot after a repoint's restart was the only
        place its success could be reported from. The repoint reports for
        itself now, so this automation must not also claim it."""
        blob = json.dumps(self.autos["c4_reload_after_boot"])
        self.assertNotIn("after_repoint", blob)
        self.assertNotIn("Control4 is back", blob)
        self.assertNotIn("c4_last_auto_repoint", blob)

    def test_the_repoint_claims_nothing_before_it_has_changed_anything(self):
        """The runbook sends a reader to these notifications to decide whether
        the house is fixed. One that says so before `c4_repoint.run` has even
        run stops the troubleshooting of a house that is still down."""
        for auto_id in self.REPOINTS:
            actions = self.autos[auto_id]["action"]
            call_at = next(i for i, a in enumerate(actions)
                           if a.get("action") == "c4_repoint.run")
            before = json.dumps(actions[:call_at])
            for claim in ("repointed automatically", "Restarting HA", "is back", "worked"):
                self.assertNotIn(claim, before, auto_id)
            self.assertIn("repointing now", before.lower(),
                          "the attempt still has to be announced")

    def test_a_failed_repoint_corrects_the_phone_not_just_the_dashboard(self):
        """A persistent notification can be replaced by id; a push cannot, so
        without a second push the phone keeps the optimistic one. Both ways a
        repoint can fail — the service refusing, and the entities not coming
        back after it — must reach the phone under the shared tag."""
        for auto_id in self.REPOINTS:
            then, otherwise = self.outcome(auto_id)
            refused = [a for a in otherwise if a["action"].startswith("notify.")]
            self.assertTrue(refused, "a refusal never reaches the phone")
            self.assertEqual(refused[0]["data"]["data"]["tag"], auto_id,
                             "without a shared tag it stacks instead of replacing")
            self.assertIn("failed", refused[0]["title"] if "title" in refused[0]
                          else refused[0]["data"]["title"])
            verdict = next(a for a in then if "if" in a)
            still_down = [a for a in verdict["else"] if a["action"].startswith("notify.")]
            self.assertTrue(still_down, "entities still down never reaches the phone")
            self.assertEqual(still_down[0]["data"]["data"]["tag"], auto_id)

    def test_the_coolmaster_refresh_runs_on_every_boot(self):
        """A 12-hour scan that ran while the network was still coming up would
        otherwise hide a drift until the afternoon (2026-08-21). With no
        restart to confirm any more, the refresh is all this automation does."""
        self.assertNotIn("cm_last_auto_repoint", json.dumps(self.autos["cm_after_boot"]))
        self.assertNotIn("is back", json.dumps(self.autos["cm_after_boot"]))
        actions = self.autos["cm_after_boot"]["action"]
        refresh = next(a for a in actions if a.get("action") == "homeassistant.update_entity")
        self.assertIn("sensor.cm_ip_watch", json.dumps(refresh))
        self.assertIn("sensor.cm_configured_host", json.dumps(refresh))

    def test_no_template_can_divide_by_an_empty_entity_list(self):
        """`ents | count` is a divisor in four places; on a rebuilt Green it
        is zero and the whole automation dies on a template error."""
        blob = "".join(json.dumps(self.autos[a]) for a in self.ACTORS)
        for fragment in blob.split("/ (ents | count)")[:-1]:
            tail = fragment[-260:]
            self.assertTrue(
                "count > 0" in tail or "count == 0" in tail,
                "unguarded division:" + tail)

    def test_every_automation_id_is_unique(self):
        self.assertEqual(len(self.autos), 6)


class SelfHealTextTest(unittest.TestCase):
    """The same invariants as SelfHealYamlTest, read off the file's text so
    they run on a machine without pyyaml — which is the machine standing in
    front of the broken house."""

    def setUp(self):
        with open(YAML_PATH) as handle:
            self.lines = handle.read().splitlines()
        start = next(i for i, ln in enumerate(self.lines) if ln.startswith("# Self-heal"))
        self.acting = [ln for ln in self.lines[start:] if not ln.lstrip().startswith("#")]

    def test_no_acting_line_counts_loaded_entities_only(self):
        for line in self.acting:
            self.assertNotIn("integration_entities('control4')", line, line)
            self.assertNotIn("integration_entities('coolmaster')", line, line)
        titled = [ln for ln in self.acting if "integration_entities(" in ln]
        self.assertTrue(titled)
        for line in titled:
            self.assertIn(ENTRY_TITLE, line, line)

    def test_no_automation_restarts_or_calls_a_shell_command(self):
        for line in self.lines:
            body = line.split("#", 1)[0]
            self.assertNotIn("action: homeassistant.restart", body, line)
            self.assertNotIn("action: shell_command.", body, line)

    def test_both_repoints_call_the_service_with_only_a_target(self):
        calls = [i for i, ln in enumerate(self.acting)
                 if ln.strip() == "- action: c4_repoint.run"]
        self.assertEqual(len(calls), 2)
        targets = []
        for at in calls:
            block = self.acting[at + 1:at + 6]
            data_at = next(i for i, ln in enumerate(block) if ln.strip() == "data:")
            keys = []
            for ln in block[data_at + 1:]:
                if ln.strip().startswith("response_variable:"):
                    break
                keys.append(ln.strip().split(":", 1)[0])
            self.assertEqual(keys, ["target"], block)
            targets.append(next(ln.split(":", 1)[1].strip() for ln in block
                                if ln.strip().startswith("target:")))
        self.assertEqual(sorted(targets), ["control4", "coolmaster"])

    def test_the_component_key_is_declared_once(self):
        self.assertEqual(sum(1 for ln in self.lines if ln.rstrip() == "c4_repoint:"), 1)


TEMPLATE_KEYS = ("value_template", "wait_template", "entity_id")


def automation_templates():
    """{automation id: [template]} for every condition, wait and target
    template in ha/c4_recovery.yaml — through pyyaml when present, otherwise
    by reading the file's regular layout (keys on their own `>-` line, or an
    inline "{{ … }}")."""
    with open(YAML_PATH) as handle:
        text = handle.read()
    if yaml is not None:
        found = {}
        for key, value in yaml.safe_load(text).items():
            if key.split()[0] != "automation":
                continue
            for auto in value:
                found[auto["id"]] = [
                    node[k] for node in walk(auto) for k in TEMPLATE_KEYS
                    if isinstance(node.get(k), str) and "{{" in node[k]]
        return found
    found, current = {}, None
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if re.match(r"^  - alias:", line):
            current = None
        m = re.match(r"^\s+id:\s+(\w+)\s*$", line)
        if m and current is None:
            current = m.group(1)
            found[current] = []
            continue
        if current is None:
            continue
        m = re.match(r"^(\s*)(- )?(%s): >-\s*$" % "|".join(TEMPLATE_KEYS), line)
        if m:
            # A `- key: >-` item's siblings sit two columns in from the dash.
            indent, block = len(m.group(1)) + len(m.group(2) or ""), []
            for nxt in lines[i + 1:]:
                if nxt.strip() and len(nxt) - len(nxt.lstrip()) <= indent:
                    break
                block.append(nxt.strip())
            found[current].append("\n".join(block))
            continue
        m = re.match(r'^\s*(?:- )?(?:%s): "(\{\{.*\}\})"\s*$' % "|".join(TEMPLATE_KEYS), line)
        if m:
            found[current].append(m.group(1))
    return found


class FakeState:
    def __init__(self, entity_id, state):
        self.entity_id, self.state = entity_id, state


class FakeTemplateHass:
    """Enough of Home Assistant's template environment to render the
    self-heal conditions, with `integration_entities()` doing exactly what
    HA's does: a config entry whose TITLE matches comes first and is answered
    from the entity registry (loaded or not); otherwise the fallback is the
    entities currently LOADED for that integration domain — which is empty
    while the entry sits in setup_error. That second branch is the
    2026-12-02 hole."""

    def __init__(self, *, registry, entries, loaded, states, attrs=None):
        self.registry = registry   # entity_id -> entry_id
        self.entries = entries     # entry_id -> (integration domain, title)
        self.loaded = set(loaded)  # entry_ids whose integration is set up
        self.states_ = states      # entity_id -> state string
        self.attrs = attrs or {}   # entity_id -> {attribute: value}
        hass = self

        class States:
            def __call__(self, entity_id):
                return hass.states_.get(entity_id, "unknown")

            def __getattr__(self, domain):
                return [FakeState(e, st) for e, st in sorted(hass.states_.items())
                        if e.split(".")[0] == domain]

        self.env = jinja2.Environment(undefined=jinja2.StrictUndefined)
        self.env.globals.update(
            integration_entities=self.integration_entities, states=States(),
            is_state=self.is_state, state_attr=self.state_attr,
            as_timestamp=lambda v: v.timestamp() if hasattr(v, "timestamp") else float(v),
            now=lambda: datetime.now(timezone.utc),
            repeat={"index": 1}, wait={"completed": True})
        self.env.filters["regex_match"] = lambda v, pat: bool(re.match(pat, str(v)))
        self.env.tests["is_state"] = self.is_state
        self.env.tests["match"] = lambda v, pat: bool(re.match(pat, str(v)))

    def integration_entities(self, name):
        by_title = [e for e, entry in self.registry.items() if self.entries[entry][1] == name]
        if by_title:
            return by_title
        return [e for e, entry in self.registry.items()
                if entry in self.loaded and self.entries[entry][0] == name]

    def is_state(self, entity_id, state):
        return self.states_.get(entity_id, "unknown") == state

    def state_attr(self, entity_id, attr):
        return self.attrs.get(entity_id, {}).get(attr)

    def render(self, template):
        return self.env.from_string(template).render().strip()

    def truth(self, template):
        out = self.render(template)
        self.assert_boolean(out, template)
        return out == "True"

    @staticmethod
    def assert_boolean(out, template):
        if out not in ("True", "False"):
            raise AssertionError(f"not a boolean: {out!r} from {template!r}")


C4_ENTRY, CM_ENTRY = "01KXNFCWBT03Q8AYV6W97R90P1", "cm-entry"
C4_ENTITIES = [f"light.knx_dimmer_{i:03d}" for i in range(150)] + \
              [f"climate.ufh_zone_{i:02d}" for i in range(18)]         # 168 registry rows
CM_ENTITIES = [f"climate.l1_{u}" for u in (101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 201, 202)]
SENSORS = {"sensor.c4_ip_watch": "10.0.0.34", "sensor.c4_configured_host": "10.0.0.38",
           "sensor.cm_ip_watch": "10.0.0.91", "sensor.cm_configured_host": "10.0.0.90",
           "input_boolean.c4_self_heal": "on", "binary_sensor.c4_ip_drift": "on",
           "binary_sensor.cm_ip_drift": "on"}


def house(*, c4_loaded, cm_loaded, c4_state, cm_state, registry=True):
    """A model of the Green's registry and state machine. Not-loaded entries
    keep their registry rows, and the registry writes their states as
    `unavailable` — which is how the real house looked all morning."""
    reg = {}
    if registry:
        reg.update({e: C4_ENTRY for e in C4_ENTITIES})
        reg.update({e: CM_ENTRY for e in CM_ENTITIES})
    states = dict(SENSORS)
    states.update({e: c4_state for e in C4_ENTITIES if registry})
    states.update({e: cm_state for e in CM_ENTITIES if registry})
    return FakeTemplateHass(
        registry=reg,
        entries={C4_ENTRY: ("control4", ENTRY_TITLE), CM_ENTRY: ("coolmaster", "10.0.0.90")},
        loaded=[e for e, on in ((C4_ENTRY, c4_loaded), (CM_ENTRY, cm_loaded)) if on],
        states=states,
        attrs={"input_datetime.c4_last_auto_repoint": {"timestamp": None},
               "input_datetime.cm_last_auto_repoint": {"timestamp": None}})


def outage():
    """Both entries in setup_error / setup_retry, every entity unavailable."""
    return house(c4_loaded=False, cm_loaded=False, c4_state="unavailable", cm_state="unavailable")


def healthy():
    return house(c4_loaded=True, cm_loaded=True, c4_state="off", cm_state="heat")


def rebuilt():
    """A fresh Green: nothing in the registry at all."""
    return house(c4_loaded=False, cm_loaded=False, c4_state="unavailable",
                 cm_state="unavailable", registry=False)


class SelfHealTemplateTest(unittest.TestCase):
    """The conditions, rendered. Every earlier version of these tests checked
    the automations' shape and passed with the 2026-12-02 hole in place: the
    templates were never evaluated against the state they exist for — a
    config entry that is NOT loaded. These are."""

    ACTORS = SelfHealYamlTest.ACTORS
    C4_ACTORS = ("c4_reload_after_boot", "c4_auto_repoint")
    CM_ACTORS = ("cm_auto_repoint",)

    @classmethod
    def setUpClass(cls):
        if jinja2 is None:
            raise unittest.SkipTest("jinja2 not installed")
        cls.templates = automation_templates()

    def of(self, auto_id, *fragments):
        """The templates of one automation that carry every fragment."""
        picked = [t for t in self.templates[auto_id] if all(f in t for f in fragments)]
        self.assertTrue(picked, f"{auto_id}: no template with {fragments}")
        return picked

    def test_the_templates_were_found(self):
        """Guard for the extractor: a layout change must not silently turn
        the rest of this class into vacuous passes."""
        self.assertGreaterEqual(len(self.templates["c4_reload_after_boot"]), 5)
        self.assertGreaterEqual(len(self.templates["c4_auto_repoint"]), 5)
        self.assertGreaterEqual(len(self.templates["cm_auto_repoint"]), 5)

    def test_the_bare_domain_form_is_empty_in_the_fault(self):
        """What 2026-12-02 found live: 0 while down, the full count once
        loaded. Kept as the counter-example the title form is measured by."""
        down, up = outage(), healthy()
        self.assertEqual(down.render("{{ integration_entities('control4') | count }}"), "0")
        self.assertEqual(up.render("{{ integration_entities('control4') | count }}"), "168")
        self.assertEqual(down.render("{{ integration_entities('%s') | count }}" % ENTRY_TITLE), "168")
        # The pre-2026-12-02 guard, verbatim: it failed in exactly the fault.
        self.assertFalse(down.truth("{{ integration_entities('control4') | count > 0 }}"))

    def test_the_rebuilt_green_guard_passes_while_the_entry_is_not_loaded(self):
        down, fresh = outage(), rebuilt()
        for template in self.of("c4_reload_after_boot", "count > 0 }}"):
            self.assertTrue(down.truth(template), template)
            self.assertFalse(fresh.truth(template), template)

    def test_the_house_wide_tests_pass_while_the_entry_is_not_loaded(self):
        """The 80% line, measured on a population that exists in the fault."""
        down, up = outage(), healthy()
        for auto_id in self.ACTORS:
            for template in [t for t in self.templates[auto_id] if ">= 0.8" in t]:
                self.assertTrue(down.truth(template), (auto_id, template))
                self.assertFalse(up.truth(template), (auto_id, template))

    def test_the_back_tests_fail_in_the_fault_and_pass_once_loaded(self):
        down, up = outage(), healthy()
        for auto_id in self.ACTORS:
            for template in [t for t in self.templates[auto_id] if "< 0.8" in t]:
                self.assertFalse(down.truth(template), (auto_id, template))
                self.assertTrue(up.truth(template), (auto_id, template))

    def test_the_reload_target_resolves_while_the_entry_is_not_loaded(self):
        """`| first` must name a registered Control4 entity, which the
        reload service looks up in the registry to find the entry."""
        for template in self.of("c4_reload_after_boot", "| first"):
            self.assertIn(outage().render(template), C4_ENTITIES)

    def test_the_coolmaster_population_is_the_bridges_units(self):
        """The coolmaster entry's title is not a house fact, so its set is the
        `climate.l1_*` units: all down reads house-wide, one unit off does
        not, and the Control4 climate entities do not dilute it."""
        for template in self.of("cm_auto_repoint", ">= 0.8"):
            self.assertTrue(outage().truth(template), template)
            one_off = healthy()
            one_off.states_["climate.l1_109"] = "unavailable"
            self.assertFalse(one_off.truth(template), template)
            c4_only = house(c4_loaded=False, cm_loaded=True, c4_state="unavailable", cm_state="cool")
            self.assertFalse(c4_only.truth(template), template)

    def test_a_rebuilt_green_renders_every_template_without_dividing_by_zero(self):
        fresh = rebuilt()
        for auto_id in self.ACTORS:
            for template in self.templates[auto_id]:
                if "| first" in template:
                    continue  # guarded by the count > 0 condition before it
                fresh.render(template)  # must not raise

    def test_the_address_checks_want_two_real_disagreeing_addresses(self):
        for auto_id, prefix in SelfHealYamlTest.REPOINTS.items():
            for template in self.of(auto_id, "regex_match"):
                down = outage()
                self.assertTrue(down.truth(template), template)
                down.states_[f"sensor.{prefix}_ip_watch"] = "unknown"
                self.assertFalse(down.truth(template), template)
                agree = outage()
                agree.states_[f"sensor.{prefix}_ip_watch"] = agree.states_[f"sensor.{prefix}_configured_host"]
                self.assertFalse(agree.truth(template), template)

    def test_the_six_hour_brake(self):
        for auto_id, prefix in SelfHealYamlTest.REPOINTS.items():
            for template in self.of(auto_id, "21600"):
                never = outage()
                self.assertTrue(never.truth(template), template)
                recent = outage()
                recent.attrs[f"input_datetime.{prefix}_last_auto_repoint"] = {"timestamp": time.time() - 600}
                self.assertFalse(recent.truth(template), template)
                long_ago = outage()
                long_ago.attrs[f"input_datetime.{prefix}_last_auto_repoint"] = {"timestamp": time.time() - 7 * 3600}
                self.assertTrue(long_ago.truth(template), template)


class HelperTest(unittest.TestCase):
    def test_outage_verdict_separates_a_dead_device_from_a_dead_integration(self):
        self.assertEqual(c4.outage_verdict(0, 144), "healthy")
        self.assertEqual(c4.outage_verdict(1, 144), "partial")
        self.assertEqual(c4.outage_verdict(70, 144), "partial")
        self.assertEqual(c4.outage_verdict(140, 144), "house-wide")
        self.assertEqual(c4.outage_verdict(144, 144), "house-wide")
        self.assertEqual(c4.outage_verdict(0, 0), "unknown")

    def test_valid_ip(self):
        self.assertTrue(c4.valid_ip("10.0.0.33"))
        for bad in ("10.0.0.256", "10.0.0", "", None, "ten.zero.zero.one"):
            self.assertFalse(c4.valid_ip(bad), bad)

    def test_the_entity_map_still_carries_the_control4_lights(self):
        """If this ever empties, `health` silently starts measuring nothing."""
        self.assertGreater(len(LIGHTS), 100)
        self.assertTrue(all(e.startswith("light.") for e in LIGHTS))

    def test_reads_the_stale_host_out_of_the_integration_error(self):
        log = ("ERROR (MainThread) [homeassistant.config_entries] Config entry for "
               "control4 not ready yet: Timeout connecting to Control4 controller "
               "at 10.0.0.29\n")
        self.assertEqual(c4.LOG_HOST.findall(log), ["10.0.0.29"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
