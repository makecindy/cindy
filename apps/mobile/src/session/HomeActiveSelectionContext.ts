import { createContext, createElement, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import type { ThemeColors, ThemeMode } from '@/theme/tokens';
import { isWallpaperActive, wallpaperRaisedFill, type WallpaperChoice } from '@/theme/wallpaper';

export interface HomeActiveSelection {
  highlightSidebarSelection?: boolean;
  sessionId?: string;
  deviceId?: string;
  botId?: string;
  groupId?: string;
}

export const EMPTY_HOME_ACTIVE_SELECTION: HomeActiveSelection = {};

function createHomeActiveSelectionSource(initial: HomeActiveSelection) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(next: HomeActiveSelection) {
      if (Object.is(current, next)) return;
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

const HomeActiveSelectionContext = createContext(createHomeActiveSelectionSource(EMPTY_HOME_ACTIVE_SELECTION));

export function HomeActiveSelectionProvider({ value, children }: { value: HomeActiveSelection; children?: ReactNode }) {
  const [source] = useState(() => createHomeActiveSelectionSource(value));
  useLayoutEffect(() => source.publish(value), [source, value]);
  return createElement(HomeActiveSelectionContext.Provider, { value: source }, children);
}

export function useHomeActiveSelectionValue<T extends string | boolean | undefined | HomeActiveSelection>(
  select: (selection: HomeActiveSelection) => T,
): T {
  const source = useContext(HomeActiveSelectionContext);
  const read = () => select(source.read());
  return useSyncExternalStore(source.subscribe, read, read);
}

const highlightedSelection = (selection: HomeActiveSelection) =>
  selection.highlightSidebarSelection ? selection : EMPTY_HOME_ACTIVE_SELECTION;

export function useHighlightedHomeSelection(): HomeActiveSelection {
  return useHomeActiveSelectionValue(highlightedSelection);
}

export function useHighlightedHomeSessionId(): string | undefined {
  return useHighlightedHomeSelection().sessionId;
}

export function resolveSidebarActiveFill(
  colors: Pick<ThemeColors, 'surfaceChip'>,
  mode: ThemeMode = 'light',
  wallpaper?: WallpaperChoice,
): string {
  return wallpaper && isWallpaperActive(wallpaper.selected, wallpaper.appearance)
    ? wallpaperRaisedFill(colors.surfaceChip, mode, wallpaper.appearance)
    : colors.surfaceChip;
}

export function teammateConversationSessionId(row: HostedRemoteCollectionItem): string | null {
  const target = row.item.links.find(({ rel, target: link }) => rel === 'conversation' && link.kind === 'session')?.target;
  return target?.kind === 'session' ? target.sessionId : null;
}

export function isSessionRowActive(
  selection: HomeActiveSelection,
  target: {
    sessionId: string;
    deviceId?: string | null;
    source?: string | null;
    automationGroupSessionIds?: readonly string[];
    automationGroupExpanded?: boolean;
  },
): boolean {
  if (!selection.sessionId) return false;
  if (!selection.highlightSidebarSelection) {
    return target.sessionId === selection.sessionId
      || !!target.automationGroupSessionIds?.includes(selection.sessionId);
  }
  if (target.automationGroupSessionIds) {
    if (target.automationGroupExpanded) return false;
    return target.sessionId === selection.sessionId
      || target.automationGroupSessionIds.includes(selection.sessionId);
  }
  if (target.sessionId !== selection.sessionId) return false;
  if (target.source === 'plugin-page' && selection.deviceId && target.deviceId && selection.deviceId !== target.deviceId) {
    return false;
  }
  return true;
}

export function isNestedTaskActive(
  selection: HomeActiveSelection,
  session: { id: string; deviceLinkDeviceId?: string | null; source?: string | null },
): boolean {
  return !!selection.highlightSidebarSelection && isSessionRowActive(selection, {
    sessionId: session.id,
    deviceId: session.deviceLinkDeviceId,
    source: session.source,
  });
}

export function isTeammateRowActive(
  selection: HomeActiveSelection,
  target: { botId: string; deviceId: string; conversationSessionId?: string | null },
): boolean {
  if (!selection.highlightSidebarSelection || selection.groupId) return false;
  if (selection.botId) {
    if (selection.botId !== target.botId) return false;
    return !selection.deviceId || !target.deviceId || selection.deviceId === target.deviceId;
  }
  if (!selection.sessionId || !target.conversationSessionId) return false;
  if (target.conversationSessionId !== selection.sessionId) return false;
  return !selection.deviceId || !target.deviceId || selection.deviceId === target.deviceId;
}

export function isBotGroupRowActive(
  selection: HomeActiveSelection,
  target: { groupId: string; deviceId: string },
): boolean {
  if (!selection.highlightSidebarSelection || !selection.groupId || selection.groupId !== target.groupId) return false;
  return (selection.deviceId ?? '') === (target.deviceId ?? '');
}
