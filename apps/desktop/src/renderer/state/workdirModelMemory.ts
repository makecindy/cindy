import { isSelectableVendor } from '@/lib/agentVendors';
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { Effort } from '@/lib/userPreferences.types';
import { attachedSourceRouteForPluginEngine } from '@/features/model-groups/sourceRouteProviders';
import {
  findModelGroupRoute,
  sanitizeModelGroupSelection,
  type ModelGroupSelection,
  type ModelGroupsConfig,
} from '../../shared/modelGroups';
import {
  isPluginEngineEffort,
  pluginEngineKeyFromProviderId,
  type PluginEngineEffort,
} from '../../shared/pluginEngines';
import {
  normalizeWorkingDirForProjectSettings,
  workingDirComparisonKey,
} from '../../shared/workingDir';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../shared/agentKindConversion';
import { connectedProvidersForAgent, getModel, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';
import type { NewMakerDraft } from './newMakerDraft';

const STORAGE_KEY = 'xdt:workdirModelMemory:v1';
const WORKDIR_SLOT_LIMIT = 100;

export interface WorkdirBuiltinChoiceFields {
  vendor: MakerVendor;
  model: string;
  providerId: string | null;
  effort?: Effort;
  fastMode?: boolean | 'ultrafast';
  favoriteUid?: string | null;
}

export interface WorkdirPluginEngineChoice {
  providerId: string;
  modelId: string;
  effort?: PluginEngineEffort;
  fastMode?: boolean | 'ultrafast';
}

export type WorkdirModelChoice =
  | ({ kind: 'builtin' } & WorkdirBuiltinChoiceFields)
  | {
      kind: 'model-group';
      modelGroup: ModelGroupSelection;
      pluginEngine?: WorkdirPluginEngineChoice;
      builtin?: WorkdirBuiltinChoiceFields;
    }
  | {
      kind: 'plugin-model';
      pluginModel: { pluginId: string; modelId: string };
    }
  | {
      kind: 'plugin-engine';
      pluginEngine: WorkdirPluginEngineChoice;
    };

export type WorkdirModelSelectability = 'selectable' | 'loading' | 'unavailable';

export interface WorkdirModelSelectabilityContext {
  providers: readonly ProviderView[];
  providersLoaded?: boolean;
  availableVendors: ReadonlySet<MakerVendor> | readonly MakerVendor[];
  availableAgentsLoaded: boolean;
  modelGroupsAllowed: boolean;
  modelGroupsLoaded?: boolean;
  modelGroupsConfig: ModelGroupsConfig;
  pluginModelsAllowed: boolean;
  pluginModelsLoaded?: boolean;
  pluginModels: ReadonlyArray<{ pluginId: string; id: string }>;
  pluginEnginesAllowed: boolean;
  pluginEnginesLoaded?: boolean;
  pluginEngines: ReadonlyArray<{
    providerId: string;
    deviceId?: string | null;
    availability: { state: string };
    models?: ReadonlyArray<{ id: string }>;
  }>;
}

interface StoredSlot {
  choice: WorkdirModelChoice;
  updatedAt: number;
}

let activeDataOwnerId: string | null = null;
let lastWrittenAt = 0;
const fallbackSlots = new Map<string, StoredSlot>();
const listeners = new Set<() => void>();

function normalizeOwnerId(ownerId: string | null | undefined): string | null {
  return typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
}

function slotPrefix(ownerId: string | null = activeDataOwnerId): string {
  return ownerId
    ? `${STORAGE_KEY}:owner:${encodeURIComponent(ownerId)}:dir:`
    : `${STORAGE_KEY}:anon:dir:`;
}

function fullSlotKey(
  workingDir: string,
  remoteHostId: string | null | undefined,
  ownerId: string | null = activeDataOwnerId,
): string | null {
  const key = normalizeWorkdirMemoryKey(workingDir);
  if (!key) return null;
  const encodedKey = encodeURIComponent(key);
  const hostId = typeof remoteHostId === 'string' ? remoteHostId.trim() : '';
  return hostId
    ? `${slotPrefix(ownerId)}ssh:${encodeURIComponent(hostId)}:dir:${encodedKey}`
    : `${slotPrefix(ownerId)}${encodedKey}`;
}

export function workdirModelSlotStorageKey(
  workingDir: string,
  ownerId: string | null = activeDataOwnerId,
  remoteHostId?: string | null,
): string | null {
  return fullSlotKey(workingDir, remoteHostId, normalizeOwnerId(ownerId));
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function normalizeWorkdirMemoryKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const collapsed = normalizeWorkingDirForProjectSettings(raw);
  if (collapsed == null) return null;
  return workingDirComparisonKey(collapsed, { windows: true });
}

function sanitizeBuiltinFields(raw: unknown): WorkdirBuiltinChoiceFields | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isSelectableVendor(r.vendor)) return null;
  if (typeof r.model !== 'string' || !r.model.trim() || r.model.length > 256) return null;
  const providerId =
    r.providerId === null || r.providerId === undefined
      ? null
      : typeof r.providerId === 'string' && r.providerId.trim().length > 0 && r.providerId.length <= 512
        ? r.providerId
        : undefined;
  if (providerId === undefined) return null;
  const effort =
    typeof r.effort === 'string' && r.effort.trim().length > 0 && r.effort.length <= 64
      ? (r.effort as Effort)
      : undefined;
  const fastMode =
    r.fastMode === 'ultrafast'
      ? ('ultrafast' as const)
      : typeof r.fastMode === 'boolean'
        ? r.fastMode
        : undefined;
  const favoriteUid =
    r.favoriteUid === null || r.favoriteUid === undefined
      ? null
      : typeof r.favoriteUid === 'string' && r.favoriteUid.length > 0 && r.favoriteUid.length <= 256
        ? r.favoriteUid
        : null;
  return {
    vendor: r.vendor,
    model: r.model,
    providerId,
    ...(effort !== undefined ? { effort } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(favoriteUid ? { favoriteUid } : {}),
  };
}

