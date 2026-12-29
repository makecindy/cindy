import { constants, type Dirent, promises as fs } from 'node:fs';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';

import { createConsoleLogger, type Logger } from '../../interfaces/logger.js';

export const WORKSPACE_IGNORE_FILE_NAMES = ['.gitignore', '.p4ignore', '.ignore'] as const;

const MAX_IGNORE_FILE_BYTES = 256 * 1024;
const IGNORE_FILE_CACHE_MAX_ENTRIES = 256;
const COMPILED_MATCHER_CACHE_MAX_ENTRIES = 256;
const FAILURE_LOG_THROTTLE_MAX_ENTRIES = 256;
const FAILURE_LOG_THROTTLE_MS = 60_000;
const IGNORE_CASE_DEFAULT = process.platform === 'win32' || process.platform === 'darwin';

const EXPECTED_MISSING_FS_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
const KNOWN_FS_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENFILE',
  'ENAMETOOLONG',
  'ENOMEM',
  'EBADF',
  'EBUSY',
  'EAGAIN',
  'EWOULDBLOCK',
]);

export type WorkspaceIgnoreFailureStage =
  | 'lstat'
  | 'open'
  | 'stat'
  | 'verify'
  | 'read'
  | 'close'
  | 'parse';

interface CachedIgnoreFile {
  stamp: string;
  content: string;
}

export interface DirectoryIgnoreScope {
  prefix: string;
  matcher: Ignore;
}

export type IgnoreDecision = 'ignored' | 'unignored' | 'none';

export interface LoadDirectoryIgnoreOptions {
  assertDirectory?: (dir: string) => Promise<void>;
  signal?: AbortSignal;
  current?: () => void;
  ignoreCase?: boolean;
  logger?: Pick<Logger, 'warn'>;
  now?: () => number;
}

export type LoadDirectoryIgnoreResult =
  | { ok: true; scope: DirectoryIgnoreScope | null }
  | { ok: false };

const defaultLogger = createConsoleLogger('workspace-ignore');
const ignoreFileCache = new Map<string, CachedIgnoreFile>();
const compiledMatcherCache = new Map<string, Ignore>();
const failureLogThrottle = new Map<string, number>();

function statStamp(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function normalizeIgnoreContent(raw: string, truncated: boolean): string {
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const body = truncated
    ? (() => {
      const lastNewline = withoutBom.lastIndexOf('\n');
      return lastNewline >= 0 ? withoutBom.slice(0, lastNewline) : '';
    })()
    : withoutBom;
  return body.normalize('NFC');
}

function setLruEntry<T>(cache: Map<string, T>, key: string, value: T, maxEntries: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    cache.delete(cache.keys().next().value!);
  }
}

function extractFsErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

function isExpectedMissingOrCancelError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  const code = extractFsErrorCode(error);
  return code !== undefined && EXPECTED_MISSING_FS_CODES.has(code);
}

function toControlledDiagnosticCode(stage: WorkspaceIgnoreFailureStage, error: unknown): string {
  if (stage === 'parse') return 'IGNORE_PARSE_FAILED';
  const code = extractFsErrorCode(error);
  if (code !== undefined && KNOWN_FS_DIAGNOSTIC_CODES.has(code)) return code;
  return 'FS_UNEXPECTED_ERROR';
}

function reportUnexpectedIgnoreFailure(
  filePath: string,
  stage: WorkspaceIgnoreFailureStage,
  error: unknown,
  opts?: LoadDirectoryIgnoreOptions,
): void {
  if (stage !== 'parse' && isExpectedMissingOrCancelError(error)) return;
  const code = toControlledDiagnosticCode(stage, error);
  const now = (opts?.now ?? Date.now)();
  const throttleKey = `${filePath}\0${stage}\0${code}`;
  const previous = failureLogThrottle.get(throttleKey);
  if (previous !== undefined && now - previous < FAILURE_LOG_THROTTLE_MS) return;
  setLruEntry(failureLogThrottle, throttleKey, now, FAILURE_LOG_THROTTLE_MAX_ENTRIES);
  (opts?.logger ?? defaultLogger).warn('workspace ignore file fallback', {
    operation: 'workspace-ignore',
    stage,
    code,
  });
}

