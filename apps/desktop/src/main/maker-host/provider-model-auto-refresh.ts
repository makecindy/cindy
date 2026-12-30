import type { ProviderView } from '@cindy/model-providers';

import { isIpcError } from '../../shared/ipc-errors.js';
import {
  BUILTIN_REFRESHABLE_PROVIDER_IDS,
  isBuiltinRefreshableProviderId,
  isFailureRetryProviderModelAutoRefreshTrigger,
  isForcedProviderModelAutoRefreshTrigger,
  type BuiltinRefreshableProviderId,
  type ProviderModelAutoRefreshTrigger,
} from '../../shared/providerModelRefresh.js';
import { isManagedLocalProviderId } from '../../shared/localModelRuntime.js';
import { createLogger, type Logger } from '../logger.js';
import { refreshModelsWithCatalog } from './provider-model-refresh.js';
import { unobservedStage, type ReadinessStageObserver } from './readiness-stage-timings.js';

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
  refreshProvider(
    providerId: BuiltinRefreshableProviderId,
    observe?: ReadinessStageObserver,
  ): Promise<void>;
  refreshStandaloneCodex?(providerId: string, assertCurrent: () => void): Promise<boolean>;
  refreshCustomProvider?(providerId: string, assertCurrent: () => void): Promise<boolean | void>;
  refreshCatalog?: () => Promise<CatalogRefreshOutcome>;
  getScopeKey?: () => string | number;
  now(): number;
  log: Pick<Logger, 'debug' | 'warn'>;
}

export type ProviderModelRefreshExecution = Pick<ProviderModelAutoRefreshDeps,
  'listProviders' | 'refreshProvider' | 'refreshStandaloneCodex' | 'refreshCustomProvider' | 'refreshCatalog'> & { assertCurrent(): void; assertStandaloneCurrent?(): void };

type RefreshTargetKind = 'builtin' | 'codex' | 'custom';

