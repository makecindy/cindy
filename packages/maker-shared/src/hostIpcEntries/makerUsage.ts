import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const AGENT_KIND: HostIpcSchema = { type: 'string', enum: ['claude-code', 'codex', 'pi'] };
const MONEY_CURRENCY: HostIpcSchema = { type: 'string', enum: ['USD', 'CNY'] };
const MONEY_KIND: HostIpcSchema = { type: 'string', enum: ['actual-cost', 'value-estimate'] };
const MONEY_ESTIMATE_REASON: HostIpcSchema = {
  type: 'string',
  enum: ['fixed-fx', 'legacy-usd', 'subscription-value', 'reference-price', 'inferred-currency'],
};

const REGIONAL_MONEY: HostIpcSchema = {
  type: 'object',
  properties: {
    amount: { type: 'number' },
    currency: MONEY_CURRENCY,
    approximate: { type: 'boolean' },
    kind: MONEY_KIND,
    estimateReasons: { type: 'array', items: MONEY_ESTIMATE_REASON, optional: true },
  },
};

const REGIONAL_MONEY_OPTIONAL: HostIpcSchema = { ...REGIONAL_MONEY, optional: true };
const REGIONAL_MONEY_NULLABLE: HostIpcSchema = { ...REGIONAL_MONEY, nullable: true };

const RATE_LIMIT_WINDOW: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    usedPercent: { type: 'number' },
    windowMinutes: { type: 'number', optional: true, nullable: true },
    resetsAt: { type: 'number', optional: true, nullable: true },
  },
};

const CREDITS_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    hasCredits: { type: 'boolean' },
    unlimited: { type: 'boolean' },
    balance: { type: 'string', optional: true, nullable: true },
  },
};

const CODEX_ACCOUNT_RATE_LIMIT_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: { type: 'string', optional: true },
    limitId: { type: 'string', optional: true, nullable: true },
    limitName: { type: 'string', optional: true, nullable: true },
    primary: RATE_LIMIT_WINDOW,
    secondary: RATE_LIMIT_WINDOW,
    credits: CREDITS_SNAPSHOT,
    planType: { type: 'string', optional: true, nullable: true },
    rateLimitReachedType: { type: 'string', optional: true, nullable: true },
    source: { type: 'string', optional: true, nullable: true },
    updatedAt: { type: 'number', optional: true, nullable: true },
    accountId: { type: 'string', optional: true, nullable: true },
  },
};

const CLAUDE_ACCOUNT_USAGE_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  properties: {
    spend: { type: 'number' },
    maxBudget: { type: 'number' },
    currency: MONEY_CURRENCY,
    budgetResetAt: { type: 'string', optional: true, nullable: true },
    todaySpend: { type: 'number', nullable: true },
    dailyLimitEnabled: { type: 'boolean', optional: true },
    fetchedAt: { type: 'number' },
  },
};

const CLAUDE_QUOTA_CLEAR: HostIpcSchema = {
  type: 'object',
  properties: {
    quotaState: { type: 'string', enum: ['unlimited', 'invalidated'] },
  },
};

const CLAUDE_USAGE_WINDOW: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    utilization: { type: 'number' },
    utilizationSource: { type: 'string', enum: ['oauth-endpoint', 'unified-headers'], optional: true },
    resetsAt: { type: 'number', optional: true, nullable: true },
    severity: { type: 'string', optional: true, nullable: true },
  },
};

const CLAUDE_SCOPED_USAGE_WINDOW: HostIpcSchema = {
  type: 'object',
  properties: {
    utilization: { type: 'number' },
    utilizationSource: { type: 'string', enum: ['oauth-endpoint', 'unified-headers'], optional: true },
    resetsAt: { type: 'number', optional: true, nullable: true },
    severity: { type: 'string', optional: true, nullable: true },
    modelDisplayName: { type: 'string' },
    modelId: { type: 'string', optional: true, nullable: true },
  },
};

const CLAUDE_EXTRA_USAGE_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    isEnabled: { type: 'boolean' },
    utilization: { type: 'number', optional: true, nullable: true },
    usedCredits: { type: 'number', optional: true, nullable: true },
    monthlyLimit: { type: 'number', optional: true, nullable: true },
  },
};

