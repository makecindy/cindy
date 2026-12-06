import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { lifecyclePayloadForPlugin, canRewriteToolResult, TOOL_LIFECYCLE_FRAME_LIMIT, TOOL_LIFECYCLE_PAYLOAD_LIMIT, type ToolLifecycleControl, type ToolLifecycleEvent } from '@cindy/maker-core/tool-lifecycle';
import { activeOwnerScopeKey } from '../appSessionState.js';

/**
 * Host-side custody of oversized control-point payloads (`did-tool-result` and
 * `will-model-request`).
 *
 * A plugin hook frame cannot carry a 10 MB tool result or multi-MB conversation context,
 * but dropping it makes optimization plugins blind. The host keeps the original UTF-16LE
 * text in a private 0o700 directory (or validates a Pi bridge file inside its local
 * `tool-retention` folder), sends only a preview + unpredictable 16-hex token, and serves
 * paginated readback through `cindy.host.call('lifecycle', 'original', { token, offset, limit })`.
 *
 * Access is gated by owner scope, active control point, and current task selection —
 * a handle alone never grants cross-account or cross-task read authority.
 */
/** Per-session FIFO ceiling for `did-tool-result` handles; concurrent sessions never evict each other. */
export const TOOL_RESULT_RETENTION_MAX_ENTRIES = 256;
/** Host-wide UTF-16LE disk ceiling across all sessions and control points (512 MiB). */
export const TOOL_RESULT_RETENTION_MAX_BYTES = 512 * 1024 * 1024;
/** One read page; a plugin loops on `nextOffset` instead of asking for everything. */
export const TOOL_RESULT_READ_PAGE_CHARS = 20_000;
/** Preview length for native results; the same size the Pi bridge shows. */
const NATIVE_PREVIEW_CHARS = 4_000;
/** Leftover originals older than this are a crashed run, not a live turn. */
const STALE_RETENTION_MS = 24 * 60 * 60 * 1000;

export type RetainedPayloadPoint = 'did-tool-result' | 'will-model-request';

export interface RetainedToolResult {
  sessionId: string;
  toolUseId: string;
  /** Absolute path of the utf16le original inside a trusted local retention dir. */
  file: string;
  chars: number;
  /** Owner scope key captured at retention time; readback refuses mismatches. */
  ownerId?: string;
  /** Control point that produced this handle; defaults to `did-tool-result`. */
  point?: RetainedPayloadPoint;
}

export interface RetainedToolResultPage {
  /** Empty string when the handle is unknown, evicted or already past the end. */
  text: string;
  /** Next char offset to read, or null when the original is exhausted. */
  nextOffset: number | null;
  /** Stored length, so a plugin can compare it with `retained.chars`. */
  chars: number;
}

interface CompanionReader {
  token: string;
  pluginId: string;
  grant: string;
  isCurrent(): Promise<boolean>;
}

