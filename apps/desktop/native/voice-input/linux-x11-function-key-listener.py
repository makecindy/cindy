#!/usr/bin/env python3
"""
Linux X11 XInput2 single-key listener for Cindy bare F-key voice shortcuts (F1-F24).

Monitors ONLY the single user-selected bare function key via XInput2 raw key
press/release events so Cindy can distinguish tap-to-toggle from hold-to-talk
without ever logging or emitting any other keycodes. Keycodes that are held down
are kept in memory until release, only to tell a bare key from a chord.

Modes:
  --key F1..F24    Watch the configured bare function key until stdin EOF,
                   heartbeat timeout, or signal.
  --check          Verify native local X11 + XInput2 >= 2.1 availability.
                   Prints {"type":"ready"} and exits 0 on success.
  --self-test      Run in-process state-machine and validation self-tests
                   (no X11 server required).

Protocol (matches WindowsFunctionKeyShortcutListener):
  stdout -> newline-delimited JSON with fixed schema ONLY (never keycodes/text):
    {"type":"ready"}
    {"type":"pressed","pressed":true}
    {"type":"pressed","pressed":false}
    {"type":"canceled"}
    {"type":"error","message":"..."}
  stdin <- newline-delimited commands:
    ping           Heartbeat (watchdog exits after 4.0s of silence or stdin EOF)
    stop           Clean exit

Crash safety:
  This helper installs NO X11 grabs (Electron's globalShortcut reserves the
  bare F-key). Closing the X11 socket (including on kill -9) immediately drops
  the XInput2 event mask in the X server.
"""

from __future__ import annotations

import ctypes
import json
import os
import re
import select
import signal
import stat
import sys
import time
from ctypes import (
    CFUNCTYPE,
    POINTER,
    Structure,
    byref,
    c_char,
    c_char_p,
    c_double,
    c_int,
    c_long,
    c_ubyte,
    c_uint,
    c_ulong,
    c_void_p,
    cast,
)
from enum import IntEnum
from typing import Callable, Optional, Sequence, Set, Tuple

GENERIC_EVENT = 35
MAPPING_NOTIFY = 34
XI_ALL_MASTER_DEVICES = 1
XI_RAW_KEY_PRESS = 13
XI_RAW_KEY_RELEASE = 14
XI_KEY_REPEAT = 1 << 16

XKB_USE_CORE_KBD = 0x100
XKB_NEW_KEYBOARD_NOTIFY = 0
XKB_MAP_NOTIFY = 1
XKB_ALL_NEW_KEYBOARD_DETAILS = 0x7
XKB_KEY_TYPES_AND_SYMS = 0x3

SHIFT_MASK = 1 << 0
CONTROL_MASK = 1 << 2
MOD1_MASK = 1 << 3
MOD4_MASK = 1 << 6
RELEVANT_MODIFIER_MASK = SHIFT_MASK | CONTROL_MASK | MOD1_MASK | MOD4_MASK

XK_F1 = 0xFFBE
F_KEY_PATTERN = re.compile(r"^F([1-9]|1[0-9]|2[0-4])$")
LOCAL_DISPLAY_PATTERN = re.compile(r"^:([0-9]{1,5})(?:\.[0-9]{1,2})?$")

WATCHDOG_SECONDS = 4.0


class TargetPress(IntEnum):
    IDLE = 0
    REJECTED = 1
    ACTIVE = 2
    CANCELED = 3


