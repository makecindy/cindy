import type { ProviderView } from '@cindy/model-providers';

import { isIpcError } from '../../shared/ipc-errors.js';
import {
  BUILTIN_REFRESHABLE_PROVIDER_IDS,
  LOCAL_PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS,
  LOCAL_PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS,
  isAutoRefreshableCustomProviderView,
  isBuiltinRefreshableProviderId,
  isFailureRetryProviderModelAutoRefreshTrigger,
  isForcedProviderModelAutoRefreshTrigger,
  type BuiltinRefreshableProviderId,
  type ProviderModelAutoRefreshTrigger,
} from '../../shared/providerModelRefresh.js';
import { createLogger, type Logger } from '../logger.js';
import { refreshModelsWithCatalog } from './provider-model-refresh.js';

export const PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS = 30 * 60_000;
export const PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS = 5 * 60_000;
export const PROVIDER_MODEL_FOREGROUND_BACKGROUND_THRESHOLD_MS = 15 * 60_000;
export const PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS = 4 * 60 * 60_000;
export const PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_JITTER_MS = 30 * 60_000;

export type CatalogRefreshOutcome = void | { changed: boolean };

export interface BackgroundCatalogCheckOutcome {
  checked: boolean;
  changed: boolean;
  nextDelayMs: number;
}

export interface ProviderModelAutoRefreshDeps {
  listProviders(options: { allowSideEffects: true }): Promise<ProviderView[]>;
  refreshProvider(providerId: BuiltinRefreshableProviderId): Promise<void>;
  refreshCustomProvider?: (providerId: string) => Promise<void>;
  refreshCatalog?: () => Promise<CatalogRefreshOutcome>;
  localCustomCooldownMs?: number;
  localCustomFailureCooldownMs?: number;
  getScopeKey?: () => string | number;
  now(): number;
  log: Pick<Logger, 'debug' | 'warn'>;
}

export type ProviderModelRefreshExecution = Pick<ProviderModelAutoRefreshDeps,
  'listProviders' | 'refreshProvider' | 'refreshCustomProvider' | 'refreshCatalog'> & { assertCurrent(): void };

export interface ProviderModelRefreshCoordinator {
  requestAutoRefresh(
    trigger: ProviderModelAutoRefreshTrigger,
    providerIds?: readonly BuiltinRefreshableProviderId[],
    execution?: ProviderModelRefreshExecution,
  ): Promise<void>;
  checkCatalogInBackground(minIntervalMs?: number): Promise<BackgroundCatalogCheckOutcome>;
  refreshManually(providerId: BuiltinRefreshableProviderId, execution?: ProviderModelRefreshExecution): Promise<void>;
  resetCooldowns(providerId?: string): void;
}

