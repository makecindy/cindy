import type { GhostHarnessAccountMethod, GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import type { RouteStrategy } from './routeStrategy.js';
import type { ClaudeSubscriptionUsageSnapshot } from './claudeSubscriptionUsage.js';
import type { OpenAiGroupAccount } from './openAiAccountGroup.js';

export const SUBSCRIPTION_ACCOUNTS_CHANNEL = 'maker:subscription-accounts';
/** Fixed reasons carried by SUBSCRIPTION_ACCOUNT_FAILED for local plugin sign-ins. */
export const pluginLoginErrorKeys = new Map([
  ['timeout', 'subscriptionAccounts.pluginLoginTimeout'],
  ['login_in_progress', 'subscriptionAccounts.pluginLoginBusy'],
  ['login_unsupported', 'subscriptionAccounts.pluginLoginUnsupported'],
  ['login_invalid_secret', 'subscriptionAccounts.pluginLoginInvalidSecret'],
]);
export const SUBSCRIPTION_ACCOUNTS_CHANGED = 'subscription-accounts:changed';
/** Appended to legacy remote quota queries when the caller needs the CLI default account itself. */
export const DEFAULT_ACCOUNT_USAGE_SCOPE = 'default-subscription-account';
export type SubscriptionProvider = 'anthropic' | 'openai';
/** Anonymous, advisory new-assignment facts. Never a reservation or a grant. */
export interface SubscriptionPoolScheduling {
  version: 1;
  /** Distinct, currently eligible accounts in the pool's quota band. */
  accounts: number;
  /** Load of the account the pool's own policy would select next. */
  running: number;
  /** Includes reservations; used to account for group picks not observed by this read yet. */
  totalRunning: number;
  full: boolean;
  urgency: number | null;
  fiveHourTight: boolean;
  /**
   * Remaining-quota share (0–100) of the account the pool would select next, for a group's "headroom" strategy.
   * Optional (2026-11-26): older computers omit it and the group treats it as unknown.
   */
  headroom?: number | null;
}

/** Unknown/old replies cannot assert extra capacity; project fields explicitly. */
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
  return { version: 1, accounts: value.accounts, running: value.running, totalRunning: value.totalRunning,
    full: value.full, urgency: value.urgency, fiveHourTight: value.fiveHourTight, headroom };
}
/** Account-scoped target for the existing Codex reset control plane; never a model route. */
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
  /** Receipt binds the reviewed identity, directory, provider and current Cindy owner. */
  receipt: string;
}
export interface ExistingLoginResult { computer: string; candidates: ExistingLogin[]; canceled?: boolean }
export type ExistingLoginRequest =
  | { action: 'discover-logins' | 'pick-login'; providerId: SubscriptionProvider }
  | { action: 'attach-login'; providerId: SubscriptionProvider; receipt: string };

export interface LinkedLogin {
  directory: string;
  identity: string;
  /** Codex also pins the ChatGPT workspace. */
  accountKey?: string;
}
/**
 * Owner-local notes about a Claude account's long-lived token (`claude setup-token`). Never the
 * token: that stays in the account's own Claude config directory, read by the official CLI only.
 */
