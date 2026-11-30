#!/usr/bin/env python3
"""
GNOME Mutter DisplayConfig helper for Cindy remote desktop resolution switching.

Talks directly to org.gnome.Mutter.DisplayConfig over the user's session D-Bus
using gi.repository.Gio (no extra compile-time libraries, no config file writes).

Modes:
  --check                         Verify org.gnome.Mutter.DisplayConfig.GetCurrentState
  --modes <connector>             Emit JSON array of logical modes for <connector>
  --set-mode <connector> <modeId> Apply temporary mode change via ApplyMonitorsConfig(method=1)
  --self-test                     Verify pure logic + real GLib.Variant encoding (no D-Bus calls)

Security & safety invariants:
- Strictly validates connector and Mutter mode IDs against GetCurrentState() before mutating.
- Uses method=1 (META_MONITORS_CONFIG_METHOD_TEMPORARY) so ~/.config/monitors.xml is never
  overwritten and GNOME's interactive "Keep Changes?" prompt is avoided.
- Preserves all other logical monitors' positions, transforms, scales, and current modes.
"""

from __future__ import annotations

import json
import math
import re
import sys
from typing import Any

BUS_NAME = "org.gnome.Mutter.DisplayConfig"
OBJECT_PATH = "/org/gnome/Mutter/DisplayConfig"
INTERFACE = "org.gnome.Mutter.DisplayConfig"
GET_CURRENT_STATE_SIG = "(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})"
APPLY_MONITORS_CONFIG_SIG = "(uua(iiduba(ssa{sv}))a{sv})"
METHOD_TEMPORARY = 1
DBUS_TIMEOUT_MS = 3000

CONNECTOR_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
MODE_ID_RE = re.compile(r"^[A-Za-z0-9_.@:+-]{1,128}$")


def _select_scale_for_mode(
    current_scale: float,
    preferred_scale: float,
    supported_scales: list[float],
) -> float:
    if any(abs(s - current_scale) < 1e-4 for s in supported_scales):
        return float(current_scale)
    if math.isfinite(preferred_scale) and 0.25 <= preferred_scale <= 8.0:
        return float(preferred_scale)
    if supported_scales:
        for s in supported_scales:
            if math.isfinite(s) and 0.25 <= s <= 8.0:
                return float(s)
    return 1.0


def compute_modes_from_state(state: tuple[Any, ...], connector: str) -> list[dict[str, Any]]:
    if not CONNECTOR_RE.fullmatch(connector):
        raise ValueError("invalid_connector")

    _serial, monitors, logical_monitors, properties = state
    layout_mode = int(properties.get("layout-mode", 1))

    # Locate the active logical monitor containing `connector` for scale/transform.
    active_scale = 1.0
    active_transform = 0
    found_logical = False
    for logical in logical_monitors:
        _x, _y, scale, transform, _primary, members, _lprops = logical
        if any(str(member[0]) == connector for member in members):
            active_scale = float(scale)
            active_transform = int(transform)
            found_logical = True
            break
    if not found_logical:
        raise ValueError("display_missing")

    # Find physical monitor modes for `connector`.
    monitor_modes = None
    for monitor in monitors:
        spec, modes, _mprops = monitor
        if str(spec[0]) == connector:
            monitor_modes = modes
            break
    if monitor_modes is None:
        raise ValueError("display_missing")

    rotated = (active_transform & 1) == 1
    result: list[dict[str, Any]] = []
    for mode in monitor_modes[:256]:
        mode_id, width, height, refresh, preferred_scale, supported_scales, mode_props = mode
        mode_id_s = str(mode_id)
        if not MODE_ID_RE.fullmatch(mode_id_s):
            continue
        w = int(width)
        h = int(height)
        if w <= 0 or h <= 0 or w > 16384 or h > 16384:
            continue
        if rotated:
            w, h = h, w
        scales = [float(s) for s in supported_scales if math.isfinite(float(s)) and 0.25 <= float(s) <= 8.0]
        target_scale = _select_scale_for_mode(active_scale, float(preferred_scale), scales)
        effective = target_scale if layout_mode == 1 else 1.0
        logical_w = max(1, int(round(w / effective)))
        logical_h = max(1, int(round(h / effective)))
        is_current = bool(mode_props.get("is-current", False))
        is_preferred = bool(mode_props.get("is-preferred", False))
        result.append(
            {
                "modeId": mode_id_s,
                "width": logical_w,
                "height": logical_h,
                "refreshRate": round(float(refresh), 3),
                "current": is_current,
                "native": is_preferred,
            }
        )
    return result


