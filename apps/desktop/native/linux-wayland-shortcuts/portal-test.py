#!/usr/bin/env python3
"""Private dbus-daemon integration test for global-shortcuts-portal.py."""

import json
import os
import select
import subprocess
import sys
import threading
import time

import gi

gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gio, GLib

PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
PORTAL_IFACE = "org.freedesktop.portal.GlobalShortcuts"
REQUEST_IFACE = "org.freedesktop.portal.Request"
SESSION_IFACE = "org.freedesktop.portal.Session"

MOCK_XML_V1 = """
<node>
  <interface name="org.freedesktop.portal.GlobalShortcuts">
    <property name="version" type="u" access="read"/>
    <method name="CreateSession">
      <arg type="a{sv}" name="options" direction="in"/>
      <arg type="o" name="handle" direction="out"/>
    </method>
    <method name="ListShortcuts">
      <arg type="o" name="session_handle" direction="in"/>
      <arg type="a{sv}" name="options" direction="in"/>
      <arg type="o" name="handle" direction="out"/>
    </method>
    <method name="BindShortcuts">
      <arg type="o" name="session_handle" direction="in"/>
      <arg type="a(sa{sv})" name="shortcuts" direction="in"/>
      <arg type="s" name="parent_window" direction="in"/>
      <arg type="a{sv}" name="options" direction="in"/>
      <arg type="o" name="handle" direction="out"/>
    </method>
    <signal name="Activated">
      <arg type="o" name="session_handle"/>
      <arg type="s" name="shortcut_id"/>
      <arg type="t" name="timestamp"/>
      <arg type="a{sv}" name="options"/>
    </signal>
    <signal name="Deactivated">
      <arg type="o" name="session_handle"/>
      <arg type="s" name="shortcut_id"/>
      <arg type="t" name="timestamp"/>
      <arg type="a{sv}" name="options"/>
    </signal>
    <signal name="ShortcutsChanged">
      <arg type="o" name="session_handle"/>
      <arg type="a(sa{sv})" name="shortcuts"/>
    </signal>
  </interface>
</node>
"""

MOCK_XML_V2 = """
<node>
  <interface name="org.freedesktop.portal.GlobalShortcuts">
    <property name="version" type="u" access="read"/>
    <method name="CreateSession">
      <arg type="a{sv}" name="options" direction="in"/>
      <arg type="o" name="handle" direction="out"/>
    </method>
    <method name="ListShortcuts">
      <arg type="o" name="session_handle" direction="in"/>
      <arg type="a{sv}" name="options" direction="in"/>
      <arg type="o" name="handle" direction="out"/>
    </method>
    <method name="BindShortcuts">
      <arg type="o" name="session_handle" direction="in"/>
      <arg type="a(sa{sv})" name="shortcuts" direction="in"/>
      <arg type="s" name="parent_window" direction="in"/>
      <arg type="a{sv}" name="options" direction="in"/>
      <arg type="o" name="handle" direction="out"/>
    </method>
    <method name="ConfigureShortcuts">
      <arg type="o" name="session_handle" direction="in"/>
      <arg type="s" name="parent_window" direction="in"/>
      <arg type="a{sv}" name="options" direction="in"/>
    </method>
    <signal name="Activated">
      <arg type="o" name="session_handle"/>
      <arg type="s" name="shortcut_id"/>
      <arg type="t" name="timestamp"/>
      <arg type="a{sv}" name="options"/>
    </signal>
    <signal name="Deactivated">
      <arg type="o" name="session_handle"/>
      <arg type="s" name="shortcut_id"/>
      <arg type="t" name="timestamp"/>
      <arg type="a{sv}" name="options"/>
    </signal>
    <signal name="ShortcutsChanged">
      <arg type="o" name="session_handle"/>
      <arg type="a(sa{sv})" name="shortcuts"/>
    </signal>
  </interface>
</node>
"""

MOCK_XML_NO_GS = """
<node>
  <interface name="org.freedesktop.portal.Settings">
    <property name="version" type="u" access="read"/>
  </interface>
</node>
"""

SESSION_XML = """
<node>
  <interface name="org.freedesktop.portal.Session">
    <method name="Close"/>
    <signal name="Closed">
      <arg type="a{sv}" name="details"/>
    </signal>
  </interface>
</node>
"""