export interface SubscriptionLongLivedTokenRecord {
  /** When Cindy created the token on this computer (ms epoch); absent for a token placed by hand. */
  mintedAt?: number;
  /**
   * Whether the token's quota windows matched the account's ordinary login. A token carries no
   * identity, so this is how the account it belongs to is checked. Absent until a task has run.
   */
  verification?: 'verified' | 'mismatch';
  /** Plan last reported by the ordinary login, shown after that login has ended. */
  plan?: string;
  planTier?: string;
  planDisplayName?: string;
}
export interface SubscriptionLongLivedTokenView {
  /** ISO estimate, one year after Cindy created the token; absent when the creation time is unknown. */
  expiresAt?: string;
  /** The ordinary login beside the token is still signed in (identity and quota can be read live). */
  storedLogin: boolean;
  verification: 'pending' | 'verified' | 'mismatch';
  /**
   * The token is in the account's Claude user settings (Windows). Tasks that do not load user
   * settings (device-hosted tasks, isolated teammates, reviews) cannot use it once the ordinary
   * login has ended.
   */
  settingsOnly?: true;
}
export interface SubscriptionAccountConfig {
  linkedLogin?: LinkedLogin;
  id: string;
  /** Last identity confirmed by the official CLI, retained across logout/restart. No credentials. */
  lastConfirmedIdentity?: string;
  /** Owner-local recovery guard for an explicitly requested Claude re-login. No credentials. */
  reloginIdentity?: string;
  /** 2026-11-24: the account runs on a long-lived token. Notes only, no credentials. */
  longLivedToken?: SubscriptionLongLivedTokenRecord;
  paused: boolean;
  /** Stored value; the enforced limit comes from effectiveConcurrencyLimit (unset = unlimited). */
  limit: number;
  /** Set when the user chose a limit in a client that understands unlimited concurrency. */
  limitSet?: true;
  weight: number;
}
export interface SubscriptionPoolConfig {
  /** Directory hashes the owner has removed; manual reconnection is still available. */
  dismissedLogins?: string[];
  /** Owner-local Claude transcript locations, retained only for native history lookups. */
  removedClaudeHistoryDirectories?: Record<string, string>;
  disconnected?: boolean;
  /** Upgrade-only: preserve an already authorized private Cindy Codex home. */
  legacyCodexDefault?: boolean;
  /** Upgrade aliases: old connection ID -> pool account ID. Retained after removal to prevent re-import. */
  legacyCodexAccounts?: Record<string, string>;
  strategy: RouteStrategy;
  accounts: SubscriptionAccountConfig[];
}
interface SubscriptionCodexUsageWindow {
  usedPercent?: number;
  windowMinutes: number | null;
  /** Epoch seconds. */
  resetsAt: number | null;
}
/** One Codex app-server quota bucket, keyed by its limit id. */
export interface SubscriptionCodexUsageBucket {
  planType?: string;
  limitId: string | null;
  limitName: string | null;
  updatedAt: number | null;
  primary: SubscriptionCodexUsageWindow | null;
  secondary: SubscriptionCodexUsageWindow | null;
}
/** The account's own quota snapshot, shown with the provider's existing usage card. */
export interface SubscriptionAccountUsage {
  claude?: ClaudeSubscriptionUsageSnapshot;
  /** A plugin engine account's own usage, as its plugin reports it (2026-11-23). */
  plugin?: GhostHarnessUsage;
  codex?: {
    planType?: string;
    buckets: Record<string, SubscriptionCodexUsageBucket>;
    credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  };
}
export interface SubscriptionAccountView extends Omit<SubscriptionAccountConfig, 'lastConfirmedIdentity' | 'reloginIdentity' | 'linkedLogin' | 'longLivedToken'> {
  apiKey?: { connectionId: string; checks: NonNullable<OpenAiGroupAccount['checks']> };
  /** Owner-only verified account/workspace digest, for duplicate quota presentation. */
  accountKey?: string;
  /** Optional owner-chosen display label for this account; never replaces `identity`. */
  label?: string;
  legacy?: boolean;
  identity?: string;
  plan?: string;
  planTier?: string;
  /** Official CLI display name; presentation only, not an entitlement. */
  planDisplayName?: string;
  planType?: string;
  /** Advisory ISO date reported by this account's official CLI; older hosts omit it. */
  loginExpiresAt?: string;
  /**
   * 2026-11-24: tasks of this account run on a long-lived token; `loginExpiresAt` then describes the
   * ordinary login kept beside it. Older hosts omit it and never run accounts on such a token.
   */
  longLivedToken?: SubscriptionLongLivedTokenView;
  /** Host-selected reset target. Imported accounts retain their original connection and settings. */
  codexResetProviderId?: string;
  directory: string;
  status: 'ready' | 'signed-out' | 'unavailable' | 'limited';
  /** Advisory diagnosis only; absent on older hosts. Never includes CLI output. */
  authIssue?: 'codex-provider-managed-auth' | 'claude-account-mismatch' | 'account-mismatch'
    /** 2026-11-24: the long-lived token appears to belong to another account than this one. */
    | 'claude-token-account-mismatch'
    /**
     * 2026-11-29: a plugin engine account is signed in, but its provider wants it verified in a
     * browser first (status `unavailable` for older views). `verificationUrl` is the page to open.
     */
    | 'verification-required';
  /** https page that finishes `verification-required`; opened only by an explicit click. */
  verificationUrl?: string;
  /**
   * 2026-11-29, plugin engines: with `account-mismatch`, the account the CLI is signed in as now;
   * `identity` then stays the account this row stands for. Older hosts omit it.
   */
  signedInIdentity?: string;
  running: number;
  usage?: SubscriptionAccountUsage;
  /** Local API-equivalent weekly/pool capacity estimates for this account. Older hosts omit it. */
  capacity?: SubscriptionCapacityEstimate[];
  /** Active failure/limit cooldowns by normalized cooling scope (`''` = account-wide, else `claude:<family>` / `model:<id>`) → expiry ms. Older hosts omit it. */
  coolingScopes?: Record<string, number>;
}
export interface SubscriptionPoolView {
  /**
   * The provider these accounts belong to: a built-in provider, or (2026-11-13) a provider Cindy
   * created for subscription accounts or a legacy Codex connection. Older hosts only report built-ins.
   */
  providerId: string;
  /** Pool kind of the provider (optional; older hosts omit it and only serve built-in providers). */
  kind?: SubscriptionProvider;
  configured: boolean;
  strategy: RouteStrategy;
  /** Present only for an explicitly task-scoped read; null means no recorded binding. */
  boundAccountId?: string | null;
  accounts: SubscriptionAccountView[];
  /**
   * `preview` only (2026-11-14): the CLI's own login is already in Cindy, so the add-provider wizard
   * offers no shortcut for it. Older hosts omit it; absence keeps the shortcut as before.
   */
  defaultAdded?: boolean;
  /**
   * 2026-11-23: the provider is a plugin engine (or a provider taken out of one). Sign-in goes
   * through the plugin's methods; older hosts never answer for plugin engines.
   */
  pluginEngine?: PluginEnginePoolInfo;
}
export interface PluginEnginePoolInfo {
  /** `<plugin instance>:<engine id>`. */
  engineKey: string;
  /** Empty: the plugin only reports its original login, accounts cannot be added. */
  methods: GhostHarnessAccountMethod[];
  /** A provider the user took an account out into. */
  separate?: true;
  statusReadOnly?: true;
}
export type SubscriptionAccountCommand =
  | { action: 'read'; providerId: string; taskId?: string; retryStatus?: true | string }
  /** Advisory login presentation only; never binds detected system credentials. */
  | { action: 'preview'; providerId: SubscriptionProvider }
  /**
   * `methodId` / `secret` (2026-11-23): a plugin engine's sign-in method and, for a secret method,
   * the value typed on this computer (never sent between computers, stored or logged).
   */
  | { action: 'add'; providerId: string; loginKey: string; methodId?: string; secret?: string }
  /** Explicit wizard intent. Older hosts reject this action instead of reusing a different account. */
  | {
      action: 'connect';
      providerId: SubscriptionProvider;
      target: 'default' | 'new';
      loginKey: string;
    }
  /**
   * 2026-11-13: sign in another account as a separate provider (the wizard's default). Older hosts
   * reject the action instead of adding the account to the built-in provider.
   * 2026-12-03: also accepted for multi-account plugin engines (with optional `methodId` / `secret`).
   */
  | { action: 'create'; providerId: string; loginKey: string; methodId?: string; secret?: string }
  /** 2026-11-13: move one account to another provider of the same kind, or out on its own (`target: null`). */
  | { action: 'place'; providerId: string; accountId: string; target: string | null }
  /** 2026-11-13: move every account of a provider into another provider of the same kind. */
  | { action: 'merge'; providerId: string; target: string }
  /** 2026-11-13: delete a provider Cindy created; its accounts stop being used (logins stay). */
  | { action: 'remove-provider'; providerId: string }
  | { action: 'login'; providerId: string; accountId: string; loginKey: string; methodId?: string; secret?: string }
  | { action: 'cancel'; providerId: string; loginKey: string }
  /**
   * 2026-11-24: move a signed-in Claude account onto a long-lived token (the official
   * `claude setup-token`, authorized in the browser on the executing computer), or take the token
   * away again. Older hosts reject both actions.
   */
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
      /** null clears the setting: unlimited concurrency. */
      limit?: number | null;
      weight?: number;
      /** null clears the custom display label and restores the default account identity. */
      label?: string | null;
    };

