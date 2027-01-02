import type {
  CodexResetAutoUseSettings,
  CodexResetAutoUseState,
  MobileCodexRateLimitAccount,
  MobileCodexRateLimitResetCredit,
  MobileCodexRateLimitResetOffer,
  MobileCodexRateLimitResetResult,
  MobileCodexRateLimitSnapshot,
  MobileCodexRateLimitWindow,
  MobileCodexRateLimitsResult,
} from '@cindy/maker-shared/device-link-contract';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import type {
  ClaudeExtraUsageSnapshot,
  ClaudeScopedUsageWindow,
  ClaudeSubscriptionUsageSnapshot,
  ClaudeUsageWindow,
  XaiProductUsage,
  XaiSubscriptionUsageSnapshot,
} from '@cindy/maker-shared/subscription-usage';
import type { ClaudeQuotaClear } from '../../../desktop/src/shared/claudeQuotaState.js';
import type { RegionalMoney } from '../../../desktop/src/shared/regionalMoney.js';
import type { ClaudeAccountUsageSnapshot } from '../../../desktop/src/main/usage/organizationAccountUsageCore.js';
import type { UsageDeviceSummary } from '../../../desktop/src/main/usage/peerUsageSync.js';
import type {
  UsageDeviceRowsResponse,
  UsageTaskDelta,
} from '../../../desktop/src/main/usage/usageDeviceRows.js';
import type {
  UsageHistoryDay,
  UsageHistoryModel,
  UsageHistoryModelDay,
  UsageHistoryPayload,
  UsageHistoryTask,
  UsageHistoryTaskDay,
} from '../../../desktop/src/main/usage/usageHistoryCore.js';
import type {
  AgentTodayUsage,
  CreditsSnapshot,
  RateLimitSnapshot,
  RateLimitWindow,
} from '../../../desktop/src/main/usageBroadcasterCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostUsageService } from '../agent/usage-service.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerUsageDeps {
  assertWritable(): void;
  getUsageService(): HostUsageService | null;
}

const REGIONAL_MONEY_FIELDS = {
  amount: 'required',
  currency: 'required',
  approximate: 'required',
  kind: 'required',
  estimateReasons: 'optional',
} as const satisfies ResultFields<RegionalMoney>;

const RATE_LIMIT_WINDOW_FIELDS = {
  usedPercent: 'required',
  windowMinutes: 'optional',
  resetsAt: 'optional',
} as const satisfies ResultFields<RateLimitWindow>;

const MOBILE_RATE_LIMIT_WINDOW_FIELDS = {
  usedPercent: 'required',
  windowMinutes: 'optional',
  resetsAt: 'optional',
} as const satisfies ResultFields<MobileCodexRateLimitWindow>;

const CREDITS_SNAPSHOT_FIELDS = {
  hasCredits: 'required',
  unlimited: 'required',
  balance: 'optional',
} as const satisfies ResultFields<CreditsSnapshot>;

const CODEX_ACCOUNT_SNAPSHOT_FIELDS = {
  providerId: 'optional',
  limitId: 'optional',
  limitName: 'optional',
  primary: 'optional',
  secondary: 'optional',
  credits: 'optional',
  planType: 'optional',
  rateLimitReachedType: 'optional',
  source: 'optional',
  updatedAt: 'optional',
  accountId: 'optional',
} as const satisfies ResultFields<RateLimitSnapshot & { providerId?: string }>;

const CLAUDE_ACCOUNT_USAGE_FIELDS = {
  spend: 'required',
  maxBudget: 'required',
  currency: 'required',
  budgetResetAt: 'optional',
  todaySpend: 'required',
  dailyLimitEnabled: 'optional',
  fetchedAt: 'required',
} as const satisfies ResultFields<ClaudeAccountUsageSnapshot>;

const CLAUDE_QUOTA_CLEAR_FIELDS = {
  quotaState: 'required',
} as const satisfies ResultFields<ClaudeQuotaClear>;

type HostClaudeUsageWindow = Omit<ClaudeUsageWindow, 'updatedAt'>;
type HostClaudeScopedUsageWindow = Omit<ClaudeScopedUsageWindow, 'updatedAt'>;
type HostClaudeSubscriptionUsageSnapshot = Omit<
  ClaudeSubscriptionUsageSnapshot,
  'fiveHour' | 'sevenDay' | 'scoped'
