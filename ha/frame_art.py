#!/usr/bin/env python3
"""Put a Samsung Frame back into art mode, from inside Home Assistant.

Lives at /config/frame_art.py on the Green and is run by the
`shell_command.frame_art_*` services (ha/artframes_keypad.yaml), a few
seconds after the Frames relay has relayed a Morning press. A Frame wakes
into whatever it was showing when it went off, and SmartThings — the only
road the app on Railway has — can switch a set on but has no "show art"
command (owner, 2026-09-20: Day Mode brought the Lounge TV up as a
television). The set's own Art API on port 8002 can, and only a machine on
the LAN can reach it.

It asks before it acts: a set that says it is already in art is left alone,
so running this twice, or on a set nobody woke, changes nothing.

    python3 frame_art.py "Lounge TV"            # art if it is not already
    python3 frame_art.py "Lounge TV" --check    # report only
    python3 frame_art.py "Lounge TV" --power    # the set's power state only

The argument is a piece of the Samsung TV config entry's title. Host and
token are read from that entry (.storage/core.config_entries), so the TV
sees the client it has already allowed — no second "Allow" prompt — and the
address follows HA when the set takes a new lease. The token is never
printed.

Prints one word and exits 0 unless the switch itself failed, so a trace
reads cleanly:

    art          already in art, nothing sent
    set          was not in art; the Art API switched it
    key          the Art API did not answer (or refused the switch) on a set
                 that is powered on; one short KEY_POWER was sent and the
                 set then answered art (or took the switch)
    tv           --check only: answering, not in art
    unreachable  no answer from the Art API, and nothing sent: the set is
                 off or not on the network, or this is --check
    unknown      no such Samsung TV entry
    failed: ...  exit 1: the switch was tried and the set is not known to be
                 in art (`failed: key` = the key was pressed and the set
                 still does not answer; `failed: timeout` = the hard limit
                 ran out after something had been sent)
    timeout      the hard limit ran out before anything was sent

Two limits (2026-12-18: Dining Right woke on its menu, the art query never
came back, and Home Assistant killed the script at 60 s, twice):

  * Every call into samsungtvws runs in its own thread on its own
    connection and is given a few seconds. The library's `timeout` is per
    socket read, and it reads in a loop until the reply it wants arrives, so
    a set that keeps sending other events — or none it recognises — holds
    it for ever. A call that does not come back is abandoned, not waited for.
  * A watchdog ends the whole process at HARD_LIMIT seconds whatever any
    thread is doing, with one word printed.

The key road. A short power key is how the remote moves a Frame between
television and art; on a set stuck on its menu it was the only thing that
worked. It is the wrong thing to send to two kinds of set, so it is sent
only when ALL of this holds, and at most once per run:

  * not --check;
  * the set never said "art" in this run (a short press on a set in art
    switches it to television);
  * the Art API failed to answer twice, a few seconds apart, or answered
    "not in art" and then refused or ignored set_artmode;
  * the set is powered on, by positive evidence only: its own device
    information on port 8001 (http://<host>:8001/api/v2/) answered, just
    now, with `device.PowerState` equal to "on". No answer, an error, a
    missing field, "standby" or anything else counts as not powered on, and
    then nothing is sent (a press on a set that is off could wake it).

After the key the set is asked again; if it now says "not in art" (the
press landed on a set that was in art after all, only slow to say so), the
Art API switch is sent to put it back.
"""

import json
import os
import sys
import threading
import time
import urllib.request

ENTRIES = "/config/.storage/core.config_entries"
CLIENT_NAME = "HomeAssistant"  # the name HA's samsungtv integration pairs under
PAIRING = "token"  # the entry field, and the library argument, of that name
ART_PORT = 8002
INFO_PORT = 8001   # the set's device information, plain HTTP, no pairing
HARD_LIMIT = 25    # seconds for the whole run; Home Assistant kills at 60
STEP = 4           # seconds one question to the set may take
INFO_TIMEOUT = 2
RETRY_PAUSE = 1.5  # between the two asks that must both fail before a key
KEY_SETTLE = 2.5   # after the key, before asking again

_started = time.monotonic()
_done = threading.Lock()
_touched = False   # True once anything that changes the set has been sent


def finish(word, code=0):
    """Print the one word and end the process now, whatever else is running."""
    if not _done.acquire(blocking=False):
        threading.Event().wait()  # another thread is already finishing
    try:
        sys.stdout.write(word + "\n")
        sys.stdout.flush()
    finally:
        os._exit(code)


def _watchdog():
    if _touched:
        finish("failed: timeout", 1)
    finish("timeout", 0)


def remaining():
    return HARD_LIMIT - (time.monotonic() - _started)