/**
 * Read-only: which pooled account an existing task runs on, for its usage display. Sent on the
 * account channel; older hosts reject the action and callers keep their original readers.
 */
export interface SubscriptionSessionAccountQuery {
  action: 'session';
  providerId: SubscriptionProvider;
  /** The task id on the executing computer. */
  sessionId?: string;
  /** The task's native Claude / Codex session id. */
  nativeSessionId?: string;
  /**
   * Optional (2026-11-12): the task model. Newer hosts then report whether the bound account can
   * take it right now (`blocked`); older hosts ignore it.
   */
  model?: string;
  /** Optional: the executor's old Codex connection id; can stand alone before a native session exists. */
  legacyProviderId?: string;
  /** Actual task source, resolved on the executing computer; echoed before a new controller acts. */
  routeProviderId?: string;
}
/**
 * Read-only (2026-11-28): whether a remote same-account plugin engine task's bound account can
 * take its model right now, or whether the executing computer can hand it to another account on
 * the next fresh start. Sent on the existing owner-only account channel; older hosts reject
 * plugin engine provider ids with INVALID_PARAMS and callers keep the previous no-handoff path.
 */
export interface PluginEngineSessionAccountQuery {
  action: 'session';
  providerId: string;
  /** The task id on the executing computer (absent on another computer). */
  sessionId?: string;
  /** The task's native ACP session id. */
  nativeSessionId?: string;
  /** The task model; when absent, account-wide blocks and engine-default quota still apply. */
  model?: string;
}
export interface PluginEngineSessionAccount {
  isDefault: boolean;
  /** 1-based pool position within the account's current provider; never carries identity or paths. */
  number: number;
  paused: boolean;
  status: SubscriptionAccountView['status'];
  /** The bound account cannot take the task model now (cooling, exhausted quota, or signed out). */
  blocked?: true;
  /** Whether the executing computer can select another account for this route and model right now. */
  switchAvailable?: boolean;
}
export type PluginEngineSessionAccountView =
  | { providerId: string; state: 'legacy' | 'unassigned' }
  | {
      providerId: string;
      state: 'unavailable';
      /** Present only when the bound account was removed from an active pool; reports replacement admission. */
      switchAvailable?: boolean;
    }
  | { providerId: string; state: 'bound'; account: PluginEngineSessionAccount };