function sanitizePluginEngineFields(raw: unknown): WorkdirPluginEngineChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const pe = raw as { providerId?: unknown; modelId?: unknown; effort?: unknown; fastMode?: unknown };
  if (
    typeof pe.providerId !== 'string' ||
    pe.providerId.length > 512 ||
    !pluginEngineKeyFromProviderId(pe.providerId) ||
    typeof pe.modelId !== 'string' ||
    !pe.modelId.trim() ||
    pe.modelId.length > 256
  ) {
    return null;
  }
  return {
    providerId: pe.providerId,
    modelId: pe.modelId,
    ...(isPluginEngineEffort(pe.effort) ? { effort: pe.effort } : {}),
    ...(pe.fastMode === true || pe.fastMode === 'ultrafast' ? { fastMode: pe.fastMode } : {}),
  };
}

function sanitizeChoice(raw: unknown): WorkdirModelChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'builtin') {
    const builtin = sanitizeBuiltinFields(r);
    return builtin ? { kind: 'builtin', ...builtin } : null;
  }
  if (r.kind === 'model-group') {
    const modelGroup = sanitizeModelGroupSelection(r.modelGroup);
    if (!modelGroup || modelGroup.deviceId) return null;
    const pluginEngine =
      r.pluginEngine !== undefined ? sanitizePluginEngineFields(r.pluginEngine) : null;
    const builtin =
      !pluginEngine && r.builtin !== undefined ? sanitizeBuiltinFields(r.builtin) : null;
    return {
      kind: 'model-group',
      modelGroup,
      ...(pluginEngine ? { pluginEngine } : {}),
      ...(builtin ? { builtin } : {}),
    };
  }
  if (r.kind === 'plugin-model') {
    const pm = r.pluginModel as { pluginId?: unknown; modelId?: unknown } | null | undefined;
    if (
      !pm ||
      typeof pm !== 'object' ||
      typeof pm.pluginId !== 'string' ||
      !pm.pluginId.trim() ||
      pm.pluginId.length > 256 ||
      typeof pm.modelId !== 'string' ||
      !pm.modelId.trim() ||
      pm.modelId.length > 256
    ) {
      return null;
    }
    return { kind: 'plugin-model', pluginModel: { pluginId: pm.pluginId, modelId: pm.modelId } };
  }
  if (r.kind === 'plugin-engine') {
    const pluginEngine = sanitizePluginEngineFields(r.pluginEngine);
    return pluginEngine ? { kind: 'plugin-engine', pluginEngine } : null;
  }
  return null;
}

