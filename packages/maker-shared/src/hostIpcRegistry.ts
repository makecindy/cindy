import { BILLING_IPC } from './hostIpcEntries/billing.js';
import { BOT_DIRECTORY_IPC } from './hostIpcEntries/botDirectory.js';
import { BOT_IM_SETTINGS_IPC } from './hostIpcEntries/botImSettings.js';
import { BOT_PROFILES_IPC } from './hostIpcEntries/botProfiles.js';
import { BOT_RESOURCES_IPC } from './hostIpcEntries/botResources.js';
import { BUILTIN_API_KEY_IPC } from './hostIpcEntries/builtinApiKey.js';
import { CINDY_MEDIA_IPC } from './hostIpcEntries/cindyMedia.js';
import { CLOUD_COMPUTER_IPC } from './hostIpcEntries/cloudComputer.js';
import { COMPANION_CLOUD_IPC } from './hostIpcEntries/companionCloud.js';
import { COMPANION_PROFILE_IPC } from './hostIpcEntries/companionProfile.js';
import { DATABASE_SIZE_WARNING_IPC } from './hostIpcEntries/databaseSizeWarning.js';
import { GHOSTS_IPC } from './hostIpcEntries/ghosts.js';
import { GIT_GITHUB_IPC } from './hostIpcEntries/gitGithub.js';
import { GIT_REVIEW_IPC } from './hostIpcEntries/gitReview.js';
import { GIT_WORKTREE_IPC, WORKTREE_LIFECYCLE_IPC } from './hostIpcEntries/gitWorktree.js';
import { GROUP_MESSAGE_EDIT_IPC } from './hostIpcEntries/groupMessageEdit.js';
import { IM_BINDINGS_IPC } from './hostIpcEntries/imBindings.js';
import { LEARN_IPC } from './hostIpcEntries/learn.js';
import { LOCAL_DB_RECORDS_IPC } from './hostIpcEntries/localDbRecords.js';
import { MAKER_AGENT_BINARIES_IPC } from './hostIpcEntries/makerAgentBinaries.js';
import { MAKER_AGENT_RESOURCE_SETTINGS_IPC } from './hostIpcEntries/makerAgentResourceSettings.js';
import { MAKER_AT_CONTEXT_IPC } from './hostIpcEntries/makerAtContext.js';
import { MAKER_AUXILIARY_MODELS_IPC } from './hostIpcEntries/makerAuxiliaryModels.js';
import { MAKER_BACKGROUND_TASK_CONTROL_IPC } from './hostIpcEntries/makerBackgroundTaskControl.js';
import { MAKER_BINARY_VERSION_IPC } from './hostIpcEntries/makerBinaryVersion.js';
import { MAKER_BOT_GROUP_OUTBOX_IPC } from './hostIpcEntries/makerBotGroupOutbox.js';
import { MAKER_BROWSER_IPC } from './hostIpcEntries/makerBrowser.js';
import { MAKER_CHAT_EMBEDDING_IPC } from './hostIpcEntries/makerChatEmbedding.js';
import { MAKER_COLLABORATION_SETTINGS_IPC } from './hostIpcEntries/makerCollaborationSettings.js';
import { MAKER_COMPACTION_IPC } from './hostIpcEntries/makerCompaction.js';
import { MAKER_CONTEXT_WINDOW_IPC } from './hostIpcEntries/makerContextWindow.js';
import { MAKER_CORE_SETTINGS_IPC } from './hostIpcEntries/makerCoreSettings.js';
import { MAKER_GOAL_IPC } from './hostIpcEntries/makerGoal.js';
import { MAKER_INPUT_EDIT_IPC } from './hostIpcEntries/makerInputEdit.js';
import { MAKER_MCP_IPC } from './hostIpcEntries/makerMcp.js';
import { MAKER_MEMORY_IPC } from './hostIpcEntries/makerMemory.js';
import { MAKER_MEMORY_ENTRIES_IPC } from './hostIpcEntries/makerMemoryEntries.js';
import { MAKER_MEMORY_SETTINGS_IPC } from './hostIpcEntries/makerMemorySettings.js';
import { MAKER_MESSAGE_TURN_IPC } from './hostIpcEntries/makerMessageTurn.js';
import { MAKER_MODEL_FAVORITES_IPC } from './hostIpcEntries/makerModelFavorites.js';
import { MAKER_MODEL_SETTINGS_IPC } from './hostIpcEntries/makerModelSettings.js';
import { MAKER_PI_PACKAGES_IPC } from './hostIpcEntries/makerPiPackages.js';
import { MAKER_PLUGINS_IPC } from './hostIpcEntries/makerPlugins.js';
import { MAKER_PROJECT_AUTOMATION_IPC } from './hostIpcEntries/makerProjectAutomation.js';
import { MAKER_PROVIDER_AUTH_IPC } from './hostIpcEntries/makerProviderAuth.js';
import { MAKER_RUNTIME_ROUTES_IPC } from './hostIpcEntries/makerRuntimeRoutes.js';
import { MAKER_SCHEDULE_IPC } from './hostIpcEntries/makerSchedule.js';
import { MAKER_SESSION_BACKGROUND_ACTIVITY_IPC } from './hostIpcEntries/makerSessionBackgroundActivity.js';
import { MAKER_SESSION_BACKGROUND_TASKS_IPC } from './hostIpcEntries/makerSessionBackgroundTasks.js';
import { MAKER_SESSION_LIFECYCLE_IPC } from './hostIpcEntries/makerSessionLifecycle.js';
import { MAKER_SESSION_STOP_IPC } from './hostIpcEntries/makerSessionStop.js';
import { MAKER_SIDE_CHAT_IPC } from './hostIpcEntries/makerSideChat.js';
import { MAKER_SUBSCRIPTION_ACCOUNTS_IPC } from './hostIpcEntries/makerSubscriptionAccounts.js';
import { MAKER_SUBSCRIPTION_POOL_IPC } from './hostIpcEntries/makerSubscriptionPool.js';
import { MAKER_TASK_PROJECTIONS_IPC } from './hostIpcEntries/makerTaskProjections.js';
import { MAKER_TITLE_PROMPT_IPC } from './hostIpcEntries/makerTitlePrompt.js';
import { MAKER_USAGE_IPC } from './hostIpcEntries/makerUsage.js';
import { MAKER_WORKER_PERMISSION_IPC } from './hostIpcEntries/makerWorkerPermission.js';
import { MEDIA_PLAN_IPC } from './hostIpcEntries/mediaPlan.js';
import { MODEL_ACCESS_BYOK_IPC } from './hostIpcEntries/modelAccessByok.js';
import { ORCA_MEMBERS_IPC } from './hostIpcEntries/orcaMembers.js';
import { ORCA_WORKER_INDEX_IPC } from './hostIpcEntries/orcaWorkerIndex.js';
import { OWNER_LOCATION_READS_IPC } from './hostIpcEntries/ownerLocationReads.js';
import { OWNER_LOCATION_RESETS_IPC } from './hostIpcEntries/ownerLocationResets.js';
import { PLUGIN_AUTHOR_IPC } from './hostIpcEntries/pluginAuthor.js';
import { PLUGIN_MARKET_IPC } from './hostIpcEntries/pluginMarket.js';
import { PROFILE_IPC } from './hostIpcEntries/profile.js';
import { PROVIDER_CATALOG_IPC } from './hostIpcEntries/providerCatalog.js';
import { PROVIDER_CUSTOM_IPC } from './hostIpcEntries/providerCustom.js';
import { REMOTE_SSH_IPC } from './hostIpcEntries/remoteSsh.js';
import { SESSION_ACTIONS_IPC } from './hostIpcEntries/sessionActions.js';
import { SESSION_READS_IPC } from './hostIpcEntries/sessionReads.js';
import { SESSION_TASK_SUMMARY_IPC } from './hostIpcEntries/sessionTaskSummary.js';
import { SKILLHUB_IPC } from './hostIpcEntries/skillhub.js';

