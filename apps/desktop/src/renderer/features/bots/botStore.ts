import { unreadSnapshot } from '@/lib/unreadSnapshot';
import { isManagedBotAvatarUrl } from '../../../shared/botAvatarValue';
import { readCachedBotWelcomeContext } from './botWelcomeContext';
import { getEffectiveLocale } from '@/lib/localePreference';
import { isModelEnabled, getModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import { botInvitationProgress, type BotInvitationProgress } from '../../../shared/botInvitation';
import { useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '../../utils/ipcError';
import { getModel } from '@cindy/model-providers';
import { getDefaultModelForVendor } from '@/lib/modelDefinitions';
import { pickConnectedModelForAgent } from '@/lib/draftModelCalibration';
import { refreshLocalCatalogSnapshot } from '@/lib/localCatalogSnapshot';
import { defaultBotModelChain } from '../../../shared/botDefaultModelChain';
import { getCachedAvailableVendors } from '@/hooks/useAvailableAgents';
import { getCachedProvidersSnapshot } from '@/lib/providersSnapshotStore';
import {
  NEW_BOT_DEFAULT_HARNESS,
} from '../../../shared/botDefaults';
import { getBotLastReadAtMap, seedMissingBotReadState } from './botReadState';
import { registerLoadedBotProfilesReader } from './botSessionOwners';
import { canonicalBotSession } from './botSessionOwners';
export { canonicalBotSession } from './botSessionOwners';
import type { BotGender } from '../../../shared/botGender';
import { BOT_FAILURE_REASONS, type BotFailureReason } from '../../../shared/botFailureReason';
import type { BotCapabilityBaseline } from '../../../shared/botCapabilitySelection';
import { NEW_BOT_DEFAULT_PERMISSIONS, normalizeBotPermissions } from './botCapabilityDefaults';
import {
  BOT_MODEL_CHAIN_MAX,
  normalizeBotHarness,
  normalizeBotModelChain,
  type BotHarness,
  type BotModelRoute,
} from '../../../shared/botModelChain';

export interface BotCapabilities {
  model: string;
  modelOverride?: BotModelOverride | null;
  providerId?: string | null;
  agentDeviceId?: string | null;
  effort: string;
  fastMode: boolean | 'ultrafast';
  harness: BotHarness;
  modelChain: BotModelRoute[];
  modelChainOverride?: BotModelRoute[] | null;
  skillMode: 'inherit' | 'allowlist';
  skillsExcluded: string[];
  toolsetMode: 'inherit' | 'allowlist';
  toolsets: string[];
  mcpMode: 'inherit' | 'allowlist';
  mcpServers: string[];
  mcpServerNames?: Record<string, string>;
  memory: boolean;
  permissions: 'ask' | 'auto' | 'trusted';
  inputHandoff?: boolean;
  allowSchedulerFollow?: boolean;
  projectMode?: boolean;
}

export interface BotModelOverride {
  model: string;
  providerId: string | null;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

export type { BotHarness, BotModelRoute };
export { BOT_MODEL_CHAIN_MAX };

function vendorForHarness(harness: BotCapabilities['harness']): 'cc' | 'codex' | 'pi' {
  return harness === 'claude' ? 'cc' : harness === 'acp' ? 'pi' : harness;
}

function normalizeBotModel(model: unknown, harness: BotCapabilities['harness']): string {
  if (typeof model === 'string' && model.trim()) return model.trim();
  if (harness === 'acp') return 'default';
  return defaultBotModel(vendorForHarness(harness));
}

function normalizeBotModelOverride(
  value: unknown,
  capabilities: Partial<BotCapabilities>,
  harness: BotCapabilities['harness'],
): BotModelOverride | null {
  if (value === null) return null;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.model === 'string' && record.model.trim()) {
      return {
        model: record.model.trim(),
        providerId: typeof record.providerId === 'string' ? record.providerId : null,
        effort: typeof record.effort === 'string' ? record.effort : '',
        fastMode: (record.fastMode === 'ultrafast' ? 'ultrafast' : record.fastMode === true),
      };
    }
  }
  if (typeof capabilities.model === 'string' && capabilities.model.trim()) {
    return {
      model: capabilities.model.trim(),
      providerId: typeof capabilities.providerId === 'string' ? capabilities.providerId : null,
      effort: typeof capabilities.effort === 'string' ? capabilities.effort : '',
      fastMode: (capabilities.fastMode === 'ultrafast' ? 'ultrafast' : capabilities.fastMode === true),
    };
  }
  return getEffectiveBotModelSettings(vendorForHarness(harness), null);
}

function normalizeSkillMode(
  value: unknown,
  configuredSkills: unknown,
): BotCapabilities['skillMode'] {
  if (value === 'inherit' || value === 'allowlist') return value;
  return Array.isArray(configuredSkills) && configuredSkills.length > 0 ? 'allowlist' : 'inherit';
}

function normalizeCapabilityMode(value: unknown): 'inherit' | 'allowlist' {
  return value === 'allowlist' ? 'allowlist' : 'inherit';
}

function normalizeStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      ]
    : [];
}

