import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileMakerTransport } from "@/device-link/mobileMakerTransport";
import { __testing, getCachedListingSync, loadDocSnippet, readCachedListing, storeCachedListing } from "@/session/fileBrowserCache";

const storage = vi.hoisted(() => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: vi.fn(async (key: string) => data.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { data.set(key, value); }),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) data.delete(key);
    }),
  };
});

vi.mock("@react-native-async-storage/async-storage", () => ({ default: storage }));

const maker = {
  fileBrowser: {
    cacheScope: "scope",
    readFile: async (_dir: string, path: string) => ({ ok: true, data: { content: path } }),
  },
} as unknown as MobileMakerTransport;

function list(path: string) {
  storeCachedListing("scope", "/repo", path, []);
}

function snippet(path: string) {
  return loadDocSnippet(maker, "/repo", path, 1, 10);
}

function cache(kind: "Listing" | "Snippet") {
  const prefix = `xdt.fileBrowser${kind}.v2.`;
  const index = prefix + "index";
  const scope = encodeURIComponent(JSON.stringify(["scope", "/repo"]));
  const key = (path: string) => `${prefix}${scope}.${path}${kind === "Snippet" ? ".1" : ""}`;
  const read = () => JSON.parse(storage.data.get(index) ?? "[]") as string[];
  const fill = () => {
    const cap = kind === "Listing" ? 150 : 240;
    const keys = Array.from({ length: cap }, (_, i) => key(`old${i}`));
    for (const k of keys) storage.data.set(k, "old");
    storage.data.set(index, JSON.stringify(keys));
    return keys;
  };
  return { index, key, read, fill };
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.data.clear();
  __testing.listingMemory.clear();
  __testing.snippetMemory.clear();
});

it.each([true, false])("keeps the refreshed listing when a stale disk read finishes last (empty: %s)", async empty => {
  const disk = Promise.withResolvers<string>();
  storage.getItem.mockReturnValueOnce(disk.promise);
  const pending = readCachedListing("scope", "/repo", "docs");
  const current = empty ? [] : [{ name: "today.txt", relPath: "docs/today.txt", type: "file" as const, size: 5, mtimeMs: 2 }];
  storeCachedListing("scope", "/repo", "docs", current);
  disk.resolve(JSON.stringify({ entries: [{ name: "yesterday.txt", relPath: "docs/yesterday.txt", type: "file", size: 2, mtimeMs: 1 }] }));
  expect(await pending).toEqual(current);
  expect(getCachedListingSync("scope", "/repo", "docs")).toEqual(current);
  await setImmediate();
});

it.each(["BINARY_FILE", "OVERSIZE"])("remembers %s only for the current snippet version", async code => {
  const readFile = vi.fn().mockResolvedValue({ ok: false, code });
  const source = { fileBrowser: { cacheScope: "scope", readFile } } as unknown as MobileMakerTransport;
  const read = (mtime: number) => loadDocSnippet(source, "/repo", "config.plist", mtime, 10);
  for (let i = 0; i < 3; i++) expect(await read(1)).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(1);
  readFile.mockResolvedValue({ ok: true, data: { content: "updated" } });
  expect(await read(2)).toBe("updated");
  expect(readFile).toHaveBeenCalledTimes(2);
});

it("retries a snippet after cancellation during lookup and a transient read failure", async () => {
  const readFile = vi.fn().mockResolvedValueOnce({ ok: false, code: "READ_FAILED" })
    .mockResolvedValue({ ok: true, data: { content: "recovered" } });
  const source = { fileBrowser: { cacheScope: "scope", readFile } } as unknown as MobileMakerTransport;
  const read = (signal?: AbortSignal) => loadDocSnippet(source, "/repo", "doc", 1, 10, signal);
  const page = new AbortController();
  storage.getItem.mockImplementationOnce(async () => {
    page.abort();
    return null;
  });
  expect(await read(page.signal)).toBeNull();
  expect(readFile).not.toHaveBeenCalled();
  expect(await read()).toBeNull();
  expect(await read()).toBe("recovered");
  expect(readFile).toHaveBeenCalledTimes(2);
});

