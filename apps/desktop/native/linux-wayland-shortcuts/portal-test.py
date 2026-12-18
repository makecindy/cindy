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
REGISTRY_IFACE = "org.freedesktop.host.portal.Registry"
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

REGISTRY_XML = """
<node>
  <interface name="org.freedesktop.host.portal.Registry">
    <method name="Register">
      <arg type="s" name="app_id" direction="in"/>
      <arg type="a{sv}" name="options" direction="in"/>
    </method>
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
        expose_registry=True,
        require_app_id=False,
        known_desktop_ids=("cindy",),
        already_associated_app_id=None,
        fail_bind_code=None,
        bind_outcomes=None,
        consume_session_on_bind_attempt=False,
        fail_configure=False,
        empty_list_shortcuts=False,
        empty_trigger_description=False,
        preserve_existing_triggers=False,
    ):
        self.expose_global_shortcuts = expose_global_shortcuts
        self.version = version
        self.reject_second_bind_per_session = reject_second_bind_per_session
        self.hold_bind = hold_bind
        self.expose_registry = expose_registry
        self.require_app_id = require_app_id
        self.known_desktop_ids = set(known_desktop_ids)
        self.already_associated_app_id = already_associated_app_id
        self.fail_bind_code = fail_bind_code
        self.bind_outcomes = list(bind_outcomes) if bind_outcomes is not None else None
        self.consume_session_on_bind_attempt = consume_session_on_bind_attempt
        self.fail_configure = fail_configure
        self.empty_list_shortcuts = empty_list_shortcuts
        self.empty_trigger_description = empty_trigger_description
        self.preserve_existing_triggers = preserve_existing_triggers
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
        self.closed_requests = []
        self.bind_calls = 0
        self.configure_calls = 0
        self.register_calls = []
        self.portal_calls = []
        self.sender_app_ids = {}
        self.senders_seen = set()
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

        if self.expose_registry:
            reg_info = Gio.DBusNodeInfo.new_for_xml(REGISTRY_XML)
            reg_rid = self.bus.register_object(
                PORTAL_PATH,
                reg_info.interfaces[0],
                self._on_registry_call,
                None,
                None,
            )
            self.reg_ids.append(reg_rid)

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

    def _on_registry_call(self, _conn, sender, _path, iface, method, params, invocation):
        self.portal_calls.append((iface, method))
        if method != "Register":
            invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)
            return
        app_id, _opts = params.unpack()
        self.register_calls.append(app_id)
        if self.already_associated_app_id is not None or sender in self.senders_seen or sender in self.sender_app_ids:
            invocation.return_dbus_error(
                "org.freedesktop.portal.Error.InvalidArgument",
                "App ID already set",
            )
            return
        if app_id not in self.known_desktop_ids:
            invocation.return_dbus_error(
                "org.freedesktop.portal.Error.Failed",
                "App info not found",
            )
            return
        self.sender_app_ids[sender] = app_id
        invocation.return_value(None)

    def _on_get_property(self, _conn, sender, _path, iface, prop):
        self.senders_seen.add(sender)
        self.portal_calls.append((iface, f"Get:{prop}"))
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

    def _on_request_method(self, _conn, _sender, path, _iface, method, _params, invocation):
        if method == "Close":
            self.closed_requests.append(path)
            self.request_closed.set()
            invocation.return_value(None)
            return
        invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    def _serialize_shortcut_items(self, entries=None):
        items = []
        for sid, desc, trigger in self.bound_shortcuts if entries is None else entries:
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

    def _serialize_shortcuts(self, entries=None):
        return GLib.Variant("a(sa{sv})", self._serialize_shortcut_items(entries))

    def _on_method_call(self, _conn, sender, _path, iface, method, params, invocation):
        self.senders_seen.add(sender)
        self.portal_calls.append((iface, method))
        unpacked = params.unpack()
        if method == "CreateSession":
            if (
                self.require_app_id
                and sender not in self.sender_app_ids
                and self.already_associated_app_id is None
            ):
                invocation.return_dbus_error(
                    "org.freedesktop.portal.Error.NotAllowed",
                    "An app id is required",
                )
                return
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
            listed = [] if self.empty_list_shortcuts else self.bound_shortcuts
            self._emit_response(req_path, 0, {"shortcuts": self._serialize_shortcuts(listed)})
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
            forced_code = (
                self.bind_outcomes.pop(0)
                if self.bind_outcomes is not None and len(self.bind_outcomes) > 0
                else self.fail_bind_code
            )
            if forced_code == "hang":
                if self.consume_session_on_bind_attempt:
                    self.bound_sessions.add(sess_handle)
                return
            if forced_code is not None and forced_code != 0:
                if self.consume_session_on_bind_attempt:
                    self.bound_sessions.add(sess_handle)
                self._emit_response(req_path, forced_code, {})
                return
            if self.hold_bind:
                return
            self.bound_sessions.add(sess_handle)
            existing_by_id = {sid: (desc, trigger) for sid, desc, trigger in self.bound_shortcuts}
            bound = []
            for sid, props in shortcuts:
                desc = props.get("description", "")
                if self.empty_trigger_description:
                    trigger = ""
                elif sid in existing_by_id and (
                    self.preserve_existing_triggers or not self.reject_second_bind_per_session
                ):
                    trigger = existing_by_id[sid][1]
                else:
                    pref = props.get("preferred_trigger", "")
                    trigger = (
                        pref.replace("CTRL", "Ctrl")
                        .replace("ALT", "Alt")
                        .replace("SHIFT", "Shift")
                        .replace("LOGO", "Meta")
                        .replace("space", "Space")
                    )
                bound.append((sid, desc, trigger))
            self.bound_shortcuts = bound
            self._emit_response(req_path, 0, {"shortcuts": self._serialize_shortcuts()})
            return

        if method == "ConfigureShortcuts":
            sess_handle, _parent, _opts = unpacked
            self.configure_calls += 1
            if self.fail_configure:
                invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", "unsupported")
                return
            if sess_handle != self.session_handle:
                invocation.return_dbus_error("org.freedesktop.portal.Error.InvalidArgument", "bad session")
                return
            invocation.return_value(None)
            return

        invocation.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    def emit_activation(self, signal_name, shortcut_id, timestamp, session_override=None):
        target_session = session_override or self.session_handle
        if session_override is None and target_session not in self.bound_sessions:
            return

        def _send():
            self.bus.emit_signal(
                None,
                PORTAL_PATH,
                PORTAL_IFACE,
                signal_name,
                GLib.Variant(
                    "(osta{sv})",
                    (target_session, shortcut_id, timestamp, {}),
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
            ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=10,
        )
        assert res.returncode == 0, f"expected exit 0, got {res.returncode}: {res.stderr}"
        msg = json.loads(res.stdout.decode("utf-8").strip())
        assert msg == {"type": "status", "available": False, "reason": "portal-unavailable"}, msg
    finally:
        server.stop()


def test_invalid_app_id_cli_rejected(helper_path):
    for bad in ("", "cindy.desktop", "../cindy", "-cindy", "a/b", "bad id", "a..b"):
        res = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", bad],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=5,
        )
        assert res.returncode == 2, f"expected exit 2 for invalid --app-id={bad!r}, got {res.returncode}"


def test_portal_v1_full_flow_and_rebind(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=1,
        reject_second_bind_per_session=True,
    )
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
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
                    "preferredTrigger": "CTRL+ALT+space",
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
                    "triggerDescription": "Ctrl+Alt+Space",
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


def test_portal_v2_startup_autobind_and_configure(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        initial_shortcuts=[("voice-input", "Voice Input", "Ctrl+Alt+Space")],
    )
    server.start()
    proc = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "cindy",
            "--startup-description",
            "Voice Input",
            "--startup-preferred-trigger",
            "CTRL+ALT+space",
        ],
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
                    "triggerDescription": "Ctrl+Alt+Space",
                },
            ],
        }, ready
        assert server.bind_calls == 1, f"expected startup BindShortcuts on restart, got {server.bind_calls}"
        assert server.configure_calls == 0, f"startup auto-bind must not call ConfigureShortcuts, got {server.configure_calls}"

        server.emit_activation("Activated", "voice-input", 300)
        server.emit_activation("Deactivated", "voice-input", 900)
        assert read_json_line(proc) == {"type": "activated", "id": "voice-input", "timestamp": 300}
        assert read_json_line(proc) == {"type": "deactivated", "id": "voice-input", "timestamp": 900}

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
                                "preferredTrigger": "CTRL+ALT+space",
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
        assert server.configure_calls == 1, f"expected ConfigureShortcuts on user click in v2, got {server.configure_calls}"
        assert server.bind_calls == 1, f"expected no second BindShortcuts on user click in v2, got {server.bind_calls}"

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


def test_startup_autobind_failure_hides_stale_shortcut(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        initial_shortcuts=[("voice-input", "Voice Input", "Ctrl+Alt+Space")],
        fail_bind_code=2,
    )
    server.start()
    proc = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "cindy",
            "--startup-description",
            "Voice Input",
        ],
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
            "shortcuts": [],
        }, ready
        assert server.bind_calls == 1
        assert server.configure_calls == 0
        proc.stdin.write(b'{"id":1,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_portal_v2_initial_bind_then_configure(helper_path):
    server = MockPortalServer(expose_global_shortcuts=True, version=2, initial_shortcuts=[])
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready["version"] == 2 and ready["shortcuts"] == [], ready
        assert server.bind_calls == 0, f"non-Hyprland empty list must not auto-bind on startup, got {server.bind_calls}"

        req = {
            "id": 1,
            "op": "bind",
            "shortcuts": [{"id": "voice-input", "description": "Voice Input", "preferredTrigger": "CTRL+ALT+space"}],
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


def test_hyprland_autobind_empty_list_and_empty_trigger(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=1,
        initial_shortcuts=[],
        empty_list_shortcuts=True,
        empty_trigger_description=True,
        reject_second_bind_per_session=True,
        require_app_id=True,
        known_desktop_ids=("cindy",),
    )
    server.start()
    proc = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "cindy",
            "--auto-bind-empty",
            "--startup-description",
            "Voice Input",
            "--startup-preferred-trigger",
            "CTRL+ALT+space",
        ],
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
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "triggerDescription": "",
                },
            ],
        }, ready
        assert server.register_calls == ["cindy"], server.register_calls
        assert server.portal_calls[0] == (REGISTRY_IFACE, "Register"), server.portal_calls
        assert server.bind_calls == 1, server.bind_calls

        server.emit_activation("Activated", "voice-input", 500)
        server.emit_activation("Deactivated", "voice-input", 950)
        assert read_json_line(proc) == {"type": "activated", "id": "voice-input", "timestamp": 500}
        assert read_json_line(proc) == {"type": "deactivated", "id": "voice-input", "timestamp": 950}

        proc.stdin.write(b'{"id":1,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_registry_register_order_and_fallbacks(helper_path):
    server_ok = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        require_app_id=True,
        known_desktop_ids=("com.xd.cindy.user.h0123456789abcdef",),
    )
    server_ok.start()
    proc_ok = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "com.xd.cindy.user.h0123456789abcdef",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc_ok)
        assert ready["available"] is True, ready
        assert server_ok.portal_calls[0] == (REGISTRY_IFACE, "Register"), server_ok.portal_calls
        assert server_ok.register_calls == ["com.xd.cindy.user.h0123456789abcdef"]
        proc_ok.stdin.write(b'{"id":1,"op":"close"}\n')
        proc_ok.stdin.flush()
        proc_ok.wait(timeout=5)
    finally:
        if proc_ok.poll() is None:
            proc_ok.kill()
            proc_ok.wait(timeout=5)
        server_ok.stop()

    server_rejected = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        require_app_id=True,
        known_desktop_ids=(),
    )
    server_rejected.start()
    try:
        res = subprocess.run(
            ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=10,
        )
        assert res.returncode == 0, f"expected exit 0, got {res.returncode}: {res.stderr}"
        msg = json.loads(res.stdout.decode("utf-8").strip())
        assert msg == {"type": "status", "available": False, "reason": "app-id-required"}, msg
    finally:
        server_rejected.stop()

    server_no_registry = MockPortalServer(
        expose_global_shortcuts=True,
        version=1,
        expose_registry=False,
        require_app_id=False,
    )
    server_no_registry.start()
    proc_no_reg = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc_no_reg)
        assert ready["available"] is True, ready
        proc_no_reg.stdin.write(b'{"id":1,"op":"close"}\n')
        proc_no_reg.stdin.flush()
        proc_no_reg.wait(timeout=5)
    finally:
        if proc_no_reg.poll() is None:
            proc_no_reg.kill()
            proc_no_reg.wait(timeout=5)
        server_no_registry.stop()

    server_already = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        require_app_id=True,
        already_associated_app_id="cindy",
    )
    server_already.start()
    proc_already = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc_already)
        assert ready["available"] is True, ready
        proc_already.stdin.write(b'{"id":1,"op":"close"}\n')
        proc_already.stdin.flush()
        proc_already.wait(timeout=5)
    finally:
        if proc_already.poll() is None:
            proc_already.kill()
            proc_already.wait(timeout=5)
        server_already.stop()

    server_missing_desktop_non_strict = MockPortalServer(
        expose_global_shortcuts=True,
        version=1,
        require_app_id=False,
        known_desktop_ids=(),
    )
    server_missing_desktop_non_strict.start()
    proc_missing = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc_missing)
        assert ready["available"] is True, ready
        proc_missing.stdin.write(b'{"id":1,"op":"close"}\n')
        proc_missing.stdin.flush()
        proc_missing.wait(timeout=5)
    finally:
        if proc_missing.poll() is None:
            proc_missing.kill()
            proc_missing.wait(timeout=5)
        server_missing_desktop_non_strict.stop()


def test_close_while_bind_inflight(helper_path):
    server = MockPortalServer(expose_global_shortcuts=True, version=1, hold_bind=True)
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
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
                        "shortcuts": [{"id": "voice-input", "description": "Voice Input", "preferredTrigger": "CTRL+ALT+space"}],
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
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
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
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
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


def test_gnome_cancel_then_rebind_recreates_session(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        reject_second_bind_per_session=True,
        consume_session_on_bind_attempt=True,
        bind_outcomes=[1, 0],
    )
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready["available"] is True and ready["shortcuts"] == [], ready

        req = {
            "id": 1,
            "op": "bind",
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "preferredTrigger": "CTRL+ALT+space",
                },
            ],
        }
        proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        proc.stdin.flush()
        first = read_json_line(proc)
        assert first == {"id": 1, "ok": False, "cancelled": True}, first

        req["id"] = 2
        proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        proc.stdin.flush()
        second = read_json_line(proc)
        assert second == {
            "id": 2,
            "ok": True,
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "triggerDescription": "Ctrl+Alt+Space",
                },
            ],
        }, second
        assert len(server.session_handles) == 2, server.session_handles
        assert server.session_handles[0] in server.closed_sessions, server.closed_sessions

        server.emit_activation("Activated", "voice-input", 310)
        server.emit_activation("Deactivated", "voice-input", 710)
        assert read_json_line(proc) == {"type": "activated", "id": "voice-input", "timestamp": 310}
        assert read_json_line(proc) == {"type": "deactivated", "id": "voice-input", "timestamp": 710}

        proc.stdin.write(b'{"id":3,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_rebind_cancelled_or_failed_preserves_active_shortcut(helper_path):
    for label, version, fail_configure, outcomes, expected_reply in (
        ("v1-cancel", 1, False, [0, 1, 0], {"id": 2, "ok": False, "cancelled": True}),
        ("v2-fallback-fail", 2, True, [0, 2, 0], {"id": 2, "ok": False, "code": 2}),
    ):
        server = MockPortalServer(
            expose_global_shortcuts=True,
            version=version,
            reject_second_bind_per_session=True,
            consume_session_on_bind_attempt=True,
            fail_configure=fail_configure,
            bind_outcomes=outcomes,
        )
        server.start()
        proc = subprocess.Popen(
            ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            ready = read_json_line(proc)
            assert ready["available"] is True, (label, ready)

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
                                    "preferredTrigger": "CTRL+ALT+space",
                                },
                            ],
                        }
                    )
                    + "\n"
                ).encode("utf-8")
            )
            proc.stdin.flush()
            first = read_json_line(proc)
            assert first["ok"] is True, (label, first)

            proc.stdin.write(
                (
                    json.dumps(
                        {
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
                    )
                    + "\n"
                ).encode("utf-8")
            )
            proc.stdin.flush()
            second = read_json_line(proc)
            assert second == expected_reply, (label, second)
            assert len(server.session_handles) == 3, (label, server.session_handles)
            assert server.session_handles[0] in server.closed_sessions, (label, server.closed_sessions)
            assert server.session_handles[1] in server.closed_sessions, (label, server.closed_sessions)

            server.emit_activation("Activated", "voice-input", 410)
            server.emit_activation("Deactivated", "voice-input", 920)
            assert read_json_line(proc) == {"type": "activated", "id": "voice-input", "timestamp": 410}, label
            assert read_json_line(proc) == {"type": "deactivated", "id": "voice-input", "timestamp": 920}, label

            proc.stdin.write(b'{"id":3,"op":"close"}\n')
            proc.stdin.flush()
            proc.wait(timeout=5)
            assert proc.returncode == 0, label
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            server.stop()


def test_gnome_empty_list_restart_autobind_and_fresh_no_bind(helper_path):
    server_fresh = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        initial_shortcuts=[("voice-input", "Voice", "Press <Control><Alt>space")],
        empty_list_shortcuts=True,
        reject_second_bind_per_session=True,
        consume_session_on_bind_attempt=True,
        preserve_existing_triggers=True,
    )
    server_fresh.start()
    proc_fresh = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "cindy",
            "--startup-description",
            "Voice",
            "--startup-preferred-trigger",
            "CTRL+ALT+space",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc_fresh)
        assert ready == {
            "type": "ready",
            "available": True,
            "version": 2,
            "shortcuts": [],
        }, ready
        assert server_fresh.bind_calls == 0, f"fresh GNOME session without remembered bind must not BindShortcuts, got {server_fresh.bind_calls}"
        proc_fresh.stdin.write(b'{"id":1,"op":"close"}\n')
        proc_fresh.stdin.flush()
        proc_fresh.wait(timeout=5)
        assert proc_fresh.returncode == 0
    finally:
        if proc_fresh.poll() is None:
            proc_fresh.kill()
            proc_fresh.wait(timeout=5)
        server_fresh.stop()

    server_restart = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        initial_shortcuts=[("voice-input", "Voice", "Press <Control><Alt>space")],
        empty_list_shortcuts=True,
        reject_second_bind_per_session=True,
        consume_session_on_bind_attempt=True,
        preserve_existing_triggers=True,
    )
    server_restart.start()
    proc_restart = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "cindy",
            "--startup-description",
            "Voice",
            "--startup-preferred-trigger",
            "CTRL+ALT+space",
            "--auto-bind-empty",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc_restart)
        assert ready == {
            "type": "ready",
            "available": True,
            "version": 2,
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice",
                    "triggerDescription": "Press <Control><Alt>space",
                },
            ],
        }, ready
        assert server_restart.bind_calls == 1, server_restart.bind_calls
        assert server_restart.configure_calls == 0, server_restart.configure_calls
        server_restart.emit_activation("Activated", "voice-input", 610)
        server_restart.emit_activation("Deactivated", "voice-input", 920)
        assert read_json_line(proc_restart) == {"type": "activated", "id": "voice-input", "timestamp": 610}
        assert read_json_line(proc_restart) == {"type": "deactivated", "id": "voice-input", "timestamp": 920}
        proc_restart.stdin.write(b'{"id":1,"op":"close"}\n')
        proc_restart.stdin.flush()
        proc_restart.wait(timeout=5)
        assert proc_restart.returncode == 0
    finally:
        if proc_restart.poll() is None:
            proc_restart.kill()
            proc_restart.wait(timeout=5)
        server_restart.stop()

    server_cancel = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        initial_shortcuts=[],
        empty_list_shortcuts=True,
        reject_second_bind_per_session=True,
        consume_session_on_bind_attempt=True,
        bind_outcomes=[1, 0],
    )
    server_cancel.start()
    proc_cancel = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "cindy",
            "--startup-description",
            "Voice",
            "--startup-preferred-trigger",
            "CTRL+ALT+space",
            "--auto-bind-empty",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc_cancel)
        assert ready == {
            "type": "ready",
            "available": True,
            "version": 2,
            "shortcuts": [],
        }, ready
        assert server_cancel.bind_calls == 1, server_cancel.bind_calls

        proc_cancel.stdin.write(
            (
                json.dumps(
                    {
                        "id": 1,
                        "op": "bind",
                        "shortcuts": [
                            {
                                "id": "voice-input",
                                "description": "Voice",
                                "preferredTrigger": "CTRL+ALT+space",
                            },
                        ],
                    }
                )
                + "\n"
            ).encode("utf-8")
        )
        proc_cancel.stdin.flush()
        manual = read_json_line(proc_cancel)
        assert manual["id"] == 1 and manual["ok"] is True, manual
        assert len(server_cancel.session_handles) == 2, server_cancel.session_handles
        assert server_cancel.session_handles[0] in server_cancel.closed_sessions, server_cancel.closed_sessions

        proc_cancel.stdin.write(b'{"id":2,"op":"close"}\n')
        proc_cancel.stdin.flush()
        proc_cancel.wait(timeout=5)
        assert proc_cancel.returncode == 0
    finally:
        if proc_cancel.poll() is None:
            proc_cancel.kill()
            proc_cancel.wait(timeout=5)
        server_cancel.stop()


def test_gnome_hung_bind_reclick_closes_request_and_rebinds(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        reject_second_bind_per_session=True,
        consume_session_on_bind_attempt=True,
        bind_outcomes=["hang", 0],
    )
    server.start()
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready["available"] is True and ready["shortcuts"] == [], ready

        req1 = {
            "id": 1,
            "op": "bind",
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "preferredTrigger": "CTRL+ALT+space",
                },
            ],
        }
        proc.stdin.write((json.dumps(req1) + "\n").encode("utf-8"))
        proc.stdin.flush()
        deadline = time.monotonic() + 3.0
        while server.bind_calls < 1 and time.monotonic() < deadline:
            time.sleep(0.02)
        assert server.bind_calls == 1, "first hung bind never reached portal"

        req2 = dict(req1, id=2)
        proc.stdin.write((json.dumps(req2) + "\n").encode("utf-8"))
        proc.stdin.flush()

        first = read_json_line(proc)
        second = read_json_line(proc)
        assert first == {"id": 1, "ok": False, "cancelled": True}, first
        assert second == {
            "id": 2,
            "ok": True,
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "triggerDescription": "Ctrl+Alt+Space",
                },
            ],
        }, second
        assert len(server.closed_requests) >= 1, "hung Request.Close() was not called on reclick"
        assert len(server.session_handles) == 2, server.session_handles
        assert server.session_handles[0] in server.closed_sessions, server.closed_sessions

        server.emit_activation("Activated", "voice-input", 701)
        server.emit_activation("Deactivated", "voice-input", 901)
        assert read_json_line(proc) == {"type": "activated", "id": "voice-input", "timestamp": 701}
        assert read_json_line(proc) == {"type": "deactivated", "id": "voice-input", "timestamp": 901}

        proc.stdin.write(b'{"id":3,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_gnome_hung_bind_timeout_cancels_and_restores_active_shortcut(helper_path):
    server = MockPortalServer(
        expose_global_shortcuts=True,
        version=1,
        reject_second_bind_per_session=True,
        consume_session_on_bind_attempt=True,
        bind_outcomes=[0, "hang", 0],
    )
    server.start()
    proc = subprocess.Popen(
        [
            "/usr/bin/python3",
            "-I",
            "-B",
            helper_path,
            "--app-id",
            "cindy",
            "--request-timeout-ms",
            "300",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        ready = read_json_line(proc)
        assert ready["available"] is True, ready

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
                                "preferredTrigger": "CTRL+ALT+space",
                            },
                        ],
                    }
                )
                + "\n"
            ).encode("utf-8")
        )
        proc.stdin.flush()
        first = read_json_line(proc)
        assert first["ok"] is True, first

        proc.stdin.write(
            (
                json.dumps(
                    {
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
                )
                + "\n"
            ).encode("utf-8")
        )
        proc.stdin.flush()
        second = read_json_line(proc, timeout=5.0)
        assert second == {"id": 2, "ok": False, "cancelled": True, "timedOut": True}, second
        assert len(server.closed_requests) >= 1, "timed-out Request.Close() was not called"
        assert len(server.session_handles) == 3, server.session_handles
        assert server.session_handles[0] in server.closed_sessions, server.closed_sessions
        assert server.session_handles[1] in server.closed_sessions, server.closed_sessions

        server.emit_activation("Activated", "voice-input", 801)
        server.emit_activation("Deactivated", "voice-input", 991)
        assert read_json_line(proc) == {"type": "activated", "id": "voice-input", "timestamp": 801}
        assert read_json_line(proc) == {"type": "deactivated", "id": "voice-input", "timestamp": 991}

        proc.stdin.write(b'{"id":3,"op":"close"}\n')
        proc.stdin.flush()
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
        server.stop()


def test_gnome_cancel_code2_and_non_gnome_failure(helper_path):
    gnome_env = dict(os.environ)
    gnome_env["XDG_CURRENT_DESKTOP"] = "GNOME"
    server_gnome = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        reject_second_bind_per_session=True,
        consume_session_on_bind_attempt=True,
        bind_outcomes=[2, 0],
    )
    server_gnome.start()
    proc_gnome = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=gnome_env,
    )
    try:
        ready = read_json_line(proc_gnome)
        assert ready["available"] is True and ready["shortcuts"] == [], ready

        req = {
            "id": 1,
            "op": "bind",
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "preferredTrigger": "CTRL+ALT+space",
                },
            ],
        }
        proc_gnome.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        proc_gnome.stdin.flush()
        first = read_json_line(proc_gnome)
        assert first["id"] == 1 and first["ok"] is False and first.get("cancelled") is True, first

        req2 = dict(req, id=2)
        proc_gnome.stdin.write((json.dumps(req2) + "\n").encode("utf-8"))
        proc_gnome.stdin.flush()
        second = read_json_line(proc_gnome)
        assert second["id"] == 2 and second["ok"] is True, second

        proc_gnome.stdin.write(b'{"id":3,"op":"close"}\n')
        proc_gnome.stdin.flush()
        proc_gnome.wait(timeout=5)
        assert proc_gnome.returncode == 0
    finally:
        if proc_gnome.poll() is None:
            proc_gnome.kill()
            proc_gnome.wait(timeout=5)
        server_gnome.stop()

    kde_env = dict(os.environ)
    kde_env["XDG_CURRENT_DESKTOP"] = "KDE"
    server_kde = MockPortalServer(
        expose_global_shortcuts=True,
        version=2,
        bind_outcomes=[2],
    )
    server_kde.start()
    proc_kde = subprocess.Popen(
        ["/usr/bin/python3", "-I", "-B", helper_path, "--app-id", "cindy"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=kde_env,
    )
    try:
        ready = read_json_line(proc_kde)
        assert ready["available"] is True, ready

        req = {
            "id": 1,
            "op": "bind",
            "shortcuts": [
                {
                    "id": "voice-input",
                    "description": "Voice Input",
                    "preferredTrigger": "CTRL+ALT+space",
                },
            ],
        }
        proc_kde.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        proc_kde.stdin.flush()
        reply = read_json_line(proc_kde)
        assert reply == {"id": 1, "ok": False, "code": 2}, reply

        proc_kde.stdin.write(b'{"id":2,"op":"close"}\n')
        proc_kde.stdin.flush()
        proc_kde.wait(timeout=5)
        assert proc_kde.returncode == 0
    finally:
        if proc_kde.poll() is None:
            proc_kde.kill()
            proc_kde.wait(timeout=5)
        server_kde.stop()


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("usage: portal-test.py <path-to-global-shortcuts-portal.py>\n")
        return 2
    helper_path = os.path.abspath(sys.argv[1])
    test_invalid_app_id_cli_rejected(helper_path)
    test_portal_unavailable(helper_path)
    test_portal_v1_full_flow_and_rebind(helper_path)
    test_portal_v2_startup_autobind_and_configure(helper_path)
    test_startup_autobind_failure_hides_stale_shortcut(helper_path)
    test_portal_v2_initial_bind_then_configure(helper_path)
    test_gnome_cancel_then_rebind_recreates_session(helper_path)
    test_gnome_cancel_code2_and_non_gnome_failure(helper_path)
    test_rebind_cancelled_or_failed_preserves_active_shortcut(helper_path)
    test_gnome_empty_list_restart_autobind_and_fresh_no_bind(helper_path)
    test_gnome_hung_bind_reclick_closes_request_and_rebinds(helper_path)
    test_gnome_hung_bind_timeout_cancels_and_restores_active_shortcut(helper_path)
    test_hyprland_autobind_empty_list_and_empty_trigger(helper_path)
    test_registry_register_order_and_fallbacks(helper_path)
    test_close_while_bind_inflight(helper_path)
    test_session_closed_and_portal_owner_lost(helper_path)
    print(
        "portal-test: ok (cli validation, unavailable, v1 bind/rebind/signals, "
        "v2 startup auto-bind + ConfigureShortcuts, startup auto-bind failure, "
        "GNOME cancel-then-rebind, GNOME cancel code=2 vs non-GNOME failure, "
        "cancelled/failed rebind preserves active shortcut, "
        "GNOME empty-list restart auto-bind & fresh no-bind, "
        "GNOME hung bind reclick & timeout recovery, "
        "Hyprland auto-bind empty list/trigger, Registry.Register order & fallbacks, "
        "app-id-required, in-flight close, Session.Closed, portal owner drop)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