const CLAUDE_SUBSCRIPTION_USAGE_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  nullable: true,
  properties: {
    fiveHour: CLAUDE_USAGE_WINDOW,
    sevenDay: CLAUDE_USAGE_WINDOW,
    scoped: { type: 'array', items: CLAUDE_SCOPED_USAGE_WINDOW, optional: true },
    subscriptionType: { type: 'string', optional: true, nullable: true },
    planTier: { type: 'string', optional: true, nullable: true },
    planDisplayName: { type: 'string', optional: true, nullable: true },
    rateLimitStatus: { type: 'string', optional: true, nullable: true },
    representativeClaim: { type: 'string', optional: true, nullable: true },
    usingOverage: { type: 'boolean', optional: true, nullable: true },
    extraUsage: CLAUDE_EXTRA_USAGE_SNAPSHOT,
    source: { type: 'string', optional: true, nullable: true },
    updatedAt: { type: 'number', optional: true, nullable: true },
    accountFingerprint: { type: 'string', optional: true, nullable: true },
  },
};

const XAI_PRODUCT_USAGE: HostIpcSchema = {
  type: 'object',
  properties: {
    product: { type: 'string' },
    usagePercent: { type: 'number' },
  },
};

const XAI_SUBSCRIPTION_USAGE_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  nullable: true,
  properties: {
    planLabel: { type: 'string', optional: true, nullable: true },
    creditUsagePercent: { type: 'number', optional: true, nullable: true },
    resetsAt: { type: 'number', optional: true, nullable: true },
    productUsage: { type: 'array', items: XAI_PRODUCT_USAGE, optional: true },
    prepaidBalance: { type: 'number', optional: true, nullable: true },
    source: { type: 'string', optional: true, nullable: true },
    updatedAt: { type: 'number', optional: true, nullable: true },
    accountFingerprint: { type: 'string', optional: true, nullable: true },
  },
};

const MOBILE_CODEX_RATE_LIMIT_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  properties: {
    limitId: { type: 'string', optional: true, nullable: true },
    limitName: { type: 'string', optional: true, nullable: true },
    primary: RATE_LIMIT_WINDOW,
    secondary: RATE_LIMIT_WINDOW,
    planType: { type: 'string', optional: true, nullable: true },
    rateLimitReachedType: { type: 'string', optional: true, nullable: true },
  },
};

const MOBILE_CODEX_RESET_OFFER: HostIpcSchema = {
  type: 'object',
  nullable: true,
  properties: {
    retryOnly: { type: 'boolean', optional: true },
    idempotencyKey: { type: 'string' },
    expiresAt: { type: 'number', nullable: true },
    validUntil: { type: 'number' },
  },
};

const MOBILE_CODEX_RESET_CREDIT: HostIpcSchema = {
  type: 'object',
  properties: {
    resetOffer: { ...MOBILE_CODEX_RESET_OFFER, optional: true },
    status: { type: 'string', enum: ['available', 'redeeming', 'redeemed', 'unknown'] },
    resetType: { type: 'string', enum: ['codexRateLimits', 'unknown'] },
    grantedAt: { type: 'number' },
    expiresAt: { type: 'number', nullable: true },
    title: { type: 'string', nullable: true },
    description: { type: 'string', nullable: true },
  },
};

const CODEX_RESET_AUTO_USE_SETTINGS: HostIpcSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    lowQuota: { type: 'boolean' },
    minimumDays: { type: 'number' },
    expiring: { type: 'boolean' },
    expiryMinutes: { type: 'number' },
  },
};

const CODEX_RESET_AUTO_USE_STATE: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    accountKey: { type: 'string' },
    settings: CODEX_RESET_AUTO_USE_SETTINGS,
    customized: { type: 'boolean' },
    lastUsedAt: { type: 'number', nullable: true },
  },
};

const MOBILE_CODEX_RATE_LIMITS_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    autoUse: CODEX_RESET_AUTO_USE_STATE,
    providerId: { type: 'string', optional: true },
    account: {
      type: 'object',
      properties: {
        email: { type: 'string', nullable: true },
        accountId: { type: 'string', nullable: true },
        planType: { type: 'string', nullable: true },
      },
    },
    rateLimits: MOBILE_CODEX_RATE_LIMIT_SNAPSHOT,
    rateLimitsByLimitId: {
      type: 'record',
      nullable: true,
      values: MOBILE_CODEX_RATE_LIMIT_SNAPSHOT,
    },
    rateLimitResetCredits: {
      type: 'object',
      nullable: true,
      properties: {
        availableCount: { type: 'number' },
        credits: { type: 'array', items: MOBILE_CODEX_RESET_CREDIT, nullable: true },
      },
    },
    resetOffer: MOBILE_CODEX_RESET_OFFER,
  },
};