REQUEST_XML = """
<node>
  <interface name="org.freedesktop.portal.Request">
    <method name="Close"/>
  </interface>
</node>
"""


def sanitize_sender(sender):
    return sender.lstrip(":").replace(".", "_")


class MockPortalServer:
    def __init__(
        self,
        expose_global_shortcuts=True,
        version=1,
        initial_shortcuts=None,
        reject_second_bind_per_session=False,
        hold_bind=False,
    ):
        self.expose_global_shortcuts = expose_global_shortcuts
        self.version = version
        self.reject_second_bind_per_session = reject_second_bind_per_session
        self.hold_bind = hold_bind
        self.loop = GLib.MainLoop()
        self.bus = None
        self.owner_id = None
        self.reg_ids = []
        self.ready_event = threading.Event()
        self.session_handle = None
        self.session_handles = []
        self.bound_sessions = set()
        self.session_closed = threading.Event()
        self.closed_sessions = []
        self.request_closed = threading.Event()
        self.bind_calls = 0
        self.configure_calls = 0
        self.bound_shortcuts = list(initial_shortcuts or [])

    def start(self):
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        assert self.ready_event.wait(timeout=5), "mock portal failed to acquire bus name"

    def stop(self):
        def _stop():
            for rid in self.reg_ids:
                try:
                    self.bus.unregister_object(rid)
                except Exception:
                    pass
            self.reg_ids.clear()
            if self.owner_id is not None:
                Gio.bus_unown_name(self.owner_id)
                self.owner_id = None
            if self.loop.is_running():
                self.loop.quit()
            return False

        GLib.idle_add(_stop)
        self.thread.join(timeout=5)

    def drop_bus_name(self):
        done = threading.Event()

        def _drop():
            if self.owner_id is not None:
                Gio.bus_unown_name(self.owner_id)
                self.owner_id = None
            done.set()
            return False

        GLib.idle_add(_drop)
        assert done.wait(timeout=5)

    def _run(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        if not self.expose_global_shortcuts:
            xml = MOCK_XML_NO_GS
        elif self.version >= 2:
            xml = MOCK_XML_V2
        else:
            xml = MOCK_XML_V1
        node_info = Gio.DBusNodeInfo.new_for_xml(xml)
        rid = self.bus.register_object(
            PORTAL_PATH,
            node_info.interfaces[0],
            self._on_method_call,
            self._on_get_property,
            None,
        )
        self.reg_ids.append(rid)

        def on_acquired(_conn, _name):
            self.ready_event.set()

        self.owner_id = Gio.bus_own_name_on_connection(
            self.bus,
            PORTAL_BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            on_acquired,
            None,
        )
        self.loop.run()

    def _on_get_property(self, _conn, _sender, _path, iface, prop):
        if iface == PORTAL_IFACE and prop == "version":
            return GLib.Variant("u", self.version)
        if iface == "org.freedesktop.portal.Settings" and prop == "version":
            return GLib.Variant("u", 1)
        return None

    def _emit_response(self, req_path, code, results_dict):
        def _send():
            self.bus.emit_signal(
                None,
                req_path,
                REQUEST_IFACE,
                "Response",
                GLib.Variant("(ua{sv})", (code, results_dict)),
            )
            return False

        GLib.idle_add(_send)

    def _on_session_method(self, _conn, _sender, path, _iface, method, _params, invocation):
        if method == "Close":
            self.closed_sessions.append(path)
            self.session_closed.set()
            invocation.return_value(None)
            return
        invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    def _on_request_method(self, _conn, _sender, _path, _iface, method, _params, invocation):
        if method == "Close":
            self.request_closed.set()
            invocation.return_value(None)
            return
        invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    def _serialize_shortcut_items(self):
        items = []
        for sid, desc, trigger in self.bound_shortcuts:
            items.append(
                (
                    sid,
                    {
                        "description": GLib.Variant("s", desc),
                        "trigger_description": GLib.Variant("s", trigger),
                    },
                )
            )
        return items

    def _serialize_shortcuts(self):
        return GLib.Variant("a(sa{sv})", self._serialize_shortcut_items())

    def _on_method_call(self, _conn, sender, _path, _iface, method, params, invocation):
        unpacked = params.unpack()
        if method == "CreateSession":
            opts = unpacked[0]
            req_token = opts["handle_token"]
            sess_token = opts["session_handle_token"]
            req_path = f"/org/freedesktop/portal/desktop/request/{sanitize_sender(sender)}/{req_token}"
            self.session_handle = f"/org/freedesktop/portal/desktop/session/{sanitize_sender(sender)}/{sess_token}"
            self.session_handles.append(self.session_handle)
            sess_info = Gio.DBusNodeInfo.new_for_xml(SESSION_XML)
            self.reg_ids.append(
                self.bus.register_object(
                    self.session_handle,
                    sess_info.interfaces[0],
                    self._on_session_method,
                    None,
                    None,
                )
            )
            invocation.return_value(GLib.Variant("(o)", (req_path,)))
            self._emit_response(
                req_path, 0, {"session_handle": GLib.Variant("s", self.session_handle)}
            )
            return

        if method == "ListShortcuts":
            sess_handle, opts = unpacked[0], unpacked[1]
            req_path = f"/org/freedesktop/portal/desktop/request/{sanitize_sender(sender)}/{opts['handle_token']}"
            invocation.return_value(GLib.Variant("(o)", (req_path,)))
            if sess_handle != self.session_handle:
                self._emit_response(req_path, 2, {})
                return
            self._emit_response(req_path, 0, {"shortcuts": self._serialize_shortcuts()})
            return

        if method == "BindShortcuts":
            sess_handle, shortcuts, _parent, opts = unpacked
            self.bind_calls += 1
            req_path = f"/org/freedesktop/portal/desktop/request/{sanitize_sender(sender)}/{opts['handle_token']}"
            req_info = Gio.DBusNodeInfo.new_for_xml(REQUEST_XML)
            self.reg_ids.append(
                self.bus.register_object(
                    req_path,
                    req_info.interfaces[0],
                    self._on_request_method,
                    None,
                    None,
                )
            )
            invocation.return_value(GLib.Variant("(o)", (req_path,)))
            if sess_handle != self.session_handle:
                self._emit_response(req_path, 2, {})
                return
            if self.reject_second_bind_per_session and sess_handle in self.bound_sessions:
                self._emit_response(req_path, 2, {})
                return
            if self.hold_bind:
                return
            self.bound_sessions.add(sess_handle)
            bound = []
            for sid, props in shortcuts:
                desc = props.get("description", "")
                pref = props.get("preferred_trigger", "")
                trigger = pref.replace("ALT", "Alt").replace("SHIFT", "Shift").replace("space", "Space")
                bound.append((sid, desc, trigger))
            self.bound_shortcuts = bound
            self._emit_response(req_path, 0, {"shortcuts": self._serialize_shortcuts()})
            return

        if method == "ConfigureShortcuts":
            sess_handle, _parent, _opts = unpacked
            self.configure_calls += 1
            if sess_handle != self.session_handle:
                invocation.return_dbus_error("org.freedesktop.portal.Error.InvalidArgument", "bad session")
                return
            invocation.return_value(None)
            return

        invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    def emit_activation(self, signal_name, shortcut_id, timestamp, session_override=None):
        def _send():
            self.bus.emit_signal(
                None,
                PORTAL_PATH,
                PORTAL_IFACE,
                signal_name,
                GLib.Variant(
                    "(osta{sv})",
                    (session_override or self.session_handle, shortcut_id, timestamp, {}),
                ),
            )
            return False

        GLib.idle_add(_send)

    def emit_shortcuts_changed(self, new_shortcuts):
        self.bound_shortcuts = new_shortcuts

        def _send():
            self.bus.emit_signal(
                None,
                PORTAL_PATH,
                PORTAL_IFACE,
                "ShortcutsChanged",
                GLib.Variant(
                    "(oa(sa{sv}))",
                    (self.session_handle, self._serialize_shortcut_items()),
                ),
            )
            return False

        GLib.idle_add(_send)

    def emit_session_closed(self):
        def _send():
            self.bus.emit_signal(
                None,
                self.session_handle,
                SESSION_IFACE,
                "Closed",
                GLib.Variant("(a{sv})", ({},)),
            )
            return False

        GLib.idle_add(_send)


def read_json_line(proc, timeout=5.0):
    buf = getattr(proc, "_json_line_buf", b"")
    deadline = time.monotonic() + timeout
    fd = proc.stdout.fileno()
    while b"\n" not in buf:
        remaining = deadline - time.monotonic()
        assert remaining > 0, f"timed out after {timeout}s waiting for helper stdout"
        ready, _, _ = select.select([fd], [], [], remaining)
        assert ready, f"timed out after {timeout}s waiting for helper stdout"
        chunk = os.read(fd, 4096)
        assert chunk, f"unexpected EOF from helper (stderr={proc.stderr.read().decode('utf-8', 'replace')})"
        buf += chunk
    line, rest = buf.split(b"\n", 1)
    proc._json_line_buf = rest
    return json.loads(line.decode("utf-8"))


def test_portal_unavailable(helper_path):
    server = MockPortalServer(expose_global_shortcuts=False)
    server.start()
    try:
        res = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", helper_path],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=10,
        )
        assert res.returncode == 0, f"expected exit 0, got {res.returncode}: {res.stderr}"
        msg = json.loads(res.stdout.decode("utf-8").strip())
        assert msg == {"type": "status", "available": False, "reason": "portal-unavailable"}, msg
    finally:
        server.stop()


