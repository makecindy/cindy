import type { UnifiedCommand, AgentKind } from '@cindy/maker-core';
import { isSharedTaskPeer } from '@cindy/device-link';
import { leadingSlashInvocation } from '@cindy/maker-shared';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { PiPackageCommandRuntimeStatus } from '@/../shared/piPackages';
import { isCindyBuiltInSkillMetadata } from '@/../shared/cindyBuiltInSkills';
import type { BuiltInSkillDraftIntent } from './composerDraftStore';

export { leadingSlashInvocation };

import { createLogger } from '@/lib/logger';
import { isWindowSlashCommand } from '@/../shared/windowSlashCommands';

const log = createLogger('SlashCommands');
const warnedCommandConflicts = new Set<string>();
const shadowedUnavailableSkillsByCommands = new WeakMap<UnifiedCommand[], Set<string>>();
const rostersWithUnreadSkills = new WeakSet<UnifiedCommand[]>();

export type { UnifiedCommand } from '@cindy/maker-core';

export interface HelpCardCommand {
  name: string;
  description?: string;
  source: string;
  builtIn?: boolean;
}

export function commandsForHelpCard(commands: readonly UnifiedCommand[]): HelpCardCommand[] {
  return commands.map((command) => ({
    name: command.name,
    description: 'description' in command ? command.description : undefined,
    source: command.kind === 'agent-skill' ? command.source : command.kind,
    ...(command.kind === 'agent-skill' && command.builtIn === true ? { builtIn: true } : {}),
  }));
}

export const PI_RUNTIME_SKILL_RETRY_DELAYS_MS = [
  100, 250, 500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000, 10_000,
] as const;

export function isSlashCommandUnavailable(command: UnifiedCommand): boolean {
  return command.kind === 'agent-skill'
    && (
      (command.scope === 'repo' && command.runtimeStatus === 'discovered')
      || command.runtimeStatus === 'unknown'
      || command.runtimeStatus === 'failed'
    );
}

export function isCindyOfficialSlashCommand(command: UnifiedCommand): boolean {
  return command.kind === 'agent-skill' && isCindyBuiltInSkillMetadata(command);
}

export function hasAvailableSlashCommand(commands: readonly UnifiedCommand[]): boolean {
  return commands.some((command) => !isSlashCommandUnavailable(command));
}

export function slashCommandInvocationName(command: UnifiedCommand): string {
  return command.kind === 'agent-skill' && command.runtimeCommandName
    ? command.runtimeCommandName
    : command.name;
}

export function rewriteAgentSkillInvocationForDispatch(
  message: string,
  command: UnifiedCommand | undefined,
): string {
  if (
    !command ||
    command.kind !== 'agent-skill' ||
    !command.runtimeCommandName ||
    isSlashCommandUnavailable(command)
  ) {
    return message;
  }
  const leading = leadingSlashInvocation(message);
  if (!leading || leading.name.toLowerCase() !== command.name.toLowerCase()) return message;
  return `${message.slice(0, leading.start)}/${command.runtimeCommandName}${message.slice(leading.end)}`;
}

export function rewritePiSkillAliasFromCommand(
  message: string,
  command: UnifiedCommand | undefined,
): string {
  const leading = leadingSlashInvocation(message);
  if (
    !leading
    || command?.kind !== 'agent-skill'
    || !command.runtimeCommandName
    || leading.name.toLowerCase() !== command.name.toLowerCase()
  ) {
    return rewriteAgentSkillInvocationForDispatch(message, command);
  }
  return `${message.slice(0, leading.start)}/${command.runtimeCommandName}${message.slice(leading.end)}`;
}

export async function rewritePiSkillMessageForSend(params: {
  agentKind: AgentKind;
  message: string;
  workingDir?: string | null;
  sessionId?: string;
}): Promise<string> {
  if (params.agentKind !== 'pi' && params.agentKind !== 'claude-code') return params.message;
  const leading = leadingSlashInvocation(params.message);
  if (!leading) return params.message;
  const commands = await loadAllCommands(params.agentKind, params.workingDir, {
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  });
  const hit = commands.find((command) => command.name.toLowerCase() === leading.name.toLowerCase());
  return params.agentKind === 'pi' ? rewritePiSkillAliasFromCommand(params.message, hit)
    : rewriteAgentSkillInvocationForDispatch(params.message, hit);
}

