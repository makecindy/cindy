#!/usr/bin/env python3
"""Live Xvfb integration test for cindy-linux-screenshot-snapshot.

Usage:
  DISPLAY=:98 XDG_SESSION_TYPE=x11 python3 x11-test.py /path/to/cindy-linux-screenshot-snapshot

Because Xvfb has no window manager, this harness creates real X11 windows and
explicitly sets EWMH properties (_NET_CLIENT_LIST_STACKING, _NET_WM_PID,
_NET_WM_STATE, _NET_WM_WINDOW_TYPE, _GTK_FRAME_EXTENTS) to verify stacking order,
CSD frame trimming, hidden/dock filtering, window-at occlusion/exclusion, and
real XTest button-5 scroll delivery & target re-verification.
"""

import ctypes
import json
import os
import subprocess
import sys
import time

XA_ATOM = 4
XA_CARDINAL = 6
XA_WINDOW = 33
PropModeReplace = 0
ButtonPress = 4
ButtonRelease = 5
ButtonPressMask = 1 << 2
ButtonReleaseMask = 1 << 3
KeyPressMask = 1 << 0
KeyReleaseMask = 1 << 1
KeyPress = 2
KeyRelease = 3


class XButtonEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("root", ctypes.c_ulong),
        ("subwindow", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("x", ctypes.c_int),
        ("y", ctypes.c_int),
        ("x_root", ctypes.c_int),
        ("y_root", ctypes.c_int),
        ("state", ctypes.c_uint),
        ("button", ctypes.c_uint),
        ("same_screen", ctypes.c_int),
    ]


class XEvent(ctypes.Union):
    _fields_ = [
        ("type", ctypes.c_int),
        ("xbutton", XButtonEvent),
        ("pad", ctypes.c_long * 24),
    ]


def load_x11():
    lib = ctypes.CDLL("libX11.so.6")
    lib.XOpenDisplay.argtypes = [ctypes.c_char_p]
    lib.XOpenDisplay.restype = ctypes.c_void_p
    lib.XCloseDisplay.argtypes = [ctypes.c_void_p]
    lib.XDefaultScreen.argtypes = [ctypes.c_void_p]
    lib.XDefaultScreen.restype = ctypes.c_int
    lib.XRootWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.XRootWindow.restype = ctypes.c_ulong
    lib.XCreateSimpleWindow.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
        ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_ulong,
    ]
    lib.XCreateSimpleWindow.restype = ctypes.c_ulong
    lib.XMapWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    lib.XSelectInput.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_long]
    lib.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    lib.XInternAtom.restype = ctypes.c_ulong
    lib.XChangeProperty.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong,
        ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_int,
    ]
    lib.XFlush.argtypes = [ctypes.c_void_p]
    lib.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.XPending.argtypes = [ctypes.c_void_p]
    lib.XPending.restype = ctypes.c_int
    lib.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.POINTER(XEvent)]
    lib.XWarpPointer.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong,
        ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint,
        ctypes.c_int, ctypes.c_int,
    ]
    lib.XQueryPointer.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong,
        ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong),
        ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
        ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
        ctypes.POINTER(ctypes.c_uint),
    ]
    lib.XQueryPointer.restype = ctypes.c_int
    lib.XDestroyWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    return lib


def set_ulong_prop(lib, dpy, win, prop, ptype, values):
    arr = (ctypes.c_ulong * len(values))(*values)
    lib.XChangeProperty(dpy, win, prop, ptype, 32, PropModeReplace, arr, len(values))


def send_req(proc, payload):
    proc.stdin.write((json.dumps(payload) + "\n").encode("utf-8"))
    proc.stdin.flush()
    line = proc.stdout.readline()
    if not line:
        raise RuntimeError(f"helper exited unexpectedly on request {payload}")
    return json.loads(line.decode("utf-8"))


def query_pointer(lib, dpy, root):
    r_ret = ctypes.c_ulong()
    c_ret = ctypes.c_ulong()
    rx = ctypes.c_int()
    ry = ctypes.c_int()
    wx = ctypes.c_int()
    wy = ctypes.c_int()
    mask = ctypes.c_uint()
    ok = lib.XQueryPointer(
        dpy, root, ctypes.byref(r_ret), ctypes.byref(c_ret),
        ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy),
        ctypes.byref(mask),
    )
    assert ok, "XQueryPointer failed"
    return rx.value, ry.value


def drain_button5(lib, dpy, target_win):
    presses = []
    releases = []
    lib.XSync(dpy, 0)
    ev = XEvent()
    while lib.XPending(dpy) > 0:
        lib.XNextEvent(dpy, ctypes.byref(ev))
        if ev.type == ButtonPress and ev.xbutton.window == target_win and ev.xbutton.button == 5:
            presses.append((ev.xbutton.x_root, ev.xbutton.y_root))
        elif ev.type == ButtonRelease and ev.xbutton.window == target_win and ev.xbutton.button == 5:
            releases.append((ev.xbutton.x_root, ev.xbutton.y_root))
    return presses, releases