export interface BotSessionProjection {
  id: string;
  title: string;
  kind: 'chat' | 'worker' | 'history' | 'group' | 'channel' | 'thread' | 'routine';
  updatedAt: number;
  status?: 'active' | 'archived' | 'deleted';
  role?: 'canonical' | 'delegation' | 'history' | 'group' | 'channel' | 'thread' | 'routine';
  groupId?: string;
  threadRoot?: { rootSessionId: string; rootClientId: string };
  threadLinkArchived?: boolean;
  unreadCount?: number;
  unreadMessageIds?: string[];
  unreadMessageTimes?: number[];
  lastMessagePreview?: string | null;
  lastMessageAt?: number | null;
  profileVersion?: number;
  runtimeSnapshot?: {
    profileVersion: number;
    agentKind: 'claude-code' | 'codex' | 'pi';
    status: 'prepared' | 'applied' | 'degraded' | 'failed';
    preparedAt: number;
    appliedAt?: number;
    failedAt?: number;
    failure?: Record<string, unknown>;
    configured: Record<string, unknown>;
    resolved: Record<string, unknown>;
  };
}

export interface BotProfile {
  templateId?: string;
  invitation?: BotInvitationProgress;
  id: string;
  name: string;
  description: string;
  gender?: BotGender;
  identitySource?: string;
  userContextSource?: string;
  avatar: string;
  avatarColor: string;
  enabled: boolean;
  hiddenAt?: number | null;
  pinnedAt?: number | null;
  failureReason?: BotFailureReason | null;
  needsAttention?: boolean;
  status?: import('../../../shared/botLifecycle').BotProfileLifecycleStatus;
  currentVersion?: number;
  skills: string[];
  capabilities: BotCapabilities;
  canonicalSessionId?: string;
  unreadMessageIds?: string[];
  unreadMessageTimes?: number[];
  hasPendingChoice?: boolean;
  homeDir?: string | null;
  lastMessagePreview?: string | null;
  lastMessageAt?: number | null;
  lastMessageRole?: 'user' | 'assistant' | null;
  createdAt: number;
  sessions: BotSessionProjection[];
}

export function canonicalBotSessionId(bot: BotProfile): string | undefined {
  return canonicalBotSession(bot)?.id;
}

function defaultBotModelSettings(vendor: ReturnType<typeof vendorForHarness>): BotModelOverride {
  const providers = getCachedProvidersSnapshot()?.providers ?? [];
  const agent = vendor === 'cc' ? 'claude-code' : vendor;
  const picked = pickConnectedModelForAgent(providers, agent, getDefaultModelForVendor(vendor).id);
  const provider = providers.find((item) => item.id === picked?.providerId);
  const model = provider && picked ? getModel(provider, picked.model, agent) : undefined;
  return { model: picked?.model ?? '', providerId: picked?.providerId ?? null,
    effort: model?.defaultEffort ?? '', fastMode: false };
}

export function defaultBotModel(vendor: ReturnType<typeof vendorForHarness>): string {
  return defaultBotModelSettings(vendor).model;
}

const BOT_GLOBAL_MODEL_KEY = 'cindy.bots.global-model-overrides.v1';
const BOT_GLOBAL_MODEL_CHAIN_KEY = 'cindy.bots.global-model-chain.v2';
type BotModelVendor = ReturnType<typeof vendorForHarness>;
const botModelListeners = new Set<() => void>();
function getDefaultModelInputs() {
  return {
    visibilityVersion: getModelVisibilityVersion(),
    providers: getCachedProvidersSnapshot(),
    availableAgents: getCachedAvailableVendors(),
  };
}

let globalModelChainCache: {
  modelChain: BotModelRoute[];
  defaultInputs: ReturnType<typeof getDefaultModelInputs> | null;
} | null = null;
let globalModelChainCustomized: boolean | null = null;
let modelSettingsQueue: Promise<unknown> = Promise.resolve();

function queueModelSettings<T>(operation: () => Promise<T>): Promise<T> {
  ensureProfileOwner();
  const owner = getDataOwnerGeneration();
  const result = modelSettingsQueue.then(async () => {
    assertCurrentOwner(owner);
    return operation();
  });
  modelSettingsQueue = result.catch(() => undefined);
  return result;
}

export function isBotGlobalModelChainCustomized(): boolean | null {
  ensureProfileOwner();
  return globalModelChainCustomized;
}

function readGlobalModelOverrides(): Partial<Record<BotModelVendor, BotModelOverride>> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(BOT_GLOBAL_MODEL_KEY);
    const value = raw ? (JSON.parse(raw) as unknown) : null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const result: Partial<Record<BotModelVendor, BotModelOverride>> = {};
    for (const vendor of ['cc', 'codex', 'pi'] as const) {
      const item = (value as Record<string, unknown>)[vendor];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      if (typeof record.model !== 'string' || !record.model.trim()) continue;
      result[vendor] = {
        model: record.model.trim(),
        providerId: typeof record.providerId === 'string' ? record.providerId : null,
        effort: typeof record.effort === 'string' ? record.effort : '',
        fastMode: (record.fastMode === 'ultrafast' ? 'ultrafast' : record.fastMode === true),
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function getBotGlobalModelOverride(vendor: BotModelVendor): BotModelOverride | null {
  return readGlobalModelOverrides()[vendor] ?? null;
}

export function getEffectiveBotModelSettings(
  vendor: BotModelVendor,
  override?: BotModelOverride | null,
): BotModelOverride {
  const selected = override ?? getBotGlobalModelOverride(vendor);
  if (selected) return selected;
  return defaultBotModelSettings(vendor);
}

export function setBotGlobalModelOverride(
  vendor: BotModelVendor,
  override: BotModelOverride | null,
): void {
  if (typeof window === 'undefined') return;
  const current = readGlobalModelOverrides();
  if (override) current[vendor] = override;
  else delete current[vendor];
  window.localStorage.setItem(BOT_GLOBAL_MODEL_KEY, JSON.stringify(current));
  for (const listener of botModelListeners) listener();
}

export function subscribeBotGlobalModel(listener: () => void): () => void {
  botModelListeners.add(listener);
  return () => botModelListeners.delete(listener);
}

export function getBotGlobalModelChain(): BotModelRoute[] | null {
  ensureProfileOwner();
  if (!globalModelChainCache) return null;
  const inputs = globalModelChainCache.defaultInputs;
  if (inputs) {
    const current = getDefaultModelInputs();
    if (inputs.providers !== current.providers || inputs.availableAgents !== current.availableAgents
      || inputs.visibilityVersion !== current.visibilityVersion)
      return null;
  }
  return globalModelChainCache.modelChain;
}

function readLegacyBotGlobalModelChain(): BotModelRoute[] | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(BOT_GLOBAL_MODEL_CHAIN_KEY);
    if (!raw) return null;
    const chain = normalizeBotModelChain(JSON.parse(raw) as unknown);
    return chain.length > 0 ? chain : null;
  } catch {
    return null;
  }
}