export interface SubscriptionSessionAccount {
  /** Member bound by the OpenAI pool. Older hosts omit this field. */
  kind?: OpenAiGroupAccount['kind'];
  isDefault: boolean;
  /** 1-based pool position, shown as 「账号 N」 when the identity is unknown. */
  number: number;
  identity?: string;
  plan?: string;
  planTier?: string;
  planDisplayName?: string;
  planType?: string;
  paused: boolean;
  status: SubscriptionAccountView['status'];
  usage?: SubscriptionAccountUsage;
  /** Time of the last complete account usage read, in Unix milliseconds. */
  usageUpdatedAt?: number;
  /**
   * Only for a `model` query on a newer host: the bound account cannot take that model now
   * (remembered failure, exhausted trusted quota or signed out). Replacement admission is reported
   * separately by `switchAvailable`. Absent means usable or unknown; never set for paused accounts.
   */
  blocked?: true;
  /** For a blocked account, whether the executor can actually select another account, including concurrency and route grants. */
  switchAvailable?: boolean;
  /**
   * Local reads only (2026-11-14): the provider the bound account belongs to now, when that is not
   * the provider the task names (the account was split, moved or taken out). The task keeps
   * running on it; the composer uses it so the task's own source is not shown as disconnected.
   * Never sent to another computer.
   */
  ownerProviderId?: string;
}
export type SubscriptionSessionAccountView = (
  /** No pool, only the CLI default, or a pre-pool task: the provider's original readers apply. */
  | { providerId: SubscriptionProvider; state: 'legacy' }
  /** The pool picks an account on the task's next turn. */
  | { providerId: SubscriptionProvider; state: 'unassigned' }
  /** The bound account was removed or the provider disconnected; nothing else stands in. */
  | { providerId: SubscriptionProvider; state: 'unavailable' }
  | { providerId: SubscriptionProvider; state: 'bound'; account: SubscriptionSessionAccount }
) & {
  /** Explicit executor admission for handing an own-computer legacy task to the merged route. */
  replacementProviderId?: string;
  /** Confirms that the executor understood the task's actual provider rather than only its kind. */
  routeProviderId?: string;
};

const SESSION_ACCOUNT_STATUSES: ReadonlySet<unknown> = new Set([
  'ready',
  'signed-out',
  'unavailable',
  'limited',
]);
/** Validates a host reply; null when it is not a session-account view for this provider. */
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

/** Validates an executing host's plugin engine task-account reply; null when unrecognized. */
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

/** Accounts one provider pool can hold. */
export const MAX_SUBSCRIPTION_ACCOUNTS = 32;
export const DEFAULT_SUBSCRIPTION_ACCOUNT: SubscriptionAccountConfig = {
  id: 'default',
  paused: false,
  limit: 4,
  weight: 1,
};
/**
 * Before anything signs in, the host still lists the CLI default slot. Signed out, idle and with no
 * known identity it is not an account yet; a known identity that needs signing in again still is.
 */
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
/**
 * Shape check for a provider that may own subscription accounts (built-in, created or a legacy
 * Codex connection). The executing host still resolves it against its own records.
 */
export function isSubscriptionPoolProviderIdShape(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-]{1,40}$/.test(value);
}
/**
 * A plugin engine provider (2026-11-23): `acp-plugin:<plugin instance>:<engine id>`, or a provider
 * taken out of it (`…~<8 lowercase letters or digits>`). The executing host resolves it.
 */
export function isPluginEngineProviderIdShape(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 300
    && /^acp-plugin:[A-Za-z0-9._-]{1,200}:[a-z][a-z0-9-]{0,31}(?:~[a-z0-9]{8})?$/.test(value);
}
/** Any provider whose accounts the account channel manages. */
export function isAccountProviderIdShape(value: unknown): value is string {
  return isSubscriptionPoolProviderIdShape(value) || isPluginEngineProviderIdShape(value);
}
