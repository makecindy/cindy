import { expect, it } from "vitest";
import {
  createFileTransferWatchdog,
  createFileStreamReadWindow,
  filePeerReuseMs,
  filePeerStreamReadsInFlight,
  fileTransferPath,
  FILE_PEER_COMMAND_TIMEOUT_MS,
  FILE_PEER_MIN_BYTES_PER_SECOND,
  FILE_PEER_RECEIVE_TIMEOUT_MS,
  FILE_PEER_SLOW_REMAINING_BYTES,
  FILE_PEER_STREAM_READS_DIRECT,
  FILE_PEER_STREAM_READS_RELAY,
} from "../fileTransferPolicy";

it("limits the first high RTT response and adapts to the size that was actually requested", () => {
  const window = createFileStreamReadWindow("direct", 320);
  const budget = () => [window.limit, window.bytes / 1024];
  expect(budget()).toEqual([1, 64]);
  window.observe(65536, 3000);
  expect(budget()).toEqual([1, 64]);
  window.observe(65536, 2700);
  expect(budget()).toEqual([1, 64]);
  for (const step of [[2, 128], [4, 256]]) {
    window.observe(window.bytes, 2278);
    expect(budget()).toEqual(step);
  }
  window.observe(262144, 4000);
  expect(budget()).toEqual([1, 64]);
  for (const bytes of [262144, 0, 1234]) window.observe(bytes, 20);
  for (const ms of [NaN, Infinity, -1]) window.observe(65536, ms);
  expect(budget()).toEqual([1, 64]);
});

it("retains the existing fast and unmeasured routes and never increases the relay window", () => {
  for (const rtt of [null, 0, 179, NaN, Infinity]) {
    const direct = createFileStreamReadWindow("direct", rtt);
    expect([direct.bytes, direct.limit]).toEqual([262144, 4]);
  }
  for (const path of ["relay", "unknown", null] as const) {
    const relay = createFileStreamReadWindow(path, 500);
    for (const ms of [4500, 100, 50]) relay.observe(262144, ms);
    expect([relay.bytes, relay.limit]).toEqual([262144, 2]);
  }
});

it("uses the advertised lifetime minus a command budget, rejecting invalid capabilities", () => {
  expect(filePeerReuseMs(undefined, true)).toBeNull();
  expect(filePeerReuseMs(300_000, 'true')).toBe(285_000);
  expect(filePeerReuseMs(300_000)).toBe(285_000);
  expect(filePeerReuseMs(60_000)).toBe(45_000);
  for (const value of [undefined, NaN, Infinity, -1])
    expect(filePeerReuseMs(value)).toBe(30_000);
});
it("does not abandon a progressing transfer just because its KB/s is low", () => {
  let time = 0;
  const watch = createFileTransferWatchdog(() => time);
  for (time = 1000; time <= 25_000; time += 1000)
    expect(watch(time * 150)).toBeNull();
  expect(fileTransferPath('{"path":"relay","rttMs":300}')).toBe("relay");
  expect(fileTransferPath("invalid")).toBe("unknown");
});
it("keeps a progressing 806 MB download until completion regardless of route", () => {
  let time = 0;
  const size = 805_998_643;
  const watch = createFileTransferWatchdog(() => time);
  let written = 0;
  while (written < size) {
    time += 1000;
    written = Math.min(size, Math.floor((2 * 1024 ** 2 * time) / 15_000));
    expect(watch(written)).toBeNull();
  }
  expect(time).toBeGreaterThan(FILE_PEER_RECEIVE_TIMEOUT_MS);
});
it("isolates stalled peers and still detects a missing EOF after all bytes arrived", () => {
  let time = 0;
  const stalled = createFileTransferWatchdog(() => time);
  const healthy = createFileTransferWatchdog(() => time);
  for (time = 1000; time < FILE_PEER_COMMAND_TIMEOUT_MS; time += 1000) {
    expect(stalled(0)).toBeNull();
    expect(healthy(Math.min(time * 100, 1_000_000))).toBeNull();
  }
  expect(stalled(0)).toBe("stalled");
  time = 10_000 + FILE_PEER_COMMAND_TIMEOUT_MS;
  expect(healthy(1_000_000)).toBe("stalled");
});
it("renews the stall deadline only when more bytes arrive", () => {
  let time = 0;
  const watch = createFileTransferWatchdog(() => time);
  time = FILE_PEER_COMMAND_TIMEOUT_MS - 1;
  expect(watch(1_000_000)).toBeNull();
  time += FILE_PEER_COMMAND_TIMEOUT_MS - 1;
  expect(watch(1_000_000)).toBeNull();
  time++;
  expect(watch(1_000_000)).toBe("stalled");
});
it("caps stream-read pipelining to 2 on relay or unknown paths and keeps 4 on direct paths", () => {
  expect(filePeerStreamReadsInFlight("direct")).toBe(FILE_PEER_STREAM_READS_DIRECT);
  expect(filePeerStreamReadsInFlight("relay")).toBe(FILE_PEER_STREAM_READS_RELAY);
  expect(filePeerStreamReadsInFlight("unknown")).toBe(FILE_PEER_STREAM_READS_RELAY);
  expect(filePeerStreamReadsInFlight(null)).toBe(FILE_PEER_STREAM_READS_RELAY);
  expect(filePeerStreamReadsInFlight(undefined)).toBe(FILE_PEER_STREAM_READS_RELAY);
});
it("flags sustained trickle throughput below the floor when substantial bytes remain", () => {
  let time = 0;
  const totalBytes = 2 * 1024 * 1024;
  const watch = createFileTransferWatchdog(() => time, { totalBytes });
  for (time = 1000; time < FILE_PEER_COMMAND_TIMEOUT_MS; time += 1000) {
    expect(watch(time * 20)).toBeNull();
  }
  expect(watch(FILE_PEER_COMMAND_TIMEOUT_MS * 20)).toBe("slow");
});
it("keeps steady moderate transfers and nearly finished transfers without triggering slow fallback", () => {
  let time = 0;
  const totalBytes = 805_998_643;
  const moderate = createFileTransferWatchdog(() => time, { totalBytes });
  for (time = 1000; time <= 45_000; time += 1000) {
    expect(moderate(Math.floor((FILE_PEER_MIN_BYTES_PER_SECOND + 8 * 1024) * time / 1000))).toBeNull();
  }

  time = 0;
  const smallRemainderTotal = 512 * 1024;
  const almostDone = createFileTransferWatchdog(() => time, { totalBytes: smallRemainderTotal });
  time = FILE_PEER_COMMAND_TIMEOUT_MS;
  expect(almostDone(smallRemainderTotal - FILE_PEER_SLOW_REMAINING_BYTES)).toBeNull();
});
it("detects mid-transfer throughput collapse in a subsequent sampling window", () => {
  let time = 0;
  const watch = createFileTransferWatchdog(() => time, { totalBytes: 10 * 1024 * 1024 });
  time = FILE_PEER_COMMAND_TIMEOUT_MS;
  expect(watch(2 * 1024 * 1024)).toBeNull();
  for (let step = 1; step < 15; step++) {
    time = FILE_PEER_COMMAND_TIMEOUT_MS + step * 1000;
    expect(watch(2 * 1024 * 1024 + step * 10_000)).toBeNull();
  }
  time = FILE_PEER_COMMAND_TIMEOUT_MS * 2;
  expect(watch(2 * 1024 * 1024 + 150_000)).toBe("slow");
});
