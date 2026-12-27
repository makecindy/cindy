import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const bounded = (maxLength: number): HostIpcSchema => ({ type: 'string', nonBlank: true, maxLength });
const optionalString = (maxLength: number): HostIpcSchema => ({ ...bounded(maxLength), optional: true });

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

const QUOTA_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: { type: 'string', maxLength: 256 },
    model: { type: 'string', maxLength: 512, optional: true },
    scheduling: { type: 'json', optional: true, nullable: true },
    available: { type: 'boolean', optional: true, nullable: true },
    pooled: { type: 'boolean', optional: true },
    usage: { type: 'json', optional: true, nullable: true },
    schedulingVersion: { type: 'number', optional: true },
  },
};

export const MAKER_SUBSCRIPTION_POOL_IPC: readonly HostIpcEntry[] = [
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
    channel: 'maker:subscription-pool:quota',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'string', maxLength: 512, optional: true },
      { type: 'json', optional: true, nullable: true },
    ],
    result: QUOTA_RESULT,
  },
];
