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
  /** `get_usage` 响应的 `rate_limits`(与 claude.ai /usage 同形,由 shared 解析器 fail-safe 解析)。 */
  rateLimits: unknown;
  subscriptionType?: string;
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

/**
 * Windows 登录走可见的官方 CLI 控制台(#5769)。隐藏子进程的 stdout 只在主进程里累积,
 * 浏览器没打开(如 Chrome 停在资料选择窗口)时,CLI 打印的备用链接和
 * `Paste code here if prompted >` 用户看不到,也没有地方粘贴授权码。经 `start` 给 CLI
 * 一个独立的控制台窗口:提示与输入都在官方 CLI 里完成,Cindy 不读取、不中转授权码;
 * `/wait` 让 cmd 等 CLI 退出,结论照旧以随后的 `auth status --json` 为准。
 *
 * cmd 取 `%SystemRoot%\System32` 下的固定路径,不信 PATH / ComSpec。不变量:任何动态值都不进
 * cmd 命令文本。CLI 路径来自 userData(可能含 `%NAME%` 或 `!`),实参里有续签时的 `--email`
 * (可能含 `&`、`|` 等 cmd 元字符):双引号挡不住 cmd 的变量展开,所以路径与每个实参都只经
 * 专用环境变量传入,命令文本里只有字面量与带引号的 `"%VAR%"` 引用(展开结果不会再被展开,
 * 引号内的元字符按字面处理),值里的 `"` 写成 `""` 以保持引号配对,并以 `/v:off` 关闭延迟展开;
 * 与 scripts/shared/pnpm-invocation.mjs 的 cmd 转发同一做法。
 */
export const CLAUDE_LOGIN_CLI_ENV = 'CINDY_CLAUDE_LOGIN_CLI';
export const CLAUDE_LOGIN_ARG_ENV_PREFIX = 'CINDY_CLAUDE_LOGIN_ARG_';