function sanitizeStoredSlot(raw: unknown): StoredSlot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { choice?: unknown; updatedAt?: unknown };
  const choice = sanitizeChoice(r.choice);
  if (!choice) return null;
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) && r.updatedAt >= 0
      ? r.updatedAt
      : 0;
  return { choice, updatedAt };
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function listStorageKeysWithPrefix(storage: Storage, prefix: string): string[] {
  const keys: string[] = [];
  if (typeof storage.length === 'number' && typeof storage.key === 'function') {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix)) keys.push(k);
    }
    return keys;
  }
  for (const k of Object.keys(storage)) {
    if (k.startsWith(prefix)) keys.push(k);
  }
  return keys;
}

type StorageSlotRead =
  | { status: 'ok'; slot: StoredSlot }
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'error' };

function readSlotFromStorageWithStatus(storage: Storage, fullKey: string): StorageSlotRead {
  let raw: string | null;
  try {
    raw = storage.getItem(fullKey);
  } catch {
    return { status: 'error' };
  }
  if (raw === null) return { status: 'missing' };
  try {
    const slot = sanitizeStoredSlot(JSON.parse(raw));
    return slot ? { status: 'ok', slot } : { status: 'corrupt' };
  } catch {
    return { status: 'corrupt' };
  }
}

function nextMonotonicTimestamp(existingMax = 0): number {
  const now = Math.max(Date.now(), lastWrittenAt + 1, existingMax + 1);
  lastWrittenAt = now;
  return now;
}

function enforceStorageLruCap(storage: Storage, prefix: string): void {
  const keys = listStorageKeysWithPrefix(storage, prefix);
  const activeEntries: Array<{ key: string; updatedAt: number }> = [];
  const corruptKeys: string[] = [];

  for (const key of keys) {
    const read = readSlotFromStorageWithStatus(storage, key);
    if (read.status === 'error' || read.status === 'missing') {
      continue;
    }
    if (read.status === 'corrupt') {
      corruptKeys.push(key);
    } else {
      activeEntries.push({ key, updatedAt: read.slot.updatedAt });
    }
  }

  for (const key of corruptKeys) {
    try {
      storage.removeItem(key);
    } catch {
    }
  }

  if (activeEntries.length <= WORKDIR_SLOT_LIMIT) return;
  activeEntries.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const stale of activeEntries.slice(WORKDIR_SLOT_LIMIT)) {
    try {
      storage.removeItem(stale.key);
    } catch {
    }
  }
}

function enforceFallbackLruCap(prefix: string): void {
  const entries: Array<[string, StoredSlot]> = [];
  for (const entry of fallbackSlots.entries()) {
    if (entry[0].startsWith(prefix)) entries.push(entry);
  }
  if (entries.length <= WORKDIR_SLOT_LIMIT) return;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  for (const [staleKey] of entries.slice(WORKDIR_SLOT_LIMIT)) {
    fallbackSlots.delete(staleKey);
  }
}

export function getWorkdirModelChoice(
  workingDir: string | null | undefined,
  options?: { remoteHostId?: string | null },
): WorkdirModelChoice | null {
  const fullKey = workingDir
    ? fullSlotKey(workingDir, options?.remoteHostId)
    : null;
  if (!fullKey) return null;
  const storage = getLocalStorage();
  if (storage) {
    const read = readSlotFromStorageWithStatus(storage, fullKey);
    return read.status === 'ok' ? read.slot.choice : null;
  }
  return fallbackSlots.get(fullKey)?.choice ?? null;
}