export function createProviderModelRefreshCoordinator(
  deps: ProviderModelAutoRefreshDeps,
  cooldownMs = PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS,
  failureCooldownMs = PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS,
): ProviderModelRefreshCoordinator {
  const inFlight = new Map<
    string,
    {
      promise: Promise<void>;
      scopeGeneration: number;
      providerGeneration: number;
      forced: boolean;
    }
  >();
  const forcedFollowUp = new Map<string, Promise<void>>();
  const lastAttemptAt = new Map<string, number>();
  const lastFailureAt = new Map<string, number>();
  const providerGenerations = new Map<string, number>();
  const customCooldownMs = deps.localCustomCooldownMs ?? LOCAL_PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS;
  const customFailureCooldownMs =
    deps.localCustomFailureCooldownMs ?? LOCAL_PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
  let catalogInflight: { promise: Promise<boolean>; scopeGeneration: number } | null = null;
  let catalogLastAttemptAt: number | undefined;
  let catalogLastFailureAt: number | undefined;
  let catalogStartupGraceUntil: number | undefined;
  let scopeKey = deps.getScopeKey?.();
  let scopeGeneration = 0;

  function syncScope(): void {
    const nextScopeKey = deps.getScopeKey?.();
    if (nextScopeKey === scopeKey) return;
    scopeKey = nextScopeKey;
    scopeGeneration += 1;
    lastAttemptAt.clear();
    lastFailureAt.clear();
    inFlight.clear();
    forcedFollowUp.clear();
    providerGenerations.clear();
    catalogInflight = null;
    catalogLastAttemptAt = undefined;
    catalogLastFailureAt = undefined;
    catalogStartupGraceUntil = undefined;
    deps.log.debug('provider model auto-refresh scope changed', { scopeGeneration });
  }

  function resetCooldowns(providerId?: string): void {
    if (providerId) {
      lastAttemptAt.delete(providerId);
      lastFailureAt.delete(providerId);
      providerGenerations.set(
        providerId,
        (providerGenerations.get(providerId) ?? 0) + 1,
      );
      inFlight.delete(providerId);
      forcedFollowUp.delete(providerId);
      return;
    }
    lastAttemptAt.clear();
    lastFailureAt.clear();
    catalogLastAttemptAt = undefined;
    catalogLastFailureAt = undefined;
    catalogStartupGraceUntil = undefined;
  }

  async function refreshCatalogAutomatically(
    trigger: ProviderModelAutoRefreshTrigger,
    execution?: ProviderModelRefreshExecution,
  ): Promise<boolean> {
    const catalog = (execution ?? deps).refreshCatalog?.bind(execution ?? deps);
    if (!catalog) return false;
    syncScope();
    if (trigger === 'startup') {
      catalogStartupGraceUntil =
        deps.now() + PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
      return false;
    }
    if (trigger === 'catalog-updated') {
      return false;
    }
    if (catalogInflight?.scopeGeneration === scopeGeneration) {
      return catalogInflight.promise;
    }
    const now = deps.now();
    const retryFailed = isFailureRetryProviderModelAutoRefreshTrigger(trigger);
    if (catalogStartupGraceUntil !== undefined) {
      if (now < catalogStartupGraceUntil && !retryFailed) {
        deps.log.debug('model catalog auto-refresh skipped by startup grace', {
          trigger,
          remainingMs: catalogStartupGraceUntil - now,
        });
        return false;
      }
      catalogStartupGraceUntil = undefined;
    }
    const cooldownStartedAt = catalogLastFailureAt ?? catalogLastAttemptAt;
    const cooldownMs = catalogLastFailureAt === undefined
      ? PROVIDER_MODEL_AUTO_REFRESH_COOLDOWN_MS
      : PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS;
    if (
      cooldownStartedAt !== undefined &&
      now - cooldownStartedAt < cooldownMs &&
      !(retryFailed && catalogLastFailureAt !== undefined)
    ) {
      deps.log.debug('model catalog auto-refresh skipped by cooldown', {
        trigger,
        cooldown: catalogLastFailureAt === undefined ? 'normal' : 'failure-retry',
        remainingMs: cooldownMs - (now - cooldownStartedAt),
      });
      return false;
    }

    const generation = scopeGeneration;
    catalogLastAttemptAt = now;
    const flight = Promise.resolve()
      .then(() => { execution?.assertCurrent(); return catalog(); })
      .then(
        (outcome) => {
          if (scopeGeneration === generation) catalogLastFailureAt = undefined;
          return outcome?.changed === true;
        },
        (error: unknown) => {
          if (scopeGeneration === generation) catalogLastFailureAt = deps.now();
          deps.log.warn('model catalog auto-refresh failed', {
            trigger,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        },
      )
      .finally(() => {
        if (catalogInflight?.promise === flight) catalogInflight = null;
      });
    catalogInflight = { promise: flight, scopeGeneration: generation };
    return flight;
  }

  async function refreshConnectedProviders(
    trigger: ProviderModelAutoRefreshTrigger,
    providerIds?: readonly BuiltinRefreshableProviderId[],
    catalogRefresh?: Promise<boolean>,
    execution?: ProviderModelRefreshExecution,
  ): Promise<void> {
    let providers: ProviderView[];
    try {
      providers = await (execution ?? deps).listProviders({ allowSideEffects: true });
    } catch (err) {
      deps.log.warn('provider model auto-refresh could not list providers', {
        trigger,
        error: err instanceof Error ? err.message : String(err),
      });
      await catalogRefresh;
      execution?.assertCurrent();
      return;
    }

    const catalogChanged = catalogRefresh ? await catalogRefresh : false;
    execution?.assertCurrent();
    syncScope();
    const connectedIds = new Set<BuiltinRefreshableProviderId>();
    const connectedCustomIds = new Set<string>();
    const customRefresher = execution?.refreshCustomProvider ?? deps.refreshCustomProvider;
    const includeCustomProviders =
      providerIds === undefined &&
      trigger !== 'catalog-updated' &&
      typeof customRefresher === 'function';
    for (const provider of providers) {
      const subscription = provider.subscriptionAccountPool ?? provider.subscriptionPool;
      const refreshId = subscription ?? provider.id;
      if (
        (provider.source === 'builtin' || subscription === 'anthropic' || subscription === 'openai') &&
        provider.connected &&
        isBuiltinRefreshableProviderId(refreshId)
      ) {
        connectedIds.add(refreshId);
      } else if (includeCustomProviders && isAutoRefreshableCustomProviderView(provider)) {
        connectedCustomIds.add(provider.id);
      }
    }

    const requestedIds = providerIds ?? BUILTIN_REFRESHABLE_PROVIDER_IDS;
    const ids = requestedIds.filter((id) => connectedIds.has(id));
    const customIds = [...connectedCustomIds];
    const force = isForcedProviderModelAutoRefreshTrigger(trigger) || catalogChanged;
    const retryFailed = isFailureRetryProviderModelAutoRefreshTrigger(trigger);
    const allTargets: Array<{ id: string; custom: boolean }> = [
      ...ids.map((id) => ({ id, custom: false })),
      ...customIds.map((id) => ({ id, custom: true })),
    ];
    const results = await Promise.allSettled(
      allTargets.map((target) =>
        target.custom
          ? refreshCustom(target.id, force, false, retryFailed, execution)
          : refresh(target.id as BuiltinRefreshableProviderId, force, false, retryFailed, execution),
      ),
    );
    if (results.some(result => result.status === 'rejected')) execution?.assertCurrent();
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') return;
      deps.log.warn('provider model auto-refresh failed', {
        trigger,
        providerId: allTargets[index]?.id,
        error:
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
      });
    });
  }

  function refreshByKey(
    key: string,
    run: () => Promise<void>,
    normalCooldownMs: number,
    failCooldownMs: number,
    force: boolean,
    bypassJoin = false,
    retryFailed = false,
    execution?: ProviderModelRefreshExecution,
  ): Promise<void> {
    execution?.assertCurrent();
    syncScope();
    const providerGeneration = providerGenerations.get(key) ?? 0;
    const existing = inFlight.get(key);
    if (
      !bypassJoin &&
      existing?.scopeGeneration === scopeGeneration &&
      existing.providerGeneration === providerGeneration
    ) {
      if (!force || existing.forced) return existing.promise;
      const pendingFollowUp = forcedFollowUp.get(key);
      if (pendingFollowUp) return pendingFollowUp;
      const followUp = existing.promise
        .catch(() => undefined)
        .then(() => refreshByKey(key, run, normalCooldownMs, failCooldownMs, true, true, false, execution))
        .finally(() => {
          if (forcedFollowUp.get(key) === followUp) forcedFollowUp.delete(key);
        });
      forcedFollowUp.set(key, followUp);
      return followUp;
    }
    const generation = scopeGeneration;

    const now = deps.now();
    const previousAttempt = lastAttemptAt.get(key);
    const previousFailure = lastFailureAt.get(key);
    const activeCooldown = previousFailure === undefined ? normalCooldownMs : failCooldownMs;
    const cooldownStartedAt = previousFailure ?? previousAttempt;
    if (
      !force &&
      !(retryFailed && previousFailure !== undefined) &&
      cooldownStartedAt !== undefined &&
      now - cooldownStartedAt < activeCooldown
    ) {
      deps.log.debug('provider model auto-refresh skipped by cooldown', {
        providerId: key,
        cooldown: previousFailure === undefined ? 'normal' : 'failure-retry',
        remainingMs: activeCooldown - (now - cooldownStartedAt),
      });
      return Promise.resolve();
    }

    lastAttemptAt.set(key, now);
    const flight = Promise.resolve()
      .then(() => { execution?.assertCurrent(); return run(); })
      .then(
        () => {
          if (
            scopeGeneration === generation &&
            (providerGenerations.get(key) ?? 0) === providerGeneration
          ) {
            lastFailureAt.delete(key);
          }
        },
        (error: unknown) => {
          if (
            scopeGeneration === generation &&
            (providerGenerations.get(key) ?? 0) === providerGeneration
          ) {
            lastFailureAt.set(key, deps.now());
          }
          throw error;
        },
      )
      .finally(() => {
        if (inFlight.get(key)?.promise === flight) inFlight.delete(key);
      });
    inFlight.set(key, {
      promise: flight,
      scopeGeneration: generation,
      providerGeneration,
      forced: force,
    });
    return flight;
  }

  function refresh(
    providerId: BuiltinRefreshableProviderId,
    force: boolean,
    bypassJoin = false,
    retryFailed = false,
    execution?: ProviderModelRefreshExecution,
  ): Promise<void> {
    return refreshByKey(
      providerId,
      () => (execution ?? deps).refreshProvider(providerId),
      cooldownMs,
      failureCooldownMs,
      force,
      bypassJoin,
      retryFailed,
      execution,
    );
  }

  function refreshCustom(
    providerId: string,
    force: boolean,
    bypassJoin = false,
    retryFailed = false,
    execution?: ProviderModelRefreshExecution,
  ): Promise<void> {
    const runner = execution?.refreshCustomProvider ?? deps.refreshCustomProvider;
    if (!runner) return Promise.resolve();
    return refreshByKey(
      providerId,
      () => runner(providerId),
      customCooldownMs,
      customFailureCooldownMs,
      force,
      bypassJoin,
      retryFailed,
      execution,
    );
  }

  return {
    async requestAutoRefresh(trigger, providerIds, execution): Promise<void> {
      syncScope();
      execution?.assertCurrent();
      const catalogRefresh = refreshCatalogAutomatically(trigger, execution);
      await refreshConnectedProviders(trigger, providerIds, catalogRefresh, execution);
    },

    async checkCatalogInBackground(
      minIntervalMs = PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS,
    ): Promise<BackgroundCatalogCheckOutcome> {
      syncScope();
      if (!deps.refreshCatalog) {
        return { checked: false, changed: false, nextDelayMs: minIntervalMs };
      }
      if (catalogInflight?.scopeGeneration === scopeGeneration) {
        return { checked: false, changed: false, nextDelayMs: minIntervalMs };
      }
      const now = deps.now();
      if (
        catalogLastAttemptAt !== undefined &&
        now >= catalogLastAttemptAt &&
        now - catalogLastAttemptAt < minIntervalMs
      ) {
        const remainingMs = minIntervalMs - (now - catalogLastAttemptAt);
        deps.log.debug('background model catalog check skipped by recent refresh', {
          remainingMs,
        });
        return { checked: false, changed: false, nextDelayMs: remainingMs };
      }

      const generation = scopeGeneration;
      catalogLastAttemptAt = now;
      let disabled = false;
      const flight = Promise.resolve()
        .then(() => deps.refreshCatalog!())
        .then(
          (outcome) => {
            if (scopeGeneration === generation) catalogLastFailureAt = undefined;
            return outcome?.changed === true;
          },
          (error: unknown) => {
            if (isIpcError(error) && error.code === 'MODEL_CATALOG_FETCH_DISABLED') {
              disabled = true;
              deps.log.debug('background model catalog check skipped because fetch is disabled');
              return false;
            }
            if (scopeGeneration === generation) catalogLastFailureAt = deps.now();
            deps.log.warn('background model catalog check failed', {
              error: error instanceof Error ? error.message : String(error),
            });
            return false;
          },
        )
        .finally(() => {
          if (catalogInflight?.promise === flight) catalogInflight = null;
        });
      catalogInflight = { promise: flight, scopeGeneration: generation };
      const changed = await flight;
      if (disabled) {
        return { checked: false, changed: false, nextDelayMs: minIntervalMs };
      }
      if (changed) {
        syncScope();
        if (scopeGeneration === generation) {
          await refreshConnectedProviders('catalog-updated');
        }
      }
      return { checked: true, changed, nextDelayMs: minIntervalMs };
    },

    async refreshManually(providerId, execution): Promise<void> {
      execution?.assertCurrent();
      const catalog = (execution ?? deps).refreshCatalog?.bind(execution ?? deps);
      if ((providerId === 'xai' || providerId === 'openai') && catalog) {
        return refreshModelsWithCatalog({
          refreshCatalog: async () => {
            syncScope();
            const generation = scopeGeneration;
            catalogLastAttemptAt = deps.now();
            try {
              execution?.assertCurrent();
              const result = await catalog();
              if (scopeGeneration === generation) catalogLastFailureAt = undefined;
              return result;
            } catch (error) {
              if (scopeGeneration === generation) catalogLastFailureAt = deps.now();
              throw error;
            }
          },
          refreshModels: () => refresh(providerId, true, false, false, execution),
          getScopeKey: () => deps.getScopeKey?.(),
        });
      }
      await refresh(providerId, true, false, false, execution);
    },
    resetCooldowns,
  };
}

