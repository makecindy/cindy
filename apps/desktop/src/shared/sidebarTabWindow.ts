import type { RsbPluginFileOpenerAuth, RsbWindowTabSnapshot } from './rightSidebarWindow.js';

export interface SidebarTabPluginFilePreviewPayload {
  instanceId: string;
  resourceViewId: string;
  scope: 'global' | 'task';
  resourceInput: Record<string, unknown>;
  fileOpenerAuth: RsbPluginFileOpenerAuth;
}

export interface SidebarTabWindowContext {
  workdir: string | null;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
}

export interface SidebarTabWindowTabRef {
  tabId: string;
  sessionId: string | null;
}

export interface SidebarTabWindowAssignment {
  windowId: string;
  sessionId: string | null;
  tabs: SidebarTabWindowTabRef[];
  context: SidebarTabWindowContext;
}

export interface SidebarTabWindowAssignmentPayload extends SidebarTabWindowAssignment {
  handoff: RsbWindowTabSnapshot | null;
  revealTabId?: string;
  revealStatePatch?: Record<string, unknown>;
  revealPluginFilePreview?: SidebarTabPluginFilePreviewPayload;
}

export interface SidebarTabWindowFocusOptions {
  userInitiated?: boolean;
  statePatch?: Record<string, unknown>;
  pluginFilePreview?: SidebarTabPluginFilePreviewPayload;
}

export interface SidebarTabWindowOpenRequest {
  tabId: string;
  sessionId: string | null;
  context: SidebarTabWindowContext;
  handoff?: RsbWindowTabSnapshot | null;
  topicKey?: string;
  targetWindowId?: string;
  position?: { x: number; y: number };
  pluginFilePreview?: SidebarTabPluginFilePreviewPayload;
}

export interface SidebarTabReturnSnapshot {
  sessionId: string;
  tab: { id: string; kind: string; state: unknown };
}

export interface SidebarTabWindowMergeBackRequest {
  tabId: string;
  snapshot: SidebarTabReturnSnapshot | null;
  pluginFilePreview?: SidebarTabPluginFilePreviewPayload;
}

export interface SidebarTabWindowAdoptRequest {
  tabId: string;
  sessionId: string | null;
  snapshot?: SidebarTabReturnSnapshot | null;
  topicKey?: string;
}

export type SidebarGroupTopicNavigation =
  | { type: 'message'; messageId: string }
  | { type: 'session'; sessionId: string; deviceId?: string };

export interface SidebarTabWindowEntryState {
  windowId: string;
  sessionId: string | null;
  open: boolean;
  topicKey?: string;
}

export type SidebarTabWindowsState = Record<string, SidebarTabWindowEntryState>;

export interface SidebarTabReturnedPayload {
  sessionId: string | null;
  tabId: string;
  snapshot: SidebarTabReturnSnapshot | null;
  reason: 'merge' | 'crash' | 'closed';
  pluginFilePreview?: SidebarTabPluginFilePreviewPayload;
}

export interface RightSidebarTabsChangedPayload {
  sessionId: string;
}

export const SIDEBAR_TAB_WINDOW_RENDERER_READY_CHANNEL = 'sidebar-tab-window:renderer-ready';
export const SIDEBAR_TAB_WINDOW_PRESENTATION_READY_CHANNEL =
  'sidebar-tab-window:presentation-ready';
export const SIDEBAR_TAB_WINDOW_GET_ASSIGNMENT_CHANNEL = 'sidebar-tab-window:get-assignment';
export const SIDEBAR_TAB_WINDOW_MERGE_BACK_CHANNEL = 'sidebar-tab-window:merge-back';
export const SIDEBAR_TAB_WINDOW_ADOPT_TAB_CHANNEL = 'sidebar-tab-window:adopt-tab';
export const SIDEBAR_TAB_WINDOW_NAVIGATE_GROUP_TOPIC_CHANNEL = 'sidebar-tab-window:navigate-group-topic';
export const SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL = 'sidebar-tab-window:assigned';
export const SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL = 'sidebar-tab-window:close-requested';
export const SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL = 'sidebar-tab-window:teardown';
export const SIDEBAR_TAB_WINDOW_TEARDOWN_DONE_CHANNEL = 'sidebar-tab-window:teardown-done';
export const SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL =
  'sidebar-tab-window:visibility-changed';
export const SIDEBAR_TAB_WINDOW_LOCALE_CHANGED_CHANNEL = 'sidebar-tab-window:locale-changed';
