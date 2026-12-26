import { CLOUDOS_ORIGINS, isCloudosProvider, parseCloudosUsage } from '../../shared/cloudosUsage.js';
import { runPartitionQuotaAction, type PartitionQuotaAdapter } from '../maker-ipc/providerCredentialCommandsCore.js';
import { COPILOT_USAGE_ENDPOINT, copilotUsageEndpoint, isCopilotUsageProvider, parseCopilotUsage } from '../../shared/copilotUsage.js';
import { createBailianPersonalAccountUsage, hasBailianPersonalUsageRoute, withBailianQuotaInvalidation, type BailianPersonalUsageAdapter } from './provider-account-usageCore.js';
import { isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage.js';
import { BAILIAN_CODING_DASHBOARD, isBailianCodingUsageRoute, isDedicatedBailianCodingUsageConnection } from '../../shared/bailianCodingUsage.js';

import { createHmac, randomUUID, scryptSync } from 'node:crypto';

import type { AgentKind, Provider } from '@cindy/model-providers';

import {
  PROVIDER_ACCOUNT_USAGE_AGENTS,
  PROVIDER_QUOTA_REF,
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
import { VERCEL_GATEWAY_CREDITS_ENDPOINT, isVercelGatewayCreditsSnapshot, isVercelGatewayProvider, parseVercelGatewayCredits } from '../../shared/vercelGatewayUsage.js';
import { ADAPTIVE_QUOTA_TIERS, shouldRefreshAdaptiveQuota } from '../usage/adaptiveQuotaRefresh.js';
import {
  canReadPersistedUsageSnapshots,
  readPersistedUsageSnapshot,
  usagePersistenceKey,
  writePersistedUsageSnapshot,
} from '../usage/usageSnapshotPersistenceCore.js';
import { createMakerLogger } from './logger-adapter.js';

const log = createMakerLogger('provider-account-usage');

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_MANUAL_REFRESH_INTERVAL_MS = 15_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_CACHE_ENTRIES = 256;
const quotaRefSecret = randomUUID();
const MAX_ACTIVITY_ENTRIES = 128;

const INTEGRATIONS = {
  'cloudos-quota-v1': { kind: 'cloudos-quota', origins: CLOUDOS_ORIGINS, endpointFor: (origin: string) => origin + '/v1/usage' },
  'vercel-gateway-credits-v1': { kind: 'vercel-gateway-credits', origins: [], endpoint: VERCEL_GATEWAY_CREDITS_ENDPOINT },
  'minimax-plan-quota-v1': { kind: 'minimax-plan-quota', origins: MINIMAX_PLAN_ORIGINS },
  'copilot-quota-v1': { kind: 'copilot-quota', origins: [], endpoint: COPILOT_USAGE_ENDPOINT },
  'kimi-coding-quota-v1': { kind: 'kimi-coding-quota', origins: ['https://api.kimi.com', 'https://api.kimi.ai'], pathPrefixes: ['/coding'], endpointFor: (origin: string) => `${origin}/coding/v1/usages` },
  'opencode-go-quota-v1': {
    kind: 'opencode-go-quota',
    origins: ['https://opencode.ai'],
    pathPrefixes: ['/zen/go'],
    endpoint: 'https://opencode.ai/zen/go/v1/usage',
  },
  'stepfun-plan-quota-v1': { kind: 'stepfun-plan-quota', origins: [STEP_FUN_ORIGIN], endpoint: STEP_FUN_PLAN_USAGE_ENDPOINT },
  'command-code-quota-v1': {
    kind: 'command-code-quota',
    origins: [COMMAND_CODE_API_ORIGIN],
    pathPrefixes: ['/provider'],
    endpoint: COMMAND_CODE_CREDITS_ENDPOINT,
  },
  'deepseek-balance-v1': {
    kind: 'deepseek-balance',
    origins: ['https://api.deepseek.com'],
    endpoint: 'https://api.deepseek.com/user/balance',
  },
  'zhipu-coding-plan-quota-v1': {
    kind: 'zhipu-coding-plan-quota',
    origins: ZHIPU_CODING_PLAN_ORIGINS,
    endpointFor: (origin: string) =>
      origin === 'https://api.z.ai'
        ? 'https://api.z.ai/api/monitor/usage/quota/limit'
        : 'https://open.bigmodel.cn/api/monitor/usage/quota/limit',
    matchesPath: isZhipuCodingPlanPath,
  },
  'mimo-token-plan-quota-v1': {
    kind: 'mimo-token-plan-quota',
    origins: MIMO_TOKEN_PLAN_ORIGINS,
    endpointFor: (origin: string) => `${origin}/v1/platform/token_plan`,
    matchesPath: isMimoTokenPlanPath,
  },
} as const;

export type ProviderAccountUsageIntegrationId = keyof typeof INTEGRATIONS;

type IntegrationView = {
  origins: readonly string[];
  pathPrefixes?: readonly string[];
  matchesPath?: (path: string) => boolean;
  endpoint?: string;
  endpointFor?: (origin: string) => string;
};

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
  outbound?: typeof fetch;
  integrationId: ProviderAccountUsageIntegrationId;
  endpoint: string;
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
let bailianUsageAdapter: BailianPersonalUsageAdapter | undefined;
let qianfanUsageAdapter: PartitionQuotaAdapter | undefined;

export function setQianfanPersonalUsageAdapter(adapter: PartitionQuotaAdapter | undefined): void {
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
  return runPartitionQuotaAction(adapter, request, action, scope,
    () => adapter === qianfanUsageAdapter && scope === JSON.stringify(ownerStampReader()) && signature === JSON.stringify(providerReader(providerId)));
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
  if (!routes.length || routes.some(route => !route.key) || new Set(routes.map(route => route.key)).size !== 1) return undefined;
  return internUsageIdentity(codingBindingIdentities, JSON.stringify([owner, providerId, routes]));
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
const bailianPersonal = createBailianPersonalAccountUsage({
  readProvider: id => providerReader(id),
  readKey: (id, agent) => keyReader(id, agent),
  readOwner: () => ownerStampReader(),
  getAdapter: () => bailianUsageAdapter,
});
export const bailianPersonalConnectionStamp = bailianPersonal.connectionStamp;

export function setBailianPersonalUsageAdapter(adapter: BailianPersonalUsageAdapter | undefined): void {
  bailianUsageAdapter = adapter;
}
export function mutateBailianPersonalUsage(
  providerId: string,
  action: 'connect' | 'confirm' | 'disconnect',
  confirmationId?: string,
  invalidate?: () => void,
): Promise<ProviderAccountUsageResult> {
  return withBailianQuotaInvalidation(action, providerId, bailianPersonalConnectionStamp, async () => {
    if (hasBailianCodingRoute(providerReader(providerId))) return readBailianCodingUsage({ providerId }, action, confirmationId);
    if (action === 'confirm') return { status: 'unsupported' };
    return bailianPersonal.read({ providerId }, action);
  }, invalidate);
}
let fetchImpl: typeof fetch = globalThis.fetch;

export function setAccountUsageProviderReader(reader: ProviderReader): void {
  providerReader = reader;
}

export function setAccountUsageKeyReader(reader: KeyReader): void {
  keyReader = reader;
}

export function setAccountUsageOwnerStampReader(reader: OwnerStampReader): void {
  ownerStampReader = reader;
}

export function setAccountUsageFetch(impl: typeof fetch): void {
  fetchImpl = impl;
}

export let accountUsageNow: () => number = Date.now;

export function setAccountUsageNow(now: () => number): void {
  accountUsageNow = now;
}

interface CacheRecord {
  snapshot?: ProviderAccountUsageSnapshot;
  checkedAfterLimit?: boolean;
  deepSeekOrder?: number;
  fetchedAt: number;
  resetsAtMs: number[];
  refreshedActivitySeq: number;
  lastAttemptAt: number;
  lastError?: ProviderAccountUsageError;
  retryAt: number;
}

const cache = new Map<string, CacheRecord>();
let cacheOwnerStampKey = '';
const usageIdentities = new Map<string, string>();
const codingBindingIdentities = new Map<string, string>();
let nextUsageIdentity = 0n;
const providerActivitySeq = new Map<string, number>();
let activitySequence = 0;
let deepSeekReadOrder = 0;
const commandCodeSubscriptionRetryAt = new Map<string, number>();

function internUsageIdentity(identities: Map<string, string>, value: string): string {
  const id = identities.get(value) ?? (++nextUsageIdentity).toString();
  identities.delete(value);
  identities.set(value, id);
  if (identities.size > MAX_CACHE_ENTRIES) {
    const oldest = identities.keys().next().value;
    if (oldest !== undefined) identities.delete(oldest);
  }
  return id;
}

function syncCacheOwner(ownerStamp: ReturnType<OwnerStampReader>): void {
  const key = `${ownerStamp.dataOwnerId ?? 'local'}:${ownerStamp.generation}`;
  if (key !== cacheOwnerStampKey) {
    cacheOwnerStampKey = key;
    cache.clear();
  }
}

const CREDENTIAL_FINGERPRINT_SALT = 'cindy.provider-usage.persisted-key.v1';

function persistedProviderUsageKey(resolution: ProviderAccountUsageResolution): string {
  const credentialHash = scryptSync(resolution.key, CREDENTIAL_FINGERPRINT_SALT, 16, { N: 1024, r: 8, p: 1 }).toString('hex');
  return usagePersistenceKey('provider-usage', [resolution.integrationId, resolution.endpoint, credentialHash]);
}

function extractSnapshotResetTimes(snapshot: ProviderAccountUsageSnapshot, now: number): number[] {
  if (snapshot.kind === 'cloudos-quota') return [snapshot.resetsAt];
  const raw = snapshot.kind === 'kimi-coding-quota' || snapshot.kind === 'opencode-go-quota' || snapshot.kind === 'command-code-quota' || snapshot.kind === 'minimax-plan-quota'
    ? snapshot.windows.map(window => window.resetsAt)
    : snapshot.kind === 'stepfun-plan-quota'
      ? snapshot.buckets.flatMap(bucket => [bucket.resetsAt, bucket.expiresAt]).filter(time => time === null || time > now)
    : snapshot.kind === 'copilot-quota' || snapshot.kind === 'mimo-token-plan-quota'
      ? [snapshot.resetsAt].filter(time => time === null || time > now)
    : snapshot.kind === 'vercel-gateway-credits'
      ? [snapshot.tokenPass?.resetsAt, snapshot.tokenPass?.window?.resetsAt]
    : snapshot.kind === 'zhipu-coding-plan-quota'
      ? [snapshot.fiveHour?.resetsAt, snapshot.weekly?.resetsAt]
      : [];
  return raw.filter((time): time is number => time != null && Number.isFinite(time) && time > 0);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPersistedProviderUsageSnapshot(
  value: unknown,
  expectedKind: ProviderAccountUsageSnapshot['kind'],
): value is ProviderAccountUsageSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const snapshot = value as { kind?: unknown; windows?: unknown; buckets?: unknown };
  if (snapshot.kind !== expectedKind) return false;
  if (expectedKind === 'cloudos-quota') return isObjectRecord(value) && typeof value.usedPercent === 'number'
    && value.usedPercent >= 0 && value.usedPercent <= 100 && Number.isFinite(value.resetsAt) && Number.isFinite(value.fetchedAt);
  if (expectedKind === 'vercel-gateway-credits') return isVercelGatewayCreditsSnapshot(value);
  if (expectedKind === 'kimi-coding-quota' || expectedKind === 'opencode-go-quota' || expectedKind === 'command-code-quota' || expectedKind === 'minimax-plan-quota') {
    return Array.isArray(snapshot.windows) && snapshot.windows.every(isObjectRecord);
  }
  if (expectedKind === 'stepfun-plan-quota') {
    return Array.isArray(snapshot.buckets) && snapshot.buckets.every(isObjectRecord);
  }
  return true;
}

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
function readConcurrentCacheOutcome(
  record: CacheRecord,
  now: number,
  activitySeq: number,
  agent: AgentKind,
  fallbackError: ProviderAccountUsageError,
): ProviderAccountUsageResult {
  const waiting = record.retryAt > now;
  const error = waiting ? 'rate-limited' : record.lastError;
  if (record.snapshot) {
    return {
      status: 'ready', snapshot: record.snapshot,
      stale: !isCacheRecordFresh(record, now, activitySeq) || error !== undefined,
      ...(error ? { error } : {}),
      ...(waiting ? { retryAt: record.retryAt } : {}),
      agent,
    };
  }
  return {
    status: 'unavailable', error: waiting ? 'throttled' : error ?? fallbackError,
    ...(waiting ? { retryAt: record.retryAt } : {}),
  };
}

let kimiMutationEpoch = 0;
const kimiIdentities = new Map<string, { identity: string }>();
export function invalidateKimiAccountUsage(): void {
  kimiMutationEpoch += 1;
  kimiIdentities.clear();
  for (const key of cache.keys()) if (key.startsWith('["kimi-coding-quota-v1",')) cache.delete(key);
}
enum QuotaReadFreshness {
  Cached,
  Manual,
  AfterLimit,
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

export function resolveProviderAccountUsage(
  providerId: string,
  agent?: AgentKind,
  readers = { providerReader, copilotCredentialReader, keyReader, oauthReader },
): ProviderAccountUsageResolution | null {
  const { providerReader: providerFor, copilotCredentialReader: copilot, keyReader: api, oauthReader: oauth } = readers;
  const provider = providerFor(providerId);
  if (provider && isCopilotUsageProvider(provider, agent)) {
    const runtime = agent ?? PROVIDER_ACCOUNT_USAGE_AGENTS.find(value => isCopilotUsageProvider(provider, value));
    const credential = copilot(provider);
    return runtime && credential
      ? { integrationId: 'copilot-quota-v1', endpoint: provider.auth.oauth ? copilotUsageEndpoint(provider.auth.oauth) : COPILOT_USAGE_ENDPOINT, agent: runtime, ...credential }
      : null;
  }
  if (provider && isVercelGatewayProvider(provider, agent)) {
    for (const runtime of agent ? [agent] : PROVIDER_ACCOUNT_USAGE_AGENTS) {
      if (!isVercelGatewayProvider(provider, runtime)) continue;
      const key = api(providerId, runtime)?.trim();
      if (key) return { integrationId: 'vercel-gateway-credits-v1', endpoint: VERCEL_GATEWAY_CREDITS_ENDPOINT, agent: runtime, key };
    }
    return null;
  }
  if (!provider || (provider.auth.method !== 'apiKey' && !isKimiCodingProvider(provider, agent) && !isCloudosProvider(provider, agent))) return null;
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
      if (integrationId === 'cloudos-quota-v1' && !isCloudosProvider(provider, agent)) continue;
      if (provider.auth.method === 'oauth' && integrationId !== 'cloudos-quota-v1'
          && (integrationId !== 'kimi-coding-quota-v1' || !isKimiCodingProvider(provider, agent))) continue;
      if (integration.matchesPath && !integration.matchesPath(url.pathname)) continue;
      if (
        integration.pathPrefixes
        && !integration.pathPrefixes.some((p) => url.pathname === p || url.pathname.startsWith(p))
      ) {
        continue;
      }
      const key = (provider.auth.method === 'oauth' ? oauth : api)(providerId, agent)?.trim();
      if (!key || (minimaxEndpoint && key.startsWith('sk-api-'))) continue;
      const endpoint = minimaxEndpoint ?? (integration.endpointFor
        ? integration.endpointFor(origin)
        : integration.endpoint!);
      return { integrationId, endpoint, agent, key };
    }
  }
  return null;
}

export function providerAccountUsageSupported(providerId: string): boolean {
  const provider = providerReader(providerId);
  if (isCloudosProvider(provider) || isKimiCodingProvider(provider) || isCopilotUsageProvider(provider) || isVercelGatewayProvider(provider)) return true;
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
    if (view.origins.includes(CLOUDOS_ORIGINS[0])) return false;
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
    if (unit === 3 && !fiveHour) fiveHour = { usedPercent: percent, resetsAt };
    else if (unit === 6 && !weekly) weekly = { usedPercent: percent, resetsAt };
    else if (unit == null) unclassified.push({ reset: resetsAt, percent });
  }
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
      || resolution.integrationId === 'vercel-gateway-credits-v1'
      || resolution.integrationId === 'cloudos-quota-v1'
      || resolution.integrationId === 'stepfun-plan-quota-v1'
      || resolution.integrationId === 'opencode-go-quota-v1'
      || resolution.integrationId === 'command-code-quota-v1'
      || resolution.integrationId === 'mimo-token-plan-quota-v1'
    ) {
      headers.Accept = 'application/json';
    }
    if (resolution.integrationId === 'minimax-plan-quota-v1') headers['Content-Type'] = 'application/json';
    if (resolution.integrationId === 'zhipu-coding-plan-quota-v1') {
      headers['Content-Type'] = 'application/json';
      headers['Accept-Language'] = 'en-US,en';
    }
    const response = await (resolution.outbound ?? fetchImpl)(resolution.endpoint, { headers, signal: controller.signal, redirect: 'error' });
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
    if (resolution.integrationId === 'minimax-plan-quota-v1' && payload && typeof payload === 'object' && 'base_resp' in payload) {
      const envelope = payload.base_resp;
      if (envelope && typeof envelope === 'object' && 'status_code' in envelope
        && (envelope.status_code === 1004 || envelope.status_code === 2049)) {
        throw new AccountUsageRequestError('auth');
      }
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

export async function readProviderAccountUsage(
  request: ProviderAccountUsageRequest,
  reason?: 'after-limit',
  allowLocalOnly = true,
): Promise<ProviderAccountUsageResult> {
  const ownerStamp = ownerStampReader();
  syncCacheOwner(ownerStamp);
  const provider = providerReader(request.providerId);
  if (isQianfanPersonalProvider(provider, request.agent)) {
    return allowLocalOnly && reason !== 'after-limit' ? readQianfanPersonalUsage(request) : { status: 'unsupported' };
  }
  if (isVercelGatewayProvider(provider, request.agent) && (!allowLocalOnly || reason === 'after-limit')) return { status: 'unsupported' };
  const isStepFunPlan = isStepFunPlanProvider(provider, request.agent);
  if (!isStepFunPlan && hasBailianCodingRoute(provider, request.agent)) {
    return allowLocalOnly ? readBailianCodingUsage(request) : { status: 'unsupported' };
  }
  const isMimoTokenPlan = hasMimoTokenPlanRoute(provider, request.agent);
  const cloudos = isCloudosProvider(provider, request.agent);
  if ((cloudos || isStepFunPlan || isMimoTokenPlan || isCopilotUsageProvider(provider, request.agent)) && !allowLocalOnly) return { status: 'unsupported' };
  if (!isStepFunPlan && hasBailianPersonalUsageRoute(provider, request.agent)) {
    return allowLocalOnly ? bailianPersonal.read(request) : { status: 'unsupported' };
  }
  const hasKimiRoute = isKimiCodingProvider(provider, request.agent);
  const providerScope = `${ownerStamp.dataOwnerId}:${ownerStamp.generation}:${request.providerId}`;
  const scope = `${providerScope}:${request.agent ?? ''}`;
  const epoch = kimiMutationEpoch;
  const config = JSON.stringify(provider);
  const ownerCurrent = () => JSON.stringify(ownerStampReader()) === JSON.stringify(ownerStamp)
    && JSON.stringify(providerReader(request.providerId)) === config;
  if ((cloudos || hasKimiRoute) && provider?.auth.method === 'oauth') {
    if (!allowLocalOnly) return { status: 'unsupported' };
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
    return providerAccountUsageSupported(request.providerId)
      ? { status: 'unavailable', error: 'no-credentials' }
      : { status: 'unsupported' };
  }
  const { integrationId, endpoint, key } = resolution;
  if (integrationId === 'minimax-plan-quota-v1' && (!allowLocalOnly || reason === 'after-limit')) return { status: 'unsupported' };
  const kimi = integrationId === 'kimi-coding-quota-v1';
  const afterLimit =
    (integrationId === 'opencode-go-quota-v1' || integrationId === 'zhipu-coding-plan-quota-v1')
    && reason === 'after-limit';
  const shareRead = integrationId !== 'deepseek-balance-v1';
  const credential = `credential:${key}`;
  const credentialId = internUsageIdentity(usageIdentities, credential);
  if (kimi) {
    const identity = internUsageIdentity(usageIdentities, `kimi:${JSON.stringify([config, endpoint, resolution.agent, credentialId])}`);
    if (kimiIdentities.get(scope)?.identity !== identity) kimiIdentities.set(scope, { identity });
  }
  const generation = kimiIdentities.get(scope);
  const current = () => ownerCurrent() && usageIdentities.get(credential) === credentialId
    && (!kimi || kimiIdentities.get(scope) === generation)
    && JSON.stringify(resolveProviderAccountUsage(request.providerId, request.agent)) === JSON.stringify(resolution);

  const accountQuotaKey = shareRead ? JSON.stringify([
    integrationId, ownerStamp.dataOwnerId, ownerStamp.generation, endpoint, credentialId, kimi ? epoch : resolution.generation ?? null,
  ]) : undefined;
  const cacheKey = accountQuotaKey ?? providerUsageCacheKey(request.providerId, resolution, ownerStamp, credentialId);
  const previous = accountQuotaKey ? quotaInFlight.get(accountQuotaKey) : undefined;
  const activityKey = activityScopeKey(ownerStamp, request.providerId);
  const caller = { current, activity: () => providerActivitySeq.get(activityKey) ?? 0 };
  const freshness = afterLimit ? QuotaReadFreshness.AfterLimit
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
      if (previous) await previous.result.catch(() => undefined);
      if (!readCurrent()) return { status: 'unavailable', error: 'updating' };
      return readResolvedAccountUsage(request, resolution, cacheKey, readCurrent, readActivity, afterLimit, shareRead);
    };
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
    ...(result.status === 'ready' ? { agent: resolution.agent,
      ...(accountQuotaKey ? { [PROVIDER_QUOTA_REF]: createHmac('sha256', quotaRefSecret).update(accountQuotaKey).digest('hex') } : {}) }
      : result.status === 'unavailable' ? { usageKind: INTEGRATIONS[integrationId].kind } : {}),
    dashboardUrl: getProviderAccountUsageDashboardUrl(resolution.endpoint),
  };
}

