import {
  CLIPBOARD_CHUNK_CHARS,
  CLIPBOARD_MAX_CHARS,
  clipboardPlainText,
  parseClipboardContent,
  type RemoteClipboardContent,
} from "./remoteClipboard.js";
import type { RemoteDesktopRequest } from "./remoteDesktop.js";
import { clipboardSyncErrorCode } from "./clipboardSyncFailure.js";

function skippableContent(error: unknown): boolean {
  return [
    "CLIPBOARD_EMPTY",
    "CLIPBOARD_UNSUPPORTED",
    "CLIPBOARD_TOO_LONG",
    "CLIPBOARD_CONCEALED",
  ].includes(clipboardSyncErrorCode(error));
}

function isPermissionDenied(error: unknown): boolean {
  const code = clipboardSyncErrorCode(error);
  return (
    code !== "CLIPBOARD_NOT_ALLOWED" &&
    /PERMISSION|DENIED|NOT_ALLOWED/.test(code)
  );
}

function clipboardReceipt(result: { version?: unknown }): string {
  if (
    typeof result.version !== "string" ||
    !/^\d{1,128}$/.test(result.version)
  )
    throw new Error("CLIPBOARD_UNSUPPORTED");
  return result.version;
}

function isNormalizedEcho(
  actualJson: string,
  written: RemoteClipboardContent | undefined,
): boolean {
  if (!written) return false;
  let actual: RemoteClipboardContent;
  try {
    actual = parseClipboardContent(actualJson);
  } catch {
    return false;
  }
  const keys = Object.keys(actual) as (keyof RemoteClipboardContent)[];
  if (!keys.length) return false;
  for (const key of keys) {
    if (actual[key] === written[key]) continue;
    if (key === "text" && actual.text === clipboardPlainText(written))
      continue;
    if (
      key === "text" &&
      !written.text &&
      Boolean(written.html) &&
      actual.html === written.html
    )
      continue;
    return false;
  }
  return true;
}