class PressStateMachine:
    """Single-key hold/tap/cancel state machine matching Windows press.rs."""

    def __init__(self, target_already_down: bool = False) -> None:
        self.state: TargetPress = (
            TargetPress.REJECTED if target_already_down else TargetPress.IDLE
        )

    def on_target_keydown(
        self, exact_chord: bool, is_repeat: bool = False
    ) -> Optional[bool]:
        if is_repeat:
            return None
        if self.state == TargetPress.IDLE:
            if exact_chord:
                self.state = TargetPress.ACTIVE
                return True
            self.state = TargetPress.REJECTED
            return None
        return None

    def on_target_keyup(self, is_repeat: bool = False) -> Optional[bool]:
        if is_repeat:
            return None
        prev = self.state
        self.state = TargetPress.IDLE
        if prev == TargetPress.IDLE:
            return None
        return False

    def on_foreign_keydown(self, is_repeat: bool = False) -> bool:
        if is_repeat:
            return False
        if self.state == TargetPress.ACTIVE:
            self.state = TargetPress.CANCELED
            return True
        return False


def parse_function_key_number(code: str) -> Optional[int]:
    match = F_KEY_PATTERN.match(code)
    if not match:
        return None
    return int(match.group(1))


def function_key_keysym(number: int) -> int:
    if number < 1 or number > 24:
        raise ValueError("Function key number out of range")
    return XK_F1 + (number - 1)


def is_supported_xinput2_version(major: int, minor: int) -> bool:
    return (major, minor) >= (2, 1)


def resolve_local_x11_socket(env: dict[str, str]) -> Optional[str]:
    if (env.get("WAYLAND_DISPLAY") or "").strip():
        return None
    if (env.get("XDG_SESSION_TYPE") or "").strip().lower() == "wayland":
        return None
    match = LOCAL_DISPLAY_PATTERN.match((env.get("DISPLAY") or "").strip())
    if not match:
        return None
    return f"/tmp/.X11-unix/X{int(match.group(1))}"


def held_keycodes(keymap: bytes) -> Set[int]:
    return {
        (index << 3) | bit
        for index, value in enumerate(keymap[:32])
        for bit in range(8)
        if value & (1 << bit)
    }


class KeyEventTracker:
    """Applies raw key events in delivery order, so a chord stays a chord even when
    its keys are already up by the time the queued events are processed."""

    def __init__(self, target_keycodes: Set[int], held: Set[int]) -> None:
        self.target_keycodes = set(target_keycodes)
        self.held = set(held)
        self.press_keycodes = self.held & self.target_keycodes
        self.machine = PressStateMachine(target_already_down=bool(self.press_keycodes))

    def _is_target(self, keycode: int) -> bool:
        return keycode in self.target_keycodes or keycode in self.press_keycodes

    def set_target_keycodes(self, target_keycodes: Set[int]) -> None:
        self.target_keycodes = set(target_keycodes)

    def drop_released(self, held: Set[int]) -> None:
        self.held &= held

    def on_press(
        self, keycode: int, is_repeat: bool, has_modifiers: Callable[[], bool]
    ) -> Optional[dict[str, object]]:
        if not is_repeat:
            self.held.add(keycode)
        if not self._is_target(keycode):
            return {"type": "canceled"} if self.machine.on_foreign_keydown(is_repeat) else None
        exact_chord = False
        if self.machine.state == TargetPress.IDLE and not is_repeat:
            self.press_keycodes = {keycode}
            exact_chord = not (self.held - self.target_keycodes) and not has_modifiers()
        emitted = self.machine.on_target_keydown(exact_chord, is_repeat)
        return None if emitted is None else {"type": "pressed", "pressed": emitted}

    def on_release(self, keycode: int, is_repeat: bool) -> Optional[dict[str, object]]:
        if is_repeat:
            return None
        self.held.discard(keycode)
        if not self._is_target(keycode):
            return None
        emitted = self.machine.on_target_keyup()
        self.press_keycodes = set()
        return None if emitted is None else {"type": "pressed", "pressed": emitted}


def emit_json(payload: dict[str, object]) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def emit_error(message: str) -> None:
    emit_json({"type": "error", "message": message})


class XIEventMask(Structure):
    _fields_ = [
        ("deviceid", c_int),
        ("mask_len", c_int),
        ("mask", POINTER(c_ubyte)),
    ]


