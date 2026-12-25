import { useSyncExternalStore } from 'react';

import { isModelVisible, type ProviderView } from '@cindy/model-providers';

import { hasAnyProviderModelOverride, hasProviderModelHistory } from './providerModelMemory';
import { hasAnyModelEngineOverride } from './modelEnginePrefs';
import { listModelFavorites } from './modelFavorites';

import type { AgentKind } from '@/hooks/useAgentCapabilities';
import { createLogger } from '@/lib/logger';

const log = createLogger('ModelVisibilityPrefs');

export type ModelVisibilityInitializationFailure =
  | 'owner-pending'
  | 'profile-pending'
  | 'legacy-owner-unavailable'
  | 'legacy-busy'
  | 'preferences-corrupt'
  | 'storage-quota'
  | 'storage-unavailable'
  | 'lock-unavailable';

let initializationFailure: ModelVisibilityInitializationFailure | null = null;

function recordInitializationFailure(reason: ModelVisibilityInitializationFailure): void {
  if (initializationFailure !== reason) {
    log.warn('model visibility initialization blocked', { reason });
  }
  initializationFailure = reason;
}

class ProfilePendingError extends Error {}

function initializationErrorReason(
  error: unknown,
  fallback: ModelVisibilityInitializationFailure = 'storage-unavailable',
): ModelVisibilityInitializationFailure {
  if (error instanceof ProfilePendingError) return 'profile-pending';
  return error && typeof error === 'object' && 'name' in error && error.name === 'QuotaExceededError'
    ? 'storage-quota' : fallback;
}

export function getModelVisibilityInitializationFailure(
  ownerId: string | null,
  ownerGeneration: number,
): ModelVisibilityInitializationFailure | null {
  return ownerId === activeOwnerId && ownerGeneration === activeOwnerGeneration
    ? initializationFailure : null;
}

const LEGACY_STORAGE_KEY = 'xdt:modelVisibilityPrefs:v1';
const STORAGE_KEY_PREFIX = `${LEGACY_STORAGE_KEY}.owner`;
const INITIALIZATION_KEY_PREFIX = `${LEGACY_STORAGE_KEY}.initialization.owner`;
const DEFAULTS_MIGRATION_KEY_PREFIX = `${LEGACY_STORAGE_KEY}.defaults-migration.v1.owner`;
const MIGRATION_COMPLETE_KEY_PREFIX = `${LEGACY_STORAGE_KEY}.migration-complete.owner`;
const LOCAL_ADOPTION_KEY_PREFIX = `${LEGACY_STORAGE_KEY}.local-adoption.owner`;
const LOCAL_OWNER_ID = 'local-v1';

type VisibilityMap = Record<string, boolean>;

function keyOf(agent: AgentKind, providerId: string, modelId: string): string {
  return `${agent}:${providerId}:${modelId}`;
}

function sanitize(raw: unknown): VisibilityMap {
  if (!raw || typeof raw !== 'object') return {};
  const out: VisibilityMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && typeof v === 'boolean') out[k] = v;
  }
  return out;
}

let cache: VisibilityMap | null = null;
let mapCorrupt = false;
let adoptionSourceCorrupt = false;
let initializationCorruptOwner: { ownerId: string; ownerGeneration: number } | null = null;
let adoptionInitializationSourceCorrupt = false;
let activeOwnerId: string | null = null;
let activeOwnerGeneration = 0;
let activeOwnerReadyForWrites = false;
let activeOwnerMigrationPending = false;
let activeOwnerMode: 'signed-out' | 'local' | 'cloud' = 'signed-out';
let mayInitializeDefaults = false;
interface InitializationState {
  eligibleForDefaults: boolean;
  defaults: VisibilityMap;
  scopes: string[];
  followCatalogKeys: string[];
}
let initialization: InitializationState | null = null;

function emptyInitialization(eligibleForDefaults = false): InitializationState {
  return { eligibleForDefaults, defaults: {}, scopes: [], followCatalogKeys: [] };
}

interface InitializationReadResult {
  state: InitializationState | null;
  corrupt: boolean;
}

function isActiveInitializationCorrupt(): boolean {
  return !!activeOwnerId
    && initializationCorruptOwner?.ownerId === activeOwnerId
    && initializationCorruptOwner.ownerGeneration === activeOwnerGeneration;
}