function echoSnapshot(json: string): RemoteClipboardContent | undefined {
  if (json.length > CLIPBOARD_CHUNK_CHARS) return undefined;
  try {
    const parsed = parseClipboardContent(json);
    if (parsed.png) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export type ClipboardSyncIntent = "copy" | "paste";

export interface LocalClipboardReadCache {
  version?: string;
  digest?: string;
}
export interface ClipboardSyncDeps {
  digest(json: string): string;
  remotePlatform?: string;
  lease: string;
  request<T>(message: RemoteDesktopRequest): Promise<T>;
  localVersion(): Promise<string>;
  readLocal(includeConcealed: boolean): Promise<string>;
  writeLocal(json: string, version: string): Promise<string>;
  clearLocal?(version: string): Promise<string>;
  localEmptyIsCleared?: boolean;
  remoteClear?: boolean;
  remoteEmptyIsCleared?: boolean;
  current(): boolean;
  inline?: boolean;
  localReadCache?: LocalClipboardReadCache;
  trace?(stage: string, code?: string): void;
}
export interface ClipboardSyncBaseline {
  local: string;
  remote: string;
  localDigest?: string;
  remoteDigest?: string;
  remoteEchoDigest?: string;
  localWritten?: RemoteClipboardContent;
  remoteWritten?: RemoteClipboardContent;
  localDenied?: boolean;
  localConcealed?: boolean;
  syncedCopy?: { side: "local" | "remote"; lease: string };
  initial?: boolean | "partial" | "manual-paste";
}

export function clipboardWriteDigests(
  json: string,
  digest: ClipboardSyncDeps["digest"],
  remotePlatform?: string,
  localDigest = digest(json),
) {
  const content = remotePlatform === "darwin" ? parseClipboardContent(json) : undefined;
  const text = content && clipboardPlainText(content);
  return {
    localDigest,
    remoteDigest: localDigest,
    remoteEchoDigest: text && (!content.text || Object.keys(content).length > 1)
      ? digest(JSON.stringify({ text }))
      : undefined,
  };
}

export class ClipboardSync {
  private pending = false;
  constructor(
    private readonly deps: ClipboardSyncDeps,
    private readonly baseline: ClipboardSyncBaseline = {
      local: "",
      remote: "",
    },
  ) {}
  private check() {
    if (!this.deps.current()) throw new Error("DESKTOP_LEASE_EXPIRED");
  }
  private conflict(local: string, remote: string): never {
    Object.assign(this.baseline, {
      local,
      remote,
      localDigest: undefined,
      remoteDigest: undefined,
      remoteEchoDigest: undefined,
      localWritten: undefined,
      remoteWritten: undefined,
      localDenied: false,
      localConcealed: false,
      syncedCopy: undefined,
      initial: false,
    });
    throw new Error("CLIPBOARD_CONFLICT");
  }
  private async remoteVersion() {
    const result = await this.deps.request<{ version: string }>({
      op: "clipboardVersion",
      lease: this.deps.lease,
    });
    this.check();
    return clipboardReceipt(result);
  }
  private async readLocal(
    version: string,
    { trace = true, includeConcealed = false } = {},
  ) {
    if (trace) this.deps.trace?.("phone-read-start");
    const json = await this.deps.readLocal(includeConcealed);
    this.check();
    const digest = this.deps.digest(json);
    if ((await this.deps.localVersion()) !== version)
      throw new Error("CLIPBOARD_CHANGED");
    this.check();
    this.rememberLocal(version, digest);
    if (trace) this.deps.trace?.("phone-read-complete");
    return { json, digest };
  }
  private rememberLocal(version: string, digest: string | undefined) {
    if (this.deps.localReadCache)
      Object.assign(this.deps.localReadCache, { version, digest });
  }
  private async cancel(id: string) {
    await this.deps
      .request({
        op: "clipboardContent",
        lease: this.deps.lease,
        sync: true,
        action: "cancel",
        id,
      })
      .catch(() => {});
  }
  private async readRemote(version: string) {
    const { lease, request } = this.deps;
    let id: string | undefined;
    try {
      this.deps.trace?.("computer-read-start");
      const result = await request<{
        id?: string;
        length: number;
        data?: string;
      }>({
        op: "clipboardContent",
        lease,
        sync: true,
        version,
        action: "copy",
        ...(this.deps.inline ? { inline: true } : {}),
      });
      this.check();
      if (
        !Number.isSafeInteger(result.length) ||
        result.length <= 0 ||
        result.length > CLIPBOARD_MAX_CHARS
      )
        throw new Error("CLIPBOARD_TOO_LONG");
      let json = "";
      if (this.deps.inline && typeof result.data === "string") {
        if (
          result.data.length > CLIPBOARD_CHUNK_CHARS ||
          result.data.length !== result.length
        )
          throw new Error("CLIPBOARD_UNSUPPORTED");
        json = result.data;
      } else {
        if (typeof result.id !== "string" || !result.id)
          throw new Error("CLIPBOARD_UNSUPPORTED");
        id = result.id;
        while (json.length < result.length) {
          this.check();
          const part = await request<{ data: string }>({
            op: "clipboardContent",
            lease,
            sync: true,
            action: "read",
            id,
            offset: json.length,
          });
          this.check();
          if (
            typeof part.data !== "string" ||
            !part.data.length ||
            part.data.length > CLIPBOARD_CHUNK_CHARS ||
            json.length + part.data.length > result.length
          )
            throw new Error("CLIPBOARD_UNSUPPORTED");
          json += part.data;
        }
      }
      const digest = this.deps.digest(json);
      if ((await this.remoteVersion()) !== version)
        throw new Error("CLIPBOARD_CHANGED");
      return { json, digest };
    } finally {
      if (id) void this.cancel(id);
    }
  }
  private async writeRemote(json: string, local: string, remote: string) {
    const { lease, request } = this.deps;
    let id: string | undefined;
    try {
      this.check();
      let committed: { version: string };
      if (this.deps.inline && json.length <= CLIPBOARD_CHUNK_CHARS) {
        if ((await this.deps.localVersion()) !== local)
          throw new Error("CLIPBOARD_CHANGED");
        this.check();
        committed = await request({
          op: "clipboardContent",
          lease,
          sync: true,
          version: remote,
          action: "paste",
          data: json,
        });
      } else {
        const result = await request<{ id: string }>({
          op: "clipboardContent",
          lease,
          sync: true,
          version: remote,
          action: "begin",
          length: json.length,
        });
        id = result.id;
        for (
          let offset = 0;
          offset < json.length;
          offset += CLIPBOARD_CHUNK_CHARS
        ) {
          this.check();
          await request({
            op: "clipboardContent",
            lease,
            sync: true,
            action: "write",
            id,
            offset,
            data: json.slice(offset, offset + CLIPBOARD_CHUNK_CHARS),
          });
        }
        if ((await this.deps.localVersion()) !== local)
          throw new Error("CLIPBOARD_CHANGED");
        this.check();
        committed = await request({
          op: "clipboardContent",
          lease,
          sync: true,
          action: "commit",
          id,
        });
      }
      this.check();
      return clipboardReceipt(committed);
    } finally {
      if (id) void this.cancel(id);
    }
  }
  private stillConcealed(local: string, remote: string, error?: string) {
    if (remote !== this.baseline.remote) return false;
    return (
      error === "CLIPBOARD_CONCEALED" ||
      (local === this.baseline.local && this.baseline.localConcealed === true)
    );
  }
  private async clearSyncedCopy(
    local: string,
    remote: string,
    errors: { local?: string; remote?: string },
  ): Promise<boolean> {
    const { deps, baseline } = this;
    const copy = baseline.syncedCopy;
    if (copy?.lease !== deps.lease) return false;
    const versions = { local, remote };
    if (
      copy.side === "remote" &&
      errors.local === "CLIPBOARD_EMPTY" &&
      remote === baseline.remote &&
      deps.localEmptyIsCleared &&
      deps.remoteClear
    )
      versions.remote = clipboardReceipt(
        await deps.request<{ version: string }>({
          op: "clipboardContent",
          lease: deps.lease,
          sync: true,
          version: remote,
          action: "clear",
        }),
      );
    else if (
      copy.side === "local" &&
      errors.remote === "CLIPBOARD_EMPTY" &&
      local === baseline.local &&
      deps.remoteEmptyIsCleared &&
      deps.clearLocal
    )
      versions.local = await deps.clearLocal(local);
    else return false;
    this.check();
    Object.assign(baseline, {
      ...versions,
      localDigest: undefined,
      remoteDigest: undefined,
      remoteEchoDigest: undefined,
      localWritten: undefined,
      remoteWritten: undefined,
      localDenied: false,
      localConcealed: false,
      syncedCopy: undefined,
      initial: false,
    });
    deps.trace?.("content-cleared");
    return true;
  }
  async tick(intent?: ClipboardSyncIntent): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    let local: string | undefined;
    let remote: string | undefined;
    let readLocalDigest: string | undefined;
    let readRemoteDigest: string | undefined;
    const readErrors: { local?: string; remote?: string } = {};
    let cleared = false;
    let localDenied = false;
    try {
      this.check();
      local = await this.deps.localVersion();
      this.check();
      remote = await this.remoteVersion();
      const initialized = !!this.baseline.remote;
      if (!initialized && (!intent || this.baseline.local)) {
        const cache = this.deps.localReadCache;
        const pasted = this.baseline.local === local ? this.baseline.localDigest : undefined;
        Object.assign(this.baseline, {
          localDigest: pasted ?? (cache?.version === local ? cache.digest : undefined),
          remoteDigest: undefined,
          remoteEchoDigest: pasted ? this.baseline.remoteEchoDigest : undefined,
          localConcealed: false,
          syncedCopy: undefined,
          initial: pasted ? "partial" : true,
        });
        if (!intent) {
          Object.assign(this.baseline, { local, remote });
          return;
        }
      }
      let remoteChanged = initialized
        ? remote !== this.baseline.remote
        : intent === "copy";
      const manualPaste = this.baseline.initial === "manual-paste";
      const initialPaste =
        intent === "paste" &&
        (!initialized ||
          (!!this.baseline.initial && !manualPaste && !remoteChanged));
      const retryDeniedPaste =
        intent === "paste" && this.baseline.localDenied === true;
      const concealedPaste =
        intent === "paste" &&
        this.baseline.localConcealed === true &&
        !remoteChanged;
      let localChanged =
        initialPaste ||
        retryDeniedPaste ||
        concealedPaste ||
        (initialized && local !== this.baseline.local);
      if (!localChanged && !remoteChanged) return;
      const skipped =
        (side: "local" | "remote") =>
        (error: unknown): undefined => {
          if (side === "local" && isPermissionDenied(error)) {
            localDenied = true;
            this.deps.trace?.("permission-denied", clipboardSyncErrorCode(error));
            return undefined;
          }
          if (!skippableContent(error)) throw error;
          readErrors[side] = clipboardSyncErrorCode(error);
          return undefined;
        };
      let localContent: { json: string; digest: string } | undefined;
      let remoteContent: { json: string; digest: string } | undefined;
      const partial = this.baseline.initial === "partial";
      const isLocalUnchanged = (
        content: { json: string; digest: string } | undefined,
      ) =>
        Boolean(
          !initialPaste &&
            content &&
            ((!partial && content.digest === this.baseline.localDigest) ||
              isNormalizedEcho(content.json, this.baseline.localWritten)),
        );
      const isRemoteUnchanged = (
        content: { json: string; digest: string } | undefined,
      ) =>
        Boolean(
          content &&
            ((!partial && content.digest === this.baseline.remoteDigest) ||
              content.digest === this.baseline.remoteEchoDigest ||
              isNormalizedEcho(content.json, this.baseline.remoteWritten)),
        );
      if (intent === "copy" && remoteChanged) {
        remoteContent = await this.readRemote(remote)
          .catch(skipped("remote"))
          .then((content) => {
            if (!content) return undefined;
            readRemoteDigest = content.digest;
            return content;
          });
        if (remoteContent && !isRemoteUnchanged(remoteContent))
          localChanged = false;
      }
      if (localChanged) {
        localContent = await this.readLocal(local, {
          includeConcealed: intent === "paste",
        })
          .catch(skipped("local"))
          .then((content) => {
            if (!content) return undefined;
            readLocalDigest = content.digest;
            return content;
          });
      }
      if (localDenied) localChanged = false;
      if (
        intent === "paste" &&
        localContent &&
        !isLocalUnchanged(localContent) &&
        remoteChanged
      )
        remoteChanged = false;
      if (remoteChanged && !remoteContent && !readErrors.remote) {
        remoteContent = await this.readRemote(remote)
          .catch(skipped("remote"))
          .then((content) => {
            if (!content) return undefined;
            readRemoteDigest = content.digest;
            return content;
          });
      }
      this.check();
      if ((await this.deps.localVersion()) !== local)
        throw new Error("CLIPBOARD_CHANGED");
      if (
        remoteChanged &&
        !remoteContent &&
        (await this.remoteVersion()) !== remote
      )
        throw new Error("CLIPBOARD_CHANGED");
      this.check();
      if ((initialPaste || retryDeniedPaste) && !localContent && !remoteChanged) {
        Object.assign(this.baseline, {
          local,
          remote,
          localDigest: undefined,
          remoteDigest: this.baseline.remoteDigest,
          localWritten: undefined,
          localDenied: localDenied ? true : false,
          localConcealed: false,
          syncedCopy: undefined,
          initial: localDenied ? this.baseline.initial : false,
        });
        if (readErrors.local === "CLIPBOARD_TOO_LONG")
          this.deps.trace?.("content-skipped", "CLIPBOARD_TOO_LONG");
        else if (readErrors.local === "CLIPBOARD_EMPTY")
          this.deps.trace?.("content-empty", "CLIPBOARD_EMPTY");
        else if (!localDenied && readErrors.local)
          this.deps.trace?.("content-skipped", readErrors.local);
        return;
      }
      if (await this.clearSyncedCopy(local, remote, readErrors)) return;
      cleared = Object.values(readErrors).includes("CLIPBOARD_EMPTY");
      const skippedCode =
        intent === "copy" && remoteContent
          ? undefined
          : intent === "paste" && localContent
            ? undefined
            : [readErrors.local, readErrors.remote].find(
                (code) => code && code !== "CLIPBOARD_EMPTY",
              );
      if (skippedCode) throw new Error(skippedCode);
      const localDigest = localChanged
        ? localContent?.digest
        : localDenied
          ? undefined
          : this.baseline.localDigest;
      const remoteDigest = remoteChanged
        ? remoteContent?.digest
        : this.baseline.remoteDigest;
      if (!localContent || (!cleared && isLocalUnchanged(localContent)))
        localChanged = false;
      if (!remoteContent || ((!cleared || manualPaste) && isRemoteUnchanged(remoteContent)))
        remoteChanged = false;
      const keepWrite = !cleared && !localChanged && !remoteChanged;
      if (localDigest && localDigest === remoteDigest) {
        localChanged = false;
        remoteChanged = false;
      }
      if (localChanged && remoteChanged) {
        if (intent === "paste") remoteChanged = false;
        else if (intent === "copy") localChanged = false;
        else this.conflict(local, remote);
      }
      if (localChanged && localContent) {
        const digests = clipboardWriteDigests(
          localContent.json,
          this.deps.digest,
          this.deps.remotePlatform,
          localContent.digest,
        );
        const version = await this.writeRemote(
          localContent.json,
          local,
          remote,
        );
        Object.assign(this.baseline, {
          local,
          remote: version,
          ...digests,
          localWritten: undefined,
          remoteWritten: echoSnapshot(localContent.json),
          localDenied: false,
          localConcealed: false,
          syncedCopy: { side: "remote", lease: this.deps.lease },
          initial: false,
        });
        this.deps.trace?.("phone-to-computer-complete");
      } else if (remoteChanged && remoteContent) {
        const written = await this.deps.writeLocal(remoteContent.json, local);
        this.check();
        const localSnapshot = echoSnapshot(remoteContent.json);
        let writtenDigest = remoteContent.digest;
        if (!localSnapshot) {
          try {
            writtenDigest = (
              await this.readLocal(written, { trace: false })
            ).digest;
          } catch (error) {
            if (
              !skippableContent(error) &&
              !isPermissionDenied(error) &&
              clipboardSyncErrorCode(error) !== "CLIPBOARD_CHANGED"
            )
              throw error;
          }
        }
        this.rememberLocal(written, writtenDigest);
        Object.assign(this.baseline, {
          local: written,
          remote,
          localDigest: writtenDigest,
          remoteDigest: remoteContent.digest,
          remoteEchoDigest: undefined,
          localWritten: localSnapshot,
          remoteWritten: undefined,
          localDenied: false,
          localConcealed: false,
          syncedCopy: { side: "local", lease: this.deps.lease },
          initial: false,
        });
        this.deps.trace?.("computer-to-phone-complete");
      } else {
        Object.assign(this.baseline, {
          local,
          remote,
          localDigest: cleared || localDenied ? undefined : localDigest,
          remoteDigest: cleared ? undefined : remoteDigest,
          remoteEchoDigest: !keepWrite
            ? undefined
            : remoteDigest && remoteDigest === this.baseline.remoteEchoDigest
              ? this.baseline.remoteDigest
              : this.baseline.remoteEchoDigest,
          localWritten: keepWrite && !localDenied ? this.baseline.localWritten : undefined,
          remoteWritten: keepWrite ? this.baseline.remoteWritten : undefined,
          localDenied: localDenied
            ? true
            : localContent || cleared
              ? false
              : this.baseline.localDenied,
          localConcealed: this.stillConcealed(local, remote, readErrors.local),
          syncedCopy: undefined,
          initial: false,
        });
        if (!localDenied)
          this.deps.trace?.(cleared && manualPaste ? "content-cleared" : "unchanged-content");
      }
    } catch (error) {
      if (
        local !== undefined &&
        remote !== undefined &&
        skippableContent(error)
      ) {
        this.check();
        const bothChanged =
          Boolean(this.baseline.local) &&
          local !== this.baseline.local &&
          remote !== this.baseline.remote &&
          !cleared &&
          !intent;
        Object.assign(this.baseline, {
          local,
          remote,
          localDigest: cleared
            ? undefined
            : local === this.baseline.local
              ? this.baseline.localDigest
              : readLocalDigest,
          remoteDigest: cleared
            ? undefined
            : remote === this.baseline.remote
              ? this.baseline.remoteDigest
              : readRemoteDigest,
          localWritten:
            cleared || local !== this.baseline.local
              ? undefined
              : this.baseline.localWritten,
          remoteWritten:
            cleared || remote !== this.baseline.remote
              ? undefined
              : this.baseline.remoteWritten,
          remoteEchoDigest:
            cleared || remote !== this.baseline.remote
              ? undefined
              : this.baseline.remoteEchoDigest,
          localDenied:
            cleared || local !== this.baseline.local
              ? false
              : this.baseline.localDenied,
          localConcealed: this.stillConcealed(local, remote, readErrors.local),
          syncedCopy: undefined,
          initial: false,
        });
        const code = clipboardSyncErrorCode(error);
        this.deps.trace?.(
          code === "CLIPBOARD_EMPTY" ? "content-empty" : "content-skipped",
          code,
        );
        if (bothChanged && code !== "CLIPBOARD_EMPTY")
          this.conflict(local, remote);
        return;
      }
      throw error;
    } finally {
      this.pending = false;
    }
  }
}
