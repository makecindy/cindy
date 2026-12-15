import type { GhostHarnessAccountMethod, GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import type { RouteStrategy } from './routeStrategy.js';
import type { ClaudeSubscriptionUsageSnapshot } from './claudeSubscriptionUsage.js';
import type { OpenAiGroupAccount } from './openAiAccountGroup.js';

export const SUBSCRIPTION_ACCOUNTS_CHANNEL = 'maker:subscription-accounts';
export const SUBSCRIPTION_ACCOUNTS_V2_CHANNEL = 'maker:subscription-accounts:v2';
export const pluginLoginErrorKeys = new Map([
  ['timeout', 'subscriptionAccounts.pluginLoginTimeout'],
  ['login_in_progress', 'subscriptionAccounts.pluginLoginBusy'],
  ['login_unsupported', 'subscriptionAccounts.pluginLoginUnsupported'],
  ['login_invalid_secret', 'subscriptionAccounts.pluginLoginInvalidSecret'],
]);
export const SUBSCRIPTION_ACCOUNTS_CHANGED = 'subscription-accounts:changed';
export const DEFAULT_ACCOUNT_USAGE_SCOPE = 'default-subscription-account';
export type SubscriptionProvider = 'anthropic' | 'openai';
export const SUBSCRIPTION_OUTBOUND_SESSION_SHARING = ['isolated', 'shared'] as const;
export type SubscriptionOutboundSessionSharing = (typeof SUBSCRIPTION_OUTBOUND_SESSION_SHARING)[number];
export const SUBSCRIPTION_INBOUND_SESSION_SHARING = ['import', 'off'] as const;
export type SubscriptionInboundSessionSharing = (typeof SUBSCRIPTION_INBOUND_SESSION_SHARING)[number];
export interface SubscriptionSessionSharingPolicy {
  outbound: SubscriptionOutboundSessionSharing;
  inbound: SubscriptionInboundSessionSharing;
}
export const DEFAULT_SUBSCRIPTION_SESSION_SHARING: Readonly<SubscriptionSessionSharingPolicy> = {
  outbound: 'isolated',
  inbound: 'import',
};
export type SubscriptionSessionIsolationState = 'isolated' | 'shared' | 'fallback-shared';
export interface SubscriptionSessionSharingView {
  outbound: SubscriptionOutboundSessionSharing;
  inbound: SubscriptionInboundSessionSharing;
  outboundSupported: boolean;
  inboundSupported: boolean;
  effectiveOutbound?: SubscriptionSessionIsolationState;
  fallbackReason?: 'keyring-credential-store' | 'credential-bridge-unavailable';
}
export function isSubscriptionOutboundSessionSharing(value: unknown): value is SubscriptionOutboundSessionSharing {
  return value === 'isolated' || value === 'shared';
}
export function isSubscriptionInboundSessionSharing(value: unknown): value is SubscriptionInboundSessionSharing {
  return value === 'import' || value === 'off';
}
export function normalizeSubscriptionSessionSharing(raw: unknown): SubscriptionSessionSharingPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const hasOutbound = isSubscriptionOutboundSessionSharing(value.outbound);
  const hasInbound = isSubscriptionInboundSessionSharing(value.inbound);
  if (!hasOutbound && !hasInbound) return undefined;
  return {
    outbound: hasOutbound ? (value.outbound as SubscriptionOutboundSessionSharing) : DEFAULT_SUBSCRIPTION_SESSION_SHARING.outbound,
    inbound: hasInbound ? (value.inbound as SubscriptionInboundSessionSharing) : DEFAULT_SUBSCRIPTION_SESSION_SHARING.inbound,
  };
}
export function effectiveSubscriptionSessionSharing(
  policy: Partial<SubscriptionSessionSharingPolicy> | undefined,
): SubscriptionSessionSharingPolicy {
  return {
    outbound: isSubscriptionOutboundSessionSharing(policy?.outbound)
      ? policy.outbound
      : DEFAULT_SUBSCRIPTION_SESSION_SHARING.outbound,
    inbound: isSubscriptionInboundSessionSharing(policy?.inbound)
      ? policy.inbound
      : DEFAULT_SUBSCRIPTION_SESSION_SHARING.inbound,
  };
}
export interface SubscriptionPoolScheduling {
  version: 1;
  accounts: number;
  running: number;
  totalRunning: number;
  full: boolean;
  urgency: number | null;
  fiveHourTight: boolean;
  headroom?: number | null;
  minWindowLeft?: number | null;
}

