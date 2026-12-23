import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { providerAccounts, resolveSubscriptionPoolProvider } from '../../../../../desktop/src/main/subscription-accounts/placement.js';
import { providerGroupCodexUsageFromReads } from '../../../../../desktop/src/main/provider-group/usage.js';
import { defaultPool, readLegacyCodexProviderId, readPool } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../../desktop/src/shared/ipc-errors.js';
import { codexResetScope, type SubscriptionAccountUsage } from '../../../../../desktop/src/shared/subscriptionAccounts.js';
import type { AccountActionControl, AccountQuotaPoolView } from './accountActions.js';

export type ProviderGroupCodexQuotaTarget = { readonly accountId: string; readonly rateLimitProviderId: string };

export interface ProviderGroupHostQuotaSources {
  readCodexRateLimits(providerId: string): Promise<unknown>;
  readPoolView(providerId: string): Promise<AccountQuotaPoolView>;
}

export interface ProviderGroupQuotaRefreshSources extends ProviderGroupHostQuotaSources {
  live(): boolean;
  now(): number;
  targets(providerId: string): readonly ProviderGroupCodexQuotaTarget[] | null;
  warn(code: 'PROVIDER_GROUP_QUOTA_REFRESH_FAILED'): void;
}

export interface ProviderGroupHostQuotaRefresh {
  refreshAccountQuota(providerId: string, forceUsage: boolean, control?: AccountActionControl): Promise<AccountQuotaPoolView>;
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider group owner retired');
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
}

function refusesRefresh(error: unknown): boolean {
  return isIpcError(error) && error.code === 'PRECONDITION_FAILED';
}

function defaultCodexAccountBound(pool: { legacyCodexDefault?: boolean } | null): boolean {
  if (!isNativeProviderAuthBound('openai', { repair: false })) return false;
  const shared = isNativeProviderAuthSharedSystemCredential('openai', { repair: false });
  return shared || (pool ? pool.legacyCodexDefault === true : true);
}

export function hostCodexQuotaTargets(providerId: string): readonly ProviderGroupCodexQuotaTarget[] | null {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref || ref.kind !== 'openai' || ref.apiKey || ref.providerId !== providerId) return null;
  const stored = readPool('openai');
  const pool = stored ?? (providerId === 'openai' ? defaultPool() : null);
  if (!pool || (pool.disconnected && providerId === 'openai')) return [];
  return providerAccounts('openai', pool.accounts, providerId)
    .filter(account => account.id !== 'default' || defaultCodexAccountBound(stored))
    .map(account => ({ accountId: account.id, rateLimitProviderId: readLegacyCodexProviderId(account.id) ?? codexResetScope(account.id) }));
}

type CodexUsage = NonNullable<SubscriptionAccountUsage['codex']>;

const targetsKey = (targets: readonly ProviderGroupCodexQuotaTarget[]) =>
  JSON.stringify(targets.map(target => [target.accountId, target.rateLimitProviderId]).sort());

function liveCodexUsage(result: unknown, now: number): CodexUsage | null {
  const buckets = providerGroupCodexUsageFromReads(null, result, now)?.appServerBuckets;
  if (!buckets || !Object.keys(buckets).length) return null;
  const planType = (result as { rateLimits?: { planType?: unknown } }).rateLimits?.planType;
  return { ...(typeof planType === 'string' ? { planType } : {}), buckets: buckets as CodexUsage['buckets'], credits: null };
}

function withLiveUsage(view: AccountQuotaPoolView, fresh: ReadonlyMap<string, CodexUsage>): AccountQuotaPoolView {
  if (!fresh.size) return view;
  return {
    ...view,
    accounts: view.accounts.map(account => {
      const codex = fresh.get(account.id);
      if (!codex) return account;
      const stored = (account.usage as SubscriptionAccountUsage | undefined)?.codex;
      return { ...account, usage: { codex: { ...codex, credits: stored?.credits ?? null } } };
    }),
  };
}

export function createProviderGroupHostQuotaRefresh(sources: ProviderGroupQuotaRefreshSources): ProviderGroupHostQuotaRefresh {
  return {
    async refreshAccountQuota(providerId, forceUsage, control) {
      const check = () => {
        if (!sources.live()) retired();
        control?.assertDelivery();
      };
      check();
      control?.assertWritable();
      const targets = sources.targets(providerId) ?? unavailable();
      const fresh = new Map<string, CodexUsage>();
      if (forceUsage && targets.length) {
        const reads = await Promise.all(targets.map(target => sources.readCodexRateLimits(target.rateLimitProviderId).then(
          result => ({ target, ok: true as const, result }),
          (error: unknown) => ({ target, ok: false as const, error }),
        )));
        check();
        for (const read of reads) if (!read.ok && refusesRefresh(read.error)) throw read.error;
        const now = sources.now();
        for (const read of reads) {
          const usage = read.ok && liveCodexUsage(read.result, now);
          if (usage) fresh.set(read.target.accountId, usage);
        }
        if (reads.some(read => !read.ok)) sources.warn('PROVIDER_GROUP_QUOTA_REFRESH_FAILED');
      }
      const view = await sources.readPoolView(providerId);
      check();
      if (targetsKey(targets) !== targetsKey(sources.targets(providerId) ?? unavailable())) unavailable();
      return withLiveUsage(view, fresh);
    },
  };
}
