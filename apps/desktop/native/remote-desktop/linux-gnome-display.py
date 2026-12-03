#!/usr/bin/env python3
"""
GNOME Mutter DisplayConfig helper for Cindy remote desktop resolution switching.

Talks directly to org.gnome.Mutter.DisplayConfig over the user's session D-Bus
using gi.repository.Gio (no extra compile-time libraries, no config file writes).

Modes:
  --check                                          Verify org.gnome.Mutter.DisplayConfig.GetCurrentState
  --modes <connector>                              Emit JSON array of logical modes for <connector>
  --set-mode <connector> <modeId> [--restore-layout <json>]
                                                   Apply temporary mode change via ApplyMonitorsConfig(method=1)
  --self-test                                      Verify pure logic + real GLib.Variant encoding (no D-Bus calls)

Security & safety invariants:
- Strictly validates connector and Mutter mode IDs against GetCurrentState() before mutating.
- Uses method=1 (META_MONITORS_CONFIG_METHOD_TEMPORARY) so ~/.config/monitors.xml is never
  overwritten and GNOME's interactive "Keep Changes?" prompt is avoided.
- Adjusts neighboring logical monitors by edge adjacency (and supports exact scale/position
  restoration on round-trip revert) so the resulting layout is always non-overlapping and
  connected (Mutter rejects overlapping or detached logical monitors).
"""

from __future__ import annotations

import json
import math
import re
import sys
from collections import deque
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

Rect = tuple[int, int, int, int]  # (x, y, width, height)


def _select_scale_for_mode(
    current_scale: float,
    preferred_scale: float,
    supported_scales: list[float],
    requested_scale: float | None = None,
) -> float:
    if requested_scale is not None and math.isfinite(requested_scale):
        for s in supported_scales:
            if abs(s - requested_scale) < 1e-4:
                return float(s)
    if any(abs(s - current_scale) < 1e-4 for s in supported_scales):
        return float(current_scale)
    if math.isfinite(preferred_scale) and 0.25 <= preferred_scale <= 8.0:
        return float(preferred_scale)
    if supported_scales:
        for s in supported_scales:
            if math.isfinite(s) and 0.25 <= s <= 8.0:
                return float(s)
    return 1.0


def _logical_size(width: int, height: int, scale: float, transform: int, layout_mode: int) -> tuple[int, int]:
    if transform & 1:
        width, height = height, width
    effective = scale if layout_mode == 1 else 1.0
    return (max(1, int(round(width / effective))), max(1, int(round(height / effective))))


def _rects_overlap(a: Rect, b: Rect) -> bool:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    return ax < bx + bw and bx < ax + aw and ay < by + bh and by < ay + ah


def _edge_relation(parent: Rect, child: Rect) -> tuple[str, int] | None:
    """Return (side, overlap_px) if child shares a positive-length edge with parent."""
    px, py, pw, ph = parent
    cx, cy, cw, ch = child
    y_overlap = min(py + ph, cy + ch) - max(py, cy)
    x_overlap = min(px + pw, cx + cw) - max(px, cx)
    if cx == px + pw and y_overlap > 0:
        return ("right", y_overlap)
    if cx + cw == px and y_overlap > 0:
        return ("left", y_overlap)
    if cy == py + ph and x_overlap > 0:
        return ("bottom", x_overlap)
    if cy + ch == py and x_overlap > 0:
        return ("top", x_overlap)
    return None


def _rects_adjacent(a: Rect, b: Rect) -> bool:
    return _edge_relation(a, b) is not None


def _is_valid_layout(rects: list[Rect]) -> bool:
    n = len(rects)
    if n <= 1:
        return True
    for i in range(n):
        for j in range(i + 1, n):
            if _rects_overlap(rects[i], rects[j]):
                return False
    visited = {0}
    queue = deque([0])
    while queue:
        cur = queue.popleft()
        for nxt in range(n):
            if nxt not in visited and _rects_adjacent(rects[cur], rects[nxt]):
                visited.add(nxt)
                queue.append(nxt)
    return len(visited) == n


def _clamp(value: int, lo: int, hi: int) -> int:
    if lo > hi:
        return lo
    return max(lo, min(hi, value))


