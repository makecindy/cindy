import asyncio
import base64
import io
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from skydive import Offer

from rtc_worker import Bridge, RtcError, decode_frame


def picture(age=35):
    data = io.BytesIO()
    Image.new("RGB", (96, 64), (20, 60, 90)).save(data, format="JPEG")
    return {"jpeg": base64.b64encode(data.getvalue()).decode("ascii"), "ageMs": age}


class WorkerTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.messages = asyncio.Queue()
        self.bridge = Bridge(self.messages.put_nowait)
        self.bridge.receive({"instruction": "Track the target."})

    def reply(self, message, value):
        self.bridge.receive({"id": message["id"], "value": value})

    async def next_request(self):
        return await asyncio.wait_for(self.messages.get(), 2)

    async def test_signal_before_frame_apply_references_original_request(self):
        async def execute(*, client, frames, apply, instruction):
            frame_task = asyncio.create_task(anext(frames))
            await asyncio.sleep(0)
            answer = await client(Offer("test", "channel", 0, ("computer.press",)))
            first = await frame_task
            another = asyncio.create_task(anext(frames))
            await asyncio.sleep(0)
            moved = await apply("w", first.frame_id)
            stopped = await apply("stop")
            second = await another
            await frames.aclose()
            return {"session": answer.session_id, "sizes": [first.frame.width, second.frame.height],
                    "applied": moved and stopped}

        task = asyncio.create_task(self.bridge.run(execute))
        signal = await self.next_request()
        self.assertEqual(signal, {"id": 1, "type": "signal", "offer": {
            "sdp": "test", "label": "channel", "channel_id": 0, "requested_actions": ["computer.press"],
        }})
        self.assertTrue(self.messages.empty())
        self.reply(signal, {"sdp": "answer", "session_id": "local", "accepted_actions": []})
        first = await self.next_request()
        self.assertEqual(first, {"id": 2, "type": "frame"})
        self.reply(first, picture())
        second = await self.next_request()
        movement = await self.next_request()
        self.assertEqual(second, {"id": 3, "type": "frame"})
        self.assertEqual(movement, {"id": 4, "type": "apply", "action": "w", "frameId": 2})
        self.reply(movement, True)
        stop = await self.next_request()
        self.assertEqual(stop, {"id": 5, "type": "apply", "action": "stop"})
        self.reply(stop, True)
        self.reply(second, picture())
        result = await asyncio.wait_for(task, 1)
        self.assertEqual(result, {"type": "result", "stats": {
            "session": "local", "sizes": [96, 64], "applied": True,
        }})

    async def test_frame_carries_age_from_request_issuance(self):
        self.bridge.signaled.set()
        with patch("rtc_worker.time") as clock:
            clock.monotonic.return_value = 10
            frames = self.bridge.frames()
            result = asyncio.create_task(anext(frames))
            request = await self.next_request()
            clock.monotonic.return_value = 11
            self.reply(request, picture(125))
            frame = await result
            self.assertEqual(frame.captured_at, 9.875)
            self.assertEqual(frame.frame_id, request["id"])
            await frames.aclose()

    async def test_invalid_images_and_ages_are_rejected(self):
        for value in [picture(-1), picture(float("nan")), picture(True), {"jpeg": "?", "ageMs": 0},
                      {"jpeg": "YWJj", "ageMs": 0}, {"jpeg": ""}]:
            with self.assertRaisesRegex(RtcError, "^SKYDIVE_SOURCE_FAILED$"):
                decode_frame(value, 10, 1)

    async def test_unaccepted_actions_cannot_start_video(self):
        async def run(**kwargs):
            await kwargs["client"](Offer("test", "channel", 0, ()))

        task = asyncio.create_task(self.bridge.run(run))
        request = await self.next_request()
        self.reply(request, {"sdp": "unused", "session_id": "unused", "accepted_actions": ["computer.click"]})
        self.assertEqual((await task)["code"], "SKYDIVE_SIGNAL_FAILED")
        self.assertFalse(self.bridge.signaled.is_set())
        self.assertTrue(self.messages.empty())

    async def test_eof_cancels_pending_operation(self):
        cancelled = asyncio.Event()

        async def run(**kwargs):
            try:
                await kwargs["apply"]("stop")
            finally:
                cancelled.set()

        task = asyncio.create_task(self.bridge.run(run))
        await self.next_request()
        self.bridge.close("SKYDIVE_INPUT_CLOSED")
        self.assertEqual(await asyncio.wait_for(task, 1), {"type": "error", "code": "SKYDIVE_INPUT_CLOSED"})
        self.assertTrue(cancelled.is_set())
        self.assertFalse(self.bridge.pending)

    async def test_no_direction_without_frame_id(self):
        self.assertFalse(await self.bridge.apply("a"))
        self.assertFalse(await self.bridge.apply("left", 1))
        self.assertTrue(self.messages.empty())

    async def test_unknown_error_is_redacted(self):
        async def fail(**kwargs):
            raise RtcError("private signaling details")

        self.assertEqual(await self.bridge.run(fail), {"type": "error", "code": "SKYDIVE_SESSION_FAILED"})

    async def test_unrecognized_reply_ends_session(self):
        self.bridge.receive({"id": 999, "value": True})
        self.assertEqual(await self.bridge.run(), {"type": "error", "code": "SKYDIVE_PROTOCOL_ERROR"})


class WorkerProcessTest(unittest.TestCase):
    def test_isolation_and_early_exit_without_credentials(self):
        for data, code in [(b"{}\n", "SKYDIVE_INVALID_REQUEST"), (b"", "SKYDIVE_INPUT_CLOSED"),
                           (b"invalid\n", "SKYDIVE_PROTOCOL_ERROR")]:
            proc = subprocess.run([sys.executable, "-I", "-B", "-u", str(Path(__file__).with_name("rtc_worker.py"))],
                                  input=data, capture_output=True, timeout=4, check=True)
            self.assertEqual(proc.stderr, b"")
            self.assertEqual(json.loads(proc.stdout), {"type": "error", "code": code})


if __name__ == "__main__":
    unittest.main()