it("serves a persisted snippet while all three remote slots are busy", async () => {
  storage.data.set(cache("Snippet").key("local"), "saved");
  const release = Promise.withResolvers<void>();
  const readFile = vi.fn(() => release.promise.then(() => ({ ok: false })));
  const source = { fileBrowser: { cacheScope: "scope", readFile } } as unknown as MobileMakerTransport;
  const read = (path: string) => loadDocSnippet(source, "/repo", path, 1, 10);
  const pending = ["a", "b", "c", "queued"].map(read);
  await setImmediate();
  const hit = read("local");
  const result = await Promise.race([hit, setImmediate()]);
  const started = readFile.mock.calls.length;
  release.resolve();
  await Promise.all([...pending, hit]);
  expect(started).toBe(3);
  expect(result).toBe("saved");
  expect(readFile).toHaveBeenCalledTimes(4);
});

describe.each(["Listing", "Snippet"] as const)("%s persistence", (kind) => {
  const { index, key, read, fill } = cache(kind);
  const write = kind === "Listing" ? list : snippet;

  it("commits a burst in one index update and evicts only the oldest payloads", async () => {
    const old = fill();
    const paths = ["a", "b", "c"];
    await Promise.all(paths.map(path => write(path)));
    await setImmediate();
    expect(read()).toEqual([...old.slice(3), ...paths.map(key)]);
    expect(storage.data.size).toBe(old.length + 1);
    expect(storage.multiRemove.mock.calls).toEqual([[old.slice(0, 3)]]);
    expect(storage.getItem.mock.calls.filter(([k]) => k === index)).toHaveLength(1);
    expect(storage.setItem.mock.calls.filter(([k]) => k === index)).toHaveLength(1);
  });

  it.each([false, true])("drains writes queued during index commit (failure: %s)", async fail => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const save = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (k, value) => {
      if (k === index) {
        storage.setItem.mockImplementation(save);
        started.resolve();
        await release.promise;
        if (fail) throw new Error("storage busy");
      }
      return save(k, value);
    });
    await write("first");
    await started.promise;
    await Promise.all([write("second"), write("third")]);
    release.resolve();
    await setImmediate();
    const paths = fail ? ["second", "third"] : ["first", "second", "third"];
    expect(read()).toEqual(paths.map(key));
    expect(storage.multiRemove).not.toHaveBeenCalled();
  });
});

it("keeps the last touch in order and skips failed payloads", async () => {
  const { read, key } = cache("Listing");
  storage.setItem.mockRejectedValueOnce(new Error("full"));
  for (const path of ["failed", "a", "b", "a"]) list(path);
  await setImmediate();
  expect(read()).toEqual([key("b"), key("a")]);
  expect(storage.data.has(key("failed"))).toBe(false);
});

it("never removes unrelated keys or the index itself when stored entries are corrupt", async () => {
  const { index, key, fill, read } = cache("Listing");
  const old = fill();
  const other = cache("Snippet").key("doc");
  storage.data.set(other, "keep");
  storage.data.set(index, JSON.stringify([other, index, null, ...old, old[1]]));
  list("a");
  await setImmediate();
  expect(read()).toEqual([...old.slice(1), key("a")]);
  expect(storage.data.get(other)).toBe("keep");
  expect(storage.multiRemove.mock.calls).toEqual([[[old[0]]]]);
});

it("orders rewrites after pending eviction without blocking the other index", async () => {
  const listing = cache("Listing");
  const snippets = cache("Snippet");
  const old = listing.fill();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  storage.multiRemove.mockImplementationOnce(async keys => {
    started.resolve();
    await release.promise;
    for (const key of keys) storage.data.delete(key);
  });
  list("a");
  await started.promise;
  list("old0");
  list("b");
  await snippet("doc");
  await setImmediate();
  const during = snippets.read();
  release.resolve();
  await setImmediate();
  expect(during).toEqual([snippets.key("doc")]);
  expect(listing.read()).toEqual([...old.slice(3), listing.key("a"), old[0], listing.key("b")]);
  expect(JSON.parse(storage.data.get(old[0])!)).toMatchObject({ entries: [] });
  expect(storage.multiRemove.mock.calls).toEqual([[[old[0]]], [old.slice(1, 3)]]);
});