export async function rewriteBuiltInSkillDraftForSend(params: {
  message: string;
  intent: BuiltInSkillDraftIntent;
  agentKind: AgentKind;
  workingDir?: string | null;
  deviceId?: string;
  remoteHostId?: string | null;
}): Promise<string | null> {
  const leading = leadingSlashInvocation(params.message);
  if (!leading || leading.name !== params.intent.commandName) return params.message;
  if (params.remoteHostId) return null;
  const commands = await loadAllCommands(params.agentKind, params.workingDir, {
    forceReload: true,
  }, params.deviceId);
  const skill = commands.find((command) => (
    command.kind === 'agent-skill'
    && command.builtIn === true
    && command.enabled !== false
    && !isSlashCommandUnavailable(command)
    && (command.name === params.intent.name || command.name === `cindy:${params.intent.name}`)
  ));
  if (!skill) return null;
  return `${params.message.slice(0, leading.start)}/${slashCommandInvocationName(skill)}${params.message.slice(leading.end)}`;
}

export function rebaseInlineRangesAfterSlashCommandRewrite<T extends { start: number; end: number }>(
  ranges: readonly T[],
  originalMessage: string,
  rewrittenMessage: string,
): T[] {
  if (originalMessage === rewrittenMessage) return [...ranges];
  const originalCommand = leadingSlashInvocation(originalMessage);
  const rewrittenCommand = leadingSlashInvocation(rewrittenMessage);
  if (!originalCommand || !rewrittenCommand) return [...ranges];

  const boundary = originalCommand.end;
  const delta = (rewrittenCommand.end - rewrittenCommand.start)
    - (originalCommand.end - originalCommand.start);
  if (delta === 0) return [...ranges];
  return ranges.map((range) => ({
    ...range,
    start: range.start >= boundary ? range.start + delta : range.start,
    end: range.end >= boundary ? range.end + delta : range.end,
  }));
}

export function firstAvailableSlashCommandIndex(commands: readonly UnifiedCommand[]): number {
  const index = commands.findIndex((command) => !isSlashCommandUnavailable(command));
  return index >= 0 ? index : 0;
}

export function nextAvailableSlashCommandIndex(
  commands: readonly UnifiedCommand[],
  current: number,
  delta: 1 | -1,
): number {
  if (commands.length === 0) return current;
  let index = current;
  for (let step = 0; step < commands.length; step++) {
    index = (index + delta + commands.length) % commands.length;
    if (!isSlashCommandUnavailable(commands[index])) return index;
  }
  return current;
}

export type SlashCommandRosterStatus = 'loading' | 'refreshing' | 'ready' | 'error';

export interface SlashCommandRosterState {
  contextKey: string;
  reuseKey?: string;
  ownedContextKey?: string;
  status: SlashCommandRosterStatus;
  commands: UnifiedCommand[];
}

export const EMPTY_SLASH_COMMANDS: UnifiedCommand[] = [];

function sameCommandItem(a: UnifiedCommand, b: UnifiedCommand): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.name !== b.name) return false;
  if (('description' in a ? a.description : undefined) !== ('description' in b ? b.description : undefined)) return false;
  if (a.kind === 'desktop' && b.kind === 'desktop') {
    return a.label === b.label && a.meta === b.meta;
  }
  if (a.kind === 'agent-skill' && b.kind === 'agent-skill') {
    return a.source === b.source
      && a.scope === b.scope
      && a.enabled === b.enabled
      && a.runtimeStatus === b.runtimeStatus
      && a.runtimeCommandName === b.runtimeCommandName
      && a.builtIn === b.builtIn
      && a.path === b.path
      && a.origin === b.origin;
  }
  return true;
}

function sameCommandList(a: UnifiedCommand[], b: UnifiedCommand[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (hasUnavailableProjectSkillPreview(a) !== hasUnavailableProjectSkillPreview(b)) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameCommandItem(a[i]!, b[i]!)) return false;
  }
  return true;
}

export function canReuseSlashCommandRoster(
  state: SlashCommandRosterState,
  reuseKey?: string,
): boolean {
  return Boolean(
    reuseKey
    && state.reuseKey === reuseKey
    && (state.status === 'ready' || state.status === 'refreshing'),
  );
}

export function beginSlashCommandRosterLoad(
  current: SlashCommandRosterState,
  contextKey: string,
  reuseKey?: string,
): SlashCommandRosterState {
  if (
    current.contextKey === contextKey &&
    (current.status === 'ready' || current.status === 'refreshing')
  ) {
    return {
      ...current,
      ...(reuseKey !== undefined ? { reuseKey } : {}),
      status: 'refreshing',
    };
  }
  if (canReuseSlashCommandRoster(current, reuseKey)) {
    return {
      contextKey,
      reuseKey,
      ownedContextKey: current.ownedContextKey ?? current.contextKey,
      status: 'refreshing',
      commands: current.commands,
    };
  }
  return {
    contextKey,
    ...(reuseKey !== undefined ? { reuseKey } : {}),
    status: 'loading',
    commands: EMPTY_SLASH_COMMANDS,
  };
}