function providerUsageCacheKey(
  providerId: string, resolution: ProviderAccountUsageResolution, owner: ReturnType<OwnerStampReader>, credentialId: string,
): string {
  return JSON.stringify([owner.dataOwnerId, owner.generation, providerId, resolution.integrationId,
    resolution.endpoint, resolution.agent, credentialId]);
}

export function supportsMeteredBalance(providerId: string): boolean {
  return resolveProviderAccountUsage(providerId)?.integrationId === 'deepseek-balance-v1';
}

export function peekMeteredProviderAccountUsage(request: ProviderAccountUsageRequest) {
  const resolution = resolveProviderAccountUsage(request.providerId, request.agent);
  if (resolution?.integrationId !== 'deepseek-balance-v1') return null;
  const credentialId = usageIdentities.get(`credential:${resolution.key}`);
  if (credentialId === undefined) return null;
  const snapshot = cache.get(providerUsageCacheKey(request.providerId, resolution, ownerStampReader(), credentialId))?.snapshot;
  return snapshot?.kind === 'deepseek-balance' ? snapshot : null;
}

export async function readScopedProviderUsage(
  request: ProviderAccountUsageRequest,
  readers: NonNullable<Parameters<typeof resolveProviderAccountUsage>[2]>,
  scope: { current(): void; outbound: typeof fetch; identity: string },
): Promise<ProviderAccountUsageResult> {
  scope.current();
  const resolve = () => resolveProviderAccountUsage(request.providerId, request.agent, readers);
  const resolution = resolve();
  if (!resolution) return { status: 'unsupported' };
  const digest = createHmac('sha256', quotaRefSecret).update(JSON.stringify([scope.identity, resolution])).digest('hex');
  const current = () => {
    try {
      scope.current();
      return JSON.stringify(resolve()) === JSON.stringify(resolution);
    } catch { return false; }
  };
  const result = await readResolvedAccountUsage(request, { ...resolution, outbound: scope.outbound }, digest,
    current, () => 0, false, false);
  scope.current();
  if (!current()) throw new Error('Provider usage changed');
  const dashboardUrl = getProviderAccountUsageDashboardUrl(resolution.endpoint);
  return {
    ...result,
    ...(dashboardUrl ? { dashboardUrl } : {}),
    ...(result.status === 'unavailable' ? { usageKind: INTEGRATIONS[resolution.integrationId].kind } : {}),
  };
}