function clearFileFailureThrottle(filePath: string): void {
  const prefix = `${filePath}\0`;
  for (const key of failureLogThrottle.keys()) {
    if (key.startsWith(prefix)) failureLogThrottle.delete(key);
  }
}

async function checkSafeDirectory(
  dir: string,
  opts?: LoadDirectoryIgnoreOptions,
): Promise<boolean> {
  opts?.signal?.throwIfAborted();
  opts?.current?.();
  if (!opts?.assertDirectory) return true;
  try {
    await opts.assertDirectory(dir);
  } catch {
    opts.signal?.throwIfAborted();
    opts.current?.();
    return false;
  }
  opts.signal?.throwIfAborted();
  opts.current?.();
  return true;
}

async function readSafeIgnoreFile(
  dir: string,
  filePath: string,
  opts?: LoadDirectoryIgnoreOptions,
): Promise<{ status: 'ok'; stamp: string; content: string } | { status: 'missing' } | { status: 'unsafe' }> {
  if (!(await checkSafeDirectory(dir, opts))) return { status: 'unsafe' };

  let probe: import('node:fs').BigIntStats;
  try {
    probe = await fs.lstat(filePath, { bigint: true });
  } catch (error) {
    opts?.signal?.throwIfAborted();
    reportUnexpectedIgnoreFailure(filePath, 'lstat', error, opts);
    return { status: 'missing' };
  }
  if (!probe.isFile()) return { status: 'missing' };

  const probeStamp = statStamp(probe);
  const cached = ignoreFileCache.get(filePath);
  if (cached && cached.stamp === probeStamp) {
    if (!(await checkSafeDirectory(dir, opts))) return { status: 'unsafe' };
    setLruEntry(ignoreFileCache, filePath, cached, IGNORE_FILE_CACHE_MAX_ENTRIES);
    clearFileFailureThrottle(filePath);
    return { status: 'ok', stamp: cached.stamp, content: cached.content };
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    opts?.signal?.throwIfAborted();
    reportUnexpectedIgnoreFailure(filePath, 'open', error, opts);
    return { status: 'missing' };
  }

  try {
    let actual: import('node:fs').BigIntStats;
    try {
      actual = await handle.stat({ bigint: true });
    } catch (error) {
      opts?.signal?.throwIfAborted();
      reportUnexpectedIgnoreFailure(filePath, 'stat', error, opts);
      return { status: 'missing' };
    }
    if (!actual.isFile()) return { status: 'missing' };
    if (!(await checkSafeDirectory(dir, opts))) return { status: 'unsafe' };

    let expected: import('node:fs').BigIntStats;
    try {
      expected = await fs.lstat(filePath, { bigint: true });
    } catch (error) {
      opts?.signal?.throwIfAborted();
      reportUnexpectedIgnoreFailure(filePath, 'verify', error, opts);
      return { status: 'missing' };
    }
    if (!expected.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      return { status: 'missing' };
    }

    const truncated = actual.size > BigInt(MAX_IGNORE_FILE_BYTES);
    const bytesToRead = truncated ? MAX_IGNORE_FILE_BYTES : Number(actual.size);
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let offset = 0;
    try {
      while (offset < bytesToRead) {
        const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
    } catch (error) {
      opts?.signal?.throwIfAborted();
      reportUnexpectedIgnoreFailure(filePath, 'read', error, opts);
      return { status: 'missing' };
    }

    if (!(await checkSafeDirectory(dir, opts))) return { status: 'unsafe' };

    const stamp = statStamp(actual);
    const content = normalizeIgnoreContent(buffer.toString('utf8', 0, offset), truncated);
    setLruEntry(ignoreFileCache, filePath, { stamp, content }, IGNORE_FILE_CACHE_MAX_ENTRIES);
    clearFileFailureThrottle(filePath);
    return { status: 'ok', stamp, content };
  } finally {
    try {
      await handle.close();
    } catch (error) {
      reportUnexpectedIgnoreFailure(filePath, 'close', error, opts);
    }
  }
}

export function findPresentIgnoreFiles(entries: readonly Dirent[]): string[] {
  let presentSet: Set<string> | null = null;
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (
      ent.name === '.gitignore'
      || ent.name === '.p4ignore'
      || ent.name === '.ignore'
    ) {
      if (!presentSet) presentSet = new Set();
      presentSet.add(ent.name);
    }
  }
  if (!presentSet) return [];
  return WORKSPACE_IGNORE_FILE_NAMES.filter((name) => presentSet!.has(name));
}

