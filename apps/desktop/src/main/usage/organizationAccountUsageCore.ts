import type { ClaudeQuotaClear } from '../../shared/claudeQuotaState.js';
import type { MoneyCurrency } from '../../shared/regionalMoney.js';

export const USAGE_CLAUDE_ACCOUNT_CHANGED = 'usage:claude-account-changed';

export interface ClaudeAccountUsageSnapshot {
  spend: number;
  maxBudget: number;
  currency: MoneyCurrency;
  budgetResetAt?: string | null;
  todaySpend: number | null;
  dailyLimitEnabled?: boolean;
  fetchedAt: number;
}

export function organizationQuotaBalance(quota: ClaudeAccountUsageSnapshot | null) {
  if (!quota || !(quota.maxBudget > 0)) return null;
  const resetsAtMs = quota.budgetResetAt ? Date.parse(quota.budgetResetAt) : NaN;
  return {
    available: Math.max(0, quota.maxBudget - quota.spend),
    fullAmount: quota.maxBudget,
    observedAtMs: quota.fetchedAt,
    currency: quota.currency,
    quota: {
      resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : null,
      todaySpend: Number.isFinite(quota.todaySpend) ? quota.todaySpend : null,
      dailyLimitEnabled: quota.dailyLimitEnabled,
    },
  };
}

export type OrganizationQuotaFetchResult = ClaudeAccountUsageSnapshot | 'unlimited' | null;

const THROTTLE_MS = 10_000;

export function parseOrganizationQuotaResponse(
  data: unknown,
  nowMs: number = Date.now(),
): OrganizationQuotaFetchResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  if (
    typeof row.spend !== 'number' || !Number.isFinite(row.spend) || row.spend < 0
    || (row.maxBudget !== null && (typeof row.maxBudget !== 'number' || !Number.isFinite(row.maxBudget) || row.maxBudget <= 0))
    || (row.currency !== 'CNY' && row.currency !== 'USD')
    || (row.budgetResetAt !== null && (typeof row.budgetResetAt !== 'string' || !Number.isFinite(Date.parse(row.budgetResetAt))))
  ) {
    return null;
  }
  if (row.maxBudget === null) return 'unlimited';
  const dailyLimitEnabled = row.dailyLimitEnabled === true;
  const todaySpend = dailyLimitEnabled
    && typeof row.todaySpend === 'number'
    && Number.isFinite(row.todaySpend)
    && row.todaySpend >= 0
    ? row.todaySpend
    : null;
  return {
    spend: row.spend,
    maxBudget: row.maxBudget,
    currency: row.currency,
    budgetResetAt: row.budgetResetAt,
    todaySpend,
    dailyLimitEnabled,
    fetchedAt: nowMs,
  };
}

export interface OrganizationQuotaOwner {
  ownerKey: string;
  sourceKey?: string;
}

export interface OrganizationQuotaPersistence {
  read(owner: OrganizationQuotaOwner): Promise<ClaudeAccountUsageSnapshot | null>;
  write(
    owner: OrganizationQuotaOwner,
    snapshot: ClaudeAccountUsageSnapshot | null,
    isCurrent: () => boolean,
  ): Promise<void>;
}

export interface OrganizationQuotaReaderPorts {
  currentOwner(): OrganizationQuotaOwner | null;
  readQuota(owner: OrganizationQuotaOwner): Promise<OrganizationQuotaFetchResult>;
  broadcast(payload: ClaudeAccountUsageSnapshot | null): void;
  persistence: OrganizationQuotaPersistence;
  canRefresh?: () => boolean;
  readCredentialGeneration?: () => number;
  beforeFetch?: (ownerKey: string) => void;
  idlePollIntervalMs?: number;
  throttleForceAfterFailure?: boolean;
  queueOnOwnerMismatch?: boolean;
  now?: () => number;
}

export interface OrganizationQuotaReader {
  triggerRefresh(force?: boolean): Promise<void>;
  readSnapshot(): ClaudeAccountUsageSnapshot | null;
  peekSnapshot(): ClaudeAccountUsageSnapshot | null;
  readQuotaClear(): ClaudeQuotaClear | null;
  invalidate(options?: { expectedOwnerKey?: string | null; refreshAfter?: boolean }): void;
  reset(): void;
}

