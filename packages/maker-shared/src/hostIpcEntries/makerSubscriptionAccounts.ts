import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const bounded = (maxLength: number): HostIpcSchema => ({ type: 'string', nonBlank: true, maxLength });
const optionalString = (maxLength: number): HostIpcSchema => ({ ...bounded(maxLength), optional: true });

const ROUTE_STRATEGY = {
  type: 'string',
  enum: ['expiring', 'order', 'rotate', 'cheapest', 'drain', 'headroom', 'weighted'],
} as const satisfies HostIpcSchema;

const SUBSCRIPTION_ACTIONS = [
  'session',
  'usage',
  'discover-logins',
  'pick-login',
  'attach-login',
  'read',
  'preview',
  'add',
  'connect',
  'create',
  'place',
  'merge',
  'remove-provider',
  'login',
  'cancel',
  'token-login',
  'token-remove',
  'remove',
  'reorder',
  'configure',
] as const;

const SUBSCRIPTION_REQUEST: HostIpcSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: SUBSCRIPTION_ACTIONS },
    providerId: { ...bounded(300), optional: true },
    sessionId: optionalString(256),
    nativeSessionId: optionalString(256),
    model: optionalString(512),
    legacyProviderId: optionalString(256),
    routeProviderId: optionalString(300),
    loginKey: optionalString(100),
    accountId: optionalString(64),
    target: { type: 'string', maxLength: 300, optional: true, nullable: true },
    methodId: optionalString(32),
    secret: optionalString(4096),
    taskId: optionalString(256),
    retryStatus: {
      type: 'oneOf',
      variants: [{ type: 'boolean', literal: true }, { type: 'string', maxLength: 64 }],
      optional: true,
    },
    accountIds: { type: 'array', items: bounded(64), maxItems: 512, optional: true },
    strategy: { ...ROUTE_STRATEGY, optional: true },
    paused: { type: 'boolean', optional: true },
    limit: { type: 'number', integer: true, nullable: true, optional: true },
    weight: { type: 'number', integer: true, optional: true },
    label: { type: 'string', maxLength: 64, nullable: true, optional: true },
    receipt: optionalString(36),
  },
};

const SESSION_ACCOUNT: HostIpcSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['apiKey', 'subscription'], optional: true },
    isDefault: { type: 'boolean' },
    number: { type: 'number', integer: true },
    identity: optionalString(512),
    plan: optionalString(128),
    planTier: optionalString(128),
    planDisplayName: optionalString(256),
    planType: optionalString(128),
    paused: { type: 'boolean' },
    status: { type: 'string', enum: ['ready', 'signed-out', 'unavailable', 'limited'] },
    usage: { type: 'json', optional: true },
    usageUpdatedAt: { type: 'number', optional: true },
    blocked: { type: 'boolean', literal: true, optional: true },
    switchAvailable: { type: 'boolean', optional: true },
    ownerProviderId: optionalString(300),
  },
};

const SESSION_VIEW: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: bounded(300),
    state: { type: 'string', enum: ['legacy', 'unassigned', 'unavailable', 'bound'] },
    replacementProviderId: optionalString(300),
    routeProviderId: optionalString(300),
    switchAvailable: { type: 'boolean', optional: true },
    account: { ...SESSION_ACCOUNT, optional: true },
  },
};

const USAGE_VIEW: HostIpcSchema = {
  type: 'object',
  properties: {
    scope: { type: 'string', enum: ['local'] },
    accounts: { type: 'array', items: { type: 'json' }, maxItems: 1024 },
  },
};

const QUOTA_TIMESTAMP = { type: 'number', integer: true, nullable: true } as const;
const QUOTA_VALUE = { type: 'number', nullable: true } as const;
const QUOTA_WINDOW: HostIpcSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['session', 'week', 'scoped', 'period', 'custom'] },
    label: { type: 'string', maxLength: 256, nullable: true },
    models: { type: 'array', items: bounded(256), maxItems: 200, optional: true },
    usedPercent: QUOTA_VALUE,
    windowMinutes: QUOTA_VALUE,
    resetsAtMs: QUOTA_TIMESTAMP,
    expiresAtMs: { ...QUOTA_TIMESTAMP, optional: true },
    allowance: {
      type: 'object', optional: true,
      properties: {
        remaining: { type: 'number' }, total: { type: 'number' },
        unit: { type: 'string', enum: ['credits', 'tokens'] },
      },
    },
  },
};
const QUOTA_ACCOUNT: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: bounded(300),
    accountId: optionalString(64),
    status: { type: 'string', enum: ['available', 'unlimited', 'stale', 'unavailable'] },
    updatedAtMs: QUOTA_TIMESTAMP,
    windows: { type: 'array', items: QUOTA_WINDOW },
    balances: {
      type: 'array',
      items: { type: 'object', properties: { currency: bounded(3), amount: { type: 'number' } } },
    },
    quotaBalances: {
      type: 'array', optional: true,
      items: {
        type: 'object',
        properties: {
          unit: { type: 'string', enum: ['credits', 'tokens', 'premiumRequests', 'chatRequests', 'completions'] },
          remaining: { type: 'number' }, total: QUOTA_VALUE, resetsAtMs: QUOTA_TIMESTAMP,
          expiresAtMs: { type: 'number', integer: true, optional: true },
        },
      },
    },
    unlimitedResetsAtMs: { ...QUOTA_TIMESTAMP, optional: true },
    credits: QUOTA_VALUE,
    creditsUnlimited: { type: 'boolean', nullable: true },
    prepaidUsd: QUOTA_VALUE,
  },
};

const POOL_VIEW: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: bounded(300),
    kind: { type: 'string', enum: ['anthropic', 'openai'], optional: true },
    configured: { type: 'boolean' },
    strategy: ROUTE_STRATEGY,
    boundAccountId: { type: 'string', maxLength: 64, nullable: true, optional: true },
    accounts: { type: 'array', items: { type: 'json' }, maxItems: 512 },
    defaultAdded: { type: 'boolean', optional: true },
    pluginEngine: {
      type: 'object',
      optional: true,
      properties: {
        engineKey: bounded(256),
        methods: { type: 'array', items: { type: 'json' }, maxItems: 32 },
        separate: { type: 'boolean', optional: true },
        statusReadOnly: { type: 'boolean', literal: true, optional: true },
      },
    },
  },
};

export const MAKER_SUBSCRIPTION_ACCOUNTS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:provider-account-usage',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'object', properties: { providerId: optionalString(300) } }],
    result: { type: 'object', properties: {
      status: { type: 'string', enum: ['available', 'stale', 'unavailable'] },
      accounts: { type: 'array', items: QUOTA_ACCOUNT },
    } },
  },
  {
    channel: 'maker:subscription-accounts',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [SUBSCRIPTION_REQUEST],
    result: { type: 'oneOf', variants: [SESSION_VIEW, USAGE_VIEW, POOL_VIEW] },
  },
];