export function buildWindowsVisibleConsoleSpawn(
  binary: string,
  args: string[],
  systemRoot: string = process.env.SystemRoot ?? 'C:\\Windows',
): { file: string; args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const viaEnv = (name: string, value: string) => {
    env[name] = value.replace(/"/g, '""');
    return `"%${name}%"`;
  };
  const command = [
    'start',
    '"Claude Code"',
    '/wait',
    viaEnv(CLAUDE_LOGIN_CLI_ENV, binary),
    ...args.map((arg, index) => viaEnv(`${CLAUDE_LOGIN_ARG_ENV_PREFIX}${index}`, arg)),
  ].join(' ');
  return {
    file: path.win32.join(systemRoot, 'System32', 'cmd.exe'),
    args: ['/d', '/s', '/v:off', '/c', `"${command}"`],
    env,
  };
}

/** Shared official CLI lifecycle; launchers supply binary discovery and status IO. */
export function createClaudeNativeCli(ports: {
  binaryPath(): string | null;
  resolveOutboundProxy(url: string): string | null | undefined | Promise<string | null | undefined>;
  readStatus(options: { binary: string; env: NodeJS.ProcessEnv; timeoutMs: number; oauthTokenFile?: string }): Promise<ClaudeCliLoginStatus | null>;
  /** Pseudo-terminal launcher for `claude setup-token`. Hosts without one cannot create long-lived tokens. */
  spawnTerminal?: SpawnSetupTokenTerminal;
}) {
const log = createLogger('claude-native-cli');
setClaudeCliLoginStatusListenerErrorHandler((err) => {
  log.warn('claude cli status listener failed', { error: String(err) });
});

const STATUS_TIMEOUT_MS = 10_000;
/** 读登录态失败(CLI 未就绪 / 超时 / 输出异常)后,这段时间内不再重复拉起 CLI。 */
const STATUS_FAILURE_BACKOFF_MS = 30_000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const ANTHROPIC_API_ORIGIN = 'https://api.anthropic.com';

const LOOPBACK_NO_PROXY = 'localhost,127.0.0.1,::1';

/**
 * 让 CLI 走用户的代理。CLI 只认 HTTPS_PROXY 环境变量、不读系统代理 / PAC,也不支持
 * SOCKS;GUI 启动的 Cindy 拿不到 shell env,开「系统代理」模式的用户直连会失败。
 * 出口按与本地 proxy 相同的规则解析(代理 env 优先,其次系统代理 / PAC):
 *   - Anthropic 直连 / 解析失败:不下发,CLI 进程树的环境保持原样;
 *   - 代理 env 给的 HTTP 代理:不动(子进程继承,保留用户自己的 NO_PROXY 语义);
 *   - 系统代理,或代理 env 给的 SOCKS5:HTTPS_PROXY 指向本机 CONNECT 桥
 *     (cli-proxy-bridge)。环境变量对整棵进程树生效(含 Bash 工具里的 git / npm),
 *     所以桥对每个目标重新按系统代理 / PAC 决定直连还是走代理,内网例外照旧直连;
 *     明文 HTTP 不下发代理,保持直连。
 * 用户在 ~/.claude/settings.json 的 env 里配的代理由 CLI 自己应用,优先于这里。
 * HTTPS 经代理走 CONNECT 隧道,TLS 端到端,代理、桥与 Cindy 都看不到凭证。
 */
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

/**
 * 默认账号不设配置目录，继续共用终端的凭证库。显式的额外账号只为本次 CLI
 * 子进程设置目录；process.env 的 CLAUDE_CONFIG_DIR 在 boot 期已被剥离。
 */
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
    visibleConsole?: boolean;
  },
): Promise<{ code: number | null; stdout: string; stderr: string; reason?: 'timeout' | 'cancelled' }> {
  const binary = cliBinaryPath();
  if (!binary) return Promise.reject(new Error('claude cli unavailable'));
  // 云端登录经 stdin 回写授权码,可见控制台的 stdio 不接管道,二者互斥,云端登录优先。
  const visibleConsole = options.visibleConsole === true && !options.cloudLogin && process.platform === 'win32';
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      if (visibleConsole) {
        const launch = buildWindowsVisibleConsoleSpawn(binary, args);
        // cmd 本身隐藏;`start` 为 CLI 新建的控制台窗口可见。CLI 的输入输出都在那个窗口里。
        child = spawn(launch.file, launch.args, {
          env: { ...options.env, ...launch.env },
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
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
    const stop = (why: 'timeout' | 'cancelled') => {
      if (reason) return;
      reason = why;
      // 可见控制台登录只结束根 cmd(经进程句柄,身份确定),不按 PID 结束进程树:taskkill /T
      // 只能按可复用的 PID 定位,且会连带结束 CLI 拉起的浏览器等子进程。官方 CLI 的登录窗口
      // 留给用户关闭;之后即使在窗口里完成授权,登录态仍以 `auth status --json` 为准。
      child.kill();
    };
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
    const onAbort = () => stop('cancelled');
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    const present = options.cloudLogin ? cloudCliAuthorization((line) => child.stdin?.write(line)) : undefined;
    child.stdin?.on('error', () => stop('cancelled'));
    child.stdout?.on('data', (chunk: Buffer) => {
      if (present) {
        void present(chunk.toString('utf8')).catch(() => stop('cancelled'));
      }
      stdout = (stdout + chunk.toString('utf8')).slice(-65_536);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, ...(reason ? { reason } : {}) });
    });
  });
}

/** Local display helper for usage payloads; status parsing lives in maker-core. */
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}



// ── 登录态 ────────────────────────────────────────────────────────────────────

let statusInflight: Promise<ClaudeCliLoginStatus> | null = null;
let lastStatusFailureAt: number | null = null;
// Each official CLI profile owns its status and in-flight read. Never publish a
// secondary account as the default CLI login used by discovery.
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

/**
 * 读 CLI 登录态(`claude auth status --json`,约 0.1–0.3s)。同一时刻只跑一个;
 * 读失败(超时 / 输出异常 / 拉起失败)时保留上一次结果,从未读到过则视为未登录,
 * 并在 STATUS_FAILURE_BACKOFF_MS 内不再重试(force 除外,如用户主动登录)。
 * 内置 CLI 尚未就绪(启动期二进制还在准备)不算失败、不进退避:就绪后启动流程会再读一次。
 */