export function setWorkdirModelChoice(
  workingDir: string | null | undefined,
  choice: WorkdirModelChoice | null,
  options?: { ownerId?: string | null; remoteHostId?: string | null },
): void {
  if (options && 'ownerId' in options) {
    const expectedOwner = normalizeOwnerId(options.ownerId);
    if (expectedOwner !== activeDataOwnerId) return;
  }
  if (!workingDir) return;
  const prefix = slotPrefix();
  const fullKey = fullSlotKey(workingDir, options?.remoteHostId);
  if (!fullKey) return;
  const storage = getLocalStorage();

  if (choice === null) {
    if (storage) {
      try {
        storage.removeItem(fullKey);
        emit();
      } catch {
      }
      return;
    }
    if (fallbackSlots.delete(fullKey)) emit();
    return;
  }

  const sanitized = sanitizeChoice(choice);
  if (!sanitized) return;

  const existing = storage
    ? (() => {
        const read = readSlotFromStorageWithStatus(storage, fullKey);
        return read.status === 'ok' ? read.slot : null;
      })()
    : (fallbackSlots.get(fullKey) ?? null);
  const updatedAt = nextMonotonicTimestamp(existing?.updatedAt ?? 0);
  const nextSlot: StoredSlot = { choice: sanitized, updatedAt };

  if (storage) {
    try {
      storage.setItem(fullKey, JSON.stringify(nextSlot));
    } catch {
      return;
    }
    try {
      enforceStorageLruCap(storage, prefix);
    } catch {
    }
    emit();
    return;
  }

  fallbackSlots.set(fullKey, nextSlot);
  enforceFallbackLruCap(prefix);
  emit();
}

export function isWorkdirBuiltinChoiceSelectable(
  builtin: WorkdirBuiltinChoiceFields,
  context: Pick<
    WorkdirModelSelectabilityContext,
    'providers' | 'availableVendors' | 'availableAgentsLoaded'
  >,
): boolean {
  if (!isSelectableVendor(builtin.vendor)) return false;
  const vendorAvailable = Array.isArray(context.availableVendors)
    ? context.availableVendors.includes(builtin.vendor)
    : (context.availableVendors as ReadonlySet<MakerVendor>).has(builtin.vendor);
  if (context.availableAgentsLoaded && !vendorAvailable) {
    return false;
  }
  const agentKind = dbToMakerAgentKind(normalizeDbAgentKind(builtin.vendor));
  const usableProviders = connectedProvidersForAgent([...context.providers], agentKind).filter(
    (provider) => !provider.modelDiscoveryFailure,
  );
  if (builtin.providerId) {
    const provider = usableProviders.find((item) => item.id === builtin.providerId);
    if (!provider) return false;
    const model = getModel(provider, builtin.model, agentKind);
    if (!model) return false;
    return isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' });
  }
  return usableProviders.some((provider) => {
    const model = getModel(provider, builtin.model, agentKind);
    return Boolean(model && isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }));
  });
}

export function isWorkdirPluginEngineChoiceSelectable(
  pluginEngine: WorkdirPluginEngineChoice,
  context: Pick<WorkdirModelSelectabilityContext, 'pluginEnginesAllowed' | 'pluginEngines'>,
): boolean {
  if (!context.pluginEnginesAllowed) return false;
  const engine = context.pluginEngines.find(
    (item) =>
      !item.deviceId &&
      item.providerId === pluginEngine.providerId &&
      item.availability.state === 'available',
  );
  if (!engine) return false;
  if (engine.models && engine.models.length > 0) {
    return engine.models.some((model) => model.id === pluginEngine.modelId);
  }
  return true;
}

