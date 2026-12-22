import argparse
import asyncio
import json
import math
import statistics
from fractions import Fraction
from itertools import accumulate
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

import av
from aiortc import RTCConfiguration, RTCPeerConnection, VideoStreamTrack
from aiortc.mediastreams import MediaStreamError
from PIL import Image, ImageOps


def read_replay(root):
    report = root / "result.json"
    if not report.is_file():
        report, = root.glob("*/result.json")
    run = json.loads(report.read_text(encoding="utf-8-sig"))
    durations = [step["heldMs"] for step in run["steps"]]
    if not 2 <= len(durations) <= 100 or run["frames"] != len(durations) + 1:
        raise ValueError("INVALID_REPLAY_LENGTH")
    if not all(type(ms) is int and 0 < ms <= 6000 for ms in durations):
        raise ValueError("INVALID_REPLAY_TIMING")
    timeline = list(accumulate(durations, initial=0))
    frames = []
    for index in range(len(timeline)):
        with Image.open(report.parent / f"{index}.jpg") as image:
            if image.format != "JPEG" or image.width * image.height * len(timeline) > 100_000_000:
                raise ValueError("INVALID_REPLAY_IMAGE")
            padded = ImageOps.expand(image.convert("RGB"), (0, 0, image.width % 2, image.height % 2))
            frame = av.VideoFrame.from_image(padded).reformat(format="yuv420p")
            if frames and (frame.width, frame.height) != (frames[0].width, frames[0].height):
                raise ValueError("REPLAY_RESIZED")
            frames.append(frame)
    return timeline, frames


class Replay(VideoStreamTrack):
    def __init__(self, timeline, frames):
        super().__init__()
        self.timeline = timeline
        self.frames = frames
        self.start = asyncio.Event()
        self.epoch = None
        self.sent = {}
        self.index = 0

    async def recv(self):
        await self.start.wait()
        if self.epoch is None:
            self.epoch = perf_counter()
        i = self.index
        if i >= len(self.frames):
            raise MediaStreamError
        self.index += 1
        when = self.timeline[i]
        frame = self.frames[i]
        await asyncio.sleep(max(0, self.epoch + when / 1000 - perf_counter()))
        frame.pts = 90 * when
        frame.time_base = Fraction(1, 90000)
        self.sent[when] = perf_counter()
        return frame


async def describe(peer, offer):
    await peer.setLocalDescription(offer)
    desc = peer.localDescription
    candidates = [line.split() for line in desc.sdp.splitlines() if line.startswith("a=candidate:")]
    if not candidates or any(line[4] != "127.0.0.1" or line[7] != "host" for line in candidates):
        raise RuntimeError("NON_LOOPBACK_CANDIDATE")
    return desc


def distribution(values):
    ordered = sorted(values)
    return dict(p50=round(statistics.median(ordered), 2), p95=round(ordered[math.ceil(len(values) * .95) - 1], 2))


async def run(timeline, frames):
    source = Replay(timeline, frames)
    config = RTCConfiguration(iceServers=[])
    sender = RTCPeerConnection(config)
    receiver = RTCPeerConnection(config)
    sender.addTrack(source)
    control = sender.createDataChannel("loopback")
    received = {}
    replied = {}
    flushed = asyncio.Event()
    stop_at = None
    feedback = asyncio.get_running_loop().create_future()
    receiver.on("datachannel", feedback.set_result)

    @control.on("open")
    def opened():
        source.start.set()

    @control.on("message")
    def reply(message):
        nonlocal stop_at
        command, pts = json.loads(message)
        if pts not in received or pts in replied:
            raise RuntimeError("UNEXPECTED_REPLY")
        replied[pts] = perf_counter()
        if command == "stop":
            stop_at = (replied[pts] - source.epoch) * 1000
        if pts == timeline[-1]:
            flushed.set()

    try:
        with patch("aioice.ice.get_host_addresses", return_value=["127.0.0.1"]):
            await receiver.setRemoteDescription(await describe(sender, await sender.createOffer()))
            await sender.setRemoteDescription(await describe(receiver, await receiver.createAnswer()))
        track = receiver.getReceivers()[0].track
        channel = await feedback
        stopped = False
        while True:
            frame = await track.recv()
            pts = round(frame.pts * frame.time_base * 1000)
            if pts > timeline[-1]:
                break
            if pts not in source.sent or pts in received:
                raise RuntimeError("INVALID_DECODED_TIMESTAMP")
            received[pts] = perf_counter()
            stop = not stopped and pts >= timeline[-1] / 2
            channel.send(json.dumps(["stop" if stop else "ack", pts]))
            stopped |= stop
            if pts == timeline[-1]:
                break
        await asyncio.wait_for(flushed.wait(), timeout=1)
        complete = len(received) == len(replied) == len(timeline)
        early = stop_at is not None and 0 < stop_at < timeline[-1]
        return dict(
            mode="local_webrtc_replay", modelCalls=0, deviceActions=0, videoMs=timeline[-1],
            actualSpanMs=round((source.sent[timeline[-1]] - source.sent[0]) * 1000, 2),
            width=frames[0].width, height=frames[0].height, sourceFrames=len(timeline),
            sentFrames=len(source.sent), decodedFrames=len(received), replies=len(replied),
            videoToReplyMs=distribution([(t - source.sent[p]) * 1000 for p, t in replied.items()]),
            dataChannelMs=distribution([(t - received[p]) * 1000 for p, t in replied.items()]),
            simulatedStopMs=round(stop_at, 2) if stop_at is not None else None,
            stopBeforeEnd=early, ok=early and complete,
        )
    finally:
        await asyncio.gather(sender.close(), receiver.close())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Replay saved game frames over local WebRTC without model or device input")
    parser.add_argument("recording", type=Path)
    timeline, frames = read_replay(parser.parse_args().recording)
    result = asyncio.run(asyncio.wait_for(run(timeline, frames), 10 + timeline[-1] / 1000))
    print(json.dumps(result))
    raise SystemExit(0 if result["ok"] else 1)
