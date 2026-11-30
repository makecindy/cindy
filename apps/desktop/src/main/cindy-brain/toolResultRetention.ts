import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { lifecyclePayloadForPlugin, canRewriteToolResult, TOOL_LIFECYCLE_FRAME_LIMIT, TOOL_LIFECYCLE_PAYLOAD_LIMIT, type ToolLifecycleControl, type ToolLifecycleEvent } from '@cindy/maker-core/tool-lifecycle';

/**
 * Host-side custody of oversized tool results (plugin rules「工具结果大载荷」).
 *
 * A plugin hook frame cannot carry a 10 MB tool result, but dropping it makes the
 * plugin blind. So the Pi bridge sends a preview plus a `retained` handle, the
 * bridge keeps the original text in `tool-retention/<token>.txt` beside its agent
 * home (utf16le, so one char is two bytes), and the plugin pages it back with
 * `cindy.host.call('lifecycle', 'original', { token, offset, limit })`.
 *
 * The store here holds only the handle: the file is the original, so nothing is
 * copied into Host memory and a 60 MB result costs one page at a time. Both limits
 * are hard: the oldest handles are evicted first, and closing the task deletes the
 * files that belong to it.
 */
export const TOOL_RESULT_RETENTION_MAX_ENTRIES = 256;
/** One read page; a plugin loops on `nextOffset` instead of asking for everything. */
export const TOOL_RESULT_READ_PAGE_CHARS = 20_000;
/** Preview length for native results; the same size the Pi bridge shows. */
const NATIVE_PREVIEW_CHARS = 4_000;
/** Leftover originals older than this are a crashed run, not a live turn. */
const STALE_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface RetainedToolResult {
  sessionId: string;
  toolUseId: string;
  /** Absolute path of the utf16le original the Pi bridge wrote. */
  file: string;
  chars: number;
  /** Account the bytes belong to; a read from another owner is refused. */
  owner?: string;
}

export interface RetainedToolResultPage {
  /** Empty string when the handle is unknown, evicted or already past the end. */
  text: string;
  /** Next char offset to read, or null when the original is exhausted. */
  nextOffset: number | null;
  /** Stored length, so a plugin can compare it with `retained.chars`. */
  chars: number;
  /** Task the original belongs to; the reader checks plugin selection against it. */
  sessionId?: string;
}

export interface ToolResultRetention {
  put(token: string, entry: RetainedToolResult): void;
  read(token: string, offset?: number, limit?: number, owner?: string): RetainedToolResultPage;
  dropSession(sessionId: string): void;
  /** Account switch: forget handles stamped with another owner. */
  dropOwner(owner: string): void;
  readonly stats: { chars: number; entries: number };
}

const EMPTY: RetainedToolResultPage = { text: '', nextOffset: null, chars: 0 };

/** `tool-retention/<16 hex>.txt` — the only file shape a handle may point at. */
const MANAGED_FILE = /^[0-9a-f]{16}\.txt$/;

/**
 * Accept only a managed original: the path must be the file itself (not a symlink), must sit in
 * a `tool-retention` directory or the host's own root, and its size must match the char count.
 * A child process hands us this path over RPC, so it is untrusted input.
 */
function managedOriginal(file: string, chars: number, ownRoot: string): { file: string; chars: number } | null {
  if (!isAbsolute(file) || !MANAGED_FILE.test(basename(file))) return null;
  let real: string;
  let rootReal: string;
  try {
    const info = lstatSync(file);
    // A symlink is a redirect to bytes this store never bounded; refuse rather than follow.
    if (!info.isFile()) return null;
    real = realpathSync(file);
    rootReal = realpathSync(ownRoot);
  } catch {
    return null;
  }
  // 归属只认“在托管根之内”：realpath 会规范化大小写与短名，字符串全等在 Windows 上不成立。
  if (!real.startsWith(rootReal + sep)) return null;
  let size: number;
  try {
    size = statSync(real).size;
  } catch {
    return null;
  }
  // The file is the truth: a child process may declare any length, so index by the real bytes.
  if (size % 2 !== 0 || size / 2 !== chars) return { file: real, chars: size / 2 };
  return { file: real, chars };
}

