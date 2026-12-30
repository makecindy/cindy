import type { CodexAccountUsagePayload, RateLimitSnapshot } from '../usageBroadcaster.js';
import {
  ADAPTIVE_QUOTA_TIERS,
  MANUAL_QUOTA_REFRESH_COOLDOWN_MS,
  epochSecondsToMs,
  nextExponentialBackoffMs,
  shouldAllowManualQuotaRefresh,
  shouldRefreshAdaptiveQuota,
  type AdaptiveQuotaRefreshTiming,
} from './adaptiveQuotaRefresh.js';

interface CodexWebUsageRefreshDeps {
  readCredentials(): Promise<{ accessToken: string; accountId: string | null } | null>;
  fetchWebUsageSnapshot(args: {
    accessToken: string;
    accountId: string | null;
  }): Promise<RateLimitSnapshot | null>;
  recordSnapshot(snapshot: RateLimitSnapshot): Promise<void>;
  clearSnapshot(options?: { preserveCapacity: boolean }): Promise<void>;
  reconcileCapacityAccount?(accountId: string | null, cachedAccountId: string | null): boolean;
  readCachedSnapshot(): Promise<CodexAccountUsagePayload | null>;
  peekCachedSnapshot?(): CodexAccountUsagePayload | null;
  captureCredentialsCurrentSync?(accessToken: string, accountId: string | null): (() => boolean) | null;
  now(): number;
  isUnauthorizedError?(err: unknown): boolean;
  onRefreshError(err: unknown): void;
}

export interface CodexWebSnapshotWindowsMeta {
  accountId: string | null;
  windowsUpdatedAt: number | null;
  snapshot: Record<string, unknown>;
}

const CLOCK_BACKWARD_TOLERANCE_MS = 60_000;

export function codexWebSnapshotWindowsMeta(raw: unknown): CodexWebSnapshotWindowsMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const web = record.webSnapshot && typeof record.webSnapshot === 'object' && !Array.isArray(record.webSnapshot)
    ? (record.webSnapshot as Record<string, unknown>)
    : record.source === 'openai-web'
      ? record
      : null;
  if (!web) return null;
  const hasWindow = Boolean(web.primary || web.secondary);
  const accountId = Object.prototype.hasOwnProperty.call(web, 'windowsAccountId')
    ? (typeof web.windowsAccountId === 'string' && web.windowsAccountId.length > 0 ? web.windowsAccountId : null)
    : (typeof web.accountId === 'string' && web.accountId.length > 0 ? web.accountId : null);
  const windowsUpdatedAt = !hasWindow
    ? null
    : Object.prototype.hasOwnProperty.call(web, 'windowsUpdatedAt')
      ? (typeof web.windowsUpdatedAt === 'number' && Number.isFinite(web.windowsUpdatedAt) ? web.windowsUpdatedAt : null)
      : (typeof web.updatedAt === 'number' && Number.isFinite(web.updatedAt) ? web.updatedAt : null);
  return { accountId, windowsUpdatedAt, snapshot: web };
}

function cachedSnapshotAccountId(
  cachedSnapshot: CodexAccountUsagePayload | null | undefined,
  accountId: string | null,
): string | null {
  const cachedIds = [
    cachedSnapshot?.accountId,
    cachedSnapshot?.webSnapshot?.accountId,
    cachedSnapshot?.webSnapshot?.windowsAccountId,
    ...Object.values(cachedSnapshot?.appServerBuckets ?? {}).map(bucket => bucket?.accountId),
  ];
  return cachedIds.find(id => id && id !== accountId)
    ?? cachedIds.find((id): id is string => typeof id === 'string' && id.length > 0)
    ?? null;
}

function snapshotHasMismatchedAccount(
  cachedSnapshot: CodexAccountUsagePayload | null | undefined,
  accountId: string | null,
  lastUnknownToken: string | null,
  accessToken: string,
): boolean {
  if (!cachedSnapshot) return false;
  const cachedAccountId = cachedSnapshotAccountId(cachedSnapshot, accountId);
  return cachedAccountId !== accountId
    || (accountId === null && lastUnknownToken !== accessToken);
}

type DeadlineResult<T> =
  | { kind: 'resolved'; value: T }
  | { kind: 'timeout' }
  | { kind: 'aborted' };

