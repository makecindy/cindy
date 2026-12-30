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
  list(): PluginHarness[];
  onChange(listener: (list: PluginHarness[]) => void): () => void;
  spawn(key: string, options?: PluginHarnessSpawnOptions): Promise<NodeWorkerProcess>;
  engineGeneration?(key: string): number;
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
    write(cacheKey: string, value: GhostHarnessUsage | null, isCurrent: () => boolean): Promise<void>;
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
  generation: number;
  promise: Promise<UsageFlightOutcome>;
  preview: Promise<GhostHarnessUsage>;
}

function usageCacheKey(key: string, accountDir?: string, hasAccounts = false): string {
  if (accountDir) return `${key}\0${path.resolve(accountDir)}`;
  return hasAccounts ? `${key}\0accounts` : `${key}\0`;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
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
  let fingerprint = '[]';
  const nowFn = () => (deps.now ? deps.now() : Date.now());
  const timing: AdaptiveQuotaRefreshTiming = {
    ...ADAPTIVE_QUOTA_TIERS.pluginHarness,
    ...deps.usageTiming,
  };
  const manualCooldownMs = Math.min(MANUAL_QUOTA_REFRESH_COOLDOWN_MS, timing.activeThrottleMs);
  const usageCache = new Map<string, UsageCacheEntry>();
  const usageInFlight = new Map<string, UsageFlightRecord>();
  const usageGenerations = new Map<string, number>();
  const invalidatedUsageKeys = new Set<string>();
  const engineGenerations = createEngineGenerationCounter(MAX_USAGE_CACHE_ENTRIES);
  const usageEngineGenerations = createEngineGenerationCounter(MAX_USAGE_CACHE_ENTRIES);
  const evictedEngineGenerations = new Map<string, number>();
  let evictedEngineFloor = 0;
  const freshCacheKeyGenerations = new Map<string, number>();
  let usageOwnerScope = deps.ownerScopeKey?.() ?? '';

  const recordEvictedEngineGeneration = (key: string, generation: number): void => {
    evictedEngineGenerations.delete(key);
    evictedEngineGenerations.set(key, generation);
    if (evictedEngineGenerations.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = evictedEngineGenerations.entries().next().value;
      if (oldest) {
        evictedEngineFloor = Math.max(evictedEngineFloor, oldest[1]);
        evictedEngineGenerations.delete(oldest[0]);
      }
    }
  };
  const canHydratePersistence = (key: string, cacheKey: string): boolean => {
    if (invalidatedUsageKeys.has(cacheKey)) return false;
    const evictedAt = evictedEngineGenerations.get(key) ?? evictedEngineFloor;
    if (evictedAt > 0 && (freshCacheKeyGenerations.get(cacheKey) ?? 0) < evictedAt) return false;
    return true;
  };

  const bumpUsageGeneration = (cacheKey: string): void => {
    const next = (usageGenerations.get(cacheKey) ?? 0) + 1;
    usageGenerations.delete(cacheKey);
    usageGenerations.set(cacheKey, next);
    if (usageGenerations.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = usageGenerations.keys().next().value;
      if (oldest !== undefined) usageGenerations.delete(oldest);
    }
  };
  const invalidateUsageCacheKey = (cacheKey: string): void => {
    bumpUsageGeneration(cacheKey);
    usageCache.delete(cacheKey);
    usageInFlight.delete(cacheKey);
    invalidatedUsageKeys.delete(cacheKey);
    invalidatedUsageKeys.add(cacheKey);
    if (invalidatedUsageKeys.size > MAX_USAGE_CACHE_ENTRIES) {
      const oldest = invalidatedUsageKeys.keys().next().value;
      if (oldest !== undefined) invalidatedUsageKeys.delete(oldest);
    }
  };
  const invalidateUsageTarget = (key: string, accountDir?: string): void => {
    if (accountDir === undefined) {
      invalidateUsageCacheKey(usageCacheKey(key, undefined, false));
      invalidateUsageCacheKey(usageCacheKey(key, undefined, true));
      return;
    }
    invalidateUsageCacheKey(usageCacheKey(key, accountDir));
  };
  const syncUsageOwnerScope = (): string => {
    const scope = deps.ownerScopeKey?.() ?? '';
    if (scope !== usageOwnerScope) {
      usageOwnerScope = scope;
      for (const cacheKey of new Set([...usageCache.keys(), ...usageInFlight.keys()])) {
        bumpUsageGeneration(cacheKey);
      }
      usageCache.clear();
      usageInFlight.clear();
      invalidatedUsageKeys.clear();
      evictedEngineGenerations.clear();
      evictedEngineFloor = 0;
      freshCacheKeyGenerations.clear();
      engineGenerations.bumpAll();
      usageEngineGenerations.bumpAll();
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
  const evictUsageByEngineKey = (key: string): void => {
    const nextGen = usageEngineGenerations.bump(key);
    recordEvictedEngineGeneration(key, nextGen);
    const prefix = `${key}\0`;
    invalidateUsageTarget(key);
    for (const cacheKey of new Set([...usageCache.keys(), ...usageInFlight.keys()])) {
      if (cacheKey.startsWith(prefix)) invalidateUsageCacheKey(cacheKey);
    }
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
    const scope = syncUsageOwnerScope();
    const next = compute(ghosts);
    if (previous) {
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
        const lifecycleChanged = !after
          || availabilityLost
          || versionChanged
          || reportsUsageChanged
          || accountsCapabilityChanged
          || workspaceCapabilityChanged;
        if (lifecycleChanged) {
          evictUsageByEngineKey(prev.key);
          engineGenerations.bump(prev.key);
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
  const findLive = (key: string, accept: (harness: PluginHarness) => boolean): PluginHarness | undefined => {
    const separator = key.lastIndexOf(':');
    if (separator < 1 || key.length > 256) return undefined;
    const ghostId = key.slice(0, separator);
    const ghost = deps.listGhosts().find((item) => installedGhostStoragePart(item) === ghostId);
    const harness = ghost && projectHarnesses(deps, [ghost]).find((item) => item.key === key);
    return harness && accept(harness) ? harness : undefined;
  };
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
      const hasAccounts = accountDir === undefined && Boolean(findLive(key, (item) => !!item.accounts?.methods.length));
      const entry = getOrCreateUsageEntry(usageCacheKey(key, accountDir, hasAccounts));
      entry.activitySeq += 1;
    },
    invalidateUsage(key, accountDir) {
      syncUsageOwnerScope();
      invalidateUsageTarget(key, accountDir);
    },
    async readUsage(key, accountDir, options) {
      const read = deps.readUsage;
      if (!read) return null;
      const scope = syncUsageOwnerScope();
      const find = () => findLive(key, (item) => !!item.reportsUsage
        && (accountDir === undefined || (!!item.accounts?.methods.length && isAccountDir(item, accountDir))));
      const harness = find();
      if (!harness) {
        invalidateUsageTarget(key, accountDir);
        return null;
      }
      const hasAccounts = Boolean(harness.accounts?.methods.length);
      const cacheKey = usageCacheKey(key, accountDir, hasAccounts);
      const startEngineGen = engineGenerations.get(key);
      const startUsageEngineGen = usageEngineGenerations.get(key);
      const matchesLive = () => {
        const latest = find();
        return Boolean(latest && Boolean(latest.accounts?.methods.length) === hasAccounts);
      };
      const engineUnchanged = () => engineGenerations.get(key) === startEngineGen
        && usageEngineGenerations.get(key) === startUsageEngineGen;

      const currentGen = usageGenerations.get(cacheKey) ?? 0;
      const isCurrent = () => (deps.ownerScopeKey?.() ?? '') === scope
        && (usageGenerations.get(cacheKey) ?? 0) === currentGen && engineUnchanged() && matchesLive();
      const cacheOnly = options?.cacheOnly === true;
      const swr = options?.staleWhileRevalidate === true && options?.force !== true;
      let entry = usageCache.get(cacheKey);
      const existingFlight = usageInFlight.get(cacheKey);
      if (!cacheOnly && existingFlight && existingFlight.generation === currentGen) {
        if (swr && entry?.hasValue && !entry.workerFailure) {
          return entry.value;
        }
        if (options?.onPreview) void existingFlight.preview.then(value => {
          if (isCurrent()) options.onPreview?.(value);
        });
        const outcome = await existingFlight.promise;
        if (!isCurrent()) return null;
        return usageFromFlight(outcome, existingFlight.startedAtMs, options);
      }

      if (!entry && deps.usagePersistence && canHydratePersistence(key, cacheKey)) {
        const persisted = await deps.usagePersistence.read(cacheKey).catch(() => null);
        if (!isCurrent()) return null;
        entry = usageCache.get(cacheKey);
        if (!entry && persisted) {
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
      const startGen = usageGenerations.get(cacheKey) ?? 0;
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
        if ((deps.ownerScopeKey?.() ?? '') !== scope || (usageGenerations.get(cacheKey) ?? 0) !== startGen || !engineUnchanged() || !matchesLive()) {
          if ((usageGenerations.get(cacheKey) ?? 0) === startGen) usageCache.delete(cacheKey);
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
        if (raw === null || raw === undefined) {
          target.lastAttemptAt = settledAt;
          target.workerFailure = false;
          target.backoffMs = nextExponentialBackoffMs(target.backoffMs, timing);
          target.backoffUntil = settledAt + target.backoffMs;
          if (target.backoffMs === 0) {
            target.hasValue = true;
            target.value = null;
            target.lastRefreshAt = settledAt;
            target.refreshedActivitySeq = Math.max(target.refreshedActivitySeq, attemptSeq);
            invalidatedUsageKeys.delete(cacheKey);
            setBoundedMap(freshCacheKeyGenerations, cacheKey, startUsageEngineGen, MAX_USAGE_CACHE_ENTRIES);
            return { kind: 'value', value: null, probeResult: null };
          }
          return { kind: 'value', value: target.value, probeResult: null };
        }
        const parsed = parseGhostHarnessUsage(raw) ?? null;
        target.hasValue = true;
        target.value = parsed;
        target.workerFailure = false;
        target.lastRefreshAt = settledAt;
        target.lastAttemptAt = settledAt;
        target.refreshedActivitySeq = Math.max(target.refreshedActivitySeq, attemptSeq);
        target.backoffMs = 0;
        target.backoffUntil = 0;
        invalidatedUsageKeys.delete(cacheKey);
        setBoundedMap(freshCacheKeyGenerations, cacheKey, startUsageEngineGen, MAX_USAGE_CACHE_ENTRIES);
        if (deps.usagePersistence) {
          void deps.usagePersistence.write(cacheKey, parsed, isCurrent);
        }
        return { kind: 'value', value: parsed, probeResult: parsed };
      })();
      const flightRecord: UsageFlightRecord = { startedAtMs: now, generation: startGen, promise: flight, preview: firstReading.promise };
      usageInFlight.set(cacheKey, flightRecord);
      const settleFlight = (async () => {
        try {
          const outcome = await flight;
          if ((deps.ownerScopeKey?.() ?? '') !== scope || (usageGenerations.get(cacheKey) ?? 0) !== startGen || !engineUnchanged() || !matchesLive()) {
            return null;
          }
          return usageFromFlight(outcome, now, options);
        } catch (err) {
          if (err instanceof Error && err.message === 'Plugin usage worker unavailable') throw err;
          const failedAt = nowFn();
          if ((deps.ownerScopeKey?.() ?? '') === scope && (usageGenerations.get(cacheKey) ?? 0) === startGen && engineUnchanged()) {
            target.lastAttemptAt = failedAt;
            target.workerFailure = true;
            target.backoffMs = nextExponentialBackoffMs(target.backoffMs, timing);
            target.backoffUntil = failedAt + target.backoffMs;
            if (target.backoffMs === 0) target.lastRefreshAt = failedAt;
          }
          throw err;
        } finally {
          if (usageInFlight.get(cacheKey) === flightRecord) usageInFlight.delete(cacheKey);
        }
      })();
      if (canReturnStale) {
        void settleFlight.catch(() => undefined);
        return staleValue ?? null;
      }
      return settleFlight;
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
      const harness = call && findLive(key, (item) => !!item.accounts?.methods.length
        && (accountDir === undefined || isAccountDir(item, accountDir)));
      const method = harness?.accounts?.methods.find((item) => item.id === methodId);
      if (!call || !harness || !method) return { ok: false, error: 'unsupported' };
      if ((method.kind === 'secret') !== (typeof secret === 'string')
        || (secret !== undefined && (!secret.trim() || secret.length > GHOST_HARNESS_ACCOUNT_SECRET_MAX))) {
        return { ok: false, error: 'invalid-secret' };
      }
      invalidateUsageTarget(key, accountDir);
      const raw = await call(harness.ghostId, 'accountLogin', {
        harnessId: harness.harnessId, ...(accountDir !== undefined ? { accountDir } : {}), methodId,
        ...(secret !== undefined ? { secret } : {}),
      }, PLUGIN_HARNESS_ACCOUNT_LOGIN_TIMING);
      invalidateUsageTarget(key, accountDir);
      return parseGhostHarnessAccountLoginResult(raw);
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
      current = null;
      currentOwnerScope = '';
      for (const cacheKey of new Set([...usageCache.keys(), ...usageInFlight.keys()])) {
        bumpUsageGeneration(cacheKey);
      }
      usageCache.clear();
      usageInFlight.clear();
      invalidatedUsageKeys.clear();
      evictedEngineGenerations.clear();
      evictedEngineFloor = 0;
      freshCacheKeyGenerations.clear();
      engineGenerations.bumpAll();
      usageEngineGenerations.bumpAll();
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
