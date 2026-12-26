import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { buildMemoryScopeKey, SSH_SCOPE_KEY_PREFIX } from './storage.js';

const BOT_SCOPE_KEY_PREFIX = 'bot:';
const USER_SCOPE_KEY_PREFIX = 'user:';

export type GitProbe = (args: string[], cwd: string, signal?: AbortSignal) => Promise<string>;

export interface ResolveMemoryScopeKeyDeps {
  execGit?: GitProbe;
  now?: () => number;
  signal?: AbortSignal;
}

const GIT_PROBE_TIMEOUT_MS = 3_000;
const GIT_PROBE_FORCE_SETTLE_MS = 1_500;
const CACHE_TTL_MS = 60_000;

const execFileAsync = promisify(execFile);

async function hasGitMarkerUpward(cwd: string): Promise<boolean> {
  let dir = cwd;
  for (;;) {
    try {
      await fs.access(path.join(dir, '.git'));
      return true;
    } catch {
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

async function defaultExecGit(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error('git probe aborted');
  if (process.platform === 'win32') return execGitWithTreeTimeout(args, cwd, signal);
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: GIT_PROBE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    ...(signal ? { signal } : {}),
  });
  return stdout;
}

function execGitWithTreeTimeout(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error('git probe aborted'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let stopping = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forceSettle: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(forceSettle);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    };
    const child = execFile('git', ['-C', cwd, ...args], { maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(stdout);
      });
    if (settled) return;
    const killLauncher = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.kill();
    };
    const settleSoon = () => {
      if (settled) return;
      forceSettle = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        killLauncher();
        reject(new Error(`git probe did not end ${GIT_PROBE_FORCE_SETTLE_MS}ms after it was stopped`));
      }, GIT_PROBE_FORCE_SETTLE_MS);
    };
    const stop = () => {
      if (settled || stopping) return;
      stopping = true;
      clearTimeout(timer);
      if (!child.pid || child.exitCode !== null) {
        killLauncher();
        settleSoon();
        return;
      }
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: GIT_PROBE_TIMEOUT_MS },
        (error) => {
          if (error) killLauncher();
          settleSoon();
        });
    };
    onAbort = stop;
    timer = setTimeout(stop, GIT_PROBE_TIMEOUT_MS);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

interface InFlightProbe {
  controller: AbortController;
  activeCallers: number;
}

interface CacheEntry {
  value: Promise<string>;
  expiresAt: number;
  inFlight?: InFlightProbe;
}

const scopeKeyCache = new Map<string, CacheEntry>();

function attachInFlightCaller(
  cacheKey: string,
  entry: CacheEntry,
  signal?: AbortSignal,
): Promise<string> {
  const inFlight = entry.inFlight;
  if (!inFlight) return entry.value;
  inFlight.activeCallers += 1;
  if (!signal) return entry.value;
  const onAbort = () => {
    if (entry.inFlight !== inFlight) return;
    inFlight.activeCallers -= 1;
    if (inFlight.activeCallers <= 0) {
      if (scopeKeyCache.get(cacheKey) === entry) scopeKeyCache.delete(cacheKey);
      inFlight.controller.abort();
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  void entry.value.finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
  return entry.value;
}

export function __clearMemoryScopeKeyCacheForTests(): void {
  scopeKeyCache.clear();
}

function resolveLocalScopeKey(
  workingDir: string,
  deps?: ResolveMemoryScopeKeyDeps,
): Promise<string> {
  const execGit = deps?.execGit;
  const now = deps?.now ?? (() => Date.now());
  const signal = deps?.signal;
  const cacheKey = localMemoryPathIdentity(workingDir);
  const hit = scopeKeyCache.get(cacheKey);
  if (hit && hit.expiresAt > now()) return attachInFlightCaller(cacheKey, hit, signal);

  const controller = new AbortController();
  const inFlight: InFlightProbe = { controller, activeCallers: 0 };
  const entry: CacheEntry = {
    value: Promise.resolve(workingDir),
    expiresAt: now() + CACHE_TTL_MS,
    inFlight,
  };
  entry.value = (async (): Promise<string> => {
    try {
      if (controller.signal.aborted) return workingDir;
      const cwd = path.normalize(workingDir);
      const hasMarker = execGit ? undefined : await hasGitMarkerUpward(cwd);
      if (hasMarker === false || controller.signal.aborted) {
        return workingDir;
      }
      const resolved = await canonicalizeLocalWorkdir(workingDir, execGit ?? defaultExecGit, controller.signal)
        .catch(() => null);
      if (resolved) return resolved;
      return workingDir;
    } finally {
      entry.inFlight = undefined;
      if (controller.signal.aborted && scopeKeyCache.get(cacheKey) === entry) {
        scopeKeyCache.delete(cacheKey);
      }
    }
  })();
  scopeKeyCache.set(cacheKey, entry);
  return attachInFlightCaller(cacheKey, entry, signal);
}

export async function resolveMemoryScopeKey(
  workingDir: string,
  remoteHostId?: string | null,
  deps?: ResolveMemoryScopeKeyDeps,
): Promise<string> {
  if (remoteHostId) return buildMemoryScopeKey(workingDir, remoteHostId);
  if (!workingDir) return workingDir;
  if (
    workingDir.startsWith(BOT_SCOPE_KEY_PREFIX)
    || workingDir.startsWith(SSH_SCOPE_KEY_PREFIX)
    || workingDir.startsWith(USER_SCOPE_KEY_PREFIX)
  ) {
    return workingDir;
  }
  const scopePath = normalizeLocalMemoryPath(workingDir);
  if (deps?.signal?.aborted) return scopePath;
  return resolveLocalScopeKey(scopePath, deps);
}

async function canonicalizeLocalWorkdir(
  workingDir: string,
  execGit: GitProbe,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return workingDir;
  const cwd = path.normalize(workingDir);
  const out = await execGit(
    [
      'rev-parse',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
      '--show-superproject-working-tree',
    ],
    cwd,
    signal,
  );
  if (signal?.aborted) return workingDir;
  const [toplevelRaw, gitDirRaw, commonDirRaw, superRaw] = out.split('\n');
  const toplevel = resolveGitDirOutput(toplevelRaw ?? '', cwd);
  const gitDir = resolveGitDirOutput(gitDirRaw ?? '', cwd);
  const commonDir = resolveGitDirOutput(commonDirRaw ?? '', cwd);
  const directSuper = resolveGitDirOutput(superRaw ?? '', cwd);
  if (!toplevel || !gitDir || !commonDir) return workingDir;

  const outermostSuper = directSuper
    ? await walkOutermostSuperproject(directSuper, execGit, signal)
    : null;
  if (signal?.aborted) return workingDir;
  if (!outermostSuper) {
    if (samePath(gitDir, commonDir)) {
      return callerSpelledRoot(workingDir, cwd, toplevel);
    }
    if (path.basename(commonDir) !== '.git') {
      return callerSpelledRoot(workingDir, cwd, toplevel);
    }
  }

  const mappingRoot = outermostSuper ?? toplevel;
  const mainRoot = await resolveMainWorktreeRoot(mappingRoot, execGit, signal);
  if (signal?.aborted) return workingDir;
  if (!mainRoot || samePath(mappingRoot, mainRoot)) {
    return callerSpelledRoot(workingDir, cwd, mappingRoot);
  }
  return mainRoot;
}

function trimTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '/' || value[end - 1] === '\\')) end -= 1;
  return value.slice(0, end);
}