export function completeSlashCommandRosterLoad(
  current: SlashCommandRosterState,
  contextKey: string,
  commands: UnifiedCommand[],
  reuseKey?: string,
): SlashCommandRosterState {
  const sameCommands =
    (current.contextKey === contextKey || canReuseSlashCommandRoster(current, reuseKey))
    && sameCommandList(current.commands, commands);
  const unreadSkillsChanged =
    rostersWithUnreadSkills.has(current.commands) !== rostersWithUnreadSkills.has(commands);
  const nextCommands = sameCommands && !unreadSkillsChanged ? current.commands : commands;
  if (
    current.contextKey === contextKey
    && current.reuseKey === reuseKey
    && current.ownedContextKey === contextKey
    && current.status === 'ready'
    && current.commands === nextCommands
  ) {
    return current;
  }
  return {
    contextKey,
    ...(reuseKey !== undefined ? { reuseKey } : {}),
    ownedContextKey: contextKey,
    status: 'ready',
    commands: nextCommands,
  };
}

export function failSlashCommandRosterLoad(
  current: SlashCommandRosterState,
  contextKey: string,
): SlashCommandRosterState {
  if (
    current.contextKey === contextKey
    && current.status === 'refreshing'
    && (current.ownedContextKey === undefined || current.ownedContextKey === contextKey)
  ) {
    rostersWithUnreadSkills.add(current.commands);
    return { ...current, status: 'ready' };
  }
  return { contextKey, status: 'error', commands: EMPTY_SLASH_COMMANDS };
}

export function isSlashCommandRosterReady(
  state: SlashCommandRosterState,
  contextKey: string,
): boolean {
  return (
    state.contextKey === contextKey &&
    (state.status === 'ready' || state.status === 'refreshing')
  );
}

export function mergeCommands(
  desktop: UnifiedCommand[],
  agentBuiltin: UnifiedCommand[],
  agentSkill: UnifiedCommand[],
  hostClientMode = false,
): UnifiedCommand[] {
  const seen = new Set<string>();
  const result: UnifiedCommand[] = [];
  const shadowedUnavailableSkills = new Set<string>();
  const availableSkills = agentSkill.filter((command) => !isSlashCommandUnavailable(command));
  const unavailableSkills = agentSkill.filter(isSlashCommandUnavailable);
  const tiers: UnifiedCommand[][] = [
    availableSkills.sort((a, b) => (
      Number(isCindyOfficialSlashCommand(b)) - Number(isCindyOfficialSlashCommand(a))
      || a.name.localeCompare(b.name)
    )),
    [...desktop].sort((a, b) => a.name.localeCompare(b.name)),
    [...agentBuiltin].sort((a, b) => a.name.localeCompare(b.name)),
    unavailableSkills.sort((a, b) => a.name.localeCompare(b.name)),
  ];
  for (const tier of tiers) {
    for (const cmd of tier) {
      const key = hostClientMode && isWindowSlashCommand(cmd.name)
        ? `${cmd.kind === 'desktop' ? 'desktop' : 'agent'}:${cmd.name.toLowerCase()}`
        : cmd.name;
      if (seen.has(key)) {
        if (isSlashCommandUnavailable(cmd)) {
          shadowedUnavailableSkills.add(cmd.name.toLowerCase());
        } else {
          const conflict = JSON.stringify([cmd.name, cmd.kind]);
          if (!warnedCommandConflicts.has(conflict) && warnedCommandConflicts.size < 256) {
            warnedCommandConflicts.add(conflict);
            log.warn(`Slash command "/${cmd.name}" already provided by higher-priority tier; skipping ${cmd.kind}.`);
          }
        }
        continue;
      }
      seen.add(key);
      result.push(cmd);
    }
  }
  if (shadowedUnavailableSkills.size > 0) {
    shadowedUnavailableSkillsByCommands.set(result, shadowedUnavailableSkills);
  }
  return result;
}

export function findSelectedWindowCollision(
  name: string,
  selection: UnifiedCommand | undefined,
  commands: readonly UnifiedCommand[],
): UnifiedCommand | undefined {
  if (!selection || selection.kind === 'desktop' || selection.name.toLowerCase() !== name) return;
  return commands.find((command) =>
    command.kind === selection.kind && command.name === selection.name &&
    !isSlashCommandUnavailable(command) &&
    (command.kind !== 'agent-skill' || (selection.kind === 'agent-skill' &&
      command.source === selection.source && command.path === selection.path &&
      command.runtimeCommandName === selection.runtimeCommandName)),
  );
}

function hasShadowedUnavailableSkill(
  commands: UnifiedCommand[],
  commandName: string,
): boolean {
  return shadowedUnavailableSkillsByCommands.get(commands)?.has(commandName.toLowerCase()) ?? false;
}

