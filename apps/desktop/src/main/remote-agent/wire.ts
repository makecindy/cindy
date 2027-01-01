import { createHash } from 'node:crypto';
import {
  ASYNC_QUESTION_ANSWER,
  LOCAL_AGENT_CLIENT,
  isolatedBotProfile,
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  INHERITED_CAPABILITY_SELECTION,
  MAIN_OWNED_SEND_CONTEXT,
  type ModelCompactionPolicy,
  type SendOptions,
  type StartSessionOptions,
  type TurnPermissionOrigin,
  type TurnPermissionPolicy,
  type UserContentBlock,
  type UserMessage,
} from '@cindy/maker-core';
import {
  projectAutoReviewUserReferences,
  type AutoReviewUserIntent,
} from '@cindy/maker-shared/auto-review-intent';
import type { ExecutionActor, ExecutionActorKind } from '@cindy/maker-shared/execution-policy';
import { REMOTE_AGENT_PLUGIN_ENGINE_KIND, REMOTE_AGENT_RELAY_KEY_PATTERN, type RemoteAgentEngineKind, type RemoteAgentKind } from '@cindy/device-link';

import {
  channelForceConfirmMutatingToolCall,
  channelForceConfirmToolCall,
  channelGuestForceConfirmMutatingToolCall,
  channelGuestForceConfirmToolCall,
  sharedTaskGuestForceConfirmToolCall,
} from '../im/shared/channelToolPolicy';
import { sanitizeModelGroupReservePercent } from '../../shared/modelGroups.js';
import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget';

export const REMOTE_AGENT_INLINE_PAYLOAD_BYTES = 64 * 1024;
export const REMOTE_AGENT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_PROJECT_FILES = 512;
export const REMOTE_AGENT_MAX_PERSONAL_FILES = MAX_PROJECT_FILES;
const MAX_TEXT = 512 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optString(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown, maxItems = 256): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 4096);
  return items.length === value.length ? items : undefined;
}

