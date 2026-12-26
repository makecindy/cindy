import { getUserDataDir } from '../userDataPath.js';
import {
  prepareCodexAccountReadCatalog,
  prepareCodexNativeIsolationCatalog,
  type CodexModelCatalog,
} from '../maker-host/codex-custom-context-catalog.js';
import {
  buildOfficialCodexConfigOverrideArgs,
  inspectCodexConfigExternalOverridesSync,
  reportCodexExternalConfigOverrideOnce,
} from '../maker-host/codexConfigIsolationCore.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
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
import { AccountServiceUnreachableError, CodexAccountReadClosedError, isAccountServiceUnreachable } from './accountServiceError.js';
import { codexResetCreditExpiries } from './codexResetCredits.js';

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

function logCodexFailure(reason: string): void {
  desktopMakerLogger.warn('Codex subscription account operation failed', { reason });
}

function codexFailure(reason: string, connectionClosed = false): Error {
  logCodexFailure(reason);
  if (reason === 'codex_unreachable') return new AccountServiceUnreachableError('Codex account request failed');
  return connectionClosed ? new CodexAccountConnectionClosedError(reason) : new Error(reason);
}

function classifyCodexDiagnostic(message: string): string | undefined {
  if (/error loading config|failed to (?:load|parse|read) (?:codex )?config|invalid (?:codex )?config|toml parse error/i.test(message))
    return 'codex_config_invalid';
  if (/\b(?:auth_mode\s*[:=]\s*["']?apikey|api[ _-]?key (?:authentication|mode|login)|requires chatgpt (?:login|authentication))\b/i.test(message))
    return 'codex_auth_mode_apikey';
  if (UNREACHABLE_CLI_ERROR.test(message)) return 'codex_unreachable';
  return undefined;
}

function collectCodexDiagnostic(stderr: NodeJS.ReadableStream): () => string | undefined {
  let reason: string | undefined;
  let tail = '';
  stderr.on('data', (chunk: Buffer) => {
    const text = tail + chunk.subarray(0, 8192).toString('utf8');
    const detected = classifyCodexDiagnostic(text);
    if (detected && (!reason || reason === 'codex_unreachable')) reason = detected;
    tail = chunk.length <= 8192 ? text.slice(-160) : chunk.subarray(-160).toString('utf8');
  });
  return () => reason;
}

function codexRequestError(error: unknown): Error {
  const message = typeof (error as { message?: unknown })?.message === 'string'
    ? (error as { message: string }).message : '';
  return codexFailure(classifyCodexDiagnostic(message) ?? 'codex_rpc_error');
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
    const state = parseNativeCodexAccount(await codexAccountRpc(directory, 'account/read', { refreshToken: false }, options?.codexCanDispatch));
    if (state.errorReason === 'codex_auth_mode_apikey') logCodexFailure(state.errorReason);
    return state;
  } catch (error) {
    if (error instanceof CodexAccountConnectionClosedError) throw new CodexAccountReadClosedError(error.reason);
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
      : result.account?.type === 'apiKey' ? { errorReason: 'codex_auth_mode_apikey' } : {}),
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
  onIsolatedProbe?: (modelCatalog: CodexModelCatalog) => void,
): Promise<unknown> {
  return runCodexAccountRpc(directory, [{ method, params }], { canDispatch, refreshId, onIsolatedProbe })
    .then(([result]) => result);
}

const CODEX_RPC_RETRY_DELAY_MS = 150;
const CODEX_ACCOUNT_EXIT_GRACE_MS = 1_500;
const CODEX_ACCOUNT_KILL_CONFIRM_MS = 500;
const CODEX_ACCOUNT_TASKKILL_TIMEOUT_MS = 5_000;
const CODEX_ACCOUNT_RPC_BASE_ARGS = ['app-server', '--disable', 'plugins', '--disable', 'remote_plugin'] as const;
let warnedAboutUnconfirmedExit = false;

function hasCodexChildExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function terminateCodexRpcProcess(
  child: ChildProcessWithoutNullStreams,
  canFallback: () => boolean = () => true,
): void {
  if (hasCodexChildExited(child)) return;
  const fallbackKill = () => {
    if (hasCodexChildExited(child) || !canFallback()) return;
    try { child.kill(); } catch { }
  };
  if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      const killer = execFile(
        'taskkill',
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: CODEX_ACCOUNT_TASKKILL_TIMEOUT_MS },
        (error) => {
          if (error) fallbackKill();
        },
      );
      killer.unref?.();
      return;
    } catch {
    }
  }
  fallbackKill();
}

