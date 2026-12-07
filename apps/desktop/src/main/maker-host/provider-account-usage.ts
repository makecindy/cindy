import { COPILOT_USAGE_ENDPOINT, copilotUsageEndpoint, isCopilotUsageProvider, parseCopilotUsage } from '../../shared/copilotUsage.js';
import { BAILIAN_PERSONAL_DASHBOARD, isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage.js';
import { QIANFAN_PERSONAL_DASHBOARD, isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage.js';
import { BAILIAN_CODING_DASHBOARD, isBailianCodingUsageRoute, isDedicatedBailianCodingUsageConnection } from '../../shared/bailianCodingUsage.js';
/**
 * provider-account-usage —— 供应商官方余额与订阅配额查询。
 *
 * 设计要点：
 *   - **端点钉死在 main**：integration 表是硬编码的官方端点（deepseek →
 *     `https://api.deepseek.com/user/balance`）。renderer 只传 providerId，不传 URL；
 *     key 只发给官方端点，永远不会发到用户配置的第三方代理。
 *   - **按官方 origin 认领**：只有当供应商某个 runtime 的 baseUrl origin 与官方端点
 *     origin 一致且鉴权方式是 apiKey 时才启用；Kimi Code 也接受宿主保存的 OAuth，
 *     且仅认领官方 Coding 路径。走代理 / 自定义域名的连接不查（key 属于
 *     代理，不属于官方账户）；这也让官方预设创建的老连接无需迁移就能直接生效。
 *   - **key 读取器注入**：同 provider-diagnostics 的 setDiagnosticsKeyReader 模式，模块
 *     不直接 import safeStorage（maker-host 不触电 Electron），host 注册期接通。
 *   - 查询型结果：失败不 throw，映射为 ProviderAccountUsageError（规则 13 例外条款）。
 *   - 缓存：按活跃度自适应内存缓存（活跃 2 分钟 / 空闲 30 分钟，命中已知重置边界且间隔 ≥15s 提前重查）；
 *     手动刷新受 15s 节流；账号切换（owner / generation 变化）整体失效。缓存键含 providerId + agent，
 *     换 runtime 配置不串数据。
 */

import { createHash, randomUUID } from 'node:crypto';

import type { AgentKind, Provider } from '@cindy/model-providers';

import {
  PROVIDER_ACCOUNT_USAGE_AGENTS,
  ZHIPU_CODING_PLAN_ORIGINS,
  getProviderAccountUsageDashboardUrl,
  isZhipuCodingPlanPath,
  isZhipuCodingPlanRoute,
  type DeepSeekAccountUsageSnapshot,
  type ProviderAccountUsageError,
  type ProviderAccountUsageRequest,
  type ProviderAccountUsageResult,
  type ProviderAccountUsageSnapshot,
  type ZhipuCodingPlanQuotaSnapshot,
} from '../../shared/providerAccountUsage.js';
import {
  COMMAND_CODE_API_ORIGIN,
  COMMAND_CODE_CREDITS_ENDPOINT,
  COMMAND_CODE_SUBSCRIPTIONS_ENDPOINT,
  commandCodeUsageEndpoint,
  parseCommandCodeSubscription,
  parseCommandCodeUsage,
  type CommandCodeSubscriptionInfo,
  type CommandCodeUsageSnapshot,
} from '../../shared/commandCodeUsage.js';
import { isKimiCodingProvider, kimiCodingUsageEndpoint, parseKimiCodingUsage } from '../../shared/kimiCodingUsage.js';
import {
  MIMO_TOKEN_PLAN_ORIGINS,
  hasMimoTokenPlanRoute,
  isMimoTokenPlanPath,
  isMimoTokenPlanUsageRoute,
  mimoTokenPlanUsageEndpoint,
  parseMimoTokenPlanUsage,
} from '../../shared/mimoTokenPlanUsage.js';
import { MINIMAX_PLAN_ORIGINS, isMiniMaxPlanProvider, minimaxPlanUsageEndpoint, parseMiniMaxPlanUsage } from '../../shared/minimaxPlanUsage.js';
import { isOpenCodeGoProvider, parseOpenCodeGoUsage } from '../../shared/opencodeGoUsage.js';
import { STEP_FUN_ORIGIN, STEP_FUN_PLAN_USAGE_ENDPOINT, isStepFunPlanProvider, parseStepFunPlanUsage, stepFunPlanUsageEndpoint } from '../../shared/stepFunPlanUsage.js';
import { ADAPTIVE_QUOTA_TIERS, shouldRefreshAdaptiveQuota } from '../usage/adaptiveQuotaRefresh.js';
import { createMakerLogger } from './logger-adapter.js';

const log = createMakerLogger('provider-account-usage');

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_MANUAL_REFRESH_INTERVAL_MS = 15_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_CACHE_ENTRIES = 256;
const MAX_ACTIVITY_ENTRIES = 128;

/** 官方账户接口清单。端点是唯一事实源，不从目录 / 用户配置推导。 */
const INTEGRATIONS = {
  'minimax-plan-quota-v1': { origins: MINIMAX_PLAN_ORIGINS },
  'copilot-quota-v1': { origins: [], endpoint: COPILOT_USAGE_ENDPOINT },
  'kimi-coding-quota-v1': { origins: ['https://api.kimi.com', 'https://api.kimi.ai'], pathPrefixes: ['/coding'], endpointFor: (origin: string) => `${origin}/coding/v1/usages` },
  'opencode-go-quota-v1': {
    origins: ['https://opencode.ai'],
    pathPrefixes: ['/zen/go'],
    endpoint: 'https://opencode.ai/zen/go/v1/usage',
  },
  'stepfun-plan-quota-v1': { origins: [STEP_FUN_ORIGIN], endpoint: STEP_FUN_PLAN_USAGE_ENDPOINT },
  'command-code-quota-v1': {
    origins: [COMMAND_CODE_API_ORIGIN],
    pathPrefixes: ['/provider'],
    endpoint: COMMAND_CODE_CREDITS_ENDPOINT,
  },
  'deepseek-balance-v1': {
    origins: ['https://api.deepseek.com'],
    endpoint: 'https://api.deepseek.com/user/balance',
  },
  // 智谱 GLM Coding Plan 额度（GET /api/monitor/usage/quota/limit，裸 key 鉴权）。
  // CN 与 Global 共享路径，端点跟认领到的 runtime 同域；按量付费（/api/paas）不认领。
  'zhipu-coding-plan-quota-v1': {
    origins: ZHIPU_CODING_PLAN_ORIGINS,
    endpointFor: (origin: string) =>
      origin === 'https://api.z.ai'
        ? 'https://api.z.ai/api/monitor/usage/quota/limit'
        : 'https://open.bigmodel.cn/api/monitor/usage/quota/limit',
    // Coding Plan 专属接入路径：/api/anthropic（cc）或 /api/coding/*（codex/pi）。
    // 按量付费连接也在这两个域，但路径是 /api/paas/*，不认领。
    matchesPath: isZhipuCodingPlanPath,
  },
  // 小米 MiMo Token Plan 个人版套餐余量（GET /v1/platform/token_plan，Bearer 鉴权）。
  // CN / SGP / AMS 共享路径，端点跟认领到的 runtime 同域；按量付费（api.xiaomimimo.com）不认领。
  'mimo-token-plan-quota-v1': {
    origins: MIMO_TOKEN_PLAN_ORIGINS,
    endpointFor: (origin: string) => `${origin}/v1/platform/token_plan`,
    matchesPath: isMimoTokenPlanPath,
  },
} as const;

export type ProviderAccountUsageIntegrationId = keyof typeof INTEGRATIONS;

/** 迭代时的宽化视图（异构配置统一成可选字段集合）。 */
type IntegrationView = {
  origins: readonly string[];
  pathPrefixes?: readonly string[];
  matchesPath?: (path: string) => boolean;
  endpoint?: string;
  endpointFor?: (origin: string) => string;
};

/** 该供应商是否命中智谱 GLM Coding Plan 的官方接入端点（设置页给「查看套餐用量」入口用）。 */
export function isZhipuCodingPlanProvider(provider: Provider | undefined | null): boolean {
  if (!provider) return false;
  if (provider.id === 'zhipu-coding-plan-cn' || provider.id === 'zai-coding-plan-global') return true;
  return Object.values(provider.routing).some((route) => {
    const upstream = route?.upstream;
    if (!upstream) return false;
    return (
      upstream === 'https://open.bigmodel.cn/api/anthropic' || upstream === 'https://api.z.ai/api/anthropic'
      || upstream.startsWith('https://open.bigmodel.cn/api/coding/') || upstream.startsWith('https://api.z.ai/api/coding/')
    );
  });
}

export interface ProviderAccountUsageResolution {
  integrationId: ProviderAccountUsageIntegrationId;
  endpoint: string;
  /** key 所属 runtime；与缓存键一起区分不同 runtime 的 key。 */
  agent: AgentKind;
  key: string;
  generation?: number;
}
type ProviderReader = (providerId: string) => Provider | undefined;
type KeyReader = (providerId: string, agent: AgentKind) => string | null;
type OwnerStampReader = () => { dataOwnerId: string | null; generation: number };

type CopilotCredentialReader = (provider: Provider) => { key: string; generation: number } | null;
let copilotCredentialReader: CopilotCredentialReader = () => null;

export function setCopilotUsageCredentialReader(read: CopilotCredentialReader): void {
  copilotCredentialReader = read;
  cache.clear();
}

let oauthReader: KeyReader = () => null;
let prepareOAuth: (providerId: string) => Promise<void> = async () => {};
export function setAccountUsageOAuthReader(read: KeyReader, prepare: typeof prepareOAuth): void {
  oauthReader = read;
  prepareOAuth = prepare;
}

let providerReader: ProviderReader = () => undefined;
let keyReader: KeyReader = () => null;
let ownerStampReader: OwnerStampReader = () => ({ dataOwnerId: null, generation: 0 });
type BailianUsageAdapter = {
  read(owner: string, force: boolean): Promise<ProviderAccountUsageResult>;
  connect(owner: string): Promise<ProviderAccountUsageResult>;
  disconnect(owner: string): Promise<ProviderAccountUsageResult>;
};
let bailianUsageAdapter: BailianUsageAdapter | undefined;
type QianfanUsageAdapter = {
  read(owner: string, providerId: string, force: boolean): Promise<ProviderAccountUsageResult>;
  connect(owner: string, providerId: string): Promise<ProviderAccountUsageResult>;
  disconnect(owner: string, providerId: string): Promise<ProviderAccountUsageResult>;
};
let qianfanUsageAdapter: QianfanUsageAdapter | undefined;

export function setQianfanPersonalUsageAdapter(adapter: QianfanUsageAdapter | undefined): void {
  qianfanUsageAdapter = adapter;
}

function isQianfanPersonalProvider(provider: Provider | undefined, agent?: AgentKind): boolean {
  return provider?.source === 'user' && provider.auth.method === 'apiKey'
    && (agent ? [provider.routing[agent]] : Object.values(provider.routing)).some(isQianfanPersonalUsageRoute);
}

export function isQianfanPersonalUsageProviderId(providerId: string): boolean {
  return isQianfanPersonalProvider(providerReader(providerId));
}

export async function readQianfanPersonalUsage(request: ProviderAccountUsageRequest, action?: 'connect' | 'disconnect'): Promise<ProviderAccountUsageResult> {
  const owner = ownerStampReader();
  const scope = JSON.stringify(owner);
  const { providerId, agent } = request;
  const provider = providerReader(providerId);
  if (!owner.dataOwnerId || !isQianfanPersonalProvider(provider, agent) || !qianfanUsageAdapter) return { status: 'unsupported' };
  const signature = JSON.stringify(provider);
  const adapter = qianfanUsageAdapter;
  const result = action ? await adapter[action](scope, providerId) : await adapter.read(scope, providerId, request.forceRefresh === true);
  if (scope !== JSON.stringify(ownerStampReader()) || signature !== JSON.stringify(providerReader(providerId))) {
    return { status: 'unsupported' };
  }
  return { ...result, dashboardUrl: QIANFAN_PERSONAL_DASHBOARD };
}
type BailianCodingAdapter = BailianUsageAdapter & { clear(): Promise<boolean> };
let bailianCodingAdapter: BailianCodingAdapter | undefined;
let codingBinding: { providerId: string; stamp: string; confirmed: boolean; confirmationId: string; disconnectRequired?: boolean } | undefined;
let codingConnecting = false;
type InvalidatedCodingSession = { pending?: Promise<boolean> };
let invalidatedCodingSession: InvalidatedCodingSession | undefined;
export function setBailianCodingUsageAdapter(adapter: BailianCodingAdapter | undefined): void {
  bailianCodingAdapter = adapter;
  codingBinding = undefined;
  invalidatedCodingSession = undefined;
}
function cleanInvalidatedCodingSession(adapter: BailianCodingAdapter, session: InvalidatedCodingSession): Promise<boolean> {
  return session.pending ??= adapter.clear().catch(() => false).then(cleaned => {
    if (cleaned && invalidatedCodingSession === session) invalidatedCodingSession = undefined;
    return cleaned;
  }).finally(() => { session.pending = undefined; });
}
export function invalidateBailianCodingSession(): void {
  codingBinding = undefined;
  const adapter = bailianCodingAdapter;
  if (!adapter) return;
  // Keep only a device-local cleanup marker. It grants neither access to
  // the previous profile nor information about the previous owner.
  const session = invalidatedCodingSession ??= {};
  void cleanInvalidatedCodingSession(adapter, session);
}
export function invalidateChangedBailianCodingBinding(): void {
  const binding = codingBinding;
  if (!binding || currentCodingBindingStamp(binding.providerId) === binding.stamp) return;
  invalidateBailianCodingSession();
}
function hasBailianCodingRoute(provider: Provider | undefined, agent?: AgentKind): boolean {
  return !!provider && provider.source === 'user' && provider.auth.method === 'apiKey' &&
    isDedicatedBailianCodingUsageConnection(Object.values(provider.routing)) &&
    (!agent || isBailianCodingUsageRoute(provider.routing[agent]));
}
function currentCodingBindingStamp(providerId: string): string | undefined {
  const owner = ownerStampReader();
  const provider = providerReader(providerId);
  if (!owner.dataOwnerId || !provider || !hasBailianCodingRoute(provider)) return undefined;
  const routes = PROVIDER_ACCOUNT_USAGE_AGENTS.flatMap(agent => {
    const route = provider.routing[agent];
    return isBailianCodingUsageRoute(route) ? [{ agent, key: keyReader(providerId, agent), endpoint: route?.upstream }] : [];
  });
  // The settings view binds the entire connection. Do not claim a shared
  // subscription when different runtimes on that connection use different keys.
  if (!routes.length || routes.some(route => !route.key) || new Set(routes.map(route => route.key)).size !== 1) return undefined;
  return createHash('sha256').update(JSON.stringify([owner, providerId, routes])).digest('hex');
}
async function readBailianCodingUsage(request: ProviderAccountUsageRequest, action?: 'connect' | 'confirm' | 'disconnect', confirmationId?: string): Promise<ProviderAccountUsageResult> {
  const dashboardUrl = BAILIAN_CODING_DASHBOARD;
  const unavailable = (error: Extract<ProviderAccountUsageResult, { status: 'unavailable' }>['error']): ProviderAccountUsageResult =>
    ({ status: 'unavailable', error, dashboardUrl });
  const disconnectRequired = (): ProviderAccountUsageResult =>
    ({ ...unavailable('unknown'), bailianCodingBinding: { state: 'disconnect-required' } });
  const adapter = bailianCodingAdapter;
  const provider = providerReader(request.providerId);
  if (!adapter || !hasBailianCodingRoute(provider, request.agent)) return { status: 'unsupported' };
  const owner = JSON.stringify(ownerStampReader());
  const stamp = currentCodingBindingStamp(request.providerId);
  if (!stamp || (codingBinding?.providerId === request.providerId && codingBinding.stamp !== stamp)) {
    invalidateChangedBailianCodingBinding();
  }
  const current = () => currentCodingBindingStamp(request.providerId) === stamp;
  if (codingConnecting) return unavailable('updating');
  const invalidated = invalidatedCodingSession;
  if (invalidated) {
    if (invalidated.pending) await invalidated.pending;
    if (bailianCodingAdapter !== adapter || JSON.stringify(ownerStampReader()) !== owner || !current()) return unavailable('no-credentials');
    if (invalidatedCodingSession === invalidated) {
      if (action === 'disconnect' && await cleanInvalidatedCodingSession(adapter, invalidated)) return unavailable('no-credentials');
      return invalidatedCodingSession === invalidated ? disconnectRequired() : unavailable('no-credentials');
    }
  }
  if (!stamp) return unavailable('no-credentials');
  if (codingConnecting) return unavailable('updating');
  if (action === 'connect' && codingBinding?.stamp === stamp && codingBinding.disconnectRequired) {
    return disconnectRequired();
  }
  if (action === 'connect') {
    codingConnecting = true;
    const binding: NonNullable<typeof codingBinding> = { providerId: request.providerId, stamp, confirmed: false, confirmationId: randomUUID() };
    const previous = codingBinding;
    if (previous) previous.disconnectRequired = true;
    try {
      // Start a fresh isolated OAuth session; never reuse another route's approval.
      const disconnected = await adapter.disconnect(owner);
      if (disconnected.status === 'unavailable' && disconnected.error !== 'no-credentials') {
        return previous?.stamp === stamp && codingBinding === previous ? disconnectRequired() : { ...disconnected, dashboardUrl };
      }
      if (codingBinding !== previous) return unavailable('no-credentials');
      codingBinding = undefined;
      if (!current()) return unavailable('no-credentials');
      codingBinding = binding;
      const result = await adapter.connect(owner);
      if (!current() || codingBinding !== binding) {
        // Invalidation may have tried disconnecting before the CLI session existed.
        if (codingBinding === binding) codingBinding = undefined;
        if (bailianCodingAdapter !== adapter) {
          await adapter.clear();
          return unavailable('no-credentials');
        }
        if (invalidatedCodingSession?.pending) await invalidatedCodingSession.pending;
        if (bailianCodingAdapter !== adapter) return unavailable('no-credentials');
        const session = invalidatedCodingSession ??= {};
        const cleaned = await cleanInvalidatedCodingSession(adapter, session);
        return !cleaned && invalidatedCodingSession === session && JSON.stringify(ownerStampReader()) === owner
          ? disconnectRequired() : unavailable('no-credentials');
      }
      if (result.status !== 'ready') {
        binding.disconnectRequired = true;
        const cleaned = await adapter.disconnect(owner);
        if (codingBinding !== binding || !current()) return unavailable('no-credentials');
        if (cleaned.status !== 'unavailable' || cleaned.error !== 'no-credentials') return disconnectRequired();
        codingBinding = undefined;
        return { ...result, dashboardUrl };
      }
      return { ...unavailable('bailian-confirmation-required'), bailianCodingBinding: { state: 'pending', confirmationId: binding.confirmationId } };
    } finally { codingConnecting = false; }
  }
  const binding = codingBinding;
  if (!binding || binding.stamp !== stamp) return unavailable('no-credentials');
  if (action === 'disconnect') {
    binding.disconnectRequired = true;
    const result = await adapter.disconnect(owner);
    if (codingBinding !== binding || !current()) return unavailable('no-credentials');
    if (result.status === 'unavailable' && result.error === 'no-credentials') {
      codingBinding = undefined;
      return { ...result, dashboardUrl };
    }
    return disconnectRequired();
  }
  if (binding.disconnectRequired) return disconnectRequired();
  if (action === 'confirm' && !binding.confirmed && binding.confirmationId === confirmationId) binding.confirmed = true;
  if (!binding.confirmed) return { ...unavailable('bailian-confirmation-required'), bailianCodingBinding: { state: 'pending', confirmationId: binding.confirmationId } };
  const result = await adapter.read(owner, request.forceRefresh === true);
  if (!current() || codingBinding !== binding || binding.disconnectRequired) return unavailable('no-credentials');
  if (result.bailianCodingBinding?.state === 'disconnect-required') {
    binding.disconnectRequired = true;
    return disconnectRequired();
  }
  if (result.status === 'unavailable' && (result.error === 'auth' || result.error === 'no-credentials')) codingBinding = undefined;
  return { ...result, dashboardUrl, ...(codingBinding === binding ? { bailianCodingBinding: { state: 'confirmed' as const } } : {}) };
}
export function setBailianPersonalUsageAdapter(adapter: BailianUsageAdapter | undefined): void {
  bailianUsageAdapter = adapter;
}
export async function mutateBailianPersonalUsage(providerId: string, action: 'connect' | 'confirm' | 'disconnect', confirmationId?: string): Promise<ProviderAccountUsageResult> {
  if (hasBailianCodingRoute(providerReader(providerId))) return readBailianCodingUsage({ providerId }, action, confirmationId);
  if (action === 'confirm') return { status: 'unsupported' };
  return readBailianPersonalUsage({ providerId }, action);
}
async function readBailianPersonalUsage(
  request: ProviderAccountUsageRequest,
  action?: 'connect' | 'disconnect',
): Promise<ProviderAccountUsageResult> {
  const owner = ownerStampReader();
  const provider = providerReader(request.providerId);
  const eligible = (p: Provider | undefined) => p?.source === 'user' && p.auth.method === 'apiKey' &&
    (request.agent ? [p.routing[request.agent]] : Object.values(p.routing)).some(isBailianPersonalUsageRoute);
  if (!owner.dataOwnerId || !eligible(provider) || !bailianUsageAdapter) return { status: 'unsupported' };
  const scope = JSON.stringify(owner);
  const result = action
    ? await bailianUsageAdapter[action](scope)
    : await bailianUsageAdapter.read(scope, request.forceRefresh === true);
  if (scope !== JSON.stringify(ownerStampReader()) || !eligible(providerReader(request.providerId))) return { status: 'unsupported' };
  return { ...result, dashboardUrl: BAILIAN_PERSONAL_DASHBOARD };
}
let fetchImpl: typeof fetch = globalThis.fetch;

/** host 注册期接通真实目录读取（active-catalog）。 */
export function setAccountUsageProviderReader(reader: ProviderReader): void {
  providerReader = reader;
}

/** host 注册期接通真实 safeStorage key 读取（provider_key_<id>_<agent>）。 */
export function setAccountUsageKeyReader(reader: KeyReader): void {
  keyReader = reader;
}

/** host 注册期接通账号身份戳（缓存隔离用）。 */
export function setAccountUsageOwnerStampReader(reader: OwnerStampReader): void {
  ownerStampReader = reader;
}

/** host 注入统一出站 fetch；测试注入离线替身。 */
export function setAccountUsageFetch(impl: typeof fetch): void {
  fetchImpl = impl;
}

/** 测试注入时钟。 */
export let accountUsageNow: () => number = Date.now;

export function setAccountUsageNow(now: () => number): void {
  accountUsageNow = now;
}

interface CacheRecord {
  snapshot?: ProviderAccountUsageSnapshot;
  /** A panel read can precede the failed turn, even inside the refresh cooldown. */
  checkedAfterGoLimit?: boolean;
  fetchedAt: number;
  resetsAtMs: number[];
  refreshedActivitySeq: number;
  lastAttemptAt: number;
  lastError?: ProviderAccountUsageError;
  retryAt: number;
}

const cache = new Map<string, CacheRecord>();
const providerActivitySeq = new Map<string, number>();
let activitySequence = 0;
const commandCodeSubscriptionRetryAt = new Map<string, number>();

function setCacheRecord(cacheKey: string, record: CacheRecord): void {
  cache.delete(cacheKey);
  cache.set(cacheKey, record);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function activityScopeKey(ownerStamp: ReturnType<OwnerStampReader>, providerId: string): string {
  return `${ownerStamp.dataOwnerId ?? 'local'}:${ownerStamp.generation}:${providerId}`;
}

/** 记录某第三方供应商发生过真实对话活动，使后续余额/配额缓存按活跃档（5m）而非空闲档（30m）刷新。 */
export function recordProviderAccountActivity(providerId: string): void {
  if (!providerId) return;
  const key = activityScopeKey(ownerStampReader(), providerId);
  providerActivitySeq.delete(key);
  providerActivitySeq.set(key, ++activitySequence);
  if (providerActivitySeq.size > MAX_ACTIVITY_ENTRIES) {
    const oldest = providerActivitySeq.keys().next().value;
    if (oldest !== undefined) providerActivitySeq.delete(oldest);
  }
}

function isCacheRecordFresh(record: CacheRecord, now: number, currentActivitySeq: number): boolean {
  if (!record.snapshot || record.fetchedAt <= 0) return false;
  return !shouldRefreshAdaptiveQuota({
    now,
    lastRefreshAt: record.fetchedAt,
    hasActivitySinceRefresh: currentActivitySeq > record.refreshedActivitySeq,
    resetsAtMs: record.resetsAtMs,
    timing: ADAPTIVE_QUOTA_TIERS.officialProviderApi,
  });
}
let kimiMutationEpoch = 0;
const kimiIdentities = new Map<string, { identity: string }>();
/** Provider edits/login/logout revoke pending quota reads, even when a token is later reused. */
export function invalidateKimiAccountUsage(): void {
  kimiMutationEpoch += 1;
  kimiIdentities.clear();
  for (const key of cache.keys()) if (key.startsWith('["kimi-coding-quota-v1",')) cache.delete(key);
}
enum QuotaReadFreshness {
  Cached,
  Manual,
  AfterGoLimit,
}
type AccountQuotaCaller = { current: () => boolean; activity: () => number };

const quotaInFlight = new Map<string, {
  freshness: QuotaReadFreshness;
  result: Promise<ProviderAccountUsageResult>;
  accountCallers?: Set<AccountQuotaCaller>;
}>();

class AccountUsageRequestError extends Error {
  constructor(
    readonly code: ProviderAccountUsageError,
    readonly retryAt?: number,
  ) {
    super(code);
  }
}

function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value);
}

/** 解析并校验 DeepSeek `/user/balance` 响应；字段缺失 / 形状不符直接抛错（invalid-response）。 */
export function parseDeepSeekAccountUsage(
  value: unknown,
  fetchedAt: number,
): DeepSeekAccountUsageSnapshot {
  const fail = (): never => {
    throw new Error('invalid DeepSeek balance response');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const payload = value as Record<string, unknown>;
  if (typeof payload.is_available !== 'boolean' || !Array.isArray(payload.balance_infos)) {
    return fail();
  }
  const balances = payload.balance_infos.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return fail();
    const line = candidate as Record<string, unknown>;
    if (
      typeof line.currency !== 'string'
      || line.currency.trim().length === 0
      || line.currency.length > 16
      || !isDecimalString(line.total_balance)
      || !isDecimalString(line.granted_balance)
      || !isDecimalString(line.topped_up_balance)
    ) {
      return fail();
    }
    return {
      currency: line.currency,
      totalBalance: line.total_balance,
      grantedBalance: line.granted_balance,
      toppedUpBalance: line.topped_up_balance,
    };
  });
  return { kind: 'deepseek-balance', isAvailable: payload.is_available, balances, fetchedAt };
}