function jsonSafe(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

function prune<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

export interface RemoteAgentWireWorkspace {
  projectContext?: string;
  piReadRanges?: true;
  workingDir: string;
  extraDirs: string[];
  writableDirs: string[];
  platform: NodeJS.Platform;
  shell: string;
  osVersion?: string;
  homeDir?: string;
  homeDirRealPath?: string;
  isGitRepo: boolean;
}

export interface RemoteAgentWireFile {
  path: string;
  data: string;
}

export interface RemoteAgentWireStartOptions {
  acpSkillsAllowed?: true;
  localApplication?: { mcpName: string; hostToolsOnly: boolean; storageKey: string };
  model: string;
  providerId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  thinkingEnabled?: boolean;
  userPrompt?: string;
  botProfilePrompt?: string;
  botProfileContextPrompt?: string;
  botUserProfilePrompt?: string;
  makerMemoryEnabled?: boolean;
  makerMemorySwitchOwned?: boolean;
  makerMemoryScopeKey?: string;
  makerMemoryIndexSnapshot?: string;
  makerMemoryProjectDir?: string;
  ghostRosterSnapshot?: string;
  permissionMode?: string;
  planMode?: boolean;
  displayReasoning?: string;
  resumeSessionId?: string;
  requireNativeResume?: true;
  codexHistoryHasProductPrompt?: boolean;
  vendorOptions?: Record<string, unknown>;
  invalidResumeCallback?: boolean;
  contextWindowBudget?: number;
  compactionPolicy?: ModelCompactionPolicy;
  subscriptionReservePercent?: number;
}

export interface RemoteAgentWireAncestorFile {
  up: number;
  name: string;
  data: string;
}

export interface RemoteAgentWireAncestorMarkers {
  names: string[];
  levels: Array<{ up: number; present: string[] }>;
}

export interface RemoteAgentWireImportFile {
  base: 'workspace' | 'session';
  path: string;
  data: string;
}

export type RemoteAgentWirePersonalFileEntry =
  | { kind: 'inline'; index: number }
  | { kind: 'ref'; path: string; sha256: string; bytes: number };

export interface RemoteAgentWirePersonalFileCache {
  version: 1;
  bucketId?: string;
  files?: RemoteAgentWirePersonalFileEntry[];
  managedFiles?: RemoteAgentWirePersonalFileEntry[];
}

export interface RemoteAgentPersonalFileCacheReceipt {
  version: 1;
  bucketId?: string;
  evictionSeq: number;
  complete: boolean;
}

export interface RemoteAgentWireCachedBundle {
  key: string;
  digest: string;
}

export interface RemoteAgentWirePersonal {
  memory?: string;
  files: RemoteAgentWireFile[];
  cachedBundles?: RemoteAgentWireCachedBundle[];
  permissions?: { allow?: string[]; deny?: string[]; ask?: string[] };
  instructions?: string;
  managedSkills?: RemoteAgentWireManagedSkill[];
  managedFiles?: RemoteAgentWireFile[];
  fileCache?: RemoteAgentWirePersonalFileCache;
}

export interface RemoteAgentWireManagedSkill {
  command: string;
  dir: string;
  digest?: string;
  reuse?: true;
}

export const MAX_MANAGED_SKILL_FILES = 2048;
export const REMOTE_AGENT_SYNC_FILE_BYTES = 512 * 1024;
export const REMOTE_AGENT_SYNC_TOTAL_BYTES = 4 * 1024 * 1024;
export const MAX_MANAGED_SKILL_BYTES = 16 * 1024 * 1024;
export const MAX_MANAGED_SKILLS = 512;
export const MAX_PERSONAL_CACHE_BUNDLES = 256;

const MANAGED_SKILL_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function parseManagedSkillCommand(command: string): { plugin: string; skill: string } | null {
  const [plugin, skill, extra] = command.split(':');
  return extra === undefined && plugin && skill && MANAGED_SKILL_PART.test(plugin) && MANAGED_SKILL_PART.test(skill)
    ? { plugin, skill }
    : null;
}

export function managedSkillDir(kind: RemoteAgentKind, command: string, forceHash = false): string | null {
  const parts = parseManagedSkillCommand(command);
  if (!parts) return null;
  const ambiguous = forceHash || parts.plugin.includes('-') || parts.skill.includes('-');
  const name = ambiguous
    ? `${parts.plugin}-${parts.skill}-${createHash('sha256').update(command).digest('hex').slice(0, 8)}`
    : `${parts.plugin}-${parts.skill}`;
  return `${kind === 'claude-code' ? '.claude/skills' : '.agents/skills'}/${name}`;
}

export function managedSkillPluginLayout(command: string): { root: string; dir: string } | null {
  const parts = parseManagedSkillCommand(command);
  if (!parts) return null;
  const root = `.cindy/managed-skills/${parts.plugin}`;
  return { root, dir: `${root}/skills/${parts.skill}` };
}

export function assertRemoteRuntimeSelectionReceipt(value: unknown, expected: {
  deviceId?: string; providerId?: string | null; requestedModel: string; wireModelId?: string;
  effort: unknown; fastMode: unknown;
}, actualModel?: string): void {
  if (!value || typeof value !== 'object' || !expected.deviceId || !expected.providerId ||
      !('deviceId' in value) || value.deviceId !== expected.deviceId ||
      !('providerId' in value) || value.providerId !== expected.providerId ||
      !('requestedModel' in value) || value.requestedModel !== expected.requestedModel ||
      !('model' in value) || typeof value.model !== 'string' || !value.model ||
      (value.model !== expected.requestedModel && value.model !== expected.wireModelId) ||
      (actualModel !== undefined && actualModel !== value.model) ||
      !('effort' in value) || value.effort !== expected.effort ||
      !('fastMode' in value) || value.fastMode !== expected.fastMode) {
    throw new Error('[REMOTE_AGENT_RUNTIME_UNCONFIRMED] The execution computer did not confirm the selected runtime settings.');
  }
}

export interface RemoteAgentOpenPayload {
  requireRuntimeSelection?: true;
  acceptsImageDeliveryReceipts?: boolean;
  acceptsNativeHistoryBackup?: boolean;
  acceptsAttachmentPreservation?: boolean;
  imageDeliveryEpoch?: number;
  sessionId: string;
  virtualWorkspace?: boolean;
  acceptsWorkspaceNames?: boolean;
  groupAssigned?: boolean;
  relay?: string;
  relayModelAccess?: boolean;
  reshareKey?: string;
  acceptsGroupSwitch?: boolean;
  groupSwitchToken?: string;
  requireGroupSwitchToken?: true;
  acceptsCacheMiss?: true;
  options: RemoteAgentWireStartOptions;
  workspace: RemoteAgentWireWorkspace;
  projectFiles: RemoteAgentWireFile[];
  ancestorFiles: RemoteAgentWireAncestorFile[];
  ancestorMarkers?: RemoteAgentWireAncestorMarkers;
  importFiles?: RemoteAgentWireImportFile[];
  personal: RemoteAgentWirePersonal;
  mcpServers: string[];
}

export const ANCESTOR_INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md'] as const;
export const MAX_ANCESTOR_LEVELS = 24;
export const ANCESTOR_MARKER_NAMES = [
  '.git', '.agents', '.codex', '.codex-plugin', '.claude-plugin', '.cursor-plugin', 'AGENTS.md', 'AGENTS.override.md',
] as const;
const MAX_ANCESTOR_MARKER_NAMES = 32;
export const PROJECT_INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md'] as const;
export const PROJECT_SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'] as const;
export const PROJECT_INSTRUCTION_DIRECTORIES = [
  '.claude/skills',
  '.claude/agents',
  '.claude/commands',
  '.claude/rules',
  '.agents/skills',
  '.codex/skills',
  '.pi/skills',
  '.pi/prompts',
] as const;
export const PERSONAL_PREFIXES = ['.claude/skills/', '.claude/agents/', '.claude/commands/', '.claude/rules/', '.agents/skills/', '.codex/skills/'] as const;

export function isPersonalBundleKey(key: string): boolean {
  if (!isSafeProjectFilePath(key) || !PERSONAL_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
  return key.split('/').length === 3;
}

const START_STRING_FIELDS = [
  'effort', 'userPrompt', 'botProfilePrompt', 'botProfileContextPrompt', 'botUserProfilePrompt',
  'makerMemoryScopeKey', 'makerMemoryIndexSnapshot', 'makerMemoryProjectDir', 'ghostRosterSnapshot', 'permissionMode', 'displayReasoning',
  'resumeSessionId',
] as const;
const START_BOOL_FIELDS = [
  'fastMode', 'thinkingEnabled', 'makerMemoryEnabled', 'makerMemorySwitchOwned', 'planMode', 'codexHistoryHasProductPrompt',
] as const;

const VENDOR_OPTION_KEYS = new Set(['source', 'resumeSessionAt', 'forkSession']);

export function encodeStartOptions(opts: StartSessionOptions, kind?: RemoteAgentEngineKind): RemoteAgentWireStartOptions {
  const record = opts as unknown as Record<string, unknown>;
  const wire: RemoteAgentWireStartOptions = { model: opts.model };
  if (kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND && !isolatedBotProfile(opts.botRuntimeProfile) && !opts.reviewMode && !opts[LOCAL_AGENT_CLIENT]) {
    wire.acpSkillsAllowed = true;
  }
  const client = opts[LOCAL_AGENT_CLIENT];
  if (client) wire.localApplication = {
    mcpName: client.mcpName ?? 'client', hostToolsOnly: client.hostToolsOnly,
    storageKey: createHash('sha256').update(client.storageDirectory ?? opts.sessionId!).digest('hex'),
  };
  if (opts.providerId !== undefined) wire.providerId = opts.providerId;
  for (const key of START_STRING_FIELDS) {
    const value = record[key];
    if (typeof value === 'string') (wire as unknown as Record<string, unknown>)[key] = value;
  }
  for (const key of START_BOOL_FIELDS) {
    const value = record[key];
    if (typeof value === 'boolean') (wire as unknown as Record<string, unknown>)[key] = value;
  }
  if (kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND && opts.fastMode === 'ultrafast') wire.fastMode = 'ultrafast';
  if (opts.vendorOptions) {
    const vendor: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(opts.vendorOptions)) {
      if (VENDOR_OPTION_KEYS.has(key) && typeof value !== 'function') vendor[key] = jsonSafe(value);
    }
    if (Object.keys(vendor).length) wire.vendorOptions = vendor;
  }
  if (wire.resumeSessionId && kind !== REMOTE_AGENT_PLUGIN_ENGINE_KIND && opts.vendorOptions?._cindyRequireNativeResume === true) {
    wire.requireNativeResume = true;
  }
  if (opts.onInvalidResumeSession) wire.invalidResumeCallback = true;
  const reservePercent = sanitizeModelGroupReservePercent(opts.subscriptionReservePercent);
  if (reservePercent !== undefined) wire.subscriptionReservePercent = reservePercent;
  const contextWindowBudget = normalizeContextWindowBudget(opts.contextWindowBudget);
  if (contextWindowBudget !== null) wire.contextWindowBudget = contextWindowBudget;
  const compactionPolicy = normalizeWireCompactionPolicy(opts.compactionPolicy);
  if (compactionPolicy !== undefined) wire.compactionPolicy = compactionPolicy;
  return wire;
}

export function normalizeWireCompactionPolicy(value: unknown): ModelCompactionPolicy | undefined {
  if (!isRecord(value)) return undefined;
  if (value.mode === 'native') return { mode: 'native' };
  if (
    value.mode === 'pct'
    && typeof value.pct === 'number'
    && Number.isInteger(value.pct)
    && value.pct >= 50
    && value.pct <= 95
  ) {
    return { mode: 'pct', pct: value.pct };
  }
  return undefined;
}

export function decodeStartOptions(value: unknown): RemoteAgentWireStartOptions {
  if (!isRecord(value) || typeof value.model !== 'string' || !value.model || value.model.length > 512) {
    throw new Error('REMOTE_AGENT_INVALID');
  }
  const wire: RemoteAgentWireStartOptions = { model: value.model };
  if (value.acpSkillsAllowed === true) wire.acpSkillsAllowed = true;
  if (value.localApplication !== undefined) {
    const client = value.localApplication;
    if (!isRecord(client) || typeof client.mcpName !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(client.mcpName)
      || client.mcpName === 'cindy_exec' || typeof client.hostToolsOnly !== 'boolean'
      || typeof client.storageKey !== 'string' || !/^[a-f0-9]{64}$/.test(client.storageKey)) throw new Error('REMOTE_AGENT_INVALID');
    wire.localApplication = { mcpName: client.mcpName, hostToolsOnly: client.hostToolsOnly, storageKey: client.storageKey };
  }
  if (value.providerId === null || typeof value.providerId === 'string') wire.providerId = value.providerId as string | null;
  for (const key of START_STRING_FIELDS) {
    const item = optString(value[key]);
    if (item !== undefined) (wire as unknown as Record<string, unknown>)[key] = item;
  }
  for (const key of START_BOOL_FIELDS) {
    const item = optBool(value[key]);
    if (item !== undefined) (wire as unknown as Record<string, unknown>)[key] = item;
  }
  if (value.fastMode === 'ultrafast') wire.fastMode = 'ultrafast';
  if (isRecord(value.vendorOptions)) {
    const vendor: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value.vendorOptions)) {
      if (VENDOR_OPTION_KEYS.has(key)) vendor[key] = item;
    }
    if (Object.keys(vendor).length) wire.vendorOptions = vendor;
  }
  if (wire.resumeSessionId && value.requireNativeResume === true) wire.requireNativeResume = true;
  if (value.invalidResumeCallback === true) wire.invalidResumeCallback = true;
  const reservePercent = sanitizeModelGroupReservePercent(value.subscriptionReservePercent);
  if (reservePercent !== undefined) wire.subscriptionReservePercent = reservePercent;
  const contextWindowBudget = normalizeContextWindowBudget(value.contextWindowBudget);
  if (contextWindowBudget !== null) wire.contextWindowBudget = contextWindowBudget;
  const compactionPolicy = normalizeWireCompactionPolicy(value.compactionPolicy);
  if (compactionPolicy !== undefined) wire.compactionPolicy = compactionPolicy;
  return wire;
}

