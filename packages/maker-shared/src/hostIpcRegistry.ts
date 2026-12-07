import { REMOTE_SSH_IPC } from './hostIpcEntries/remoteSsh.js';
/**
 * Registry of desktop IPC channels that a Host serves through one generic route
 * (`POST /api/ipc/<channel>`).
 *
 * Pure data and validation only: the web client, the desktop proxy and the Host
 * all load this file, and none of them may pull in Node or Electron through it.
 * Handlers are bound on the Node side (`apps/host/src/ipc-bindings/`).
 *
 * Entries live one family per file in `hostIpcEntries/`, listed in
 * HOST_IPC_FAMILIES by family name; entries inside a family are sorted by
 * channel. The registry test keeps both orders and the fingerprint snapshot
 * sorted, so parallel changes land in different places.
 *
 * A registered entry is a long-lived wire contract. A window can be newer or
 * older than the Host it attaches to, for as long as a task keeps that Host
 * running. The fingerprint matches exactly, so:
 * - any change to arguments or result shape, including one added optional
 *   field, changes the fingerprint and the snapshot test fails on purpose;
 * - such a change takes a new channel name. A window on a Host that lacks the
 *   new name treats it as unsupported; a window that still needs the old
 *   Hosts keeps calling the old name until they are gone;
 * - a change of meaning without a shape change bumps `contractVersion`.
 *
 * Handlers receive `(args, ctx)` where `ctx` carries the verified caller
 * audience, the ingress owner stamp, and an `AbortSignal` that aborts when the
 * local HTTP client disconnects or cancels the request. Write channels also
 * pass the Host's profile-writability guard before running and are never
 * automatically replayed by the desktop proxy after a lost connection.
 */

import { BOT_DIRECTORY_IPC } from './hostIpcEntries/botDirectory.js';
import { BOT_IM_SETTINGS_IPC } from './hostIpcEntries/botImSettings.js';
import { BOT_PROFILES_IPC } from './hostIpcEntries/botProfiles.js';
import { BUILTIN_API_KEY_IPC } from './hostIpcEntries/builtinApiKey.js';
import { CINDY_MEDIA_IPC } from './hostIpcEntries/cindyMedia.js';
import { CLOUD_COMPUTER_IPC } from './hostIpcEntries/cloudComputer.js';
import { MAKER_BOT_GROUP_OUTBOX_IPC } from './hostIpcEntries/makerBotGroupOutbox.js';
import { DATABASE_SIZE_WARNING_IPC } from './hostIpcEntries/databaseSizeWarning.js';
import { GHOSTS_IPC } from './hostIpcEntries/ghosts.js';
import { OWNER_LOCATION_READS_IPC } from './hostIpcEntries/ownerLocationReads.js';
import { GIT_WORKTREE_IPC } from './hostIpcEntries/gitWorktree.js';
import { MAKER_AGENT_BINARIES_IPC } from './hostIpcEntries/makerAgentBinaries.js';
import { IM_BINDINGS_IPC } from './hostIpcEntries/imBindings.js';
import { MAKER_AGENT_RESOURCE_SETTINGS_IPC } from './hostIpcEntries/makerAgentResourceSettings.js';
import { MAKER_AUXILIARY_MODELS_IPC } from './hostIpcEntries/makerAuxiliaryModels.js';
import { MAKER_BINARY_VERSION_IPC } from './hostIpcEntries/makerBinaryVersion.js';
import { GIT_GITHUB_IPC } from './hostIpcEntries/gitGithub.js';
import { MAKER_BROWSER_IPC } from './hostIpcEntries/makerBrowser.js';
import { MAKER_COMPACTION_IPC } from './hostIpcEntries/makerCompaction.js';
import { MAKER_CONTEXT_WINDOW_IPC } from './hostIpcEntries/makerContextWindow.js';
import { MAKER_CORE_SETTINGS_IPC } from './hostIpcEntries/makerCoreSettings.js';
import { MAKER_GOAL_IPC } from './hostIpcEntries/makerGoal.js';
import { MAKER_MCP_IPC } from './hostIpcEntries/makerMcp.js';
import { MAKER_MEMORY_IPC } from './hostIpcEntries/makerMemory.js';
import { MAKER_MEMORY_SETTINGS_IPC } from './hostIpcEntries/makerMemorySettings.js';
import { MAKER_MODEL_FAVORITES_IPC } from './hostIpcEntries/makerModelFavorites.js';
import { MAKER_MODEL_SETTINGS_IPC } from './hostIpcEntries/makerModelSettings.js';
import { MAKER_PI_PACKAGES_IPC } from './hostIpcEntries/makerPiPackages.js';
import { MAKER_PLUGINS_IPC } from './hostIpcEntries/makerPlugins.js';
import { MAKER_PROVIDER_AUTH_IPC } from './hostIpcEntries/makerProviderAuth.js';
import { MAKER_RUNTIME_ROUTES_IPC } from './hostIpcEntries/makerRuntimeRoutes.js';
import { MAKER_SCHEDULE_IPC } from './hostIpcEntries/makerSchedule.js';
import { MAKER_SESSION_BACKGROUND_ACTIVITY_IPC } from './hostIpcEntries/makerSessionBackgroundActivity.js';
import { MAKER_SESSION_BACKGROUND_TASKS_IPC } from './hostIpcEntries/makerSessionBackgroundTasks.js';
import { MAKER_SIDE_CHAT_IPC } from './hostIpcEntries/makerSideChat.js';
import { MAKER_SUBSCRIPTION_POOL_IPC } from './hostIpcEntries/makerSubscriptionPool.js';
import { MAKER_TASK_PROJECTIONS_IPC } from './hostIpcEntries/makerTaskProjections.js';
import { MAKER_SUBSCRIPTION_ACCOUNTS_IPC } from './hostIpcEntries/makerSubscriptionAccounts.js';
import { MAKER_USAGE_IPC } from './hostIpcEntries/makerUsage.js';
import { PLUGIN_AUTHOR_IPC } from './hostIpcEntries/pluginAuthor.js';
import { PLUGIN_MARKET_IPC } from './hostIpcEntries/pluginMarket.js';
import { PROVIDER_CATALOG_IPC } from './hostIpcEntries/providerCatalog.js';
import { PROVIDER_CUSTOM_IPC } from './hostIpcEntries/providerCustom.js';
import { SKILLHUB_IPC } from './hostIpcEntries/skillhub.js';
export { HOST_SKILLHUB_INSTALL_DOWNLOAD_BUDGET_MS } from './hostIpcEntries/skillhub.js';

