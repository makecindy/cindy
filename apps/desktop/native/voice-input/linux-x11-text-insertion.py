#!/usr/bin/env python3
"""
Resident Linux X11 verified paste helper for Cindy global voice input.

Protocol: newline-delimited JSON on stdin / stdout.
Startup handshake: prints {"event":"ready"} once native X11 + XTest are verified.

Security & privacy invariants:
- Rejects Wayland / XWayland sessions (requires native X11 DISPLAY with no WAYLAND_DISPLAY).
- Zero AT-SPI2 / python3-gi / D-Bus dependency; never reads input field text or password fields.
- Never receives or logs user dictated text (clipboard snapshot/write/restore is guarded in
  the Electron main process, aligned with Windows).
- Inside XGrabServer, atomically verifies _NET_ACTIVE_WINDOW matches the captured target
  XID/PID and physical modifiers are released before emitting Ctrl+V (or Ctrl+Shift+V for
  known terminal WM_CLASS values) via XTest.
"""

from __future__ import annotations

import ctypes
import json
import os
import signal
import sys
import time
from ctypes import (
    CFUNCTYPE,
    POINTER,
    Structure,
    Union,
    byref,
    c_int,
    c_long,
    c_ubyte,
    c_uint,
    c_ulong,
    c_void_p,
    cast,
)
from typing import Any, Sequence

CLIENT_MESSAGE = 33
SUBSTRUCTURE_NOTIFY_MASK = 1 << 19
SUBSTRUCTURE_REDIRECT_MASK = 1 << 20
CURRENT_TIME = 0
REVERT_TO_PARENT = 2
ANY_PROPERTY_TYPE = 0

XK_SHIFT_L = 0xFFE1
XK_SHIFT_R = 0xFFE2
XK_CONTROL_L = 0xFFE3
XK_CONTROL_R = 0xFFE4
XK_V_UPPER = 0x0056
XK_V_LOWER = 0x0076

SHIFT_MASK = 1 << 0
CONTROL_MASK = 1 << 2
MOD1_MASK = 1 << 3
MOD3_MASK = 1 << 5
MOD4_MASK = 1 << 6
MOD5_MASK = 1 << 7
DISALLOWED_MODIFIER_MASK = (
    SHIFT_MASK | CONTROL_MASK | MOD1_MASK | MOD3_MASK | MOD4_MASK | MOD5_MASK
)

MODIFIER_WAIT_SECONDS = 0.25

TERMINAL_WM_CLASSES: frozenset[str] = frozenset(
    {
        "gnome-terminal",
        "gnome-terminal-server",
        "konsole",
        "xfce4-terminal",
        "tilix",
        "terminator",
        "alacritty",
        "kitty",
        "wezterm",
        "org.wezfurlong.wezterm",
        "wezterm-gui",
        "xterm",
        "uxterm",
        "lxterm",
        "koi8rxterm",
        "urxvt",
        "rxvt",
        "rxvt-unicode",
        "urxvtd",
        "urxvtc",
        "st",
        "st-256color",
        "lxterminal",
        "mate-terminal",
        "qterminal",
        "sakura",
        "guake",
        "tilda",
        "yakuake",
        "terminology",
        "hyper",
        "tabby",
        "ghostty",
        "com.mitchellh.ghostty",
        "foot",
        "rio",
        "warp",
        "warp-terminal",
        "dev.warp.warp",
        "kgx",
        "gnome-console",
        "ptyxis",
        "org.gnome.ptyxis",
        "blackbox",
        "com.raggesilver.blackbox",
        "cool-retro-term",
        "deepin-terminal",
        "contour",
        "zutty",
        "mlterm",
        "eterm",
        "aterm",
        "mrxvt",
        "roxterm",
        "lilyterm",
        "evilvte",
    }
)


class XModifierKeymap(Structure):
    _fields_ = [("max_keypermod", c_int), ("modifiermap", POINTER(c_ubyte))]


