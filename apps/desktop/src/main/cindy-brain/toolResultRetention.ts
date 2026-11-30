import { closeSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

export interface RetainedToolResult {
  sessionId: string;
  toolUseId: string;
  /** Absolute path of the utf16le original the Pi bridge wrote. */
  file: string;
  chars: number;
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
  read(token: string, offset?: number, limit?: number): RetainedToolResultPage;
  dropSession(sessionId: string): void;
  readonly stats: { chars: number; entries: number };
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
      }
      while (entries.size >= maxEntries && evictOldest()) { /* bounded handle table */ }
      if (entry.chars === 0) return;
      entries.set(token, entry);
      chars += entry.chars;
    },
    read(token, offset, limit) {
      const entry = entries.get(token);
      if (!entry) return EMPTY;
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
): ToolLifecycleEvent {
  // Only engines that can actually hand a replacement back to the model keep an original:
  // writing a file for a verdict that will be rejected would promise a readback nobody needs.
  if (!canRewriteToolResult(event.engine)) return event;
  const payload = lifecyclePayloadForPlugin(
    event as unknown, TOOL_LIFECYCLE_PAYLOAD_LIMIT, sessionId, undefined, TOOL_LIFECYCLE_FRAME_LIMIT,
  );
  if (!payload.retained || payload.keptText === undefined) return event;
  const dir = join(tmpdir(), 'cindy-tool-retention');
  const file = join(dir, payload.retained.token + '.txt');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, Buffer.from(payload.keptText, 'utf16le'));
  } catch {
    // No place to keep the original means no handle: the hook keeps its old behaviour
    // (budget failure) instead of promising a readback that cannot be served.
    return event;
  }
  retention.put(payload.retained.token, {
    sessionId,
    toolUseId: event.toolCallId,
    file,
    chars: payload.keptText.length,
  });
  return { ...(payload.data as ToolLifecycleEvent), retained: payload.retained } as ToolLifecycleEvent;
}

/**
 * Plugins see the preview plus `retained`; the file stays here and only comes back
 * through the gated `lifecycle` host call. With no `did-tool-result` subscriber
 * nothing is kept and the event is handed over unchanged.
 */
export function withRetainedToolResults(
  base: ToolLifecycleControl,
  retention: ToolResultRetention = getToolResultRetention(),
): ToolLifecycleControl {
  return {
    enabled: (sessionId, phase) => base.enabled(sessionId, phase),
    run: async (sessionId, event, signal) => {
      const transfer = readRetainedTransfer(event as ToolLifecycleEvent & { retained?: unknown });
      if (!transfer) {
        if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
        return base.run(sessionId, retainLocally(sessionId, event, retention), signal);
      }
      if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
      let chars = transfer.retained.chars;
      try { chars = statSync(transfer.file).size / 2; } catch { /* keep the declared length */ }
      retention.put(transfer.retained.token, {
        sessionId,
        toolUseId: event.toolCallId,
        file: transfer.file,
        chars,
      });
      return base.run(sessionId, { ...event, retained: transfer.retained } as ToolLifecycleEvent, signal);
    },
  };
}
