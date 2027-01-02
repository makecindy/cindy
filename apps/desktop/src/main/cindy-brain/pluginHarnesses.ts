import path from 'node:path';

import {
  GHOST_HARNESS_ACCOUNT_SECRET_MAX,
  ghostHarnessText,
  parseGhostHarnessAccountLoginResult,
  parseGhostHarnessAccountStatus,
  parseGhostHarnessUsage,
  storedGhostHarnessAvailability,
  type GhostHarnessAccountLoginResult,
  type GhostHarnessAccountMethod,
  type GhostHarnessAccountStatus,
  type GhostHarnessAvailability,
  type GhostHarnessHostModelRouting,
  type GhostHarnessMode,
  type GhostHarnessModel,
  type GhostHarnessModelProtocol,
  type GhostHarnessUsage,
} from '@cindy/plugin-protocol';
import { AcpConnectionClosedError, AgentStartupStoppedError } from '@cindy/maker-core';

import { approvedGhostHarnesses, isByokAcpBridgeManifest, type InstalledGhost } from '../../shared/ghost.js';
import { byokAcpBridgeHasExtraPermissions } from '../../shared/ghostInstallConsent.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { OTHER_PLUGIN, PLUGIN_SOURCE_RE } from '../product-token-usage/dimensions.js';
import {
  ADAPTIVE_QUOTA_TIERS,
  MANUAL_QUOTA_REFRESH_COOLDOWN_MS,
  nextExponentialBackoffMs,
  shouldAllowManualQuotaRefresh,
  shouldRefreshAdaptiveQuota,
  type AdaptiveQuotaRefreshTiming,
} from '../usage/adaptiveQuotaRefresh.js';
import type { NodeWorkerProcess } from './nodeRuntimeBroker.js';

export type PluginHarnessAccountMethod = 'accountStatus' | 'accountLogin' | 'accountLoginCancel';
export const PLUGIN_HARNESS_ACCOUNT_LOGIN_TIMING = { timeoutMs: 60_000, maxTotalMs: 11 * 60_000 } as const;
const ACCOUNT_STATUS_TIMING = { timeoutMs: 26_000 } as const;

export interface PluginHarnessHostModelProxyConfig {
  url: string;
  token: string;
  protocol: GhostHarnessModelProtocol;
  modelId: string;
  profileDir?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  byokRelay?: { revoke(): void; current(): boolean; bindingRemoved?(): boolean; administratorAuthorized?(): boolean };
}

export interface PluginHarnessSpawnOptions {
  accountDir?: string;
  workingDir?: string;
  remoteWorkspace?: boolean;
  guestWorkspace?: boolean;
  hostToolsOnly?: boolean;
  hostModelProxy?: PluginHarnessHostModelProxyConfig;
}

export interface PluginHarness {
  publicUsageSource?: string;
  reportsUsage?: true;
  accounts?: { methods: GhostHarnessAccountMethod[] };
  remoteWorkspace?: true;
  guestWorkspace?: true;
  hostToolsOnly?: true;
  hostModelRouting?: GhostHarnessHostModelRouting;
  hostModelRoutingDeclared?: true;
  standaloneProvider?: true;
  byokModelRelay?: true;
  boundByokModels?: Record<string, string[]>;
  key: string;
  ghostId: string;
  harnessId: string;
  name: string;
  description?: string;
  protocol: 'acp';
  availability: { state: 'available' | 'unavailable' | 'unknown'; reason?: string; message?: string; version?: string };
  iconDataUrl?: string;
  models?: GhostHarnessModel[];
  modes?: GhostHarnessMode[];
  defaultMode?: GhostHarnessMode;
}

export const PLUGIN_USAGE_TIMEOUT = Symbol('plugin usage timeout');

interface UsageReadFeedback {
  onPreview(usage: unknown): void;
  retryTimedOutUsage: boolean;
}

export const PLUGIN_USAGE_WORKER_FAILURE = Symbol('plugin usage worker failure');

export interface PluginHarnessRegistry {
  engineGeneration?(key: string): number;
  list(): PluginHarness[];
  onChange(listener: (list: PluginHarness[]) => void): () => void;
  spawn(key: string, options?: PluginHarnessSpawnOptions): Promise<NodeWorkerProcess>;
}

