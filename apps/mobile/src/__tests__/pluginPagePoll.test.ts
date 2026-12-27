import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginPagePoll } from "../plugins/pluginPagePoll";

describe("mobile plugin replies", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("waits for a visible document and coalesces simultaneous posts", async () => {
    let visible = false;
    const read = vi.fn(async () => {});
    const q = createPluginPagePoll(() => visible, read);
    q.ready();
    q.posted();
    expect(read).not.toHaveBeenCalled();
    visible = true;
    q.ready();
    await vi.advanceTimersByTimeAsync(5);
    q.posted();
    q.posted();
    await vi.advanceTimersByTimeAsync(60);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    q.dispose();
  });
  it("continuous posts do not starve the first read or create a backlog", async () => {
    const read = vi.fn(async () => {});
    const q = createPluginPagePoll(() => true, read);
    for (let i = 0; i < 6; i++) {
      q.posted();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    q.dispose();
  });
  it("coalesces arrivals during a slow poll and ignores late completion on owner change", async () => {
    let resolve!: () => void;
    const read = vi.fn(
      () =>
        new Promise<void>((ok) => {
          resolve = ok;
        }),
    );
    const q = createPluginPagePoll(() => true, read);
    q.ready();
    q.posted();
    q.posted();
    q.ready();
    await vi.advanceTimersByTimeAsync(3000);
    expect(read).toHaveBeenCalledTimes(1);
    resolve();
    await vi.advanceTimersByTimeAsync(60);
    expect(read).toHaveBeenCalledTimes(2);
    q.dispose();
    resolve();
    q.posted();
    q.ready();
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("resumes immediately and ignores a pending read from a previous foreground period", async () => {
    const stale = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const read = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(resumed.promise);
    const q = createPluginPagePoll(() => true, read);
    q.ready();
    q.pause();
    q.ready();
    expect(read).toHaveBeenCalledTimes(2);
    q.posted();
    stale.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(2);
    resumed.resolve();
    await vi.advanceTimersByTimeAsync(60);
    expect(read).toHaveBeenCalledTimes(3);
    q.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cancels scheduled work while the page is hidden and immediately resumes", async () => {
    let active = true;
    const read = vi.fn(async () => {});
    const q = createPluginPagePoll(() => active, read);
    q.ready();
    await vi.advanceTimersByTimeAsync(1);
    q.posted();
    active = false;
    q.pause();
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(1);
    active = true;
    q.ready();
    expect(read).toHaveBeenCalledTimes(2);
    q.dispose();
  });
});