class XIValuatorState(Structure):
    _fields_ = [
        ("mask_len", c_int),
        ("mask", POINTER(c_ubyte)),
        ("values", POINTER(c_double)),
    ]


class XGenericEventCookie(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("extension", c_int),
        ("evtype", c_int),
        ("cookie", c_uint),
        ("data", c_void_p),
    ]


class XIRawEvent(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("extension", c_int),
        ("evtype", c_int),
        ("time", c_ulong),
        ("deviceid", c_int),
        ("sourceid", c_int),
        ("detail", c_int),
        ("flags", c_int),
        ("valuators", XIValuatorState),
        ("raw_values", POINTER(c_double)),
    ]


class XEvent(ctypes.Union):
    _fields_ = [
        ("type", c_int),
        ("xcookie", XGenericEventCookie),
        ("pad", c_long * 24),
    ]


XERROR_HANDLER_TYPE = CFUNCTYPE(c_int, c_void_p, c_void_p)
_X_ERROR_HANDLER = XERROR_HANDLER_TYPE(lambda _dpy, _err: 0)


def load_x11_libs() -> Tuple[ctypes.CDLL, ctypes.CDLL]:
    x11 = ctypes.CDLL("libX11.so.6")
    xi = ctypes.CDLL("libXi.so.6")

    x11.XSetErrorHandler.argtypes = [XERROR_HANDLER_TYPE]
    x11.XSetErrorHandler.restype = c_void_p
    x11.XOpenDisplay.argtypes = [c_char_p]
    x11.XOpenDisplay.restype = c_void_p
    x11.XCloseDisplay.argtypes = [c_void_p]
    x11.XCloseDisplay.restype = c_int
    x11.XDefaultRootWindow.argtypes = [c_void_p]
    x11.XDefaultRootWindow.restype = c_ulong
    x11.XConnectionNumber.argtypes = [c_void_p]
    x11.XConnectionNumber.restype = c_int
    x11.XQueryExtension.argtypes = [
        c_void_p,
        c_char_p,
        POINTER(c_int),
        POINTER(c_int),
        POINTER(c_int),
    ]
    x11.XQueryExtension.restype = c_int
    x11.XFlush.argtypes = [c_void_p]
    x11.XFlush.restype = c_int
    x11.XPending.argtypes = [c_void_p]
    x11.XPending.restype = c_int
    x11.XNextEvent.argtypes = [c_void_p, POINTER(XEvent)]
    x11.XNextEvent.restype = c_int
    x11.XGetEventData.argtypes = [c_void_p, POINTER(XGenericEventCookie)]
    x11.XGetEventData.restype = c_int
    x11.XFreeEventData.argtypes = [c_void_p, POINTER(XGenericEventCookie)]
    x11.XFreeEventData.restype = None
    x11.XDisplayKeycodes.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int)]
    x11.XDisplayKeycodes.restype = c_int
    x11.XGetKeyboardMapping.argtypes = [c_void_p, c_ubyte, c_int, POINTER(c_int)]
    x11.XGetKeyboardMapping.restype = POINTER(c_ulong)
    x11.XFree.argtypes = [c_void_p]
    x11.XFree.restype = c_int
    x11.XQueryKeymap.argtypes = [c_void_p, c_char * 32]
    x11.XQueryKeymap.restype = c_int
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
    x11.XkbSetDetectableAutoRepeat.argtypes = [c_void_p, c_int, POINTER(c_int)]
    x11.XkbSetDetectableAutoRepeat.restype = c_int
    x11.XkbQueryExtension.argtypes = [c_void_p] + [POINTER(c_int)] * 5
    x11.XkbQueryExtension.restype = c_int
    x11.XkbSelectEventDetails.argtypes = [c_void_p, c_uint, c_uint, c_ulong, c_ulong]
    x11.XkbSelectEventDetails.restype = c_int

    xi.XIQueryVersion.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int)]
    xi.XIQueryVersion.restype = c_int
    xi.XISelectEvents.argtypes = [c_void_p, c_ulong, POINTER(XIEventMask), c_int]
    xi.XISelectEvents.restype = c_int
    return x11, xi


