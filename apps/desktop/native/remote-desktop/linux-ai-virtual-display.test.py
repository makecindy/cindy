"""No compositor connection: exercise Hyprland AI virtual display helper behavior."""
import importlib.util
import json
import pathlib
import sys
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "ai_virtual_display",
    pathlib.Path(__file__).with_name("linux-ai-virtual-display.py"),
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AiVirtualDisplayHelperTests(unittest.TestCase):
    def fixture(self, clients=None, dispatch_replies=None, workspaces=None):
        primary = {
            "name": "DP-1",
            "width": 2560,
            "height": 1440,
            "x": 0,
            "y": 0,
            "scale": 1,
            "transform": 0,
        }
        monitors = {primary["name"]: primary}
        ws_map = dict(workspaces or {})
        calls = []
        replies = dict(dispatch_replies or {})

        def run(*args):
            calls.append(args)
            if args == ("-j", "monitors", "all"):
                return json.dumps(list(monitors.values()))
            if args == ("-j", "clients"):
                return json.dumps(clients or [])
            if args[:2] == ("output", "create"):
                monitors[args[-1]] = {
                    "name": args[-1],
                    "width": 1920,
                    "height": 1080,
                    "x": 2560,
                    "y": 0,
                    "scale": 1,
                    "transform": 0,
                }
                return "ok"
            if args[:2] == ("output", "remove"):
                monitors.pop(args[-1], None)
                return "ok"
            if args[:2] == ("keyword", "monitor"):
                return "ok"
            if args[0] == "dispatch" and len(args) >= 2:
                reply = replies.get(args[1], "ok")
                if reply == "ok" and args[1] == "moveworkspacetomonitor":
                    ws_ref, mon = args[2].split(" ", 1)
                    ws_name = ws_ref.removeprefix("name:")
                    ws_map[ws_name] = mon
                return reply
            return "ok"

        owner = module.AiVirtualDisplay(run=run)
        return owner, monitors, calls, ws_map

    def test_window_id_takes_precedence_over_pid_when_process_owns_multiple_windows(self):
        clients = [
            {"pid": 555, "address": "0x111", "title": "First"},
            {"pid": 555, "address": "0x222", "title": "Second"},
        ]
        owner, _, calls, _ = self.fixture(clients=clients)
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
        owner, _, calls, ws_map = self.fixture(
            clients=clients,
            workspaces={"CindyAI": "DP-1"},
        )
        owner.create(1920, 1080)
        calls.clear()

        self.assertEqual(owner.workspace_name, owner.name)
        self.assertNotEqual(owner.workspace_name, "CindyAI")

        res = owner.move_window(pid=555)
        self.assertEqual(res, {"ok": True, "moved": True, "focusPreserved": True})
        # The pre-existing user workspace named "CindyAI" must remain on DP-1.
        self.assertEqual(ws_map["CindyAI"], "DP-1")
        self.assertEqual(ws_map[owner.workspace_name], owner.name)
        self.assertFalse(
            any("name:CindyAI," in str(c) or "name:CindyAI " in str(c) for c in calls)
        )

    def test_missing_window_id_does_not_fall_back_to_another_window_of_same_pid(self):
        clients = [{"pid": 555, "address": "0x111", "title": "First"}]
        owner, _, calls, _ = self.fixture(clients=clients)
        owner.create(1920, 1080)
        calls.clear()

        res = owner.move_window(pid=555, window_id="0x999")
        self.assertEqual(res, {"ok": False, "error": "VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"})
        self.assertFalse(any(c[0] == "dispatch" for c in calls))

    def test_reports_route_failed_when_either_hyprland_dispatch_rejects(self):
        clients = [{"pid": 555, "address": "0x111", "title": "Browser"}]

        owner1, _, _, _ = self.fixture(
            clients=clients,
            dispatch_replies={"movetoworkspacesilent": "Window not found"},
        )
        owner1.create(1920, 1080)
        self.assertEqual(
            owner1.move_window(pid=555),
            {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"},
        )

        owner2, _, _, _ = self.fixture(
            clients=clients,
            dispatch_replies={"moveworkspacetomonitor": "Monitor not found"},
        )
        owner2.create(1920, 1080)
        self.assertEqual(
            owner2.move_window(pid=555),
            {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"},
        )

    def test_create_and_destroy_remove_only_owned_headless_output(self):
        owner, monitors, _, _ = self.fixture()
        created = owner.create(1920, 1080)
        self.assertTrue(created["ok"])
        self.assertIn(owner.name, monitors)
        owner.destroy()
        self.assertNotIn(owner.name, monitors)
        self.assertIn("DP-1", monitors)

    def test_main_loop_echoes_req_id_for_every_command(self):
        import io
        import os
        from unittest import mock

        clients = [{"pid": 555, "address": "0x222", "title": "Agent Browser"}]
        owner, _, _, _ = self.fixture(clients=clients)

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
