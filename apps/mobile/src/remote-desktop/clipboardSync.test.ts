import { describe, expect, it, vi } from "vitest";
import {
  ClipboardSync,
  clipboardDigest,
  type ClipboardSyncDeps,
  type ClipboardSyncBaseline,
  type LocalClipboardReadCache,
} from "./clipboardSync";
import {
  CLIPBOARD_CHUNK_CHARS,
  type RemoteDesktopRequest,
} from "@cindy/device-link";

function harness() {
  let local = "1",
    remote = "1",
    current = true;
  let localJson = JSON.stringify({ text: "local-1" });
  let remoteJson = JSON.stringify({ text: "remote-1" });
  let buffer = "";
  const request = vi.fn(
    async (message: RemoteDesktopRequest): Promise<unknown> => {
      if (message.op === "clipboardVersion") return { version: remote };
      if (message.op !== "clipboardContent") return {};
      if (message.action === "copy")
        return message.inline && remoteJson.length <= CLIPBOARD_CHUNK_CHARS
          ? { data: remoteJson, length: remoteJson.length }
          : { id: "transfer", length: remoteJson.length };
      if (message.action === "begin") {
        buffer = "";
        return { id: "transfer" };
      }
      if (message.action === "read")
        return {
          data: remoteJson.slice(message.offset, message.offset + CLIPBOARD_CHUNK_CHARS),
        };
      if (message.action === "write") buffer += message.data;
      if (message.action === "commit" || message.action === "paste") {
        remoteJson = message.action === "paste" ? message.data : buffer;
        remote = "3";
        return { version: remote };
      }
      return { ok: true };
    },
  );
  const write = vi.fn(async (json: string, version: string) => {
    if (local !== version) throw new Error("CLIPBOARD_CHANGED");
    local = "3";
    localJson = json;
    return local;
  });
  const deps: ClipboardSyncDeps = {
    lease: "lease",
    request: request as ClipboardSyncDeps["request"],
    current: () => current,
    localVersion: async () => local,
    readLocal: vi.fn(async () => localJson),
    writeLocal: write,
  };
  return {
    engine: new ClipboardSync(deps),
    deps,
    request,
    write,
    local: (
      value: string,
      json = JSON.stringify({ text: `local-${value}` }),
    ) => {
      local = value;
      localJson = json;
    },
    remote: (
      value: string,
      json = JSON.stringify({ text: `remote-${value}` }),
    ) => {
      remote = value;
      remoteJson = json;
    },
    stop: () => {
      current = false;
    },
  };
}
describe("automatic clipboard synchronization", () => {
  it("skips an unsupported computer snapshot until its counter changes", async () => {
    const h = harness();
    await h.engine.tick();
    h.request.mockClear();
    h.remote("2");
    const original = h.request.getMockImplementation()!;
    h.request.mockImplementation(async (message) => {
      if (message.op === "clipboardContent" && message.action === "copy")
        throw new Error("CLIPBOARD_UNSUPPORTED");
      return original(message);
    });
    await expect(h.engine.tick()).resolves.toBeUndefined();
    await expect(h.engine.tick()).resolves.toBeUndefined();
    expect(
      h.request.mock.calls.filter(
        ([r]) => r.op === "clipboardContent" && r.action === "copy",
      ),
    ).toHaveLength(1);
    expect(h.write).not.toHaveBeenCalled();
    h.request.mockImplementation(original);
    h.remote("4");
    await h.engine.tick();
    expect(h.write).toHaveBeenCalledTimes(1);
  });
  it.each(["CLIPBOARD_UNSUPPORTED", "CLIPBOARD_TOO_LONG"])(
    "skips %s once after a local change, then transfers the next copy",
    async (code) => {
      const h = harness();
      const trace = vi.fn();
      const engine = new ClipboardSync({ ...h.deps, trace });
      await engine.tick();
      expect(h.deps.readLocal).not.toHaveBeenCalled();
      vi.mocked(h.deps.readLocal).mockRejectedValueOnce(new Error(code));
      h.local("2");
      await engine.tick();
      await engine.tick();
      expect(h.deps.readLocal).toHaveBeenCalledTimes(1);
      expect(trace).toHaveBeenLastCalledWith("content-skipped", code);
      h.local("3");
      await engine.tick();
      expect(
        h.request.mock.calls.some(
          ([r]) => r.op === "clipboardContent" && r.action === "commit",
        ),
      ).toBe(true);
    },
  );
  it("establishes initial baseline without reading local clipboard, then caches successful reads", async () => {
    const h = harness();
    const localReadCache: LocalClipboardReadCache = {};
    const deps = { ...h.deps, localReadCache };
    const engine = new ClipboardSync(deps);
    await engine.tick();
    expect(h.deps.readLocal).not.toHaveBeenCalled();
    h.local("2");
    await engine.tick();
    expect(h.deps.readLocal).toHaveBeenCalledTimes(1);
    expect(localReadCache.version).toBe("2");
    expect(localReadCache.digest).toBeDefined();
  });
  it("does not write after the active lease is invalidated during a transfer", async () => {
    const h = harness();
    await h.engine.tick();
    h.remote("2");
    let release!: () => void;
    const original = h.request.getMockImplementation()!;
    h.request.mockImplementation(async (message) => {
      if (message.op === "clipboardContent" && message.action === "copy")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return original(message);
    });
    const pending = h.engine.tick();
    await vi.waitFor(() => expect(release).toBeDefined());
    h.stop();
    release();
    await expect(pending).rejects.toThrow("DESKTOP_LEASE_EXPIRED");
    expect(h.write).not.toHaveBeenCalled();
  });
  it("starts from a fresh baseline after content changed while synchronization was paused", async () => {
    const h = harness();
    const baseline: ClipboardSyncBaseline = { local: "", remote: "" };
    const first = new ClipboardSync(h.deps, baseline);
    await first.tick();
    h.local("2");
    const resumed = new ClipboardSync(h.deps, baseline);
    Object.assign(baseline, { local: "", remote: "" });
    await resumed.tick();
    expect(h.write).not.toHaveBeenCalled();
    expect(
      h.request.mock.calls.some(
        ([message]) => message.op === "clipboardContent" && message.action === "paste",
      ),
    ).toBe(false);
  });
  it("skips denied permission on a local change without caching or looping", async () => {
    const h = harness();
    const localReadCache: LocalClipboardReadCache = {};
    const trace = vi.fn();
    const engine = new ClipboardSync({ ...h.deps, localReadCache, trace });
    await engine.tick();
    vi.mocked(h.deps.readLocal).mockRejectedValueOnce(
      new Error("PASTE_DENIED"),
    );
    h.local("2");
    await expect(engine.tick()).resolves.toBeUndefined();
    expect(localReadCache.version).toBeUndefined();
    expect(trace).toHaveBeenLastCalledWith("permission-denied", "PASTE_DENIED");
    await engine.tick();
    expect(h.deps.readLocal).toHaveBeenCalledTimes(1);
    h.local("3");
    await engine.tick();
    expect(h.deps.readLocal).toHaveBeenCalledTimes(2);
  });
  it.each(["local", "remote"] as const)(
    "transfers small %s content inline in a single content round-trip",
    async (direction) => {
      const h = harness();
      const engine = new ClipboardSync({ ...h.deps, inline: true });
      await engine.tick();
      h.request.mockClear();
      h[direction]("2");
      await engine.tick();
      const payloads = h.request.mock.calls.filter(
        ([r]) => r.op === "clipboardContent",
      );
      expect(payloads).toHaveLength(1);
      expect(payloads[0][0]).toMatchObject({
        action: direction === "local" ? "paste" : "copy",
      });
    },
  );
  it("keeps large payloads chunked even when inline is supported", async () => {
    const h = harness();
    const engine = new ClipboardSync({ ...h.deps, inline: true });
    await engine.tick();
    h.local("2", JSON.stringify({ text: "x".repeat(130000) }));
    await engine.tick();
    expect(
      h.request.mock.calls.filter(
        ([r]) => r.op === "clipboardContent" && r.action === "write",
      ),
    ).toHaveLength(2);
    expect(
      h.request.mock.calls.some(
        ([r]) => r.op === "clipboardContent" && r.action === "paste",
      ),
    ).toBe(false);
  });
  it.each([1, CLIPBOARD_CHUNK_CHARS])(
    "recognizes Mac plain-text echoes of URL-only writes with %i path characters",
    async length => {
      const h = harness();
      const baseline: ClipboardSyncBaseline = { local: "", remote: "" };
      const engine = new ClipboardSync({ ...h.deps, inline: true, remotePlatform: "darwin" }, baseline);
      await engine.tick();
      const url = "https://example.org/" + "a".repeat(length);
      const original = JSON.stringify({ url });
      const plain = JSON.stringify({ text: url });
      h.local("2", original);
      await engine.tick();
      expect(baseline.localDigest).toBe(clipboardDigest(original));
      expect(baseline.remoteDigest).toBe(clipboardDigest(original));
      expect(baseline.remoteEchoDigest).toBe(clipboardDigest(plain));
      h.remote("4", plain);
      h.local("5", '{"text":"newer"}');
      await engine.tick();
      expect(h.write).not.toHaveBeenCalled();
      expect(h.request).toHaveBeenCalledWith(expect.objectContaining({
        action: "paste", data: '{"text":"newer"}', version: "4",
      }));
    },
  );
  it.each([
    ["darwin", "plain", 0],
    ["darwin", "original", 0],
    ["darwin", "restyled", 1],
    ["win32", "plain", 1],
  ] as const)(
    "recognizes a %s %s copy after a chunked rich write",
    async (remotePlatform, format, writes) => {
      const h = harness();
      const baseline: ClipboardSyncBaseline = { local: "", remote: "" };
      const deps = { ...h.deps, inline: true, remotePlatform };
      const engine = new ClipboardSync(deps, baseline);
      await engine.tick();
      const text = "a".repeat(40 * 1024);
      const plain = JSON.stringify({ text });
      const rich = JSON.stringify({ text, html: `<b>${text}</b>` });
      h.local("2", rich);
      await engine.tick();
      expect(
        h.request.mock.calls.filter(
          ([r]) => r.op === "clipboardContent" && r.action === "write",
        ),
      ).toHaveLength(2);
      expect(baseline.localDigest).toBe(clipboardDigest(rich));
      expect(baseline.remoteDigest).toBe(clipboardDigest(rich));
      expect(baseline.remoteEchoDigest).toBe(
        remotePlatform === "darwin" ? clipboardDigest(plain) : undefined,
      );
      expect(baseline.remoteWritten).toBeUndefined();
      const resumed = new ClipboardSync(deps, baseline);
      const copy = {
        original: rich,
        plain,
        restyled: JSON.stringify({ text, html: `<i>${text}</i>` }),
      }[format];
      h.remote("4", copy);
      await resumed.tick();
      expect(h.write).toHaveBeenCalledTimes(writes);
      if (writes) expect(h.write).toHaveBeenCalledWith(copy, "2");
      h.remote("5", '{"text":"different"}');
      await resumed.tick("copy");
      expect(h.write).toHaveBeenCalledTimes(writes + 1);
      expect(h.write).toHaveBeenLastCalledWith(
        '{"text":"different"}',
        writes ? "3" : "2",
      );
    },
  );
  it.each([1, 40 * 1024, CLIPBOARD_CHUNK_CHARS])(
    "sends a local format removal exactly once after a Mac write with %i text characters",
    async length => {
      const h = harness();
      const baseline: ClipboardSyncBaseline = { local: "", remote: "" };
      const deps = { ...h.deps, inline: true, remotePlatform: "darwin" };
      const engine = new ClipboardSync(deps, baseline);
      await engine.tick();
      const text = "a".repeat(length);
      const rich = JSON.stringify({ text, html: `<b>${text}</b>` });
      const plain = JSON.stringify({ text });
      h.local("2", rich);
      await engine.tick();
      h.request.mockClear();
      h.local("4", plain);
      const resumed = new ClipboardSync(deps, baseline);
      await resumed.tick();
      h.local("5", plain);
      await resumed.tick();
      const actions = h.request.mock.calls.flatMap(([m]) =>
        m.op === "clipboardContent" && m.action !== "cancel" ? [m.action] : [],
      );
      expect(actions).toEqual(plain.length > CLIPBOARD_CHUNK_CHARS
        ? ["begin", "write", "write", "commit"] : ["paste"]);
      expect(baseline.remoteDigest).toBe(clipboardDigest(plain));
      expect(baseline.remoteEchoDigest).toBeUndefined();
      expect(h.write).not.toHaveBeenCalled();
      h.remote("6", rich);
      await resumed.tick();
      expect(h.write).toHaveBeenCalledExactlyOnceWith(rich, "5");
    },
  );
  it.each([undefined, "copy"] as const)(
    "sends a newer local copy when a Mac repeats a large rich write (%s)",
    async intent => {
      const h = harness();
      const baseline = { local: "", remote: "" };
      const deps = { ...h.deps, inline: true, remotePlatform: "darwin" };
      const engine = new ClipboardSync(deps, baseline);
      await engine.tick();
      const text = "a".repeat(40 * 1024);
      const rich = JSON.stringify({ text, html: `<b>${text}</b>` });
      h.local("2", rich);
      await engine.tick();
      const resumed = new ClipboardSync(deps, baseline);
      h.remote("4", rich);
      h.local("5", '{"text":"newer"}');
      await resumed.tick(intent);
      expect(h.write).not.toHaveBeenCalled();
      expect(h.request).toHaveBeenCalledWith(expect.objectContaining({
        action: "paste", data: '{"text":"newer"}', version: "4",
      }));
      h.remote("6", rich);
      await resumed.tick();
      expect(h.write).toHaveBeenCalledWith(rich, "5");
    },
  );
  it.each(["same", "stripped"] as const)("retires both Mac echoes when both sides converge on %s text", async format => {
    const h = harness();
    const engine = new ClipboardSync({ ...h.deps, inline: true, remotePlatform: "darwin" });
    await engine.tick();
    const text = "a".repeat(40 * 1024);
    const rich = JSON.stringify({ text, html: `<b>${text}</b>` });
    h.local("2", rich);
    await engine.tick();
    h.remote("4", rich);
    await engine.tick();
    h.remote("5", JSON.stringify({ text }));
    await engine.tick();
    expect(h.write).not.toHaveBeenCalled();
    const agreed = format === "same" ? '{"text":"same"}' : JSON.stringify({ text });
    h.local("6", agreed);
    h.remote("6", agreed);
    await engine.tick();
    expect(h.write).not.toHaveBeenCalled();
    h.remote("7", rich);
    await engine.tick();
    expect(h.write).toHaveBeenCalledExactlyOnceWith(rich, "6");
  });
  it("ignores key order but preserves different rich representations in its digest", () => {
    expect(clipboardDigest('{"text":"a","html":"<b>a</b>"}')).toBe(
      clipboardDigest('{"html":"<b>a</b>","text":"a"}'),
    );
    expect(clipboardDigest('{"text":"a"}')).not.toBe(
      clipboardDigest('{"text":"a","html":"<b>a</b>"}'),
    );
  });
  it("does not resend identical copies or report identical concurrent copies as a conflict", async () => {
    const h = harness();
    await h.engine.tick();
    h.local("2", '{"text":"local-1"}');
    await h.engine.tick();
    h.request.mockClear();
    h.local("3", '{"text":"local-1"}');
    await h.engine.tick();
    expect(
      h.request.mock.calls.some(([r]) => r.op === "clipboardContent"),
    ).toBe(false);
    h.local("4", '{"text":"same"}');
    h.remote("4", '{"text":"same"}');
    await h.engine.tick();
    expect(h.write).not.toHaveBeenCalled();
    expect(
      h.request.mock.calls.some(
        ([r]) => r.op === "clipboardContent" && r.action === "commit",
      ),
    ).toBe(false);
  });
  it.each(["local", "remote"] as const)(
    "syncs the next %s copy after preserving a conflict",
    async (direction) => {
      const h = harness();
      await h.engine.tick();
      h.local("2");
      h.remote("2");
      await expect(h.engine.tick()).rejects.toThrow("CLIPBOARD_CONFLICT");
      expect(h.write).not.toHaveBeenCalled();
      await h.engine.tick();
      h[direction]("4", JSON.stringify({ text: `${direction}-2` }));
      await h.engine.tick();
      await h.engine.tick();
      expect(h.write).toHaveBeenCalledTimes(direction === "remote" ? 1 : 0);
      expect(
        h.request.mock.calls.filter(
          ([r]) => r.op === "clipboardContent" && r.action === "commit",
        ),
      ).toHaveLength(direction === "local" ? 1 : 0);
    },
  );
  it.each(["local", "remote"] as const)(
    "retains a %s copy made while the app is paused across lease replacement",
    async (direction) => {
      const h = harness();
      const baseline: ClipboardSyncBaseline = { local: "", remote: "" };
      await new ClipboardSync(h.deps, baseline).tick();
      h[direction]("2");
      const resumed = new ClipboardSync(
        { ...h.deps, lease: "resumed" },
        baseline,
      );
      await resumed.tick();
      await resumed.tick();
      expect(h.write).toHaveBeenCalledTimes(direction === "remote" ? 1 : 0);
      expect(
        h.request.mock.calls.filter(
          ([r]) => r.op === "clipboardContent" && r.action === "commit",
        ),
      ).toHaveLength(direction === "local" ? 1 : 0);
    },
  );
  it("reads both initial digests without writing existing contents on opt-in", async () => {
    const h = harness();
    await h.engine.tick();
    await h.engine.tick();
    expect(h.write).not.toHaveBeenCalled();
    expect(
      h.request.mock.calls.some(
        ([request]) =>
          request.op === "clipboardContent" &&
          ["begin", "write", "commit", "paste"].includes(request.action),
      ),
    ).toBe(false);
  });
  it("syncs an explicit computer recopy right after connecting, then deduplicates counter-only rewrites", async () => {
    const h = harness();
    await h.engine.tick();
    h.remote("2", JSON.stringify({ text: "remote-1" }));
    await h.engine.tick();
    expect(h.write).toHaveBeenCalledTimes(1);
    h.remote("3", JSON.stringify({ text: "remote-1" }));
    await h.engine.tick();
    expect(h.write).toHaveBeenCalledTimes(1);
    h.remote("4", JSON.stringify({ text: "remote-2" }));
    await h.engine.tick();
    expect(h.write).toHaveBeenCalledTimes(2);
  });
  it("aborts remote read if local content changes during the transfer", async () => {
    const h = harness();
    const baseline: ClipboardSyncBaseline = { local: "", remote: "" };
    const engine = new ClipboardSync(h.deps, baseline);
    await engine.tick();
    h.remote("2");
    const original = h.request.getMockImplementation()!;
    h.request.mockImplementation(async (message) => {
      if (message.op === "clipboardContent" && message.action === "copy")
        h.local("2");
      return original(message);
    });
    await expect(engine.tick()).rejects.toThrow("CLIPBOARD_CHANGED");
    expect(h.write).not.toHaveBeenCalled();
  });
  it.each(["local", "remote"] as const)(
    "syncs a %s change once without echoing its own write",
    async (direction) => {
      const h = harness();
      await h.engine.tick();
      h[direction]("2");
      await h.engine.tick();
      await h.engine.tick();
      expect(
        h.request.mock.calls.filter(
          ([r]) => r.op === "clipboardContent" && r.action === "commit",
        ),
      ).toHaveLength(direction === "local" ? 1 : 0);
      expect(h.write).toHaveBeenCalledTimes(direction === "remote" ? 1 : 0);
    },
  );
  it("does not echo a delayed Android notification for its own write", async () => {
    const h = harness();
    await h.engine.tick();
    const copied = JSON.stringify({ text: "remote-copy" });
    h.remote("2", copied);
    await h.engine.tick();
    expect(h.write).toHaveBeenCalledTimes(1);
    h.request.mockClear();
    h.local("4", copied);
    await h.engine.tick();
    await h.engine.tick();
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(
      h.request.mock.calls.every(([r]) => r.op === "clipboardVersion"),
    ).toBe(true);
    h.local("5");
    await h.engine.tick();
    expect(
      h.request.mock.calls.filter(
        ([r]) => r.op === "clipboardContent" && r.action === "commit",
      ),
    ).toHaveLength(1);
  });
  it("preserves concurrent local and remote copies", async () => {
    const h = harness();
    await h.engine.tick();
    h.local("2");
    h.remote("2");
    await expect(h.engine.tick()).rejects.toThrow("CLIPBOARD_CONFLICT");
    expect(h.write).not.toHaveBeenCalled();
  });
  it("does not write a remote result after leaving the foreground", async () => {
    const h = harness();
    await h.engine.tick();
    h.remote("2");
    h.request.mockImplementation(async (message: RemoteDesktopRequest) => {
      if (message.op === "clipboardVersion") return { version: "2" };
      if (message.op === "clipboardContent" && message.action === "copy") {
        h.stop();
        return { id: "transfer", length: 12 };
      }
      return {};
    });
    await expect(h.engine.tick()).rejects.toThrow("DESKTOP_LEASE_EXPIRED");
    expect(h.write).not.toHaveBeenCalled();
  });
  it("distinguishes a real new copy from a counter-only change on the other device", async () => {
    const h = harness();
    await h.engine.tick();
    h.local("2");
    await h.engine.tick();
    h.request.mockClear();
    h.local("4");
    h.remote("5", JSON.stringify({ text: "local-2" }));
    await h.engine.tick();
    expect(
      h.request.mock.calls.filter(
        ([r]) => r.op === "clipboardContent" && r.action === "commit",
      ),
    ).toHaveLength(1);
    expect(h.write).not.toHaveBeenCalled();
  });
});

