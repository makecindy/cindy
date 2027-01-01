import { CREATE_SESSION_AND_ENQUEUE_CHANNEL, DL_HISTORY_QUERY_CHANNEL, DL_SESSION_HANDOFF_CHANNEL, INVOKE_TIMEOUT_OVERRIDES_MS } from './allowlist.js';
import { COMPOSER_DRAFT_GET_CHANNEL } from './composerDraft.js';
import { REMOTE_DESKTOP_CHANNEL, REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS } from './remoteDesktop.js';
import { REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS } from './remoteDesktopIce.js';
import {
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  TASK_MIGRATION_RECEIVE_TIMEOUT_MS,
} from './taskMigration.js';
import { isOrcaRemoteWorkerWorktreeStatus, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL } from './orcaRemoteWorker.js';
import { DEVICE_SHARE_CHANNEL, type InvokePayload } from './protocol.js';
import { REMOTE_AGENT_CHANNEL, isRemoteAgentReadInvoke, remoteAgentInvokeHoldMs } from './remoteAgent.js';
import { FILE_PEER_CHANNEL, FILE_PEER_STREAM_RPC_MAX_TIMEOUT_MS } from './filePeer.js';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from './providerGroup.js';
import { PROVIDER_SHARE_GROUP_STATUS_REQUEST } from './providerShareCatalog.js';
import { REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL } from './remoteResources.js';
import { SSH_ACCESS_CHANNEL } from './sshAccess.js';
import { isSshTunnelCloseInvoke, isSshTunnelReadInvoke, isSshTunnelUnscheduledInvoke, sshTunnelInvokeHoldMs } from './sshTunnel.js';
import { isWebTunnelReadInvoke, isWebTunnelTeardownInvoke, webTunnelInvokeHoldMs } from './webTunnel.js';
import {
  DL_VOICE_CALL_CHANNEL,
  REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS,
  REMOTE_REPLY_SEGMENT_TIMEOUT_MS,
  REMOTE_VOICE_PREVIEW_TIMEOUT_MS,
  REMOTE_VOICE_CALL_START_TIMEOUT_MS,
} from './voiceCall.js';
import {
  DL_REMOTE_TERMINAL_CHANNEL,
  REMOTE_TERMINAL_OPEN_TIMEOUT_MS,
  REMOTE_TERMINAL_OP_TIMEOUT_MS,
} from './remoteTerminal.js';
import { WOL_PROBE_TIMEOUT_MS, WOL_WAKE_CHANNEL, WOL_WAKE_TIMEOUT_MS } from './wol.js';

const BACKGROUND_INVOKE_CHANNELS = new Set([
  'maker:provider:list',
  'maker:provider:models-auto-refresh',
  'maker:get-capabilities',
  'maker:list-plugin-engines',
  'maker:model-catalog:read',
  'model-groups:get',
  'model-groups:get-session-binding',
  'model-groups:switch-offer',
  'maker:refresh-plugin-engines',
  'maker:get-plugin-engine-usage',
  'maker:list-available-agents',
  'maker:agent:status',
  'maker:model-context-limit:get',
  'git-context:pr-refs:list',
  'git-context:pr-refs:list-all',
  'git-context:pr-status',
  'git-context:mr-status',
  'maker:remote-resources:manifest',
  'maker:remote-resources:list',
  'maker:schedule:list',
  'maker:schedule:list-sidebar-index-runs',
  'maker:usage:device-rows',
  'maker:usage:zhipu-coding-plan',
  'provider-share:insights:v1',
  'provider-share:agent-net-link:v1',
  'maker:session-background-activity',
  'maker:session-background-tasks:list',
  'maker:predict-prompt',
  'sidebar-settings:get-project-order',
  'sidebar-settings:get-pinned-order',
  'sidebar-settings:get-project-auto-icon',
  'sidebar-settings:get-project-icon-image',
  'maker:session:prewarm',
  'ghosts:composer-list',
  SSH_ACCESS_CHANNEL,
]);

export function isViewPackageBlockRequest(channel: string | undefined, args?: readonly unknown[]): boolean {
  const operation = args?.[1];
  return channel === 'maker:mcp-apps:v1' && !!operation && typeof operation === 'object' &&
    'op' in operation && operation.op === 'package-read';
}

