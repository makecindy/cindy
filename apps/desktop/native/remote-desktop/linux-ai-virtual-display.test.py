"""No compositor connection: exercise Hyprland AI virtual display helper behavior."""
import importlib.util
import json
import pathlib
import re
import sys
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "ai_virtual_display",
    pathlib.Path(__file__).with_name("linux-ai-virtual-display.py"),
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class FakeHyprland:
    def __init__(self, clients=None, dispatch_replies=None, workspaces=None, keyword_replies=None):
        self.monitors = {
            "DP-1": {
                "name": "DP-1",
                "width": 2560,
                "height": 1440,
                "x": 0,
                "y": 0,
                "scale": 1,
                "transform": 0,
            }
        }
        self.active = {"DP-1": "1"}
        self.focused = "DP-1"
        self.ws_map = {"1": "DP-1"}
        if workspaces:
            self.ws_map.update(workspaces)
        self.ws_rules = []
        self.clients = [dict(c) for c in (clients or [])]
        for client in self.clients:
            ws = client.get("workspace")
            if isinstance(ws, dict) and isinstance(ws.get("name"), str) and ws["name"]:
                self.ws_map.setdefault(ws["name"], "DP-1")
        self.calls = []
        self.dispatch_replies = dict(dispatch_replies or {})
        self.keyword_replies = dict(keyword_replies or {})

    def _next_workspace_name(self):
        candidate = 2
        while str(candidate) in self.ws_map:
            candidate += 1
        return str(candidate)

    def _find_client(self, address):
        for client in self.clients:
            if client.get("address") == address:
                return client
        return None

    def _workspace_entry(self, ws_name):
        if ws_name.isdigit():
            return {"id": int(ws_name), "name": ws_name}
        if ws_name == "special" or ws_name.startswith("special:"):
            return {"id": -98, "name": ws_name}
        return {"id": -1337, "name": ws_name}

    def visible_monitor(self, address):
        client = self._find_client(address)
        if not client:
            return None
        ws = client.get("workspace")
        if not isinstance(ws, dict):
            return None
        ws_name = ws.get("name")
        mon = self.ws_map.get(ws_name)
        if mon and self.active.get(mon) == ws_name:
            return mon
        return None

    def client_workspace(self, address):
        client = self._find_client(address)
        if not client or not isinstance(client.get("workspace"), dict):
            return None
        return client["workspace"].get("name")

    def move_client_to_workspace(self, ws_name, address):
        client = self._find_client(address)
        if not client:
            return "Window not found"
        if ws_name not in self.ws_map:
            bound = next(
                (mon for rule_ws, mon, _ in self.ws_rules if rule_ws == ws_name and mon in self.monitors),
                self.focused,
            )
            self.ws_map[ws_name] = bound
        client["workspace"] = self._workspace_entry(ws_name)
        return "ok"

    def move_workspace_to_monitor(self, ws_name, monitor):
        if monitor not in self.monitors:
            return "Monitor not found"
        old_monitor = self.ws_map.get(ws_name)
        if old_monitor is None:
            return "Workspace not found"
        if old_monitor == monitor:
            return "ok"
        was_active = self.active.get(old_monitor) == ws_name
        if was_active:
            replacement = self._next_workspace_name()
            self.ws_map[replacement] = old_monitor
            self.active[old_monitor] = replacement
        self.ws_map[ws_name] = monitor
        if was_active and old_monitor == self.focused:
            self.active[monitor] = ws_name
            self.focused = monitor
        return "ok"

    def __call__(self, *args):
        self.calls.append(args)
        if args == ("-j", "monitors", "all"):
            return json.dumps(
                [
                    dict(mon, activeWorkspace={"name": self.active[name]})
                    for name, mon in self.monitors.items()
                ]
            )
        if args == ("-j", "clients"):
            return json.dumps(self.clients)
        if args[:3] == ("output", "create", "headless"):
            name = args[3]
            self.monitors[name] = {
                "name": name,
                "width": 1920,
                "height": 1080,
                "x": 2560,
                "y": 0,
                "scale": 1,
                "transform": 0,
            }
            default_ws = next(
                (rule_ws for rule_ws, mon, is_default in self.ws_rules if mon == name and is_default),
                None,
            )
            ws_name = default_ws or self._next_workspace_name()
            self.ws_map[ws_name] = name
            self.active[name] = ws_name
            return "ok"
        if args[:2] == ("output", "remove"):
            name = args[2]
            self.monitors.pop(name, None)
            self.active.pop(name, None)
            for ws_name, mon in list(self.ws_map.items()):
                if mon == name:
                    self.ws_map[ws_name] = "DP-1"
            return "ok"
        if args[0] == "keyword" and len(args) >= 3:
            reply = self.keyword_replies.get(args[1], "ok")
            if reply != "ok":
                return reply
            fields = args[2].split(",")
            if args[1] == "workspace":
                ws_name = fields[0].removeprefix("name:")
                mon = next((f.removeprefix("monitor:") for f in fields[1:] if f.startswith("monitor:")), "")
                is_default = "default:true" in fields[1:]
                self.ws_rules.append((ws_name, mon, is_default))
                return "ok"
            if args[1] == "monitor":
                mon_name = fields[0]
                match = re.match(r"(\d+)x(\d+)", fields[1])
                pos_x, pos_y = fields[2].split("x", 1)
                if mon_name in self.monitors and match:
                    self.monitors[mon_name].update(
                        width=int(match.group(1)),
                        height=int(match.group(2)),
                        x=int(pos_x),
                        y=int(pos_y),
                    )
                return "ok"
        if args[0] == "dispatch" and len(args) >= 3:
            reply = self.dispatch_replies.get(args[1], "ok")
            if reply != "ok":
                return reply
            if args[1] == "movetoworkspacesilent":
                ws_ref, addr = args[2].split(",address:", 1)
                return self.move_client_to_workspace(ws_ref.removeprefix("name:"), addr)
            if args[1] == "moveworkspacetomonitor":
                ws_ref, mon = args[2].split(" ", 1)
                return self.move_workspace_to_monitor(ws_ref.removeprefix("name:"), mon)
        return "ok"


