import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { lifecyclePayloadForPlugin, canRewriteToolResult, TOOL_LIFECYCLE_FRAME_LIMIT, TOOL_LIFECYCLE_PAYLOAD_LIMIT, toolResultLengthMatches, toolResultTextLength, type ToolLifecycleControl, type ToolLifecycleEvent } from '@cindy/maker-core/tool-lifecycle';
import { activeOwnerScopeKey } from '../appSessionState.js';

export const TOOL_RESULT_RETENTION_MAX_ENTRIES = 256;
export const TOOL_RESULT_RETENTION_MAX_BYTES = 512 * 1024 * 1024;
export const TOOL_RESULT_READ_PAGE_CHARS = 20_000;
export const RETAINED_VERIFY_MAX_CHECKS = 512;
export const RETAINED_VERIFY_MAX_UNCACHED_BYTES = 32 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_COMPANION_ALIASES_PER_PLUGIN = 16;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const NATIVE_PREVIEW_CHARS = 4_000;
const STALE_RETENTION_MS = 24 * 60 * 60 * 1000;

export type RetainedPayloadPoint = 'did-tool-result' | 'will-model-request';

export type RetainedVerifyStatus = 'match' | 'mismatch' | 'unavailable' | 'deferred';

export interface RetainedVerifyResult {
  status: RetainedVerifyStatus;
  chars: number;
}

export interface RetainedVerifyBudget {
  uncachedBytes: number;
  maxUncachedBytes: number;
}

export interface RetainedToolResult {
  sessionId: string;
  toolUseId: string;
  file: string;
  chars: number;
  ownerId?: string;
  point?: RetainedPayloadPoint;
}

export interface RetainedToolResultPage {
  text: string;
  nextOffset: number | null;
  chars: number;
}

export interface CompanionReader {
  token: string;
  pluginId: string;
  grant: string;
  isCurrent(): Promise<boolean>;
  isGrantCurrent?(): boolean;
}

export function isCompanionGrantCurrent(reader: Pick<CompanionReader, 'isGrantCurrent'> | undefined): boolean {
  if (!reader?.isGrantCurrent) return true;
  try {
    return reader.isGrantCurrent();
  } catch {
    return false;
  }
}