export { BOT_RESOURCES_IPC } from './hostIpcEntries/botResources.js';
export { isCompanionCloudChannel, isCompanionCloudReadChannel } from './hostIpcEntries/companionCloud.js';
export { MAKER_SCHEDULE_PATCH_CLEAR_KEYS } from './hostIpcEntries/makerSchedule.js';
export { isOwnerLocationChooser, OWNER_LOCATION_CHOOSERS } from './hostIpcEntries/ownerLocationResets.js';
export { PROFILE_UPDATE_CHANNEL, PROFILE_AVATAR_MAX_BYTES, PROFILE_UPDATE_BODY_LIMIT } from './hostIpcEntries/profile.js';
export { HOST_SKILLHUB_INSTALL_DOWNLOAD_BUDGET_MS } from './hostIpcEntries/skillhub.js';

export type HostIpcAudience = 'local';

export type HostIpcAccess = 'read' | 'write';

export interface HostIpcHandlerContext {
  readonly caller: HostIpcAudience;
  readonly callerDocument?: string;
  readonly pickedProject?: { path: string; canonical: string; ancestors: string[] };
  readonly nativeHostInstance?: string;
  readonly focus?: HostIpcFocusRequest;
  readonly assertCallerAuthorized?: () => void;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
  readonly registerReplyCheck?: (check: () => boolean) => void;
  readonly checkBeforeReply?: (prepare: () => Promise<() => void>) => void;
  readonly onReplyFinished?: (release: () => void) => void;
}