def keycodes_with_unmodified_keysym(
    min_keycode: int, syms_per_code: int, mapping: Sequence[int], count: int, keysym: int
) -> Set[int]:
    result: Set[int] = set()
    if syms_per_code <= 0:
        return result
    for offset in range(count):
        if int(mapping[offset * syms_per_code]) == keysym:
            result.add(min_keycode + offset)
    return result


def resolve_target_keycodes(
    x11: ctypes.CDLL, display: c_void_p, keysym: int
) -> Set[int]:
    min_kc = c_int(0)
    max_kc = c_int(0)
    x11.XDisplayKeycodes(display, byref(min_kc), byref(max_kc))
    count = max_kc.value - min_kc.value + 1
    if count <= 0 or min_kc.value < 0 or max_kc.value >= 256:
        return set()
    syms_per_code = c_int(0)
    mapping = x11.XGetKeyboardMapping(
        display, c_ubyte(min_kc.value), count, byref(syms_per_code)
    )
    if not mapping:
        return set()
    try:
        return keycodes_with_unmodified_keysym(
            min_kc.value, syms_per_code.value, mapping, count, keysym
        )
    finally:
        x11.XFree(mapping)


def query_keymap_bytes(x11: ctypes.CDLL, display: c_void_p) -> bytes:
    buf = (c_char * 32)()
    x11.XQueryKeymap(display, buf)
    return bytes(buf)


def query_modifier_mask(x11: ctypes.CDLL, display: c_void_p, root: c_ulong) -> int:
    root_ret = c_ulong(0)
    child_ret = c_ulong(0)
    rx = c_int(0)
    ry = c_int(0)
    wx = c_int(0)
    wy = c_int(0)
    mask = c_uint(0)
    x11.XQueryPointer(
        display,
        root,
        byref(root_ret),
        byref(child_ret),
        byref(rx),
        byref(ry),
        byref(wx),
        byref(wy),
        byref(mask),
    )
    return int(mask.value)


def select_mapping_events(x11: ctypes.CDLL, display: c_void_p) -> Set[int]:
    """XKB-aware clients get no core MappingNotify, so subscribe to the XKB equivalents.
    Returns the event types that mean the keyboard mapping changed."""
    opcode = c_int(0)
    event_base = c_int(0)
    error_base = c_int(0)
    major = c_int(1)
    minor = c_int(0)
    if not x11.XkbQueryExtension(
        display, byref(opcode), byref(event_base), byref(error_base), byref(major), byref(minor)
    ):
        return {MAPPING_NOTIFY}
    for event_type, details in (
        (XKB_NEW_KEYBOARD_NOTIFY, XKB_ALL_NEW_KEYBOARD_DETAILS),
        (XKB_MAP_NOTIFY, XKB_KEY_TYPES_AND_SYMS),
    ):
        x11.XkbSelectEventDetails(display, XKB_USE_CORE_KBD, event_type, details, details)
    return {MAPPING_NOTIFY, int(event_base.value)}