export interface PluginHarnessRegistryDeps {
  listGhosts(): InstalledGhost[];
  canRelayByokModels?(ghostId: string): boolean;
  boundByokModels?(ghostId: string): Record<string, string[]> | undefined;
  isAvailable(ghostId: string): boolean;
  readAvailability(ghostId: string): unknown;
  uiLocale(): string;
  spawn(ghostId: string, harnessId: string, options?: PluginHarnessSpawnOptions): Promise<NodeWorkerProcess>;
  requestRefresh?(ghostId: string): boolean;
  readUsage?(ghostId: string, harnessId: string, accountDir?: string, feedback?: UsageReadFeedback): Promise<unknown>;
  callAccount?(
    ghostId: string,
    method: PluginHarnessAccountMethod,
    params: Record<string, unknown>,
    timing: { timeoutMs: number; maxTotalMs?: number },
  ): Promise<unknown>;
  accountRoot?(ghostId: string, harnessId: string): string | null;
  ownerScopeKey?(): string;
  usagePersistence?: {
    read(cacheKey: string): Promise<{ value: GhostHarnessUsage; savedAt: number } | null>;
    write(cacheKey: string, value: GhostHarnessUsage | null, isCurrent: () => boolean): Promise<boolean | void>;
  };
  now?(): number;
  usageTiming?: Partial<AdaptiveQuotaRefreshTiming>;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface PluginHarnessUsageReadOptions {
  reportWorkerFailure?: boolean;
  onWorkerFailure?(): void;
  force?: boolean;
  cacheOnly?: boolean;
  staleWhileRevalidate?: boolean;
  treatAsActive?: boolean;
  onTimeout?(): void;
  onPreview?(usage: GhostHarnessUsage): void;
  onProbeResult?(usage: GhostHarnessUsage | null, startedAtMs: number): void;
}

export interface ReconcilablePluginHarnessRegistry extends PluginHarnessRegistry {
  readUsage(key: string, accountDir?: string, options?: PluginHarnessUsageReadOptions): Promise<GhostHarnessUsage | null>;
  invalidateUsage(key: string, accountDir?: string): void;
  recordActivity(key: string, accountDir?: string): void;
  readAccountStatus(key: string, accountDir?: string): Promise<GhostHarnessAccountStatus | null>;
  loginAccount(key: string, accountDir: string | undefined, methodId: string, secret?: string): Promise<GhostHarnessAccountLoginResult>;
  cancelAccountLogin(key: string, accountDir: string | undefined): Promise<void>;
  readPublished(key: string): PluginHarness | undefined;
  reconcile(ghosts?: InstalledGhost[]): void;
  invalidate(): void;
}

function publishedHarnessAccounts(ghost: InstalledGhost, status?: GhostHarnessAvailability) {
  return ghost.manifest.node?.protocol === 'json-rpc-stdio' ? status?.accounts : undefined;
}

function publishesNativeRoute(ghost: InstalledGhost, status?: GhostHarnessAvailability): boolean {
  return Boolean(status?.models?.length || publishedHarnessAccounts(ghost, status)
    || status?.hostModelRouting?.providers?.some(provider => provider !== 'byok')
    || status?.hostModelRouting?.protocols.some(protocol => protocol !== 'anthropic-messages'));
}

export function hasPublishedNativePluginRoute(ghost: InstalledGhost, statuses: readonly GhostHarnessAvailability[]): boolean {
  return approvedGhostHarnesses(ghost).some(harness => publishesNativeRoute(ghost, statuses.find(status => status.id === harness.id)));
}

function projectHarnesses(deps: PluginHarnessRegistryDeps, ghosts: InstalledGhost[]): PluginHarness[] {
  const locale = deps.uiLocale();
  const result: PluginHarness[] = [];
  for (const ghost of ghosts) {
    const harnesses = approvedGhostHarnesses(ghost);
    if (harnesses.length === 0) continue;
    const ghostId = installedGhostStoragePart(ghost);
    if (!deps.isAvailable(ghostId)) continue;
    const normalizedGhostId = ghostId.replace(/^_root__/i, '').toLowerCase();
    const publicSource = 'plugin:' + normalizedGhostId;
    const publicInstallation = normalizedGhostId === ghost.manifest.id.toLowerCase() &&
      ghost.namespace === null && ghost.namespaceState === 'confirmed' &&
      (ghost.installationSource?.kind === 'market' || ghost.publishingSource?.kind === 'public-market' ||
        (ghost.builtin && ghost.trust?.level === 'cindy-official' &&
          ghost.publishingSource?.kind !== 'local' &&
          !['local', 'third-party', 'organization'].includes(ghost.installationSource?.kind ?? 'unknown')));
    let published: ReturnType<typeof storedGhostHarnessAvailability> = [];
    try {
      published = storedGhostHarnessAvailability(deps.readAvailability(ghostId), harnesses.map((harness) => harness.id));
    } catch (error) {
      deps.log?.warn('plugin harness availability unreadable', {
        ghostId, error: error instanceof Error ? error.message : String(error),
      });
    }
    const boundByokModels = deps.boundByokModels?.(ghostId);
    const canRelayByok = (boundByokModels !== undefined || ghost.approvedByokModelRelay?.length)
      && deps.canRelayByokModels?.(ghostId);
    const bridge = isByokAcpBridgeManifest(ghost.manifest);
    if (bridge && boundByokModels !== undefined && byokAcpBridgeHasExtraPermissions(ghost.manifest)) continue;
    for (const harness of harnesses) {
      const status = published.find((item) => item.id === harness.id);
      const accounts = publishedHarnessAccounts(ghost, status);
      if (bridge && !publishesNativeRoute(ghost, status) && !ghost.approvedByokModelRelay?.includes(harness.id)
        && !Object.values(boundByokModels ?? {}).some(models => models.length > 0)) continue;
      const approvedRelay = ghost.approvedByokModelRelay?.includes(harness.id) === true;
      const effectiveBindings = bridge || approvedRelay ? boundByokModels : undefined;
      const text = ghostHarnessText(harness, locale);
      const available = status?.available === true;
      const activeHostModelRouting = available ? (status.hostModelRouting ?? harness.hostModelRouting) : undefined;
      const hostModelRoutingDeclared = Boolean(
        harness.hostModelRouting?.protocols.length || status?.hostModelRouting?.protocols.length,
      );
      result.push({
        key: `${ghostId}:${harness.id}`,
        ghostId,
        publicUsageSource: publicInstallation && PLUGIN_SOURCE_RE.test(publicSource) ? publicSource : OTHER_PLUGIN,
        harnessId: harness.id,
        name: text.name,
        ...(text.description !== undefined ? { description: text.description } : {}),
        protocol: 'acp',
        availability: status
          ? {
            state: status.available ? 'available' : 'unavailable',
            ...(status.reason !== undefined ? { reason: status.reason } : {}),
            ...(status.message !== undefined ? { message: status.message } : {}),
            ...(status.version !== undefined ? { version: status.version } : {}),
          }
          : { state: 'unknown' },
        ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        ...(status?.reportsUsage && ghost.manifest.node?.protocol === 'json-rpc-stdio' ? { reportsUsage: true } : {}),
        ...(accounts
          ? { accounts: { methods: accounts.methods.map((method) => ({ ...method })) } }
          : {}),
        ...(status?.remoteWorkspace ? { remoteWorkspace: true } : {}),
        ...(status?.remoteWorkspace && status?.guestWorkspace ? { guestWorkspace: true } : {}),
        ...(status?.remoteWorkspace && status?.hostToolsOnly ? { hostToolsOnly: true } : {}),
        ...(effectiveBindings !== undefined ? { boundByokModels: harness.byokModelRelay ? effectiveBindings : {} } : {}),
        ...(activeHostModelRouting?.protocols.includes('anthropic-messages') && canRelayByok && harness.byokModelRelay
          && (effectiveBindings !== undefined ? Object.values(effectiveBindings).some(models => models.length) : approvedRelay)
          ? { byokModelRelay: true as const } : {}),
        ...(activeHostModelRouting ? {
          hostModelRouting: {
            protocols: [...activeHostModelRouting.protocols],
            ...(activeHostModelRouting.providers ? { providers: [...activeHostModelRouting.providers] } : {}),
          },
        } : {}),
        ...(hostModelRoutingDeclared ? { hostModelRoutingDeclared: true as const } : {}),
        ...(harness.standaloneProvider === true ? { standaloneProvider: true as const } : {}),
        ...(status?.models ? { models: status.models.map((model) => ({ ...model, ...(model.efforts ? { efforts: [...model.efforts] } : {}), ...(model.speeds ? { speeds: [...model.speeds] } : {}) })) } : {}),
        ...(status?.modes ? { modes: [...status.modes] } : {}),
        ...(status?.defaultMode ? { defaultMode: status.defaultMode } : {}),
      });
    }
  }
  return result;
}

const MAX_USAGE_CACHE_ENTRIES = 128;

interface UsageCacheEntry {
  hasValue: boolean;
  value: GhostHarnessUsage | null;
  lastRefreshAt: number;
  lastAttemptAt: number;
  activitySeq: number;
  refreshedActivitySeq: number;
  backoffMs: number;
  backoffUntil: number;
  workerFailure: boolean | 'timeout';
}

type UsageFlightOutcome =
  | { kind: 'value'; value: GhostHarnessUsage | null; probeResult?: GhostHarnessUsage | null }
  | { kind: 'worker-failure'; timedOut?: boolean; fallbackValue: GhostHarnessUsage | null };

function usageFromFlight(outcome: UsageFlightOutcome, startedAtMs: number, options?: PluginHarnessUsageReadOptions): GhostHarnessUsage | null {
  if (outcome.kind === 'worker-failure') {
    options?.onWorkerFailure?.();
    if (outcome.timedOut) options?.onTimeout?.();
    if (options?.reportWorkerFailure) throw new Error('Plugin usage worker unavailable');
    return outcome.fallbackValue;
  }
  if (outcome.probeResult !== undefined) options?.onProbeResult?.(outcome.probeResult, startedAtMs);
  return outcome.value;
}

interface UsageFlightRecord {
  startedAtMs: number;
  op: { invalidated: boolean };
  promise: Promise<UsageFlightOutcome>;
  preview: Promise<GhostHarnessUsage>;
}

function createEngineGenerationCounter(max: number) {
  let next = 0;
  let floor = 0;
  const entries = new Map<string, number>();
  return {
    get: (key: string): number => entries.get(key) ?? floor,
    bump: (key: string): number => {
      next += 1;
      entries.delete(key);
      entries.set(key, next);
      if (entries.size > max) {
        const oldest = entries.entries().next().value;
        if (oldest) {
          floor = Math.max(floor, oldest[1]);
          entries.delete(oldest[0]);
        }
      }
      return next;
    },
    bumpAll: (): number => {
      next += 1;
      floor = next;
      entries.clear();
      return next;
    },
  };
}

function usageCacheKey(key: string, accountDir?: string): string {
  return `${key}\0${accountDir ? path.resolve(accountDir) : ''}`;
}

function ghostPluginRevision(ghost: InstalledGhost | undefined): string | undefined {
  if (!ghost) return undefined;
  const manifestVersion = ghost.manifest.version?.trim();
  const packageHash = ghost.installedPackageSha256?.trim();
  if (!manifestVersion && !packageHash) return undefined;
  return packageHash ? `${manifestVersion ?? ''}@${packageHash}` : manifestVersion;
}

function usagePersistenceVersionToken(pluginRevision?: string, agentVersion?: string): string | undefined {
  if (!pluginRevision && !agentVersion) return undefined;
  return `${pluginRevision ?? ''}\u001f${agentVersion ?? ''}`;
}

function usagePersistenceCacheKey(cacheKey: string, versionToken?: string): string {
  return versionToken ? `${cacheKey}\0v:${versionToken}` : cacheKey;
}

function harnessUsageResetTimesMs(usage: GhostHarnessUsage | null | undefined): number[] {
  if (!usage?.windows?.length) return [];
  const out: number[] = [];
  for (const window of usage.windows) {
    if (typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0) {
      out.push(window.resetsAt);
    }
  }
  return out;
}

export function createPluginHarnessRegistry(deps: PluginHarnessRegistryDeps): ReconcilablePluginHarnessRegistry {
  const listeners = new Set<(list: PluginHarness[]) => void>();
  let current: PluginHarness[] | null = null;
  let currentOwnerScope = '';
  let currentPluginRevisions = new Map<string, string | undefined>();
  let fingerprint = '[]';
  const nowFn = () => (deps.now ? deps.now() : Date.now());
  const timing: AdaptiveQuotaRefreshTiming = {
    ...ADAPTIVE_QUOTA_TIERS.pluginHarness,
    ...deps.usageTiming,
  };
  const manualCooldownMs = Math.min(MANUAL_QUOTA_REFRESH_COOLDOWN_MS, timing.activeThrottleMs);
  const usageCache = new Map<string, UsageCacheEntry>();
  const usageInFlight = new Map<string, UsageFlightRecord>();
  const engineGenerations = createEngineGenerationCounter(MAX_USAGE_CACHE_ENTRIES);
  const activeUsageOps = new Map<string, Set<{ invalidated: boolean }>>();
  const ownerUsageKeys = new Set<string>();
  const persistedKeysByCacheKey = new Map<string, string>();
  const skippedHydrationKeys = new Map<string, 'pending' | 'cleared' | 'failed'>();
  const evictedEngines = new Set<string>();
  const freshAfterEvictKeys = new Set<string>();
  const pendingPersistenceClears = new Map<string, Promise<void>>();
  let usageOwnerScope = deps.ownerScopeKey?.() ?? '';

  const registerUsageOp = (cacheKey: string): { invalidated: boolean } => {
    const op = { invalidated: false };
    let ops = activeUsageOps.get(cacheKey);
    if (!ops) {
      ops = new Set();
      activeUsageOps.set(cacheKey, ops);
    }
    ops.add(op);
    return op;
  };
  const unregisterUsageOp = (cacheKey: string, op: { invalidated: boolean }): void => {
    const ops = activeUsageOps.get(cacheKey);
    if (!ops) return;
    ops.delete(op);
    if (ops.size === 0) activeUsageOps.delete(cacheKey);
  };
  const cancelActiveUsageOps = (cacheKey: string): void => {
    const ops = activeUsageOps.get(cacheKey);
    if (!ops) return;
    for (const op of ops) op.invalidated = true;
    activeUsageOps.delete(cacheKey);
  };
  const cancelAllActiveUsageOps = (): void => {
    for (const ops of activeUsageOps.values()) {
      for (const op of ops) op.invalidated = true;
    }
    activeUsageOps.clear();
  };
  const trackOwnerUsageKey = (cacheKey: string): void => {
    ownerUsageKeys.delete(cacheKey);
    ownerUsageKeys.add(cacheKey);
    if (ownerUsageKeys.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = ownerUsageKeys.values().next().value;
      if (oldest !== undefined) ownerUsageKeys.delete(oldest);
    }
  };
  const trackPersistedUsageKey = (cacheKey: string, persistKey: string): void => {
    persistedKeysByCacheKey.delete(cacheKey);
    persistedKeysByCacheKey.set(cacheKey, persistKey);
    if (persistedKeysByCacheKey.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = persistedKeysByCacheKey.keys().next().value;
      if (oldest !== undefined) persistedKeysByCacheKey.delete(oldest);
    }
  };
  const trackFreshAfterEvictKey = (cacheKey: string): void => {
    freshAfterEvictKeys.delete(cacheKey);
    freshAfterEvictKeys.add(cacheKey);
    if (freshAfterEvictKeys.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = freshAfterEvictKeys.values().next().value;
      if (oldest !== undefined) freshAfterEvictKeys.delete(oldest);
    }
  };
  const resolveHarnessVersionToken = (cacheKey: string, scope: string): string | undefined => {
    const separator = cacheKey.indexOf('\0');
    const engineKey = separator >= 0 ? cacheKey.slice(0, separator) : cacheKey;
    if (currentOwnerScope === scope && current !== null) {
      const fromCurrent = current.find((item) => item.key === engineKey);
      if (fromCurrent) {
        return usagePersistenceVersionToken(currentPluginRevisions.get(engineKey), fromCurrent.availability.version);
      }
    }
    const live = findLiveWithGhost(engineKey, () => true);
    return live ? usagePersistenceVersionToken(ghostPluginRevision(live.ghost), live.harness.availability.version) : undefined;
  };
  const trimSkippedHydrationKeys = (): void => {
    for (const [candidate, status] of skippedHydrationKeys) {
      if (skippedHydrationKeys.size <= MAX_USAGE_CACHE_ENTRIES) break;
      if (status === 'cleared') skippedHydrationKeys.delete(candidate);
    }
    const maxProtected = MAX_USAGE_CACHE_ENTRIES * 8;
    while (skippedHydrationKeys.size > maxProtected) {
      const oldest = skippedHydrationKeys.keys().next().value;
      if (oldest === undefined) break;
      skippedHydrationKeys.delete(oldest);
    }
  };
  const invalidateUsageCacheKey = (cacheKey: string, scope = usageOwnerScope, versionToken?: string): void => {
    cancelActiveUsageOps(cacheKey);
    usageCache.delete(cacheKey);
    usageInFlight.delete(cacheKey);
    ownerUsageKeys.delete(cacheKey);
    freshAfterEvictKeys.delete(cacheKey);
    skippedHydrationKeys.delete(cacheKey);
    skippedHydrationKeys.set(cacheKey, deps.usagePersistence ? 'pending' : 'cleared');
    trimSkippedHydrationKeys();
    const knownPersistKey = persistedKeysByCacheKey.get(cacheKey);
    persistedKeysByCacheKey.delete(cacheKey);
    if (deps.usagePersistence) {
      const persistence = deps.usagePersistence;
      const resolvedToken = versionToken ?? resolveHarnessVersionToken(cacheKey, scope);
      const keysToDelete = new Set<string>([usagePersistenceCacheKey(cacheKey, resolvedToken)]);
      if (knownPersistKey) keysToDelete.add(knownPersistKey);
      const isScopeCurrent = () => (deps.ownerScopeKey?.() ?? '') === scope;
      let allCleared = true;
      const clearPromise = Promise.all(
        [...keysToDelete].map(async (pKey) => {
          try {
            if (!isScopeCurrent()) {
              allCleared = false;
              return;
            }
            const outcome = await persistence.write(pKey, null, isScopeCurrent);
            if (outcome === false || !isScopeCurrent()) allCleared = false;
          } catch {
            allCleared = false;
          }
        }),
      ).then(() => {
        if (pendingPersistenceClears.get(cacheKey) === clearPromise && skippedHydrationKeys.has(cacheKey)) {
          skippedHydrationKeys.set(cacheKey, allCleared ? 'cleared' : 'failed');
          trimSkippedHydrationKeys();
        }
      });
      pendingPersistenceClears.set(cacheKey, clearPromise);
      void clearPromise.finally(() => {
        if (pendingPersistenceClears.get(cacheKey) === clearPromise) {
          pendingPersistenceClears.delete(cacheKey);
        }
      });
    }
  };
  const syncUsageOwnerScope = (): string => {
    const scope = deps.ownerScopeKey?.() ?? '';
    if (scope !== usageOwnerScope) {
      engineGenerations.bumpAll();
      usageOwnerScope = scope;
      cancelAllActiveUsageOps();
      usageCache.clear();
      usageInFlight.clear();
      ownerUsageKeys.clear();
      persistedKeysByCacheKey.clear();
      skippedHydrationKeys.clear();
      evictedEngines.clear();
      freshAfterEvictKeys.clear();
      pendingPersistenceClears.clear();
    }
    return scope;
  };
  const getOrCreateUsageEntry = (cacheKey: string): UsageCacheEntry => {
    const existing = usageCache.get(cacheKey);
    if (existing) {
      usageCache.delete(cacheKey);
      usageCache.set(cacheKey, existing);
      return existing;
    }
    const created: UsageCacheEntry = {
      hasValue: false,
      value: null,
      lastRefreshAt: 0,
      lastAttemptAt: 0,
      activitySeq: 0,
      refreshedActivitySeq: 0,
      backoffMs: 0,
      backoffUntil: 0,
      workerFailure: false,
    };
    usageCache.set(cacheKey, created);
    if (usageCache.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = usageCache.keys().next().value;
      if (oldest !== undefined) usageCache.delete(oldest);
    }
    return created;
  };
  const evictUsageByEngineKey = (key: string, scope: string, includeDefault = false, versionToken?: string): void => {
    const prefix = `${key}\0`;
    evictedEngines.add(key);
    for (const cacheKey of [...freshAfterEvictKeys]) {
      if (cacheKey.startsWith(prefix)) freshAfterEvictKeys.delete(cacheKey);
    }
    const keys = new Set<string>(includeDefault ? [usageCacheKey(key)] : []);
    for (const cacheKey of [...usageCache.keys(), ...usageInFlight.keys(), ...ownerUsageKeys, ...activeUsageOps.keys()]) {
      if (cacheKey.startsWith(prefix)) keys.add(cacheKey);
    }
    for (const cacheKey of keys) invalidateUsageCacheKey(cacheKey, scope, versionToken);
  };
  const compute = (ghosts?: InstalledGhost[]): PluginHarness[] => projectHarnesses(deps, ghosts ?? deps.listGhosts());
  const snapshot = (list: PluginHarness[]) => list.map((item) => ({ ...item, availability: { ...item.availability } }));
  const accountsCapabilitySignature = (harness: PluginHarness): string => (
    harness.accounts
      ? harness.accounts.methods.map((method) => `${method.id}:${method.kind}`).join(',')
      : 'none'
  );
  const reconcile = (ghosts?: InstalledGhost[]): PluginHarness[] => {
    const previous = current;
    const previousPluginRevisions = currentPluginRevisions;
    const scope = syncUsageOwnerScope();
    const resolvedGhosts = ghosts ?? deps.listGhosts();
    const next = compute(resolvedGhosts);
    const revisionByGhostId = new Map(resolvedGhosts.map((item) => [installedGhostStoragePart(item), ghostPluginRevision(item)]));
    const nextPluginRevisions = new Map(next.map((item) => [item.key, revisionByGhostId.get(item.ghostId)]));
    if (previous && currentOwnerScope === scope) {
      const prevByKey = new Map(previous.map((item) => [item.key, item]));
      const nextByKey = new Map(next.map((item) => [item.key, item]));
      for (const prev of previous) {
        const after = nextByKey.get(prev.key);
        const availabilityLost = after
          && prev.availability.state !== after.availability.state
          && !(prev.availability.state === 'unknown' && after.availability.state === 'available');
        const versionChanged = Boolean(
          after
          && prev.availability.version !== after.availability.version
          && (prev.availability.version !== undefined || prev.availability.state === 'available'),
        );
        const reportsUsageChanged = Boolean(after && Boolean(prev.reportsUsage) !== Boolean(after.reportsUsage));
        const accountsCapabilityChanged = Boolean(
          after && accountsCapabilitySignature(prev) !== accountsCapabilitySignature(after),
        );
        const workspaceCapabilityChanged = Boolean(
          after && (
            Boolean(prev.remoteWorkspace) !== Boolean(after.remoteWorkspace)
            || Boolean(prev.guestWorkspace) !== Boolean(after.guestWorkspace)
            || Boolean(prev.hostToolsOnly) !== Boolean(after.hostToolsOnly)
          ),
        );
        const prevPluginRevision = previousPluginRevisions.get(prev.key);
        const nextPluginRevision = nextPluginRevisions.get(prev.key);
        const pluginRevisionChanged = prevPluginRevision !== undefined && nextPluginRevision !== prevPluginRevision;
        const invalidateUsage = !after
          || versionChanged
          || (reportsUsageChanged && prev.availability.state !== 'unknown')
          || accountsCapabilityChanged
          || workspaceCapabilityChanged
          || availabilityLost
          || pluginRevisionChanged
          || (prev.reportsUsage === true && after.availability.version !== prev.availability.version);
        if (invalidateUsage || reportsUsageChanged) engineGenerations.bump(prev.key);
        if (invalidateUsage) {
          evictUsageByEngineKey(
            prev.key,
            scope,
            prev.reportsUsage === true,
            usagePersistenceVersionToken(prevPluginRevision, prev.availability.version),
          );
        }
      }
      for (const after of next) {
        if (!prevByKey.has(after.key)) engineGenerations.bump(after.key);
      }
    }
    const nextFingerprint = JSON.stringify(next);
    const changed = nextFingerprint !== fingerprint;
    current = next;
    currentOwnerScope = scope;
    currentPluginRevisions = nextPluginRevisions;
    fingerprint = nextFingerprint;
    if (!changed) return next;
    for (const listener of [...listeners]) {
      try {
        listener(snapshot(next));
      } catch (error) {
        deps.log?.warn('plugin harness listener failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return next;
  };
  const findLiveWithGhost = (
    key: string,
    accept: (harness: PluginHarness) => boolean,
  ): { harness: PluginHarness; ghost: InstalledGhost } | undefined => {
    const separator = key.lastIndexOf(':');
    if (separator < 1 || key.length > 256) return undefined;
    const ghostId = key.slice(0, separator);
    const ghost = deps.listGhosts().find((item) => installedGhostStoragePart(item) === ghostId);
    const harness = ghost && projectHarnesses(deps, [ghost]).find((item) => item.key === key);
    return ghost && harness && accept(harness) ? { harness, ghost } : undefined;
  };
  const findLive = (key: string, accept: (harness: PluginHarness) => boolean): PluginHarness | undefined =>
    findLiveWithGhost(key, accept)?.harness;
  const isAccountDir = (harness: PluginHarness, dir: string): boolean => {
    if (!harness.accounts?.methods.length || !path.isAbsolute(dir)) return false;
    const root = deps.accountRoot?.(harness.ghostId, harness.harnessId);
    if (!root) return false;
    const relative = path.relative(path.resolve(root), path.resolve(dir));
    return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative) && !relative.includes(path.sep)
      && /^[A-Za-z0-9_-]{1,80}$/.test(relative);
  };
  return {
    list() {
      const scope = deps.ownerScopeKey?.() ?? '';
      return snapshot(current === null || scope !== currentOwnerScope ? reconcile() : current);
    },
    readPublished(key) {
      if (currentOwnerScope !== (deps.ownerScopeKey?.() ?? '')) return undefined;
      return current?.find(item => item.key === key);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    recordActivity(key, accountDir) {
      if (!key) return;
      syncUsageOwnerScope();
      const cacheKey = usageCacheKey(key, accountDir);
      trackOwnerUsageKey(cacheKey);
      const entry = getOrCreateUsageEntry(cacheKey);
      entry.activitySeq += 1;
    },
    invalidateUsage(key, accountDir) {
      const scope = syncUsageOwnerScope();
      invalidateUsageCacheKey(usageCacheKey(key, accountDir), scope);
    },
    async readUsage(key, accountDir, options) {
      const read = deps.readUsage;
      if (!read) return null;
      const scope = syncUsageOwnerScope();
      const find = () => findLiveWithGhost(key, (item) => !!item.reportsUsage
        && (accountDir === undefined || (!!item.accounts?.methods.length && isAccountDir(item, accountDir))));
      const initial = find();
      const cacheKey = usageCacheKey(key, accountDir);
      if (!initial) {
        if (usageCache.has(cacheKey) || usageInFlight.has(cacheKey) || ownerUsageKeys.has(cacheKey) || activeUsageOps.has(cacheKey)) {
          invalidateUsageCacheKey(cacheKey, scope);
        }
        return null;
      }
      const { harness, ghost } = initial;

      const harnessVersionToken = usagePersistenceVersionToken(
        ghostPluginRevision(ghost),
        harness.availability.version,
      );
      const hasAccounts = Boolean(harness.accounts);
      const cacheOnly = options?.cacheOnly === true;
      const swr = options?.staleWhileRevalidate === true && options?.force !== true;
      trackOwnerUsageKey(cacheKey);
      const op = registerUsageOp(cacheKey);
      let keepOpAlive = false;
      try {
        const isCurrent = () => {
          if (op.invalidated || (deps.ownerScopeKey?.() ?? '') !== scope) return false;
          const live = find();
          if (!live || Boolean(live.harness.accounts) !== hasAccounts) return false;
          return usagePersistenceVersionToken(ghostPluginRevision(live.ghost), live.harness.availability.version) === harnessVersionToken;
        };
        const joinFlight = async (existingFlight: UsageFlightRecord): Promise<GhostHarnessUsage | null> => {
          const cachedForSwr = usageCache.get(cacheKey);
          if (swr && cachedForSwr?.hasValue && !cachedForSwr.workerFailure) {
            return cachedForSwr.value;
          }
          if (options?.onPreview) void existingFlight.preview.then(value => {
            if (isCurrent() && !existingFlight.op.invalidated) options.onPreview?.(value);
          });
          const outcome = await existingFlight.promise;
          if (!isCurrent() || existingFlight.op.invalidated) return null;
          return usageFromFlight(outcome, existingFlight.startedAtMs, options);
        };
        const existingFlight = usageInFlight.get(cacheKey);
        if (!cacheOnly && existingFlight && !existingFlight.op.invalidated) {
          return await joinFlight(existingFlight);
        }

        const allowPersistence = Boolean(deps.usagePersistence) && !harness.accounts;
        const persistKey = usagePersistenceCacheKey(cacheKey, harnessVersionToken);
        if (allowPersistence) {
          trackPersistedUsageKey(cacheKey, persistKey);
        }

        let entry = usageCache.get(cacheKey);
        const engineEvictedCold = evictedEngines.has(key) && !freshAfterEvictKeys.has(cacheKey);
        if (!entry && allowPersistence && deps.usagePersistence && engineEvictedCold) {
          const clearOp = registerUsageOp(cacheKey);
          const isClearCurrent = () => !op.invalidated && !clearOp.invalidated && (deps.ownerScopeKey?.() ?? '') === scope;
          const clearPromise = deps.usagePersistence.write(persistKey, null, isClearCurrent)
            .then(() => undefined, () => undefined)
            .finally(() => { unregisterUsageOp(cacheKey, clearOp); });
          pendingPersistenceClears.set(cacheKey, clearPromise);
          void clearPromise.finally(() => {
            if (pendingPersistenceClears.get(cacheKey) === clearPromise) {
              pendingPersistenceClears.delete(cacheKey);
            }
          });
        } else if (!entry && allowPersistence && deps.usagePersistence && !skippedHydrationKeys.has(cacheKey)) {
          const pendingClear = pendingPersistenceClears.get(cacheKey);
          if (pendingClear) {
            await pendingClear.catch(() => undefined);
            if (!isCurrent()) return null;
            if (!cacheOnly) {
              const joinedAfterClear = usageInFlight.get(cacheKey);
              if (joinedAfterClear && !joinedAfterClear.op.invalidated) {
                return await joinFlight(joinedAfterClear);
              }
            }
          }
          if (!skippedHydrationKeys.has(cacheKey) && !(evictedEngines.has(key) && !freshAfterEvictKeys.has(cacheKey))) {
            const persisted = await deps.usagePersistence.read(persistKey).catch(() => null);
            if (!isCurrent()) return null;
            if (!cacheOnly) {
              const joinedAfterRead = usageInFlight.get(cacheKey);
              if (joinedAfterRead && !joinedAfterRead.op.invalidated) {
                return await joinFlight(joinedAfterRead);
              }
            }
            entry = usageCache.get(cacheKey);
            if (
              !entry
              && !skippedHydrationKeys.has(cacheKey)
              && !(evictedEngines.has(key) && !freshAfterEvictKeys.has(cacheKey))
              && persisted
            ) {
              const parsed = parseGhostHarnessUsage(persisted.value);
              if (parsed) {
                const hydrated = getOrCreateUsageEntry(cacheKey);
                hydrated.hasValue = true;
                hydrated.value = parsed;
                hydrated.lastRefreshAt = persisted.savedAt;
                hydrated.lastAttemptAt = persisted.savedAt;
                entry = hydrated;
              }
            }
          }
        }
        if (cacheOnly) {
          if (!entry || entry.workerFailure) return null;
          return entry.value;
        }
        const now = nowFn();
        const shouldRefresh = options?.force === true
          ? entry?.workerFailure === 'timeout' || shouldAllowManualQuotaRefresh({ now, lastAttemptAt: entry?.lastAttemptAt ?? 0, cooldownMs: manualCooldownMs })
          : shouldRefreshAdaptiveQuota({
              now,
              lastRefreshAt: entry?.lastRefreshAt ?? 0,
              hasActivitySinceRefresh: (entry?.activitySeq ?? 0) > (entry?.refreshedActivitySeq ?? 0),
              resetsAtMs: harnessUsageResetTimesMs(entry?.value),
              backoffUntil: entry?.backoffUntil,
              timing,
              treatAsActive: options?.treatAsActive,
            });
        if (!shouldRefresh && entry) {
          if (entry.workerFailure) options?.onWorkerFailure?.();
          if (entry.workerFailure === 'timeout') options?.onTimeout?.();
          if (entry.workerFailure && options?.reportWorkerFailure) {
            throw new Error('Plugin usage worker unavailable');
          }
          return entry.value;
        }

        const staleValue = swr && entry?.hasValue && !entry.workerFailure ? entry.value : undefined;
        const canReturnStale = swr && entry?.hasValue === true && !entry.workerFailure;
        const target = getOrCreateUsageEntry(cacheKey);
        const attemptSeq = target.activitySeq;
        const firstReading = Promise.withResolvers<GhostHarnessUsage>();
        const flight: Promise<UsageFlightOutcome> = (async () => {
          let previewSent = false;
          const feedback: UsageReadFeedback = {
            onPreview: raw => {
              if (previewSent || !isCurrent()) return;
              const parsed = parseGhostHarnessUsage(raw);
              if (!parsed) return;
              previewSent = true;
              firstReading.resolve(parsed);
              options?.onPreview?.(parsed);
            },
            retryTimedOutUsage: options?.force === true && entry?.workerFailure === 'timeout',
          };
          const raw = await read(harness.ghostId, harness.harnessId, accountDir, feedback);
          const settledAt = nowFn();
          if (!isCurrent()) {
            if (!op.invalidated && usageCache.get(cacheKey) === target) usageCache.delete(cacheKey);
            return { kind: 'value', value: null };
          }
          if (raw === PLUGIN_USAGE_WORKER_FAILURE || raw === PLUGIN_USAGE_TIMEOUT) {
            target.lastAttemptAt = settledAt;
            target.workerFailure = raw === PLUGIN_USAGE_TIMEOUT ? 'timeout' : true;
            target.backoffMs = nextExponentialBackoffMs(target.backoffMs, timing);
            target.backoffUntil = settledAt + target.backoffMs;
            if (target.backoffMs === 0) target.lastRefreshAt = settledAt;
            return { kind: 'worker-failure', timedOut: target.workerFailure === 'timeout', fallbackValue: target.value };
          }
          const parsed = parseGhostHarnessUsage(raw);
          if (!parsed) {
            target.lastAttemptAt = settledAt;
            target.workerFailure = false;
            target.backoffMs = nextExponentialBackoffMs(target.backoffMs, timing);
            target.backoffUntil = settledAt + target.backoffMs;
            if (target.backoffMs === 0) {
              target.hasValue = true;
              target.value = null;
              target.lastRefreshAt = settledAt;
              target.refreshedActivitySeq = Math.max(target.refreshedActivitySeq, attemptSeq);
              return { kind: 'value', value: null, probeResult: null };
            }
            return { kind: 'value', value: target.value, probeResult: null };
          }
          target.hasValue = true;
          target.value = parsed;
          target.workerFailure = false;
          target.lastRefreshAt = settledAt;
          target.lastAttemptAt = settledAt;
          target.refreshedActivitySeq = Math.max(target.refreshedActivitySeq, attemptSeq);
          target.backoffMs = 0;
          target.backoffUntil = 0;
          skippedHydrationKeys.delete(cacheKey);
          trackFreshAfterEvictKey(cacheKey);
          if (allowPersistence && deps.usagePersistence) {
            const writeOp = registerUsageOp(cacheKey);
            const isWriteCurrent = () => !writeOp.invalidated && isCurrent();
            void deps.usagePersistence.write(persistKey, parsed, isWriteCurrent)
              .catch(() => undefined)
              .finally(() => { unregisterUsageOp(cacheKey, writeOp); });
          }
          return { kind: 'value', value: parsed, probeResult: parsed };
        })();
        const flightRecord: UsageFlightRecord = { startedAtMs: now, op, promise: flight, preview: firstReading.promise };
        usageInFlight.set(cacheKey, flightRecord);
        keepOpAlive = true;
        const settleFlight = (async () => {
          try {
            const outcome = await flight;
            if (!isCurrent()) {
              return null;
            }
            return usageFromFlight(outcome, now, options);
          } catch (err) {
            if (err instanceof Error && err.message === 'Plugin usage worker unavailable') throw err;
            const failedAt = nowFn();
            if (isCurrent() && usageCache.get(cacheKey) === target) {
              target.lastAttemptAt = failedAt;
              target.workerFailure = true;
              target.backoffMs = nextExponentialBackoffMs(target.backoffMs, timing);
              target.backoffUntil = failedAt + target.backoffMs;
              if (target.backoffMs === 0) target.lastRefreshAt = failedAt;
            }
            throw err;
          } finally {
            if (usageInFlight.get(cacheKey) === flightRecord) usageInFlight.delete(cacheKey);
            unregisterUsageOp(cacheKey, op);
          }
        })();
        if (canReturnStale) {
          void settleFlight.catch(() => undefined);
          return staleValue ?? null;
        }
        return await settleFlight;
      } finally {
        if (!keepOpAlive) unregisterUsageOp(cacheKey, op);
      }
    },
    async readAccountStatus(key, accountDir) {
      const call = deps.callAccount;
      if (!call) return null;
      const find = () => findLive(key, (item) => !!item.accounts
        && (accountDir === undefined || (!!item.accounts.methods.length && isAccountDir(item, accountDir))));
      const harness = find();
      if (!harness) return null;
      const raw = await call(harness.ghostId, 'accountStatus', {
        harnessId: harness.harnessId, ...(accountDir !== undefined ? { accountDir } : {}),
      }, ACCOUNT_STATUS_TIMING);
      return find() ? parseGhostHarnessAccountStatus(raw) : null;
    },
    async loginAccount(key, accountDir, methodId, secret) {
      const call = deps.callAccount;
      const found = call ? findLiveWithGhost(key, (item) => !!item.accounts?.methods.length
        && (accountDir === undefined || isAccountDir(item, accountDir))) : undefined;
      const harness = found?.harness;
      const method = harness?.accounts?.methods.find((item) => item.id === methodId);
      if (!call || !found || !harness || !method) return { ok: false, error: 'unsupported' };
      if ((method.kind === 'secret') !== (typeof secret === 'string')
        || (secret !== undefined && (!secret.trim() || secret.length > GHOST_HARNESS_ACCOUNT_SECRET_MAX))) {
        return { ok: false, error: 'invalid-secret' };
      }
      const loginScope = syncUsageOwnerScope();
      const cacheKey = usageCacheKey(key, accountDir);
      const loginVersionToken = usagePersistenceVersionToken(
        ghostPluginRevision(found.ghost),
        harness.availability.version,
      );
      invalidateUsageCacheKey(cacheKey, loginScope, loginVersionToken);
      try {
        const raw = await call(harness.ghostId, 'accountLogin', {
          harnessId: harness.harnessId, ...(accountDir !== undefined ? { accountDir } : {}), methodId,
          ...(secret !== undefined ? { secret } : {}),
        }, PLUGIN_HARNESS_ACCOUNT_LOGIN_TIMING);
        return parseGhostHarnessAccountLoginResult(raw);
      } finally {
        if ((deps.ownerScopeKey?.() ?? '') === loginScope) {
          invalidateUsageCacheKey(cacheKey, loginScope, loginVersionToken);
        }
      }
    },
    async cancelAccountLogin(key, accountDir) {
      const call = deps.callAccount;
      const harness = call && findLive(key, (item) => !!item.accounts?.methods.length
        && (accountDir === undefined || isAccountDir(item, accountDir)));
      if (!call || !harness) return;
      await call(harness.ghostId, 'accountLoginCancel', {
        harnessId: harness.harnessId, ...(accountDir !== undefined ? { accountDir } : {}),
      }, ACCOUNT_STATUS_TIMING);
    },
    async spawn(key, options) {
      let harness: PluginHarness;
      try {
        const current = compute().find((item) => item.key === key);
        if (!current) throw new Error(`Task engine ${key} is not available: the plugin is not enabled, approved or declaring it`);
        if (current.availability.state === 'unavailable') {
          throw new Error(`Task engine ${current.name} is unavailable${current.availability.message ? `: ${current.availability.message}` : ''}`);
        }
        if (options?.accountDir !== undefined && !isAccountDir(current, options.accountDir)) {
          throw new Error(`Task engine ${current.name} cannot run on this account`);
        }
        if ((options?.remoteWorkspace || options?.guestWorkspace) && !current.remoteWorkspace) {
          throw new Error(`Task engine ${current.name} cannot run a task whose files are on another computer`);
        }
        if (options?.guestWorkspace && !current.guestWorkspace) {
          throw new Error(`Task engine ${current.name} cannot be shared with other accounts`);
        }
        if (options?.hostToolsOnly && (!options.remoteWorkspace || options.guestWorkspace || !current.hostToolsOnly)) {
          throw new Error('[REMOTE_AGENT_UNSUPPORTED] This plugin engine does not support application tools only.');
        }
        if (options?.hostModelProxy) {
          const { byokRelay, protocol } = options.hostModelProxy;
          if (byokRelay && (!current.byokModelRelay
            || !current.hostModelRouting?.protocols.includes('anthropic-messages') || !byokRelay.current())) {
            throw new AcpConnectionClosedError({
              reason: 'closed-by-client', hostStopReason: 'byok-model-relay-revoked',
              ...(byokRelay.bindingRemoved?.() ? { byokBindingRemoved: true } as const : {}),
            });
          }
          if (!current.hostModelRouting?.protocols.includes(protocol)) {
            throw new Error(`Task engine ${current.name} does not support host model routing for protocol ${options.hostModelProxy.protocol}`);
          }
        }
        harness = current;
      } catch (error) {
        throw new AgentStartupStoppedError(error);
      }
      const spawnOptions: PluginHarnessSpawnOptions = {
        ...(options?.remoteWorkspace || options?.guestWorkspace ? { remoteWorkspace: true } : {}),
        ...(options?.guestWorkspace ? { guestWorkspace: true } : {}),
        ...(options?.hostToolsOnly ? { hostToolsOnly: true } : {}),
        ...(options?.accountDir !== undefined ? { accountDir: options.accountDir } : {}),
        ...(!options?.remoteWorkspace && !options?.guestWorkspace && !options?.hostToolsOnly && options?.workingDir
          ? { workingDir: options.workingDir } : {}),
        ...(options?.hostModelProxy ? { hostModelProxy: options.hostModelProxy } : {}),
      };
      return Object.keys(spawnOptions).length
        ? deps.spawn(harness.ghostId, harness.harnessId, spawnOptions)
        : deps.spawn(harness.ghostId, harness.harnessId);
    },
    engineGeneration(key) {
      syncUsageOwnerScope();
      return engineGenerations.get(key);
    },
    reconcile(ghosts) {
      reconcile(ghosts);
    },
    invalidate() {
      engineGenerations.bumpAll();
      current = null;
      currentOwnerScope = '';
      currentPluginRevisions = new Map();
      cancelAllActiveUsageOps();
      usageCache.clear();
      usageInFlight.clear();
      ownerUsageKeys.clear();
      persistedKeysByCacheKey.clear();
      skippedHydrationKeys.clear();
      evictedEngines.clear();
      freshAfterEvictKeys.clear();
      pendingPersistenceClears.clear();
    },
  };
}

const UNCONFIGURED: PluginHarnessRegistryDeps = {
  listGhosts: () => [],
  isAvailable: () => false,
  readAvailability: () => ({}),
  uiLocale: () => 'en',
  spawn: async () => { throw new Error('Plugin task engines are not ready'); },
};

let registryDeps: PluginHarnessRegistryDeps = UNCONFIGURED;
const registry = createPluginHarnessRegistry({
  listGhosts: () => registryDeps.listGhosts(),
  canRelayByokModels: (ghostId) => registryDeps.canRelayByokModels?.(ghostId) === true,
  boundByokModels: (ghostId) => registryDeps.boundByokModels?.(ghostId),
  isAvailable: (ghostId) => registryDeps.isAvailable(ghostId),
  readAvailability: (ghostId) => registryDeps.readAvailability(ghostId),
  uiLocale: () => registryDeps.uiLocale(),
  spawn: (ghostId, harnessId, options) => (options ? registryDeps.spawn(ghostId, harnessId, options) : registryDeps.spawn(ghostId, harnessId)),
  readUsage: (ghostId, harnessId, accountDir, feedback) => registryDeps.readUsage?.(ghostId, harnessId, accountDir, feedback) ?? Promise.resolve(null),
  callAccount: async (ghostId, method, params, timing) => registryDeps.callAccount?.(ghostId, method, params, timing),
  accountRoot: (ghostId, harnessId) => registryDeps.accountRoot?.(ghostId, harnessId) ?? null,
  ownerScopeKey: () => registryDeps.ownerScopeKey?.() ?? '',
  get usagePersistence() {
    return registryDeps.usagePersistence;
  },
  now: () => (registryDeps.now ? registryDeps.now() : Date.now()),
  log: { warn: (message, meta) => registryDeps.log?.warn(message, meta) },
});

export function configurePluginHarnessRegistry(deps: PluginHarnessRegistryDeps): void {
  registryDeps = deps;
  registry.invalidate();
}

export function reconcilePluginHarnesses(ghosts?: InstalledGhost[]): void {
  registry.reconcile(ghosts);
}

export function readPluginHarnessUsage(
  key: string,
  accountDir?: string,
  options?: PluginHarnessUsageReadOptions,
): Promise<GhostHarnessUsage | null> {
  return registry.readUsage(key, accountDir, options);
}

export function invalidatePluginHarnessUsage(key: string, accountDir?: string): void {
  registry.invalidateUsage(key, accountDir);
}

const harnessActivityListeners = new Set<(key: string) => void>();

export function onPluginHarnessActivity(listener: (key: string) => void): () => void {
  harnessActivityListeners.add(listener);
  return () => { harnessActivityListeners.delete(listener); };
}

export function recordPluginHarnessActivity(key: string, accountDir?: string): void {
  registry.recordActivity(key, accountDir);
  for (const listener of harnessActivityListeners) {
    try { listener(key); } catch { }
  }
}

export interface PluginEngineTurnProbe {
  isTurnRunning?(): boolean;
}

const revokedByokStops = new Map<string, Set<{ stop: Promise<void>; exited: Promise<void> }>>();

export function trackRevokedByokEngineStop(ghostId: string, stop: Promise<void>, exited = stop): void {
  const pending = revokedByokStops.get(ghostId) ?? new Set();
  revokedByokStops.set(ghostId, pending);
  const entry = { stop, exited };
  pending.add(entry);
  void exited.finally(() => {
    pending.delete(entry);
    if (!pending.size && revokedByokStops.get(ghostId) === pending) revokedByokStops.delete(ghostId);
  }).catch(() => {});
}

export async function waitForRevokedByokEngineStops(ghostId: string): Promise<void> {
  const pending = revokedByokStops.get(ghostId);
  if (pending) await Promise.all([...pending].map(entry => entry.stop));
}

export function waitForRevokedByokEngineExits(ghostId: string): Promise<void> {
  return Promise.all([...(revokedByokStops.get(ghostId) ?? [])].map(entry => entry.exited)).then(() => {});
}

const liveEngineSessions = new Map<string, Set<PluginEngineTurnProbe>>();
const engineActivityListeners = new Set<(ghostId: string) => void>();
const engineIdleListeners = new Set<(ghostId: string) => void>();

export function onPluginEngineTurnActivity(listener: (ghostId: string) => void): () => void {
  engineActivityListeners.add(listener);
  return () => { engineActivityListeners.delete(listener); };
}

export function onPluginEngineTurnIdle(listener: (ghostId: string) => void): () => void {
  engineIdleListeners.add(listener);
  return () => { engineIdleListeners.delete(listener); };
}

function schedulePluginEngineIdleCheck(ghostId: string): void {
  queueMicrotask(() => {
    if (countRunningPluginEngineTurns(ghostId) !== 0) return;
    for (const listener of engineIdleListeners) {
      try { listener(ghostId); } catch { }
    }
  });
}

export function notifyPluginEngineTurnActivity(ghostId: string, options?: { checkIdle?: boolean }): void {
  for (const listener of engineActivityListeners) {
    try { listener(ghostId); } catch { }
  }
  if (options?.checkIdle) {
    schedulePluginEngineIdleCheck(ghostId);
  }
}

export function trackPluginEngineSession(ghostId: string, session: PluginEngineTurnProbe): () => void {
  const sessions = liveEngineSessions.get(ghostId) ?? new Set<PluginEngineTurnProbe>();
  sessions.add(session);
  liveEngineSessions.set(ghostId, sessions);
  return () => {
    const current = liveEngineSessions.get(ghostId);
    if (!current) return;
    current.delete(session);
    if (current.size === 0) liveEngineSessions.delete(ghostId);
    schedulePluginEngineIdleCheck(ghostId);
  };
}

export function countRunningPluginEngineTurns(ghostId: string): number {
  let count = 0;
  for (const session of liveEngineSessions.get(ghostId) ?? []) {
    try {
      if (session.isTurnRunning?.() === true) count += 1;
    } catch {
    }
  }
  return count;
}

export function hasRunningPluginEngineTurn(ghostId: string): boolean {
  return countRunningPluginEngineTurns(ghostId) > 0;
}

export function countAllRunningPluginEngineTurns(): number {
  let count = 0;
  for (const ghostId of liveEngineSessions.keys()) {
    count += countRunningPluginEngineTurns(ghostId);
  }
  return count;
}

export function countPendingRevokedByokEngineStops(): number {
  let count = 0;
  for (const entries of revokedByokStops.values()) {
    count += entries.size;
  }
  return count;
}

export function resetPluginEngineSessionsForTests(): void {
  liveEngineSessions.clear();
}

export function readPluginHarnessAccountStatus(key: string, accountDir?: string): Promise<GhostHarnessAccountStatus | null> {
  return registry.readAccountStatus(key, accountDir);
}

export function loginPluginHarnessAccount(
  key: string, accountDir: string | undefined, methodId: string, secret?: string,
): Promise<GhostHarnessAccountLoginResult> {
  return registry.loginAccount(key, accountDir, methodId, secret);
}

export function cancelPluginHarnessAccountLogin(key: string, accountDir: string | undefined): Promise<void> {
  return registry.cancelAccountLogin(key, accountDir);
}

export function readPublishedPluginHarness(key: string): PluginHarness | undefined {
  return registry.readPublished(key);
}

export function getPluginHarnessRegistry(): PluginHarnessRegistry {
  return registry;
}

export const PLUGIN_HARNESS_REFRESH_COOLDOWN_MS = 10 * 60 * 1000;
const lastRefreshRequestAt = new Map<string, number>();

export function requestPluginHarnessRefresh(now = Date.now(), targetGhostId?: string): void {
  const send = registryDeps.requestRefresh;
  if (!send) return;
  const harnesses = registry.list();
  const ghostIds = new Set(
    (targetGhostId ? harnesses.filter((harness) => harness.ghostId === targetGhostId) : harnesses)
      .map((harness) => harness.ghostId),
  );
  for (const ghostId of ghostIds) {
    const last = lastRefreshRequestAt.get(ghostId);
    if (last !== undefined && now - last < PLUGIN_HARNESS_REFRESH_COOLDOWN_MS) continue;
    if (send(ghostId)) lastRefreshRequestAt.set(ghostId, now);
  }
}

export function resetPluginHarnessRefreshForTests(): void {
  lastRefreshRequestAt.clear();
}