def bounded(fn, limit=STEP):
    """Run fn in a thread; ("ok", value), ("error", name) or ("timeout", None).

    A call still running at the limit is left behind in its daemon thread —
    it cannot be interrupted, only outlived — and ends with the process.
    """
    limit = min(limit, remaining() - 1)
    if limit <= 0:
        return "timeout", None
    box = {}

    def run():
        try:
            box["value"] = fn()
        except BaseException as err:  # noqa: BLE001 - report, never raise
            box["error"] = type(err).__name__

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(limit)
    if thread.is_alive():
        return "timeout", None
    if "error" in box:
        return "error", box["error"]
    return "ok", box.get("value")


def pause(seconds):
    time.sleep(max(0, min(seconds, remaining() - 1)))


def find_entry(fragment):
    with open(ENTRIES, encoding="utf-8") as fh:
        entries = json.load(fh)["data"]["entries"]
    wanted = fragment.lower()
    for entry in entries:
        if entry.get("domain") == "samsungtv" and wanted in entry.get("title", "").lower():
            return entry
    return None


def power_state(host):
    """The set's own PowerState word, lower case ("on", "standby"), or None
    if its device information did not answer in time. Read-only."""
    def ask():
        url = f"http://{host}:{INFO_PORT}/api/v2/"
        with urllib.request.urlopen(url, timeout=INFO_TIMEOUT) as resp:  # noqa: S310
            return json.load(resp)["device"]["PowerState"]

    status, value = bounded(ask, INFO_TIMEOUT + 1)
    if status == "ok" and isinstance(value, str):
        return value.lower()
    return None


def powered_on(host):
    """True only if the set itself says, now, that it is on (see docstring)."""
    return power_state(host) == "on"


class Frame:
    """One set. Every call opens its own connection, so one that hangs
    cannot hold up the next."""

    def __init__(self, entry):
        self.host = entry["data"]["host"]
        self._conn = {"host": self.host, "port": ART_PORT, "name": CLIENT_NAME, "timeout": STEP}
        self._conn[PAIRING] = entry["data"].get(PAIRING)  # never printed

    def _tv(self):
        from samsungtvws import SamsungTVWS  # ships with HA's samsungtv integration

        return SamsungTVWS(**self._conn)

    def _call(self, fn):
        def run():
            tv = self._tv()
            try:
                return fn(tv)
            finally:
                try:
                    tv.close()
                except Exception:  # noqa: BLE001
                    pass

        return bounded(run)

    def artmode(self):
        """"on", "off", or None when the set did not answer in time."""
        status, value = self._call(lambda tv: tv.art().get_artmode())
        return value if status == "ok" and value in ("on", "off") else None

    def set_art(self):
        """True if set_artmode came back without error, in time."""
        global _touched
        _touched = True
        status, _ = self._call(lambda tv: tv.art().set_artmode(True))
        return status == "ok"

    def press_power(self):
        """One short KEY_POWER, over the same paired remote channel that
        Home Assistant's remote.send_command uses."""
        global _touched
        _touched = True
        self._call(lambda tv: tv.send_key("KEY_POWER"))


def key_road(frame):
    """One short power key at a set that is on and will not take art from
    the Art API. The caller has established that the set never said "art"."""
    if not powered_on(frame.host):  # asked again, immediately before the press
        return None
    frame.press_power()
    pause(KEY_SETTLE)
    mode = frame.artmode()
    if mode is None:
        pause(RETRY_PAUSE)
        mode = frame.artmode()
    if mode == "on":
        return True
    if mode == "off":  # the press took a set out of art: put it back
        return frame.set_art()
    return False


def main(argv):
    watchdog = threading.Timer(HARD_LIMIT, _watchdog)
    watchdog.daemon = True
    watchdog.start()

    args = [a for a in argv if not a.startswith("--")]
    check_only = "--check" in argv
    if not args:
        finish("usage: frame_art.py <entry title fragment> [--check | --power]", 2)
    entry = find_entry(args[0])
    if entry is None or not entry["data"].get("host"):
        finish("unknown")
    if "--power" in argv:
        # Read-only: the set's own word ("on", "standby"), for the wake
        # automation that presses the power key only at a set in standby.
        finish(power_state(entry["data"]["host"]) or "unreachable")
    frame = Frame(entry)

    mode = frame.artmode()
    if mode is None:
        # Off, asleep, still waking, or stuck. Only a set that is powered on
        # is worth a second ask; --check asks twice as well, and sends nothing.
        if not powered_on(frame.host):
            finish("unreachable")
        pause(RETRY_PAUSE)
        mode = frame.artmode()
    if mode == "on":
        finish("art")
    if check_only:
        finish("tv" if mode == "off" else "unreachable")

    if mode == "off":
        if frame.set_art():
            finish("set")
        reason = "failed: set_artmode"
    else:
        reason = "unreachable"  # silent twice; nothing has been sent yet

    result = key_road(frame)
    if result is None:  # not powered on by positive evidence: no key
        finish(reason, 1 if reason.startswith("failed") else 0)
    if result:
        finish("key")
    finish("failed: key", 1)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as err:  # noqa: BLE001 - one word, even for a surprise
        finish(f"failed: {type(err).__name__}", 1)
