import type { SubagentProvider } from '@cindy/maker-shared/subagent-workspace';

import type { ConversationSearchJump } from './conversationSearchJump.js';
import type { DataOwnerPushStamp } from './dataOwnerPush.js';
import type { PluginViewUsageActivation } from './pluginUsage.js';

export interface RsbPluginPreview {
  instanceId: string;
  reuseExisting?: true;
  ownerStamp: DataOwnerPushStamp;
}

export interface RsbPluginFileOpenerAuth {
  filePath: string;
  workingDir?: string;
  ownerStamp: DataOwnerPushStamp;
  approvalToken: string;
  prefRevision?: number;
  prefEpoch?: string;
}
export interface RsbWindowState {
  detached: boolean;
  lastOpen: boolean;
  open: boolean;
  hostSessionId?: string | null;
}

export interface RsbWindowContext {
  sessionId: string | null;
  workdir: string | null;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  botOwner?: { botId: string; canonical: boolean } | null;
  available: boolean;
}

export type RsbWindowCommand =
  | {
      type: 'open-plugin-view';
      instanceId: string;
      resourceViewId: string;
      resourceInput?: Record<string, unknown>;
      fileOpenerAuth?: RsbPluginFileOpenerAuth;
    }
  | {
      type: 'open-plugin-task';
      sessionId: string;
      instanceId: string;
      resourceViewId?: string;
      resourceInput?: Record<string, unknown>;
      resourceWorkingDir?: string;
      fileOpenerAuth?: RsbPluginFileOpenerAuth;
      usageActivation?: PluginViewUsageActivation;
      userInitiated?: boolean;
    }
  | { type: 'open-terminal'; sessionId: string }
  | { type: 'toggle-review-tab'; sessionId: string }
  | { type: 'open-web-browser'; sessionId: string; url: string; pluginPreview?: RsbPluginPreview }
  | { type: 'open-mail-preview'; sessionId: string; url: string }
  | { type: 'open-mail-card'; sessionId: string; callId: string }
  | {
      type: 'ensure-orca-workers-tab';
      sessionId: string;
      focusWorkerSessionId?: string | null;
      searchJump?: ConversationSearchJump | null;
      focusTab?: boolean;
    }
  | { type: 'close-orca-workers-tab'; sessionId: string }
  | {
      type: 'open-background-tasks-tab';
      sessionId: string;
      focusTaskId?: string | null;
    }
  | {
      type: 'open-subagents-tab';
      sessionId: string;
      focusRunId?: string | null;
      focusProvider?: SubagentProvider | null;
      focusTab?: boolean;
      revealSidebar?: boolean;
    }
  | {
      type: 'open-turn-review';
      sessionId: string;
      changeSetIds: string[];
      selectedDiffId?: string | null;
      selectedPath?: string | null;
      requestNonce: number;
      hostSessionId?: string | null;
    }
  | {
      type: 'open-file-browser';
      sessionId: string;
      relPath: string;
      targetKind: 'file' | 'directory';
    }
  | {
      type: 'open-file-browser';
      sessionId: string;
      absPath: string;
      targetKind: 'external-file';
    };

export interface RsbWindowCommandRouteRequest {
  command: RsbWindowCommand;
  allowOpen: boolean;
  userInitiated?: boolean;
}

export type RsbWindowCommandRouteResult =
  | 'attached'
  | 'routed'
  | 'queued'
  | 'stale-context';

export interface RsbWindowTabSnapshot {
  sessionId: string;
  tabs: Array<{ id: string; kind: string; state: unknown }>;
  activeTabId: string | null;
  persistable: boolean;
}

export interface RsbWindowPluginFilePreviewHandoff {
  sessionId: string | null;
  instanceId: string;
  resourceViewId: string;
  scope: 'global' | 'task';
  resourceInput: Record<string, unknown>;
  fileOpenerAuth: RsbPluginFileOpenerAuth;
}

export interface RsbWindowTabHandoff {
  snapshots: RsbWindowTabSnapshot[];
  pluginFilePreviews?: RsbWindowPluginFilePreviewHandoff[];
}

export const RSB_WINDOW_RENDERER_READY_CHANNEL = 'rsb-window:renderer-ready';
export const RSB_WINDOW_PRESENTATION_READY_CHANNEL = 'rsb-window:presentation-ready';
export const RSB_WINDOW_VISIBILITY_CHANGED_CHANNEL = 'rsb-window:visibility-changed';
export const RSB_WINDOW_REFRESH_CONTEXT_CHANNEL = 'rsb-window:refresh-context';
export const RSB_WINDOW_LOCALE_CHANGED_CHANNEL = 'rsb-window:locale-changed';
export const RSB_WINDOW_TAB_HANDOFF_CHANNEL = 'maker:rsb-window:tab-handoff';
export const RSB_WINDOW_STATE_CHANGED_CHANNEL = 'maker:rsb-window:state-changed';
export const RSB_WINDOW_CONTEXT_CHANGED_CHANNEL = 'maker:rsb-window:context-changed';
export const RSB_WINDOW_COMMAND_CHANNEL = 'maker:rsb-window:command';
