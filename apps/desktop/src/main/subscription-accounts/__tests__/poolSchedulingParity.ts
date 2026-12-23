import type { RouteStrategy } from '../../../shared/routeStrategy.js';
import type { SubscriptionPoolScheduling, SubscriptionProvider } from '../../../shared/subscriptionAccounts.js';
import type { PoolAvailabilityFacts } from '../poolSchedulingCore.js';

type PoolParityUsage = NonNullable<PoolAvailabilityFacts['usage']>;

export type PoolParityAuth = 'ok' | 'signed-out' | 'unreadable';

export interface PoolParityAccount {
  id: string;
  paused?: boolean;
  auth?: PoolParityAuth;
  identity?: string;
  usedPercent?: number | null;
  scopedPercent?: number;
  models?: readonly string[];
  cooling?: Record<string, number>;
  limit?: number;
  running?: number;
}

export interface PoolParityScenario {
  name: string;
  provider: SubscriptionProvider;
  model: string;
  accounts: readonly PoolParityAccount[];
  strategy?: RouteStrategy;
  disconnected?: boolean;
  defaultUnbound?: boolean;
  reservePercent?: number;
  switchOwnerDuringRead?: boolean;
}

export interface PoolParityOutcome {
  availability: boolean | null;
  scheduling: SubscriptionPoolScheduling | null;
}

export const POOL_PARITY_MODELS = ['gpt-6', 'gpt-6-astra', 'model-b'] as const;

export function poolParityUsage(provider: SubscriptionProvider, account: PoolParityAccount | undefined, now: number): PoolParityUsage {
  const usedPercent = account?.usedPercent;
  if (usedPercent === null) return {};
  const used = usedPercent ?? 10;
  if (provider === 'anthropic') {
    const scoped = account?.scopedPercent === undefined ? [] : [{ utilization: account.scopedPercent,
      resetsAt: now / 1000 + 3600, modelDisplayName: 'Claude Sonnet', modelId: 'claude-sonnet-5' }];
    return { claudeUsage: { updatedAt: now, fiveHour: { utilization: used, resetsAt: now / 1000 + 3600 }, sevenDay: null, scoped } } as PoolParityUsage;
  }
  return { codexUsage: {
    appServerBuckets: { codex: { limitId: 'codex', updatedAt: now,
      primary: { usedPercent: used, resetsAt: now / 1000 + 3600, windowMinutes: 300 }, secondary: null } },
    webSnapshot: null, nativeAccountPool: true,
  } } as unknown as PoolParityUsage;
}

export function poolParityCooling(account: PoolParityAccount, now: number): Record<string, number> | undefined {
  if (!account.cooling) return undefined;
  return Object.fromEntries(Object.entries(account.cooling).map(([scope, offset]) => [scope, now + offset]));
}

export function poolParityIdentity(account: PoolParityAccount): string {
  return account.identity ?? account.id;
}

export function poolParityAccountId(directory: string): string {
  return directory.split('/').pop() ?? directory;
}

const both = (overrides: Partial<PoolParityAccount> = {}, second: Partial<PoolParityAccount> = {}): PoolParityAccount[] =>
  [{ id: 'default', ...overrides }, { id: 'second', ...second }];

