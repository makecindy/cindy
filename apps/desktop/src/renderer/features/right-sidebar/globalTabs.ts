import { useSyncExternalStore } from 'react';

import { ghostPanelKind, type InstalledGhost } from '../../../shared/ghost';
import { paneEdgeRelativeToChat, type Layout } from '../../../shared/layoutTree';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { clearTabGroup, getTabGroupAssignments, setTabGroup, type TabGroupId } from './tabGroups';
import type { TabState } from './types';

const log = createLogger('rightSidebar.globalTabs');

const STORAGE_KEY_PREFIX = 'xdt:rightSidebarGlobalTabs:v1:';
const MAX_GLOBAL_TABS = 500;

export type PluginViewKind = 'panel' | 'main';

export interface PluginViewTabState {
  instanceId: string;
  resourceViewId?: string;
  resourceInput?: Record<string, unknown>;
  view?: PluginViewKind;
}

export function ghostHasDockedPanel(ghost: InstalledGhost): boolean {
  return ghost.manifest.panel !== undefined && ghost.manifest.panel.position !== 'tab';
}

export function effectivePluginView(
  state: PluginViewTabState | null | undefined,
  ghost: InstalledGhost | undefined,
): PluginViewKind {
  if (state?.view) return state.view;
  return ghost && ghostHasDockedPanel(ghost) ? 'panel' : 'main';
}

export function tabShowsPluginView(
  state: PluginViewTabState | null | undefined,
  ghost: InstalledGhost,
  requestedView: PluginViewKind = 'main',
): boolean {
  if (state?.resourceViewId) return false;
  const view = effectivePluginView(state, ghost);
  if (view === requestedView) return true;
  const panelHtml = ghost.manifest.panel?.html;
  return panelHtml !== undefined && panelHtml === ghost.manifest.mainView?.html;
}

export interface GlobalTabsSnapshot {
  tabs: TabState[];
  dismissedInstanceIds: string[];
  placedInstanceIds: string[];
  windowInstanceIds: string[];
  maximizedInstanceIds: string[];
}

const EMPTY: GlobalTabsSnapshot = Object.freeze({
  tabs: [],
  dismissedInstanceIds: [],
  placedInstanceIds: [],
  windowInstanceIds: [],
  maximizedInstanceIds: [],
}) as GlobalTabsSnapshot;

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && !!id) : [];
}

let cache: GlobalTabsSnapshot | null = null;
let cacheOwnerKey: string | null = null;
let activeGlobalTabId: string | null = null;
let selectionRevision = 0;
let unscopedSelectionOwner: ReturnType<typeof getDataOwnerGeneration> | null = null;
let activeSidebarSessionId: string | null | undefined = undefined;
const subscribers = new Set<() => void>();
let storageListenerWired = false;

function ownerKey(): string {
  return STORAGE_KEY_PREFIX + (getDataOwnerGeneration().dataOwnerId ?? 'none');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function sanitizeGlobalTabsSnapshot(raw: unknown): GlobalTabsSnapshot {
  if (!isPlainObject(raw)) return EMPTY;
  const tabs: TabState[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.tabs)) {
    for (const entry of raw.tabs) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)) continue;
      if (entry.kind !== 'plugin-view') continue;
      if (!isPlainObject(entry.state) || typeof entry.state.instanceId !== 'string') continue;
      seen.add(entry.id);
      tabs.push({
        id: entry.id,
        kind: 'plugin-view',
        state: {
          instanceId: entry.state.instanceId,
          ...(typeof entry.state.resourceViewId === 'string' ? { resourceViewId: entry.state.resourceViewId } : {}),
          ...(isPlainObject(entry.state.resourceInput) ? { resourceInput: entry.state.resourceInput } : {}),
          ...(entry.state.view === 'panel' || entry.state.view === 'main'
            ? { view: entry.state.view }
            : {}),
        } satisfies PluginViewTabState,
      });
      if (tabs.length >= MAX_GLOBAL_TABS) break;
    }
  }
  return {
    tabs,
    dismissedInstanceIds: stringList(raw.dismissedInstanceIds),
    placedInstanceIds: stringList(raw.placedInstanceIds),
    windowInstanceIds: stringList(raw.windowInstanceIds),
    maximizedInstanceIds: stringList(raw.maximizedInstanceIds),
  };
}