const MOBILE_CODEX_RATE_LIMIT_RESET_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: { type: 'string', optional: true },
    outcome: { type: 'string', enum: ['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed'] },
    rateLimits: { ...MOBILE_CODEX_RATE_LIMITS_RESULT, nullable: true },
  },
};

const CODEX_RESET_AUTO_USE_PATCH: HostIpcSchema = {
  type: 'object',
  nullable: true,
  properties: {
    enabled: { type: 'boolean', optional: true },
    lowQuota: { type: 'boolean', optional: true },
    minimumDays: { type: 'number', optional: true },
    expiring: { type: 'boolean', optional: true },
    expiryMinutes: { type: 'number', optional: true },
  },
};

const USAGE_DEVICE_ROWS_RESPONSE: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['usage-device-rows-v1'] },
        todayKey: { type: 'string' },
        sinceDay: { type: 'string', nullable: true },
        rowsGz: { type: 'string' },
        tasksToken: { type: 'string', optional: true },
        tasksDelta: {
          type: 'object',
          optional: true,
          properties: {
            removedTaskIds: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['usage-device-rows-v1'] },
        oversize: { type: 'boolean', literal: true },
      },
    },
  ],
};

const USAGE_HISTORY_AGENT_KIND: HostIpcSchema = {
  type: 'string',
  enum: ['claude-code', 'codex', 'pi', 'acp', 'media', 'auxiliary'],
};

const USAGE_HISTORY_DAY: HostIpcSchema = {
  type: 'object',
  properties: {
    day: { type: 'string' },
    money: REGIONAL_MONEY,
    tokens: { type: 'number' },
  },
};

const USAGE_HISTORY_CACHE_RATE_BASIS: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    read: { type: 'number' },
    prompt: { type: 'number' },
  },
};

const USAGE_HISTORY_MODEL = {
  type: 'object',
  properties: {
    providerId: { type: 'string', optional: true },
    engineName: { type: 'string', optional: true },
    modelLabel: { type: 'string', optional: true },
    acpMissingPrice: { type: 'boolean', optional: true },
    agentKind: USAGE_HISTORY_AGENT_KIND,
    model: { type: 'string' },
    money: REGIONAL_MONEY,
    estimatedMoney: REGIONAL_MONEY_NULLABLE,
    inputTokens: { type: 'number' },
    outputTokens: { type: 'number' },
    cacheReadTokens: { type: 'number' },
    cacheCreateTokens: { type: 'number' },
  },
} satisfies HostIpcSchema;

const USAGE_HISTORY_MODEL_DAY = {
  type: 'object',
  properties: {
    providerId: { type: 'string', optional: true },
    engineName: { type: 'string', optional: true },
    modelLabel: { type: 'string', optional: true },
    acpHasEstimate: { type: 'boolean', optional: true },
    acpMissingPrice: { type: 'boolean', optional: true },
    requestCount: { type: 'number', optional: true },
    source: { type: 'string', optional: true },
    day: { type: 'string' },
    agentKind: USAGE_HISTORY_AGENT_KIND,
    model: { type: 'string' },
    money: REGIONAL_MONEY,
    apiMoney: REGIONAL_MONEY,
    subscriptionEstimateMoney: REGIONAL_MONEY,
    tokens: { type: 'number' },
    inputTokens: { type: 'number' },
    outputTokens: { type: 'number' },
    cacheReadTokens: { type: 'number' },
    cacheCreateTokens: { type: 'number' },
  },
} satisfies HostIpcSchema;

const USAGE_DEVICE_SUMMARY: HostIpcSchema = {
  type: 'object',
  properties: {
    deviceId: { type: 'string' },
    name: { type: 'string' },
    platform: { type: 'string', nullable: true },
    isSelf: { type: 'boolean' },
    syncedAt: { type: 'number', nullable: true },
    status: {
      type: 'string',
      enum: ['ok', 'syncing', 'offline', 'remote-disabled', 'unsupported', 'error'],
    },
  },
};