export type HostIpcSenderKind = 'trusted-app-renderer' | 'trusted-main-shell-renderer' | 'trusted-main-window-main-frame';

export type HostIpcSchema = (
  | {
    readonly type: 'string'; readonly nonBlank?: boolean; readonly maxLength?: number;
    readonly enum?: readonly string[];
  }
  | { readonly type: 'number'; readonly integer?: boolean }
  | { readonly type: 'boolean'; readonly literal?: boolean }
  | { readonly type: 'void' }
  | { readonly type: 'json' }
  | {
    readonly type: 'array';
    readonly items: HostIpcSchema;
    readonly maxItems?: number;
    readonly checkedItems?: number;
  }
  | { readonly type: 'object'; readonly properties: Readonly<Record<string, HostIpcSchema>> }
  | {
    readonly type: 'record';
    readonly values: HostIpcSchema;
    readonly maxEntries?: number;
    readonly maxKeyLength?: number;
  }
  | {
    readonly type: 'oneOf';
    readonly variants: readonly HostIpcSchema[];
  }

) & {
  readonly optional?: boolean;
  readonly encodeUndefinedAsNull?: true;
  readonly nullable?: boolean;
};

export interface HostIpcEntry {
  readonly channel: string;
  readonly contractVersion: number;
  readonly audience: readonly HostIpcAudience[];
  readonly access: HostIpcAccess;
  readonly ipcKind?: 'invoke' | 'event';
  readonly readActionField?: 'type';
  readonly readActions?: readonly string[];
  readonly readWhenFalseAt?: number;
  readonly sender: HostIpcSenderKind;
  readonly nativeOnly?: true;
  readonly params: readonly HostIpcSchema[];
  readonly result: HostIpcSchema;
  readonly timeoutMs?: number;
  readonly awaitsAcceptedWork?: true | 'write';
}

export const HOST_IPC_PROTOCOL = 1;

export const HOST_STARTUP_RESUME_CAPABILITY = 'startup-resume-v1';
export const HOST_IPC_PATH_PREFIX = '/api/ipc/';
export const HOST_IPC_MANIFEST_PATH = '/control/ipc-manifest';
export const HOST_IPC_CALLER_DOCUMENT_HEADER = 'x-cindy-ipc-document';
export const HOST_GIT_WATCH_STREAM_HEADER = 'x-cindy-host-git-watch-stream';
export const HOST_IPC_FOCUS_CHANNEL = 'ghosts:session-focused';
export const HOST_IPC_FOCUS_HEADER = 'x-cindy-ipc-focus';