export function evaluateWorkdirModelChoiceSelectability(
  choice: WorkdirModelChoice,
  context: WorkdirModelSelectabilityContext,
): WorkdirModelSelectability {
  const providersLoaded = context.providersLoaded ?? true;
  const modelGroupsLoaded = context.modelGroupsLoaded ?? true;
  const pluginModelsLoaded = context.pluginModelsLoaded ?? true;
  const pluginEnginesLoaded = context.pluginEnginesLoaded ?? true;

  if (choice.kind === 'builtin') {
    if (!isSelectableVendor(choice.vendor)) return 'unavailable';
    const vendorAvailable = Array.isArray(context.availableVendors)
      ? context.availableVendors.includes(choice.vendor)
      : (context.availableVendors as ReadonlySet<MakerVendor>).has(choice.vendor);
    if (context.availableAgentsLoaded && !vendorAvailable) return 'unavailable';
    if (isWorkdirBuiltinChoiceSelectable(choice, context)) {
      return context.availableAgentsLoaded ? 'selectable' : 'loading';
    }
    if (!providersLoaded || !context.availableAgentsLoaded) return 'loading';
    return 'unavailable';
  }

  if (choice.kind === 'model-group') {
    if (!context.modelGroupsAllowed || choice.modelGroup.deviceId) return 'unavailable';
    const route = findModelGroupRoute(context.modelGroupsConfig, choice.modelGroup);
    if (!route) {
      return modelGroupsLoaded ? 'unavailable' : 'loading';
    }
    if (choice.pluginEngine && context.pluginEnginesAllowed) {
      const stillAttached = Boolean(
        attachedSourceRouteForPluginEngine(context.modelGroupsConfig, choice.modelGroup, {
          providerId: choice.pluginEngine.providerId,
          modelId: choice.pluginEngine.modelId,
          deviceId: null,
        }),
      );
      if (stillAttached && !isWorkdirPluginEngineChoiceSelectable(choice.pluginEngine, context) && !pluginEnginesLoaded) {
        return 'loading';
      }
    }
    if (choice.builtin && !isWorkdirBuiltinChoiceSelectable(choice.builtin, context) && (!providersLoaded || !context.availableAgentsLoaded)) {
      return 'loading';
    }
    return 'selectable';
  }

  if (choice.kind === 'plugin-model') {
    if (!context.pluginModelsAllowed) return 'unavailable';
    const found = context.pluginModels.some(
      (model) =>
        model.pluginId === choice.pluginModel.pluginId && model.id === choice.pluginModel.modelId,
    );
    if (found) return 'selectable';
    return pluginModelsLoaded ? 'unavailable' : 'loading';
  }

  if (choice.kind === 'plugin-engine') {
    if (!context.pluginEnginesAllowed) return 'unavailable';
    if (isWorkdirPluginEngineChoiceSelectable(choice.pluginEngine, context)) {
      return 'selectable';
    }
    return pluginEnginesLoaded ? 'unavailable' : 'loading';
  }

  return 'unavailable';
}

export function isWorkdirModelChoiceSelectable(
  choice: WorkdirModelChoice,
  context: WorkdirModelSelectabilityContext,
): boolean {
  return evaluateWorkdirModelChoiceSelectability(choice, context) === 'selectable';
}

export function formatWorkdirModelCueSignature(input: {
  pluginEngine?: { providerId: string; deviceId?: string | null; modelId: string; effort?: string | null; fastMode?: boolean | 'ultrafast' } | null;
  pluginModel?: { pluginId: string; id: string } | null;
  modelGroup?: { id: string; deviceId?: string | null } | null;
  vendor: MakerVendor;
  providerId: string | null;
  model: string;
  effort?: Effort | string | null;
  fastMode?: boolean | 'ultrafast';
}): string {
  if (input.pluginModel) {
    return `plugin-model:${input.pluginModel.pluginId}:${input.pluginModel.id}`;
  }
  if (input.pluginEngine) {
    const engineSig = `plugin-engine:${input.pluginEngine.providerId}:${input.pluginEngine.deviceId ?? ''}:${input.pluginEngine.modelId}:${input.pluginEngine.effort ?? ''}${input.pluginEngine.fastMode ? `:${input.pluginEngine.fastMode}` : ''}`;
    return input.modelGroup
      ? `model-group:${input.modelGroup.deviceId ?? ''}:${input.modelGroup.id}|${engineSig}`
      : engineSig;
  }
  if (input.modelGroup) {
    return `model-group:${input.modelGroup.deviceId ?? ''}:${input.modelGroup.id}|builtin:${input.vendor}:${input.providerId ?? ''}:${input.model}:${input.effort ?? ''}:${String(input.fastMode ?? false)}`;
  }
  return `builtin:${input.vendor}:${input.providerId ?? ''}:${input.model}:${input.effort ?? ''}:${String(input.fastMode ?? false)}`;
}

export function buildBuiltinWorkdirModelChoice(input: WorkdirBuiltinChoiceFields): WorkdirModelChoice | null {
  return sanitizeChoice({
    kind: 'builtin',
    vendor: input.vendor,
    model: input.model,
    providerId: input.providerId,
    effort: input.effort,
    fastMode: input.fastMode,
    favoriteUid: input.favoriteUid,
  });
}

export interface RestoredWorkdirDraftState {
  ownerGeneration: number;
  workdirKey: string;
  remoteHostId: string | null;
  kind: WorkdirModelChoice['kind'];
  builtin?: WorkdirBuiltinChoiceFields;
  modelGroup?: ModelGroupSelection | null;
  pluginModel?: NewMakerDraft['pluginModel'];
  pluginEngine?: NewMakerDraft['pluginEngine'];
}