function load(): GlobalTabsSnapshot {
  try {
    const raw = window.localStorage.getItem(ownerKey());
    if (!raw) return EMPTY;
    return sanitizeGlobalTabsSnapshot(JSON.parse(raw));
  } catch {
    return EMPTY;
  }
}

function notify(): void {
  for (const cb of [...subscribers]) cb();
}

function ensureStorageListener(): void {
  if (storageListenerWired || typeof window === 'undefined') return;
  storageListenerWired = true;
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== cacheOwnerKey) return;
    cache = null;
    notify();
  });
}

function freshSnapshot(): GlobalTabsSnapshot {
  cache = null;
  return getGlobalTabsSnapshot();
}

export function getGlobalTabsSnapshot(): GlobalTabsSnapshot {
  const key = ownerKey();
  if (cache === null || cacheOwnerKey !== key) {
    cache = load();
    cacheOwnerKey = key;
    ensureStorageListener();
  }
  return cache;
}

export function getGlobalTabs(): TabState[] {
  return getGlobalTabsSnapshot().tabs;
}

export function isGlobalTabId(tabId: string): boolean {
  return getGlobalTabs().some((tab) => tab.id === tabId);
}

export function findGlobalTab(tabId: string): TabState | null {
  return getGlobalTabs().find((tab) => tab.id === tabId) ?? null;
}

function persist(next: GlobalTabsSnapshot): void {
  const key = ownerKey();
  cache = next;
  cacheOwnerKey = key;
  try {
    if (
      next.tabs.length === 0 &&
      next.dismissedInstanceIds.length === 0 &&
      next.placedInstanceIds.length === 0 &&
      next.windowInstanceIds.length === 0 &&
      next.maximizedInstanceIds.length === 0
    ) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(next));
    }
  } catch (err) {
    log.warn('persist global tabs failed', { err });
  }
  notify();
}

export function globalTabIdForInstance(instanceId: string): string {
  return `g_${instanceId}`;
}

export function defaultGroupForGhost(ghost: InstalledGhost, view?: PluginViewKind): TabGroupId {
  const { manifest } = ghost;
  const resolved = view ?? (ghostHasDockedPanel(ghost) ? 'panel' : 'main');
  if (resolved === 'main') {
    return manifest.mainView?.open === 'sidebar' ? (manifest.mainView.side ?? 'right') : 'right';
  }
  const position = manifest.panel?.position;
  return position && position !== 'tab' ? position : 'left';
}

export function addGlobalPluginTab(
  instanceId: string,
  opts?: { groupId?: TabGroupId; ghost?: InstalledGhost; view?: PluginViewKind; resourceViewId?: string; resourceInput?: Record<string, unknown> },
): TabState | null {
  const current = freshSnapshot();
  const existing = current.tabs.find(
    (tab) => (tab.state as PluginViewTabState | null)?.instanceId === instanceId &&
      (tab.state as PluginViewTabState).resourceViewId === opts?.resourceViewId,
  );
  const dismissed = current.dismissedInstanceIds.filter((id) => id !== instanceId);
  if (existing) {
    if (opts?.groupId) setTabGroup(existing.id, opts.groupId);
    const existingState = existing.state as PluginViewTabState;
    const wantedView = opts?.view;
    const switched =
      wantedView !== undefined && effectivePluginView(existingState, opts?.ghost) !== wantedView;
    const changedInput = Boolean(opts?.resourceViewId);
    const next = switched || changedInput
      ? { ...existing, state: { ...existingState, ...(switched ? { view: wantedView } : {}),
          ...(changedInput ? { resourceInput: opts?.resourceInput ?? {} } : {}) } as PluginViewTabState }
      : existing;
    if (switched || changedInput || dismissed.length !== current.dismissedInstanceIds.length) {
      persist({
        ...current,
        tabs: switched || changedInput ? current.tabs.map((tab) => (tab === existing ? next : tab)) : current.tabs,
        dismissedInstanceIds: dismissed,
      });
    }
    return next;
  }
  if (current.tabs.length >= MAX_GLOBAL_TABS) {
    log.warn('global tab limit reached', { instanceId });
    return null;
  }
  const view: PluginViewKind | undefined =
    opts?.view ?? (opts?.ghost ? effectivePluginView(undefined, opts.ghost) : undefined);
  const tab: TabState = {
    id: opts?.resourceViewId ? `${globalTabIdForInstance(instanceId)}_view_${opts.resourceViewId}` : globalTabIdForInstance(instanceId),
    kind: 'plugin-view',
    state: { instanceId, ...(view ? { view } : {}), ...(opts?.resourceViewId ? { resourceViewId: opts.resourceViewId } : {}),
      ...(opts?.resourceInput ? { resourceInput: opts.resourceInput } : {}) } satisfies PluginViewTabState,
  };
  let placed = current.placedInstanceIds;
  if (opts?.groupId) {
    setTabGroup(tab.id, opts.groupId);
  } else if (opts?.ghost && !placed.includes(instanceId)) {
    setTabGroup(tab.id, defaultGroupForGhost(opts.ghost, view));
    placed = [...placed, instanceId];
  }
  persist({
    ...current,
    tabs: [...current.tabs, tab],
    dismissedInstanceIds: dismissed,
    placedInstanceIds: placed,
  });
  return tab;
}