> & {
  fiveHour?: HostClaudeUsageWindow | null;
  sevenDay?: HostClaudeUsageWindow | null;
  scoped?: HostClaudeScopedUsageWindow[];
};

const CLAUDE_USAGE_WINDOW_FIELDS = {
  utilization: 'required',
  utilizationSource: 'optional',
  resetsAt: 'optional',
  severity: 'optional',
} as const satisfies ResultFields<HostClaudeUsageWindow>;

const CLAUDE_SCOPED_USAGE_WINDOW_FIELDS = {
  utilization: 'required',
  utilizationSource: 'optional',
  resetsAt: 'optional',
  severity: 'optional',
  modelDisplayName: 'required',
  modelId: 'optional',
} as const satisfies ResultFields<HostClaudeScopedUsageWindow>;

const CLAUDE_EXTRA_USAGE_FIELDS = {
  isEnabled: 'required',
  utilization: 'optional',
  usedCredits: 'optional',
  monthlyLimit: 'optional',
} as const satisfies ResultFields<ClaudeExtraUsageSnapshot>;

const CLAUDE_SUBSCRIPTION_FIELDS = {
  fiveHour: 'optional',
  sevenDay: 'optional',
  scoped: 'optional',
  subscriptionType: 'optional',
  planTier: 'optional',
  planDisplayName: 'optional',
  rateLimitStatus: 'optional',
  representativeClaim: 'optional',
  usingOverage: 'optional',
  extraUsage: 'optional',
  source: 'optional',
  updatedAt: 'optional',
  accountFingerprint: 'optional',
} as const satisfies ResultFields<HostClaudeSubscriptionUsageSnapshot>;

const XAI_PRODUCT_USAGE_FIELDS = {
  product: 'required',
  usagePercent: 'required',
} as const satisfies ResultFields<XaiProductUsage>;

const XAI_SUBSCRIPTION_FIELDS = {
  planLabel: 'optional',
  creditUsagePercent: 'optional',
  resetsAt: 'optional',
  productUsage: 'optional',
  prepaidBalance: 'optional',
  source: 'optional',
  updatedAt: 'optional',
  accountFingerprint: 'optional',
} as const satisfies ResultFields<XaiSubscriptionUsageSnapshot>;

const MOBILE_CODEX_SNAPSHOT_FIELDS = {
  limitId: 'optional',
  limitName: 'optional',
  primary: 'optional',
  secondary: 'optional',
  planType: 'optional',
  rateLimitReachedType: 'optional',
} as const satisfies ResultFields<MobileCodexRateLimitSnapshot>;

const MOBILE_CODEX_ACCOUNT_FIELDS = {
  email: 'required',
  accountId: 'required',
  planType: 'required',
} as const satisfies ResultFields<MobileCodexRateLimitAccount>;

const MOBILE_CODEX_RESET_OFFER_FIELDS = {
  retryOnly: 'optional',
  idempotencyKey: 'required',
  expiresAt: 'required',
  validUntil: 'required',
} as const satisfies ResultFields<MobileCodexRateLimitResetOffer>;

const MOBILE_CODEX_RESET_CREDIT_FIELDS = {
  resetOffer: 'optional',
  status: 'required',
  resetType: 'required',
  grantedAt: 'required',
  expiresAt: 'required',
  title: 'required',
  description: 'required',
} as const satisfies ResultFields<MobileCodexRateLimitResetCredit>;

const MOBILE_CODEX_RESET_CREDITS_CONTAINER_FIELDS = {
  availableCount: 'required',
  credits: 'required',
} as const satisfies ResultFields<NonNullable<MobileCodexRateLimitsResult['rateLimitResetCredits']>>;

const CODEX_RESET_AUTO_USE_SETTINGS_FIELDS = {
  enabled: 'required',
  lowQuota: 'required',
  minimumDays: 'required',
  expiring: 'required',
  expiryMinutes: 'required',
} as const satisfies ResultFields<CodexResetAutoUseSettings>;

const CODEX_RESET_AUTO_USE_STATE_FIELDS = {
  accountKey: 'required',
  settings: 'required',
  customized: 'required',
  lastUsedAt: 'required',
} as const satisfies ResultFields<CodexResetAutoUseState>;

