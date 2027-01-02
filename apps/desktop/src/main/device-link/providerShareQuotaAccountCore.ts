import type { ProviderView } from '@cindy/model-providers';
import { isSafeSharedModelId, MetadataContinuityReader, scrubSharedQuotaLabel } from '@cindy/device-link';
import { effectivePluginWindowMinutes } from '@cindy/maker-shared/plugin-engine-quota';
import {
  hasResolvedPluginWindowModels,
  labelHasModelScope,
  pluginWindowScopeAppliesToModel,
  scopedLabelAppliesToModel,
} from '@cindy/maker-shared/mixed-balance';
import { capacityPlanTierKey } from '@cindy/maker-shared/subscription-capacity';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { ProviderShareCommand } from '../../shared/providerShare.js';
import type {
  ProviderShareQuotaAccount,
  ProviderShareQuotaAccountResult,
} from '../../shared/providerShareInsights.js';
import { providerWeeklyQuotaSource } from '../../shared/providerQuotaSource.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { projectModelAccessCreditUsage } from '../billing/projection.js';
import { codexSource, claudeSource, xaiSource } from '../menubar/collect.js';
import { coolingScope } from '../provider-group/cooling.js';
import type { CodexAccountUsagePayload } from '../usageBroadcaster.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isShareableProviderId } from './providerShareManagementRuntimeCore.js';
import type { readPluginEnginePoolAccountUsages } from '../plugin-engine-accounts/runtime.js';
import type { readSubscriptionPoolAccountUsages } from '../subscription-accounts/runtime.js';
import type { readClaudeAccountQuotaClear, readClaudeAccountUsageSnapshot } from '../usage/claudeAccountUsage.js';
import type {
  readClaudeSubscriptionUsageSnapshotForDeviceLink,
  readCodexRateLimitsForHost,
  readXaiSubscriptionUsageSnapshotForDeviceLink,
} from '../maker-ipc/usage.js';

const FRESH_MS = 30_000;
export const PROVIDER_SHARE_QUOTA_UNAVAILABLE_CACHE_MS = 3_000;
const UNAVAILABLE_CACHE_MS = PROVIDER_SHARE_QUOTA_UNAVAILABLE_CACHE_MS;
const WEEK_MINUTES = 7 * 24 * 60;
const SESSION_MAX_MINUTES = 6 * 60;
const MAX_WINDOW_MODELS = 200;
const MAX_WINDOW_MODEL_ID_CHARS = 256;

export interface ProviderShareQuotaAccountPorts {
  captureManagement(): () => void;
  scopeKey(): string;
  listProviders(): Promise<readonly ProviderView[]>;
  pluginEngineSuspended(key: string): boolean;
  pluginEnginePoolUsages: typeof readPluginEnginePoolAccountUsages;
  pluginEngineIdentities?(providerId: string): readonly (string | undefined)[];
  subscriptionPoolUsages: typeof readSubscriptionPoolAccountUsages;
  claudeSubscriptionUsage: typeof readClaudeSubscriptionUsageSnapshotForDeviceLink;
  xaiSubscriptionUsage: typeof readXaiSubscriptionUsageSnapshotForDeviceLink;
  codexRateLimits: typeof readCodexRateLimitsForHost;
  codexCachedUsage?(providerId: string): Promise<CodexAccountUsagePayload | null>;
  personalCloudMember(): boolean;
  creditUsage(): Promise<unknown>;
  refreshClaudeAccountUsage(force: boolean): Promise<void>;
  claudeAccountUsage: typeof readClaudeAccountUsageSnapshot;
  claudeAccountQuotaClear: typeof readClaudeAccountQuotaClear;
  now(): number;
}

export type ProviderShareQuotaAccountCommand = Extract<ProviderShareCommand, { action: 'quota-account' }>;

export function parseProviderShareQuotaAccountCommand(value: Readonly<Record<string, unknown>>): ProviderShareQuotaAccountCommand {
  if (value.action !== 'quota-account') throwIpcError('INVALID_PARAMS', 'Unknown command');
  if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
  return { action: 'quota-account', providerId: value.providerId };
}

export function emptyProviderShareQuotaAccount(state: ProviderShareQuotaAccount['state']): ProviderShareQuotaAccount {
  return { state, updatedAt: null, windows: [], balance: null };
}

const empty = emptyProviderShareQuotaAccount;

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
}

export function sanitizeProviderShareQuotaWindowModels(
  raw: unknown,
  identities: readonly (string | undefined)[] = [],
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const models: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_WINDOW_MODEL_ID_CHARS || !isSafeSharedModelId(trimmed, identities)) continue;
    if (!models.includes(trimmed)) models.push(trimmed);
    if (models.length >= MAX_WINDOW_MODELS) break;
  }
  return models;
}

