#!/usr/bin/env python3
"""
Linux X11 XInput2 physical-input isolation helper for Cindy Privacy Screen.

Modes:
  --check          Verify native X11 + XInput2 >= 2.0 + XTEST device hierarchy.
                   Prints "ready" and exits 0 on success.
  --privacy-input  Grab all non-XTEST slave pointers and keyboards so physical
                   input is consumed locally while remote XTEST injection passes
                   straight through to apps behind the privacy masks.

Protocol (matches apps/desktop/src/main/remote-desktop/privacyInput.ts):
  stdout -> fixed status words ONLY (never keycodes, text, or coordinates):
    ready         Watching physical input (initial startup and after resume)
    confirmed     Physical input ungrabbed; XTEST slaves fenced during dialog
    local-input   Intentional physical key press, mouse click, or >=30pt/s scroll
    pointer       Rate-limited physical pointer motion (brightens dimmed notice)
  stdin <- newline-delimited commands:
    ping          Heartbeat (watchdog releases grabs and exits after 4s silence)
    confirm       Release physical grabs and grab XTEST slaves to fence remote input
    resume        Release XTEST grabs and re-grab physical slaves

Crash safety:
  Closing the X11 Unix socket (including on SIGKILL / kill -9) causes the X server
  to kernel-atomically release every active XIGrabDevice owned by this client.
"""

from __future__ import annotations

import ctypes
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
    c_char_p,
    c_int,
    c_long,
    c_ubyte,
    c_uint,
    c_ulong,
    c_void_p,
    cast,
)
from typing import Any

# X11 / XInput2 protocol constants
MAP_NOTIFY = 19
CONFIGURE_NOTIFY = 22
GENERIC_EVENT = 35
SUBSTRUCTURE_NOTIFY_MASK = 1 << 19
NO_EVENT_MASK = 0
IS_VIEWABLE = 2
INPUT_OUTPUT = 1

XI_ALL_DEVICES = 0
XI_SLAVE_POINTER = 3
XI_SLAVE_KEYBOARD = 4
XI_FLOATING_SLAVE = 5

XI_KEY_PRESS = 2
XI_BUTTON_PRESS = 4
XI_MOTION = 6
XI_HIERARCHY_CHANGED = 11

XI_GRAB_MODE_ASYNC = 1
GRAB_SUCCESS = 0
CURRENT_TIME = 0
NONE = 0
ANY_PROPERTY_TYPE = 0
XK_CAPS_LOCK = 0xFFE5

WATCHDOG_SECONDS = 4.0
POINTER_NOTIFY_MIN_INTERVAL = 0.25
SCROLL_WINDOW_SECONDS = 1.0
SCROLL_POINTS_PER_TICK = 15
SCROLL_TRIGGER_POINTS = 30
GRAB_RETRY_ATTEMPTS = 10
GRAB_RETRY_SLEEP = 0.02
RAISE_DEBOUNCE_SECONDS = 0.025
RAISE_MIN_INTERVAL_SECONDS = 0.05
MAX_MASK_WINDOWS = 16


class XWindowAttributes(Structure):
    _fields_ = [
        ("x", c_int),
        ("y", c_int),
        ("width", c_int),
        ("height", c_int),
        ("border_width", c_int),
        ("depth", c_int),
        ("visual", c_void_p),
        ("root", c_ulong),
        ("c_class", c_int),
        ("bit_gravity", c_int),
        ("win_gravity", c_int),
        ("backing_store", c_int),
        ("backing_planes", c_ulong),
        ("backing_pixel", c_ulong),
        ("save_under", c_int),
        ("colormap", c_ulong),
        ("map_installed", c_int),
        ("map_state", c_int),
        ("all_event_masks", c_long),
        ("your_event_mask", c_long),
        ("do_not_propagate_mask", c_long),
        ("override_redirect", c_int),
        ("screen", c_void_p),
    ]


class XMapEvent(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("event", c_ulong),
        ("window", c_ulong),
        ("override_redirect", c_int),
    ]


class XConfigureEvent(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("event", c_ulong),
        ("window", c_ulong),
        ("x", c_int),
        ("y", c_int),
        ("width", c_int),
        ("height", c_int),
        ("border_width", c_int),
        ("above", c_ulong),
        ("override_redirect", c_int),
    ]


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


