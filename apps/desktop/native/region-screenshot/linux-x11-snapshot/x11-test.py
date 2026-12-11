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
CWOverrideRedirect = 1 << 9


class XSetWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("background_pixmap", ctypes.c_ulong),
        ("background_pixel", ctypes.c_ulong),
        ("border_pixmap", ctypes.c_ulong),
        ("border_pixel", ctypes.c_ulong),
        ("bit_gravity", ctypes.c_int),
        ("win_gravity", ctypes.c_int),
        ("backing_store", ctypes.c_int),
        ("backing_planes", ctypes.c_ulong),
        ("backing_pixel", ctypes.c_ulong),
        ("save_under", ctypes.c_int),
        ("event_mask", ctypes.c_long),
        ("do_not_propagate_mask", ctypes.c_long),
        ("override_redirect", ctypes.c_int),
        ("colormap", ctypes.c_ulong),
        ("cursor", ctypes.c_ulong),
    ]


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
    lib.XChangeWindowAttributes.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.POINTER(XSetWindowAttributes),
    ]
    return lib


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            raise AssertionError(f"EOF after {len(buf)}/{n} bytes")
        buf.extend(chunk)
    return bytes(buf)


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

    wayland_env = dict(os.environ, WAYLAND_DISPLAY="wayland-0")
    res = subprocess.run([binary], env=wayland_env, stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
    assert res.returncode != 0, f"expected non-zero exit under WAYLAND_DISPLAY, got {res.returncode}"

    lib = load_x11()
    dpy = lib.XOpenDisplay(os.environ["DISPLAY"].encode("utf-8"))
    assert dpy, f"could not open DISPLAY={os.environ.get('DISPLAY')}"
    screen = lib.XDefaultScreen(dpy)
    root = lib.XRootWindow(dpy, screen)
    lib.XDisplayWidth.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.XDisplayWidth.restype = ctypes.c_int
    root_width = lib.XDisplayWidth(dpy, screen)

    a_stacking = lib.XInternAtom(dpy, b"_NET_CLIENT_LIST_STACKING", 0)
    a_wm_pid = lib.XInternAtom(dpy, b"_NET_WM_PID", 0)
    a_wm_state = lib.XInternAtom(dpy, b"_NET_WM_STATE", 0)
    a_wm_state_hidden = lib.XInternAtom(dpy, b"_NET_WM_STATE_HIDDEN", 0)
    a_wm_type = lib.XInternAtom(dpy, b"_NET_WM_WINDOW_TYPE", 0)
    a_wm_type_dock = lib.XInternAtom(dpy, b"_NET_WM_WINDOW_TYPE_DOCK", 0)
    a_gtk_extents = lib.XInternAtom(dpy, b"_GTK_FRAME_EXTENTS", 0)

    back_win = lib.XCreateSimpleWindow(dpy, root, 50, 50, 500, 400, 0, 0, 0x112233)
    front_win = lib.XCreateSimpleWindow(dpy, root, 200, 150, 300, 200, 0, 0, 0x336699)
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

    for w in (back_win, front_win, overlay_win, hidden_win, dock_win):
        lib.XMapWindow(dpy, w)
    set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win, overlay_win])
    lib.XSync(dpy, 0)

    proc = subprocess.Popen(
        [binary],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        resp = send_req(proc, {"id": 1, "op": "windows"})
        assert resp["id"] == 1
        wins = resp["windows"]
        assert [w["hwnd"] for w in wins] == [overlay_win, front_win, back_win], f"unexpected windows: {wins}"
        assert wins[1] == {"hwnd": front_win, "pid": 2222, "rect": [210, 155, 490, 345]}, wins[1]
        assert wins[2] == {"hwnd": back_win, "pid": 1111, "rect": [50, 50, 550, 450]}, wins[2]

        r2 = send_req(proc, {"id": 2, "op": "window-at", "x": 250, "y": 200, "exclude": [overlay_win]})
        assert r2 == {"id": 2, "hwnd": front_win}, r2
        r3 = send_req(proc, {"id": 3, "op": "window-at", "x": 100, "y": 100, "exclude": [overlay_win]})
        assert r3 == {"id": 3, "hwnd": back_win}, r3
        r4 = send_req(proc, {"id": 4, "op": "window-at", "x": 100, "y": 100, "exclude": []})
        assert r4 == {"id": 4, "hwnd": overlay_win}, r4

        r5 = send_req(proc, {"id": 5, "op": "scroll-target", "x": 100, "y": 100, "exclude": [overlay_win]})
        assert r5 == {"id": 5, "hwnd": back_win, "pid": 1111}, r5

        lib.XDestroyWindow(dpy, overlay_win)
        set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win])
        lib.XWarpPointer(dpy, 0, root, 0, 0, 0, 0, 700, 600)
        lib.XSync(dpy, 0)
        drain_button5(lib, dpy, back_win)

        r6 = send_req(proc, {"id": 6, "op": "scroll", "hwnd": back_win, "pid": 1111, "x": 100, "y": 100, "delta": -80})
        assert r6 == {"id": 6, "ok": True}, r6
        time.sleep(0.05)
        presses, releases = drain_button5(lib, dpy, back_win)
        assert presses == [(100, 100), (100, 100)], f"expected 2 button-5 presses at (100,100), got {presses}"
        assert releases == [(100, 100), (100, 100)], f"expected 2 button-5 releases at (100,100), got {releases}"
        px, py = query_pointer(lib, dpy, root)
        assert (px, py) == (700, 600), f"pointer not restored: {(px, py)}"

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

        r11 = send_req(proc, {"id": 11, "op": "elements", "hwnd": back_win, "x": 100, "y": 100})
        assert r11 == {"id": 11, "rects": []}, r11
        r12 = send_req(proc, {"id": 12, "op": "unknown-thing"})
        assert r12 == {"id": 12, "error": "unknown-op"}, r12

        dock_cover = lib.XCreateSimpleWindow(dpy, root, 60, 60, 120, 120, 0, 0, 0)
        lib.XSelectInput(dpy, dock_cover, ButtonPressMask | ButtonReleaseMask)
        set_ulong_prop(lib, dpy, dock_cover, a_wm_pid, XA_CARDINAL, [7777])
        set_ulong_prop(lib, dpy, dock_cover, a_wm_type, XA_ATOM, [a_wm_type_dock])
        lib.XMapWindow(dpy, dock_cover)
        set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win, dock_cover])
        lib.XSync(dpy, 0)
        try:
            r_dock_wins = send_req(proc, {"id": 13, "op": "windows"})
            assert dock_cover not in [w["hwnd"] for w in r_dock_wins["windows"]], r_dock_wins
            r_dock_st = send_req(proc, {"id": 14, "op": "scroll-target", "x": 100, "y": 100})
            assert r_dock_st == {"id": 14, "ok": False}, r_dock_st
            r_dock_sc = send_req(proc, {"id": 15, "op": "scroll", "hwnd": back_win, "pid": 1111, "x": 100, "y": 100, "delta": -40})
            assert r_dock_sc == {"id": 15, "ok": False}, r_dock_sc
            time.sleep(0.03)
            dock_presses, _ = drain_button5(lib, dpy, dock_cover)
            back_presses, _ = drain_button5(lib, dpy, back_win)
            assert dock_presses == [] and back_presses == [], (dock_presses, back_presses)
        finally:
            lib.XDestroyWindow(dpy, dock_cover)
            set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win])
            lib.XSync(dpy, 0)

        popup_menu = lib.XCreateSimpleWindow(dpy, root, 60, 60, 120, 120, 0, 0, 0)
        swa = XSetWindowAttributes()
        swa.override_redirect = 1
        lib.XChangeWindowAttributes(dpy, popup_menu, CWOverrideRedirect, ctypes.byref(swa))
        lib.XSelectInput(dpy, popup_menu, ButtonPressMask | ButtonReleaseMask)
        lib.XMapWindow(dpy, popup_menu)
        lib.XSync(dpy, 0)
        try:
            r_pop_wa = send_req(proc, {"id": 16, "op": "window-at", "x": 100, "y": 100})
            assert r_pop_wa == {"id": 16, "hwnd": 0}, r_pop_wa
            r_pop_st = send_req(proc, {"id": 17, "op": "scroll-target", "x": 100, "y": 100})
            assert r_pop_st == {"id": 17, "ok": False}, r_pop_st
            r_pop_sc = send_req(proc, {"id": 18, "op": "scroll", "hwnd": back_win, "pid": 1111, "x": 100, "y": 100, "delta": -40})
            assert r_pop_sc == {"id": 18, "ok": False}, r_pop_sc
            time.sleep(0.03)
            pop_presses, _ = drain_button5(lib, dpy, popup_menu)
            back_presses2, _ = drain_button5(lib, dpy, back_win)
            assert pop_presses == [] and back_presses2 == [], (pop_presses, back_presses2)
        finally:
            lib.XDestroyWindow(dpy, popup_menu)
            lib.XSync(dpy, 0)

        a_net_frame_extents = lib.XInternAtom(dpy, b"_NET_FRAME_EXTENTS", 0)
        behind_ssd = lib.XCreateSimpleWindow(dpy, root, 580, 80, 400, 320, 0, 0, 0)
        set_ulong_prop(lib, dpy, behind_ssd, a_wm_pid, XA_CARDINAL, [8800])
        ssd_frame = lib.XCreateSimpleWindow(dpy, root, 600, 100, 320, 260, 0, 0, 0)
        ssd_client = lib.XCreateSimpleWindow(dpy, ssd_frame, 4, 30, 312, 226, 0, 0, 0)
        lib.XSelectInput(dpy, ssd_client, ButtonPressMask | ButtonReleaseMask)
        set_ulong_prop(lib, dpy, ssd_client, a_wm_pid, XA_CARDINAL, [8801])
        set_ulong_prop(lib, dpy, ssd_client, a_net_frame_extents, XA_CARDINAL, [4, 4, 30, 4])

        ssd_frame2 = lib.XCreateSimpleWindow(dpy, root, 950, 100, 200, 180, 0, 0, 0)
        ssd_client2 = lib.XCreateSimpleWindow(dpy, ssd_frame2, 2, 24, 196, 154, 0, 0, 0)
        set_ulong_prop(lib, dpy, ssd_client2, a_wm_pid, XA_CARDINAL, [8802])

        for w in (behind_ssd, ssd_frame, ssd_client, ssd_frame2, ssd_client2):
            lib.XMapWindow(dpy, w)
        set_ulong_prop(
            lib, dpy, root, a_stacking, XA_WINDOW,
            [back_win, hidden_win, dock_win, front_win, behind_ssd, ssd_client, ssd_client2],
        )
        lib.XSync(dpy, 0)
        try:
            r_ssd_wins = send_req(proc, {"id": 19, "op": "windows"})
            by_hwnd = {w["hwnd"]: w for w in r_ssd_wins["windows"]}
            assert by_hwnd[ssd_client] == {"hwnd": ssd_client, "pid": 8801, "rect": [600, 100, 920, 360]}, by_hwnd.get(ssd_client)
            assert by_hwnd[ssd_client2] == {"hwnd": ssd_client2, "pid": 8802, "rect": [950, 100, 1150, 280]}, by_hwnd.get(ssd_client2)
            r_tb_wa = send_req(proc, {"id": 20, "op": "window-at", "x": 700, "y": 112})
            assert r_tb_wa == {"id": 20, "hwnd": ssd_client}, r_tb_wa
            r_tb_st = send_req(proc, {"id": 21, "op": "scroll-target", "x": 700, "y": 112})
            assert r_tb_st == {"id": 21, "ok": False}, r_tb_st
            r_tb_sc = send_req(proc, {"id": 22, "op": "scroll", "hwnd": ssd_client, "pid": 8801, "x": 700, "y": 112, "delta": -40})
            assert r_tb_sc == {"id": 22, "ok": False}, r_tb_sc
            r_cl_st = send_req(proc, {"id": 23, "op": "scroll-target", "x": 700, "y": 200})
            assert r_cl_st == {"id": 23, "hwnd": ssd_client, "pid": 8801}, r_cl_st
            drain_button5(lib, dpy, ssd_client)
            r_cl_sc = send_req(proc, {"id": 24, "op": "scroll", "hwnd": ssd_client, "pid": 8801, "x": 700, "y": 200, "delta": -40})
            assert r_cl_sc == {"id": 24, "ok": True}, r_cl_sc
            time.sleep(0.05)
            ssd_presses, _ = drain_button5(lib, dpy, ssd_client)
            assert ssd_presses == [(700, 200)], f"expected button-5 on ssd_client, got {ssd_presses}"
        finally:
            for w in (ssd_client2, ssd_frame2, ssd_client, ssd_frame, behind_ssd):
                lib.XDestroyWindow(dpy, w)
            set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win])
            lib.XSync(dpy, 0)

        shared = lib.XCreateSimpleWindow(dpy, root, 0, 400, 600, 400, 0, 0, 0)
        shared_client = lib.XCreateSimpleWindow(dpy, shared, 50, 50, 300, 250, 0, 0, 0)
        set_ulong_prop(lib, dpy, shared_client, a_wm_pid, XA_CARDINAL, [9901])
        shared_overlay = lib.XCreateSimpleWindow(dpy, shared, 0, 0, 600, 400, 0, 0, 0)
        framed_under = lib.XCreateSimpleWindow(dpy, root, 700, 450, 300, 250, 0, 0, 0)
        set_ulong_prop(lib, dpy, framed_under, a_wm_pid, XA_CARDINAL, [9902])
        overlay_frame = lib.XCreateSimpleWindow(dpy, root, 650, 400, 500, 380, 0, 0, 0)
        framed_overlay = lib.XCreateSimpleWindow(dpy, overlay_frame, 0, 0, 500, 380, 0, 0, 0)
        for w in (shared, shared_client, shared_overlay, framed_under, overlay_frame, framed_overlay):
            lib.XMapWindow(dpy, w)
        set_ulong_prop(
            lib, dpy, root, a_stacking, XA_WINDOW,
            [back_win, hidden_win, dock_win, front_win, shared_client, framed_under],
        )
        lib.XSync(dpy, 0)
        try:
            r_shared = send_req(proc, {"id": 25, "op": "scroll-target", "x": 150, "y": 550, "exclude": [shared_overlay]})
            assert r_shared == {"id": 25, "hwnd": shared_client, "pid": 9901}, r_shared
            r_framed = send_req(proc, {"id": 26, "op": "scroll-target", "x": 800, "y": 550, "exclude": [framed_overlay]})
            assert r_framed == {"id": 26, "hwnd": framed_under, "pid": 9902}, r_framed
        finally:
            for w in (framed_overlay, overlay_frame, framed_under, shared_overlay, shared_client, shared):
                lib.XDestroyWindow(dpy, w)
            set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win])
            lib.XSync(dpy, 0)

        vroot = lib.XCreateSimpleWindow(dpy, root, 0, 460, 1280, 340, 0, 0, 0)
        vframe_a = lib.XCreateSimpleWindow(dpy, vroot, 50, 10, 300, 250, 0, 0, 0)
        vclient_a = lib.XCreateSimpleWindow(dpy, vframe_a, 4, 30, 292, 216, 0, 0, 0)
        vframe_b = lib.XCreateSimpleWindow(dpy, vroot, 700, 10, 300, 250, 0, 0, 0)
        vclient_b = lib.XCreateSimpleWindow(dpy, vframe_b, 4, 30, 292, 216, 0, 0, 0)
        for client, pid in ((vclient_a, 9911), (vclient_b, 9912)):
            set_ulong_prop(lib, dpy, client, a_wm_pid, XA_CARDINAL, [pid])
            set_ulong_prop(lib, dpy, client, a_net_frame_extents, XA_CARDINAL, [4, 4, 30, 4])
        for w in (vroot, vframe_a, vclient_a, vframe_b, vclient_b):
            lib.XMapWindow(dpy, w)
        set_ulong_prop(
            lib, dpy, root, a_stacking, XA_WINDOW,
            [back_win, hidden_win, dock_win, front_win, vclient_a, vclient_b],
        )
        lib.XSync(dpy, 0)
        try:
            r_vt = send_req(proc, {"id": 27, "op": "window-at", "x": 150, "y": 480})
            assert r_vt == {"id": 27, "hwnd": vclient_a}, r_vt
            r_vt_st = send_req(proc, {"id": 28, "op": "scroll-target", "x": 150, "y": 480})
            assert r_vt_st == {"id": 28, "ok": False}, r_vt_st
            r_vc_st = send_req(proc, {"id": 29, "op": "scroll-target", "x": 800, "y": 600})
            assert r_vc_st == {"id": 29, "hwnd": vclient_b, "pid": 9912}, r_vc_st
        finally:
            for w in (vclient_b, vframe_b, vclient_a, vframe_a, vroot):
                lib.XDestroyWindow(dpy, w)
            set_ulong_prop(lib, dpy, root, a_stacking, XA_WINDOW, [back_win, hidden_win, dock_win, front_win])
            lib.XSync(dpy, 0)

        r30 = send_req(proc, {"id": 30, "op": "keys"})
        assert r30 == {"id": 30, "keys": None}, r30

        r33 = send_req(proc, {
            "id": 33, "op": "frame", "x": 220, "y": 170, "width": 20, "height": 10,
            "edge": 1920, "encoding": "bgra",
        })
        assert r33 == {"id": 33, "width": 20, "height": 10, "encoding": "bgra", "byteLength": 800}, r33
        pixels33 = read_exact(proc.stdout, 800)
        assert pixels33[:4] == b"\x99\x66\x33\xff", f"unexpected first pixel: {pixels33[:4].hex()}"
        assert pixels33[-4:] == b"\x99\x66\x33\xff", f"unexpected last pixel: {pixels33[-4:].hex()}"

        r34 = send_req(proc, {
            "id": 34, "op": "frame", "x": 220, "y": 170, "width": 64, "height": 32,
            "edge": 32, "encoding": "bgra",
        })
        assert r34 == {"id": 34, "width": 32, "height": 16, "encoding": "bgra", "byteLength": 2048}, r34
        pixels34 = read_exact(proc.stdout, 2048)
        assert pixels34[:4] == b"\x99\x66\x33\xff", f"unexpected scaled pixel: {pixels34[:4].hex()}"

        r34b = send_req(proc, {
            "id": 35, "op": "frame", "x": 220, "y": 170, "width": 65, "height": 33,
            "edge": 1920, "encoding": "bgra", "even": True,
        })
        assert r34b == {"id": 35, "width": 64, "height": 32, "encoding": "bgra", "byteLength": 8192}, r34b
        pixels34b = read_exact(proc.stdout, 8192)
        assert pixels34b[:4] == b"\x99\x66\x33\xff", f"unexpected even pixel: {pixels34b[:4].hex()}"

        r34c = send_req(proc, {
            "id": 36, "op": "frame", "x": 220, "y": 170, "width": 65, "height": 33,
            "edge": 33, "encoding": "bgra", "even": True,
        })
        assert r34c == {"id": 36, "width": 32, "height": 16, "encoding": "bgra", "byteLength": 2048}, r34c
        pixels34c = read_exact(proc.stdout, 2048)
        assert pixels34c[:4] == b"\x99\x66\x33\xff", f"unexpected scaled even pixel: {pixels34c[:4].hex()}"

        r34d = send_req(proc, {
            "id": 37, "op": "frame", "x": 220, "y": 170, "width": 65, "height": 33,
            "edge": 1920, "encoding": "bgra",
        })
        assert r34d == {"id": 37, "width": 65, "height": 33, "encoding": "bgra", "byteLength": 8580}, r34d
        pixels34d = read_exact(proc.stdout, 8580)
        assert pixels34d[:4] == b"\x99\x66\x33\xff", f"unexpected odd scroll pixel: {pixels34d[:4].hex()}"

        r35 = send_req(proc, {
            "id": 38, "op": "frame", "x": root_width - 10, "y": 0, "width": 50, "height": 50,
            "edge": 1920, "encoding": "bgra",
        })
        assert r35 == {"id": 38, "error": "capture-unavailable"}, r35

        r36 = send_req(proc, {"id": 39, "op": "windows"})
        assert r36["id"] == 39 and isinstance(r36.get("windows"), list), r36

        print("x11-test: ok (windows, window-at, scroll-target, XTest scroll + dock/popup occlusion + SSD frame + overlay exclusion + virtual root frames + BGRA frame)")
        return 0
    finally:
        proc.stdin.close()
        proc.wait(timeout=5)
        for w in (back_win, front_win, hidden_win, dock_win):
            lib.XDestroyWindow(dpy, w)
        lib.XCloseDisplay(dpy)


if __name__ == "__main__":
    raise SystemExit(main())