export function getEffectiveBotModelChain(
  _fallbackHarness: BotHarness = NEW_BOT_DEFAULT_HARNESS,
): BotModelRoute[] {
  const stored = getBotGlobalModelChain();
  if (stored) return stored;
  const providers = getCachedProvidersSnapshot();
  const availableAgents = getCachedAvailableVendors();
  return defaultBotModelChain({ providers: providers?.providers ?? [],
    isModelEnabled,
    providersLoading: !providers, availableAgents: availableAgents ?? new Set(),
    availableAgentsLoaded: availableAgents !== null });
}

function applyGlobalModelChain(
  state: { modelChain: BotModelRoute[]; isCustomized: boolean },
  defaultInputs: ReturnType<typeof getDefaultModelInputs>,
): void {
  const persisted = normalizeBotModelChain(state.modelChain);
  globalModelChainCache = { modelChain: persisted, defaultInputs: state.isCustomized ? null : defaultInputs };
  globalModelChainCustomized = state.isCustomized;
  window.localStorage.removeItem(BOT_GLOBAL_MODEL_CHAIN_KEY);
  projectGlobalModelChain();
  for (const listener of botModelListeners) listener();
  emit();
}

function keepUnchangedProfiles(previous: BotProfile[], next: BotProfile[]): BotProfile[] {
  const previousById = new Map(previous.map((bot) => [bot.id, bot]));
  let changed = next.length !== previous.length;
  const merged = next.map((bot, index) => {
    const old = previousById.get(bot.id);
    const kept = old && JSON.stringify(old) === JSON.stringify(bot) ? old : bot;
    if (kept !== previous[index]) changed = true;
    return kept;
  });
  return changed ? merged : previous;
}

function projectGlobalModelChain(): void {
  if (!globalModelChainCache) return;
  const chain = getEffectiveBotModelChain();
  const primary = chain[0];
  const scalar = primary
    ? (({ modelGroup: _group, ...rest }) => rest)(primary)
    : { model: '', providerId: null, effort: '', fastMode: false };
  profiles = keepUnchangedProfiles(profiles, profiles.map((bot) =>
    bot.capabilities.modelChainOverride === null
      ? {
          ...bot,
          capabilities: {
            ...bot.capabilities,
            ...scalar,
            modelOverride: null,
            modelChain: chain,
            modelChainOverride: null,
          },
        }
      : bot,
  ));
}

export async function setBotGlobalModelChain(chain: BotModelRoute[]): Promise<void> {
  const normalized = normalizeBotModelChain(chain);
  if (normalized.length === 0) throw new Error('Choose at least one Bot model route');
  return queueModelSettings(async () => {
    const owner = getDataOwnerGeneration();
    const api = botsApi();
    if (!api || typeof api.setModelChainSettings !== 'function') {
      throw new Error('Bot model settings are not ready');
    }
    const defaultInputs = getDefaultModelInputs();
    const state = await api.setModelChainSettings({ modelChain: normalized });
    assertCurrentOwner(owner);
    if (normalizeBotModelChain(state.modelChain).length === 0) {
      throw new Error('Bot model settings were not saved');
    }
    applyGlobalModelChain(state, defaultInputs);
  });
}

export function resetBotGlobalModelChain(): Promise<void> {
  return queueModelSettings(async () => {
    const owner = getDataOwnerGeneration();
    const api = botsApi();
    if (!api || typeof api.resetModelChainSettings !== 'function') {
      throw new Error('Bot model settings are not ready');
    }
    const defaultInputs = getDefaultModelInputs();
    const state = await api.resetModelChainSettings();
    assertCurrentOwner(owner);
    applyGlobalModelChain(state, defaultInputs);
  });
}

function defaultCapabilities(
  harness: BotCapabilities['harness'] = NEW_BOT_DEFAULT_HARNESS,
): BotCapabilities {
  const globalChain = getEffectiveBotModelChain(harness);
  const primary = globalChain[0] ?? { harness, model: '', providerId: null, effort: '', fastMode: false };
  const model = primary.model;
  return {
    model,
    modelOverride: null,
    providerId: primary.providerId,
    effort: primary.effort,
    fastMode: model ? primary.fastMode : false,
    harness: primary.harness,
    modelChain: globalChain,
    modelChainOverride: null,
    skillMode: 'allowlist',
    skillsExcluded: [],
    toolsetMode: 'inherit',
    toolsets: [],
    mcpMode: 'inherit',
    mcpServers: [],
    memory: true,
    inputHandoff: true,
    permissions: NEW_BOT_DEFAULT_PERMISSIONS,
  };
}