const PLATFORMS = new Set(['aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd']);

function decodeWorkspace(value: unknown): RemoteAgentWireWorkspace {
  if (!isRecord(value)) throw new Error('REMOTE_AGENT_INVALID');
  const workingDir = optString(value.workingDir, 4096);
  const platform = optString(value.platform, 32);
  if (!workingDir || !platform || !PLATFORMS.has(platform)) throw new Error('REMOTE_AGENT_INVALID');
  return {
    workingDir,
    extraDirs: stringArray(value.extraDirs) ?? [],
    writableDirs: stringArray(value.writableDirs) ?? [],
    platform: platform as NodeJS.Platform,
    shell: optString(value.shell, 256) ?? 'bash',
    ...(optString(value.osVersion, 256) ? { osVersion: optString(value.osVersion, 256) } : {}),
    ...(optString(value.homeDir, 4096) ? { homeDir: optString(value.homeDir, 4096) } : {}),
    ...(optString(value.homeDirRealPath, 4096) ? { homeDirRealPath: optString(value.homeDirRealPath, 4096) } : {}),
    ...(value.piReadRanges === true ? { piReadRanges: true as const } : {}),
    ...(optString(value.projectContext, 256 * 1024) ? { projectContext: optString(value.projectContext, 256 * 1024) } : {}),
    isGitRepo: value.isGitRepo === true,
  };
}

export function isSafeProjectFilePath(relative: string): boolean {
  if (!relative || relative.length > 1024 || relative.includes('\0') || relative.includes('\\')) return false;
  if (relative.startsWith('/') || /^[A-Za-z]:/.test(relative)) return false;
  const parts = relative.split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..') && parts[0] !== '.git';
}

