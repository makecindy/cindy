#!/usr/bin/env python3
"""Wayland GlobalShortcuts portal client (org.freedesktop.portal.GlobalShortcuts)."""

import json
import os
import secrets
import signal
import sys

PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop"
PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop"
PORTAL_IFACE = "org.freedesktop.portal.GlobalShortcuts"
REQUEST_IFACE = "org.freedesktop.portal.Request"
SESSION_IFACE = "org.freedesktop.portal.Session"
DBUS_BUS_NAME = "org.freedesktop.DBus"
DBUS_OBJECT_PATH = "/org/freedesktop/DBus"
DBUS_IFACE = "org.freedesktop.DBus"
DBUS_PROPS_IFACE = "org.freedesktop.DBus.Properties"

ALLOWED_SHORTCUT_IDS = frozenset(("voice-input",))
MAX_LINE_BYTES = 65536
MAX_DESCRIPTION_CHARS = 160
MAX_TRIGGER_CHARS = 128
MAX_SHORTCUTS_PER_REQUEST = 8
REQUEST_TIMEOUT_MS = 120_000


def sanitize_bus_sender(unique_name):
    if not isinstance(unique_name, str) or not unique_name.startswith(":"):
        return None
    cleaned = unique_name[1:].replace(".", "_")
    if not cleaned or any(not (ch.isalnum() or ch == "_") for ch in cleaned):
        return None
    return cleaned


def make_request_path(unique_name, handle_token):
    sender = sanitize_bus_sender(unique_name)
    if not sender or not handle_token:
        return None
    return f"/org/freedesktop/portal/desktop/request/{sender}/{handle_token}"


def validate_shortcut_spec(item):
    if not isinstance(item, dict):
        return None
    shortcut_id = item.get("id")
    if not isinstance(shortcut_id, str) or shortcut_id not in ALLOWED_SHORTCUT_IDS:
        return None
    description = item.get("description")
    if not isinstance(description, str) or not description.strip():
        return None
    description = description.strip()[:MAX_DESCRIPTION_CHARS]
    preferred = item.get("preferredTrigger")
    if preferred is not None:
        if not isinstance(preferred, str):
            return None
        preferred = preferred.strip()[:MAX_TRIGGER_CHARS]
        if not preferred:
            preferred = None
    return {
        "id": shortcut_id,
        "description": description,
        "preferredTrigger": preferred,
    }


def parse_request_line(raw_line):
    if not isinstance(raw_line, str) or len(raw_line.encode("utf-8")) > MAX_LINE_BYTES:
        return None
    try:
        obj = json.loads(raw_line)
    except Exception:
        return None
    if not isinstance(obj, dict):
        return None
    op = obj.get("op")
    if op not in ("list", "bind", "close"):
        return None
    req_id = obj.get("id")
    if req_id is not None and (isinstance(req_id, bool) or not isinstance(req_id, int)):
        return None
    if op == "bind":
        raw_shortcuts = obj.get("shortcuts")
        if (
            not isinstance(raw_shortcuts, list)
            or len(raw_shortcuts) == 0
            or len(raw_shortcuts) > MAX_SHORTCUTS_PER_REQUEST
        ):
            return None
        parsed = []
        seen = set()
        for item in raw_shortcuts:
            spec = validate_shortcut_spec(item)
            if spec is None or spec["id"] in seen:
                return None
            seen.add(spec["id"])
            parsed.append(spec)
        return {"id": req_id, "op": "bind", "shortcuts": parsed}
    return {"id": req_id, "op": op}


def normalize_portal_shortcuts(raw_shortcuts):
    result = []
    if not isinstance(raw_shortcuts, (list, tuple)):
        return result
    for entry in raw_shortcuts:
        if not isinstance(entry, (list, tuple)) or len(entry) != 2:
            continue
        shortcut_id, meta = entry
        if not isinstance(shortcut_id, str) or shortcut_id not in ALLOWED_SHORTCUT_IDS:
            continue
        if not isinstance(meta, dict):
            meta = {}
        description = meta.get("description")
        trigger = meta.get("trigger_description")
        result.append(
            {
                "id": shortcut_id,
                "description": description if isinstance(description, str) else "",
                "triggerDescription": trigger if isinstance(trigger, str) else "",
            }
        )
    return result