export function createOrganizationQuotaReader(
  ports: OrganizationQuotaReaderPorts,
): OrganizationQuotaReader {
  const now = () => (ports.now ? ports.now() : Date.now());
  let snapshot: ClaudeAccountUsageSnapshot | null = null;
  let snapshotOwnerKey: string | null = null;
  let snapshotSourceKey: string | undefined = undefined;
  let clearReason: ClaudeQuotaClear['quotaState'] = 'unlimited';
  let fetchInFlight = false;
  let fetchPromise: Promise<void> | null = null;
  let fetchIdentity: string | null = null;
  let refreshQueued = false;
  let lastFetchAt = 0;
  let lastFetchIdentity: string | null = null;
  let lastAttemptFailed = false;
  let internalGeneration = 0;
  let idlePollTimer: NodeJS.Timeout | null = null;
  let hydratedIdentity: string | null = null;
  let hydrationInFlightIdentity: string | null = null;

  const ownerIdentity = (owner: OrganizationQuotaOwner): string =>
    owner.sourceKey !== undefined ? `${owner.ownerKey}|${owner.sourceKey}` : owner.ownerKey;

  const matchesSnapshotOwner = (owner: OrganizationQuotaOwner): boolean =>
    snapshotOwnerKey === owner.ownerKey && snapshotSourceKey === owner.sourceKey;

  const isOwnerStillCurrent = (identity: string, expectedGen: number, credGen: number | undefined): boolean => {
    if (expectedGen !== internalGeneration) return false;
    if (credGen !== undefined && ports.readCredentialGeneration?.() !== credGen) return false;
    const latest = ports.currentOwner();
    return Boolean(latest && ownerIdentity(latest) === identity);
  };

  function ensureHydrated(owner: OrganizationQuotaOwner): void {
    const identity = ownerIdentity(owner);
    if (
      hydratedIdentity === identity
      || hydrationInFlightIdentity === identity
      || (matchesSnapshotOwner(owner) && (snapshot !== null || clearReason === 'unlimited'))
    ) {
      return;
    }
    hydrationInFlightIdentity = identity;
    const myGen = internalGeneration;
    const credGen = ports.readCredentialGeneration?.();
    void ports.persistence.read(owner)
      .then((persisted) => {
        if (hydrationInFlightIdentity === identity) hydrationInFlightIdentity = null;
        if (!isOwnerStillCurrent(identity, myGen, credGen)) return;
        hydratedIdentity = identity;
        if (matchesSnapshotOwner(owner) && (snapshot !== null || clearReason === 'unlimited')) return;
        if (!persisted) return;
        snapshot = persisted;
        snapshotOwnerKey = owner.ownerKey;
        snapshotSourceKey = owner.sourceKey;
        ports.broadcast(persisted);
      })
      .catch(() => {
        if (hydrationInFlightIdentity === identity) hydrationInFlightIdentity = null;
      });
  }

  function maybeInvalidateForSourceChange(owner: OrganizationQuotaOwner): void {
    if (
      owner.sourceKey !== undefined
      && snapshotOwnerKey === owner.ownerKey
      && snapshotSourceKey !== undefined
      && snapshotSourceKey !== owner.sourceKey
    ) {
      internalGeneration += 1;
      snapshot = null;
      snapshotSourceKey = owner.sourceKey;
      clearReason = 'invalidated';
      lastFetchAt = 0;
      lastAttemptFailed = false;
      ports.broadcast(null);
    }
  }

  function ensureIdlePoll(): void {
    const intervalMs = ports.idlePollIntervalMs;
    if (!intervalMs || intervalMs <= 0 || idlePollTimer) return;
    idlePollTimer = setInterval(() => {
      void triggerRefresh(true);
    }, intervalMs);
    if (typeof idlePollTimer.unref === 'function') idlePollTimer.unref();
  }

  async function triggerRefresh(force = false): Promise<void> {
    const owner = ports.currentOwner();
    if (!owner) return;
    maybeInvalidateForSourceChange(owner);
    ensureHydrated(owner);
    if (ports.canRefresh && !ports.canRefresh()) return;

    const identity = ownerIdentity(owner);
    if (fetchInFlight) {
      if (fetchIdentity !== identity) {
        if (ports.queueOnOwnerMismatch) refreshQueued = true;
      }
      if (fetchPromise && (ports.queueOnOwnerMismatch || fetchIdentity === identity)) {
        await fetchPromise;
      }
      return;
    }

    const withinCooldown = lastFetchIdentity === identity && now() - lastFetchAt < THROTTLE_MS;
    if (withinCooldown && (!force || (ports.throttleForceAfterFailure && lastAttemptFailed))) {
      return;
    }

    fetchInFlight = true;
    fetchIdentity = identity;
    lastFetchAt = now();
    lastFetchIdentity = identity;
    lastAttemptFailed = true;
    const myInternalGen = internalGeneration;

    let resolveFetch!: () => void;
    let rejectFetch!: (error: unknown) => void;
    const pending = new Promise<void>((resolve, reject) => {
      resolveFetch = resolve;
      rejectFetch = reject;
    });
    fetchPromise = pending;

    void (async () => {
      try {
        ports.beforeFetch?.(owner.ownerKey);
        const credGen = ports.readCredentialGeneration?.();
        let next: OrganizationQuotaFetchResult;
        try {
          next = await ports.readQuota(owner);
        } catch {
          return;
        }
        if (myInternalGen !== internalGeneration) return;
        if (credGen !== undefined && ports.readCredentialGeneration?.() !== credGen) return;
        const latest = ports.currentOwner();
        if (!latest || ownerIdentity(latest) !== identity) return;
        if (ports.canRefresh && !ports.canRefresh()) return;

        if (next === 'unlimited') {
          lastAttemptFailed = false;
          hydratedIdentity = identity;
          const changed = !matchesSnapshotOwner(owner) || snapshot !== null || clearReason !== 'unlimited';
          clearReason = 'unlimited';
          snapshot = null;
          snapshotOwnerKey = owner.ownerKey;
          snapshotSourceKey = owner.sourceKey;
          void ports.persistence.write(owner, null, () => isOwnerStillCurrent(identity, myInternalGen, credGen));
          if (changed) ports.broadcast(null);
          ensureIdlePoll();
          return;
        }
        if (!next) return;
        lastAttemptFailed = false;
        hydratedIdentity = identity;
        snapshot = next;
        snapshotOwnerKey = owner.ownerKey;
        snapshotSourceKey = owner.sourceKey;
        void ports.persistence.write(owner, next, () => isOwnerStillCurrent(identity, myInternalGen, credGen));
        ports.broadcast(next);
        ensureIdlePoll();
      } finally {
        fetchInFlight = false;
        fetchPromise = null;
        fetchIdentity = null;
        if (refreshQueued) {
          refreshQueued = false;
          void triggerRefresh(true);
        }
      }
    })().then(resolveFetch, rejectFetch);

    await pending;
  }

  function readSnapshot(): ClaudeAccountUsageSnapshot | null {
    const owner = ports.currentOwner();
    if (!owner) return null;
    maybeInvalidateForSourceChange(owner);
    if (!matchesSnapshotOwner(owner) || snapshot === null) ensureHydrated(owner);
    return matchesSnapshotOwner(owner) ? snapshot : null;
  }

  function peekSnapshot(): ClaudeAccountUsageSnapshot | null {
    const owner = ports.currentOwner();
    return owner && matchesSnapshotOwner(owner) ? snapshot : null;
  }

  function readQuotaClear(): ClaudeQuotaClear | null {
    const owner = ports.currentOwner();
    if (!owner) return null;
    maybeInvalidateForSourceChange(owner);
    return matchesSnapshotOwner(owner) && snapshot === null
      ? { quotaState: clearReason }
      : null;
  }

  function invalidate(options?: { expectedOwnerKey?: string | null; refreshAfter?: boolean }): void {
    const owner = ports.currentOwner();
    if (options?.expectedOwnerKey !== undefined && (!owner || owner.ownerKey !== options.expectedOwnerKey)) {
      return;
    }
    internalGeneration += 1;
    hydratedIdentity = null;
    hydrationInFlightIdentity = null;
    lastFetchAt = 0;
    lastFetchIdentity = null;
    lastAttemptFailed = false;
    if (owner) {
      const identity = ownerIdentity(owner);
      const myGen = internalGeneration;
      snapshot = null;
      snapshotOwnerKey = owner.ownerKey;
      snapshotSourceKey = owner.sourceKey;
      clearReason = 'invalidated';
      void ports.persistence.write(owner, null, () => isOwnerStillCurrent(identity, myGen, undefined));
      ports.broadcast(null);
      if (options?.refreshAfter) {
        if (fetchInFlight) refreshQueued = true;
        else void triggerRefresh(true).catch(() => undefined);
      }
    } else {
      snapshot = null;
      snapshotOwnerKey = null;
      snapshotSourceKey = undefined;
    }
  }

  function reset(): void {
    if (idlePollTimer) clearInterval(idlePollTimer);
    idlePollTimer = null;
    snapshot = null;
    snapshotOwnerKey = null;
    snapshotSourceKey = undefined;
    clearReason = 'unlimited';
    fetchInFlight = false;
    fetchPromise = null;
    fetchIdentity = null;
    refreshQueued = false;
    lastFetchAt = 0;
    lastFetchIdentity = null;
    lastAttemptFailed = false;
    internalGeneration = 0;
    hydratedIdentity = null;
    hydrationInFlightIdentity = null;
  }

  return { triggerRefresh, readSnapshot, peekSnapshot, readQuotaClear, invalidate, reset };
}