export interface ToolResultRetention {
  canPut(
    token: string,
    chars: number,
    scope?: { sessionId?: string; point?: RetainedPayloadPoint },
  ): boolean;
  put(token: string, entry: RetainedToolResult): boolean;
  meta(token: string): RetainedToolResult | undefined;
  bindCompanionReader(token: string, reader: Omit<CompanionReader, 'token'>): string | undefined;
  companionReader(alias: string): CompanionReader | undefined;
  read(token: string, offset?: number, limit?: number, ownerId?: string): RetainedToolResultPage;
  readFull(token: string, ownerId?: string): string | undefined;
  verify(
    token: string,
    expectedSha256: string,
    ownerId?: string,
    budget?: RetainedVerifyBudget,
  ): RetainedVerifyResult;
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

function readExactBytes(fd: number, buf: Buffer, want: number, pos: number): number {
  let filled = 0;
  while (filled < want) {
    const read = readSync(fd, buf, filled, want - filled, pos + filled);
    if (read <= 0) break;
    filled += read;
  }
  return filled;
}

interface CachedDigest {
  digest: Buffer;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function matchesCachedStat(
  cached: CachedDigest,
  st: { isFile(): boolean; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
  expectedBytes: bigint,
): boolean {
  return st.isFile() && st.size === expectedBytes && cached.dev === st.dev && cached.ino === st.ino
    && cached.size === st.size && cached.mtimeNs === st.mtimeNs && cached.ctimeNs === st.ctimeNs;
}

function hashUtf16LeFileSha256(file: string, expectedChars: number): CachedDigest | undefined {
  if (!Number.isSafeInteger(expectedChars) || expectedChars <= 0) return undefined;
  const expectedBytes = expectedChars * 2;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) return undefined;
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size !== BigInt(expectedBytes)) return undefined;
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let offset = 0;
    while (offset < expectedBytes) {
      const want = Math.min(HASH_CHUNK_BYTES, expectedBytes - offset);
      const read = readExactBytes(fd, buf, want, offset);
      if (read !== want || read % 2 !== 0) return undefined;
      let consume = read;
      if (offset + consume < expectedBytes && consume >= 2) {
        const lastUnit = buf.readUInt16LE(consume - 2);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
          consume -= 2;
        }
      }
      if (consume === 0) {
        const pairWant = Math.min(4, expectedBytes - offset);
        const pairRead = readExactBytes(fd, buf, pairWant, offset);
        if (pairRead !== pairWant || pairRead % 2 !== 0) return undefined;
        hash.update(buf.toString('utf16le', 0, pairRead), 'utf8');
        offset += pairRead;
        continue;
      }
      hash.update(buf.toString('utf16le', 0, consume), 'utf8');
      offset += consume;
    }
    return {
      digest: hash.digest(),
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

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
    const bytes = Buffer.alloc((available + 1) * 2);
    const read = readSync(fd, bytes, 0, (available + 1) * 2, from * 2);
    let text = bytes.toString('utf16le', 0, read);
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
  const digests = new WeakMap<RetainedToolResult, CachedDigest>();
  const companionReaders = new Map<string, CompanionReader>();
  const companionAliases = new WeakMap<RetainedToolResult, Map<string, Set<string>>>();
  const sessionToolResults = new Map<string, Set<string>>();
  const sessionModelRequests = new Map<string, Set<string>>();
  let chars = 0;
  let totalBytes = 0;
  const unlinkSafe = (file: string): void => {
    try { rmSync(file, { force: true }); } catch { }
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
    for (const group of companionAliases.get(entry)?.values() ?? []) {
      for (const alias of group) companionReaders.delete(alias);
    }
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
        ) { }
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
      let group = aliases.get(reader.pluginId);
      if (group) {
        for (const alias of [...group]) {
          const existing = companionReaders.get(alias);
          if (!existing || !isCompanionGrantCurrent(existing) || existing.grant !== reader.grant) {
            companionReaders.delete(alias);
            group.delete(alias);
          } else if (existing.isCurrent === reader.isCurrent) {
            companionReaders.set(alias, { ...reader, token });
            group.delete(alias);
            group.add(alias);
            return alias;
          }
        }
      } else {
        group = new Set();
        aliases.set(reader.pluginId, group);
      }
      while (group.size >= MAX_COMPANION_ALIASES_PER_PLUGIN) {
        const oldest = group.values().next().value;
        if (oldest === undefined) break;
        group.delete(oldest);
        companionReaders.delete(oldest);
      }
      let alias: string;
      do { alias = randomBytes(8).toString('hex'); } while (entries.has(alias) || companionReaders.has(alias));
      group.add(alias);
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
    verify(token, expectedSha256, ownerId, budget) {
      if (!SHA256_HEX_RE.test(expectedSha256)) return { status: 'unavailable', chars: 0 };
      const entry = entries.get(token);
      if (!entry || !ownerMatches(entry, ownerId)) return { status: 'unavailable', chars: 0 };
      const entryBytes = entry.chars * 2;
      if (!Number.isSafeInteger(entryBytes) || entryBytes <= 0) return { status: 'unavailable', chars: 0 };
      const expectedBytes = BigInt(entryBytes);
      let cached = digests.get(entry);
      if (cached) {
        try {
          const st = statSync(entry.file, { bigint: true });
          if (!st.isFile() || st.size !== expectedBytes) {
            digests.delete(entry);
            return { status: 'unavailable', chars: 0 };
          }
          if (!matchesCachedStat(cached, st, expectedBytes)) {
            digests.delete(entry);
            cached = undefined;
          }
        } catch {
          digests.delete(entry);
          return { status: 'unavailable', chars: 0 };
        }
      }
      if (!cached) {
        if (budget && budget.uncachedBytes > 0 && budget.uncachedBytes + entryBytes > budget.maxUncachedBytes) {
          return { status: 'deferred', chars: entry.chars };
        }
        cached = hashUtf16LeFileSha256(entry.file, entry.chars);
        if (budget) budget.uncachedBytes += entryBytes;
        if (!cached) return { status: 'unavailable', chars: 0 };
        digests.set(entry, cached);
      }
      const expected = Buffer.from(expectedSha256, 'hex');
      const matched = cached.digest.length === expected.length && timingSafeEqual(cached.digest, expected);
      return { status: matched ? 'match' : 'mismatch', chars: entry.chars };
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

const shared = createToolResultRetention();

export function getToolResultRetention(): ToolResultRetention {
  return shared;
}

export function isTrustedRetentionFile(file: string, token: string, rootDir: string): boolean {
  if (!isAbsolute(file) || !/^[0-9a-f]{16}$/.test(token)) return false;
  if (basename(file) !== `${token}.txt`) return false;
  try {
    const lst = lstatSync(file, { bigint: true });
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    const realFile = realpathSync(file);
    const parent = dirname(realFile);
    if (basename(realFile) !== `${token}.txt`) return false;
    try {
      const realRoot = realpathSync(rootDir);
      const rel = relative(realRoot, realFile);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return true;
    } catch { }
    const parentLst = lstatSync(dirname(file), { bigint: true });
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

function retainLocally(
  sessionId: string,
  event: ToolLifecycleEvent,
  retention: ToolResultRetention,
  rootDir: string,
  ownerId: string,
): ToolLifecycleEvent {
  if (!canRewriteToolResult(event.engine)) return event;
  try {
    return keepLocally(sessionId, event, retention, rootDir, ownerId);
  } catch {
    return event;
  }
}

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
      try { rmSync(file, { force: true }); } catch { }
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
    try { rmSync(file, { force: true }); } catch { }
  }
  return { ...event, result: ready.data, retained: { token, chars: ready.keptText.length } } as ToolLifecycleEvent;
}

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

export function pruneStaleRetentionDirs(
  baseDir: string,
  currentDir?: string,
  now: number = Date.now(),
  isPidAlive: (pid: number) => boolean = isProcessAlive,
): void {
  const currentName = currentDir ? basename(currentDir) : undefined;
  const selfUid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : undefined;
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
      const lst = lstatSync(candidate, { bigint: true });
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      if (selfUid !== undefined && lst.uid !== selfUid) continue;
      const pidMatch = RETENTION_DIR_PID_RE.exec(name);
      if (pidMatch) {
        const pid = Number(pidMatch[1]);
        if (pid === process.pid || isPidAlive(pid)) continue;
      }
      let latestMtimeMs = Number(lst.mtimeMs);
      let children: string[];
      try {
        children = readdirSync(candidate);
      } catch {
        continue;
      }
      let inspectFailed = false;
      for (const child of children) {
        try {
          const childStat = lstatSync(join(candidate, child), { bigint: true });
          const childMtimeMs = Number(childStat.mtimeMs);
          if (childMtimeMs > latestMtimeMs) latestMtimeMs = childMtimeMs;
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
    }
  }
}

export function defaultRetentionRoot(): string {
  if (!processRetentionRoot) {
    const baseDir = tmpdir();
    processRetentionRoot = mkdtempSync(join(baseDir, `${RETENTION_DIR_PREFIX}${process.pid}-`));
    const dir = processRetentionRoot;
    pruneStaleRetentionDirs(baseDir, dir);
    process.once('exit', () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { }
    });
  }
  return processRetentionRoot;
}

export function writeRetainedPayloadFile(rootDir: string, token: string, text: string): string | null {
  if (!/^[0-9a-f]{16}$/.test(token)) return null;
  const file = join(rootDir, token + '.txt');
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    if (!sweptRoots.has(rootDir)) {
      sweptRoots.add(rootDir);
      pruneStaleLatest(rootDir);
    }
    writeFileSync(file, Buffer.from(text, 'utf16le'), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function pruneStaleLatest(dir: string): void {
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (now - Number(statSync(path, { bigint: true }).mtimeMs) > STALE_RETENTION_MS) rmSync(path, { force: true });
    } catch {
    }
  }
}

export function withRetainedToolResults(
  base: ToolLifecycleControl,
  retention: ToolResultRetention = getToolResultRetention(),
  options: { rootDir?: string; readOwnerId?: () => string } = {},
): ToolLifecycleControl {
  const resolveRoot = () => options.rootDir ?? defaultRetentionRoot();
  const readOwnerId = options.readOwnerId ?? activeOwnerScopeKey;
  return {
    enabled: (sessionId, phase) => base.enabled(sessionId, phase),
    resultFilter: base.resultFilter ? sessionId => base.resultFilter!(sessionId) : undefined,
    run: async (sessionId, event, signal) => {
      if (event.phase !== 'result') return base.run(sessionId, event, signal);
      if (!base.enabled(sessionId, 'result')) return base.run(sessionId, event, signal);
      const filter = base.resultFilter?.(sessionId);
      const rootDir = resolveRoot();
      const ownerId = readOwnerId();
      const transfer = readRetainedTransfer(event as ToolLifecycleEvent & { retained?: unknown }, rootDir);
      if (!transfer) {
        if (!toolResultLengthMatches(toolResultTextLength(event.engine, event.result), filter)) return {};
        return base.run(sessionId, retainLocally(sessionId, event, retention, rootDir, ownerId), signal);
      }
      let chars = transfer.retained.chars;
      try { chars = Number(statSync(transfer.file, { bigint: true }).size) / 2; } catch { }
      if (!toolResultLengthMatches(chars, filter)) {
        try { rmSync(transfer.file, { force: true }); } catch { }
        return {};
      }
      const stored = retention.put(transfer.retained.token, {
        sessionId,
        toolUseId: event.toolCallId,
        file: transfer.file,
        chars,
        ownerId,
        point: 'did-tool-result',
      });
      if (!stored && !retention.meta(transfer.retained.token)) {
        try { rmSync(transfer.file, { force: true }); } catch { }
      }
      return base.run(sessionId, { ...event, retained: transfer.retained } as ToolLifecycleEvent, signal);
    },
  };
}
