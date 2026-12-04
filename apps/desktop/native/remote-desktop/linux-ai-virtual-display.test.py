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
    def fixture(self, clients=None, dispatch_replies=None):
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
                return replies.get(args[1], "ok")
            return "ok"

        owner = module.AiVirtualDisplay(run=run)
        return owner, monitors, calls

    def test_window_id_takes_precedence_over_pid_when_process_owns_multiple_windows(self):
        clients = [
            {"pid": 555, "address": "0x111", "title": "First"},
            {"pid": 555, "address": "0x222", "title": "Second"},
        ]
        owner, _, calls = self.fixture(clients=clients)
        owner.create(1920, 1080)
        calls.clear()

        res = owner.move_window(pid=555, window_id="0x222")
        self.assertEqual(res, {"ok": True, "moved": True, "focusPreserved": True})
        self.assertIn(
            ("dispatch", "movetoworkspacesilent", "name:CindyAI,address:0x222"),
            calls,
        )
        self.assertNotIn(
            ("dispatch", "movetoworkspacesilent", "name:CindyAI,address:0x111"),
            calls,
        )

    def test_missing_window_id_does_not_fall_back_to_another_window_of_same_pid(self):
        clients = [{"pid": 555, "address": "0x111", "title": "First"}]
        owner, _, calls = self.fixture(clients=clients)
        owner.create(1920, 1080)
        calls.clear()

        res = owner.move_window(pid=555, window_id="0x999")
        self.assertEqual(res, {"ok": False, "error": "VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"})
        self.assertFalse(any(c[0] == "dispatch" for c in calls))

    def test_reports_route_failed_when_either_hyprland_dispatch_rejects(self):
        clients = [{"pid": 555, "address": "0x111", "title": "Browser"}]

        owner1, _, _ = self.fixture(
            clients=clients,
            dispatch_replies={"movetoworkspacesilent": "Window not found"},
        )
        owner1.create(1920, 1080)
        self.assertEqual(
            owner1.move_window(pid=555),
            {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"},
        )

        owner2, _, _ = self.fixture(
            clients=clients,
            dispatch_replies={"moveworkspacetomonitor": "Monitor not found"},
        )
        owner2.create(1920, 1080)
        self.assertEqual(
            owner2.move_window(pid=555),
            {"ok": False, "error": "VIRTUAL_DISPLAY_ROUTE_FAILED"},
        )

    def test_create_and_destroy_remove_only_owned_headless_output(self):
        owner, monitors, _ = self.fixture()
        created = owner.create(1920, 1080)
        self.assertTrue(created["ok"])
        self.assertIn(owner.name, monitors)
        owner.destroy()
        self.assertNotIn(owner.name, monitors)
        self.assertIn("DP-1", monitors)


if __name__ == "__main__":
    unittest.main()