export function isDesktopCommandConfirmed(
  state: SlashCommandRosterState,
  contextKey: string,
  commandName: string,
): boolean {
  return state.contextKey === contextKey
    && state.status === 'ready'
    && !rostersWithUnreadSkills.has(state.commands)
    && !hasShadowedUnavailableSkill(state.commands, commandName)
    && state.commands.find((command) => command.name.toLowerCase() === commandName.toLowerCase())?.kind === 'desktop';
}

export function hasUnavailableProjectSkillPreview(commands: UnifiedCommand[]): boolean {
  return commands.some(isSlashCommandUnavailable)
    || (shadowedUnavailableSkillsByCommands.get(commands)?.size ?? 0) > 0;
}

export interface PluginSkillSetupPaletteEntry {
  skillName: string;
  description: string;
  meta?: string;
  replacesInstalled?: boolean;
}

const pluginSkillSetupCommands = new WeakMap<UnifiedCommand, string>();

export function addPluginSkillSetupCommands(
  commands: UnifiedCommand[],
  entries: readonly PluginSkillSetupPaletteEntry[],
): UnifiedCommand[] {
  const replaced = new Set(entries.filter((entry) => entry.replacesInstalled).map((entry) => entry.skillName.toLowerCase()));
  if (replaced.size > 0) commands = commands.filter((command) => !replaced.has(command.name.toLowerCase()));
  const names = new Set(commands.map((command) => command.name.toLowerCase()));
  const extra = entries
    .filter((entry) => !names.has(entry.skillName.toLowerCase()))
    .map((entry) => {
      const command: UnifiedCommand = {
        kind: 'desktop',
        name: entry.skillName,
        description: entry.description,
        ...(entry.meta ? { meta: entry.meta } : {}),
      };
      pluginSkillSetupCommands.set(command, entry.skillName);
      return command;
    });
  return extra.length > 0 ? [...commands, ...extra] : commands;
}

export function pluginSkillSetupName(command: UnifiedCommand): string | undefined {
  return pluginSkillSetupCommands.get(command);
}

export interface SlashCommandBuddy {
  id: string;
  name: string;
}

export function buddySkillLabel(command: UnifiedCommand, buddy?: SlashCommandBuddy): string | undefined {
  if (!buddy || command.kind !== 'agent-skill' || command.source !== 'skill') return undefined;
  const folder = teammateFolderName(buddy.id);
  const prefix = `cindy-bot-${folder}:`;
  if (!folder || !command.name.startsWith(prefix) || command.name.length === prefix.length) return undefined;
  const skillName = command.name.slice(prefix.length);
  const buddyName = buddy.name.trim();
  return buddyName ? `${buddyName}:${skillName}` : skillName;
}

export function filterSlashCommands(
  commands: UnifiedCommand[],
  query: string,
  limit = 25,
  buddy?: SlashCommandBuddy,
): UnifiedCommand[] {
  const q = query.trim().toLowerCase();
  const rankOf = (text: string): number => {
    const value = text.toLowerCase();
    return value === q ? 0 : value.startsWith(q) ? 1 : value.includes(q) ? 2 : -1;
  };
  const filtered = commands
    .map((command, index) => {
      const ranks = [rankOf(command.name)];
      if (command.kind === 'agent-skill' && command.runtimeCommandName) {
        ranks.push(rankOf(command.runtimeCommandName));
      }
      if (command.kind === 'desktop' && command.label) ranks.push(rankOf(command.label));
      const buddyLabel = buddySkillLabel(command, buddy);
      if (buddyLabel) ranks.push(rankOf(buddyLabel));
      const matched = ranks.filter((r) => r >= 0);
      const rank = q ? (matched.length > 0 ? Math.min(...matched) : -1) : 0;
      const officialPriority = isCindyOfficialSlashCommand(command) ? 0 : 1;
      return { command, index, rank, officialPriority };
    })
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => (
      a.rank - b.rank
      || a.officialPriority - b.officialPriority
      || a.index - b.index
    ))
    .map((entry) => entry.command);
  return filtered.length > limit ? filtered.slice(0, limit) : filtered;
}

type SkillListResult = { success: boolean; skills?: unknown[]; learnRuntime?: true };
type CommandListResult = {
  success: boolean;
  reviewPending?: boolean;
  commands?: unknown[];
  runtimeStatus?: PiPackageCommandRuntimeStatus;
};
interface PendingIpcFlight<T> {
  result: Promise<T>;
  queuedLoad?: () => Promise<T>;
}
const pendingDesktopCommands = new WeakMap<object, Map<string, PendingIpcFlight<CommandListResult>>>();
const pendingAgentCommands = new WeakMap<object, Map<string, PendingIpcFlight<CommandListResult>>>();
const pendingSkillLists = new WeakMap<object, Map<string, PendingIpcFlight<SkillListResult>>>();