/**
 * 认领规则：apiKey 鉴权 + 某 runtime 的 baseUrl 与官方端点同域且路径匹配。
 * https 之外一律不认领（规则同 provider-route 的上游判定，不做子串包含）。
 * 智谱只认领 Coding Plan 接入路径，按量付费（/api/paas）同域也不认领。
 */
export function resolveProviderAccountUsage(
  providerId: string,
  agent?: AgentKind,
): ProviderAccountUsageResolution | null {
  const provider = providerReader(providerId);
  if (provider && isCopilotUsageProvider(provider, agent)) {
    const runtime = agent ?? PROVIDER_ACCOUNT_USAGE_AGENTS.find(value => isCopilotUsageProvider(provider, value));
    const credential = copilotCredentialReader(provider);
    return runtime && credential
      ? { integrationId: 'copilot-quota-v1', endpoint: provider.auth.oauth ? copilotUsageEndpoint(provider.auth.oauth) : COPILOT_USAGE_ENDPOINT, agent: runtime, ...credential }
      : null;
  }
  if (!provider || (provider.auth.method !== 'apiKey' && !isKimiCodingProvider(provider, agent))) return null;
  // 指定 agent 时只认领该 runtime：同一供应商各引擎可用不同账户的独立密钥，
  // 会话查询必须对准当前会话实际路由的账户。
  const onlyStepFun = isStepFunPlanProvider(provider, agent);
  const onlyMimo = !onlyStepFun && hasMimoTokenPlanRoute(provider, agent);
  const onlyMiniMax = !onlyStepFun && !onlyMimo && isMiniMaxPlanProvider(provider, agent);
  const agents = agent ? [agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  for (const agent of agents) {
    const upstream = provider.routing[agent]?.upstream;
    if (!upstream || provider.routing[agent]?.disabled) continue;
    let url: URL;
    try {
      url = new URL(upstream);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:') continue;
    const origin = url.origin;
    for (const [integrationId, integration] of Object.entries(INTEGRATIONS) as [
      ProviderAccountUsageIntegrationId,
      IntegrationView,
    ][]) {
      if ((onlyStepFun && integrationId !== 'stepfun-plan-quota-v1') || (onlyMimo && integrationId !== 'mimo-token-plan-quota-v1') || !integration.origins.includes(origin)) continue;
      if (onlyMiniMax && integrationId !== 'minimax-plan-quota-v1') continue;
      const minimaxEndpoint = integrationId === 'minimax-plan-quota-v1' ? minimaxPlanUsageEndpoint(upstream) : null;
      if (integrationId === 'minimax-plan-quota-v1' && (!onlyMiniMax || !minimaxEndpoint)) continue;
      if (integrationId === 'stepfun-plan-quota-v1' && !stepFunPlanUsageEndpoint(upstream)) continue;
      if (integrationId === 'kimi-coding-quota-v1' && !kimiCodingUsageEndpoint(upstream)) continue;
      if (integrationId === 'command-code-quota-v1' && !commandCodeUsageEndpoint(upstream)) continue;
      if (integrationId === 'mimo-token-plan-quota-v1' && !mimoTokenPlanUsageEndpoint(upstream)) continue;
      if (provider.auth.method === 'oauth' && integrationId !== 'kimi-coding-quota-v1') continue;
      if (integration.matchesPath && !integration.matchesPath(url.pathname)) continue;
      if (
        integration.pathPrefixes
        && !integration.pathPrefixes.some((p) => url.pathname === p || url.pathname.startsWith(p))
      ) {
        continue;
      }
      const key = (provider.auth.method === 'oauth' ? oauthReader : keyReader)(providerId, agent)?.trim();
      if (!key || (minimaxEndpoint && key.startsWith('sk-api-'))) continue;
      const endpoint = minimaxEndpoint ?? (integration.endpointFor
        ? integration.endpointFor(origin)
        : integration.endpoint!);
      return { integrationId, endpoint, agent, key };
    }
  }
  return null;
}

/** key 归属该 provider 的哪个 runtime 都不关键；额度对全账号生效，取任一可用 key。 */
export function providerAccountUsageSupported(providerId: string): boolean {
  const provider = providerReader(providerId);
  if (isKimiCodingProvider(provider) || isCopilotUsageProvider(provider)) return true;
  if (!provider || provider.auth.method !== 'apiKey') return false;
  return PROVIDER_ACCOUNT_USAGE_AGENTS.some((agent) => {
    const upstream = provider.routing[agent]?.upstream;
    if (!upstream) return false;
    return matchesAnyIntegration(upstream);
  });
}

function matchesAnyIntegration(upstream: string): boolean {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  return Object.values(INTEGRATIONS).some((integration) => {
    const view = integration as IntegrationView;
    if (!view.origins.includes(url.origin)) return false;
    if (view.origins.includes(MINIMAX_PLAN_ORIGINS[0])) return minimaxPlanUsageEndpoint(upstream) !== null;
    if (view.origins.includes(STEP_FUN_ORIGIN)) return stepFunPlanUsageEndpoint(upstream) !== null;
    if (view.origins.includes('https://api.kimi.com')) return kimiCodingUsageEndpoint(upstream) !== null;
    if (view.origins.includes(COMMAND_CODE_API_ORIGIN)) return commandCodeUsageEndpoint(upstream) !== null;
    if (view.origins.includes(MIMO_TOKEN_PLAN_ORIGINS[0])) return mimoTokenPlanUsageEndpoint(upstream) !== null;
    if (view.matchesPath) return view.matchesPath(url.pathname);
    if (view.pathPrefixes) {
      return view.pathPrefixes.some((p) => url.pathname === p || url.pathname.startsWith(p));
    }
    return true;
  });
}

function mapHttpStatusToError(status: number): ProviderAccountUsageError | null {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'server';
  return null;
}

/**
 * 解析智谱 /api/monitor/usage/quota/limit 响应。
 * 按量付费账户回 200 + 业务错误（success:false 且 msg 提到没有 coding plan）→ noPlan
 * 快照（不是故障）；其余业务错误 → invalid-response。
 */
export function parseZhipuCodingPlanQuota(
  value: unknown,
  fetchedAt: number,
): ZhipuCodingPlanQuotaSnapshot {
  const fail = (): never => {
    throw new Error('invalid Zhipu coding plan quota response');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const body = value as Record<string, unknown>;
  if (body.success === false) {
    const msg = typeof body.msg === 'string' ? body.msg : '';
    const compact = msg.replace(/[\s_-]/g, '').toLowerCase();
    if (
      compact.includes('codingplan')
      && /不存在|没有|未开通|not exist|not found|not have|doesn't have|no coding plan|not subscribed/.test(msg)
    ) {
      return { kind: 'zhipu-coding-plan-quota', noPlan: true, level: null, fiveHour: null, weekly: null, fetchedAt };
    }
    return fail();
  }
  const data = body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail();
  const payload = data as Record<string, unknown>;
  const level = typeof payload.level === 'string' && payload.level.trim() ? payload.level.trim() : null;
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  let fiveHour: ZhipuCodingPlanQuotaSnapshot['fiveHour'] = null;
  let weekly: ZhipuCodingPlanQuotaSnapshot['weekly'] = null;
  const unclassified: { reset: number | null; percent: number }[] = [];
  for (const item of limits) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const line = item as Record<string, unknown>;
    const type = typeof line.type === 'string' ? line.type.toUpperCase() : '';
    if (type !== 'TOKENS_LIMIT' && type !== 'CREDIT_LIMIT') continue;
    const percent = typeof line.percentage === 'number' && Number.isFinite(line.percentage)
      ? Math.max(0, Math.min(100, line.percentage))
      : null;
    if (percent === null) continue;
    const resetsAt =
      typeof line.nextResetTime === 'number' && Number.isFinite(line.nextResetTime) && line.nextResetTime > 0
        ? line.nextResetTime
        : null;
    const unit = typeof line.unit === 'number' ? line.unit : null;
    // unit 3 = 5 小时窗口、6 = 每周窗口（新套餐 unit 6 的 number 有 7 和 1 两种取值，
    // 只锚 unit）；缺失时兑底见下。
    if (unit === 3 && !fiveHour) fiveHour = { usedPercent: percent, resetsAt };
    else if (unit === 6 && !weekly) weekly = { usedPercent: percent, resetsAt };
    else if (unit == null) unclassified.push({ reset: resetsAt, percent });
  }
  // unit 缺失的兑底（与社区工具同口径）：无 nextResetTime 的条目优先归 5 小时
  // （0% 状态下 5 小时桶可能没有 reset），其余按 reset 升序依次填入空缺槽位——
  // 新套餐周末比 5 小时窗更早重置时，按数组顺序填会标反。
  unclassified.sort((a, b) => {
    const aHas = a.reset === null ? 0 : 1;
    const bHas = b.reset === null ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    return (a.reset ?? 0) - (b.reset ?? 0);
  });
  for (const entry of unclassified) {
    if (!fiveHour) fiveHour = { usedPercent: entry.percent, resetsAt: entry.reset };
    else if (!weekly) weekly = { usedPercent: entry.percent, resetsAt: entry.reset };
  }
  return { kind: 'zhipu-coding-plan-quota', noPlan: false, level, fiveHour, weekly, fetchedAt };
}

function parseRetryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  if (!Number.isFinite(delay) || delay <= 0) return undefined;
  return now + Math.min(delay, MAX_RETRY_AFTER_MS);
}

async function fetchDeepSeekBalance(
  resolution: ProviderAccountUsageResolution,
): Promise<DeepSeekAccountUsageSnapshot> {
  return fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseDeepSeekAccountUsage);
}

