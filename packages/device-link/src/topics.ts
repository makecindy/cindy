import { REMOTE_RESOURCE_CHANGED_CHANNEL } from './remoteResources.js';
import { PROVIDER_GROUP_CHANGED_CHANNEL } from './providerGroup.js';
import { COMPOSER_DRAFT_CHANGED_CHANNEL } from './composerDraft.js';

export const DEVICE_LINK_SUBSCRIPTION_ROUTE_MISSING = '[NOT_CONNECTED] no current Device Link subscription route';

export function isSessionsSubscriptionAccepted(result: unknown): boolean {
  return result === null || (typeof result === 'object' && !Array.isArray(result)
    && 'ok' in result && result.ok === true);
}

export type Topic = 'sessions' | `session:${string}` | `fs-watch:${string}` | BotGroupViewTopic;

type BotGroupViewTopic = 'bot-groups:view' | `bot-groups:view:${string}`;
const BOT_GROUP_VIEW_TOPIC = 'bot-groups:view';

export function botGroupViewTopic(groupId?: string): BotGroupViewTopic {
  return groupId ? `${BOT_GROUP_VIEW_TOPIC}:${groupId}` : BOT_GROUP_VIEW_TOPIC;
}

export function isBotGroupViewTopic(value: string): value is BotGroupViewTopic {
  return value === BOT_GROUP_VIEW_TOPIC
    || /^bot-groups:view:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export const FILE_BROWSER_EVENT_CHANNEL = 'maker:file-browser:event';

export const FILE_BROWSER_REMOTE_OP_CHANNEL = 'file-browser:remote-op';

export const GIT_REVIEW_REMOTE_OP_CHANNEL = 'git-review:remote-op';
export const RECENT_WORKDIRS_CHANGED_CHANNEL = 'local-db:recent-workdirs:changed';
export const PR_STATUS_CHANGED_CHANNEL = 'git-context:pr-status-changed';
export const PR_REFS_CHANGED_CHANNEL = 'git-context:pr-refs-changed';
export const ENGINE_MCP_AUTH_CHANGED_CHANNEL = 'engine-mcp-auth:changed';

const FS_WATCH_TOPIC_PREFIX = 'fs-watch:';

export function fsWatchTopic(workdir: string): Topic {
  return `${FS_WATCH_TOPIC_PREFIX}${workdir}` as Topic;
}

export function parseFsWatchTopic(topic: string): string | null {
  if (!topic.startsWith(FS_WATCH_TOPIC_PREFIX)) return null;
  const workdir = topic.slice(FS_WATCH_TOPIC_PREFIX.length);
  return workdir.length > 0 ? workdir : null;
}

export const TASK_ACTIVITY_SNAPSHOT = 'agent-island:task-activity';
export const TASK_ACTIVITY_CAPABILITY = 'task-activity-snapshot-v1';
export type ForegroundHostTaskActivity = HostTaskActivity & { revision: number };
export interface HostTaskActivity {
  schemaVersion: 1;
  waitingCount: number;
  unreadCount: number;
  runningCount: number;
  selected: {
    sessionId: string;
    title: string;
    status: 'attention' | 'completed' | 'error' | 'running';
    companion?: HostTaskActivityCompanion;
  } | null;
  ongoingSelected?: {
    sessionId: string;
    title: string;
    status: 'attention' | 'running';
  } | null;
}
export interface HostTaskActivityCompanion {
  hue: string;
  glyph: string;
  glyphIsInitial: boolean;
  imageJpeg?: string;
}
export const HOST_TASK_ACTIVITY_COMPANION_JPEG_MAX = 2048;

export type SessionActivityPhase = 'running' | 'needs-interaction' | 'completed' | 'error';

export interface SessionActivityPayload {
  turnInboxPolicy?: 'silent' | 'notify';
  summaryFormat?: 'plain-text';
  completionToken?: string;
  completionNotification?: 'pending' | 'teammate' | 'silent';
  workingPhase?: string;
  sessionId: string;
  phase: SessionActivityPhase;
  compactDetail: string;
  interactionKind?: string;
  attention?: boolean;
  lastActivityAtMs?: number;
}

export const SESSION_ACTIVITY_CHANNEL = 'local-db:sessions:activity';

export const SESSION_SYNC_CHANNEL = 'maker:session-sync';

export const MAKER_EVENT_BATCH_CHANNEL = 'maker:event:batch';

export interface MakerEventBatchPayload {
  sessionId: string;
  events: unknown[];
}

export function parseMakerEventBatchPayload(
  payload: unknown,
): MakerEventBatchPayload | null {
  if (!payload || typeof payload !== 'object') return null;
  const sessionId = (payload as { sessionId?: unknown }).sessionId;
  const events = (payload as { events?: unknown }).events;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  if (!Array.isArray(events) || events.length === 0) return null;
  return { sessionId, events };
}

export function expandMakerEventBatchPayload(payload: unknown): unknown[] {
  const batch = parseMakerEventBatchPayload(payload);
  if (!batch) return [];
  return batch.events.filter((event) => {
    if (!event || typeof event !== 'object') return false;
    return (event as { sessionId?: unknown }).sessionId === batch.sessionId;
  });
}

const SESSION_LIST_CHANNELS: ReadonlySet<string> = new Set([
  TASK_ACTIVITY_SNAPSHOT,
  'local-db:sessions:created',
  'local-db:task-tags:changed',
  'local-db:sessions:patched',
  'local-db:session:error-persisted',
  SESSION_ACTIVITY_CHANNEL,
  'usage:session-spend-changed',
  'usage:session-tokens-changed',
  PR_STATUS_CHANGED_CHANNEL,
  PR_REFS_CHANGED_CHANNEL,
  ENGINE_MCP_AUTH_CHANGED_CHANNEL,
]);

export const PLUGIN_ENGINES_CHANGED_CHANNEL = 'maker:plugin-engines:changed';
export const CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL = 'maker:controlled-plugin-engines:changed';

const ACCOUNT_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:changed',
  'maker:agents:changed',
  'maker:model-catalog:changed',
  PROVIDER_GROUP_CHANGED_CHANNEL,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  'maker:bot-direct-message:changed',
  'maker:bot-autonomy:changed',
  'maker:schedule:event',
  'maker:project-automation:event',
  'maker:new-maker-draft:changed',
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  'maker:model-favorites:changed',
  'maker:new-maker-worktree-branch:changed',
  'learn:event',
  'sidebar-settings:project-order-changed',
  'sidebar-settings:project-imports-changed',
  'local-db:project-aliases:changed',
  RECENT_WORKDIRS_CHANGED_CHANNEL,
  'usage:claude-subscription-changed',
  'subscription-accounts:changed',
  'usage:codex-account-changed',
  'usage:codex-provider-account-changed',
  'usage:subscription-provider-account-changed',
  'usage:claude-account-changed',
  'usage:xai-subscription-changed',
  'usage:xai-rate-limit-changed',
  'usage:xai-provider-rate-limit-changed',
]);

function readStringField(payload: unknown, key: string): string | null {
  if (payload && typeof payload === 'object') {
    const v = (payload as Record<string, unknown>)[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

export function topicForPush(channel: string, payload: unknown): Topic | null {
  if (SESSION_LIST_CHANNELS.has(channel) || ACCOUNT_CHANNELS.has(channel)) {
    return 'sessions';
  }
  if (channel === FILE_BROWSER_EVENT_CHANNEL) {
    const workdir = readStringField(payload, 'workdir');
    return workdir ? fsWatchTopic(workdir) : null;
  }
  if (channel === 'maker:bot-delegation:changed') {
    const parent = readStringField(payload, 'parentSessionId');
    return parent ? `session:${parent}` : null;
  }
  if (channel === 'maker:orca:worker-changed') {
    const lead = readStringField(payload, 'leadSessionId');
    return lead ? `session:${lead}` : null;
  }
  const sid = readStringField(payload, 'sessionId');
  return sid ? `session:${sid}` : null;
}