const USAGE_HISTORY_TASK_DAY: HostIpcSchema = {
  type: 'object',
  properties: {
    auxiliaryTokens: { type: 'number', optional: true },
    day: { type: 'string' },
    taskKey: { type: 'string' },
    tokens: { type: 'number' },
  },
};

const USAGE_HISTORY_TASK: HostIpcSchema = {
  type: 'object',
  properties: {
    modelLabel: { type: 'string', optional: true },
    taskKey: { type: 'string' },
    deviceId: { type: 'string' },
    sessionId: { type: 'string' },
    title: { type: 'string' },
    model: { type: 'string' },
    providerId: { type: 'string', nullable: true },
    source: { type: 'string', optional: true, nullable: true },
    contextTokens: { type: 'number' },
    contextWindow: { type: 'number' },
    lastActiveAt: { type: 'number' },
  },
};

const USAGE_HISTORY_PAYLOAD = {
  type: 'object',
  properties: {
    currencies: { type: 'array', items: MONEY_CURRENCY, optional: true },
    generatedAt: { type: 'number' },
    todayKey: { type: 'string' },
    stale: { type: 'boolean', optional: true },
    estimatesPending: { type: 'boolean' },
    days: { type: 'array', items: USAGE_HISTORY_DAY },
    modelDaily: { type: 'array', items: USAGE_HISTORY_MODEL_DAY },
    models: { type: 'array', items: USAGE_HISTORY_MODEL },
    streak: {
      type: 'object',
      properties: {
        current: { type: 'number' },
        longest: { type: 'number' },
      },
    },
    totals: {
      type: 'object',
      properties: {
        today: REGIONAL_MONEY,
        last30Days: REGIONAL_MONEY,
        last30DaysWithEstimatedValue: REGIONAL_MONEY,
        last30DaysEstimatedValue: REGIONAL_MONEY,
        todayTokens: { type: 'number' },
        last30DaysTokens: { type: 'number' },
      },
    },
    anomaly: {
      type: 'object',
      properties: {
        isAnomalous: { type: 'boolean' },
        trailing7DayAvg: REGIONAL_MONEY_NULLABLE,
      },
    },
    devices: { type: 'array', items: USAGE_DEVICE_SUMMARY, optional: true },
    activeComputersByYear: { type: 'record', values: { type: 'number' }, optional: true },
    providersByYear: {
      type: 'record',
      values: { type: 'object', properties: { count: { type: 'number' }, partial: { type: 'boolean' } } },
      optional: true,
    },
    devicesSyncing: { type: 'boolean', optional: true },
    peerVersion: { type: 'number', optional: true },
    taskDaily: { type: 'array', items: USAGE_HISTORY_TASK_DAY, optional: true },
    tasks: { type: 'array', items: USAGE_HISTORY_TASK, optional: true },
  },
} satisfies HostIpcSchema;

const SUBSCRIPTION_CAPACITY_ESTIMATE: HostIpcSchema = {
  type: 'object',
  properties: {
    poolKey: { type: 'string' },
    poolLabel: { type: 'string', optional: true },
    windowMinutes: { type: 'number' },
    status: { type: 'string', enum: ['ready', 'warming'] },
    fullUsd: { type: 'number', nullable: true },
    fullTokens: { type: 'number', nullable: true },
    remainingUsd: { type: 'number', nullable: true },
    remainingTokens: { type: 'number', nullable: true },
    remainingPercent: { type: 'number', nullable: true },
    currentWindowUsd: { type: 'number' },
    currentWindowTokens: { type: 'number' },
    cacheReadRatio: { type: 'number', nullable: true },
    sampleCount: { type: 'number' },
    observedDeltaPercent: { type: 'number' },
    requiredDeltaPercent: { type: 'number' },
    updatedAtMs: { type: 'number' },
  },
};

const AGENT_TODAY_USAGE: HostIpcSchema = {
  type: 'object',
  properties: {
    day: { type: 'string' },
    money: REGIONAL_MONEY_OPTIONAL,
    costUsd: { type: 'number', optional: true },
    totalTokens: { type: 'number', optional: true },
    promptTokens: { type: 'number', optional: true },
    completionTokens: { type: 'number', optional: true },
    reasoningTokens: { type: 'number', optional: true },
    cachedTokens: { type: 'number', optional: true },
    cacheCreationTokens: { type: 'number', optional: true },
  },
};

