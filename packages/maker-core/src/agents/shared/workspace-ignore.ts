import { constants, type Dirent, promises as fs } from 'node:fs';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';

export const WORKSPACE_IGNORE_FILE_NAMES = ['.gitignore', '.p4ignore', '.ignore'] as const;

const MAX_IGNORE_FILE_BYTES = 256 * 1024;
const IGNORE_FILE_CACHE_MAX_ENTRIES = 256;
const COMPILED_MATCHER_CACHE_MAX_ENTRIES = 256;
const IGNORE_CASE_DEFAULT = process.platform === 'win32' || process.platform === 'darwin';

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
}

export type LoadDirectoryIgnoreResult =
  | { ok: true; scope: DirectoryIgnoreScope | null }
  | { ok: false };

const ignoreFileCache = new Map<string, CachedIgnoreFile>();
const compiledMatcherCache = new Map<string, Ignore>();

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
  if (!truncated) return withoutBom;
  const lastNewline = withoutBom.lastIndexOf('\n');
  return lastNewline >= 0 ? withoutBom.slice(0, lastNewline) : '';
}

function setLruEntry<T>(cache: Map<string, T>, key: string, value: T, maxEntries: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    cache.delete(cache.keys().next().value!);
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
  } catch {
    opts?.signal?.throwIfAborted();
    return { status: 'missing' };
  }
  if (!probe.isFile()) return { status: 'missing' };

  const probeStamp = statStamp(probe);
  const cached = ignoreFileCache.get(filePath);
  if (cached && cached.stamp === probeStamp) {
    if (!(await checkSafeDirectory(dir, opts))) return { status: 'unsafe' };
    setLruEntry(ignoreFileCache, filePath, cached, IGNORE_FILE_CACHE_MAX_ENTRIES);
    return { status: 'ok', stamp: cached.stamp, content: cached.content };
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    opts?.signal?.throwIfAborted();
    return { status: 'missing' };
  }

  try {
    const actual = await handle.stat({ bigint: true });
    if (!actual.isFile()) return { status: 'missing' };
    if (!(await checkSafeDirectory(dir, opts))) return { status: 'unsafe' };

    let expected: import('node:fs').BigIntStats;
    try {
      expected = await fs.lstat(filePath, { bigint: true });
    } catch {
      opts?.signal?.throwIfAborted();
      return { status: 'missing' };
    }
    if (!expected.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      return { status: 'missing' };
    }

    const truncated = actual.size > BigInt(MAX_IGNORE_FILE_BYTES);
    const bytesToRead = truncated ? MAX_IGNORE_FILE_BYTES : Number(actual.size);
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let offset = 0;
    while (offset < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    if (!(await checkSafeDirectory(dir, opts))) return { status: 'unsafe' };

    const stamp = statStamp(actual);
    const content = normalizeIgnoreContent(buffer.toString('utf8', 0, offset), truncated);
    setLruEntry(ignoreFileCache, filePath, { stamp, content }, IGNORE_FILE_CACHE_MAX_ENTRIES);
    return { status: 'ok', stamp, content };
  } catch {
    opts?.signal?.throwIfAborted();
    return { status: 'missing' };
  } finally {
    await handle.close().catch(() => {});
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
    } catch {
      continue;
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
    const candidate = isDir ? `${scopedRel}/` : scopedRel;
    const direct = testScopeMatcher(scope.matcher, candidate);
    if (direct !== 'none') return direct;
    const normalized = candidate.normalize('NFC');
    if (normalized !== candidate) {
      const normalizedDecision = testScopeMatcher(scope.matcher, normalized);
      if (normalizedDecision !== 'none') return normalizedDecision;
    }
  }
  return 'none';
}

export function __clearWorkspaceIgnoreCacheForTesting(): void {
  ignoreFileCache.clear();
  compiledMatcherCache.clear();
}
