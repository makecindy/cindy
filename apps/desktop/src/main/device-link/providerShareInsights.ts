import { createHash } from 'node:crypto';
import { MAX_FRAME_BYTES, type ProviderShareOwned } from '@cindy/device-link';
import type {
  ProviderShareBudgetStatus,
  ProviderShareMemberTokenLimitStatus,
} from '../../shared/providerShareBudget.js';
import type { ProviderUsageHistoryView } from '../../shared/providerShare.js';
import { parseProviderShareInsightsRequest } from '../../shared/providerShareInsights.js';
import type {
  ProviderShareInsights,
  ProviderShareUsageDay,
  ProviderShareUsageDetails,
  ProviderShareVisibility,
} from '../../shared/providerShareInsights.js';
import type { ProviderShareGuestAccess } from './providerShareHost.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface ProviderShareInsightsDeps {
  captureScope(): () => void;
  scopeKey(): string;
  access(peer: string): ProviderShareGuestAccess | null;
  revision(): number;
  visibility(providerId: string): ProviderShareVisibility & { revision: number };
  shares(): readonly ProviderShareOwned[];
  owner(): { displayName: string; avatarUrl: string | null };
  budget?(providerId: string, memberId: string): Promise<ProviderShareBudgetStatus | null>;
  tokenLimit?(providerId: string, memberId: string): Promise<ProviderShareMemberTokenLimitStatus | null>;
  history(providerId: string): Promise<ProviderUsageHistoryView>;
  quota(providerId: string, viewer?: Pick<ProviderShareGuestAccess, 'shareId' | 'memberId'>): Promise<NonNullable<ProviderShareInsights['quota']>>;
  quotaVersion?(providerId: string): string;
  isQuotaVersionCompatible?(before: string, after: string): boolean;
  reshareAllows?(peer: string, key: string): boolean;
  reshareQuota?(providerId: string): Promise<NonNullable<ProviderShareInsights['quota']>>;
}

function publicDays(days: ProviderUsageHistoryView['self']['days']): ProviderShareUsageDay[] {
  const merged = new Map<string, ProviderShareUsageDay>();
  for (const row of days) {
    const key = JSON.stringify([row.day, row.kind, row.model]);
    const previous = merged.get(key);
    const amount = row.amount ? { amount: row.amount.amount, currency: row.amount.currency } : null;
    if (!previous) {
      merged.set(key, {
        day: row.day,
        kind: row.kind,
        model: row.model,
        turns: row.turns,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheCreateTokens: row.cacheCreateTokens,
        amount,
      });
    } else {
      previous.turns += row.turns;
      previous.inputTokens += row.inputTokens;
      previous.outputTokens += row.outputTokens;
      previous.cacheReadTokens += row.cacheReadTokens;
      previous.cacheCreateTokens += row.cacheCreateTokens;
      previous.amount =
        previous.amount && amount && previous.amount.currency === amount.currency
          ? { amount: previous.amount.amount + amount.amount, currency: amount.currency }
          : null;
    }
  }
  return [...merged.values()];
}

function publicUsage(
  history: ProviderUsageHistoryView,
  shares: readonly ProviderShareOwned[],
  viewer: Pick<ProviderShareGuestAccess, 'shareId' | 'memberId'>,
  owner: ReturnType<ProviderShareInsightsDeps['owner']>,
): ProviderShareUsageDetails {
  const memberUsage = new Map(
    history.members.map((item) => [JSON.stringify([item.shareId, item.memberId]), item]),
  );
  return {
    todayKey: history.todayKey,
    coverageStart: history.coverageStart,
    parties: [
      {
        key: 'owner',
        displayName: owner.displayName,
        avatarUrl: owner.avatarUrl,
        isYou: false,
        isOwner: true,
        isRelay: false,
        lastUsedAt: history.self.lastUsedAt,
        days: publicDays(history.self.days),
      },
      ...shares.flatMap((share) =>
        share.members.map((member) => {
          const usage = memberUsage.get(JSON.stringify([share.shareId, member.memberId]));
          return {
            key: createHash('sha256')
              .update(JSON.stringify([share.shareId, member.memberId]))
              .digest('hex')
              .slice(0, 24),
            displayName: member.displayName,
            avatarUrl: member.avatarUrl,
            isYou: share.shareId === viewer.shareId && member.memberId === viewer.memberId,
            isOwner: false,
            isRelay: false,
            lastUsedAt: usage?.lastUsedAt ?? null,
            days: publicDays(usage?.days ?? []),
          };
        }),
      ),
      ...(history.relays.length
        ? [
            {
              key: 'relay',
              displayName: '',
              avatarUrl: null,
              isYou: false,
              isOwner: false,
              isRelay: true,
              lastUsedAt: history.relays.reduce<number | null>(
                (last, relay) =>
                  relay.lastUsedAt === null ? last : Math.max(last ?? 0, relay.lastUsedAt),
                null,
              ),
              days: publicDays(history.relays.flatMap((relay) => relay.days)),
            },
          ]
        : []),
    ],
  };
}

