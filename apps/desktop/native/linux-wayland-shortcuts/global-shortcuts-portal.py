#!/usr/bin/env python3
"""Wayland GlobalShortcuts portal client (org.freedesktop.portal.GlobalShortcuts).

Protocol: newline-delimited JSON on stdin/stdout.
- Startup emits either:
  - {"type":"ready","available":true,"version":N,"shortcuts":[...]}
  - {"type":"status","available":false,"reason":"..."} (and exits 0)
- Stdin commands:
  - {"id":N,"op":"list"}
  - {"id":N,"op":"bind","shortcuts":[{"id":"voice-input","description":"...","preferredTrigger":"..."},...]}
  - {"id":N,"op":"close"}
- Unsolicited portal signals:
  - {"type":"activated","id":"...","timestamp":N}
  - {"type":"deactivated","id":"...","timestamp":N}
  - {"type":"shortcuts-changed","shortcuts":[...]}

Security & privacy:
- Connects ONLY to the session D-Bus org.freedesktop.portal.Desktop service.
- Strictly filters Activated/Deactivated/ShortcutsChanged to this process's own
  session_handle and allowlisted shortcut IDs.
- Never installs low-level input hooks or logs keystrokes.
"""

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
        self.session_handle = None
        self.signal_sub_ids = []
        self.stdin_watch_id = None
        self.stdin_buf = b""
        self.closed = False
        self.in_flight = False
        self.queue = []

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

    def _portal_request_async(self, method, build_params, on_done, timeout_ms=REQUEST_TIMEOUT_MS):
        handle_token = self._next_token("req")
        expected_path = make_request_path(self.bus.get_unique_name(), handle_token)
        if not expected_path:
            on_done(2, {})
            return

        state = {"done": False, "sub_id": None, "timer_id": None, "path": expected_path}

        def finish(code, results):
            if state["done"]:
                return
            state["done"] = True
            if state["sub_id"] is not None:
                self.bus.signal_unsubscribe(state["sub_id"])
                state["sub_id"] = None
            if state["timer_id"] is not None:
                self.GLib.source_remove(state["timer_id"])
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
                # Re-subscribe if a non-standard portal chose a different request path.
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

    def _on_portal_signal(self, _conn, _sender, _obj_path, _iface, signal_name, params):
        if not self.session_handle:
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
                emit(
                    {
                        "type": "shortcuts-changed",
                        "shortcuts": normalize_portal_shortcuts(unpacked[1]),
                    }
                )

    def _subscribe_portal_signals(self):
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
                if code == 0:
                    emit(
                        {
                            "id": req_id,
                            "ok": True,
                            "shortcuts": normalize_portal_shortcuts(results.get("shortcuts", [])),
                        }
                    )
                else:
                    emit({"id": req_id, "ok": False, "code": code})
                self._pump_queue()

            self._portal_request_async("ListShortcuts", build_list, done_list, timeout_ms=10_000)
            return

        if op == "bind":
            specs = req["shortcuts"]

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
                self.in_flight = False
                if code == 0:
                    emit(
                        {
                            "id": req_id,
                            "ok": True,
                            "shortcuts": normalize_portal_shortcuts(results.get("shortcuts", [])),
                        }
                    )
                elif code == 1:
                    emit({"id": req_id, "ok": False, "cancelled": True})
                else:
                    emit({"id": req_id, "ok": False, "code": code})
                self._pump_queue()

            self._portal_request_async("BindShortcuts", build_bind, done_bind)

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
                    self.queue.append(req)
                    self._pump_queue()
            if len(self.stdin_buf) > MAX_LINE_BYTES:
                self.stdin_buf = b""
        if condition & (self.GLib.IO_HUP | self.GLib.IO_ERR):
            self.shutdown()
            return False
        return True

    def shutdown(self):
        if self.closed:
            return
        self.closed = True
        if self.stdin_watch_id is not None:
            self.GLib.source_remove(self.stdin_watch_id)
            self.stdin_watch_id = None
        for sub_id in self.signal_sub_ids:
            try:
                self.bus.signal_unsubscribe(sub_id)
            except Exception:
                pass
        self.signal_sub_ids.clear()
        if self.bus is not None and self.session_handle:
            try:
                self._call_sync(
                    PORTAL_BUS_NAME,
                    self.session_handle,
                    SESSION_IFACE,
                    "Close",
                    None,
                    None,
                    timeout_ms=2000,
                )
            except Exception:
                pass
            self.session_handle = None
        if self.loop.is_running():
            self.loop.quit()

    def run(self):
        try:
            self.bus = self.Gio.bus_get_sync(self.Gio.BusType.SESSION, None)
        except Exception:
            emit({"type": "status", "available": False, "reason": "dbus-unavailable"})
            return 0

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
        except Exception:
            has_owner = False

        if not has_owner:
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
            shortcuts = (
                normalize_portal_shortcuts(list_results.get("shortcuts", []))
                if list_code == 0
                else []
            )
            emit(
                {
                    "type": "ready",
                    "available": True,
                    "version": version,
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
            if code != 0 or not isinstance(handle, str) or not handle:
                emit({"type": "status", "available": False, "reason": "session-failed"})
                self.shutdown()
                return
            self.session_handle = handle
            self._subscribe_portal_signals()

            def build_initial_list(token):
                return self.GLib.Variant(
                    "(oa{sv})",
                    (self.session_handle, {"handle_token": self.GLib.Variant("s", token)}),
                )

            self._portal_request_async("ListShortcuts", build_initial_list, after_list, timeout_ms=10_000)

        self._portal_request_async("CreateSession", build_create, after_create, timeout_ms=10_000)

        def handle_term(_signum, _frame):
            self.GLib.idle_add(self.shutdown)

        signal.signal(signal.SIGTERM, handle_term)
        signal.signal(signal.SIGINT, handle_term)
        self.loop.run()
        return 0


def run_self_test():
    # 1. Bus sender sanitization and request path formatting.
    assert sanitize_bus_sender(":1.42") == "1_42"
    assert sanitize_bus_sender("1.42") is None
    assert sanitize_bus_sender(":1.42/bad") is None
    assert make_request_path(":1.42", "cindy_req_1") == "/org/freedesktop/portal/desktop/request/1_42/cindy_req_1"

    # 2. Strict shortcut request parsing and allowlist enforcement.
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
    # Non-allowlisted shortcut IDs (including region-screenshot), duplicates, and unknown ops rejected.
    assert parse_request_line('{"id":6,"op":"bind","shortcuts":[{"id":"arbitrary","description":"x"}]}') is None
    assert parse_request_line('{"id":61,"op":"bind","shortcuts":[{"id":"region-screenshot","description":"x"}]}') is None
    assert parse_request_line('{"id":7,"op":"bind","shortcuts":[{"id":"voice-input","description":"a"},{"id":"voice-input","description":"b"}]}') is None
    assert parse_request_line('{"id":8,"op":"exec"}') is None
    assert parse_request_line("not-json") is None

    # 3. Portal shortcut normalization drops non-allowlisted IDs.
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

    # 4. Signal filtering rejects foreign sessions and non-allowlisted shortcut IDs.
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
