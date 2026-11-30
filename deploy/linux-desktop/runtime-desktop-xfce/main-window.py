"""Cindy's main window on the cloud desktop.

  activate       show the window: un-minimize, raise and focus it. The panel's and the menu's
                 Cindy entry run this: the instance wrapper already runs Cindy, and a second
                 copy must not start.
  maximize-once  maximize the window the first time a home starts this desktop. Cindy saves
                 its own window state, so a size the user picks later stays.

The main window is the first normal, non-transient window of class "cindy" in the window
manager's client list, which is in mapping order; Cindy maps its main window first.
"""
import ctypes
import pathlib
import sys
import time

MAXIMIZED = {'_NET_WM_STATE_MAXIMIZED_VERT', '_NET_WM_STATE_MAXIMIZED_HORZ'}


def choose(windows):
    """The main window from (window, classes, types, transient, states) rows in client-list order."""
    for window, classes, types, transient, states in windows:
        if transient or '_NET_WM_STATE_SKIP_TASKBAR' in states:
            continue
        if types and '_NET_WM_WINDOW_TYPE_NORMAL' not in types:
            continue
        if 'cindy' in {name.lower() for name in classes}:
            return window
    return None


class ClientMessage(ctypes.Structure):
    _fields_ = [('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),
                ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('message_type', ctypes.c_ulong),
                ('format', ctypes.c_int), ('data', ctypes.c_long * 5)]


class Event(ctypes.Union):
    _fields_ = [('xclient', ClientMessage), ('pad', ctypes.c_long * 24)]


ERROR_HANDLER = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)


class Display:
    """The few Xlib calls needed here, through ctypes: python3-xlib is not installed."""

    def __init__(self):
        x = self.x = ctypes.CDLL('libX11.so.6')
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x.XSetErrorHandler.restype = ctypes.c_void_p
        x.XSetErrorHandler.argtypes = [ERROR_HANDLER]
        x.XDefaultRootWindow.restype = ctypes.c_ulong
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x.XInternAtom.restype = ctypes.c_ulong
        x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x.XGetAtomName.restype = ctypes.c_void_p
        x.XGetAtomName.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XGetWindowProperty.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int,
            ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p)]
        x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
        x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x.XFree.argtypes = [ctypes.c_void_p]
        # A window can close between listing and reading it. Xlib's default handler would
        # end the process on that error; ignore it instead.
        self.handler = ERROR_HANDLER(lambda display, error: 0)
        x.XSetErrorHandler(self.handler)
        self.display = x.XOpenDisplay(None)
        if not self.display:
            raise SystemExit('DISPLAY_UNAVAILABLE')
        self.root = x.XDefaultRootWindow(self.display)
        self.atoms = {}

    def atom(self, name):
        if name not in self.atoms:
            self.atoms[name] = self.x.XInternAtom(self.display, name.encode(), 0)
        return self.atoms[name]

    def atom_name(self, atom):
        pointer = self.x.XGetAtomName(self.display, atom)
        if not pointer:
            return ''
        try:
            return ctypes.string_at(pointer).decode()
        finally:
            self.x.XFree(pointer)

    def property(self, window, name):
        """A 32-bit property as a list of ints, an 8-bit one as bytes, otherwise None."""
        kind, size, count, rest, data = (ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(),
                                         ctypes.c_ulong(), ctypes.c_void_p())
        status = self.x.XGetWindowProperty(self.display, window, self.atom(name), 0, 4096, 0, 0,
                                           ctypes.byref(kind), ctypes.byref(size), ctypes.byref(count),
                                           ctypes.byref(rest), ctypes.byref(data))
        if status != 0 or not data.value:
            return None
        try:
            if size.value == 32:  # Xlib hands out 32-bit items as C longs.
                return list((ctypes.c_ulong * count.value).from_address(data.value))
            if size.value == 8:
                return ctypes.string_at(data.value, count.value)
            return None
        finally:
            self.x.XFree(data)

    def states(self, window):
        return {self.atom_name(atom) for atom in self.property(window, '_NET_WM_STATE') or []}

    def windows(self):
        rows = []
        for window in self.property(self.root, '_NET_CLIENT_LIST') or []:
            classes = [part.decode(errors='replace')
                       for part in (self.property(window, 'WM_CLASS') or b'').split(b'\0') if part]
            types = {self.atom_name(atom) for atom in self.property(window, '_NET_WM_WINDOW_TYPE') or []}
            transient = any(self.property(window, 'WM_TRANSIENT_FOR') or [])
            rows.append((window, classes, types, transient, self.states(window)))
        return rows

    def message(self, window, kind, *data):
        """Ask the window manager to change the window (an EWMH client message)."""
        event = Event()
        event.xclient.type = 33  # ClientMessage
        event.xclient.send_event = 1
        event.xclient.display = self.display
        event.xclient.window = window
        event.xclient.message_type = self.atom(kind)
        event.xclient.format = 32
        for index, value in enumerate(data):
            event.xclient.data[index] = value
        redirect = (1 << 20) | (1 << 19)  # SubstructureRedirectMask | SubstructureNotifyMask
        self.x.XSendEvent(self.display, self.root, 0, redirect, ctypes.byref(event))
        self.x.XSync(self.display, 0)


def activate(display):
    window = choose(display.windows())
    if window is not None:
        # Source 2 marks a request on the user's behalf, as from a taskbar: the window
        # manager un-minimizes, raises and focuses the window.
        display.message(window, '_NET_ACTIVE_WINDOW', 2, 0, 0)


def maximize_once(display, marker, wait=300, settle=3, sleep=time.sleep, clock=time.monotonic):
    if marker.exists():
        return
    deadline = clock() + wait
    window = choose(display.windows())
    while window is None:
        if clock() > deadline:
            return  # Cindy did not show its window; the next start tries again.
        sleep(1)
        window = choose(display.windows())
    sleep(settle)  # Cindy restores its saved size and state right after showing the window.
    for _ in range(5):
        if MAXIMIZED <= display.states(window):
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text('Cindy main window maximized once by the cloud desktop\n')
            return
        display.message(window, '_NET_WM_STATE', 1, display.atom('_NET_WM_STATE_MAXIMIZED_VERT'),
                        display.atom('_NET_WM_STATE_MAXIMIZED_HORZ'), 2, 0)
        sleep(1)


def main(argv):
    if argv[1:] not in (['activate'], ['maximize-once']):
        raise SystemExit(__doc__)
    display = Display()
    if argv[1] == 'activate':
        activate(display)
    else:
        maximize_once(display, pathlib.Path.home() / '.config/cindy-desktop/cindy-maximized-v1')


if __name__ == '__main__':
    main(sys.argv)
