import importlib.util
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch


class LinuxShortcutKeymapTest(unittest.TestCase):
    def setUp(self):
        display_read, display_write = os.pipe()
        with os.fdopen(display_read) as ready, os.fdopen(display_write, "w") as descriptor:
            server = subprocess.Popen(
                ["Xvfb", "-displayfd", str(display_write), "-nolisten", "tcp", "-noreset"],
                pass_fds=(display_write,),
            )
            descriptor.close()
            self.addCleanup(server.wait, 5)
            self.addCleanup(server.terminate)
            display_number = ready.readline().strip()
            self.assertTrue(display_number.isdecimal())

        helper = Path(__file__).with_name("linux-x11-text-insertion.py")
        spec = importlib.util.spec_from_file_location("voice_x11", helper)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with patch.dict(os.environ, DISPLAY=f":{display_number}"):
            self.backend = module.X11Backend()
        self.addCleanup(self.backend.close)

    def key(self, name, down):
        backend = self.backend
        symbol = backend._x11.XStringToKeysym(name.encode("ascii"))
        code = backend._x11.XKeysymToKeycode(backend.display, symbol)
        self.assertNotEqual(code, 0)
        backend._fake_key(code, down)
        backend._x11.XSync(backend.display, 0)

    def assert_chord(self, pressed, target_down, extra=False):
        self.assertEqual(self.backend.shortcut_state("Ctrl+Shift+Space"), {
            "ok": True, "pressed": pressed, "targetDown": target_down, "extraKeyDown": extra,
        })

    def test_modifier_groups_and_extra_keys(self):
        for modifier, other in [("Control", "Shift_L"), ("Shift", "Control_L")]:
            for first_side, last_side in [("L", "R"), ("R", "L")]:
                with self.subTest(modifier=modifier, first_side=first_side):
                    first = f"{modifier}_{first_side}"
                    last = f"{modifier}_{last_side}"
                    for key in [first, last, other, "space"]:
                        self.key(key, True)
                    self.assert_chord(True, True)
                    self.key(first, False)
                    self.assert_chord(True, True)
                    for extra in ["Alt_L", "a"]:
                        self.key(extra, True)
                        self.assert_chord(False, True, extra=True)
                        self.key(extra, False)
                        self.assert_chord(True, True)
                    self.key(last, False)
                    self.assert_chord(False, True)
                    self.key(other, False)
                    self.key("space", False)
                    self.assert_chord(False, False)


if __name__ == "__main__":
    unittest.main()
