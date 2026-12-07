/**
 * 定时任务前置检查脚本(Pre-run Hook)执行器。
 *
 * 协议对齐 Claude Code hooks(语言无关,约定的是进程协议):
 *   - command 经系统 shell 执行(POSIX 走 /bin/sh,Windows 走 cmd.exe——
 *     shell:true 的平台默认;Windows 下 shebang 不生效,命令应写显式解释器)。
 *   - stdin 注入一段 JSON 上下文(scheduleId / name / firedAt / workingDir 等),
 *     脚本可读可不读。
 *   - exit 0 → 放行本轮;exit 2 → 跳过本轮;其它退出码 / 超时 / spawn 失败 →
 *     fail-closed 阻止本轮并记录失败，避免前置检查异常时绕过闸门。
 *   - POSIX 下执行前先 `sh -n` 预检命令语法:sh 的语法错误退出码恰好也是 2,
 *     不预检会把"引号没配平"之类的命令错误当成正常跳过，任务悄悄停摆。
 *     `cindy-node-script` 形式不经 shell,跳过预检;其余命令的有结论结果进
 *     有界 LRU 缓存(DB 里同一任务的 command 是静态的,不每轮重起 sh)。
 *   - 超时**仅在显式配置 timeoutMs 时生效**,未配置 = 不限时(产品决策:
 *     不设默认超时;代价是 hook 卡死会阻塞该轮 fire,由配置方自担)。
 *
 * 跨平台注意(docs/dev-rules/engineering-conventions.md):
 *   - 超时杀进程:Windows 上 child.kill 的 POSIX 信号语义不可靠且杀不掉 cmd.exe
 *     的孙子进程,走 `taskkill /pid <pid> /T /F` 树杀兜底;POSIX 用 SIGKILL。
 *   - stdout/stderr 各截断 8KB,防脚本刷屏撑爆 run 记录与日志。
 */

import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { MAX_NEXT_CHECK_AHEAD_MS, type PreRunHookRunResult, type ScheduleWebhookEvent } from '@cindy/maker-scheduler';
import { capAppend as capAppendBase, killProcessTree } from './proc-util';
import { PRE_RUN_HOOK_SKIP_EXIT_CODE } from './pre-run-hook-protocol.js';
import { readPrCheckDiagnosis } from '@cindy/maker-shared/schedule-model';
import { deviceName } from '../device-link/deviceName.js';
import os from 'node:os';
import path from 'node:path';

/** Platform port: Desktop uses utilityProcess; Node Host uses its own Node executable. */
let spawnNodeScript = (script: string, cwd: string, env?: NodeJS.ProcessEnv): ReturnType<typeof spawn> => {
  if (process.versions.electron) throw new Error('Node script hook runtime is not configured');
  return spawn(process.execPath, [script], { cwd, stdio: ['pipe', 'pipe', 'pipe'],
    env, windowsHide: true, detached: process.platform !== 'win32' });
};
export function configurePreRunNodeScriptSpawner(spawner: typeof spawnNodeScript): void {
  spawnNodeScript = spawner;
}

/** stdout / stderr 各自的截断上限(字节级近似,按 UTF-16 length 截)。 */
const OUTPUT_CAP = 8 * 1024;

/** 脚本经 stdin 收到的 JSON 上下文。字段只增不改,脚本按需取用。 */
export interface PreRunHookStdinPayload {
  event: 'schedule-pre-run';
  scheduleId: string;
  scheduleName: string;
  runId: string;
  firedAt: number;
  workingDir?: string;
  /**
   * 上一次终态完成时间戳(ms);从未有终态为 undefined。
   * ⚠️ **被本 hook 跳过(exit 2)的轮次同样刷新此值**(engine 对 skipped run 走同一
   * 重排落库)。写"距上次真实运行超过 X 才放行"类条件时不要依赖本字段——每次
   * skip 都会把它推新,脚本会永久自锁;这类条件应自己落盘记录上次放行时间。
   */
  lastFinishedAt?: number;
  /** Webhook 触发时的事件元数据（外部不可信数据）。 */
  webhook?: { events: ScheduleWebhookEvent[]; omitted: number };
  /**
   * Present when host code started this run early instead of the cron or a user, for example
   * `{ kind: 'watch', source: 'pr-status', detail: <PR URL> }` when a watched PR's status changed.
   */
  trigger?: { kind: 'watch'; source: string; detail?: string; reason?: 'reconcile' };
  /** True when the host's GitHub App webhook delivery for this schedule's PR(s) is healthy. */
  webhookHealthy?: boolean;
}