async function callerSpelledRoot(workingDir: string, cwd: string, root: string): Promise<string> {
  let rel = path.relative(root, cwd);
  const outsideRoot = rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
  if (outsideRoot) {
    const real = await fs.realpath(cwd).catch(() => null);
    if (!real) return root;
    rel = path.relative(root, real);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return root;
  }
  let dir = cwd;
  if (rel === '') {
    const trimmed = trimTrailingSeparators(workingDir);
    dir = trimmed && !trimmed.endsWith(':') ? trimmed : workingDir;
  } else {
    for (const _segment of rel.split(path.sep)) dir = path.dirname(dir);
  }
  if (outsideRoot) {
    const realRoot = await fs.realpath(dir).catch(() => null);
    if (!realRoot || !samePath(realRoot, root)) return root;
  }
  return normalizeLocalMemoryPath(dir);
}

function resolveGitDirOutput(raw: string, cwd: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return path.normalize(path.resolve(cwd, trimmed));
}

async function resolveMainWorktreeRoot(
  cwd: string,
  execGit: GitProbe,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const out = await execGit(['worktree', 'list', '--porcelain'], cwd, signal);
  const line = out.split('\n').find((l) => l.startsWith('worktree '));
  if (!line) return null;
  return resolveGitDirOutput(line.slice('worktree '.length), cwd);
}

export function normalizeLocalMemoryPath(value: string): string {
  return process.platform === 'win32' && path.isAbsolute(value) ? path.resolve(value) : value;
}

export function localMemoryPathIdentity(value: string): string {
  return process.platform === 'win32' && path.isAbsolute(value) ? normalizeLocalMemoryPath(value).toLowerCase() : value;
}

function isWindowsProjectPath(key: string): boolean {
  return path.isAbsolute(key) && path.parse(key).root.length > 1;
}

export function findListedMemoryProject<T extends { kind: 'user' | 'project'; scopeKey: string }>(
  scopes: readonly T[],
  project: string | null,
): T | undefined {
  if (!project) return undefined;
  const exact = scopes.find((scope) => scope.kind === 'project' && scope.scopeKey === project);
  if (exact || process.platform !== 'win32' || !isWindowsProjectPath(project)) return exact;

  const identity = localMemoryPathIdentity(project);
  let match: T | undefined;
  for (const scope of scopes) {
    if (scope.kind !== 'project' || !isWindowsProjectPath(scope.scopeKey)) continue;
    if (localMemoryPathIdentity(scope.scopeKey) !== identity) continue;
    if (match) return undefined;
    match = scope;
  }
  return match;
}

function samePath(a: string, b: string): boolean {
  return localMemoryPathIdentity(a) === localMemoryPathIdentity(b);
}

async function walkOutermostSuperproject(
  start: string,
  execGit: GitProbe,
  signal?: AbortSignal,
): Promise<string> {
  let current = start;
  const seen = new Set<string>();
  for (let i = 0; i < 16; i += 1) {
    if (signal?.aborted) return current;
    const key = process.platform === 'win32' ? current.toLowerCase() : current;
    if (seen.has(key)) return current;
    seen.add(key);
    const out = await execGit(
      [
        'rev-parse',
        '--show-toplevel',
        '--git-dir',
        '--git-common-dir',
        '--show-superproject-working-tree',
      ],
      current,
      signal,
    ).catch(() => '');
    if (signal?.aborted) return current;
    const parent = resolveGitDirOutput(out.split('\n')[3] ?? '', current);
    if (!parent || samePath(parent, current)) return current;
    current = parent;
  }
  return current;
}