def parse_portal_activation_signal(signal_name, parameters, active_session_handle):
    if signal_name not in ("Activated", "Deactivated"):
        return None
    if not isinstance(parameters, (list, tuple)) or len(parameters) < 3:
        return None
    session_handle, shortcut_id, timestamp = parameters[0], parameters[1], parameters[2]
    if not isinstance(session_handle, str) or session_handle != active_session_handle:
        return None
    if not isinstance(shortcut_id, str) or shortcut_id not in ALLOWED_SHORTCUT_IDS:
        return None
    if isinstance(timestamp, bool) or not isinstance(timestamp, int) or timestamp < 0:
        timestamp = 0
    return {
        "type": "activated" if signal_name == "Activated" else "deactivated",
        "id": shortcut_id,
        "timestamp": timestamp,
    }


def emit(payload):
    sys.stdout.write(json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n")
    sys.stdout.flush()


class GlobalShortcutsClient:
    def __init__(self, Gio, GLib):
        self.Gio = Gio
        self.GLib = GLib
        self.bus = None
        self.loop = GLib.MainLoop()
        self.version = 0
        self.portal_owner = None
        self.session_handle = None
        self.signal_sub_ids = []
        self.session_closed_sub_id = None
        self.name_owner_sub_id = None
        self.bus_closed_handler_id = None
        self.unix_signal_ids = []
        self.stdin_watch_id = None
        self.stdin_buf = b""
        self.closed = False
        self.in_flight = False
        self.active_request = None
        self.queue = []
        self.known_shortcut_ids = set()
        self.current_shortcuts = []
        self.bind_attempted_in_session = False

    def _next_token(self, prefix):
        return f"cindy_{prefix}_{secrets.token_hex(8)}"

    def _call_sync(self, bus_name, path, iface, method, params, reply_type, timeout_ms=5000):
        return self.bus.call_sync(
            bus_name,
            path,
            iface,
            method,
            params,
            reply_type,
            self.Gio.DBusCallFlags.NONE,
            timeout_ms,
            None,
        )

    def _cancel_active_request(self, send_close):
        req = self.active_request
        self.active_request = None
        if req is None or req["done"]:
            return
        req["done"] = True
        if req["sub_id"] is not None and self.bus is not None:
            try:
                self.bus.signal_unsubscribe(req["sub_id"])
            except Exception:
                pass
            req["sub_id"] = None
        if req["timer_id"] is not None:
            try:
                self.GLib.source_remove(req["timer_id"])
            except Exception:
                pass
            req["timer_id"] = None
        if send_close and self.bus is not None and req.get("path"):
            try:
                self._call_sync(
                    PORTAL_BUS_NAME,
                    req["path"],
                    REQUEST_IFACE,
                    "Close",
                    None,
                    None,
                    timeout_ms=1000,
                )
            except Exception:
                pass

    def _portal_request_async(self, method, build_params, on_done, timeout_ms=REQUEST_TIMEOUT_MS):
        handle_token = self._next_token("req")
        expected_path = make_request_path(self.bus.get_unique_name(), handle_token)
        if not expected_path:
            on_done(2, {})
            return

        state = {"done": False, "sub_id": None, "timer_id": None, "path": expected_path}
        self.active_request = state

        def finish(code, results):
            if state["done"]:
                return
            state["done"] = True
            if self.active_request is state:
                self.active_request = None
            if state["sub_id"] is not None:
                try:
                    self.bus.signal_unsubscribe(state["sub_id"])
                except Exception:
                    pass
                state["sub_id"] = None
            if state["timer_id"] is not None:
                try:
                    self.GLib.source_remove(state["timer_id"])
                except Exception:
                    pass
                state["timer_id"] = None
            on_done(code, results)

        def on_response(_conn, _sender, obj_path, _iface, _sig, params):
            if obj_path != state["path"]:
                return
            try:
                code, results = params.unpack()
            except Exception:
                finish(2, {})
                return
            finish(int(code), results if isinstance(results, dict) else {})

        state["sub_id"] = self.bus.signal_subscribe(
            PORTAL_BUS_NAME,
            REQUEST_IFACE,
            "Response",
            expected_path,
            None,
            self.Gio.DBusSignalFlags.NONE,
            on_response,
        )

        def on_timeout():
            state["timer_id"] = None
            finish(2, {})
            return False

        state["timer_id"] = self.GLib.timeout_add(timeout_ms, on_timeout)

        try:
            reply = self._call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJECT_PATH,
                PORTAL_IFACE,
                method,
                build_params(handle_token),
                self.GLib.VariantType.new("(o)"),
                timeout_ms=5000,
            )
            returned_path = reply.unpack()[0]
            if isinstance(returned_path, str) and returned_path != expected_path:
                if state["sub_id"] is not None:
                    self.bus.signal_unsubscribe(state["sub_id"])
                state["path"] = returned_path
                state["sub_id"] = self.bus.signal_subscribe(
                    PORTAL_BUS_NAME,
                    REQUEST_IFACE,
                    "Response",
                    returned_path,
                    None,
                    self.Gio.DBusSignalFlags.NONE,
                    on_response,
                )
        except Exception:
            finish(2, {})

    def _record_shortcuts(self, shortcuts):
        self.current_shortcuts = shortcuts
        self.known_shortcut_ids = {item["id"] for item in shortcuts}

    def _on_portal_signal(self, _conn, _sender, _obj_path, _iface, signal_name, params):
        if self.closed or not self.session_handle:
            return
        try:
            unpacked = params.unpack()
        except Exception:
            return
        if signal_name in ("Activated", "Deactivated"):
            event = parse_portal_activation_signal(signal_name, unpacked, self.session_handle)
            if event is not None:
                emit(event)
        elif signal_name == "ShortcutsChanged":
            if (
                isinstance(unpacked, (list, tuple))
                and len(unpacked) >= 2
                and unpacked[0] == self.session_handle
            ):
                shortcuts = normalize_portal_shortcuts(unpacked[1])
                self._record_shortcuts(shortcuts)
                emit(
                    {
                        "type": "shortcuts-changed",
                        "shortcuts": shortcuts,
                    }
                )

    def _on_session_closed_signal(self, _conn, _sender, obj_path, _iface, _signal_name, _params):
        if self.closed or obj_path != self.session_handle:
            return
        self.session_handle = None
        emit({"type": "status", "available": False, "reason": "session-closed"})
        self.shutdown(close_session=False)

    def _on_name_owner_changed(self, _conn, _sender, _obj_path, _iface, _signal_name, params):
        if self.closed:
            return
        try:
            name, _old_owner, new_owner = params.unpack()
        except Exception:
            return
        if name != PORTAL_BUS_NAME:
            return
        if self.portal_owner is not None and new_owner == self.portal_owner:
            return
        reason = "portal-restarted" if isinstance(new_owner, str) and new_owner else "portal-disconnected"
        self.session_handle = None
        emit({"type": "status", "available": False, "reason": reason})
        self.shutdown(close_session=False)

    def _on_bus_closed(self, _conn, _remote_peer_vanished, _error):
        if self.closed:
            return
        self.session_handle = None
        emit({"type": "status", "available": False, "reason": "dbus-closed"})
        self.shutdown(close_session=False)

    def _subscribe_session_closed(self):
        if self.session_closed_sub_id is not None:
            try:
                self.bus.signal_unsubscribe(self.session_closed_sub_id)
            except Exception:
                pass
            self.session_closed_sub_id = None
        if self.bus is not None and self.session_handle:
            self.session_closed_sub_id = self.bus.signal_subscribe(
                PORTAL_BUS_NAME,
                SESSION_IFACE,
                "Closed",
                self.session_handle,
                None,
                self.Gio.DBusSignalFlags.NONE,
                self._on_session_closed_signal,
            )

    def _subscribe_portal_signals(self):
        if self.signal_sub_ids:
            return
        for sig in ("Activated", "Deactivated", "ShortcutsChanged"):
            sub_id = self.bus.signal_subscribe(
                PORTAL_BUS_NAME,
                PORTAL_IFACE,
                sig,
                PORTAL_OBJECT_PATH,
                None,
                self.Gio.DBusSignalFlags.NONE,
                self._on_portal_signal,
            )
            self.signal_sub_ids.append(sub_id)

    def _close_session_handle(self, handle):
        if self.bus is None or not handle:
            return
        try:
            self._call_sync(
                PORTAL_BUS_NAME,
                handle,
                SESSION_IFACE,
                "Close",
                None,
                None,
                timeout_ms=2000,
            )
        except Exception:
            pass

    def _recreate_session(self, on_done):
        old_handle = self.session_handle
        if self.session_closed_sub_id is not None and self.bus is not None:
            try:
                self.bus.signal_unsubscribe(self.session_closed_sub_id)
            except Exception:
                pass
            self.session_closed_sub_id = None
        self.session_handle = None
        self.bind_attempted_in_session = False
        self._close_session_handle(old_handle)

        session_token = self._next_token("gs")

        def build_create(handle_token):
            return self.GLib.Variant(
                "(a{sv})",
                (
                    {
                        "handle_token": self.GLib.Variant("s", handle_token),
                        "session_handle_token": self.GLib.Variant("s", session_token),
                    },
                ),
            )

        def after_recreate(code, results):
            handle = results.get("session_handle") if isinstance(results, dict) else None
            if self.closed:
                if isinstance(handle, str) and handle:
                    self._close_session_handle(handle)
                return
            if code != 0 or not isinstance(handle, str) or not handle:
                on_done(False)
                return
            self.session_handle = handle
            self._subscribe_session_closed()
            on_done(True)

        self._portal_request_async("CreateSession", build_create, after_recreate, timeout_ms=10_000)

    def _execute_bind(self, req_id, specs, retried=False):
        requested_ids = {spec["id"] for spec in specs}
        if self.version >= 2 and requested_ids.issubset(self.known_shortcut_ids):
            try:
                self._call_sync(
                    PORTAL_BUS_NAME,
                    PORTAL_OBJECT_PATH,
                    PORTAL_IFACE,
                    "ConfigureShortcuts",
                    self.GLib.Variant("(osa{sv})", (self.session_handle, "", {})),
                    None,
                    timeout_ms=5000,
                )
                self.in_flight = False
                emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "shortcuts": self.current_shortcuts,
                        "configured": True,
                    }
                )
                self._pump_queue()
                return
            except Exception:
                if self.bind_attempted_in_session:
                    self.in_flight = False
                    emit({"id": req_id, "ok": False, "code": 2})
                    self._pump_queue()
                    return

        def build_bind(token):
            entries = []
            for spec in specs:
                props = {"description": self.GLib.Variant("s", spec["description"])}
                if spec["preferredTrigger"]:
                    props["preferred_trigger"] = self.GLib.Variant("s", spec["preferredTrigger"])
                entries.append((spec["id"], props))
            return self.GLib.Variant(
                "(oa(sa{sv})sa{sv})",
                (
                    self.session_handle,
                    entries,
                    "",
                    {"handle_token": self.GLib.Variant("s", token)},
                ),
            )

        def done_bind(code, results):
            if self.closed:
                self.in_flight = False
                return
            if code == 0:
                self.bind_attempted_in_session = True
                shortcuts = normalize_portal_shortcuts(results.get("shortcuts", []))
                self._record_shortcuts(shortcuts)
                self.in_flight = False
                emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "shortcuts": shortcuts,
                    }
                )
                self._pump_queue()
                return
            if code == 1:
                self.in_flight = False
                emit({"id": req_id, "ok": False, "cancelled": True})
                self._pump_queue()
                return
            if self.version < 2 and self.bind_attempted_in_session and not retried:
                def after_recreate(recreated):
                    if self.closed:
                        self.in_flight = False
                        return
                    if not recreated:
                        self.in_flight = False
                        emit({"id": req_id, "ok": False, "code": code})
                        self._pump_queue()
                        return
                    self._execute_bind(req_id, specs, retried=True)

                self._recreate_session(after_recreate)
                return

            self.in_flight = False
            emit({"id": req_id, "ok": False, "code": code})
            self._pump_queue()

        self._portal_request_async("BindShortcuts", build_bind, done_bind)

    def _pump_queue(self):
        if self.closed or self.in_flight or not self.queue:
            return
        req = self.queue.pop(0)
        op = req["op"]
        req_id = req["id"]
        if op == "close":
            self.shutdown()
            return

        self.in_flight = True
        if op == "list":
            def build_list(token):
                return self.GLib.Variant(
                    "(oa{sv})",
                    (self.session_handle, {"handle_token": self.GLib.Variant("s", token)}),
                )

            def done_list(code, results):
                self.in_flight = False
                if self.closed:
                    return
                if code == 0:
                    shortcuts = normalize_portal_shortcuts(results.get("shortcuts", []))
                    self._record_shortcuts(shortcuts)
                    emit(
                        {
                            "id": req_id,
                            "ok": True,
                            "shortcuts": shortcuts,
                        }
                    )
                else:
                    emit({"id": req_id, "ok": False, "code": code})
                self._pump_queue()

            self._portal_request_async("ListShortcuts", build_list, done_list, timeout_ms=10_000)
            return

        if op == "bind":
            self._execute_bind(req_id, req["shortcuts"])

    def _on_stdin_readable(self, fd, condition):
        if condition & self.GLib.IO_IN:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                chunk = b""
            if not chunk:
                self.shutdown()
                return False
            self.stdin_buf += chunk
            while b"\n" in self.stdin_buf:
                line_bytes, self.stdin_buf = self.stdin_buf.split(b"\n", 1)
                if len(line_bytes) > MAX_LINE_BYTES:
                    continue
                try:
                    text = line_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                req = parse_request_line(text)
                if req is not None:
                    if req["op"] == "close":
                        self.shutdown()
                        return False
                    self.queue.append(req)
                    self._pump_queue()
            if len(self.stdin_buf) > MAX_LINE_BYTES:
                self.stdin_buf = b""
        if condition & (self.GLib.IO_HUP | self.GLib.IO_ERR):
            self.shutdown()
            return False
        return True

    def shutdown(self, close_session=True):
        if self.closed:
            return
        self.closed = True
        self.queue.clear()
        self.in_flight = False
        for sig_id in self.unix_signal_ids:
            try:
                self.GLib.source_remove(sig_id)
            except Exception:
                pass
        self.unix_signal_ids.clear()
        if self.stdin_watch_id is not None:
            try:
                self.GLib.source_remove(self.stdin_watch_id)
            except Exception:
                pass
            self.stdin_watch_id = None
        self._cancel_active_request(send_close=close_session)
        if self.bus_closed_handler_id is not None and self.bus is not None:
            try:
                self.bus.disconnect(self.bus_closed_handler_id)
            except Exception:
                pass
            self.bus_closed_handler_id = None
        if self.name_owner_sub_id is not None and self.bus is not None:
            try:
                self.bus.signal_unsubscribe(self.name_owner_sub_id)
            except Exception:
                pass
            self.name_owner_sub_id = None
        if self.session_closed_sub_id is not None and self.bus is not None:
            try:
                self.bus.signal_unsubscribe(self.session_closed_sub_id)
            except Exception:
                pass
            self.session_closed_sub_id = None
        for sub_id in self.signal_sub_ids:
            try:
                self.bus.signal_unsubscribe(sub_id)
            except Exception:
                pass
        self.signal_sub_ids.clear()
        handle = self.session_handle
        self.session_handle = None
        if close_session and handle:
            self._close_session_handle(handle)
        if self.loop.is_running():
            self.loop.quit()

    def _install_signal_handlers(self):
        if hasattr(self.GLib, "unix_signal_add"):
            for signum in (signal.SIGTERM, signal.SIGINT):
                try:
                    sig_id = self.GLib.unix_signal_add(
                        self.GLib.PRIORITY_HIGH,
                        signum,
                        self._on_unix_signal,
                    )
                    self.unix_signal_ids.append(sig_id)
                except Exception:
                    pass
        if not self.unix_signal_ids:
            def handle_term(_signum, _frame):
                self.GLib.idle_add(self.shutdown)

            signal.signal(signal.SIGTERM, handle_term)
            signal.signal(signal.SIGINT, handle_term)

    def _on_unix_signal(self):
        self.shutdown()
        return False

    def _is_portal_present_or_activatable(self):
        try:
            has_owner = self._call_sync(
                DBUS_BUS_NAME,
                DBUS_OBJECT_PATH,
                DBUS_IFACE,
                "NameHasOwner",
                self.GLib.Variant("(s)", (PORTAL_BUS_NAME,)),
                self.GLib.VariantType.new("(b)"),
                timeout_ms=3000,
            ).unpack()[0]
            if has_owner:
                return True
        except Exception:
            return False

        try:
            activatable = self._call_sync(
                DBUS_BUS_NAME,
                DBUS_OBJECT_PATH,
                DBUS_IFACE,
                "ListActivatableNames",
                None,
                self.GLib.VariantType.new("(as)"),
                timeout_ms=3000,
            ).unpack()[0]
            return PORTAL_BUS_NAME in activatable
        except Exception:
            return False

    def run(self):
        self._install_signal_handlers()

        try:
            self.bus = self.Gio.bus_get_sync(self.Gio.BusType.SESSION, None)
        except Exception:
            emit({"type": "status", "available": False, "reason": "dbus-unavailable"})
            return 0

        if not self._is_portal_present_or_activatable():
            emit({"type": "status", "available": False, "reason": "portal-unavailable"})
            return 0

        try:
            version_variant = self._call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJECT_PATH,
                DBUS_PROPS_IFACE,
                "Get",
                self.GLib.Variant("(ss)", (PORTAL_IFACE, "version")),
                self.GLib.VariantType.new("(v)"),
                timeout_ms=3000,
            ).unpack()[0]
            version = int(version_variant)
        except Exception:
            emit({"type": "status", "available": False, "reason": "portal-unavailable"})
            return 0

        if version < 1:
            emit({"type": "status", "available": False, "reason": "portal-unavailable"})
            return 0

        self.version = version

        try:
            self.portal_owner = self._call_sync(
                DBUS_BUS_NAME,
                DBUS_OBJECT_PATH,
                DBUS_IFACE,
                "GetNameOwner",
                self.GLib.Variant("(s)", (PORTAL_BUS_NAME,)),
                self.GLib.VariantType.new("(s)"),
                timeout_ms=3000,
            ).unpack()[0]
        except Exception:
            emit({"type": "status", "available": False, "reason": "portal-unavailable"})
            return 0

        self.bus_closed_handler_id = self.bus.connect("closed", self._on_bus_closed)
        self.name_owner_sub_id = self.bus.signal_subscribe(
            DBUS_BUS_NAME,
            DBUS_IFACE,
            "NameOwnerChanged",
            DBUS_OBJECT_PATH,
            PORTAL_BUS_NAME,
            self.Gio.DBusSignalFlags.NONE,
            self._on_name_owner_changed,
        )

        session_token = self._next_token("gs")

        def build_create(handle_token):
            return self.GLib.Variant(
                "(a{sv})",
                (
                    {
                        "handle_token": self.GLib.Variant("s", handle_token),
                        "session_handle_token": self.GLib.Variant("s", session_token),
                    },
                ),
            )

        def after_list(list_code, list_results):
            if self.closed:
                return
            shortcuts = (
                normalize_portal_shortcuts(list_results.get("shortcuts", []))
                if list_code == 0
                else []
            )
            self._record_shortcuts(shortcuts)
            emit(
                {
                    "type": "ready",
                    "available": True,
                    "version": self.version,
                    "shortcuts": shortcuts,
                }
            )
            os.set_blocking(sys.stdin.fileno(), False)
            self.stdin_watch_id = self.GLib.io_add_watch(
                sys.stdin.fileno(),
                self.GLib.IO_IN | self.GLib.IO_HUP | self.GLib.IO_ERR,
                self._on_stdin_readable,
            )

        def after_create(code, results):
            handle = results.get("session_handle") if isinstance(results, dict) else None
            if self.closed:
                if isinstance(handle, str) and handle:
                    self._close_session_handle(handle)
                return
            if code != 0 or not isinstance(handle, str) or not handle:
                emit({"type": "status", "available": False, "reason": "session-failed"})
                self.shutdown()
                return
            self.session_handle = handle
            self._subscribe_session_closed()
            self._subscribe_portal_signals()

            def build_initial_list(token):
                return self.GLib.Variant(
                    "(oa{sv})",
                    (self.session_handle, {"handle_token": self.GLib.Variant("s", token)}),
                )

            self._portal_request_async("ListShortcuts", build_initial_list, after_list, timeout_ms=10_000)

        self._portal_request_async("CreateSession", build_create, after_create, timeout_ms=10_000)
        if not self.closed:
            self.loop.run()
        return 0


