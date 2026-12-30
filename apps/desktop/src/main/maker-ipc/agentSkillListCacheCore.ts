import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineKind } from '@cindy/maker-core';

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_CACHE_MAX_ENTRIES = 64;
const MAX_WATCHED_SKILL_PATHS = 256;

export interface AgentSkillListSessionMeta {
  projectDir?: string | null;
  workspaceKind?: string | null;
  workDir?: string | null;
  agentKind?: string;
  reviewMode?: boolean;
  remoteHostId?: string | null;
}

export interface AgentSkillListCacheEntryResult {
  success: true;
  skills: readonly unknown[];
  [key: string]: unknown;
}

export interface AgentSkillListCacheRequest {
  ownerScopeKey: string;
  kind: EngineKind;
  workingDir?: string;
  remoteHostId?: string;
  sessionId?: string;
  forceReload?: boolean;
  isDeviceLinkInvoke: boolean;
  isBoundaryPending: boolean;
  palettePreview: boolean;
}

export interface AgentSkillListCachePorts {
  currentOwnerScopeKey(): string;
  isBoundaryPending(): boolean;
  isActiveSession(sessionId: string): boolean;
  readSessionMeta(sessionId: string): Promise<AgentSkillListSessionMeta | null>;
  userDataDir(): string;
  homeDir?(): string;
  now?(): number;
  platform?: NodeJS.Platform;
  ttlMs?: number;
  maxEntries?: number;
}

interface CachedSkillListEntry<T extends AgentSkillListCacheEntryResult> {
  fetchedAt: number;
  invalidationVersion: number;
  watchPaths: readonly string[];
  fingerprint: string;
  result: T;
}