def _place_adjacent(
    parent_old: Rect,
    parent_new: Rect,
    child_old: Rect,
    child_new_size: tuple[int, int],
    side: str,
    orig_overlap: int,
) -> Rect:
    px, py, _pw, _ph = parent_old
    npx, npy, npw, nph = parent_new
    cx, cy, _cw, _ch = child_old
    ncw, nch = child_new_size
    dx = npx - px
    dy = npy - py

    if side in ("right", "left"):
        nx = npx + npw if side == "right" else npx - ncw
        desired_overlap = max(1, min(orig_overlap, nph, nch))
        lo = npy - nch + desired_overlap
        hi = npy + nph - desired_overlap
        ny = _clamp(cy + dy, lo, hi)
        return (nx, ny, ncw, nch)

    ny = npy + nph if side == "bottom" else npy - nch
    desired_overlap = max(1, min(orig_overlap, npw, ncw))
    lo = npx - ncw + desired_overlap
    hi = npx + npw - desired_overlap
    nx = _clamp(cx + dx, lo, hi)
    return (nx, ny, ncw, nch)


def _find_non_overlapping_candidate(
    preferred: Rect,
    parent_new: Rect,
    side: str,
    placed_rects: list[Rect],
) -> Rect | None:
    if not any(_rects_overlap(preferred, other) for other in placed_rects):
        return preferred

    px, py, pw, ph = parent_new
    cx, cy, cw, ch = preferred
    candidates: list[Rect] = []

    if side in ("right", "left"):
        # Slide vertically along parent's edge to clear blockers while keeping contact.
        ys = [py, py + ph - ch]
        for other in placed_rects:
            _ox, oy, _ow, oh = other
            ys.extend([oy - ch, oy + oh])
        for cand_y in ys:
            if min(py + ph, cand_y + ch) > max(py, cand_y):
                candidates.append((cx, cand_y, cw, ch))
    else:
        # Slide horizontally along parent's edge to clear blockers while keeping contact.
        xs = [px, px + pw - cw]
        for other in placed_rects:
            ox, _oy, ow, _oh = other
            xs.extend([ox - cw, ox + ow])
        for cand_x in xs:
            if min(px + pw, cand_x + cw) > max(px, cand_x):
                candidates.append((cand_x, cy, cw, ch))

    # Also allow snapping to the outer edge of any already-placed monitor as fallback.
    for other in placed_rects:
        ox, oy, ow, oh = other
        candidates.extend(
            [
                (ox + ow, oy, cw, ch),
                (ox - cw, oy, cw, ch),
                (ox, oy + oh, cw, ch),
                (ox, oy - ch, cw, ch),
            ]
        )

    best: Rect | None = None
    best_dist = 10**18
    for cand in candidates:
        if any(_rects_overlap(cand, other) for other in placed_rects):
            continue
        if not any(_rects_adjacent(cand, other) for other in placed_rects):
            continue
        dist = abs(cand[0] - cx) + abs(cand[1] - cy)
        if dist < best_dist:
            best_dist = dist
            best = cand
    return best


def _normalize_origin(rects: list[Rect]) -> list[Rect]:
    if not rects:
        return rects
    min_x = min(r[0] for r in rects)
    min_y = min(r[1] for r in rects)
    if min_x == 0 and min_y == 0:
        return rects
    return [(x - min_x, y - min_y, w, h) for x, y, w, h in rects]