def run_self_test():
    assert sanitize_bus_sender(":1.42") == "1_42"
    assert sanitize_bus_sender("1.42") is None
    assert sanitize_bus_sender(":1.42/bad") is None
    assert make_request_path(":1.42", "cindy_req_1") == "/org/freedesktop/portal/desktop/request/1_42/cindy_req_1"

    good = parse_request_line(
        json.dumps(
            {
                "id": 3,
                "op": "bind",
                "shortcuts": [
                    {
                        "id": "voice-input",
                        "description": "Hold to speak",
                        "preferredTrigger": "ALT+space",
                    },
                ],
            }
        )
    )
    assert good is not None and good["id"] == 3 and len(good["shortcuts"]) == 1
    assert parse_request_line('{"id":4,"op":"list"}') == {"id": 4, "op": "list"}
    assert parse_request_line('{"id":5,"op":"close"}') == {"id": 5, "op": "close"}
    assert parse_request_line('{"id":6,"op":"bind","shortcuts":[{"id":"arbitrary","description":"x"}]}') is None
    assert parse_request_line('{"id":61,"op":"bind","shortcuts":[{"id":"region-screenshot","description":"x"}]}') is None
    assert parse_request_line('{"id":7,"op":"bind","shortcuts":[{"id":"voice-input","description":"a"},{"id":"voice-input","description":"b"}]}') is None
    assert parse_request_line('{"id":8,"op":"exec"}') is None
    assert parse_request_line("not-json") is None

    normalized = normalize_portal_shortcuts(
        [
            ("region-screenshot", {"description": "Screenshot", "trigger_description": "Alt+Shift+A"}),
            ("other-app-key", {"description": "Other", "trigger_description": "Ctrl+Q"}),
            ("voice-input", {"description": "Voice", "trigger_description": "Alt+Space"}),
        ]
    )
    assert normalized == [
        {"id": "voice-input", "description": "Voice", "triggerDescription": "Alt+Space"},
    ]

    sess = "/org/freedesktop/portal/desktop/session/1_42/cindy_gs_abc"
    assert parse_portal_activation_signal("Activated", (sess, "voice-input", 1234), sess) == {
        "type": "activated",
        "id": "voice-input",
        "timestamp": 1234,
    }
    assert parse_portal_activation_signal("Deactivated", (sess, "voice-input", 1500), sess) == {
        "type": "deactivated",
        "id": "voice-input",
        "timestamp": 1500,
    }
    assert parse_portal_activation_signal("Activated", ("/other/session", "voice-input", 1234), sess) is None
    assert parse_portal_activation_signal("Activated", (sess, "region-screenshot", 1234), sess) is None
    assert parse_portal_activation_signal("Activated", (sess, "unknown-id", 1234), sess) is None

    print("self-test: ok")
    return 0


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--self-test":
        return run_self_test()
    if len(sys.argv) != 1:
        return 2
    try:
        import gi

        gi.require_version("Gio", "2.0")
        gi.require_version("GLib", "2.0")
        from gi.repository import Gio, GLib
    except Exception:
        emit({"type": "status", "available": False, "reason": "gi-unavailable"})
        return 0
    return GlobalShortcutsClient(Gio, GLib).run()


if __name__ == "__main__":
    raise SystemExit(main())
