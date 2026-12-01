import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { lifecyclePayloadForPlugin, canRewriteToolResult, TOOL_LIFECYCLE_FRAME_LIMIT, TOOL_LIFECYCLE_PAYLOAD_LIMIT, type ToolLifecycleControl, type ToolLifecycleEvent } from '@cindy/maker-core/tool-lifecycle';
import { activeDataOwnerId, ownerGeneration } from '../ownerContext.js';
import { readRuntimePluginSettings } from '../maker-host/runtime-plugin-settings.js';

/** Account + generation: a stored original is readable only inside the scope that stored it. */
export function ownerScopeKey(): string {
  // Owner lookup is bookkeeping, never a reason to skip custody: fall back to a shared scope.
  try {
    return `${activeDataOwnerId() ?? 'none'}#${ownerGeneration()}`;
  } catch {
    return 'unknown#0';
  }
}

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
  /** Directory the host named for this session's agent; `file` must sit directly inside it. */
  dir: string;
  chars: number;
  /** Account + generation that stored it; a handle survives only inside that scope. */
  owner: string;
  /** Plugins this task had selected for `did-tool-result` when the original was kept; only they read it back. */
  plugins: readonly string[];
}

export interface RetainedToolResultPage {
  /** Empty string when the handle is unknown, evicted or already past the end. */
  text: string;
  /** Next char offset to read, or null when the original is exhausted. */
  nextOffset: number | null;
  /** Stored length, so a plugin can compare it with `retained.chars`. */
  chars: number;
}

export interface ToolResultRetention {
  put(token: string, entry: RetainedToolResult): void;
  read(token: string, owner: string, pluginId: string, offset?: number, limit?: number): RetainedToolResultPage;
  dropSession(sessionId: string): void;
  readonly stats: { chars: number; entries: number };
  /** The one directory this store reads and deletes originals from: the session's agent home, named by the host. */
  readonly rootDir: string;
}

const EMPTY: RetainedToolResultPage = { text: '', nextOffset: null, chars: 0 };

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
  opts: {
    maxEntries?: number;
    pageChars?: number;
    rootDir?: string;
    /**
     * The task's current `did-tool-result` selection. Reads ask on every page: the list captured
     * when the bytes were kept says who could read then, not who still may.
     */
    selectedPlugins?: (sessionId: string) => readonly string[];
  } = {},
): ToolResultRetention {
  const maxEntries = opts.maxEntries ?? TOOL_RESULT_RETENTION_MAX_ENTRIES;
  const pageChars = opts.pageChars ?? TOOL_RESULT_READ_PAGE_CHARS;
  const rootDir = opts.rootDir ?? defaultRetentionRoot();
  const selectedNow = opts.selectedPlugins ?? selectedToolResultPlugins;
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
      // A handle without an owner or a selecting plugin is unreadable from birth: refuse it before it
      // can displace a live entry, and leave whatever is already kept exactly as it is.
      if (!entry.owner || entry.plugins.length === 0) return;
      // The original must live in the directory the host named for this session's agent, under
      // this token's own name, as a regular file. Anything else (another directory, another name,
      // a symlink standing in for the bytes) is not something this handle may later read or delete.
      if (!isOwnRetainedFile(entry.dir, token, entry.file)) return;
      const existing = entries.get(token);
      if (existing) {
        entries.delete(token);
        chars -= existing.chars;
        // A new original under the same token makes the old bytes unreachable; drop them now.
        if (existing.file !== entry.file) { try { rmSync(existing.file, { force: true }); } catch { /* swept later */ } }
      }
      entries.set(token, entry);
      chars += entry.chars;
      // Bound the table after inserting: evicting first would drop a live entry to make room, then
      // evict again on the next put.
      while (entries.size > maxEntries && evictOldest()) { /* bounded handle table */ }
    },
    read(token, owner, pluginId, offset, limit) {
      const entry = entries.get(token);
      if (!entry) return EMPTY;
      // The handle names bytes, not a right to them. Another owner scope, or a plugin the task did
      // not select when the original was kept, reads nothing; no default lets a caller through.
      // `pluginId` is the selecting plugin's instance key, the same form the settings store it in.
      if (entry.owner !== owner || !entry.plugins.includes(pluginId)) return EMPTY;
      // Selection is a standing permission, not a memento: a task that has since deselected this
      // plugin must not keep paging the original with a token it still holds.
      if (!selectedNow(entry.sessionId).includes(pluginId)) return EMPTY;
      const start = Math.max(0, Math.floor(offset ?? 0) || 0);
      const requested = Math.floor(limit ?? pageChars) || pageChars;
      return readPage(entry, start, requested, pageChars);
    },
    dropSession(sessionId) {
      for (const [token, entry] of entries) {
        if (entry.sessionId !== sessionId) continue;
        chars -= entry.chars;
        entries.delete(token);
        try { rmSync(entry.file, { force: true }); } catch { /* best effort: the agent home is swept too */ }
      }
    },
    get stats() { return { chars, entries: entries.size }; },
    get rootDir() { return rootDir; },
  };
}

/**
 * The one place that decides whether `file` is an original a trusted writer laid out: directly
 * inside `rootDir`, named `<token>.txt`, and a regular file rather than a link to bytes elsewhere.
 */
function isOwnRetainedFile(rootDir: string, token: string, file: string): boolean {
  if (dirname(file) !== rootDir || basename(file) !== `${token}.txt`) return false;
  try { return lstatSync(file).isFile(); } catch { return false; }
}

/**
 * The task's current `did-tool-result` selection, as the instance keys the settings store.
 * One reader for both ends: what is kept now and what may still be read.
 */