export function decodeOpenPayload(value: unknown): RemoteAgentOpenPayload {
  if (!isRecord(value)) throw new Error('REMOTE_AGENT_INVALID');
  const sessionId = optString(value.sessionId, 128);
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error('REMOTE_AGENT_INVALID');
  const files = Array.isArray(value.projectFiles) ? value.projectFiles : [];
  if (files.length > MAX_PROJECT_FILES) throw new Error('REMOTE_AGENT_INVALID');
  const projectFiles = files.flatMap((item): RemoteAgentWireFile[] => {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
    return isSafeProjectFilePath(item.path) ? [{ path: item.path, data: item.data }] : [];
  });
  const ancestors = Array.isArray(value.ancestorFiles) ? value.ancestorFiles : [];
  if (ancestors.length > MAX_ANCESTOR_LEVELS * ANCESTOR_INSTRUCTION_FILES.length) throw new Error('REMOTE_AGENT_INVALID');
  const ancestorFiles = ancestors.flatMap((item): RemoteAgentWireAncestorFile[] => {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.data !== 'string') return [];
    if (typeof item.up !== 'number' || !Number.isInteger(item.up) || item.up < 1 || item.up > MAX_ANCESTOR_LEVELS) return [];
    return (ANCESTOR_INSTRUCTION_FILES as readonly string[]).includes(item.name)
      ? [{ up: item.up, name: item.name, data: item.data }]
      : [];
  });
  return {
    sessionId,
    ...(value.requireRuntimeSelection === true ? { requireRuntimeSelection: true } : {}),
    ...(value.acceptsImageDeliveryReceipts === true ? { acceptsImageDeliveryReceipts: true } : {}),
    ...(value.acceptsNativeHistoryBackup === true ? { acceptsNativeHistoryBackup: true } : {}),
    ...(value.acceptsAttachmentPreservation === true ? { acceptsAttachmentPreservation: true } : {}),
    ...(typeof value.imageDeliveryEpoch === 'number' && Number.isSafeInteger(value.imageDeliveryEpoch) && value.imageDeliveryEpoch >= 0
      ? { imageDeliveryEpoch: value.imageDeliveryEpoch } : {}),
    ...(value.virtualWorkspace === true ? { virtualWorkspace: true } : {}),
    ...(value.acceptsWorkspaceNames === true ? { acceptsWorkspaceNames: true } : {}),
    ...(value.groupAssigned === true ? { groupAssigned: true } : {}),
    ...(typeof value.relay === 'string' && REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.relay) ? { relay: value.relay } : {}),
    ...(value.relayModelAccess === true ? { relayModelAccess: true } : {}),
    ...(typeof value.reshareKey === 'string' && REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.reshareKey)
      ? { reshareKey: value.reshareKey }
      : {}),
    ...(value.acceptsGroupSwitch === true ? { acceptsGroupSwitch: true } : {}),
    ...(typeof value.groupSwitchToken === 'string' && REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.groupSwitchToken)
      ? { groupSwitchToken: value.groupSwitchToken }
      : {}),
    ...(value.requireGroupSwitchToken === true ? { requireGroupSwitchToken: true as const } : {}),
    ...(value.acceptsCacheMiss === true ? { acceptsCacheMiss: true as const } : {}),
    options: decodeStartOptions(value.options),
    workspace: decodeWorkspace(value.workspace),
    projectFiles,
    ancestorFiles,
    ...decodeAncestorMarkers(value.ancestorMarkers),
    ...decodeImportFiles(value.importFiles),
    personal: decodePersonal(value.personal),
    mcpServers: (stringArray(value.mcpServers, 128) ?? []).filter((name) => /^[a-z0-9_-]{1,64}$/i.test(name)),
  };
}

export function isSafeImportPath(relative: string): boolean {
  if (!relative || relative.length > 1024 || relative.includes('\0') || relative.includes('\\')) return false;
  if (relative.startsWith('/') || /^[A-Za-z]:/.test(relative)) return false;
  return relative.split('/').every((part) => part !== '' && part !== '.');
}

function isMarkerName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && value !== '.' && value !== '..'
    && !/[\\/\0:]/.test(value);
}

function decodeAncestorMarkers(value: unknown): { ancestorMarkers?: RemoteAgentWireAncestorMarkers } {
  if (!isRecord(value) || !Array.isArray(value.names) || !Array.isArray(value.levels)) return {};
  if (value.names.length > MAX_ANCESTOR_MARKER_NAMES || value.levels.length > MAX_ANCESTOR_LEVELS) return {};
  if (!value.names.every(isMarkerName)) return {};
  const names = [...new Set(value.names)];
  const seen = new Set<number>();
  const levels: RemoteAgentWireAncestorMarkers['levels'] = [];
  for (const item of value.levels) {
    if (!isRecord(item) || !Array.isArray(item.present)) return {};
    const { up } = item;
    if (typeof up !== 'number' || !Number.isInteger(up) || up < 1 || up > MAX_ANCESTOR_LEVELS || seen.has(up)) return {};
    if (!item.present.every((name) => isMarkerName(name) && names.includes(name))) return {};
    seen.add(up);
    levels.push({ up, present: [...new Set(item.present as string[])] });
  }
  return names.length && levels.length ? { ancestorMarkers: { names, levels } } : {};
}

function decodeImportFiles(value: unknown): { importFiles?: RemoteAgentWireImportFile[] } {
  if (!Array.isArray(value)) return {};
  if (value.length > MAX_PROJECT_FILES) throw new Error('REMOTE_AGENT_INVALID');
  const importFiles = value.flatMap((item): RemoteAgentWireImportFile[] => {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
    if (item.base !== 'workspace' && item.base !== 'session') return [];
    return isSafeImportPath(item.path) ? [{ base: item.base, path: item.path, data: item.data }] : [];
  });
  return importFiles.length ? { importFiles } : {};
}

const CACHE_BUCKET_ID = /^[0-9a-f-]{36}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function parseOpenPersonalFileCacheReceipt(reply: unknown): RemoteAgentPersonalFileCacheReceipt | undefined {
  if (!isRecord(reply) || !isRecord(reply.personalFileCache)) return undefined;
  const raw = reply.personalFileCache;
  if (raw.version !== 1 || typeof raw.complete !== 'boolean') return undefined;
  if (!Number.isSafeInteger(raw.evictionSeq) || (raw.evictionSeq as number) < 0) return undefined;
  let bucketId: string | undefined;
  if (raw.bucketId !== undefined) {
    if (typeof raw.bucketId !== 'string' || !CACHE_BUCKET_ID.test(raw.bucketId)) return undefined;
    bucketId = raw.bucketId;
  }
  if (raw.complete && !bucketId) return undefined;
  return {
    version: 1,
    ...(bucketId ? { bucketId } : {}),
    evictionSeq: raw.evictionSeq as number,
    complete: raw.complete,
  };
}