def test_portal_v1_full_flow_and_rebind(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=1,
        reject_second_bind_per_session=True,
    )
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready == {
            "type": "ready",
            "available": True,
            "version": 1,
            "shortcuts": [],
        }, ready

        bind_req = {
            "id": 1,
            "op": "bind",
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "preferredTrigger": "ALT+space",
                },
            ],
        }
        proc.stdin.write((json.dumps(bind_req) + "\n").encode("utf-8"))
        proc.stdin.flush()
        bind_reply = read_json_line(proc)
        assert bind_reply == {
            "id": 1,
            "ok": True,
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "triggerDescription": "Alt+Space",
                },
            ],
        }, bind_reply

        second_bind_req = {
            "id": 2,
            "op": "bind",
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "preferredTrigger": "ALT+SHIFT+space",
                },
            ],
        }
        proc.stdin.write((json.dumps(second_bind_req) + "\n").encode("utf-8"))
        proc.stdin.flush()
        second_reply = read_json_line(proc)
        assert second_reply == {
            "id": 2,
            "ok": True,
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "triggerDescription": "Alt+Shift+Space",
                },
            ],
        }, second_reply
        assert len(server.session_handles) == 2, server.session_handles
        assert server.session_handles[0] in server.closed_sessions, server.closed_sessions

        server.emit_activation("Activated", "voice-input", 10, session_override="/org/freedesktop/portal/desktop/session/foreign/x")
        server.emit_activation("Activated", "region-screenshot", 100)
        server.emit_activation("Activated", "voice-input", 200)
        server.emit_activation("Deactivated", "voice-input", 750)

        ev1 = read_json_line(proc)
        ev2 = read_json_line(proc)
        assert ev1 == {"type": "activated", "id": "voice-input", "timestamp": 200}, ev1
        assert ev2 == {"type": "deactivated", "id": "voice-input", "timestamp": 750}, ev2

        server.emit_shortcuts_changed([("voice-input", "Voice Input", "F16")])
        ev4 = read_json_line(proc)
        assert ev4 == {
            "type": "shortcuts-changed",
            "shortcuts": [{"id": "voice-input", "description": "Voice Input", "triggerDescription": "F16"}],
        }, ev4

        proc.stdin.write(b'{"id":3,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0, f"expected clean exit 0, got {proc.returncode}"
        assert server.session_handles[-1] in server.closed_sessions, server.closed_sessions
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_portal_v2_configure_shortcuts(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        initial_shortcuts=[("voice-input", "Voice Input", "Alt+Space")],
    )
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready == {
            "type": "ready",
            "available": True,
            "version": 2,
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "triggerDescription": "Alt+Space",
                },
            ],
        }, ready

        proc.stdin.write(
            (
                json.dumps(
                    {
                        "id": 1,
                        "op": "bind",
                        "shortcuts": [
                            {
                                "id": "voice-input",
                                "description": "Voice Input",
                                "preferredTrigger": "ALT+space",
                            },
                        ],
                    }
                )
                + "\n"
            ).encode("utf-8")
        )
        proc.stdin.flush()
        reply = read_json_line(proc)
        assert reply["id"] == 1 and reply["ok"] is True, reply
        assert server.configure_calls == 1, f"expected ConfigureShortcuts on v2, got {server.configure_calls}"
        assert server.bind_calls == 0, f"expected 0 BindShortcuts when already bound on v2, got {server.bind_calls}"

        server.emit_shortcuts_changed([("voice-input", "Voice Input", "Meta+V")])
        changed = read_json_line(proc)
        assert changed == {
            "type": "shortcuts-changed",
            "shortcuts": [{"id": "voice-input", "description": "Voice Input", "triggerDescription": "Meta+V"}],
        }, changed

        proc.stdin.write(b'{"id":2,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0
        assert server.session_closed.wait(timeout=2)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_portal_v2_initial_bind_then_configure(helper_path):
    server = MockPortalServer(expose_global_shortcuts=True, version=2, initial_shortcuts=[])
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready["version"] == 2 and ready["shortcuts"] == [], ready

        req = {
            "id": 1,
            "op": "bind",
            "shortcuts": [{"id": "voice-input", "description": "Voice Input", "preferredTrigger": "ALT+space"}],
        }
        proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        proc.stdin.flush()
        first = read_json_line(proc)
        assert first["ok"] is True and server.bind_calls == 1 and server.configure_calls == 0, (first, server.bind_calls, server.configure_calls)

        req["id"] = 2
        proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        proc.stdin.flush()
        second = read_json_line(proc)
        assert second["ok"] is True and server.bind_calls == 1 and server.configure_calls == 1, (second, server.bind_calls, server.configure_calls)

        proc.stdin.write(b'{"id":3,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_close_while_bind_inflight(helper_path):
    server = MockPortalServer(expose_global_shortcuts=True, version=1, hold_bind=True)
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready["available"] is True
        proc.stdin.write(
            (
                json.dumps(
                    {
                        "id": 1,
                        "op": "bind",
                        "shortcuts": [{"id": "voice-input", "description": "Voice Input", "preferredTrigger": "ALT+space"}],
                    }
                )
                + "\n"
            ).encode("utf-8")
        )
        proc.stdin.flush()
        deadline = time.monotonic() + 3.0
        while server.bind_calls == 0 and time.monotonic() < deadline:
            time.sleep(0.02)
        assert server.bind_calls == 1, "bind never reached mock portal"

        proc.stdin.write(b'{"id":2,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=3)
        assert proc.returncode == 0, f"expected clean exit 0, got {proc.returncode}"
        assert server.request_closed.wait(timeout=2), "in-flight Request.Close() was not called"
        assert server.session_closed.wait(timeout=2), "Session.Close() was not called during in-flight bind"
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_session_closed_and_portal_owner_lost(helper_path):
    server = MockPortalServer(expose_global_shortcuts=True, version=2)
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready["available"] is True
        server.emit_session_closed()
        status = read_json_line(proc)
        assert status == {"type": "status", "available": False, "reason": "session-closed"}, status
        proc.wait(timeout=3)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()

    server2 = MockPortalServer(expose_global_shortcuts=True, version=1)
    server2.start()
    proc2 = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready2 = read_json_line(proc2)
        assert ready2["available"] is True
        server2.drop_bus_name()
        status2 = read_json_line(proc2)
        assert status2 == {"type": "status", "available": False, "reason": "portal-disconnected"}, status2
        proc2.wait(timeout=3)
        assert proc2.returncode == 0
    finally:
        if proc2.poll() is None:
            proc2.kill()
            proc2.wait(timeout=5)
        server2.stop()


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("usage: portal-test.py <path-to-global-shortcuts-portal.py>\n")
        return 2
    helper_path = os.path.abspath(sys.argv[1])
    test_portal_unavailable(helper_path)
    test_portal_v1_full_flow_and_rebind(helper_path)
    test_portal_v2_configure_shortcuts(helper_path)
    test_portal_v2_initial_bind_then_configure(helper_path)
    test_close_while_bind_inflight(helper_path)
    test_session_closed_and_portal_owner_lost(helper_path)
    print(
        "portal-test: ok (unavailable, v1 bind/rebind/signals, v2 ConfigureShortcuts, "
        "in-flight close + Request.Close/Session.Close, Session.Closed, portal owner drop)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
