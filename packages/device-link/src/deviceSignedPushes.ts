import { COMPOSER_DRAFT_CHANGED_CHANNEL } from './composerDraft.js';
import { RETIRED_CONTACTS_SYNC_CHANNEL } from './contactsSyncProtocol.js';
import { DIRECT_LINK_SIGNAL } from './directNegotiation.js';
import { IM_SCHEDULER_PUSH_CHANNEL } from './discordSchedulerProtocol.js';
import { PLUGIN_PREVIEW_OPEN_CHANNEL } from './pluginPreview.js';
import { PLUGIN_SYNC_CHANNEL } from './pluginSyncProtocol.js';
import { PROVIDER_GROUP_CHANGED_CHANNEL } from './providerGroup.js';
import { REMOTE_PLUGIN_CATALOG_CHANNEL, REMOTE_PLUGIN_RECEIPT_CHANNEL } from './remotePluginCall.js';
import { REMOTE_RESOURCE_CHANGED_CHANNEL } from './remoteResources.js';
import { DL_REMOTE_TERMINAL_EVENT_CHANNEL } from './remoteTerminal.js';
import { SSH_ACCESS_ANNOUNCE_CHANNEL } from './sshAccess.js';
import { CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL, FILE_BROWSER_EVENT_CHANNEL, MAKER_EVENT_BATCH_CHANNEL, PLUGIN_ENGINES_CHANGED_CHANNEL,
  PR_REFS_CHANGED_CHANNEL, PR_STATUS_CHANGED_CHANNEL, RECENT_WORKDIRS_CHANGED_CHANNEL, SESSION_ACTIVITY_CHANNEL, SESSION_SYNC_CHANNEL,
  TASK_ACTIVITY_SNAPSHOT } from './topics.js';
import { DL_VOICE_CALL_EVENT_CHANNEL } from './voiceCall.js';

export const DEVICE_SIGNATURE_RESPONSE_CHANNEL = 'device-link:device-signature:response';

export const DEVICE_SIGNED_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  DEVICE_SIGNATURE_RESPONSE_CHANNEL,
  DIRECT_LINK_SIGNAL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  IM_SCHEDULER_PUSH_CHANNEL,
  PLUGIN_PREVIEW_OPEN_CHANNEL,
  PLUGIN_SYNC_CHANNEL,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
  RETIRED_CONTACTS_SYNC_CHANNEL,
  SSH_ACCESS_ANNOUNCE_CHANNEL,
  'device-link:access-revoked',
  'device-link:remote-control-consent',
  'device-link:voice:dictionary:snapshot',
  'device-link:voice:dictionary:sync-state',
]);

export const SUBSCRIPTION_CONTENT_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'maker:event',
  MAKER_EVENT_BATCH_CHANNEL,
  SESSION_SYNC_CHANNEL,
  SESSION_ACTIVITY_CHANNEL,
  TASK_ACTIVITY_SNAPSHOT,
  'maker:status-changed',
  'maker:input:projection',
  'maker:interaction-request',
  'maker:interaction-dismissed',
  'maker:auto-permission:fallback',
  'maker:session-credential-switch-applied',
  'maker:session-credential-switch-failed',
  'maker:claude-session-route-changed',
  'maker:session-model-pref:changed',
  'maker:history-view-changed',
  'maker:history-work-patch',
  'maker:turn-change-set:updated',
  'maker:goal:status-changed',
  'maker:orca:worker-changed',
  'maker:bot-delegation:changed',
  'maker:bot-direct-message:changed',
  'maker:bot-autonomy:changed',
  'maker:schedule:event',
  'maker:project-automation:event',
  'maker:new-maker-draft:changed',
  'maker:new-maker-worktree-branch:changed',
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  'maker:model-favorites:changed',
  'maker:provider:changed',
  'maker:agents:changed',
  'maker:model-catalog:changed',
  PROVIDER_GROUP_CHANGED_CHANNEL,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  'learn:event',
  'local-db:sessions:created',
  'local-db:sessions:patched',
  'local-db:session:error-persisted',
  'local-db:task-tags:changed',
  'local-db:messages:created',
  'local-db:messages:deleted',
  'local-db:subagent-runs:changed',
  'local-db:project-aliases:changed',
  RECENT_WORKDIRS_CHANGED_CHANNEL,
  'sidebar-settings:project-order-changed',
  'sidebar-settings:project-imports-changed',
  PR_STATUS_CHANGED_CHANNEL,
  PR_REFS_CHANGED_CHANNEL,
  'usage:message-turn-cost',
  'usage:message-model-mismatch',
  'usage:session-spend-changed',
  'usage:session-tokens-changed',
  'usage:claude-subscription-changed',
  'usage:claude-account-changed',
  'usage:codex-account-changed',
  'usage:codex-provider-account-changed',
  'usage:subscription-provider-account-changed',
  'usage:xai-subscription-changed',
  'usage:xai-rate-limit-changed',
  'usage:xai-provider-rate-limit-changed',
  'subscription-accounts:changed',
  FILE_BROWSER_EVENT_CHANNEL,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
]);

export function pushCarriesDeviceSignature(channel: string): boolean {
  return !SUBSCRIPTION_CONTENT_PUSH_CHANNELS.has(channel);
}
