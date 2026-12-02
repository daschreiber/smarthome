"""Repoint a config entry's host IN MEMORY to where its box answers ARP.

Why this exists (2026-12-02): rewriting /config/.storage/core.config_entries
from a shell_command and restarting no longer sticks on this install. Home
Assistant saves that store from memory whenever any config entry changes, and
a save during shutdown wrote the stale host back over the file on two attempts
in a row. Updating the entry through Home Assistant's own API makes HA save the
store itself, so there is nothing to clobber, and the entry reloads without a
restart.

Service: c4_repoint.run  (optional data: {"target": "control4" | "coolmaster"})

It takes no address from the caller. The target picks a fixed pair of
(integration domain, ARP sensor) below; the sensor is refreshed first, and the
host always comes from that fresh reading — the same anchor shell_command.c4_repoint uses — so the worst a caller
can do is point the entry at the machine that owns the box's MAC, and it is a
no-op when that is already the host (SECURITY_AND_OPERATIONS.md §7).
"""

from __future__ import annotations

import logging
import re

import voluptuous as vol

from homeassistant.core import HomeAssistant, ServiceCall, ServiceResponse, SupportsResponse
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.typing import ConfigType

DOMAIN = "c4_repoint"
SERVICE = "run"

# target -> (config entry domain, sensor that reads where the box answers ARP)
TARGETS = {
    "control4": ("control4", "sensor.c4_ip_watch"),
    "coolmaster": ("coolmaster", "sensor.cm_ip_watch"),
}

IPV4 = re.compile(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$")
SCHEMA = vol.Schema({vol.Optional("target", default="control4"): vol.In(sorted(TARGETS))})

_LOGGER = logging.getLogger(__name__)


def _valid_ip(value: str | None) -> bool:
    m = IPV4.match(value or "")
    return bool(m) and all(0 <= int(g) <= 255 for g in m.groups())


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the service. YAML: `c4_repoint:` (no options)."""

    async def run(call: ServiceCall) -> ServiceResponse:
        entry_domain, sensor = TARGETS[call.data["target"]]
        # The ARP sensors poll every 12 hours, so a stale reading is the norm
        # right after an outage (runbook §7). Force the scan now and wait for
        # it, so the destination is where the box answers at this moment —
        # the lookup-at-invocation the old shell_command did itself.
        await hass.services.async_call(
            "homeassistant", "update_entity", {"entity_id": sensor}, blocking=True
        )
        state = hass.states.get(sensor)
        ip = state.state if state else None
        if not _valid_ip(ip):
            raise HomeAssistantError(f"{sensor} is not an IPv4 address: {ip!r}; nothing changed")
        entries = hass.config_entries.async_entries(entry_domain)
        if len(entries) != 1:
            raise HomeAssistantError(
                f"expected exactly one {entry_domain} config entry, found {len(entries)}; nothing changed"
            )
        entry = entries[0]
        old = entry.data.get("host")
        if old == ip:
            _LOGGER.info("%s already points at %s; nothing changed", entry_domain, ip)
            return {"changed": False, "domain": entry_domain, "host": ip}
        hass.config_entries.async_update_entry(entry, data={**entry.data, "host": ip})
        hass.config_entries.async_schedule_reload(entry.entry_id)
        _LOGGER.warning("repointed %s %s -> %s in memory; reload scheduled", entry_domain, old, ip)
        return {"changed": True, "domain": entry_domain, "old": old, "host": ip}

    hass.services.async_register(
        DOMAIN, SERVICE, run, schema=SCHEMA, supports_response=SupportsResponse.OPTIONAL
    )
    return True