export interface HostIpcFocusRequest {
  readonly generation: number;
  readonly ticket?: string;
}

export function isHostIpcFocusTicket(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
}

export function readHostIpcFocusRequest(value: unknown): HostIpcFocusRequest | undefined {
  if (typeof value !== 'string') return;
  const [sequence, ticket, extra] = value.split(':');
  if (!sequence || !/^[1-9][0-9]{0,15}$/.test(sequence) || extra !== undefined
    || (ticket !== undefined && !isHostIpcFocusTicket(ticket))) return;
  const generation = Number(sequence);
  if (Number.isSafeInteger(generation)) return { generation, ticket };
}
export const HOST_INSTANCE_HEADER = 'x-cindy-host-instance';
export const HOST_IPC_CONTRACT_HEADER = 'x-cindy-ipc-contract';
export const HOST_IPC_DEFAULT_TIMEOUT_MS = 30_000;
export const HOST_IPC_MANIFEST_TIMEOUT_MS = 5_000;

export const HOST_IPC_REJECTION = {
  instanceRequired: 'host_instance_required',
  instanceChanged: 'host_instance_changed',
  channelUnknown: 'channel_unknown',
  channelUnsupported: 'channel_unsupported',
  audienceDenied: 'audience_denied',
  contractMismatch: 'contract_mismatch',
  ownerScopeChanged: 'owner_scope_changed',
} as const;

export interface HostIpcOwnerStamp {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
}

export interface HostIpcRequestBody {
  readonly args: readonly unknown[];
  readonly owner: HostIpcOwnerStamp;
}

