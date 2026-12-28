import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { createTrustedBundledIdMatcher, isTrustedBuiltinSeedSource, readBuiltinSeededIds, recordBuiltinTombstone, clearBuiltinTombstone } from '../../desktop/src/main/cindy-brain/builtinGhostProvisioner.ts';

import { snapshotFileOpeners } from '../../desktop/src/main/cindy-brain/fileOpenerPrefs.ts';
import { GhostManager, type GhostManagerOptions } from '../../desktop/src/main/cindy-brain/GhostManager.ts';
import type { PluginInstanceReceiptFact, PluginInstanceRecord } from '../../desktop/src/main/cindy-brain/pluginInstanceRegistry.ts';
import {
  projectPluginInstallationSource,
  projectPluginOrganizationAdopted,
  projectPluginPublishingSource,
} from '../../desktop/src/main/cindy-brain/pluginPublishingSource.ts';
import { PluginMarketLedger, type PluginMarketAuthorizationLookup } from '../../desktop/src/main/plugin-market/ledger.ts';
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

type EvidenceReader = NonNullable<GhostManagerOptions['readUnconfirmedConfirmationEvidence']>;
const evidence = new AsyncLocalStorage<{ manager: GhostManager; read: EvidenceReader }>();
const trustedSeedRoots = new WeakMap<GhostManager, readonly string[]>();

export function marketSeedRoots(manager: GhostManager): readonly string[] {
  return trustedSeedRoots.get(manager) ?? [];
}

export async function confirmHostMarketInstance(manager: GhostManager, ghost: InstalledGhost, read: EvidenceReader) {
  const scope = { manager, read };
  try { return await evidence.run(scope, () => manager.confirmUpdatedInstanceNamespace(ghost)); }
  finally { scope.read = () => null; }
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
  const ledger = new PluginMarketLedger(path.join(ownerRoot, 'plugin-market', 'ledger.v1.json'));
  const sourcesForInstance = (record: PluginInstanceRecord, receipt: PluginInstanceReceiptFact | null | undefined) => {
    try {
      const market = ledger.installationForAuthorizationReadOnly({ ghostId: record.ghostId, namespace: record.namespace });
      const lookup: PluginMarketAuthorizationLookup = market ? { kind: 'found', record: market } : { kind: 'absent' };
      return {
        publishingSource: projectPluginPublishingSource(record, receipt, lookup),
        installationSource: projectPluginInstallationSource(record, receipt, lookup),
        organizationAdopted: projectPluginOrganizationAdopted(record, receipt, lookup),
      };
    } catch {
      return {
        publishingSource: projectPluginPublishingSource(record, receipt, { kind: 'invalid' }),
        installationSource: projectPluginInstallationSource(record, receipt, { kind: 'invalid' }),
      };
    }
  };
  const manager: GhostManager = new GhostManager({
    snapshotFileOpeners,
    sourcesForInstance,
    readUnconfirmedConfirmationEvidence: record => {
      const scope = evidence.getStore();
      return scope?.manager === manager ? scope.read(record) : null;
    },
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
  trustedSeedRoots.set(manager, roots);
  return manager;
}

export async function listInstalledGhosts(options: HostGhostManagerOptions): Promise<InstalledGhost[]> {
  return hostGhostManager(options).listAsync();
}