function closeWindowsAccountProbe(child: ChildProcessWithoutNullStreams): void {
  if (hasCodexChildExited(child)) return;
  let finalized = false;
  const releaseUnconfirmedProbe = () => {
    if (finalized || hasCodexChildExited(child)) return;
    finalized = true;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    if (!warnedAboutUnconfirmedExit) {
      warnedAboutUnconfirmedExit = true;
      desktopMakerLogger.warn('Codex account probe exit was not confirmed after termination');
    }
  };
  let timer = setTimeout(() => {
    if (finalized || hasCodexChildExited(child)) return;
    timer = setTimeout(releaseUnconfirmedProbe, CODEX_ACCOUNT_KILL_CONFIRM_MS);
    timer.unref();
    terminateCodexRpcProcess(child, () => !finalized);
  }, CODEX_ACCOUNT_EXIT_GRACE_MS);
  timer.unref();
  const cancelFallback = () => {
    finalized = true;
    clearTimeout(timer);
  };
  child.once('exit', cancelFallback);
  child.once('close', cancelFallback);
  child.stdout.once('error', () => child.stdout.destroy());
  child.stderr.once('error', () => child.stderr.destroy());
  try { child.stdin.end(); } catch { }
}

class CodexAccountConnectionClosedError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'CodexAccountConnectionClosedError';
  }
}

