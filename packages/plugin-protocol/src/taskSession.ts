/** Plugin-supplied metadata, accepted only for the caller's approved task view. */
export interface CreatePluginPageTask {
  requestKey: string;
  title: string;
  viewId: string;
}

export const PLUGIN_PAGE_ACTIVITY_PHASES = ['idle', 'running', 'needs-interaction', 'completed', 'error'] as const;
export type PluginPageActivityPhase = typeof PLUGIN_PAGE_ACTIVITY_PHASES[number];
export const PLUGIN_PAGE_LIST_TEXT_MAX_CHARS = 500;

export interface UpdatePluginPageTask {
  taskId: string;
  title?: string;
  /** Plain text for the desktop task row's existing hover tooltip. */
  hoverText?: string | null;
  /** The ordinary Session preview, used as progress while running and as the latest result afterward. */
  preview?: string | null;
  /** The phase of the Session's reported activity. Use idle to return to the resting state. */
  phase?: PluginPageActivityPhase;
  unread?: true;
}

export interface PluginPageTaskView {
  taskId: string;
  title: string;
  status: 'active' | 'archived';
  viewId: string;
}
