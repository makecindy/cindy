import type { GhostHarnessAccountMethod, GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import type { RouteStrategy } from './routeStrategy.js';
import type { ClaudeSubscriptionUsageSnapshot } from './claudeSubscriptionUsage.js';
import type { OpenAiGroupAccount } from './openAiAccountGroup.js';
import type { AccountReserveSetting } from './accountReserve.js';

export const SUBSCRIPTION_ACCOUNTS_CHANNEL = 'maker:subscription-accounts';
export const pluginLoginErrorKeys = new Map([
  ['timeout', 'subscriptionAccounts.pluginLoginTimeout'],
  ['login_in_progress', 'subscriptionAccounts.pluginLoginBusy'],
  ['login_unsupported', 'subscriptionAccounts.pluginLoginUnsupported'],
  ['login_invalid_secret', 'subscriptionAccounts.pluginLoginInvalidSecret'],
]);
export const SUBSCRIPTION_ACCOUNTS_CHANGED = 'subscription-accounts:changed';
export const DEFAULT_ACCOUNT_USAGE_SCOPE = 'default-subscription-account';
export type SubscriptionProvider = 'anthropic' | 'openai';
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
  reserveHeld?: true;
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
    ...(minWindowLeft !== undefined ? { minWindowLeft } : {}),
    ...(value.reserveHeld === true && value.accounts === 0 ? { reserveHeld: true as const } : {}) };
}
export function isSwitchableAccountIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(value);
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
export interface SubscriptionAccountConfig extends AccountReserveSetting {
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
export const codexAccountErrorKeys = new Map([
  ['codex_auth_mode_apikey', 'subscriptionAccounts.codexAuthModeApiKey'],
  ['codex_config_invalid', 'subscriptionAccounts.codexConfigInvalid'],
  ['codex_cli_exited', 'subscriptionAccounts.codexCliExited'],
  ['codex_rpc_error', 'subscriptionAccounts.codexRpcError'],
  ['codex_binary_missing', 'settings.connections.codex.toast.binaryMissing'],
  ['codex_unreachable', 'subscriptionAccounts.unreachable'],
]);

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
  codexErrorReason?: string;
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
  accountReserve?: true;
  pluginEngine?: PluginEnginePoolInfo;
}
export interface PluginEnginePoolInfo {
  engineKey: string;
  methods: GhostHarnessAccountMethod[];
  separate?: true;
  statusReadOnly?: true;
  canRefreshUsage?: true;
}
export type SubscriptionAccountCommand =
  | { action: 'read'; providerId: string; taskId?: string; retryStatus?: true | string; refreshUsageAccountId?: string; forceRefresh?: boolean; configuredOnly?: true }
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
  | { action: 'accept-sign-in'; providerId: string; accountId: string; previousIdentity: string; signedInIdentity: string }
  | { action: 'login'; providerId: string; accountId: string; loginKey: string; methodId?: string; secret?: string;
      canConfirmSignIn?: boolean }
  | { action: 'cancel'; providerId: string; loginKey: string }
  | { action: 'token-login'; providerId: string; accountId: string; loginKey: string }
  | { action: 'token-remove'; providerId: string; accountId: string }
  | { action: 'remove'; providerId: string; accountId: string }
  | { action: 'reorder'; providerId: string; accountIds: string[] }
  | {
      action: 'configure';
      providerId: string;
      strategy?: RouteStrategy;
      accountId?: string;
      paused?: boolean;
      limit?: number | null;
      weight?: number;
      label?: string | null;
      reservePercent?: number;
      reserveUntilReset?: boolean;
    };

export interface ReserveGrantRequest { action: 'use-reserve'; taskId: string }
export interface ReserveGrantReceipt { granted: true; untilMs: number }

export function isReserveGrantReceipt(value: unknown): value is ReserveGrantReceipt {
  return !!value && typeof value === 'object' && (value as { granted?: unknown }).granted === true;
}

export interface SubscriptionSessionAccountQuery {
  action: 'session';
  providerId: SubscriptionProvider;
  sessionId?: string;
  nativeSessionId?: string;
  model?: string;
  legacyProviderId?: string;
  bindingOnly?: true;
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