export interface CreateBotProfileInput {
  creationDraftToken?: string;
  prepareInvitation?: boolean;
  avatarImageBase64?: string;
  name: string;
  description: string;
  identitySource?: string;
  userContextSource?: string;
  gender?: BotGender;
  avatar?: string;
  avatarColor?: string;
  skills?: string[];
  capabilities?: Partial<BotCapabilities>;
  templateId?: string;
  welcomeMessage?: string;
}

let profiles: BotProfile[] = [];
const listeners = new Set<() => void>();
let hydrated = false;
let profileListLoaded = false;
let profileLoadState: 'pending' | 'ready' | 'error' = 'pending';
let profileOwner = getDataOwnerGeneration();
let hydrationGeneration = 0;
const hydrationPromises = new Set<Promise<void>>();
let activeHydration: { owner: ReturnType<typeof getDataOwnerGeneration>; refreshPending: boolean } | null = null;
const profileWriteGenerations = new Map<string, number>();

function ensureProfileOwner(): void {
  if (isDataOwnerGenerationCurrent(profileOwner)) return;
  profileOwner = getDataOwnerGeneration();
  profiles = [];
  profileListLoaded = false;
  profileLoadState = 'pending';
  unreadCounts = {};
  globalModelChainCache = null;
  globalModelChainCustomized = null;
  modelSettingsQueue = Promise.resolve();
  profileWriteGenerations.clear();
  hydrationPromises.clear();
  activeHydration = null;
  hydrationGeneration += 1;
  hydrated = false;
}

function assertCurrentOwner(owner: ReturnType<typeof getDataOwnerGeneration>): void {
  if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Bot data owner changed');
}

function trackHydration(): void {
  if (activeHydration) return;
  const flight = { owner: getDataOwnerGeneration(), refreshPending: false };
  activeHydration = flight;
  const promise = (async () => {
    try {
      do {
        flight.refreshPending = false;
        await hydrateFromDatabase();
      } while (flight.refreshPending && isDataOwnerGenerationCurrent(flight.owner));
    } finally {
      if (activeHydration === flight) activeHydration = null;
    }
  })();
  hydrationPromises.add(promise);
  void promise.then(
    () => hydrationPromises.delete(promise),
    () => hydrationPromises.delete(promise),
  );
}

async function waitForHydration(): Promise<void> {
  while (hydrationPromises.size > 0) {
    await Promise.all([...hydrationPromises]);
  }
}

function emit(): void {
  unreadSnapshot(profiles, profileOwner);
  for (const listener of listeners) listener();
}

function botsApi(): NonNullable<typeof window.electronAPI.localDb>['bots'] | null {
  if (typeof window === 'undefined') return null;
  return window.electronAPI?.localDb?.bots ?? null;
}

