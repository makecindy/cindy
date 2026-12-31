import {
  DEVICE_LINK_CONNECTION_ISSUE_CHANNEL, DEVICE_LINK_STATUS_CHANGED_CHANNEL, matchesHostIpcOwnerStamp,
  ORCA_PEER_BOARD_CHANGED, ORCA_SAVED_TEAMS_CHANGED, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import { SKILLHUB_LOCAL_STATE_CHANGED } from '@cindy/maker-shared/host-channel-contract';
import { PROJECT_IMPORTS_CHANGED_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL } from '../shared/agentIsland.js';
import { HOOK_CONTROL_EVENT } from '../shared/hookControlIpc.js';
import { MODEL_ACCESS_STATUS_CHANNEL } from '../shared/modelAccess.js';
import { PLUGIN_ENGINES_PUSH } from '../shared/pluginEngines.js';
import { PEER_INBOX_CHANGED_CHANNEL } from '../shared/peerInbox.js';
import { SESSION_IMPORT_PROGRESS_CHANNEL } from '../shared/sessionImport.js';
import { TASK_ARCHIVE_NOTICE, TASK_MANAGEMENT_CHANGED } from '../shared/taskManagement.js';
import {
  MARKET_REMOVAL_NOTICE_PUSH_CHANNEL,
  MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL,
} from '../../../../packages/maker-shared/src/hostMarketInstallProtocol.js';
import { MAKER_PUSH } from './maker-ipc/channels.js';

export interface HostPluginPushWindow {
  webContents: { send(channel: string, ...args: unknown[]): void };
}

export function deliverHostSkillhubRefresh<W extends HostPluginPushWindow>(input: {
  channel: typeof SKILLHUB_LOCAL_STATE_CHANGED | 'skillhub:usage-analytics-refreshed';
  ownerStamp: unknown;
  windows: readonly W[];
  isTrusted: (window: W) => boolean;
  activeOwner: HostIpcOwnerStamp;
  boundaryPending: boolean;
}): void {
  if (input.boundaryPending || !input.activeOwner.dataOwnerId
    || !matchesHostIpcOwnerStamp(input.ownerStamp, input.activeOwner)) return;
  for (const window of input.windows) {
    if (!input.isTrusted(window)) continue;
    try {
      if (input.channel === SKILLHUB_LOCAL_STATE_CHANGED) window.webContents.send(input.channel);
      else window.webContents.send(input.channel, {});
    } catch { continue; }
  }
}

export function isHostActiveOwnerPush(channel: string): boolean {
  return channel === 'ssh-device-hosts:changed' || channel === 'learn:event' || channel === MAKER_PUSH.TURN_CHANGE_SET_UPDATED
    || channel === MAKER_PUSH.BOT_LIFECYCLE_CHANGED
    || channel === MAKER_PUSH.BOT_WORKBENCH_CHANGED
    || channel === PEER_INBOX_CHANGED_CHANNEL
    || channel === PROJECT_IMPORTS_CHANGED_CHANNEL
    || channel === ORCA_PEER_BOARD_CHANGED
    || channel === ORCA_SAVED_TEAMS_CHANGED
    || channel === MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED
    || channel === MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED
    || channel === HOOK_CONTROL_EVENT.STATUS_CHANGED
    || channel === HOOK_CONTROL_EVENT.SHARED_PREFS_CHANGED
    || channel === HOOK_CONTROL_EVENT.TELEGRAM_BEHAVIOR_CHANGED
    || channel === HOOK_CONTROL_EVENT.WORKSPACE_PROVIDER_SOURCE_CHANGED
    || channel === PLUGIN_ENGINES_PUSH.CHANGED
    || channel === MODEL_ACCESS_STATUS_CHANNEL
    || channel === TASK_ARCHIVE_NOTICE
    || channel === TASK_MANAGEMENT_CHANGED
    || channel === 'ghosts:card-pending'
    || channel === SESSION_IMPORT_PROGRESS_CHANNEL
    || channel === MARKET_REMOVAL_NOTICE_PUSH_CHANNEL
    || channel === MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL
    || channel === 'maker:cross-agent:step'
    || channel === 'worktree:changed'
    || channel === AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL;
}

export function deliverHostPluginPush<W extends HostPluginPushWindow>(input: {
  channel: string;
  payload: unknown;
  ownerStamp?: unknown;
  windows: readonly W[];
  isTrusted: (window: W) => boolean;
  activeOwner: HostIpcOwnerStamp;
  boundaryPending: boolean;
  applyMirrorPush?: (channel: string, payload: unknown, ownerStamp: unknown) => true | void;
}): number {
  if (input.channel === COMPOSER_DRAFT_CHANGED_CHANNEL) return 0;
  if (input.channel === DEVICE_LINK_STATUS_CHANGED_CHANNEL || input.channel === DEVICE_LINK_CONNECTION_ISSUE_CHANNEL) return 0;
  const scopedRecentWorkdirs = input.channel === 'local-db:recent-workdirs:changed' && input.ownerStamp !== undefined;
  if ((input.channel.startsWith('ghosts:') || input.channel === 'maker:bot-group:changed'
    || input.channel === 'maker:bot-group:outbox-changed'
    || input.channel === 'maker:bot-profile:changed'
    || scopedRecentWorkdirs)
    && (input.boundaryPending || !matchesHostIpcOwnerStamp(input.ownerStamp, input.activeOwner))) return 0;
  const learn = input.channel === 'learn:event';
  const marketSignal = input.channel === MARKET_REMOVAL_NOTICE_PUSH_CHANNEL
    || input.channel === MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL;
  if (isHostActiveOwnerPush(input.channel)
    && (input.boundaryPending || !input.activeOwner.dataOwnerId
      || !matchesHostIpcOwnerStamp(input.ownerStamp, input.activeOwner))) return 0;
  if (input.applyMirrorPush?.(input.channel, input.payload, input.ownerStamp)) return 0;
  let payload = input.payload;
  if (input.channel === 'ghosts:errand-prefs-changed') {
    const ghostId = (payload as { ghostId?: unknown } | null)?.ghostId;
    payload = { ghostId: typeof ghostId === 'string' ? ghostId : null };
  } else if (input.channel === 'ghosts:recommendations-changed') {
    payload = {};
  } else if (marketSignal) {
    payload = undefined;
  }
  let delivered = 0;
  for (const window of input.windows) {
    if (!input.isTrusted(window)) continue;
    if (!learn && !marketSignal && input.ownerStamp !== undefined) window.webContents.send(input.channel, payload, input.ownerStamp);
    else window.webContents.send(input.channel, payload);
    delivered += 1;
  }
  return delivered;
}

export function isHostPreferencePush(channel: string) {
  return channel === 'maker:new-maker-worktree-branch:changed'
    || channel === 'maker:worker-creation-prefs:apply'
    || channel === 'maker:new-maker-draft:changed'
    || channel === 'maker:model-favorites:changed';
}

export function deliverHostPreferencePush<W extends HostPluginPushWindow>(
  channel: string, payload: unknown, stamp: unknown, windows: readonly W[],
  trusted: (win: W) => boolean, current: () => HostIpcOwnerStamp | null,
) {
  if (!isHostPreferencePush(channel)) return;
  deliverHostLiveOwnerPush(channel, payload, stamp, windows, trusted, current, owner =>
    channel !== 'maker:worker-creation-prefs:apply'
    || matchesHostIpcOwnerStamp((payload as { ownerStamp?: unknown } | null)?.ownerStamp, owner));
}

export function deliverHostLiveOwnerPush<W extends HostPluginPushWindow>(
  channel: string, payload: unknown, stamp: unknown, windows: readonly W[],
  trusted: (win: W) => boolean, current: () => HostIpcOwnerStamp | null,
  accepts: (owner: HostIpcOwnerStamp) => boolean = () => true,
): number {
  let delivered = 0;
  for (const win of windows) {
    if (!trusted(win)) continue;
    const owner = current();
    if (!owner?.dataOwnerId || !matchesHostIpcOwnerStamp(stamp, owner) || !accepts(owner)) break;
    win.webContents.send(channel, payload, stamp);
    delivered += 1;
  }
  return delivered;
}
