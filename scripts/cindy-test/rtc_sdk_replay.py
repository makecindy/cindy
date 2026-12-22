import argparse
import asyncio
import json
import struct
import sys
import time
from pathlib import Path
from unittest.mock import patch

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError
from skydive.client import Answer

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from rtc_loopback import describe, read_replay
from skydive_rtc import CapturedFrame, run_skydive


def capture_time(frame):
    for side_data in frame.side_data.values():
        raw = bytes(side_data)
        if raw.startswith(bytes.fromhex("768bb58b6d65473fa68d5354494d4503")):
            seconds, fraction = struct.unpack(">II", raw[16:24])
            return seconds * 1000 + ((fraction * 1000) >> 32)


async def replay(root):
    times, frames = read_replay(root)
    peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    tasks, sent, applied, received = [], [], [], []
    receipts = []
    channel = None
    decoded = 0

    async def source():
        start = time.monotonic()
        for index, frame in enumerate(frames):
            await asyncio.sleep(max(0, start + times[index] / 1000 - time.monotonic()))
            yield CapturedFrame(frame, time.monotonic(), index)

    async def simulate(action, frame=None):
        applied.append((action, frame))
        return True

    async def receive(track):
        nonlocal decoded
        try:
            while True:
                frame = await track.recv()
                decoded += 1
                if "input.text.append" not in received or decoded < 6 or len(sent) >= 3:
                    continue
                stamp = capture_time(frame)
                if stamp is None:
                    continue
                index = len(sent)
                key = "WDX"[index]
                sent.append(decoded)
                channel.send(json.dumps({
                    "type": "computer.commands", "batch_seq": index,
                    "updates": [{"op": "ready", "command_id": f"cmd{index}", "command_type": "computer.press",
                                 "command": {"type": "computer.press", "key": key}, "input_video_capture_ntp_ms": stamp}],
                }))
        except MediaStreamError:
            return

    @peer.on("track")
    def on_track(track):
        if track.kind == "video":
            tasks.append(asyncio.create_task(receive(track)))

    @peer.on("datachannel")
    def attach(dc):
        nonlocal channel
        channel = dc

        @dc.on("message")
        def message(data):
            obj = json.loads(data)
            received.append(obj["type"])
            if obj["type"] == "computer.command.results":
                receipts.extend((r["command_id"], r["status"]) for r in obj["results"])
            if "event_id" in obj:
                ack = {"type": "input.accepted", "delivery": "inference_transport", "client_event_id": obj["event_id"]}
                if "submission_id" in obj:
                    ack["submission_id"] = obj["submission_id"]
                dc.send(json.dumps(ack))

        def init():
            dc.send(json.dumps({"type": "session.created", "session": {"id": "local-test"}}))

        if dc.readyState == "open":
            init()
        else:
            dc.on("open", init)

    async def signal(offer):
        lines = [x.split() for x in offer.sdp.splitlines() if x.startswith("a=candidate:")]
        if not lines or any(x[4] != "127.0.0.1" or x[7] != "host" for x in lines):
            raise RuntimeError("NON_LOOPBACK_CANDIDATE")
        await peer.setRemoteDescription(RTCSessionDescription(offer.sdp, "offer"))
        if offer.channel_id is not None:
            attach(peer.createDataChannel(offer.label, negotiated=True, id=offer.channel_id, ordered=True))
        answer = await describe(peer, await peer.createAnswer())
        return Answer(answer.sdp, offer.requested_actions, "local-test")

    try:
        stats = await run_skydive(client=signal, frames=source(), apply=simulate, instruction="Local replay", timeout=5)
        replies = received.count("computer.command.results")
        ok = (stats["reason"] == "stop" and stats["skipped"] == 0 and len(sent) == 3 and replies == 3
              and receipts == [(f"cmd{i}", "succeeded") for i in range(3)]
              and sent[-1] < len(frames) and applied == [("w", sent[0] - 1), ("d", sent[1] - 1), ("stop", None)])
        return dict(mode="sdk_local_replay", modelCalls=0, deviceActions=0, decoded=decoded, simulated=applied,
                    commandFrames=sent, replies=replies, stats=stats, ok=ok)
    finally:
        await peer.close()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Test SDK video and simulated action feedback on localhost")
    parser.add_argument("recording", type=Path)
    with patch("aioice.ice.get_host_addresses", return_value=["127.0.0.1"]):
        result = asyncio.run(replay(parser.parse_args().recording))
    print(json.dumps(result))
    raise SystemExit(0 if result["ok"] else 1)