async function fetchZhipuCodingPlanQuota(
  resolution: ProviderAccountUsageResolution,
): Promise<ZhipuCodingPlanQuotaSnapshot> {
  // 智谱额度接口用裸 key（不带 Bearer），与 cc 实测一致（Bearer 亦可用，取裸 key 更稳）。
  return fetchAccountJson(resolution, resolution.key, parseZhipuCodingPlanQuota);
}

async function fetchCommandCodeQuota(
  resolution: ProviderAccountUsageResolution,
  cacheKey: string,
): Promise<CommandCodeUsageSnapshot> {
  const authorization = `Bearer ${resolution.key}`;
  const subscriptionResolution: ProviderAccountUsageResolution = {
    ...resolution,
    endpoint: COMMAND_CODE_SUBSCRIPTIONS_ENDPOINT,
  };
  const now = accountUsageNow();
  const retryAt = commandCodeSubscriptionRetryAt.get(cacheKey) ?? 0;
  const subscriptionPromise: Promise<CommandCodeSubscriptionInfo | null> =
    retryAt > now
      ? Promise.resolve(null)
      : fetchAccountJson<CommandCodeSubscriptionInfo | null>(
          subscriptionResolution,
          authorization,
          (value) => parseCommandCodeSubscription(value),
        ).then(
          (info) => {
            commandCodeSubscriptionRetryAt.delete(cacheKey);
            return info;
          },
          (err) => {
            if (err instanceof AccountUsageRequestError && err.code === 'rate-limited' && err.retryAt) {
              commandCodeSubscriptionRetryAt.set(cacheKey, err.retryAt);
            }
            return null;
          },
        );
  const [creditsPayload, subscription] = await Promise.all([
    fetchAccountJson(resolution, authorization, (value) => value),
    subscriptionPromise,
  ]);
  try {
    return parseCommandCodeUsage(creditsPayload, accountUsageNow(), subscription);
  } catch {
    throw new AccountUsageRequestError('invalid-response');
  }
}

