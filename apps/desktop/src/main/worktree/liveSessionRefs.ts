import path from 'node:path';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';

import { getDbClient } from '../localDb/client/current';
import type { LocalWorktreeReference } from '../localDb/worker/worktreeReferences';
import { physicalWorktreeKey } from './resourceLock';
import { readWorktreeRuntimePaths } from './runtimeLeases';
import { readPiSubagentWorktreeReferences } from './piSubagentReferences';
import * as store from './worktreeStore';
import { createLogger } from '../logger';

import type { WorktreeMeta } from './types';

const log = createLogger('worktreeLiveRefs');

export function pathKey(p: string | null | undefined): string | null {
  if (!p) return null;
  try {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return null;
  }
}

export type LiveSessionPathKeys = ReadonlySet<string> | null;

export interface LoadLiveSessionPathKeysOptions {
  contextPath?: string;
  excludeSessionId?: string;
  excludeOwnRuntimeLeases?: boolean;
  excludeNonOwningCurrentDbWorkingDirRefs?: boolean;
  isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
  preloadedReferences?: readonly LocalWorktreeReference[] | null;
}

export function loadLiveSessionPathKeys(
  opts: LoadLiveSessionPathKeysOptions = {},
): Promise<LiveSessionPathKeys> {
  return readLiveSessionPathKeys(opts);
}

interface ReferenceSources {
  registry?: readonly WorktreeMeta[];
  pi: Set<string>;
  other: Set<string>;
  physicalPath(value: string): Promise<string>;
}

async function readLiveSessionPathKeys(
  opts: LoadLiveSessionPathKeysOptions,
  sources?: ReferenceSources,
): Promise<LiveSessionPathKeys> {
  try {
    if (opts.preloadedReferences === null) return null;
    let rows: readonly LocalWorktreeReference[];
    if (opts.preloadedReferences !== undefined) {
      rows = opts.preloadedReferences;
    } else {
      const db = getDbClient();
      if (!db.readLocalWorktreeReferences) return null;
      rows = await db.readLocalWorktreeReferences();
    }
    const runtimePaths = await readWorktreeRuntimePaths(
      opts.excludeOwnRuntimeLeases && opts.excludeSessionId ? { excludeOwnSessionId: opts.excludeSessionId } : undefined,
    );
    if (!runtimePaths) return null;
    const subagentReferences = await readPiSubagentWorktreeReferences();
    if (!subagentReferences) return null;
    const keys = new Set(runtimePaths);
    if (sources) for (const key of runtimePaths) sources.other.add(key);
    const add = async (value: string, source?: Set<string>): Promise<void> => {
      const key = pathKey(value);
      if (key) {
        keys.add(key);
        source?.add(key);
      }
      const physical = await (sources?.physicalPath ?? physicalWorktreeKey)(value);
      keys.add(physical);
      source?.add(physical);
    };
    for (const paths of subagentReferences.values()) {
      for (const value of paths) await add(value, sources?.pi);
    }
    const knownSessionIds = new Set(rows.map((row) => row.id));
    for (const meta of sources?.registry ?? store.getAll()) {
      const untrackedRegistration = meta.sessionId !== opts.excludeSessionId && !knownSessionIds.has(meta.sessionId);
      if (subagentReferences.has(meta.sessionId) || untrackedRegistration) {
        await add(meta.path, untrackedRegistration ? sources?.other : sources?.pi);
      }
    }
    for (const row of rows) {
      const hasSubagentRuns = subagentReferences.has(row.id);
      const excluded = row.currentDatabase && opts.excludeSessionId && row.id === opts.excludeSessionId;
      const isTerminal = row.status === 'archived' || row.status === 'deleted';
      const independentlyReferenced = (!hasSubagentRuns || sources !== undefined) && !excluded
        && !(row.source !== 'bot' && isTerminal
          && (!row.currentDatabase || opts.isSessionRuntimeAlive?.(row.id) !== true));
      if (!hasSubagentRuns && !independentlyReferenced) continue;
      const skipNonOwningWorkingDir = opts.excludeNonOwningCurrentDbWorkingDirRefs === true
        && row.currentDatabase
        && !hasSubagentRuns;
      for (const value of skipNonOwningWorkingDir ? [row.worktreePath] : [row.workingDir, row.worktreePath]) {
        if (value) await add(value, independentlyReferenced ? sources?.other : sources?.pi);
      }
    }
    return keys;
  } catch (err) {
    const suffix = opts.contextPath ? ` for ${opts.contextPath}` : '';
    log.warn(
      `[worktreeLiveRefs] failed to check live session references${suffix}; preserving`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function loadWorktreeReferenceDiagnostics(registry?: readonly WorktreeMeta[]) {
  const lookups = new Map<string, Promise<string | null>>();
  const realpath = (value: string): Promise<string | null> => {
    let lookup = lookups.get(value);
    if (!lookup) {
      lookup = fsPromises.realpath(value).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      lookups.set(value, lookup);
    }
    return lookup;
  };
  const physicalPath = async (value: string): Promise<string> => {
    const resolved = path.resolve(value);
    const real = await realpath(resolved);
    if (real !== null) return pathKey(real)!;
    const parent = path.dirname(resolved);
    if (parent === resolved) return physicalWorktreeKey(resolved);
    return pathKey(path.join(await physicalPath(parent), path.basename(resolved)))!;
  };
  const sources: ReferenceSources = { pi: new Set(), other: new Set(), physicalPath, registry };
  const paths = await readLiveSessionPathKeys({}, sources);
  return {
    physicalPath,
    hasPiReferences: !!paths && sources.pi.size > 0,
    async inspect(meta: ReferenceTarget, includeReason: boolean): Promise<{
      referenced: boolean | null;
      retentionReason?: 'pi-subagent-reference';
    }> {
      if (!paths) return { referenced: null };
      const logical = [meta.path, meta.quarantinePath].map(pathKey).filter((value) => value !== null);
      if (!logical.length) return { referenced: true };
      const targets = new Set(logical);
      try {
        for (const value of logical) {
          const real = pathKey(await realpath(value));
          if (real) targets.add(real);
        }
      } catch {
        return { referenced: true };
      }
      const candidates = [...targets];
      const referenced = matchesReference(candidates, paths);
      const retentionReason = includeReason && referenced
        && matchesReference(candidates, sources.pi) && !matchesReference(candidates, sources.other)
        ? 'pi-subagent-reference' : undefined;
      return { referenced, retentionReason };
    },
  };
}

type ReferenceTarget = Pick<WorktreeMeta, 'path' | 'quarantinePath'>;

export function hasLiveSessionReference(meta: ReferenceTarget, paths: LiveSessionPathKeys): boolean {
  if (!paths) return true;
  const targets = referenceTargets(meta);
  return !targets || matchesReference(targets, paths);
}

function referenceTargets(meta: ReferenceTarget): string[] | null {
  const targets = [meta.path, meta.quarantinePath]
    .map((value) => pathKey(value))
    .filter((value): value is string => value !== null);
  for (const value of [...targets]) {
    try {
      const real = pathKey(fs.realpathSync(value));
      if (real && !targets.includes(real)) targets.push(real);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  return targets.length ? targets : null;
}

function matchesReference(targets: readonly string[], paths: ReadonlySet<string>): boolean {
  for (const target of targets) {
    for (const candidate of paths) {
      const relative = path.relative(target, candidate);
      if (
        relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      ) {
        return true;
      }
    }
  }
  return false;
}
