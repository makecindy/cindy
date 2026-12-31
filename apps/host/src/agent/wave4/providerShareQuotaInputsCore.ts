import {
  createProviderShareQuotaAccounts,
  emptyProviderShareQuotaAccount,
  type ProviderShareQuotaAccountPorts,
  type ProviderShareQuotaAccounts,
  type ProviderShareQuotaReadOptions,
} from '../../../../desktop/src/main/device-link/providerShareQuotaAccountCore.js';
import { providerGroupCodexUsageSnapshot } from '../../../../desktop/src/main/provider-group/usage.js';
import type { CodexAccountUsagePayload } from '../../../../desktop/src/main/usageBroadcasterCore.js';
import type { SubscriptionProvider } from '../../../../desktop/src/shared/subscriptionAccounts.js';
import type {
  ProviderShareQuotaAccount,
  ProviderShareQuotaAccountResult,
} from '../../../../desktop/src/shared/providerShareInsights.js';
import { pluginEngineKeyFromProviderId } from '../../../../desktop/src/shared/pluginEngines.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostEnterpriseQuotaReader } from '../enterprise-quota.js';
import type { HostUsageService } from '../usage-service.js';
import type { createHostServerApi } from '../../server-api.js';
import type { SubscriptionAccountUsageInput } from './providerGroup/subscriptionAccountFactsCore.js';
import { captureSharePolicyRuntime, type SharePolicyInputs } from './providerSharePolicyInputsCore.js';

export interface ShareQuotaPool {
  kind: SubscriptionProvider;
  poolId: string;
  accounts: readonly { id: string; identity: string; generation: number }[];
}

export interface SharePoolPlacement {
  readable(): boolean;
  resolve(id: string): { kind: SubscriptionProvider; providerId: string; apiKey?: true; ownAccount?: string } | null;
  read(kind: SubscriptionProvider): { disconnected?: boolean; accounts: readonly { id: string; paused: boolean }[] } | null;
  pinned(ref: NonNullable<ReturnType<SharePoolPlacement['resolve']>>): string | undefined;
  placement(kind: SubscriptionProvider, id: string): string;
  login(kind: SubscriptionProvider, id: string): { usageFingerprint: string; generation: number } | null;
}

export interface StandaloneShareLogin {
  usageFingerprint: string;
  generation: number;
  live?: { kind: SubscriptionProvider; id: string; usage: SubscriptionAccountUsageInput };
}

type PoolRows = Omit<SharePoolPlacement, 'login'>;

function poolRows(ref: NonNullable<ReturnType<PoolRows['resolve']>>, inputs: PoolRows): { poolId: string; ids: string[] } | undefined {
  const pool = inputs.read(ref.kind);
  if (!pool) return undefined;
  if (pool.disconnected && ref.providerId === ref.kind) return { poolId: ref.kind, ids: [] };
  const pinned = ref.providerId === ref.kind ? undefined : inputs.pinned(ref);
  const poolId = pinned ? inputs.placement(ref.kind, pinned) : ref.providerId;
  const ids = pool.accounts.filter(row => !row.paused && (!pinned || pinned === row.id)
    && inputs.placement(ref.kind, row.id) === poolId && !(pool.disconnected && poolId === ref.kind)).map(row => row.id);
  return { poolId, ids };
}

export function shareQuotaLoginTargets(providerId: string, inputs: PoolRows): { kind: SubscriptionProvider; accountIds: string[] } | null {
  if (!inputs.readable()) changed();
  const ref = inputs.resolve(providerId);
  if (!ref || ref.apiKey) return null;
  return { kind: ref.kind, accountIds: poolRows(ref, inputs)?.ids ?? [ref.ownAccount ?? 'default'] };
}

export function readShareQuotaPool(providerId: string, inputs: SharePoolPlacement): ShareQuotaPool | undefined {
  if (!inputs.readable()) changed();
  const ref = inputs.resolve(providerId);
  if (!ref || ref.apiKey) return undefined;
  const rows = poolRows(ref, inputs);
  if (!rows) return undefined;
  const accounts = rows.ids.flatMap(id => {
    const login = inputs.login(ref.kind, id);
    if (!login?.usageFingerprint.trim() || !Number.isSafeInteger(login.generation) || login.generation < 0) return [];
    return [{ id, identity: login.usageFingerprint, generation: login.generation }];
  });
  return { kind: ref.kind, poolId: rows.poolId, accounts };
}