const MOBILE_CODEX_RATE_LIMITS_FIELDS = {
  autoUse: 'optional',
  providerId: 'optional',
  account: 'required',
  rateLimits: 'required',
  rateLimitsByLimitId: 'required',
  rateLimitResetCredits: 'required',
  resetOffer: 'required',
} as const satisfies ResultFields<MobileCodexRateLimitsResult>;

const MOBILE_CODEX_RATE_LIMIT_RESET_FIELDS = {
  providerId: 'optional',
  outcome: 'required',
  rateLimits: 'required',
} as const satisfies ResultFields<MobileCodexRateLimitResetResult>;

function codexRateLimitsObjectTables(prefix: string) {
  return {
    [prefix]: MOBILE_CODEX_RATE_LIMITS_FIELDS,
    [`${prefix}.autoUse`]: CODEX_RESET_AUTO_USE_STATE_FIELDS,
    [`${prefix}.autoUse.settings`]: CODEX_RESET_AUTO_USE_SETTINGS_FIELDS,
    [`${prefix}.account`]: MOBILE_CODEX_ACCOUNT_FIELDS,
    [`${prefix}.rateLimits`]: MOBILE_CODEX_SNAPSHOT_FIELDS,
    [`${prefix}.rateLimits.primary`]: MOBILE_RATE_LIMIT_WINDOW_FIELDS,
    [`${prefix}.rateLimits.secondary`]: MOBILE_RATE_LIMIT_WINDOW_FIELDS,
    [`${prefix}.rateLimitsByLimitId[*]`]: MOBILE_CODEX_SNAPSHOT_FIELDS,
    [`${prefix}.rateLimitsByLimitId[*].primary`]: MOBILE_RATE_LIMIT_WINDOW_FIELDS,
    [`${prefix}.rateLimitsByLimitId[*].secondary`]: MOBILE_RATE_LIMIT_WINDOW_FIELDS,
    [`${prefix}.rateLimitResetCredits`]: MOBILE_CODEX_RESET_CREDITS_CONTAINER_FIELDS,
    [`${prefix}.rateLimitResetCredits.credits[]`]: MOBILE_CODEX_RESET_CREDIT_FIELDS,
    [`${prefix}.rateLimitResetCredits.credits[].resetOffer`]: MOBILE_CODEX_RESET_OFFER_FIELDS,
    [`${prefix}.resetOffer`]: MOBILE_CODEX_RESET_OFFER_FIELDS,
  };
}

type DeviceRowsPayloadVariant = Extract<UsageDeviceRowsResponse, { rowsGz: string }>;
type DeviceRowsOversizeVariant = Extract<UsageDeviceRowsResponse, { oversize: true }>;

const DEVICE_ROWS_PAYLOAD_FIELDS = {
  format: 'required',
  todayKey: 'required',
  sinceDay: 'required',
  rowsGz: 'required',
  tasksToken: 'optional',
  tasksDelta: 'optional',
} as const satisfies ResultFields<DeviceRowsPayloadVariant>;

const DEVICE_ROWS_TASK_DELTA_FIELDS = {
  removedTaskIds: 'required',
} as const satisfies ResultFields<UsageTaskDelta>;

const DEVICE_ROWS_OVERSIZE_FIELDS = {
  format: 'required',
  oversize: 'required',
} as const satisfies ResultFields<DeviceRowsOversizeVariant>;

const USAGE_HISTORY_DAY_FIELDS = {
  day: 'required',
  money: 'required',
  tokens: 'required',
} as const satisfies ResultFields<UsageHistoryDay>;

const USAGE_HISTORY_MODEL_FIELDS = {
  providerId: 'optional',
  engineName: 'optional',
  modelLabel: 'optional',
  acpMissingPrice: 'optional',
  cacheUsageUnavailable: 'optional',
  cacheRateBasis: 'optional',
  agentKind: 'required',
  model: 'required',
  money: 'required',
  estimatedMoney: 'required',
  inputTokens: 'required',
  outputTokens: 'required',
  cacheReadTokens: 'required',
  cacheCreateTokens: 'required',
} as const satisfies ResultFields<UsageHistoryModel>;

