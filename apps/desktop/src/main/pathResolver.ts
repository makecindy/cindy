import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MANAGED_WORKTREE_DIR_NAMES } from '../shared/managedWorktreePaths';
import { isOutsideWorkingShare } from '../shared/networkPath';
import { stripWindowsDriveUriSlash } from '../shared/pathText';
import { isWindowsPathLike } from '../shared/workingDir';

export type ResolvePathStatus = 'unique' | 'multiple' | 'none';

export interface ResolvePathResult {
  status: ResolvePathStatus;
  candidates: string[];
  kind?: 'file' | 'directory';
}

export interface ResolveOptions {
  refresh?: boolean;
  isPathAllowed?: (absPath: string) => boolean;
  maxCandidates?: number;
  maxDepth?: number;
  maxDirs?: number;
  timeBudgetMs?: number;
  ignoreDirs?: ReadonlySet<string>;
  homeDir?: string;
}

const DEFAULT_MAX_CANDIDATES = 10;
const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_DIRS = 4_000;
const DEFAULT_TIME_BUDGET_MS = 300;
const MAX_CONCURRENT_BFS = 2;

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
  'Library',
  'Temp',
  'Logs',
  'UserSettings',
  'AssetDepotOutput',
  'ChuangXiangEditorCache',
]);

const NEVER_ENTER_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  ...MANAGED_WORKTREE_DIR_NAMES,
]);

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function isUnreachableUncPath(probe: string): boolean {
  return /^\\\\[^\\]/.test(probe) && !path.isAbsolute(probe);
}

function pathSegments(value: string): string[] {
  return value.split(/[\\/]+/);
}

export function safeDecodeHrefForLookup(value: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }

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

function expandTilde(p: string, homeDir: string): string {
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

function normalizeForSuffix(p: string): string {
  const slashed = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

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
      queue[cursor] = undefined;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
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
  let probe = expandTilde(decodedHref, options.homeDir ?? os.homedir());
  if (isWindowsPathLike(workingDir)) probe = stripWindowsDriveUriSlash(probe);
  if (isUnreachableUncPath(probe)) return { status: 'none', candidates: [] };

  if (path.isAbsolute(probe)) {
    if (!isPathAllowed(probe)) return { status: 'none', candidates: [] };
    try {
      const s = await fs.promises.stat(probe);
      if (s.isFile()) {
        return { status: 'unique', candidates: [probe], kind: 'file' };
      }
      if (s.isDirectory()) {
        return { status: 'unique', candidates: [probe], kind: 'directory' };
      }
    } catch {
    }
    return { status: 'none', candidates: [] };
  }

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
  }

  const { found, complete } = await runBfsWithOversizedTracking(workingDir, [decodedHref], options);
  const candidates = found.get(decodedHref) ?? [];
  if (candidates.length === 0) return { status: 'none', candidates: [] };
  if (candidates.length === 1 && !complete) return { status: 'none', candidates: [] };
  if (candidates.length === 1) return { status: 'unique', candidates, kind: 'file' };
  return { status: 'multiple', candidates };
}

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
    if (
      decodedHref === null ||
      (process.platform === 'win32' && isOutsideWorkingShare(decodedHref, workingDir))
    ) {
      out[href] = { status: 'none', candidates: [] };
      continue;
    }
    let probe = expandTilde(decodedHref, homeDir);
    if (driveUriEnabled) probe = stripWindowsDriveUriSlash(probe);
    if (isUnreachableUncPath(probe)) {
      out[href] = { status: 'none', candidates: [] };
      continue;
    }
    if (path.isAbsolute(probe)) {
      try {
        const s = isPathAllowed(probe) ? await fs.promises.stat(probe) : null;
        if (s?.isFile()) {
          out[href] = { status: 'unique', candidates: [probe], kind: 'file' };
          continue;
        }
        if (s?.isDirectory()) {
          out[href] = { status: 'unique', candidates: [probe], kind: 'directory' };
          continue;
        }
      } catch {
      }
      out[href] = { status: 'none', candidates: [] };
      continue;
    }
    if (process.platform === 'win32' && isOutsideWorkingShare(`${workingDir}/${decodedHref}`, workingDir)) {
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

export function resolveWorkspacePathBatch(
  hrefs: readonly string[],
  workingDir: string,
  options: ResolveOptions = {},
): Promise<Record<string, ResolvePathResult>> {
  return resolveWorkspacePathBatchInternal(hrefs, workingDir, options, false);
}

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

export function _clearResolveCache(): void {
  cache.clear();
  oversizedWorkdirCooldownUntil.clear();
  inFlightLookups.clear();
}