export function removeGlobalTab(tabId: string): void {
  const current = freshSnapshot();
  const tab = current.tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return;
  const instanceId = (tab.state as PluginViewTabState).instanceId;
  const dismissed = current.dismissedInstanceIds.includes(instanceId)
    ? current.dismissedInstanceIds
    : [...current.dismissedInstanceIds, instanceId];
  if (activeGlobalTabId === tabId) setActiveGlobalTabId(null);
  persist({
    ...current,
    tabs: current.tabs.filter((candidate) => candidate.id !== tabId),
    dismissedInstanceIds: dismissed,
  });
  if (!isSidebarTabWindow() && isTabPoppedOut(tabId)) {
    void window.electronAPI?.sidebarTabWindow?.closeForTab(tabId).catch((err) => {
      log.warn('close sidebar tab window for removed global tab failed', { tabId, err });
    });
  }
}

export function reorderGlobalTabs(orderedIds: string[]): void {
  const current = freshSnapshot();
  if (orderedIds.length !== current.tabs.length) return;
  const byId = new Map(current.tabs.map((tab) => [tab.id, tab]));
  const next: TabState[] = [];
  for (const id of orderedIds) {
    const tab = byId.get(id);
    if (!tab) return;
    next.push(tab);
  }
  persist({ ...current, tabs: next });
}

export function rememberPluginWindowPlacement(instanceId: string, inWindow: boolean): void {
  const current = freshSnapshot();
  const has = current.windowInstanceIds.includes(instanceId);
  if (has === inWindow) return;
  persist({
    ...current,
    windowInstanceIds: inWindow
      ? [...current.windowInstanceIds, instanceId]
      : current.windowInstanceIds.filter((id) => id !== instanceId),
  });
}

export function isPluginWindowPlacement(instanceId: string): boolean {
  return getGlobalTabsSnapshot().windowInstanceIds.includes(instanceId);
}

export function rememberPluginMaximized(instanceId: string, maximized: boolean): void {
  const current = freshSnapshot();
  const has = current.maximizedInstanceIds.includes(instanceId);
  if (has === maximized) return;
  persist({
    ...current,
    maximizedInstanceIds: maximized
      ? [...current.maximizedInstanceIds, instanceId]
      : current.maximizedInstanceIds.filter((id) => id !== instanceId),
  });
}

export function isPluginMaximizedPlacement(instanceId: string): boolean {
  return getGlobalTabsSnapshot().maximizedInstanceIds.includes(instanceId);
}

export function pluginInstanceIdOfTab(tab: TabState | null | undefined): string | null {
  if (!tab || (tab.kind !== 'plugin-task' && tab.kind !== 'plugin-view')) return null;
  const state = tab.state as { instanceId?: unknown } | null;
  return typeof state?.instanceId === 'string' && state.instanceId ? state.instanceId : null;
}

