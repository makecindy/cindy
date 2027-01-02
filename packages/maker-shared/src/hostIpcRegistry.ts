import * as domains from './hostIpcDomains/index.js';
import { createHostIpcDocumentPolicy, type HostIpcDocumentScope } from './hostIpcDocumentPolicy.js';

export { BOT_RESOURCES_IPC } from './hostIpcEntries/botResources.js';
export { isCompanionCloudChannel, isCompanionCloudReadChannel } from './hostIpcEntries/companionCloud.js';
export { DEVICE_LINK_CONNECTION_ISSUE_CHANNEL, DEVICE_LINK_GET_STATE_CHANNEL, DEVICE_LINK_LIST_DEVICES_CHANNEL, DEVICE_LINK_READS_IPC, DEVICE_LINK_STATUS_CHANGED_CHANNEL } from './hostIpcEntries/deviceLinkReads.js';
export { DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL, DEVICE_LINK_SETTINGS_OBSERVATION_IPC } from './hostIpcEntries/deviceLinkSettingsObservation.js';
export { LIVE_SCREEN_REPLY_IPC, VIEWER_RELAY_IPC } from './hostIpcEntries/liveScreen.js';
export { MAKER_SCHEDULE_PATCH_CLEAR_KEYS } from './hostIpcEntries/makerSchedule.js';
export { ORCA_PEER_BOARD_CHANGED } from './hostIpcEntries/orcaPeerCollab.js';
export { ORCA_SAVED_TEAMS_CHANGED } from './hostIpcEntries/orcaSavedTeams.js';
export { isOwnerLocationChooser, OWNER_LOCATION_CHOOSERS } from './hostIpcEntries/ownerLocationResets.js';
export { PROFILE_UPDATE_CHANNEL, PROFILE_AVATAR_MAX_BYTES, PROFILE_UPDATE_BODY_LIMIT } from './hostIpcEntries/profile.js';
export { PROVIDER_GROUP_HOST_COMMAND, PROVIDER_GROUP_HOST_READ_ACTIONS, PROVIDER_GROUP_IPC } from './hostIpcEntries/providerGroup.js';
export { REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL, REMOTE_DESKTOP_SERVICE_IPC } from './hostIpcEntries/remoteDesktopService.js';
export { SETUP_HOST_EXECUTION_CHANNEL, SETUP_HOST_EXECUTION_IPC } from './hostIpcEntries/setupHostExecution.js';
export { HOST_SKILLHUB_INSTALL_DOWNLOAD_BUDGET_MS } from './hostIpcEntries/skillhub.js';
export { CAPTURE_TRAFFIC_WINDOW_ROLES, captureTrafficOpenSigningMessage, captureTrafficRetireSigningMessage, isCaptureChannelAllowedForRole, isCaptureTrafficChannel, isCaptureTrafficWindowRole, validateCaptureTrafficStreams, type CaptureTrafficStreamSpec, type CaptureTrafficTransport, type CaptureTrafficWindowRole } from './hostIpcEntries/wave4DeviceTraffic.js';
export { WALLPAPER_IMAGE_MAX_BYTES, WALLPAPER_VIDEO_MAX_BYTES, WALLPAPER_IMPORT_BODY_LIMIT, WALLPAPER_UPLOAD_CHANNELS } from './hostIpcEntries/wave4Media.js';
export {
  createHostIpcDocumentPolicy, LEGACY_DOCUMENT_CONNECTION_CHANNELS, LEGACY_DOCUMENT_LIFETIME_CHANNELS,
  type HostIpcDocumentPolicy, type HostIpcDocumentScope,
} from './hostIpcDocumentPolicy.js';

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
  readonly readWhenAbsent?: 'action' | 'readIds';
  readonly readWhenNotTrue?: 'fetch';
  readonly sender: HostIpcSenderKind;
  readonly nativeOnly?: true;
  readonly params: readonly HostIpcSchema[];
  readonly result: HostIpcSchema;
  readonly timeoutMs?: number;
  readonly awaitsAcceptedWork?: true | 'write';
  readonly documentScope?: HostIpcDocumentScope;
  readonly documentScopeWhen?: (args: readonly unknown[]) => boolean;
}

export const HOST_IPC_PROTOCOL = 1;

export const HOST_STARTUP_RESUME_CAPABILITY = 'startup-resume-v1';
export const HOST_GUEST_ADOPTION_CAPABILITY = 'guest-adoption-v1';
export const HOST_IPC_PATH_PREFIX = '/api/ipc/';
export const HOST_IPC_MANIFEST_PATH = '/control/ipc-manifest';
export const HOST_IPC_CALLER_DOCUMENT_HEADER = 'x-cindy-ipc-document';
export const HOST_GIT_WATCH_STREAM_HEADER = 'x-cindy-host-git-watch-stream';
export const HOST_WINDOW_KEY_HEADER = 'x-cindy-window-key';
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

type FamilyRegistry = Readonly<Record<string, readonly HostIpcEntry[]>>;
const familyDomains: readonly FamilyRegistry[] = Object.values(domains);
export const HOST_IPC_FAMILIES: FamilyRegistry = Object.fromEntries(
  familyDomains.flatMap(domain => Object.entries(domain)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
);

const byChannel = (a: HostIpcEntry, b: HostIpcEntry) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0);

export const HOST_IPC_ENTRIES: readonly HostIpcEntry[] = Object.values(HOST_IPC_FAMILIES).flat().sort(byChannel);

export const HOST_IPC_DOCUMENT_POLICY = createHostIpcDocumentPolicy(HOST_IPC_ENTRIES);

export function isSavedSettingsRead(channel: string): boolean {
  return HOST_IPC_FAMILIES['saved-settings'].some(entry => entry.channel === channel);
}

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

function scheduleBaseSchema(schema: HostIpcSchema): HostIpcSchema {
  if (schema.type === 'array') return { ...schema, items: scheduleBaseSchema(schema.items) };
  if (schema.type !== 'object') return schema;
  const { lifecycle, residentConfig, ...properties } = schema.properties;
  if (lifecycle && canonical(lifecycle) !== canonical({ type: 'string', enum: ['oneshot', 'resident'], optional: true })) return schema;
  if (residentConfig && ![
    canonical({ type: 'json', optional: true, nullable: true }),
    canonical({ type: 'json', optional: true, nullable: true, encodeUndefinedAsNull: true }),
  ].includes(canonical(residentConfig))) return schema;
  return { ...schema, properties };
}

const SCHEDULE_LIFECYCLE_EXTENSION_CHANNELS = new Set([
  'maker:schedule:create', 'maker:schedule:create-from-template', 'maker:schedule:create:v2',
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
    params: scheduleExtension ? entry.params.map(scheduleBaseSchema) : entry.params,
    result: scheduleExtension ? scheduleBaseSchema(entry.result) : entry.result,
  }));
}

export function hostIpcAccessForArgs(entry: HostIpcEntry, args: readonly unknown[]): HostIpcAccess {
  if (entry.access === 'write' && entry.readWhenFalseAt !== undefined && args[entry.readWhenFalseAt] === false) return 'read';
  if (entry.access === 'write' && entry.readWhenAbsent !== undefined) {
    const record = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
      ? args[0] as Record<string, unknown> : undefined;
    if (record && record[entry.readWhenAbsent] === undefined) return 'read';
  }
  if (entry.access === 'write' && entry.readWhenNotTrue !== undefined) {
    const record = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
      ? args[0] as Record<string, unknown> : undefined;
    if (record && record[entry.readWhenNotTrue] !== true) return 'read';
  }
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
