import type { RsbPluginPreview, RsbWindowTabSnapshot } from './rightSidebarWindow.js';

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

export interface SidebarTabPluginPreviewNavigation {
  sessionId: string;
  url: string;
  pluginPreview: RsbPluginPreview;
}

type SidebarTabWindowFocusPatch = Record<string, unknown> & {
  pluginPreviewNavigation?: SidebarTabPluginPreviewNavigation;
};

export interface SidebarTabWindowAssignmentPayload extends SidebarTabWindowAssignment {
  handoff: RsbWindowTabSnapshot | null;
  revealTabId?: string;
  revealStatePatch?: SidebarTabWindowFocusPatch;
}

export type SidebarTabWindowFocusResult = boolean | 'preview-slot-conflict';

export interface SidebarTabWindowFocusOptions {
  userInitiated?: boolean;
  navigate?: boolean;
  statePatch?: SidebarTabWindowFocusPatch;
}

export interface SidebarTabWindowOpenRequest {
  tabId: string;
  sessionId: string | null;
  context: SidebarTabWindowContext;
  handoff?: RsbWindowTabSnapshot | null;
  topicKey?: string;
  targetWindowId?: string;
  position?: { x: number; y: number };
}

export interface SidebarTabReturnSnapshot {
  sessionId: string;
  tab: { id: string; kind: string; state: unknown };
}

export type SidebarReturnPhase = 'prepare' | 'cancel';

export interface SidebarTabWindowMergeBackRequest {
  tabId: string;
  snapshot: SidebarTabReturnSnapshot | null;
  phase?: SidebarReturnPhase;
}

export interface SidebarTabWindowAdoptRequest {
  tabId: string;
  sessionId: string | null;
  snapshot?: SidebarTabReturnSnapshot | null;
  topicKey?: string;
}

export type SidebarGroupTopicNavigation =
  | { type: 'plugin'; pluginId: string }
  | { type: 'message'; messageId: string }
  | { type: 'session'; sessionId: string; deviceId?: string; messageClientId?: string };

export interface SidebarTabWindowEntryState {
  windowId: string;
  sessionId: string | null;
  open: boolean;
  topicKey?: string;
  previewSlot?: SidebarTabPreviewSlot;
}

export type SidebarTabPreviewSlot = Pick<RsbPluginPreview, 'instanceId' | 'ownerStamp'> & { slot: string };

export type SidebarTabWindowsState = Record<string, SidebarTabWindowEntryState>;

export interface SidebarTabReturnedPayload {
  sessionId: string | null;
  tabId: string;
  snapshot: SidebarTabReturnSnapshot | null;
  reason: 'merge' | 'crash' | 'closed';
  preview?: SidebarTabPluginPreviewNavigation;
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
