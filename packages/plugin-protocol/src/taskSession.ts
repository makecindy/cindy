export interface CreatePluginPageTask {
  requestKey: string;
  title: string;
  viewId: string;
}

export const PLUGIN_IM_BINDINGS_CHANGED = 'im-bindings-changed';

export interface PluginImBindingView {
  id: string;
  botId: string;
  botName: string;
  ownerPaired: boolean;
  allowGroupPluginTools: boolean;
}

export interface BotImPluginPairingCandidate {
  label: string;
  senderId: string;
  routeKey: string;
}

export const PLUGIN_PAGE_ACTIVITY_PHASES = ['idle', 'running', 'needs-interaction', 'completed', 'error'] as const;
export type PluginPageActivityPhase = typeof PLUGIN_PAGE_ACTIVITY_PHASES[number];
export const PLUGIN_PAGE_LIST_TEXT_MAX_CHARS = 500;

export interface UpdatePluginPageTask {
  taskId: string;
  title?: string;
  hoverText?: string | null;
  preview?: string | null;
  phase?: PluginPageActivityPhase;
  unread?: true;
}

export interface PluginPageTaskView {
  taskId: string;
  title: string;
  status: 'active' | 'archived';
  viewId: string;
}
