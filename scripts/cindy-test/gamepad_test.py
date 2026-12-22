import queue
import threading
import unittest
from unittest.mock import Mock, patch

from gamepad import Cancelled, Controller, Failure, Target, parse_move, parse_steer, read_input


class StickTests(unittest.TestCase):
    def setUp(self):
        self.stop = threading.Event()
        self.target = Mock()
        self.neutral = (0, 0, 0, 0, 0, 0)
        self.target.states.return_value = {0: self.neutral}
        self.controller = Controller(self.target, self.stop)
        self.device = Mock()

    def test_direction_and_ranges(self):
        self.assertEqual(parse_move(b"move 0 100 1800"), (0, 32767, 1800))
        self.assertEqual(parse_move(b"move -100 0 100"), (-32767, 0, 100))
        for command in [b"move 0 0 200", b"move 101 1 500", b"move 0 1 99",
                        b"move 2 2 1801", b"move 2 2 100\n", b"click 2 2 100"]:
            with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_INVALID_MOVE"):
                self.controller.move(self.device, command)
        self.device.update.assert_not_called()

    def test_steer_parser_rejects_invalid_input(self):
        self.assertEqual(parse_steer(b"steer 0 0"), (0, 0))
        self.assertEqual(parse_steer(b"steer -100 100"), (-32767, 32767))
        for line in [b"steer 0 -101", b"steer 100 0\n", b"steer 1.5 0", b"steer 1 0 100", b"move 10 0"]:
            with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_INVALID_MOVE"):
                parse_steer(line)

    def test_steering_ack_requires_exact_readback_including_neutral(self):
        active = {0: (0, 0, 100, 200, 0, 0)}
        self.target.states.side_effect = [active, active, {0: self.neutral}]
        with patch.object(self.stop, "wait") as wait:
            self.controller.confirm_axes((0, 0))
            self.assertEqual(wait.call_count, 2)
            self.target.states.side_effect = None
            self.target.states.return_value = active
            with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_UNVERIFIED"):
                self.controller.confirm_axes((0, 0))
            self.target.states.return_value = {0: self.neutral, 1: self.neutral}
            with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_CONFLICT"):
                self.controller.confirm_axes((0, 0))

    def simulate_steer(self, read):
        self.now = 0.0
        self.target.states.return_value = {}
        self.log = []

        def set_axes(x_value=0, y_value=0):
            self.target.states.return_value = {0: (0, 0, x_value, y_value, 0, 0)}
            self.log.append((x_value, y_value))

        self.device.reset.side_effect = set_axes
        self.device.left_joystick.side_effect = set_axes
        commands = Mock()
        commands.get.side_effect = read
        driver = Mock()
        driver.VX360Gamepad.return_value = self.device
        with patch.dict("sys.modules", {"vgamepad": driver}), patch("builtins.print"), \
                patch("gamepad.time.monotonic", side_effect=lambda: self.now), \
                patch.object(self.controller, "wait"):
            self.controller.run(commands)

    def test_steering_updates_hold_until_released(self):
        remaining = [b"steer 0 100", b"steer -100 0", b"steer 0 0"]

        def read(timeout):
            if remaining:
                self.now += 0.2
                return remaining.pop(0)
            self.now += 0.25
            if self.now > 1.0:
                self.stop.set()
            raise queue.Empty

        with self.assertRaises(Cancelled):
            self.simulate_steer(read)
        self.assertEqual(self.log, [(0, 0), (0, 32767), (-32767, 0), (0, 0), (0, 0)])
        self.assertEqual(self.device.update.call_count, 5)

    def test_steering_watchdog_releases_on_missing_input_or_late_command(self):
        for late in [False, True]:
            def read(timeout):
                if len(self.log) == 1:
                    return b"steer 0 100"
                self.now += timeout
                if self.now >= 0.3 and late:
                    return b"steer 0 50"
                raise queue.Empty

            with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_TIMEOUT"):
                self.simulate_steer(read)
            self.assertAlmostEqual(self.now, 0.3)
            self.assertEqual(self.log, [(0, 0), (0, 32767), (0, 0)])

    def test_steering_rechecks_focus_and_xinput_while_waiting(self):
        for error in ["WINDOW_FOCUS_CHANGED", "WINDOW_GAMEPAD_UNVERIFIED"]:
            self.target.check.side_effect = None

            def read(timeout):
                if len(self.log) == 1:
                    return b"steer 0 100"
                self.now += timeout
                if error == "WINDOW_FOCUS_CHANGED":
                    self.target.check.side_effect = Failure(error)
                else:
                    self.target.states.return_value = {0: self.neutral}
                raise queue.Empty

            with self.assertRaisesRegex(Failure, error):
                self.simulate_steer(read)
            self.assertLess(self.now, 0.1)
            self.assertEqual(self.log, [(0, 0), (0, 32767), (0, 0)])

    def test_binding_is_strict_before_native_loading(self):
        for binding in ["1-2-3\n", "1-2-0", "1-2-4294967296", "9007199254740992-2-3"]:
            with self.assertRaisesRegex(Failure, "WINDOW_INVALID_ID"):
                Target(binding)

    def test_window_identity_visible_and_focused(self):
        target = Target.__new__(Target)
        target.user = Mock()
        target.hwnd, target.pid, target.tid = 10, 20, 30

        def thread_id(hwnd, pid):
            pid._obj.value = 20
            return 30

        target.user.GetWindowThreadProcessId.side_effect = thread_id
        target.user.IsIconic.return_value = False
        target.user.IsWindowVisible.return_value = True
        target.user.GetForegroundWindow.return_value = 10
        target.check()
        target.user.GetForegroundWindow.return_value = 11
        with self.assertRaisesRegex(Failure, "WINDOW_FOCUS_CHANGED"):
            target.check()
        target.pid = 21
        with self.assertRaisesRegex(Failure, "WINDOW_LOST"):
            target.check()

    def test_external_pad_blocks_attachment_before_loading_driver(self):
        with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_CONFLICT"):
            self.controller.run(queue.Queue())

    def test_second_or_replaced_pad_and_foreign_controls_interrupt(self):
        self.controller.verify()
        for slots in [{}, {0: self.neutral, 1: self.neutral}, {1: self.neutral},
                      {0: (1, 0, 0, 0, 0, 0)}, {0: (0, 0, 0, 0, 0, 20000)}]:
            self.target.states.return_value = slots
            with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_CONFLICT"):
                self.controller.verify()

    def test_cancel_on_parent_eof(self):
        commands = queue.Queue(1)
        with patch("gamepad.os.read", side_effect=[b"move -80", b" 0 600\n", b""]):
            read_input(commands, self.stop)
        self.assertTrue(self.stop.is_set())
        with self.assertRaises(Cancelled):
            self.controller.move(self.device, commands.get_nowait())
        self.device.update.assert_not_called()

    def test_reset_on_lost_focus_during_move(self):
        self.target.check.side_effect = [None, None, Failure("WINDOW_FOCUS_CHANGED")]
        with self.assertRaisesRegex(Failure, "WINDOW_FOCUS_CHANGED"):
            self.controller.move(self.device, b"move 0 100 1800")
        self.device.reset.assert_called_once()
        self.assertEqual(self.device.update.call_count, 2)
        self.assertEqual([call[0] for call in self.device.method_calls], ["left_joystick", "update", "reset", "update"])

    def test_reset_on_parent_abort_during_move(self):
        self.device.update.side_effect = self.stop.set
        with self.assertRaises(Cancelled):
            self.controller.move(self.device, b"move 0 100 1800")
        self.device.reset.assert_called_once()
        self.assertEqual(self.device.update.call_count, 2)

    def test_reset_on_unverified_movement(self):
        with self.assertRaisesRegex(Failure, "WINDOW_GAMEPAD_UNVERIFIED"):
            self.controller.move(self.device, b"move 0 100 400")
        self.device.reset.assert_called_once()
        self.assertEqual(self.device.update.call_count, 2)

    def test_readback_tracks_axes_and_neutral_release(self):
        def activate():
            self.target.states.return_value = {0: (0, 0, -32767, 0, 0, 0)}

        def reset():
            self.target.states.return_value = {0: self.neutral}

        self.device.update.side_effect = [None, None]
        self.device.left_joystick.side_effect = lambda **kwargs: activate()
        self.device.reset.side_effect = reset
        elapsed = self.controller.move(self.device, b"move -100 0 100")
        self.assertGreaterEqual(elapsed, 100)
        self.device.left_joystick.assert_called_once_with(x_value=-32767, y_value=0)
        self.assertEqual(self.target.states.return_value, {0: self.neutral})


if __name__ == "__main__":
    unittest.main()