def main():
    if len(sys.argv) != 2:
        print("usage: x11-test.py <helper-binary>", file=sys.stderr)
        return 2
    binary = sys.argv[1]

    # 1. Verify Wayland rejection before opening X11.
    wayland_env = dict(os.environ, WAYLAND_DISPLAY="wayland-0")
    res = subprocess.run([binary], env=wayland_env, stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
    assert res.returncode != 0, f"expected non-zero exit under WAYLAND_DISPLAY, got {res.returncode}"

    lib = load_x11()
    dpy = lib.XOpenDisplay(os.environ["DISPLAY"].encode("utf-8"))
    assert dpy, f"could not open DISPLAY={os.environ.get('DISPLAY')}"
    screen = lib.XDefaultScreen(dpy)
    root = lib.XRootWindow(dpy, screen)

    a_stacking = lib.XInternAtom(dpy, b"_NET_CLIENT_LIST_STACKING", 0)
    a_wm_pid = lib.XInternAtom(dpy, b"_NET_WM_PID", 0)
    a_wm_state = lib.XInternAtom(dpy, b"_NET_WM_STATE", 0)
    a_wm_state_hidden = lib.XInternAtom(dpy, b"_NET_WM_STATE_HIDDEN", 0)
    a_wm_type = lib.XInternAtom(dpy, b"_NET_WM_WINDOW_TYPE", 0)
    a_wm_type_dock = lib.XInternAtom(dpy, b"_NET_WM_WINDOW_TYPE_DOCK", 0)
    a_gtk_extents = lib.XInternAtom(dpy, b"_GTK_FRAME_EXTENTS", 0)

    # Create 5 windows:
    # - back_win: [50, 50, 550, 450], pid=1111 (listens for ButtonPress/Release)
    # - front_win: [200, 150, 500, 350], pid=2222, with CSD extents [10, 10, 5, 5] -> visible [210, 155, 490, 345]
    # - overlay_win: [0, 0, 1280, 800], pid=3333 (simulates Cindy overlay)
    # - hidden_win: [700, 10, 990, 300], _NET_WM_STATE_HIDDEN (must be excluded; placed
    #   outside back_win because bare Xvfb has no WM to unmap hidden windows)
    # - dock_win: [0, 0, 1280, 32], _NET_WM_WINDOW_TYPE_DOCK (must be excluded)
    back_win = lib.XCreateSimpleWindow(dpy, root, 50, 50, 500, 400, 0, 0, 0)
    front_win = lib.XCreateSimpleWindow(dpy, root, 200, 150, 300, 200, 0, 0, 0)
    overlay_win = lib.XCreateSimpleWindow(dpy, root, 0, 0, 1280, 800, 0, 0, 0)
    hidden_win = lib.XCreateSimpleWindow(dpy, root, 700, 10, 290, 290, 0, 0, 0)
    dock_win = lib.XCreateSimpleWindow(dpy, root, 0, 0, 1280, 32, 0, 0, 0)

    lib.XSelectInput(dpy, back_win, ButtonPressMask | ButtonReleaseMask)
    set_ulong_prop(lib, dpy, back_win, a_wm_pid, XA_CARDINAL, [1111])
    set_ulong_prop(lib, dpy, front_win, a_wm_pid, XA_CARDINAL, [2222])
    set_ulong_prop(lib, dpy, front_win, a_gtk_extents, XA_CARDINAL, [10, 10, 5, 5])
    set_ulong_prop(lib, dpy, overlay_win, a_wm_pid, XA_CARDINAL, [3333])
    set_ulong_prop(lib, dpy, hidden_win, a_wm_pid, XA_CARDINAL, [4444])
    set_ulong_prop(lib, dpy, hidden_win, a_wm_state, XA_ATOM, [a_wm_state_hidden])
    set_ulong_prop(lib, dpy, dock_win, a_wm_pid, XA_CARDINAL, [5555])
    set_ulong_prop(lib, dpy, dock_win, a_wm_type, XA_ATOM, [a_wm_type_dock])

    # Map back_win, front_win, hidden_win, dock_win (NOT overlay_win during scroll test so XTest reaches back_win!).
    # Note: keep overlay_win mapped ONLY for window-at/windows exclusion test, then unmap before XTest scroll
    # (in real Electron, setIgnoreMouseEvents(true) sets an empty XFixes input shape on the overlay).
    for w in (back_win, front_win, overlay_win, hidden_win, dock_win):
        lib.XMapWindow(dpy, w)
    # EWMH stacking is bottom-to-top: back -> hidden -> dock -> front -> overlay.
    set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win, overlay_win])
    lib.XSync(dpy, 0)

    proc = subprocess.Popen(
        [binary],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        # 2. Test `windows`: front-to-back order, CSD trimming, hidden & dock filtered.
        resp = send_req(proc, {"id": 1, "op": "windows"})
        assert resp["id"] == 1
        wins = resp["windows"]
        assert [w["hwnd"] for w in wins] == [overlay_win, front_win, back_win], f"unexpected windows: {wins}"
        assert wins[1] == {"hwnd": front_win, "pid": 2222, "rect": [210, 155, 490, 345]}, wins[1]
        assert wins[2] == {"hwnd": back_win, "pid": 1111, "rect": [50, 50, 550, 450]}, wins[2]

        # 3. Test `window-at`: exclusion skips overlay, overlap hits front, non-overlap hits back.
        r2 = send_req(proc, {"id": 2, "op": "window-at", "x": 250, "y": 200, "exclude": [overlay_win]})
        assert r2 == {"id": 2, "hwnd": front_win}, r2
        r3 = send_req(proc, {"id": 3, "op": "window-at", "x": 100, "y": 100, "exclude": [overlay_win]})
        assert r3 == {"id": 3, "hwnd": back_win}, r3
        # Unexcluded overlay acts as occluder.
        r4 = send_req(proc, {"id": 4, "op": "window-at", "x": 100, "y": 100, "exclude": []})
        assert r4 == {"id": 4, "hwnd": overlay_win}, r4

        # 4. Test `scroll-target`.
        r5 = send_req(proc, {"id": 5, "op": "scroll-target", "x": 100, "y": 100, "exclude": [overlay_win]})
        assert r5 == {"id": 5, "hwnd": back_win, "pid": 1111}, r5

        # Remove overlay window before live XTest wheel test so X server routes button-5 to back_win.
        lib.XDestroyWindow(dpy, overlay_win)
        set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win])
        lib.XWarpPointer(dpy, 0, root, 0, 0, 0, 0, 700, 600)
        lib.XSync(dpy, 0)
        drain_button5(lib, dpy, back_win)

        # 5. Test `scroll` delivery: delta=-80 -> 2 wheel clicks at (100, 100) + pointer restored to (700, 600).
        r6 = send_req(proc, {"id": 6, "op": "scroll", "hwnd": back_win, "pid": 1111, "x": 100, "y": 100, "delta": -80})
        assert r6 == {"id": 6, "ok": True}, r6
        time.sleep(0.05)
        presses, releases = drain_button5(lib, dpy, back_win)
        assert presses == [(100, 100), (100, 100)], f"expected 2 button-5 presses at (100,100), got {presses}"
        assert releases == [(100, 100), (100, 100)], f"expected 2 button-5 releases at (100,100), got {releases}"
        px, py = query_pointer(lib, dpy, root)
        assert (px, py) == (700, 600), f"pointer not restored: {(px, py)}"

        # 6. Test `scroll` fail-closed when occluded by front_win, wrong pid, or out-of-bounds delta.
        r7 = send_req(proc, {"id": 7, "op": "scroll", "hwnd": back_win, "pid": 1111, "x": 250, "y": 200, "delta": -40})
        assert r7 == {"id": 7, "ok": False}, r7
        r8 = send_req(proc, {"id": 8, "op": "scroll", "hwnd": back_win, "pid": 9999, "x": 100, "y": 100, "delta": -40})
        assert r8 == {"id": 8, "ok": False}, r8
        r9 = send_req(proc, {"id": 9, "op": "scroll", "hwnd": back_win, "pid": 1111, "x": 100, "y": 100, "delta": -121})
        assert r9 == {"id": 9, "ok": False}, r9
        r10 = send_req(proc, {"id": 10, "op": "scroll", "hwnd": back_win, "pid": 1111, "x": 100, "y": 100, "delta": 0})
        assert r10 == {"id": 10, "ok": False}, r10
        presses2, _ = drain_button5(lib, dpy, back_win)
        assert presses2 == [], f"rejected scroll must not deliver events, got {presses2}"

        # 7. Test `elements` and unknown op.
        r11 = send_req(proc, {"id": 11, "op": "elements", "hwnd": back_win, "x": 100, "y": 100})
        assert r11 == {"id": 11, "rects": []}, r11
        r12 = send_req(proc, {"id": 12, "op": "unknown-thing"})
        assert r12 == {"id": 12, "error": "unknown-op"}, r12

        print("x11-test: ok (windows, window-at, scroll-target, XTest scroll + occlusion/bounds fail-closed)")
        return 0
    finally:
        proc.stdin.close()
        proc.wait(timeout=5)
        for w in (back_win, front_win, hidden_win, dock_win):
            lib.XDestroyWindow(dpy, w)
        lib.XCloseDisplay(dpy)


if __name__ == "__main__":
    raise SystemExit(main())