async function fetchAccountJson<T>(
  resolution: ProviderAccountUsageResolution,
  authorization: string,
  parse: (value: unknown, fetchedAt: number) => T,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { Authorization: authorization };
    if (
      resolution.integrationId === 'copilot-quota-v1'
      || resolution.integrationId === 'stepfun-plan-quota-v1'
      || resolution.integrationId === 'opencode-go-quota-v1'
      || resolution.integrationId === 'command-code-quota-v1'
      || resolution.integrationId === 'mimo-token-plan-quota-v1'
    ) {
      headers.Accept = 'application/json';
    }
    if (resolution.integrationId === 'minimax-plan-quota-v1') headers['Content-Type'] = 'application/json';
    if (resolution.integrationId === 'zhipu-coding-plan-quota-v1') {
      // 与社区工具（cc-switch）实测口径一致：要求 JSON + 英文文案，响应 msg 语言稳定。
      headers['Content-Type'] = 'application/json';
      headers['Accept-Language'] = 'en-US,en';
    }
    const response = await fetchImpl(resolution.endpoint, { headers, signal: controller.signal, redirect: 'error' });
    const now = accountUsageNow();
    const retryAfter = response.headers.get('retry-after');
    let retryAt = parseRetryAfterMs(retryAfter, now);
    let mapped = mapHttpStatusToError(response.status);
    if (resolution.integrationId === 'copilot-quota-v1' && (response.status === 403 || response.status === 429)) {
      const primaryLimit = response.headers.get('x-ratelimit-remaining') === '0';
      if (primaryLimit || retryAt !== undefined) mapped = 'rate-limited';
      if (primaryLimit) {
        const resetAt = Number(response.headers.get('x-ratelimit-reset')) * 1000;
        if (Number.isSafeInteger(resetAt) && resetAt > now) retryAt = Math.max(retryAt ?? 0, resetAt);
      }
    }
    if (mapped) throw new AccountUsageRequestError(mapped, mapped === 'rate-limited' ? retryAt ?? now + 60_000 : retryAt);
    if (!response.ok) throw new AccountUsageRequestError('invalid-response');
    const reader = response.body?.getReader();
    if (!reader) throw new AccountUsageRequestError('invalid-response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new AccountUsageRequestError('invalid-response'); }
        chunks.push(chunk.value);
      }
    } finally { reader.releaseLock(); }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new AccountUsageRequestError('invalid-response');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new AccountUsageRequestError('invalid-response');
    }
    try {
      return parse(payload, accountUsageNow());
    } catch {
      throw new AccountUsageRequestError('invalid-response');
    }
  } catch (err) {
    if (err instanceof AccountUsageRequestError) throw err;
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw new AccountUsageRequestError('network');
    }
    throw new AccountUsageRequestError('network');
  } finally {
    clearTimeout(timer);
  }
}