export function parseSubscriptionPoolScheduling(raw: unknown): SubscriptionPoolScheduling | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (value.version !== 1 || !count(value.accounts) || !count(value.running) || !count(value.totalRunning)
    || value.running > value.totalRunning || typeof value.full !== 'boolean'
    || typeof value.fiveHourTight !== 'boolean'
    || !(value.urgency === null || (typeof value.urgency === 'number' && Number.isFinite(value.urgency) && value.urgency >= 0))
    || (value.accounts > 0 && value.full)) return null;
  const headroom = typeof value.headroom === 'number' && Number.isFinite(value.headroom)
    ? Math.min(100, Math.max(0, value.headroom)) : null;
  const minWindowLeft = typeof value.minWindowLeft === 'number' && Number.isFinite(value.minWindowLeft)
    ? Math.min(100, Math.max(0, value.minWindowLeft)) : undefined;
  return { version: 1, accounts: value.accounts, running: value.running, totalRunning: value.totalRunning,
    full: value.full, urgency: value.urgency, fiveHourTight: value.fiveHourTight, headroom,
    ...(minWindowLeft !== undefined ? { minWindowLeft } : {}) };
}
export const CODEX_POOL_RESET_PREFIX = 'openai-account:';
export function codexResetScope(accountId: string): string {
  return accountId === 'default' ? 'openai' : `${CODEX_POOL_RESET_PREFIX}${accountId}`;
}
export const EXISTING_LOGIN_REVIEW_TTL_MS = 10 * 60_000;
export interface ExistingLogin {
  connected?: boolean;
  identity: string;
  directory: string;
  plan?: string;
  receipt: string;
}
export interface ExistingLoginResult { computer: string; candidates: ExistingLogin[]; canceled?: boolean }
export type ExistingLoginRequest =
  | { action: 'discover-logins' | 'pick-login'; providerId: SubscriptionProvider }
  | { action: 'attach-login'; providerId: SubscriptionProvider; receipt: string };

export interface LinkedLogin {
  directory: string;
  identity: string;
  accountKey?: string;
}
export interface SubscriptionLongLivedTokenRecord {
  mintedAt?: number;
  verification?: 'verified' | 'mismatch';
  plan?: string;
  planTier?: string;
  planDisplayName?: string;
}
export interface SubscriptionLongLivedTokenView {
  expiresAt?: string;
  storedLogin: boolean;
  verification: 'pending' | 'verified' | 'mismatch';
  settingsOnly?: true;
}
export interface SubscriptionAccountConfig {
  linkedLogin?: LinkedLogin;
  id: string;
  lastConfirmedIdentity?: string;
  reloginIdentity?: string;
  longLivedToken?: SubscriptionLongLivedTokenRecord;
  paused: boolean;
  limit: number;
  limitSet?: true;
  weight: number;
}
export interface SubscriptionPoolConfig {
  dismissedLogins?: string[];
  removedClaudeHistoryDirectories?: Record<string, string>;
  disconnected?: boolean;
  legacyCodexDefault?: boolean;
  legacyCodexAccounts?: Record<string, string>;
  sessionSharing?: SubscriptionSessionSharingPolicy;
  strategy: RouteStrategy;
  accounts: SubscriptionAccountConfig[];
}
interface SubscriptionCodexUsageWindow {
  usedPercent?: number;
  windowMinutes: number | null;
  resetsAt: number | null;
}
export interface SubscriptionCodexUsageBucket {
  planType?: string;
  limitId: string | null;
  limitName: string | null;
  updatedAt: number | null;
  primary: SubscriptionCodexUsageWindow | null;
  secondary: SubscriptionCodexUsageWindow | null;
}
export interface SubscriptionAccountUsage {
  claude?: ClaudeSubscriptionUsageSnapshot;
  plugin?: GhostHarnessUsage;
  codex?: {
    planType?: string;
    buckets: Record<string, SubscriptionCodexUsageBucket>;
    credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  };
}
export interface SubscriptionAccountView extends Omit<SubscriptionAccountConfig, 'lastConfirmedIdentity' | 'reloginIdentity' | 'linkedLogin' | 'longLivedToken'> {
  apiKey?: { connectionId: string; checks: NonNullable<OpenAiGroupAccount['checks']> };
  accountKey?: string;
  label?: string;
  legacy?: boolean;
  identity?: string;
  plan?: string;
  planTier?: string;
  planDisplayName?: string;
  planType?: string;
  loginExpiresAt?: string;
  longLivedToken?: SubscriptionLongLivedTokenView;
  codexResetProviderId?: string;
  directory: string;
  status: 'ready' | 'signed-out' | 'unavailable' | 'limited';
  authIssue?: 'codex-provider-managed-auth' | 'claude-account-mismatch' | 'account-mismatch'
    | 'claude-token-account-mismatch'
    | 'verification-required';
  verificationUrl?: string;
  signedInIdentity?: string;
  running: number;
  usage?: SubscriptionAccountUsage;
  usageRefreshTimedOut?: true;
  capacity?: SubscriptionCapacityEstimate[];
  coolingScopes?: Record<string, number>;
}
export interface SubscriptionPoolView {
  providerId: string;
  kind?: SubscriptionProvider;
  configured: boolean;
  strategy: RouteStrategy;
  boundAccountId?: string | null;
  accounts: SubscriptionAccountView[];
  defaultAdded?: boolean;
  pluginEngine?: PluginEnginePoolInfo;
  sessionSharing?: SubscriptionSessionSharingView;
}
export interface PluginEnginePoolInfo {
  engineKey: string;
  methods: GhostHarnessAccountMethod[];
  separate?: true;
  statusReadOnly?: true;
  canRefreshUsage?: true;
}
export type SubscriptionAccountCommand =
  | { action: 'read'; providerId: string; taskId?: string; retryStatus?: true | string; refreshUsageAccountId?: string }
  | { action: 'preview'; providerId: SubscriptionProvider }
  | { action: 'add'; providerId: string; loginKey: string; methodId?: string; secret?: string }
  | {
      action: 'connect';
      providerId: SubscriptionProvider;
      target: 'default' | 'new';
      loginKey: string;
    }
  | { action: 'create'; providerId: string; loginKey: string; methodId?: string; secret?: string }
  | { action: 'place'; providerId: string; accountId: string; target: string | null }
  | { action: 'merge'; providerId: string; target: string }
  | { action: 'remove-provider'; providerId: string }
  | { action: 'login'; providerId: string; accountId: string; loginKey: string; methodId?: string; secret?: string }
  | { action: 'cancel'; providerId: string; loginKey: string }
  | { action: 'token-login'; providerId: string; accountId: string; loginKey: string }
  | { action: 'token-remove'; providerId: string; accountId: string }
  | { action: 'remove'; providerId: string; accountId: string }
  | { action: 'reorder'; providerId: string; accountIds: string[] }
  | {
      action: 'configure';
      providerId: string;
      strategy?: RouteStrategy;
      sessionSharing?: Partial<SubscriptionSessionSharingPolicy>;
      accountId?: string;
      paused?: boolean;
      limit?: number | null;
      weight?: number;
      label?: string | null;
    };