/** Who may call an entry. Only the profile bearer (`local-api:*`) is admitted on the generic route. */
export type HostIpcAudience = 'local';

/**
 * Side-effect class of a registered entry:
 * - `read`: idempotent read; the proxy may retry once after a lost connection if
 *   the same account and contract are confirmed.
 * - `write`: state-mutating operation; checked against profile writability on
 *   the Host and never automatically replayed by the proxy.
 */
export type HostIpcAccess = 'read' | 'write';

/**
 * Execution context passed to every Host IPC handler as its second argument.
 * Derived from authenticated server state, never from the request body.
 */
export interface HostIpcHandlerContext {
  readonly caller: HostIpcAudience;
  readonly callerDocument?: string;
  readonly nativeHostInstance?: string;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
  /** Prepares a synchronous check to run immediately before writing the reply. */
  readonly checkBeforeReply?: (prepare: () => Promise<() => void>) => void;
}

/**
 * Sender admission the desktop proxy applies before forwarding. It names the
 * check the embedded handler uses, or a stricter one where the embedded handler
 * has none, so client mode is never looser.
 */
export type HostIpcSenderKind = 'trusted-app-renderer' | 'trusted-main-shell-renderer';

export type HostIpcSchema = (
  | {
    readonly type: 'string'; readonly nonBlank?: boolean; readonly maxLength?: number;
    /** Closed set of values, e.g. a TypeScript string union. */
    readonly enum?: readonly string[];
  }
  | { readonly type: 'number'; readonly integer?: boolean }
  | { readonly type: 'boolean'; readonly literal?: boolean }
  | { readonly type: 'void' }
  /** Open JSON: upstream responses, Skill frontmatter, nested scheduler config and snapshots. */
  | { readonly type: 'json' }
  | {
    readonly type: 'array';
    readonly items: HostIpcSchema;
    readonly maxItems?: number;
    /**
     * Validate only this many leading items (0 = the handler filters the whole list itself).
     * A bounded list handler that keeps the first N entries must not reject a report because of
     * an entry it would drop; the desktop handler applies the same rule.
     */
    readonly checkedItems?: number;
  }
  | { readonly type: 'object'; readonly properties: Readonly<Record<string, HostIpcSchema>> }
  | {
    /** Plain object with user-data keys; validation reports keyless `${at}[*]` so keys are never logged. */
    readonly type: 'record';
    readonly values: HostIpcSchema;
    readonly maxEntries?: number;
    readonly maxKeyLength?: number;
  }
  | {
    /** Union of allowed schemas; succeeds when any variant matches. */
    readonly type: 'oneOf';
    readonly variants: readonly HostIpcSchema[];
  }

) & {
  /** Object property or trailing positional param: may be absent (JSON drops `undefined`; proxy trims trailing `undefined`). */
  readonly optional?: boolean;
  /**
   * Opt-in for patch inputs whose explicit own undefined means "clear this
   * field": the desktop proxy encodes those keys as null so JSON does not drop
   * them. Create inputs and unrelated channels keep their own semantics.
   */
  readonly encodeUndefinedAsNull?: true;
  /** When true, `null` is accepted in addition to the declared type. */
  readonly nullable?: boolean;
};