def _adjust_layout_by_adjacency(
    old_rects: list[Rect],
    new_sizes: list[tuple[int, int]],
    target_idx: int,
) -> list[Rect]:
    n = len(old_rects)
    if n <= 1:
        x, y, _w, _h = old_rects[0]
        nw, nh = new_sizes[0]
        return [(x, y, nw, nh)]

    # Build adjacency list from pre-change layout.
    adj: list[list[tuple[int, str, int]]] = [[] for _ in range(n)]
    for i in range(n):
        for j in range(n):
            if i == j:
                continue
            rel = _edge_relation(old_rects[i], old_rects[j])
            if rel is not None:
                adj[i].append((j, rel[0], rel[1]))

    placed: dict[int, Rect] = {
        target_idx: (
            old_rects[target_idx][0],
            old_rects[target_idx][1],
            new_sizes[target_idx][0],
            new_sizes[target_idx][1],
        )
    }
    queue = deque([target_idx])
    while queue:
        cur = queue.popleft()
        # Deterministic neighbor order: preserve original monitor index order.
        for nxt, side, overlap in sorted(adj[cur], key=lambda item: item[0]):
            if nxt in placed:
                continue
            preferred = _place_adjacent(
                old_rects[cur], placed[cur], old_rects[nxt], new_sizes[nxt], side, overlap
            )
            chosen = _find_non_overlapping_candidate(
                preferred, placed[cur], side, list(placed.values())
            )
            if chosen is not None:
                placed[nxt] = chosen
                queue.append(nxt)

    # Attach any monitor that was detached or couldn't be placed without overlap.
    if len(placed) < n:
        remaining = [i for i in range(n) if i not in placed]
        remaining.sort(key=lambda i: (old_rects[i][0], old_rects[i][1], i))
        for idx in remaining:
            nw, nh = new_sizes[idx]
            right_edge = max(r[0] + r[2] for r in placed.values())
            anchor = max(placed.values(), key=lambda r: r[0] + r[2])
            placed[idx] = (right_edge, anchor[1], nw, nh)

    result = [placed[i] for i in range(n)]
    if not _is_valid_layout(result):
        # Guaranteed valid horizontal packing fallback in original left-to-right order.
        order = sorted(range(n), key=lambda i: (old_rects[i][0], old_rects[i][1], i))
        packed: dict[int, Rect] = {}
        cursor_x = 0
        for idx in order:
            nw, nh = new_sizes[idx]
            packed[idx] = (cursor_x, 0, nw, nh)
            cursor_x += nw
        result = [packed[i] for i in range(n)]

    return _normalize_origin(result)


def _validate_restore_layout(
    raw: Any,
) -> tuple[float | None, dict[str, tuple[int, int]]]:
    if raw is None:
        return (None, {})
    if not isinstance(raw, dict):
        raise ValueError("invalid_restore_layout")
    restore_scale: float | None = None
    if "scale" in raw and raw["scale"] is not None:
        sc = float(raw["scale"])
        if not math.isfinite(sc) or not (0.25 <= sc <= 8.0):
            raise ValueError("invalid_restore_layout")
        restore_scale = sc
    positions: dict[str, tuple[int, int]] = {}
    raw_positions = raw.get("positions")
    if raw_positions is not None:
        if not isinstance(raw_positions, dict) or len(raw_positions) > 32:
            raise ValueError("invalid_restore_layout")
        for conn, coord in raw_positions.items():
            if not isinstance(conn, str) or not CONNECTOR_RE.fullmatch(conn):
                raise ValueError("invalid_restore_layout")
            if (
                not isinstance(coord, (list, tuple))
                or len(coord) != 2
                or isinstance(coord[0], bool)
                or isinstance(coord[1], bool)
                or not isinstance(coord[0], int)
                or not isinstance(coord[1], int)
            ):
                raise ValueError("invalid_restore_layout")
            positions[conn] = (int(coord[0]), int(coord[1]))
    return (restore_scale, positions)


def compute_modes_from_state(state: tuple[Any, ...], connector: str) -> list[dict[str, Any]]:
    if not CONNECTOR_RE.fullmatch(connector):
        raise ValueError("invalid_connector")

    _serial, monitors, logical_monitors, properties = state
    layout_mode = int(properties.get("layout-mode", 1))

    # Locate the active logical monitor containing `connector` for scale/transform,
    # and snapshot the current layout so temporary switches can restore scale & positions.
    active_scale = 1.0
    active_transform = 0
    found_logical = False
    layout_snapshot: list[dict[str, Any]] = []
    for logical in logical_monitors:
        lx, ly, scale, transform, _primary, members, _lprops = logical
        member_conns = [str(member[0]) for member in members]
        for member_conn in member_conns:
            if CONNECTOR_RE.fullmatch(member_conn):
                layout_snapshot.append(
                    {
                        "connector": member_conn,
                        "x": int(lx),
                        "y": int(ly),
                        "scale": float(scale),
                    }
                )
        if connector in member_conns:
            active_scale = float(scale)
            active_transform = int(transform)
            found_logical = True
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
        entry: dict[str, Any] = {
            "modeId": mode_id_s,
            "width": logical_w,
            "height": logical_h,
            "refreshRate": round(float(refresh), 3),
            "current": is_current,
            "native": is_preferred,
        }
        if is_current:
            entry["scale"] = active_scale
            entry["layout"] = layout_snapshot
        result.append(entry)
    return result


