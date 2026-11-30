#!/usr/bin/env python3
"""
Resident Linux X11 + AT-SPI2 verified text insertion helper for Cindy global voice input.

Protocol: newline-delimited JSON on stdin / stdout.
Startup handshake: prints {"event":"ready"} once X11 + XTest are verified.

Security & privacy invariants:
- Rejects Wayland / XWayland sessions (requires native X11 DISPLAY with no WAYLAND_DISPLAY).
- Zero system clipboard reads or writes: injects UTF-8 via XTest + temporary spare-keycode
  remapping fenced by _NET_WM_PING (with guaranteed keymap restoration in finally).
- Fail closed before injecting a single keystroke:
  1. Current X11 active window / PID must match the captured target (no focus drift).
  2. AT-SPI2 must affirmatively resolve a live focused accessible element for that PID.
  3. Password fields (ROLE_PASSWORD_TEXT=40, roleName containing 'password', or
     text-input-type/input-type='password') are refused and their text is never read.
  4. Physical modifier keys (Ctrl/Alt/Super/Shift) must not be held down.
- Never writes user dictated text to stdout/stderr logs.
"""

from __future__ import annotations

import ctypes
import json
import os
import select
import signal
import sys
import time
from collections import deque
from ctypes import (
    CFUNCTYPE,
    POINTER,
    Structure,
    Union,
    byref,
    c_char,
    c_int,
    c_long,
    c_ubyte,
    c_uint,
    c_ulong,
    c_void_p,
    cast,
)
from typing import Any

# AT-SPI2 canonical constants (verified against Ubuntu 24.04 gi.repository.Atspi)
ATSPI_STATE_FOCUSED = 12
ATSPI_ROLE_PASSWORD_TEXT = 40

# X11 constants
XA_CARDINAL = 6
XA_WINDOW = 33
CLIENT_MESSAGE = 33
SUBSTRUCTURE_NOTIFY_MASK = 1 << 19
SUBSTRUCTURE_REDIRECT_MASK = 1 << 20
NO_EVENT_MASK = 0
CURRENT_TIME = 0
REVERT_TO_PARENT = 2
ANY_PROPERTY_TYPE = 0
NO_SYMBOL = 0
XK_SHIFT_L = 0xFFE1
XK_RETURN = 0xFF0D
XK_TAB = 0xFF09
XK_KP_SPACE = 0xFF80
XK_KP_EQUAL = 0xFFBD

# Core X11 modifier masks
SHIFT_MASK = 1 << 0
LOCK_MASK = 1 << 1
CONTROL_MASK = 1 << 2
MOD1_MASK = 1 << 3
MOD2_MASK = 1 << 4
MOD3_MASK = 1 << 5
MOD4_MASK = 1 << 6
MOD5_MASK = 1 << 7
DISALLOWED_MODIFIER_MASK = (
    SHIFT_MASK | CONTROL_MASK | MOD1_MASK | MOD3_MASK | MOD4_MASK | MOD5_MASK
)

