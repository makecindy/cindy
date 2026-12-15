import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileMakerTransport } from "@/device-link/mobileMakerTransport";
import { __testing, loadDocSnippet, storeCachedListing } from "@/session/fileBrowserCache";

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