function refreshClaudeCliLoginStatus(options?: { force?: boolean; configDir?: string; requireFresh?: boolean }): Promise<ClaudeCliLoginStatus> {
  if (options?.requireFresh) options = { ...options, force: true };
  if (options?.configDir) return readProfileStatus(options.configDir, options.force);
  if (statusInflight) return options?.force
    ? statusInflight.catch(() => {}).then(() => refreshClaudeCliLoginStatus(options))
    : statusInflight;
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
      const status = await ports.readStatus({
        binary: cliBinaryPath()!,
        env: await cliEnv({ network: false }),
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

/**
 * 缓存不超过 maxAgeMs 时直接返回,否则重读。登录态可能在 Cindy 之外变化(终端里
 * `claude auth logout`),会话启动这类要结论的调用方传较短的 maxAgeMs。
 *
 * staleWhileRevalidate:有缓存(哪怕过期)就立即返回它,过期时在后台重读;从未读到过
 * 时也不等待,按未登录返回。结果变化由 onClaudeCliLoginStatusChange 通知。用于列表类
 * 读取,不让与 Claude 订阅无关的操作等 CLI 进程。
 */
async function readClaudeCliLoginStatus(options?: {
  maxAgeMs?: number;
  staleWhileRevalidate?: boolean;
  configDir?: string;
}): Promise<ClaudeCliLoginStatus> {
  if (options?.configDir) return readProfileStatus(options.configDir);
  const cached = peekClaudeCliLoginStatus();
  if (cached && isClaudeCliLoginStatusFresh(options?.maxAgeMs ?? Number.POSITIVE_INFINITY)) return cached;
  if (options?.staleWhileRevalidate === true) {
    void refreshClaudeCliLoginStatus();
    return statusFallback();
  }
  return refreshClaudeCliLoginStatus();
}

// ── 套餐余量 ──────────────────────────────────────────────────────────────────

const PLAN_USAGE_TIMEOUT_MS = 20_000;
/**
 * 收到响应（或超时）发送 EOF 后给 CLI 的优雅退出宽限：内置 Claude CLI 在 stdin 关闭后
 * 还要跑完退出钩子及在途 OAuth refresh 的凭证落盘（正常退出约 10s，且内部
 * waitForHeldOAuthRefresh 会额外等待数秒完成写回）；提前强杀会丢失已轮换的一次性
 * refresh token，导致下一次请求 invalid_grant 被迫登出。
 */
const PLAN_USAGE_EXIT_GRACE_MS = 25_000;
/** 发送 SIGTERM 后再给 CLI 一段软退窗口，超时才 SIGKILL（Windows 上 SIGTERM 即硬退）。 */
const PLAN_USAGE_FORCE_KILL_GRACE_MS = 5_000;
const PLAN_USAGE_REQUEST_ID = 'cindy-plan-usage';

interface PlanUsageSlot {
  inflight?: {
    loginRevision: number;
    settingSources: string;
    viaStoredLogin: boolean;
    promise: Promise<ClaudeCliPlanUsage | null>;
  };
  /** 上一个在途或收尾中的子进程关闭后 resolve，避免同配置目录并发刷新凭证。 */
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
  // --setting-sources user:不读工作区的项目级设置(它们可改写上游 / 鉴权);
  // --strict-mcp-config:不拉起用户配置的 MCP server;--no-session-persistence:不落会话记录。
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
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        if (exited) return;
        forceKillTimer = setTimeout(() => {
          if (exited) return;
          log.warn('claude get_usage cli did not exit after SIGTERM; sending SIGKILL');
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }, PLAN_USAGE_FORCE_KILL_GRACE_MS);
        forceKillTimer.unref?.();
      }, PLAN_USAGE_EXIT_GRACE_MS);
      exitTimer.unref?.();
      try { child.stdin?.end(); } catch { /* stdin already closed */ }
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
      /* 进程提前退出时写 stdin 会 EPIPE,由 close 分支给结论。 */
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
        // Quota readers have their own deadlines. Return the reply (or error)
        // while EOF lets the SDK process finish outstanding credential writes
        // before exiting; only escalate to SIGTERM/SIGKILL if it hangs.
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

/**
 * 读 Claude 订阅套餐余量:拉起内置 CLI 的 SDK 模式,发 `get_usage` 控制请求(CLI 的
 * /usage 同源,结构化返回),拿到响应后发送 EOF,给 CLI 留出收尾与凭证写回的时间。
 * 请求由 CLI 用自己的登录发出,Cindy 不接触凭证;不发用户消息,不产生模型调用。
 * 同一配置目录的并发请求复用在途进程,若上一进程仍在收尾退出则等其关闭后再拉起,
 * 避免多个 CLI 子进程同时对同一账号轮换一次性 OAuth refresh token。
 *
 * `get_usage` 是 CLI 标注为 Experimental 的控制请求,响应形状可能变化 —— 这里只取
 * `rate_limits` 原样交给调用方解析。CLI 明确声明当前账号没有套餐余量
 * (`rate_limits_available: false`)时返回 null;启动失败、超时、控制请求报错或响应缺
 * `rate_limits` 时抛错,由调用方退避。
 *
 * 账号改用长期令牌后,余量仍由它旁边那份普通登录来查(长期令牌只有模型请求权限,查不了):
 * 这里不交令牌句柄;令牌在用户设置里时跳过用户设置,让 CLI 改读存着的普通登录。普通登录
 * 已退出或到期时抛错,调用方沿用任务运行时带回的余量,不把「查不了」当成「没有套餐」。
 */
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
      return await runPlanUsageSubprocess({
        binary: currentBinary,
        env,
        settingSources: effectiveSettingSources,
        viaStoredLogin: effectiveViaStoredLogin,
        onSettled: clearInflight,
        onExited: markExited,
      });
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

/**
 * 解析 CLI stream-json 输出的一行。不是 `get_usage` 的 control_response 时返回 null
 * (继续读);是则返回结论:error 为控制请求失败,usage 为 null 表示账号没有套餐余量。
 */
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
  // 只有 CLI 明确声明没有套餐余量才返回 null;缺 rate_limits 按形状变化报错,不当成「没有」。
  if (body.rate_limits_available === false) return { usage: null };
  if (!body.rate_limits || typeof body.rate_limits !== 'object') {
    return { error: 'claude get_usage response has no rate_limits', usage: null };
  }
  const subscriptionType = optionalString(body.subscription_type);
  return { usage: { rateLimits: body.rate_limits, ...(subscriptionType ? { subscriptionType } : {}) } };
}

// ── 登录 ──────────────────────────────────────────────────────────────────────

let currentLogin: { key: string | undefined; abort: AbortController } | null = null;

/** 开始一次登录;同一时刻只保留一个,新登录会取消旧的。 */
function beginClaudeCliLogin(loginKey?: string): AbortSignal {
  cancelClaudeCliLogin();
  const abort = new AbortController();
  currentLogin = { key: loginKey, abort };
  return abort.signal;
}

/** 取消进行中的登录(传 loginKey 时只取消同一次)。 */
function cancelClaudeCliLogin(loginKey?: string): void {
  if (!currentLogin) return;
  if (loginKey && currentLogin.key !== loginKey) return;
  currentLogin.abort.abort();
  currentLogin = null;
}



/**
 * 普通连接已登录则直接返回；明确续签始终拉起官方登录，由 CLI 打开浏览器并等待
 * 授权回调。CLI 退出后重读登录态作为结论。
 *
 * CLI 已用非订阅方式登录(API Key、中转 token 等)时直接返回 not_a_subscription,不替用户
 * 改 CLI 的登录:这类配置在 CLI 里优先于订阅登录,改了也用不上,还会影响终端里的 claude。
 */
async function runClaudeCliLogin(
  signal: AbortSignal,
  configDir?: string,
  options: { renew?: boolean; expectedEmail?: string } = {},
): Promise<ClaudeCliLoginResult> {
  let before: ClaudeCliLoginStatus;
  try {
    before = await refreshClaudeCliLoginStatus({ force: true, configDir, requireFresh: options.renew });
  } catch {
    return { ok: false, reason: 'local_unavailable' };
  }
  if (signal.aborted) return { ok: false, reason: 'login_cancelled' };
  if (before.loggedIn && !options.renew) return { ok: true, status: before };
  if (before.notSubscription) return { ok: false, reason: 'not_a_subscription' };
  if (!cliBinaryPath()) return { ok: false, reason: 'local_unavailable' };
  const expectedEmail = options.expectedEmail?.trim() || (options.renew ? before.email : undefined);
  try {
    // --email is only a browser hint. Verify the returned identity below as well.
    const result = await runCli(['auth', 'login', '--claudeai', ...(expectedEmail ? ['--email', expectedEmail] : [])], {
      env: { ...await cliEnv({ network: true, configDir }),
        ...(cloudManagementExecution() && process.platform === 'linux' ? { BROWSER: '/bin/true' } : {}) },
      cloudLogin: !!cloudManagementExecution(),
      timeoutMs: LOGIN_TIMEOUT_MS,
      signal,
      visibleConsole: true,
    });
    if (result.reason === 'cancelled') return { ok: false, reason: 'login_cancelled' };
    if (result.reason === 'timeout') return { ok: false, reason: 'timeout' };
    if (result.code !== 0) {
      log.warn('claude auth login exited with an error', { code: result.code });
      if (options.renew) return { ok: false, reason: 'login_failed' };
    }
  } catch (err) {
    log.warn('claude auth login failed to start', { error: err instanceof Error ? err.message : String(err) });
    return { ok: false, reason: 'local_unavailable' };
  }
  let after: ClaudeCliLoginStatus;
  try {
    // Cached display metadata is never proof of a successful browser login.
    after = await refreshClaudeCliLoginStatus({ requireFresh: true, configDir });
  } catch {
    return { ok: false, reason: 'local_unavailable' };
  }
  if (signal.aborted) return { ok: false, reason: 'login_cancelled' };
  if (after.loggedIn && expectedEmail && after.email?.toLowerCase() !== expectedEmail.toLowerCase())
    return { ok: false, reason: 'account_mismatch' };
  if (after.loggedIn) return { ok: true, status: after };
  return { ok: false, reason: after.notSubscription ? 'not_a_subscription' : 'login_failed' };
}

// ── 长期令牌 ──────────────────────────────────────────────────────────────────

/**
 * 给已登录的账号换上长期令牌:在伪终端里跑官方 `claude setup-token`,浏览器授权由 CLI 打开,
 * 授权后把令牌写进该账号的配置目录,再重读登录态作为结论。令牌不经过本函数之外的任何地方。
 *
 * 只接受已有普通登录的账号:长期令牌说不出自己属于谁,账号的邮箱与套餐靠那份普通登录来认。
 */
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
  // An account already on a token whose ordinary login has ended is signed in, but nameless.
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
    // The error of a failed write names the path only, never the token.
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
  // Cancelled, or the CLI does not confirm the new token: restore any previous token (or remove the new one).
  await pending.rollback().catch(() => {});
  await refreshClaudeCliLoginStatus({ force: true, configDir }).catch(() => {});
  return { ok: false, reason: signal.aborted ? 'login_cancelled' : after ? 'login_failed' : 'local_unavailable' };
}

/** 拿掉账号的长期令牌,回到它的普通登录。令牌在 Anthropic 那边仍有效到期满,官方没有作废命令。 */
async function removeClaudeCliLongLivedToken(configDir?: string): Promise<ClaudeCliLoginStatus> {
  await removeClaudeLongLivedToken(configDir);
  return refreshClaudeCliLoginStatus({ requireFresh: true, configDir });
}

/** @internal 单测用。 */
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