export interface ToolResultRetention {
  /** Pre-write check against the host-wide disk byte cap so over-cap originals skip disk writes. */
  canPut(
    token: string,
    chars: number,
    scope?: { sessionId?: string; point?: RetainedPayloadPoint },
  ): boolean;
  /** Store a handle; returns `false` without mutating or evicting other sessions if over the host byte cap. */
  put(token: string, entry: RetainedToolResult): boolean;
  meta(token: string): RetainedToolResult | undefined;
  bindCompanionReader(token: string, reader: Omit<CompanionReader, 'token'>): string | undefined;
  companionReader(alias: string): CompanionReader | undefined;
  read(token: string, offset?: number, limit?: number, ownerId?: string): RetainedToolResultPage;
  readFull(token: string, ownerId?: string): string | undefined;
  /** Same as readFull but awaits the file read so large retained files never block the main loop. */
  readFullAsync?(token: string, ownerId?: string): Promise<string | undefined>;
  /**
   * Streams the retained file as bounded UTF-16 text chunks so consumers can count
   * incrementally without materializing the whole file (a 512 MiB retained file would
   * otherwise peak near 1 GiB as Buffer + decoded string). Surrogate pairs are never
   * split across chunk boundaries. Resolves false when the entry is missing, not
   * owned, or unreadable; each delivered chunk may be awaited back for yield loops.
   */
  readChunkedAsync?(token: string, ownerId: string | undefined, onChunk: (text: string) => Promise<void> | void): Promise<boolean>;
  /** Remove entries for `(sessionId, point)` whose tokens are absent from `keepTokens` and unlink their files. */
  pruneSessionPoint(
    sessionId: string,
    point: RetainedPayloadPoint,
    keepTokens?: ReadonlySet<string>,
  ): number;
  dropSession(sessionId: string): void;
  dropOwner(ownerId: string): void;
  readonly stats: { chars: number; entries: number };
  readonly bytes: number;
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
  opts: { maxEntries?: number; maxTotalBytes?: number; pageChars?: number } = {},
): ToolResultRetention {
  const maxToolResultEntriesPerSession = opts.maxEntries ?? TOOL_RESULT_RETENTION_MAX_ENTRIES;
  const maxTotalBytes = opts.maxTotalBytes ?? TOOL_RESULT_RETENTION_MAX_BYTES;
  const pageChars = opts.pageChars ?? TOOL_RESULT_READ_PAGE_CHARS;
  const entries = new Map<string, RetainedToolResult>();
  const companionReaders = new Map<string, CompanionReader>();
  const companionAliases = new WeakMap<RetainedToolResult, Map<string, string>>();
  // Per-session token buckets: `did-tool-result` uses per-session FIFO insertion order,
  // while `will-model-request` keeps the latest request's externalized set without a fixed count cap.
  const sessionToolResults = new Map<string, Set<string>>();
  const sessionModelRequests = new Map<string, Set<string>>();
  let chars = 0;
  let totalBytes = 0;
  const unlinkSafe = (file: string): void => {
    try { rmSync(file, { force: true }); } catch { /* best effort: the dir is swept on exit/restart */ }
  };
  const bucketMapFor = (point: RetainedPayloadPoint) =>
    point === 'will-model-request' ? sessionModelRequests : sessionToolResults;
  const removeFromBucket = (token: string, entry: RetainedToolResult): void => {
    const point: RetainedPayloadPoint = entry.point ?? 'did-tool-result';
    const map = bucketMapFor(point);
    const set = map.get(entry.sessionId);
    if (!set) return;
    set.delete(token);
    if (set.size === 0) map.delete(entry.sessionId);
  };
  const deleteEntry = (token: string, unlinkFile = true): boolean => {
    const entry = entries.get(token);
    if (!entry) return false;
    entries.delete(token);
    for (const alias of companionAliases.get(entry)?.values() ?? []) companionReaders.delete(alias);
    removeFromBucket(token, entry);
    chars -= entry.chars;
    totalBytes -= entry.chars * 2;
    if (unlinkFile) unlinkSafe(entry.file);
    return true;
  };
  const evictOldestSessionToolResult = (sessionId: string): boolean => {
    const set = sessionToolResults.get(sessionId);
    if (!set) return false;
    const oldest = set.values().next();
    if (oldest.done) return false;
    return deleteEntry(oldest.value, true);
  };
  const canPut = (
    token: string,
    entryChars: number,
    scope?: { sessionId?: string; point?: RetainedPayloadPoint },
  ): boolean => {
    if (!Number.isFinite(entryChars) || entryChars <= 0) return false;
    const point: RetainedPayloadPoint = scope?.point ?? 'did-tool-result';
    if (point === 'did-tool-result' && maxToolResultEntriesPerSession <= 0) return false;
    const neededBytes = entryChars * 2;
    const existing = entries.get(token);
    const replacedBytes = existing ? existing.chars * 2 : 0;
    let evictedBytes = 0;
    if (point === 'did-tool-result' && scope?.sessionId) {
      const set = sessionToolResults.get(scope.sessionId);
      if (set) {
        const effectiveSize = set.has(token) ? set.size - 1 : set.size;
        let toEvict = effectiveSize - maxToolResultEntriesPerSession + 1;
        if (toEvict > 0) {
          for (const candidate of set) {
            if (candidate === token) continue;
            const candidateEntry = entries.get(candidate);
            if (candidateEntry) evictedBytes += candidateEntry.chars * 2;
            toEvict -= 1;
            if (toEvict <= 0) break;
          }
        }
      }
    }
    return totalBytes - replacedBytes - evictedBytes + neededBytes <= maxTotalBytes;
  };
  const pruneSessionPoint = (
    sessionId: string,
    point: RetainedPayloadPoint,
    keepTokens?: ReadonlySet<string>,
  ): number => {
    const set = bucketMapFor(point).get(sessionId);
    if (!set || set.size === 0) return 0;
    let removed = 0;
    for (const token of [...set]) {
      if (keepTokens?.has(token)) continue;
      if (deleteEntry(token, true)) removed += 1;
    }
    return removed;
  };
  const ownerMatches = (entry: RetainedToolResult, ownerId?: string): boolean => {
    if (entry.ownerId === undefined || ownerId === undefined) return true;
    return entry.ownerId === ownerId;
  };
  return {
    canPut,
    put(token, entry) {
      const existing = entries.get(token);
      if (!Number.isFinite(entry.chars) || entry.chars <= 0) {
        if (existing) deleteEntry(token, existing.file !== entry.file);
        return false;
      }
      const point: RetainedPayloadPoint = entry.point ?? 'did-tool-result';
      if (!canPut(token, entry.chars, { sessionId: entry.sessionId, point })) return false;
      if (existing) {
        deleteEntry(token, existing.file !== entry.file);
      }
      if (point === 'did-tool-result') {
        while (
          (sessionToolResults.get(entry.sessionId)?.size ?? 0) >= maxToolResultEntriesPerSession
          && evictOldestSessionToolResult(entry.sessionId)
        ) { /* bounded per-session tool-result table */ }
      }
      entries.set(token, entry);
      const map = bucketMapFor(point);
      let set = map.get(entry.sessionId);
      if (!set) {
        set = new Set<string>();
        map.set(entry.sessionId, set);
      }
      set.add(token);
      chars += entry.chars;
      totalBytes += entry.chars * 2;
      return true;
    },
    meta(token) {
      return entries.get(token);
    },
    bindCompanionReader(token, reader) {
      const entry = entries.get(token);
      if (!entry || entry.point !== 'will-model-request') return undefined;
      let aliases = companionAliases.get(entry);
      if (!aliases) {
        aliases = new Map();
        companionAliases.set(entry, aliases);
      }
      const previous = aliases.get(reader.pluginId);
      if (previous && companionReaders.get(previous)?.grant === reader.grant) {
        companionReaders.set(previous, { ...reader, token });
        return previous;
      }
      if (previous) companionReaders.delete(previous);
      let alias: string;
      do { alias = randomBytes(8).toString('hex'); } while (entries.has(alias) || companionReaders.has(alias));
      aliases.set(reader.pluginId, alias);
      companionReaders.set(alias, { ...reader, token });
      return alias;
    },
    companionReader(alias) { return companionReaders.get(alias); },
    read(token, offset, limit, ownerId) {
      const entry = entries.get(token);
      if (!entry || !ownerMatches(entry, ownerId)) return EMPTY;
      const start = Math.max(0, Math.floor(offset ?? 0) || 0);
      const requested = Math.floor(limit ?? pageChars) || pageChars;
      return readPage(entry, start, requested, pageChars);
    },
    readFull(token, ownerId) {
      const entry = entries.get(token);
      if (!entry || !ownerMatches(entry, ownerId)) return undefined;
      try {
        return readFileSync(entry.file).toString('utf16le');
      } catch {
        return undefined;
      }
    },
    async readFullAsync(token, ownerId) {
      const entry = entries.get(token);
      if (!entry || !ownerMatches(entry, ownerId)) return undefined;
      try {
        return (await readFile(entry.file)).toString('utf16le');
      } catch {
        return undefined;
      }
    },
    async readChunkedAsync(token, ownerId, onChunk) {
      const entry = entries.get(token);
      if (!entry || !ownerMatches(entry, ownerId)) return false;
      const handle = await open(entry.file, 'r').catch(() => undefined);
      if (!handle) return false;
      try {
        const { size } = await handle.stat();
        // 2 MiB 块 = 1 Mi 个 UTF-16 单元：峰值内存压到单块，大文件也只分常数个块。
        const CHUNK_BYTES = 2 * 1024 * 1024;
        let offset = 0;
        let carry = '';
        while (offset < size) {
          const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - offset));
          const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
          const usable = bytesRead - (bytesRead % 2); // UTF-16 以 2 字节为一个单元
          if (usable === 0) break; // 文件尾半个单元：写入时截断的损坏尾巴，丢弃
          offset += usable;
          let text = carry + buf.toString('utf16le', 0, usable);
          carry = '';
          // 块尾是高代理且还有后续数据：留给下一块拼接，绝不劈开代理对。
          if (offset < size) {
            const last = text.charCodeAt(text.length - 1);
            if (last >= 0xd800 && last <= 0xdbff) {
              carry = text.slice(-1);
              text = text.slice(0, -1);
            }
          }
          if (text) await onChunk(text);
        }
        if (carry) await onChunk(carry);
        return true;
      } catch {
        return false;
      } finally {
        await handle.close();
      }
    },
    pruneSessionPoint,
    dropSession(sessionId) {
      pruneSessionPoint(sessionId, 'did-tool-result');
      pruneSessionPoint(sessionId, 'will-model-request');
    },
    dropOwner(ownerId) {
      for (const [token, entry] of [...entries]) {
        if (entry.ownerId !== ownerId) continue;
        deleteEntry(token, true);
      }
    },
    get stats() { return { chars, entries: entries.size }; },
    get bytes() { return totalBytes; },
  };
}