it.each(["local", "remote"] as const)(
  "keeps the other digest after skipping an unsupported %s version",
  async (failed) => {
    const h = harness();
    await h.engine.tick();
    const other = failed === "local" ? "remote" : "local";
    h[other]("10", JSON.stringify({ text: `${other}-1` }));
    await h.engine.tick();
    h.write.mockClear();
    h.request.mockClear();
    h[failed]("20");
    if (failed === "local") {
      vi.mocked(h.deps.readLocal).mockRejectedValueOnce(
        new Error("CLIPBOARD_UNSUPPORTED"),
      );
    } else {
      const original = h.request.getMockImplementation()!;
      h.request.mockImplementation(async (message) => {
        if (message.op === "clipboardContent" && message.action === "copy")
          throw new Error("CLIPBOARD_UNSUPPORTED");
        return original(message);
      });
    }
    await h.engine.tick();
    h[other]("40", JSON.stringify({ text: `${other}-1` }));
    await h.engine.tick();
    expect(h.write).not.toHaveBeenCalled();
    expect(
      h.request.mock.calls.some(
        ([r]) => r.op === "clipboardContent" && r.action === "commit",
      ),
    ).toBe(false);
    h[other]("5");
    await h.engine.tick();
    expect(
      h.write.mock.calls.length +
        h.request.mock.calls.filter(
          ([r]) => r.op === "clipboardContent" && r.action === "commit",
        ).length,
    ).toBe(1);
  },
);
it("clears both conflict digests so recopying identical local content can recover", async () => {
  const h = harness();
  const baseline: ClipboardSyncBaseline = { local: "", remote: "" };
  const engine = new ClipboardSync(h.deps, baseline);
  await engine.tick();
  h.local("2");
  h.remote("2");
  const original = h.request.getMockImplementation()!;
  h.request.mockImplementation(async (message) => {
    if (message.op === "clipboardContent" && message.action === "copy")
      throw new Error("CLIPBOARD_UNSUPPORTED");
    return original(message);
  });
  await expect(engine.tick()).rejects.toThrow("CLIPBOARD_CONFLICT");
  expect(baseline.localDigest).toBeUndefined();
  expect(baseline.remoteDigest).toBeUndefined();
  expect(h.write).not.toHaveBeenCalled();
  h.request.mockImplementation(original);
  h.local("4", JSON.stringify({ text: "local-2" }));
  await engine.tick();
  expect(
    h.request.mock.calls.filter(
      ([m]) => m.op === "clipboardContent" && m.action === "commit",
    ),
  ).toHaveLength(1);
});