export function normalizeDbProfile(value: unknown): BotProfile | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Partial<BotProfile>;
  if (typeof item.id !== 'string' || typeof item.name !== 'string') return null;
  const harness = normalizeBotHarness(item.capabilities?.harness);
  const rawCapabilities = item.capabilities as (BotCapabilities & { tools?: unknown }) | undefined;
  const defaults = defaultCapabilities(harness);
  const modelOverride = normalizeBotModelOverride(
    rawCapabilities?.modelOverride,
    rawCapabilities ?? {},
    harness,
  );
  const followsDefault = rawCapabilities?.modelChainOverride === null || rawCapabilities?.modelOverride === null;
  const resolvedModel = modelOverride ?? (followsDefault
    ? { model: '', providerId: null, effort: '', fastMode: false }
    : harness === 'acp'
      ? {
          model: typeof rawCapabilities?.model === 'string' && rawCapabilities.model.trim() ? rawCapabilities.model.trim() : 'default',
          providerId: typeof rawCapabilities?.providerId === 'string' ? rawCapabilities.providerId : null,
          effort: typeof rawCapabilities?.effort === 'string' ? rawCapabilities.effort : '',
          fastMode: false,
        }
      : getEffectiveBotModelSettings(vendorForHarness(harness), null));
  const modelChain = normalizeBotModelChain(rawCapabilities?.modelChain, followsDefault ? null : {
    harness,
    model: resolvedModel.model || rawCapabilities?.model,
    providerId: resolvedModel.providerId ?? rawCapabilities?.providerId,
    effort: resolvedModel.effort || rawCapabilities?.effort,
    fastMode: resolvedModel.fastMode || (rawCapabilities?.fastMode === 'ultrafast' ? 'ultrafast' : rawCapabilities?.fastMode === true),
  });
  const primaryRoute = modelChain[0];
  const legacyTools = normalizeStringList(rawCapabilities?.tools);
  const toolsets =
    normalizeStringList(rawCapabilities?.toolsets).length > 0
      ? normalizeStringList(rawCapabilities?.toolsets)
      : legacyTools.every((entry) => ['files', 'browser', 'mcp'].includes(entry))
        ? []
        : legacyTools;
  return {
    invitation: botInvitationProgress(item.invitation),
    id: item.id,
    name: item.name,
    description: typeof item.description === 'string' ? item.description : '',
    identitySource: typeof item.identitySource === 'string' ? item.identitySource : '',
    userContextSource: typeof item.userContextSource === 'string' ? item.userContextSource : '',
    ...(item.gender === 'female' || item.gender === 'male' ? { gender: item.gender } : {}),
    templateId: typeof item.templateId === 'string' ? item.templateId : undefined,
    avatar: typeof item.avatar === 'string' ? item.avatar : '🤖',
    avatarColor: typeof item.avatarColor === 'string' ? item.avatarColor : 'violet',
    enabled: item.enabled !== false,
    hiddenAt:
      typeof item.hiddenAt === 'number' && Number.isFinite(item.hiddenAt) ? item.hiddenAt : null,
    pinnedAt:
      typeof item.pinnedAt === 'number' && Number.isFinite(item.pinnedAt) ? item.pinnedAt : null,
    failureReason: BOT_FAILURE_REASONS.includes(item.failureReason as BotFailureReason)
      ? (item.failureReason as BotFailureReason)
      : null,
    needsAttention: item.needsAttention === true,
    status:
      item.status === 'active' ||
      item.status === 'paused' ||
      item.status === 'error' ||
      item.status === 'archived' ||
      item.status === 'deleting'
        ? item.status
        : item.enabled === false
          ? 'paused'
          : 'active',
    currentVersion: typeof item.currentVersion === 'number' ? item.currentVersion : undefined,
    skills: Array.isArray(item.skills)
      ? item.skills.filter((x): x is string => typeof x === 'string')
      : [],
    capabilities: {
      ...defaults,
      ...(item.capabilities ?? {}),
      harness: primaryRoute?.harness ?? harness,
      modelChain,
      modelChainOverride: Array.isArray(rawCapabilities?.modelChainOverride)
        ? normalizeBotModelChain(rawCapabilities.modelChainOverride)
        : rawCapabilities?.modelOverride && typeof rawCapabilities.modelOverride === 'object'
          ? modelChain
          : null,
      providerId:
        primaryRoute?.providerId ??
        (rawCapabilities?.modelOverride === null
          ? resolvedModel.providerId
          : modelOverride
            ? modelOverride.providerId
            : typeof rawCapabilities?.providerId === 'string'
              ? rawCapabilities.providerId
              : rawCapabilities?.providerId === null
                ? null
                : resolvedModel.providerId),
      effort:
        primaryRoute?.effort ||
        (rawCapabilities?.modelOverride === null
          ? resolvedModel.effort
          : modelOverride?.effort
            ? modelOverride.effort
            : typeof rawCapabilities?.effort === 'string' && rawCapabilities.effort
              ? rawCapabilities.effort
              : defaults.effort),
      fastMode:
        primaryRoute?.fastMode ??
        (rawCapabilities?.modelOverride === null
          ? resolvedModel.fastMode
          : modelOverride?.fastMode ?? false),
      permissions: normalizeBotPermissions(rawCapabilities?.permissions),
      skillMode: normalizeSkillMode(item.capabilities?.skillMode, item.skills),
      skillsExcluded: normalizeStringList(rawCapabilities?.skillsExcluded),
      model:
        primaryRoute?.model ||
        resolvedModel.model ||
        normalizeBotModel(item.capabilities?.model, harness),
      modelOverride: rawCapabilities?.modelOverride === null ? null : modelOverride,
      toolsetMode: normalizeCapabilityMode(rawCapabilities?.toolsetMode),
      toolsets,
      mcpMode: normalizeCapabilityMode(rawCapabilities?.mcpMode),
      mcpServers: normalizeStringList(rawCapabilities?.mcpServers),
      ...(rawCapabilities?.mcpServerNames && typeof rawCapabilities.mcpServerNames === 'object' && !Array.isArray(rawCapabilities.mcpServerNames)
        ? { mcpServerNames: Object.fromEntries(Object.entries(rawCapabilities.mcpServerNames as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string')) } : {}),
    },
    hasPendingChoice: item.hasPendingChoice === true,
    unreadMessageTimes: Array.isArray(item.unreadMessageTimes) ? item.unreadMessageTimes : undefined,
    unreadMessageIds: Array.isArray(item.unreadMessageIds) ? item.unreadMessageIds : undefined,
    canonicalSessionId:
      typeof item.canonicalSessionId === 'string' ? item.canonicalSessionId : undefined,
    homeDir: typeof item.homeDir === 'string' && item.homeDir ? item.homeDir : null,
    lastMessagePreview:
      typeof item.lastMessagePreview === 'string' && item.lastMessagePreview
        ? item.lastMessagePreview
        : null,
    lastMessageAt:
      typeof item.lastMessageAt === 'number' && Number.isFinite(item.lastMessageAt)
        ? item.lastMessageAt
        : null,
    lastMessageRole:
      item.lastMessageRole === 'user' || item.lastMessageRole === 'assistant'
        ? item.lastMessageRole
        : null,
    createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
    sessions: Array.isArray(item.sessions)
      ? item.sessions.filter((s): s is BotSessionProjection => !!s && typeof s.id === 'string')
      : [],
  };
}

let unreadCounts: Record<string, number> = {};

function sameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => a[key] === b[key]);
}

function applyUnreadCounts(rows: unknown[]): void {
  const next: Record<string, number> = {};
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const item = row as { id?: unknown; unreadCount?: unknown };
    if (typeof item.id !== 'string') continue;
    const count = item.unreadCount;
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
      next[item.id] = Math.floor(count);
    }
  }
  if (!sameCounts(unreadCounts, next)) unreadCounts = next;
}

export function getBotUnreadCounts(): Record<string, number> {
  ensureProfileOwner();
  return unreadCounts;
}

export function useBotUnreadCounts(): Record<string, number> {
  return useSyncExternalStore(subscribeBotProfiles, getBotUnreadCounts, getBotUnreadCounts);
}