/** Process-local store shared by tool/model-request hook paths and `host.call('lifecycle')`. */
const shared = createToolResultRetention();

export function getToolResultRetention(): ToolResultRetention {
  return shared;
}

/**
 * Verify a retained file path transferred from a child process (e.g. Pi bridge).
 * Never trust arbitrary paths: the target must exist locally as a regular non-symlink
 * file named `<token>.txt`, residing either inside our process `rootDir` or inside a
 * local `tool-retention` directory. Remote SSH paths fail `lstatSync` and are rejected.
 */
export function isTrustedRetentionFile(file: string, token: string, rootDir: string): boolean {
  if (!isAbsolute(file) || !/^[0-9a-f]{16}$/.test(token)) return false;
  if (basename(file) !== `${token}.txt`) return false;
  try {
    const lst = lstatSync(file);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    const realFile = realpathSync(file);
    const parent = dirname(realFile);
    if (basename(realFile) !== `${token}.txt`) return false;
    // Accept files inside our managed retention root...
    try {
      const realRoot = realpathSync(rootDir);
      const rel = relative(realRoot, realFile);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return true;
    } catch { /* rootDir may not exist yet */ }
    // ...or inside a local Pi agentHome `tool-retention` directory (non-symlink parent).
    const parentLst = lstatSync(dirname(file));
    if (parentLst.isSymbolicLink() || !parentLst.isDirectory()) return false;
    return basename(parent) === 'tool-retention';
  } catch {
    return false;
  }
}