export function isSubscriptionAccountsRead(args?: readonly unknown[]): boolean {
  if (!args || args.length !== 1) return false;
  const request = args[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  return (request as { action?: unknown }).action === 'read';
}

export function isBackgroundInvoke(channel: string, args?: readonly unknown[]): boolean {
  if (BACKGROUND_INVOKE_CHANNELS.has(channel) || isViewPackageBlockRequest(channel, args)) return true;
  if (channel === 'maker:subscription-accounts') return isSubscriptionAccountsRead(args);
  if (channel === REMOTE_DESKTOP_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    const op = (request as { op?: unknown }).op;
    return op === 'screens' || op === 'sessions';
  }
  if (channel === WOL_WAKE_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    const op = (request as { op?: unknown }).op;
    return op === 'profile' || op === 'probe';
  }
  if (channel !== PROVIDER_GROUP_REMOTE_CHANNEL) return false;
  const request = args?.[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const row = request as { action?: unknown; display?: unknown; command?: { action?: unknown } };
  return (row.action === 'view' && row.display !== undefined)
    || (row.action === 'manage-share' && row.command?.action === 'quota-account');
}

const INTERACTIVE_INVOKE_CHANNELS = new Set([
  'device-link:subscribe',
  'device-link:unsubscribe',
  'maker:create-session',
  CREATE_SESSION_AND_ENQUEUE_CHANNEL,
  'maker:send',
  'maker:abort-session',
  'maker:input:enqueue',
  'maker:input:steer',
  'maker:input:stop',
  'maker:input:resume',
  'maker:input:retry-last-error',
  'maker:input:remove',
  'maker:resolve-interaction',
  'maker:agent-task:stop',
  'local-db:sessions:patch-meta',
  'maker:schedule:mark-run-read',
]);

export function isInteractiveInvoke(channel: string, args?: readonly unknown[]): boolean {
  if (INTERACTIVE_INVOKE_CHANNELS.has(channel)) return true;
  if (channel === DL_VOICE_CALL_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    const op = (request as { op?: unknown }).op;
    return op === 'start' || op === 'play-opening-greeting' || op === 'audio'
      || op === 'finish-utterance' || op === 'set-muted'
      || op === 'interrupt' || op === 'set-question' || op === 'ping' || op === 'end';
  }
  if (channel === DL_REMOTE_TERMINAL_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    const op = (request as { op?: unknown }).op;
    return op === 'open' || op === 'write' || op === 'resize'
      || op === 'read' || op === 'ping' || op === 'restart' || op === 'close';
  }
  if (channel !== REMOTE_AGENT_CHANNEL) return false;
  const request = args?.[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const { op, method, payload } = request as { op?: unknown; method?: unknown; payload?: unknown };
  if (op === 'reply' && payload && typeof payload === 'object' && 'json' in payload) {
    const reply = payload.json;
    return !!reply && typeof reply === 'object' && 'type' in reply
      && (reply.type === 'interaction' || reply.type === 'callback' || reply.type === 'error');
  }
  if (op === 'close') return true;
  return op === 'call' && (method === 'send' || method === 'steer' || method === 'abort'
    || method === 'requestGracefulStop' || method === 'stopBackgroundTask');
}

export function isRemoteAgentBulkInvoke(channel: string, args?: readonly unknown[]): boolean {
  if (channel !== REMOTE_AGENT_CHANNEL) return false;
  const request = args?.[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const { op } = request as { op?: unknown };
  if (op === 'upload') return true;
  return op === 'reply' && !isInteractiveInvoke(channel, args);
}

export type InvokePriority = 'interactive' | 'foreground' | 'background';

export function isLatestHistoryRead(payload: InvokePayload): boolean {
  return payload.channel === 'local-db:messages:view'
    && (payload.args?.[1] as { before?: unknown } | undefined)?.before == null;
}

export function resolveInvokePriority(channel: string, backgroundHint?: boolean, args?: readonly unknown[]): InvokePriority {
  if (isInteractiveInvoke(channel, args)) return 'interactive';
  return (backgroundHint ?? isBackgroundInvoke(channel, args)) ? 'background' : 'foreground';
}

function isRemoteTextRelease(channel: string, request: unknown): boolean {
  return channel === REMOTE_AGENT_CHANNEL && !!request && typeof request === 'object' && !Array.isArray(request)
    && 'op' in request && request.op === 'text' && 'action' in request && request.action === 'release';
}

export function isBestEffortTeardownInvoke(channel: string, args?: readonly unknown[]): boolean {
  if (isRemoteTextRelease(channel, args?.[0])) return true;
  if (isSshTunnelCloseInvoke(channel, args) || isWebTunnelTeardownInvoke(channel, args)) return true;
  const request = args?.[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  if (channel === FILE_PEER_CHANNEL) return (request as { action?: unknown }).action === 'close';
  if (channel === DL_REMOTE_TERMINAL_CHANNEL) return (request as { op?: unknown }).op === 'close';
  if (channel === DL_VOICE_CALL_CHANNEL) return (request as { op?: unknown }).op === 'end';
  return false;
}

export function bypassInvokeScheduling(payload: InvokePayload): boolean {
  if (payload.channel === 'device-link:subscribe' || payload.channel === 'device-link:unsubscribe') return true;
  if (isSshTunnelUnscheduledInvoke(payload.channel, payload.args)) return true;
  if (isWebTunnelReadInvoke(payload.channel, payload.args) || isWebTunnelTeardownInvoke(payload.channel, payload.args)) return true;
  const request = payload.args?.[0];
  if (isRemoteTextRelease(payload.channel, request)) return true;
  if (payload.channel === DL_VOICE_CALL_CHANNEL && !!request &&
    typeof request === 'object' && 'op' in request && (request.op === 'ping' || request.op === 'interrupt' || request.op === 'end')) {
    return true;
  }
  if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL && !!request &&
    typeof request === 'object' && 'op' in request && (request.op === 'ping' || request.op === 'close')) {
    return true;
  }
  return payload.channel === 'device-link:remote-desktop:v1' && !!request &&
    typeof request === 'object' && 'op' in request && request.op === 'heartbeat';
}

export const MOBILE_INVOKE_TIMEOUT_OVERRIDES_MS: Record<string, number> = {
  'local-db:messages:list': 30_000,
  'local-db:messages:view': 30_000,
  'local-db:messages:work-details': 30_000,
  'device-link:media:fetch': 30_000,
  'device-link:voice:dictionary-learning': 30_000,
  'device-link:voice:transcribe': 30_000,
  'file-browser:remote-op': 30_000,
  'maker:fork': 30_000,
  'maker:fork-strip-encrypted': 30_000,
  'maker:get-context-usage': 30_000,
  'maker:goal:resume': 30_000,
  'maker:goal:set': 30_000,
  'maker:message:delete': 30_000,
  'maker:regenerate-title': 30_000,
  'maker:rewind:commit': 30_000,
  'maker:session:disable-orca': 65_000,
  'maker:session:enable-orca': 65_000,
  'maker:worker:acknowledge-done': 65_000,
  'maker:worker:archive': 65_000,
  'maker:worker:create': 65_000,
  'maker:worker:idle': 65_000,
  'maker:worker:switch-focus': 65_000,
  'maker:send': 30_000,
  'maker:usage:codex-rate-limit-reset': 30_000,
  'maker:usage:codex-rate-limits': 30_000,
};

export const MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS = 40_000;
export const MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS = 120_000;

export const BOT_GROUP_SEND_TIMEOUT_MS = 180_000;
export const PI_KERNEL_INSTALL_TIMEOUT_MS = 210_000;
export const MCP_APP_OPEN_TIMEOUT_MS = 120_000;
export const DEVICE_SHARE_EXECUTE_TIMEOUT_MS = 16 * 60_000;
export const DEVICE_SHARE_REQUEST_TIMEOUT_MS = 120_000;

const PROJECT_CLONE_INVOKE_TIMEOUT_MS = 61 * 60_000;

export const ACTION_INVOKE_TIMEOUTS_MS: readonly number[] = [
  PROJECT_CLONE_INVOKE_TIMEOUT_MS,
  BOT_GROUP_SEND_TIMEOUT_MS,
  MCP_APP_OPEN_TIMEOUT_MS,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  TASK_MIGRATION_RECEIVE_TIMEOUT_MS,
  DEVICE_SHARE_EXECUTE_TIMEOUT_MS,
  DEVICE_SHARE_REQUEST_TIMEOUT_MS,
];

export function resolveRemoteInvokeTimeoutMs(
  channel: string,
  args?: unknown[],
  platform: 'desktop' | 'mobile' = 'desktop',
): number | undefined {
  const projectRequest = args?.[0] as { create?: unknown; repositoryUrl?: unknown } | undefined;
  if (channel === 'sidebar-settings:set-project-info' && projectRequest?.create === true && projectRequest.repositoryUrl) return PROJECT_CLONE_INVOKE_TIMEOUT_MS;
  const appRequest = args?.[1] as { op?: unknown } | undefined;
  if (channel === 'maker:mcp-apps:v1' && (appRequest?.op === 'open' || appRequest?.op === 'open-session')) return MCP_APP_OPEN_TIMEOUT_MS;
  const fileRequest = args?.[0] as { action?: unknown; timeoutMs?: unknown; videoCompat?: unknown } | undefined;
  if (channel === FILE_PEER_CHANNEL && fileRequest?.action === 'stream-rpc' && Number.isSafeInteger(fileRequest.timeoutMs)
    && (fileRequest.timeoutMs as number) > 15_000) return Math.min(fileRequest.timeoutMs as number, FILE_PEER_STREAM_RPC_MAX_TIMEOUT_MS);
  if (channel === FILE_PEER_CHANNEL && fileRequest?.action === 'open' && fileRequest.videoCompat === 'mp4') {
    return MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS;
  }
  const mediaRequest = args?.[0] as {
    url?: unknown;
    videoCompat?: unknown;
    prepareOnly?: unknown;
    fileExport?: unknown;
  } | undefined;
  if (
    channel === 'device-link:media:fetch'
    && mediaRequest
    && typeof mediaRequest === 'object'
    && !Array.isArray(mediaRequest)
    && (
      mediaRequest.videoCompat === 'mp4'
      || mediaRequest.prepareOnly === false
      || (
        mediaRequest.prepareOnly === undefined
        && mediaRequest.fileExport === undefined
        && typeof mediaRequest.url === 'string'
        && mediaRequest.url.length > 0
      )
    )
  ) {
    return MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS;
  }
  const groupRequest = args?.[0] as { collectionId?: unknown; actionId?: unknown } | undefined;
  if (channel === 'maker:remote-resources:invoke' && groupRequest?.collectionId === 'bot-groups' && groupRequest.actionId === 'send')
    return BOT_GROUP_SEND_TIMEOUT_MS;
  if (channel === 'maker:remote-resources:invoke' && groupRequest?.collectionId === 'pi-kernel' && groupRequest.actionId === 'install')
    return PI_KERNEL_INSTALL_TIMEOUT_MS;
  if (channel === TASK_MIGRATION_CHANNEL) {
    const request = args?.[0];
    const action = request && typeof request === 'object' && 'action' in request ? request.action : undefined;
    if (action === 'receive') return TASK_MIGRATION_RECEIVE_TIMEOUT_MS;
    if (action === 'estimate') return TASK_MIGRATION_ESTIMATE_TIMEOUT_MS;
    return 30_000;
  }
  const handoffRequest = args?.[0] as { action?: unknown; control?: { action?: unknown } } | undefined;
  if (channel === DL_SESSION_HANDOFF_CHANNEL && handoffRequest?.action === 'control-session'
    && handoffRequest.control?.action === 'compact') {
    return INVOKE_TIMEOUT_OVERRIDES_MS['maker:compact-session'];
  }
  const request = args?.[0];
  if (channel === REMOTE_DESKTOP_CHANNEL && request && typeof request === 'object' && 'op' in request) {
    if (request.op === 'ice' && 'retire' in request && request.retire === true)
      return REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS;
    if (platform === 'mobile' && request.op === 'heartbeat') return REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS;
  }
  if (channel === DL_VOICE_CALL_CHANNEL && request && typeof request === 'object' && 'op' in request) {
    const op = (request as { op?: unknown }).op;
    if (op === 'read-segment') return REMOTE_REPLY_SEGMENT_TIMEOUT_MS;
    if (op === 'preview-voice') return REMOTE_VOICE_PREVIEW_TIMEOUT_MS;
    if (op === 'start') return REMOTE_VOICE_CALL_START_TIMEOUT_MS;
    if (op === 'audio' || op === 'ping') return REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS;
    return undefined;
  }
  if (channel === WOL_WAKE_CHANNEL) {
    const op = request && typeof request === 'object' && !Array.isArray(request)
      ? (request as { op?: unknown }).op
      : undefined;
    if (op === 'profile' || op === 'probe') return WOL_PROBE_TIMEOUT_MS;
    return WOL_WAKE_TIMEOUT_MS;
  }
  if (channel === DEVICE_SHARE_CHANNEL) {
    const op = request && typeof request === 'object' && !Array.isArray(request)
      ? (request as { op?: unknown }).op
      : undefined;
    return op === 'execute' ? DEVICE_SHARE_EXECUTE_TIMEOUT_MS : DEVICE_SHARE_REQUEST_TIMEOUT_MS;
  }
  if (platform === 'desktop') return INVOKE_TIMEOUT_OVERRIDES_MS[channel];
  if (channel === DL_REMOTE_TERMINAL_CHANNEL && request && typeof request === 'object' && 'op' in request) {
    const op = (request as { op?: unknown }).op;
    if (op === 'open' || op === 'restart') return REMOTE_TERMINAL_OPEN_TIMEOUT_MS;
    if (op === 'write' || op === 'resize' || op === 'ping' || op === 'close' || op === 'read') {
      return REMOTE_TERMINAL_OP_TIMEOUT_MS;
    }
    return undefined;
  }
  const exact = MOBILE_INVOKE_TIMEOUT_OVERRIDES_MS[channel];
  if (exact !== undefined) return exact;
  if (channel.startsWith('maker:schedule:')) return MOBILE_SCHEDULE_CHANNEL_TIMEOUT_MS;
  return INVOKE_TIMEOUT_OVERRIDES_MS[channel];
}

const PEER_RESET_RETRYABLE_READ_CHANNELS = new Set([
  REMOTE_RESOURCE_MANIFEST_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  'local-db:project-aliases:list',
  'local-db:sessions:interrupted-pending',
  'sidebar-settings:get-project-aliases',
  'sidebar-settings:get-project-order',
  'sidebar-settings:get-project-icon-image',
  'sidebar-settings:list-project-imports',
  'maker:get-capabilities',
  'maker:list-available-agents',
  'maker:any-session-in-turn',
  'maker:session-in-turn',
  'maker:session-background-activity',
  'maker:session-background-tasks:list',
  'maker:background-task:output-tail',
  'maker:get-workflow-progress',
  'maker:schedule:list',
  'maker:schedule:get',
  'maker:schedule:list-runs',
  'maker:schedule:list-sidebar-index-runs',
  'maker:schedule:list-cost-summaries',
  'maker:schedule:get-runtime-state',
  'maker:schedule:get-inflight-count',
  'maker:schedule:get-unread-count',
  'maker:schedule:list-templates',
  'worktree:restore-status',
  'local-db:sessions:list',
  'local-db:sessions:get',
  'local-db:sessions:get-many',
  'local-db:conversations:search',
  'local-db:history:messages',
  'local-db:messages:list',
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:around',
  'local-db:messages:around-client-id',
  'local-db:messages:nav-index',
  'local-db:messages:estimatedSessionValue',
  'local-db:recent-workdirs:list',
  'local-db:subagent-runs:list',
  'local-db:subagent-runs:detail',
  'local-db:subagent-runs:transcript',
  'local-db:bots:list',
  'local-db:bots:get',
  'local-db:orca-workflows:get-by-lead',
  'local-db:orca-workflows:get-by-worker-session',
  'local-db:orca-workflows:list-workers-by-lead',
]);

export function isPeerResetRetryableInvoke(channel: string, args?: unknown[]): boolean {
  if (channel === DL_HISTORY_QUERY_CHANNEL) return true;
  if (channel === 'maker:provider:list' || channel === 'maker:list-plugin-engines') return !args?.length;
  return (channel === ORCA_REMOTE_WORKER_WORKTREE_CHANNEL && isOrcaRemoteWorkerWorktreeStatus(args?.[0]))
    || isPeerResetRetryableReadChannel(channel) || isRemoteAgentReadInvoke(channel, args)
    || isSshTunnelReadInvoke(channel, args) || isWebTunnelReadInvoke(channel, args);
}

export function invokeIntendedHoldMs(channel: string, args?: unknown[]): number {
  return remoteAgentInvokeHoldMs(channel, args) || sshTunnelInvokeHoldMs(channel, args) || webTunnelInvokeHoldMs(channel, args);
}

export function isPeerResetRetryableReadChannel(channel: string): boolean {
  return PEER_RESET_RETRYABLE_READ_CHANNELS.has(channel);
}

export function isMakerSessionListRead(channel: string | undefined): boolean {
  return channel === 'maker:list-active' || channel === 'maker:side-chat:list:v1';
}

export function isRetirableReadChannel(channel: string): boolean {
  return isPeerResetRetryableReadChannel(channel) || isMakerSessionListRead(channel);
}

const COMPLETED_INVOKE_RETRYABLE_READ_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'local-db:sessions:get',
  'local-db:sessions:get-many',
  'local-db:sessions:interrupted-pending',
  'maker:list-active',
]);

export function isCompletedInvokeRetryableReadChannel(channel: string | undefined): boolean {
  return channel !== undefined && COMPLETED_INVOKE_RETRYABLE_READ_CHANNELS.has(channel);
}

const COALESCIBLE_LISTING_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'maker:get-capabilities',
  'maker:provider:list',
  'maker:git-safety:get',
  'maker:schedule:list-sidebar-index-runs',
  'ghosts:composer-list',
  'maker:model-catalog:read',
  'maker:list-agent-commands',
  'maker:list-agent-skills',
  'maker:list-available-agents',
  'maker:list-plugin-engines',
  'maker:remote-resources:manifest',
]);