/** 查询入口：unsupported / unavailable / ready 三态。网络失败时回落过期快照（stale）。 */
export async function readProviderAccountUsage(
  request: ProviderAccountUsageRequest,
  reason?: 'after-limit',
  allowLocalOnly = true,
): Promise<ProviderAccountUsageResult> {
  const ownerStamp = ownerStampReader();
  const provider = providerReader(request.providerId);
  if (isQianfanPersonalProvider(provider, request.agent)) {
    return allowLocalOnly && reason !== 'after-limit' ? readQianfanPersonalUsage(request) : { status: 'unsupported' };
  }
  const isStepFunPlan = isStepFunPlanProvider(provider, request.agent);
  if (!isStepFunPlan && hasBailianCodingRoute(provider, request.agent)) {
    return allowLocalOnly ? readBailianCodingUsage(request) : { status: 'unsupported' };
  }
  const isMimoTokenPlan = hasMimoTokenPlanRoute(provider, request.agent);
  if ((isStepFunPlan || isMimoTokenPlan || isCopilotUsageProvider(provider, request.agent)) && !allowLocalOnly) return { status: 'unsupported' };
  if (!isStepFunPlan && provider?.source === 'user' && provider.auth.method === 'apiKey' &&
    (request.agent ? [provider.routing[request.agent]] : Object.values(provider.routing)).some(isBailianPersonalUsageRoute)) {
    return allowLocalOnly ? readBailianPersonalUsage(request) : { status: 'unsupported' };
  }
  const hasKimiRoute = isKimiCodingProvider(provider, request.agent);
  const providerScope = `${ownerStamp.dataOwnerId}:${ownerStamp.generation}:${request.providerId}`;
  const scope = `${providerScope}:${request.agent ?? ''}`;
  const epoch = kimiMutationEpoch;
  const config = JSON.stringify(provider);
  const ownerCurrent = () => JSON.stringify(ownerStampReader()) === JSON.stringify(ownerStamp)
    && JSON.stringify(providerReader(request.providerId)) === config;
  if (hasKimiRoute && provider?.auth.method === 'oauth') {
    try { await prepareOAuth(request.providerId); }
    catch {
      kimiIdentities.delete(scope);
      return { status: 'unavailable', error: 'auth' };
    }
    if (!ownerCurrent() || epoch !== kimiMutationEpoch) return { status: 'unavailable', error: 'updating' };
  }
  const resolution = resolveProviderAccountUsage(request.providerId, request.agent);
  if (!resolution) {
    if (hasKimiRoute) kimiIdentities.delete(scope);
    if (isMiniMaxPlanProvider(provider, request.agent)) return { status: 'unsupported' };
    // 区分没有额度接口和有接口但还没配密钥。
    return providerAccountUsageSupported(request.providerId)
      ? { status: 'unavailable', error: 'no-credentials' }
      : { status: 'unsupported' };
  }
  const { integrationId, endpoint, key } = resolution;
  if (integrationId === 'minimax-plan-quota-v1' && (!allowLocalOnly || reason === 'after-limit')) return { status: 'unsupported' };
  const kimi = integrationId === 'kimi-coding-quota-v1';
  const afterGoLimit = integrationId === 'opencode-go-quota-v1' && reason === 'after-limit';
  const shareRead = integrationId !== 'deepseek-balance-v1';
  const fingerprint = createHash('sha256').update(key).digest('hex');
  if (kimi) {
    const identity = createHash('sha256').update(JSON.stringify([config, endpoint, resolution.agent, fingerprint])).digest('hex');
    if (kimiIdentities.get(scope)?.identity !== identity) kimiIdentities.set(scope, { identity });
  }
  const generation = kimiIdentities.get(scope);
  const current = () => !shareRead || (ownerCurrent() && (!kimi || kimiIdentities.get(scope) === generation)
    && JSON.stringify(resolveProviderAccountUsage(request.providerId, request.agent)) === JSON.stringify(resolution));

  // Account quotas are shared by credentials within the same owner generation and official
  // endpoint. Kimi's logout/provider-change epoch also fences off in-flight requests.
  const accountQuotaKey = shareRead ? JSON.stringify([
    integrationId, ownerStamp.dataOwnerId, ownerStamp.generation, endpoint, fingerprint, kimi ? epoch : resolution.generation ?? null,
  ]) : undefined;
  const previous = accountQuotaKey ? quotaInFlight.get(accountQuotaKey) : undefined;
  const activityKey = activityScopeKey(ownerStamp, request.providerId);
  const caller = { current, activity: () => providerActivitySeq.get(activityKey) ?? 0 };
  const freshness = afterGoLimit ? QuotaReadFreshness.AfterGoLimit
    : request.forceRefresh ? QuotaReadFreshness.Manual : QuotaReadFreshness.Cached;
  let pending: Promise<ProviderAccountUsageResult>;
  if (previous && previous.freshness >= freshness) {
    previous.accountCallers?.add(caller);
    pending = previous.result;
  } else {
    const accountCallers = accountQuotaKey ? new Set([caller]) : undefined;
    const readCurrent = accountCallers ? () => [...accountCallers].some(caller => caller.current()) : current;
    const readActivity = () => {
      if (!accountCallers) return caller.activity();
      let latest = 0;
      for (const caller of accountCallers) {
        if (caller.current()) latest = Math.max(latest, caller.activity());
      }
      return latest;
    };
    const run = async (): Promise<ProviderAccountUsageResult> => {
      // Let the earlier read settle before refreshing. Its response cannot then overwrite the post-limit cache.
      if (previous) await previous.result.catch(() => undefined);
      if (!readCurrent()) return { status: 'unavailable', error: 'updating' };
      return readResolvedAccountUsage(request, resolution, ownerStamp, readCurrent, readActivity, afterGoLimit, accountQuotaKey);
    };
    // Let readers from the same collection join before checking freshness for their aliases.
    pending = accountQuotaKey ? Promise.resolve().then(run) : run();
    if (accountQuotaKey) {
      const entry = { freshness, result: pending, accountCallers };
      quotaInFlight.set(accountQuotaKey, entry);
      const clear = () => { if (quotaInFlight.get(accountQuotaKey) === entry) quotaInFlight.delete(accountQuotaKey); };
      void pending.then(clear, clear);
    }
  }
  const result = await pending;
  if (!current()) return { status: 'unavailable', error: 'updating' };
  return {
    ...result,
    ...(result.status === 'ready' ? { agent: resolution.agent } : {}),
    dashboardUrl: getProviderAccountUsageDashboardUrl(resolution.endpoint),
  };
}