async function hydrateFromDatabase(): Promise<void> {
  const api = botsApi();
  if (!api || typeof api.list !== 'function' || hydrated) return;
  hydrated = true;
  const owner = getDataOwnerGeneration();
  const generation = ++hydrationGeneration;
  const isCurrent = () => isDataOwnerGenerationCurrent(owner) && generation === hydrationGeneration;
  profileLoadState = 'pending';
  emit();
  try {
    if (typeof api.getModelChainSettings === 'function') {
      try {
        await queueModelSettings(async () => {
          if (!isCurrent()) return;
          const defaultInputs = getDefaultModelInputs();
          let state = await api.getModelChainSettings();
          if (!isCurrent()) return;
          const legacy = readLegacyBotGlobalModelChain();
          if (!state.isCustomized && legacy && typeof api.setModelChainSettings === 'function') {
            state = await api.setModelChainSettings({ modelChain: legacy });
            if (!isCurrent()) return;
          }
          applyGlobalModelChain(state, defaultInputs);
        });
      } catch {
      }
    }
    if (!isCurrent()) return;
    const rows = await api.list({ lastReadAtByBotId: getBotLastReadAtMap(), welcomeContext: readCachedBotWelcomeContext(), locale: getEffectiveLocale() });
    if (!isCurrent()) return;
    const dbProfiles = rows.map(normalizeDbProfile).filter((item): item is BotProfile => !!item);
    const previous = profiles;
    profiles = dbProfiles;
    profileListLoaded = true;
    profileLoadState = 'ready';
    projectGlobalModelChain();
    profiles = keepUnchangedProfiles(previous, profiles);
    applyUnreadCounts(rows);
    seedMissingBotReadState(profiles.map((bot) => bot.id));
    emit();
  } catch {
    if (isCurrent()) {
      hydrated = false;
      profileLoadState = 'error';
      emit();
    }
  }
}

export function refreshBotProfiles(): void {
  ensureProfileOwner();
  emit();
  hydrated = false;
  if (activeHydration) {
    activeHydration.refreshPending = true;
    hydrationGeneration += 1;
    return;
  }
  trackHydration();
}

export async function ensureBotProfilesLoaded(refresh = false): Promise<BotProfile[]> {
  ensureProfileOwner();
  if (refresh) refreshBotProfiles();
  else if (!profileListLoaded && !hydrated) trackHydration();
  await waitForHydration();
  return getBotProfiles();
}

export async function chooseBotAvatar(botId: string, avatarImageBase64?: string, expectedAvatar?: string): Promise<BotProfile | null> {
  const api = botsApi();
  if (!api) throw new Error('Bot storage is not ready');
  const owner = getDataOwnerGeneration();
  const result = await api.chooseAvatar({
    botId,
    ...(avatarImageBase64 !== undefined ? { avatarImageBase64 } : {}),
    ...(expectedAvatar !== undefined ? { expectedAvatar } : {}),
  });
  assertCurrentOwner(owner);
  if (result.canceled) return null;
  const next = normalizeDbProfile(result.profile);
  if (!next) throw new Error('Bot avatar update returned invalid data');
  profiles = profiles.map((bot) => (bot.id === botId ? next : bot));
  emit();
  return next;
}

export async function runBotLifecycleAction(
  request: import('../../../shared/botLifecycle').BotLifecycleActionRequest,
): Promise<import('../../../shared/botLifecycle').BotLifecycleActionResult> {
  const owner = getDataOwnerGeneration();
  if (request.action === 'delete') await waitForHydration();
  assertCurrentOwner(owner);
  const result = await window.electronAPI.maker.runBotLifecycleAction(request);
  assertCurrentOwner(owner);
  const api = botsApi();
  if (result.status === 'deleted') {
    profiles = profiles.filter((bot) => bot.id !== request.botId);
    emit();
    return result;
  }
  if (api) {
    const refreshed = normalizeDbProfile(await api.get(request.botId));
    assertCurrentOwner(owner);
    if (refreshed) {
      profiles = profiles.map((bot) => (bot.id === request.botId ? refreshed : bot));
      emit();
    }
  }
  return result;
}

export function useBotProfilesLoadState(): typeof profileLoadState {
  const snapshot = () => {
    ensureProfileOwner();
    return profileLoadState;
  };
  return useSyncExternalStore(subscribeBotProfiles, snapshot, snapshot);
}

export function hasLoadedBotProfiles(): boolean {
  ensureProfileOwner();
  return profileListLoaded;
}

export function getBotProfiles(): BotProfile[] {
  ensureProfileOwner();
  return profiles;
}
registerLoadedBotProfilesReader(() => (hasLoadedBotProfiles() ? getBotProfiles() : null));