def build_apply_config_from_state(
    state: tuple[Any, ...],
    connector: str,
    target_mode_id: str,
) -> tuple[int, int, list[tuple[int, int, float, int, bool, list[tuple[str, str, dict[str, Any]]]]], dict[str, Any]]:
    if not CONNECTOR_RE.fullmatch(connector):
        raise ValueError("invalid_connector")
    if not MODE_ID_RE.fullmatch(target_mode_id):
        raise ValueError("invalid_mode_id")

    serial, monitors, logical_monitors, properties = state

    # Map connector -> { current_mode, modes: { mode_id: (preferred_scale, supported_scales) } }
    monitor_map: dict[str, dict[str, Any]] = {}
    for monitor in monitors:
        spec, modes, _mprops = monitor
        conn = str(spec[0])
        current_mode = ""
        mode_info: dict[str, tuple[float, list[float]]] = {}
        for mode in modes:
            mid, _w, _h, _hz, pref_scale, sup_scales, mode_props = mode
            mid_s = str(mid)
            scales = [float(s) for s in sup_scales if math.isfinite(float(s)) and 0.25 <= float(s) <= 8.0]
            mode_info[mid_s] = (float(pref_scale), scales)
            if bool(mode_props.get("is-current", False)):
                current_mode = mid_s
        monitor_map[conn] = {"current": current_mode, "modes": mode_info}

    if connector not in monitor_map or target_mode_id not in monitor_map[connector]["modes"]:
        raise ValueError("mode_missing")

    logical_configs = []
    target_found = False
    for logical in logical_monitors:
        x, y, scale, transform, primary, members, _lprops = logical
        member_conns = [str(m[0]) for m in members]
        contains_target = connector in member_conns
        next_scale = float(scale)
        if contains_target:
            target_found = True
            pref_scale, sup_scales = monitor_map[connector]["modes"][target_mode_id]
            next_scale = _select_scale_for_mode(next_scale, pref_scale, sup_scales)

        mon_entries: list[tuple[str, str, dict[str, Any]]] = []
        for conn in member_conns:
            info = monitor_map.get(conn)
            if not info:
                raise ValueError("display_missing")
            chosen_mode = target_mode_id if conn == connector else info["current"]
            if not chosen_mode:
                raise ValueError("mode_missing")
            mon_entries.append((conn, chosen_mode, {}))

        logical_configs.append(
            (int(x), int(y), next_scale, int(transform), bool(primary), mon_entries)
        )

    if not target_found:
        raise ValueError("display_missing")

    apply_props: dict[str, Any] = {}
    if "layout-mode" in properties:
        apply_props["layout-mode"] = int(properties["layout-mode"])

    return (int(serial), METHOD_TEMPORARY, logical_configs, apply_props)


def _encode_apply_variant(glib: Any, payload: tuple[Any, ...]) -> Any:
    serial, method, logical_configs, apply_props = payload
    variant_props: dict[str, Any] = {}
    if "layout-mode" in apply_props:
        variant_props["layout-mode"] = glib.Variant("u", int(apply_props["layout-mode"]))
    encoded_logical = []
    for x, y, scale, transform, primary, mon_entries in logical_configs:
        encoded_members = [(conn, mid, {}) for conn, mid, _ in mon_entries]
        encoded_logical.append((x, y, scale, transform, primary, encoded_members))
    return glib.Variant(
        APPLY_MONITORS_CONFIG_SIG,
        (serial, method, encoded_logical, variant_props),
    )


def _load_gio() -> tuple[Any, Any]:
    import gi  # type: ignore

    gi.require_version("Gio", "2.0")
    gi.require_version("GLib", "2.0")
    from gi.repository import Gio, GLib  # type: ignore

    return (Gio, GLib)


def _get_current_state(gio: Any, glib: Any) -> tuple[Any, Any]:
    bus = gio.bus_get_sync(gio.BusType.SESSION, None)
    reply = bus.call_sync(
        BUS_NAME,
        OBJECT_PATH,
        INTERFACE,
        "GetCurrentState",
        None,
        glib.VariantType.new(GET_CURRENT_STATE_SIG),
        gio.DBusCallFlags.NONE,
        DBUS_TIMEOUT_MS,
        None,
    )
    return (bus, reply.unpack())