class AiVirtualDisplayHelperTests(unittest.TestCase):
    def fixture(self, clients=None, dispatch_replies=None, workspaces=None, keyword_replies=None):
        hypr = FakeHyprland(
            clients=clients,
            dispatch_replies=dispatch_replies,
            workspaces=workspaces,
            keyword_replies=keyword_replies,
        )
        owner = module.AiVirtualDisplay(run=hypr)
        return owner, hypr.monitors, hypr.calls, hypr.ws_map, hypr

    def test_window_id_takes_precedence_over_pid_when_process_owns_multiple_windows(self):
        clients = [
            {"pid": 555, "address": "0x111", "title": "First"},
            {"pid": 555, "address": "0x222", "title": "Second"},
        ]
        owner, _, calls, _, _ = self.fixture(clients=clients)
        owner.create(1920, 1080)
        calls.clear()

        res = owner.move_window(pid=555, window_id="0x222")
        self.assertEqual(res, {"ok": True, "moved": True, "focusPreserved": True})
        self.assertIn(
            ("dispatch", "movetoworkspacesilent", f"name:{owner.workspace_name},address:0x222"),
            calls,
        )
        self.assertNotIn(
            ("dispatch", "movetoworkspacesilent", f"name:{owner.workspace_name},address:0x111"),
            calls,
        )

    def test_uses_unique_workspace_leaving_existing_cindy_ai_workspace_untouched(self):
        clients = [{"pid": 555, "address": "0x222", "title": "Agent Browser"}]
        owner, _, calls, ws_map, _ = self.fixture(
            clients=clients,
            workspaces={"CindyAI": "DP-1"},
        )
        owner.create(1920, 1080)
        calls.clear()

        self.assertEqual(owner.workspace_name, owner.name)
        self.assertNotEqual(owner.workspace_name, "CindyAI")

        res = owner.move_window(pid=555)
        self.assertEqual(res, {"ok": True, "moved": True, "focusPreserved": True})
        self.assertEqual(ws_map["CindyAI"], "DP-1")
        self.assertEqual(ws_map[owner.workspace_name], owner.name)
        self.assertFalse(
            any("name:CindyAI," in str(c) or "name:CindyAI " in str(c) for c in calls)
        )

    def test_missing_window_id_does_not_fall_back_to_another_window_of_same_pid(self):
        clients = [{"pid": 555, "address": "0x111", "title": "First"}]
        owner, _, calls, _, _ = self.fixture(clients=clients)
        owner.create(1920, 1080)
        calls.clear()

        res = owner.move_window(pid=555, window_id="0x999")
        self.assertEqual(res, {"ok": False, "error": "VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"})
        self.assertFalse(any(c[0] == "dispatch" for c in calls))

    def test_reports_route_failed_when_either_hyprland_dispatch_rejects(self):
        clients = [{"pid": 555, "address": "0x111", "title": "Browser"}]

        owner1, _, _, _, _ = self.fixture(
            clients=clients,
            dispatch_replies={"movetoworkspacesilent": "Window not found"},
        )
        owner1.create(1920, 1080)
        self.assertEqual(
            owner1.move_window(pid=555),
            {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"},
        )

        owner2, _, _, _, _ = self.fixture(
            clients=clients,
            dispatch_replies={"moveworkspacetomonitor": "Monitor not found"},
        )
        owner2.create(1920, 1080)
        self.assertEqual(
            owner2.move_window(pid=555),
            {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"},
        )

    def test_create_and_destroy_remove_only_owned_headless_output(self):
        owner, monitors, _, _, _ = self.fixture()
        created = owner.create(1920, 1080)
        self.assertTrue(created["ok"])
        self.assertIn(owner.name, monitors)
        owner.destroy()
        self.assertNotIn(owner.name, monitors)
        self.assertIn("DP-1", monitors)

    def test_moved_window_is_visible_on_virtual_display_and_restored_on_destroy(self):
        clients = [
            {"pid": 101, "address": "0xaa", "title": "Agent Browser", "workspace": {"id": 1, "name": "1"}},
            {"pid": 102, "address": "0xbb", "title": "User Editor", "workspace": {"id": 1, "name": "1"}},
        ]
        owner, monitors, _, _, hypr = self.fixture(clients=clients)
        created = owner.create(1280, 800)
        self.assertTrue(created["ok"])
        self.assertEqual(created["width"], 1280)
        self.assertEqual(created["height"], 800)
        self.assertEqual(hypr.active[owner.name], owner.workspace_name)
        self.assertEqual(hypr.visible_monitor("0xaa"), "DP-1")

        res = owner.move_window(window_id="0xaa")
        self.assertEqual(res, {"ok": True, "moved": True, "focusPreserved": True})
        self.assertEqual(hypr.visible_monitor("0xaa"), owner.name)
        self.assertEqual(hypr.visible_monitor("0xbb"), "DP-1")
        self.assertEqual(hypr.focused, "DP-1")

        res_repeat = owner.move_window(window_id="0xaa")
        self.assertEqual(res_repeat, {"ok": True, "moved": True, "focusPreserved": True})
        self.assertEqual(hypr.visible_monitor("0xaa"), owner.name)

        owner.destroy()
        self.assertNotIn(owner.name, monitors)
        self.assertEqual(hypr.client_workspace("0xaa"), "1")
        self.assertEqual(hypr.visible_monitor("0xaa"), "DP-1")
        self.assertEqual(hypr.visible_monitor("0xbb"), "DP-1")

    def test_control_moving_active_primary_workspace_displays_it_on_target_monitor(self):
        clients = [
            {"pid": 101, "address": "0xaa", "title": "Primary App", "workspace": {"id": 1, "name": "1"}},
        ]
        hypr = FakeHyprland(clients=clients)
        self.assertEqual(hypr("output", "create", "headless", "HEADLESS-CTRL"), "ok")
        self.assertEqual(hypr("dispatch", "moveworkspacetomonitor", "1 HEADLESS-CTRL"), "ok")
        self.assertEqual(hypr.active["HEADLESS-CTRL"], "1")
        self.assertEqual(hypr.visible_monitor("0xaa"), "HEADLESS-CTRL")

    def test_destroy_restores_named_and_special_workspaces_and_skips_closed_or_user_moved_windows(self):
        clients = [
            {"pid": 201, "address": "0x11", "title": "Named", "workspace": {"id": -1337, "name": "work"}},
            {"pid": 202, "address": "0x22", "title": "Scratch", "workspace": {"id": -98, "name": "special:notes"}},
            {"pid": 203, "address": "0x33", "title": "UserMoved", "workspace": {"id": 1, "name": "1"}},
            {"pid": 204, "address": "0x44", "title": "Closed", "workspace": {"id": 1, "name": "1"}},
        ]
        owner, monitors, calls, _, hypr = self.fixture(
            clients=clients,
            workspaces={"work": "DP-1", "special:notes": "DP-1", "3": "DP-1"},
        )
        owner.create(1280, 800)
        for addr in ("0x11", "0x22", "0x33", "0x44"):
            self.assertTrue(owner.move_window(window_id=addr)["ok"])

        hypr.move_client_to_workspace("3", "0x33")
        hypr.clients = [c for c in hypr.clients if c["address"] != "0x44"]
        calls.clear()

        owner.destroy()
        self.assertNotIn(owner.name, monitors)
        self.assertEqual(hypr.client_workspace("0x11"), "work")
        self.assertEqual(hypr.client_workspace("0x22"), "special:notes")
        self.assertEqual(hypr.client_workspace("0x33"), "3")
        self.assertIn(("dispatch", "movetoworkspacesilent", "name:work,address:0x11"), calls)
        self.assertIn(("dispatch", "movetoworkspacesilent", "special:notes,address:0x22"), calls)
        self.assertFalse(any("address:0x33" in str(c) for c in calls))
        self.assertFalse(any("address:0x44" in str(c) for c in calls))

    def test_create_fails_before_creating_output_when_workspace_rule_is_rejected(self):
        owner, monitors, calls, _, _ = self.fixture(keyword_replies={"workspace": "invalid keyword"})
        with self.assertRaisesRegex(RuntimeError, "workspace rule rejected"):
            owner.create(1280, 800)
        self.assertFalse(owner.created)
        self.assertNotIn(owner.name, monitors)
        self.assertFalse(any(c[:2] == ("output", "create") for c in calls))

    def test_destroy_still_removes_output_when_restoring_window_raises(self):
        clients = [
            {"pid": 101, "address": "0xaa", "title": "Agent Browser", "workspace": {"id": 1, "name": "1"}},
        ]
        owner, monitors, _, _, hypr = self.fixture(clients=clients)
        owner.create(1280, 800)
        self.assertTrue(owner.move_window(window_id="0xaa")["ok"])

        def flaky_run(*args):
            if args[:2] == ("dispatch", "movetoworkspacesilent"):
                raise RuntimeError("transient dispatch error")
            return hypr(*args)

        owner.run = flaky_run
        owner.destroy()
        self.assertFalse(owner.created)
        self.assertNotIn(owner.name, monitors)

    def test_main_loop_echoes_req_id_for_every_command(self):
        import io
        import os
        from unittest import mock

        clients = [{"pid": 555, "address": "0x222", "title": "Agent Browser"}]
        owner, _, _, _, _ = self.fixture(clients=clients)

        r_fd, w_fd = os.pipe()
        try:
            commands = [
                {"op": "create", "width": 1920, "height": 1080, "reqId": 1},
                {"op": "move-window", "pid": 555, "reqId": 2},
                {"op": "move-window", "pid": 999, "reqId": 3},
                {"op": "destroy", "reqId": 4},
            ]
            os.write(w_fd, ("\n".join(json.dumps(c) for c in commands) + "\n").encode("utf-8"))
            os.close(w_fd)
            w_fd = None

            out_buf = io.StringIO()
            with os.fdopen(r_fd, "rb", closefd=True) as fake_stdin:
                r_fd = None
                with (
                    mock.patch.object(module, "AiVirtualDisplay", return_value=owner),
                    mock.patch.object(sys, "stdin", fake_stdin),
                    mock.patch.object(sys, "stdout", out_buf),
                    mock.patch.object(sys, "argv", ["linux-ai-virtual-display.py"]),
                ):
                    rc = module.main()
            self.assertEqual(rc, 0)
            replies = [json.loads(line) for line in out_buf.getvalue().splitlines() if line.strip()]
            self.assertEqual([r.get("reqId") for r in replies], [1, 2, 3, 4])
            self.assertTrue(replies[0]["ok"])
            self.assertTrue(replies[1]["ok"])
            self.assertEqual(replies[2], {"ok": False, "error": "VIRTUAL_DISPLAY_WINDOW_NOT_FOUND", "reqId": 3})
            self.assertEqual(replies[3], {"ok": True, "destroyed": True, "reqId": 4})
        finally:
            if w_fd is not None:
                os.close(w_fd)
            if r_fd is not None:
                os.close(r_fd)


if __name__ == "__main__":
    unittest.main()