function pluginWindowKind(label: string, windowMinutes?: number): 'session' | 'week' | 'scoped' {
  const effectiveMinutes = effectivePluginWindowMinutes({ label, windowMinutes });
  if (effectiveMinutes !== null) {
    if (effectiveMinutes >= WEEK_MINUTES) return 'week';
    if (effectiveMinutes <= SESSION_MAX_MINUTES) return 'session';
    return 'scoped';
  }
  if (/\b(?:week|weekly|7\s*d)\b/i.test(label)) return 'week';
  if (/\b(?:5\s*h|session)\b/i.test(label)) return 'session';
  return 'scoped';
}

function pluginEngineQuotaAccount(
  usage: GhostHarnessUsage | null,
  now: number,
  identities: readonly (string | undefined)[] = [],
): ProviderShareQuotaAccount {
  if (!usage || usage.windowsTruncated) return empty('unavailable');
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(usage.windows);
  const windows = (usage.windows ?? [])
    .filter(row => !hasResolvedModelScopes || row.models?.length !== 0)
    .filter(
      (row) =>
        typeof row.remainingPercent === 'number' &&
        Number.isFinite(row.remainingPercent) &&
        (row.resetsAt === undefined || (validTimestamp(row.resetsAt) && row.resetsAt > now)),
    )
    .slice(0, 32)
    .map((row) => {
      const models = sanitizeProviderShareQuotaWindowModels(row.models, identities);
      const label = scrubSharedQuotaLabel(row.label, identities);
      return {
        kind: pluginWindowKind(label ?? '', row.windowMinutes),
        label,
        remainingPercent: Math.min(100, Math.max(0, row.remainingPercent)),
        resetsAt: validTimestamp(row.resetsAt) ? row.resetsAt : null,
        windowMinutes:
          typeof row.windowMinutes === 'number' && Number.isFinite(row.windowMinutes)
            ? row.windowMinutes
            : null,
        ...(models !== undefined ? { models } : {}),
      };
    });
  const balanceRow = (usage.balances ?? []).find(
    (row) => (row.currency === 'USD' || row.currency === 'CNY') && Number.isFinite(Number(row.amount)),
  );
  const balance = balanceRow
    ? {
        remaining: Number(balanceRow.amount),
        total: null,
        currency: balanceRow.currency as 'USD' | 'CNY',
        resetsAt: null,
        pools: [],
      }
    : null;
  const ready = windows.length > 0 || balance !== null;
  return {
    state: ready ? 'ready' : 'unavailable',
    updatedAt: ready && validTimestamp(usage.updatedAt) ? usage.updatedAt : null,
    windows,
    balance,
  };
}

function windowsAccount(
  value: ReturnType<typeof claudeSource>, account?: Parameters<typeof capacityPlanTierKey>[1],
): ProviderShareQuotaAccount {
  const windows = value.windows.filter((window) => window.kind !== 'period').map((window) => ({
    kind: window.kind as 'session' | 'week' | 'scoped',
    label: window.label ?? null,
    remainingPercent: Math.max(0, 100 - window.usedPercent),
    resetsAt: window.resetsAtMs,
    windowMinutes: window.windowMinutes,
  }));
  const capacityTier = windows.length
    ? capacityPlanTierKey(value.family, account) ?? capacityPlanTierKey(value.family, { plan: value.capacityPlan ?? value.plan }) : null;
  return {
    state: windows.length ? 'ready' : 'unavailable',
    updatedAt: value.updatedAtMs,
    ...(capacityTier ? { capacityTier } : {}),
    windows,
    balance: null,
  };
}

export interface ProviderShareQuotaScope {
  key: string;
  current(): boolean;
  signalingAvailable(): boolean;
  assertCurrent(): void;
}

function routingWindowNeedsSupportedModels(
  window: ProviderShareQuotaAccount['windows'][number],
  hasResolvedModelScopes: boolean,
): boolean {
  if (window.models === undefined) return true;
  return !hasResolvedModelScopes
    && window.models.length === 0
    && labelHasModelScope(window.label);
}

function routingWindowAppliesToModel(
  window: ProviderShareQuotaAccount['windows'][number],
  model: string,
  hasResolvedModelScopes: boolean,
): boolean {
  if (window.models === undefined) {
    return !labelHasModelScope(window.label) || scopedLabelAppliesToModel(window.label, { id: model });
  }
  return pluginWindowScopeAppliesToModel(window, { id: model }, hasResolvedModelScopes);
}

export interface ProviderShareQuotaReadOptions {
  cacheOnly?: boolean;
}

export interface ProviderShareQuotaAccounts {
  captureScope(): ProviderShareQuotaScope;
  readonly reader: MetadataContinuityReader;
  account(providerId: string, options?: ProviderShareQuotaReadOptions): Promise<ProviderShareQuotaAccount>;
  accounts(providerId: string, options?: ProviderShareQuotaReadOptions): Promise<ProviderShareQuotaAccount[]>;
  result(providerId: string): Promise<ProviderShareQuotaAccountResult>;
}