export interface PreRunHookInput {
  command: string;
  /** 未传 / 非法值 = 不限时;显式配置为正数时到点杀进程并阻止本轮执行。 */
  timeoutMs?: number;
  /** 脚本 cwd。未传回落 os.homedir()(此时脚本内应使用绝对路径)。 */
  cwd?: string;
  /**
   * 调度器 in-flight abort 信号(用户 pause / delete 任务)。触发即树杀脚本进程、
   * 立刻 settle(`aborted:true`)——pause/delete 的 abortInflightAndWait 只等几秒,
   * 不能让 hook(未配置 timeoutMs 时不限时)拖住它或在任务已删后继续烧 CPU。
   */
  signal?: AbortSignal;
  /** Node Host supplies a scrubbed environment. Desktop retains its existing environment. */
  env?: NodeJS.ProcessEnv;
  stdinPayload: PreRunHookStdinPayload;
}

/**
 * Legacy commands retain shell argument and quoting semantics. Electron's
 * executable cannot serve as Node in a packaged build with RunAsNode disabled.
 */
const XDT_NODE_PREFIX = /^xdt-node\s+/;

export function usesLegacyNode(command: string): boolean {
  return XDT_NODE_PREFIX.test(command.trim());
}

/** 解析 xdt-node 前缀(纯函数,可测)。普通命令原样返回。 */
function resolveHookCommand(command: string): string {
  if (usesLegacyNode(command)) {
    const rest = command.trim().replace(XDT_NODE_PREFIX, '');
    const runner = process.platform === 'win32' ? '"%CINDY_HOOK_NODE%"' : '"$CINDY_HOOK_NODE"';
    return `${runner} ${rest}`;
  }
  return command;
}

const NODE_BINARY_NAME = process.platform === 'win32' ? 'node.exe' : 'node';
const NODE_LOOKUP_CACHE_TTL_MS = 60_000;
const nodePathLookupCache = new Map<string, { executable: string | undefined; checkedAt: number }>();

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    if (process.platform !== 'win32') await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findNodeInDirs(dirs: Iterable<string>): Promise<string | undefined> {
  for (const rawDir of dirs) {
    const directory = rawDir.replace(/^"|"$/g, '');
    if (!directory || !path.isAbsolute(directory)) continue;
    const file = path.join(directory, NODE_BINARY_NAME);
    if (await isExecutableFile(file)) return file;
  }
  return undefined;
}

function parseSemverTuple(name: string): [number, number, number] {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name);
  return m ? [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0] : [0, 0, 0];
}

async function defaultFallbackNodeDirs(homeDir = os.homedir()): Promise<string[]> {
  if (process.platform === 'win32') return [];
  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.fnm', 'current', 'bin'),
    path.join(homeDir, '.asdf', 'shims'),
    path.join(homeDir, '.local', 'share', 'mise', 'shims'),
    path.join(homeDir, '.mise', 'shims'),
  ];
  const nvmRoot = path.join(homeDir, '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmRoot);
    entries.sort((a, b) => {
      const ta = parseSemverTuple(a);
      const tb = parseSemverTuple(b);
      return (tb[0] - ta[0]) || (tb[1] - ta[1]) || (tb[2] - ta[2]);
    });
    for (const ver of entries.slice(0, 6)) {
      dirs.push(path.join(nvmRoot, ver, 'bin'));
    }
  } catch {
    /* nvm not installed */
  }
  return dirs;
}

