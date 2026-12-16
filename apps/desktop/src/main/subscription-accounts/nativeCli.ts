import { getUserDataDir } from '../userDataPath.js';
import { prepareCodexAccountReadCatalog, prepareCodexNativeIsolationCatalog } from '../maker-host/codex-custom-context-catalog.js';
import {
  buildOfficialCodexConfigOverrideArgs,
  canUseTemporaryCodexHome,
  inspectCodexConfigExternalOverridesSync,
  prepareSanitizedCodexProbeHome,
  reportCodexExternalConfigOverrideOnce,
  type SanitizedCodexProbeHome,
} from '../maker-host/codexConfigIsolationCore.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { codexAccountDisplayKey, codexWorkspaceIdFromTokens, readChatgptIdTokenClaims } from '../maker-host/codex-auth-identity.js';
import { open } from 'node:fs/promises';
import { statSync, type Stats } from 'node:fs';
import { cleanProcessEnv, type AccountRateLimitsResponse, type AuthState } from '@cindy/maker-core';
import { getReadyBinaryPath } from '../agent-binaries/index.js';
import {
  refreshClaudeCliLoginStatus,
  readClaudeCliPlanUsage,
  removeClaudeCliLongLivedToken,
  runClaudeCliLogin,
  runClaudeCliLongLivedToken,
} from '../maker-host/claude-native-cli.desktop.js';
import { claudeCliPlanUsageStartedAt } from '../maker-host/claude-native-cli.js';
import type { ClaudeLongLivedTokenSource } from '@cindy/maker-core/claude-cli-login-status';
import { parseClaudeOAuthUsageResponse } from '../../shared/claudeSubscriptionUsage.js';
import { providerGroupCodexUsageFromReads } from '../provider-group/usage.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { AccountServiceUnreachableError, isAccountServiceUnreachable } from './accountServiceError.js';

export async function readLegacyCodexAccount(): Promise<AuthState> {
  const { desktopCodexAuthAdapter } = await import('../maker-host/auth-adapters.js');
  return desktopCodexAuthAdapter.readAccountPresentationState();
}