function decodePersonalFileCacheManifest(
  rawManifest: unknown,
  rawInlineCount: number,
  inlineFiles: readonly RemoteAgentWireFile[],
  maxFiles: number,
  maxTotalBytes: number,
  bucketId: string | undefined,
  allowPath: (filePath: string) => boolean,
): RemoteAgentWirePersonalFileEntry[] {
  if (rawInlineCount !== inlineFiles.length) throw new Error('REMOTE_AGENT_INVALID');
  if (!Array.isArray(rawManifest) || rawManifest.length > maxFiles) throw new Error('REMOTE_AGENT_INVALID');
  const usedInline = new Set<number>();
  const seenPaths = new Set<string>();
  const manifest: RemoteAgentWirePersonalFileEntry[] = [];
  let totalBytes = 0;
  for (const item of rawManifest) {
    if (!isRecord(item) || typeof item.kind !== 'string') throw new Error('REMOTE_AGENT_INVALID');
    if (item.kind === 'inline') {
      if (
        typeof item.index !== 'number'
        || !Number.isSafeInteger(item.index)
        || item.index < 0
        || item.index >= inlineFiles.length
        || usedInline.has(item.index)
      ) {
        throw new Error('REMOTE_AGENT_INVALID');
      }
      const inlineFile = inlineFiles[item.index]!;
      if (seenPaths.has(inlineFile.path)) throw new Error('REMOTE_AGENT_INVALID');
      const rawBytes = Buffer.byteLength(inlineFile.data, 'base64');
      if (rawBytes > REMOTE_AGENT_SYNC_FILE_BYTES) throw new Error('REMOTE_AGENT_INVALID');
      usedInline.add(item.index);
      seenPaths.add(inlineFile.path);
      totalBytes += rawBytes;
      manifest.push({ kind: 'inline', index: item.index });
    } else if (item.kind === 'ref') {
      if (
        !bucketId
        || typeof item.path !== 'string'
        || !isSafeProjectFilePath(item.path)
        || !allowPath(item.path)
        || seenPaths.has(item.path)
        || typeof item.sha256 !== 'string'
        || !SHA256_HEX.test(item.sha256)
        || typeof item.bytes !== 'number'
        || !Number.isSafeInteger(item.bytes)
        || item.bytes < 0
        || item.bytes > REMOTE_AGENT_SYNC_FILE_BYTES
      ) {
        throw new Error('REMOTE_AGENT_INVALID');
      }
      seenPaths.add(item.path);
      totalBytes += item.bytes;
      manifest.push({ kind: 'ref', path: item.path, sha256: item.sha256, bytes: item.bytes });
    } else {
      throw new Error('REMOTE_AGENT_INVALID');
    }
    if (totalBytes > maxTotalBytes) throw new Error('REMOTE_AGENT_INVALID');
  }
  if (usedInline.size !== inlineFiles.length) throw new Error('REMOTE_AGENT_INVALID');
  return manifest;
}

function decodePersonal(value: unknown): RemoteAgentWirePersonal {
  if (!isRecord(value)) return { files: [] };
  const rawFiles = Array.isArray(value.files) ? value.files : [];
  if (rawFiles.length > MAX_PROJECT_FILES) throw new Error('REMOTE_AGENT_INVALID');
  const personal: RemoteAgentWirePersonal = {
    files: rawFiles.flatMap((item): RemoteAgentWireFile[] => {
      if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
      const filePath = item.path;
      return isSafeProjectFilePath(filePath) && PERSONAL_PREFIXES.some((prefix) => filePath.startsWith(prefix))
        ? [{ path: filePath, data: item.data }]
        : [];
    }),
  };
  if (Array.isArray(value.cachedBundles)) {
    if (value.cachedBundles.length > MAX_PERSONAL_CACHE_BUNDLES) throw new Error('REMOTE_AGENT_INVALID');
    const seenKeys = new Set<string>();
    const cachedBundles = value.cachedBundles.flatMap((item): RemoteAgentWireCachedBundle[] => {
      if (!isRecord(item) || typeof item.key !== 'string' || typeof item.digest !== 'string') return [];
      if (!isPersonalBundleKey(item.key) || !/^[0-9a-f]{64}$/.test(item.digest) || seenKeys.has(item.key)) return [];
      seenKeys.add(item.key);
      return [{ key: item.key, digest: item.digest }];
    });
    if (cachedBundles.length) personal.cachedBundles = cachedBundles;
  }
  const memory = optString(value.memory);
  if (memory) personal.memory = memory;
  const instructions = optString(value.instructions);
  if (instructions) personal.instructions = instructions;
  if (isRecord(value.permissions)) {
    const rules = (key: string) => (stringArray(value.permissions && (value.permissions as Record<string, unknown>)[key], 1024) ?? []).slice(0, 512);
    const permissions = { allow: rules('allow'), deny: rules('deny'), ask: rules('ask') };
    if (permissions.allow.length || permissions.deny.length || permissions.ask.length) personal.permissions = permissions;
  }
  let rawManagedFilesCount = 0;
  let managedDirs: string[] = [];
  if (Array.isArray(value.managedSkills)) {
    if (value.managedSkills.length > MAX_MANAGED_SKILLS) throw new Error('REMOTE_AGENT_INVALID');
    const seen = new Set<string>();
    personal.managedSkills = value.managedSkills.flatMap((item): RemoteAgentWireManagedSkill[] => {
      if (!isRecord(item) || typeof item.command !== 'string' || typeof item.dir !== 'string') return [];
      const parts = parseManagedSkillCommand(item.command);
      const valid = parts && isSafeProjectFilePath(item.dir) && item.dir.split('/').length === 3
        && (item.dir.startsWith('.claude/skills/') || item.dir.startsWith('.agents/skills/'));
      if (!valid || seen.has(item.command) || seen.has(item.dir)) return [];
      const digest = typeof item.digest === 'string' && SHA256_HEX.test(item.digest) ? item.digest : undefined;
      if (item.reuse === true && !digest) return [];
      seen.add(item.command).add(item.dir);
      return [{ command: item.command, dir: item.dir, ...(digest ? { digest } : {}), ...(item.reuse === true ? { reuse: true as const } : {}) }];
    });
    const managedFiles = Array.isArray(value.managedFiles) ? value.managedFiles : [];
    rawManagedFilesCount = managedFiles.length;
    if (managedFiles.length > MAX_MANAGED_SKILL_FILES) throw new Error('REMOTE_AGENT_INVALID');
    managedDirs = personal.managedSkills.filter((skill) => !skill.reuse).map((skill) => `${skill.dir}/`);
    const files = managedFiles.flatMap((item): RemoteAgentWireFile[] => {
      if (!isRecord(item) || typeof item.path !== 'string' || typeof item.data !== 'string') return [];
      const filePath = item.path;
      return isSafeProjectFilePath(filePath) && managedDirs.some((dir) => filePath.startsWith(dir)) ? [{ path: filePath, data: item.data }] : [];
    });
    if (files.length) personal.managedFiles = files;
  }
  if (value.fileCache !== undefined) {
    if (!isRecord(value.fileCache) || value.fileCache.version !== 1) throw new Error('REMOTE_AGENT_INVALID');
    let bucketId: string | undefined;
    if (value.fileCache.bucketId !== undefined) {
      if (typeof value.fileCache.bucketId !== 'string' || !CACHE_BUCKET_ID.test(value.fileCache.bucketId)) {
        throw new Error('REMOTE_AGENT_INVALID');
      }
      bucketId = value.fileCache.bucketId;
    }
    const decodedCache: RemoteAgentWirePersonalFileCache = {
      version: 1,
      ...(bucketId ? { bucketId } : {}),
    };
    if (value.fileCache.files !== undefined) {
      if (value.files !== undefined && !Array.isArray(value.files)) throw new Error('REMOTE_AGENT_INVALID');
      decodedCache.files = decodePersonalFileCacheManifest(
        value.fileCache.files,
        rawFiles.length,
        personal.files,
        MAX_PROJECT_FILES,
        REMOTE_AGENT_SYNC_TOTAL_BYTES,
        bucketId,
        (filePath) => PERSONAL_PREFIXES.some((prefix) => filePath.startsWith(prefix)),
      );
    }
    if (value.fileCache.managedFiles !== undefined) {
      if (!personal.managedSkills || (value.managedFiles !== undefined && !Array.isArray(value.managedFiles))) {
        throw new Error('REMOTE_AGENT_INVALID');
      }
      decodedCache.managedFiles = decodePersonalFileCacheManifest(
        value.fileCache.managedFiles,
        rawManagedFilesCount,
        personal.managedFiles ?? [],
        MAX_MANAGED_SKILL_FILES,
        MAX_MANAGED_SKILL_BYTES,
        bucketId,
        (filePath) => managedDirs.some((dir) => filePath.startsWith(dir)),
      );
    }
    personal.fileCache = decodedCache;
  }
  return personal;
}

