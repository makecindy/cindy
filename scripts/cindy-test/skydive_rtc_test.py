import asyncio
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from skydive_rtc import CapturedFrame, RtcError, direction, run_skydive


async def signal(offer):
    raise AssertionError("Offline tests must not signal")


async def synthetic_frames():
    while True:
        yield object()


class FakeSession:
    def __init__(self):
        self.opened = 0
        self.closed = False
        self.stamps = {}
        self.frames = SimpleNamespace(count=0, lookup=self.stamps.get)
        self.results = []
        self.interrupt = asyncio.Event()
        self.events = self.wait_forever

    async def wait_forever(self):
        await asyncio.Event().wait()
        yield

    def configure(self, client, actions, *, video, instruction, timeout, queue_limit):
        self.client = client
        self.actions = actions
        self.video, self.fps = video
        self.instruction = instruction
        return self

    async def __aenter__(self):
        self.opened += 1
        await self.encode()
        return self

    async def __aexit__(self, *exc):
        self.closed = True
        await self.video.aclose()

    async def encode(self):
        await anext(self.video)
        pts = self.frames.count * 90000 // self.fps
        self.frames.count += 1
        self.stamps[self.frames.count] = SimpleNamespace(pts=pts)

    def ready(self, key, capture=1):
        command = {"type": "computer.press", "key": key}
        update = SimpleNamespace(command=command, command_id=f"cmd-{len(self.results)}",
                                 op="ready", capture_ms=capture)
        return SimpleNamespace(update=update, action=self.actions["computer.press"](command))

    async def wait_cancelled(self, ident):
        await self.interrupt.wait()

    def send_result(self, ident, status, *, code=None):
        self.results.append((ident, status, code))


class RtcAdapterTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.session = FakeSession()
        self.actions = []
        self.sdk = SimpleNamespace(
            SkydiveSession=self.session.configure,
            VideoInput=lambda frames, fps: (frames, fps),
            ActionSpace=lambda actions: actions,
            Operation=SimpleNamespace(READY="ready", CANCELLED="cancelled"),
        )
        self.enterContext(patch.dict(sys.modules, {"skydive": self.sdk}))

    async def apply(self, action):
        self.actions.append(action)
        return True

    async def play(self, events=None, **options):
        if events:
            self.session.events = events
        args = dict(client=signal, frames=synthetic_frames(), apply=self.apply,
                    instruction="Track the target.", timeout=1)
        return await run_skydive(**{**args, **options})

    def test_only_single_directions_and_explicit_stop(self):
        press = {"type": "computer.press"}
        for key in "wasdWASDxX":
            self.assertEqual(direction(dict(press, key=key)), "stop" if key in "xX" else key.lower())
        for key in ["", None, 12, "q", "wa", ["x"], "ctrl+s", " w"]:
            self.assertIsNone(direction(dict(press, key=key)))
        self.assertIsNone(direction({"type": "computer.click", "key": "w"}))
        self.assertIsNone(direction(dict(press, key="a", modifiers=["shift"])))

    async def test_requires_signal_and_bounded_parameters_before_use(self):
        with self.assertRaisesRegex(RtcError, "SIGNAL_REQUIRED"):
            await self.play(client=None)
        for option in [dict(max_age_ms=501), dict(timeout=float("nan")), dict(fps=0), dict(instruction="")]:
            with self.assertRaisesRegex(RtcError, "INVALID_REQUEST"):
                await self.play(**option)
        self.assertEqual(self.session.opened, 0)
        self.assertEqual(self.actions, [])

    async def test_one_session_multiple_correlated_frames_and_results(self):
        async def commands():
            yield self.session.ready("W")
            await self.session.encode()
            yield self.session.ready("d", 2)
            yield self.session.ready("x", 2)

        result = await self.play(commands, fps=17)
        self.assertEqual(self.session.opened, 1)
        self.assertTrue(self.session.closed)
        self.assertIs(self.session.client, signal)
        self.assertIn("Track the target.", self.session.instruction)
        self.assertEqual(set(self.session.actions), {"computer.press"})
        self.assertEqual(self.actions, ["w", "d", "stop"])
        self.assertEqual(self.session.results, [(f"cmd-{i}", "succeeded", None) for i in range(3)])
        self.assertEqual((result["reason"], result["applied"], result["frames"], result["encoded"]),
                         ("stop", 2, 2, 2))

    async def test_duplicate_frame_releases_direction(self):
        async def commands():
            yield self.session.ready("a")
            yield self.session.ready("d")

        result = await self.play(commands)
        self.assertEqual((result["reason"], result["skipped"]), ("stale", 1))
        self.assertEqual(self.session.results[-1], ("cmd-1", "skipped", "stale_context"))
        self.assertEqual(self.actions, ["a", "stop"])

    async def test_unknown_stamp_cannot_drive(self):
        async def commands():
            yield self.session.ready("a", 43)

        self.assertEqual((await self.play(commands))["reason"], "stale")
        self.assertEqual(self.actions, ["stop"])

    async def test_age_measured_from_source_not_command(self):
        async def commands():
            clock.monotonic.return_value = 50.2
            yield self.session.ready("s")

        with patch("skydive_rtc.time") as clock:
            clock.monotonic.return_value = 50.0
            result = await self.play(commands, max_age_ms=100)
        self.assertEqual(result["maxAgeMs"], 200)
        self.assertEqual(result["reason"], "stale")
        self.assertEqual(self.actions, ["stop"])

    async def test_action_retains_requested_frame_id_when_newer_video_exists(self):
        async def frames():
            yield CapturedFrame(object(), 49.95, 3)
            yield CapturedFrame(object(), 49.99, 5)

        async def commands():
            await self.session.encode()
            yield self.session.ready("w", 1)
            yield self.session.ready("X", 2)

        async def apply(action, frame_id=None):
            self.actions.append((action, frame_id))
            return True

        with patch("skydive_rtc.time") as clock:
            clock.monotonic.return_value = 50
            result = await self.play(commands, apply=apply, frames=frames())
        self.assertEqual(result["maxAgeMs"], 50)
        self.assertEqual(self.actions, [("w", 3), ("stop", None)])

    async def test_preexisting_delay_can_expire_frame_before_send(self):
        async def frames():
            yield CapturedFrame(object(), 49.5, 3)

        async def commands():
            yield self.session.ready("d")

        with patch("skydive_rtc.time") as clock:
            clock.monotonic.return_value = 50
            result = await self.play(commands, frames=frames())
        self.assertEqual((result["reason"], result["maxAgeMs"]), ("stale", 500))
        self.assertEqual(self.actions, ["stop"])

    async def test_invalid_command_never_acknowledged_twice(self):
        async def commands():
            yield self.session.ready("escape")

        self.assertEqual((await self.play(commands))["reason"], "invalid")
        self.assertEqual(self.session.results, [])
        self.assertEqual(self.actions, ["stop"])

    async def test_cancel_before_application(self):
        async def commands():
            self.session.interrupt.set()
            yield self.session.ready("w")

        self.assertEqual((await self.play(commands))["reason"], "cancelled")
        self.assertEqual(self.session.results, [])
        self.assertEqual(self.actions, ["stop"])

    async def test_cancel_during_application(self):
        async def commands():
            yield self.session.ready("s")

        async def apply(action):
            if action != "stop":
                self.session.interrupt.set()
                await asyncio.Event().wait()
            return await self.apply(action)

        self.assertEqual((await self.play(commands, apply=apply))["reason"], "cancelled")
        self.assertEqual(self.actions, ["stop"])
        self.assertEqual(self.session.results, [])

    async def test_silent_peer_releases_before_session_ends(self):
        stopped = asyncio.Event()

        async def apply(action):
            if action == "stop":
                stopped.set()
            return await self.apply(action)

        async def commands():
            yield self.session.ready("w")
            await stopped.wait()

        self.assertEqual((await self.play(commands, apply=apply))["reason"], "ended")
        self.assertEqual(self.actions, ["w", "stop"])

    async def test_disconnect_redacts_error_and_releases_direction(self):
        async def commands():
            yield self.session.ready("s")
            raise ConnectionError("private details")

        with self.assertRaisesRegex(RtcError, "^SKYDIVE_SESSION_FAILED$"):
            await self.play(commands)
        self.assertTrue(self.session.closed)
        self.assertEqual(self.actions, ["s", "stop"])

    async def test_timed_out_session_closes_inputs(self):
        with self.assertRaisesRegex(RtcError, "^SKYDIVE_TIMEOUT$"):
            await self.play(timeout=.04)
        self.assertTrue(self.session.closed)
        self.assertEqual(self.actions, ["stop"])

    async def test_source_end_terminates_pending_command_wait(self):
        async def single():
            yield object()

        async def commands():
            yield self.session.ready("s")
            self.assertIsNone(await anext(self.session.video, None))
            await asyncio.Event().wait()

        self.assertEqual((await self.play(commands, frames=single()))["reason"], "source-ended")
        self.assertEqual(self.actions, ["s", "stop"])

    async def test_source_error_is_not_reported_as_success(self):
        async def broken():
            yield object()
            raise RuntimeError("private details")

        async def commands():
            yield self.session.ready("a")
            await anext(self.session.video, None)

        with self.assertRaisesRegex(RtcError, "^SKYDIVE_SOURCE_FAILED$"):
            await self.play(commands, frames=broken())
        self.assertEqual(self.actions, ["a", "stop"])

    async def test_action_error_reports_controlled_failure(self):
        async def commands():
            yield self.session.ready("s")

        async def apply(action):
            if action != "stop":
                raise ValueError("private details")
            return await self.apply(action)

        self.assertEqual((await self.play(commands, apply=apply))["reason"], "failed")
        self.assertEqual(self.session.results, [("cmd-0", "failed", "action_failed")])
        self.assertEqual(self.actions, ["stop"])

    async def test_neutral_error_never_reports_success(self):
        async def commands():
            yield self.session.ready("x")

        async def reject(action):
            return False

        with self.assertRaisesRegex(RtcError, "^SKYDIVE_NEUTRAL_FAILED$"):
            await self.play(commands, apply=reject)
        self.assertEqual(self.session.results, [])
        self.assertTrue(self.session.closed)


if __name__ == "__main__":
    unittest.main()