const INSIGHTS_MAX_BYTES = MAX_FRAME_BYTES - 1_024;
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

function boundInsightsFrame(result: ProviderShareInsights): void {
  if (result.memberBudget && jsonBytes({ ...result, usage: null, quota: null }) > INSIGHTS_MAX_BYTES) result.memberBudget = null;
  if (result.memberTokenLimit && jsonBytes({ ...result, usage: null, quota: null }) > INSIGHTS_MAX_BYTES) result.memberTokenLimit = null;
  if (result.quota && jsonBytes({ ...result, usage: null }) > INSIGHTS_MAX_BYTES) {
    if (result.quota.accounts.some(account => account.routing !== undefined)) {
      result.quota = {
        ...result.quota,
        accounts: result.quota.accounts.map(({ routing: _routing, ...account }) => account),
      };
    }
    if (jsonBytes({ ...result, usage: null }) > INSIGHTS_MAX_BYTES) {
      result.quota = null;
      result.status.quota = 'unavailable';
    }
  }
  const usage = result.usage;
  if (!usage || jsonBytes(result) <= INSIGHTS_MAX_BYTES) return;
  const rows = usage.parties.flatMap((party, index) => party.days.map((row) => ({ index, row })));
  rows.sort((a, b) => b.row.day.localeCompare(a.row.day));
  const bounded: ProviderShareUsageDetails = {
    ...usage,
    coverageStart: null,
    parties: usage.parties.map((party) => ({ ...party, days: [] })),
  };
  let bytes = jsonBytes({ ...result, usage: bounded });
  let kept = 0;
  for (const { index, row } of rows) {
    const days = bounded.parties[index]!.days;
    const nextBytes =
      bytes +
      jsonBytes(row) +
      (days.length ? 1 : 0) +
      jsonBytes(row.day) -
      jsonBytes(bounded.coverageStart);
    if (nextBytes > INSIGHTS_MAX_BYTES) break;
    days.push(row);
    bounded.coverageStart = row.day;
    bytes = nextBytes;
    kept++;
  }
  if (bytes > INSIGHTS_MAX_BYTES || (rows.length > 0 && kept === 0)) {
    result.usage = null;
    result.status.usage = 'unavailable';
  } else {
    result.usage = bounded;
  }
}