/**
 * Resolve a usable Node executable against `env.PATH`, falling back to standard install locations
 * when launched from a minimal GUI environment (e.g. macOS LaunchServices / auto-updater cold start).
 */
export async function legacyNodeExecutable(
  env: NodeJS.ProcessEnv,
  options?: { fallbackDirs?: readonly string[] },
): Promise<string | undefined> {
  if (!process.versions.electron) return process.execPath;
  const pathVal = env.PATH ?? env.Path ?? '';
  const fromPath = await findNodeInDirs(pathVal.split(path.delimiter));
  if (fromPath) return fromPath;
  const fallbacks = options?.fallbackDirs ?? await defaultFallbackNodeDirs(env.HOME || os.homedir());
  return findNodeInDirs(fallbacks);
}

/**
 * Ensure `node` is reachable on child `PATH` for shell pre-run hooks without overriding any
 * explicit `node` already present in `env.PATH`. Prevents cold-start `exit=127` bursts.
 */
export async function resolveHookNodeEnv(
  env: NodeJS.ProcessEnv,
  options?: { legacy?: boolean; webhookHealthy?: boolean; fallbackDirs?: readonly string[]; skipCache?: boolean },
): Promise<{ env: NodeJS.ProcessEnv; executable?: string }> {
  const pathKey = Object.prototype.hasOwnProperty.call(env, 'PATH')
    ? 'PATH'
    : Object.prototype.hasOwnProperty.call(env, 'Path')
      ? 'Path'
      : 'PATH';
  const pathVal = env[pathKey] ?? '';
  const now = Date.now();
  const useCache = !options?.fallbackDirs && !options?.skipCache;
  let fromPath: string | undefined;
  let cachedHit = false;
  if (useCache) {
    const cached = nodePathLookupCache.get(pathVal);
    if (cached && now - cached.checkedAt < NODE_LOOKUP_CACHE_TTL_MS) {
      fromPath = cached.executable;
      cachedHit = true;
    }
  }
  if (!cachedHit) {
    fromPath = await findNodeInDirs(pathVal.split(path.delimiter));
    if (useCache) {
      if (nodePathLookupCache.size > 32) nodePathLookupCache.clear();
      nodePathLookupCache.set(pathVal, { executable: fromPath, checkedAt: now });
    }
  }
  let executable = fromPath;
  let augmentedPath: string | undefined;
  if (!executable) {
    if (!process.versions.electron && !options?.fallbackDirs) {
      executable = process.execPath;
    } else {
      const fallbacks = options?.fallbackDirs ?? await defaultFallbackNodeDirs(env.HOME || os.homedir());
      executable = await findNodeInDirs(fallbacks);
    }
    if (executable) {
      const dir = path.dirname(executable);
      augmentedPath = pathVal ? `${pathVal}${path.delimiter}${dir}` : dir;
    }
  }
  if (options?.legacy && !executable && !process.versions.electron) {
    executable = process.execPath;
  }
  const needsCopy = Boolean(augmentedPath || (options?.legacy && executable) || options?.webhookHealthy);
  if (!needsCopy) return { env, executable };
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (augmentedPath) nextEnv[pathKey] = augmentedPath;
  if (options?.legacy && executable) nextEnv.CINDY_HOOK_NODE = executable;
  if (options?.webhookHealthy) nextEnv.CINDY_PR_WEBHOOK_HEALTHY = '1';
  return { env: nextEnv, executable };
}

export type PreRunHookResult = PreRunHookRunResult;

/** 构造 skipped run 的历史摘要，不创建会话或写入消息。 */
export function buildSkipResultText(hook: PreRunHookResult): string {
  const head = `pre-run hook exit ${hook.exitCode ?? '?'} — ${hook.durationMs}ms`;
  const out = hook.stdout.trim();
  return out ? `${head} — ${firstLine(out)}` : head;
}