const USAGE_HISTORY_MODEL_DAY_FIELDS = {
  providerId: 'optional',
  engineName: 'optional',
  modelLabel: 'optional',
  acpHasEstimate: 'optional',
  acpMissingPrice: 'optional',
  cacheUsageUnavailable: 'optional',
  cacheRateBasis: 'optional',
  requestCount: 'optional',
  source: 'optional',
  day: 'required',
  agentKind: 'required',
  model: 'required',
  money: 'required',
  apiMoney: 'required',
  subscriptionEstimateMoney: 'required',
  tokens: 'required',
  inputTokens: 'required',
  outputTokens: 'required',
  cacheReadTokens: 'required',
  cacheCreateTokens: 'required',
} as const satisfies ResultFields<UsageHistoryModelDay>;

const CACHE_RATE_BASIS_FIELDS = {
  read: 'required',
  prompt: 'required',
} as const satisfies ResultFields<NonNullable<UsageHistoryModel['cacheRateBasis']>>;

const USAGE_DEVICE_SUMMARY_FIELDS = {
  deviceId: 'required',
  name: 'required',
  platform: 'required',
  isSelf: 'required',
  syncedAt: 'required',
  status: 'required',
} as const satisfies ResultFields<UsageDeviceSummary>;

const USAGE_HISTORY_TASK_DAY_FIELDS = {
  auxiliaryTokens: 'optional',
  day: 'required',
  taskKey: 'required',
  tokens: 'required',
} as const satisfies ResultFields<UsageHistoryTaskDay>;

const USAGE_HISTORY_TASK_FIELDS = {
  modelLabel: 'optional',
  taskKey: 'required',
  deviceId: 'required',
  sessionId: 'required',
  title: 'required',
  model: 'required',
  providerId: 'required',
  source: 'optional',
  contextTokens: 'required',
  contextWindow: 'required',
  lastActiveAt: 'required',
} as const satisfies ResultFields<UsageHistoryTask>;

const USAGE_HISTORY_STREAK_FIELDS = {
  current: 'required',
  longest: 'required',
} as const satisfies ResultFields<UsageHistoryPayload['streak']>;

const USAGE_HISTORY_TOTALS_FIELDS = {
  today: 'required',
  last30Days: 'required',
  last30DaysWithEstimatedValue: 'required',
  last30DaysEstimatedValue: 'required',
  todayTokens: 'required',
  last30DaysTokens: 'required',
} as const satisfies ResultFields<UsageHistoryPayload['totals']>;

const USAGE_HISTORY_ANOMALY_FIELDS = {
  isAnomalous: 'required',
  trailing7DayAvg: 'required',
} as const satisfies ResultFields<UsageHistoryPayload['anomaly']>;

const USAGE_PROVIDER_COUNT_FIELDS = {
  count: 'required',
  partial: 'required',
} as const satisfies ResultFields<NonNullable<UsageHistoryPayload['providersByYear']>[string]>;

const USAGE_HISTORY_PAYLOAD_FIELDS = {
  currencies: 'optional',
  generatedAt: 'required',
  todayKey: 'required',
  stale: 'optional',
  estimatesPending: 'required',
  days: 'required',
  modelDaily: 'required',
  models: 'required',
  streak: 'required',
  totals: 'required',
  anomaly: 'required',
  devices: 'optional',
  activeComputersByYear: 'optional',
  providersByYear: 'optional',
  devicesSyncing: 'optional',
  peerVersion: 'optional',
  taskDaily: 'optional',
  tasks: 'optional',
} as const satisfies ResultFields<UsageHistoryPayload>;

type HostSubscriptionCapacityEstimate = Omit<SubscriptionCapacityEstimate, 'fullWeightedTokens' | 'remainingWeightedTokens'>;

const SUBSCRIPTION_CAPACITY_FIELDS = {
  poolKey: 'required',
  poolLabel: 'optional',
  windowMinutes: 'required',
  status: 'required',
  fullUsd: 'required',
  fullTokens: 'required',
  remainingUsd: 'required',
  remainingTokens: 'required',
  remainingPercent: 'required',
  currentWindowUsd: 'required',
  currentWindowTokens: 'required',
  cacheReadRatio: 'required',
  sampleCount: 'required',
  observedDeltaPercent: 'required',
  requiredDeltaPercent: 'required',
  updatedAtMs: 'required',
} as const satisfies ResultFields<HostSubscriptionCapacityEstimate>;