class XErrorEvent(Structure):
    _fields_ = [
        ("type", c_int),
        ("display", c_void_p),
        ("resourceid", c_ulong),
        ("serial", c_ulong),
        ("error_code", c_ubyte),
        ("request_code", c_ubyte),
        ("minor_code", c_ubyte),
    ]


class XClientMessageEvent(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("window", c_ulong),
        ("message_type", c_ulong),
        ("format", c_int),
        ("data_l", c_long * 5),
    ]


class XEvent(Union):
    _fields_ = [
        ("type", c_int),
        ("xclient", XClientMessageEvent),
        ("pad", c_long * 24),
    ]


XERROR_HANDLER_TYPE = CFUNCTYPE(c_int, c_void_p, POINTER(XErrorEvent))


def _is_x11_session() -> bool:
    display = os.environ.get("DISPLAY", "").strip()
    if not display:
        return False
    if os.environ.get("XDG_SESSION_TYPE", "").strip().lower() == "wayland":
        return False
    if os.environ.get("WAYLAND_DISPLAY", "").strip():
        return False
    return True


def is_terminal_window(wm_classes: Sequence[str], process_name: str = "") -> bool:
    for token in wm_classes:
        if token.strip().lower() in TERMINAL_WM_CLASSES:
            return True
    if not wm_classes and process_name:
        return process_name.strip().lower() in TERMINAL_WM_CLASSES
    return False


def _read_proc_comm(pid: int) -> str:
    if pid <= 0:
        return ""
    try:
        with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def _read_proc_ppid(pid: int) -> int:
    if pid <= 0:
        return 0
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace") as fh:
            raw = fh.read()
        rparen = raw.rfind(")")
        if rparen < 0:
            return 0
        fields = raw[rparen + 2 :].split()
        return int(fields[1]) if len(fields) > 1 else 0
    except (OSError, ValueError):
        return 0


def _pids_related(a: int, b: int) -> bool:
    if a <= 0 or b <= 0:
        return False
    if a == b:
        return True
    cur = a
    for _ in range(3):
        cur = _read_proc_ppid(cur)
        if cur <= 1:
            break
        if cur == b:
            return True
    cur = b
    for _ in range(3):
        cur = _read_proc_ppid(cur)
        if cur <= 1:
            break
        if cur == a:
            return True
    return False


def _parse_xid(raw: Any) -> int:
    if isinstance(raw, int):
        return raw if raw > 0 else 0
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return 0
        try:
            val = int(text, 0)
            return val if val > 0 else 0
        except ValueError:
            return 0
    return 0


def _parse_pid(raw: Any) -> int:
    if isinstance(raw, int):
        return raw if raw > 0 else 0
    if isinstance(raw, str):
        try:
            val = int(raw.strip(), 10)
            return val if val > 0 else 0
        except ValueError:
            return 0
    return 0