export function hasPluginPlacementMemory(instanceId: string): boolean {
  const current = getGlobalTabsSnapshot();
  const tabId = globalTabIdForInstance(instanceId);
  return (
    current.windowInstanceIds.includes(instanceId) ||
    current.maximizedInstanceIds.includes(instanceId) ||
    current.placedInstanceIds.includes(instanceId) ||
    tabId in getTabGroupAssignments()
  );
}

export function resetPluginPlacement(instanceId: string, ghost?: InstalledGhost): void {
  const current = freshSnapshot();
  const tabId = globalTabIdForInstance(instanceId);
  clearTabGroup(tabId);
  const presentTab = current.tabs.find((tab) => tab.id === tabId);
  let placed = current.placedInstanceIds.filter((id) => id !== instanceId);
  if (presentTab && ghost) {
    setTabGroup(
      tabId,
      defaultGroupForGhost(
        ghost,
        effectivePluginView(presentTab.state as PluginViewTabState, ghost),
      ),
    );
    placed = [...placed, instanceId];
  }
  persist({
    ...current,
    placedInstanceIds: placed,
    windowInstanceIds: current.windowInstanceIds.filter((id) => id !== instanceId),
    maximizedInstanceIds: current.maximizedInstanceIds.filter((id) => id !== instanceId),
  });
}

export function globalTabTitleForGhost(ghost: InstalledGhost, view?: PluginViewKind): string {
  const { manifest } = ghost;
  const resolved = view ?? effectivePluginView(undefined, ghost);
  const first = resolved === 'main' ? manifest.mainView?.title : manifest.panel?.title;
  const second = resolved === 'main' ? manifest.panel?.title : manifest.mainView?.title;
  return first ?? second ?? manifest.name;
}

export function findGlobalTabByInstance(instanceId: string): TabState | null {
  return (
    getGlobalTabs().find(
      (tab) => (tab.state as PluginViewTabState | null)?.instanceId === instanceId && !(tab.state as PluginViewTabState).resourceViewId,
    ) ?? null
  );
}

export function isAutoGlobalPanelGhost(ghost: InstalledGhost): boolean {
  return (
    ghost.enabled !== false &&
    ghost.manifest.panel !== undefined &&
    ghost.manifest.panel.position !== 'tab'
  );
}

export function isGlobalTabCapableGhost(ghost: InstalledGhost): boolean {
  return (
    ghost.enabled !== false &&
    (ghost.manifest.mainView !== undefined || isAutoGlobalPanelGhost(ghost))
  );
}

const LEGACY_PANEL_BUBBLE_KEY = 'xdt:ghostPanelBubble:v1';

function legacyMinimizedInstanceIds(): Set<string> {
  const out = new Set<string>();
  try {
    const raw = window.localStorage.getItem(LEGACY_PANEL_BUBBLE_KEY);
    if (!raw) return out;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out;
    for (const [id, entry] of Object.entries(parsed)) {
      if ((entry as { minimized?: unknown } | null)?.minimized === true) out.add(id);
    }
  } catch {
  }
  return out;
}

function legacyPanelEdge(instanceId: string): TabGroupId | null {
  try {
    const layout = window.electronAPI?.layout?.getStateSync().layout as Layout | undefined;
    return layout ? paneEdgeRelativeToChat(layout, ghostPanelKind(instanceId)) : null;
  } catch {
    return null;
  }
}