export async function loginLegacyCodexAccount(signal: AbortSignal): Promise<void> {
  const { desktopCodexAuthAdapter } = await import('../maker-host/auth-adapters.js');
  if (signal.aborted) throw new Error('login_cancelled');
  const cancel = () => desktopCodexAuthAdapter.cancelLogin();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const state = await desktopCodexAuthAdapter.triggerLogin({ mode: 'browser' });
    if (signal.aborted) throw new Error('login_cancelled');
    if (!state.authenticated || state.authSource !== 'oauth')
      throw new Error(state.errorReason ?? 'login_failed');
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function readLegacyCodexProviderAccount(providerId: string, directory: string) {
  const { codexAccountState } = await import('../maker-host/codex-account-auth.desktop.js');
  const state = codexAccountState(providerId);
  if (state.errorReason === 'provider_unavailable') throw new Error('Codex connection is not loaded');
  return state.authenticated ? readNativeAccount('openai', directory) : state;
}

export async function loginLegacyCodexProviderAccount(providerId: string, signal: AbortSignal): Promise<void> {
  const { loginCodexAccount, cancelCodexAccountLogin } = await import('../maker-host/codex-account-auth.desktop.js');
  if (signal.aborted) throw new Error('login_cancelled');
  const cancel = () => cancelCodexAccountLogin(providerId);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await loginCodexAccount(providerId, () => !signal.aborted);
    if (signal.aborted) throw new Error('login_cancelled');
    if (!result.ok) throw new Error(result.reason ?? 'login_failed');
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

const UNREACHABLE_CLI_ERROR = /time(?:d)?\s*out|timeout|network|connect|dns|unreachable|sending request|tls|certificate|proxy|offline/i;

function codexRequestError(error: unknown): Error {
  const message = typeof (error as { message?: unknown })?.message === 'string'
    ? (error as { message: string }).message : '';
  return UNREACHABLE_CLI_ERROR.test(message)
    ? new AccountServiceUnreachableError('Codex account request failed')
    : new Error('Codex account request failed');
}

function codexProfileEnv(directory: string): Record<string, string> {
  const env = { ...cleanProcessEnv() };
  const replaced = new Set([
    'CODEX_HOME',
    'CODEX_ACCESS_TOKEN',
    'CODEX_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_FEDERATION_RULE_ID',
    'OPENAI_IDENTITY_TOKEN_FILE',
    'OPENAI_WORKLOAD_IDENTITY_CONTEXT',
  ]);
  for (const key of Object.keys(env)) if (replaced.has(key.toUpperCase())) delete env[key];
  env.CODEX_HOME = directory;
  return env;
}

export type NativeAccountState = AuthState & {
  plan?: string; planTier?: string; planDisplayName?: string; planType?: string; loginExpiresAt?: string;
  longLivedToken?: { source: ClaudeLongLivedTokenSource; storedLogin?: boolean; version?: string };
};

const claudeConfigDir = (directory: string) => directory === path.join(homedir(), '.claude') ? undefined : directory;

export async function createNativeLongLivedToken(directory: string, signal: AbortSignal): Promise<void> {
  const result = await runClaudeCliLongLivedToken(signal, claudeConfigDir(directory));
  if (!result.ok) throw new Error(result.reason);
}

export async function removeNativeLongLivedToken(directory: string): Promise<void> {
  await removeClaudeCliLongLivedToken(claudeConfigDir(directory));
}

export async function readNativeAccount(
  provider: SubscriptionProvider,
  directory: string,
  options?: { force?: boolean; codexCanDispatch?: () => boolean | Promise<boolean> },
): Promise<NativeAccountState> {
  if (provider === 'anthropic') {
    const result = await refreshClaudeCliLoginStatus({
      configDir: directory === path.join(homedir(), '.claude') ? undefined : directory,
      ...(options?.force ? { force: true, requireFresh: true } : {}),
    });
    return {
      authenticated: result.loggedIn,
      identity: result.email,
      authSource: 'oauth',
      plan: result.subscriptionType,
      planTier: result.planTier,
      planDisplayName: result.planDisplayName,
      ...(result.loginExpiresAt ? { loginExpiresAt: result.loginExpiresAt } : {}),
      ...(result.loggedIn && result.longLivedToken
        ? {
            longLivedToken: {
              source: result.longLivedToken,
              ...(result.storedLogin !== undefined ? { storedLogin: result.storedLogin } : {}),
              ...(result.longLivedTokenVersion ? { version: result.longLivedTokenVersion } : {}),
            },
          }
        : {}),
    };
  }
  try {
    return parseNativeCodexAccount(await codexAccountRpc(directory, 'account/read', { refreshToken: false }, options?.codexCanDispatch));
  } catch (error) {
    if (error instanceof CodexAccountConnectionClosedError) {
      throw new AccountServiceUnreachableError('Codex account connection closed', { cause: error });
    }
    throw error;
  }
}

export async function readExistingLogin(provider: SubscriptionProvider, directory: string) {
  const auth = await readNativeAccount(provider, directory, { force: true });
  const identity = auth.identity?.trim();
  if (!auth.authenticated || !identity || identity.length > 320) return null;
  let accountKey: string | undefined;
  if (provider === 'openai') {
    const tokens = await readNativeCodexTokens(directory);
    if (!tokens.canDispatch()) return null;
    accountKey = codexAccountDisplayKey(identity, tokens.chatgptAccountId);
    if (!accountKey) return null;
  }
  return { login: { directory, identity, ...(accountKey ? { accountKey } : {}) },
    plan: auth.planDisplayName ?? auth.planType ?? auth.plan };
}

function parseNativeCodexAccount(value: unknown): AuthState & { plan?: string; planType?: string } {
  const result = value as {
    account?: { type?: string; email?: string; planType?: string } | null;
    requiresOpenaiAuth?: boolean;
  };
  return {
    authenticated: result.account?.type === 'chatgpt',
    identity: result.account?.email,
    plan: result.account?.planType,
    planType: result.account?.planType,
    authSource: 'oauth',
    ...(result.account === null && result.requiresOpenaiAuth === false
      ? { errorReason: 'codex_provider_managed_auth' }
      : {}),
  };
}

export async function readNativeCodexAccountAndRateLimits(
  directory: string,
  assertCurrent: () => void | Promise<void>,
) {
  await assertCurrent();
  const tokens = await readNativeCodexTokens(directory);
  const checkCredential = () => {
    if (!tokens.canDispatch()) throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
  };
  const canDispatch = async () => {
    await assertCurrent();
    return true;
  };
  const [account, response] = await runCodexAccountRpc(directory, [
    { method: 'account/read', params: { refreshToken: false } },
    { method: 'account/rateLimits/read', params: {}, checkPrevious: previous => {
      const auth = parseNativeCodexAccount(previous);
      if (!auth.authenticated || !auth.identity)
        throw new Error('PRECONDITION_FAILED: ChatGPT account changed');
    } },
  ], { canDispatch, checkCredential });
  await assertCurrent();
  checkCredential();
  const auth = parseNativeCodexAccount(account);
  return {
    identity: { email: auth.identity ?? null, accountId: tokens.chatgptAccountId },
    response: response as AccountRateLimitsResponse,
  };
}

export interface NativeAccountUsageRead {
  claudeUsage?: ReturnType<typeof parseClaudeOAuthUsageResponse>;
  probeStartedAt?: number;
  codexUsage?: ReturnType<typeof providerGroupCodexUsageFromReads>;
  codexCredits?: ReturnType<typeof codexCredits>;
  codexResetCreditExpiries?: number[];
  codexPlan?: string;
}

export async function readNativeAccountUsage(
  provider: SubscriptionProvider,
  directory: string,
): Promise<NativeAccountUsageRead> {
  if (provider === 'anthropic') {
    const usage = await readClaudeCliPlanUsage(
      directory === path.join(homedir(), '.claude') ? undefined : directory,
    );
    const probeStartedAt = claudeCliPlanUsageStartedAt(usage);
    const claudeUsage = usage ? parseClaudeOAuthUsageResponse(usage.rateLimits, Date.now()) : null;
    return {
      claudeUsage,
      ...(claudeUsage && probeStartedAt !== undefined ? { probeStartedAt } : {}),
    };
  }
  const rateLimits = await codexAccountRpc(directory, 'account/rateLimits/read', {}) as {
    rateLimits?: { planType?: unknown };
  } | null;
  return {
    codexUsage: providerGroupCodexUsageFromReads(null, rateLimits, Date.now()),
    codexCredits: codexCredits(rateLimits),
    codexResetCreditExpiries: codexResetCreditExpiries(rateLimits),
    codexPlan: typeof rateLimits?.rateLimits?.planType === 'string'
      ? rateLimits.rateLimits.planType.trim() || undefined : undefined,
  };
}

function codexResetCreditExpiries(raw: unknown): number[] {
  const credits = (raw as { rateLimitResetCredits?: { credits?: unknown } } | null)?.rateLimitResetCredits?.credits;
  if (!Array.isArray(credits)) return [];
  return credits.flatMap((credit) => {
    const { status, resetType, expiresAt } = (credit ?? {}) as Record<string, unknown>;
    return status === 'available' && resetType === 'codexRateLimits'
      && typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0
      ? [expiresAt * 1000] : [];
  }).sort((a, b) => a - b);
}

function codexCredits(raw: unknown) {
  const credits = (raw as { rateLimits?: { credits?: unknown } } | null)?.rateLimits?.credits;
  if (!credits || typeof credits !== 'object') return null;
  const { hasCredits, unlimited, balance } = credits as Record<string, unknown>;
  return typeof hasCredits === 'boolean'
    ? {
        hasCredits,
        unlimited: unlimited === true,
        balance: typeof balance === 'string' ? balance.slice(0, 64) : null,
      }
    : null;
}

const codexRefreshes = new Map<string, Promise<unknown>>();

export async function readNativeCodexTokens(directory: string, refresh = false) {
  if (refresh) {
    let pending = codexRefreshes.get(directory);
    if (!pending) {
      pending = codexAccountRpc(directory, 'account/read', { refreshToken: true });
      codexRefreshes.set(directory, pending);
    }
    try {
      await pending;
    } finally {
      if (codexRefreshes.get(directory) === pending) codexRefreshes.delete(directory);
    }
  }
  const tokens = await readCodexTokenFile(directory, false);
  if (!tokens.accessToken || tokens.chatgptAccountId === null) throw new Error('Codex account authentication bridge is unavailable');
  return { ...tokens, accessToken: tokens.accessToken, chatgptAccountId: tokens.chatgptAccountId };
}

export function readCodexWebTokens(directory: string) {
  return readCodexTokenFile(directory, true);
}

async function readCodexTokenFile(directory: string, webUsage: boolean) {
  const authPath = path.join(directory, 'auth.json');
  const file = await open(authPath, 'r');
  const sameFile = (a: Stats, b: Stats) =>
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs;
  try {
    const before = await file.stat();
    if (before.size > 1024 * 1024)
      throw new Error('Codex account authentication bridge is unavailable');
    const raw = JSON.parse(await file.readFile('utf8'));
    const after = await file.stat();
    const canDispatch = () => {
      try {
        return sameFile(after, statSync(authPath));
      } catch {
        return false;
      }
    };
    if (!sameFile(before, after) || !canDispatch())
      throw new Error('Codex account authentication bridge is unavailable');
    const hasApiKey = typeof raw.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim().length > 0;
    if (webUsage && (raw.auth_mode === 'apikey' || (raw.auth_mode == null && hasApiKey && !raw.tokens?.access_token))) {
      if (!hasApiKey) throw new Error('Codex account authentication bridge is unavailable');
      return { accessToken: null, chatgptAccountId: null, canDispatch };
    }
    if (typeof raw.tokens?.access_token !== 'string' || !raw.tokens.access_token)
      throw new Error('Codex account authentication bridge is unavailable');
    const jwtSource = typeof raw.tokens.id_token === 'string' && raw.tokens.id_token
      ? raw.tokens.id_token
      : raw.tokens.access_token;
    const claims = readChatgptIdTokenClaims(jwtSource);
    const identity = typeof claims?.email === 'string' && claims.email.trim().length > 0
      ? claims.email.trim()
      : undefined;
    return {
      accessToken: raw.tokens.access_token as string,
      chatgptAccountId: webUsage ? codexWorkspaceIdFromTokens(raw.tokens)
        : typeof raw.tokens.account_id === 'string' ? raw.tokens.account_id as string : null,
      identity,
      canDispatch,
    };
  } finally {
    await file.close();
  }
}

export function codexAccountRpc(
  directory: string,
  method: string,
  params: unknown,
  canDispatch?: () => boolean | Promise<boolean>,
  refreshId?: string,
  onIsolatedProbe?: (probeModelsCache: unknown) => void,
): Promise<unknown> {
  return runCodexAccountRpc(directory, [{ method, params }], { canDispatch, refreshId, onIsolatedProbe })
    .then(([result]) => result);
}

const CODEX_RPC_RETRY_DELAY_MS = 150;

class CodexAccountConnectionClosedError extends Error {
  constructor() {
    super('Codex account connection closed');
    this.name = 'CodexAccountConnectionClosedError';
  }
}

function isReadOnlyCodexAccountRpc(
  requests: ReadonlyArray<{ method: string; params: unknown }>,
): boolean {
  return requests.length > 0 && requests.every((request) => {
    if (request.method === 'account/rateLimits/read' || request.method === 'model/list') return true;
    if (request.method === 'account/read') {
      const params = request.params as { refreshToken?: unknown } | null | undefined;
      return params?.refreshToken !== true;
    }
    return false;
  });
}

let accountCatalogUnavailable = false;

async function accountReadCatalogArgs(): Promise<string[]> {
  try {
    const args = await prepareCodexAccountReadCatalog(getUserDataDir());
    if (accountCatalogUnavailable) desktopMakerLogger.info('Codex account read catalog available again');
    accountCatalogUnavailable = false;
    return args;
  } catch {
    if (!accountCatalogUnavailable) {
      desktopMakerLogger.warn('Codex account read falling back to the default catalog', {
        code: 'ACCOUNT_CATALOG_UNAVAILABLE',
      });
    }
    accountCatalogUnavailable = true;
    return [];
  }
}

async function runCodexAccountRpcOnce(
  binary: string,
  directory: string,
  requests: ReadonlyArray<{ method: string; params: unknown; checkPrevious?: (result: unknown) => void }>,
  { canDispatch, refreshId, checkCredential, onIsolatedProbe }: {
    canDispatch?: () => boolean | Promise<boolean>;
    refreshId?: string;
    checkCredential?: () => void;
    onIsolatedProbe?: (probeModelsCache: unknown) => void;
  },
  attempt: number,
  willRetryOnClose: boolean,
): Promise<unknown[]> {
  const args = ['app-server'];
  const accountOnly = requests.length > 0 && requests.every(request => request.method === 'account/rateLimits/read'
    || (request.method === 'account/read' && (request.params as { refreshToken?: unknown } | null)?.refreshToken === false));
  const readOnly = isReadOnlyCodexAccountRpc(requests);
  const overrides = inspectCodexConfigExternalOverridesSync(directory, { userDataDir: getUserDataDir() });
  reportCodexExternalConfigOverrideOnce('subscription-native-cli', directory, overrides, (message, fields) => {
    desktopMakerLogger.warn(message, fields);
  });
  let probeHome: SanitizedCodexProbeHome | undefined;
  let effectiveDirectory = directory;
  if (overrides.hasExternalOverride) {
    if (readOnly && canUseTemporaryCodexHome(overrides)) {
      probeHome = await prepareSanitizedCodexProbeHome(directory, { overrides, userDataDir: getUserDataDir() });
      effectiveDirectory = probeHome.codexHome;
    } else {
      args.push(...buildOfficialCodexConfigOverrideArgs(overrides));
    }
  }
  if (accountOnly) {
    args.push('--disable', 'plugins', '--disable', 'remote_plugin');
  }
  const isolatedModelList = !probeHome && overrides.hasExternalOverride
    && requests.some(request => request.method === 'model/list');
  if (isolatedModelList) {
    try {
      const catalog = await prepareCodexNativeIsolationCatalog({
        binaryPath: binary, codexHome: directory, outputCodexHome: getUserDataDir(),
      });
      args.push(...catalog.extraArgs);
    } catch (cause) {
      throw new AccountServiceUnreachableError('Codex model catalog unavailable', { cause });
    }
  } else if (!probeHome && overrides.externalModelCatalog) {
    const catalogArgs = await accountReadCatalogArgs();
    if (!catalogArgs.length) throw new AccountServiceUnreachableError('Codex account catalog unavailable');
    args.push(...catalogArgs);
  } else if (accountOnly && attempt === 1) {
    args.push(...await accountReadCatalogArgs());
  }
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: homedir(),
      env: codexProfileEnv(effectiveDirectory),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    if (refreshId) desktopMakerLogger.debug('Codex model/list probe started', { refreshId, pid: child.pid, attempt });
    let settled = false;
    let buffer = '';
    const results: unknown[] = [];
    let expectedId: number | undefined = 1;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (!probeHome && !isolatedModelList) {
        if (error) reject(error);
        else resolve(results);
        return;
      }
      const activeProbe = probeHome;
      void (async () => {
        try {
          if (!error && onIsolatedProbe) {
            onIsolatedProbe(activeProbe ? await activeProbe.readModelsCache() : null);
          }
        } finally {
          await activeProbe?.cleanup();
        }
      })().then(
        () => {
          if (error) reject(error);
          else resolve(results);
        },
        (cleanupError) => reject(error ?? cleanupError),
      );
    };
    const startTimeout = () => setTimeout(
      () => finish(new AccountServiceUnreachableError('Codex account read timed out')), 15_000);
    let timer = startTimeout();
    const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
    const dispatch = async () => {
      try {
        const request = requests[results.length];
        request.checkPrevious?.(results.at(-1));
        if (canDispatch) {
          const allowed = canDispatch();
          if (!(typeof allowed === 'boolean' ? allowed : await allowed))
            return finish(new Error('Codex account changed before dispatch'));
        }
        if (!settled) {
          checkCredential?.();
          expectedId = results.length + 2;
          send({ id: expectedId, method: request.method, params: request.params });
        }
      } catch {
        finish(new Error('Codex account changed before dispatch'));
      }
    };
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      desktopMakerLogger.warn('Codex account app-server stdin closed unexpectedly', {
        methods: requests.map((request) => request.method),
        completed: results.length,
        code: error?.code ?? null,
        attempt,
        willRetry: willRetryOnClose,
      });
      finish(new CodexAccountConnectionClosedError());
    });
    child.on('error', () => finish(new Error('Codex CLI unavailable')));
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      desktopMakerLogger.warn('Codex account app-server exited before completing RPC', {
        methods: requests.map((request) => request.method),
        completed: results.length,
        exitCode: code,
        signal,
        attempt,
        willRetry: willRetryOnClose,
      });
      finish(new CodexAccountConnectionClosedError());
    });
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 1_048_576) return finish(new Error('Codex account response too large'));
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: { id?: number; error?: unknown; result?: unknown };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.error) return finish(codexRequestError(message.error));
        if (expectedId === undefined || message.id !== expectedId) continue;
        expectedId = undefined;
        if (message.id === 1) {
          send({ method: 'initialized', params: {} });
          void dispatch();
        } else {
          results.push(message.result);
          if (results.length === requests.length) finish();
          else {
            clearTimeout(timer);
            timer = startTimeout();
            void dispatch();
          }
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'cindy', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

function runCodexAccountRpc(
  directory: string,
  requests: ReadonlyArray<{ method: string; params: unknown; checkPrevious?: (result: unknown) => void }>,
  options: {
    canDispatch?: () => boolean | Promise<boolean>;
    refreshId?: string;
    checkCredential?: () => void;
    onIsolatedProbe?: (probeModelsCache: unknown) => void;
  },
): Promise<unknown[]> {
  const binary = getReadyBinaryPath('codex');
  if (!binary) return Promise.reject(new Error('Codex CLI unavailable'));
  const retryable = isReadOnlyCodexAccountRpc(requests);
  const firstAttempt = runCodexAccountRpcOnce(binary, directory, requests, options, 1, retryable);
  if (!retryable) return firstAttempt;
  return firstAttempt.catch(async (error) => {
    if (!(error instanceof CodexAccountConnectionClosedError)) throw error;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CODEX_RPC_RETRY_DELAY_MS);
      timer.unref?.();
    });
    try {
      if (options.canDispatch) {
        const allowed = options.canDispatch();
        if (!(typeof allowed === 'boolean' ? allowed : await allowed)) {
          throw new Error('Codex account changed before dispatch');
        }
      }
      options.checkCredential?.();
    } catch {
      throw new Error('Codex account changed before dispatch');
    }
    const retryBinary = getReadyBinaryPath('codex');
    if (!retryBinary) throw new Error('Codex CLI unavailable');
    return runCodexAccountRpcOnce(retryBinary, directory, requests, options, 2, false);
  });
}