export interface ProviderModelRefreshCoordinator {
  requestAutoRefresh(
    trigger: ProviderModelAutoRefreshTrigger,
    providerIds?: readonly BuiltinRefreshableProviderId[],
    execution?: ProviderModelRefreshExecution,
    observe?: ReadinessStageObserver,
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
      retryFailed: boolean;
      retired(): boolean;
    }
  >();
  const forcedFollowUp = new Map<string, Promise<void>>();
  const lastAttemptAt = new Map<string, number>();
  const lastFailureAt = new Map<string, number>();
  const providerGenerations = new Map<string, number>();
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
    observe?: ReadinessStageObserver,
  ): Promise<void> {
    const generation = scopeGeneration;
    const observeStage = observe ?? unobservedStage;
    let providers: ProviderView[];
    try {
      providers = await observeStage('list-providers', () =>
        (execution ?? deps).listProviders({ allowSideEffects: true }),
      );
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
    if (generation !== scopeGeneration) return;
    const connectedIds = new Set<BuiltinRefreshableProviderId>();
    const standaloneIds = new Set<string>();
    const customIds = new Set<string>();
    for (const provider of providers) {
      if (!provider.connected) continue;
      const subscription = provider.subscriptionAccountPool ?? provider.subscriptionPool;
      const refreshId = subscription ?? provider.id;
      if (
        (provider.source === 'builtin' || subscription === 'anthropic' || subscription === 'openai') &&
        isBuiltinRefreshableProviderId(refreshId)
      ) {
        connectedIds.add(refreshId);
      } else if (
        (execution ?? deps).refreshStandaloneCodex && !providerIds && !subscription &&
        provider.source === 'user' && provider.auth?.native === 'codex' && !isBuiltinRefreshableProviderId(provider.id)
      ) {
        standaloneIds.add(provider.id);
      } else if (
        (execution ?? deps).refreshCustomProvider && !providerIds && !subscription && !provider.suspended &&
        provider.source === 'user' && !provider.auth?.native &&
        (provider.auth?.method === 'apiKey' || provider.auth?.method === 'none') &&
        !isBuiltinRefreshableProviderId(provider.id) && !isManagedLocalProviderId(provider.id)
      ) {
        customIds.add(provider.id);
      }
    }

    const targets: Array<{ id: string; kind: RefreshTargetKind }> = (providerIds ?? BUILTIN_REFRESHABLE_PROVIDER_IDS)
      .filter((id) => connectedIds.has(id))
      .map((id) => ({ id, kind: 'builtin' }));
    for (const id of standaloneIds) targets.push({ id, kind: 'codex' });
    for (const id of customIds) targets.push({ id, kind: 'custom' });
    const force = isForcedProviderModelAutoRefreshTrigger(trigger) || catalogChanged;
    const retryFailed = isFailureRetryProviderModelAutoRefreshTrigger(trigger);
    const results = await Promise.allSettled(
      targets.map(({ id, kind }) => {
        const run = () => refresh(id, force, false, retryFailed, execution, observe, kind);
        if (!isBuiltinRefreshableProviderId(id)) return run();
        const earlier = inFlight.get(id);
        let started = false;
        return observeStage(`provider-${id}`, () => {
          const flight = run();
          started = inFlight.get(id) !== earlier;
          return flight;
        }, {
          origin: () => {
            if (started) return 'started';
            if (!earlier) return 'skipped';
            return force && !earlier.forced ? 'queued-behind-earlier' : 'joined';
          },
        });
      }),
    );
    if (results.some(result => result.status === 'rejected')) execution?.assertCurrent();
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') return;
      deps.log.warn('provider model auto-refresh failed', {
        trigger,
        providerId: targets[index]?.id,
        error:
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
      });
    });
  }

  function refresh(
    providerId: string,
    force: boolean,
    bypassJoin = false,
    retryFailed = false,
    execution?: ProviderModelRefreshExecution,
    observe?: ReadinessStageObserver,
    kind: RefreshTargetKind = isBuiltinRefreshableProviderId(providerId) ? 'builtin' : 'codex',
  ): Promise<void> {
    execution?.assertCurrent();
    syncScope();
    const generation = scopeGeneration;
    const assertAdmitted = () => {
      if (kind === 'codex' && execution?.assertStandaloneCurrent) execution.assertStandaloneCurrent();
      else execution?.assertCurrent();
    };
    const retired = () => {
      if (kind === 'builtin' || !execution) return false;
      try { assertAdmitted(); return false; } catch { return true; }
    };
    const assertCurrent = () => {
      assertAdmitted();
      if (generation !== scopeGeneration || deps.getScopeKey?.() !== scopeKey) {
        throw new Error('Account changed during model discovery');
      }
    };
    const providerGeneration = providerGenerations.get(providerId) ?? 0;
    const existing = inFlight.get(providerId);
    if (
      !bypassJoin &&
      existing?.scopeGeneration === scopeGeneration &&
      existing.providerGeneration === providerGeneration
    ) {
      if (!force || existing.forced) {
        return existing.promise.catch(error => {
          if (!existing.retired() || (providerGenerations.get(providerId) ?? 0) !== providerGeneration) throw error;
          return refresh(providerId, force, false, retryFailed || existing.retryFailed, execution, undefined, kind);
        });
      }
      const pendingFollowUp = forcedFollowUp.get(providerId);
      if (pendingFollowUp) return pendingFollowUp;
      const followUp = existing.promise
        .catch(() => undefined)
        .then(() => {
          assertCurrent();
          return refresh(providerId, true, true, false, execution, observe, kind);
        })
        .finally(() => {
          if (forcedFollowUp.get(providerId) === followUp) forcedFollowUp.delete(providerId);
        });
      forcedFollowUp.set(providerId, followUp);
      return followUp;
    }

    const now = deps.now();
    const previousAttempt = lastAttemptAt.get(providerId);
    const previousFailure = lastFailureAt.get(providerId);
    const activeCooldown = previousFailure === undefined ? cooldownMs : failureCooldownMs;
    const cooldownStartedAt = previousFailure ?? previousAttempt;
    if (
      !force &&
      !(retryFailed && previousFailure !== undefined) &&
      cooldownStartedAt !== undefined &&
      now - cooldownStartedAt < activeCooldown
    ) {
      deps.log.debug('provider model auto-refresh skipped by cooldown', {
        providerId,
        cooldown: previousFailure === undefined ? 'normal' : 'failure-retry',
        remainingMs: activeCooldown - (now - cooldownStartedAt),
      });
      return Promise.resolve();
    }

    lastAttemptAt.set(providerId, now);
    const flight = Promise.resolve()
      .then(async () => {
        assertCurrent();
        const source = execution ?? deps;
        if (kind === 'builtin') {
          return observe
            ? source.refreshProvider(providerId as BuiltinRefreshableProviderId, observe)
            : source.refreshProvider(providerId as BuiltinRefreshableProviderId);
        }
        if (kind === 'custom') {
          if (!source.refreshCustomProvider) throw new Error('Unsupported provider model refresh');
          const applied = await source.refreshCustomProvider(providerId, assertCurrent);
          assertCurrent();
          if (applied === false) throw new Error('Custom provider model discovery did not produce a current snapshot');
          return;
        }
        if (!source.refreshStandaloneCodex) throw new Error('Unsupported provider model refresh');
        const applied = await source.refreshStandaloneCodex(providerId, assertCurrent);
        assertCurrent();
        if (!applied) throw new Error('Codex model discovery did not produce a current snapshot');
      })
      .then(
        () => {
          if (
            scopeGeneration === generation &&
            (providerGenerations.get(providerId) ?? 0) === providerGeneration
          ) {
            lastFailureAt.delete(providerId);
          }
        },
        (error: unknown) => {
          if (
            scopeGeneration === generation &&
            (providerGenerations.get(providerId) ?? 0) === providerGeneration
          ) {
            if (retired()) lastAttemptAt.delete(providerId);
            else lastFailureAt.set(providerId, deps.now());
          }
          throw error;
        },
      )
      .finally(() => {
        if (inFlight.get(providerId)?.promise === flight) inFlight.delete(providerId);
      });
    inFlight.set(providerId, {
      promise: flight,
      scopeGeneration: generation,
      providerGeneration,
      forced: force,
      retryFailed,
      retired,
    });
    return flight;
  }

  return {
    async requestAutoRefresh(trigger, providerIds, execution, observe): Promise<void> {
      syncScope();
      execution?.assertCurrent();
      const catalogRefresh = refreshCatalogAutomatically(trigger, execution);
      await refreshConnectedProviders(trigger, providerIds, catalogRefresh, execution, observe);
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
  providerId?: BuiltinRefreshableProviderId,
): void {
  configuredCoordinator?.resetCooldowns(providerId);
}

export async function requestProviderModelAutoRefresh(
  trigger: ProviderModelAutoRefreshTrigger,
  providerIds?: readonly BuiltinRefreshableProviderId[],
  observe?: ReadinessStageObserver,
): Promise<void> {
  await configuredCoordinator?.requestAutoRefresh(trigger, providerIds, undefined, observe);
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