export function selectedToolResultPlugins(sessionId: string): readonly string[] {
  return (readRuntimePluginSettings(sessionId)?.['did-tool-result'] ?? []).map(target => target.pluginId);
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
function readRetainedTransfer(event: ToolLifecycleEvent & { retained?: unknown }): RetainedTransfer | undefined {
  const retained = event.retained;
  if (!retained || typeof retained !== 'object') return;
  const { token, chars, file } = retained as { token?: unknown; chars?: unknown; file?: unknown };
  if (typeof token !== 'string' || !/^[0-9a-f]{16}$/.test(token)) return;
  if (typeof chars !== 'number' || !Number.isFinite(chars) || chars < 0) return;
  if (typeof file !== 'string' || file.length === 0) return;
  return { retained: { token, chars }, file };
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
  selectedPlugins: (sessionId: string) => readonly string[],
): ToolLifecycleEvent {
  // Only engines that can actually hand a replacement back to the model keep an original:
  // writing a file for a verdict that will be rejected would promise a readback nobody needs.
  if (!canRewriteToolResult(event.engine)) return event;
  // `will-tool-call` carries no result to keep; only the result phase has bytes worth an original.
  if (event.phase !== 'result') return event;
  // The handle belongs to the plugins this task selected for this point. No selection means nothing
  // is listening for a preview, so there is no reader to keep an original for.
  // This takes the selector, not its result: the task's selection is read at the moment of the call.
  const plugins = selectedPlugins(sessionId);
  if (plugins.length === 0) return event;
  try {
    return keepLocally(sessionId, event, retention, rootDir, plugins);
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
  plugins: readonly string[],
): ToolLifecycleEvent {
  const ready = nativePreview(event.result, NATIVE_PREVIEW_CHARS);
  if (!ready) {
    const payload = lifecyclePayloadForPlugin(
      event as unknown, TOOL_LIFECYCLE_PAYLOAD_LIMIT, sessionId, undefined, TOOL_LIFECYCLE_FRAME_LIMIT,
    );
    if (!payload.retained || payload.keptText === undefined) return event;
    const file = writeOriginal(rootDir, payload.retained.token, payload.keptText);
    if (!file) return event;
    retention.put(payload.retained.token, {
      sessionId,
      toolUseId: event.toolCallId,
      file,
      dir: rootDir,
      chars: payload.keptText.length,
      owner: ownerScopeKey(),
      plugins,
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
    dir: rootDir,
    chars: ready.keptText.length,
    owner: ownerScopeKey(),
    plugins,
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

/** Where originals live; one directory per process, injectable so tests never touch it. */
export function defaultRetentionRoot(): string {
  return join(tmpdir(), 'cindy-tool-retention');
}

function writeOriginal(rootDir: string, token: string, text: string): string | null {
  const file = join(rootDir, token + '.txt');
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    pruneStaleLatest(rootDir);
    // 0o600: raw tool output can hold secrets; only this user's sessions may read it.
    writeFileSync(file, Buffer.from(text, 'utf16le'), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** Drop originals a crashed process left behind; one day is far past any live turn. */
function pruneStaleLatest(dir: string): void {
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    // `pruneStaleLatest` must not become a cleaner for files it did not create.
    if (!/^[0-9a-f]{16}\.txt$/.test(name)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > STALE_RETENTION_MS) rmSync(path, { force: true });
    } catch {
      // Another session removed it between listing and statting.
    }
  }
}

/**
 * Plugins see the preview plus `retained`; the file stays here and only comes back
 * through the gated `lifecycle` host call. With no `did-tool-result` subscriber
 * nothing is kept and the event is handed over unchanged.
 */
export function withRetainedToolResults(
  base: ToolLifecycleControl,
  retention: ToolResultRetention = getToolResultRetention(),
  options: {
    selectedPlugins: (sessionId: string) => readonly string[];
    /**
     * Where this session's originals live: the host answers from the agent home it gave the
     * session's Pi process, so a path claimed by a plugin is checked against a fact, not a guess.
     * `null` for a session whose originals live on another machine — nothing to keep, then.
     */
    rootDir: (sessionId: string) => Promise<string | null>;
  },
): ToolLifecycleControl {
  return {
    enabled: (sessionId, phase) => base.enabled(sessionId, phase),
    // One call releases both per-session tables. The Host closes sessions through the same
    // method, so its originals go with the turn state instead of outliving the task.
    forgetSession: (sessionId) => {
      base.forgetSession(sessionId);
      retention.dropSession(sessionId);
    },
    run: async (sessionId, event, signal) => {
      const transfer = readRetainedTransfer(event as ToolLifecycleEvent & { retained?: unknown });
      if (!transfer) {
        if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
        const localDir = await options.rootDir(sessionId);
        if (!localDir) return base.run(sessionId, event, signal);
        return base.run(sessionId, await retainLocally(sessionId, event, retention, localDir, options.selectedPlugins), signal);
      }
      if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
      // An absolute path from another process is a claim, not a fact: accept only a file under the
      // agent home the host itself handed this session, laid out as `<token>.txt`.
      const rootDir = await options.rootDir(sessionId);
      if (!rootDir || !isOwnRetainedFile(rootDir, transfer.retained.token, transfer.file)) return base.run(sessionId, event, signal);
      let chars = transfer.retained.chars;
      try { chars = statSync(transfer.file).size / 2; } catch { /* keep the declared length */ }
      retention.put(transfer.retained.token, {
        sessionId,
        toolUseId: event.toolCallId,
        file: transfer.file,
        dir: rootDir,
        chars,
        owner: ownerScopeKey(),
        plugins: options.selectedPlugins(sessionId),
      });
      return base.run(sessionId, { ...event, retained: transfer.retained } as ToolLifecycleEvent, signal);
    },
  };
}
