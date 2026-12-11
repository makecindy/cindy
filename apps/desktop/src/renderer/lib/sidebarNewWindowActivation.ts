export interface SidebarClickModifiers {
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  button?: number;
}

export type SidebarModifierPlatform = 'darwin' | 'other';

export function resolveSidebarPlatform(platform?: string): SidebarModifierPlatform {
  const value =
    platform ??
    (typeof window !== 'undefined' ? window.electronAPI?.platform : undefined) ??
    (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
      ? 'darwin'
      : 'other');
  return value === 'darwin' ? 'darwin' : 'other';
}

export function isSidebarPrimaryModifier(
  event: Pick<SidebarClickModifiers, 'shiftKey' | 'metaKey' | 'ctrlKey' | 'altKey'>,
  platform?: string,
): boolean {
  if (event.shiftKey || event.altKey) return false;
  return resolveSidebarPlatform(platform) === 'darwin'
    ? Boolean(event.metaKey && !event.ctrlKey)
    : Boolean(event.ctrlKey && !event.metaKey);
}

export function isSidebarNewWindowActivation(
  event: SidebarClickModifiers,
  platform?: string,
): boolean {
  if (event.button === 1) return true;
  if (event.button !== undefined && event.button !== 0) return false;
  return isSidebarPrimaryModifier(event, platform);
}

export function preventMiddleClickAutoscroll(
  event: Pick<MouseEvent, 'button' | 'preventDefault'>,
): void {
  if (event.button === 1) event.preventDefault();
}

export function extractSidebarClickModifiers(
  event: Pick<MouseEvent, 'shiftKey' | 'metaKey' | 'ctrlKey' | 'altKey' | 'button'>,
): SidebarClickModifiers {
  return {
    shiftKey: event.shiftKey,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    button: event.button,
  };
}

export type SidebarNewWindowShortcutKey =
  | 'ccAgent.sidebar.sessionMenu.openInNewWindowShortcutMac'
  | 'ccAgent.sidebar.sessionMenu.openInNewWindowShortcutOther';

export function getSidebarNewWindowShortcutKey(platform?: string): SidebarNewWindowShortcutKey {
  return resolveSidebarPlatform(platform) === 'darwin'
    ? 'ccAgent.sidebar.sessionMenu.openInNewWindowShortcutMac'
    : 'ccAgent.sidebar.sessionMenu.openInNewWindowShortcutOther';
}

export function openTargetInNewWindow(
  target: string,
  deviceId?: string | null,
  messageClientId?: string | null,
): Promise<void> | undefined {
  return window.electronAPI?.maker?.openSessionInNewWindow(target, deviceId, messageClientId);
}

export function resolveRailPanelClickModifiers(
  modifiers?: SidebarClickModifiers,
  platform?: string,
): { shiftKey: false; metaKey: false; ctrlKey: false; altKey: false; button: 1 } | undefined {
  if (modifiers && isSidebarNewWindowActivation(modifiers, platform)) {
    return {
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      button: 1,
    };
  }
  return undefined;
}

export type SidebarSessionClickAction =
  | { kind: 'open-new-window' }
  | { kind: 'update-selection'; selectedIds: Set<string>; anchorId: string }
  | { kind: 'navigate'; anchorId: string; clearSelection: boolean };

export function resolveSidebarSessionClickAction(input: {
  id: string;
  modifiers?: SidebarClickModifiers;
  selectedIds: ReadonlySet<string>;
  anchorId: string | null;
  getVisibleIds: () => readonly string[];
  platform?: string;
}): SidebarSessionClickAction {
  const { id, modifiers, selectedIds, anchorId, getVisibleIds, platform } = input;
  if (!modifiers) {
    return { kind: 'navigate', anchorId: id, clearSelection: selectedIds.size > 0 };
  }
  if (modifiers.button === 1) {
    return { kind: 'open-new-window' };
  }
  if (modifiers.shiftKey) {
    const visibleIds = getVisibleIds();
    const visibleIdSet = new Set(visibleIds);
    const resolvedAnchor = anchorId && visibleIds.includes(anchorId) ? anchorId : id;
    const anchorIndex = visibleIds.indexOf(resolvedAnchor);
    const targetIndex = visibleIds.indexOf(id);
    const rangeIds =
      anchorIndex >= 0 && targetIndex >= 0
        ? visibleIds.slice(
            Math.min(anchorIndex, targetIndex),
            Math.max(anchorIndex, targetIndex) + 1,
          )
        : [id];
    const next = modifiers.metaKey || modifiers.ctrlKey ? new Set(selectedIds) : new Set<string>();
    for (const rangeId of rangeIds) {
      if (visibleIdSet.has(rangeId)) next.add(rangeId);
    }
    return { kind: 'update-selection', selectedIds: next, anchorId: anchorId ?? id };
  }
  if (selectedIds.size > 0) {
    const next = new Set(selectedIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    return { kind: 'update-selection', selectedIds: next, anchorId: id };
  }
  if (isSidebarNewWindowActivation(modifiers, platform)) {
    return { kind: 'open-new-window' };
  }
  return { kind: 'navigate', anchorId: id, clearSelection: false };
}