/** A page must not split a surrogate pair: back off one unit at either edge. */
function readPage(entry: RetainedToolResult, start: number, want: number, pageChars: number): RetainedToolResultPage {
  const total = entry.chars;
  if (start >= total) return { text: '', nextOffset: null, chars: total };
  let from = start;
  const span = Math.min(total - from, Math.min(pageChars, Math.max(1, want)));
  let fd: number | null = null;
  try {
    fd = openSync(entry.file, 'r');
    if (from > 0) {
      const pair = Buffer.alloc(2);
      readSync(fd, pair, 0, 2, from * 2);
      if (pair.readUInt16LE(0) >= 0xdc00 && pair.readUInt16LE(0) <= 0xdfff) from -= 1;
    }
    const available = Math.min(total - from, span + (start - from));
    // Read one unit past the page: the page may end on a high surrogate whose partner is next.
    const bytes = Buffer.alloc((available + 1) * 2);
    const read = readSync(fd, bytes, 0, (available + 1) * 2, from * 2);
    let text = bytes.toString('utf16le', 0, read);
    // `limit: 1` is legal, so a one-unit page may still be a pair start: take the pair whole
    // instead of returning half a character that the next page then repeats.
    const last = text.charCodeAt(available - 1);
    const keep = last >= 0xd800 && last <= 0xdbff && text.length > available ? available + 1 : available;
    text = text.slice(0, Math.min(keep, text.length));
    const end = from + text.length;
    return { text, nextOffset: end < total ? end : null, chars: total };
  } catch {
    return EMPTY;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function createToolResultRetention(
  opts: { maxEntries?: number; pageChars?: number } = {},
): ToolResultRetention {
  const maxEntries = opts.maxEntries ?? TOOL_RESULT_RETENTION_MAX_ENTRIES;
  const pageChars = opts.pageChars ?? TOOL_RESULT_READ_PAGE_CHARS;
  // Insertion order is the FIFO order; re-putting a token makes it newest.
  const entries = new Map<string, RetainedToolResult>();
  let chars = 0;
  const evictOldest = (): boolean => {
    const oldest = entries.keys().next();
    if (oldest.done) return false;
    const entry = entries.get(oldest.value)!;
    chars -= entry.chars;
    entries.delete(oldest.value);
    // The file is the original; a handle table bound that leaves the bytes behind is not a bound.
    try { rmSync(entry.file, { force: true }); } catch { /* best effort: the agent home is swept too */ }
    return true;
  };
  return {
    put(token, entry) {
      const existing = entries.get(token);
      if (existing) {
        entries.delete(token);
        chars -= existing.chars;
        // Same handle, different bytes: the old file is nobody's original now.
        if (existing.file !== entry.file) {
          try { rmSync(existing.file, { force: true }); } catch { /* best effort */ }
        }
      }
      while (entries.size >= maxEntries && evictOldest()) { /* bounded handle table */ }
      if (entry.chars === 0) return;
      entries.set(token, entry);
      chars += entry.chars;
    },
    read(token, offset, limit, owner) {
      const entry = entries.get(token);
      if (!entry) return EMPTY;
      // A handle names bytes, not a permission: the owner that kept them is the only reader.
      if (entry.owner && owner && entry.owner !== owner) return EMPTY;
      const start = Math.max(0, Math.floor(offset ?? 0) || 0);
      const requested = Math.floor(limit ?? pageChars) || pageChars;
      const page = readPage(entry, start, requested, pageChars);
      return { ...page, sessionId: entry.sessionId };
    },
    dropSession(sessionId) {
      for (const [token, entry] of entries) {
        if (entry.sessionId !== sessionId) continue;
        chars -= entry.chars;
        entries.delete(token);
        try { rmSync(entry.file, { force: true }); } catch { /* best effort: the agent home is swept too */ }
      }
    },
    dropOwner(owner) {
      for (const [token, entry] of entries) {
        if (!entry.owner || entry.owner === owner) continue;
        chars -= entry.chars;
        entries.delete(token);
        try { rmSync(entry.file, { force: true }); } catch { /* best effort */ }
      }
    },
    get stats() { return { chars, entries: entries.size }; },
  };
}

/** Process-local store shared by the Pi hook path and `host.call('lifecycle')`. */
const shared = createToolResultRetention();

export function getToolResultRetention(): ToolResultRetention {
  return shared;
}

interface RetainedTransfer {
  retained: { token: string; chars: number };
  file: string;
}

/** The bridge attaches `retained.file`; a plugin never sees that path. */
function readRetainedTransfer(event: ToolLifecycleEvent & { retained?: unknown }, rootDir: string): RetainedTransfer | undefined {
  const retained = event.retained;
  if (!retained || typeof retained !== 'object') return;
  const { token, chars, file } = retained as { token?: unknown; chars?: unknown; file?: unknown };
  if (typeof token !== 'string' || !/^[0-9a-f]{16}$/.test(token)) return;
  if (typeof chars !== 'number' || !Number.isFinite(chars) || chars < 0) return;
  if (typeof file !== 'string' || file.length === 0) return;
  const managed = managedOriginal(file, chars, rootDir);
  if (!managed) return;
  return { retained: { token, chars: managed.chars }, file: managed.file };
}

/**
 * Harnesses that hand the raw result straight to the hook (Claude Code, Codex) cannot
 * trim it themselves, so the same preview rule runs here. One rule for every engine:
 * whoever sees an untrimmed oversized result turns it into preview + `retained`.
 */
function retainLocally(
  sessionId: string,
  event: ToolLifecycleEvent,
  retention: ToolResultRetention,
  rootDir: string,
): ToolLifecycleEvent {
  // Only engines that can actually hand a replacement back to the model keep an original:
  // writing a file for a verdict that will be rejected would promise a readback nobody needs.
  if (!canRewriteToolResult(event.engine)) return event;
  try {
    return keepLocally(sessionId, event, retention, rootDir) ?? event;
  } catch {
    // Optimisation only: a shape we cannot preview, or a directory we cannot write, must
    // leave the hook with its old behaviour instead of failing past the callback.
    return event;
  }
}

/** Keep the original beside a preview, in the same file layout the Pi bridge uses. */
function keepLocally(
  sessionId: string,
  event: ToolLifecycleEvent,
  retention: ToolResultRetention,
  rootDir: string,
  owner?: string,
): ToolLifecycleEvent | null {
  if (event.phase !== 'result') return null;
  const ready = nativePreview(event.result, NATIVE_PREVIEW_CHARS);
  if (!ready) {
    let payload: ReturnType<typeof lifecyclePayloadForPlugin>;
    try {
      payload = lifecyclePayloadForPlugin(
        event as unknown, TOOL_LIFECYCLE_PAYLOAD_LIMIT, sessionId, undefined, TOOL_LIFECYCLE_FRAME_LIMIT,
        // 句柄 token 不能从插件可读的 id 推导出来，否则拿到会话 id 就能翻别人的原文。
        randomUUID(),
      );
    } catch {
      // Nothing foldable and already past the frame budget: keep the harness's own trimming.
      return null;
    }
    // Small enough for the frame and nothing to fold: plugins see the event as it is.
    if (!payload.retained || payload.keptText === undefined) return event;
    const file = writeOriginal(rootDir, payload.retained.token, payload.keptText);
    if (!file) return event;
    retention.put(payload.retained.token, {
      sessionId,
      toolUseId: event.toolCallId,
      file,
      chars: payload.keptText.length,
      owner,
    });
    return { ...(payload.data as ToolLifecycleEvent), retained: payload.retained } as ToolLifecycleEvent;
  }
  const token = randomBytes(8).toString('hex');
  const file = writeOriginal(rootDir, token, ready.keptText);
  if (!file) return event;
  retention.put(token, {
    sessionId,
    toolUseId: event.toolCallId,
    file,
    chars: ready.keptText.length,
    owner,
  });
  // The path stays in the table: plugins get a token, never a host path they could read around.
  return { ...event, result: ready.data, retained: { token, chars: ready.keptText.length } } as ToolLifecycleEvent;
}

/**
 * Native tool results (Claude Code) are plain records — Bash hands back `{ stdout, … }` —
 * so a preview must shrink the longest string in place instead of replacing the record
 * with text: the harness reads those fields by name.
 */
function nativePreview(
  result: unknown,
  keep: number,
): { data: unknown; keptText: string } | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  if (Array.isArray((result as { content?: unknown }).content)) return null;
  let key: string | undefined;
  let text = '';
  for (const [name, value] of Object.entries(result as Record<string, unknown>)) {
    if (typeof value === 'string' && value.length > text.length) {
      key = name;
      text = value;
    }
  }
  // Under the budget there is nothing to keep; a preview of it would be the same content.
  if (!key || text.length <= TOOL_LIFECYCLE_PAYLOAD_LIMIT) return null;
  return { data: { ...(result as Record<string, unknown>), [key]: text.slice(0, keep) }, keptText: text };
}

/** Where originals live; one private directory per process, injectable so tests never touch it. */
export function defaultRetentionRoot(): string {
  if (!processRoot) {
    // mkdtemp: an unpredictable, 0700 directory instead of a shared well-known name, so another
    // local process cannot pre-create it, watch it, or read what a tool result contained.
    processRoot = mkdtempSync(join(tmpdir(), 'cindy-retention-'));
  }
  return processRoot;
}

let processRoot: string | null = null;

/** Write the original the plugin pages back; `null` when there is no place to keep it. */
function writeOriginal(rootDir: string, token: string, text: string): string | null {
  const file = join(rootDir, token + '.txt');
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    // 0o600: raw tool output can hold secrets; only this user's sessions may read it.
    writeFileSync(file, Buffer.from(text, 'utf16le'), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** Remove originals left by a crashed run; the directory is ours, so an age sweep is enough. */
export function pruneStaleOriginals(rootDir: string, olderThanMs = STALE_RETENTION_MS, now = Date.now()): number {
  let removed = 0;
  let names: string[] = [];
  try { names = readdirSync(rootDir); } catch { return 0; }
  for (const name of names) {
    // The directory is private to this process: any leftover `.txt` is ours, whatever the name.
    if (!name.endsWith('.txt')) continue;
    const file = join(rootDir, name);
    try {
      if (now - statSync(file).mtimeMs < olderThanMs) continue;
      unlinkSync(file);
      removed += 1;
    } catch { /* another process may have evicted it */ }
  }
  return removed;
}

/** Drop originals a crashed process left behind; one day is far past any live turn. */
const sweptRoots = new Set<string>();
function sweepOnce(rootDir: string): void {
  if (sweptRoots.has(rootDir)) return;
  sweptRoots.add(rootDir);
  pruneStaleOriginals(rootDir);
}

/**
 * Plugins see the preview plus `retained`; the file stays here and only comes back
 * through the gated `lifecycle` host call. With no `did-tool-result` subscriber
 * nothing is kept and the event is handed over unchanged.
 */
export function withRetainedToolResults(
  base: ToolLifecycleControl,
  retention: ToolResultRetention = getToolResultRetention(),
  options: { rootDir?: string; owner?: string } = {},
): ToolLifecycleControl {
  const rootDir = options.rootDir ?? defaultRetentionRoot();
  return {
    enabled: (sessionId, phase) => base.enabled(sessionId, phase),
    run: async (sessionId, event, signal) => {
      sweepOnce(rootDir);
      const transfer = readRetainedTransfer(event as ToolLifecycleEvent & { retained?: unknown }, rootDir);
      if (!transfer) {
        if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
        const kept = keepLocally(sessionId, event, retention, rootDir, options.owner);
        // null: nothing could be folded, and the raw event is too big to hand to plugins.
        return kept ? base.run(sessionId, kept, signal) : event;
      }
      if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
      let chars = transfer.retained.chars;
      try { chars = statSync(transfer.file).size / 2; } catch { /* keep the declared length */ }
      retention.put(transfer.retained.token, {
        sessionId,
        toolUseId: event.toolCallId,
        file: transfer.file,
        chars,
        owner: options.owner,
      });
      return base.run(sessionId, { ...event, retained: transfer.retained } as ToolLifecycleEvent, signal);
    },
  };
}
