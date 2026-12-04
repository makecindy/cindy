/**
 * pathResolver
 * ---------------------------------------------------------------------------
 * markdown-monorepo-resolve: server-side smart path resolver.
 *
 * Why this exists:
 *   In a pnpm monorepo, AI-generated markdown / chat content frequently
 *   writes paths like `src/App.tsx` meaning `apps/desktop/src/App.tsx`,
 *   while session.workingDir holds the workspace root. A naive
 *   `path.join(cwd, href)` produces a non-existent path and the in-app
 *   preview just shows "file not found".
 *
 * Strategy:
 *   1. Absolute href → stat directly.
 *   2. Direct join `cwd/href` → stat.
 *   3. BFS the workspace looking for files whose absolute path ends with
 *      `/<href>` (path-suffix match). Bounded by maxDepth + maxCandidates.
 *
 * Pure module: no Electron / IPC imports — depends only on `node:fs`,
 * `node:os` and `node:path` so it can be unit-tested against a real tmp
 * directory tree. The host (main/index.ts) injects `isPathAllowed` as
 * defence-in-depth, and may inject `homeDir` (defaults to os.homedir()).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MANAGED_WORKTREE_DIR_NAMES } from '../shared/managedWorktreePaths';
import { stripWindowsDriveUriSlash } from '../shared/pathText';
import { isWindowsPathLike } from '../shared/workingDir';

export type ResolvePathStatus = 'unique' | 'multiple' | 'none';

export interface ResolvePathResult {
  status: ResolvePathStatus;
  candidates: string[];
  /** unique 命中时的目标类型;目录 chip(点击定位侧边栏文件浏览器)靠它区分。
   *  BFS 只搜文件,故 multiple 恒为文件、不带此字段。缺省按 file 理解。 */
  kind?: 'file' | 'directory';
}

export interface ResolveOptions {
  /** Explicit user retry: bypass the shared TTL entry and replace it with a fresh result. */
  refresh?: boolean;
  /** Optional path-allowlist guard, applied to every candidate. */
  isPathAllowed?: (absPath: string) => boolean;
  /** Stop BFS after this many file matches. Default 10. */
  maxCandidates?: number;
  /** Cap BFS depth to keep CPU bounded. Default 8. */
  maxDepth?: number;
  /** Cap total directories scanned per BFS walk to bound CPU/I/O on huge trees. Default 4000. */
  maxDirs?: number;
  /** Cap wall-clock duration (ms) per BFS walk. Default 300. */
  timeBudgetMs?: number;
  /** Directory names to skip during BFS. Defaults to DEFAULT_IGNORE_DIRS. */
  ignoreDirs?: ReadonlySet<string>;
  /** Home dir used to expand a leading `~`. Defaults to os.homedir(); injected in tests. */
  homeDir?: string;
}

const DEFAULT_MAX_CANDIDATES = 10;
const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_DIRS = 4_000;
const DEFAULT_TIME_BUDGET_MS = 300;
/**
 * Cap concurrent BFS walks across all workspaces so libuv's default 4-thread
 * pool keeps spare threads for IPC, SQLite, and file reads.
 */
const MAX_CONCURRENT_BFS = 2;

/** Ignore dirs known to be heavy or irrelevant for source-file lookups. */
export const DEFAULT_IGNORE_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.svn',
  '.hg',
  ...MANAGED_WORKTREE_DIR_NAMES,
  '.worktrees',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  '.cache',
  '.vscode',
  '.vscode-test',
  '.vs',
  '.idea',
  'coverage',
  '.sivi',
  '.cursor',
  'build',
  'dist',
  'out',
  'target',
  'obj',
  'Obj',
  '.next',
  '.turbo',
  '.vite',
  '.pnpm-store',
  '.gradle',
  'Pods',
  'DerivedData',
  // Unity / game-engine generated caches that routinely hold tens of thousands of dirs.
  'Library',
  'Temp',
  'Logs',
  'UserSettings',
  'AssetDepotOutput',
  'ChuangXiangEditorCache',
]);

/**
 * VCS internals and managed worktree containers must never be descended into
 * by BFS even if an href mentions them; direct-join (Path 2) still resolves
 * explicit relative paths into them without scanning sibling worktrees.
 */
const NEVER_ENTER_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  ...MANAGED_WORKTREE_DIR_NAMES,
]);

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * `\\host\share\...` names a share on another machine (it is also what a
 * `file://host/share/...` link resolves to). Only a Windows owner can open it;
 * elsewhere Node sees a relative path, and joining it onto the workspace plus
 * the suffix BFS would open an unrelated local `host/share/...` file.
 */
function isUnreachableUncPath(probe: string): boolean {
  return /^\\\\[^\\]/.test(probe) && !path.isAbsolute(probe);
}

function pathSegments(value: string): string[] {
  return value.split(/[\\/]+/);
}