def open_verified_x11_session() -> Tuple[ctypes.CDLL, ctypes.CDLL, c_void_p, int]:
    socket_path = resolve_local_x11_socket(dict(os.environ))
    if not socket_path:
        raise RuntimeError("Native local X11 session is required.")
    try:
        st = os.stat(socket_path)
    except OSError as exc:
        raise RuntimeError("X11 display socket is unavailable.") from exc
    if not stat.S_ISSOCK(st.st_mode):
        raise RuntimeError("X11 display socket is invalid.")

    try:
        x11, xi = load_x11_libs()
    except OSError as exc:
        raise RuntimeError("Required X11/XInput2 shared libraries are unavailable.") from exc

    x11.XSetErrorHandler(_X_ERROR_HANDLER)
    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("Could not connect to the X11 display.")

    xwayland_opcode = c_int(0)
    xwayland_first_event = c_int(0)
    xwayland_first_error = c_int(0)
    if x11.XQueryExtension(
        display,
        b"XWAYLAND",
        byref(xwayland_opcode),
        byref(xwayland_first_event),
        byref(xwayland_first_error),
    ):
        x11.XCloseDisplay(display)
        raise RuntimeError("XWayland is not supported; native local X11 session is required.")

    opcode = c_int(0)
    first_event = c_int(0)
    first_error = c_int(0)
    if not x11.XQueryExtension(
        display, b"XInputExtension", byref(opcode), byref(first_event), byref(first_error)
    ):
        x11.XCloseDisplay(display)
        raise RuntimeError("XInput2 extension is not available.")

    major = c_int(2)
    minor = c_int(1)
    if xi.XIQueryVersion(display, byref(major), byref(minor)) != 0 or not is_supported_xinput2_version(
        int(major.value), int(minor.value)
    ):
        x11.XCloseDisplay(display)
        raise RuntimeError("XInput2 >= 2.1 is required.")

    return x11, xi, display, int(opcode.value)


def run_check() -> int:
    try:
        x11, _xi, display, _opcode = open_verified_x11_session()
    except RuntimeError as exc:
        emit_error(str(exc))
        return 3
    x11.XCloseDisplay(display)
    emit_json({"type": "ready"})
    return 0


def run_listener(code: str) -> int:
    key_number = parse_function_key_number(code)
    if key_number is None:
        emit_error("Expected a function key from F1 through F24.")
        return 2

    try:
        x11, xi, display, xi_opcode = open_verified_x11_session()
    except RuntimeError as exc:
        emit_error(str(exc))
        return 3

    stop_requested = False

    def handle_signal(_signum: int, _frame: object) -> None:
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    try:
        target_keysym = function_key_keysym(key_number)
        mapping_event_types = select_mapping_events(x11, display)
        target_keycodes = resolve_target_keycodes(x11, display, target_keysym)
        if not target_keycodes:
            emit_error("Configured function key is not mapped on this X11 keyboard.")
            return 3

        supported = c_int(0)
        x11.XkbSetDetectableAutoRepeat(display, 1, byref(supported))

        root = x11.XDefaultRootWindow(display)
        mask_bytes = (c_ubyte * 4)(0, 0, 0, 0)
        mask_bytes[XI_RAW_KEY_PRESS >> 3] |= 1 << (XI_RAW_KEY_PRESS & 7)
        mask_bytes[XI_RAW_KEY_RELEASE >> 3] |= 1 << (XI_RAW_KEY_RELEASE & 7)
        event_mask = XIEventMask(
            deviceid=XI_ALL_MASTER_DEVICES,
            mask_len=4,
            mask=cast(mask_bytes, POINTER(c_ubyte)),
        )
        xi.XISelectEvents(display, root, byref(event_mask), 1)
        x11.XFlush(display)

        tracker = KeyEventTracker(
            target_keycodes, held_keycodes(query_keymap_bytes(x11, display))
        )

        def has_modifiers() -> bool:
            return (query_modifier_mask(x11, display, root) & RELEVANT_MODIFIER_MASK) != 0

        def handle_next_event() -> None:
            ev = XEvent()
            x11.XNextEvent(display, byref(ev))
            if ev.type in mapping_event_types:
                tracker.set_target_keycodes(resolve_target_keycodes(x11, display, target_keysym))
                return
            if ev.type != GENERIC_EVENT or ev.xcookie.extension != xi_opcode:
                return
            if not x11.XGetEventData(display, byref(ev.xcookie)):
                return
            try:
                evtype = int(ev.xcookie.evtype)
                if evtype not in (XI_RAW_KEY_PRESS, XI_RAW_KEY_RELEASE):
                    return
                raw = cast(ev.xcookie.data, POINTER(XIRawEvent)).contents
                keycode = int(raw.detail)
                is_repeat = bool(int(raw.flags) & XI_KEY_REPEAT)
                if evtype == XI_RAW_KEY_PRESS:
                    payload = tracker.on_press(keycode, is_repeat, has_modifiers)
                else:
                    payload = tracker.on_release(keycode, is_repeat)
                if payload is not None:
                    emit_json(payload)
            finally:
                x11.XFreeEventData(display, byref(ev.xcookie))

        emit_json({"type": "ready"})

        x11_fd = int(x11.XConnectionNumber(display))
        stdin_fd = sys.stdin.fileno()
        stdin_buf = b""
        last_ping = time.monotonic()

        while not stop_requested:
            now = time.monotonic()
            remaining = WATCHDOG_SECONDS - (now - last_ping)
            if remaining <= 0:
                break

            try:
                readable, _, _ = select.select([x11_fd, stdin_fd], [], [], min(remaining, 0.5))
            except InterruptedError:
                continue

            if stdin_fd in readable:
                chunk = os.read(stdin_fd, 4096)
                if not chunk:
                    break
                stdin_buf += chunk
                while b"\n" in stdin_buf:
                    raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
                    cmd = raw_line.decode("utf-8", errors="ignore").strip()
                    if cmd == "ping":
                        last_ping = time.monotonic()
                    elif cmd == "stop":
                        stop_requested = True
                        break

            if stop_requested:
                break

            while True:
                while x11.XPending(display) > 0:
                    handle_next_event()
                if not tracker.held:
                    break
                held_now = held_keycodes(query_keymap_bytes(x11, display))
                if x11.XPending(display) == 0:
                    tracker.drop_released(held_now)
                    break
    finally:
        x11.XCloseDisplay(display)
    return 0


