import { assertNativeLogin } from '../stage5CredentialsCore.js';
import { cloudCliAuthorization } from '../host-settings/managementCliAuthorization.js';
import { cloudManagementExecution } from '../host-settings/managementCalls.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

import { cleanProcessEnv } from '@cindy/maker-core';
import { claudeLongLivedTokenFile } from '@cindy/maker-core/claude-cli-login-status';
import {
  CINDY_CLI_PROXY_BRIDGE_ENV_KEY,
  hasProxyEnvConfig,
  parseOutboundProxyUrl,
} from '@cindy/anthropic-compat-proxy';

import { createLogger } from '../logger.js';
import { ensureCliProxyBridge } from './cli-proxy-bridge.js';
import {
  removeClaudeLongLivedToken,
  replaceClaudeLongLivedToken,
  type PendingClaudeLongLivedToken,
} from './claude-long-lived-token.js';
import { runClaudeSetupToken, type SpawnSetupTokenTerminal } from './claude-setup-token.js';
import {
  isClaudeCliLoginStatusFresh,
  isSameClaudeCliLoginStatus,
  peekClaudeCliLoginStatus,
  peekClaudeCliLoginStatusRevision,
  publishClaudeCliLoginStatus,
  resetClaudeCliLoginStatusForTest,
  setClaudeCliLoginStatusListenerErrorHandler,
  type ClaudeCliLoginStatus,
} from './claude-native-cli-status.js';

export {
  onClaudeCliLoginStatusChange,
  peekClaudeCliLoginStatus,
  type ClaudeCliLoginStatus,
} from './claude-native-cli-status.js';


export interface ClaudeCliPlanUsage {
  rateLimits: unknown;
  subscriptionType?: string;
}

const planUsageStartedAt = new WeakMap<ClaudeCliPlanUsage, number>();

export function claudeCliPlanUsageStartedAt(usage: ClaudeCliPlanUsage | null | undefined): number | undefined {
  return usage ? planUsageStartedAt.get(usage) : undefined;
}

export type ClaudeCliLoginResult =
  | { ok: true; status: ClaudeCliLoginStatus }
  | {
      ok: false;
      reason: 'login_cancelled' | 'timeout' | 'local_unavailable' | 'login_failed' | 'not_a_subscription' | 'account_mismatch';
    };
export type ClaudeCliLongLivedTokenResult =
  | { ok: true; status: ClaudeCliLoginStatus }
  | {
      ok: false;
      reason: 'login_cancelled' | 'timeout' | 'local_unavailable' | 'login_failed' | 'not_signed_in'
        | 'token_not_permitted' | 'token_unsupported';
    };

export const CLAUDE_LOGIN_CLI_ENV = 'CINDY_CLAUDE_LOGIN_CLI';
export const CLAUDE_LOGIN_ARGS_ENV = 'CINDY_CLAUDE_LOGIN_ARGS';
export const CLAUDE_LOGIN_CANCELLED_EXIT_CODE = 130;
const WINDOWS_LOGIN_STOP_GRACE_MS = 5_000;

const WINDOWS_LOGIN_SUPERVISOR = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  `$p = Start-Process -FilePath $env:${CLAUDE_LOGIN_CLI_ENV} -ArgumentList $env:${CLAUDE_LOGIN_ARGS_ENV} -WindowStyle Normal -PassThru`,
  '$null = $p.Handle',
  '$in = [Console]::OpenStandardInput()',
  '$buf = New-Object byte[] 1',
  '$read = $in.ReadAsync($buf, 0, 1)',
  'while (-not $p.HasExited) {',
  '  if ($read.IsCompleted) {',
  '    try { $p.Kill() } catch {}',
  '    $p.WaitForExit(5000) | Out-Null',
  `    exit ${CLAUDE_LOGIN_CANCELLED_EXIT_CODE}`,
  '  }',
  '  Start-Sleep -Milliseconds 100',
  '}',
  'exit $p.ExitCode',
].join('\n');

export function quoteWindowsCommandLineArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let quoted = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    quoted += ch === '"' ? '\\'.repeat(backslashes * 2 + 1) : '\\'.repeat(backslashes);
    quoted += ch;
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