function loadPendingIpc<T extends { success: boolean }>(
  store: WeakMap<object, Map<string, PendingIpcFlight<T>>>,
  key: string,
  forceReload: boolean,
  load: () => Promise<T>,
): Promise<T> {
  const owner = window.electronAPI;
  let pending = store.get(owner);
  if (!pending) {
    pending = new Map();
    store.set(owner, pending);
  }
  const existing = pending.get(key);
  if (existing && !forceReload) return existing.result;
  if (existing?.queuedLoad) {
    existing.queuedLoad = load;
    return existing.result;
  }
  const generation = getDataOwnerGeneration();
  const start = () => {
    const queuedLoad = flight.queuedLoad!;
    flight.queuedLoad = undefined;
    return isDataOwnerGenerationCurrent(generation) ? queuedLoad() : Promise.resolve({ success: false } as T);
  };
  const flight: PendingIpcFlight<T> = {
    queuedLoad: existing ? load : undefined,
    result: (existing ? existing.result.then(start) : load()).catch(() => ({ success: false } as T)).finally(() => {
      if (pending.get(key) === flight) pending.delete(key);
    }),
  };
  pending.set(key, flight);
  return flight.result;
}

const SLASH_COMMANDS_CACHE_TTL_MS = 30_000;
const SLASH_COMMANDS_CACHE_MAX = 64;

export interface CachedSlashCommandsEntry {
  commands: UnifiedCommand[];
  piRuntimeStatus?: PiPackageCommandRuntimeStatus;
}

interface StoredSlashCommandsCacheEntry extends CachedSlashCommandsEntry {
  fetchedAt: number;
  deviceId: string | null;
}

const slashCommandCacheByApi = new WeakMap<object, Map<string, StoredSlashCommandsCacheEntry>>();
const slashCommandInvalidationEpochByApi = new WeakMap<object, number>();

function getSlashCommandCache(): Map<string, StoredSlashCommandsCacheEntry> | null {
  const owner = typeof window !== 'undefined' ? window.electronAPI : undefined;
  if (!owner || typeof owner !== 'object') return null;
  let cache = slashCommandCacheByApi.get(owner);
  if (!cache) {
    cache = new Map();
    slashCommandCacheByApi.set(owner, cache);
  }
  return cache;
}

function getSlashCommandInvalidationEpoch(): number {
  const owner = typeof window !== 'undefined' ? window.electronAPI : undefined;
  if (!owner || typeof owner !== 'object') return 0;
  return slashCommandInvalidationEpochByApi.get(owner) ?? 0;
}

function advanceSlashCommandInvalidationEpoch(): void {
  const owner = typeof window !== 'undefined' ? window.electronAPI : undefined;
  if (!owner || typeof owner !== 'object') return;
  slashCommandInvalidationEpochByApi.set(owner, getSlashCommandInvalidationEpoch() + 1);
}

export interface SlashCommandCacheLookupOpts {
  contextReady?: boolean;
  skipAgentSkills?: boolean;
  skipAgentCommands?: boolean;
  pluginEngineSkills?: boolean;
  sessionId?: string;
  allowManagedPiPackagePreview?: boolean;
}

function buildSlashCommandCacheKey(
  ownerGen: ReturnType<typeof getDataOwnerGeneration>,
  hostClientMode: boolean,
  agentKind: AgentKind,
  workingDir: string | null | undefined,
  opts?: SlashCommandCacheLookupOpts,
  deviceId?: string,
): string {
  const skillAgentKind: AgentKind | 'acp' = opts?.pluginEngineSkills ? 'acp' : agentKind;
  return JSON.stringify([
    ownerGen.dataOwnerId,
    ownerGen.generation,
    hostClientMode,
    deviceId ?? null,
    agentKind,
    skillAgentKind,
    workingDir || null,
    opts?.sessionId ?? null,
    opts?.skipAgentSkills === true,
    opts?.skipAgentCommands === true,
    opts?.allowManagedPiPackagePreview !== false,
  ]);
}

export function peekCachedCommands(
  agentKind: AgentKind,
  workingDir: string | null | undefined,
  opts?: SlashCommandCacheLookupOpts,
  deviceId?: string,
): CachedSlashCommandsEntry | null {
  if (opts?.contextReady === false) return null;
  const cache = getSlashCommandCache();
  if (!cache) return null;
  const ownerGen = getDataOwnerGeneration();
  const key = buildSlashCommandCacheKey(
    ownerGen,
    Boolean(window.electronAPI?.hostClientMode),
    agentKind,
    workingDir,
    opts,
    deviceId,
  );
  const cached = cache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.fetchedAt >= SLASH_COMMANDS_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return {
    commands: cached.commands,
    ...(cached.piRuntimeStatus ? { piRuntimeStatus: cached.piRuntimeStatus } : {}),
  };
}