class XEvent(Union):
    _fields_ = [
        ("type", c_int),
        ("xmap", XMapEvent),
        ("xconfigure", XConfigureEvent),
        ("xcookie", XGenericEventCookie),
        ("pad", c_long * 24),
    ]


class XIEventMask(Structure):
    _fields_ = [
        ("deviceid", c_int),
        ("mask_len", c_int),
        ("mask", POINTER(c_ubyte)),
    ]


class XIDeviceInfo(Structure):
    _fields_ = [
        ("deviceid", c_int),
        ("name", c_char_p),
        ("use", c_int),
        ("attachment", c_int),
        ("enabled", c_int),
        ("num_classes", c_int),
        ("classes", c_void_p),
    ]


class XIDeviceEventHeader(Structure):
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
    ]


XERROR_HANDLER_TYPE = CFUNCTYPE(c_int, c_void_p, POINTER(XErrorEvent))


def _is_native_x11_session() -> bool:
    display = os.environ.get("DISPLAY", "").strip()
    if not display:
        return False
    if os.environ.get("XDG_SESSION_TYPE", "").strip().lower() == "wayland":
        return False
    if os.environ.get("WAYLAND_DISPLAY", "").strip():
        return False
    return True


def _emit(word: str) -> None:
    sys.stdout.write(word + "\n")
    sys.stdout.flush()


def _make_mask(event_types: list[int]) -> tuple[Any, XIEventMask]:
    buf = (c_ubyte * 4)()
    for ev in event_types:
        buf[ev >> 3] |= 1 << (ev & 7)
    mask = XIEventMask()
    mask.deviceid = 0
    mask.mask_len = 4
    mask.mask = cast(buf, POINTER(c_ubyte))
    return (buf, mask)