export async function loadDirectoryIgnoreScope(
  dir: string,
  prefix: string,
  fileNames: readonly string[],
  opts?: LoadDirectoryIgnoreOptions,
): Promise<LoadDirectoryIgnoreResult> {
  if (fileNames.length === 0) return { ok: true, scope: null };

  const loaded: Array<{ filePath: string; stamp: string; content: string }> = [];
  for (const name of fileNames) {
    const filePath = path.join(dir, name);
    const res = await readSafeIgnoreFile(dir, filePath, opts);
    if (res.status === 'unsafe') return { ok: false };
    if (res.status === 'ok' && res.content.trim().length > 0) {
      loaded.push({ filePath, stamp: res.stamp, content: res.content });
    }
  }
  if (loaded.length === 0) return { ok: true, scope: null };

  const ignoreCase = opts?.ignoreCase ?? IGNORE_CASE_DEFAULT;
  const cacheKey = `${ignoreCase ? '1' : '0'}\0${loaded.map((item) => `${item.filePath}=${item.stamp}`).join('\0')}`;
  const cachedMatcher = compiledMatcherCache.get(cacheKey);
  if (cachedMatcher) {
    setLruEntry(compiledMatcherCache, cacheKey, cachedMatcher, COMPILED_MATCHER_CACHE_MAX_ENTRIES);
    return { ok: true, scope: { prefix, matcher: cachedMatcher } };
  }

  const matcher = ignore({ ignoreCase });
  let addedAny = false;
  for (const item of loaded) {
    try {
      matcher.add(item.content);
      addedAny = true;
    } catch (error) {
      reportUnexpectedIgnoreFailure(item.filePath, 'parse', error, opts);
    }
  }
  if (!addedAny) return { ok: true, scope: null };

  setLruEntry(compiledMatcherCache, cacheKey, matcher, COMPILED_MATCHER_CACHE_MAX_ENTRIES);
  return { ok: true, scope: { prefix, matcher } };
}

function testScopeMatcher(matcher: Ignore, candidate: string): IgnoreDecision {
  if (!ignore.isPathValid(candidate)) return 'none';
  const verdict = matcher.test(candidate);
  if (verdict.ignored) return 'ignored';
  if (verdict.unignored) return 'unignored';
  return 'none';
}

export function evaluateDirectoryIgnoreScopes(
  scopes: readonly DirectoryIgnoreScope[],
  relPath: string,
  isDir: boolean,
): IgnoreDecision {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const scope = scopes[i]!;
    const scopedRel = scope.prefix ? relPath.slice(scope.prefix.length) : relPath;
    const candidate = (isDir ? `${scopedRel}/` : scopedRel).normalize('NFC');
    const decision = testScopeMatcher(scope.matcher, candidate);
    if (decision !== 'none') return decision;
  }
  return 'none';
}

export function __clearWorkspaceIgnoreCacheForTesting(): void {
  ignoreFileCache.clear();
  compiledMatcherCache.clear();
  failureLogThrottle.clear();
}