function normalizeWorkingDir(
  workingDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (typeof workingDir !== 'string' || workingDir.trim().length === 0) return null;
  const resolved = platform === 'win32'
    ? path.win32.resolve(workingDir)
    : path.resolve(workingDir);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function hasGitMarker(dir: string): Promise<boolean> {
  try {
    const stat = await fsp.lstat(path.join(dir, '.git'), { bigint: true });
    return stat.isDirectory() || stat.isFile() || stat.isSymbolicLink();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

async function findPiAgentSkillRoots(workingDir: string): Promise<string[]> {
  const start = await fsp.realpath(workingDir).catch(() => path.resolve(workingDir));
  const roots = [path.join(start, '.pi', 'skills')];
  let current = start;
  for (let depth = 0; depth < 32; depth += 1) {
    roots.push(path.join(current, '.agents', 'skills'));
    if (await hasGitMarker(current)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return roots;
}

async function findCodexSkillRoots(workingDir: string): Promise<string[]> {
  const start = await fsp.realpath(workingDir).catch(() => path.resolve(workingDir));
  const roots: string[] = [];
  let current = start;
  for (let depth = 0; depth < 32; depth += 1) {
    roots.push(path.join(current, '.agents', 'skills'), path.join(current, '.codex', 'skills'));
    if (await hasGitMarker(current)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return roots;
}

async function buildBaseWatchPaths(
  kind: EngineKind,
  workingDir: string | undefined,
  homeDir: string,
  userDataDir: string,
): Promise<string[]> {
  const paths = new Set<string>([
    path.join(userDataDir, 'skillhub', 'activation-preferences.json'),
    path.join(homeDir, '.agents', 'skills'),
  ]);
  const resolvedWd = typeof workingDir === 'string' && workingDir.trim().length > 0
    ? path.resolve(workingDir)
    : null;
  const realWd = resolvedWd ? await fsp.realpath(resolvedWd).catch(() => resolvedWd) : null;
  const wdRoots = resolvedWd ? (realWd && realWd !== resolvedWd ? [resolvedWd, realWd] : [resolvedWd]) : [];
  if (kind === 'claude-code') {
    paths.add(path.join(homeDir, '.claude', 'commands'));
    paths.add(path.join(homeDir, '.claude', 'skills'));
    for (const wd of wdRoots) {
      paths.add(path.join(wd, '.claude', 'commands'));
      paths.add(path.join(wd, '.claude', 'skills'));
      paths.add(path.join(wd, '.agents', 'skills'));
    }
  } else if (kind === 'pi' || kind === 'acp') {
    paths.add(path.join(homeDir, '.pi', 'agent', 'skills'));
    if (resolvedWd) {
      paths.add(path.join(resolvedWd, '.pi', 'skills'));
      for (const root of await findPiAgentSkillRoots(resolvedWd)) {
        paths.add(root);
      }
    }
  } else {
    paths.add(path.join(homeDir, '.codex', 'skills'));
    for (const wd of wdRoots) {
      paths.add(path.join(wd, '.agents', 'skills'));
      paths.add(path.join(wd, '.codex', 'skills'));
    }
    if (resolvedWd) {
      for (const root of await findCodexSkillRoots(resolvedWd)) {
        paths.add(root);
      }
    }
  }
  return [...paths];
}

async function statPathToken(target: string): Promise<string | null> {
  try {
    const stat = await fsp.lstat(target, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : null;
  }
}

async function computeFingerprint(watchPaths: readonly string[]): Promise<string | null> {
  const tokens = await Promise.all(watchPaths.map(statPathToken));
  if (tokens.some((token) => token === null)) return null;
  return tokens.join('|');
}

function collectWatchPaths(
  baseWatchPaths: readonly string[],
  skills: readonly unknown[],
): string[] | null {
  const all = new Set<string>(baseWatchPaths);
  const addContainingDirs = (startDir: string): void => {
    let dir = startDir;
    while (dir !== path.dirname(dir) && !all.has(dir)) {
      const insideBaseRoot = baseWatchPaths.some(
        (root) => dir !== root && dir.startsWith(`${root}${path.sep}`),
      );
      if (!insideBaseRoot) break;
      all.add(dir);
      dir = path.dirname(dir);
    }
  };
  for (const skill of skills) {
    const skillPath = skill && typeof skill === 'object' ? (skill as { path?: unknown }).path : undefined;
    if (typeof skillPath === 'string' && path.isAbsolute(skillPath)) {
      all.add(skillPath);
      const containingDir = path.dirname(skillPath);
      addContainingDirs(
        path.basename(skillPath).toLowerCase() === 'skill.md'
          ? path.dirname(containingDir)
          : containingDir,
      );
      if (all.size > MAX_WATCHED_SKILL_PATHS) return null;
    }
  }
  return [...all];
}

export function createAgentSkillListCache<T extends AgentSkillListCacheEntryResult = AgentSkillListCacheEntryResult>() {
  const entries = new Map<string, CachedSkillListEntry<T>>();
  const inFlight = new Map<string, Promise<T>>();
  let invalidationVersion = 0;

  function invalidate(): void {
    invalidationVersion += 1;
    entries.clear();
    inFlight.clear();
  }

  function size(): number {
    return entries.size;
  }

  async function resolveCacheKey(
    req: AgentSkillListCacheRequest,
    ports: AgentSkillListCachePorts,
  ): Promise<string | null> {
    if (
      req.forceReload === true
      || req.isDeviceLinkInvoke
      || req.isBoundaryPending
      || Boolean(req.remoteHostId)
    ) {
      return null;
    }
    let sessionMeta: AgentSkillListSessionMeta | null = null;
    if (req.sessionId) {
      if (ports.isActiveSession(req.sessionId)) return null;
      sessionMeta = await ports.readSessionMeta(req.sessionId);
      if (sessionMeta?.reviewMode === true || Boolean(sessionMeta?.remoteHostId)) {
        return null;
      }
    }
    const includeManagedPiPackages = req.kind === 'pi'
      && (!req.sessionId || (
        sessionMeta?.agentKind === 'pi'
        && sessionMeta.reviewMode !== true
        && !sessionMeta.remoteHostId
      ));
    return JSON.stringify([
      req.ownerScopeKey,
      req.kind,
      normalizeWorkingDir(sessionMeta?.workDir ?? req.workingDir, ports.platform),
      normalizeWorkingDir(sessionMeta?.projectDir ?? undefined, ports.platform),
      sessionMeta?.workspaceKind ?? null,
      includeManagedPiPackages,
      req.palettePreview,
    ]);
  }

  async function getOrLoad(
    req: AgentSkillListCacheRequest,
    ports: AgentSkillListCachePorts,
    load: () => Promise<T>,
  ): Promise<T> {
    const now = ports.now ?? Date.now;
    const ttlMs = ports.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    const maxEntries = ports.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    const homeDir = (ports.homeDir ?? os.homedir)();

    const cacheKey = await resolveCacheKey(req, ports);
    if (cacheKey !== null) {
      const cached = entries.get(cacheKey);
      if (
        cached
        && cached.invalidationVersion === invalidationVersion
        && now() - cached.fetchedAt < ttlMs
      ) {
        const currentFingerprint = await computeFingerprint(cached.watchPaths);
        if (
          currentFingerprint !== null
          && currentFingerprint === cached.fingerprint
          && cached.invalidationVersion === invalidationVersion
          && !ports.isBoundaryPending()
          && ports.currentOwnerScopeKey() === req.ownerScopeKey
        ) {
          entries.delete(cacheKey);
          entries.set(cacheKey, cached);
          return cached.result;
        }
        entries.delete(cacheKey);
      } else if (cached) {
        entries.delete(cacheKey);
      }
    }

    const coalesceKey =
      req.forceReload === true || req.isBoundaryPending
        ? null
        : cacheKey ?? JSON.stringify([
            req.ownerScopeKey,
            req.isDeviceLinkInvoke,
            req.kind,
            req.workingDir ?? null,
            req.remoteHostId ?? null,
            req.sessionId ?? null,
          ]);

    if (coalesceKey !== null) {
      const existing = inFlight.get(coalesceKey);
      if (existing) return await existing;
    }

    const startVersion = invalidationVersion;
    const runPromise = (async () => {
      const result = await load();
      if (
        cacheKey !== null
        && result?.success === true
        && startVersion === invalidationVersion
        && !ports.isBoundaryPending()
        && ports.currentOwnerScopeKey() === req.ownerScopeKey
        && (!req.sessionId || !ports.isActiveSession(req.sessionId))
      ) {
        const baseWatchPaths = await buildBaseWatchPaths(
          req.kind,
          req.workingDir,
          homeDir,
          ports.userDataDir(),
        );
        const watchPaths = collectWatchPaths(baseWatchPaths, result.skills ?? []);
        const fingerprint = watchPaths ? await computeFingerprint(watchPaths) : null;
        if (
          watchPaths !== null
          && fingerprint !== null
          && startVersion === invalidationVersion
          && !ports.isBoundaryPending()
          && ports.currentOwnerScopeKey() === req.ownerScopeKey
        ) {
          entries.delete(cacheKey);
          entries.set(cacheKey, {
            fetchedAt: now(),
            invalidationVersion: startVersion,
            watchPaths,
            fingerprint,
            result,
          });
          while (entries.size > maxEntries) {
            const oldest = entries.keys().next().value;
            if (oldest === undefined) break;
            entries.delete(oldest);
          }
        }
      }
      return result;
    })();

    const tracked = coalesceKey === null
      ? runPromise
      : runPromise.finally(() => {
          if (inFlight.get(coalesceKey) === tracked) {
            inFlight.delete(coalesceKey);
          }
        });
    if (coalesceKey !== null) {
      inFlight.set(coalesceKey, tracked);
    }
    return await tracked;
  }

  return {
    getOrLoad,
    invalidate,
    size,
  };
}

export const agentSkillListCache = createAgentSkillListCache();

export function invalidateAgentSkillListCache(): void {
  agentSkillListCache.invalidate();
}