function parseNextCheckAt(stdout: string, now: number): number | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^CINDY_NEXT_CHECK_AT=(\d+)$/.exec(line.trim());
    if (!match) continue;
    const ts = Number(match[1]);
    if (!Number.isFinite(ts) || ts <= now) continue;
    return Math.min(Math.ceil(ts), now + MAX_NEXT_CHECK_AHEAD_MS);
  }
  return undefined;
}

function parsePrCheckOutput(stdout: string) {
  const prefix = 'CINDY_PR_CHECK_DIAGNOSIS ';
  const marker = stdout.split(/\r?\n/).find(line => line.startsWith(prefix));
  if (!marker) return;
  try {
    const device = process.versions.electron ? deviceName() : process.env.CINDY_HOST_DEVICE_NAME?.trim() || deviceName();
    return readPrCheckDiagnosis({ ...JSON.parse(marker.slice(prefix.length)), device });
  } catch {
    return undefined;
  }
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0] ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

// Node prints an uncaught exception as "<file>:<line>", the source line and a caret
// before the error itself, so the first line of a crashed check (for example a
// deleted script: "node:internal/modules/cjs/loader:1520") names Node internals.
const NODE_CRASH_LOCATION = /^(?:node:|file:|\/|[A-Za-z]:[\\/]).*:\d+$/;
const NODE_ERROR_LINE = /^(?:Uncaught )?(?:[A-Z][\w$]*)?(?:Error|Exception)(?: \[[\w-]+\])?: \S/;

/** 前置检查失败时 stderr 里最能说明原因的一行。 */
function stderrFailureReason(stderr: string, truncated: boolean): string {
  const text = stderr.trim();
  if (!truncated && text.startsWith('{')) {
    try {
      const payload = JSON.parse(text) as { error?: { message?: unknown } };
      const message = payload.error?.message;
      if (typeof message === 'string') {
        const summary = message.replace(/\s+/g, ' ').trim();
        if (summary) return firstLine(summary);
      }
    } catch {
      // Fall back to the original stderr summary if the output is malformed.
    }
  }
  const rawHead = text.split(/\r?\n/, 1)[0] ?? '';
  if (!NODE_CRASH_LOCATION.test(rawHead)) return firstLine(text);
  const errorLine = text.split(/\r?\n/).find(line => NODE_ERROR_LINE.test(line));
  return firstLine(errorLine ?? rawHead);
}

/** POSIX 下 spawn(shell:true) 实际使用的解释器;语法预检必须用同一个。 */
const POSIX_SHELL = '/bin/sh';
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;

/**
 * cindy-node-script 形式:字面脚本路径,由独立 Node 运行时直接执行,
 * 全程不经过任何 shell —— `sh -n` 对它没有意义(预检的只是这段字面前缀本身,
 * 永远合法),跳过即可少起一个进程。
 */
const NODE_SCRIPT_COMMAND = /^cindy-node-script\s+"([^"\r\n]+)"\s*$/;

/**
 * `sh -n` 预检结果的有界 LRU 缓存(值 null = 已确认无语法错误)。同一任务的
 * command 在 DB 里是静态的,每轮 fire 都重新起一个 sh 重复验证同一字符串是
 * 纯空转;缓存只存**有结论**的结果——预检没跑成(超时 / 取消 / spawn 失败 /
 * 参数非法)不算「无语法错误」,不落缓存,下一轮照常重试。
 */
const SYNTAX_CACHE_MAX = 128;
const shellSyntaxCache = new Map<string, string | null>();

function rememberSyntaxVerdict(command: string, error: string | null): void {
  // Map 的键序即插入序:get 后重插刷新为最近使用;超限淘汰最旧一条。
  shellSyntaxCache.delete(command);
  shellSyntaxCache.set(command, error);
  if (shellSyntaxCache.size > SYNTAX_CACHE_MAX) {
    const oldest = shellSyntaxCache.keys().next().value;
    if (oldest !== undefined) shellSyntaxCache.delete(oldest);
  }
}

