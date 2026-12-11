import path from 'node:path';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { createTrustedBundledIdMatcher, isTrustedBuiltinSeedSource, readBuiltinSeededIds, recordBuiltinTombstone, clearBuiltinTombstone } from '../../desktop/src/main/cindy-brain/builtinGhostProvisioner.ts';

import { GhostManager, type GhostManagerOptions } from '../../desktop/src/main/cindy-brain/GhostManager.ts';
import { dataOwnerStorageKey, ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.ts';
import type { InstalledGhost } from '../../desktop/src/shared/ghost.ts';

export interface HostGhostManagerOptions {
  readonly userDataDir: string;
  readonly ownerId: string;
  readonly trustedSeedRoots?: readonly string[];
  readonly onChanged?: (ghosts: InstalledGhost[]) => void;
  readonly onUninstallSourceState?: GhostManagerOptions['onUninstallSourceState'];
  readonly log?: GhostManagerOptions['log'];
}

let cached: { key: string; manager: GhostManager } | null = null;

export function hostGhostManager(options: HostGhostManagerOptions): GhostManager {
  const ownerKey = dataOwnerStorageKey(options.ownerId);
  const key = `${options.userDataDir}\u0000${ownerKey}`;
  if (cached?.key === key) return cached.manager;
  cached?.manager.disposeNotificationIndex();
  const manager = createHostGhostManager(options);
  cached = { key, manager };
  return manager;
}

export function createHostGhostManager(options: HostGhostManagerOptions): GhostManager {
  const ownerKey = dataOwnerStorageKey(options.ownerId);
  const ownerRoot = ownerScopedPath(options.userDataDir, options.ownerId);
  const root = path.join(ownerRoot, 'cindy-brain');
  const layout = hostRuntimeLayout();
  const roots = [...(options.trustedSeedRoots ?? ['official', 'xd'].map(tier => path.join(layout.builtinGhostsDir, tier)))];
  const seeds = createTrustedBundledIdMatcher({ getSeedRootDirs: () => roots, isPackaged: () => layout.packaged });
  const manager = new GhostManager({
    isTrustedBundledId: seeds.isTrusted,
    prepareTrustedBundledIds: seeds.createScanMatcher,
    isTrustedBundledSource: (id, dir) => isTrustedBuiltinSeedSource(roots, id, dir),
    wasBuiltinSeeded: id => readBuiltinSeededIds(root).includes(id),
    recordBuiltinTombstone: id => recordBuiltinTombstone(root, id),
    clearBuiltinTombstone: id => clearBuiltinTombstone(root, id),
    getRootDir: () => root,
    getStateDir: () => path.join(ownerRoot, 'ghost-install-state'),
    getOwnerContextKey: () => ownerKey,
    getLocale: () => 'en',
    onUninstallSourceState: options.onUninstallSourceState ?? (async () => {
      throw new Error('Plugin account cleanup is unavailable');
    }),
    ...(options.log ? { log: options.log } : {}),
    ...(options.onChanged ? { onChanged: options.onChanged } : {}),
  });
  return manager;
}

export async function listInstalledGhosts(options: HostGhostManagerOptions): Promise<InstalledGhost[]> {
  return hostGhostManager(options).listAsync();
}