async function readResolvedAccountUsage(
  request: ProviderAccountUsageRequest,
  resolution: ProviderAccountUsageResolution,
  ownerStamp: ReturnType<OwnerStampReader>,
  current: () => boolean,
  currentActivitySeq: () => number,
  afterGoLimit: boolean,
  accountQuotaKey?: string,
): Promise<ProviderAccountUsageResult> {
  // 缓存键含凭证指纹：同一供应商下换 key（不同账户）后旧账户快照绝不复用。
  const keyFingerprint = createHash('sha256').update(resolution.key).digest('hex').slice(0, 12);
  const cacheKey = accountQuotaKey ?? `${ownerStamp.dataOwnerId ?? 'local'}:${ownerStamp.generation}:${request.providerId}:${resolution.integrationId}:${resolution.endpoint}:${resolution.agent}:${keyFingerprint}`;
  const now = accountUsageNow();
  const record = cache.get(cacheKey);
  const structuredQuota = resolution.integrationId === 'kimi-coding-quota-v1'
    || resolution.integrationId === 'opencode-go-quota-v1'
    || resolution.integrationId === 'command-code-quota-v1'
    || resolution.integrationId === 'stepfun-plan-quota-v1'
    || resolution.integrationId === 'mimo-token-plan-quota-v1'
    || resolution.integrationId === 'minimax-plan-quota-v1'
    || resolution.integrationId === 'copilot-quota-v1';
  const zhipu = resolution.integrationId === 'zhipu-coding-plan-quota-v1';
  if (record?.lastError && !(resolution.integrationId === 'copilot-quota-v1' && record.retryAt > now) && (structuredQuota || (zhipu && record.retryAt <= now))
    && now - record.lastAttemptAt < MIN_MANUAL_REFRESH_INTERVAL_MS) {
    return record.snapshot ? { status: 'ready', snapshot: record.snapshot, stale: true, error: record.lastError, agent: resolution.agent } : { status: 'unavailable', error: record.lastError };
  }
  const refresh = request.forceRefresh === true || afterGoLimit;
  const refreshBlocked =
    refresh
    && record !== undefined
    && (!afterGoLimit || record.checkedAfterGoLimit === true)
    && now - record.lastAttemptAt < MIN_MANUAL_REFRESH_INTERVAL_MS;
  // 限流窗口内不发起请求：有旧快照就回 stale，否则报 throttled（Retry-After 生效）。
  if (record?.retryAt && now < record.retryAt) {
    if (record.snapshot) {
      return {
        status: 'ready',
        snapshot: record.snapshot,
        stale: true,
        error: 'rate-limited',
        retryAt: record.retryAt,
        agent: resolution.agent,
      };
    }
    return { status: 'unavailable', error: 'throttled', retryAt: record.retryAt };
  }
  // The read covers activity that already happened on any alias of this credential.
  const activitySeqBefore = accountQuotaKey ? activitySequence : currentActivitySeq();
  if (refreshBlocked && record.snapshot && isCacheRecordFresh(record, now, currentActivitySeq())) {
    return { status: 'ready', snapshot: record.snapshot, stale: false, agent: resolution.agent };
  }
  if (
    !refresh
    && record?.snapshot
    && isCacheRecordFresh(record, now, currentActivitySeq())
    && record.lastError === undefined
  ) {
    return { status: 'ready', snapshot: record.snapshot, stale: false, agent: resolution.agent };
  }
  try {
    const snapshot =
      resolution.integrationId === 'copilot-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseCopilotUsage)
        : resolution.integrationId === 'kimi-coding-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseKimiCodingUsage)
        : resolution.integrationId === 'opencode-go-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseOpenCodeGoUsage)
        : resolution.integrationId === 'stepfun-plan-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseStepFunPlanUsage)
        : resolution.integrationId === 'command-code-quota-v1'
        ? await fetchCommandCodeQuota(resolution, cacheKey)
        : resolution.integrationId === 'zhipu-coding-plan-quota-v1'
        ? await fetchZhipuCodingPlanQuota(resolution)
        : resolution.integrationId === 'mimo-token-plan-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseMimoTokenPlanUsage)
        : resolution.integrationId === 'minimax-plan-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseMiniMaxPlanUsage)
        : await fetchDeepSeekBalance(resolution);
    if (!current()) return { status: 'unavailable', error: 'updating' };
    const fetchedAt = accountUsageNow();
    const resetTimes = snapshot.kind === 'kimi-coding-quota' || snapshot.kind === 'opencode-go-quota' || snapshot.kind === 'command-code-quota' || snapshot.kind === 'minimax-plan-quota'
      ? snapshot.windows.map(window => window.resetsAt)
      : snapshot.kind === 'stepfun-plan-quota'
        ? snapshot.buckets.flatMap(bucket => [bucket.resetsAt, bucket.expiresAt]).filter(time => time === null || time > fetchedAt)
      : snapshot.kind === 'copilot-quota' || snapshot.kind === 'mimo-token-plan-quota'
        ? [snapshot.resetsAt].filter(time => time === null || time > fetchedAt)
      : snapshot.kind === 'zhipu-coding-plan-quota'
        ? [snapshot.fiveHour?.resetsAt, snapshot.weekly?.resetsAt]
        : [];
    setCacheRecord(cacheKey, {
      snapshot,
      checkedAfterGoLimit: afterGoLimit,
      fetchedAt,
      resetsAtMs: resetTimes.filter((time): time is number => time != null && Number.isFinite(time) && time > 0),
      refreshedActivitySeq: activitySeqBefore,
      lastAttemptAt: fetchedAt,
      retryAt: 0,
    });
    return { status: 'ready', snapshot, stale: false, agent: resolution.agent };
  } catch (err) {
    if (!current()) return { status: 'unavailable', error: 'updating' };
    const code = err instanceof AccountUsageRequestError ? err.code : 'unknown';
    if (structuredQuota && code === 'auth') {
      setCacheRecord(cacheKey, {
        fetchedAt: 0,
        resetsAtMs: [],
        refreshedActivitySeq: 0,
        lastAttemptAt: now,
        lastError: code,
        retryAt: 0,
      });
      return { status: 'unavailable', error: code };
    }
    log.warn(
      'provider account usage fetch failed',
      { providerId: request.providerId, integrationId: resolution.integrationId, code },
    );
    // 等待上游期间其它查询可能已更新同一账户；迟到失败不能覆盖该记录，
    // 也不能把新余额/TTL/限流状态回退到本次请求开始前的值。
    let latest = cache.get(cacheKey);
    const retryAt = Math.max(
      latest?.retryAt ?? 0,
      err instanceof AccountUsageRequestError ? err.retryAt ?? 0 : 0,
    );
    if (latest && latest !== record) {
      // 仅合并更长的上游等待时间；新余额、有效期与其它并行写入字段保持原值。
      if (retryAt > latest.retryAt) {
        latest = { ...latest, retryAt };
        setCacheRecord(cacheKey, latest);
      }
      const settledNow = accountUsageNow();
      const waiting = retryAt > settledNow;
      const error = waiting ? 'rate-limited' : latest.lastError;
      if (latest.snapshot) {
        return {
          status: 'ready', snapshot: latest.snapshot,
          stale: !isCacheRecordFresh(latest, settledNow, currentActivitySeq()) || error !== undefined,
          ...(error ? { error } : {}),
          ...(waiting ? { retryAt } : {}),
          agent: resolution.agent,
        };
      }
      return { status: 'unavailable', error: waiting ? 'throttled' : error ?? code, ...(waiting ? { retryAt } : {}) };
    }
    setCacheRecord(cacheKey, {
      snapshot: record?.snapshot,
      fetchedAt: record?.fetchedAt ?? 0,
      resetsAtMs: record?.resetsAtMs ?? [],
      refreshedActivitySeq: record?.refreshedActivitySeq ?? 0,
      lastAttemptAt: now,
      lastError: code,
      retryAt,
    });
    if (
      err instanceof AccountUsageRequestError
      && err.code === 'rate-limited'
      && refresh
    ) {
      return { status: 'unavailable', error: 'throttled', retryAt: err.retryAt };
    }
    const fallback = record?.snapshot;
    if (fallback) {
      return { status: 'ready', snapshot: fallback, stale: true, error: code, agent: resolution.agent };
    }
    return { status: 'unavailable', error: code, ...(resolution.integrationId === 'copilot-quota-v1' && retryAt > now ? { retryAt } : {}) };
  }
}