class X11Backend:
    def __init__(self) -> None:
        self._x11 = ctypes.CDLL("libX11.so.6")
        self._xtst = ctypes.CDLL("libXtst.so.6")
        self._configure_ctypes()

        self._error_flag = False
        self._error_handler = XERROR_HANDLER_TYPE(self._on_x_error)
        self._x11.XSetErrorHandler(self._error_handler)

        self.display = self._x11.XOpenDisplay(None)
        if not self.display:
            raise RuntimeError("x11_display_unavailable")

        ev_base = c_int(0)
        err_base = c_int(0)
        major = c_int(0)
        minor = c_int(0)
        if not self._xtst.XTestQueryExtension(
            self.display, byref(ev_base), byref(err_base), byref(major), byref(minor)
        ):
            self.close()
            raise RuntimeError("xtest_extension_unavailable")

        self.root = int(self._x11.XDefaultRootWindow(self.display))
        self.atom_net_active_window = self._intern("_NET_ACTIVE_WINDOW")
        self.atom_net_wm_pid = self._intern("_NET_WM_PID")
        self.atom_wm_state = self._intern("WM_STATE")
        self.atom_wm_class = self._intern("WM_CLASS")
        self.atom_supporting_wm = self._intern("_NET_SUPPORTING_WM_CHECK")

    def _configure_ctypes(self) -> None:
        x11 = self._x11
        xtst = self._xtst

        x11.XOpenDisplay.argtypes = [c_void_p]
        x11.XOpenDisplay.restype = c_void_p
        x11.XCloseDisplay.argtypes = [c_void_p]
        x11.XCloseDisplay.restype = c_int
        x11.XDefaultRootWindow.argtypes = [c_void_p]
        x11.XDefaultRootWindow.restype = c_ulong
        x11.XInternAtom.argtypes = [c_void_p, ctypes.c_char_p, c_int]
        x11.XInternAtom.restype = c_ulong
        x11.XSetErrorHandler.argtypes = [XERROR_HANDLER_TYPE]
        x11.XSetErrorHandler.restype = c_void_p
        x11.XSync.argtypes = [c_void_p, c_int]
        x11.XSync.restype = c_int
        x11.XFlush.argtypes = [c_void_p]
        x11.XFlush.restype = c_int
        x11.XFree.argtypes = [c_void_p]
        x11.XFree.restype = c_int
        x11.XGrabServer.argtypes = [c_void_p]
        x11.XGrabServer.restype = c_int
        x11.XUngrabServer.argtypes = [c_void_p]
        x11.XUngrabServer.restype = c_int

        x11.XGetWindowProperty.argtypes = [
            c_void_p,
            c_ulong,
            c_ulong,
            c_long,
            c_long,
            c_int,
            c_ulong,
            POINTER(c_ulong),
            POINTER(c_int),
            POINTER(c_ulong),
            POINTER(c_ulong),
            POINTER(c_void_p),
        ]
        x11.XGetWindowProperty.restype = c_int

        x11.XGetInputFocus.argtypes = [c_void_p, POINTER(c_ulong), POINTER(c_int)]
        x11.XGetInputFocus.restype = c_int
        x11.XSetInputFocus.argtypes = [c_void_p, c_ulong, c_int, c_ulong]
        x11.XSetInputFocus.restype = c_int
        x11.XQueryTree.argtypes = [
            c_void_p,
            c_ulong,
            POINTER(c_ulong),
            POINTER(c_ulong),
            POINTER(c_void_p),
            POINTER(c_uint),
        ]
        x11.XQueryTree.restype = c_int

        x11.XGetGeometry.argtypes = [
            c_void_p,
            c_ulong,
            POINTER(c_ulong),
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_uint),
            POINTER(c_uint),
            POINTER(c_uint),
            POINTER(c_uint),
        ]
        x11.XGetGeometry.restype = c_int
        x11.XTranslateCoordinates.argtypes = [
            c_void_p,
            c_ulong,
            c_ulong,
            c_int,
            c_int,
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_ulong),
        ]
        x11.XTranslateCoordinates.restype = c_int

        x11.XQueryPointer.argtypes = [
            c_void_p,
            c_ulong,
            POINTER(c_ulong),
            POINTER(c_ulong),
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_uint),
        ]
        x11.XQueryPointer.restype = c_int

        x11.XSendEvent.argtypes = [c_void_p, c_ulong, c_int, c_long, POINTER(XEvent)]
        x11.XSendEvent.restype = c_int
        x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
        x11.XStringToKeysym.restype = c_ulong
        x11.XGetModifierMapping.argtypes = [c_void_p]
        x11.XGetModifierMapping.restype = POINTER(XModifierKeymap)
        x11.XFreeModifiermap.argtypes = [POINTER(XModifierKeymap)]
        x11.XFreeModifiermap.restype = c_int
        x11.XQueryKeymap.argtypes = [c_void_p, POINTER(c_ubyte)]
        x11.XQueryKeymap.restype = c_int
        x11.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
        x11.XKeysymToKeycode.restype = c_ubyte

        xtst.XTestQueryExtension.argtypes = [
            c_void_p,
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_int),
        ]
        xtst.XTestQueryExtension.restype = c_int
        xtst.XTestFakeKeyEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
        xtst.XTestFakeKeyEvent.restype = c_int

    def _on_x_error(self, _display: Any, _error: Any) -> int:
        self._error_flag = True
        return 0

    def _reset_error(self) -> None:
        self._x11.XSync(self.display, 0)
        self._error_flag = False

    def _intern(self, name: str) -> int:
        return int(self._x11.XInternAtom(self.display, name.encode("ascii"), 0))

    def close(self) -> None:
        if self.display:
            try:
                self._x11.XCloseDisplay(self.display)
            finally:
                self.display = None

    def _get_cardinal_or_window_prop(self, window: int, atom: int) -> int:
        if window <= 0 or atom == 0:
            return 0
        actual_type = c_ulong(0)
        actual_format = c_int(0)
        nitems = c_ulong(0)
        bytes_after = c_ulong(0)
        prop_ptr = c_void_p(None)
        status = self._x11.XGetWindowProperty(
            self.display,
            c_ulong(window),
            c_ulong(atom),
            0,
            1,
            0,
            ANY_PROPERTY_TYPE,
            byref(actual_type),
            byref(actual_format),
            byref(nitems),
            byref(bytes_after),
            byref(prop_ptr),
        )
        if status != 0 or not prop_ptr.value:
            return 0
        try:
            if actual_format.value == 32 and nitems.value >= 1:
                arr = cast(prop_ptr, POINTER(c_ulong))
                return int(arr[0])
            return 0
        finally:
            self._x11.XFree(prop_ptr)

    def _get_wm_class_on_window(self, window: int) -> list[str]:
        if window <= 0 or self.atom_wm_class == 0:
            return []
        actual_type = c_ulong(0)
        actual_format = c_int(0)
        nitems = c_ulong(0)
        bytes_after = c_ulong(0)
        prop_ptr = c_void_p(None)
        status = self._x11.XGetWindowProperty(
            self.display,
            c_ulong(window),
            c_ulong(self.atom_wm_class),
            0,
            1024,
            0,
            ANY_PROPERTY_TYPE,
            byref(actual_type),
            byref(actual_format),
            byref(nitems),
            byref(bytes_after),
            byref(prop_ptr),
        )
        if status != 0 or not prop_ptr.value:
            return []
        try:
            if actual_format.value == 8 and nitems.value > 0:
                raw = ctypes.string_at(prop_ptr.value, int(nitems.value))
                return [
                    part.decode("utf-8", errors="replace").strip()
                    for part in raw.split(b"\x00")
                    if part.strip()
                ]
            return []
        finally:
            self._x11.XFree(prop_ptr)

    def _has_property(self, window: int, atom: int) -> bool:
        if window <= 0 or atom == 0:
            return False
        actual_type = c_ulong(0)
        actual_format = c_int(0)
        nitems = c_ulong(0)
        bytes_after = c_ulong(0)
        prop_ptr = c_void_p(None)
        status = self._x11.XGetWindowProperty(
            self.display,
            c_ulong(window),
            c_ulong(atom),
            0,
            1,
            0,
            ANY_PROPERTY_TYPE,
            byref(actual_type),
            byref(actual_format),
            byref(nitems),
            byref(bytes_after),
            byref(prop_ptr),
        )
        if prop_ptr.value:
            self._x11.XFree(prop_ptr)
        return status == 0 and actual_type.value != 0

    def _parent_of(self, window: int) -> tuple[int, int]:
        root_ret = c_ulong(0)
        parent_ret = c_ulong(0)
        children_ptr = c_void_p(None)
        nchildren = c_uint(0)
        ok = self._x11.XQueryTree(
            self.display,
            c_ulong(window),
            byref(root_ret),
            byref(parent_ret),
            byref(children_ptr),
            byref(nchildren),
        )
        if children_ptr.value:
            self._x11.XFree(children_ptr)
        if not ok:
            return (0, 0)
        return (int(parent_ret.value), int(root_ret.value))

    def _walk_to_client_window(self, win: int) -> int:
        if win <= 1:
            return 0
        cur = win
        last_valid = win
        for _ in range(64):
            if self._get_cardinal_or_window_prop(cur, self.atom_net_wm_pid) > 0:
                return cur
            if self._has_property(cur, self.atom_wm_state):
                return cur
            if self._get_wm_class_on_window(cur):
                return cur
            parent, root_win = self._parent_of(cur)
            if parent == 0 or parent == root_win:
                return last_valid
            last_valid = parent
            cur = parent
        return last_valid

    def get_window_pid(self, win: int) -> int:
        if win <= 1:
            return 0
        cur = win
        for _ in range(64):
            pid = self._get_cardinal_or_window_prop(cur, self.atom_net_wm_pid)
            if pid > 0:
                return pid
            parent, root_win = self._parent_of(cur)
            if parent == 0 or parent == root_win:
                break
            cur = parent
        return 0

    def get_window_wm_class(self, win: int) -> list[str]:
        if win <= 1:
            return []
        cur = win
        for _ in range(64):
            wm_class = self._get_wm_class_on_window(cur)
            if wm_class:
                return wm_class
            parent, root_win = self._parent_of(cur)
            if parent == 0 or parent == root_win:
                break
            cur = parent
        return []

    def get_active_window(self) -> tuple[int, int, str, list[str]]:
        self._reset_error()
        win = self._get_cardinal_or_window_prop(self.root, self.atom_net_active_window)
        if win <= 1:
            focus = c_ulong(0)
            revert = c_int(0)
            self._x11.XGetInputFocus(self.display, byref(focus), byref(revert))
            if focus.value > 1:
                win = self._walk_to_client_window(int(focus.value))
            else:
                win = 0
        if win <= 1:
            return (0, 0, "", [])
        pid = self.get_window_pid(win)
        wm_classes = self.get_window_wm_class(win)
        process_name = _read_proc_comm(pid) or (wm_classes[0] if wm_classes else "")
        return (win, pid, process_name, wm_classes)

    def get_window_frame(self, win: int) -> dict[str, int] | None:
        if win <= 1:
            return None
        self._reset_error()
        root_ret = c_ulong(0)
        x = c_int(0)
        y = c_int(0)
        width = c_uint(0)
        height = c_uint(0)
        border = c_uint(0)
        depth = c_uint(0)
        ok = self._x11.XGetGeometry(
            self.display,
            c_ulong(win),
            byref(root_ret),
            byref(x),
            byref(y),
            byref(width),
            byref(height),
            byref(border),
            byref(depth),
        )
        if not ok or self._error_flag or width.value == 0 or height.value == 0:
            return None
        rx = c_int(0)
        ry = c_int(0)
        child = c_ulong(0)
        tok = self._x11.XTranslateCoordinates(
            self.display,
            c_ulong(win),
            c_ulong(self.root),
            0,
            0,
            byref(rx),
            byref(ry),
            byref(child),
        )
        if not tok or self._error_flag:
            return None
        return {
            "x": int(rx.value),
            "y": int(ry.value),
            "width": int(width.value),
            "height": int(height.value),
        }

    def window_exists(self, win: int) -> bool:
        if win <= 1:
            return False
        self._reset_error()
        root_ret = c_ulong(0)
        x = c_int(0)
        y = c_int(0)
        width = c_uint(0)
        height = c_uint(0)
        border = c_uint(0)
        depth = c_uint(0)
        ok = self._x11.XGetGeometry(
            self.display,
            c_ulong(win),
            byref(root_ret),
            byref(x),
            byref(y),
            byref(width),
            byref(height),
            byref(border),
            byref(depth),
        )
        self._x11.XSync(self.display, 0)
        return bool(ok) and not self._error_flag

    def matches_target(
        self,
        current_xid: int,
        current_pid: int,
        target_xid: int,
        target_pid: int,
    ) -> bool:
        if current_xid <= 1:
            return False
        if target_xid > 1:
            xid_matched = current_xid == target_xid
            if not xid_matched:
                cur_client = self._walk_to_client_window(current_xid)
                tgt_client = self._walk_to_client_window(target_xid)
                xid_matched = cur_client > 1 and cur_client == tgt_client
            if not xid_matched:
                return False
            if target_pid > 0 and current_pid > 0 and not _pids_related(current_pid, target_pid):
                return False
            return True
        if target_pid > 0:
            return _pids_related(current_pid, target_pid)
        return False

    def restore_focus(self, target_xid: int, target_pid: int) -> dict[str, Any]:
        if target_xid <= 1:
            return {"ok": False, "reason": "missing_target_xid"}
        if not self.window_exists(target_xid):
            return {"ok": False, "reason": "target_window_closed"}
        if target_pid > 0:
            win_pid = self.get_window_pid(target_xid)
            if win_pid > 0 and not _pids_related(win_pid, target_pid):
                return {"ok": False, "reason": "target_pid_mismatch"}

        self._reset_error()
        has_ewmh_wm = self._get_cardinal_or_window_prop(self.root, self.atom_supporting_wm) > 0
        if has_ewmh_wm:
            ev = XEvent()
            ev.xclient.type = CLIENT_MESSAGE
            ev.xclient.window = c_ulong(target_xid)
            ev.xclient.message_type = c_ulong(self.atom_net_active_window)
            ev.xclient.format = 32
            ev.xclient.data_l[0] = 1
            ev.xclient.data_l[1] = CURRENT_TIME
            ev.xclient.data_l[2] = 0
            ev.xclient.data_l[3] = 0
            ev.xclient.data_l[4] = 0
            self._x11.XSendEvent(
                self.display,
                c_ulong(self.root),
                0,
                SUBSTRUCTURE_REDIRECT_MASK | SUBSTRUCTURE_NOTIFY_MASK,
                byref(ev),
            )
        else:
            self._x11.XSetInputFocus(
                self.display, c_ulong(target_xid), REVERT_TO_PARENT, CURRENT_TIME
            )
        self._x11.XSync(self.display, 0)

        deadline = time.monotonic() + 0.16
        while time.monotonic() < deadline:
            cur_xid, cur_pid, _, _ = self.get_active_window()
            if self.matches_target(cur_xid, cur_pid, target_xid, target_pid):
                return {"ok": True, "currentXid": str(cur_xid), "currentPid": cur_pid}
            time.sleep(0.015)

        cur_xid, cur_pid, _, _ = self.get_active_window()
        return {
            "ok": self.matches_target(cur_xid, cur_pid, target_xid, target_pid),
            "reason": "focus_not_restored",
            "currentXid": str(cur_xid) if cur_xid > 1 else "",
            "currentPid": cur_pid,
        }

    def shortcut_state(self, accelerator: str) -> dict[str, Any]:
        *modifiers, key = accelerator.split("+")
        names = {"Space": "space", "Esc": "Escape", "Backspace": "BackSpace", "Enter": "Return"}
        symbol = names.get(key, key.lower() if len(key) == 1 else key)
        keysym = self._x11.XStringToKeysym(symbol.encode("ascii"))
        code = int(self._x11.XKeysymToKeycode(self.display, keysym)) if keysym else 0
        if not code:
            return {"ok": False, "reason": "shortcut_key_unmapped"}
        keymap = (c_ubyte * 32)()
        self._x11.XQueryKeymap(self.display, keymap)
        held = {keycode for keycode in range(8, 256) if keymap[keycode // 8] & (1 << (keycode % 8))}
        target_down = code in held
        held.discard(code)
        modifier_slots = {"Shift": 0, "Ctrl": 2, "Alt": 3, "Super": 6}
        mapping = self._x11.XGetModifierMapping(self.display)
        if not mapping:
            return {"ok": False, "reason": "modifier_map_unavailable"}
        try:
            width = mapping.contents.max_keypermod
            complete = True
            for name in modifiers:
                offset = modifier_slots[name] * width
                matching = held.intersection(mapping.contents.modifiermap[offset:offset + width])
                if matching:
                    held.difference_update(matching)
                else:
                    complete = False
        finally:
            self._x11.XFreeModifiermap(mapping)
        return {
            "ok": True,
            "pressed": target_down and complete and not held,
            "targetDown": target_down,
            "extraKeyDown": bool(held),
        }

    def get_modifier_mask(self) -> int:
        root_ret = c_ulong(0)
        child_ret = c_ulong(0)
        rx = c_int(0)
        ry = c_int(0)
        wx = c_int(0)
        wy = c_int(0)
        mask = c_uint(0)
        self._x11.XQueryPointer(
            self.display,
            c_ulong(self.root),
            byref(root_ret),
            byref(child_ret),
            byref(rx),
            byref(ry),
            byref(wx),
            byref(wy),
            byref(mask),
        )
        return int(mask.value)

    def wait_for_modifiers_clear(self) -> tuple[bool, int]:
        deadline = time.monotonic() + MODIFIER_WAIT_SECONDS
        while True:
            mask = self.get_modifier_mask()
            if (mask & DISALLOWED_MODIFIER_MASK) == 0:
                return (True, mask)
            if time.monotonic() >= deadline:
                return (False, mask)
            time.sleep(0.015)

    def _fake_key(self, keycode: int, is_press: bool) -> None:
        self._xtst.XTestFakeKeyEvent(self.display, c_uint(keycode), 1 if is_press else 0, c_ulong(0))

    def _resolve_paste_keycodes(self, use_shift: bool) -> tuple[int, int, int]:
        ctrl_kc = int(self._x11.XKeysymToKeycode(self.display, c_ulong(XK_CONTROL_L))) or int(
            self._x11.XKeysymToKeycode(self.display, c_ulong(XK_CONTROL_R))
        )
        shift_kc = (
            int(self._x11.XKeysymToKeycode(self.display, c_ulong(XK_SHIFT_L)))
            or int(self._x11.XKeysymToKeycode(self.display, c_ulong(XK_SHIFT_R)))
            if use_shift
            else 0
        )
        v_kc = int(self._x11.XKeysymToKeycode(self.display, c_ulong(XK_V_LOWER))) or int(
            self._x11.XKeysymToKeycode(self.display, c_ulong(XK_V_UPPER))
        )
        return (ctrl_kc, shift_kc, v_kc)

    def capture_target(self, with_focused_frame: bool) -> dict[str, Any]:
        xid, pid, process_name, wm_classes = self.get_active_window()
        if xid <= 1 and pid <= 0:
            return {"ok": False, "reason": "no_active_window"}
        resp: dict[str, Any] = {
            "ok": True,
            "target": {
                "processName": process_name,
                "pid": pid,
                "xid": str(xid) if xid > 1 else "",
                "wmClass": wm_classes,
            },
        }
        if with_focused_frame and xid > 1:
            frame = self.get_window_frame(xid)
            if frame is not None:
                resp["frame"] = frame
        return resp

    def paste_verified(self, target_xid: int, target_pid: int) -> dict[str, Any]:
        if target_xid <= 1 and target_pid <= 0:
            return {
                "ok": False,
                "outcome": "failed",
                "reason": "missing_target",
                "commandIssued": False,
            }

        mods_clear, _ = self.wait_for_modifiers_clear()
        if not mods_clear:
            cur_xid, cur_pid, cur_proc, _ = self.get_active_window()
            return {
                "ok": False,
                "outcome": "modifiers_held",
                "reason": "physical_modifiers_held",
                "commandIssued": False,
                "currentXid": str(cur_xid) if cur_xid > 1 else "",
                "currentPid": cur_pid,
                "currentProcessName": cur_proc,
            }

        self._x11.XGrabServer(self.display)
        try:
            self._x11.XSync(self.display, 0)
            if target_xid > 1 and not self.window_exists(target_xid):
                return {
                    "ok": False,
                    "outcome": "target_changed",
                    "reason": "target_window_closed",
                    "commandIssued": False,
                    "currentXid": "",
                    "currentPid": 0,
                    "currentProcessName": "",
                }

            cur_xid, cur_pid, cur_proc, cur_wm_classes = self.get_active_window()
            if not self.matches_target(cur_xid, cur_pid, target_xid, target_pid):
                return {
                    "ok": False,
                    "outcome": "target_changed",
                    "reason": "active_window_changed",
                    "commandIssued": False,
                    "currentXid": str(cur_xid) if cur_xid > 1 else "",
                    "currentPid": cur_pid,
                    "currentProcessName": cur_proc,
                }

            if (self.get_modifier_mask() & DISALLOWED_MODIFIER_MASK) != 0:
                return {
                    "ok": False,
                    "outcome": "modifiers_held",
                    "reason": "physical_modifiers_held",
                    "commandIssued": False,
                    "currentXid": str(cur_xid) if cur_xid > 1 else "",
                    "currentPid": cur_pid,
                    "currentProcessName": cur_proc,
                }

            use_shift = is_terminal_window(cur_wm_classes, cur_proc)
            ctrl_kc, shift_kc, v_kc = self._resolve_paste_keycodes(use_shift)
            if ctrl_kc == 0 or v_kc == 0 or (use_shift and shift_kc == 0):
                return {
                    "ok": False,
                    "outcome": "failed",
                    "reason": "paste_keycode_unavailable",
                    "commandIssued": False,
                    "currentXid": str(cur_xid) if cur_xid > 1 else "",
                    "currentPid": cur_pid,
                    "currentProcessName": cur_proc,
                }

            self._reset_error()
            self._fake_key(ctrl_kc, True)
            if use_shift:
                self._fake_key(shift_kc, True)
            self._fake_key(v_kc, True)
            self._fake_key(v_kc, False)
            if use_shift:
                self._fake_key(shift_kc, False)
            self._fake_key(ctrl_kc, False)
            self._x11.XSync(self.display, 0)

            if self._error_flag:
                return {
                    "ok": False,
                    "outcome": "failed",
                    "reason": "xtest_paste_error",
                    "commandIssued": False,
                    "currentXid": str(cur_xid) if cur_xid > 1 else "",
                    "currentPid": cur_pid,
                    "currentProcessName": cur_proc,
                }

            return {
                "ok": True,
                "outcome": "command_issued",
                "reason": "xtest_paste_ok",
                "commandIssued": True,
                "shortcut": "ctrl+shift+v" if use_shift else "ctrl+v",
                "currentXid": str(cur_xid) if cur_xid > 1 else "",
                "currentPid": cur_pid,
                "currentProcessName": cur_proc,
            }
        finally:
            self._x11.XUngrabServer(self.display)
            self._x11.XSync(self.display, 0)


def _write_json(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":"), ensure_ascii=True) + "\n")
    sys.stdout.flush()