export async function loginNativeAccount(
  provider: SubscriptionProvider,
  directory: string,
  signal: AbortSignal,
  options?: { renew?: boolean; expectedEmail?: string },
): Promise<void> {
  if (provider === 'anthropic') {
    const result = await runClaudeCliLogin(
      signal,
      directory === path.join(homedir(), '.claude') ? undefined : directory,
      options,
    );
    if (!result.ok) throw new Error(result.reason);
    return;
  }
  const binary = getReadyBinaryPath('codex');
  if (!binary) throw new Error('Codex CLI unavailable');
  if (signal.aborted) throw new Error('login_cancelled');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, ['login'], {
      cwd: homedir(),
      env: codexProfileEnv(directory),
      stdio: 'ignore',
      windowsHide: true,
    });
    const stop = () => child.kill();
    const timer = setTimeout(stop, 5 * 60_000);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    };
    child.once('error', () => {
      cleanup();
      reject(new Error('Codex CLI unavailable'));
    });
    child.once('close', (code) => {
      cleanup();
      if (signal.aborted) reject(new Error('login_cancelled'));
      else if (code !== 0) reject(new Error('login_failed'));
      else resolve();
    });
  });
  let state: Awaited<ReturnType<typeof readNativeAccount>>;
  try {
    state = await readNativeAccount(provider, directory);
  } catch (error) {
    if (isAccountServiceUnreachable(error)) return;
    throw error;
  }
  if (!state.authenticated)
    throw new Error(
      state.errorReason === 'codex_provider_managed_auth'
        ? 'codex_provider_managed_auth'
        : 'not_a_subscription',
    );
}