function latchInitializationCorruption(ownerId: string): void {
  if (ownerId !== activeOwnerId || !activeOwnerId) return;
  initializationCorruptOwner = { ownerId, ownerGeneration: activeOwnerGeneration };
  recordInitializationFailure('preferences-corrupt');
}

function clearInitializationCorruption(ownerId: string): void {
  if (ownerId !== activeOwnerId || !isActiveInitializationCorrupt()) return;
  initializationCorruptOwner = null;
}

function initializationKey(ownerId: string): string {
  return `${INITIALIZATION_KEY_PREFIX}.${encodeURIComponent(ownerId)}`;
}
function readInitialization(ownerId: string): InitializationReadResult {
  const raw = window.localStorage.getItem(initializationKey(ownerId));
  if (raw === null) {
    clearInitializationCorruption(ownerId);
    return { state: null, corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    const strings = (value: unknown): string[] => Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string') : [];
    clearInitializationCorruption(ownerId);
    return { state: { eligibleForDefaults: parsed?.eligibleForDefaults === true,
      defaults: sanitize(parsed?.defaults), scopes: strings(parsed?.scopes), followCatalogKeys: strings(parsed?.followCatalogKeys) }, corrupt: false };
  } catch {
    latchInitializationCorruption(ownerId);
    return { state: null, corrupt: true };
  }
}
function saveInitialization(next: InitializationState, allowCorruptRecovery = false): boolean {
  if (!activeOwnerId) return false;
  if (!allowCorruptRecovery && isActiveInitializationCorrupt()) {
    recordInitializationFailure('preferences-corrupt');
    return false;
  }
  try {
    window.localStorage.setItem(initializationKey(activeOwnerId), JSON.stringify(next));
    initialization = next;
    mayInitializeDefaults = next.eligibleForDefaults;
    if (allowCorruptRecovery && isActiveInitializationCorrupt()) initializationCorruptOwner = null;
    return true;
  } catch (error) {
    recordInitializationFailure(initializationErrorReason(error));
    return false;
  }
}

function adoptLocalModelVisibility(ownerId: string): void {
  if (ownerId === LOCAL_OWNER_ID || activeOwnerMode !== 'cloud') return;
  const completed = `${LOCAL_ADOPTION_KEY_PREFIX}.${encodeURIComponent(ownerId)}`;
  if (window.localStorage.getItem(completed) === '1') return;
  const claim = window.electronAPI?.maker?.claimLegacyModelVisibilityOwner?.();
  if (claim?.dataOwnerId !== ownerId || claim.ownerGeneration !== activeOwnerGeneration
    || !claim.canWriteOwnerScoped) return;
  if (claim.profileOrigin === 'pending') throw new ProfilePendingError('Local profile adoption is not ready');
  if (claim.profileOrigin !== 'adopted-local') return;

  const sourceResult = readInitialization(LOCAL_OWNER_ID);
  if (sourceResult.corrupt) {
    adoptionInitializationSourceCorrupt = true;
    recordInitializationFailure('preferences-corrupt');
    return;
  }
  adoptionInitializationSourceCorrupt = false;
  const targetResult = readInitialization(ownerId);
  if (targetResult.corrupt) return;
  const source = sourceResult.state ?? emptyInitialization();
  const target = targetResult.state;
  const targetPrefixes = (target?.scopes ?? []).flatMap((scope) => {
    try {
      const parsed: unknown = JSON.parse(scope);
      return Array.isArray(parsed) && parsed.length === 2 && parsed.every((part) => typeof part === 'string')
        ? [`${parsed[1]}:${parsed[0]}:`] : [];
    } catch { return []; }
  });
  const hasTargetScope = (key: string): boolean => targetPrefixes.some((prefix) => key.startsWith(prefix));
  const next: InitializationState = {
    eligibleForDefaults: source.eligibleForDefaults || target?.eligibleForDefaults === true,
    defaults: { ...Object.fromEntries(Object.entries(source.defaults).filter(([key]) => !hasTargetScope(key))), ...target?.defaults },
    scopes: [...new Set([...source.scopes, ...target?.scopes ?? []])],
    followCatalogKeys: [...new Set([...source.followCatalogKeys.filter((key) => !hasTargetScope(key)), ...target?.followCatalogKeys ?? []])],
  };
  const targetFollowCatalogKeys = new Set(target?.followCatalogKeys ?? []);
  const sourceParsed = parseStoredMap(window.localStorage.getItem(ownerStorageKey(LOCAL_OWNER_ID)));
  const targetParsed = parseStoredMap(window.localStorage.getItem(ownerStorageKey(ownerId)));
  if (sourceParsed.corrupt || targetParsed.corrupt) {
    mapCorrupt = true;
    adoptionSourceCorrupt = sourceParsed.corrupt;
    return;
  }
  adoptionSourceCorrupt = false;
  const overrides = {
    ...Object.fromEntries(Object.entries(sourceParsed.map).filter(([key]) => !targetFollowCatalogKeys.has(key))),
    ...targetParsed.map,
  };
  window.localStorage.setItem(ownerStorageKey(ownerId), JSON.stringify(overrides));
  window.localStorage.setItem(initializationKey(ownerId), JSON.stringify(next));
  window.localStorage.setItem(ownerMigrationCompleteKey(ownerId), '1');
  window.localStorage.setItem(completed, '1');
}

function readOwnerState(ownerId: string): void {
  const nextInitializationResult = readInitialization(ownerId);
  const nextInitialization = nextInitializationResult.state;
  const raw = window.localStorage.getItem(ownerStorageKey(ownerId));
  let newProfile = false;
  if (!nextInitialization && !nextInitializationResult.corrupt) {
    const claim = window.electronAPI?.maker?.claimLegacyModelVisibilityOwner?.();
    if (claim?.dataOwnerId === ownerId && claim.ownerGeneration === activeOwnerGeneration) {
      if (claim.profileOrigin === 'pending') throw new ProfilePendingError('Model defaults profile is not ready');
      newProfile = claim.profileOrigin === 'new';
    }
  }
  const eligible = nextInitializationResult.corrupt ? false : nextInitialization?.eligibleForDefaults ?? (newProfile && raw === null
    && window.localStorage.getItem(ownerMigrationCompleteKey(ownerId)) === null
    && window.localStorage.getItem(`${DEFAULTS_MIGRATION_KEY_PREFIX}.${encodeURIComponent(ownerId)}`) === null
    && !hasAnyProviderModelOverride() && !hasProviderModelHistory()
    && !hasAnyModelEngineOverride() && listModelFavorites().length === 0);
  initialization = nextInitialization;
  mayInitializeDefaults = eligible;
  cache = readStoredMap(raw);
}

async function withOwnerLock(
  ownerId: string | null,
  ownerGeneration: number,
  operation: () => boolean,
): Promise<boolean> {
  if (!ownerId) return false;
  let operationFailed = false;
  const run = (): boolean => {
    if (ownerId !== activeOwnerId || ownerGeneration !== activeOwnerGeneration
      || activeOwnerMode === 'signed-out') return false;
    const snapshot = (): string => JSON.stringify([
      cache, initialization, mayInitializeDefaults, activeOwnerReadyForWrites, activeOwnerMigrationPending,
      mapCorrupt, adoptionSourceCorrupt, initializationCorruptOwner, adoptionInitializationSourceCorrupt,
    ]);
    const before = snapshot();
    let completed = false;
    try {
      adoptLocalModelVisibility(ownerId);
      readOwnerState(ownerId);
      completed = operation();
      return completed;
    } catch (error) {
      operationFailed = true;
      activeOwnerReadyForWrites = false;
      activeOwnerMigrationPending = true;
      recordInitializationFailure(initializationErrorReason(error));
      throw error;
    } finally {
      if (completed || snapshot() !== before) mirrorToMain(cache ?? {});
      if (snapshot() !== before) {
        version += 1;
        for (const listener of listeners) listener();
      }
    }
  };
  try {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    return locks?.request ? await locks.request(initializationKey(ownerId), () => {
      const needsLocalLock = activeOwnerMode === 'cloud' && ownerId !== LOCAL_OWNER_ID
        && window.localStorage.getItem(`${LOCAL_ADOPTION_KEY_PREFIX}.${encodeURIComponent(ownerId)}`) !== '1';
      return needsLocalLock ? locks.request(initializationKey(LOCAL_OWNER_ID), run) : run();
    }) : run();
  } catch (error) {
    if (!operationFailed && ownerId === activeOwnerId && ownerGeneration === activeOwnerGeneration) {
      recordInitializationFailure(initializationErrorReason(error, 'lock-unavailable'));
    }
    return false;
  }
}
function effectiveMap(map: VisibilityMap): VisibilityMap {
  return { ...map };
}


function ownerStorageKey(ownerId: string): string {
  return `${STORAGE_KEY_PREFIX}.${encodeURIComponent(ownerId)}`;
}

function ownerMigrationCompleteKey(ownerId: string): string {
  return `${MIGRATION_COMPLETE_KEY_PREFIX}.${encodeURIComponent(ownerId)}`;
}

function parseStoredMap(raw: string | null): { map: VisibilityMap; corrupt: boolean } {
  if (raw === null || raw === '') return { map: {}, corrupt: false };
  try {
    return { map: sanitize(JSON.parse(raw)), corrupt: false };
  } catch {
    return { map: {}, corrupt: true };
  }
}

function readStoredMap(raw: string | null): VisibilityMap {
  const parsed = parseStoredMap(raw);
  if (parsed.corrupt) mapCorrupt = true;
  else if (!adoptionSourceCorrupt) mapCorrupt = false;
  return parsed.map;
}

interface MigrationState {
  readyForWrites: boolean;
  migrationPending: boolean;
}

const BLOCKED_MIGRATION: MigrationState = {
  readyForWrites: false,
  migrationPending: true,
};

function migrateLegacyVisibility(
  ownerId: string,
  ownerGeneration: number,
  allowInitializationRecovery = false,
): MigrationState {
  if (typeof window === 'undefined') return BLOCKED_MIGRATION;
  try {
    const scopedKey = ownerStorageKey(ownerId);
    const migrationCompleteKey = ownerMigrationCompleteKey(ownerId);
    if (window.localStorage.getItem(migrationCompleteKey) === '1') {
      return { readyForWrites: true, migrationPending: false };
    }

    const claim = window.electronAPI?.maker?.claimLegacyModelVisibilityOwner?.();
    if (
      claim?.dataOwnerId !== ownerId
      || claim.ownerGeneration !== ownerGeneration
      || claim.canWriteOwnerScoped !== true
    ) {
      recordInitializationFailure('owner-pending');
      return BLOCKED_MIGRATION;
    }
    const storedResult = readInitialization(ownerId);
    if (storedResult.corrupt && !allowInitializationRecovery) return BLOCKED_MIGRATION;
    const stored = storedResult.state;
    if (stored) {
      initialization = stored;
      mayInitializeDefaults = stored.eligibleForDefaults;
    }
    if (claim.claimedByOtherOwner !== true && claim.claimed === true
      && window.localStorage.getItem(LEGACY_STORAGE_KEY) !== null) mayInitializeDefaults = false;
    if ((!stored && mayInitializeDefaults) || (stored?.eligibleForDefaults && !mayInitializeDefaults)) {
      if (!saveInitialization(stored
        ? { ...stored, eligibleForDefaults: false }
        : emptyInitialization(true), allowInitializationRecovery)) return BLOCKED_MIGRATION;
    }
    if (claim.claimedByOtherOwner === true) {
      window.localStorage.setItem(migrationCompleteKey, '1');
      return {
        readyForWrites: window.localStorage.getItem(migrationCompleteKey) === '1',
        migrationPending: false,
      };
    }
    if (!claim.canInitialize && window.localStorage.getItem(LEGACY_STORAGE_KEY) === null) {
      return { readyForWrites: true, migrationPending: false };
    }
    if (claim.claimed !== true) {
      recordInitializationFailure('legacy-owner-unavailable');
      return { readyForWrites: true, migrationPending: true };
    }
    if (claim.canInitialize !== true) {
      recordInitializationFailure('legacy-busy');
      return { readyForWrites: true, migrationPending: true };
    }

    const legacyParsed = parseStoredMap(window.localStorage.getItem(LEGACY_STORAGE_KEY));
    const scopedParsed = parseStoredMap(window.localStorage.getItem(scopedKey));
    if (scopedParsed.corrupt) {
      mapCorrupt = true;
      recordInitializationFailure('preferences-corrupt');
      return BLOCKED_MIGRATION;
    }
    if (legacyParsed.corrupt) {
      mapCorrupt = true;
      recordInitializationFailure('preferences-corrupt');
      return { readyForWrites: true, migrationPending: true };
    }
    const legacy = legacyParsed.map;
    const scoped = scopedParsed.map;
    window.localStorage.setItem(scopedKey, JSON.stringify({ ...legacy, ...scoped }));
    window.localStorage.setItem(migrationCompleteKey, '1');
    return {
      readyForWrites: window.localStorage.getItem(migrationCompleteKey) === '1',
      migrationPending: false,
    };
  } catch (error) {
    recordInitializationFailure(initializationErrorReason(error));
    return BLOCKED_MIGRATION;
  }
}

function ensureActiveOwnerReadyForWrites(allowInitializationRecovery = false): boolean {
  if (!activeOwnerId) return false;
  if (activeOwnerReadyForWrites && !activeOwnerMigrationPending
    && (window.localStorage.getItem(ownerMigrationCompleteKey(activeOwnerId)) === '1'
      || window.localStorage.getItem(LEGACY_STORAGE_KEY) === null)) return true;
  if (activeOwnerMode === 'signed-out') return false;
  const migration = migrateLegacyVisibility(activeOwnerId, activeOwnerGeneration, allowInitializationRecovery);
  activeOwnerReadyForWrites = migration.readyForWrites;
  activeOwnerMigrationPending = migration.migrationPending;
  if (!activeOwnerReadyForWrites) return false;
  if (!activeOwnerMigrationPending) {
    cache = readStoredMap(window.localStorage.getItem(ownerStorageKey(activeOwnerId)));
  }
  return true;
}

function load(): VisibilityMap {
  if (cache !== null) return cache;
  if (typeof window === 'undefined' || !activeOwnerId) {
    cache = {};
  } else {
    try {
      cache = readStoredMap(window.localStorage.getItem(ownerStorageKey(activeOwnerId)));
    } catch {
      cache = {};
    }
  }
  mirrorToMain(cache);
  return cache;
}

let mirrorRevision = 0;
let mirrorRetryTimer: ReturnType<typeof setTimeout> | undefined;

function mirrorToMain(map: VisibilityMap): void {
  const revision = ++mirrorRevision;
  clearTimeout(mirrorRetryTimer);
  const ownerId = activeOwnerId;
  const generation = activeOwnerGeneration;
  const pending = !!ownerId && (activeOwnerMigrationPending
    || (mayInitializeDefaults && !initialization?.scopes.length));
  const preferencesCorrupt = mapCorrupt || isActiveInitializationCorrupt() || adoptionInitializationSourceCorrupt;
  const policy = ownerId ? {
    followCatalogKeys: initialization?.followCatalogKeys ?? [],
    ...(pending ? { pending: true as const } : {}),
    ...(preferencesCorrupt ? { fallback: false as const } : {}),
  } : undefined;
  const snapshot = effectiveMap(map);
  const send = (attempt: number): void => {
    if (revision !== mirrorRevision || ownerId !== activeOwnerId || generation !== activeOwnerGeneration) return;
    const retry = (): void => {
      if (revision === mirrorRevision && attempt < 3) {
        mirrorRetryTimer = setTimeout(() => send(attempt + 1), 250 * (2 ** attempt));
      }
    };
    try {
      const result = window.electronAPI?.maker?.syncModelVisibility?.(
        ownerId, generation, snapshot, ...(policy ? [policy] : []),
      );
      if (result) void result.catch(retry);
    } catch { retry(); }
  };
  send(0);
}

let version = 0;
const listeners = new Set<() => void>();

interface VisibilityWriteContext {
  operation: 'single' | 'bulk';
  agent?: AgentKind;
  agentCount?: number;
  providerId: string;
  enabled: boolean;
  modelId?: string;
  modelCount?: number;
}

function persist(map: VisibilityMap, context: VisibilityWriteContext): boolean {
  if (typeof window === 'undefined' || !activeOwnerId) {
    log.warn('model visibility write rejected', {
      reason: 'owner-unavailable',
      ...context,
      ownerGeneration: activeOwnerGeneration,
      mode: activeOwnerMode,
    });
    return false;
  }
  try {
    window.localStorage.setItem(ownerStorageKey(activeOwnerId), JSON.stringify(map));
  } catch (error) {
    const storageReason = initializationErrorReason(error);
    recordInitializationFailure(storageReason);
    log.warn('model visibility write failed', {
      reason: 'storage-write-failed',
      storageReason,
      ...context,
      ownerGeneration: activeOwnerGeneration,
      mode: activeOwnerMode,
    });
    return false;
  }
  cache = map;
  if (!adoptionSourceCorrupt) mapCorrupt = false;
  retryPendingLocalAdoption();
  return true;
}

function retryPendingLocalAdoption(): void {
  if (!activeOwnerId || activeOwnerMode !== 'cloud' || activeOwnerId === LOCAL_OWNER_ID) return;
  const completed = `${LOCAL_ADOPTION_KEY_PREFIX}.${encodeURIComponent(activeOwnerId)}`;
  if (window.localStorage.getItem(completed) === '1') return;
  adoptLocalModelVisibility(activeOwnerId);
  if (window.localStorage.getItem(completed) === '1') readOwnerState(activeOwnerId);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getModelVisibilityVersion(): number {
  return version;
}

export async function setModelVisibilityOwner(
  ownerId: string | null,
  ownerGeneration: number,
  mode: 'signed-out' | 'local' | 'cloud',
): Promise<void> {
  if (
    activeOwnerId === ownerId
    && activeOwnerGeneration === ownerGeneration
    && activeOwnerMode === mode
  ) return;
  activeOwnerId = ownerId;
  initializationFailure = null;
  initializationCorruptOwner = null;
  activeOwnerGeneration = ownerGeneration;
  activeOwnerMode = mode;
  activeOwnerReadyForWrites = false;
  activeOwnerMigrationPending = !!ownerId && mode !== 'signed-out';
  cache = null;
  mapCorrupt = false;
  adoptionSourceCorrupt = false;
  adoptionInitializationSourceCorrupt = false;
  initialization = null;
  mayInitializeDefaults = false;
  if (ownerId && mode !== 'signed-out') {
    try {
      readOwnerState(ownerId);
    } catch { }
  }
  version += 1;
  for (const listener of listeners) listener();
  await withOwnerLock(ownerId, ownerGeneration, ensureActiveOwnerReadyForWrites);
  if (activeOwnerId === ownerId && activeOwnerGeneration === ownerGeneration
    && activeOwnerMode === mode) mirrorToMain(cache ?? {});
}

export async function migrateModelVisibilityDefaults(
  ownerId: string | null,
  ownerGeneration: number,
  providers: readonly ProviderView[],
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  if (!ownerId) return true;
  const initialized = await withOwnerLock(ownerId, ownerGeneration, () => {
    if (!isCurrent() || !ensureActiveOwnerReadyForWrites() || activeOwnerMigrationPending) return false;
    if (mapCorrupt) {
      recordInitializationFailure('preferences-corrupt');
      return false;
    }
    if (isActiveInitializationCorrupt() || adoptionInitializationSourceCorrupt) {
      recordInitializationFailure('preferences-corrupt');
      return false;
    }
    try {
      const storedResult = readInitialization(ownerId);
      if (storedResult.corrupt) return false;
      const stored = storedResult.state;
      const state = stored ?? initialization ?? emptyInitialization();
      const next: InitializationState = { ...state, defaults: { ...state.defaults }, scopes: [...state.scopes], followCatalogKeys: [...state.followCatalogKeys] };
      const map = readStoredMap(window.localStorage.getItem(ownerStorageKey(ownerId)));
      const aliases = { ...map };
      for (const provider of providers) {
        for (const agent of provider.agents) {
          const models = provider.models[agent] ?? [];
          if (!models.length) continue;
          const scope = JSON.stringify([provider.id, agent]);
          const initializeScope = state.eligibleForDefaults && !next.scopes.includes(scope);
          for (const model of models) {
            const key = keyOf(agent, provider.id, model.id);
            if (initializeScope) next.defaults[key] = model.defaultEnabled !== false;
            if (Object.hasOwn(map, key) || next.followCatalogKeys.includes(key)) continue;
            for (const prefix of provider.routing[agent]?.modelPrefixes ?? []) {
              if (!model.id.startsWith(prefix)) continue;
              const oldKey = keyOf(agent, provider.id, model.id.slice(prefix.length));
              if (Object.hasOwn(map, oldKey)) aliases[key] = map[oldKey]!;
              break;
            }
          }
          if (!next.scopes.includes(scope)) next.scopes.push(scope);
        }
      }
      if (Object.keys(aliases).length !== Object.keys(map).length
        && !persist(aliases, { operation: 'bulk', providerId: '*', enabled: true })) return false;
      if (JSON.stringify(state) === JSON.stringify(next) && stored !== null) {
        initialization = stored;
        return true;
      }
      if (!saveInitialization(next)) return false;
      cache = aliases;
      return true;
    } catch (error) {
      recordInitializationFailure(initializationErrorReason(error));
      return false;
    }
  });
  if (initialized && activeOwnerId === ownerId && activeOwnerGeneration === ownerGeneration) {
    initializationFailure = null;
  }
  return initialized;
}

export function isModelEnabled(
  agent: AgentKind,
  providerId: string,
  model: { id: string; defaultEnabled?: boolean },
): boolean {
  const key = keyOf(agent, providerId, model.id);
  const override = load()[key];
  if (override !== undefined) return override;
  if (isActiveInitializationCorrupt() || adoptionInitializationSourceCorrupt) return false;
  if (initialization?.followCatalogKeys.includes(key)) {
    return isModelVisible(undefined, model.defaultEnabled);
  }
  if (mapCorrupt) return false;
  if (activeOwnerMigrationPending && !mayInitializeDefaults) return false;
  return isModelVisible(undefined, model.defaultEnabled);
}

async function setVisibilityTargets(
  providerId: string,
  targets: readonly { agent: AgentKind; modelId: string }[],
  enabled: boolean,
  context: VisibilityWriteContext,
): Promise<boolean> {
  if (!providerId || targets.some(({ modelId }) => !modelId)) {
    log.warn('model visibility write rejected', { reason: 'invalid-target', ...context });
    return false;
  }
  if (targets.length === 0) return true;
  return withOwnerLock(activeOwnerId, activeOwnerGeneration, () => {
    if (!ensureActiveOwnerReadyForWrites()) {
      log.warn('model visibility write rejected', {
        reason: 'owner-write-not-ready',
        ...context,
        ownerGeneration: activeOwnerGeneration,
        mode: activeOwnerMode,
        migrationPending: activeOwnerMigrationPending,
      });
      return false;
    }
    const map = load();
    let changed = false;
    const next = { ...map };
    const keys: string[] = [];
    for (const { agent, modelId } of targets) {
      const k = keyOf(agent, providerId, modelId);
      keys.push(k);
      if (next[k] !== enabled) {
        next[k] = enabled;
        changed = true;
      }
    }
    if (changed && !persist(next, context)) return false;
    const state = initialization ?? emptyInitialization();
    const follows = new Set(state.followCatalogKeys);
    let followChanged = false;
    for (const key of keys) {
      if (follows.delete(key)) followChanged = true;
    }
    if (followChanged && !saveInitialization({ ...state, followCatalogKeys: [...follows] })) return false;
    return true;
  });
}

export function setModelVisibility(
  agent: AgentKind,
  providerId: string,
  modelId: string,
  enabled: boolean,
): Promise<boolean> {
  const context: VisibilityWriteContext = {
    operation: 'single',
    agent,
    providerId,
    modelId,
    enabled,
  };
  return setVisibilityTargets(providerId, [{ agent, modelId }], enabled, context);
}

export function setManyVisibility(
  agent: AgentKind,
  providerId: string,
  modelIds: readonly string[],
  enabled: boolean,
): Promise<boolean> {
  const context: VisibilityWriteContext = {
    operation: 'bulk',
    agent,
    providerId,
    modelCount: modelIds.length,
    enabled,
  };
  return setVisibilityTargets(
    providerId,
    modelIds.map((modelId) => ({ agent, modelId })),
    enabled,
    context,
  );
}

export function setModelVisibilities(
  providerId: string,
  targets: readonly { agent: AgentKind; modelId: string }[],
  enabled: boolean,
): Promise<boolean> {
  return setVisibilityTargets(providerId, targets, enabled, {
    operation: 'bulk',
    providerId,
    agentCount: new Set(targets.map(({ agent }) => agent)).size,
    modelCount: targets.length,
    enabled,
  });
}

export async function resetModelVisibilities(
  providerId: string,
  targets: readonly { agent: AgentKind; modelId: string }[],
): Promise<boolean> {
  return withOwnerLock(activeOwnerId, activeOwnerGeneration, () => {
    const hadCorruptInitialization = isActiveInitializationCorrupt();
    if (!ensureActiveOwnerReadyForWrites(hadCorruptInitialization)) return false;
    const map = load();
    const next = { ...map };
    if (targets.length === 0) return true;
    let state: InitializationState;
    let recoveringInitialization = false;
    try {
      const storedResult = readInitialization(activeOwnerId!);
      recoveringInitialization = hadCorruptInitialization
        || storedResult.corrupt || isActiveInitializationCorrupt();
      state = storedResult.state ?? (recoveringInitialization ? emptyInitialization() : initialization ?? emptyInitialization());
    } catch (error) {
      log.warn('model visibility reset read failed', error);
      return false;
    }
    const follows = new Set(state.followCatalogKeys);
    for (const target of targets) {
      const key = keyOf(target.agent, providerId, target.modelId);
      delete next[key];
      follows.add(key);
    }
    if (!saveInitialization({ ...state, followCatalogKeys: [...follows] }, recoveringInitialization)) return false;
    const persisted = persist(next, { operation: 'bulk', providerId, enabled: false, modelCount: targets.length });
    if (persisted && recoveringInitialization && !isActiveInitializationCorrupt()
      && !adoptionInitializationSourceCorrupt && !mapCorrupt && !activeOwnerMigrationPending) {
      initializationFailure = null;
    }
    return persisted;
  });
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const watchesPendingSource = (key: string): boolean => {
    if (!activeOwnerId) return false;
    if (key === LEGACY_STORAGE_KEY) {
      return activeOwnerMode !== 'signed-out'
        && window.localStorage.getItem(ownerMigrationCompleteKey(activeOwnerId)) !== '1';
    }
    if (activeOwnerMode !== 'cloud' || activeOwnerId === LOCAL_OWNER_ID) return false;
    if (window.localStorage.getItem(`${LOCAL_ADOPTION_KEY_PREFIX}.${encodeURIComponent(activeOwnerId)}`) === '1') {
      return false;
    }
    return key === initializationKey(LOCAL_OWNER_ID) || key === ownerStorageKey(LOCAL_OWNER_ID);
  };
  const onStorage = (event: StorageEvent): void => {
    if (!activeOwnerId || (event.storageArea && event.storageArea !== window.localStorage)) return;
    if (event.key !== null && event.key !== initializationKey(activeOwnerId)
      && event.key !== ownerStorageKey(activeOwnerId)
      && event.key !== ownerMigrationCompleteKey(activeOwnerId)
      && !watchesPendingSource(event.key)) return;
    const ownerId = activeOwnerId;
    void withOwnerLock(ownerId, activeOwnerGeneration, ensureActiveOwnerReadyForWrites);
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

if (import.meta.hot) import.meta.hot.dispose(() => removeStorageListener?.());

export function isModelVisibilityCustomized(agent: AgentKind, providerId: string, modelId: string): boolean {
  return Object.hasOwn(load(), keyOf(agent, providerId, modelId));
}

export function useModelVisibilityVersion(): number {
  return useSyncExternalStore(subscribe, getModelVisibilityVersion, getModelVisibilityVersion);
}

export function __resetForTest(): void {
  initializationFailure = null;
  initializationCorruptOwner = null;
  mirrorRevision += 1;
  clearTimeout(mirrorRetryTimer);
  const currentScopedKey = activeOwnerId ? ownerStorageKey(activeOwnerId) : null;
  const currentMigrationKey = activeOwnerId ? ownerMigrationCompleteKey(activeOwnerId) : null;
  if (activeOwnerId) window.localStorage.removeItem(initializationKey(activeOwnerId));
  cache = null;
  mapCorrupt = false;
  adoptionSourceCorrupt = false;
  adoptionInitializationSourceCorrupt = false;
  initialization = null;
  mayInitializeDefaults = false;
  activeOwnerId = null;
  activeOwnerGeneration = 0;
  activeOwnerReadyForWrites = false;
  activeOwnerMigrationPending = false;
  activeOwnerMode = 'signed-out';
  version = 0;
  listeners.clear();
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      if (currentScopedKey) window.localStorage.removeItem(currentScopedKey);
      if (currentMigrationKey) window.localStorage.removeItem(currentMigrationKey);
    } catch {
    }
  }
}

export const __STORAGE_KEY = LEGACY_STORAGE_KEY;