export type HostIpcResponseBody =
  | { readonly ok: true; readonly result?: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

export interface HostIpcManifest {
  readonly protocol: number;
  readonly instanceId: string;
  readonly entries: readonly { readonly channel: string; readonly fingerprint: string }[];
}

export const HOST_IPC_FAMILIES: Readonly<Record<string, readonly HostIpcEntry[]>> = {
  'billing': BILLING_IPC,
  'bot-directory': BOT_DIRECTORY_IPC,
  'bot-im-settings': BOT_IM_SETTINGS_IPC,
  'bot-profiles': BOT_PROFILES_IPC,
  'bot-resources': BOT_RESOURCES_IPC,
  'builtin-api-key': BUILTIN_API_KEY_IPC,
  'cindy-media': CINDY_MEDIA_IPC,
  'cloud-computer': CLOUD_COMPUTER_IPC,
  'companion-cloud': COMPANION_CLOUD_IPC,
  'companion-profile': COMPANION_PROFILE_IPC,
  'database-size-warning': DATABASE_SIZE_WARNING_IPC,
  'ghosts': GHOSTS_IPC,
  'git-github': GIT_GITHUB_IPC,
  'git-review': GIT_REVIEW_IPC,
  'git-worktree': GIT_WORKTREE_IPC,
  'group-message-edit': GROUP_MESSAGE_EDIT_IPC,
  'im-bindings': IM_BINDINGS_IPC,
  'learn': LEARN_IPC,
  'local-db-records': LOCAL_DB_RECORDS_IPC,
  'maker-agent-binaries': MAKER_AGENT_BINARIES_IPC,
  'maker-agent-resource-settings': MAKER_AGENT_RESOURCE_SETTINGS_IPC,
  'maker-at-context': MAKER_AT_CONTEXT_IPC,
  'maker-auxiliary-models': MAKER_AUXILIARY_MODELS_IPC,
  'maker-background-task-control': MAKER_BACKGROUND_TASK_CONTROL_IPC,
  'maker-binary-version': MAKER_BINARY_VERSION_IPC,
  'maker-bot-group-outbox': MAKER_BOT_GROUP_OUTBOX_IPC,
  'maker-browser': MAKER_BROWSER_IPC,
  'maker-chat-embedding': MAKER_CHAT_EMBEDDING_IPC,
  'maker-collaboration-settings': MAKER_COLLABORATION_SETTINGS_IPC,
  'maker-compaction': MAKER_COMPACTION_IPC,
  'maker-context-window': MAKER_CONTEXT_WINDOW_IPC,
  'maker-core-settings': MAKER_CORE_SETTINGS_IPC,
  'maker-goal': MAKER_GOAL_IPC,
  'maker-input-edit': MAKER_INPUT_EDIT_IPC,
  'maker-mcp': MAKER_MCP_IPC,
  'maker-memory': MAKER_MEMORY_IPC,
  'maker-memory-entries': MAKER_MEMORY_ENTRIES_IPC,
  'maker-memory-settings': MAKER_MEMORY_SETTINGS_IPC,
  'maker-message-turn': MAKER_MESSAGE_TURN_IPC,
  'maker-model-favorites': MAKER_MODEL_FAVORITES_IPC,
  'maker-model-settings': MAKER_MODEL_SETTINGS_IPC,
  'maker-pi-packages': MAKER_PI_PACKAGES_IPC,
  'maker-plugins': MAKER_PLUGINS_IPC,
  'maker-project-automation': MAKER_PROJECT_AUTOMATION_IPC,
  'maker-provider-auth': MAKER_PROVIDER_AUTH_IPC,
  'maker-runtime-routes': MAKER_RUNTIME_ROUTES_IPC,
  'maker-schedule': MAKER_SCHEDULE_IPC,
  'maker-session-background-activity': MAKER_SESSION_BACKGROUND_ACTIVITY_IPC,
  'maker-session-background-tasks': MAKER_SESSION_BACKGROUND_TASKS_IPC,
  'maker-session-lifecycle': MAKER_SESSION_LIFECYCLE_IPC,
  'maker-session-stop': MAKER_SESSION_STOP_IPC,
  'maker-side-chat': MAKER_SIDE_CHAT_IPC,
  'maker-subscription-accounts': MAKER_SUBSCRIPTION_ACCOUNTS_IPC,
  'maker-subscription-pool': MAKER_SUBSCRIPTION_POOL_IPC,
  'maker-task-projections': MAKER_TASK_PROJECTIONS_IPC,
  'maker-title-prompt': MAKER_TITLE_PROMPT_IPC,
  'maker-usage': MAKER_USAGE_IPC,
  'maker-worker-permission': MAKER_WORKER_PERMISSION_IPC,
  'media-plan': MEDIA_PLAN_IPC,
  'model-access-byok': MODEL_ACCESS_BYOK_IPC,
  'orca-members': ORCA_MEMBERS_IPC,
  'orca-worker-index': ORCA_WORKER_INDEX_IPC,
  'owner-location-reads': OWNER_LOCATION_READS_IPC,
  'owner-location-resets': OWNER_LOCATION_RESETS_IPC,
  'plugin-author': PLUGIN_AUTHOR_IPC,
  'plugin-market': PLUGIN_MARKET_IPC,
  'profile': PROFILE_IPC,
  'provider-catalog': PROVIDER_CATALOG_IPC,
  'provider-custom': PROVIDER_CUSTOM_IPC,
  'remote-ssh': REMOTE_SSH_IPC,
  'session-actions': SESSION_ACTIONS_IPC,
  'session-reads': SESSION_READS_IPC,
  'session-task-summary': SESSION_TASK_SUMMARY_IPC,
  'skillhub': SKILLHUB_IPC,
  'worktree-lifecycle': WORKTREE_LIFECYCLE_IPC,
};

const byChannel = (a: HostIpcEntry, b: HostIpcEntry) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0);

export const HOST_IPC_ENTRIES: readonly HostIpcEntry[] = Object.values(HOST_IPC_FAMILIES).flat().sort(byChannel);

export function findHostIpcEntry(channel: string, entries = HOST_IPC_ENTRIES): HostIpcEntry | undefined {
  return entries.find((entry) => entry.channel === channel);
}

