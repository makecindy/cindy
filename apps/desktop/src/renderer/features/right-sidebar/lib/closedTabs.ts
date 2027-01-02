import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { groupIdFromBotGroupSidebarSessionId } from '@/features/bots/botGroupSidebarSessionId';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { sanitizeLogicalBrowserUrl } from '../../../../shared/rsbBrowserBridge';
import { parseSidebarMediaPreview } from '../../../../shared/sidebarMediaPreview';
import {
  getTabGroup,
  getTabGroupAssignments,
  tabGroupOf,
  type TabGroupId,
} from '../tabGroups';
import type { TabKindId, TabState } from '../types';
import {
  _resetExternalFileTabsForTests,
  getTabExternalFilePath,
} from './externalFileTabs';
import { findNativePopupSurfaceForTab } from './nativePopupTabs';
import { isPopupSpawnedTab } from './popupTabs';

interface RestorableWebBrowserState {
  url: string;
  title: string;
  favicon: string | null;
  isAudible: boolean;
}

interface RestorableFileBrowserState {
  selectedFilePath: string | null;
  previewHtmlPath?: string | null;
  currentDirectory?: string;
  externalFilePath?: string | null;
  externalFileNonce?: number;
}

export type RestorableClosedTabKind = 'web-browser' | 'file-browser' | 'media-preview' | 'review';

export const MAX_CLOSED_TABS_PER_SESSION = 10;

const RESTORABLE_CLOSED_TAB_KINDS = new Set<TabKindId>([
  'web-browser',
  'file-browser',
  'media-preview',
  'review',
]);

export interface ClosedSidebarTabRecord {
  kind: RestorableClosedTabKind;
  state: unknown;
  index: number;
  groupId: TabGroupId;
  groupIndex: number;
  seq: number;
}

export interface CapturedClosedSidebarTab {
  kind: RestorableClosedTabKind;
  state: unknown;
  index: number;
  groupId: TabGroupId;
  groupIndex: number;
  generation: number;
}

export interface ClaimedClosedSidebarTab {
  record: ClosedSidebarTabRecord;
  generation: number;
}

const closedTabsBySession = new Map<string, ClosedSidebarTabRecord[]>();
let closedTabsGeneration = 0;
let nextClosedTabSeq = 1;
let trackedOwner: DataOwnerGeneration = getDataOwnerGeneration();

function ownersMatch(a: DataOwnerGeneration, b: DataOwnerGeneration): boolean {
  return a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
}

function syncOwnerScope(): void {
  const current = getDataOwnerGeneration();
  if (ownersMatch(trackedOwner, current)) return;
  trackedOwner = current;
  clearAllClosedTabs();
}

subscribeDataOwnerGeneration(() => {
  syncOwnerScope();
});

export function isRestorableClosedTabKind(kind: TabKindId): kind is RestorableClosedTabKind {
  return RESTORABLE_CLOSED_TAB_KINDS.has(kind);
}

export function sanitizeRestorableBrowserUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return 'about:blank';
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return 'about:blank';
  const sanitized = sanitizeLogicalBrowserUrl(trimmed);
  if (!sanitized) return null;
  if (sanitized.toLowerCase().startsWith('about:') && sanitized !== 'about:blank') return null;
  return sanitized;
}

function cloneJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

