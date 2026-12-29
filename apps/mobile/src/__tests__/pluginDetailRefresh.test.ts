import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPluginDetailRefresh, type PluginDetailRead } from "@/plugins/pluginDetailRefresh";

let ready = true;
let reads: PluginDetailRead[] = [];
let refresh: ReturnType<typeof createPluginDetailRefresh>;
const offline = new Error("[NOT_CONNECTED] device link is offline");
beforeEach(() => {
  vi.useFakeTimers();
  ready = true;
  reads = [];
  refresh = createPluginDetailRefresh({ ready: () => ready, read: (read) => { reads.push(read); } });
  expect(refresh.commit(refresh.begin("plugin"))).toBe(true);
});
afterEach(() => { refresh.dispose(); vi.useRealTimers(); });

it("joins a burst of changes into one read and reads again for a change that arrives meanwhile", () => {
  refresh.changed();
  refresh.changed();
  vi.advanceTimersByTime(200);
  expect(reads).toHaveLength(1);
  refresh.changed();
  vi.advanceTimersByTime(5_000);
  expect(reads).toHaveLength(1);
  refresh.commit(reads[0]!);
  vi.advanceTimersByTime(200);
  expect(reads).toHaveLength(2);
  refresh.commit(reads[1]!);
  vi.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(2);
});

it("keeps a change until the page can read again", () => {
  ready = false;
  refresh.changed();
  vi.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(0);
  ready = true;
  refresh.wake();
  vi.advanceTimersByTime(200);
  expect(reads).toHaveLength(1);
});

it("rejects a silent result once a visible read has started", () => {
  refresh.changed();
  vi.advanceTimersByTime(200);
  const visible = refresh.begin("plugin");
  expect(refresh.commit(reads[0]!)).toBe(false);
  expect(refresh.commit(visible)).toBe(true);
  vi.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(1);
});

it("does not repeat a read that failed for a lasting reason until something changes", () => {
  refresh.changed();
  vi.advanceTimersByTime(200);
  refresh.failed(reads[0]!, new Error("[NOT_FOUND] plugin is gone"));
  refresh.wake();
  vi.advanceTimersByTime(600_000);
  expect(reads).toHaveLength(1);
  refresh.changed();
  vi.advanceTimersByTime(200);
  expect(reads).toHaveLength(2);
});

it("waits for the backoff after a connection failure", () => {
  refresh.changed();
  vi.advanceTimersByTime(200);
  refresh.failed(reads[0]!, offline);
  refresh.wake();
  vi.advanceTimersByTime(899);
  expect(reads).toHaveLength(1);
  vi.advanceTimersByTime(201);
  expect(reads).toHaveLength(2);
  refresh.failed(reads[1]!, offline);
  vi.advanceTimersByTime(1_799);
  expect(reads).toHaveLength(2);
  vi.advanceTimersByTime(201);
  expect(reads).toHaveLength(3);
});

it("still reads for a newer change when the read it interrupted fails", () => {
  refresh.changed();
  vi.advanceTimersByTime(200);
  refresh.changed();
  refresh.failed(reads[0]!, new Error("[NOT_FOUND] plugin is gone"));
  vi.advanceTimersByTime(200);
  expect(reads).toHaveLength(2);
});

it("forgets changes, retries and running reads of the previous plugin", () => {
  refresh.changed();
  vi.advanceTimersByTime(200);
  refresh.failed(reads[0]!, offline);
  refresh.retarget("other");
  vi.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(1);
  refresh.changed();
  vi.advanceTimersByTime(200);
  refresh.retarget("plugin");
  expect(refresh.commit(reads[1]!)).toBe(false);
});

it("does not let an earlier connection retry repeat a newer read that failed for good", () => {
  refresh.changed();
  vi.advanceTimersByTime(200);
  refresh.failed(reads[0]!, offline);
  refresh.changed();
  vi.advanceTimersByTime(200);
  refresh.failed(reads[1]!, new Error("[NOT_FOUND] plugin is gone"));
  vi.advanceTimersByTime(60_000);
  expect(reads).toHaveLength(2);
});