export const CONTROLLER_COALESCIBLE_LISTING_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'maker:get-capabilities',
  'maker:provider:list',
  'maker:schedule:list-sidebar-index-runs',
  'ghosts:composer-list',
  'maker:model-catalog:read',
  'maker:list-agent-commands',
  'maker:list-agent-skills',
  'maker:list-available-agents',
  'maker:list-plugin-engines',
  'maker:subscription-accounts',
  COMPOSER_DRAFT_GET_CHANNEL,
  'maker:get-pending-interactions',
  'maker:remote-resources:manifest',
  REMOTE_RESOURCE_LIST_CHANNEL,
]);

export function isControllerCoalescibleListingChannel(channel: string | undefined): boolean {
  return channel !== undefined && CONTROLLER_COALESCIBLE_LISTING_CHANNELS.has(channel);
}

const MAX_LISTING_KEY_CHARS = 4 * 1024;
const SESSION_LIST_DEFAULT_LIMIT = 20;
const SESSION_LIST_MAX_LIMIT = 1_000;

const MAX_COMPOSER_KNOWN_ICONS = 512;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isLiveProviderShareProbe(option: unknown): boolean {
  return isPlainRecord(option)
    && (option.liveShareCatalog === true || option[PROVIDER_SHARE_GROUP_STATUS_REQUEST] === true);
}

