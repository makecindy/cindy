import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { acceptPluginViewIntent, capturePluginViewIntent } from '@/cindy-brain/pluginViewUsage';

import type { InstalledGhost } from '../../../shared/ghost';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { createLogger } from '@/lib/logger';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import {
  addGlobalPluginTab,
  findGlobalTabByInstance,
  resetPluginPlacement,
  tabShowsPluginView,
  type PluginViewKind,
  type PluginViewTabState,
  isPluginWindowPlacement,
  rememberPluginWindowPlacement,
  removeGlobalTab,
  setActiveGlobalTabId,
  useGlobalTabs,
} from './globalTabs';
import { requestRightSidebarVisibility } from './lib/sidebarCommands';
import { getTabGroup } from './tabGroups';

const log = createLogger('rightSidebar.pluginPlacement');

export type PluginOpenTarget = 'page' | 'sidebar' | 'window';

function existingPluginViewTab(ghost: InstalledGhost, view: PluginViewKind = 'main') {
  const existing = findGlobalTabByInstance(installedGhostStoragePart(ghost));
  if (!existing) return null;
  return tabShowsPluginView(existing.state as PluginViewTabState, ghost, view) ? existing : null;
}

export function resolvePluginOpenTarget(ghost: InstalledGhost): PluginOpenTarget {
  const instanceId = installedGhostStoragePart(ghost);
  const existing = existingPluginViewTab(ghost);
  if (existing) return isTabPoppedOut(existing.id) ? 'window' : 'sidebar';
  if (isPluginWindowPlacement(instanceId)) return 'window';
  const open = ghost.manifest.mainView?.open;
  if (open === 'sidebar' || open === 'window') return open;
  return 'page';
}

async function returnPluginTabFromWindow(tabId: string): Promise<void> {
  if (!isTabPoppedOut(tabId)) return;
  try {
    await window.electronAPI?.sidebarTabWindow?.returnTab?.(tabId);
  } catch (err) {
    log.warn('return plugin tab from window failed', { tabId, err });
  }
}

export async function openPluginInSidebar(
  ghost: InstalledGhost,
  view: PluginViewKind = 'main',
): Promise<void> {
  const instanceId = installedGhostStoragePart(ghost);
  const tab = addGlobalPluginTab(instanceId, { ghost, view });
  if (!tab) return;
  const activation = capturePluginViewIntent(instanceId, 'panel');
  await returnPluginTabFromWindow(tab.id);
  rememberPluginWindowPlacement(instanceId, false);
  setActiveGlobalTabId(tab.id);
  if (getTabGroup(tab.id) === 'right') requestRightSidebarVisibility('open');
  acceptPluginViewIntent(activation, ghost);
}

export function openPluginInWindow(ghost: InstalledGhost): void {
  const instanceId = installedGhostStoragePart(ghost);
  const api = window.electronAPI?.sidebarTabWindow;
  const tab = addGlobalPluginTab(instanceId, { ghost, view: 'main' });
  if (!tab || !api) return;
  const activation = capturePluginViewIntent(instanceId, 'panel');
  if (isSidebarTabWindow() || !api.open) {
    setActiveGlobalTabId(tab.id);
    acceptPluginViewIntent(activation, ghost);
    return;
  }
  rememberPluginWindowPlacement(instanceId, true);
  if (isTabPoppedOut(tab.id)) {
    void api.focus(tab.id).then(() => acceptPluginViewIntent(activation, ghost))
      .catch((err) => log.warn('focus plugin window failed', { err }));
    return;
  }
  void api
    .open({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
      handoff: null,
    })
    .then(() => acceptPluginViewIntent(activation, ghost))
    .catch((err) => {
      log.warn('pop out plugin view failed', { instanceId, err });
      rememberPluginWindowPlacement(instanceId, false);
      setActiveGlobalTabId(tab.id);
      acceptPluginViewIntent(activation, ghost);
    });
}

export async function resetPluginPlacementAndReturn(ghost: InstalledGhost): Promise<void> {
  const instanceId = installedGhostStoragePart(ghost);
  const existing = findGlobalTabByInstance(instanceId);
  if (existing) await returnPluginTabFromWindow(existing.id);
  resetPluginPlacement(instanceId, ghost);
}

export function focusExistingPluginTab(ghost: InstalledGhost, view: PluginViewKind = 'main'): boolean {
  const existing = existingPluginViewTab(ghost, view);
  if (!existing) return false;
  const activation = capturePluginViewIntent(installedGhostStoragePart(ghost), 'panel');
  if (isTabPoppedOut(existing.id)) {
    void window.electronAPI?.sidebarTabWindow?.focus(existing.id)
      .then(() => acceptPluginViewIntent(activation, ghost)).catch(() => undefined);
    return true;
  }
  setActiveGlobalTabId(existing.id);
  if (getTabGroup(existing.id) === 'right') requestRightSidebarVisibility('open');
  acceptPluginViewIntent(activation, ghost);
  return true;
}

export function isSingleInstanceView(ghost: InstalledGhost): boolean {
  return ghost.manifest.mainView?.multiple !== true;
}

export function useSingleInstanceViewGuard(ghost: InstalledGhost | null): void {
  const navigate = useNavigate();
  const globalTabs = useGlobalTabs();
  const instanceId = ghost ? installedGhostStoragePart(ghost) : null;
  const single = ghost ? isSingleInstanceView(ghost) : false;
  const settledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!instanceId || !single) {
      settledRef.current = null;
      return;
    }
    const existing = globalTabs.find(
      (tab) =>
        (tab.state as PluginViewTabState | null)?.instanceId === instanceId &&
        ghost !== null &&
        tabShowsPluginView(tab.state as PluginViewTabState, ghost),
    );
    if (settledRef.current !== instanceId) {
      settledRef.current = instanceId;
      if (existing) removeGlobalTab(existing.id);
      return;
    }
    if (existing) {
      navigate('/', { replace: true });
    }
  }, [ghost, globalTabs, instanceId, navigate, single]);
}