def main() -> int:
    if not _is_x11_session():
        _write_json({"event": "error", "reason": "linux_x11_session_required"})
        return 1

    try:
        backend = X11Backend()
    except Exception as exc:
        _write_json({"event": "error", "reason": str(exc) or "x11_init_failed"})
        return 1

    running = True

    def _handle_stop(_signum: int, _frame: Any) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    _write_json({"event": "ready"})

    try:
        for raw_line in sys.stdin:
            if not running:
                break
            line = raw_line.strip()
            if not line:
                continue
            req_id = 0
            try:
                req = json.loads(line)
                if not isinstance(req, dict):
                    continue
                if isinstance(req.get("id"), int):
                    req_id = req["id"]
                cmd = req.get("command")
                if cmd == "capture-target":
                    resp = backend.capture_target(bool(req.get("withFocusedFrame")))
                elif cmd == "shortcut-state":
                    resp = backend.shortcut_state(req["accelerator"])
                elif cmd == "paste-verified":
                    resp = backend.paste_verified(
                        _parse_xid(req.get("xid")),
                        _parse_pid(req.get("pid")),
                    )
                elif cmd == "restore-focus":
                    resp = backend.restore_focus(
                        _parse_xid(req.get("xid")),
                        _parse_pid(req.get("pid")),
                    )
                else:
                    resp = {"ok": False, "outcome": "failed", "reason": "unknown_command", "commandIssued": False}
                resp["id"] = req_id
                _write_json(resp)
            except Exception as exc:
                _write_json(
                    {
                        "id": req_id,
                        "ok": False,
                        "outcome": "failed",
                        "reason": str(exc) or "helper_error",
                        "commandIssued": False,
                    }
                )
    finally:
        backend.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