export function invalidateSlashCommandCache(scope?: { deviceId?: string | null }): void {
  advanceSlashCommandInvalidationEpoch();
  const cache = getSlashCommandCache();
  if (!cache) return;
  if (!scope || scope.deviceId === undefined) {
    cache.clear();
    return;
  }
  for (const [key, entry] of cache) {
    if (entry.deviceId === scope.deviceId) cache.delete(key);
  }
}

export async function loadAllCommands(
  agentKind: AgentKind,
  workingDir: string | null | undefined,
  opts?: SlashCommandCacheLookupOpts & {
    requireReviewAvailability?: boolean;
    forceReload?: boolean;
    preferWarmCache?: boolean;
    onPiRuntimeStatus?: (status: PiPackageCommandRuntimeStatus) => void;
  },
  deviceId?: string,
): Promise<UnifiedCommand[]> {
  if (opts?.contextReady === false) return [];
  const skillAgentKind: AgentKind | 'acp' = opts?.pluginEngineSkills ? 'acp' : agentKind;
  const { maker: api, hostClientMode } = window.electronAPI;
  const ownerGen = getDataOwnerGeneration();
  const invalidationEpoch = getSlashCommandInvalidationEpoch();
  const cacheKey = buildSlashCommandCacheKey(
    ownerGen,
    Boolean(hostClientMode),
    agentKind,
    workingDir,
    opts,
    deviceId,
  );
  const allowCacheRead =
    (Boolean(deviceId) || opts?.preferWarmCache === true)
    && !opts?.forceReload
    && !opts?.requireReviewAvailability;
  if (allowCacheRead) {
    const cache = getSlashCommandCache();
    const cached = cache?.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < SLASH_COMMANDS_CACHE_TTL_MS) {
      if (agentKind === 'pi' && cached.piRuntimeStatus) {
        opts?.onPiRuntimeStatus?.(cached.piRuntimeStatus);
      }
      return cached.commands;
    }
  }
  const sharedTaskGuest = isSharedTaskPeer(deviceId);
  const desktopP: Promise<CommandListResult> = opts?.requireReviewAvailability
    ? api.listDesktopCommands(deviceId ? { deviceId } : undefined).catch(() => ({ success: false }))
    : loadPendingIpc(
        pendingDesktopCommands,
        JSON.stringify([ownerGen, deviceId || null, invalidationEpoch]),
        opts?.forceReload === true,
        () => api.listDesktopCommands(deviceId ? { deviceId } : undefined),
      );
  const refreshParams = skillAgentKind === 'pi' && opts?.forceReload && !sharedTaskGuest
    && !opts.skipAgentCommands && !opts.skipAgentSkills && opts.allowManagedPiPackagePreview !== false
    ? { paletteRefreshId: crypto.randomUUID() }
    : {};
  const builtinP: Promise<CommandListResult> = opts?.skipAgentCommands || sharedTaskGuest
    ? Promise.resolve({ success: true, commands: [] })
    : loadPendingIpc(
        pendingAgentCommands,
        JSON.stringify([
          ownerGen,
          agentKind,
          deviceId || null,
          opts?.sessionId ?? null,
          opts?.allowManagedPiPackagePreview !== false,
          invalidationEpoch,
        ]),
        opts?.forceReload === true,
        () => deviceId
          ? (window.electronAPI.deviceLink.invoke(deviceId, 'maker:list-agent-commands', [
              agentKind,
              ...(
                opts?.sessionId || opts?.allowManagedPiPackagePreview !== undefined || opts?.forceReload !== undefined
                  ? [{
                      ...refreshParams,
                      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
                      ...(opts?.allowManagedPiPackagePreview !== undefined
                        ? { allowManagedPiPackagePreview: opts.allowManagedPiPackagePreview }
                        : {}),
                      ...(opts?.forceReload !== undefined ? { forceReload: opts.forceReload } : {}),
                    }]
                  : []
              ),
            ]) as Promise<CommandListResult>)
          : api.listAgentCommands(agentKind, {
              ...refreshParams,
              ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
              ...(opts?.allowManagedPiPackagePreview !== undefined
                ? { allowManagedPiPackagePreview: opts.allowManagedPiPackagePreview }
                : {}),
              ...(opts?.forceReload !== undefined ? { forceReload: opts.forceReload } : {}),
            }),
      );
  const shouldLoadSkills = !opts?.skipAgentSkills && !sharedTaskGuest;
  const skillParams = {
    ...refreshParams,
    ...(workingDir ? { workingDir } : {}),
    ...(opts?.forceReload !== undefined ? { forceReload: opts.forceReload } : {}),
    ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
  };
  const skillP: Promise<SkillListResult> = shouldLoadSkills
    ? loadPendingIpc(
        pendingSkillLists,
        JSON.stringify([
          getDataOwnerGeneration(),
          skillAgentKind,
          deviceId || null,
          workingDir || null,
          opts?.sessionId ?? null,
          invalidationEpoch,
        ]),
        opts?.forceReload === true,
        () => deviceId
          ? (window.electronAPI.deviceLink.invoke(deviceId, 'maker:list-agent-skills', [
              skillAgentKind,
              skillParams,
            ]) as Promise<SkillListResult>)
          : api.listAgentSkills(skillAgentKind, skillParams),
      )
    : Promise.resolve({ success: true, skills: [] });

  const [desktopRes, builtinRes, skillRes] = await Promise.all([desktopP, builtinP, skillP]);
  if (opts?.requireReviewAvailability && (!desktopRes.success || desktopRes.reviewPending || !Array.isArray(desktopRes.commands))) throw new Error('Review capability unavailable');
  if (agentKind === 'pi' && builtinRes.runtimeStatus) {
    opts?.onPiRuntimeStatus?.(builtinRes.runtimeStatus);
  }

  const rawDesktop = (desktopRes.success && desktopRes.commands ? desktopRes.commands : []) as UnifiedCommand[];
  const skills = (skillRes.success && skillRes.skills ? skillRes.skills : []) as UnifiedCommand[];
  const agentSkill = hostClientMode && !deviceId && skillRes.learnRuntime !== true
    ? skills.filter((command) =>
        command.name.toLowerCase() !== 'learn' || !isCindyOfficialSlashCommand(command))
    : skills;
  const hasAvailableLearnSkill = agentSkill.some((command) => (
    command.name.toLowerCase() === 'learn' && !isSlashCommandUnavailable(command)
  ));
  const desktop = shouldLoadSkills && hasAvailableLearnSkill
    ? rawDesktop.filter((command) => command.name !== 'learn')
    : rawDesktop;
  const agentBuiltin = (builtinRes.success && builtinRes.commands ? builtinRes.commands : []) as UnifiedCommand[];
  const merged = mergeCommands(desktop, agentBuiltin, agentSkill, hostClientMode);
  if (!skillRes.success) rostersWithUnreadSkills.add(merged);
  if (
    isDataOwnerGenerationCurrent(ownerGen)
    && getSlashCommandInvalidationEpoch() === invalidationEpoch
    && desktopRes.success
    && builtinRes.success
    && skillRes.success
    && !(agentKind === 'pi' && builtinRes.runtimeStatus === 'pending')
  ) {
    const cache = getSlashCommandCache();
    if (cache) {
      cache.delete(cacheKey);
      cache.set(cacheKey, {
        fetchedAt: Date.now(),
        deviceId: deviceId ?? null,
        commands: merged,
        ...(agentKind === 'pi' && builtinRes.runtimeStatus ? { piRuntimeStatus: builtinRes.runtimeStatus } : {}),
      });
      if (cache.size > SLASH_COMMANDS_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    }
  }
  return merged;
}