export const POOL_PARITY_SCENARIOS: readonly PoolParityScenario[] = [
  { name: 'openai two open accounts', provider: 'openai', model: 'gpt-6', accounts: both() },
  { name: 'openai one exhausted, one open', provider: 'openai', model: 'gpt-6', accounts: both({ usedPercent: 100 }) },
  { name: 'openai both exhausted', provider: 'openai', model: 'gpt-6', accounts: both({ usedPercent: 100 }, { usedPercent: 100 }) },
  { name: 'openai no usage data', provider: 'openai', model: 'gpt-6', accounts: both({ usedPercent: null }, { usedPercent: null }) },
  { name: 'openai model cooling and a signed-out sibling', provider: 'openai', model: 'gpt-6',
    accounts: both({ cooling: { 'model:gpt-6': 60_000 } }, { auth: 'signed-out' }) },
  { name: 'openai cooling for another model only', provider: 'openai', model: 'gpt-6',
    accounts: both({ cooling: { 'model:model-b': 60_000 } }, { auth: 'signed-out' }) },
  { name: 'openai expired cooling', provider: 'openai', model: 'gpt-6',
    accounts: both({ cooling: { '': -1_000 } }, { auth: 'signed-out' }) },
  { name: 'openai model missing from the open account', provider: 'openai', model: 'gpt-6-astra',
    accounts: both({ models: ['gpt-6'] }, { cooling: { '': 60_000 } }) },
  { name: 'openai chatgpt-prefixed model', provider: 'openai', model: 'chatgpt/gpt-6',
    accounts: both({ auth: 'signed-out' }) },
  { name: 'openai duplicate identities', provider: 'openai', model: 'gpt-6',
    accounts: both({ identity: 'same' }, { identity: 'same' }) },
  { name: 'openai single account', provider: 'openai', model: 'gpt-6', accounts: [{ id: 'default' }] },
  { name: 'openai disconnected pool', provider: 'openai', model: 'gpt-6', accounts: both(), disconnected: true },
  { name: 'openai one unreadable account', provider: 'openai', model: 'gpt-6', accounts: both({ auth: 'unreadable' }) },
  { name: 'openai every account unreadable', provider: 'openai', model: 'gpt-6',
    accounts: both({ auth: 'unreadable' }, { auth: 'unreadable' }) },
  { name: 'openai paused open account', provider: 'openai', model: 'gpt-6',
    accounts: both({ auth: 'signed-out' }, { paused: true }) },
  { name: 'openai default account not bound', provider: 'openai', model: 'gpt-6',
    accounts: both({}, { auth: 'signed-out' }), defaultUnbound: true },
  { name: 'openai cooling shared through a duplicate profile', provider: 'openai', model: 'gpt-6',
    accounts: [{ id: 'default', identity: 'same' }, { id: 'twin', identity: 'same', cooling: { '': 60_000 } },
      { id: 'second', auth: 'signed-out' }] },
  { name: 'openai account switch during the read', provider: 'openai', model: 'gpt-6', accounts: both(), switchOwnerDuringRead: true },
  { name: 'openai reserve keeps the low account out', provider: 'openai', model: 'gpt-6',
    accounts: both({ usedPercent: 95 }), reservePercent: 10 },
  { name: 'openai one account at its concurrency limit', provider: 'openai', model: 'gpt-6',
    accounts: both({ running: 1 }) },
  { name: 'openai every account at its concurrency limit', provider: 'openai', model: 'gpt-6',
    accounts: both({ running: 1 }, { running: 1 }) },
  { name: 'openai ordered strategy', provider: 'openai', model: 'gpt-6', strategy: 'order', accounts: both({ usedPercent: 40 }) },
  { name: 'openai weighted strategy without reserve', provider: 'openai', model: 'gpt-6', strategy: 'weighted', accounts: both() },
  { name: 'anthropic two open accounts', provider: 'anthropic', model: 'claude-sonnet-5', accounts: both() },
  { name: 'anthropic exhausted and family cooling', provider: 'anthropic', model: 'claude-sonnet-5',
    accounts: both({ usedPercent: 100 }, { cooling: { 'claude:sonnet': 60_000 } }) },
  { name: 'anthropic cooling for another family', provider: 'anthropic', model: 'claude-sonnet-5',
    accounts: both({ usedPercent: 100 }, { cooling: { 'claude:opus': 60_000 } }) },
  { name: 'anthropic scoped window open', provider: 'anthropic', model: 'claude-sonnet-5',
    accounts: both({ scopedPercent: 20 }, { auth: 'signed-out' }) },
  { name: 'anthropic scoped window full', provider: 'anthropic', model: 'claude-sonnet-5',
    accounts: both({ scopedPercent: 100 }, { scopedPercent: 100 }) },
  { name: 'anthropic five-hour limit reached while the scoped window is open', provider: 'anthropic', model: 'claude-sonnet-5',
    accounts: both({ usedPercent: 100, scopedPercent: 20 }, { usedPercent: 100, scopedPercent: 20 }) },
  { name: 'anthropic no usage data', provider: 'anthropic', model: 'claude-sonnet-5',
    accounts: both({ usedPercent: null }, { usedPercent: null }) },
  { name: 'anthropic one account at its concurrency limit', provider: 'anthropic', model: 'claude-sonnet-5',
    accounts: both({ running: 1 }) },
];

export function normalizePoolParityScheduling(value: SubscriptionPoolScheduling | null): SubscriptionPoolScheduling | null {
  if (!value) return null;
  return {
    ...value,
    urgency: value.urgency === null ? null : Math.round(value.urgency * 1000) / 1000,
    ...(value.headroom != null ? { headroom: Math.round(value.headroom * 1000) / 1000 } : {}),
  };
}
