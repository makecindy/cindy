import { describe, expect, it, vi } from "vitest";
import { ClipboardSync, type ClipboardSyncDeps } from "../clipboardSync";

type Overrides = Partial<ClipboardSyncDeps>;

function fixture(overrides: Overrides = {}) {
  const local = { version: 1, json: '{"text":"local"}', error: "" };
  const remote = { version: 1, json: '{"text":"remote"}', error: "" };
  const lease = { id: "lease" };
  const copy = (side: typeof local, text: string) => {
    side.version++;
    side.json = JSON.stringify({ text });
    side.error = "";
  };
  const fail = (side: typeof local, error: string) => {
    side.version++;
    side.error = error;
  };
  const empty = (side: typeof local, version: string) => {
    if (version !== String(side.version)) throw new Error("DESKTOP_CLIPBOARD_CHANGED");
    fail(side, "CLIPBOARD_EMPTY");
    return String(side.version);
  };
  const clearLocal = vi.fn(async (version: string) => empty(local, version));
  const actions: string[] = [];
  const request = async (message: Parameters<ClipboardSyncDeps["request"]>[0]) => {
    if (message.op === "clipboardVersion") return { version: String(remote.version) };
    if (message.op !== "clipboardContent") throw new Error("UNEXPECTED_REQUEST");
    actions.push(message.action);
    if (message.action === "copy") {
      if (remote.error) throw new Error(remote.error);
      return { data: remote.json, length: remote.json.length };
    }
    if (message.action === "clear") return { version: empty(remote, message.version!) };
    if (message.action !== "paste") throw new Error("UNEXPECTED_REQUEST");
    remote.version++;
    remote.json = message.data;
    remote.error = "";
    return { version: String(remote.version) };
  };
  const baseline = { local: "", remote: "" };
  const engine = () =>
    new ClipboardSync(
      {
        lease: lease.id,
        inline: true,
        current: () => true,
        digest: (json) => json,
        localVersion: async () => String(local.version),
        readLocal: async (manual) => {
          if (local.error && !(manual && local.error === "CLIPBOARD_CONCEALED"))
            throw new Error(local.error);
          return local.json;
        },
        writeLocal: async (json) => {
          local.version++;
          local.json = json;
          local.error = "";
          return String(local.version);
        },
        request: request as ClipboardSyncDeps["request"],
        clearLocal,
        localEmptyIsCleared: true,
        remoteClear: true,
        remoteEmptyIsCleared: true,
        ...overrides,
      },
      baseline,
    );
  const conceal = (text: string) => {
    copy(local, text);
    local.error = "CLIPBOARD_CONCEALED";
  };
  return {
    local, remote, lease, actions, clearLocal, copy, fail, conceal,
    tick: (intent?: "copy" | "paste") => engine().tick(intent),
  };
}

describe("concealed clipboard content", () => {
  it("is not synced on its own but is sent when the user pastes", async () => {
    const h = fixture();
    await h.tick();
    h.conceal("password");
    await h.tick();
    await h.tick();
    expect(h.remote.json).toBe('{"text":"remote"}');
    expect(h.actions).toEqual([]);
    await h.tick("paste");
    expect(h.remote.json).toBe('{"text":"password"}');
    await h.tick("paste");
    expect(h.actions).toEqual(["paste"]);
  });

  it("is sent by a paste that arrives before the next poll", async () => {
    const h = fixture();
    await h.tick();
    h.conceal("password");
    await h.tick("paste");
    expect(h.remote.json).toBe('{"text":"password"}');
  });

  it("does not replace something copied on the computer afterwards", async () => {
    const h = fixture();
    await h.tick();
    h.conceal("password");
    await h.tick();
    h.copy(h.remote, "newer");
    h.remote.error = "CLIPBOARD_UNSUPPORTED";
    await h.tick();
    await h.tick("paste");
    expect(h.actions).not.toContain("paste");
    expect(h.remote.json).toBe('{"text":"newer"}');
  });

  it("does not stop the next ordinary copy", async () => {
    const h = fixture();
    await h.tick();
    h.conceal("password");
    await h.tick();
    h.copy(h.local, "ordinary");
    await h.tick();
    expect(h.remote.json).toBe('{"text":"ordinary"}');
  });
});