export interface SubscriptionSessionAccountQuery {
  action: 'session';
  providerId: SubscriptionProvider;
  sessionId?: string;
  nativeSessionId?: string;
  model?: string;
  legacyProviderId?: string;
  routeProviderId?: string;
}
export interface PluginEngineSessionAccountQuery {
  action: 'session';
  providerId: string;
  sessionId?: string;
  nativeSessionId?: string;
  model?: string;
}
export interface PluginEngineSessionAccount {
  isDefault: boolean;
  number: number;
  paused: boolean;
  status: SubscriptionAccountView['status'];
  blocked?: true;
  switchAvailable?: boolean;
}
export type PluginEngineSessionAccountView =
  | { providerId: string; state: 'legacy' | 'unassigned' }
  | {
      providerId: string;
      state: 'unavailable';
      switchAvailable?: boolean;
    }
  | { providerId: string; state: 'bound'; account: PluginEngineSessionAccount };
export interface SubscriptionSessionAccount {
  kind?: OpenAiGroupAccount['kind'];
  isDefault: boolean;
  number: number;
  identity?: string;
  plan?: string;
  planTier?: string;
  planDisplayName?: string;
  planType?: string;
  paused: boolean;
  status: SubscriptionAccountView['status'];
  usage?: SubscriptionAccountUsage;
  usageUpdatedAt?: number;
  blocked?: true;
  switchAvailable?: boolean;
  ownerProviderId?: string;
}
export type SubscriptionSessionAccountView = (
  | { providerId: SubscriptionProvider; state: 'legacy' }
  | { providerId: SubscriptionProvider; state: 'unassigned' }
  | { providerId: SubscriptionProvider; state: 'unavailable' }
  | { providerId: SubscriptionProvider; state: 'bound'; account: SubscriptionSessionAccount }
) & {
  replacementProviderId?: string;
  routeProviderId?: string;
};

