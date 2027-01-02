import { beforeEach, describe, expect, it, vi } from "vitest";

const fsState = vi.hoisted(() => {
  const dirs = new Map<string, { exists: boolean; modificationTime: number }>();
  const files = new Map<string, { content: string; size: number }>();
  const deleteCalls: string[] = [];

  class MockDirectory {
    uri: string;
    name: string;
    modificationTime?: number;
    creationTime?: number;

    constructor(parent: { uri: string } | string, name?: string) {
      const base = typeof parent === "string" ? parent : parent.uri;
      const trimmed = base.replace(/\/+$/, "");
      this.uri = name ? `${trimmed}/${name}` : trimmed;
      const segments = trimmed.split("/");
      this.name = name ?? segments[segments.length - 1] ?? "";
      const record = dirs.get(this.uri);
      this.modificationTime = record?.modificationTime;
      this.creationTime = record?.modificationTime;
    }

    get exists(): boolean {
      return dirs.get(this.uri)?.exists === true;
    }

    info() {
      const record = dirs.get(this.uri);
      return {
        exists: record?.exists === true,
        uri: this.uri,
        modificationTime: record?.modificationTime,
        creationTime: record?.modificationTime,
      };
    }

    create(): void {
      if (!dirs.has(this.uri)) {
        dirs.set(this.uri, { exists: true, modificationTime: Date.now() });
      }
    }

    list(): Array<MockDirectory | MockFile> {
      const prefix = `${this.uri}/`;
      const children: Array<MockDirectory | MockFile> = [];
      for (const [uri, meta] of dirs.entries()) {
        if (!meta.exists || !uri.startsWith(prefix)) continue;
        const rest = uri.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        children.push(new MockDirectory(this.uri, rest));
      }
      for (const uri of files.keys()) {
        if (!uri.startsWith(prefix)) continue;
        const rest = uri.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        children.push(new MockFile(this.uri, rest));
      }
      return children;
    }
  }

  class MockFile {
    uri: string;
    name: string;

    constructor(parent: { uri: string } | string, name?: string) {
      const base = typeof parent === "string" ? parent : parent.uri;
      const trimmed = base.replace(/\/+$/, "");
      this.uri = name ? `${trimmed}/${name}` : trimmed;
      const segments = trimmed.split("/");
      this.name = name ?? segments[segments.length - 1] ?? "";
    }

    get exists(): boolean {
      return files.has(this.uri);
    }

    get size(): number {
      return files.get(this.uri)?.size ?? 0;
    }
  }

  return { dirs, files, deleteCalls, MockDirectory, MockFile };
});

vi.mock("expo-file-system", () => ({
  Directory: fsState.MockDirectory,
  File: fsState.MockFile,
  Paths: { cache: "file:///cache" },
}));

vi.mock("expo-file-system/legacy", () => ({
  EncodingType: { UTF8: "utf8" },
  writeAsStringAsync: vi.fn(async (uri: string, content: string) => {
    fsState.files.set(uri, { content, size: new TextEncoder().encode(content).byteLength });
  }),
  deleteAsync: vi.fn(async (uri: string) => {
    fsState.deleteCalls.push(uri);
    fsState.dirs.delete(uri);
    fsState.files.delete(uri);
    for (const key of Array.from(fsState.dirs.keys())) {
      if (key.startsWith(`${uri}/`)) fsState.dirs.delete(key);
    }
    for (const key of Array.from(fsState.files.keys())) {
      if (key.startsWith(`${uri}/`)) fsState.files.delete(key);
    }
  }),
}));