/**
 * POSIX shell 语法预检(`sh -n -c`,只解析不执行)。返回 shell 的报错文本;语法
 * 正确、Windows(cmd.exe 没有对应能力)或预检本身没能完成(参数非法 / spawn
 * 失败 / 超时 / 取消)时返回 undefined,交给真实执行按原协议处理。
 * 有结论的结果(有 / 无语法错误)进 LRU 缓存,同命令的下一次预检不再起 sh。
 */
export function findShellSyntaxError(
  command: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | undefined> {
  if (process.platform === 'win32' || options.signal?.aborted) return Promise.resolve(undefined);
  const cached = shellSyntaxCache.get(command);
  if (cached !== undefined) {
    rememberSyntaxVerdict(command, cached);
    return Promise.resolve(cached ?? undefined);
  }
  return new Promise((resolve) => {
    try {
      execFile(
        POSIX_SHELL,
        ['-n', '-c', command],
        {
          timeout: Math.min(SYNTAX_CHECK_TIMEOUT_MS, options.timeoutMs ?? SYNTAX_CHECK_TIMEOUT_MS),
          signal: options.signal,
        },
        (err, _stdout, stderr) => {
          if (!err) {
            // shell 正常退出 0:确无语法错误,可缓存。
            rememberSyntaxVerdict(command, null);
            resolve(undefined);
            return;
          }
          // err.code 非数字(ENOENT / ABORT_ERR / 超时被杀)是「没查成」,
          // 不是「没错误」:不下结论、不缓存,交给真实执行按原协议处理。
          if (typeof err.code !== 'number') {
            resolve(undefined);
            return;
          }
          const error = String(stderr).trim() || `${POSIX_SHELL} -n exited with code ${err.code}`;
          rememberSyntaxVerdict(command, error);
          resolve(error);
        },
      );
    } catch {
      // 参数非法(如命令含 NUL)时 Node 同步抛错:不下结论、不缓存。
      resolve(undefined);
    }
  });
}

/** 保存任务前校验前置检查命令;语法错误抛 invalid,让写错的命令当场被拒。 */
export async function assertPreRunHookCommandSyntax(command: string): Promise<void> {
  // 字面脚本路径不经 shell,没有「shell 语法」可错;不白白起一个 sh。
  if (NODE_SCRIPT_COMMAND.test(command.trim())) return;
  const syntaxError = await findShellSyntaxError(resolveHookCommand(command));
  if (syntaxError) {
    throw new Error(
      `invalid pre-run hook configuration: shell syntax error in command: ${firstLine(syntaxError)}`,
    );
  }
}

/** 显式配置的正数才启用超时;未传 / 非法 / ≤0 → undefined(不限时)。 */
export function resolvePreRunHookTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  return Math.floor(timeoutMs);
}

/**
 * 执行前置检查脚本。**永不 throw**——任何进程异常都折叠成结构化结果，由调用方
 * 按 fail-closed 协议处理；只有 exit 0 会返回 `decision: 'run'`。
 */