export function reconcileGlobalPluginTabs(ghosts: readonly InstalledGhost[]): void {
  const current = freshSnapshot();
  const installed = new Map(ghosts.map((ghost) => [installedGhostStoragePart(ghost), ghost]));
  let tabs = current.tabs.filter((tab) =>
    installed.has((tab.state as PluginViewTabState).instanceId),
  );
  let dismissed = current.dismissedInstanceIds.filter((id) => installed.has(id));
  let placed = current.placedInstanceIds.filter((id) => installed.has(id));
  const windowed = current.windowInstanceIds.filter((id) => installed.has(id));
  const maximized = current.maximizedInstanceIds.filter((id) => installed.has(id));
  const present = new Set(tabs.map((tab) => (tab.state as PluginViewTabState).instanceId));
  let legacyMinimized: Set<string> | undefined;
  for (const [instanceId, ghost] of installed) {
    if (!isAutoGlobalPanelGhost(ghost)) continue;
    if (present.has(instanceId) || dismissed.includes(instanceId)) continue;
    const tabId = globalTabIdForInstance(instanceId);
    if (!placed.includes(instanceId)) {
      legacyMinimized ??= legacyMinimizedInstanceIds();
      if (legacyMinimized.has(instanceId)) {
        dismissed = [...dismissed, instanceId];
        continue;
      }
      setTabGroup(tabId, legacyPanelEdge(instanceId) ?? defaultGroupForGhost(ghost, 'panel'));
      placed = [...placed, instanceId];
    }
    tabs = [...tabs, { id: tabId, kind: 'plugin-view', state: { instanceId, view: 'panel' } }];
    present.add(instanceId);
  }
  if (
    tabs.length === current.tabs.length &&
    tabs.every((tab, index) => tab === current.tabs[index]) &&
    dismissed.length === current.dismissedInstanceIds.length &&
    placed.length === current.placedInstanceIds.length &&
    windowed.length === current.windowInstanceIds.length &&
    maximized.length === current.maximizedInstanceIds.length
  ) {
    return;
  }
  if (activeGlobalTabId && !tabs.some((tab) => tab.id === activeGlobalTabId)) {
    activeGlobalTabId = null;
  }
  for (const id of current.placedInstanceIds) {
    if (!installed.has(id)) clearTabGroup(globalTabIdForInstance(id));
  }
  for (const tab of current.tabs) if (!tabs.includes(tab)) clearTabGroup(tab.id);
  persist({
    tabs,
    dismissedInstanceIds: dismissed,
    placedInstanceIds: placed,
    windowInstanceIds: windowed,
    maximizedInstanceIds: maximized,
  });
}

export function getActiveGlobalTabId(): string | null {
  if (activeGlobalTabId && !isGlobalTabId(activeGlobalTabId)) activeGlobalTabId = null;
  return activeGlobalTabId;
}

const selectionWarnings = new Map<'read' | 'write', number>();

function warnSelectionStorage(operation: 'read' | 'write', error: unknown): void {
  const now = Date.now();
  const previous = selectionWarnings.get(operation);
  if (previous !== undefined && now - previous < 60_000) return;
  selectionWarnings.set(operation, now);
  const reason = error instanceof DOMException && error.name === 'QuotaExceededError'
    ? 'quota'
    : error instanceof DOMException && error.name === 'SecurityError' ? 'access' : 'unknown';
  log.warn('sidebar selection storage unavailable', { operation, reason });
}

function persistGlobalSelection(sessionId: string, tabId: string | null): void {
  try {
    const key = globalSelectionKey(sessionId);
    if (tabId) window.sessionStorage.setItem(key, tabId);
    else window.sessionStorage.removeItem(key);
  } catch (error) {
    warnSelectionStorage('write', error);
  }
}

export function captureSidebarSelection(): () => boolean {
  const revision = selectionRevision;
  const owner = getDataOwnerGeneration();
  return () => revision === selectionRevision && owner === getDataOwnerGeneration();
}

function applyGlobalSelection(next: string | null, unscoped = false): void {
  selectionRevision += 1;
  unscopedSelectionOwner = next && unscoped ? getDataOwnerGeneration() : null;
  if (next === activeGlobalTabId) return;
  activeGlobalTabId = next;
  notify();
}

export function setActiveGlobalTabId(tabId: string | null): void {
  const next = tabId && isGlobalTabId(tabId) ? tabId : null;
  const nextUnscopedOwner = next && !activeSidebarSessionId ? getDataOwnerGeneration() : null;
  if (next === activeGlobalTabId && unscopedSelectionOwner === nextUnscopedOwner) return;
  if (activeSidebarSessionId) persistGlobalSelection(activeSidebarSessionId, next);
  applyGlobalSelection(next, !activeSidebarSessionId);
}

function readRememberedGlobalSelection(sessionId: string): string | null {
  try {
    return window.sessionStorage.getItem(globalSelectionKey(sessionId));
  } catch (error) {
    warnSelectionStorage('read', error);
    return null;
  }
}

