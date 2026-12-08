import type {
  RsbWindowPluginFilePreviewHandoff,
  RsbWindowTabSnapshot,
} from './rightSidebarWindow.js';

export const SECONDARY_WINDOW_ASSIGN_CHANNEL = 'maker:secondary-window:assign';
export const SECONDARY_WINDOW_RENDERER_READY_CHANNEL = 'maker:secondary-window:renderer-ready';
export const SECONDARY_WINDOW_PRESENTATION_READY_CHANNEL =
  'maker:secondary-window:presentation-ready';

export const SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL =
  'maker:secondary-window:yield-right-sidebar';
export const SECONDARY_WINDOW_CLAIM_RIGHT_SIDEBAR_CHANNEL =
  'maker:secondary-window:claim-right-sidebar';
export const SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL =
  'maker:secondary-window:handoff-right-sidebar';

export interface SecondaryWindowAssignment {
  assignmentId: number;
  sessionId: string;
  deviceId?: string | null;
  messageClientId?: string | null;
}

export interface SecondaryWindowYieldRightSidebarPayload {
  sessionId: string;
  targetWindowId: number;
}

export interface SecondaryWindowRightSidebarHandoffPayload {
  targetWindowId: number;
  sessionId: string;
  reveal: boolean;
  snapshot?: RsbWindowTabSnapshot | null;
  pluginFilePreviews?: RsbWindowPluginFilePreviewHandoff[];
}

export interface SecondaryWindowRightSidebarClaimResult {
  reveal: boolean;
  snapshot: RsbWindowTabSnapshot | null;
  pluginFilePreviews?: RsbWindowPluginFilePreviewHandoff[];
}
