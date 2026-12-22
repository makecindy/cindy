import { useEffect, useState } from 'react';

import type { InstalledGhost } from '../../shared/ghost';
import { installedGhostLogicalIdentity, pluginStoragePart } from '../../shared/pluginIdentity';
import { reconcileGlobalPluginTabs } from '../features/right-sidebar/globalTabs';
import { pruneGhostSettingsHeights } from './ghostSettingsHeight';
import { readInstalledGhostsSnapshot } from './useInstalledGhosts';
import { getDataOwnerGeneration } from '../contexts/dataOwnerGeneration';

export { pickGhostPanelMediaUri } from '../../shared/ghostPanelMedia';

export function syncGhostPanelRegistrations(ghosts: InstalledGhost[]): void {
  pruneGhostSettingsHeights(
    getDataOwnerGeneration().dataOwnerId,
    ghosts.map((g) => pluginStoragePart(installedGhostLogicalIdentity(g))),
  );
  reconcileGlobalPluginTabs(ghosts);
}

let initialSynced = false;

export function ensureGhostPanelsRegistered(): void {
  if (initialSynced) return;
  initialSynced = true;
  const api = window.electronAPI?.ghosts;
  if (!api) return;
  syncGhostPanelRegistrations(readInstalledGhostsSnapshot());
}

export function useGhostPanelsSync(onGhostsChanged?: (ghosts: InstalledGhost[]) => void): number {
  const [version, bump] = useState(0);
  useEffect(() => {
    const api = window.electronAPI?.ghosts;
    if (!api) return;
    const stop = api.onChanged(({ ghosts }) => {
      syncGhostPanelRegistrations(ghosts);
      onGhostsChanged?.(ghosts);
      bump((v) => v + 1);
    });
    onGhostsChanged?.(readInstalledGhostsSnapshot());
    return stop;
  }, [onGhostsChanged]);
  return version;
}

export function __resetGhostPanelsForTest(): void {
  initialSynced = false;
}