function isRetryableCodexAccountRpc(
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
    onIsolatedProbe?: (modelCatalog: CodexModelCatalog) => void;
  },
  attempt: number,
  willRetryOnClose: boolean,
): Promise<unknown[]> {
  const args: string[] = [...CODEX_ACCOUNT_RPC_BASE_ARGS];
  const accountOnly = requests.length > 0 && requests.every(request => request.method === 'account/rateLimits/read'
    || (request.method === 'account/read' && (request.params as { refreshToken?: unknown } | null)?.refreshToken === false));
  const readOnly = isRetryableCodexAccountRpc(requests);
  const overrides = inspectCodexConfigExternalOverridesSync(directory, {
    userDataDir: getUserDataDir(),
    diagnosticScope: 'subscription-native-cli',
    warn: (message, fields) => desktopMakerLogger.warn(message, fields),
  });
  reportCodexExternalConfigOverrideOnce('subscription-native-cli', directory, overrides, (message, fields) => {
    desktopMakerLogger.warn(message, fields);
  });
  args.push(...buildOfficialCodexConfigOverrideArgs(overrides));
  let isolatedCatalog: CodexModelCatalog | undefined;
  const isolatedModelList = overrides.hasExternalOverride
    && requests.some(request => request.method === 'model/list');
  if (isolatedModelList) {
    try {
      const catalog = await prepareCodexNativeIsolationCatalog({
        binaryPath: binary, codexHome: directory, outputCodexHome: getUserDataDir(),
      });
      isolatedCatalog = catalog.modelCatalog;
      args.push(...catalog.extraArgs);
    } catch (cause) {
      throw new AccountServiceUnreachableError('Codex model catalog unavailable', { cause });
    }
  } else if (overrides.externalModelCatalog) {
    const catalogArgs = await accountReadCatalogArgs();
    if (!catalogArgs.length) throw new AccountServiceUnreachableError('Codex account catalog unavailable');
    args.push(...catalogArgs);
  } else if (accountOnly && attempt === 1) {
    args.push(...await accountReadCatalogArgs());
  }
  const response = await new Promise<unknown[]>((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: homedir(),
      env: codexProfileEnv(directory),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const diagnostic = collectCodexDiagnostic(child.stderr);
    if (refreshId) desktopMakerLogger.debug('Codex model/list probe started', { refreshId, pid: child.pid, attempt });
    let settled = false;
    let buffer = '';
    const results: unknown[] = [];
    let expectedId: number | undefined = 1;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error && readOnly && process.platform === 'win32') closeWindowsAccountProbe(child);
      else terminateCodexRpcProcess(child);
      if (error) reject(error);
      else resolve(results);
    };
    const startTimeout = () => setTimeout(
      () => {
        logCodexFailure('codex_unreachable');
        finish(new AccountServiceUnreachableError('Codex account read timed out'));
      }, 15_000);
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
    const finishClosed = () => {
      const reason = diagnostic() ?? 'codex_cli_exited';
      if (willRetryOnClose) {
        logCodexFailure(reason);
        finish(new CodexAccountConnectionClosedError(reason));
      } else {
        finish(codexFailure(reason, true));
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
      finishClosed();
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (!settled) finish(codexFailure(error.code === 'ENOENT' ? 'codex_binary_missing' : 'codex_cli_exited'));
    });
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
      finishClosed();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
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
        if (expectedId === undefined || message.id !== expectedId) continue;
        if (message.error) return finish(codexRequestError(message.error));
        expectedId = undefined;
        if (message.id === 1) {
          send({ method: 'initialized', params: {} });
          void dispatch();
        } else {
          results.push(message.result);
          if (results.length === requests.length) return finish();
          clearTimeout(timer);
          timer = startTimeout();
          void dispatch();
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
  if (isolatedCatalog) onIsolatedProbe?.(isolatedCatalog);
  return response;
}

function runCodexAccountRpc(
  directory: string,
  requests: ReadonlyArray<{ method: string; params: unknown; checkPrevious?: (result: unknown) => void }>,
  options: {
    canDispatch?: () => boolean | Promise<boolean>;
    refreshId?: string;
    checkCredential?: () => void;
    onIsolatedProbe?: (modelCatalog: CodexModelCatalog) => void;
  },
): Promise<unknown[]> {
  const binary = getReadyBinaryPath('codex');
  if (!binary) return Promise.reject(codexFailure('codex_binary_missing'));
  const retryable = isRetryableCodexAccountRpc(requests);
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
    if (!retryBinary) throw codexFailure('codex_binary_missing');
    try {
      return await runCodexAccountRpcOnce(retryBinary, directory, requests, options, 2, false);
    } catch (retryError) {
      if (retryError instanceof Error && retryError.message === 'codex_cli_exited'
        && error.reason !== 'codex_cli_exited')
        throw codexFailure(error.reason, retryError instanceof CodexAccountConnectionClosedError);
      throw retryError;
    }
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
  if (!binary) throw codexFailure('codex_binary_missing');
  if (signal.aborted) throw new Error('login_cancelled');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, ['login'], {
      cwd: homedir(),
      env: codexProfileEnv(directory),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const diagnostic = collectCodexDiagnostic(child.stderr);
    const stop = () => child.kill();
    const timer = setTimeout(stop, 5 * 60_000);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(signal.aborted ? new Error('login_cancelled')
        : codexFailure(error.code === 'ENOENT' ? 'codex_binary_missing' : 'codex_cli_exited'));
    });
    child.once('close', (code) => {
      cleanup();
      if (signal.aborted) reject(new Error('login_cancelled'));
      else if (code !== 0) reject(codexFailure(diagnostic() ?? 'login_failed'));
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
      state.errorReason === 'codex_provider_managed_auth' || state.errorReason === 'codex_auth_mode_apikey'
        ? state.errorReason
        : 'not_a_subscription',
    );
}