def run_self_test() -> int:
    _gio, glib = _load_gio()
    sample_state = (
        42,
        [
            (
                ("eDP-1", "AUO", "Panel", "001"),
                [
                    ("2560x1600@60.000", 2560, 1600, 60.0, 2.0, [1.0, 2.0], {"is-current": True, "is-preferred": True}),
                    ("1920x1200@60.000", 1920, 1200, 60.0, 1.0, [1.0, 1.5], {"is-current": False}),
                ],
                {"display-name": "Built-in"},
            ),
            (
                ("HDMI-1", "DEL", "U2720Q", "002"),
                [
                    ("3840x2160@60.000", 3840, 2160, 60.0, 2.0, [1.0, 2.0], {"is-current": True, "is-preferred": True}),
                ],
                {"display-name": "External"},
            ),
        ],
        [
            (0, 0, 2.0, 0, True, [("eDP-1", "AUO", "Panel", "001")], {}),
            (1280, 0, 2.0, 1, False, [("HDMI-1", "DEL", "U2720Q", "002")], {}),
        ],
        {"layout-mode": 1},
    )

    modes = compute_modes_from_state(sample_state, "eDP-1")
    assert len(modes) == 2
    assert modes[0]["width"] == 1280 and modes[0]["height"] == 800 and modes[0]["current"] is True and modes[0]["native"] is True
    # 1920x1200 does not support 2.0 scale -> falls back to preferred_scale=1.0 -> 1920x1200 logical
    assert modes[1]["width"] == 1920 and modes[1]["height"] == 1200 and modes[1]["current"] is False

    # Rotated monitor (transform=1) swaps width/height
    hdmi_modes = compute_modes_from_state(sample_state, "HDMI-1")
    assert hdmi_modes[0]["width"] == 1080 and hdmi_modes[0]["height"] == 1920

    # Build ApplyMonitorsConfig payload & verify real GLib.Variant signature serialization
    payload = build_apply_config_from_state(sample_state, "eDP-1", "1920x1200@60.000")
    assert payload[0] == 42 and payload[1] == METHOD_TEMPORARY
    assert payload[2][0][2] == 1.0  # eDP-1 scale adapted to preferred_scale=1.0
    assert payload[2][0][5] == [("eDP-1", "1920x1200@60.000", {})]
    assert payload[2][1][5] == [("HDMI-1", "3840x2160@60.000", {})]  # second monitor untouched

    variant = _encode_apply_variant(glib, payload)
    assert variant.get_type_string() == APPLY_MONITORS_CONFIG_SIG
    unpacked = variant.unpack()
    assert unpacked[0] == 42 and unpacked[1] == 1 and unpacked[3] == {"layout-mode": 1}

    # Forged mode ID must be refused
    try:
        build_apply_config_from_state(sample_state, "eDP-1", "9999x9999@60.000")
        raise AssertionError("expected ValueError for forged mode")
    except ValueError as err:
        assert str(err) == "mode_missing"

    print(json.dumps({"ok": True, "modesChecked": len(modes), "variantSig": variant.get_type_string()}))
    return 0


def main() -> int:
    args = sys.argv[1:]
    if args == ["--self-test"]:
        return run_self_test()
    try:
        gio, glib = _load_gio()
    except Exception:
        return 1

    if args == ["--check"]:
        try:
            _bus, _state = _get_current_state(gio, glib)
            print("ready", flush=True)
            return 0
        except Exception:
            return 1

    if len(args) == 2 and args[0] == "--modes":
        try:
            _bus, state = _get_current_state(gio, glib)
            modes = compute_modes_from_state(state, args[1])
            print(json.dumps(modes, ensure_ascii=False), flush=True)
            return 0
        except Exception:
            return 1

    if len(args) == 3 and args[0] == "--set-mode":
        try:
            bus, state = _get_current_state(gio, glib)
            payload = build_apply_config_from_state(state, args[1], args[2])
            variant = _encode_apply_variant(glib, payload)
            bus.call_sync(
                BUS_NAME,
                OBJECT_PATH,
                INTERFACE,
                "ApplyMonitorsConfig",
                variant,
                None,
                gio.DBusCallFlags.NONE,
                DBUS_TIMEOUT_MS,
                None,
            )
            print("ok", flush=True)
            return 0
        except Exception:
            return 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
