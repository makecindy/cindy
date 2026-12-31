import { earliestQuotaReset, unexpiredQuotaGroups } from '../../shared/byokGroupQuotaExpiry.js';
import type { ByokGroupQuotaSnapshot, ByokQuotaGroup } from '../../shared/modelAccess.js';
import { ServerApiError, type ApiFetchOptions } from '../serverApiClient.js';

const PATH = '/api/model-access/personal/usage/group-limits';
const REQUEST_BUDGET_MS = 8_000;
const FRESH_MS = 60_000;
const MAX_AGE_MS = 5 * 60_000;
const EXPIRED_RESPONSE_RETRY_MS = 5_000;
const RETRY_DELAYS = [30_000, 60_000, MAX_AGE_MS] as const;

export interface ByokGroupQuotaOwner {
  realm: string;
  organizationId: string;
  memberId: string;
  baseUrl: string;
}

type QuotaData = Omit<ByokGroupQuotaSnapshot, 'consoleUsageUrl'>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function money(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseGroup(value: unknown): ByokQuotaGroup | null {
  if (!record(value)) return null;
  const { accessGroupId, name, models, modelIds, limit, spend, resetAt } = value;
  if (!text(accessGroupId) || !text(name) || !Array.isArray(models) || !models.every(text)
    || !Array.isArray(modelIds) || !modelIds.every(text) || models.length !== modelIds.length
    || !money(limit) || !money(spend)
    || (resetAt !== null && (!text(resetAt) || !Number.isFinite(Date.parse(resetAt))))) return null;
  return { accessGroupId, name, models, modelIds, limit, spend, resetAt };
}

export function parseByokGroupQuota(value: unknown, organizationId: string): QuotaData | null {
  if (!record(value) || value.organizationId !== organizationId
    || (value.currency !== 'CNY' && value.currency !== 'USD') || !Array.isArray(value.groups)) return null;
  if (value.dailyGroups != null && !Array.isArray(value.dailyGroups)) return null;
  if (value.weeklyGroups != null && !Array.isArray(value.weeklyGroups)) return null;
  const daily = (value.dailyGroups ?? []).map(parseGroup).map(group => group && { ...group, daily: true });
  const weekly = (value.weeklyGroups ?? []).map(parseGroup).map(group => group && { ...group, weekly: true });
  const parsed = [...value.groups.map(parseGroup), ...daily, ...weekly];
  if (parsed.some(group => group === null)) return null;
  const claimedByPeriod = { month: new Set<string>(), day: new Set<string>(), week: new Set<string>() };
  const groups = parsed.filter((group): group is ByokQuotaGroup => !!group && group.modelIds.length > 0)
    .sort((a, b) => a.limit - b.limit || (a.accessGroupId < b.accessGroupId ? -1 : Number(a.accessGroupId > b.accessGroupId)))
    .flatMap(group => {
      const claimed = group.daily ? claimedByPeriod.day : group.weekly ? claimedByPeriod.week : claimedByPeriod.month;
      const modelIds: string[] = [];
      const models: string[] = [];
      group.modelIds.forEach((id, index) => {
        if (claimed.has(id)) return;
        claimed.add(id);
        modelIds.push(id);
        models.push(group.models[index]!);
      });
      return modelIds.length ? [{ ...group, modelIds, models }] : [];
    });
  return { organizationId, currency: value.currency, groups };
}

interface CacheEntry {
  key: string;
  snapshot: ByokGroupQuotaSnapshot | null;
  fetchedAt: number;
  freshUntil: number;
  retryAt: number;
  failures: number;
  pending?: Promise<ByokGroupQuotaSnapshot | null>;
  controller?: AbortController;
}

export function createByokGroupQuotaReader(ports: {
  owner(): ByokGroupQuotaOwner | null;
  fetch(path: string, options: ApiFetchOptions): Promise<unknown>;
  consoleUsageUrl(owner: ByokGroupQuotaOwner): Promise<string | null>;
  onInvalidResponse(): void;
  now?(): number;
}) {
  const now = ports.now ?? Date.now;
  let entry: CacheEntry | undefined;
  const keyOf = (owner: ByokGroupQuotaOwner | null) => owner && JSON.stringify([
    owner.realm, owner.organizationId, owner.memberId, owner.baseUrl,
  ]);
  const reset = () => {
    entry?.controller?.abort();
    entry = undefined;
  };
  const resetIfOwnerChanged = () => {
    if (entry && entry.key !== keyOf(ports.owner())) reset();
  };
  const stillCurrent = (current: CacheEntry) => entry === current && current.key === keyOf(ports.owner());
  const stale = (current: CacheEntry, time: number) => {
    const { snapshot, fetchedAt } = current;
    if (!snapshot || time - fetchedAt >= MAX_AGE_MS) return null;
    return { ...snapshot, groups: unexpiredQuotaGroups(snapshot.groups, time) };
  };

  async function refresh(current: CacheEntry, owner: ByokGroupQuotaOwner, controller: AbortController) {
    try {
      const firstStartedAt = now();
      let consoleUsageUrl: string | null = null;
      for (let round = 0; round < 2; round += 1) {
        const startedAt = round === 0 ? firstStartedAt : now();
        const remainingMs = REQUEST_BUDGET_MS - (startedAt - firstStartedAt);
        if (remainingMs <= 0) break;
        const raw = await ports.fetch(PATH, {
          baseUrl: owner.baseUrl, method: 'GET', cache: 'no-store', timeoutMs: remainingMs, signal: controller.signal,
          skipAutoRefresh: true, skipSessionInvalidation: true, transientGatewayRetries: 0, redactErrorDetails: true,
          logLabel: PATH, expectedErrors: [{ status: 401 }, { status: 403 }, { status: 404 }, { status: 429 }],
          beforeHop: () => {
            if (!stillCurrent(current)) throw new ServerApiError('PRECONDITION_FAILED', 409, 'Quota account changed');
          },
        });
        if (!stillCurrent(current)) return null;
        const parsed = parseByokGroupQuota(raw, owner.organizationId);
        if (!parsed) {
          ports.onInvalidResponse();
          current.snapshot = null;
          current.retryAt = now() + FRESH_MS;
          return null;
        }
        if (round === 0 && parsed.groups.length > 0) {
          consoleUsageUrl = await ports.consoleUsageUrl(owner).catch(() => null);
          if (!stillCurrent(current)) return null;
        }
        current.snapshot = { ...parsed, consoleUsageUrl };
        current.fetchedAt = now();
        const earliestResetAt = earliestQuotaReset(parsed.groups);
        current.freshUntil = Math.min(current.fetchedAt + FRESH_MS, earliestResetAt);
        const retryCutoff = round === 0 ? startedAt : current.fetchedAt;
        current.retryAt = earliestResetAt <= retryCutoff ? current.fetchedAt + EXPIRED_RESPONSE_RETRY_MS : 0;
        current.failures = 0;
        if (round === 0) {
          const crossedReset = earliestQuotaReset(unexpiredQuotaGroups(parsed.groups, startedAt)) <= current.fetchedAt;
          if (!crossedReset) break;
        }
      }
      return current.fetchedAt < current.freshUntil ? current.snapshot : stale(current, current.fetchedAt);
    } catch (error) {
      if (!stillCurrent(current)) return null;
      const status = error instanceof ServerApiError ? error.statusCode : 0;
      const time = now();
      if (status === 429 && error instanceof ServerApiError) {
        const delay = typeof error.retryAt === 'number' && Number.isFinite(error.retryAt) ? error.retryAt - time : FRESH_MS;
        current.retryAt = time + Math.min(MAX_AGE_MS, Math.max(5_000, delay));
        return stale(current, time);
      }
      if (status === 0 || status >= 500) {
        current.retryAt = time + RETRY_DELAYS[current.failures]!;
        current.failures = Math.min(current.failures + 1, RETRY_DELAYS.length - 1);
        return stale(current, time);
      }
      current.snapshot = null;
      current.retryAt = time + ([401, 403, 404].includes(status) ? MAX_AGE_MS : FRESH_MS);
      return null;
    }
  }

  return {
    resetIfOwnerChanged,
    read(): Promise<ByokGroupQuotaSnapshot | null> {
      const owner = ports.owner();
      const key = keyOf(owner);
      if (entry?.key !== key) reset();
      if (!owner || !key) return Promise.resolve(null);
      const current = entry ??= { key, snapshot: null, fetchedAt: 0, freshUntil: 0, retryAt: 0, failures: 0 };
      if (current.pending) return current.pending;
      const time = now();
      if (current.snapshot && time < current.freshUntil) return Promise.resolve(current.snapshot);
      if (time < current.retryAt) return Promise.resolve(stale(current, time));
      const controller = new AbortController();
      current.controller = controller;
      current.pending = refresh(current, owner, controller).finally(() => {
        delete current.pending;
        delete current.controller;
      });
      return current.pending;
    },
  };
}