export interface HostIpcEntry {
  readonly channel: string;
  /** Bump when the meaning changes without a shape change. */
  readonly contractVersion: number;
  readonly audience: readonly HostIpcAudience[];
  readonly access: HostIpcAccess;
  /** Desktop Electron transport shape; defaults to `'invoke'` (`ipcMain.handle`). `'event'` registers a one-way `ipcMain.on` proxy. */
  readonly ipcKind?: 'invoke' | 'event';
  /** On a write channel, only these first-argument actions are safe to read or replay. */
  readonly readActions?: readonly string[];
  readonly sender: HostIpcSenderKind;
  /** Positional renderer arguments, checked on the Host before the handler runs. */
  readonly params: readonly HostIpcSchema[];
  /** Exact result shape; behaviour tests check real handler output against it. */
  readonly result: HostIpcSchema;
  /**
   * Proxy timeout. Embedded IPC has none, so the default is generous; a channel
   * whose handler keeps working after it accepts the request declares a longer,
   * finite bound here.
   */
  readonly timeoutMs?: number;
  /**
   * The handler starts work before it answers (run-now waits for the run). A
   * missing reply after sending then means the work may have started, so the
   * proxy answers RESULT_UNKNOWN instead of a transport failure.
   */
  readonly awaitsAcceptedWork?: true;
}

export const HOST_IPC_PROTOCOL = 1;
export const HOST_IPC_PATH_PREFIX = '/api/ipc/';
export const HOST_IPC_MANIFEST_PATH = '/control/ipc-manifest';
export const HOST_IPC_CALLER_DOCUMENT_HEADER = 'x-cindy-ipc-document';
export const HOST_INSTANCE_HEADER = 'x-cindy-host-instance';
export const HOST_IPC_CONTRACT_HEADER = 'x-cindy-ipc-contract';
export const HOST_IPC_DEFAULT_TIMEOUT_MS = 30_000;
export const HOST_IPC_MANIFEST_TIMEOUT_MS = 5_000;

/** Route rejections. Business errors from a handler keep their IPC error code. */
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

/** One file per family in `hostIpcEntries/`; keys sorted (registry test). */
export { MAKER_SCHEDULE_PATCH_CLEAR_KEYS } from './hostIpcEntries/makerSchedule.js';

export const HOST_IPC_FAMILIES: Readonly<Record<string, readonly HostIpcEntry[]>> = {
  'bot-directory': BOT_DIRECTORY_IPC,
  'bot-im-settings': BOT_IM_SETTINGS_IPC,
  'bot-profiles': BOT_PROFILES_IPC,
  'builtin-api-key': BUILTIN_API_KEY_IPC,
  'cindy-media': CINDY_MEDIA_IPC,
  'cloud-computer': CLOUD_COMPUTER_IPC,
  'database-size-warning': DATABASE_SIZE_WARNING_IPC,
  'ghosts': GHOSTS_IPC,
  'git-github': GIT_GITHUB_IPC,
  'git-worktree': GIT_WORKTREE_IPC,
  'im-bindings': IM_BINDINGS_IPC,
  'maker-agent-binaries': MAKER_AGENT_BINARIES_IPC,
  'maker-agent-resource-settings': MAKER_AGENT_RESOURCE_SETTINGS_IPC,
  'maker-auxiliary-models': MAKER_AUXILIARY_MODELS_IPC,
  'maker-binary-version': MAKER_BINARY_VERSION_IPC,
  'maker-bot-group-outbox': MAKER_BOT_GROUP_OUTBOX_IPC,
  'maker-browser': MAKER_BROWSER_IPC,
  'maker-compaction': MAKER_COMPACTION_IPC,
  'maker-context-window': MAKER_CONTEXT_WINDOW_IPC,
  'maker-core-settings': MAKER_CORE_SETTINGS_IPC,
  'maker-goal': MAKER_GOAL_IPC,
  'maker-mcp': MAKER_MCP_IPC,
  'maker-memory': MAKER_MEMORY_IPC,
  'maker-memory-settings': MAKER_MEMORY_SETTINGS_IPC,
  'maker-model-favorites': MAKER_MODEL_FAVORITES_IPC,
  'maker-model-settings': MAKER_MODEL_SETTINGS_IPC,
  'maker-pi-packages': MAKER_PI_PACKAGES_IPC,
  'maker-plugins': MAKER_PLUGINS_IPC,
  'maker-provider-auth': MAKER_PROVIDER_AUTH_IPC,
  'maker-runtime-routes': MAKER_RUNTIME_ROUTES_IPC,
  'maker-schedule': MAKER_SCHEDULE_IPC,
  'maker-session-background-activity': MAKER_SESSION_BACKGROUND_ACTIVITY_IPC,
  'maker-session-background-tasks': MAKER_SESSION_BACKGROUND_TASKS_IPC,
  'maker-side-chat': MAKER_SIDE_CHAT_IPC,
  'maker-subscription-accounts': MAKER_SUBSCRIPTION_ACCOUNTS_IPC,
  'maker-subscription-pool': MAKER_SUBSCRIPTION_POOL_IPC,
  'maker-task-projections': MAKER_TASK_PROJECTIONS_IPC,
  'maker-usage': MAKER_USAGE_IPC,
  'owner-location-reads': OWNER_LOCATION_READS_IPC,
  'plugin-author': PLUGIN_AUTHOR_IPC,
  'plugin-market': PLUGIN_MARKET_IPC,
  'provider-catalog': PROVIDER_CATALOG_IPC,
  'provider-custom': PROVIDER_CUSTOM_IPC,
  'remote-ssh': REMOTE_SSH_IPC,
  skillhub: SKILLHUB_IPC,
};