export interface RemoteAgentWireAttachment {
  data: string;
  ext: string;
}

type WireBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: number; mimeType?: string; managedUrl?: string }
  | { type: 'file'; path: string; mimeType?: string; manualMergeAttachment?: true }
  | { type: 'mention'; name: string; path: string; kind?: 'file' | 'dir' | 'agent' };

export interface RemoteAgentWireMessage {
  content: string | WireBlock[];
  attachments: RemoteAgentWireAttachment[];
}

function extensionOf(file: string, mimeType?: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(file);
  if (match) return match[1].toLowerCase();
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/gif') return 'gif';
  if (mimeType === 'image/webp') return 'webp';
  return 'bin';
}

export async function encodeUserMessage(
  message: UserMessage,
  readImage: (path: string) => Promise<Buffer>,
): Promise<RemoteAgentWireMessage> {
  if (typeof message.content === 'string') return { content: message.content, attachments: [] };
  const attachments: RemoteAgentWireAttachment[] = [];
  const content: WireBlock[] = [];
  for (const block of message.content) {
    if (block.type === 'image' && !/^https?:\/\//.test(block.path)) {
      const data = await readImage(block.path);
      if (data.length > REMOTE_AGENT_MAX_ATTACHMENT_BYTES) {
        throw new Error(`Image ${block.path} is too large to send to the other computer.`);
      }
      attachments.push({ data: data.toString('base64'), ext: extensionOf(block.path, block.mimeType) });
      content.push(prune({
        type: 'image' as const,
        attachment: attachments.length - 1,
        mimeType: block.mimeType,
        managedUrl: block.managedUrl,
      }));
    } else if (block.type === 'image') {
      content.push({ type: 'file', path: block.path, mimeType: block.mimeType });
    } else {
      content.push(jsonSafe(block) as WireBlock);
    }
  }
  return { content, attachments };
}

export async function decodeUserMessage(
  value: unknown,
  writeAttachment: (data: Buffer, ext: string) => Promise<string>,
): Promise<UserMessage> {
  if (!isRecord(value)) throw new Error('REMOTE_AGENT_INVALID');
  if (typeof value.content === 'string') return { type: 'user', content: value.content };
  if (!Array.isArray(value.content) || value.content.length > 512) throw new Error('REMOTE_AGENT_INVALID');
  const attachments = Array.isArray(value.attachments) ? value.attachments : [];
  const written = new Map<number, string>();
  const blocks: UserContentBlock[] = [];
  for (const raw of value.content) {
    if (!isRecord(raw)) continue;
    switch (raw.type) {
      case 'text':
        if (typeof raw.text === 'string') blocks.push({ type: 'text', text: raw.text });
        break;
      case 'image': {
        const index = optNumber(raw.attachment);
        const attachment = index !== undefined ? attachments[index] : undefined;
        if (!isRecord(attachment) || typeof attachment.data !== 'string') break;
        let file = written.get(index!);
        if (!file) {
          const ext = typeof attachment.ext === 'string' && /^[a-z0-9]{1,8}$/.test(attachment.ext) ? attachment.ext : 'bin';
          const data = Buffer.from(attachment.data, 'base64');
          if (data.length > REMOTE_AGENT_MAX_ATTACHMENT_BYTES) throw new Error('REMOTE_AGENT_INVALID');
          file = await writeAttachment(data, ext);
          written.set(index!, file);
        }
        blocks.push(prune({
          type: 'image' as const,
          path: file,
          mimeType: optString(raw.mimeType, 128),
          managedUrl: optString(raw.managedUrl, 2048),
        }));
        break;
      }
      case 'file':
        if (typeof raw.path === 'string') blocks.push(prune({
          type: 'file' as const,
          path: raw.path,
          mimeType: optString(raw.mimeType, 128),
          ...(raw.manualMergeAttachment === true ? { manualMergeAttachment: true as const } : {}),
        }));
        break;
      case 'mention':
        if (typeof raw.path === 'string' && typeof raw.name === 'string') {
          const kind = raw.kind === 'file' || raw.kind === 'dir' || raw.kind === 'agent' ? raw.kind : undefined;
          blocks.push(prune({ type: 'mention' as const, name: raw.name, path: raw.path, kind }));
        }
        break;
      default:
        break;
    }
  }
  return { type: 'user', content: blocks };
}

type WireForceConfirm = 'all' | 'channel' | 'channel-mutating' | 'memory-only';