async function readResolvedAccountUsage(
  request: ProviderAccountUsageRequest,
  resolution: ProviderAccountUsageResolution,
  cacheKey: string,
  current: () => boolean,
  currentActivitySeq: () => number,
  afterLimit: boolean,
  shareRead: boolean,
): Promise<ProviderAccountUsageResult> {
  const now = accountUsageNow();
  let record = cache.get(cacheKey);
  if (!record && !resolution.outbound && canReadPersistedUsageSnapshots()) {
    const expectedKind = INTEGRATIONS[resolution.integrationId].kind;
    const persisted = await readPersistedUsageSnapshot<ProviderAccountUsageSnapshot>(persistedProviderUsageKey(resolution), {
      now: accountUsageNow,
      validate: (value) => (isPersistedProviderUsageSnapshot(value, expectedKind) ? value : null),
    });
    if (!current()) return { status: 'unavailable', error: 'updating' };
    record = cache.get(cacheKey);
    if (!record && persisted) {
      const hydrated: CacheRecord = {
        snapshot: persisted.data,
        fetchedAt: persisted.savedAt,
        resetsAtMs: extractSnapshotResetTimes(persisted.data, now),
        refreshedActivitySeq: shareRead ? activitySequence : currentActivitySeq(),
        lastAttemptAt: persisted.savedAt,
        retryAt: 0,
      };
      setCacheRecord(cacheKey, hydrated);
      record = hydrated;
    }
  }
  const structuredQuota = resolution.integrationId === 'cloudos-quota-v1'
    || resolution.integrationId === 'kimi-coding-quota-v1'
    || resolution.integrationId === 'opencode-go-quota-v1'
    || resolution.integrationId === 'command-code-quota-v1'
    || resolution.integrationId === 'stepfun-plan-quota-v1'
    || resolution.integrationId === 'mimo-token-plan-quota-v1'
    || resolution.integrationId === 'minimax-plan-quota-v1'
    || resolution.integrationId === 'copilot-quota-v1'
    || resolution.integrationId === 'vercel-gateway-credits-v1';
  const zhipu = resolution.integrationId === 'zhipu-coding-plan-quota-v1';
  const deepSeek = resolution.integrationId === 'deepseek-balance-v1';
  const balance = deepSeek || resolution.integrationId === 'vercel-gateway-credits-v1';
  if (record?.lastError && (!afterLimit || record.checkedAfterLimit === true) && !(resolution.integrationId === 'copilot-quota-v1' && record.retryAt > now) && (structuredQuota || ((zhipu || deepSeek) && record.retryAt <= now))
    && now - record.lastAttemptAt < MIN_MANUAL_REFRESH_INTERVAL_MS) {
    return record.snapshot ? { status: 'ready', snapshot: record.snapshot, stale: true, error: record.lastError, agent: resolution.agent } : { status: 'unavailable', error: record.lastError };
  }
  const refresh = request.forceRefresh === true || afterLimit;
  const refreshBlocked =
    refresh
    && record !== undefined
    && (!afterLimit || record.checkedAfterLimit === true)
    && now - record.lastAttemptAt < MIN_MANUAL_REFRESH_INTERVAL_MS;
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
  const activitySeqBefore = shareRead ? activitySequence : currentActivitySeq();
  if (refreshBlocked && record?.snapshot && isCacheRecordFresh(record, now, currentActivitySeq())) {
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
  const deepSeekOrder = deepSeek ? ++deepSeekReadOrder : undefined;
  try {
    const snapshot =
      resolution.integrationId === 'copilot-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseCopilotUsage)
        : resolution.integrationId === 'vercel-gateway-credits-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseVercelGatewayCredits)
        : resolution.integrationId === 'kimi-coding-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseKimiCodingUsage)
        : resolution.integrationId === 'opencode-go-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseOpenCodeGoUsage)
        : resolution.integrationId === 'cloudos-quota-v1'
        ? await fetchAccountJson(resolution, `Bearer ${resolution.key}`, parseCloudosUsage)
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
    if (deepSeekOrder !== undefined) {
      const latest = cache.get(cacheKey);
      if (latest?.deepSeekOrder !== undefined && latest.deepSeekOrder > deepSeekOrder) {
        return readConcurrentCacheOutcome(latest, fetchedAt, currentActivitySeq(), resolution.agent, 'unknown');
      }
    }
    const resetTimes = extractSnapshotResetTimes(snapshot, fetchedAt);
    setCacheRecord(cacheKey, {
      snapshot,
      checkedAfterLimit: afterLimit,
      ...(deepSeekOrder !== undefined ? { deepSeekOrder } : {}),
      fetchedAt,
      resetsAtMs: resetTimes,
      refreshedActivitySeq: activitySeqBefore,
      lastAttemptAt: fetchedAt,
      retryAt: 0,
    });
    if (!resolution.outbound) void writePersistedUsageSnapshot(persistedProviderUsageKey(resolution), snapshot, { isCurrent: current, now: accountUsageNow });
    return { status: 'ready', snapshot, stale: false, agent: resolution.agent };
  } catch (err) {
    if (!current()) return { status: 'unavailable', error: 'updating' };
    const code = err instanceof AccountUsageRequestError ? err.code : 'unknown';
    let latest = cache.get(cacheKey);
    const newestDeepSeekOutcome = deepSeekOrder !== undefined && (latest?.deepSeekOrder ?? 0) <= deepSeekOrder;
    if ((structuredQuota || newestDeepSeekOutcome) && code === 'auth') {
      setCacheRecord(cacheKey, {
        checkedAfterLimit: afterLimit,
        fetchedAt: 0,
        resetsAtMs: [],
        refreshedActivitySeq: 0,
        lastAttemptAt: newestDeepSeekOutcome ? Math.max(now, latest?.lastAttemptAt ?? 0) : now,
        lastError: code,
        retryAt: newestDeepSeekOutcome ? latest?.retryAt ?? 0 : 0,
        ...(newestDeepSeekOutcome ? { deepSeekOrder } : {}),
      });
      if (!resolution.outbound) void writePersistedUsageSnapshot(persistedProviderUsageKey(resolution), null, { isCurrent: current, now: accountUsageNow });
      return { status: 'unavailable', error: code };
    }
    log.warn(
      'provider account usage fetch failed',
      { providerId: request.providerId, integrationId: resolution.integrationId, code },
    );
    const retryAt = Math.max(
      latest?.retryAt ?? 0,
      err instanceof AccountUsageRequestError ? err.retryAt ?? 0 : 0,
    );
    if (latest && latest !== record) {
      if (retryAt > latest.retryAt) {
        latest = { ...latest, retryAt };
        setCacheRecord(cacheKey, latest);
      }
      return readConcurrentCacheOutcome(latest, accountUsageNow(), currentActivitySeq(), resolution.agent, code);
    }
    setCacheRecord(cacheKey, {
      snapshot: record?.snapshot,
      checkedAfterLimit: afterLimit,
      ...(record?.deepSeekOrder !== undefined ? { deepSeekOrder: record.deepSeekOrder } : {}),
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
      && !(balance && record?.snapshot)
    ) {
      return { status: 'unavailable', error: 'throttled', retryAt: err.retryAt };
    }
    const fallback = record?.snapshot;
    if (fallback) {
      return {
        status: 'ready', snapshot: fallback, stale: true, error: code,
        ...(balance && retryAt > now ? { retryAt } : {}),
        agent: resolution.agent,
      };
    }
    return { status: 'unavailable', error: code, ...(resolution.integrationId === 'copilot-quota-v1' && retryAt > now ? { retryAt } : {}) };
  }
}

export function resetProviderAccountUsageForTest(): void {
  cache.clear();
  cacheOwnerStampKey = '';
  usageIdentities.clear();
  codingBindingIdentities.clear();
  providerActivitySeq.clear();
  activitySequence = 0;
  deepSeekReadOrder = 0;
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

export async function readKimiCodingAccountUsage(request: ProviderAccountUsageRequest): Promise<ProviderAccountUsageResult> {
  const provider = providerReader(request.providerId);
  const agents = request.agent ? [request.agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  const agent = agents.find(candidate => isKimiCodingProvider(provider, candidate));
  if (!agent) return { status: 'unsupported' };
  return readProviderAccountUsage({ ...request, agent });
}

export async function readOpenCodeGoAccountUsage(
  request: ProviderAccountUsageRequest,
  reason?: 'after-limit',
): Promise<ProviderAccountUsageResult> {
  const provider = providerReader(request.providerId);
  const agents = request.agent ? [request.agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  const agent = agents.find(candidate => isOpenCodeGoProvider(provider, candidate));
  if (!agent) return { status: 'unsupported' };
  return readProviderAccountUsage({ ...request, agent }, reason);
}

export async function readZhipuCodingPlanAccountUsage(
  request: ProviderAccountUsageRequest,
  reason?: 'after-limit',
): Promise<ProviderAccountUsageResult> {
  const provider = providerReader(request.providerId);
  if (provider?.auth.method !== 'apiKey') return { status: 'unsupported' };
  const agents = request.agent ? [request.agent] : PROVIDER_ACCOUNT_USAGE_AGENTS;
  let matchingRoute = false;
  for (const agent of agents) {
    if (!isZhipuCodingPlanRoute(provider.routing[agent])) continue;
    matchingRoute = true;
    if (resolveProviderAccountUsage(request.providerId, agent)?.integrationId === 'zhipu-coding-plan-quota-v1') {
      return readProviderAccountUsage({ ...request, agent }, reason);
    }
  }
  return matchingRoute ? { status: 'unavailable', error: 'no-credentials' } : { status: 'unsupported' };
}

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