export function readGlobalSelectionForSession(sessionId: string): string | null {
  if (activeSidebarSessionId === sessionId) return activeGlobalTabId;
  const remembered = readRememberedGlobalSelection(sessionId);
  return remembered && isGlobalTabId(remembered) ? remembered : null;
}

export function restoreGlobalSelectionForSession(sessionId: string, tabId: string): void {
  if (!isGlobalTabId(tabId)) return;
  if (activeSidebarSessionId === sessionId) {
    if (activeGlobalTabId === null) setActiveGlobalTabId(tabId);
    return;
  }
  if (readRememberedGlobalSelection(sessionId) === null) persistGlobalSelection(sessionId, tabId);
}

export function isGlobalSelectionUnscoped(): boolean {
  return activeGlobalTabId !== null && unscopedSelectionOwner === getDataOwnerGeneration();
}

export function clearGlobalSelectionForSession(sessionId: string): void {
  persistGlobalSelection(sessionId, null);
  if (activeSidebarSessionId === sessionId || (!activeSidebarSessionId && unscopedSelectionOwner === getDataOwnerGeneration())) {
    applyGlobalSelection(null);
  }
}

export function getActiveSidebarSessionId(): string | null | undefined {
  return activeSidebarSessionId;
}

function globalSelectionKey(sessionId: string): string {
  return JSON.stringify([ownerKey(), 'sidebar-selection', sessionId]);
}

export function setActiveSidebarSessionId(
  sessionId: string | null | undefined,
  options?: { restoreSelection: boolean },
): void {
  if (activeSidebarSessionId === sessionId) return;
  selectionRevision += 1;
  const previous = activeSidebarSessionId;
  activeSidebarSessionId = sessionId;
  if (previous && sidebarSessionLeaveListeners.size > 0) queueMicrotask(() => {
    if (activeSidebarSessionId === previous) return;
    for (const listener of [...sidebarSessionLeaveListeners]) listener(previous);
  });
  if (!options?.restoreSelection || !sessionId) return;
  let remembered = readRememberedGlobalSelection(sessionId);
  if (remembered && !isGlobalTabId(remembered)) {
    persistGlobalSelection(sessionId, null);
    remembered = null;
  }
  if (!remembered && unscopedSelectionOwner === getDataOwnerGeneration() && getActiveGlobalTabId()) return;
  applyGlobalSelection(remembered);
}

type SidebarSessionLeaveListener = (sessionId: string) => void;
const sidebarSessionLeaveListeners = new Set<SidebarSessionLeaveListener>();

export function subscribeSidebarSessionLeave(listener: SidebarSessionLeaveListener): () => void {
  sidebarSessionLeaveListeners.add(listener);
  return () => {
    sidebarSessionLeaveListeners.delete(listener);
  };
}

export function isSidebarSessionActive(sessionId: string): boolean {
  return activeSidebarSessionId === undefined || activeSidebarSessionId === sessionId;
}

type RevealSessionTabListener = (sessionId: string, tabId: string) => void;
const revealListeners = new Set<RevealSessionTabListener>();

export function requestRevealSessionTab(sessionId: string, tabId: string): void {
  for (const listener of revealListeners) listener(sessionId, tabId);
}

export function subscribeRevealSessionTab(listener: RevealSessionTabListener): () => void {
  revealListeners.add(listener);
  return () => {
    revealListeners.delete(listener);
  };
}

export function subscribeGlobalTabs(cb: () => void): () => void {
  getGlobalTabsSnapshot();
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

export function useGlobalTabs(): TabState[] {
  return useSyncExternalStore(subscribeGlobalTabs, getGlobalTabs);
}

export function useActiveGlobalTabId(): string | null {
  return useSyncExternalStore(subscribeGlobalTabs, getActiveGlobalTabId);
}

export function __resetGlobalTabsForTest(): void {
  cache = null;
  cacheOwnerKey = null;
  activeGlobalTabId = null;
  unscopedSelectionOwner = null;
  activeSidebarSessionId = undefined;
  selectionWarnings.clear();
  subscribers.clear();
}