const AGENT_TODAY_USAGE_FIELDS = {
  day: 'required',
  money: 'optional',
  costUsd: 'optional',
  totalTokens: 'optional',
  promptTokens: 'optional',
  completionTokens: 'optional',
  reasoningTokens: 'optional',
  cachedTokens: 'optional',
  cacheCreationTokens: 'optional',
} as const satisfies ResultFields<AgentTodayUsage>;

function withoutUsageCacheFields<T extends { cacheUsageUnavailable?: unknown; cacheRateBasis?: unknown }>(
  { cacheUsageUnavailable: _cacheUsageUnavailable, cacheRateBasis: _cacheRateBasis, ...legacy }: T,
) {
  return legacy;
}

const usageHistoryFields = {
  result: USAGE_HISTORY_PAYLOAD_FIELDS,
  'result.days[]': USAGE_HISTORY_DAY_FIELDS,
  'result.days[].money': REGIONAL_MONEY_FIELDS,
  'result.modelDaily[]': USAGE_HISTORY_MODEL_DAY_FIELDS,
  'result.modelDaily[].money': REGIONAL_MONEY_FIELDS,
  'result.modelDaily[].apiMoney': REGIONAL_MONEY_FIELDS,
  'result.modelDaily[].subscriptionEstimateMoney': REGIONAL_MONEY_FIELDS,
  'result.models[]': USAGE_HISTORY_MODEL_FIELDS,
  'result.models[].money': REGIONAL_MONEY_FIELDS,
  'result.models[].estimatedMoney': REGIONAL_MONEY_FIELDS,
  'result.streak': USAGE_HISTORY_STREAK_FIELDS,
  'result.totals': USAGE_HISTORY_TOTALS_FIELDS,
  'result.totals.today': REGIONAL_MONEY_FIELDS,
  'result.totals.last30Days': REGIONAL_MONEY_FIELDS,
  'result.totals.last30DaysWithEstimatedValue': REGIONAL_MONEY_FIELDS,
  'result.totals.last30DaysEstimatedValue': REGIONAL_MONEY_FIELDS,
  'result.anomaly': USAGE_HISTORY_ANOMALY_FIELDS,
  'result.anomaly.trailing7DayAvg': REGIONAL_MONEY_FIELDS,
  'result.devices[]': USAGE_DEVICE_SUMMARY_FIELDS,
  'result.providersByYear[*]': USAGE_PROVIDER_COUNT_FIELDS,
  'result.taskDaily[]': USAGE_HISTORY_TASK_DAY_FIELDS,
  'result.tasks[]': USAGE_HISTORY_TASK_FIELDS,
} as const;

export const MAKER_USAGE_RESULT_FIELDS: HostIpcResultFields = {
  'maker:usage:account': {
    'result|0': CODEX_ACCOUNT_SNAPSHOT_FIELDS,
    'result|0.primary': RATE_LIMIT_WINDOW_FIELDS,
    'result|0.secondary': RATE_LIMIT_WINDOW_FIELDS,
    'result|0.credits': CREDITS_SNAPSHOT_FIELDS,
    'result|1': CLAUDE_ACCOUNT_USAGE_FIELDS,
    'result|2': CLAUDE_QUOTA_CLEAR_FIELDS,
  },
  'maker:usage:claude-subscription': {
    result: CLAUDE_SUBSCRIPTION_FIELDS,
    'result.fiveHour': CLAUDE_USAGE_WINDOW_FIELDS,
    'result.sevenDay': CLAUDE_USAGE_WINDOW_FIELDS,
    'result.scoped[]': CLAUDE_SCOPED_USAGE_WINDOW_FIELDS,
    'result.extraUsage': CLAUDE_EXTRA_USAGE_FIELDS,
  },
  'maker:usage:codex-rate-limit-reset': {
    result: MOBILE_CODEX_RATE_LIMIT_RESET_FIELDS,
    ...codexRateLimitsObjectTables('result.rateLimits'),
  },
  'maker:usage:codex-rate-limits': codexRateLimitsObjectTables('result'),
  'maker:usage:codex-reset-auto-use': codexRateLimitsObjectTables('result'),
  'maker:usage:device-rows': {
    'result|0': DEVICE_ROWS_PAYLOAD_FIELDS,
    'result|0.tasksDelta': DEVICE_ROWS_TASK_DELTA_FIELDS,
    'result|1': DEVICE_ROWS_OVERSIZE_FIELDS,
  },
  'maker:usage:history': {
    ...usageHistoryFields,
    'result.modelDaily[]': withoutUsageCacheFields(USAGE_HISTORY_MODEL_DAY_FIELDS),
    'result.models[]': withoutUsageCacheFields(USAGE_HISTORY_MODEL_FIELDS),
  },
  'maker:usage:history:v2': {
    ...usageHistoryFields,
    'result.modelDaily[].cacheRateBasis': CACHE_RATE_BASIS_FIELDS,
    'result.models[].cacheRateBasis': CACHE_RATE_BASIS_FIELDS,
  },
  'maker:usage:subscription-capacity': {
    'result[]': SUBSCRIPTION_CAPACITY_FIELDS,
  },
  'maker:usage:today': {
    result: AGENT_TODAY_USAGE_FIELDS,
    'result.money': REGIONAL_MONEY_FIELDS,
  },
  'maker:usage:xai-subscription': {
    result: XAI_SUBSCRIPTION_FIELDS,
    'result.productUsage[]': XAI_PRODUCT_USAGE_FIELDS,
  },
};