export interface BackgroundCatalogCheckScheduler {
  start(): void;
  stop(): void;
}

export function createBackgroundCatalogCheckScheduler(deps: {
  check(): Promise<BackgroundCatalogCheckOutcome>;
  intervalMs?: number;
  jitterMs?: number;
  random?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  log?: Pick<Logger, 'warn'>;
}): BackgroundCatalogCheckScheduler {
  const intervalMs = deps.intervalMs ?? PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_INTERVAL_MS;
  const jitterMs = deps.jitterMs ?? PROVIDER_MODEL_BACKGROUND_CATALOG_CHECK_JITTER_MS;
  const random = deps.random ?? Math.random;
  const setTimer = deps.setTimer ?? ((cb, delay) => setTimeout(cb, delay));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function computeDelay(baseMs: number): number {
    const floorMs = Math.min(intervalMs, PROVIDER_MODEL_AUTO_REFRESH_FAILURE_COOLDOWN_MS);
    const clampedBase = Number.isFinite(baseMs) ? Math.max(floorMs, baseMs) : intervalMs;
    const rawRandom = random();
    const factor = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0;
    return clampedBase + Math.floor(factor * Math.max(0, jitterMs));
  }

  function scheduleNext(baseMs: number): void {
    if (!running) return;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    const handle = setTimer(() => {
      timer = null;
      if (!running) return;
      void deps
        .check()
        .then(
          (outcome) => {
            if (running) scheduleNext(outcome.nextDelayMs);
          },
          (error: unknown) => {
            deps.log?.warn('background model catalog check scheduler error', {
              error: error instanceof Error ? error.message : String(error),
            });
            if (running) scheduleNext(intervalMs);
          },
        );
    }, computeDelay(baseMs));
    handle.unref?.();
    timer = handle;
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      scheduleNext(intervalMs);
    },
    stop(): void {
      running = false;
      if (timer) {
        clearTimer(timer);
        timer = null;
      }
    },
  };
}