export async function executePreRunHook(input: PreRunHookInput): Promise<PreRunHookResult> {
  const timeoutMs = resolvePreRunHookTimeoutMs(input.timeoutMs);
  const startedAt = Date.now();
  const abortedResult = (): PreRunHookResult => ({
    status: 'aborted',
    decision: 'block',
    exitCode: null,
    durationMs: Date.now() - startedAt,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: true,
  });
  // 进门先查:任务已被 pause/delete(信号已 abort)→ 不 spawn,直接返回
  if (input.signal?.aborted) return abortedResult();

  const resolved = resolveHookCommand(input.command);
  const env = input.env ?? process.env;
  const legacy = usesLegacyNode(input.command);
  // A literal script path, never a shell expression or Node CLI option. This is separate
  // from legacy xdt-node, whose Electron Node-mode behavior is unsuitable for shipped fuses.
  const nodeScript = NODE_SCRIPT_COMMAND.exec(input.command.trim());
  // 预检与真实执行共用同一个取消信号和超时预算;字面脚本路径不经 shell,直接跳过。
  const syntaxError = nodeScript
    ? undefined
    : await findShellSyntaxError(resolved, {
        signal: input.signal,
        timeoutMs,
      });
  if (input.signal?.aborted) return abortedResult();
  const remainingTimeoutMs =
    timeoutMs === undefined ? undefined : timeoutMs - (Date.now() - startedAt);
  // 预检已耗尽配置的超时预算:不再启动真实命令,直接按超时阻止本轮。
  if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
    return {
      status: 'timed_out',
      decision: 'block',
      exitCode: null,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: true,
      aborted: false,
      error: `pre-run hook timed out after ${timeoutMs}ms`,
    };
  }
  if (syntaxError) {
    return {
      status: 'failed',
      decision: 'block',
      exitCode: null,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: capAppendBase('', syntaxError, OUTPUT_CAP),
      stdoutTruncated: false,
      stderrTruncated: syntaxError.length > OUTPUT_CAP,
      timedOut: false,
      aborted: false,
      error: `shell syntax error in command: ${firstLine(syntaxError)}`,
    };
  }

  return new Promise<PreRunHookResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;

    const settle = (partial: { exitCode: number | null; spawnError?: string }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      const exitCode = partial.exitCode;
      const status = aborted
        ? 'aborted'
        : timedOut
          ? 'timed_out'
          : partial.spawnError
            ? 'failed'
            : exitCode === 0
              ? 'passed'
              : exitCode === PRE_RUN_HOOK_SKIP_EXIT_CODE
                ? 'skipped'
                : 'failed';
      const now = Date.now();
      const diagnosis = status === 'failed' && !stdoutTruncated ? parsePrCheckOutput(stdout) : undefined;
      const nextCheckAt = status === 'skipped' && !stdoutTruncated ? parseNextCheckAt(stdout, now) : undefined;
      resolve({
        status,
        ...(diagnosis && { prCheckDiagnosis: diagnosis }),
        ...(nextCheckAt !== undefined && { nextCheckAt }),
        ...((status === 'passed' || status === 'skipped') && !stdoutTruncated
          && stdout.split(/\r?\n/).includes('CINDY_PRECHECK_OK') ? { checkSucceeded: true as const } : {}),
        decision: status === 'passed' ? 'run' : status === 'skipped' ? 'skip' : 'block',
        exitCode,
        durationMs: now - startedAt,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        aborted,
        spawnError: partial.spawnError,
        error:
          partial.spawnError ??
          (timedOut
            ? `pre-run hook timed out after ${timeoutMs ?? 0}ms`
            : !aborted && exitCode === null
              ? 'pre-run hook exited without a valid result'
              : undefined),
      });
    };

    // taskkill / SIGKILL 后 close 会跟上;再兜一层 1s 强制 settle,防止句柄异常
    // 导致 close 永不触发。强制收敛仍返回 block，不会绕过检查。⚠️ 计时器必须等 killProcessTree
    // 的 onSettled 回调(它已把重试/后代兜底都跑完)才武装,不能紧跟 kill 调用
    // 就起跑——否则跟收敛动作并行赛跑、大概率在真正杀干净前抢跑(proc-util 侧
    // Greptile 二次 review 发现,这里是同款计时器,同样得改)。
    const armForceSettle = (): void => {
      setTimeout(() => settle({ exitCode: null }), 1_000).unref?.();
    };

    // 未配置 timeoutMs 时不武装定时器 —— 不限时;配置了则只用预检后剩余的预算。
    const timer =
      remainingTimeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            if (child) killProcessTree(child.pid, child, armForceSettle);
            else settle({ exitCode: null });
          }, remainingTimeoutMs);
    timer?.unref?.();

    // 任务 pause/delete → 与超时同款树杀 + 1s 强制 settle:abortInflightAndWait
    // 只等几秒,长 hook 不能拖住它,更不能在任务已删后继续跑完再进会话创建。
    const onAbort = (): void => {
      aborted = true;
      if (child) killProcessTree(child.pid, child, armForceSettle);
      else settle({ exitCode: null });
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const webhookHealthy = input.stdinPayload.webhookHealthy === true;
    const start = (resolvedEnv: { env: NodeJS.ProcessEnv; executable?: string }): void => {
      if (settled || aborted || timedOut) return;
      try {
        if (legacy && !resolvedEnv.executable) throw new Error('xdt-node requires a Node executable on PATH');
        const nodeScriptEnv = webhookHealthy
          ? { ...(input.env ?? {}), CINDY_PR_WEBHOOK_HEALTHY: '1' }
          : input.env;
        child = nodeScript ? spawnNodeScript(path.resolve(input.cwd || os.homedir(), nodeScript[1]), input.cwd || os.homedir(), nodeScriptEnv) : spawn(resolved, {
          shell: true,
          cwd: input.cwd?.trim() ? input.cwd : os.homedir(),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: resolvedEnv.env,
          // POSIX:自成进程组,超时/abort 时 kill(-pid) 才能连 shell 的子进程一起杀
          // (见 proc-util killProcessTree);Windows 忽略此参数,树杀走 taskkill /T。
          detached: process.platform !== 'win32',
        });
      } catch (err) {
        settle({ exitCode: null, spawnError: err instanceof Error ? err.message : String(err) });
        return;
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (stdout.length + text.length > OUTPUT_CAP) stdoutTruncated = true;
        stdout = capAppendBase(stdout, text, OUTPUT_CAP);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (stderr.length + text.length > OUTPUT_CAP) stderrTruncated = true;
        stderr = capAppendBase(stderr, text, OUTPUT_CAP);
      });
      child.on('error', (err) => {
        settle({ exitCode: null, spawnError: err.message });
      });
      if (nodeScript && process.versions.electron && timer) {
        // Desktop bounds its own pipe drain after exit. The execution deadline
        // applies only while the utility process is still running.
        child.once('exit', () => clearTimeout(timer));
      }
      child.on('close', (code) => {
        settle({ exitCode: code });
      });

      // stdin JSON 上下文:脚本不读也无妨。写失败(脚本秒退不接 stdin)静默忽略。
      try {
        child.stdin?.on('error', () => undefined);
        child.stdin?.write(JSON.stringify(input.stdinPayload));
        child.stdin?.end();
      } catch {
        /* ignore stdin write failures */
      }
    };
    if (nodeScript) {
      start({ env });
    } else {
      void resolveHookNodeEnv(env, { legacy, webhookHealthy }).then(
        start,
        error => settle({ exitCode: null, spawnError: String(error) }),
      );
    }
  });
}

/** 给 run 错误、通知和日志共用的前置检查失败摘要。 */
export function formatPreRunHookFailure(result: PreRunHookResult): string {
  const plugin = result.missingPlugin;
  if (plugin) {
    const label = plugin.name ? `"${plugin.name}" (${plugin.ghostId})` : `"${plugin.ghostId}"`;
    return `pre-run hook failed: plugin ${label} is ${
      plugin.installed ? 'not enabled' : 'not installed'
    }, so its check script is missing. ${plugin.installed ? 'Enable' : 'Install'} the plugin to resume this task.`;
  }
  if (result.status === 'timed_out') return result.error ?? 'pre-run hook timed out';
  if (result.error) return `pre-run hook failed: ${result.error}`;
  // Use the script's own stderr to give the user a reason alongside the exit code.
  // Bounded like script-mode failures, which already carry their stderr tail.
  const reason = stderrFailureReason(result.stderr, result.stderrTruncated);
  return `pre-run hook failed with exit code ${result.exitCode ?? 'unknown'}${reason ? `: ${reason}` : ''}`;
}