MAX_INSERT_CHARS = 8192
MODIFIER_WAIT_SECONDS = 0.25
PING_TIMEOUT_SECONDS = 1.5
FALLBACK_REMAP_SETTLE_SECONDS = 0.03
ATSPI_DBUS_TIMEOUT_MS = 350
ATSPI_BFS_MAX_NODES = 400
ATSPI_BFS_BUDGET_SECONDS = 0.35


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
    # Allow direct ancestor/descendant within 3 hops (e.g., Chromium/Electron helpers
    # or wrapper launchers where AT-SPI2 connection PID is parent/child of _NET_WM_PID).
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
        self.atom_wm_protocols = self._intern("WM_PROTOCOLS")
        self.atom_net_wm_ping = self._intern("_NET_WM_PING")
        self.atom_supporting_wm = self._intern("_NET_SUPPORTING_WM_CHECK")
        self._ping_seq = 0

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
        x11.XConnectionNumber.argtypes = [c_void_p]
        x11.XConnectionNumber.restype = c_int
        x11.XPending.argtypes = [c_void_p]
        x11.XPending.restype = c_int
        x11.XNextEvent.argtypes = [c_void_p, POINTER(XEvent)]
        x11.XNextEvent.restype = c_int
        x11.XSelectInput.argtypes = [c_void_p, c_ulong, c_long]
        x11.XSelectInput.restype = c_int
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

        x11.XGetWMProtocols.argtypes = [c_void_p, c_ulong, POINTER(c_void_p), POINTER(c_int)]
        x11.XGetWMProtocols.restype = c_int

        x11.XDisplayKeycodes.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int)]
        x11.XDisplayKeycodes.restype = c_int
        x11.XGetKeyboardMapping.argtypes = [c_void_p, c_ubyte, c_int, POINTER(c_int)]
        x11.XGetKeyboardMapping.restype = POINTER(c_ulong)
        x11.XChangeKeyboardMapping.argtypes = [c_void_p, c_int, c_int, POINTER(c_ulong), c_int]
        x11.XChangeKeyboardMapping.restype = c_int
        x11.XQueryKeymap.argtypes = [c_void_p, c_char * 32]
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
            root_ret = c_ulong(0)
            parent_ret = c_ulong(0)
            children_ptr = c_void_p(None)
            nchildren = c_uint(0)
            ok = self._x11.XQueryTree(
                self.display,
                c_ulong(cur),
                byref(root_ret),
                byref(parent_ret),
                byref(children_ptr),
                byref(nchildren),
            )
            if children_ptr.value:
                self._x11.XFree(children_ptr)
            if not ok or parent_ret.value == 0 or parent_ret.value == root_ret.value:
                return last_valid
            last_valid = int(parent_ret.value)
            cur = last_valid
        return last_valid

    def get_window_pid(self, win: int) -> int:
        if win <= 1:
            return 0
        cur = win
        for _ in range(64):
            pid = self._get_cardinal_or_window_prop(cur, self.atom_net_wm_pid)
            if pid > 0:
                return pid
            root_ret = c_ulong(0)
            parent_ret = c_ulong(0)
            children_ptr = c_void_p(None)
            nchildren = c_uint(0)
            ok = self._x11.XQueryTree(
                self.display,
                c_ulong(cur),
                byref(root_ret),
                byref(parent_ret),
                byref(children_ptr),
                byref(nchildren),
            )
            if children_ptr.value:
                self._x11.XFree(children_ptr)
            if not ok or parent_ret.value == 0 or parent_ret.value == root_ret.value:
                break
            cur = int(parent_ret.value)
        return 0

    def get_active_window(self) -> tuple[int, int, str]:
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
            return (0, 0, "")
        pid = self.get_window_pid(win)
        return (win, pid, _read_proc_comm(pid))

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
            if current_xid == target_xid:
                return True
            cur_client = self._walk_to_client_window(current_xid)
            tgt_client = self._walk_to_client_window(target_xid)
            if cur_client > 1 and cur_client == tgt_client:
                return True
            return False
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
            cur_xid, cur_pid, _ = self.get_active_window()
            if self.matches_target(cur_xid, cur_pid, target_xid, target_pid):
                return {"ok": True, "currentXid": str(cur_xid), "currentPid": cur_pid}
            time.sleep(0.015)

        cur_xid, cur_pid, _ = self.get_active_window()
        return {
            "ok": self.matches_target(cur_xid, cur_pid, target_xid, target_pid),
            "reason": "focus_not_restored",
            "currentXid": str(cur_xid) if cur_xid > 1 else "",
            "currentPid": cur_pid,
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

    def _find_ping_target(self, start_win: int) -> int:
        cur = start_win
        for _ in range(64):
            if cur <= 1:
                break
            protocols_ptr = c_void_p(None)
            count = c_int(0)
            if self._x11.XGetWMProtocols(
                self.display, c_ulong(cur), byref(protocols_ptr), byref(count)
            ):
                try:
                    arr = cast(protocols_ptr, POINTER(c_ulong))
                    for i in range(count.value):
                        if int(arr[i]) == self.atom_net_wm_ping:
                            return cur
                finally:
                    if protocols_ptr.value:
                        self._x11.XFree(protocols_ptr)
            root_ret = c_ulong(0)
            parent_ret = c_ulong(0)
            children_ptr = c_void_p(None)
            nchildren = c_uint(0)
            ok = self._x11.XQueryTree(
                self.display,
                c_ulong(cur),
                byref(root_ret),
                byref(parent_ret),
                byref(children_ptr),
                byref(nchildren),
            )
            if children_ptr.value:
                self._x11.XFree(children_ptr)
            if not ok or parent_ret.value == 0 or cur == self.root:
                break
            cur = int(parent_ret.value)
        return 0

    def _send_ping_and_wait(self, ping_target: int) -> bool:
        self._ping_seq += 1
        seq = self._ping_seq
        ev = XEvent()
        ev.xclient.type = CLIENT_MESSAGE
        ev.xclient.window = c_ulong(ping_target)
        ev.xclient.message_type = c_ulong(self.atom_wm_protocols)
        ev.xclient.format = 32
        ev.xclient.data_l[0] = self.atom_net_wm_ping
        ev.xclient.data_l[1] = seq
        ev.xclient.data_l[2] = ping_target
        if not self._x11.XSendEvent(
            self.display, c_ulong(ping_target), 0, NO_EVENT_MASK, byref(ev)
        ):
            return False
        self._x11.XFlush(self.display)
        fd = self._x11.XConnectionNumber(self.display)
        deadline = time.monotonic() + PING_TIMEOUT_SECONDS
        reply = XEvent()
        while not self._error_flag and time.monotonic() < deadline:
            while self._x11.XPending(self.display) > 0:
                self._x11.XNextEvent(self.display, byref(reply))
                if (
                    reply.type == CLIENT_MESSAGE
                    and int(reply.xclient.window) == self.root
                    and int(reply.xclient.message_type) == self.atom_wm_protocols
                    and int(reply.xclient.format) == 32
                    and int(reply.xclient.data_l[0]) == self.atom_net_wm_ping
                    and int(reply.xclient.data_l[1]) == seq
                    and int(reply.xclient.data_l[2]) == ping_target
                ):
                    return True
            remaining = max(0.0, deadline - time.monotonic())
            if remaining <= 0:
                break
            select.select([fd], [], [], min(0.02, remaining))
        return False

    def inject_utf8_text(
        self,
        text: str,
        target_xid: int,
        target_pid: int,
        modifier_mask: int,
    ) -> tuple[bool, str, str]:
        if len(text) > MAX_INSERT_CHARS:
            return (False, "failed", "text_too_long")

        self._reset_error()
        min_kc = c_int(0)
        max_kc = c_int(0)
        self._x11.XDisplayKeycodes(self.display, byref(min_kc), byref(max_kc))
        min_k = int(min_kc.value)
        max_k = int(max_kc.value)
        if min_k <= 0 or max_k < min_k:
            return (False, "failed", "invalid_keycode_range")

        per_c = c_int(0)
        keymap_ptr = self._x11.XGetKeyboardMapping(
            self.display, c_ubyte(min_k), max_k - min_k + 1, byref(per_c)
        )
        per = int(per_c.value)
        if not keymap_ptr or per <= 0:
            if keymap_ptr:
                self._x11.XFree(keymap_ptr)
            return (False, "failed", "keyboard_mapping_unavailable")

        caps_lock_on = (modifier_mask & LOCK_MASK) != 0
        shift_kc = int(self._x11.XKeysymToKeycode(self.display, c_ulong(XK_SHIFT_L)))

        # Build fast lookup tables from the live X11 keyboard mapping:
        #   symbol -> (keycode, needs_shift)
        unshifted_map: dict[int, int] = {}
        shifted_map: dict[int, int] = {}
        spare_kc = 0
        held = (c_char * 32)()
        self._x11.XQueryKeymap(self.display, held)
        held_bytes = bytes(held)

        try:
            for k in range(min_k, max_k + 1):
                base = (k - min_k) * per
                col0 = int(keymap_ptr[base])
                col1 = int(keymap_ptr[base + 1]) if per > 1 else NO_SYMBOL
                if col0 != NO_SYMBOL and not (XK_KP_SPACE <= col0 <= XK_KP_EQUAL):
                    unshifted_map.setdefault(col0, k)
                if col1 != NO_SYMBOL and not (XK_KP_SPACE <= col1 <= XK_KP_EQUAL):
                    shifted_map.setdefault(col1, k)
                elif 0x61 <= col0 <= 0x7A:
                    # Standard X11 implicit capitalization when column 1 is NoSymbol.
                    shifted_map.setdefault(col0 - 0x20, k)

            for k in range(max_k, min_k - 1, -1):
                if held_bytes[k // 8] & (1 << (k % 8)):
                    continue
                base = (k - min_k) * per
                if all(int(keymap_ptr[base + j]) == NO_SYMBOL for j in range(per)):
                    spare_kc = k
                    break

            # Build per-codepoint keystroke plan (no partial injection on planning error).
            plan: list[tuple[int, int, bool]] = []  # (keysym, keycode_or_0, needs_shift)
            needs_remap = False
            for ch in text:
                cp = ord(ch)
                if ch in ("\n", "\r"):
                    sym = XK_RETURN
                elif ch == "\t":
                    sym = XK_TAB
                elif cp < 256:
                    sym = cp
                else:
                    sym = 0x01000000 | cp

                kc = 0
                needs_shift = False
                is_ascii_alpha = (0x41 <= cp <= 0x5A) or (0x61 <= cp <= 0x7A)
                if sym in unshifted_map:
                    kc = unshifted_map[sym]
                    needs_shift = caps_lock_on and is_ascii_alpha
                elif sym in shifted_map and shift_kc != 0:
                    kc = shifted_map[sym]
                    needs_shift = not (caps_lock_on and is_ascii_alpha)
                else:
                    needs_remap = True
                plan.append((sym, kc, needs_shift))

            if needs_remap and spare_kc == 0:
                return (False, "failed", "no_spare_keycode")

            ping_target = 0
            root_masked = False
            if needs_remap:
                ping_target = self._find_ping_target(target_xid)
                if ping_target > 1:
                    self._x11.XSelectInput(
                        self.display, c_ulong(self.root), SUBSTRUCTURE_NOTIFY_MASK
                    )
                    root_masked = True
                    if not self._send_ping_and_wait(ping_target):
                        # Target advertised _NET_WM_PING but did not answer; fall back
                        # only if ping_target became invalid? No: refuse unresponsive target.
                        self._x11.XSelectInput(self.display, c_ulong(self.root), NO_EVENT_MASK)
                        return (False, "failed", "target_unresponsive")

            original_spare = (c_ulong * per)()
            if spare_kc:
                base = (spare_kc - min_k) * per
                for j in range(per):
                    original_spare[j] = keymap_ptr[base + j]

            remapped = False
            shift_down = False
            remap_buf = (c_ulong * per)()
            try:
                for idx, (sym, kc, needs_shift) in enumerate(plan):
                    if self._error_flag:
                        return (False, "failed", "x11_error")
                    if kc != 0:
                        if idx % 16 == 0:
                            cur_xid, cur_pid, _ = self.get_active_window()
                            if not self.matches_target(cur_xid, cur_pid, target_xid, target_pid):
                                return (False, "target_changed", "focus_changed_during_input")
                        if needs_shift:
                            self._xtst.XTestFakeKeyEvent(self.display, shift_kc, 1, CURRENT_TIME)
                            shift_down = True
                        self._xtst.XTestFakeKeyEvent(self.display, kc, 1, CURRENT_TIME)
                        self._xtst.XTestFakeKeyEvent(self.display, kc, 0, CURRENT_TIME)
                        if shift_down:
                            self._xtst.XTestFakeKeyEvent(self.display, shift_kc, 0, CURRENT_TIME)
                            shift_down = False
                        self._x11.XSync(self.display, 0)
                    else:
                        # Atomically check focus + remap spare keycode + post key event
                        # while holding the X server grab, then release before waiting
                        # for the client's ordered _NET_WM_PING reply (same pattern as x11-text.h).
                        self._x11.XGrabServer(self.display)
                        focus_ok = False
                        try:
                            cur_xid, cur_pid, _ = self.get_active_window()
                            focus_ok = self.matches_target(
                                cur_xid, cur_pid, target_xid, target_pid
                            )
                            if focus_ok and not self._error_flag:
                                for j in range(per):
                                    remap_buf[j] = sym
                                self._x11.XChangeKeyboardMapping(
                                    self.display, spare_kc, per, remap_buf, 1
                                )
                                remapped = True
                                self._xtst.XTestFakeKeyEvent(
                                    self.display, spare_kc, 1, CURRENT_TIME
                                )
                                self._xtst.XTestFakeKeyEvent(
                                    self.display, spare_kc, 0, CURRENT_TIME
                                )
                        finally:
                            self._x11.XUngrabServer(self.display)
                            self._x11.XFlush(self.display)

                        if not focus_ok:
                            return (False, "target_changed", "focus_changed_during_input")
                        if ping_target > 1:
                            if not self._send_ping_and_wait(ping_target):
                                return (False, "failed", "ping_fence_timeout")
                        else:
                            self._x11.XSync(self.display, 0)
                            time.sleep(FALLBACK_REMAP_SETTLE_SECONDS)

                self._x11.XSync(self.display, 0)
                if self._error_flag:
                    return (False, "failed", "x11_error")
                return (True, "inserted", "")
            finally:
                if shift_down and shift_kc != 0:
                    self._xtst.XTestFakeKeyEvent(self.display, shift_kc, 0, CURRENT_TIME)
                if remapped and spare_kc:
                    self._x11.XChangeKeyboardMapping(
                        self.display, spare_kc, per, original_spare, 1
                    )
                if root_masked:
                    self._x11.XSelectInput(self.display, c_ulong(self.root), NO_EVENT_MASK)
                self._x11.XSync(self.display, 0)
        finally:
            self._x11.XFree(keymap_ptr)


class AtspiVerifier:
    """
    Fail-closed AT-SPI2 focused element & password-field verifier over Gio D-Bus.
    Never imports gir1.2-atspi; communicates directly with org.a11y.Bus / org.a11y.atspi.*.
    """

    def __init__(self) -> None:
        self._gio = None
        self._glib = None
        self._a11y_bus = None
        try:
            import gi  # type: ignore

            gi.require_version("Gio", "2.0")
            gi.require_version("GLib", "2.0")
            from gi.repository import Gio, GLib  # type: ignore

            self._gio = Gio
            self._glib = GLib
        except Exception:
            self._gio = None
            self._glib = None

    def _connect_a11y_bus(self) -> Any:
        if self._gio is None or self._glib is None:
            return None
        if self._a11y_bus is not None:
            try:
                if not self._a11y_bus.is_closed():
                    return self._a11y_bus
            except Exception:
                pass
            self._a11y_bus = None

        addr = os.environ.get("AT_SPI_BUS_ADDRESS", "").strip()
        if not addr:
            try:
                session_bus = self._gio.bus_get_sync(self._gio.BusType.SESSION, None)
                reply = session_bus.call_sync(
                    "org.a11y.Bus",
                    "/org/a11y/bus",
                    "org.a11y.Bus",
                    "GetAddress",
                    None,
                    self._glib.VariantType.new("(s)"),
                    self._gio.DBusCallFlags.NONE,
                    ATSPI_DBUS_TIMEOUT_MS,
                    None,
                )
                addr = str(reply.unpack()[0]).strip()
            except Exception:
                return None

        if not addr:
            return None

        try:
            flags = (
                self._gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
                | self._gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION
            )
            self._a11y_bus = self._gio.DBusConnection.new_for_address_sync(
                addr, flags, None, None
            )
            return self._a11y_bus
        except Exception:
            self._a11y_bus = None
            return None

    def _call(
        self,
        bus: Any,
        dest: str,
        path: str,
        iface: str,
        method: str,
        params: Any = None,
        timeout_ms: int = ATSPI_DBUS_TIMEOUT_MS,
    ) -> Any:
        return bus.call_sync(
            dest,
            path,
            iface,
            method,
            params,
            None,
            self._gio.DBusCallFlags.NONE,
            timeout_ms,
            None,
        )

    @staticmethod
    def _has_state(states: Any, state_id: int) -> bool:
        idx = state_id // 32
        bit = 1 << (state_id % 32)
        if not states or idx >= len(states):
            return False
        return (int(states[idx]) & bit) != 0

    def _inspect_live_node(self, bus: Any, bus_name: str, obj_path: str) -> dict[str, Any] | None:
        try:
            st_reply = self._call(
                bus, bus_name, obj_path, "org.a11y.atspi.Accessible", "GetState", None, 200
            )
            states = st_reply.unpack()[0]
            if not self._has_state(states, ATSPI_STATE_FOCUSED):
                return None
            role_reply = self._call(
                bus, bus_name, obj_path, "org.a11y.atspi.Accessible", "GetRole", None, 200
            )
            role = int(role_reply.unpack()[0])
            role_name = ""
            try:
                rn_reply = self._call(
                    bus,
                    bus_name,
                    obj_path,
                    "org.a11y.atspi.Accessible",
                    "GetRoleName",
                    None,
                    200,
                )
                role_name = str(rn_reply.unpack()[0])
            except Exception:
                role_name = ""
            attrs: dict[str, str] = {}
            try:
                attr_reply = self._call(
                    bus,
                    bus_name,
                    obj_path,
                    "org.a11y.atspi.Accessible",
                    "GetAttributes",
                    None,
                    150,
                )
                raw_attrs = attr_reply.unpack()[0]
                if isinstance(raw_attrs, dict):
                    attrs = {str(k).lower(): str(v).lower() for k, v in raw_attrs.items()}
            except Exception:
                attrs = {}

            is_password = (
                role == ATSPI_ROLE_PASSWORD_TEXT
                or "password" in role_name.lower()
                or attrs.get("text-input-type") == "password"
                or attrs.get("input-type") == "password"
            )
            return {
                "verified": True,
                "isPassword": is_password,
                "role": role,
                "roleName": role_name,
            }
        except Exception:
            return None

    def _find_in_app_via_cache(self, bus: Any, bus_name: str) -> dict[str, Any] | None:
        try:
            reply = self._call(
                bus,
                bus_name,
                "/org/a11y/atspi/cache",
                "org.a11y.atspi.Cache",
                "GetItems",
                None,
                ATSPI_DBUS_TIMEOUT_MS,
            )
            items = reply.unpack()[0]
        except Exception:
            return None

        candidates: list[tuple[str, str]] = []
        for item in items:
            if not isinstance(item, (tuple, list)) or len(item) < 9:
                continue
            ref = item[0]
            states = item[-1]
            if not isinstance(ref, (tuple, list)) or len(ref) < 2:
                continue
            if self._has_state(states, ATSPI_STATE_FOCUSED):
                candidates.append((str(ref[0]) or bus_name, str(ref[1])))

        if not candidates:
            return None

        best: dict[str, Any] | None = None
        for node_bus, node_path in candidates:
            live = self._inspect_live_node(bus, node_bus, node_path)
            if not live:
                continue
            if live["isPassword"]:
                return live
            best = live
        return best

    def _find_in_app_via_bfs(self, bus: Any, bus_name: str, app_path: str) -> dict[str, Any] | None:
        deadline = time.monotonic() + ATSPI_BFS_BUDGET_SECONDS
        visited: set[tuple[str, str]] = set()
        queue: deque[tuple[str, str]] = deque([(bus_name, app_path)])
        best: dict[str, Any] | None = None

        while queue and len(visited) < ATSPI_BFS_MAX_NODES and time.monotonic() < deadline:
            cur_bus, cur_path = queue.popleft()
            key = (cur_bus, cur_path)
            if key in visited:
                continue
            visited.add(key)

            live = self._inspect_live_node(bus, cur_bus, cur_path)
            if live:
                if live["isPassword"]:
                    return live
                best = live

            try:
                ch_reply = self._call(
                    bus,
                    cur_bus,
                    cur_path,
                    "org.a11y.atspi.Accessible",
                    "GetChildren",
                    None,
                    150,
                )
                children = ch_reply.unpack()[0]
                for child_bus, child_path in children:
                    nb = str(child_bus) or cur_bus
                    np = str(child_path)
                    if (nb, np) not in visited:
                        queue.append((nb, np))
            except Exception:
                continue

        return best

    def verify_focused_element(self, target_pid: int) -> dict[str, Any]:
        if target_pid <= 0:
            return {"verified": False, "isPassword": False, "reason": "missing_target_pid"}
        bus = self._connect_a11y_bus()
        if bus is None:
            return {"verified": False, "isPassword": False, "reason": "atspi_bus_unavailable"}

        try:
            root_children = self._call(
                bus,
                "org.a11y.atspi.Registry",
                "/org/a11y/atspi/accessible/root",
                "org.a11y.atspi.Accessible",
                "GetChildren",
                None,
                ATSPI_DBUS_TIMEOUT_MS,
            ).unpack()[0]
        except Exception:
            self._a11y_bus = None
            return {"verified": False, "isPassword": False, "reason": "atspi_registry_unavailable"}

        matching_apps: list[tuple[str, str]] = []
        pid_cache: dict[str, int] = {}
        for app_bus, app_path in root_children:
            bus_name = str(app_bus)
            obj_path = str(app_path)
            if not bus_name:
                continue
            app_pid = pid_cache.get(bus_name)
            if app_pid is None:
                try:
                    pid_reply = self._call(
                        bus,
                        "org.freedesktop.DBus",
                        "/org/freedesktop/DBus",
                        "org.freedesktop.DBus",
                        "GetConnectionUnixProcessID",
                        self._glib.Variant("(s)", (bus_name,)),
                        150,
                    )
                    app_pid = int(pid_reply.unpack()[0])
                except Exception:
                    app_pid = 0
                pid_cache[bus_name] = app_pid
            if _pids_related(app_pid, target_pid):
                matching_apps.append((bus_name, obj_path))

        if not matching_apps:
            return {"verified": False, "isPassword": False, "reason": "atspi_app_not_registered"}

        best: dict[str, Any] | None = None
        for bus_name, app_path in matching_apps:
            found = self._find_in_app_via_cache(bus, bus_name)
            if not found:
                found = self._find_in_app_via_bfs(bus, bus_name, app_path)
            if found:
                if found["isPassword"]:
                    return found
                best = found

        if best:
            return best
        return {"verified": False, "isPassword": False, "reason": "atspi_no_focused_element"}


def _parse_int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        raw = value.strip()
        if not raw:
            return 0
        try:
            return int(raw, 0)
        except ValueError:
            return 0
    return 0


def _emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle_command(
    x11: X11Backend, atspi: AtspiVerifier, req: dict[str, Any]
) -> dict[str, Any]:
    req_id = req.get("id")
    cmd = req.get("command")

    if cmd == "capture-target":
        xid, pid, proc = x11.get_active_window()
        if xid <= 1:
            return {"id": req_id, "ok": False, "reason": "no_active_window"}
        frame = x11.get_window_frame(xid) if req.get("withFocusedFrame") else None
        a11y = atspi.verify_focused_element(pid) if pid > 0 else {
            "verified": False,
            "isPassword": False,
            "reason": "missing_target_pid",
        }
        resp: dict[str, Any] = {
            "id": req_id,
            "ok": True,
            "target": {
                "xid": str(xid),
                "pid": pid,
                "processName": proc,
            },
            "a11y": a11y,
        }
        if frame is not None:
            resp["frame"] = frame
        if a11y.get("isPassword"):
            resp["context"] = {
                "isPassword": True,
                "focusedRole": a11y.get("roleName", "password text"),
            }
        return resp

    if cmd == "restore-focus":
        target_xid = _parse_int(req.get("xid"))
        target_pid = _parse_int(req.get("pid"))
        res = x11.restore_focus(target_xid, target_pid)
        res["id"] = req_id
        return res

    if cmd == "insert-verified":
        text = req.get("text")
        if not isinstance(text, str) or len(text) == 0:
            return {"id": req_id, "ok": False, "outcome": "failed", "reason": "empty_text"}

        target_xid = _parse_int(req.get("xid"))
        target_pid = _parse_int(req.get("pid"))
        if target_xid <= 1 and target_pid <= 0:
            return {
                "id": req_id,
                "ok": False,
                "outcome": "target_changed",
                "reason": "missing_target",
            }

        cur_xid, cur_pid, cur_proc = x11.get_active_window()
        if not x11.matches_target(cur_xid, cur_pid, target_xid, target_pid):
            return {
                "id": req_id,
                "ok": False,
                "outcome": "target_changed",
                "reason": "active_window_changed",
                "currentXid": str(cur_xid) if cur_xid > 1 else "",
                "currentPid": cur_pid,
                "currentProcessName": cur_proc,
            }

        # Fail closed on AT-SPI2 focus + password verification BEFORE injecting a single key.
        effective_pid = cur_pid if cur_pid > 0 else target_pid
        a11y = atspi.verify_focused_element(effective_pid)
        if not a11y.get("verified"):
            return {
                "id": req_id,
                "ok": False,
                "outcome": "unverified_focus",
                "reason": str(a11y.get("reason") or "atspi_unverified"),
                "currentXid": str(cur_xid),
                "currentPid": cur_pid,
                "currentProcessName": cur_proc,
            }
        if a11y.get("isPassword"):
            return {
                "id": req_id,
                "ok": False,
                "outcome": "password_field",
                "reason": "password_field_focused",
                "currentXid": str(cur_xid),
                "currentPid": cur_pid,
                "currentProcessName": cur_proc,
            }

        mods_ok, mod_mask = x11.wait_for_modifiers_clear()
        if not mods_ok:
            return {
                "id": req_id,
                "ok": False,
                "outcome": "modifiers_held",
                "reason": "physical_modifiers_held",
                "currentXid": str(cur_xid),
                "currentPid": cur_pid,
                "currentProcessName": cur_proc,
            }

        ok, outcome, reason = x11.inject_utf8_text(text, target_xid or cur_xid, effective_pid, mod_mask)
        return {
            "id": req_id,
            "ok": ok,
            "outcome": outcome,
            "reason": reason,
            "currentXid": str(cur_xid),
            "currentPid": cur_pid,
            "currentProcessName": cur_proc,
        }

    return {"id": req_id, "ok": False, "outcome": "failed", "reason": "unknown_command"}


def main() -> int:
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    if not _is_x11_session():
        _emit({"event": "error", "reason": "x11_session_required"})
        return 2

    try:
        x11 = X11Backend()
    except Exception as exc:
        _emit({"event": "error", "reason": str(exc)})
        return 1

    atspi = AtspiVerifier()
    _emit({"event": "ready"})

    try:
        for line in sys.stdin:
            raw = line.strip()
            if not raw:
                continue
            try:
                req = json.loads(raw)
            except Exception:
                continue
            if not isinstance(req, dict):
                continue
            try:
                resp = handle_command(x11, atspi, req)
            except Exception:
                resp = {
                    "id": req.get("id"),
                    "ok": False,
                    "outcome": "failed",
                    "reason": "internal_error",
                }
            _emit(resp)
    finally:
        x11.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
