import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { sharedTaskHostPeer } from "@cindy/device-link";
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => {}),
    multiRemove: vi.fn(async () => {}),
  },
}));
import {
  getCachedListingSync,
  readCachedListing,
  storeCachedListing,
  getCachedPreviewText,
  storeCachedPreviewText,
  loadAllFilesIndex,
} from "@/session/fileBrowserCache";
import type { MobileMakerTransport } from "@/device-link/mobileMakerTransport";
describe("file cache identity", () => {
  it("isolates identical paths and timestamps by account and device", () => {
    const entries = [
      { name: "a", relPath: "a", type: "file" as const, size: 1, mtimeMs: 1 },
    ];
    storeCachedListing("account-a/device-a", "/same", "", entries);
    expect(getCachedListingSync("account-a/device-a", "/same", "")).toEqual(
      entries,
    );
    expect(getCachedListingSync("account-a/device-b", "/same", "")).toBeNull();
    expect(getCachedListingSync("account-b/device-a", "/same", "")).toBeNull();
    storeCachedPreviewText("account-a/device-a", "/same", "a", 1, {
      lines: ["private"],
      totalLines: 1,
      truncated: false,
    }, "device-a");
    expect(
      getCachedPreviewText("account-a/device-b", "/same", "a", 1, "device-b"),
    ).toBeNull();
    expect(
      getCachedPreviewText("account-b/device-a", "/same", "a", 1, "device-a"),
    ).toBeNull();
    expect(getCachedPreviewText("account-a/device-a", "/same", "a", 2, "device-a")?.lines).toEqual(['private']);
  });
  it.each(["empty", "replaced"])("keeps a fresh %s listing when a disk read finishes last", async state => {
    const disk = Promise.withResolvers<string | null>();
    vi.mocked(AsyncStorage.getItem).mockReturnValueOnce(disk.promise);
    const key = ["device", "/late", state] as const;
    const previous = { name: "old", relPath: "old", type: "file" as const, size: 1, mtimeMs: 1 };
    const fresh = state === "empty" ? [] : [{ ...previous, name: "new", relPath: "new" }];
    const pending = readCachedListing(...key);
    storeCachedListing(...key, fresh);
    disk.resolve(JSON.stringify({ entries: [previous] }));
    expect(await pending).toEqual(fresh);
    expect(getCachedListingSync(...key)).toEqual(fresh);
  });

  it("still restores a cold directory when only a different directory was refreshed", async () => {
    const disk = Promise.withResolvers<string | null>();
    vi.mocked(AsyncStorage.getItem).mockReturnValueOnce(disk.promise);
    const entries = [{ name: "saved", relPath: "saved", type: "file", size: 1, mtimeMs: 1 }];
    const pending = readCachedListing("device", "/late", "cold");
    storeCachedListing("device", "/late", "other", []);
    disk.resolve(JSON.stringify({ entries }));
    expect(await pending).toEqual(entries);
    expect(getCachedListingSync("device", "/late", "cold")).toEqual(entries);
  });

  it("does not serve or retain shared-task preview bodies across opens", () => {
    const guest = sharedTaskHostPeer("shared-task", "host");
    const scope = JSON.stringify(["account", guest]);
    const body = { lines: ["private"], totalLines: 1, truncated: false };
    storeCachedPreviewText(scope, "/shared", "old.md", 1, body, "host");
    expect(getCachedPreviewText(scope, "/shared", "old.md", 2, guest)).toBeNull();
    storeCachedPreviewText(scope, "/shared", "new.md", 1, body, guest);
    expect(getCachedPreviewText(scope, "/shared", "new.md", 1, "host")).toBeNull();
  });
  it("does not coalesce indexes on different devices and preserves the real RPC path", async () => {
    const make = (scope: string) => ({
      fileBrowser: {
        cacheScope: scope,
        listAllFiles: vi.fn(async () => ({ files: [scope], truncated: scope === "a", elapsedMs: 1 })),
      },
    });
    const a = make("a"),
      b = make("b");
    const results = await Promise.all(
      [a, b].map((maker) =>
        loadAllFilesIndex(
          maker as unknown as MobileMakerTransport,
          "/real",
          1,
        ),
      ),
    );
    expect(results).toEqual([
      { files: ["a"], truncated: true },
      { files: ["b"], truncated: false },
    ]);
    expect(await loadAllFilesIndex(a as unknown as MobileMakerTransport, "/real", 1)).toEqual(results[0]);
    expect(a.fileBrowser.listAllFiles).toHaveBeenCalledTimes(1);
    expect(a.fileBrowser.listAllFiles).toHaveBeenCalledWith("/real", 1);
    expect(b.fileBrowser.listAllFiles).toHaveBeenCalledWith("/real", 1);
  });
  it("retains host coverage on cold, concurrent and cached searches, including an exact cap", async () => {
    const { listAllFilesWalk } = await vi.importActual<{
      listAllFilesWalk(args: { workdir: string; cap: number }): ReturnType<MobileMakerTransport["fileBrowser"]["listAllFiles"]>;
    }>("../../../../packages/file-browser-core/src/listAllFiles");
    const workdir = await mkdtemp(join(tmpdir(), "mobile-file-index-"));
    const listAllFiles = vi.fn((dir: string, cap: number) => listAllFilesWalk({ workdir: dir, cap }));
    const maker = { fileBrowser: { cacheScope: "device", listAllFiles } } as unknown as MobileMakerTransport;
    try {
      await Promise.all(["one.txt", "two.txt"].map(name => writeFile(join(workdir, name), "")));
      const cold = loadAllFilesIndex(maker, workdir, 1);
      const concurrent = loadAllFilesIndex(maker, workdir, 1);
      const partial = await cold;
      expect(partial.truncated).toBe(true);
      expect(partial.files).toHaveLength(1);
      expect(await concurrent).toEqual(partial);
      expect(await loadAllFilesIndex(maker, workdir, 1)).toEqual(partial);
      expect(listAllFiles).toHaveBeenCalledTimes(1);
      const full = await loadAllFilesIndex(maker, workdir, 2);
      expect(full.truncated).toBe(false);
      expect(full.files.sort()).toEqual(["one.txt", "two.txt"]);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });
  it("coalesces directory refreshes during an active scan into one subsequent scan", async () => {
    let finishFirst!: (index: { files: string[]; truncated: boolean }) => void;
    const first = new Promise<{ files: string[]; truncated: boolean }>(resolve => { finishFirst = resolve; });
    const fresh = { files: ["new"], truncated: true };
    const listAllFiles = vi.fn().mockReturnValueOnce(first).mockResolvedValue(fresh);
    const maker = { fileBrowser: { cacheScope: "watch", listAllFiles } } as unknown as MobileMakerTransport;
    const load = () => loadAllFilesIndex(maker, "/watched", 1);
    const initial = load();
    storeCachedListing("watch", "/watched", "", []);
    const afterFirstRefresh = load();
    storeCachedListing("watch", "/watched", "", []);
    const afterSecondRefresh = load();
    expect(listAllFiles).toHaveBeenCalledTimes(1);
    finishFirst({ files: ["old"], truncated: false });
    await initial;
    expect(await Promise.all([afterFirstRefresh, afterSecondRefresh, load()])).toEqual([fresh, fresh, fresh]);
    expect(await load()).toEqual(fresh);
    expect(listAllFiles).toHaveBeenCalledTimes(2);
  });
  it("retries after both a transport rejection and a host scan error", async () => {
    const listAllFiles = vi.fn()
      .mockRejectedValueOnce(new Error("disconnected"))
      .mockResolvedValueOnce({ files: [], truncated: false, elapsedMs: 0, error: "scan failed" })
      .mockResolvedValueOnce({ files: [], truncated: false, elapsedMs: 1 });
    const maker = { fileBrowser: { cacheScope: "retry", listAllFiles } } as unknown as MobileMakerTransport;
    const load = () => loadAllFilesIndex(maker, "/retry", 1);
    await expect(load()).rejects.toThrow("disconnected");
    await expect(load()).rejects.toThrow("scan failed");
    await expect(load()).resolves.toEqual({ files: [], truncated: false });
  });
});
