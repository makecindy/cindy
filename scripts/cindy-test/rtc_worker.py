import asyncio
import base64
import io
import json
import math
import os
import sys
import threading
import time
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from skydive_rtc import CapturedFrame, RtcError, run_skydive


MAX_LINE = 4 * 1024 * 1024
ERRORS = {
    "SKYDIVE_SIGNAL_REQUIRED", "SKYDIVE_INVALID_REQUEST", "SKYDIVE_UNAVAILABLE",
    "SKYDIVE_NEUTRAL_FAILED", "SKYDIVE_SOURCE_FAILED", "SKYDIVE_TIMEOUT",
    "SKYDIVE_SESSION_FAILED", "SKYDIVE_INPUT_CLOSED", "SKYDIVE_PROTOCOL_ERROR",
    "SKYDIVE_SIGNAL_FAILED",
}


def emit(message):
    print(json.dumps(message, separators=(",", ":"), allow_nan=False), flush=True)


def read_input(loop, bridge):
    try:
        with os.fdopen(os.dup(sys.stdin.fileno()), "rb") as source:
            while True:
                data = source.readline(MAX_LINE + 1)
                if not data:
                    loop.call_soon_threadsafe(bridge.close, "SKYDIVE_INPUT_CLOSED")
                    return
                if len(data) > MAX_LINE or not data.endswith(b"\n"):
                    raise ValueError
                loop.call_soon_threadsafe(bridge.receive, json.loads(data.decode("utf-8")))
    except Exception:
        try:
            loop.call_soon_threadsafe(bridge.close, "SKYDIVE_PROTOCOL_ERROR")
        except RuntimeError:
            pass


def decode_frame(value, started, frame_id):
    from av import VideoFrame
    from PIL import Image, ImageOps

    try:
        if not isinstance(value, dict) or set(value) != {"jpeg", "ageMs"}:
            raise ValueError
        age, encoded = value["ageMs"], value["jpeg"]
        if type(age) not in (int, float) or not math.isfinite(age) or not 0 <= age <= 86400000:
            raise ValueError
        if not isinstance(encoded, str) or len(encoded) > MAX_LINE:
            raise ValueError
        payload = base64.b64decode(encoded, validate=True)
        with Image.open(io.BytesIO(payload), formats=["JPEG"]) as image:
            if min(image.size) < 2 or max(image.size) > 4096 or image.width * image.height > 8294400:
                raise ValueError
            frame = VideoFrame.from_image(ImageOps.expand(image.convert("RGB"), (0, 0, image.width % 2, image.height % 2)))
        return CapturedFrame(frame, started - age / 1000, frame_id)
    except Exception:
        raise RtcError("SKYDIVE_SOURCE_FAILED") from None


class Bridge:
    def __init__(self, send):
        self.loop = asyncio.get_running_loop()
        self.send = send
        self.start = self.loop.create_future()
        self.closed = self.loop.create_future()
        self.signaled = asyncio.Event()
        self.sequence = 0
        self.pending = {}

    def close(self, code):
        if not self.closed.done():
            self.closed.set_result(code)

    def receive(self, message):
        if self.closed.done():
            return
        if not isinstance(message, dict):
            return self.close("SKYDIVE_PROTOCOL_ERROR")
        if not self.start.done():
            instruction = message.get("instruction")
            if (set(message) != {"instruction"} or not isinstance(instruction, str)
                    or not instruction.strip() or len(instruction) > 4000):
                return self.close("SKYDIVE_INVALID_REQUEST")
            self.start.set_result(instruction)
            return
        ident = message.get("id")
        if (set(message) != {"id", "value"} or type(ident) is not int
                or not 1 <= ident <= self.sequence):
            return self.close("SKYDIVE_PROTOCOL_ERROR")
        future = self.pending.get(ident)
        if future is not None and not future.done():
            future.set_result(message["value"])

    async def request(self, kind, **args):
        if self.closed.done():
            raise RtcError(self.closed.result())
        self.sequence += 1
        ident = self.sequence
        future = self.pending[ident] = self.loop.create_future()
        try:
            self.send({"id": ident, "type": kind, **args})
            return ident, await future
        finally:
            self.pending.pop(ident, None)

    async def signal(self, offer):
        from skydive import Answer

        _, response = await self.request("signal", offer={
            "sdp": offer.sdp, "label": offer.label, "channel_id": offer.channel_id,
            "requested_actions": list(offer.requested_actions),
        })
        if not isinstance(response, dict):
            raise RtcError("SKYDIVE_SIGNAL_FAILED")
        sdp, actions, session = response.get("sdp"), response.get("accepted_actions"), response.get("session_id")
        if (not isinstance(sdp, str) or not sdp.strip() or len(sdp) > 1024 * 1024
                or not isinstance(actions, list) or not all(key in offer.requested_actions for key in actions)
                or (session is not None and (not isinstance(session, str) or not session.strip()))):
            raise RtcError("SKYDIVE_SIGNAL_FAILED")
        answer = Answer(sdp=sdp, accepted_actions=tuple(actions), session_id=session)
        self.signaled.set()
        return answer

    async def frames(self):
        await self.signaled.wait()
        while True:
            started = time.monotonic()
            frame_id, value = await self.request("frame")
            yield decode_frame(value, started, frame_id)

    async def apply(self, action, frame_id=None):
        if action == "stop":
            _, result = await self.request("apply", action=action)
        elif action in ("w", "a", "s", "d") and type(frame_id) is int and 0 < frame_id <= self.sequence:
            _, result = await self.request("apply", action=action, frameId=frame_id)
        else:
            return False
        return result is True

    async def run(self, runner=run_skydive):
        task = None
        try:
            ready, _ = await asyncio.wait({self.start, self.closed}, return_when=asyncio.FIRST_COMPLETED)
            if self.closed in ready:
                raise RtcError(self.closed.result())
            task = asyncio.create_task(runner(client=self.signal, frames=self.frames(),
                                              apply=self.apply, instruction=self.start.result()))
            ready, _ = await asyncio.wait({task, self.closed}, return_when=asyncio.FIRST_COMPLETED)
            if self.closed in ready:
                raise RtcError(self.closed.result())
            return {"type": "result", "stats": task.result()}
        except Exception as exc:
            code = str(exc) if isinstance(exc, RtcError) else None
            return {"type": "error", "code": code if code in ERRORS else "SKYDIVE_SESSION_FAILED"}
        finally:
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)


async def main():
    bridge = Bridge(emit)
    threading.Thread(target=read_input, args=(bridge.loop, bridge), daemon=True).start()
    emit(await bridge.run())


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except BrokenPipeError:
        pass