function buildWindowsVisibleConsoleSpawn(
  binary: string,
  args: string[],
  systemRoot: string = process.env.SystemRoot ?? 'C:\\Windows',
): { file: string; args: string[]; env: Record<string, string> } {
  return {
    file: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(WINDOWS_LOGIN_SUPERVISOR, 'utf16le').toString('base64'),
    ],
    env: {
      [CLAUDE_LOGIN_CLI_ENV]: binary,
      [CLAUDE_LOGIN_ARGS_ENV]: args.map(quoteWindowsCommandLineArg).join(' '),
    },
  };
}

export function createClaudeNativeCli(ports: {
  binaryPath(): string | null;
  resolveOutboundProxy(url: string): string | null | undefined | Promise<string | null | undefined>;
  readStatus(options: { binary: string; env: NodeJS.ProcessEnv; timeoutMs: number; oauthTokenFile?: string }): Promise<ClaudeCliLoginStatus | null>;
  spawnTerminal?: SpawnSetupTokenTerminal;
}) {
const log = createLogger('claude-native-cli');
setClaudeCliLoginStatusListenerErrorHandler((err) => {
  log.warn('claude cli status listener failed', { error: String(err) });
});

const STATUS_TIMEOUT_MS = 10_000;
const STATUS_FAILURE_BACKOFF_MS = 30_000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const ANTHROPIC_API_ORIGIN = 'https://api.anthropic.com';

const LOOPBACK_NO_PROXY = 'localhost,127.0.0.1,::1';

async function claudeCliNetworkEnv(): Promise<Record<string, string>> {
  const fromEnv = hasProxyEnvConfig();
  let raw: string | null | undefined = null;
  try {
    raw = await ports.resolveOutboundProxy(ANTHROPIC_API_ORIGIN);
  } catch (err) {
    log.debug('proxy resolution failed; CLI connects directly', {
      message: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
  const target = parseOutboundProxyUrl(raw);
  if (!raw || !target) return {};
  if (fromEnv && target.kind === 'http') return {};
  let bridge: string;
  try {
    bridge = await ensureCliProxyBridge(ports.resolveOutboundProxy);
  } catch {
    return {};
  }
  const noProxy: Record<string, string> = fromEnv ? {} : { NO_PROXY: LOOPBACK_NO_PROXY, no_proxy: LOOPBACK_NO_PROXY };
  return {
    HTTPS_PROXY: bridge,
    https_proxy: bridge,
    [CINDY_CLI_PROXY_BRIDGE_ENV_KEY]: bridge,
    ...noProxy,
  };
}

function cliBinaryPath(): string | null {
  return ports.binaryPath();
}

async function cliEnv(options: { network: boolean; configDir?: string }): Promise<NodeJS.ProcessEnv> {
  return {
    ...cleanProcessEnv(),
    ...(options.network ? await claudeCliNetworkEnv() : {}),
    ...(options.configDir ? { CLAUDE_CONFIG_DIR: options.configDir } : {}),
  };
}

function runCli(
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    cloudLogin?: boolean;
    assertCurrent?: () => void;
    visibleConsole?: boolean;
  },
): Promise<{ code: number | null; stdout: string; stderr: string; reason?: 'timeout' | 'cancelled' }> {
  const binary = cliBinaryPath();
  if (!binary) return Promise.reject(new Error('claude cli unavailable'));
  const visibleConsole = options.visibleConsole === true && !options.cloudLogin && process.platform === 'win32';
  return new Promise((resolve, reject) => {
    try {
      options.signal?.throwIfAborted();
      options.assertCurrent?.();
    } catch {
      resolve({ code: null, stdout: '', stderr: '', reason: 'cancelled' });
      return;
    }
    let child: ChildProcess;
    try {
      if (visibleConsole) {
        const launch = buildWindowsVisibleConsoleSpawn(binary, args);
        child = spawn(launch.file, launch.args, {
          env: { ...options.env, ...launch.env },
          stdio: ['pipe', 'ignore', 'ignore'],
          windowsHide: true,
        });
      } else {
        child = spawn(binary, args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      }
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let reason: 'timeout' | 'cancelled' | undefined;
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const stop = (why: 'timeout' | 'cancelled') => {
      if (reason) return;
      reason = why;
      if (!visibleConsole) {
        child.kill();
        return;
      }
      child.stdin?.end();
      forceStop = setTimeout(() => child.kill(), WINDOWS_LOGIN_STOP_GRACE_MS);
    };
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
    const onAbort = () => stop('cancelled');
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    const present = options.cloudLogin ? cloudCliAuthorization((line) => { options.assertCurrent?.(); child.stdin?.write(line); }) : undefined;
    child.stdin?.on('error', () => stop('cancelled'));
    child.stdout?.on('data', (chunk: Buffer) => {
      if (present && !options.signal?.aborted) {
        try {
          options.assertCurrent?.();
          void present(chunk.toString('utf8')).catch(() => stop('cancelled'));
        } catch { stop('cancelled'); }
      }
      stdout = (stdout + chunk.toString('utf8')).slice(-65_536);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      clearTimeout(forceStop);
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(forceStop);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, ...(reason ? { reason } : {}) });
    });
  });
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}



let statusInflight: Promise<ClaudeCliLoginStatus> | null = null;
let lastStatusFailureAt: number | null = null;
const profileStatuses = new Map<string, { value?: ClaudeCliLoginStatus; at: number; revision: number; flight?: Promise<ClaudeCliLoginStatus> }>();

function readProfileStatus(configDir: string, force = false): Promise<ClaudeCliLoginStatus> {
  const entry = profileStatuses.get(configDir) ?? { at: 0, revision: 0 };
  profileStatuses.set(configDir, entry);
  if (entry.flight) return force
    ? entry.flight.catch(() => {}).then(() => readProfileStatus(configDir, true))
    : entry.flight;
  if (!force && entry.value && Date.now() - entry.at < STATUS_FAILURE_BACKOFF_MS) return Promise.resolve(entry.value);
  const flight = (async () => {
    const binary = cliBinaryPath();
    if (!binary) throw new Error('claude cli unavailable');
    const oauthTokenFile = claudeLongLivedTokenFile(configDir);
    const status = await ports.readStatus({
      binary, env: await cliEnv({ network: false, configDir }), timeoutMs: STATUS_TIMEOUT_MS,
      ...(oauthTokenFile ? { oauthTokenFile } : {}),
    });
    if (!status) throw new Error('claude auth status unavailable');
    if (!isSameClaudeCliLoginStatus(entry.value ?? null, status)) entry.revision += 1;
    entry.value = status;
    entry.at = Date.now();
    return status;
  })();
  entry.flight = flight;
  void flight.finally(() => { if (entry.flight === flight) entry.flight = undefined; }).catch(() => {});
  return flight;
}

function statusFallback(): ClaudeCliLoginStatus {
  return peekClaudeCliLoginStatus() ?? { loggedIn: false };
}

function refreshClaudeCliLoginStatus(options?: {
  force?: boolean;
  configDir?: string;
  requireFresh?: boolean;
  canProbe?: () => boolean;
}): Promise<ClaudeCliLoginStatus> {
  if (options?.requireFresh) options = { ...options, force: true };
  if (options?.configDir) return readProfileStatus(options.configDir, options.force);
  if (statusInflight) return options?.force
    ? statusInflight.catch(() => {}).then(() => refreshClaudeCliLoginStatus(options))
    : statusInflight;
  if (options?.canProbe && !options.canProbe()) return Promise.resolve(statusFallback());
  if (!cliBinaryPath()) return options?.requireFresh
    ? Promise.reject(new Error('claude cli unavailable'))
    : Promise.resolve(statusFallback());
  if (
    options?.force !== true &&
    lastStatusFailureAt !== null &&
    Date.now() - lastStatusFailureAt < STATUS_FAILURE_BACKOFF_MS
  ) {
    return Promise.resolve(statusFallback());
  }
  const flight = (async () => {
    try {
      const oauthTokenFile = claudeLongLivedTokenFile();
      const env = await cliEnv({ network: false });
      if (options?.canProbe && !options.canProbe()) return statusFallback();
      const status = await ports.readStatus({
        binary: cliBinaryPath()!,
        env,
        timeoutMs: STATUS_TIMEOUT_MS,
        ...(oauthTokenFile ? { oauthTokenFile } : {}),
      });
        if (!status) {
        lastStatusFailureAt = Date.now();
        log.warn('claude auth status returned an unexpected payload');
        return statusFallback();
      }
      lastStatusFailureAt = null;
      publishClaudeCliLoginStatus(status);
      return status;
    } catch (err) {
      lastStatusFailureAt = Date.now();
      log.warn('claude auth status failed', { error: err instanceof Error ? err.message : String(err) });
      return statusFallback();
    }
  })();
  statusInflight = flight;
  void flight.finally(() => {
    if (statusInflight === flight) statusInflight = null;
  });
  return options?.requireFresh ? flight.then(status => {
    if (lastStatusFailureAt !== null) throw new Error('claude auth status unavailable');
    return status;
  }) : flight;
}

async function readClaudeCliLoginStatus(options?: {
  maxAgeMs?: number;
  staleWhileRevalidate?: boolean;
  force?: boolean;
  configDir?: string;
  canProbe?: () => boolean;
}): Promise<ClaudeCliLoginStatus> {
  if (options?.configDir) return readProfileStatus(options.configDir, options.force);
  const cached = peekClaudeCliLoginStatus();
  if (options?.force !== true && cached && isClaudeCliLoginStatusFresh(options?.maxAgeMs ?? Number.POSITIVE_INFINITY)) {
    return cached;
  }
  if (options?.staleWhileRevalidate === true && options?.force !== true) {
    void refreshClaudeCliLoginStatus(options.canProbe ? { canProbe: options.canProbe } : undefined);
    return statusFallback();
  }
  return refreshClaudeCliLoginStatus(
    options?.force || options?.canProbe
      ? { ...(options.force ? { force: true } : {}), ...(options.canProbe ? { canProbe: options.canProbe } : {}) }
      : undefined,
  );
}

const PLAN_USAGE_TIMEOUT_MS = 20_000;
const PLAN_USAGE_EXIT_GRACE_MS = 25_000;
const PLAN_USAGE_FORCE_KILL_GRACE_MS = 5_000;
const PLAN_USAGE_REQUEST_ID = 'cindy-plan-usage';

interface PlanUsageSlot {
  inflight?: {
    loginRevision: number;
    settingSources: string;
    viaStoredLogin: boolean;
    promise: Promise<ClaudeCliPlanUsage | null>;
  };
  tail: Promise<void>;
}

const planUsageSlots = new Map<string, PlanUsageSlot>();
const activePlanUsageCleanups = new Set<() => void>();
let planUsageGeneration = 0;

function planUsageKey(configDir?: string): string {
  if (!configDir) return '';
  const normalize = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const resolved = normalize(configDir);
  return resolved === normalize(path.join(homedir(), '.claude')) ? '' : resolved;
}

function currentPlanUsageLoginContext(configDir?: string): {
  key: string;
  status: ClaudeCliLoginStatus | null;
  loginRevision: number;
} {
  const key = planUsageKey(configDir);
  if (!key) {
    return {
      key,
      status: peekClaudeCliLoginStatus(),
      loginRevision: peekClaudeCliLoginStatusRevision(),
    };
  }
  const entry = (configDir ? profileStatuses.get(configDir) : undefined) ?? profileStatuses.get(key);
  return {
    key,
    status: entry?.value ?? null,
    loginRevision: entry?.revision ?? 0,
  };
}

function runPlanUsageSubprocess(options: {
  binary: string;
  env: NodeJS.ProcessEnv;
  settingSources: string;
  viaStoredLogin: boolean;
  onSettled: () => void;
  onExited: () => void;
}): Promise<ClaudeCliPlanUsage | null> {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--setting-sources', options.settingSources,
  ];
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(options.binary, args, { env: options.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (err) {
      options.onSettled();
      options.onExited();
      reject(err);
      return;
    }
    let settled = false;
    let draining = false;
    let exited = false;
    let buffer = '';
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupTimers = () => {
      clearTimeout(timer);
      clearTimeout(exitTimer);
      clearTimeout(forceKillTimer);
    };
    const markExited = () => {
      if (exited) return;
      exited = true;
      cleanupTimers();
      activePlanUsageCleanups.delete(cleanupForReset);
      options.onExited();
    };
    const finish = (err: Error | null, value?: ClaudeCliPlanUsage | null) => {
      if (settled) return;
      settled = true;
      buffer = '';
      clearTimeout(timer);
      options.onSettled();
      if (err) reject(err);
      else resolve(value ?? null);
    };
    const drainChild = () => {
      if (exited || draining) return;
      draining = true;
      exitTimer = setTimeout(() => {
        if (exited) return;
        log.warn('claude get_usage cli did not exit after EOF; sending SIGTERM');
        try { child.kill('SIGTERM'); } catch { }
        if (exited) return;
        forceKillTimer = setTimeout(() => {
          if (exited) return;
          log.warn('claude get_usage cli did not exit after SIGTERM; sending SIGKILL');
          try { child.kill('SIGKILL'); } catch { }
        }, PLAN_USAGE_FORCE_KILL_GRACE_MS);
        forceKillTimer.unref?.();
      }, PLAN_USAGE_EXIT_GRACE_MS);
      exitTimer.unref?.();
      try { child.stdin?.end(); } catch { }
    };
    const cleanupForReset = () => {
      exited = true;
      settled = true;
      buffer = '';
      cleanupTimers();
      activePlanUsageCleanups.delete(cleanupForReset);
    };
    activePlanUsageCleanups.add(cleanupForReset);

    const timer = setTimeout(() => {
      finish(new Error('claude get_usage timed out'));
      drainChild();
    }, PLAN_USAGE_TIMEOUT_MS);
    child.once('error', (err) => {
      finish(err);
      markExited();
    });
    child.once('close', (code) => {
      markExited();
      finish(new Error(`claude cli exited before get_usage response (code ${code})`));
    });
    child.stdin?.on('error', () => {
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const outcome = parseClaudeCliPlanUsageLine(line);
        if (!outcome) continue;
        if (outcome.error) finish(new Error(outcome.error));
        else if (options.viaStoredLogin && !outcome.usage) finish(new Error('claude stored login has no plan usage'));
        else finish(null, outcome.usage);
        drainChild();
        return;
      }
    });
    const write = (message: unknown) => child.stdin?.write(`${JSON.stringify(message)}\n`);
    write({ type: 'control_request', request_id: 'cindy-init', request: { subtype: 'initialize' } });
    write({
      type: 'control_request',
      request_id: PLAN_USAGE_REQUEST_ID,
      request: { subtype: 'get_usage', skip_behaviors: true },
    });
  });
}

async function readClaudeCliPlanUsage(configDir?: string): Promise<ClaudeCliPlanUsage | null> {
  const binary = cliBinaryPath();
  if (!binary) throw new Error('claude cli unavailable');
  const { key, status, loginRevision } = currentPlanUsageLoginContext(configDir);
  if (status?.longLivedToken && status.storedLogin === false) throw new Error('claude stored login unavailable');
  const viaStoredLogin = !!status?.longLivedToken;
  const settingSources = status?.longLivedToken === 'settings' ? '' : 'user';
  const effectiveConfigDir = key ? configDir : undefined;
  const existing = planUsageSlots.get(key);
  if (
    existing?.inflight &&
    existing.inflight.loginRevision === loginRevision &&
    existing.inflight.settingSources === settingSources &&
    existing.inflight.viaStoredLogin === viaStoredLogin
  ) {
    return existing.inflight.promise;
  }

  const generation = planUsageGeneration;
  const previousTail = existing?.tail ?? Promise.resolve();
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const slot: PlanUsageSlot = existing ?? { tail: exitPromise };
  slot.tail = exitPromise;
  planUsageSlots.set(key, slot);

  let exitResolved = false;
  const releaseSlotIfIdle = () => {
    if (exitResolved && planUsageSlots.get(key) === slot && slot.tail === exitPromise && !slot.inflight) {
      planUsageSlots.delete(key);
    }
  };

  let inflightEntry: NonNullable<PlanUsageSlot['inflight']> | undefined;
  const clearInflight = () => {
    if (inflightEntry && slot.inflight === inflightEntry) {
      slot.inflight = undefined;
      releaseSlotIfIdle();
    }
  };

  const run = (async (): Promise<ClaudeCliPlanUsage | null> => {
    let delegatedExit = false;
    const markExited = () => {
      if (exitResolved) return;
      exitResolved = true;
      resolveExit();
      releaseSlotIfIdle();
    };
    try {
      await previousTail;
      if (generation !== planUsageGeneration) {
        clearInflight();
        markExited();
        return null;
      }
      const currentBinary = cliBinaryPath();
      if (!currentBinary) throw new Error('claude cli unavailable');
      const latestLogin = currentPlanUsageLoginContext(configDir);
      if (latestLogin.status?.longLivedToken && latestLogin.status.storedLogin === false) {
        throw new Error('claude stored login unavailable');
      }
      const effectiveViaStoredLogin = !!latestLogin.status?.longLivedToken;
      const effectiveSettingSources = latestLogin.status?.longLivedToken === 'settings' ? '' : 'user';
      const env = await cliEnv({ network: true, configDir: effectiveConfigDir });
      if (generation !== planUsageGeneration) {
        clearInflight();
        markExited();
        return null;
      }
      delegatedExit = true;
      const probeStartedAt = Date.now();
      const usage = await runPlanUsageSubprocess({
        binary: currentBinary,
        env,
        settingSources: effectiveSettingSources,
        viaStoredLogin: effectiveViaStoredLogin,
        onSettled: clearInflight,
        onExited: markExited,
      });
      if (usage) planUsageStartedAt.set(usage, probeStartedAt);
      return usage;
    } catch (err) {
      clearInflight();
      if (!delegatedExit) markExited();
      throw err;
    }
  })();

  inflightEntry = { loginRevision, settingSources, viaStoredLogin, promise: run };
  slot.inflight = inflightEntry;
  return run;
}

function parseClaudeCliPlanUsageLine(
  line: string,
): { error?: string; usage: ClaudeCliPlanUsage | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const message = parsed as { type?: unknown; response?: unknown };
  if (message.type !== 'control_response' || !message.response || typeof message.response !== 'object') return null;
  const response = message.response as Record<string, unknown>;
  if (response.request_id !== PLAN_USAGE_REQUEST_ID) return null;
  if (response.subtype !== 'success') {
    return { error: `claude get_usage failed: ${optionalString(response.error) ?? 'unknown error'}`, usage: null };
  }
  const body = response.response && typeof response.response === 'object'
    ? (response.response as Record<string, unknown>)
    : {};
  if (body.rate_limits_available === false) return { usage: null };
  if (!body.rate_limits || typeof body.rate_limits !== 'object') {
    return { error: 'claude get_usage response has no rate_limits', usage: null };
  }
  const subscriptionType = optionalString(body.subscription_type);
  return { usage: { rateLimits: body.rate_limits, ...(subscriptionType ? { subscriptionType } : {}) } };
}

let currentLogin: { key: string | undefined; abort: AbortController } | null = null;

function beginClaudeCliLogin(loginKey?: string): AbortSignal {
  cancelClaudeCliLogin();
  const abort = new AbortController();
  currentLogin = { key: loginKey, abort };
  return abort.signal;
}

function cancelClaudeCliLogin(loginKey?: string): void {
  if (!currentLogin) return;
  if (loginKey && currentLogin.key !== loginKey) return;
  currentLogin.abort.abort();
  currentLogin = null;
}



async function runClaudeCliLogin(
  signal: AbortSignal,
  configDir?: string,
  options: { renew?: boolean; expectedEmail?: string; assertCurrent?: () => void } = {},
): Promise<ClaudeCliLoginResult> {
  const check = () => assertNativeLogin({ signal, assertCurrent: () => options.assertCurrent?.() });
  const isCurrent = () => {
    try { check(); return true; } catch { return false; }
  };
  const cancelled = { ok: false, reason: 'login_cancelled' } as const;
  if (!isCurrent()) return cancelled;
  let before: ClaudeCliLoginStatus;
  try {
    before = await refreshClaudeCliLoginStatus({ force: true, configDir, requireFresh: options.renew });
  } catch {
    return isCurrent() ? { ok: false, reason: 'local_unavailable' } : cancelled;
  }
  if (!isCurrent()) return cancelled;
  if (before.loggedIn && !options.renew) return { ok: true, status: before };
  if (before.notSubscription) return { ok: false, reason: 'not_a_subscription' };
  if (!cliBinaryPath()) return { ok: false, reason: 'local_unavailable' };
  const expectedEmail = options.expectedEmail?.trim() || (options.renew ? before.email : undefined);
  try {
    const result = await runCli(['auth', 'login', '--claudeai', ...(expectedEmail ? ['--email', expectedEmail] : [])], {
      env: { ...await cliEnv({ network: true, configDir }),
        ...(cloudManagementExecution() && process.platform === 'linux' ? { BROWSER: '/bin/true' } : {}) },
      cloudLogin: !!cloudManagementExecution(),
      assertCurrent: check,
      timeoutMs: LOGIN_TIMEOUT_MS,
      signal,
      visibleConsole: true,
    });
    if (result.reason === 'cancelled' || !isCurrent()) return cancelled;
    if (result.reason === 'timeout') return { ok: false, reason: 'timeout' };
    if (result.code !== 0) {
      log.warn('claude auth login exited with an error', { code: result.code });
      if (options.renew) return { ok: false, reason: 'login_failed' };
    }
  } catch (err) {
    if (!isCurrent()) return cancelled;
    log.warn('claude auth login failed to start', { error: err instanceof Error ? err.message : String(err) });
    return { ok: false, reason: 'local_unavailable' };
  }
  let after: ClaudeCliLoginStatus;
  try {
    after = await refreshClaudeCliLoginStatus({ requireFresh: true, configDir });
  } catch {
    return isCurrent() ? { ok: false, reason: 'local_unavailable' } : cancelled;
  }
  if (!isCurrent()) return cancelled;
  if (after.loggedIn && expectedEmail && after.email?.toLowerCase() !== expectedEmail.toLowerCase())
    return { ok: false, reason: 'account_mismatch' };
  if (after.loggedIn) return { ok: true, status: after };
  return { ok: false, reason: after.notSubscription ? 'not_a_subscription' : 'login_failed' };
}

async function runClaudeCliLongLivedToken(
  signal: AbortSignal,
  configDir?: string,
): Promise<ClaudeCliLongLivedTokenResult> {
  const binary = cliBinaryPath();
  if (!binary) return { ok: false, reason: 'local_unavailable' };
  if (!ports.spawnTerminal) return { ok: false, reason: 'token_unsupported' };
  let before: ClaudeCliLoginStatus;
  try {
    before = await refreshClaudeCliLoginStatus({ requireFresh: true, configDir });
  } catch {
    return { ok: false, reason: 'local_unavailable' };
  }
  if (signal.aborted) return { ok: false, reason: 'login_cancelled' };
  if (!before.loggedIn || (before.longLivedToken && before.storedLogin !== true))
    return { ok: false, reason: 'not_signed_in' };
  const minted = await runClaudeSetupToken({
    binary,
    env: await cliEnv({ network: true, configDir }),
    cwd: homedir(),
    signal,
    timeoutMs: LOGIN_TIMEOUT_MS,
    spawn: ports.spawnTerminal,
  });
  if (!minted.ok) return minted;
  if (signal.aborted) return { ok: false, reason: 'login_cancelled' };
  let pending: PendingClaudeLongLivedToken;
  try {
    pending = await replaceClaudeLongLivedToken(configDir, minted.token);
  } catch (err) {
    log.warn('claude long-lived token could not be saved', { error: err instanceof Error ? err.name : typeof err });
    return { ok: false, reason: 'login_failed' };
  }
  let after: ClaudeCliLoginStatus | null = null;
  try {
    after = await refreshClaudeCliLoginStatus({ requireFresh: true, configDir });
  } catch {
    after = null;
  }
  if (!signal.aborted && after?.longLivedToken) {
    await pending.commit();
    return { ok: true, status: after };
  }
  await pending.rollback().catch(() => {});
  await refreshClaudeCliLoginStatus({ force: true, configDir }).catch(() => {});
  return { ok: false, reason: signal.aborted ? 'login_cancelled' : after ? 'login_failed' : 'local_unavailable' };
}

async function removeClaudeCliLongLivedToken(configDir?: string): Promise<ClaudeCliLoginStatus> {
  await removeClaudeLongLivedToken(configDir);
  return refreshClaudeCliLoginStatus({ requireFresh: true, configDir });
}

function resetClaudeNativeCliForTest(): void {
  resetClaudeCliLoginStatusForTest();
  statusInflight = null;
  lastStatusFailureAt = null;
  currentLogin = null;
  profileStatuses.clear();
  planUsageGeneration += 1;
  for (const cleanup of [...activePlanUsageCleanups]) cleanup();
  activePlanUsageCleanups.clear();
  planUsageSlots.clear();
}

return { claudeCliNetworkEnv, refreshClaudeCliLoginStatus, readClaudeCliLoginStatus, readClaudeCliPlanUsage, parseClaudeCliPlanUsageLine, beginClaudeCliLogin, cancelClaudeCliLogin, runClaudeCliLogin, runClaudeCliLongLivedToken, removeClaudeCliLongLivedToken, resetClaudeNativeCliForTest };
}