async function raceDeadline<T>(
  promise: Promise<T>,
  remainingMs: number | undefined,
  signal?: AbortSignal,
): Promise<DeadlineResult<T>> {
  if (signal?.aborted) return { kind: 'aborted' };
  if (remainingMs !== undefined && remainingMs <= 0) {
    let settled: { value: T } | undefined;
    const probe = promise.then(
      (value) => { settled = { value }; },
      () => undefined,
    );
    await Promise.resolve();
    if (settled) return { kind: 'resolved', value: settled.value };
    void probe;
    return { kind: 'timeout' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<DeadlineResult<T>>((resolve, reject) => {
      if (signal) {
        onAbort = () => resolve({ kind: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (remainingMs !== undefined) {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), remainingMs);
      }
      promise.then(
        (value) => resolve({ kind: 'resolved', value }),
        (err) => reject(err),
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

interface CodexWebUsageRefreshOptions {
  throttleMs?: number;
  idleThrottleMs?: number;
  resetMinIntervalMs?: number;
  failureBackoffInitialMs?: number;
  failureBackoffMaxMs?: number;
}

interface RefreshInFlight {
  promise: Promise<void>;
}

interface RefreshState {
  lastRefreshAt: number;
  lastAttemptAt: number;
  activitySeq: number;
  refreshedActivitySeq: number;
  backoffMs: number;
  backoffUntil: number;
  lastKnownResetsAtMs: number[];
}

const MAX_TRACKED_KEYS = 32;

function refreshKey(accessToken: string, accountId: string | null): string {
  return `${accountId ?? ''}\0${accessToken}`;
}

function codexResetTimesMs(snapshot: RateLimitSnapshot | null | undefined): number[] {
  if (!snapshot) return [];
  const out: number[] = [];
  const primary = epochSecondsToMs(snapshot.primary?.resetsAt);
  const secondary = epochSecondsToMs(snapshot.secondary?.resetsAt);
  if (primary !== null) out.push(primary);
  if (secondary !== null) out.push(secondary);
  return out;
}

function resolveTiming(options: CodexWebUsageRefreshOptions): AdaptiveQuotaRefreshTiming {
  const tier = ADAPTIVE_QUOTA_TIERS.subscriptionWeb;
  if (options.throttleMs !== undefined) {
    return {
      activeThrottleMs: options.throttleMs,
      idleThrottleMs: options.idleThrottleMs ?? options.throttleMs,
      resetMinIntervalMs: options.resetMinIntervalMs ?? options.throttleMs,
      failureBackoffInitialMs: options.failureBackoffInitialMs ?? tier.failureBackoffInitialMs,
      failureBackoffMaxMs: options.failureBackoffMaxMs ?? tier.failureBackoffMaxMs,
    };
  }
  return {
    activeThrottleMs: tier.activeThrottleMs,
    idleThrottleMs: options.idleThrottleMs ?? tier.idleThrottleMs,
    resetMinIntervalMs: options.resetMinIntervalMs ?? tier.resetMinIntervalMs,
    failureBackoffInitialMs: options.failureBackoffInitialMs ?? tier.failureBackoffInitialMs,
    failureBackoffMaxMs: options.failureBackoffMaxMs ?? tier.failureBackoffMaxMs,
  };
}

export function createCodexAccountUsageSnapshotReader(
  deps: CodexWebUsageRefreshDeps,
  options: CodexWebUsageRefreshOptions = {},
): (options?: {
  fresh?: boolean;
  activity?: boolean;
  manual?: boolean;
  maxAgeMs?: number;
  waitTimeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<RateLimitSnapshot | null> {
  const timing = resolveTiming(options);
  const manualCooldownMs = Math.min(MANUAL_QUOTA_REFRESH_COOLDOWN_MS, timing.activeThrottleMs);
  const refreshInFlightByKey = new Map<string, RefreshInFlight>();
  const stateByKey = new Map<string, RefreshState>();
  let lastUnknownAccountSnapshotAccessToken: string | null = null;

  function getOrCreateState(key: string): RefreshState {
    const existing = stateByKey.get(key);
    if (existing) {
      stateByKey.delete(key);
      stateByKey.set(key, existing);
      return existing;
    }
    const created: RefreshState = {
      lastRefreshAt: 0,
      lastAttemptAt: 0,
      activitySeq: 0,
      refreshedActivitySeq: 0,
      backoffMs: 0,
      backoffUntil: 0,
      lastKnownResetsAtMs: [],
    };
    stateByKey.set(key, created);
    if (stateByKey.size > MAX_TRACKED_KEYS) {
      const oldest = stateByKey.keys().next().value;
      if (oldest !== undefined) stateByKey.delete(oldest);
    }
    return created;
  }

  async function clearCachedSnapshot(preserveCapacity = false, keepKey?: string): Promise<void> {
    if (keepKey === undefined) {
      stateByKey.clear();
      refreshInFlightByKey.clear();
    } else {
      for (const existingKey of [...stateByKey.keys()]) {
        if (existingKey !== keepKey) stateByKey.delete(existingKey);
      }
      for (const existingKey of [...refreshInFlightByKey.keys()]) {
        if (existingKey !== keepKey) refreshInFlightByKey.delete(existingKey);
      }
    }
    lastUnknownAccountSnapshotAccessToken = null;
    try {
      await deps.clearSnapshot({ preserveCapacity });
    } catch (err) {
      deps.onRefreshError(err);
    }
  }

  async function isRefreshStillCurrent(accessToken: string, accountId: string | null, clearDisconnected = false): Promise<boolean> {
    try {
      const current = await deps.readCredentials();
      if (current === null && clearDisconnected) await clearCachedSnapshot();
      return current?.accessToken === accessToken && current.accountId === accountId;
    } catch (err) {
      deps.onRefreshError(err);
      return false;
    }
  }

  function triggerRefresh(
    accessToken: string,
    accountId: string | null,
    opts: { force?: boolean; manual?: boolean; activity?: boolean; cachedSnapshot?: RateLimitSnapshot | null } = {},
  ): Promise<void> {
    const key = refreshKey(accessToken, accountId);
    const state = getOrCreateState(key);
    if (opts.activity) {
      state.activitySeq += 1;
    }
    const existing = refreshInFlightByKey.get(key);
    if (existing) return existing.promise;

    const now = deps.now();
    const cachedResets = codexResetTimesMs(opts.cachedSnapshot);
    const resetsAtMs = cachedResets.length > 0 ? cachedResets : state.lastKnownResetsAtMs;
    const allowed = opts.force
      ? true
      : opts.manual
        ? shouldAllowManualQuotaRefresh({ now, lastAttemptAt: state.lastAttemptAt, cooldownMs: manualCooldownMs })
        : shouldRefreshAdaptiveQuota({
            now,
            lastRefreshAt: state.lastRefreshAt,
            hasActivitySinceRefresh: state.activitySeq > state.refreshedActivitySeq,
            resetsAtMs,
            backoffUntil: state.backoffUntil,
            timing,
          });
    if (!allowed) {
      return Promise.resolve();
    }

    const attemptSeq = state.activitySeq;
    const prevLastRefreshAt = state.lastRefreshAt;
    state.lastRefreshAt = now;
    state.lastAttemptAt = now;
    const refreshInFlight: RefreshInFlight = { promise: Promise.resolve() };
    refreshInFlightByKey.set(key, refreshInFlight);
    refreshInFlight.promise = (async () => {
      try {
        const webSnapshot = await deps.fetchWebUsageSnapshot({
          accessToken,
          accountId,
        });
        if (webSnapshot) {
          if (!await isRefreshStillCurrent(accessToken, accountId)) return;
          await deps.recordSnapshot(webSnapshot);
          state.backoffMs = 0;
          state.backoffUntil = 0;
          state.refreshedActivitySeq = Math.max(state.refreshedActivitySeq, attemptSeq);
          state.lastKnownResetsAtMs = codexResetTimesMs(webSnapshot);
          lastUnknownAccountSnapshotAccessToken =
            accountId === null && (webSnapshot.accountId ?? null) === null
              ? accessToken
              : null;
        } else {
          state.backoffMs = 0;
          state.backoffUntil = 0;
          state.refreshedActivitySeq = Math.max(state.refreshedActivitySeq, attemptSeq);
        }
      } catch (err) {
        if (deps.isUnauthorizedError?.(err)) {
          if (await isRefreshStillCurrent(accessToken, accountId)) {
            await clearCachedSnapshot();
          }
          return;
        }
        state.backoffMs = nextExponentialBackoffMs(state.backoffMs, timing);
        state.backoffUntil = deps.now() + state.backoffMs;
        if (state.backoffMs > 0) state.lastRefreshAt = prevLastRefreshAt;
        deps.onRefreshError(err);
      } finally {
        if (refreshInFlightByKey.get(key) === refreshInFlight) {
          refreshInFlightByKey.delete(key);
        }
      }
    })();

    return refreshInFlight.promise;
  }

  return async (readOptions) => {
    if (readOptions?.maxAgeMs !== undefined) {
      const deadline = readOptions.waitTimeoutMs !== undefined
        ? deps.now() + Math.max(0, readOptions.waitTimeoutMs)
        : undefined;
      const remainingMs = () => deadline === undefined ? undefined : Math.max(0, deadline - deps.now());
      const signal = readOptions.signal;
      if (signal?.aborted) return null;

      let credentialsResult: DeadlineResult<{ accessToken: string; accountId: string | null } | null>;
      try {
        credentialsResult = await raceDeadline(deps.readCredentials(), remainingMs(), signal);
      } catch (err) {
        deps.onRefreshError(err);
        return null;
      }
      if (credentialsResult.kind !== 'resolved') return null;
      const credentials = credentialsResult.value;
      if (!credentials) {
        void clearCachedSnapshot();
        return null;
      }
      const { accessToken, accountId } = credentials;
      const isCurrentSync = deps.captureCredentialsCurrentSync
        ? deps.captureCredentialsCurrentSync(accessToken, accountId)
        : () => true;
      if (!isCurrentSync) return null;

      const peekOnDeadline = (): CodexAccountUsagePayload | null => {
        if (signal?.aborted || !isCurrentSync()) return null;
        const peeked = deps.peekCachedSnapshot?.() ?? null;
        if (!peeked || snapshotHasMismatchedAccount(peeked, accountId, lastUnknownAccountSnapshotAccessToken, accessToken)) {
          return null;
        }
        const meta = codexWebSnapshotWindowsMeta(peeked);
        if (!meta || meta.windowsUpdatedAt === null) return null;
        if (accountId !== null && meta.accountId !== accountId) return null;
        return peeked;
      };

      const checkStillCurrent = async (): Promise<DeadlineResult<boolean>> => {
        if (signal?.aborted) return { kind: 'aborted' };
        if (!isCurrentSync()) return { kind: 'resolved', value: false };
        if (deps.captureCredentialsCurrentSync) return { kind: 'resolved', value: true };
        return raceDeadline(isRefreshStillCurrent(accessToken, accountId), remainingMs(), signal);
      };

      const cachedResult = await raceDeadline(deps.readCachedSnapshot(), remainingMs(), signal);
      if (cachedResult.kind === 'aborted') return null;
      if (cachedResult.kind === 'timeout') return peekOnDeadline();
      const cachedSnapshot = cachedResult.value;

      const stillAfterRead = await checkStillCurrent();
      if (stillAfterRead.kind === 'aborted') return null;
      if (stillAfterRead.kind === 'timeout') return peekOnDeadline();
      if (!stillAfterRead.value) return null;

      const key = refreshKey(accessToken, accountId);
      let effectiveCached = cachedSnapshot;
      if (cachedSnapshot && snapshotHasMismatchedAccount(cachedSnapshot, accountId, lastUnknownAccountSnapshotAccessToken, accessToken)) {
        effectiveCached = null;
        if (!refreshInFlightByKey.has(key)) {
          const reconciled = deps.reconcileCapacityAccount?.(accountId, cachedSnapshotAccountId(cachedSnapshot, accountId)) ?? false;
          const cleared = await raceDeadline(clearCachedSnapshot(reconciled, key), remainingMs(), signal);
          if (cleared.kind === 'aborted') return null;
          if (cleared.kind === 'timeout') return peekOnDeadline();
          const stillAfterClear = await checkStillCurrent();
          if (stillAfterClear.kind === 'aborted') return null;
          if (stillAfterClear.kind === 'timeout') return peekOnDeadline();
          if (!stillAfterClear.value) return null;
        }
      }

      const now = deps.now();
      const cachedMeta = codexWebSnapshotWindowsMeta(effectiveCached);
      if (
        cachedMeta
        && cachedMeta.windowsUpdatedAt !== null
        && (accountId === null || cachedMeta.accountId === accountId)
        && now - cachedMeta.windowsUpdatedAt <= readOptions.maxAgeMs
        && cachedMeta.windowsUpdatedAt - now <= CLOCK_BACKWARD_TOLERANCE_MS
      ) {
        return effectiveCached;
      }

      const finishAfterWait = async (promise: Promise<void>): Promise<RateLimitSnapshot | null> => {
        const waited = await raceDeadline(promise, remainingMs(), signal);
        if (waited.kind === 'aborted') return null;
        if (waited.kind === 'timeout') return peekOnDeadline();
        const still = await checkStillCurrent();
        if (still.kind === 'aborted') return null;
        if (still.kind === 'timeout') return peekOnDeadline();
        if (!still.value) return null;
        const after = await raceDeadline(deps.readCachedSnapshot(), remainingMs(), signal);
        if (after.kind === 'aborted') return null;
        if (after.kind === 'timeout') return peekOnDeadline();
        if (!isCurrentSync()) return null;
        return snapshotHasMismatchedAccount(after.value, accountId, lastUnknownAccountSnapshotAccessToken, accessToken)
          ? null
          : after.value;
      };

      const inFlight = refreshInFlightByKey.get(key);
      if (inFlight) {
        return finishAfterWait(inFlight.promise);
      }

      const state = getOrCreateState(key);
      const clockRolledBack = state.lastAttemptAt > now + CLOCK_BACKWARD_TOLERANCE_MS;
      const backoffActive = !clockRolledBack && state.backoffUntil > now;
      const attemptCooldownActive = !clockRolledBack && state.lastAttemptAt > 0 && now - state.lastAttemptAt < readOptions.maxAgeMs;
      if (backoffActive || attemptCooldownActive) {
        const peeked = peekOnDeadline();
        if (peeked) return peeked;
        const current = await raceDeadline(deps.readCachedSnapshot(), remainingMs(), signal);
        if (current.kind === 'aborted') return null;
        if (current.kind === 'timeout') return peekOnDeadline();
        if (!isCurrentSync()) return null;
        return snapshotHasMismatchedAccount(current.value, accountId, lastUnknownAccountSnapshotAccessToken, accessToken)
          ? null
          : current.value;
      }

      if (signal?.aborted || !isCurrentSync()) return null;
      const refreshPromise = triggerRefresh(accessToken, accountId, {
        force: true,
        activity: readOptions.activity,
        cachedSnapshot: effectiveCached,
      });
      return finishAfterWait(refreshPromise);
    }

    let credentials;
    try {
      credentials = await deps.readCredentials();
    } catch (err) {
      deps.onRefreshError(err);
      return deps.readCachedSnapshot();
    }
    if (!credentials) {
      await clearCachedSnapshot();
      return null;
    }
    const { accessToken, accountId } = credentials;
    const cachedSnapshot = await deps.readCachedSnapshot();
    if (!await isRefreshStillCurrent(accessToken, accountId, true)) return null;
    const cachedAccountId = cachedSnapshotAccountId(cachedSnapshot, accountId);
    const reconciled = deps.reconcileCapacityAccount?.(accountId, cachedAccountId) ?? false;
    if (cachedSnapshot && snapshotHasMismatchedAccount(cachedSnapshot, accountId, lastUnknownAccountSnapshotAccessToken, accessToken)) {
      await clearCachedSnapshot(reconciled, refreshKey(accessToken, accountId));
      if (!readOptions?.fresh) {
        if (await isRefreshStillCurrent(accessToken, accountId)) {
          void triggerRefresh(accessToken, accountId, { activity: readOptions?.activity, manual: readOptions?.manual });
        }
        return null;
      }
    }
    if (readOptions?.fresh) {
      await refreshInFlightByKey.get(refreshKey(accessToken, accountId))?.promise;
      if (!await isRefreshStillCurrent(accessToken, accountId)) return null;
      await triggerRefresh(accessToken, accountId, {
        force: true,
        activity: readOptions?.activity,
        cachedSnapshot,
      });
      return await isRefreshStillCurrent(accessToken, accountId) ? deps.readCachedSnapshot() : null;
    }
    void triggerRefresh(accessToken, accountId, {
      activity: readOptions?.activity,
      manual: readOptions?.manual,
      cachedSnapshot,
    });
    return cachedSnapshot;
  };
}