export function hostIpcPath(channel: string): string {
  return `${HOST_IPC_PATH_PREFIX}${encodeURIComponent(channel)}`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const bytes = new TextEncoder().encode(text);
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

function scheduleBaseSchema(schema: HostIpcSchema, result = false): HostIpcSchema {
  if (schema.type === 'array') return { ...schema, items: scheduleBaseSchema(schema.items, result) };
  if (schema.type !== 'object') return schema;
  const { lifecycle, residentConfig, ...baseProperties } = schema.properties;
  const { residentExecutor, ...properties } = baseProperties;
  if (residentExecutor && (!result || canonical(residentExecutor) !== canonical({
    type: 'object', optional: true, properties: {
      state: { type: 'string', enum: ['starting', 'running', 'restarting', 'unresponsive', 'circuit_open', 'ended', 'stopping', 'stopped', 'unknown'] },
      startedAt: { type: 'number', optional: true },
      restartCount: { type: 'number', optional: true },
    },
  }))) return schema;
  if (lifecycle && canonical(lifecycle) !== canonical({ type: 'string', enum: ['oneshot', 'resident'], optional: true })) return schema;
  if (residentConfig && ![
    canonical({ type: 'json', optional: true, nullable: true }),
    canonical({ type: 'json', optional: true, nullable: true, encodeUndefinedAsNull: true }),
  ].includes(canonical(residentConfig))) return schema;
  return { ...schema, properties };
}

const SCHEDULE_LIFECYCLE_EXTENSION_CHANNELS = new Set([
  'maker:schedule:create', 'maker:schedule:create:v2',
  'maker:schedule:get', 'maker:schedule:get:v2',
  'maker:schedule:list', 'maker:schedule:list:v2',
  'maker:schedule:pause', 'maker:schedule:resume',
  'maker:schedule:update', 'maker:schedule:update:v2',
]);

export function hostIpcFingerprint(entry: HostIpcEntry): string {
  const scheduleExtension = SCHEDULE_LIFECYCLE_EXTENSION_CHANNELS.has(entry.channel) && entry.contractVersion === 1;
  return fnv1a64(canonical({
    channel: entry.channel,
    contractVersion: entry.contractVersion,
    params: scheduleExtension ? entry.params.map(schema => scheduleBaseSchema(schema)) : entry.params,
    result: scheduleExtension ? scheduleBaseSchema(entry.result, true) : entry.result,
  }));
}

export function hostIpcAccessForArgs(entry: HostIpcEntry, args: readonly unknown[]): HostIpcAccess {
  if (entry.access === 'write' && entry.readWhenFalseAt !== undefined && args[entry.readWhenFalseAt] === false) return 'read';
  if (entry.access === 'write' && entry.readActions?.length) {
    const action = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
      ? (args[0] as Record<string, unknown>)[entry.readActionField ?? 'action'] : undefined;
    if (typeof action === 'string' && entry.readActions.includes(action)) return 'read';
  }
  return entry.access;
}

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 128) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(item => isJsonValue(item, depth + 1));
  return !!value && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && Object.values(value).every(item => item === undefined || isJsonValue(item, depth + 1));
}

export function checkHostIpcValue(schema: HostIpcSchema, value: unknown, at = 'value'): string | null {
  return checkValue(schema, value, at, true);
}