describe("clearing a synced copy", () => {
  it("accepts the same plain text as a new Mac copy after clearing a rich transfer", async () => {
    const h = fixture({ remotePlatform: "darwin" });
    await h.tick();
    h.copy(h.local, "sample");
    h.local.json = JSON.stringify({ text: "sample", html: "<b>sample</b>" });
    await h.tick();
    h.fail(h.local, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.actions).toEqual(["paste", "clear"]);
    h.copy(h.remote, "sample");
    await h.tick();
    expect(h.local.error).toBe("");
    expect(h.local.json).toBe(h.remote.json);
  });

  it("clears the computer after this device is cleared", async () => {
    const h = fixture();
    await h.tick();
    h.copy(h.local, "synced");
    await h.tick();
    h.fail(h.local, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.remote.error).toBe("CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.actions).toEqual(["paste", "clear"]);
    expect(h.clearLocal).not.toHaveBeenCalled();
  });

  it("clears this device after the computer is cleared", async () => {
    const h = fixture();
    await h.tick();
    h.copy(h.remote, "synced");
    await h.tick();
    expect(h.local.json).toBe('{"text":"synced"}');
    h.fail(h.remote, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.local.error).toBe("CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.clearLocal).toHaveBeenCalledOnce();
    expect(h.actions).not.toContain("clear");
  });

  it("also clears a password that the user pasted", async () => {
    const h = fixture();
    await h.tick();
    h.conceal("password");
    await h.tick("paste");
    h.fail(h.local, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.remote.error).toBe("CLIPBOARD_EMPTY");
  });

  it.each([
    "CLIPBOARD_CONCEALED",
    "CLIPBOARD_UNSUPPORTED",
    "CLIPBOARD_TOO_LONG",
    "PASTE_DENIED",
    "DESKTOP_CLIPBOARD_UNAVAILABLE",
  ])("keeps the copy when the source cannot be read: %s", async (error) => {
    for (const source of ["local", "remote"] as const) {
      const h = fixture();
      const other = source === "local" ? "remote" : "local";
      await h.tick();
      h.copy(h[source], "synced");
      await h.tick();
      h.fail(h[source], error);
      await h.tick().catch(() => {});
      await h.tick().catch(() => {});
      expect(h[other].json).toBe('{"text":"synced"}');
      expect(h[other].error).toBe("");
      expect(h.actions).not.toContain("clear");
      expect(h.clearLocal).not.toHaveBeenCalled();
    }
  });

  it.each(["local", "remote"] as const)(
    "keeps newer content on the other side of a cleared %s clipboard",
    async (source) => {
      const h = fixture();
      const other = source === "local" ? "remote" : "local";
      await h.tick();
      h.copy(h[source], "synced");
      await h.tick();
      h.copy(h[other], "newer");
      h.fail(h[source], "CLIPBOARD_EMPTY");
      await h.tick();
      expect(h[other].json).toBe('{"text":"newer"}');
      expect(h[other].error).toBe("");
      expect(h.actions).not.toContain("clear");
      expect(h.clearLocal).not.toHaveBeenCalled();
    },
  );

  it("keeps the original when only its synced copy is cleared", async () => {
    const h = fixture();
    await h.tick();
    h.copy(h.local, "original");
    await h.tick();
    h.fail(h.remote, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.local.json).toBe('{"text":"original"}');
    expect(h.clearLocal).not.toHaveBeenCalled();
  });

  it("keeps an older copy when what was cleared was never synced", async () => {
    const h = fixture();
    await h.tick();
    h.copy(h.local, "older");
    await h.tick();
    h.conceal("password");
    await h.tick();
    h.fail(h.local, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.remote.json).toBe('{"text":"older"}');
    expect(h.actions).not.toContain("clear");
  });

  it("keeps the copy once the connection has been replaced", async () => {
    const h = fixture();
    await h.tick();
    h.copy(h.local, "synced");
    await h.tick();
    h.lease.id = "next";
    h.fail(h.local, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.actions).not.toContain("clear");
  });

  it("keeps something copied while the clear request is on its way", async () => {
    const h = fixture();
    await h.tick();
    h.copy(h.remote, "synced");
    await h.tick();
    h.clearLocal.mockImplementationOnce(async () => {
      h.copy(h.local, "newer");
      throw new Error("CLIPBOARD_CHANGED");
    });
    h.fail(h.remote, "CLIPBOARD_EMPTY");
    await expect(h.tick()).rejects.toThrow("CLIPBOARD_CHANGED");
    await h.tick();
    expect(h.local.json).toBe('{"text":"newer"}');
    expect(h.remote.json).toBe('{"text":"newer"}');
  });

  it.each<[string, Overrides]>([
    ["the computer cannot clear", { remoteClear: false }],
    ["an empty result here is unreliable", { localEmptyIsCleared: false }],
  ])("sends nothing new when %s", async (_name, overrides) => {
    const h = fixture(overrides);
    await h.tick();
    h.copy(h.local, "synced");
    await h.tick();
    h.fail(h.local, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.actions).toEqual(["paste"]);
    expect(h.remote.json).toBe('{"text":"synced"}');
  });

  it("keeps its copy on a device that cannot clear, and still syncs later copies", async () => {
    const h = fixture({ clearLocal: undefined });
    await h.tick();
    h.copy(h.remote, "synced");
    await h.tick();
    h.fail(h.remote, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.local.json).toBe('{"text":"synced"}');
    h.copy(h.remote, "later");
    await h.tick();
    expect(h.local.json).toBe('{"text":"later"}');
  });

  it("does not trust an empty result from an older computer", async () => {
    const h = fixture({ remoteEmptyIsCleared: false });
    await h.tick();
    h.copy(h.remote, "synced");
    await h.tick();
    h.fail(h.remote, "CLIPBOARD_EMPTY");
    await h.tick();
    expect(h.local.json).toBe('{"text":"synced"}');
    expect(h.clearLocal).not.toHaveBeenCalled();
  });
});