export function sanitizeClosedTabState(
  kind: RestorableClosedTabKind,
  rawState: unknown,
): { ok: true; state: unknown } | { ok: false } {
  if (kind === 'web-browser') {
    if (rawState === null || rawState === undefined) {
      const fallback: RestorableWebBrowserState = {
        url: 'about:blank',
        title: '',
        favicon: null,
        isAudible: false,
      };
      return { ok: true, state: fallback };
    }
    if (typeof rawState !== 'object' || Array.isArray(rawState)) return { ok: false };
    const obj = rawState as Record<string, unknown>;
    if (typeof obj.nativePopupSurfaceId === 'string' && obj.nativePopupSurfaceId.length > 0) {
      return { ok: false };
    }
    if (obj.pluginPreview !== undefined && obj.pluginPreview !== null) {
      return { ok: false };
    }
    const url = sanitizeRestorableBrowserUrl(obj.url);
    if (url === null) return { ok: false };
    const title = typeof obj.title === 'string' ? obj.title : '';
    const next: RestorableWebBrowserState = {
      url,
      title,
      favicon: null,
      isAudible: false,
    };
    return { ok: true, state: next };
  }

  if (kind === 'file-browser') {
    if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) {
      const fallback: RestorableFileBrowserState = { selectedFilePath: null };
      return { ok: true, state: fallback };
    }
    const obj = rawState as Record<string, unknown>;
    const selectedFilePath = typeof obj.selectedFilePath === 'string' ? obj.selectedFilePath : null;
    const externalFilePath =
      typeof obj.externalFilePath === 'string' && obj.externalFilePath
        ? obj.externalFilePath
        : undefined;
    const next: RestorableFileBrowserState = {
      selectedFilePath,
      ...(typeof selectedFilePath === 'string' && obj.previewHtmlPath === selectedFilePath
        ? { previewHtmlPath: selectedFilePath }
        : {}),
      ...(typeof obj.currentDirectory === 'string' ? { currentDirectory: obj.currentDirectory } : {}),
      ...(externalFilePath ? { externalFilePath } : {}),
      ...(externalFilePath && typeof obj.externalFileNonce === 'number'
        ? { externalFileNonce: obj.externalFileNonce }
        : {}),
    };
    return { ok: true, state: next };
  }

  if (kind === 'media-preview') {
    const preview = parseSidebarMediaPreview(rawState);
    if (!preview) return { ok: false };
    return { ok: true, state: { ...preview } };
  }

  if (rawState === null || rawState === undefined) {
    return { ok: true, state: null };
  }
  if (typeof rawState !== 'object' || Array.isArray(rawState)) {
    return { ok: true, state: null };
  }
  return { ok: true, state: cloneJsonSafe(rawState) };
}

function isReopenDisabledSession(sessionId: string | null | undefined): boolean {
  return !sessionId || groupIdFromBotGroupSidebarSessionId(sessionId) !== null;
}

export function captureClosedTabRecord(
  sessionId: string,
  tab: TabState,
  tabs: readonly TabState[],
  index: number,
): CapturedClosedSidebarTab | null {
  syncOwnerScope();
  if (isReopenDisabledSession(sessionId)) return null;
  if (isSidebarTabWindow()) return null;
  if (!isRestorableClosedTabKind(tab.kind)) return null;
  if (tab.kind === 'web-browser') {
    if (isPopupSpawnedTab(tab.id) || findNativePopupSurfaceForTab(tab.id) !== null) {
      return null;
    }
  }
  let rawState = tab.state;
  if (tab.kind === 'file-browser') {
    const liveExternalFilePath = getTabExternalFilePath(tab.id);
    if (liveExternalFilePath) {
      const base =
        rawState && typeof rawState === 'object' && !Array.isArray(rawState)
          ? (rawState as Record<string, unknown>)
          : {};
      if (typeof base.selectedFilePath !== 'string' && !base.externalFilePath) {
        rawState = {
          ...base,
          selectedFilePath: null,
          externalFilePath: liveExternalFilePath,
          externalFileNonce: 1,
        };
      }
    }
  }
  const sanitized = sanitizeClosedTabState(tab.kind, rawState);
  if (!sanitized.ok) return null;
  const groupId = getTabGroup(tab.id);
  const assignments = getTabGroupAssignments();
  let groupIndex = 0;
  for (let i = 0; i < index && i < tabs.length; i += 1) {
    if (tabGroupOf(assignments, tabs[i].id) === groupId) {
      groupIndex += 1;
    }
  }
  return {
    kind: tab.kind,
    state: sanitized.state,
    index,
    groupId,
    groupIndex,
    generation: closedTabsGeneration,
  };
}