let configuredCoordinator: ProviderModelRefreshCoordinator | null = null;
let backgroundCatalogScheduler: BackgroundCatalogCheckScheduler | null = null;
const log = createLogger('provider-model-auto-refresh');

export function configureProviderModelAutoRefresh(
  deps: Omit<ProviderModelAutoRefreshDeps, 'now' | 'log'> &
    Partial<Pick<ProviderModelAutoRefreshDeps, 'now' | 'log'>>,
): void {
  backgroundCatalogScheduler?.stop();
  backgroundCatalogScheduler = null;
  configuredCoordinator = createProviderModelRefreshCoordinator({
    ...deps,
    now: deps.now ?? Date.now,
    log: deps.log ?? log,
  });
}

export function startProviderModelBackgroundCatalogChecks(): void {
  if (!configuredCoordinator) return;
  if (!backgroundCatalogScheduler) {
    const coordinator = configuredCoordinator;
    backgroundCatalogScheduler = createBackgroundCatalogCheckScheduler({
      check: () => coordinator.checkCatalogInBackground(),
      log,
    });
  }
  backgroundCatalogScheduler.start();
}

export function stopProviderModelBackgroundCatalogChecks(): void {
  backgroundCatalogScheduler?.stop();
}

export function resetProviderModelAutoRefreshCooldowns(
  providerId?: string,
): void {
  configuredCoordinator?.resetCooldowns(providerId);
}