function requireUsageService(deps: MakerUsageDeps): HostUsageService {
  const service = deps.getUsageService();
  if (!service) throwIpcError('PRECONDITION_FAILED', 'Host usage service is not ready');
  return service;
}

function stripClaudeWindowUpdatedAt<T extends ClaudeUsageWindow>(
  window: T | null | undefined,
): Omit<T, 'updatedAt'> | null | undefined {
  if (!window || !('updatedAt' in window)) return window;
  const { updatedAt: _updatedAt, ...rest } = window;
  return rest;
}

function toHostClaudeSubscriptionSnapshot(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
): HostClaudeSubscriptionUsageSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    ...(snapshot.fiveHour !== undefined ? { fiveHour: stripClaudeWindowUpdatedAt(snapshot.fiveHour) } : {}),
    ...(snapshot.sevenDay !== undefined ? { sevenDay: stripClaudeWindowUpdatedAt(snapshot.sevenDay) } : {}),
    ...(snapshot.scoped !== undefined ? { scoped: snapshot.scoped.map(window => stripClaudeWindowUpdatedAt(window)!) } : {}),
  };
}

export function makerUsageIpcBindings(deps: MakerUsageDeps): Record<string, HostIpcBinding> {
  return {
    'maker:usage:account': async ([agentKind, providerId]) =>
      requireUsageService(deps).readAccount(agentKind, providerId),
    'maker:usage:claude-subscription': async ([providerId]) =>
      toHostClaudeSubscriptionSnapshot(await requireUsageService(deps).readClaudeSubscription(providerId)),
    'maker:usage:codex-rate-limit-reset': async ([idempotencyKey, providerId]) => {
      deps.assertWritable();
      return requireUsageService(deps).consumeCodexRateLimitReset(idempotencyKey, providerId, () => {
        deps.assertWritable();
      });
    },
    'maker:usage:codex-rate-limits': async ([providerId]) =>
      requireUsageService(deps).readCodexRateLimits(providerId),
    'maker:usage:codex-reset-auto-use': async ([patch, accountKey, providerId]) => {
      deps.assertWritable();
      return requireUsageService(deps).setCodexResetAutoUse(patch, accountKey, providerId);
    },
    'maker:usage:device-rows': async ([request]) =>
      requireUsageService(deps).readDeviceRows(request),
    'maker:usage:history': async ([opts]) => {
      const history = await requireUsageService(deps).readUsageHistory(opts);
      return {
        ...history,
        modelDaily: history.modelDaily.map(row => withoutUsageCacheFields(row)),
        models: history.models.map(row => withoutUsageCacheFields(row)),
      };
    },
    'maker:usage:history:v2': async ([opts]) =>
      requireUsageService(deps).readUsageHistory(opts),
    'maker:usage:subscription-capacity': ([query]) =>
      requireUsageService(deps).readSubscriptionCapacity(query).map(
        ({ fullWeightedTokens: _fullWeightedTokens, remainingWeightedTokens: _remainingWeightedTokens, ...estimate }): HostSubscriptionCapacityEstimate => estimate,
      ),
    'maker:usage:today': async ([agentKind]) =>
      requireUsageService(deps).readToday(agentKind),
    'maker:usage:xai-subscription': async ([providerId]) =>
      requireUsageService(deps).readXaiSubscription(providerId),
  };
}