export async function reconcilePiRuntimeCommandForDispatch(params: {
  agentKind: AgentKind;
  sessionId?: string;
  commandName: string;
  commands: UnifiedCommand[];
  reload: () => Promise<UnifiedCommand[]>;
}): Promise<{ command: UnifiedCommand | undefined; commands: UnifiedCommand[] }> {
  const findCommand = (commands: UnifiedCommand[]) => commands.find(
    (command) => command.name.toLowerCase() === params.commandName.toLowerCase(),
  );
  const current = findCommand(params.commands);
  const shouldReload = !current
    || current.kind === 'desktop'
    || isSlashCommandUnavailable(current);
  if (params.agentKind !== 'pi' || !params.sessionId || !shouldReload) {
    return { command: current, commands: params.commands };
  }
  try {
    const refreshed = await params.reload();
    const refreshedCommand = findCommand(refreshed);
    return refreshedCommand || !current
      ? { command: refreshedCommand, commands: refreshed }
      : { command: current, commands: params.commands };
  } catch {
    return { command: current, commands: params.commands };
  }
}

export async function reconcilePiRuntimeCommandForSessionDispatch(
  params: Parameters<typeof reconcilePiRuntimeCommandForDispatchWithRetry>[0] & { prepareMissing?: boolean; onCatalogUnavailable?: () => never },
): Promise<{ command: UnifiedCommand | undefined; commands: UnifiedCommand[] }> {
  const initial = await reconcilePiRuntimeCommandForDispatch(params);
  if (params.agentKind !== 'pi' || !params.sessionId) return initial;
  if (params.runtimeCatalogSettled?.()) {
    if (initial.command && isSlashCommandUnavailable(initial.command)) params.onCatalogUnavailable?.();
    return initial;
  }
  const needsRuntime = initial.command !== undefined && (
    isSlashCommandUnavailable(initial.command)
    || (initial.command.kind === 'desktop' && hasShadowedUnavailableSkill(initial.commands, params.commandName))
  );
  if (!needsRuntime && !(params.prepareMissing && !initial.command)) return initial;
  const result = await reconcilePiRuntimeCommandForDispatchWithRetry({ ...params, commands: initial.commands });
  if ((result.command && isSlashCommandUnavailable(result.command))
    || (!params.runtimeCatalogSettled?.() && (!result.command
      || (result.command.kind === 'desktop' && hasShadowedUnavailableSkill(result.commands, params.commandName))))) {
    params.onCatalogUnavailable?.();
  }
  return result;
}

