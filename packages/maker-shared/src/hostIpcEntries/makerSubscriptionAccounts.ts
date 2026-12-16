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

const SESSION_SHARING_PATCH: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    outbound: { type: 'string', enum: ['isolated', 'shared'], optional: true },
    inbound: { type: 'string', enum: ['import', 'off'], optional: true },
  },
};

const SESSION_SHARING_VIEW: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    outbound: { type: 'string', enum: ['isolated', 'shared'] },
    inbound: { type: 'string', enum: ['import', 'off'] },
    outboundSupported: { type: 'boolean' },
    inboundSupported: { type: 'boolean' },
    effectiveOutbound: { type: 'string', enum: ['isolated', 'shared', 'fallback-shared'], optional: true },
    fallbackReason: { type: 'string', enum: ['keyring-credential-store', 'credential-bridge-unavailable'], optional: true },
  },
};

const SUBSCRIPTION_REQUEST_PROPERTIES: Record<string, HostIpcSchema> = {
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
};

const SUBSCRIPTION_REQUEST: HostIpcSchema = {
  type: 'object',
  properties: SUBSCRIPTION_REQUEST_PROPERTIES,
};

const SUBSCRIPTION_REQUEST_V2: HostIpcSchema = {
  type: 'object',
  properties: {
    ...SUBSCRIPTION_REQUEST_PROPERTIES,
    sessionSharing: SESSION_SHARING_PATCH,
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

const POOL_VIEW_PROPERTIES: Record<string, HostIpcSchema> = {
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
};

const POOL_VIEW: HostIpcSchema = {
  type: 'object',
  properties: POOL_VIEW_PROPERTIES,
};

const POOL_VIEW_V2: HostIpcSchema = {
  type: 'object',
  properties: {
    ...POOL_VIEW_PROPERTIES,
    sessionSharing: SESSION_SHARING_VIEW,
  },
};

export const MAKER_SUBSCRIPTION_ACCOUNTS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:subscription-accounts',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [SUBSCRIPTION_REQUEST],
    result: { type: 'oneOf', variants: [SESSION_VIEW, USAGE_VIEW, POOL_VIEW] },
  },
  {
    channel: 'maker:subscription-accounts:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [SUBSCRIPTION_REQUEST_V2],
    result: { type: 'oneOf', variants: [SESSION_VIEW, USAGE_VIEW, POOL_VIEW_V2] },
  },
];