function checkValue(schema: HostIpcSchema, value: unknown, at: string, nameUnknownKeys: boolean): string | null {
  if (schema.nullable && value === null) return null;
  switch (schema.type) {
    case 'json':
      return isJsonValue(value) ? null : at + ' must be JSON data';
    case 'void':
      return value === undefined ? null : `${at} must be undefined`;
    case 'string':
      if (typeof value !== 'string') return `${at} must be a string`;
      if (schema.enum && !schema.enum.includes(value)) return `${at} is not an allowed value`;
      if (schema.nonBlank && value.trim() === '') return `${at} must not be blank`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${at} is too long`;
      return null;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${at} must be a finite number`;
      if (schema.integer && !Number.isInteger(value)) return `${at} must be an integer`;
      return null;
    case 'boolean':
      if (typeof value !== 'boolean') return `${at} must be a boolean`;
      if (schema.literal !== undefined && value !== schema.literal) return `${at} is not an allowed value`;
      return null;
    case 'array': {
      if (!Array.isArray(value)) return `${at} must be an array`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${at} has too many items`;
      const checked = schema.checkedItems === undefined ? value.length : Math.min(value.length, schema.checkedItems);
      for (let index = 0; index < checked; index += 1) {
        const problem = checkValue(schema.items, value[index], `${at}[${index}]`, nameUnknownKeys);
        if (problem) return problem;
      }
      return null;
    }
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${at} must be an object`;
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
          return nameUnknownKeys ? `${at}.${key} is not part of the contract` : `${at} has a field that is not part of the contract`;
        }
      }
      for (const [key, property] of Object.entries(schema.properties)) {
        if (property.optional && record[key] === undefined) continue;
        const problem = checkValue(property, record[key], `${at}.${key}`, nameUnknownKeys);
        if (problem) return problem;
      }
      return null;
    }
    case 'record': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${at} must be an object`;
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      if (schema.maxEntries !== undefined && keys.length > schema.maxEntries) return `${at} has too many entries`;
      for (const key of keys) {
        if (schema.maxKeyLength !== undefined && key.length > schema.maxKeyLength) return `${at}[*] key is too long`;
        const problem = checkValue(schema.values, record[key], `${at}[*]`, nameUnknownKeys);
        if (problem) return problem;
      }
      return null;
    }
    case 'oneOf': {
      for (const variant of schema.variants) {
        if (checkValue(variant, value, at, nameUnknownKeys) === null) return null;
      }
      return `${at} did not match any allowed shape`;
    }
  }
}

export function checkHostIpcArgs(entry: HostIpcEntry, args: unknown): string | null {
  if (!Array.isArray(args)) return 'args must be an array';
  let minArgs = entry.params.length;
  while (minArgs > 0 && entry.params[minArgs - 1]!.optional) minArgs -= 1;
  if (args.length < minArgs || args.length > entry.params.length) {
    return minArgs === entry.params.length
      ? `expected ${entry.params.length} argument(s), got ${args.length}`
      : `expected ${minArgs}..${entry.params.length} argument(s), got ${args.length}`;
  }
  for (let index = 0; index < args.length; index += 1) {
    const schema = entry.params[index]!;
    if (schema.optional && args[index] === undefined) continue;
    const problem = checkValue(schema, args[index], `argument ${index + 1}`, false);
    if (problem) return problem;
  }
  return null;
}

export function isHostIpcOwnerStamp(value: unknown): value is HostIpcOwnerStamp {
  if (!value || typeof value !== 'object') return false;
  const owner = value as { dataOwnerId?: unknown; ownerGeneration?: unknown };
  return (owner.dataOwnerId === null || typeof owner.dataOwnerId === 'string')
    && Number.isSafeInteger(owner.ownerGeneration) && (owner.ownerGeneration as number) >= 0;
}

const HOST_GHOST_MIRROR_PUSH = new Set([
  'ghosts:recommendations-changed', 'ghosts:recent-usage-changed',
  'ghosts:unread-snapshot', 'ghosts:badge',
  'ghosts:workdir-prefs-changed', 'ghosts:errand-prefs-changed',
]);

export function isHostGhostMirrorPush(channel: unknown): boolean {
  return typeof channel === 'string' && HOST_GHOST_MIRROR_PUSH.has(channel);
}

export function matchesHostIpcOwnerStamp(stamp: unknown, active: HostIpcOwnerStamp): boolean {
  return isHostIpcOwnerStamp(stamp) && stamp.dataOwnerId === active.dataOwnerId
    && stamp.ownerGeneration === active.ownerGeneration;
}
