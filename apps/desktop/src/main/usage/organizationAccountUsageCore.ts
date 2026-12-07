/**
 * Electron-free enterprise period quota parser and state machine.
 *
 * Shared by Desktop (`claudeAccountUsage.ts` / `organizationAccountUsage.ts`) and
 * the Node Host (`apps/host/src/agent/enterprise-quota.ts`) per architecture-invariants.md §5:
 * both runtimes enforce identical response validation, 10s throttling, in-flight deduplication,
 * and authoritative `unlimited` vs `invalidated` clear semantics while injecting their own
 * auth/owner identity, transport, profile-hold gate, and broadcast ports.
 */

import type { ClaudeQuotaClear } from '../../shared/claudeQuotaState.js';
import type { MoneyCurrency } from '../../shared/regionalMoney.js';

/** IPC channel: main → renderer / Device Link push for enterprise period quota changes. */
export const USAGE_CLAUDE_ACCOUNT_CHANGED = 'usage:claude-account-changed';

export interface ClaudeAccountUsageSnapshot {
  /** 当前周期跨客户端累计消费，保持服务端账号口径。 */
  spend: number;
  /** 周期预算上限，保持服务端原值。 */
  maxBudget: number;
  /** 服务端账号金额的原生币种。 */
  currency: MoneyCurrency;
  /** 下次周期重置时间 ISO8601。 */
  budgetResetAt?: string | null;
  /** 服务端统计口径的当天跨客户端累计；日额度未启用或明细不可用时为 null。 */
  todaySpend: number | null;
  /** 企业日额度开关；false 隐藏日额度和读取失败提示，旧主机可能不设置。 */
  dailyLimitEnabled?: boolean;
  /** 拉取时戳 (Date.now)。 */
  fetchedAt: number;
}

export type OrganizationQuotaFetchResult = ClaudeAccountUsageSnapshot | 'unlimited' | null;

const THROTTLE_MS = 10_000;

/**
 * Pure parser for Model Access `GET /api/model-access/quota`.
 * Rejects malformed/negative/non-finite fields, maps `maxBudget: null` to `'unlimited'`,
 * and suppresses `todaySpend` whenever `dailyLimitEnabled !== true`.
 */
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
  /** Logical owner key scoped to account / session generation. */
  ownerKey: string;
  /** Optional endpoint / source key; changing it for the same owner triggers invalidation. */
  sourceKey?: string;
}

export interface OrganizationQuotaReaderPorts {
  /** Returns the eligible cloud org owner, or null when unauthenticated / personal / disabled. */
  currentOwner(): OrganizationQuotaOwner | null;
  /** Fetch and parse Model Access quota for the captured owner. */
  readQuota(owner: OrganizationQuotaOwner): Promise<OrganizationQuotaFetchResult>;
  /** Broadcast snapshot (or null on authoritative clear / invalidation). */
  broadcast(payload: ClaudeAccountUsageSnapshot | null): void;
  /** Optional guard (e.g. Host coexistence `profileHold`): skip network refreshes while held. */
  canRefresh?: () => boolean;
  /** Optional credential-source generation counter (Desktop `quotaCredentialGeneration`). */
  readCredentialGeneration?: () => number;
  /** Optional hook called right before fetching for `ownerKey` (Desktop `refreshQuotaCredentialOwner`). */
  beforeFetch?: (ownerKey: string) => void;
  /** Optional idle polling interval in ms (Desktop uses 5 min; omitted/0 disables idle poll). */
  idlePollIntervalMs?: number;
  /**
   * When true, keep enforcing the 10s cooldown after a failed attempt even if `force=true`
   * (prevents warm-start loops from hammering an unavailable endpoint).
   */
  throttleForceAfterFailure?: boolean;
  /** When true, queue a follow-up refresh if a different owner requests while a fetch is in flight. */
  queueOnOwnerMismatch?: boolean;
  now?: () => number;
}

export interface OrganizationQuotaReader {
  triggerRefresh(force?: boolean): Promise<void>;
  readSnapshot(): ClaudeAccountUsageSnapshot | null;
  readQuotaClear(): ClaudeQuotaClear | null;
  invalidate(options?: { expectedOwnerKey?: string | null; refreshAfter?: boolean }): void;
  reset(): void;
}

export function createOrganizationQuotaReader(
  ports: OrganizationQuotaReaderPorts,
): OrganizationQuotaReader {
  // Always read Date.now dynamically when no custom clock is injected so test fake timers work.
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

  const ownerIdentity = (owner: OrganizationQuotaOwner): string =>
    owner.sourceKey !== undefined ? `${owner.ownerKey}|${owner.sourceKey}` : owner.ownerKey;

  const matchesSnapshotOwner = (owner: OrganizationQuotaOwner): boolean =>
    snapshotOwnerKey === owner.ownerKey && snapshotSourceKey === owner.sourceKey;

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
          const changed = !matchesSnapshotOwner(owner) || snapshot !== null || clearReason !== 'unlimited';
          clearReason = 'unlimited';
          snapshot = null;
          snapshotOwnerKey = owner.ownerKey;
          snapshotSourceKey = owner.sourceKey;
          if (changed) ports.broadcast(null);
          ensureIdlePoll();
          return;
        }
        if (!next) return;
        lastAttemptFailed = false;
        snapshot = next;
        snapshotOwnerKey = owner.ownerKey;
        snapshotSourceKey = owner.sourceKey;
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
    return matchesSnapshotOwner(owner) ? snapshot : null;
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
    lastFetchAt = 0;
    lastFetchIdentity = null;
    lastAttemptFailed = false;
    if (owner) {
      snapshot = null;
      snapshotOwnerKey = owner.ownerKey;
      snapshotSourceKey = owner.sourceKey;
      clearReason = 'invalidated';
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
  }

  return { triggerRefresh, readSnapshot, readQuotaClear, invalidate, reset };
}