/** Decode href filename characters once without introducing path or URL syntax. */
export function safeDecodeHrefForLookup(value: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }

  // Decoding is for filename characters such as spaces/CJK only. Do not let a
  // percent-encoded segment become path syntax like "../" or Windows "\..\".
  const separatorChanged =
    (decoded.match(/\//g) ?? []).length !== (value.match(/\//g) ?? []).length ||
    (decoded.match(/\\/g) ?? []).length !== (value.match(/\\/g) ?? []).length;
  if (separatorChanged && !path.win32.isAbsolute(decoded)) return null;
  if (URL_SCHEME_RE.test(decoded)) return null;
  const beforeSegments = pathSegments(value);
  const afterSegments = pathSegments(decoded);
  if (afterSegments.some((segment, index) => segment === '..' && beforeSegments[index] !== '..')) {
    return null;
  }
  return decoded;
}

export const _pathResolverTesting = {
  safeDecodeHrefForLookup,
};

/**
 * Expand a leading `~` (current user's home) so the resolver's "absolute →
 * stat" fast path can find files written in shell-home form (`~/Desktop/1.txt`,
 * common in macOS/Linux chat output where `~` is a shell convention).
 *
 * Strictly additive — only three current-user forms are touched:
 *   - `~`        → homeDir
 *   - `~/x`      → homeDir + /x
 *   - `~\x`      → homeDir + \x   (Windows agent output)
 * Everything else is returned byte-for-byte:
 *   - `~otheruser/x` is NOT expanded (needs the system user table; rare) — it
 *     stays a non-absolute string and resolves exactly as before.
 *   - any input not starting with `~` (ordinary prose, relative/absolute paths)
 *     is returned verbatim, so existing classification is never altered.
 *
 * Uses `path.join`, so separators / `.`/`..` are normalized per platform.
 */
function expandTilde(p: string, homeDir: string): string {
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

function normalizeForSuffix(p: string): string {
  // Unify separators so the suffix test works cross-platform; lowercase on
  // win32 to mirror the case-insensitive policy that filesystem matching
  // uses on Windows. Linux/macOS keep their case-sensitive comparison.
  const slashed = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * Ignored directories that a lookup names on its own path. `renders/out/clip.mp4`
 * can only be found by entering an `out` directory, so the ignore list must not
 * hide it. Entries are `<parent>/<ignored>` pairs: only the `out` under a
 * `renders` directory opens, every other `out` (build output elsewhere) is still
 * skipped. An ignored name in the first segment stays ignored, since allowing it
 * would open every same-named directory in the tree.
 */
function namedIgnoredDirs(hrefs: readonly string[], ignoreDirs: ReadonlySet<string>): Set<string> {
  const named = new Set<string>();
  for (const href of hrefs) {
    const segments = normalizeForSuffix(href).split('/').filter(Boolean);
    for (let i = 1; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (ignoreDirs.has(seg) && !NEVER_ENTER_IGNORED_DIRS.has(seg)) {
        named.add(`${segments[i - 1]}/${seg}`);
      }
    }
  }
  return named;
}

function normalizedIgnoredDirs(ignoreDirs: ReadonlySet<string>): ReadonlySet<string> {
  return process.platform === 'win32'
    ? new Set([...ignoreDirs].map((name) => name.toLowerCase()))
    : ignoreDirs;
}

function ignoredDirPair(parent: string, name: string): string {
  return `${normalizeForSuffix(path.basename(parent))}/${normalizeForSuffix(name)}`;
}

function skipsDirectory(
  parent: string,
  name: string,
  ignoreDirs: ReadonlySet<string>,
  named: ReadonlySet<string>,
): boolean {
  if (!ignoreDirs.has(normalizeForSuffix(name))) return false;
  if (NEVER_ENTER_IGNORED_DIRS.has(normalizeForSuffix(name))) return true;
  return !named.has(ignoredDirPair(parent, name));
}

function normalizeWorkdirKey(workingDir: string): string {
  const resolved = path.resolve(workingDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function areResolveOptionsCompatible(a: ResolveOptions, b: ResolveOptions): boolean {
  return (
    (a.maxCandidates ?? DEFAULT_MAX_CANDIDATES) === (b.maxCandidates ?? DEFAULT_MAX_CANDIDATES) &&
    (a.maxDepth ?? DEFAULT_MAX_DEPTH) === (b.maxDepth ?? DEFAULT_MAX_DEPTH) &&
    (a.maxDirs ?? DEFAULT_MAX_DIRS) === (b.maxDirs ?? DEFAULT_MAX_DIRS) &&
    (a.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS) === (b.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS) &&
    (a.ignoreDirs ?? DEFAULT_IGNORE_DIRS) === (b.ignoreDirs ?? DEFAULT_IGNORE_DIRS) &&
    a.isPathAllowed === b.isPathAllowed &&
    a.homeDir === b.homeDir
  );
}

/**
 * BFS-walk `root` looking for files whose absolute path ends with `/<href>`.
 * Stops when `maxCandidates` matches are found, the queue empties, or
 * `maxDirs` / `timeBudgetMs` is reached.
 *
 * Exported separately so tests can drive the sync BFS without the upstream
 * stat-then-fallback flow getting in the way. Production resolvers use the
 * async `bfsFindManyBySuffix` path so the main thread never blocks on
 * `readdirSync`.
 */
export function bfsFindBySuffix(
  root: string,
  href: string,
  options: ResolveOptions = {},
): string[] {
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxDirs = options.maxDirs ?? DEFAULT_MAX_DIRS;
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const ignoreDirs = options.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
  const normalizedIgnoreDirs = normalizedIgnoredDirs(ignoreDirs);
  const isPathAllowed = options.isPathAllowed ?? (() => true);

  const suffix = '/' + normalizeForSuffix(href).replace(/^\/+/, '');
  const named = namedIgnoredDirs([href], normalizedIgnoreDirs);
  const out: string[] = [];
  const deadline = performance.now() + timeBudgetMs;
  // Depth-tagged queue so we can cut off at maxDepth without recursion.
  const queue: Array<{ dir: string; depth: number } | undefined> = [{ dir: root, depth: 0 }];
  let dirsScanned = 0;

  for (let cursor = 0; cursor < queue.length && out.length < maxCandidates; cursor++) {
    if (
      dirsScanned >= maxDirs ||
      timeBudgetMs <= 0 ||
      (dirsScanned > 0 && performance.now() >= deadline)
    ) {
      break;
    }
    dirsScanned++;
    const { dir, depth } = queue[cursor]!;
    queue[cursor] = undefined;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.length >= maxCandidates) break;
      if (ent.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (skipsDirectory(dir, ent.name, normalizedIgnoreDirs, named)) continue;
        if (queue.length <= maxDirs) {
          queue.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
        }
      } else if (ent.isFile()) {
        const abs = path.join(dir, ent.name);
        if (normalizeForSuffix(abs).endsWith(suffix) && isPathAllowed(abs)) {
          out.push(abs);
        }
      }
    }
  }
  return out;
}

// ── Global + per-workspace BFS concurrency scheduler ─────────────────────
// Caps total in-flight walks across workspaces (`MAX_CONCURRENT_BFS`) so
// libuv's thread pool retains headroom for IPC/SQLite, serializes walks per
// workspace, and coalesces compatible concurrent misses into one pass.

interface BfsOutcome {
  budgetExceeded: boolean;
  exhausted: boolean;
}

interface PendingBfsWaiter {
  hrefs: readonly string[];
  resolve: (value: Map<string, string[]>) => void;
  reject: (err: unknown) => void;
  outcome?: BfsOutcome;
}

interface PendingBfsBatch {
  root: string;
  options: ResolveOptions;
  hrefs: Set<string>;
  waiters: PendingBfsWaiter[];
}

interface DirBfsState {
  active: boolean;
  queue: PendingBfsBatch[];
}

const dirBfsStates = new Map<string, DirBfsState>();
let activeBfsCount = 0;
const globalBfsWaiters: Array<() => void> = [];

function acquireGlobalBfsSlot(): Promise<void> | null {
  if (activeBfsCount < MAX_CONCURRENT_BFS) {
    activeBfsCount++;
    return null;
  }
  return new Promise<void>((resolve) => globalBfsWaiters.push(resolve));
}

function releaseGlobalBfsSlot(): void {
  const next = globalBfsWaiters.shift();
  if (next) {
    next();
  } else {
    activeBfsCount--;
  }
}

function scheduleNextDirBatch(dirKey: string, dirState: DirBfsState): void {
  const nextBatch = dirState.queue.shift();
  if (!nextBatch) {
    dirState.active = false;
    dirBfsStates.delete(dirKey);
    return;
  }
  const batchOutcome: BfsOutcome = { budgetExceeded: false, exhausted: false };
  void executeScheduledBfsWalk(
    dirKey,
    dirState,
    nextBatch.root,
    [...nextBatch.hrefs],
    nextBatch.options,
    batchOutcome,
  ).then(
    (found) => {
      for (const waiter of nextBatch.waiters) {
        if (waiter.outcome) {
          waiter.outcome.budgetExceeded = batchOutcome.budgetExceeded;
          waiter.outcome.exhausted = batchOutcome.exhausted;
        }
        const slice = new Map<string, string[]>();
        for (const href of waiter.hrefs) {
          slice.set(href, [...(found.get(href) ?? [])]);
        }
        waiter.resolve(slice);
      }
    },
    (err) => {
      for (const waiter of nextBatch.waiters) waiter.reject(err);
    },
  );
}

async function executeScheduledBfsWalk(
  dirKey: string,
  dirState: DirBfsState,
  root: string,
  hrefs: readonly string[],
  options: ResolveOptions,
  outcome?: BfsOutcome,
): Promise<Map<string, string[]>> {
  const waitSlot = acquireGlobalBfsSlot();
  if (waitSlot) await waitSlot;
  try {
    const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    const maxDirs = options.maxDirs ?? DEFAULT_MAX_DIRS;
    const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
    const ignoreDirs = options.ignoreDirs ?? DEFAULT_IGNORE_DIRS;
    const normalizedIgnoreDirs = normalizedIgnoredDirs(ignoreDirs);
    const isPathAllowed = options.isPathAllowed ?? (() => true);

    // One bucket per unique href; suffix precomputed for the endsWith test.
    // `named` stays per href: the walk enters an ignored directory any href
    // names, but only that href may match files under it, so every bucket ends
    // up with what `bfsFindBySuffix` would return for its href alone.
    type Bucket = { suffix: string; named: Set<string>; out: string[] };
    const buckets = new Map<string, Bucket>();
    for (const href of hrefs) {
      if (buckets.has(href)) continue;
      buckets.set(href, {
        suffix: '/' + normalizeForSuffix(href).replace(/^\/+/, ''),
        named: namedIgnoredDirs([href], normalizedIgnoreDirs),
        out: [],
      });
    }
    const result = new Map<string, string[]>();
    for (const [href, bucket] of buckets) result.set(href, bucket.out);
    const byBasename = new Map<string, Bucket[]>();
    for (const bucket of buckets.values()) {
      const basename = bucket.suffix.slice(bucket.suffix.lastIndexOf('/') + 1);
      const matching = byBasename.get(basename) ?? [];
      matching.push(bucket);
      byBasename.set(basename, matching);
    }
    const enterable = new Set<string>();
    for (const bucket of buckets.values()) {
      for (const pair of bucket.named) enterable.add(pair);
    }

    const allFull = (): boolean => {
      for (const bucket of buckets.values()) {
        if (bucket.out.length < maxCandidates) return false;
      }
      return true;
    };

    const deadline = performance.now() + timeBudgetMs;
    // Depth-tagged queue so we can cut off at maxDepth without recursion.
    // `crossed` lists the ignored directories entered on the way down.
    const queue: Array<{ dir: string; depth: number; crossed: readonly string[] } | undefined> = [
      { dir: root, depth: 0, crossed: [] },
    ];
    let visited = 0;
    let dirsScanned = 0;
    let budgetExceeded = false;
    let stoppedByAllFull = false;

    walk: for (let cursor = 0; cursor < queue.length; cursor++) {
      if (allFull()) {
        stoppedByAllFull = true;
        break walk;
      }
      if (
        dirsScanned >= maxDirs ||
        timeBudgetMs <= 0 ||
        (dirsScanned > 0 && performance.now() >= deadline)
      ) {
        budgetExceeded = true;
        break walk;
      }
      dirsScanned++;
      const { dir, depth, crossed } = queue[cursor]!;
      // Release consumed paths without shifting the pending breadth-first queue.
      queue[cursor] = undefined;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        // A single very wide directory also needs to leave room for main IPC.
        if (++visited % 512 === 0) {
          if (performance.now() >= deadline) {
            budgetExceeded = true;
            break walk;
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (ent.isDirectory()) {
          if (depth >= maxDepth) continue;
          if (skipsDirectory(dir, ent.name, normalizedIgnoreDirs, enterable)) continue;
          if (queue.length <= maxDirs) {
            queue.push({
              dir: path.join(dir, ent.name),
              depth: depth + 1,
              crossed: normalizedIgnoreDirs.has(normalizeForSuffix(ent.name))
                ? [...crossed, ignoredDirPair(dir, ent.name)]
                : crossed,
            });
          }
        } else if (ent.isFile()) {
          const matching = byBasename.get(normalizeForSuffix(ent.name));
          if (!matching) continue;
          const abs = path.join(dir, ent.name);
          const norm = normalizeForSuffix(abs);
          for (const bucket of matching) {
            if (bucket.out.length >= maxCandidates) continue;
            if (!crossed.every((pair) => bucket.named.has(pair))) continue;
            if (norm.endsWith(bucket.suffix) && isPathAllowed(abs)) {
              bucket.out.push(abs);
              // No later entry can change any bucket once every candidate limit
              // is reached. Do not process the rest of a wide directory or yield.
              if (bucket.out.length >= maxCandidates && allFull()) {
                stoppedByAllFull = true;
                break walk;
              }
            }
          }
        }
      }
    }

    if (outcome) {
      outcome.budgetExceeded = budgetExceeded;
      outcome.exhausted = !budgetExceeded && !stoppedByAllFull;
    }
    return result;
  } finally {
    releaseGlobalBfsSlot();
    scheduleNextDirBatch(dirKey, dirState);
  }
}

function scheduleBfsWalk(
  root: string,
  hrefs: readonly string[],
  options: ResolveOptions = {},
  outcome?: BfsOutcome,
): Promise<Map<string, string[]>> {
  if (hrefs.length === 0) return Promise.resolve(new Map());
  const dirKey = normalizeWorkdirKey(root);
  const existing = dirBfsStates.get(dirKey);
  if (!existing || !existing.active) {
    const dirState: DirBfsState = { active: true, queue: [] };
    dirBfsStates.set(dirKey, dirState);
    return executeScheduledBfsWalk(dirKey, dirState, root, hrefs, options, outcome);
  }
  return new Promise<Map<string, string[]>>((resolve, reject) => {
    const waiter: PendingBfsWaiter = { hrefs, resolve, reject, outcome };
    const tail = existing.queue[existing.queue.length - 1];
    if (tail && areResolveOptionsCompatible(tail.options, options)) {
      for (const href of hrefs) tail.hrefs.add(href);
      tail.waiters.push(waiter);
    } else {
      existing.queue.push({
        root,
        options,
        hrefs: new Set(hrefs),
        waiters: [waiter],
      });
    }
  });
}

// ── LRU + TTL cache, in-flight dedup & oversized-workspace cooldown ──────
// Module-scoped state shared across the IPC handlers' lifetime. All maps are
// strictly bounded and cleared by `_clearResolveCache()` in tests.

const CACHE_TTL_MS = 30_000;
const CACHE_CAP = 1_000;
const OVERSIZED_REVALIDATE_COOLDOWN_MS = 30_000;
const OVERSIZED_WORKDIR_CAP = 200;

interface CacheEntry {
  result: ResolvePathResult;
  expireAt: number;
}

interface InFlightEntry {
  promise: Promise<Record<string, ResolvePathResult>>;
  options: ResolveOptions;
}

const cache = new Map<string, CacheEntry>();
const oversizedWorkdirCooldownUntil = new Map<string, number>();
const inFlightLookups = new Map<string, InFlightEntry>();

function makeCacheKey(workingDir: string, href: string): string {
  return `${workingDir}::${href}`;
}

function setCacheEntry(key: string, result: ResolvePathResult, expireAt: number): void {
  if (cache.has(key)) cache.delete(key);
  while (cache.size >= CACHE_CAP) {
    const firstKey = cache.keys().next().value;
    if (firstKey === undefined) break;
    cache.delete(firstKey);
  }
  cache.set(key, { result, expireAt });
}

function markWorkdirOversized(workingDir: string, now: number): void {
  const dirKey = normalizeWorkdirKey(workingDir);
  if (oversizedWorkdirCooldownUntil.has(dirKey)) oversizedWorkdirCooldownUntil.delete(dirKey);
  while (oversizedWorkdirCooldownUntil.size >= OVERSIZED_WORKDIR_CAP) {
    const firstKey = oversizedWorkdirCooldownUntil.keys().next().value;
    if (firstKey === undefined) break;
    oversizedWorkdirCooldownUntil.delete(firstKey);
  }
  oversizedWorkdirCooldownUntil.set(dirKey, now + OVERSIZED_REVALIDATE_COOLDOWN_MS);
}

function clearWorkdirOversized(workingDir: string): void {
  oversizedWorkdirCooldownUntil.delete(normalizeWorkdirKey(workingDir));
}

function isWorkdirInOversizedCooldown(workingDir: string, now: number): boolean {
  const dirKey = normalizeWorkdirKey(workingDir);
  const until = oversizedWorkdirCooldownUntil.get(dirKey);
  if (until === undefined) return false;
  if (until <= now) {
    oversizedWorkdirCooldownUntil.delete(dirKey);
    return false;
  }
  return true;
}

async function runBfsWithOversizedTracking(
  workingDir: string,
  hrefs: readonly string[],
  options: ResolveOptions,
): Promise<{ found: Map<string, string[]>; complete: boolean }> {
  const outcome: BfsOutcome = { budgetExceeded: false, exhausted: false };
  const found = await scheduleBfsWalk(workingDir, hrefs, options, outcome);
  if (outcome.budgetExceeded) {
    markWorkdirOversized(workingDir, Date.now());
  } else if (outcome.exhausted) {
    clearWorkdirOversized(workingDir);
  }
  return { found, complete: outcome.exhausted };
}

/**
 * The full resolve flow used by the `fs:resolve-path` IPC handler.
 *
 * Returns 'none' on bad input (URL scheme, newline, non-absolute cwd) so the
 * renderer can silently fall back to the legacy join behavior.
 */
export async function resolveWorkspacePath(
  href: string,
  workingDir: string,
  options: ResolveOptions = {},
): Promise<ResolvePathResult> {
  if (!href || !workingDir) return { status: 'none', candidates: [] };
  if (href.includes('\n')) return { status: 'none', candidates: [] };
  if (URL_SCHEME_RE.test(href)) return { status: 'none', candidates: [] };
  if (!path.isAbsolute(workingDir)) return { status: 'none', candidates: [] };

  const isPathAllowed = options.isPathAllowed ?? (() => true);
  const decodedHref = safeDecodeHrefForLookup(href);
  if (decodedHref === null) return { status: 'none', candidates: [] };
  // Expand a leading `~` first; for any non-`~` input `probe === href`, so the
  // path below is unchanged for every existing case. `/D:/x` — a Windows drive
  // path in URI-pathname form (#8726) — is normalized before the absolute
  // check: on Windows the raw form stats as a broken `\D:\x` drive-relative
  // path and silently falls through to 'none'. The drive-letter spelling only
  // names a drive for a Windows file owner (same gate as the renderer's
  // normalizeWindowsDriveHref) — on POSIX `/D:` is a legal path of its own.
  let probe = expandTilde(decodedHref, options.homeDir ?? os.homedir());
  if (isWindowsPathLike(workingDir)) probe = stripWindowsDriveUriSlash(probe);
  if (isUnreachableUncPath(probe)) return { status: 'none', candidates: [] };

  // Path 1: probe is absolute (incl. an expanded `~`) — just stat it. A `~`
  // path that misses returns 'none' here rather than falling through to the
  // workspace BFS: `~` names the home dir explicitly, not a workspace-relative
  // suffix, so a BFS fallthrough would be wrong.
  if (path.isAbsolute(probe)) {
    try {
      const s = await fs.promises.stat(probe);
      if (s.isFile() && isPathAllowed(probe)) {
        return { status: 'unique', candidates: [probe], kind: 'file' };
      }
      // 目录也算 unique 命中:目录 chip 点击定位进侧边栏文件浏览器。
      if (s.isDirectory() && isPathAllowed(probe)) {
        return { status: 'unique', candidates: [probe], kind: 'directory' };
      }
    } catch {
      /* fall through to none */
    }
    return { status: 'none', candidates: [] };
  }

  // Path 2: direct join with workingDir.
  const direct = path.join(workingDir, decodedHref);
  try {
    const s = await fs.promises.stat(direct);
    if (s.isFile() && isPathAllowed(direct)) {
      return { status: 'unique', candidates: [direct], kind: 'file' };
    }
    if (s.isDirectory() && isPathAllowed(direct)) {
      return { status: 'unique', candidates: [direct], kind: 'directory' };
    }
  } catch {
    /* fall through to BFS */
  }

  // Path 3: async BFS the workspace (bounded and scheduled so main thread stays responsive).
  const { found, complete } = await runBfsWithOversizedTracking(workingDir, [decodedHref], options);
  const candidates = found.get(decodedHref) ?? [];
  if (candidates.length === 0) return { status: 'none', candidates: [] };
  // A partial walk cannot prove its sole match is unique: another may be
  // beyond the budget (or after an early maxCandidates stop).
  if (candidates.length === 1 && !complete) return { status: 'none', candidates: [] };
  if (candidates.length === 1) return { status: 'unique', candidates, kind: 'file' };
  return { status: 'multiple', candidates };
}

/**
 * Cached wrapper around `resolveWorkspacePath`. Same input → cached result
 * for `CACHE_TTL_MS`. Expired entries are evicted on read; the oldest entry
 * is dropped when the cache hits `CACHE_CAP`. Concurrent misses for the same
 * `(workingDir, href)` share one in-flight lookup.
 */
export async function resolveWorkspacePathCached(
  href: string,
  workingDir: string,
  options: ResolveOptions = {},
): Promise<ResolvePathResult> {
  const key = makeCacheKey(workingDir, href);
  const now = Date.now();
  const hit = cache.get(key);
  if (!options.refresh && hit && hit.expireAt > now) return hit.result;
  if (!options.refresh) {
    const inFlight = inFlightLookups.get(key);
    if (inFlight && areResolveOptionsCompatible(inFlight.options, options)) {
      const resolved = await inFlight.promise;
      return resolved[href] ?? { status: 'none', candidates: [] };
    }
  }
  if (hit) cache.delete(key);

  const singlePromise = resolveWorkspacePath(href, workingDir, options).then((result) => ({
    [href]: result,
  }));
  const entry: InFlightEntry = { promise: singlePromise, options };
  inFlightLookups.set(key, entry);
  try {
    const resolved = await singlePromise;
    const result = resolved[href] ?? { status: 'none', candidates: [] };
    setCacheEntry(key, result, Date.now() + CACHE_TTL_MS);
    return result;
  } finally {
    if (inFlightLookups.get(key) === entry) inFlightLookups.delete(key);
  }
}

/**
 * Async BFS that resolves MANY href suffixes in a SINGLE directory-tree walk.
 *
 * Each href gets its own candidate bucket (capped at `maxCandidates`). Every
 * file visited is suffix-tested against buckets with the same basename, so one walk
 * answers every href at once. The walk stops early when all buckets are full,
 * when `maxDirs` or `timeBudgetMs` is reached, or when the queue drains.
 *
 * Uses async `fs.promises.readdir` (unlike the sync `bfsFindBySuffix`) so a
 * large-workspace walk yields to the event loop between directories and never
 * freezes the main process while it runs.
 */
export function bfsFindManyBySuffix(
  root: string,
  hrefs: readonly string[],
  options: ResolveOptions = {},
): Promise<Map<string, string[]>> {
  return scheduleBfsWalk(root, hrefs, options);
}

async function resolveWorkspacePathBatchInternal(
  hrefs: readonly string[],
  workingDir: string,
  options: ResolveOptions = {},
  skipBfs = false,
  fallbackResults?: ReadonlyMap<string, ResolvePathResult>,
): Promise<Record<string, ResolvePathResult>> {
  const out: Record<string, ResolvePathResult> = {};
  if (!workingDir || !path.isAbsolute(workingDir)) {
    for (const href of hrefs) out[href] = { status: 'none', candidates: [] };
    return out;
  }
  const isPathAllowed = options.isPathAllowed ?? (() => true);
  const homeDir = options.homeDir ?? os.homedir();
  // `/D:/x` URI-pathname drive form is normalized like in the single resolver —
  // and likewise only when the workspace is Windows-owned.
  const driveUriEnabled = isWindowsPathLike(workingDir);

  const needBfs: string[] = [];
  const decodedNeedBfs = new Map<string, string>();
  const seen = new Set<string>();
  for (const href of hrefs) {
    if (seen.has(href)) continue;
    seen.add(href);

    if (!href || href.includes('\n') || URL_SCHEME_RE.test(href)) {
      out[href] = { status: 'none', candidates: [] };
      continue;
    }
    const decodedHref = safeDecodeHrefForLookup(href);
    if (decodedHref === null) {
      out[href] = { status: 'none', candidates: [] };
      continue;
    }
    // Expand a leading `~`; non-`~` hrefs are unchanged (probe === href). The
    // result key stays the original href so the renderer cache lines up.
    let probe = expandTilde(decodedHref, homeDir);
    if (driveUriEnabled) probe = stripWindowsDriveUriSlash(probe);
    if (isUnreachableUncPath(probe)) {
      out[href] = { status: 'none', candidates: [] };
      continue;
    }
    if (path.isAbsolute(probe)) {
      try {
        const s = await fs.promises.stat(probe);
        if (s.isFile() && isPathAllowed(probe)) {
          out[href] = { status: 'unique', candidates: [probe], kind: 'file' };
          continue;
        }
        // 目录同样算 unique(镜像单发 resolveWorkspacePath——markdown 冷缓存
        // 走的是 batch,不镜像的话目录 chip 首渲永远点不亮)。
        if (s.isDirectory() && isPathAllowed(probe)) {
          out[href] = { status: 'unique', candidates: [probe], kind: 'directory' };
          continue;
        }
      } catch {
        /* fall through to none */
      }
      out[href] = { status: 'none', candidates: [] };
      continue;
    }
    const direct = path.join(workingDir, decodedHref);
    try {
      const s = await fs.promises.stat(direct);
      if (s.isFile() && isPathAllowed(direct)) {
        out[href] = { status: 'unique', candidates: [direct], kind: 'file' };
        continue;
      }
      if (s.isDirectory() && isPathAllowed(direct)) {
        out[href] = { status: 'unique', candidates: [direct], kind: 'directory' };
        continue;
      }
    } catch {
      /* fall through to BFS */
    }
    needBfs.push(href);
    decodedNeedBfs.set(href, decodedHref);
  }

  if (needBfs.length > 0) {
    if (skipBfs) {
      for (const href of needBfs) {
        out[href] = fallbackResults?.get(href) ?? { status: 'none', candidates: [] };
      }
    } else {
      const { found, complete } = await runBfsWithOversizedTracking(
        workingDir,
        [...new Set(decodedNeedBfs.values())],
        options,
      );
      for (const href of needBfs) {
        const candidates = found.get(decodedNeedBfs.get(href) ?? href) ?? [];
        if (candidates.length === 0 || (candidates.length === 1 && !complete)) {
          out[href] = { status: 'none', candidates: [] };
        } else if (candidates.length === 1)
          out[href] = { status: 'unique', candidates, kind: 'file' };
        else out[href] = { status: 'multiple', candidates };
      }
    }
  }
  return out;
}

/**
 * Batch variant of `resolveWorkspacePath`: resolve many hrefs against one
 * workspace, sharing a single BFS pass for everything that misses the cheap
 * fast paths.
 *
 * Per href the cheap paths run first (absolute stat, direct `cwd/href` join);
 * only the leftovers go through the one shared `bfsFindManyBySuffix` walk. Same
 * per-href result semantics as `resolveWorkspacePath` ('unique' | 'multiple' |
 * 'none'). Duplicate hrefs collapse to a single resolution.
 */
export function resolveWorkspacePathBatch(
  hrefs: readonly string[],
  workingDir: string,
  options: ResolveOptions = {},
): Promise<Record<string, ResolvePathResult>> {
  return resolveWorkspacePathBatchInternal(hrefs, workingDir, options, false);
}

/**
 * Cached batch resolver used by the `fs:resolve-path-batch` IPC handler. Reads
 * each href from the shared TTL cache; only misses go through one
 * `resolveWorkspacePathBatch` pass, and their results are written back so later
 * single-point (`resolveWorkspacePathCached`) and batch calls share them.
 *
 * `revalidateNegative` treats cached `none` / `multiple` entries as misses: a
 * reply can cite an output file before it is written, and the caller re-checks
 * such paths at its own boundaries (new mount, stream end, window focus). When
 * a workspace recently hit BFS budget (`maxDirs` / `timeBudgetMs`), window-focus
 * negative revalidation still stats direct paths but skips Path 3 BFS until the
 * cooldown expires (explicit `options.refresh` always bypasses cooldown).
 */
export async function resolveWorkspacePathBatchCached(
  hrefs: readonly string[],
  workingDir: string,
  options: ResolveOptions = {},
  revalidateNegative = false,
): Promise<Record<string, ResolvePathResult>> {
  const now = Date.now();
  const skipBfs =
    revalidateNegative &&
    !options.refresh &&
    path.isAbsolute(workingDir) &&
    isWorkdirInOversizedCooldown(workingDir, now);
  const out: Record<string, ResolvePathResult> = {};
  const miss: string[] = [];
  const fallbackResults = new Map<string, ResolvePathResult>();
  const joinedInFlight = new Map<string, InFlightEntry>();
  const seen = new Set<string>();

  for (const href of hrefs) {
    if (seen.has(href)) continue;
    seen.add(href);
    const key = makeCacheKey(workingDir, href);
    const hit = cache.get(key);
    if (
      !options.refresh &&
      hit &&
      hit.expireAt > now &&
      !(revalidateNegative && hit.result.status !== 'unique')
    ) {
      out[href] = hit.result;
      continue;
    }
    if (!options.refresh && !skipBfs) {
      const inFlight = inFlightLookups.get(key);
      if (inFlight && areResolveOptionsCompatible(inFlight.options, options)) {
        joinedInFlight.set(href, inFlight);
        continue;
      }
    }
    if (skipBfs && hit && hit.expireAt > now && hit.result.status === 'multiple') {
      fallbackResults.set(href, hit.result);
    }
    if (hit) cache.delete(key);
    miss.push(href);
  }

  let ownBatchPromise: Promise<Record<string, ResolvePathResult>> | null = null;
  let ownEntry: InFlightEntry | null = null;
  if (miss.length > 0) {
    ownBatchPromise = resolveWorkspacePathBatchInternal(
      miss,
      workingDir,
      options,
      skipBfs,
      fallbackResults,
    );
    if (!skipBfs) {
      ownEntry = { promise: ownBatchPromise, options };
      for (const href of miss) {
        inFlightLookups.set(makeCacheKey(workingDir, href), ownEntry);
      }
    }
  }

  try {
    if (ownBatchPromise) {
      const resolved = await ownBatchPromise;
      const writeNow = Date.now();
      for (const href of miss) {
        const result = resolved[href] ?? { status: 'none', candidates: [] };
        setCacheEntry(makeCacheKey(workingDir, href), result, writeNow + CACHE_TTL_MS);
        out[href] = result;
      }
    }
  } finally {
    if (ownEntry) {
      for (const href of miss) {
        const key = makeCacheKey(workingDir, href);
        if (inFlightLookups.get(key) === ownEntry) inFlightLookups.delete(key);
      }
    }
  }

  if (joinedInFlight.size > 0) {
    const uniquePromises = new Map<
      Promise<Record<string, ResolvePathResult>>,
      Record<string, ResolvePathResult>
    >();
    await Promise.all(
      [...new Set([...joinedInFlight.values()].map((entry) => entry.promise))].map(async (p) => {
        uniquePromises.set(p, await p);
      }),
    );
    for (const [href, entry] of joinedInFlight) {
      const resolved = uniquePromises.get(entry.promise);
      out[href] = resolved?.[href] ?? { status: 'none', candidates: [] };
    }
  }

  return out;
}

/** Test-only: drop all cached entries, oversized-workspace cooldowns, and dedup state. */
export function _clearResolveCache(): void {
  cache.clear();
  oversizedWorkdirCooldownUntil.clear();
  inFlightLookups.clear();
}