interface WireTurnPolicy {
  forceConfirm: WireForceConfirm;
  origin: TurnPermissionOrigin;
  confirmationSurface: 'desktop' | 'channel';
  confirmationTimeoutMs?: number;
  autoReviewContext?: unknown;
  stateCallback?: boolean;
  guestMemory?: true;
}

export interface RemoteAgentWireSendOptions {
  logTitle?: string;
  messageUuid?: string;
  retryTranscriptUserEntryId?: string;
  userName?: string;
  planMode?: boolean;
  preservePlanMode?: boolean;
  throwOnStartFailure?: boolean;
  origin?: unknown;
  turnAttemptToken?: number;
  toolsDisabled?: boolean;
  transcriptCallback?: boolean;
  turnPolicy?: WireTurnPolicy;
  groupNewRound?: true;
  cindy?: {
    mainOwned?: { origin: TurnPermissionOrigin; rawChannelText?: string; autoReviewReferences?: unknown };
    autoReviewSourceContent?: RemoteAgentWireMessage;
    autoReviewUserIntent?: unknown;
    delegatedContinuation?: true;
    inheritedCapabilitySelection?: string;
    asyncQuestionAnswer?: true;
    executionActor?: ExecutionActor;
  };
}

export interface EncodedSendOptions {
  wire: RemoteAgentWireSendOptions;
  onTranscriptUserEntry?: (entryId: string) => void | Promise<void>;
  onInteractionStateChange?: (state: 'waiting' | 'resolved' | 'cancelled') => void;
}

function forceConfirmKind(policy: TurnPermissionPolicy): WireForceConfirm {
  const force = policy.forceConfirmToolCall;
  if (force === sharedTaskGuestForceConfirmToolCall) return 'memory-only';
  if (force === channelForceConfirmToolCall || force === channelGuestForceConfirmToolCall) return 'channel';
  if (force === channelForceConfirmMutatingToolCall || force === channelGuestForceConfirmMutatingToolCall) {
    return 'channel-mutating';
  }
  return 'all';
}

function carriesGuestMemoryRule(policy: TurnPermissionPolicy): boolean {
  return policy.forceConfirmToolCall === channelGuestForceConfirmToolCall
    || policy.forceConfirmToolCall === channelGuestForceConfirmMutatingToolCall
    || policy.forceConfirmToolCall === sharedTaskGuestForceConfirmToolCall;
}

export async function encodeSendOptions(
  opts: SendOptions | undefined,
  readImage: (path: string) => Promise<Buffer>,
): Promise<EncodedSendOptions> {
  if (!opts) return { wire: {} };
  const wire: RemoteAgentWireSendOptions = prune({
    logTitle: opts.logTitle,
    messageUuid: opts.messageUuid,
    retryTranscriptUserEntryId: opts.retryTranscriptUserEntryId,
    userName: opts.userName,
    planMode: opts.planMode,
    preservePlanMode: opts.preservePlanMode,
    throwOnStartFailure: opts.throwOnStartFailure,
    origin: jsonSafe(opts.origin),
    turnAttemptToken: opts.turnAttemptToken,
    toolsDisabled: opts.toolsDisabled,
    transcriptCallback: opts.onTranscriptUserEntry ? true : undefined,
  });
  const policy = opts.turnPermissionPolicy;
  if (policy) {
    wire.turnPolicy = prune({
      forceConfirm: forceConfirmKind(policy),
      origin: jsonSafe(policy.origin) as TurnPermissionOrigin,
      confirmationSurface: policy.confirmationSurface,
      confirmationTimeoutMs: policy.confirmationTimeoutMs,
      autoReviewContext: jsonSafe(policy.autoReviewContext),
      stateCallback: policy.onInteractionStateChange ? true : undefined,
      guestMemory: carriesGuestMemoryRule(policy) ? (true as const) : undefined,
    });
  }
  const cindy: NonNullable<RemoteAgentWireSendOptions['cindy']> = {};
  const mainOwned = opts[MAIN_OWNED_SEND_CONTEXT];
  if (mainOwned) {
    const wireMainOwned = mainOwned.autoReviewReferences
      ? prune({
          ...mainOwned,
          autoReviewReferences: projectAutoReviewUserReferences(
            mainOwned.autoReviewReferences,
            { allowAttachmentPaths: false },
          ),
        })
      : mainOwned;
    cindy.mainOwned = jsonSafe(wireMainOwned) as NonNullable<typeof cindy.mainOwned>;
  }
  const sourceContent = opts[AUTO_REVIEW_SOURCE_CONTENT];
  if (sourceContent !== undefined) {
    cindy.autoReviewSourceContent = await encodeUserMessage({ type: 'user', content: sourceContent }, readImage);
  }
  const sanitizedIntent = sanitizeWireAutoReviewUserIntent(opts[AUTO_REVIEW_USER_INTENT]);
  if (sanitizedIntent !== undefined) cindy.autoReviewUserIntent = jsonSafe(sanitizedIntent);
  if (opts[AUTO_REVIEW_DELEGATED_CONTINUATION]) cindy.delegatedContinuation = true;
  if (typeof opts[INHERITED_CAPABILITY_SELECTION] === 'string') cindy.inheritedCapabilitySelection = opts[INHERITED_CAPABILITY_SELECTION];
  if (opts[ASYNC_QUESTION_ANSWER]) cindy.asyncQuestionAnswer = true;
  if (opts.executionActor) {
    const actor = normalizeWireExecutionActor(opts.executionActor);
    if (actor) cindy.executionActor = actor;
  }
  if (Object.keys(cindy).length) wire.cindy = cindy;
  return {
    wire,
    ...(opts.onTranscriptUserEntry ? { onTranscriptUserEntry: opts.onTranscriptUserEntry } : {}),
    ...(policy?.onInteractionStateChange ? { onInteractionStateChange: policy.onInteractionStateChange } : {}),
  };
}

function sanitizeWireAutoReviewUserIntent(value: unknown): AutoReviewUserIntent | undefined {
  if (typeof value === 'string') return value;
  if (
    !isRecord(value) ||
    typeof value.currentUserMessage !== 'string' ||
    !Array.isArray(value.earlierUserMessages) ||
    !value.earlierUserMessages.every((item) => typeof item === 'string')
  ) {
    return undefined;
  }
  const currentUserReferences = projectAutoReviewUserReferences(
    value.currentUserReferences,
    { allowAttachmentPaths: false },
  );
  return prune({
    earlierUserMessages: [...value.earlierUserMessages],
    currentUserMessage: value.currentUserMessage,
    historyOmitted: value.historyOmitted === true ? (true as const) : undefined,
    currentUserReferences,
  });
}