import {
  cleanupConversationShareMarkdownTemps,
  runConversationMarkdownShare,
  writeConversationShareMarkdownTemp,
} from "@/session/conversationShareMarkdownFile";
import { shareSelectionStore } from "@/session/shareSelectionStore";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("conversationShareMarkdownFile", () => {
  beforeEach(() => {
    fsState.dirs.clear();
    fsState.files.clear();
    fsState.deleteCalls.length = 0;
    shareSelectionStore.exit();
  });

  it("writes temp .md inside conversation-share-markdown and cleans only stale markdown dirs without touching PNG temps", async () => {
    fsState.dirs.set("file:///cache/conversation-share", {
      exists: true,
      modificationTime: 100,
    });
    fsState.files.set("file:///cache/conversation-share/conversation-keep.png", {
      content: "png-bytes",
      size: 9,
    });

    const root = "file:///cache/conversation-share-markdown";
    fsState.dirs.set(root, { exists: true, modificationTime: 100 });
    for (let i = 1; i <= 5; i += 1) {
      fsState.dirs.set(`${root}/md-old-${i}`, {
        exists: true,
        modificationTime: i * 1000,
      });
    }

    await cleanupConversationShareMarkdownTemps();

    expect(fsState.deleteCalls).toEqual([
      `${root}/md-old-2`,
      `${root}/md-old-1`,
    ]);
    expect(fsState.dirs.has(`${root}/md-old-5`)).toBe(true);
    expect(fsState.dirs.has(`${root}/md-old-4`)).toBe(true);
    expect(fsState.dirs.has(`${root}/md-old-3`)).toBe(true);
    expect(fsState.dirs.has(`${root}/md-old-2`)).toBe(false);
    expect(fsState.dirs.has(`${root}/md-old-1`)).toBe(false);
    expect(
      fsState.files.has("file:///cache/conversation-share/conversation-keep.png"),
    ).toBe(true);

    const written = await writeConversationShareMarkdownTemp("# Title\n", "Title.md");
    expect(written).not.toBeNull();
    expect(written!.uri.endsWith("/Title.md")).toBe(true);
    expect(written!.cleanupUri.startsWith(`${root}/md-`)).toBe(true);
    expect(fsState.files.get(written!.uri)?.content).toBe("# Title\n");
  });

  it("exits selection before opening share sheet and completes cleanly on success", async () => {
    shareSelectionStore.enter("session-1", "m-1");
    const busyEvents: boolean[] = [];
    const shareFile = vi.fn(async () => {
      expect(shareSelectionStore.isActive("session-1")).toBe(false);
    });
    const deleteTemp = vi.fn(async () => {});
    const onError = vi.fn();

    const ok = await runConversationMarkdownShare({
      content: "# Hello\n",
      filename: "Hello.md",
      isOperationActive: () => true,
      isContextCurrent: () => true,
      exitForShare: () => shareSelectionStore.exitForShare(),
      onBusyChange: (busy) => busyEvents.push(busy),
      onError,
      cleanupTemps: async () => {},
      writeTemp: async () => ({
        uri: "file:///cache/conversation-share-markdown/md-1/Hello.md",
        cleanupUri: "file:///cache/conversation-share-markdown/md-1",
      }),
      deleteTemp,
      shareFile,
    });

    expect(ok).toBe(true);
    expect(busyEvents).toEqual([true, false]);
    expect(shareFile).toHaveBeenCalledWith(
      "file:///cache/conversation-share-markdown/md-1/Hello.md",
      { mimeType: "text/markdown" },
    );
    expect(deleteTemp).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    "cancelled",
    "selection-changed",
    "session-switched",
    "account-switched",
  ] as const)(
    "aborts without opening share sheet and deletes temp file when %s mid-write",
    async (reason) => {
      shareSelectionStore.enter("session-1", "m-1");
      let activeSession = "session-1";
      let accountCurrent = true;
      let cancelled = false;
      const startSelection = shareSelectionStore.getSelectedIds();
      const writeStarted = deferred<void>();
      const writeGate = deferred<{ uri: string; cleanupUri: string } | null>();
      const shareFile = vi.fn(async () => {});
      const deleteTemp = vi.fn(async () => {});
      const onError = vi.fn();

      const run = runConversationMarkdownShare({
        content: "# Doc\n",
        filename: "Doc.md",
        isOperationActive: () =>
          !cancelled
          && activeSession === "session-1"
          && accountCurrent
          && shareSelectionStore.isActive("session-1")
          && shareSelectionStore.getSelectedIds().join(",") === startSelection.join(","),
        isContextCurrent: () =>
          !cancelled && activeSession === "session-1" && accountCurrent,
        exitForShare: () => shareSelectionStore.exitForShare(),
        onBusyChange: () => {},
        onError,
        cleanupTemps: async () => {},
        writeTemp: () => {
          writeStarted.resolve();
          return writeGate.promise;
        },
        deleteTemp,
        shareFile,
      });

      await writeStarted.promise;
      if (reason === "cancelled") {
        cancelled = true;
        shareSelectionStore.exit();
      } else if (reason === "selection-changed") {
        shareSelectionStore.toggle("m-2");
      } else if (reason === "session-switched") {
        activeSession = "session-2";
      } else if (reason === "account-switched") {
        accountCurrent = false;
      }

      writeGate.resolve({
        uri: "file:///cache/conversation-share-markdown/md-2/Doc.md",
        cleanupUri: "file:///cache/conversation-share-markdown/md-2",
      });

      const ok = await run;
      expect(ok).toBe(false);
      expect(shareFile).not.toHaveBeenCalled();
      expect(deleteTemp).toHaveBeenCalledWith(
        "file:///cache/conversation-share-markdown/md-2",
      );
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it("restores selection, cleans up temp file, and alerts on share failure while active", async () => {
    shareSelectionStore.enter("session-1", "m-1");
    shareSelectionStore.toggle("m-2");
    const deleteTemp = vi.fn(async () => {});
    const onError = vi.fn();

    const ok = await runConversationMarkdownShare({
      content: "# Doc\n",
      filename: "Doc.md",
      isOperationActive: () => shareSelectionStore.isActive("session-1"),
      isContextCurrent: () => true,
      exitForShare: () => shareSelectionStore.exitForShare(),
      onBusyChange: () => {},
      onError,
      cleanupTemps: async () => {},
      writeTemp: async () => ({
        uri: "file:///cache/conversation-share-markdown/md-3/Doc.md",
        cleanupUri: "file:///cache/conversation-share-markdown/md-3",
      }),
      deleteTemp,
      shareFile: async () => {
        throw new Error("share sheet failed");
      },
    });

    expect(ok).toBe(false);
    expect(shareSelectionStore.isActive("session-1")).toBe(true);
    expect(shareSelectionStore.getSelectedIds()).toEqual(["m-1", "m-2"]);
    expect(deleteTemp).toHaveBeenCalledWith(
      "file:///cache/conversation-share-markdown/md-3",
    );
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not restore selection or alert if account switched while share sheet failed", async () => {
    shareSelectionStore.enter("session-1", "m-1");
    let accountCurrent = true;
    const onError = vi.fn();

    const ok = await runConversationMarkdownShare({
      content: "# Doc\n",
      filename: "Doc.md",
      isOperationActive: () => accountCurrent && shareSelectionStore.isActive("session-1"),
      isContextCurrent: () => accountCurrent,
      exitForShare: () => shareSelectionStore.exitForShare(),
      onBusyChange: () => {},
      onError,
      cleanupTemps: async () => {},
      writeTemp: async () => ({
        uri: "file:///cache/conversation-share-markdown/md-4/Doc.md",
        cleanupUri: "file:///cache/conversation-share-markdown/md-4",
      }),
      deleteTemp: async () => {},
      shareFile: async () => {
        accountCurrent = false;
        throw new Error("share failed after account switch");
      },
    });

    expect(ok).toBe(false);
    expect(shareSelectionStore.isActive("session-1")).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it("preserves controlled stage and error code without leaking raw paths or content on write failures", async () => {
    shareSelectionStore.enter("session-1", "m-1");
    const legacyFs = await import("expo-file-system/legacy");
    const writeSpy = vi.mocked(legacyFs.writeAsStringAsync);
    writeSpy.mockRejectedValueOnce(
      Object.assign(
        new Error("EACCES: permission denied, open '/private/Secret Title.md'"),
        { code: "EACCES" },
      ),
    );

    const errors: unknown[] = [];
    const ok = await runConversationMarkdownShare({
      content: "# Secret Content\n",
      filename: "Secret Title.md",
      isOperationActive: () => shareSelectionStore.isActive("session-1"),
      isContextCurrent: () => true,
      exitForShare: () => shareSelectionStore.exitForShare(),
      onBusyChange: () => {},
      onError: (err) => errors.push(err),
      cleanupTemps: async () => {},
      shareFile: vi.fn(async () => {}),
    });

    expect(ok).toBe(false);
    expect(errors).toHaveLength(1);
    const err = errors[0] as { stage?: string; code?: string; message?: string };
    expect(err.stage).toBe("write_file");
    expect(err.code).toBe("EACCES");
    expect(err.message).not.toContain("Secret Title");
    expect(err.message).not.toContain("Secret Content");
    expect(err.message).not.toContain("/private/");
    expect(fsState.deleteCalls.some((uri) => uri.includes("/md-"))).toBe(true);

    const deletesBeforeEmpty = fsState.deleteCalls.length;
    writeSpy.mockImplementationOnce(async () => {});
    const emptyErrors: unknown[] = [];
    const emptyOk = await runConversationMarkdownShare({
      content: "# Secret Content\n",
      filename: "Secret Title.md",
      isOperationActive: () => shareSelectionStore.isActive("session-1"),
      isContextCurrent: () => true,
      exitForShare: () => shareSelectionStore.exitForShare(),
      onBusyChange: () => {},
      onError: (err) => emptyErrors.push(err),
      cleanupTemps: async () => {},
      shareFile: vi.fn(async () => {}),
    });

    expect(emptyOk).toBe(false);
    expect(emptyErrors).toHaveLength(1);
    const emptyErr = emptyErrors[0] as { stage?: string; code?: string };
    expect(emptyErr.stage).toBe("empty_file");
    expect(emptyErr.code).toBe("EMPTY_FILE");
    expect(fsState.deleteCalls.length).toBe(deletesBeforeEmpty + 1);

    const createSpy = vi
      .spyOn(fsState.MockDirectory.prototype, "create")
      .mockImplementationOnce(() => {
        throw Object.assign(
          new Error("ENOSPC: no space left on device, mkdir '/private/cache'"),
          { code: "ENOSPC" },
        );
      });
    const dirErrors: unknown[] = [];
    const dirOk = await runConversationMarkdownShare({
      content: "# Secret Content\n",
      filename: "Secret Title.md",
      isOperationActive: () => shareSelectionStore.isActive("session-1"),
      isContextCurrent: () => true,
      exitForShare: () => shareSelectionStore.exitForShare(),
      onBusyChange: () => {},
      onError: (err) => dirErrors.push(err),
      cleanupTemps: async () => {},
      shareFile: vi.fn(async () => {}),
    });
    createSpy.mockRestore();

    expect(dirOk).toBe(false);
    expect(dirErrors).toHaveLength(1);
    const dirErr = dirErrors[0] as { stage?: string; code?: string; message?: string };
    expect(dirErr.stage).toBe("create_dir");
    expect(dirErr.code).toBe("ENOSPC");
    expect(dirErr.message).not.toContain("/private/cache");
  });
});