function serializeListingKey(channel: string, value: unknown, fresh = false): { key: string; fresh: boolean } | null {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return null;
  }
  const key = `${channel}\u0000${serialized}`;
  return key.length <= MAX_LISTING_KEY_CHARS ? { key, fresh } : null;
}

export function normalizeRemoteListingArgsKey(
  channel: string | undefined,
  args: readonly unknown[] | undefined,
  options?: {
    preserveWireEncodingFlags?: boolean;
    allowedChannels?: ReadonlySet<string>;
  },
): { key: string; fresh: boolean } | null {
  const allowed = options?.allowedChannels ?? COALESCIBLE_LISTING_CHANNELS;
  if (!channel || !allowed.has(channel)) return null;
  const rawArgs = args ?? [];
  if (channel === 'maker:provider:list') {
    if (isLiveProviderShareProbe(rawArgs[0])) return null;
    return serializeListingKey(channel, rawArgs);
  }
  if (channel === 'maker:subscription-accounts') {
    if (rawArgs.length !== 1 || !isPlainRecord(rawArgs[0]) || rawArgs[0].action !== 'read') return null;
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(rawArgs[0]).sort()) {
      const value = rawArgs[0][key];
      if (value === undefined) continue;
      entries.push([key, value]);
    }
    return serializeListingKey(channel, [Object.fromEntries(entries)]);
  }
  if (channel === COMPOSER_DRAFT_GET_CHANNEL || channel === 'maker:get-pending-interactions') {
    if (rawArgs.length !== 1 || typeof rawArgs[0] !== 'string' || rawArgs[0].length === 0) return null;
    return serializeListingKey(channel, [rawArgs[0]]);
  }
  if (channel === 'maker:model-catalog:read') {
    if (rawArgs.length !== 1 || !isPlainRecord(rawArgs[0])) return null;
    const request = rawArgs[0];
    if (request.op === 'locations') {
      if (Object.keys(request).some((key) => key !== 'op' && request[key] !== undefined)) return null;
      return serializeListingKey(channel, [{ op: 'locations' }]);
    }
    if (request.op !== 'read'
      || typeof request.agentDeviceId !== 'string'
      || typeof request.channel !== 'string'
      || !Array.isArray(request.args)) {
      return null;
    }
    if (request.channel === 'maker:provider:list' && isLiveProviderShareProbe(request.args[0])) {
      return null;
    }
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(request).sort()) {
      const value = request[key];
      if (value === undefined) continue;
      entries.push([key, value]);
    }
    return serializeListingKey(channel, [Object.fromEntries(entries)]);
  }
  if (channel === 'maker:list-agent-commands') {
    if (rawArgs.length < 1 || rawArgs.length > 2 || typeof rawArgs[0] !== 'string') return null;
    const rawOptions = rawArgs[1];
    if (rawOptions !== undefined && !isPlainRecord(rawOptions)) return null;
    const fresh = rawOptions?.forceReload === true;
    const entries: Array<[string, unknown]> = [];
    if (rawOptions) {
      for (const key of Object.keys(rawOptions).sort()) {
        const value = rawOptions[key];
        if (value === undefined) continue;
        if (key === 'forceReload' && typeof value === 'boolean') continue;
        if (key === 'paletteRefreshId' && typeof value === 'string') continue;
        entries.push([key, value]);
      }
    }
    return serializeListingKey(
      channel,
      entries.length > 0 ? [rawArgs[0], Object.fromEntries(entries)] : [rawArgs[0]],
      fresh,
    );
  }
  if (channel === 'maker:list-agent-skills') {
    if (rawArgs.length < 1 || rawArgs.length > 2 || typeof rawArgs[0] !== 'string') return null;
    const rawOptions = rawArgs[1];
    if (rawOptions !== undefined && !isPlainRecord(rawOptions)) return null;
    const fresh = rawOptions?.forceReload === true;
    const entries: Array<[string, unknown]> = [];
    if (rawOptions) {
      for (const key of Object.keys(rawOptions).sort()) {
        const value = rawOptions[key];
        if (value === undefined) continue;
        if (key === 'forceReload' && typeof value === 'boolean') continue;
        if (key === 'paletteRefreshId' && typeof value === 'string') continue;
        entries.push([key, value]);
      }
    }
    return serializeListingKey(
      channel,
      entries.length > 0 ? [rawArgs[0], Object.fromEntries(entries)] : [rawArgs[0]],
      fresh,
    );
  }
  if (channel === 'ghosts:composer-list') {
    if (rawArgs.length > 2) return null;
    const rawWorkingDir = rawArgs[0];
    if (rawWorkingDir !== undefined && typeof rawWorkingDir !== 'string') return null;
    const rawOptions = rawArgs[1];
    const workingDir = rawWorkingDir ?? null;
    if (rawOptions === undefined) {
      return serializeListingKey(channel, [workingDir]);
    }
    if (!isPlainRecord(rawOptions) || rawOptions.iconRefs !== 1) return null;
    if (rawOptions.omitIcons !== undefined && typeof rawOptions.omitIcons !== 'boolean') return null;
    if (rawOptions.knownIcons !== undefined) {
      if (
        !Array.isArray(rawOptions.knownIcons)
        || rawOptions.knownIcons.length > MAX_COMPOSER_KNOWN_ICONS
        || !rawOptions.knownIcons.every((item) => typeof item === 'string')
      ) {
        return null;
      }
    }
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(rawOptions).sort()) {
      const value = rawOptions[key];
      if (value === undefined) continue;
      if (key === 'omitIcons' && value === false) continue;
      if (key === 'knownIcons') {
        const sorted = [...new Set(value as string[])].sort();
        if (sorted.length > 0) entries.push([key, sorted]);
        continue;
      }
      entries.push([key, value]);
    }
    return serializeListingKey(channel, [workingDir, Object.fromEntries(entries)]);
  }
  if (channel === 'maker:schedule:list-sidebar-index-runs') {
    if (rawArgs.length === 0) {
      return { key: `${channel}\u0000[]`, fresh: false };
    }
    const rawOptions = rawArgs[0];
    const plainOptions =
      rawOptions === undefined || rawOptions === null
        ? undefined
        : isPlainRecord(rawOptions)
          ? rawOptions
          : null;
    if (rawArgs.length === 1 && plainOptions !== null) {
      const entries: Array<[string, unknown]> = [];
      if (plainOptions) {
        for (const key of Object.keys(plainOptions).sort()) {
          const value = plainOptions[key];
          if (value === undefined) continue;
          if (key === 'compact' && value === false) continue;
          entries.push([key, value]);
        }
      }
      return serializeListingKey(channel, entries.length > 0 ? [Object.fromEntries(entries)] : []);
    }
  }
  if (channel !== 'local-db:sessions:list') {
    return serializeListingKey(channel, rawArgs);
  }

  const rawLimit = rawArgs[0];
  const rawStatus = rawArgs[1];
  const rawOptions = rawArgs[2];
  const validLimit = rawLimit === undefined || rawLimit === null || typeof rawLimit === 'number';
  const validStatus = rawStatus === undefined || rawStatus === null || typeof rawStatus === 'string';
  const plainOptions =
    rawOptions === undefined || rawOptions === null
      ? undefined
      : typeof rawOptions === 'object' && !Array.isArray(rawOptions)
        ? (rawOptions as Record<string, unknown>)
        : null;
  if (rawArgs.length > 3 || !validLimit || !validStatus || plainOptions === null) {
    return null;
  }

  const limit =
    rawLimit === undefined || rawLimit === null
      ? SESSION_LIST_DEFAULT_LIMIT
      : Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.max(Math.floor(rawLimit), 1), SESSION_LIST_MAX_LIMIT)
        : rawLimit;
  const status =
    rawStatus === 'active' || rawStatus === 'archived'
      ? rawStatus
      : rawStatus === undefined || rawStatus === null || rawStatus === 'all'
        ? 'all'
        : rawStatus;
  const fresh = plainOptions?.fresh === true;
  const includePinned = plainOptions?.includePinned === true;

  const extraEntries: Array<[string, unknown]> = [];
  if (plainOptions) {
    for (const key of Object.keys(plainOptions).sort()) {
      const value = plainOptions[key];
      if (value === undefined) continue;
      if (key === 'fresh' && typeof value === 'boolean') continue;
      if (key === 'includePinned' && typeof value === 'boolean') continue;
      if (!options?.preserveWireEncodingFlags && key === 'tagCatalog' && value === 1) continue;
      extraEntries.push([key, value]);
    }
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(
      extraEntries.length > 0
        ? [limit, status, includePinned, Object.fromEntries(extraEntries)]
        : [limit, status, includePinned],
    );
  } catch {
    return null;
  }
  const key = `${channel}\u0000${serialized}`;
  return key.length <= MAX_LISTING_KEY_CHARS ? { key, fresh } : null;
}

export function canCoalesceRemoteListing(payload: InvokePayload | undefined): payload is InvokePayload {
  if (!payload || !COALESCIBLE_LISTING_CHANNELS.has(payload.channel)) return false;
  const normalized = normalizeRemoteListingArgsKey(payload.channel, payload.args);
  return normalized !== null && !normalized.fresh;
}