interface RetainedTransfer {
  retained: { token: string; chars: number };
  file: string;
}

/** The bridge attaches `retained.file`; a plugin never sees that path. */
function readRetainedTransfer(
  event: ToolLifecycleEvent & { retained?: unknown },
  rootDir: string,
): RetainedTransfer | undefined {
  const retained = event.retained;
  if (!retained || typeof retained !== 'object') return;
  const { token, chars, file } = retained as { token?: unknown; chars?: unknown; file?: unknown };
  if (typeof token !== 'string' || !/^[0-9a-f]{16}$/.test(token)) return;
  if (typeof chars !== 'number' || !Number.isFinite(chars) || chars < 0) return;
  if (typeof file !== 'string' || file.length === 0) return;
  if (!isTrustedRetentionFile(file, token, rootDir)) return;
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
  ownerId: string,
): ToolLifecycleEvent {
  // Only engines that can actually hand a replacement back to the model keep an original:
  // writing a file for a verdict that will be rejected would promise a readback nobody needs.
  if (!canRewriteToolResult(event.engine)) return event;
  try {
    return keepLocally(sessionId, event, retention, rootDir, ownerId);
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
  ownerId: string,
): ToolLifecycleEvent {
  const ready = nativePreview(event.result, NATIVE_PREVIEW_CHARS);
  if (!ready) {
    const payload = lifecyclePayloadForPlugin(
      event as unknown,
      TOOL_LIFECYCLE_PAYLOAD_LIMIT,
      sessionId,
      undefined,
      TOOL_LIFECYCLE_FRAME_LIMIT,
      randomBytes(8).toString('hex'),
    );
    if (!payload.retained || payload.keptText === undefined) return event;
    if (!retention.canPut(payload.retained.token, payload.keptText.length, { sessionId, point: 'did-tool-result' })) {
      return { ...(payload.data as ToolLifecycleEvent), retained: payload.retained } as ToolLifecycleEvent;
    }
    const file = writeRetainedPayloadFile(rootDir, payload.retained.token, payload.keptText);
    if (!file) return event;
    const stored = retention.put(payload.retained.token, {
      sessionId,
      toolUseId: event.toolCallId,
      file,
      chars: payload.keptText.length,
      ownerId,
      point: 'did-tool-result',
    });
    if (!stored) {
      try { rmSync(file, { force: true }); } catch { /* best effort */ }
    }
    return { ...(payload.data as ToolLifecycleEvent), retained: payload.retained } as ToolLifecycleEvent;
  }
  const token = randomBytes(8).toString('hex');
  if (!retention.canPut(token, ready.keptText.length, { sessionId, point: 'did-tool-result' })) {
    return { ...event, result: ready.data, retained: { token, chars: ready.keptText.length } } as ToolLifecycleEvent;
  }
  const file = writeRetainedPayloadFile(rootDir, token, ready.keptText);
  if (!file) return event;
  const stored = retention.put(token, {
    sessionId,
    toolUseId: event.toolCallId,
    file,
    chars: ready.keptText.length,
    ownerId,
    point: 'did-tool-result',
  });
  if (!stored) {
    try { rmSync(file, { force: true }); } catch { /* best effort */ }
  }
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

const RETENTION_DIR_PREFIX = 'cindy-payload-retention-';
const RETENTION_DIR_PID_RE = /^cindy-payload-retention-(\d+)-/;

let processRetentionRoot: string | undefined;
const sweptRoots = new Set<string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

/**
 * Safely reclaim stale `cindy-payload-retention-*` directories left behind by crashed processes.
 * Skips the active process directory, symlinks, other users' directories, any directory whose
 * owning PID is still alive, and any directory with activity newer than `STALE_RETENTION_MS`.
 */
export function pruneStaleRetentionDirs(
  baseDir: string,
  currentDir?: string,
  now: number = Date.now(),
  isPidAlive: (pid: number) => boolean = isProcessAlive,
): void {
  const currentName = currentDir ? basename(currentDir) : undefined;
  const selfUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let entries: string[];
  try {
    entries = readdirSync(baseDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(RETENTION_DIR_PREFIX) || name === currentName) continue;
    const candidate = join(baseDir, name);
    try {
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      if (selfUid !== undefined && lst.uid !== selfUid) continue;
      const pidMatch = RETENTION_DIR_PID_RE.exec(name);
      if (pidMatch) {
        const pid = Number(pidMatch[1]);
        if (pid === process.pid || isPidAlive(pid)) continue;
      }
      let latestMtimeMs = lst.mtimeMs;
      let children: string[];
      try {
        children = readdirSync(candidate);
      } catch {
        continue;
      }
      let inspectFailed = false;
      for (const child of children) {
        try {
          const childStat = lstatSync(join(candidate, child));
          if (childStat.mtimeMs > latestMtimeMs) latestMtimeMs = childStat.mtimeMs;
        } catch {
          inspectFailed = true;
          break;
        }
      }
      if (inspectFailed) continue;
      if (now - latestMtimeMs > STALE_RETENTION_MS) {
        rmSync(candidate, { recursive: true, force: true });
      }
    } catch {
      // Another process removed or modified it concurrently.
    }
  }
}

/** Private per-process retention directory (0o700); injectable so tests stay isolated. */
export function defaultRetentionRoot(): string {
  if (!processRetentionRoot) {
    const baseDir = tmpdir();
    processRetentionRoot = mkdtempSync(join(baseDir, `${RETENTION_DIR_PREFIX}${process.pid}-`));
    const dir = processRetentionRoot;
    pruneStaleRetentionDirs(baseDir, dir);
    process.once('exit', () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    });
  }
  return processRetentionRoot;
}

/** Write the UTF-16LE original the plugin pages back; `null` when disk write fails. */
export function writeRetainedPayloadFile(rootDir: string, token: string, text: string): string | null {
  if (!/^[0-9a-f]{16}$/.test(token)) return null;
  const file = join(rootDir, token + '.txt');
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    if (!sweptRoots.has(rootDir)) {
      sweptRoots.add(rootDir);
      pruneStaleLatest(rootDir);
    }
    // 0o600: raw tool/context output can hold secrets; only this user's sessions may read it.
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
  options: { rootDir?: string; readOwnerId?: () => string } = {},
): ToolLifecycleControl {
  const resolveRoot = () => options.rootDir ?? defaultRetentionRoot();
  const readOwnerId = options.readOwnerId ?? activeOwnerScopeKey;
  return {
    enabled: (sessionId, phase) => base.enabled(sessionId, phase),
    run: async (sessionId, event, signal) => {
      // Only result events carry large tool outputs; never touch `will-tool-call`.
      if (event.phase !== 'result') return base.run(sessionId, event, signal);
      if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
      const rootDir = resolveRoot();
      const ownerId = readOwnerId();
      const transfer = readRetainedTransfer(event as ToolLifecycleEvent & { retained?: unknown }, rootDir);
      if (!transfer) {
        return base.run(sessionId, retainLocally(sessionId, event, retention, rootDir, ownerId), signal);
      }
      let chars = transfer.retained.chars;
      try { chars = statSync(transfer.file).size / 2; } catch { /* keep the declared length */ }
      const stored = retention.put(transfer.retained.token, {
        sessionId,
        toolUseId: event.toolCallId,
        file: transfer.file,
        chars,
        ownerId,
        point: 'did-tool-result',
      });
      if (!stored && !retention.meta(transfer.retained.token)) {
        try { rmSync(transfer.file, { force: true }); } catch { /* best effort */ }
      }
      return base.run(sessionId, { ...event, retained: transfer.retained } as ToolLifecycleEvent, signal);
    },
  };
}