def run_self_test() -> int:
    assert parse_function_key_number("F1") == 1
    assert parse_function_key_number("F12") == 12
    assert parse_function_key_number("F24") == 24
    for bad in ("", "F0", "F25", "KeyA", "Space", "Ctrl+F5", "f5", "Return"):
        assert parse_function_key_number(bad) is None, f"should reject {bad}"
    assert function_key_keysym(1) == 0xFFBE
    assert function_key_keysym(24) == 0xFFD5

    assert is_supported_xinput2_version(2, 0) is False
    assert is_supported_xinput2_version(1, 9) is False
    assert is_supported_xinput2_version(2, 1) is True
    assert is_supported_xinput2_version(2, 3) is True
    assert is_supported_xinput2_version(3, 0) is True

    assert resolve_local_x11_socket({"DISPLAY": ":0"}) == "/tmp/.X11-unix/X0"
    assert resolve_local_x11_socket({"DISPLAY": " :0 "}) == "/tmp/.X11-unix/X0"
    assert resolve_local_x11_socket({"DISPLAY": ":99.0"}) == "/tmp/.X11-unix/X99"
    assert resolve_local_x11_socket({"DISPLAY": ":0", "WAYLAND_DISPLAY": "wayland-0"}) is None
    assert resolve_local_x11_socket({"DISPLAY": ":0", "WAYLAND_DISPLAY": " wayland-0 "}) is None
    assert resolve_local_x11_socket({"DISPLAY": ":0", "XDG_SESSION_TYPE": "wayland"}) is None
    assert resolve_local_x11_socket({"DISPLAY": ":0", "XDG_SESSION_TYPE": "Wayland"}) is None
    assert resolve_local_x11_socket({"DISPLAY": "192.168.1.2:0"}) is None
    assert resolve_local_x11_socket({}) is None

    km = bytearray(32)
    assert held_keycodes(bytes(km)) == set()
    for kc in (37, 71, 255):
        km[kc >> 3] |= 1 << (kc & 7)
    assert held_keycodes(bytes(km)) == {37, 71, 255}

    f1, f13 = function_key_keysym(1), function_key_keysym(13)
    shifted_f13 = [f1, f13, f1, f13, 0xFFBF, 0, 0, 0]
    assert keycodes_with_unmodified_keysym(67, 4, shifted_f13, 2, f13) == set()
    assert keycodes_with_unmodified_keysym(67, 4, shifted_f13, 2, f1) == {67}
    assert keycodes_with_unmodified_keysym(67, 4, shifted_f13, 2, 0xFFBF) == {68}
    assert keycodes_with_unmodified_keysym(67, 0, shifted_f13, 2, f1) == set()

    m = PressStateMachine(target_already_down=False)
    assert m.on_target_keydown(exact_chord=True) is True
    assert m.on_target_keydown(exact_chord=True, is_repeat=True) is None
    assert m.on_target_keyup(is_repeat=True) is None
    assert m.state == TargetPress.ACTIVE
    assert m.on_target_keydown(exact_chord=True, is_repeat=False) is None
    assert m.on_target_keyup() is False
    assert m.state == TargetPress.IDLE

    assert m.on_target_keydown(exact_chord=False) is None
    assert m.state == TargetPress.REJECTED
    assert m.on_target_keydown(exact_chord=True) is None
    assert m.on_target_keyup() is False
    assert m.state == TargetPress.IDLE

    assert m.on_target_keydown(exact_chord=True) is True
    assert m.on_foreign_keydown() is True
    assert m.state == TargetPress.CANCELED
    assert m.on_foreign_keydown() is False
    assert m.on_target_keyup() is False
    assert m.state == TargetPress.IDLE
    assert m.on_target_keyup() is None
    assert m.on_target_keydown(exact_chord=True) is True

    m2 = PressStateMachine(target_already_down=True)
    assert m2.state == TargetPress.REJECTED
    assert m2.on_target_keydown(exact_chord=True) is None
    assert m2.on_target_keyup() is False
    assert m2.state == TargetPress.IDLE
    assert m2.on_target_keydown(exact_chord=True) is True

    pressed = {"type": "pressed", "pressed": True}
    released = {"type": "pressed", "pressed": False}
    target, ctrl = 74, 37

    def replay(tracker: KeyEventTracker, *events: Tuple[int, bool]) -> list[dict[str, object]]:
        outputs = [
            tracker.on_press(kc, False, lambda: False) if down else tracker.on_release(kc, False)
            for kc, down in events
        ]
        return [output for output in outputs if output is not None]

    tap = ((target, True), (target, False))
    assert replay(KeyEventTracker({target}, set()), *tap) == [pressed, released]
    chord = ((ctrl, True), *tap, (ctrl, False))
    assert replay(KeyEventTracker({target}, set()), *chord) == [released]
    assert replay(KeyEventTracker({target}, set()), *chord, *tap) == [released, pressed, released]
    assert replay(KeyEventTracker({target}, {ctrl}), *tap) == [released]
    assert KeyEventTracker({target}, set()).on_press(target, False, lambda: True) is None

    t = KeyEventTracker({target}, {ctrl})
    t.drop_released(set())
    assert replay(t, *tap) == [pressed, released]
    assert t.held == set()

    t = KeyEventTracker({target}, set())
    assert replay(t, (target, True)) == [pressed]
    t.set_target_keycodes({75})
    assert replay(t, (target, False), *tap) == [released]
    assert replay(t, (75, True), (75, False)) == [pressed, released]

    t = KeyEventTracker({target}, {target})
    t.set_target_keycodes({75})
    assert replay(t, (target, False), (75, True)) == [released, pressed]

    print("self-test passed")
    return 0


def main(argv: list[str]) -> int:
    if argv == ["--self-test"]:
        return run_self_test()
    if argv == ["--check"]:
        return run_check()
    if len(argv) == 2 and argv[0] == "--key":
        return run_listener(argv[1])
    emit_error("Usage: linux-x11-function-key-listener.py --key F1..F24 | --check | --self-test")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