/** 测试辅助：清空缓存与注入重置。 */
export function resetProviderAccountUsageForTest(): void {
  cache.clear();
  providerActivitySeq.clear();
  activitySequence = 0;
  commandCodeSubscriptionRetryAt.clear();
  kimiIdentities.clear();
  quotaInFlight.clear();
  oauthReader = () => null;
  copilotCredentialReader = () => null;
  prepareOAuth = async () => {};
  providerReader = () => undefined;
  keyReader = () => null;
  ownerStampReader = () => ({ dataOwnerId: null, generation: 0 });
  fetchImpl = globalThis.fetch;
  accountUsageNow = Date.now;
}

/** Only the fixed Kimi integration is exposed to linked same-account computers. */
export async function readKimiCodingAccountUsage(request: ProviderAccountUsageRequest): Promise<ProviderAccountUsageResult> {
  const provider = providerReader(request.providerId);
  const agents = request.agent ? [request.agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  const agent = agents.find(candidate => isKimiCodingProvider(provider, candidate));
  if (!agent) return { status: 'unsupported' };
  // A mixed provider can also expose DeepSeek/Zhipu routes. Pin the generic reader
  // to the Kimi route so it cannot select another integration or its credentials.
  return readProviderAccountUsage({ ...request, agent });
}

/** Only the fixed OpenCode Go integration is exposed to linked same-account computers. */
export async function readOpenCodeGoAccountUsage(
  request: ProviderAccountUsageRequest,
  reason?: 'after-limit',
): Promise<ProviderAccountUsageResult> {
  const provider = providerReader(request.providerId);
  const agents = request.agent ? [request.agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  const agent = agents.find(candidate => isOpenCodeGoProvider(provider, candidate));
  if (!agent) return { status: 'unsupported' };
  // Pin the generic reader to the official Go route so a mixed provider cannot
  // select another integration or lend it the wrong runtime credential.
  return readProviderAccountUsage({ ...request, agent }, reason);
}

/** Select a local GLM route with its own stored key, even in a mixed connection. */
export async function readZhipuCodingPlanAccountUsage(request: ProviderAccountUsageRequest): Promise<ProviderAccountUsageResult> {
  const provider = providerReader(request.providerId);
  if (provider?.auth.method !== 'apiKey') return { status: 'unsupported' };
  const agents = request.agent ? [request.agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  let matchingRoute = false;
  for (const agent of agents) {
    if (!isZhipuCodingPlanRoute(provider.routing[agent])) continue;
    matchingRoute = true;
    if (resolveProviderAccountUsage(request.providerId, agent)?.integrationId === 'zhipu-coding-plan-quota-v1') {
      return readProviderAccountUsage({ ...request, agent });
    }
  }
  return matchingRoute ? { status: 'unavailable', error: 'no-credentials' } : { status: 'unsupported' };
}

/** Select a local MiMo Token Plan route with its own stored key, even in a mixed connection. */
export async function readMimoTokenPlanAccountUsage(
  request: ProviderAccountUsageRequest,
): Promise<ProviderAccountUsageResult> {
  const provider = providerReader(request.providerId);
  if (provider?.auth.method !== 'apiKey') return { status: 'unsupported' };
  const agents = request.agent ? [request.agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  let matchingRoute = false;
  for (const agent of agents) {
    if (!isMimoTokenPlanUsageRoute(provider.routing[agent])) continue;
    matchingRoute = true;
    if (resolveProviderAccountUsage(request.providerId, agent)?.integrationId === 'mimo-token-plan-quota-v1') {
      return readProviderAccountUsage({ ...request, agent });
    }
  }
  return matchingRoute ? { status: 'unavailable', error: 'no-credentials' } : { status: 'unsupported' };
}