export interface ShareQuotaInputs extends Pick<SharePolicyInputs, 'lifecycle' | 'capture' | 'providers'> {
  usageService: Pick<HostUsageService, 'readClaudeSubscription' | 'readCodexRateLimits' | 'readXaiSubscription'>;
  enterpriseQuota: Pick<HostEnterpriseQuotaReader, 'readSnapshot' | 'readQuotaClear' | 'triggerRefresh'>;
  serverApi: ReturnType<typeof createHostServerApi>;
  accountKind(): 'personal' | 'org' | null;
  modelAccessApiBaseUrl(): string;
  deviceLinkApiBaseUrl(): string;
  quotaGeneration(): number;
  prepareLogins(providerId: string, check: () => void, options?: ProviderShareQuotaReadOptions): Promise<void>;
  standaloneLogin(providerId: string): StandaloneShareLogin | null | 'not-applicable';
  pluginEngineSuspended: ProviderShareQuotaAccountPorts['pluginEngineSuspended'];
  pluginEnginePoolUsages: ProviderShareQuotaAccountPorts['pluginEnginePoolUsages'];
  pool(providerId: string): ShareQuotaPool | undefined;
  liveUsage(kind: SubscriptionProvider, account: ShareQuotaPool['accounts'][number]): SubscriptionAccountUsageInput | undefined;
  readUsage(kind: SubscriptionProvider, accountId: string, fallbackKeys: readonly string[]): Promise<Record<string, unknown> | null>;
  legacyCodexProvider(accountId: string): string | undefined;
  codexCachedUsage?(providerId: string): Promise<CodexAccountUsagePayload | null>;
}

type ClaudeUsage = NonNullable<SubscriptionAccountUsageInput['claudeUsage']>;

function withStoredPlan(live: ClaudeUsage, stored: Record<string, unknown> | null): ClaudeUsage {
  if (!stored || live.subscriptionType || live.planTier || live.planDisplayName) return live;
  const { subscriptionType, planTier, planDisplayName } = stored as Partial<ClaudeUsage>;
  return { ...live, subscriptionType, planTier, planDisplayName };
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider quota scope changed');
}