let activeRestoredWorkdirOverlay: RestoredWorkdirDraftState | null = null;

export function getRestoredWorkdirDraftState(
  ownerGeneration: number,
  workdirKey: string | null,
  remoteHostId: string | null = null,
): RestoredWorkdirDraftState | null {
  if (!workdirKey || !activeRestoredWorkdirOverlay) return null;
  if (
    activeRestoredWorkdirOverlay.ownerGeneration !== ownerGeneration ||
    activeRestoredWorkdirOverlay.workdirKey !== workdirKey ||
    activeRestoredWorkdirOverlay.remoteHostId !== remoteHostId
  ) {
    return null;
  }
  return activeRestoredWorkdirOverlay;
}

export function setRestoredWorkdirDraftState(next: RestoredWorkdirDraftState | null): void {
  activeRestoredWorkdirOverlay = next;
}

export function applyWorkdirDraftModel(
  savedDraft: NewMakerDraft,
  restored: RestoredWorkdirDraftState | null,
): NewMakerDraft {
  if (!restored) return savedDraft;
  const withBuiltin = (
    base: NewMakerDraft,
    builtin: WorkdirBuiltinChoiceFields,
    opts: { modelGroup: ModelGroupSelection | null; sourcePinned: boolean },
  ): NewMakerDraft => {
    const { modelSelectionPending: _pending, ...prevVendorPrefs } = base.lastByVendor[builtin.vendor];
    return {
      ...base,
      vendor: builtin.vendor,
      pluginModel: null,
      modelGroup: opts.modelGroup,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      sourcePinned: opts.sourcePinned,
      modelChosenByVendor: {
        ...base.modelChosenByVendor,
        [builtin.vendor]: true,
      },
      lastByVendor: {
        ...base.lastByVendor,
        [builtin.vendor]: {
          ...prevVendorPrefs,
          model: builtin.model,
          providerId: builtin.providerId,
          ...(builtin.effort ? { effort: builtin.effort } : {}),
        },
      },
      ...(builtin.effort
        ? { effortByModel: { ...base.effortByModel, [builtin.model]: builtin.effort } }
        : {}),
      ...(builtin.fastMode !== undefined
        ? { fastModeByModel: { ...base.fastModeByModel, [builtin.model]: builtin.fastMode } }
        : {}),
    };
  };

  if (restored.kind === 'builtin' && restored.builtin) {
    return withBuiltin(savedDraft, restored.builtin, {
      modelGroup: null,
      sourcePinned: true,
    });
  }
  if (restored.kind === 'model-group') {
    const modelGroup = restored.modelGroup ?? null;
    if (restored.pluginEngine) {
      return {
        ...savedDraft,
        modelGroup,
        pluginModel: null,
        pluginEngine: restored.pluginEngine,
        pluginEngineSourcePinned: false,
      };
    }
    if (restored.builtin) {
      return withBuiltin(savedDraft, restored.builtin, {
        modelGroup,
        sourcePinned: false,
      });
    }
    return {
      ...savedDraft,
      modelGroup,
      pluginModel: null,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      sourcePinned: false,
    };
  }
  if (restored.kind === 'plugin-model') {
    return {
      ...savedDraft,
      pluginModel: restored.pluginModel ?? null,
      modelGroup: null,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
    };
  }
  return {
    ...savedDraft,
    pluginEngine: restored.pluginEngine ?? null,
    pluginEngineSourcePinned: true,
    pluginModel: null,
    modelGroup: null,
  };
}

export function setWorkdirModelMemoryOwner(ownerId: string | null): void {
  const normalized = normalizeOwnerId(ownerId);
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  activeRestoredWorkdirOverlay = null;
  emit();
}

export function subscribeWorkdirModelMemory(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const onStorage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key !== null && !event.key.startsWith(slotPrefix())) return;
    emit();
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

export function __resetForTest(): void {
  activeDataOwnerId = null;
  lastWrittenAt = 0;
  activeRestoredWorkdirOverlay = null;
  fallbackSlots.clear();
  listeners.clear();
}

export const __disposeStorageListenerForTest = (): void => {
  removeStorageListener?.();
};

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

export const __STORAGE_KEY = STORAGE_KEY;
export const __WORKDIR_SLOT_LIMIT = WORKDIR_SLOT_LIMIT;