const byChannel = (a: HostIpcEntry, b: HostIpcEntry) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0);

/** Every registered entry, sorted by channel (the manifest order). */
export const HOST_IPC_ENTRIES: readonly HostIpcEntry[] = Object.values(HOST_IPC_FAMILIES).flat().sort(byChannel);

export function findHostIpcEntry(channel: string, entries = HOST_IPC_ENTRIES): HostIpcEntry | undefined {
  return entries.find((entry) => entry.channel === channel);
}

export function hostIpcPath(channel: string): string {
  return `${HOST_IPC_PATH_PREFIX}${encodeURIComponent(channel)}`;
}

/** Stable JSON: object keys sorted, so property order never changes a fingerprint. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** FNV-1a 64: a compatibility check between cooperating builds, not a security boundary. */
function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const bytes = new TextEncoder().encode(text);
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Contract fingerprint: channel, semantic version, parameter and result shape.
 * Audience, sender and timeout are local policy and stay out of it.
 */
export function hostIpcFingerprint(entry: HostIpcEntry): string {
  return fnv1a64(canonical({
    channel: entry.channel,
    contractVersion: entry.contractVersion,
    params: entry.params,
    result: entry.result,
  }));
}

export function hostIpcAccessForArgs(entry: HostIpcEntry, args: readonly unknown[]): HostIpcAccess {
  if (entry.access === 'write' && entry.readActions?.length) {
    const action = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
      ? (args[0] as { action?: unknown }).action : undefined;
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

/**
 * Null when `value` matches `schema`; otherwise where and why it does not. The
 * position names object keys but never values; the Host logs it as is, so a
 * schema with user data as object keys needs a keyless position first.
 */

export function checkHostIpcValue(schema: HostIpcSchema, value: unknown, at = 'value'): string | null {
  return checkValue(schema, value, at, true);
}

/**
 * `nameUnknownKeys` is off for caller input: an unexpected key there is caller
 * data (it may be an address or a name), so the reply names only its parent.
 * Results come from Host code, where naming the key is what makes a mismatch
 * diagnosable.
 */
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

/** Positional arguments: required prefix plus any optional trailing parameters, each matching its schema. */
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

/** Native-only push counterparts of the synchronous Ghost mirrors. */
const HOST_GHOST_MIRROR_PUSH = new Set([
  'ghosts:recommendations-changed', 'ghosts:recent-usage-changed',
  'ghosts:unread-snapshot', 'ghosts:badge',
  'ghosts:workdir-prefs-changed', 'ghosts:errand-prefs-changed',
]);

export function isHostGhostMirrorPush(channel: unknown): boolean {
  return typeof channel === 'string' && HOST_GHOST_MIRROR_PUSH.has(channel);
}

/** 事件流受众/代次：只把推送发给仍与当前活动 owner 代次一致的客户端。 */
export function matchesHostIpcOwnerStamp(stamp: unknown, active: HostIpcOwnerStamp): boolean {
  return isHostIpcOwnerStamp(stamp) && stamp.dataOwnerId === active.dataOwnerId
    && stamp.ownerGeneration === active.ownerGeneration;
}