def build_apply_config_from_state(
    state: tuple[Any, ...],
    connector: str,
    target_mode_id: str,
    restore_layout: dict[str, Any] | None = None,
) -> tuple[int, int, list[tuple[int, int, float, int, bool, list[tuple[str, str, dict[str, Any]]]]], dict[str, Any]]:
    if not CONNECTOR_RE.fullmatch(connector):
        raise ValueError("invalid_connector")
    if not MODE_ID_RE.fullmatch(target_mode_id):
        raise ValueError("invalid_mode_id")
    restore_scale, restore_positions = _validate_restore_layout(restore_layout)

    serial, monitors, logical_monitors, properties = state
    layout_mode = int(properties.get("layout-mode", 1))

    # Map connector -> { current, modes: { mode_id: (preferred_scale, supported_scales) }, sizes }
    monitor_map: dict[str, dict[str, Any]] = {}
    for monitor in monitors:
        spec, modes, _mprops = monitor
        conn = str(spec[0])
        current_mode = ""
        mode_info: dict[str, tuple[float, list[float]]] = {}
        mode_size: dict[str, tuple[int, int]] = {}
        for mode in modes:
            mid, mw, mh, _hz, pref_scale, sup_scales, mode_props = mode
            mid_s = str(mid)
            scales = [float(s) for s in sup_scales if math.isfinite(float(s)) and 0.25 <= float(s) <= 8.0]
            mode_info[mid_s] = (float(pref_scale), scales)
            mode_size[mid_s] = (int(mw), int(mh))
            if bool(mode_props.get("is-current", False)):
                current_mode = mid_s
        monitor_map[conn] = {"current": current_mode, "modes": mode_info, "sizes": mode_size}

    if connector not in monitor_map or target_mode_id not in monitor_map[connector]["modes"]:
        raise ValueError("mode_missing")

    logical_configs: list[tuple[int, int, float, int, bool, list[tuple[str, str, dict[str, Any]]]]] = []
    old_rects: list[Rect] = []
    new_sizes: list[tuple[int, int]] = []
    logical_conns: list[list[str]] = []
    target_idx = -1

    for idx, logical in enumerate(logical_monitors):
        x, y, scale, transform, primary, members, _lprops = logical
        member_conns = [str(m[0]) for m in members]
        if not member_conns:
            raise ValueError("display_missing")
        contains_target = connector in member_conns
        next_scale = float(scale)

        mon_entries: list[tuple[str, str, dict[str, Any]]] = []
        old_w = 0
        old_h = 0
        new_w = 0
        new_h = 0

        if contains_target:
            target_idx = idx
            pref_scale, sup_scales = monitor_map[connector]["modes"][target_mode_id]
            next_scale = _select_scale_for_mode(
                next_scale, pref_scale, sup_scales, requested_scale=restore_scale
            )

        for conn in member_conns:
            info = monitor_map.get(conn)
            if not info:
                raise ValueError("display_missing")
            current_id = info["current"]
            chosen_mode = target_mode_id if conn == connector else current_id
            if not current_id or not chosen_mode:
                raise ValueError("mode_missing")
            mon_entries.append((conn, chosen_mode, {}))
            mw_old, mh_old = _logical_size(
                *info["sizes"][current_id], float(scale), int(transform), layout_mode
            )
            mw_new, mh_new = _logical_size(
                *info["sizes"][chosen_mode], next_scale, int(transform), layout_mode
            )
            old_w = max(old_w, mw_old)
            old_h = max(old_h, mh_old)
            new_w = max(new_w, mw_new)
            new_h = max(new_h, mh_new)

        old_rects.append((int(x), int(y), old_w, old_h))
        new_sizes.append((new_w, new_h))
        logical_conns.append(member_conns)
        logical_configs.append(
            (int(x), int(y), next_scale, int(transform), bool(primary), mon_entries)
        )

    if target_idx < 0:
        raise ValueError("display_missing")

    # Prefer exact saved monitor positions on restore if they cover every current
    # logical monitor and still form a valid non-overlapping connected layout.
    restored_rects: list[Rect] | None = None
    if restore_positions:
        candidate: list[Rect] = []
        all_found = True
        for i, conns in enumerate(logical_conns):
            saved_coord = next((restore_positions[c] for c in conns if c in restore_positions), None)
            if saved_coord is None:
                all_found = False
                break
            candidate.append((saved_coord[0], saved_coord[1], new_sizes[i][0], new_sizes[i][1]))
        if all_found and _is_valid_layout(candidate):
            restored_rects = _normalize_origin(candidate)

    if restored_rects is not None:
        final_rects = restored_rects
    elif old_rects[target_idx][2:] != new_sizes[target_idx]:
        final_rects = _adjust_layout_by_adjacency(old_rects, new_sizes, target_idx)
    else:
        final_rects = old_rects

    logical_configs = [
        (final_rects[i][0], final_rects[i][1], cfg[2], cfg[3], cfg[4], cfg[5])
        for i, cfg in enumerate(logical_configs)
    ]

    # Mutter answers "Can't set layout mode" when the property is passed but changing it is
    # unsupported (the default on stock GNOME). Only echo the current mode back when allowed.
    apply_props: dict[str, Any] = {}
    if "layout-mode" in properties and bool(properties.get("supports-changing-layout-mode", False)):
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