export function createProviderShareQuotaAccounts(ports: ProviderShareQuotaAccountPorts): ProviderShareQuotaAccounts {
  const quotaReader = new MetadataContinuityReader({ retryable: () => false });
  let quotaScope: { key: string } | undefined;

  function captureQuotaScope(): ProviderShareQuotaScope {
    const assertOwner = ports.captureManagement();
    const key = ports.scopeKey();
    if (quotaScope?.key !== key) { quotaReader.clear(); quotaScope = { key }; }
    const identity = quotaScope;
    const assertCurrent = () => {
      assertOwner();
      if (quotaScope !== identity || ports.scopeKey() !== key) throwIpcError('PRECONDITION_FAILED', 'Quota display scope changed');
    };
    return { key, current: () => { try { assertCurrent(); return true; } catch { return false; } },
      signalingAvailable: () => true, assertCurrent };
  }

  function pluginEngineSuspended(providerId: string): boolean {
    const key = pluginEngineKeyFromProviderId(providerId);
    return !!key && ports.pluginEngineSuspended(key);
  }

  async function readPluginEngineQuotaAccounts(
    providerId: string,
    options?: ProviderShareQuotaReadOptions,
  ): Promise<ProviderShareQuotaAccount[]> {
    const assertCurrent = ports.captureManagement();
    if (pluginEngineSuspended(providerId)) return [empty('unavailable')];
    const identitiesBefore = ports.pluginEngineIdentities?.(providerId) ?? [];
    const entries = await ports.pluginEnginePoolUsages(providerId, options?.cacheOnly ? { cacheOnly: true } : undefined);
    assertCurrent();
    if (pluginEngineSuspended(providerId)) return [empty('unavailable')];
    if (entries === 'unsupported') return [empty('unsupported')];
    if (!entries || entries.length === 0) return [empty('unavailable')];
    const identities = [...new Set([...identitiesBefore, ...(ports.pluginEngineIdentities?.(providerId) ?? [])])];
    const now = ports.now();
    const accounts = entries.map((entry) => pluginEngineQuotaAccount(entry.usage, now, identities));
    if (!isAntigravityProviderId(providerId)) return accounts;
    const models = [...new Set([
      ...accounts.flatMap(account => account.windows.flatMap(window => window.models ?? [])),
      ...entries.flatMap((entry, index) => {
        const account = accounts[index];
        if (!account) return [];
        const hasResolvedModelScopes = hasResolvedPluginWindowModels(account.windows);
        return account.windows.some(window => routingWindowNeedsSupportedModels(window, hasResolvedModelScopes))
          ? entry.routing?.supportedModels ?? [] : [];
      }),
    ])];
    if (models.length > MAX_WINDOW_MODELS) return accounts;
    return accounts.map((account, index) => {
      const routing = entries[index]?.routing;
      if (!routing || account.state !== 'ready' || account.balance) return account;
      const hasResolvedModelScopes = hasResolvedPluginWindowModels(account.windows);
      const eligible = routing.admissible ? models.filter(model =>
        (!routing.supportedModels || routing.supportedModels.includes(model))
        && account.windows.some(window => routingWindowAppliesToModel(window, model, hasResolvedModelScopes))) : [];
      const scopes = new Set(['', ...eligible.map(model => coolingScope(model))]);
      const coolingScopes = Object.fromEntries(Object.entries(routing.coolingScopes).filter(([scope, until]) =>
        scopes.has(scope) && validTimestamp(until) && until > now));
      return { ...account, routing: { models: eligible, coolingScopes } };
    });
  }

  async function readAccount(provider: ProviderView, cacheOnly = false): Promise<ProviderShareQuotaAccount> {
    if (!provider.connected || provider.removed || provider.suspended) return empty('unavailable');
    const source = providerWeeklyQuotaSource(provider);
    if (source === 'kimi' || source === 'opencode-go') return empty('unsupported');
    if (source) {
      const now = ports.now();
      if (source === 'claude') {
        const snapshot = cacheOnly
          ? await ports.claudeSubscriptionUsage(provider.id, { cacheOnly: true })
          : await ports.claudeSubscriptionUsage(provider.id);
        let value = claudeSource(provider, snapshot, now);
        if (!cacheOnly && value.windows.length === 0) {
          value = claudeSource(provider, await ports.claudeSubscriptionUsage(provider.id, { fresh: true }), ports.now());
        }
        return windowsAccount(value);
      }
      const value =
        source === 'xai'
          ? xaiSource(
              provider,
              cacheOnly
                ? await ports.xaiSubscriptionUsage(provider.id, { cacheOnly: true })
                : await ports.xaiSubscriptionUsage(provider.id),
              now,
            )
          : codexSource(
              provider,
              cacheOnly
                ? (ports.codexCachedUsage ? await ports.codexCachedUsage(provider.id) : null)
                : (await ports.codexRateLimits(provider.id))?.rateLimits ?? null,
              now,
            );
      return windowsAccount(value);
    }
    if (provider.id !== 'xd') return empty('unsupported');
    if (ports.personalCloudMember()) {
      const usage = projectModelAccessCreditUsage(await ports.creditUsage());
      const pools = (['plan', 'purchased', 'promotional'] as const).map((kind) => ({
        kind,
        remaining: Number(usage[kind].remaining),
        total: usage[kind].total === null ? null : Number(usage[kind].total),
      }));
      return {
        state: 'ready',
        updatedAt: Date.parse(usage.observedAt),
        windows: [],
        balance: {
          remaining: Number(usage.available),
          total: pools.every((pool) => pool.total !== null)
            ? pools.reduce((sum, pool) => sum + pool.total!, 0)
            : null,
          currency: CURRENT_CINDY_REGION === 'cn' ? 'CNY' : 'USD',
          resetsAt: null,
          pools,
        },
      };
    }
    if (!cacheOnly) await ports.refreshClaudeAccountUsage(false);
    const snapshot = ports.claudeAccountUsage();
    if (!snapshot) return empty(ports.claudeAccountQuotaClear()?.quotaState === 'unlimited' ? 'unlimited' : 'unavailable');
    return {
      state: 'ready',
      updatedAt: snapshot.fetchedAt,
      windows: [],
      balance: {
        remaining: Math.max(0, snapshot.maxBudget - snapshot.spend),
        total: snapshot.maxBudget,
        currency: snapshot.currency,
        resetsAt: snapshot.budgetResetAt ? Date.parse(snapshot.budgetResetAt) : null,
        pools: [],
      },
    };
  }

  async function account(providerId: string, options?: ProviderShareQuotaReadOptions): Promise<ProviderShareQuotaAccount> {
    if (pluginEngineKeyFromProviderId(providerId)) {
      const accounts = await readPluginEngineQuotaAccounts(providerId, options);
      return accounts[0] ?? empty('unavailable');
    }
    const scope = captureQuotaScope();
    const { assertCurrent } = scope;
    const provider = (await ports.listProviders()).find((item) => item.id === providerId);
    assertCurrent();
    if (!provider) return empty('unavailable');
    if (options?.cacheOnly) {
      const result = await readAccount(provider, true).catch(() => empty('unavailable'));
      assertCurrent();
      return result;
    }
    const key = JSON.stringify(provider);
    const { value: result } = await quotaReader.read(
      {
        ...scope,
        freshForMs: FRESH_MS,
        validForMs: FRESH_MS,
        remainingTrustMs: (value) =>
          (value as ProviderShareQuotaAccount).state === 'unavailable' ? UNAVAILABLE_CACHE_MS : FRESH_MS,
      },
      `account:${key}`,
      () => readAccount(provider).catch(() => empty('unavailable')),
    ).catch((error) => {
      assertCurrent();
      throw error;
    });
    assertCurrent();
    const latest = (await ports.listProviders()).find((item) => item.id === providerId);
    assertCurrent();
    return JSON.stringify(latest) === key ? result : empty('unavailable');
  }

  async function accounts(providerId: string, options?: ProviderShareQuotaReadOptions): Promise<ProviderShareQuotaAccount[]> {
    if (pluginEngineKeyFromProviderId(providerId)) return readPluginEngineQuotaAccounts(providerId, options);
    const assertCurrent = ports.captureManagement();
    const pooled = await ports.subscriptionPoolUsages(providerId, options?.cacheOnly ? { cacheOnly: true } : undefined);
    assertCurrent();
    if (pooled === undefined) return [await account(providerId, options)];
    const provider = (await ports.listProviders()).find((item) => item.id === providerId);
    assertCurrent();
    if (!provider?.connected || provider.removed || provider.suspended) return [empty('unavailable')];
    if (pooled.length === 0) return [empty('unavailable')];
    const now = ports.now();
    return pooled.map((entry) => {
      const isClaude = 'kind' in entry && entry.kind
        ? entry.kind === 'anthropic'
        : providerWeeklyQuotaSource(provider) === 'claude';
      return windowsAccount(
        isClaude
          ? claudeSource(provider, entry.usage?.claudeUsage ?? null, now)
          : codexSource(provider, (entry.usage?.codexUsage ?? null) as unknown as CodexAccountUsagePayload | null, now),
        entry.account,
      );
    });
  }

  return {
    captureScope: captureQuotaScope,
    reader: quotaReader,
    account,
    accounts,
    async result(providerId) {
      const list = await accounts(providerId);
      return list.length > 1 ? { ...list[0], accounts: list } : list[0];
    },
  };
}
