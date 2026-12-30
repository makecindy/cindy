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
  FILE_PEER_STREAM_READS_MAX,
  FILE_PEER_STREAM_READS_RELAY,
} from "../fileTransferPolicy";

const KIB = 1024;
const BLOCK = 256 * KIB;
const budget = (window: ReturnType<typeof createFileStreamReadWindow>) => [window.limit, window.bytes / KIB];
const deliver = (window: ReturnType<typeof createFileStreamReadWindow>, ms: number) =>
  window.observe(window.bytes, ms, window.limit);

it("starts far direct routes with two small blocks so a slow line still completes one before the stall deadline", () => {
  const window = createFileStreamReadWindow("direct", 320);
  expect(budget(window)).toEqual([2, 64]);
  deliver(window, 400);
  expect(budget(window)).toEqual([2, 256]);
  deliver(window, 1100);
  expect(budget(window)).toEqual([FILE_PEER_STREAM_READS_MAX, 256]);
  deliver(window, 5000);
  expect(budget(window)).toEqual([2, 256]);
});

it("credits only blocks already seen completing, so a serialized first block cannot widen a slow line", () => {
  const window = createFileStreamReadWindow("direct", 320);
  window.observe(64 * KIB, 2000, 2);
  expect(budget(window)).toEqual([2, 64]);
  window.observe(64 * KIB, 4000, 2);
  expect(budget(window)).toEqual([2, 64]);
  const parallel = createFileStreamReadWindow("direct", 320);
  parallel.observe(64 * KIB, 2000, 2);
  parallel.observe(64 * KIB, 2000, 2);
  expect(budget(parallel)).toEqual([2, 256]);
});

it("switches to small blocks only on lines too narrow for two full blocks, then recovers", () => {
  for (const [path, rtt] of [["direct", 10], ["relay", 320]] as const) {
    const window = createFileStreamReadWindow(path, rtt);
    deliver(window, 1);
    deliver(window, 1);
    expect(budget(window)).toEqual([FILE_PEER_STREAM_READS_MAX, 256]);
    deliver(window, 7900);
    expect(budget(window)).toEqual([2, 256]);
    deliver(window, 12_000);
    expect(budget(window)).toEqual([2, 64]);
    deliver(window, 60_000);
    expect(budget(window)).toEqual([1, 64]);
    deliver(window, 900);
    expect(budget(window)).toEqual([2, 256]);
  }
});

it("ignores partial blocks, end markers and invalid timings", () => {
  for (const path of ["direct", "relay"] as const) {
    const window = createFileStreamReadWindow(path, 10);
    const before = budget(window);
    for (const bytes of [0, 1234]) window.observe(bytes, 20, window.limit);
    for (const ms of [NaN, Infinity, -1]) window.observe(BLOCK, ms, window.limit);
    expect(budget(window)).toEqual(before);
  }
});

it("starts near direct routes with four blocks, far direct with two small blocks and every other route with two", () => {
  for (const rtt of [null, 0, 179, NaN, Infinity])
    expect(budget(createFileStreamReadWindow("direct", rtt))).toEqual([4, 256]);
  expect(budget(createFileStreamReadWindow("direct", 500))).toEqual([2, 64]);
  for (const path of ["relay", "unknown", null] as const)
    expect(budget(createFileStreamReadWindow(path, 500))).toEqual([2, 256]);
});

it("widens the relay window on a fast line and returns to two blocks when the line slows down", () => {
  const relay = createFileStreamReadWindow("relay", 216);
  deliver(relay, 900);
  expect(budget(relay)).toEqual([4, 256]);
  deliver(relay, 900);
  expect(budget(relay)).toEqual([FILE_PEER_STREAM_READS_MAX, 256]);
  deliver(relay, 9000);
  expect(budget(relay)).toEqual([2, 256]);
});

it("does not widen a route whose path is unknown", () => {
  for (const path of ["unknown", null] as const) {
    const window = createFileStreamReadWindow(path, 500);
    for (const ms of [4500, 100, 50]) deliver(window, ms);
    expect(budget(window)).toEqual([2, 256]);
  }
});

it("never queues a block near its time limit on lines the previous window could serve", () => {
  for (const path of ["direct", "relay"] as const) {
    for (const bytesPerSecond of [40, 64, 100, 250, 1000, 4000].map(value => value * KIB)) {
      const window = createFileStreamReadWindow(path, 216);
      let slowest = 0;
      for (let round = 0; round < 40; round++) {
        const ms = 216 + window.bytes * window.limit / bytesPerSecond * 1000;
        slowest = Math.max(slowest, ms);
        deliver(window, ms);
      }
      expect(slowest).toBeLessThan(FILE_PEER_COMMAND_TIMEOUT_MS);
    }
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