const SESSION_ACCOUNT_STATUSES: ReadonlySet<unknown> = new Set([
  'ready',
  'signed-out',
  'unavailable',
  'limited',
]);
export function parseSubscriptionSessionAccountView(
  raw: unknown,
  providerId: SubscriptionProvider,
): SubscriptionSessionAccountView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const view = raw as Record<string, unknown>;
  if (view.providerId !== providerId) return null;
  const route = isSubscriptionPoolProviderIdShape(view.routeProviderId)
    ? { routeProviderId: view.routeProviderId } : {};
  const replacement = isSubscriptionPoolProviderIdShape(view.replacementProviderId)
    && (route.routeProviderId !== undefined || (providerId === 'openai' && view.replacementProviderId === 'openai'))
    ? { replacementProviderId: view.replacementProviderId } : {};
  if (view.state === 'legacy' || view.state === 'unassigned' || view.state === 'unavailable')
    return { providerId, state: view.state, ...route, ...replacement };
  if (view.state !== 'bound') return null;
  const account = view.account as Record<string, unknown> | null | undefined;
  if (!account || typeof account !== 'object' || Array.isArray(account)) return null;
  if (typeof account.isDefault !== 'boolean' || !Number.isInteger(account.number)) return null;
  if (!SESSION_ACCOUNT_STATUSES.has(account.status)) return null;
  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const usage = account.usage;
  return {
    providerId,
    state: 'bound',
    ...route,
    ...replacement,
    account: {
      ...(providerId === 'openai' && (account.kind === 'apiKey' || account.kind === 'subscription')
        ? { kind: account.kind } : {}),
      isDefault: account.isDefault,
      number: account.number as number,
      ...(text(account.identity) ? { identity: text(account.identity) } : {}),
      ...(text(account.plan) ? { plan: text(account.plan) } : {}),
      ...(text(account.planTier) ? { planTier: text(account.planTier) } : {}),
      ...(text(account.planDisplayName) ? { planDisplayName: text(account.planDisplayName) } : {}),
      ...(text(account.planType) ? { planType: text(account.planType) } : {}),
      paused: account.paused === true,
      status: account.status as SubscriptionAccountView['status'],
      ...(usage && typeof usage === 'object' && !Array.isArray(usage)
        ? { usage: usage as SubscriptionAccountUsage }
        : {}),
      ...(typeof account.usageUpdatedAt === 'number' && Number.isFinite(account.usageUpdatedAt)
        && account.usageUpdatedAt > 0 ? { usageUpdatedAt: account.usageUpdatedAt } : {}),
      ...(account.blocked === true && account.paused !== true ? { blocked: true as const } : {}),
      ...((account.blocked === true || (route.routeProviderId && account.paused === true)) && typeof account.switchAvailable === 'boolean'
        ? { switchAvailable: account.switchAvailable } : {}),
      ...(isSubscriptionPoolProviderIdShape(account.ownerProviderId) && account.ownerProviderId !== providerId
        ? { ownerProviderId: account.ownerProviderId } : {}),
    },
  };
}

export function parsePluginEngineSessionAccountView(
  raw: unknown,
  providerId: string,
): PluginEngineSessionAccountView | null {
  if (!isPluginEngineProviderIdShape(providerId)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const view = raw as Record<string, unknown>;
  if (view.providerId !== providerId) return null;
  if (view.state === 'legacy' || view.state === 'unassigned') return { providerId, state: view.state };
  if (view.state === 'unavailable') {
    return {
      providerId,
      state: 'unavailable',
      ...(typeof view.switchAvailable === 'boolean' ? { switchAvailable: view.switchAvailable } : {}),
    };
  }
  if (view.state !== 'bound') return null;
  const account = view.account as Record<string, unknown> | null | undefined;
  if (!account || typeof account !== 'object' || Array.isArray(account)) return null;
  if (typeof account.isDefault !== 'boolean' || !Number.isSafeInteger(account.number) || (account.number as number) < 1)
    return null;
  if (!SESSION_ACCOUNT_STATUSES.has(account.status)) return null;
  const paused = account.paused === true;
  const blocked = account.blocked === true && !paused;
  return {
    providerId,
    state: 'bound',
    account: {
      isDefault: account.isDefault,
      number: account.number as number,
      paused,
      status: account.status as SubscriptionAccountView['status'],
      ...(blocked ? { blocked: true as const } : {}),
      ...((blocked || paused) && typeof account.switchAvailable === 'boolean'
        ? { switchAvailable: account.switchAvailable } : {}),
    },
  };
}

export const MAX_SUBSCRIPTION_ACCOUNTS = 32;
export const DEFAULT_SUBSCRIPTION_ACCOUNT: SubscriptionAccountConfig = {
  id: 'default',
  paused: false,
  limit: 4,
  weight: 1,
};
export function isUnusedDefaultAccount(account: SubscriptionAccountView): boolean {
  return (
    account.id === 'default' &&
    account.status === 'signed-out' &&
    account.running === 0 &&
    !account.identity
  );
}
export function isSubscriptionProvider(value: unknown): value is SubscriptionProvider {
  return value === 'anthropic' || value === 'openai';
}
export function isSubscriptionPoolProviderIdShape(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-]{1,40}$/.test(value);
}
export function isPluginEngineProviderIdShape(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 300
    && /^acp-plugin:[A-Za-z0-9._-]{1,200}:[a-z][a-z0-9-]{0,31}(?:~[a-z0-9]{8})?$/.test(value);
}
export function isAccountProviderIdShape(value: unknown): value is string {
  return isSubscriptionPoolProviderIdShape(value) || isPluginEngineProviderIdShape(value);
}
