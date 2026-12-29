import type { GhostCardTaskShortcut } from '@cindy/maker-shared/ghost-card-action';

export interface TaskShortcut {
  sessionId: string;
  pluginId: string;
  callId: string;
  actionId: string;
  label: string;
  icon: GhostCardTaskShortcut['icon'];
}

export interface LocalTaskShortcut extends TaskShortcut {
  deviceId: null;
}

export interface RemoteTaskShortcut extends TaskShortcut {
  deviceId: string;
  revision: string;
}

export interface TaskShortcuts {
  items: Array<LocalTaskShortcut | RemoteTaskShortcut>;
  isCurrent: () => boolean;
  localScopeSignal?: () => AbortSignal | undefined;
  refresh?: () => void;
}

export const TASK_SHORTCUT_LIMIT = 16;

export function taskShortcutLabel(actionLabel: string, shortcut: GhostCardTaskShortcut): string {
  const label = actionLabel.trim().slice(0, 80);
  return shortcut.title && shortcut.title !== label ? label + ' · ' + shortcut.title : label;
}