class XInput2PrivacyGuard:
    def __init__(self, mask_windows: list[int] | None = None) -> None:
        self._x11 = ctypes.CDLL("libX11.so.6")
        self._xi = ctypes.CDLL("libXi.so.6")
        self._configure_ctypes()

        self._error_flag = False
        self._error_handler = XERROR_HANDLER_TYPE(self._on_x_error)
        self._x11.XSetErrorHandler(self._error_handler)

        self.display = self._x11.XOpenDisplay(None)
        if not self.display:
            raise RuntimeError("x11_display_unavailable")

        self.xi_opcode = c_int(0)
        first_event = c_int(0)
        first_error = c_int(0)
        if not self._x11.XQueryExtension(
            self.display,
            b"XInputExtension",
            byref(self.xi_opcode),
            byref(first_event),
            byref(first_error),
        ):
            self.close()
            raise RuntimeError("xinput_extension_unavailable")

        major = c_int(2)
        minor = c_int(0)
        if self._xi.XIQueryVersion(self.display, byref(major), byref(minor)) != 0 or major.value < 2:
            self.close()
            raise RuntimeError("xinput2_unsupported")

        self.root = int(self._x11.XDefaultRootWindow(self.display))
        self.atom_xtest = int(self._x11.XInternAtom(self.display, b"XTEST Device", 0))
        self.caps_lock_keycode = int(
            self._x11.XKeysymToKeycode(self.display, c_ulong(XK_CAPS_LOCK))
        )
        self.grabbed_ids: set[int] = set()
        self.mask_windows: list[int] = list(mask_windows or [])
        self.mask_toplevels: set[int] = set(self.mask_windows)
        self.substructure_selected = False
        self.mode = "idle"  # "watch" | "confirm" | "idle"

    def _configure_ctypes(self) -> None:
        x11 = self._x11
        xi = self._xi

        x11.XOpenDisplay.argtypes = [c_void_p]
        x11.XOpenDisplay.restype = c_void_p
        x11.XCloseDisplay.argtypes = [c_void_p]
        x11.XCloseDisplay.restype = c_int
        x11.XDefaultRootWindow.argtypes = [c_void_p]
        x11.XDefaultRootWindow.restype = c_ulong
        x11.XInternAtom.argtypes = [c_void_p, c_char_p, c_int]
        x11.XInternAtom.restype = c_ulong
        x11.XQueryExtension.argtypes = [
            c_void_p,
            c_char_p,
            POINTER(c_int),
            POINTER(c_int),
            POINTER(c_int),
        ]
        x11.XQueryExtension.restype = c_int
        x11.XSetErrorHandler.argtypes = [XERROR_HANDLER_TYPE]
        x11.XSetErrorHandler.restype = c_void_p
        x11.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
        x11.XKeysymToKeycode.restype = c_ubyte
        x11.XConnectionNumber.argtypes = [c_void_p]
        x11.XConnectionNumber.restype = c_int
        x11.XPending.argtypes = [c_void_p]
        x11.XPending.restype = c_int
        x11.XNextEvent.argtypes = [c_void_p, POINTER(XEvent)]
        x11.XNextEvent.restype = c_int
        x11.XGetEventData.argtypes = [c_void_p, POINTER(XGenericEventCookie)]
        x11.XGetEventData.restype = c_int
        x11.XFreeEventData.argtypes = [c_void_p, POINTER(XGenericEventCookie)]
        x11.XFreeEventData.restype = None
        x11.XFree.argtypes = [c_void_p]
        x11.XFree.restype = c_int
        x11.XSync.argtypes = [c_void_p, c_int]
        x11.XSync.restype = c_int
        x11.XSelectInput.argtypes = [c_void_p, c_ulong, c_long]
        x11.XSelectInput.restype = c_int
        x11.XRaiseWindow.argtypes = [c_void_p, c_ulong]
        x11.XRaiseWindow.restype = c_int
        x11.XQueryTree.argtypes = [
            c_void_p,
            c_ulong,
            POINTER(c_ulong),
            POINTER(c_ulong),
            POINTER(c_void_p),
            POINTER(c_uint),
        ]
        x11.XQueryTree.restype = c_int
        x11.XGetWindowAttributes.argtypes = [c_void_p, c_ulong, POINTER(XWindowAttributes)]
        x11.XGetWindowAttributes.restype = c_int

        xi.XIQueryVersion.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int)]
        xi.XIQueryVersion.restype = c_int
        xi.XIQueryDevice.argtypes = [c_void_p, c_int, POINTER(c_int)]
        xi.XIQueryDevice.restype = POINTER(XIDeviceInfo)
        xi.XIFreeDeviceInfo.argtypes = [POINTER(XIDeviceInfo)]
        xi.XIFreeDeviceInfo.restype = None
        xi.XIGetProperty.argtypes = [
            c_void_p,
            c_int,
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
        xi.XIGetProperty.restype = c_int
        xi.XIGrabDevice.argtypes = [
            c_void_p,
            c_int,
            c_ulong,
            c_ulong,
            c_ulong,
            c_int,
            c_int,
            c_int,
            POINTER(XIEventMask),
        ]
        xi.XIGrabDevice.restype = c_int
        xi.XIUngrabDevice.argtypes = [c_void_p, c_int, c_ulong]
        xi.XIUngrabDevice.restype = c_int
        xi.XISelectEvents.argtypes = [c_void_p, c_ulong, POINTER(XIEventMask), c_int]
        xi.XISelectEvents.restype = c_int

    def _on_x_error(self, _display: Any, _error: Any) -> int:
        self._error_flag = True
        return 0

    def fd(self) -> int:
        return int(self._x11.XConnectionNumber(self.display))

    def _is_xtest_device(self, device_id: int) -> bool:
        if self.atom_xtest == 0:
            return False
        actual_type = c_ulong(0)
        actual_format = c_int(0)
        nitems = c_ulong(0)
        bytes_after = c_ulong(0)
        data_ptr = c_void_p(None)
        status = self._xi.XIGetProperty(
            self.display,
            device_id,
            c_ulong(self.atom_xtest),
            0,
            1,
            0,
            ANY_PROPERTY_TYPE,
            byref(actual_type),
            byref(actual_format),
            byref(nitems),
            byref(bytes_after),
            byref(data_ptr),
        )
        if status != 0 or not data_ptr.value:
            return False
        try:
            if nitems.value >= 1:
                if actual_format.value == 8:
                    return int(cast(data_ptr, POINTER(c_ubyte))[0]) != 0
                if actual_format.value == 32:
                    return int(cast(data_ptr, POINTER(c_ulong))[0]) != 0
            return False
        finally:
            self._x11.XFree(data_ptr)

    def enumerate_slaves(self) -> tuple[list[int], list[int]]:
        """Return (physical_slave_ids, xtest_slave_ids)."""
        count = c_int(0)
        devices = self._xi.XIQueryDevice(self.display, XI_ALL_DEVICES, byref(count))
        if not devices or count.value <= 0:
            return ([], [])
        physical: list[int] = []
        xtest: list[int] = []
        try:
            for i in range(count.value):
                info = devices[i]
                if not info.enabled:
                    continue
                dev_id = int(info.deviceid)
                # XIGrabDevice temporarily detaches a grabbed slave device into
                # XIFloatingSlave; keep our own grabbed slaves in the enumeration
                # so hierarchy events and confirm<->resume swaps never lose them.
                if info.use not in (XI_SLAVE_POINTER, XI_SLAVE_KEYBOARD) and not (
                    info.use == XI_FLOATING_SLAVE and dev_id in self.grabbed_ids
                ):
                    continue
                if self._is_xtest_device(dev_id):
                    xtest.append(dev_id)
                else:
                    physical.append(dev_id)
        finally:
            self._xi.XIFreeDeviceInfo(devices)
        return (physical, xtest)

    def select_hierarchy_events(self) -> None:
        buf, mask = _make_mask([XI_HIERARCHY_CHANGED])
        mask.deviceid = XI_ALL_DEVICES
        self._xi.XISelectEvents(self.display, c_ulong(self.root), byref(mask), 1)
        if self.mask_windows:
            self._x11.XSelectInput(self.display, c_ulong(self.root), SUBSTRUCTURE_NOTIFY_MASK)
            self.substructure_selected = True
        self._x11.XSync(self.display, 0)
        _ = buf  # keep alive until XISelectEvents completes

    def _toplevel_of(self, win: int) -> int:
        cur = win
        for _ in range(32):
            root_ret = c_ulong(0)
            parent_ret = c_ulong(0)
            children_ptr = c_void_p(None)
            nchildren = c_uint(0)
            self._error_flag = False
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
            if not ok or self._error_flag:
                return 0
            if int(parent_ret.value) == self.root:
                return cur
            if int(parent_ret.value) == 0:
                return 0
            cur = int(parent_ret.value)
        return 0

    def _is_viewable_input_output(self, win: int) -> bool:
        attrs = XWindowAttributes()
        self._error_flag = False
        ok = self._x11.XGetWindowAttributes(self.display, c_ulong(win), byref(attrs))
        return (
            bool(ok)
            and not self._error_flag
            and int(attrs.map_state) == IS_VIEWABLE
            and int(attrs.c_class) == INPUT_OUTPUT
            and int(attrs.width) > 0
            and int(attrs.height) > 0
        )

    def refresh_mask_toplevels(self) -> list[tuple[int, int]]:
        pairs: list[tuple[int, int]] = []
        tops: set[int] = set(self.mask_windows)
        for mask_id in self.mask_windows:
            top = self._toplevel_of(mask_id)
            if top > 0:
                pairs.append((mask_id, top))
                tops.add(top)
        self.mask_toplevels = tops
        return pairs

    def raise_masks_if_needed(self) -> bool:
        if self.mode != "watch" or not self.mask_windows:
            return False
        pairs = self.refresh_mask_toplevels()
        if not pairs:
            return False

        root_ret = c_ulong(0)
        parent_ret = c_ulong(0)
        children_ptr = c_void_p(None)
        nchildren = c_uint(0)
        self._error_flag = False
        ok = self._x11.XQueryTree(
            self.display,
            c_ulong(self.root),
            byref(root_ret),
            byref(parent_ret),
            byref(children_ptr),
            byref(nchildren),
        )
        if not ok or self._error_flag or not children_ptr.value or nchildren.value == 0:
            if children_ptr.value:
                self._x11.XFree(children_ptr)
            return False

        try:
            arr = cast(children_ptr, POINTER(c_ulong))
            stack = [int(arr[i]) for i in range(int(nchildren.value))]
        finally:
            self._x11.XFree(children_ptr)

        mask_top_set = {top for _, top in pairs}
        viewable_mask_indices = [
            idx
            for idx, win in enumerate(stack)
            if win in mask_top_set and self._is_viewable_input_output(win)
        ]
        if not viewable_mask_indices:
            return False

        lowest_mask_idx = min(viewable_mask_indices)
        obscured = any(
            win not in mask_top_set and self._is_viewable_input_output(win)
            for win in stack[lowest_mask_idx + 1 :]
        )
        if not obscured:
            return False

        for mask_id, top_id in pairs:
            self._x11.XRaiseWindow(self.display, c_ulong(top_id))
            if top_id != mask_id:
                self._x11.XRaiseWindow(self.display, c_ulong(mask_id))
        self._x11.XSync(self.display, 0)
        return True

    def ungrab_all(self) -> None:
        for dev_id in list(self.grabbed_ids):
            self._xi.XIUngrabDevice(self.display, dev_id, CURRENT_TIME)
            self.grabbed_ids.discard(dev_id)
        self._x11.XSync(self.display, 0)

    def _grab_device_with_retry(self, dev_id: int, mask: XIEventMask) -> bool:
        mask.deviceid = dev_id
        for _ in range(GRAB_RETRY_ATTEMPTS):
            self._error_flag = False
            status = self._xi.XIGrabDevice(
                self.display,
                dev_id,
                c_ulong(self.root),
                CURRENT_TIME,
                NONE,
                XI_GRAB_MODE_ASYNC,
                XI_GRAB_MODE_ASYNC,
                0,  # owner_events = False -> consume events so apps behind masks never see them
                byref(mask),
            )
            self._x11.XSync(self.display, 0)
            if status == GRAB_SUCCESS and not self._error_flag:
                self.grabbed_ids.add(dev_id)
                return True
            time.sleep(GRAB_RETRY_SLEEP)
        return False

    def sync_grabs_for_mode(self, mode: str) -> bool:
        physical, xtest = self.enumerate_slaves()
        if not xtest:
            # Without identifiable XTEST slave devices we cannot safely separate
            # remote injection from local physical input; fail closed.
            return False

        target_ids = set(physical if mode == "watch" else xtest)
        # Release devices that should no longer be grabbed first.
        for dev_id in list(self.grabbed_ids):
            if dev_id not in target_ids:
                self._xi.XIUngrabDevice(self.display, dev_id, CURRENT_TIME)
                self.grabbed_ids.discard(dev_id)

        buf, mask = _make_mask([XI_KEY_PRESS, XI_BUTTON_PRESS, XI_MOTION])
        for dev_id in sorted(target_ids):
            if dev_id in self.grabbed_ids:
                continue
            if not self._grab_device_with_retry(dev_id, mask):
                self.ungrab_all()
                return False
        _ = buf
        self.mode = mode
        self._x11.XSync(self.display, 0)
        return True

    def close(self) -> None:
        if self.display:
            try:
                if self.substructure_selected:
                    self._x11.XSelectInput(self.display, c_ulong(self.root), NO_EVENT_MASK)
                    self.substructure_selected = False
                self.ungrab_all()
            except Exception:
                pass
            try:
                self._x11.XCloseDisplay(self.display)
            finally:
                self.display = None


def run_check() -> int:
    if not _is_native_x11_session():
        return 2
    try:
        guard = XInput2PrivacyGuard()
    except Exception:
        return 1
    try:
        _physical, xtest = guard.enumerate_slaves()
        if not xtest:
            return 1
        _emit("ready")
        return 0
    finally:
        guard.close()


def _parse_mask_windows(raw: str) -> list[int]:
    ids: list[int] = []
    seen: set[int] = set()
    for part in raw.split(","):
        text = part.strip()
        if not text:
            continue
        val = int(text, 10)
        if val <= 0 or val > 0xFFFFFFFF:
            raise ValueError("invalid_mask_window_id")
        if val not in seen:
            seen.add(val)
            ids.append(val)
        if len(ids) > MAX_MASK_WINDOWS:
            raise ValueError("too_many_mask_windows")
    return ids


def run_privacy_input(mask_windows: list[int]) -> int:
    if not _is_native_x11_session():
        return 2

    stopping = False

    def _on_signal(_signum: int, _frame: Any) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    try:
        guard = XInput2PrivacyGuard(mask_windows=mask_windows)
    except Exception:
        return 1

    try:
        guard.select_hierarchy_events()
        if not guard.sync_grabs_for_mode("watch"):
            return 1
        guard.raise_masks_if_needed()
        _emit("ready")

        x11_fd = guard.fd()
        stdin_fd = sys.stdin.fileno()
        stdin_buf = b""
        last_heartbeat = time.monotonic()
        last_pointer_emit = 0.0
        pending_raise_at: float | None = None
        last_raise_at = 0.0
        scroll_events: deque[tuple[float, int]] = deque()
        ev = XEvent()

        while not stopping:
            now = time.monotonic()
            if now - last_heartbeat > WATCHDOG_SECONDS:
                break

            if pending_raise_at is not None and now >= pending_raise_at:
                pending_raise_at = None
                if guard.raise_masks_if_needed():
                    last_raise_at = time.monotonic()

            select_timeout = 0.2
            if pending_raise_at is not None:
                select_timeout = min(select_timeout, max(0.0, pending_raise_at - time.monotonic()))

            ready_fds, _, _ = select.select([x11_fd, stdin_fd], [], [], select_timeout)

            if stdin_fd in ready_fds:
                chunk = os.read(stdin_fd, 4096)
                if not chunk:
                    break  # EOF -> Main closed pipe or crashed
                stdin_buf += chunk
                if len(stdin_buf) > 4096:
                    break
                while b"\n" in stdin_buf:
                    raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
                    cmd = raw_line.decode("ascii", errors="ignore").strip()
                    last_heartbeat = time.monotonic()
                    if cmd == "ping":
                        continue
                    if cmd == "confirm":
                        pending_raise_at = None
                        if not guard.sync_grabs_for_mode("confirm"):
                            stopping = True
                            break
                        _emit("confirmed")
                    elif cmd == "resume":
                        pending_raise_at = None
                        if not guard.sync_grabs_for_mode("watch"):
                            stopping = True
                            break
                        if guard.raise_masks_if_needed():
                            last_raise_at = time.monotonic()
                        _emit("ready")
                    elif cmd:
                        stopping = True
                        break

            while not stopping and guard._x11.XPending(guard.display) > 0:
                guard._x11.XNextEvent(guard.display, byref(ev))
                if ev.type in (MAP_NOTIFY, CONFIGURE_NOTIFY):
                    if guard.mode == "watch" and guard.mask_windows:
                        win = int(ev.xmap.window if ev.type == MAP_NOTIFY else ev.xconfigure.window)
                        if win in guard.mask_toplevels:
                            if ev.type == MAP_NOTIFY:
                                guard.refresh_mask_toplevels()
                        elif pending_raise_at is None:
                            now_ev = time.monotonic()
                            pending_raise_at = max(
                                now_ev + RAISE_DEBOUNCE_SECONDS,
                                last_raise_at + RAISE_MIN_INTERVAL_SECONDS,
                            )
                    continue
                if ev.type != GENERIC_EVENT:
                    continue
                cookie = ev.xcookie
                if int(cookie.extension) != int(guard.xi_opcode.value):
                    continue
                if not guard._x11.XGetEventData(guard.display, byref(cookie)):
                    continue
                try:
                    evtype = int(cookie.evtype)
                    if evtype == XI_HIERARCHY_CHANGED:
                        if not guard.sync_grabs_for_mode(guard.mode):
                            stopping = True
                            break
                        continue

                    if guard.mode != "watch":
                        # In confirm mode we only grab XTEST slaves to fence remote input.
                        continue

                    dev_ev = cast(cookie.data, POINTER(XIDeviceEventHeader)).contents
                    detail = int(dev_ev.detail)
                    now = time.monotonic()

                    if evtype == XI_KEY_PRESS:
                        if guard.caps_lock_keycode and detail == guard.caps_lock_keycode:
                            continue
                        _emit("local-input")
                    elif evtype == XI_BUTTON_PRESS:
                        if detail in (4, 5, 6, 7):
                            # X11 scroll wheel: trigger only on >= 30 points within 1 second.
                            scroll_events.append((now, SCROLL_POINTS_PER_TICK))
                            cutoff = now - SCROLL_WINDOW_SECONDS
                            while scroll_events and scroll_events[0][0] < cutoff:
                                scroll_events.popleft()
                            if sum(pts for _, pts in scroll_events) >= SCROLL_TRIGGER_POINTS:
                                scroll_events.clear()
                                _emit("local-input")
                        else:
                            _emit("local-input")
                    elif evtype == XI_MOTION:
                        if now - last_pointer_emit >= POINTER_NOTIFY_MIN_INTERVAL:
                            last_pointer_emit = now
                            _emit("pointer")
                finally:
                    guard._x11.XFreeEventData(guard.display, byref(cookie))
    finally:
        guard.close()
    return 0


def main() -> int:
    args = sys.argv[1:]
    if args == ["--check"]:
        return run_check()
    if args and args[0] == "--privacy-input":
        mask_windows: list[int] = []
        if len(args) == 3 and args[1] == "--mask-windows":
            try:
                mask_windows = _parse_mask_windows(args[2])
            except ValueError:
                return 2
        elif len(args) != 1:
            return 2
        return run_privacy_input(mask_windows)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