export function recordClosedTab(
  sessionId: string,
  candidate: CapturedClosedSidebarTab,
): void {
  syncOwnerScope();
  if (isReopenDisabledSession(sessionId) || candidate.generation !== closedTabsGeneration) return;
  const stack = closedTabsBySession.get(sessionId) ?? [];
  stack.push({
    kind: candidate.kind,
    state: candidate.state,
    index: candidate.index,
    groupId: candidate.groupId,
    groupIndex: candidate.groupIndex,
    seq: nextClosedTabSeq++,
  });
  if (stack.length > MAX_CLOSED_TABS_PER_SESSION) {
    stack.splice(0, stack.length - MAX_CLOSED_TABS_PER_SESSION);
  }
  closedTabsBySession.set(sessionId, stack);
}

export function hasClosedTabs(sessionId: string | null | undefined): boolean {
  syncOwnerScope();
  if (isReopenDisabledSession(sessionId)) return false;
  return (closedTabsBySession.get(sessionId!)?.length ?? 0) > 0;
}

export function getClosedTabCount(sessionId: string | null | undefined): number {
  syncOwnerScope();
  if (isReopenDisabledSession(sessionId)) return 0;
  return closedTabsBySession.get(sessionId!)?.length ?? 0;
}

export function getClosedTabsGeneration(): number {
  syncOwnerScope();
  return closedTabsGeneration;
}

export function popClosedTab(sessionId: string): ClaimedClosedSidebarTab | null {
  syncOwnerScope();
  if (isReopenDisabledSession(sessionId)) return null;
  const stack = closedTabsBySession.get(sessionId);
  if (!stack || stack.length === 0) return null;
  const record = stack.pop()!;
  if (stack.length === 0) closedTabsBySession.delete(sessionId);
  return { record, generation: closedTabsGeneration };
}

export function restoreClosedTabRecord(
  sessionId: string,
  record: ClosedSidebarTabRecord,
  generation: number,
): void {
  syncOwnerScope();
  if (isReopenDisabledSession(sessionId) || generation !== closedTabsGeneration) return;
  const stack = closedTabsBySession.get(sessionId) ?? [];
  let insertAt = stack.length;
  while (insertAt > 0 && stack[insertAt - 1].seq > record.seq) {
    insertAt -= 1;
  }
  stack.splice(insertAt, 0, record);
  if (stack.length > MAX_CLOSED_TABS_PER_SESSION) {
    stack.splice(0, stack.length - MAX_CLOSED_TABS_PER_SESSION);
  }
  closedTabsBySession.set(sessionId, stack);
}

export function computeReopenTabOrder(
  tabs: readonly TabState[],
  newTabId: string,
  targetGroupId: TabGroupId,
  targetGroupIndex: number,
  fallbackIndex: number,
): string[] {
  const withoutNew = tabs.filter((tab) => tab.id !== newTabId);
  if (withoutNew.length === tabs.length) return tabs.map((tab) => tab.id);
  const assignments = getTabGroupAssignments();
  const groupPositions: number[] = [];
  for (let i = 0; i < withoutNew.length; i += 1) {
    if (tabGroupOf(assignments, withoutNew[i].id) === targetGroupId) {
      groupPositions.push(i);
    }
  }
  let insertAt: number;
  if (groupPositions.length === 0) {
    insertAt = Math.max(0, Math.min(fallbackIndex, withoutNew.length));
  } else if (targetGroupIndex <= 0) {
    insertAt = groupPositions[0];
  } else if (targetGroupIndex < groupPositions.length) {
    insertAt = groupPositions[targetGroupIndex];
  } else {
    insertAt = groupPositions[groupPositions.length - 1] + 1;
  }
  const ordered = withoutNew.map((tab) => tab.id);
  ordered.splice(insertAt, 0, newTabId);
  return ordered;
}

export function clearAllClosedTabs(): void {
  closedTabsGeneration += 1;
  closedTabsBySession.clear();
}

export function _resetClosedTabsForTests(): void {
  trackedOwner = getDataOwnerGeneration();
  nextClosedTabSeq = 1;
  clearAllClosedTabs();
  _resetExternalFileTabsForTests();
}