type TurnPermissionImChannel = Extract<TurnPermissionOrigin, { kind: 'im' }>['channel'];

const TURN_PERMISSION_IM_CHANNELS: Record<TurnPermissionImChannel, true> = {
  feishu: true,
  discord: true,
  slack: true,
  wechat: true,
  telegram: true,
  dingtalk: true,
  wecom: true,
  imessage: true,
  cindy: true,
};

function decodeOrigin(value: unknown): TurnPermissionOrigin | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined;
  switch (value.kind) {
    case 'desktop':
    case 'scheduler':
      return { kind: value.kind };
    case 'hook':
      return typeof value.source === 'string' ? { kind: 'hook', source: value.source } : undefined;
    case 'im': {
      const channel = typeof value.channel === 'string' && Object.hasOwn(TURN_PERMISSION_IM_CHANNELS, value.channel)
        ? (value.channel as TurnPermissionImChannel)
        : undefined;
      return channel ? prune({ kind: 'im' as const, channel, taskId: optString(value.taskId, 256) }) : undefined;
    }
    default:
      return undefined;
  }
}

export interface DecodeSendCallbacks {
  onTranscriptUserEntry(entryId: string): Promise<void>;
  onInteractionStateChange(state: 'waiting' | 'resolved' | 'cancelled'): void;
  writeAttachment(data: Buffer, ext: string): Promise<string>;
}

export async function decodeSendOptions(value: unknown, callbacks: DecodeSendCallbacks): Promise<SendOptions> {
  if (!isRecord(value)) return {};
  const opts: Record<PropertyKey, unknown> = prune({
    logTitle: optString(value.logTitle, 1024),
    messageUuid: optString(value.messageUuid, 128),
    retryTranscriptUserEntryId: optString(value.retryTranscriptUserEntryId, 256),
    userName: optString(value.userName, 256),
    planMode: optBool(value.planMode),
    preservePlanMode: optBool(value.preservePlanMode),
    throwOnStartFailure: optBool(value.throwOnStartFailure),
    origin: isRecord(value.origin) && ['user', 'scheduler', 'goal'].includes(value.origin.kind as string) ? value.origin : undefined,
    turnAttemptToken: optNumber(value.turnAttemptToken),
    toolsDisabled: optBool(value.toolsDisabled),
  });
  if (value.transcriptCallback === true) opts.onTranscriptUserEntry = callbacks.onTranscriptUserEntry;
  if (value.turnPolicy !== undefined) {
    const policy = value.turnPolicy;
    if (!isRecord(policy)) throw new Error('REMOTE_AGENT_INVALID: invalid turn permission policy');
    const origin = decodeOrigin(policy.origin);
    if (!origin) throw new Error('REMOTE_AGENT_INVALID: unsupported turn permission origin');
    const surface = policy.confirmationSurface === 'channel' ? 'channel' : 'desktop';
    const guestMemory = policy.guestMemory === true;
    const force = policy.forceConfirm === 'memory-only'
      ? sharedTaskGuestForceConfirmToolCall
      : policy.forceConfirm === 'channel'
        ? (guestMemory ? channelGuestForceConfirmToolCall : channelForceConfirmToolCall)
        : policy.forceConfirm === 'channel-mutating'
          ? (guestMemory ? channelGuestForceConfirmMutatingToolCall : channelForceConfirmMutatingToolCall)
          : () => true;
    opts.turnPermissionPolicy = prune({
      origin,
      confirmationSurface: surface,
      confirmationTimeoutMs: optNumber(policy.confirmationTimeoutMs),
      autoReviewContext: isRecord(policy.autoReviewContext) ? policy.autoReviewContext : undefined,
      onInteractionStateChange: policy.stateCallback === true ? callbacks.onInteractionStateChange : undefined,
      forceConfirmToolCall: force,
    }) as unknown as TurnPermissionPolicy;
  }
  if (isRecord(value.cindy)) {
    const cindy = value.cindy;
    if (cindy.mainOwned !== undefined) {
      if (!isRecord(cindy.mainOwned)) throw new Error('REMOTE_AGENT_INVALID: invalid Main-owned send context');
      const origin = decodeOrigin(cindy.mainOwned.origin);
      if (!origin) throw new Error('REMOTE_AGENT_INVALID: unsupported Main-owned origin');
      opts[MAIN_OWNED_SEND_CONTEXT] = prune({
        origin,
        rawChannelText: optString(cindy.mainOwned.rawChannelText),
        autoReviewReferences: projectAutoReviewUserReferences(
          cindy.mainOwned.autoReviewReferences,
          { allowAttachmentPaths: false },
        ),
      });
    }
    if (isRecord(cindy.autoReviewSourceContent)) {
      const message = await decodeUserMessage(cindy.autoReviewSourceContent, callbacks.writeAttachment);
      opts[AUTO_REVIEW_SOURCE_CONTENT] = message.content;
    }
    const sanitizedIntent = sanitizeWireAutoReviewUserIntent(cindy.autoReviewUserIntent);
    if (sanitizedIntent !== undefined) {
      opts[AUTO_REVIEW_USER_INTENT] = sanitizedIntent;
    }
    if (cindy.delegatedContinuation === true) opts[AUTO_REVIEW_DELEGATED_CONTINUATION] = true;
    const inherited = optString(cindy.inheritedCapabilitySelection);
    if (inherited !== undefined) opts[INHERITED_CAPABILITY_SELECTION] = inherited;
    if (cindy.asyncQuestionAnswer === true) opts[ASYNC_QUESTION_ANSWER] = true;
    const actor = normalizeWireExecutionActor(cindy.executionActor);
    if (actor) opts.executionActor = actor;
  }
  return opts as SendOptions;
}

const EXECUTION_ACTOR_KINDS: ReadonlySet<ExecutionActorKind> = new Set([
  'owner',
  'automation',
  'guest',
  'unknown',
]);

function normalizeWireExecutionActor(value: unknown): ExecutionActor | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.kind !== 'string') return undefined;
  if (!EXECUTION_ACTOR_KINDS.has(value.kind as ExecutionActorKind)) return undefined;
  const surface = optString(value.surface, 64);
  return {
    version: 1,
    kind: value.kind as ExecutionActorKind,
    ...(surface ? { surface } : {}),
  };
}