const USAGE_HISTORY_ENTRY = {
  channel: 'maker:usage:history',
  contractVersion: 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  params: [{
    type: 'object',
    optional: true,
    properties: {
      days: {
        type: 'oneOf',
        optional: true,
        variants: [{ type: 'string', enum: ['all'] }, { type: 'number' }],
      },
      modelDays: {
        type: 'oneOf',
        optional: true,
        variants: [{ type: 'string', enum: ['all'] }, { type: 'number' }],
      },
      device: { type: 'string', maxLength: 128, optional: true },
      currency: { type: 'string', enum: ['USD', 'CNY'], optional: true },
      includeTasks: { type: 'boolean', optional: true },
      forceRefresh: { type: 'boolean', optional: true },
    },
  }],
  result: USAGE_HISTORY_PAYLOAD,
} satisfies HostIpcEntry;

function extendUsageHistoryModel(schema: typeof USAGE_HISTORY_MODEL | typeof USAGE_HISTORY_MODEL_DAY): HostIpcSchema {
  return {
    ...schema,
    properties: {
      ...schema.properties,
      cacheUsageUnavailable: { type: 'boolean', optional: true },
      cacheRateBasis: USAGE_HISTORY_CACHE_RATE_BASIS,
    },
  };
}

export const MAKER_USAGE_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:usage:account',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [AGENT_KIND, { type: 'string', maxLength: 256, optional: true }],
    result: {
      type: 'oneOf',
      nullable: true,
      variants: [
        CODEX_ACCOUNT_RATE_LIMIT_SNAPSHOT,
        CLAUDE_ACCOUNT_USAGE_SNAPSHOT,
        CLAUDE_QUOTA_CLEAR,
      ],
    },
  },
  {
    channel: 'maker:usage:claude-subscription',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 256, optional: true }],
    result: CLAUDE_SUBSCRIPTION_USAGE_SNAPSHOT,
  },
  {
    channel: 'maker:usage:codex-rate-limit-reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'string', nonBlank: true, maxLength: 256, optional: true },
    ],
    result: MOBILE_CODEX_RATE_LIMIT_RESET_RESULT,
  },
  {
    channel: 'maker:usage:codex-rate-limits',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 256, optional: true }],
    result: MOBILE_CODEX_RATE_LIMITS_RESULT,
  },
  {
    channel: 'maker:usage:codex-reset-auto-use',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      CODEX_RESET_AUTO_USE_PATCH,
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'string', nonBlank: true, maxLength: 256, optional: true },
    ],
    result: MOBILE_CODEX_RATE_LIMITS_RESULT,
  },
  {
    channel: 'maker:usage:device-rows',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      optional: true,
      nullable: true,
      properties: {
        sinceDay: { type: 'string', maxLength: 32, optional: true, nullable: true },
        tasksBase: { type: 'string', maxLength: 128, optional: true, nullable: true },
      },
    }],
    result: USAGE_DEVICE_ROWS_RESPONSE,
  },
  USAGE_HISTORY_ENTRY,
  {
    ...USAGE_HISTORY_ENTRY,
    channel: 'maker:usage:history:v2',
    result: {
      ...USAGE_HISTORY_PAYLOAD,
      properties: {
        ...USAGE_HISTORY_PAYLOAD.properties,
        modelDaily: { type: 'array', items: extendUsageHistoryModel(USAGE_HISTORY_MODEL_DAY) },
        models: { type: 'array', items: extendUsageHistoryModel(USAGE_HISTORY_MODEL) },
      },
    },
  },
  {
    channel: 'maker:usage:subscription-capacity',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      optional: true,
      properties: {
        providerId: { type: 'string', maxLength: 320, optional: true, nullable: true },
        sessionId: { type: 'string', maxLength: 160, optional: true, nullable: true },
      },
    }],
    result: { type: 'array', items: SUBSCRIPTION_CAPACITY_ESTIMATE },
  },
  {
    channel: 'maker:usage:today',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [AGENT_KIND],
    result: AGENT_TODAY_USAGE,
  },
  {
    channel: 'maker:usage:xai-subscription',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 256, optional: true }],
    result: XAI_SUBSCRIPTION_USAGE_SNAPSHOT,
  },
];
