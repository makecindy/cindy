import path from 'node:path';

export interface GhostRepoRootDeps {
  userDataDir: string;
  exists(p: string): boolean;
  rename(from: string, to: string): void;
  log: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
  };
}

export interface GhostRepoRootCacheEntry {
  ownerScopeKey: string;
  rootDir: string;
}

export function resolveGhostRepoRoot(deps: GhostRepoRootDeps): string {
  const root = path.join(deps.userDataDir, 'cindy-brain');
  const legacy = path.join(deps.userDataDir, 'brain');
  try {
    if (deps.exists(legacy)) {
      if (!deps.exists(root)) {
        deps.rename(legacy, root);
        deps.log.info('ghost repo dir migrated', { from: legacy, to: root });
      } else {
        deps.log.warn('both legacy and new ghost repo dirs exist, using new dir', {
          legacy,
          root,
        });
      }
    }
  } catch (err) {
    deps.log.warn('ghost repo dir migration failed, keep using legacy dir', {
      err: String(err),
    });
    return legacy;
  }
  return root;
}

export function resolveCachedGhostRepoRoot(
  cache: GhostRepoRootCacheEntry | null,
  ownerScopeKey: string,
  deps: GhostRepoRootDeps,
): GhostRepoRootCacheEntry {
  if (cache?.ownerScopeKey === ownerScopeKey) return cache;
  return {
    ownerScopeKey,
    rootDir: resolveGhostRepoRoot(deps),
  };
}