def _rects_from_payload(
    monitors: list[Any],
    payload: tuple[Any, ...],
    layout_mode: int = 1,
) -> list[Rect]:
    sizes: dict[tuple[str, str], tuple[int, int]] = {}
    for spec, modes, _props in monitors:
        conn = str(spec[0])
        for mid, mw, mh, *_rest in modes:
            sizes[(conn, str(mid))] = (int(mw), int(mh))
    rects: list[Rect] = []
    for lx, ly, scale, transform, _primary, entries in payload[2]:
        conn, mid, _ = entries[0]
        w, h = _logical_size(*sizes[(conn, mid)], float(scale), int(transform), layout_mode)
        rects.append((int(lx), int(ly), w, h))
    return rects


def run_self_test() -> int:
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
    assert modes[0]["scale"] == 2.0
    assert modes[0]["layout"] == [
        {"connector": "eDP-1", "x": 0, "y": 0, "scale": 2.0},
        {"connector": "HDMI-1", "x": 1280, "y": 0, "scale": 2.0},
    ]
    # 1920x1200 does not support 2.0 scale -> falls back to preferred_scale=1.0 -> 1920x1200 logical
    assert modes[1]["width"] == 1920 and modes[1]["height"] == 1200 and modes[1]["current"] is False

    # Rotated monitor (transform=1) swaps width/height
    hdmi_modes = compute_modes_from_state(sample_state, "HDMI-1")
    assert hdmi_modes[0]["width"] == 1080 and hdmi_modes[0]["height"] == 1920

    # Round-trip scale & layout restoration: 2560x1600@2x -> 1920x1200@1x -> restore 2560x1600@2x
    saved_restore = {
        "scale": modes[0]["scale"],
        "positions": {item["connector"]: [item["x"], item["y"]] for item in modes[0]["layout"]},
    }
    payload = build_apply_config_from_state(sample_state, "eDP-1", "1920x1200@60.000")
    assert payload[0] == 42 and payload[1] == METHOD_TEMPORARY
    assert payload[2][0][2] == 1.0  # eDP-1 scale adapted to preferred_scale=1.0
    assert payload[2][0][5] == [("eDP-1", "1920x1200@60.000", {})]
    assert payload[2][1][5] == [("HDMI-1", "3840x2160@60.000", {})]
    assert payload[2][1][0] == 1920 and payload[2][1][1] == 0
    assert _is_valid_layout(_rects_from_payload(sample_state[1], payload))

    # Build post-switch state (eDP-1 now at 1920x1200@1.0x, HDMI-1 at 1920,0)
    grown_monitors = list(sample_state[1])
    grown_monitors[0] = (
        grown_monitors[0][0],
        [
            (grown_monitors[0][1][0][0], 2560, 1600, 60.0, 2.0, [1.0, 2.0], {"is-current": False}),
            (grown_monitors[0][1][1][0], 1920, 1200, 60.0, 1.0, [1.0, 1.5], {"is-current": True}),
        ],
        grown_monitors[0][2],
    )
    grown = (
        43,
        grown_monitors,
        [
            (0, 0, 1.0, 0, True, [("eDP-1", "AUO", "Panel", "001")], {}),
            (1920, 0, 2.0, 1, False, [("HDMI-1", "DEL", "U2720Q", "002")], {}),
        ],
        {"layout-mode": 1},
    )
    # Without restore_layout, scale stays 1.0; WITH restore_layout, scale returns to 2.0 & HDMI-1 to (1280, 0)!
    restored = build_apply_config_from_state(grown, "eDP-1", "2560x1600@60.000", restore_layout=saved_restore)
    assert restored[2][0][2] == 2.0
    assert restored[2][0][0] == 0 and restored[2][0][1] == 0
    assert restored[2][1][0] == 1280 and restored[2][1][1] == 0
    assert _rects_from_payload(grown_monitors, restored) == [(0, 0, 1280, 800), (1280, 0, 1080, 1920)]
    assert _is_valid_layout(_rects_from_payload(grown_monitors, restored))

    # Staggered dual-monitor (right monitor at (1920, 900)): shrinking primary 1920x1080 -> 1280x720
    # must shift the right monitor in BOTH X and Y so no gap is left, then restore back to (1920, 900).
    staggered_monitors = [
        (
            ("DP-1", "DEL", "Main", "101"),
            [
                ("1920x1080@60.000", 1920, 1080, 60.0, 1.0, [1.0], {"is-current": True, "is-preferred": True}),
                ("1280x720@60.000", 1280, 720, 60.0, 1.0, [1.0], {"is-current": False}),
            ],
            {},
        ),
        (
            ("DP-2", "DEL", "Side", "102"),
            [
                ("1920x1080@60.000", 1920, 1080, 60.0, 1.0, [1.0], {"is-current": True, "is-preferred": True}),
            ],
            {},
        ),
    ]
    staggered_state = (
        50,
        staggered_monitors,
        [
            (0, 0, 1.0, 0, True, [("DP-1", "DEL", "Main", "101")], {}),
            (1920, 900, 1.0, 0, False, [("DP-2", "DEL", "Side", "102")], {}),
        ],
        {"layout-mode": 1},
    )
    staggered_modes = compute_modes_from_state(staggered_state, "DP-1")
    staggered_restore = {
        "scale": staggered_modes[0]["scale"],
        "positions": {item["connector"]: [item["x"], item["y"]] for item in staggered_modes[0]["layout"]},
    }
    shrunk = build_apply_config_from_state(staggered_state, "DP-1", "1280x720@60.000")
    shrunk_rects = _rects_from_payload(staggered_monitors, shrunk)
    assert _is_valid_layout(shrunk_rects), f"staggered shrink produced invalid layout: {shrunk_rects}"
    assert shrunk_rects[0] == (0, 0, 1280, 720)
    assert shrunk_rects[1][0] == 1280 and shrunk_rects[1][1] == 540  # keeps 180px vertical edge overlap

    # Round-trip restore puts DP-2 right back at (1920, 900).
    staggered_shrunk_monitors = [
        (
            staggered_monitors[0][0],
            [
                ("1920x1080@60.000", 1920, 1080, 60.0, 1.0, [1.0], {"is-current": False, "is-preferred": True}),
                ("1280x720@60.000", 1280, 720, 60.0, 1.0, [1.0], {"is-current": True}),
            ],
            {},
        ),
        staggered_monitors[1],
    ]
    staggered_shrunk_state = (
        51,
        staggered_shrunk_monitors,
        [
            (0, 0, 1.0, 0, True, [("DP-1", "DEL", "Main", "101")], {}),
            (1280, 540, 1.0, 0, False, [("DP-2", "DEL", "Side", "102")], {}),
        ],
        {"layout-mode": 1},
    )
    staggered_back = build_apply_config_from_state(
        staggered_shrunk_state, "DP-1", "1920x1080@60.000", restore_layout=staggered_restore
    )
    assert _rects_from_payload(staggered_shrunk_monitors, staggered_back) == [
        (0, 0, 1920, 1080),
        (1920, 900, 1920, 1080),
    ]

    # Left-staggered monitor: DP-2 on the LEFT at (0, 900), DP-1 at (1920, 0) shrinks to 1280x720.
    left_staggered = (
        52,
        staggered_monitors,
        [
            (1920, 0, 1.0, 0, True, [("DP-1", "DEL", "Main", "101")], {}),
            (0, 900, 1.0, 0, False, [("DP-2", "DEL", "Side", "102")], {}),
        ],
        {"layout-mode": 1},
    )
    left_staggered_out = build_apply_config_from_state(left_staggered, "DP-1", "1280x720@60.000")
    assert _is_valid_layout(_rects_from_payload(staggered_monitors, left_staggered_out))

    # Bottom-staggered monitor: DP-2 below at (1700, 1080), DP-1 shrinks to 1280x720.
    bottom_staggered = (
        53,
        staggered_monitors,
        [
            (0, 0, 1.0, 0, True, [("DP-1", "DEL", "Main", "101")], {}),
            (1700, 1080, 1.0, 0, False, [("DP-2", "DEL", "Side", "102")], {}),
        ],
        {"layout-mode": 1},
    )
    bottom_staggered_out = build_apply_config_from_state(bottom_staggered, "DP-1", "1280x720@60.000")
    assert _is_valid_layout(_rects_from_payload(staggered_monitors, bottom_staggered_out))

    # 3-monitor L-shape: DP-1 shrinks from 1920x1080 -> 1280x720 with right & bottom neighbors.
    lshape_monitors = staggered_monitors + [
        (
            ("DP-3", "DEL", "Bottom", "103"),
            [("1920x1080@60.000", 1920, 1080, 60.0, 1.0, [1.0], {"is-current": True})],
            {},
        ),
    ]
    lshape_state = (
        54,
        lshape_monitors,
        [
            (0, 0, 1.0, 0, True, [("DP-1", "DEL", "Main", "101")], {}),
            (1920, 0, 1.0, 0, False, [("DP-2", "DEL", "Side", "102")], {}),
            (0, 1080, 1.0, 0, False, [("DP-3", "DEL", "Bottom", "103")], {}),
        ],
        {"layout-mode": 1},
    )
    lshape_out = build_apply_config_from_state(lshape_state, "DP-1", "1280x720@60.000")
    assert _is_valid_layout(_rects_from_payload(lshape_monitors, lshape_out))

    # A monitor to the left stays at x=0 when the right monitor grows.
    left = (
        44,
        sample_state[1],
        [
            (1080, 0, 2.0, 0, True, [("eDP-1", "AUO", "Panel", "001")], {}),
            (0, 0, 2.0, 1, False, [("HDMI-1", "DEL", "U2720Q", "002")], {}),
        ],
        {"layout-mode": 1},
    )
    left_payload = build_apply_config_from_state(left, "eDP-1", "1920x1200@60.000")
    assert left_payload[2][0][0] == 1080 and left_payload[2][1][0] == 0
    assert _is_valid_layout(_rects_from_payload(sample_state[1], left_payload))

    # Forged mode ID must be refused
    try:
        build_apply_config_from_state(sample_state, "eDP-1", "9999x9999@60.000")
        raise AssertionError("expected ValueError for forged mode")
    except ValueError as err:
        assert str(err) == "mode_missing"

    variant_sig = None
    try:
        _gio, glib = _load_gio()
        variant = _encode_apply_variant(glib, payload)
        assert variant.get_type_string() == APPLY_MONITORS_CONFIG_SIG
        unpacked = variant.unpack()
        assert unpacked[0] == 42 and unpacked[1] == 1 and unpacked[3] == {}
        changeable = (42, sample_state[1], sample_state[2], {"layout-mode": 1, "supports-changing-layout-mode": True})
        changeable_payload = build_apply_config_from_state(changeable, "eDP-1", "1920x1200@60.000")
        assert _encode_apply_variant(glib, changeable_payload).unpack()[3] == {"layout-mode": 1}
        variant_sig = variant.get_type_string()
    except ImportError:
        if sys.platform.startswith("linux"):
            raise

    print(json.dumps({"ok": True, "modesChecked": len(modes), "variantSig": variant_sig}))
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

    if args and args[0] == "--set-mode" and len(args) in (3, 5):
        restore_layout: dict[str, Any] | None = None
        if len(args) == 5:
            if args[3] != "--restore-layout":
                return 2
            try:
                restore_layout = json.loads(args[4])
            except Exception:
                return 2
        try:
            bus, state = _get_current_state(gio, glib)
            payload = build_apply_config_from_state(
                state, args[1], args[2], restore_layout=restore_layout
            )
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