export function subscribeBotProfiles(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBotProfiles(): BotProfile[] {
  return useSyncExternalStore(subscribeBotProfiles, getBotProfiles, getBotProfiles);
}

export function addBotProfile(input: CreateBotProfileInput): BotProfile {
  ensureProfileOwner();
  const now = Date.now();
  const requested = input.capabilities ?? {};
  const defaults = defaultCapabilities();
  const explicitChain = Array.isArray(requested.modelChainOverride)
    ? normalizeBotModelChain(requested.modelChainOverride)
    : requested.modelOverride && typeof requested.modelOverride === 'object'
      ? normalizeBotModelChain(requested.modelChain, {
          harness: requested.harness,
          ...requested.modelOverride,
        })
      : [];
  const explicitPrimary = explicitChain[0] ?? null;
  const defaultPrimary = defaults.modelChain[0]!;
  const capabilities = {
    ...defaults,
    ...requested,
    ...(explicitPrimary
      ? {
          ...explicitPrimary,
          modelChain: explicitChain,
          modelChainOverride: explicitChain,
        }
      : {
          ...defaultPrimary,
          modelOverride: null,
          modelChain: defaults.modelChain,
          modelChainOverride: null,
        }),
  };
  const bot: BotProfile = {
    id: `bot_${now}_${crypto.randomUUID()}`,
    templateId: input.templateId,
    name: input.name.trim() || 'New Bot',
    description: input.description.trim(),
    identitySource: input.identitySource?.trim() || undefined,
    userContextSource: input.userContextSource?.trim() ?? '',
    ...(input.gender ? { gender: input.gender } : {}),
    avatar: input.avatar?.trim() || '🤖',
    avatarColor: input.avatarColor?.trim() || 'violet',
    enabled: true,
    skills: normalizeStringList(input.skills),
    capabilities,
    createdAt: now,
    sessions: [],
  };
  profiles = [bot, ...profiles];
  emit();
  return bot;
}

export class BotModelSelectionRequiredError extends Error {}

export async function addBotProfileAndWait(input: CreateBotProfileInput): Promise<BotProfile> {
  const owner = getDataOwnerGeneration();
  const welcomeContext = input.prepareInvitation || input.welcomeMessage ? readCachedBotWelcomeContext() : undefined;
  const locale = input.prepareInvitation || input.welcomeMessage ? getEffectiveLocale() : undefined;
  const harness = normalizeBotHarness(input.capabilities?.harness ?? NEW_BOT_DEFAULT_HARNESS);
  const needsPiDefault = harness === 'pi' && input.capabilities?.model === undefined;
  if (needsPiDefault && getCachedProvidersSnapshot() === null && typeof window !== 'undefined') {
    await refreshLocalCatalogSnapshot();
  }
  const settingsApi = botsApi();
  if (settingsApi?.getModelChainSettings) {
    await queueModelSettings(async () => {
      const defaultInputs = getDefaultModelInputs();
      const state = await settingsApi.getModelChainSettings();
      assertCurrentOwner(owner);
      applyGlobalModelChain(state, defaultInputs);
    });
  }
  assertCurrentOwner(owner);
  const requested = input.capabilities;
  const explicit = normalizeBotModelChain(requested?.modelChainOverride, requested?.modelOverride
    ? { harness: requested.harness, ...requested.modelOverride } : null);
  if (!explicit.length && !getEffectiveBotModelChain().length) {
    throw new BotModelSelectionRequiredError();
  }
  const bot = addBotProfile(input);
  const api = botsApi();
  if (!api) return bot;
  try {
    const created = normalizeDbProfile(
      await api.create({
        id: bot.id,
        name: bot.name,
        description: bot.description,
        avatar: bot.avatar,
        ...(input.avatarImageBase64 ? { avatarImageBase64: input.avatarImageBase64 } : {}),
        avatarColor: bot.avatarColor,
        skills: bot.skills,
        capabilities: bot.capabilities,
        identitySource: bot.identitySource ?? '',
        userContextSource: bot.userContextSource ?? '',
        ...(bot.gender ? { gender: bot.gender } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.creationDraftToken ? { creationDraftToken: input.creationDraftToken } : {}),
        ...(input.prepareInvitation ? { prepareInvitation: true } : {}),
        ...(welcomeContext ? { welcomeContext } : {}),
        ...(locale ? { locale } : {}),
        ...(input.welcomeMessage ? { welcomeMessage: input.welcomeMessage } : {}),
      }),
    );
    assertCurrentOwner(owner);
    if (!created) throw new Error('Bot profile create returned an invalid profile');
    profiles = [...profiles.filter((item) => item.id !== bot.id && item.id !== created.id), created];
    emit();
    return created;
  } catch (error) {
    assertCurrentOwner(owner);
    profiles = profiles.filter((item) => item.id !== bot.id);
    emit();
    throw error;
  }
}

export type BotProfileUpdatePatch = Partial<
  Pick<
    BotProfile,
    | 'name'
    | 'description'
    | 'identitySource'
    | 'userContextSource'
    | 'avatar'
    | 'avatarColor'
    | 'enabled'
    | 'skills'
    | 'canonicalSessionId'
    | 'sessions'
  >
> & {
  avatarUploadToken?: string;
  acceptModelSelection?: boolean;
  capabilities?: Partial<BotCapabilities>;
  capabilityBaseline?: BotCapabilityBaseline;
};

export function updateBotProfile(id: string, patch: BotProfileUpdatePatch): Promise<BotProfile> {
  ensureProfileOwner();
  const before = profiles.find((bot) => bot.id === id);
  if (!before) return Promise.reject(new Error('Bot not found'));
  const { avatarUploadToken, capabilityBaseline, acceptModelSelection, ...profilePatch } = patch;
  if (acceptModelSelection && !before.currentVersion) return Promise.reject(new Error('Bot profile version is unavailable'));
  const generation = (profileWriteGenerations.get(id) ?? 0) + 1;
  profileWriteGenerations.set(id, generation);
  const owner = getDataOwnerGeneration();
  const isLatestWrite = () => isDataOwnerGenerationCurrent(owner)
    && profileWriteGenerations.get(id) === generation;
  const applyPatch = (bot: BotProfile): BotProfile => ({
    ...bot, ...profilePatch,
    capabilities: { ...bot.capabilities, ...profilePatch.capabilities },
  });
  profiles = profiles.map((bot) => (bot.id === id ? applyPatch(bot) : bot));
  emit();
  const optimistic = profiles.find((bot) => bot.id === id) ?? applyPatch(before);
  const api = botsApi();
  if (!api) return Promise.resolve(optimistic);
  return api
    .update({
      id,
      ...profilePatch,
      ...(acceptModelSelection ? { acceptSavedModelSelectionVersion: before.currentVersion } : {}),
      ...(capabilityBaseline ? { capabilityBaseline } : {}),
      ...(avatarUploadToken ? { avatarUploadToken } : {}),
      ...(profilePatch.avatar !== undefined || avatarUploadToken
        ? { expectedAvatar: before.avatar }
        : {}),
      identitySource: profilePatch.identitySource,
    })
    .then((value) => {
      assertCurrentOwner(owner);
      const next = normalizeDbProfile(value);
      if (!next) throw new Error('Bot profile update returned invalid data');
      if (!isLatestWrite()) return next;
      profiles = profiles.map((bot) => (bot.id === id ? next : bot));
      emit();
      return next;
    })
    .catch(async (error) => {
      if (isLatestWrite()) {
        let rollback = before;
        if (acceptModelSelection && extractIpcError(error)?.code === 'PRECONDITION_FAILED') {
          const latest = normalizeDbProfile(await api.get(id).catch(() => null));
          if (latest) rollback = latest;
        }
        if (isLatestWrite()) {
          profiles = profiles.map((bot) => (bot.id === id ? rollback : bot));
          emit();
        }
      }
      throw error;
    });
}

async function setBotRosterFlag(
  id: string,
  flag: 'hidden' | 'pinned',
  value: boolean,
): Promise<BotProfile> {
  const api = botsApi();
  if (!api) throw new Error('Bot storage is not ready');
  const owner = getDataOwnerGeneration();
  const next = normalizeDbProfile(await api.update({ id, [flag]: value }));
  assertCurrentOwner(owner);
  if (!next) throw new Error('Bot profile update returned invalid data');
  profiles = profiles.map((bot) => (bot.id === id ? next : bot));
  emit();
  return next;
}

export function setBotHidden(id: string, hidden: boolean): Promise<BotProfile> {
  return setBotRosterFlag(id, 'hidden', hidden);
}

export function setBotPinned(id: string, pinned: boolean): Promise<BotProfile> {
  return setBotRosterFlag(id, 'pinned', pinned);
}

function duplicateBotName(sourceName: string): string {
  const names = new Set(profiles.map((bot) => bot.name.trim().toLocaleLowerCase()));
  for (let number = 2; number < 100; number += 1) {
    const suffix = `-${number}`;
    const candidate = `${sourceName.slice(0, Math.max(1, 200 - suffix.length))}${suffix}`;
    if (!names.has(candidate.toLocaleLowerCase())) return candidate;
  }
  throw new Error('No free name for the duplicate Bot');
}

export async function duplicateBotProfile(id: string): Promise<BotProfile> {
  const source = profiles.find((bot) => bot.id === id);
  if (!source) throw new Error('Bot not found');
  if (source.templateId === 'cindy') return source;
  const owner = getDataOwnerGeneration();
  const avatarImage = isManagedBotAvatarUrl(source.avatar)
    ? await window.electronAPI.readCachedImageAsBase64({ url: source.avatar })
    : undefined;
  assertCurrentOwner(owner);
  if (avatarImage && !avatarImage.base64) throw new Error('Could not read buddy avatar');
  return addBotProfileAndWait({
    name: duplicateBotName(source.name),
    description: source.description,
    identitySource: source.identitySource,
    userContextSource: source.userContextSource,
    ...(source.gender ? { gender: source.gender } : {}),
    avatar: source.avatar,
    ...(avatarImage ? { avatarImageBase64: avatarImage.base64 } : {}),
    avatarColor: source.avatarColor,
    skills: [...source.skills],
    capabilities: {
      ...source.capabilities,
      skillsExcluded: [...source.capabilities.skillsExcluded],
      toolsets: [...source.capabilities.toolsets],
      mcpServers: [...source.capabilities.mcpServers],
    },
  });
}

export function setCanonicalBotSession(
  botId: string,
  session: Pick<BotSessionProjection, 'id' | 'title' | 'updatedAt'>,
): void {
  profiles = profiles.map((bot) => {
    if (bot.id !== botId) return bot;
    const previousId = canonicalBotSessionId(bot);
    const current = bot.sessions.find((item) => item.id === session.id);
    if (
      previousId === session.id &&
      current?.kind === 'chat' &&
      current.status === 'active' &&
      current.title === session.title
    ) {
      return bot;
    }
    const history = bot.sessions
      .filter((item) => item.id !== session.id)
      .map((item) =>
        item.id === previousId
          ? { ...item, kind: 'history' as const, status: 'archived' as const }
          : item,
      );
    return {
      ...bot,
      canonicalSessionId: session.id,
      sessions: [
        {
          id: session.id,
          title: session.title,
          kind: 'chat' as const,
          updatedAt: session.updatedAt,
          status: 'active' as const,
          role: 'canonical' as const,
        },
        ...history,
      ],
    };
  });
  emit();
}

export function removeBotProfile(id: string): void {
  profiles = profiles.filter((bot) => bot.id !== id);
  emit();
}

export async function retryBotInvitation(id: string): Promise<void> {
  await botsApi()?.retryInvitation(id);
  refreshBotProfiles();
}