export async function requestProviderModelAutoRefresh(
  trigger: ProviderModelAutoRefreshTrigger,
  providerIds?: readonly BuiltinRefreshableProviderId[],
): Promise<void> {
  await configuredCoordinator?.requestAutoRefresh(trigger, providerIds);
}

export async function refreshProviderModelsManually(
  providerId: BuiltinRefreshableProviderId,
): Promise<void> {
  if (!configuredCoordinator) {
    throw new Error('provider model refresh coordinator is not configured');
  }
  await configuredCoordinator.refreshManually(providerId);
}

export interface AppFocusAutoRefreshTracker {
  sync(appFocused: boolean): void;
}

export function createAppFocusAutoRefreshTracker(deps: {
  now(): number;
  onMeaningfulForeground(): void;
  backgroundThresholdMs?: number;
}): AppFocusAutoRefreshTracker {
  const threshold =
    deps.backgroundThresholdMs ?? PROVIDER_MODEL_FOREGROUND_BACKGROUND_THRESHOLD_MS;
  let lastFocused: boolean | null = null;
  let backgroundedAt: number | null = null;

  return {
    sync(appFocused): void {
      if (lastFocused === appFocused) return;
      const now = deps.now();
      const previous = lastFocused;
      lastFocused = appFocused;

      if (!appFocused) {
        backgroundedAt = now;
        return;
      }

      const startedAt = backgroundedAt;
      backgroundedAt = null;
      if (
        previous === false &&
        startedAt !== null &&
        now - startedAt >= threshold
      ) {
        deps.onMeaningfulForeground();
      }
    },
  };
}