it("an unreadable local item next to a new computer copy is a conflict; the next copy on either side syncs", async () => {
  const h = harness();
  const trace = vi.fn();
  const engine = new ClipboardSync({ ...h.deps, trace });
  await engine.tick();
  vi.mocked(h.deps.readLocal).mockRejectedValueOnce(
    new Error("CLIPBOARD_UNSUPPORTED"),
  );
  h.local("2");
  await expect(engine.tick()).resolves.toBeUndefined();
  expect(trace).toHaveBeenLastCalledWith(
    "content-skipped",
    "CLIPBOARD_UNSUPPORTED",
  );
  vi.mocked(h.deps.readLocal).mockRejectedValueOnce(
    new Error("CLIPBOARD_UNSUPPORTED"),
  );
  h.local("3");
  h.remote("2");
  await expect(engine.tick()).rejects.toThrow("CLIPBOARD_CONFLICT");
  expect(h.write).not.toHaveBeenCalled();
  await expect(engine.tick()).resolves.toBeUndefined();
  h.remote("4", JSON.stringify({ text: "remote-2" }));
  await engine.tick();
  expect(h.write).toHaveBeenCalledTimes(1);
});

it.each(["local", "remote"] as const)(
  "does not echo normalized content after writing to %s",
  async (destination) => {
    const h = harness();
    await h.engine.tick();
    const source = JSON.stringify({
      text: "rich",
      html: "<b>rich</b>",
      rtf: "rtf rich",
    });
    const normalized = JSON.stringify({ text: "rich", html: "<b>rich</b>" });
    if (destination === "local") {
      const write = h.write.getMockImplementation()!;
      h.write.mockImplementation((_, version) => write(normalized, version));
      h.remote("2", source);
    } else {
      const original = h.request.getMockImplementation()!;
      h.request.mockImplementation(async (message) => {
        const result = await original(message);
        if (message.op === "clipboardContent" && message.action === "commit")
          h.remote("3", normalized);
        return result;
      });
      h.local("2", source);
    }
    await h.engine.tick();
    h.request.mockClear();
    h.write.mockClear();
    h[destination]("4", normalized);
    await h.engine.tick();
    expect(h.write).not.toHaveBeenCalled();
    expect(
      h.request.mock.calls.some(
        ([r]) => r.op === "clipboardContent" && r.action === "commit",
      ),
    ).toBe(false);
    h[destination]("5");
    await h.engine.tick();
    expect(
      h.write.mock.calls.length +
        h.request.mock.calls.filter(
          ([r]) => r.op === "clipboardContent" && r.action === "commit",
        ).length,
    ).toBe(1);
  },
);
