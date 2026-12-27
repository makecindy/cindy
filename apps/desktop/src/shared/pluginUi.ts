export interface PluginUiTarget { sessionId?: string | null; clientId?: string; deviceId?: string; subscriptionId?: string }
export interface PluginUiInterest extends PluginUiTarget { instanceId: string; id: string }
export interface PluginUiControlItem { appendText?: string; id: string; title: string; icon?: string; disabled?: boolean; visible?: boolean }
export interface PluginMessageSpan { kind: 'code' | 'math' | 'link' | 'image'; start: number; end: number }
export interface PluginMessageBlock {
  id: string;
  kind: 'paragraph' | 'heading' | 'listItem' | 'quote' | 'tableCell' | 'code' | 'math';
  text: string;
  spans?: PluginMessageSpan[];
  table?: number;
  row?: number;
  column?: number;
}
export interface PluginActionMessage {
  clientId: string;
  role: 'assistant';
  version: string;
  blocks: PluginMessageBlock[];
}
export interface PluginMessageItem {
  block: string;
  position: 'before' | 'after' | 'replace' | number;
  text?: string;
  view?: string;
}
export interface PluginMessageDisplay { version: string; items: PluginMessageItem[]; busy?: boolean }
export interface PluginUiControlState {
  title?: string;
  value?: string;
  disabled?: boolean;
  visible?: boolean;
  items?: PluginUiControlItem[];
  message?: PluginMessageDisplay;
}
export interface PluginUiStateChange { key: string; revision: number; state: PluginUiControlState }
export interface PluginUiAttachmentResult {
  handled: boolean;
  text?: string;
  files?: { name: string; path: string; size: number; mimeType: string; url?: string }[];
}
export const PLUGIN_UI_INTEREST_LIMIT = 512;
export const PLUGIN_UI_STATE_BATCH_LIMIT = 512;
export const PLUGIN_UI_REGIONS = ['workspace', 'sidebar', 'header', 'messages', 'composer', 'tools', 'windowControls'] as const;
export type PluginUiRegion = typeof PLUGIN_UI_REGIONS[number];
export type PluginUiRegions = Record<PluginUiRegion, boolean>;
export const DEFAULT_PLUGIN_UI_REGIONS: PluginUiRegions = { workspace: true, sidebar: true, header: true, messages: true,
  composer: true, tools: true, windowControls: true };
export const pluginUiInterestKey = (entry: PluginUiInterest) =>
  JSON.stringify([entry.instanceId, entry.id, entry.sessionId ?? null, entry.clientId ?? null, ...(entry.deviceId ? [entry.deviceId] : [])]);

export interface DraftAppendCheck {
  op: 'check-draft-append-v1';
  ownerStamp: import('./dataOwnerPush').DataOwnerPushStamp;
  instanceId: string;
  approvalRevision: string;
  sessionId: string;
  contributionId: string;
  itemId?: string;
  stateRevision: number | null;
}
export type DraftAppendResult = { op: DraftAppendCheck['op'] } & (
  | { ok: true; text: string }
  | { ok: false; reason: 'invalid' | 'stale' | 'unavailable' }
);