export function createShareQuotaInputs(inputs: ShareQuotaInputs) {
  function scopeKey() {
    const { key } = captureSharePolicyRuntime(inputs);
    const generation = inputs.quotaGeneration();
    if (!Number.isSafeInteger(generation) || generation < 0) changed();
    return JSON.stringify([key, generation, inputs.accountKind(), inputs.deviceLinkApiBaseUrl(), inputs.modelAccessApiBaseUrl()]);
  }

  class LoginChanged extends Error {}

  function loginStamp(providerId: string) {
    try {
      const login = inputs.standaloneLogin(providerId);
      if (login === 'not-applicable') return undefined;
      if (!login?.usageFingerprint.trim() || !Number.isSafeInteger(login.generation) || login.generation < 0) return null;
      return JSON.stringify([login.usageFingerprint, login.generation]);
    } catch { return null; }
  }

  function bind(key: string, providerId: string, standalone: boolean, stamp: string | undefined) {
    const { check } = captureSharePolicyRuntime(inputs);
    const assertAuthority = () => {
      check();
      if (key !== scopeKey()) changed();
    };
    const assertCurrent = () => {
      assertAuthority();
      if (standalone && loginStamp(providerId) !== stamp) throw new LoginChanged();
    };
    const subscription = <T>(read: () => Promise<T>) => {
      if (!stamp) throw new LoginChanged();
      return guarded(read);
    };
    async function guarded<T>(read: () => Promise<T>): Promise<T> {
      assertCurrent();
      const value = await read();
      assertCurrent();
      return value;
    }

    async function accountUsage(kind: SubscriptionProvider, { id, identity }: Pick<ShareQuotaPool['accounts'][number], 'id' | 'identity'>, live: SubscriptionAccountUsageInput | undefined) {
      if (kind === 'openai' && live?.codexUsage) return { kind, usage: { codexUsage: live.codexUsage } };
      const legacy = kind === 'openai' && id !== 'default' ? inputs.legacyCodexProvider(id) : undefined;
      const fallback = id === 'default' ? [kind === 'openai' ? 'codex' : 'claude-code'] : legacy ? ['codex:' + legacy] : [];
      const value = await guarded(() => inputs.readUsage(kind, id, fallback).catch(() => null));
      const stored = value?.accountFingerprint === identity ? value : null;
      if (kind === 'anthropic' && live?.claudeUsage) return { kind, usage: { claudeUsage: withStoredPlan(live.claudeUsage, stored) } };
      if (!stored) return { kind, usage: undefined };
      return { kind, usage: kind === 'anthropic' ? { claudeUsage: stored } : { codexUsage: providerGroupCodexUsageSnapshot(stored) } };
    }

    const subscriptionPoolUsages: ProviderShareQuotaAccountPorts['subscriptionPoolUsages'] = async providerId => {
      assertCurrent();
      const pool = inputs.pool(providerId);
      if (!pool) {
        if (!standalone) return [];
        const login = inputs.standaloneLogin(providerId);
        const live = login && login !== 'not-applicable' ? login.live : undefined;
        if (!login || login === 'not-applicable' || !(live?.usage.claudeUsage || live?.usage.codexUsage)) return undefined;
        return [await accountUsage(live.kind, { id: live.id, identity: login.usageFingerprint }, live.usage)];
      }
      if (!pool.accounts.length) return [];
      const seen = new Set<string>();
      const unique = pool.accounts.filter(account => {
        if (!account.identity || seen.has(account.identity)) return false;
        seen.add(account.identity);
        return true;
      });
      const entries = await Promise.all(unique.map(account => accountUsage(pool.kind, account, inputs.liveUsage(pool.kind, account))));
      assertCurrent();
      return JSON.stringify(inputs.pool(providerId)) === JSON.stringify(pool) ? entries : [];
    };

    const usage = inputs.usageService;
    const accounts = createProviderShareQuotaAccounts({
      captureManagement() { assertCurrent(); return assertCurrent; },
      scopeKey: () => key,
      listProviders: () => guarded(() => inputs.providers.listProviders({ allowSideEffects: false })),
      pluginEngineSuspended: engine => { assertCurrent(); return inputs.pluginEngineSuspended(engine); },
      pluginEnginePoolUsages: (id, options) => guarded(() => inputs.pluginEnginePoolUsages(id, options)),
      subscriptionPoolUsages,
      claudeSubscriptionUsage: (id, options) => subscription(() => usage.readClaudeSubscription(id, options)),
      xaiSubscriptionUsage: (id, options) => subscription(() => usage.readXaiSubscription(id, options)),
      codexRateLimits: id => subscription(() => usage.readCodexRateLimits(id)),
      ...(inputs.codexCachedUsage ? { codexCachedUsage: id => subscription(() => inputs.codexCachedUsage!(id)) } : {}),
      personalCloudMember() {
        assertCurrent();
        const kind = inputs.accountKind() ?? changed();
        return kind === 'personal';
      },
      creditUsage: () => guarded(() => {
        const baseUrl = inputs.modelAccessApiBaseUrl();
        if (!baseUrl) changed();
        return inputs.serverApi<unknown>('/api/model-access/credit-usage', {
          baseUrl, timeoutMs: 20_000, redactErrorDetails: true,
          beforeDispatch: assertCurrent,
          authAdmission: () => { assertCurrent(); return true; },
        });
      }),
      refreshClaudeAccountUsage: force => guarded(() => inputs.enterpriseQuota.triggerRefresh(force)),
      claudeAccountUsage: () => { assertCurrent(); return inputs.enterpriseQuota.readSnapshot(); },
      claudeAccountQuotaClear: () => { assertCurrent(); return inputs.enterpriseQuota.readQuotaClear(); },
      now: Date.now,
    });
    return { key, providerId, standalone, stamp, accounts, assertCurrent, assertAuthority };
  }

  let active: ReturnType<typeof bind> | undefined;
  function reader(providerId: string, standalone: boolean) {
    const key = scopeKey();
    const stamp = standalone ? loginStamp(providerId) : undefined;
    if (stamp === null) {
      active = undefined;
      return null;
    }
    if (active?.key === key && active.providerId === providerId && active.standalone === standalone && active.stamp === stamp) {
      try { active.assertAuthority(); return active; } catch { active = undefined; }
    }
    return active = bind(key, providerId, standalone, stamp);
  }
  async function readGuarded<T>(
    providerId: string,
    read: (quota: ProviderShareQuotaAccounts) => Promise<T>,
    fallback: () => T,
    options?: ProviderShareQuotaReadOptions,
  ): Promise<T> {
    const { check } = captureSharePolicyRuntime(inputs);
    const plugin = pluginEngineKeyFromProviderId(providerId);
    const prepare = async () => {
      if (plugin) return;
      await inputs.prepareLogins(providerId, check, options);
      check();
    };
    await prepare();
    const poolStamp = () => plugin ? undefined : JSON.stringify(inputs.pool(providerId));
    const before = poolStamp();
    const entry = reader(providerId, !plugin && before === undefined);
    check();
    if (!entry) return fallback();
    try {
      const value = await read(entry.accounts);
      await prepare();
      entry.assertCurrent();
      if (before !== poolStamp()) return fallback();
      entry.assertCurrent();
      return value;
    } catch (error) {
      if (!(error instanceof LoginChanged)) throw error;
      entry.assertAuthority();
      if (active === entry) active = undefined;
      return fallback();
    }
  }
  return {
    result(providerId: string): Promise<ProviderShareQuotaAccountResult> {
      return readGuarded(providerId, quota => quota.result(providerId), () => emptyProviderShareQuotaAccount('unavailable'));
    },
    accounts(providerId: string, options?: ProviderShareQuotaReadOptions): Promise<ProviderShareQuotaAccount[]> {
      return readGuarded(providerId, quota => quota.accounts(providerId, options), () => [emptyProviderShareQuotaAccount('unavailable')], options);
    },
  };
}