export function createProviderShareInsightsReader(deps: ProviderShareInsightsDeps) {
  const checks = new WeakMap<object, { peer: string; assertCurrent(): void }>();
  let cacheScope: { owner: string; revision: number } | null = null;
  const histories = new Map<
    string,
    {
      visibilityRevision: number;
      expiresAt: number;
      read: Promise<ProviderUsageHistoryView>;
    }
  >();
  const read = async (peer: string, raw: unknown): Promise<ProviderShareInsights> => {
    const request = parseProviderShareInsightsRequest(raw);
    if (!request) {
      throwIpcError('INVALID_PARAMS', 'Invalid provider share insights request');
    }
    const { includeUsage, reshareKey } = request;
    const assertOwner = deps.captureScope();
    const owner = deps.scopeKey();
    const access = deps.access(peer);
    if (!access) throwIpcError('PERMISSION_DENIED', 'Provider share is not available');
    const visibility = deps.visibility(access.providerId);
    const revision = deps.revision();
    let quotaVersion = visibility.quota ? deps.quotaVersion?.(access.providerId) : undefined;
    const assertCurrent = (allowCompatibleQuota = false) => {
      assertOwner();
      const latest = deps.access(peer);
      if (
        deps.scopeKey() !== owner ||
        !latest ||
        latest.providerId !== access.providerId ||
        latest.memberId !== access.memberId ||
        latest.shareId !== access.shareId ||
        (reshareKey && !deps.reshareAllows?.(peer, reshareKey)) ||
        deps.revision() !== revision ||
        deps.visibility(access.providerId).revision !== visibility.revision
      ) {
        throwIpcError('PERMISSION_DENIED', 'Provider share access changed');
      }
      if (visibility.quota && quotaVersion !== undefined) {
        const latestQuotaVersion = deps.quotaVersion?.(access.providerId);
        const matches = latestQuotaVersion === quotaVersion
          || (allowCompatibleQuota && latestQuotaVersion !== undefined
            && (deps.isQuotaVersionCompatible?.(quotaVersion, latestQuotaVersion) ?? false));
        if (!matches) {
          throwIpcError('PERMISSION_DENIED', 'Provider share access changed');
        }
      }
    };
    assertCurrent();
    if (cacheScope?.owner !== owner || cacheScope.revision !== revision) {
      histories.clear();
      cacheScope = { owner, revision };
    }
    const now = Date.now();
    for (const [providerId, entry] of histories) {
      if (
        entry.expiresAt <= now ||
        entry.visibilityRevision !== deps.visibility(providerId).revision
      ) {
        histories.delete(providerId);
      }
    }
    let cached = histories.get(access.providerId);
    if (!visibility.usage) {
      histories.delete(access.providerId);
    } else if (includeUsage && !cached) {
      const read = deps.history(access.providerId);
      cached = { visibilityRevision: visibility.revision, expiresAt: now + 15_000, read };
      histories.set(access.providerId, cached);
      void read.catch(() => {
        if (histories.get(access.providerId)?.read === read) histories.delete(access.providerId);
      });
    }
    let settledQuotaVersion: string | undefined;
    const [historyResult, quotaResult, budgetResult, tokenLimitResult] = await Promise.allSettled([
      visibility.usage && includeUsage ? cached!.read : null,
      !visibility.quota
        ? null
        : Promise.resolve(
          reshareKey
            ? deps.reshareQuota?.(access.providerId) ?? null
            : deps.quota(access.providerId, { shareId: access.shareId, memberId: access.memberId }),
        ).then((value) => {
          if (quotaVersion !== undefined) settledQuotaVersion = deps.quotaVersion?.(access.providerId);
          return value;
        }),
      reshareKey ? null : deps.budget?.(access.providerId, access.memberId) ?? null,
      reshareKey ? null : deps.tokenLimit?.(access.providerId, access.memberId) ?? null,
    ]);
    assertCurrent(true);
    if (visibility.quota && quotaVersion !== undefined) {
      const latestQuotaVersion = deps.quotaVersion?.(access.providerId);
      if (settledQuotaVersion !== undefined && settledQuotaVersion !== latestQuotaVersion
        && !(latestQuotaVersion !== undefined
          && (deps.isQuotaVersionCompatible?.(settledQuotaVersion, latestQuotaVersion) ?? false))) {
        throwIpcError('PERMISSION_DENIED', 'Provider share access changed');
      }
      quotaVersion = latestQuotaVersion;
    }
    const allShares = deps.shares();
    const share = allShares.find(
      (item) => item.shareId === access.shareId && item.providerId === access.providerId,
    );
    if (!share) throwIpcError('PERMISSION_DENIED', 'Provider share is not available');
    const providerShares = allShares.filter(
      (item) => item.providerId === share.providerId && item.hostDeviceId === share.hostDeviceId,
    );
    const history = historyResult.status === 'fulfilled' ? historyResult.value : null;
    const quota = quotaResult.status === 'fulfilled' ? quotaResult.value : null;
    const budget = budgetResult.status === 'fulfilled' ? budgetResult.value : null;
    const tokenLimit = tokenLimitResult.status === 'fulfilled' ? tokenLimitResult.value : null;
    const { modelUsage: _modelUsage, ...publicBudget } = budget ?? {};
    const result: ProviderShareInsights = {
      version: 1,
      ...(deps.budget && !reshareKey ? { memberBudget: budget ? publicBudget as ProviderShareBudgetStatus : null } : {}),
      ...(deps.tokenLimit && !reshareKey ? { memberTokenLimit: tokenLimit?.enabled ? tokenLimit : null } : {}),
      capabilities: { quota: visibility.quota, usage: visibility.usage },
      status: {
        quota: !visibility.quota ? 'disabled' : quota ? 'ready' : 'unavailable',
        usage: !visibility.usage
          ? 'disabled'
          : !includeUsage
            ? 'not-requested'
            : history
              ? 'ready'
              : 'unavailable',
      },
      quota,
      usage: history ? publicUsage(history, providerShares, access, deps.owner()) : null,
    };
    boundInsightsFrame(result);
    checks.set(result, { peer, assertCurrent });
    return result;
  };
  return Object.assign(read, {
    isCurrent(peer: string, result: unknown): boolean {
      const check = result && typeof result === 'object' ? checks.get(result) : undefined;
      if (!check || check.peer !== peer) return false;
      try {
        check.assertCurrent();
        return true;
      } catch {
        return false;
      }
    },
  });
}