export async function reconcilePiRuntimeCommandForDispatchWithRetry(params: {
  agentKind: AgentKind;
  sessionId?: string;
  commandName: string;
  commands: UnifiedCommand[];
  reload: () => Promise<UnifiedCommand[]>;
  prepareRuntime?: () => Promise<void>;
  retryDelaysMs?: readonly number[];
  sleep?: (delayMs: number) => Promise<void>;
  runtimeCatalogSettled?: () => boolean;
}): Promise<{ command: UnifiedCommand | undefined; commands: UnifiedCommand[] }> {
  if (params.agentKind !== 'pi' || !params.sessionId) {
    return reconcilePiRuntimeCommandForDispatch(params);
  }
  const retryDelaysMs = params.retryDelaysMs ?? PI_RUNTIME_SKILL_RETRY_DELAYS_MS;
  const sleep = params.sleep ?? ((delayMs: number) => new Promise<void>(
    (resolve) => window.setTimeout(resolve, delayMs),
  ));
  const current = params.commands.find(
    (command) => command.name.toLowerCase() === params.commandName.toLowerCase(),
  );
  const mayStillBeLoading = params.prepareRuntime !== undefined
    || (current !== undefined && isSlashCommandUnavailable(current));
  const shouldPrepareRuntime = !current
    || current.kind === 'desktop'
    || isSlashCommandUnavailable(current);
  if (
    params.agentKind === 'pi'
    && params.sessionId
    && params.prepareRuntime
    && shouldPrepareRuntime
  ) {
    await params.prepareRuntime();
  }
  let result = await reconcilePiRuntimeCommandForDispatch(params);
  for (const delayMs of retryDelaysMs) {
    const shouldRetry = result.command === undefined
      ? mayStillBeLoading
      : isSlashCommandUnavailable(result.command)
        || (
          result.command.kind === 'desktop'
          && hasShadowedUnavailableSkill(result.commands, params.commandName)
        );
    if (!shouldRetry || params.runtimeCatalogSettled?.()) return result;
    await sleep(delayMs);
    result = await reconcilePiRuntimeCommandForDispatch({
      ...params,
      commands: result.commands,
    });
  }
  return result;
}

export const DESKTOP_COMMANDS_SUPPORTING_ATTACHMENTS: ReadonlySet<string> = new Set([
  'side',
  'issue',
  'review',
]);

export function desktopCommandSupportsAttachments(name: string): boolean {
  return DESKTOP_COMMANDS_SUPPORTING_ATTACHMENTS.has(name.toLowerCase());
}

export interface DispatchContext {
  sessionId?: string;
  remoteHostId?: string;
  workingDir?: string;
  args?: string;
  deviceId?: string;
}

export type DispatchResult =
  | { outcome: 'forward-to-agent' }
  | { outcome: 'handled-locally'; accepted: boolean; threw?: boolean; error?: unknown };

const SHELL_COMMAND_ACCEPT_WAIT_MS = 300;

export async function dispatchCommand(
  cmd: UnifiedCommand,
  ctx: DispatchContext,
): Promise<DispatchResult> {
  if (cmd.kind === 'desktop') {
    try {
      const execution = window.electronAPI.maker.executeDesktopCommand(cmd.name, {
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx.workingDir ? { workingDir: ctx.workingDir } : {}),
        ...(ctx.args ? { args: ctx.args } : {}),
        ...(ctx.deviceId ? { deviceId: ctx.deviceId } : {}),
        ...(ctx.remoteHostId ? { remoteHostId: ctx.remoteHostId } : {}),
      });
      const result = await (cmd.name === 'cmd'
        ? Promise.race([
            execution,
            new Promise<undefined>((resolve) => { setTimeout(resolve, SHELL_COMMAND_ACCEPT_WAIT_MS); }),
          ])
        : execution);
      return {
        outcome: 'handled-locally',
        accepted: (result as { accepted?: boolean } | null | undefined)?.accepted !== false,
      };
    } catch (err) {
      log.warn(
        `executeDesktopCommand /${cmd.name} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        outcome: 'handled-locally',
        accepted: false,
        threw: true,
        error: err,
      };
    }
  }
  return { outcome: 'forward-to-agent' };
}
