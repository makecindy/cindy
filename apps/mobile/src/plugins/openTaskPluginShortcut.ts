import { createContext } from 'react';

export interface TaskPluginShortcutRequest {
  pluginId: string;
  callId: string;
  revision: string;
  item: { id: string; label: string; disabled: boolean; taskShortcut?: unknown };
}

export const OpenTaskPluginShortcut = createContext<((request: TaskPluginShortcutRequest) => void) | null>(null);
