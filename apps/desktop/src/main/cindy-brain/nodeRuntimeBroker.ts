import type {
  DeviceAuthorizationHandle,
  DeviceAuthorizationInput,
  PluginAuthorizationHandle,
  PluginAuthorizationInput,
} from '../plugin-oauth/deviceCard.js';
import { parseDeviceAuthorizationUrl } from '@cindy/device-link';
import { AcpConnectionClosedError, AgentStartupCleanupPendingError, AgentStartupStoppedError } from '@cindy/maker-core';
import { ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { bindDeviceAuthorizationTarget, bindPluginAuthorizationTarget } from '../plugin-oauth/targetPolicy.js';
/**
 * nodeRuntimeBroker — 随意识安装的本地 Node 工作进程守门与 stdio 中继。
 *
 * 安全边界：
 * - 只执行已安装目录内、ghost.json 明确声明的单个 JS 入口；无 command / args / shell；
 * - 子进程拥有当前系统用户级本机权限，绝不把它描述成系统沙箱；
 * - 子进程不能直接拿到 Cindy IPC。宿主工具走引导层私有通道进入与逻辑页相同的
 *   host-tool-request 守门；其它能力仍由 main.js 经 contextBridge 进入对应 slot；
 * - 一段启用的意识最多一个 Node 进程，多会话复用；按需启动、闲置关闭，
 *   停用/更新/卸载/主机退出时由上层 stop；原位更新另用 stopAndWait，等旧进程
 *   真正退出后才可替换其安装目录；
 * - MCP 只开放 client→server 调用。server 反向请求 Cindy 能力恒回 -32601。
 * - 代启子进程(childSpawn)不是上述铁律的例外:控制帧走引导层私藏的
 *   parentPort(插件代码摸不到),能要到的唯一东西是"再跑一个包内申报过的
 *   JS"——没有任何 Cindy 能力面;子进程原样 stdio 由主机纯字节中继,不参与
 *   协议;worker 死/停即级联收全家。
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';


import type {
  GhostNodeChildToHostMessage,
  GhostNodeChildToWorkerMessage,
  GhostPipeEventPush,
  GhostPipeNodeResult,
  InstalledGhost,
} from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { GHOST_SAVED_CREDENTIAL_MARKER } from '../../shared/pluginAccountReuse.js';
import {
  approvedGhostHarnesses,
  GHOST_NODE_CHILD_MODE_FLAG,
  GHOST_NODE_MAX_CHILDREN_PER_GHOST,
  GHOST_NODE_REQUEST_MAX_TOTAL_MS,
  isGhostNodeMcpReservedMethod,
  parseGhostNodeChildToHostMessage,
} from '../../shared/ghost.js';
import { isGhostOwnerScopeUsable, type GhostOwnerScope } from './ghostOwnerScope.js';
import {
  GHOST_HARNESS_ACCOUNT_DIR_ARG,
  GHOST_ENTERPRISE_MODEL_RELAY_URL_ARG,
  GHOST_ENTERPRISE_MODEL_RELAY_TOKEN_ENV,
  GHOST_ENTERPRISE_MODEL_RELAY_METADATA_ENV,
  GHOST_HARNESS_GUEST_WORKSPACE_ARG,
  GHOST_HARNESS_HOST_TOOLS_ONLY_ARG,
  GHOST_HARNESS_HOST_MODEL_ID_ENV,
  GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV,
  GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV,
  GHOST_HARNESS_REMOTE_WORKSPACE_ARG,
} from '@cindy/plugin-protocol';

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_START_TIMEOUT_MS = 10_000;
/** 停止后先给进程自行收尾的窗口；到点再 SIGKILL。 */
const PROCESS_STOP_GRACE_MS = 2_000;
/** 原位更新绝不能无限等退出；给 SIGKILL 的 exit 事件留足缓冲，避免高负载下误判超时。 */
const PROCESS_STOP_WAIT_TIMEOUT_MS = PROCESS_STOP_GRACE_MS + 1_000;
/**
 * 启动失败重试(2026-07-24):Windows 上杀软实时扫描刚写入的 .vite 产物 /
 * 刚更新的 app.asar 时,子进程读引导入口会瞬时 ACCESS_DENIED(表现为
 * "EPERM: operation not permitted, open …nodeRuntimeWorkerProcess.js" 后
 * 立即退出)。这类失败几百毫秒内自愈,给"fork 抛错 / 就绪前退出"留有界
 * 重试;启动超时不重试——进程活着只是没就绪,重跑只会成倍拉长等待。
 */
const WORKER_START_ATTEMPTS = 3;
const WORKER_START_RETRY_DELAYS_MS = [250, 750] as const;
/** 启动期 stderr 只留头部这么多字符,够提取一行诊断,不给日志灌洪。 */
const STARTUP_STDERR_CAP = 4_096;
/**
 * 意外死亡诊断(2026-07-26):引导层先发 ready、后 require 插件入口,所以"插件
 * 模块加载期抛错"这类崩溃落在启动期之后——startupStderr 那条路截不到,在途
 * 请求只会收到干巴巴的"已退出(code=1)"。真实案例:某插件在 Windows 上
 * defineProperty(process, 'stdin') 抛 TypeError,主进程日志里有完整栈,插件与
 * Agent 侧却一无所知,只能翻日志才知道为什么。这里另留 stderr **尾部**——崩溃
 * 摘要出现在最后,与启动期的头部截存互补。
 */
const EXIT_STDERR_CAP = 4_096;
/** 尾部 stderr 只在紧邻退出时可信;更早的日志与本次死亡无关,拼进错误只会误导。 */
const EXIT_STDERR_LOOKBACK_MS = 5_000;
const MAX_REQUEST_TIMEOUT_MS = 120_000;
const MAX_PENDING_REQUESTS = 32;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_STDIO_LINE_BYTES = 4 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2025-06-18';

interface NodeWorkerReadable {
  on(event: 'data', listener: (chunk: Buffer | string) => void): this;
  once?(event: 'end', listener: () => void): this;
}

interface NodeWorkerWritable {
  destroyed?: boolean;
  write(chunk: string): boolean;
}

/** 生产使用 utilityProcess 适配器；最小接口便于纯单测注入假进程。 */
export interface NodeWorkerProcess {
  stdin: NodeWorkerWritable;
  stdout: NodeWorkerReadable;
  stderr: NodeWorkerReadable;
  /** 宿主日志消费者须隐藏原始 stderr；不改变字节流或业务中继。 */
  redactStderr?: boolean;
  /** Host-only stop context, bound to this process; never supplied by the plugin. */
  hostStopReason?: 'plugin-update' | 'enterprise-model-relay-revoked';
  pid?: number;
  killed?: boolean;
  /** Confirm OS absence and emit the existing exit lifecycle once, when supported. */
  reconcileExit?(): boolean;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  once(event: 'spawn', listener: () => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
  off?(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
  kill(signal?: NodeJS.Signals): boolean;
  /**
   * 诊断-only 的 main 侧观测；不得用于放行业务请求。晚订阅只安全回放已
   * 观测的 utility-process-spawned。
   */
  onStartupObservation?(listener: (observation: NodeWorkerStartupObservation) => void): void;
  /** Diagnostic-only adapter facts; absent on test/custom process implementations. */
  readStartupState?(): NodeWorkerStartupState;
  /** 订阅 worker 引导层就绪后经 parentPort 上行的控制帧(代启子进程用;可选)。 */
  onControl?(listener: (message: unknown) => void): void;
  /** 给 worker 引导层下行一条控制帧(代启结果/子进程输出等;可选)。 */
  sendControl?(message: unknown): boolean;
}

export type NodeWorkerStartupStage = 'utility-process-spawned' | 'parent-port-ready';

export interface NodeWorkerStartupObservation {
  stage: NodeWorkerStartupStage;
  pid?: number;
}

/** Main-only facts sampled at a failed startup deadline; never gate readiness. */
export interface NodeWorkerStartupState {
  messageCount: number;
  readySeen: boolean;
  adapterReady: boolean;
}

type NodeWorkerObservedTimeoutClass = 'native-not-observed' | 'native-observed-ready-not-observed';

export type NodeRuntimeObservedMainWindowState =
  'absent' | 'hidden' | 'minimized' | 'visible-unfocused' | 'focused' | 'unknown';

export type NodeRuntimeObservedScreenState = 'active' | 'idle' | 'locked' | 'unknown';

export interface NodeRuntimeStartAttemptContext {
  observedMainWindowState: NodeRuntimeObservedMainWindowState;
  observedScreenState: NodeRuntimeObservedScreenState;
}

export interface GhostNodePluginRuntimeDiagnostics {
  workerEntries: string[];
  startingWorkerEntries: string[];
  harnessProcessCount: number;
  harnessSpawnBlocked: boolean;
  stopped: boolean;
  liveProcessCount: number;
}

export interface GhostNodeRuntimeDiagnosticsSnapshot {
  destroyed: boolean;
  byGhost: Record<string, GhostNodePluginRuntimeDiagnostics>;
}

export type ResolvePluginChildExtraEnv = (baseEnv: NodeJS.ProcessEnv) => Record<string, string> | undefined;

export interface GhostNodeRuntimeBrokerDeps {
  getGhost(id: string): InstalledGhost | null;
  /** 宿主要求这个实例暂不启动时返回原因(如换库后缓存没清掉、需要重启应用)。 */
  startBlockedReason?(id: string): string | null;
  openSecretInput?: (input: import('./nodeSecretSetup.js').NodeSecretSetupInput) => Promise<boolean>;
  /** Main's exact live tool-call lookup; a plugin cannot select another call's owner. */
  getCallSignal?: (ghostId: string, callId: string) => AbortSignal | null;
  getCallSessionId?: (ghostId: string, callId: string) => string | null;
  openDeviceAuthorization?: (input: DeviceAuthorizationInput) => DeviceAuthorizationHandle;
  openAuthorization?: (input: PluginAuthorizationInput) => PluginAuthorizationHandle;
  ownerScope?: GhostOwnerScope;
  /**
   * 读取当前插件自己声明的 Node 凭证。生产接 safeStorage；返回 null =
   * 未保存或保险库不可用。调用方不得记录返回值。
   */
  readSecret?: (ghostId: string, secretKey: string) => string | null;
  authenticatedFetch?: (ghostId: string, request: Record<string, unknown>, authorization: string,
    assertCurrent: () => void, signal: AbortSignal) => Promise<unknown>;
  hostToolRequest?: (ghostId: string, payload: unknown, current: () => boolean) => Promise<unknown>;
  /** Explicit disable/update/uninstall releases Host-owned resources; idle worker exit does not. */
  onStopped?(ghostId: string): void;
  /**
   * stopAndWait 超时后，旧进程最终都已退出，且没有更新的 stop 接手。宿主据此恢复插件的
   * 在场状态(解除执行引擎启动闸、常驻实例重新点火)，自查启用与可用性。
   */
  onStopSettledLate?(ghostId: string): void;
  networkRequest?: (ghostId: string, payload: Record<string, unknown>) => Promise<unknown>;
  secretSaved?: (ghostId: string, secretKey: string) => boolean;
  /** 只解析本插件显式引用的 OAuth 槽；不交付 refresh token。 */
  resolveOauthSecret?: (ghostId: string, secretKey: string, accountId?: string) => Promise<
    { ok: true; accessToken: string } | { ok: false; error: string }
  >;
  spawnProcess: (entryPath: string, cwd: string, ghostId: string, inheritEnv?: boolean) => NodeWorkerProcess;
  /** 代启原样 stdio 子进程(childSpawn;缺省用 utilityProcess 适配器)。 */
  spawnChildProcess: (
    entryPath: string,
    cwd: string,
    ghostId: string,
    args: string[],
    inheritEnv?: boolean,
    harnessProxy?: string,
    resolveExtraEnv?: ResolvePluginChildExtraEnv,
    overrideEnv?: Readonly<Record<string, string>>,
  ) => NodeWorkerProcess;
  /** Desktop local ACP only. Resolve the loopback listener before the synchronous checked fork. */
  prepareLocalHarnessProxy?: () => Promise<string | undefined> | undefined;
  /**
   * Local ACP harness spawns only (skipped for remote/guest workspaces and non-harness workers).
   * Resolves toolchain thread caps against the prepared child env without overwriting existing keys.
   */
  resolveLocalHarnessExtraEnv?: ResolvePluginChildExtraEnv;
  sendToGhost?: (ghostId: string, payload: GhostPipeEventPush) => void;
  /** Optional host activity timestamp hook for interactive RPC calls. */
  onActivity?(ghostId: string): void;
  /** Optional hook for plugin-initiated autonomous network/host-tool requests (falls back to onActivity). */
  onAutonomousActivity?(ghostId: string): void;
  now?: () => number;
  /** 测试注入；生产诊断时钟与业务计时分离。 */
  diagnosticNow?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
  /** 每次启动尝试恰好读取一次的粗粒度宿主快照；异常不得影响 fork。 */
  getStartAttemptContext?: () => NodeRuntimeStartAttemptContext;
  /** 生产由 main 单例注入；测试可显式注入。 */
  appRunId?: string;
  /** 测试注入；生产每次 startWorkerOnce 生成随机 128-bit 标识。 */
  createAttemptId?: () => string;
  log?: {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

function debugDiagnostic(
  log: GhostNodeRuntimeBrokerDeps['log'],
  message: string,
  meta: Record<string, unknown>,
): void {
  try {
    log?.debug?.(message, meta);
  } catch {
    // 诊断输出永不影响进程生命周期。
  }
}

function warnDiagnostic(
  log: GhostNodeRuntimeBrokerDeps['log'],
  message: string,
  meta: Record<string, unknown>,
): void {
  try {
    log?.warn(message, meta);
  } catch {
    // 诊断输出永不影响进程生命周期。
  }
}

function readDiagnosticPid(child: NodeWorkerProcess): number | undefined {
  try {
    const pid = child.pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

type NodeWorkerStartupDiagnosticState = {
  messageCount: number | 'unknown';
  readySeen: boolean | 'unknown';
  adapterReady: boolean | 'unknown';
};

function readDiagnosticStartupState(child: NodeWorkerProcess): NodeWorkerStartupDiagnosticState {
  const unknown: NodeWorkerStartupDiagnosticState = {
    messageCount: 'unknown',
    readySeen: 'unknown',
    adapterReady: 'unknown',
  };
  try {
    const state = child.readStartupState?.();
    if (!state) return unknown;
    let messageCount: number | 'unknown' = 'unknown';
    let readySeen: boolean | 'unknown' = 'unknown';
    let adapterReady: boolean | 'unknown' = 'unknown';
    try {
      const value = state.messageCount;
      messageCount = Number.isSafeInteger(value) && value >= 0 ? value : 'unknown';
    } catch {
      // A custom adapter may expose throwing diagnostic fields.
    }
    try {
      readySeen = typeof state.readySeen === 'boolean' ? state.readySeen : 'unknown';
    } catch {
      // A custom adapter may expose throwing diagnostic fields.
    }
    try {
      adapterReady = typeof state.adapterReady === 'boolean' ? state.adapterReady : 'unknown';
    } catch {
      // A custom adapter may expose throwing diagnostic fields.
    }
    return {
      messageCount,
      readySeen,
      adapterReady,
    };
  } catch {
    return unknown;
  }
}

/** Best-effort state exposed by Electron's UtilityProcess adapter, not OS polling. */
/** Adapter fact only; false means the adapter has not marked it killed, not OS liveness. */
function readDiagnosticAdapterKilled(child: NodeWorkerProcess): boolean | 'unknown' {
  try {
    return typeof child.killed === 'boolean' ? child.killed : 'unknown';
  } catch {
    return 'unknown';
  }
}

interface PendingRpc {
  manifestSnapshot: string;
  approvalRevision?: string;
  hostAbort: AbortController;
  hostRequests?: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  /** 沉默窗口(毫秒;续命重臂时用)。 */
  timeoutMs: number;
  /** 绝对截止时刻(this.now() 口径);null = 不续命(旧语义,总时长即 timeoutMs)。 */
  deadlineAt: number | null;
  /** 超时收尾(初臂/续命共用同一段收尾逻辑)。 */
  expire(): void;
  ownerScopeSnapshot: unknown;
  signal?: AbortSignal;
  callId?: string;
  authorization?: DeviceAuthorizationHandle;
  authorizationStarted?: boolean;
  cancel(): void;
  cleanup(): void;
}

/** 宿主代启的原样 stdio 子进程(childSpawn;挂在某个 worker 名下)。 */
interface ChildProcEntry {
  childId: string;
  rpcId?: string;
  entryRel: string;
  proc: NodeWorkerProcess;
  hardKillTimer: NodeJS.Timeout | null;
  stopping: boolean;
}

/** Cindy 主进程启动的任务执行引擎进程(harness;不挂在任何 worker 名下)。 */
interface HarnessProcEntry {
  revokeModelRelay?: () => void;
  ghostId: string;
  harnessId: string;
  proc: NodeWorkerProcess;
  hardKillTimer: NodeJS.Timeout | null;
  stopping: boolean;
}

/** 每个引擎进程写入插件日志的 stderr 字符总量上限。 */
const HARNESS_STDERR_LOG_CAP = 64 * 1024;

/** 安装身份:目录 + 批准版本。语言切换只换清单视图,不算变化。 */
function harnessIdentity(ghost: InstalledGhost): string {
  return `${ghost.dir}\u0000${ghost.approval?.state === 'approved' ? ghost.approval.revision : ''}`;
}

/** 已 fork 但尚未完成 spawn 握手的代启子进程。 */
interface StartingChildProcEntry {
  exited: boolean;
  ghostId: string;
  proc: NodeWorkerProcess;
  hardKillTimer: NodeJS.Timeout | null;
  stopping: boolean;
}

interface WorkerEntry {
  ghost: InstalledGhost;
  /** The approved install is stable; the manifest is a locale-dependent view. */
  hostToolIdentity: { dir: string; approvalRevision: string | undefined };
  ownerScopeSnapshot: unknown;
  /** 本进程对应的入口(相对路径;主入口 = manifest.node.entry)。 */
  entryRel: string;
  child: NodeWorkerProcess;
  /** 就绪握手完成前为 true:此阶段的退出由 ensureWorker 统一报告(可能重试),handleExit 不发 crashed。 */
  startupPhase: boolean;
  /** 诊断-only 启动阶段；不参与 ready 放行。 */
  startupStages: Set<NodeWorkerStartupStage>;
  /** 诊断相关性；不参与任何生命周期判定。 */
  appRunId: string;
  attemptId: string;
  diagnosticPid?: number;
  /** 主动停止开始时间，仅供既有 exit 回调计算观测延迟。 */
  stoppingStartedAt?: number;
  /** 启动期 stderr 头部截存,失败时提取一行诊断拼进错误消息(如杀软拦截的 EPERM)。 */
  startupStderr: string;
  /** stderr 尾部按段带时间戳截存,退出时只取回看窗口内的段拼接诊断。 */
  stderrSegments: Array<{ text: string; at: number }>;
  /** segments 总字符数(增量维护,避免每次 reduce)。 */
  stderrTotalChars: number;
  /** stderr 也可能把多字节字符切在两个 Buffer 之间,与 stdout 同理需流式解码。 */
  stderrDecoder: StringDecoder;
  /** stdout 的 UTF-8 字节可能把一个汉字切在两个 chunk 之间，必须流式解码。 */
  stdoutDecoder: StringDecoder;
  stdoutBuffer: string;
  nextId: number;
  pending: Map<string, PendingRpc>;
  /** Autonomous Host calls can wait for native consent without an Agent RPC. */
  hostToolRequests: number;
  networkRequests: number;
  /** 本 worker 名下代启的子进程(childId → 记账;级联生死)。 */
  children: Map<string, ChildProcEntry>;
  idleTimer: NodeJS.Timeout | null;
  hardKillTimer: NodeJS.Timeout | null;
  mcpInitPromise: Promise<void> | null;
  stopping: boolean;
  /** 曾发给本 worker 的凭证明文(stderr 及退出诊断脱敏用;settleExit 后立即清空)。 */
  exposedSecretValues: Set<string>;
  privateSecretValues: Set<string>;
  /** exit 后 stderr drain 用:非 null 表示进程已退出、正在等待管道排空。 */
  exitDrain: {
    code: number | null;
    signal: string | null;
    error: Error | null;
    timer: NodeJS.Timeout;
    exitedAt: number;
    exitObservedAt: number;
    gen: number;
  } | null;
}

class NodeRpcError extends Error {
  constructor(
    readonly kind: 'exit' | 'protocol' | 'timeout' | 'remote' | 'cancelled',
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/**
 * 工作进程启动失败:retryable 决定 ensureWorker 是否值得再试一次;
 * silent = 状态已由别处如实播报(如 stop 时的 'stopped'),不再补发 'crashed'。
 */
class WorkerStartError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly silent = false,
    readonly ownerBoundary = false,
    readonly diagnostic?: {
      error: string;
    },
  ) {
    super(message);
  }
}

interface StartAttemptDiagnostic {
  appRunId: string;
  attemptId: string;
  observedMainWindowState: NodeRuntimeObservedMainWindowState;
  observedScreenState: NodeRuntimeObservedScreenState;
  observedStages: Set<NodeWorkerStartupStage>;
  messageCount?: number | 'unknown';
  readySeen?: boolean | 'unknown';
  adapterReady?: boolean | 'unknown';
  adapterKilledAtDeadline?: boolean | 'unknown';
  pid?: number;
  observedTimeoutClass?: NodeWorkerObservedTimeoutClass;
  observedStagesAtDeadline?: NodeWorkerStartupStage[];
}

function randomDiagnosticId(): string | null {
  try {
    return randomUUID().replaceAll('-', '');
  } catch {
    return null;
  }
}

const STARTUP_STAGE_ORDER: readonly NodeWorkerStartupStage[] = [
  'utility-process-spawned',
  'parent-port-ready',
];

/**
 * 从 stderr 里挑最有诊断价值的一行(优先含 error 的行),截短拼进失败消息。
 * preferLast: true 时从末尾向前搜索(退出诊断,最后的 error 行更可能是死因);
 *             false 时从头向后搜索(启动诊断,首条 error 最相关)。
 */
function stderrHint(text: string, preferLast = false): string | null {
  const lines = text
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const fallback = preferLast ? lines[lines.length - 1] : lines[0];
  const isDiagnostic = (s: string) => /error|fatal|exception|panic|abort/i.test(s);
  const errorLine = preferLast
    ? lines.findLast(isDiagnostic)
    : lines.find(isDiagnostic);
  const line = errorLine ?? fallback;
  return sanitizePathsInHint(line).slice(0, 240);
}

function sanitizePathsInHint(hint: string): string {
  const basename = (p: string) => p.split(/[/\\]/).pop() ?? p;
  return hint
    // 双引号包裹(内部允许 ')
    .replace(/"((?:[A-Za-z]:[/\\]|\\\\[^"]+|\/)[^"]+)"/g, (_, p) => `"${basename(p)}"`)
    // 单引号包裹(内部允许 ")
    .replace(/'((?:[A-Za-z]:[/\\]|\\\\[^']+|\/)[^']+)'/g, (_, p) => `'${basename(p)}'`)
    .replace(/[A-Za-z]:[/\\][^")\]\n]*/g, basename)
    .replace(/\\\\[^")\]\n]*/g, basename)
    // 多段 POSIX 路径;(?<![:/]) 排除 URL scheme 和连续斜杠
    .replace(/(?<![:/])\/(?:[^/")\]\n]+\/)+[^")\]\n]*/g, basename)
    // 单段 POSIX 绝对路径(/.ssh、/_private、/123mount 等)
    .replace(/(?<![:/])\/[^\s/")\]\n:,][^\s")\]\n:,]*(?=[\s")\]\n:,]|$)/g, basename);
}


function errorResult(
  errorCode: Extract<GhostPipeNodeResult, { ok: false }>['errorCode'],
  message: string,
  data?: unknown,
): GhostPipeNodeResult {
  return { ok: false, errorCode, message, ...(data !== undefined ? { data } : {}) };
}

function clearHostSecrets(secrets: Record<string, string> | undefined): void {
  if (!secrets) return;
  for (const key of Object.keys(secrets)) secrets[key] = '';
}

/**
 * 每意识的本地 Node 工作进程生命周期与 JSON-RPC stdio 中继。
 * 多进程窄版(2026-07-23):主入口之外,manifest.node.entries 申报的每个额外
 * 入口各占一个进程(按 ghostId+entry 记账);仍只能跑包内申报过的 JS,不是
 * 任意命令执行。stop(ghostId) 收掉该意识全部进程。
 */
export class GhostNodeRuntimeBroker {
  private readonly secretInputCalls = new Set<string>();
  /**
   * key = `ghostId::entryRel`(entryRel = 主入口或申报的额外入口;ghostId 与
   * 安全相对路径的字符集都不含 ":",拼接无歧义)。
   */
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly appRunId: string;

  constructor(private readonly deps: GhostNodeRuntimeBrokerDeps) {
    this.appRunId = /^[0-9a-f]{16,64}$/.test(deps.appRunId ?? '') ? deps.appRunId! : 'unknown';
  }

  private createStartAttemptDiagnostic(): StartAttemptDiagnostic {
    const mainWindowStates: readonly NodeRuntimeObservedMainWindowState[] = [
      'absent',
      'hidden',
      'minimized',
      'visible-unfocused',
      'focused',
      'unknown',
    ];
    const screenStates: readonly NodeRuntimeObservedScreenState[] = [
      'active',
      'idle',
      'locked',
      'unknown',
    ];
    let observedMainWindowState: NodeRuntimeObservedMainWindowState = 'unknown';
    let observedScreenState: NodeRuntimeObservedScreenState = 'unknown';
    try {
      const observed = this.deps.getStartAttemptContext?.();
      if (observed && mainWindowStates.includes(observed.observedMainWindowState)) {
        observedMainWindowState = observed.observedMainWindowState;
      }
      if (observed && screenStates.includes(observed.observedScreenState)) {
        observedScreenState = observed.observedScreenState;
      }
    } catch {
      // 诊断快照或其只读字段失败不能影响 fork。
    }
    let attemptId: string | undefined;
    try {
      const candidate = this.deps.createAttemptId?.();
      if (candidate && /^[0-9a-f]{16,64}$/.test(candidate)) attemptId = candidate;
    } catch {
      // 测试注入异常同样不得影响启动。
    }
    return {
      appRunId: this.appRunId,
      attemptId: attemptId ?? randomDiagnosticId() ?? 'unknown',
      observedMainWindowState,
      observedScreenState,
      observedStages: new Set(),
    };
  }

  private startupSettlementMeta(
    attempt: StartAttemptDiagnostic,
    outcome: 'ready' | 'failed' | 'cancelled',
  ): Record<string, unknown> {
    return {
      appRunId: attempt.appRunId,
      attemptId: attempt.attemptId,
      outcome,
      ...(attempt.observedStagesAtDeadline
        ? { observedStagesAtDeadline: attempt.observedStagesAtDeadline }
        : {
            observedStagesAtSettle: STARTUP_STAGE_ORDER.filter((stage) =>
              attempt.observedStages.has(stage),
            ),
          }),
      ...(attempt.pid !== undefined ? { pid: attempt.pid } : {}),
    };
  }

  private static keyOf(ghostId: string, entryRel: string): string {
    return `${ghostId}::${entryRel}`;
  }

  private static instanceId(ghost: InstalledGhost): string {
    return installedGhostStoragePart(ghost);
  }

  stateOf(ghostId: string): 'off' | 'running' {
    for (const entry of this.workers.values()) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId) return 'running';
    }
    return 'off';
  }

  isRunningInstall(ghost: InstalledGhost): boolean {
    for (const { ghost: loaded, startupPhase, stoppingStartedAt } of this.workers.values()) {
      if (!startupPhase && stoppingStartedAt === undefined &&
          GhostNodeRuntimeBroker.instanceId(loaded) === GhostNodeRuntimeBroker.instanceId(ghost) &&
          loaded.approval.state === 'approved' && ghost.approval.state === 'approved' &&
          loaded.approval.revision === ghost.approval.revision) return true;
    }
    return false;
  }

  /** Whether any Node worker of this plugin currently has in-flight RPCs or autonomous host/network requests. */
  hasPendingRequestsFor(ghostId: string): boolean {
    for (const entry of this.workers.values()) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) !== ghostId) continue;
      if (entry.pending.size > 0 || entry.hostToolRequests > 0 || entry.networkRequests > 0) {
        return true;
      }
    }
    return false;
  }

  /** resident 档在插件启用/启动时调用；按需档保持零进程。常驻只覆盖主入口。
   *  同时也是 stop() 的对称点:上层完成更新/重启后调用此方法,清除停止标记。 */
  async startResident(ghost: InstalledGhost): Promise<void> {
    this.stoppedGhosts.delete(GhostNodeRuntimeBroker.instanceId(ghost));
    if (ghost.enabled) this.resumeHarnesses(GhostNodeRuntimeBroker.instanceId(ghost));
    if (!ghost.enabled || ghost.manifest.node?.lifecycle !== 'resident') return;
    const ownerScopeSnapshot = this.captureOwnerScope();
    const entry = await this.ensureWorker(ghost, ghost.manifest.node.entry, ownerScopeSnapshot);
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    if (ghost.manifest.node.protocol === 'mcp-stdio') await this.ensureMcpInitialized(entry);
  }

  /** Recovery-only restart for a runtime that was already running on demand. */
  async startForRecovery(ghost: InstalledGhost): Promise<void> {
    this.stoppedGhosts.delete(GhostNodeRuntimeBroker.instanceId(ghost));
    if (ghost.enabled) this.resumeHarnesses(GhostNodeRuntimeBroker.instanceId(ghost));
    if (!ghost.enabled || !ghost.manifest.node) return;
    const ownerScopeSnapshot = this.captureOwnerScope();
    const entry = await this.ensureWorker(ghost, ghost.manifest.node.entry, ownerScopeSnapshot);
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    if (ghost.manifest.node.protocol === 'mcp-stdio') await this.ensureMcpInitialized(entry);
  }

  /**
   * Best-effort pre-warm for an on-demand Node worker before latency-sensitive
   * runtime hooks (`will-model-request` / `did-tool-result`) fire. Respects
   * explicit stop, approval, and start-block state without clearing `stoppedGhosts`.
   */
  async warmOnDemand(ghost: InstalledGhost): Promise<void> {
    if (this.destroyed || !ghost.enabled || ghost.approval.state !== 'approved' || !ghost.manifest.node) return;
    const id = GhostNodeRuntimeBroker.instanceId(ghost);
    if (this.stoppedGhosts.has(id) || this.stateOf(id) === 'running') return;
    if ((this.deps.startBlockedReason?.(id) ?? null) !== null) return;
    const ownerScopeSnapshot = this.captureOwnerScope();
    const entry = await this.ensureWorker(ghost, ghost.manifest.node.entry, ownerScopeSnapshot);
    this.assertOwnerScopeUsable(id, ownerScopeSnapshot);
    if (ghost.manifest.node.protocol === 'mcp-stdio') await this.ensureMcpInitialized(entry);
  }

  /** main.js 的 node-request 入口。 */
  async handleRequest(
    ghostId: string,
    payload: unknown,
    options?: { recordActivity?: boolean },
  ): Promise<GhostPipeNodeResult> {
    const recordActivity = options?.recordActivity !== false;
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || !ghost.manifest.node) {
      return errorResult('PERMISSION_DENIED', '插件未申请本地 Node 权限，或当前未启用');
    }
    // getGhost 确认插件当前已启用——这是按需插件的"后更新/重启边界",
    // 清除 stop() 留下的停止标记,使按需进程可以恢复启动。
    this.stoppedGhosts.delete(ghostId);
    const requestGeneration = this.stopGeneration.get(ghostId)?.value ?? 0;
    const requestManifest = JSON.stringify(ghost.manifest);
    const requestDirectory = ghost.dir;
    const requestStillCurrent = (): boolean => {
      const current = this.deps.getGhost(ghostId);
      return !this.destroyed && current?.enabled === true
        && current.dir === requestDirectory
        && (this.stopGeneration.get(ghostId)?.value ?? 0) === requestGeneration
        && JSON.stringify(current.manifest) === requestManifest;
    };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return errorResult('INVALID_REQUEST', 'node-request 载荷必须是对象');
    }
    const request = payload as Record<string, unknown>;
    if (request.cancelWithCall !== undefined && typeof request.cancelWithCall !== 'boolean') {
      return errorResult('INVALID_REQUEST', 'cancelWithCall must be a boolean');
    }
    if (request.promptSecrets !== undefined && typeof request.promptSecrets !== 'boolean') {
      return errorResult('INVALID_REQUEST', 'promptSecrets must be a boolean');
    }
    if (request.promptSecrets === true && request.cancelWithCall !== true) {
      return errorResult('INVALID_REQUEST', 'Protected credential input requires cancelWithCall');
    }
    if (request.authAccount !== undefined &&
      (typeof request.authAccount !== 'string' || request.authAccount.length === 0 || request.authAccount.length > 64)) {
      return errorResult('INVALID_REQUEST', 'authAccount 必须是 1–64 字符的账号 id');
    }
    if (request.type !== 'node-request') {
      return errorResult('INVALID_REQUEST', '请求类型必须是 node-request');
    }
    let signal: AbortSignal | undefined;
    // callId alone was ignored by older Hosts. Only the new explicit contract
    // changes a legacy RPC's lifetime or grants access to authorization cards.
    if (request.cancelWithCall === true) {
      if (typeof request.callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(request.callId)) {
        return errorResult('INVALID_REQUEST', 'callId must identify the current tool call');
      }
      const current = this.deps.getCallSignal?.(ghostId, request.callId);
      if (!current || current.aborted) return errorResult('CANCELLED', 'The tool call is no longer active');
      signal = current;
    }
    if (
      typeof request.method !== 'string' ||
      !/^[A-Za-z0-9_./:-]{1,128}$/.test(request.method)
    ) {
      return errorResult('INVALID_REQUEST', 'method 必须是 1–128 位安全方法名');
    }
    if (
      request.timeoutMs !== undefined &&
      (typeof request.timeoutMs !== 'number' ||
        !Number.isInteger(request.timeoutMs) ||
        request.timeoutMs < 1_000 ||
        request.timeoutMs > MAX_REQUEST_TIMEOUT_MS)
    ) {
      return errorResult('INVALID_REQUEST', 'timeoutMs 必须是 1000–120000 的整数');
    }
    // 长任务续命(构建等):声明 maxTotalMs 后 timeoutMs 变为"沉默窗口",
    // worker 有动静就续期,绝对上限 15 分钟。不声明 = 旧语义零变化。
    const effectiveTimeoutMs = (request.timeoutMs as number | undefined) ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (
      request.maxTotalMs !== undefined &&
      (typeof request.maxTotalMs !== 'number' ||
        !Number.isInteger(request.maxTotalMs) ||
        request.maxTotalMs < effectiveTimeoutMs ||
        request.maxTotalMs > GHOST_NODE_REQUEST_MAX_TOTAL_MS)
    ) {
      return errorResult(
        'INVALID_REQUEST',
        `maxTotalMs 必须是 ≥ 生效 timeoutMs 且 ≤ ${GHOST_NODE_REQUEST_MAX_TOTAL_MS} 的整数`,
      );
    }
    let paramsJson: string;
    try {
      paramsJson = JSON.stringify(request.params ?? null);
    } catch {
      return errorResult('INVALID_REQUEST', 'params 必须可以转换成 JSON');
    }
    if (Buffer.byteLength(paramsJson, 'utf8') > MAX_REQUEST_BYTES) {
      return errorResult('INVALID_REQUEST', `params 不能超过 ${MAX_REQUEST_BYTES} 字节`);
    }
    // 目标入口(多进程窄版):缺省主入口;指定时必须逐字命中申报清单——
    // 这是"只能跑包内申报过的 JS"的代码边界,不靠作者自觉。
    let entryRel = ghost.manifest.node.entry;
    if (request.entry !== undefined) {
      if (
        typeof request.entry !== 'string' ||
        !(ghost.manifest.node.entries ?? []).includes(request.entry)
      ) {
        return errorResult(
          'INVALID_REQUEST',
          'entry 必须逐字命中 ghost.json 的 node.entries 申报清单(缺省 = 主入口)',
        );
      }
      entryRel = request.entry;
    }
    const secretBindings = (ghost.manifest.node.secretBindings ?? []).filter(
      (binding) =>
        binding.methods.includes(request.method as string) &&
        (binding.entry ?? ghost.manifest.node!.entry) === entryRel,
    );

    if (
      ghost.manifest.node.protocol === 'mcp-stdio' &&
      isGhostNodeMcpReservedMethod(request.method as string)
    ) {
      return errorResult('INVALID_REQUEST', 'MCP 初始化由 Cindy 主机统一管理');
    }

    let ownerScopeSnapshot: unknown;
    try {
      ownerScopeSnapshot = this.captureOwnerScope();
    } catch {
      return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
    }

    let hostSecrets: Record<string, string> | undefined;
    let secretInputCompleted = false;
    const manualBindings = secretBindings.filter(binding => !binding.oauthSecret);
    if (request.promptSecrets === true && manualBindings.length === 0) {
      return errorResult('INVALID_REQUEST', 'This Node method has no manual credential binding');
    }
    // A missing optional credential can prompt only inside the exact live tool
    // call. No account, key or URL can be selected by the plugin's params.
    let needsSecretInput = request.promptSecrets === true;
    try {
      if (signal && !needsSecretInput && this.deps.openSecretInput && this.deps.secretSaved) {
        needsSecretInput = manualBindings.some(binding => !this.deps.secretSaved!(ghostId, binding.key));
      }
    } catch {
      return errorResult('INTERNAL', 'Plugin credential status is unavailable');
    }
    if (manualBindings.length > 0 && needsSecretInput) {
      const callId = typeof request.callId === 'string' ? request.callId : null;
      const sessionId = callId ? this.deps.getCallSessionId?.(ghostId, callId) : null;
      if (signal && callId && sessionId && this.deps.openSecretInput) {
        const inputKey = `${ghostId}\0${callId}`;
        if (this.secretInputCalls.has(inputKey) || this.secretInputCalls.size >= MAX_PENDING_REQUESTS) {
          return errorResult('RATE_LIMITED', 'A protected credential input is already pending');
        }
        const assertCurrent = () => {
          if (signal.aborted || !requestStillCurrent() ||
            !this.ownerScopeUsable(ghostId, ownerScopeSnapshot) ||
            this.deps.getCallSignal?.(ghostId, callId) !== signal ||
            this.deps.getCallSessionId?.(ghostId, callId) !== sessionId) {
            throw new Error('NODE_SECRET_INPUT_UNAVAILABLE');
          }
        };
        this.secretInputCalls.add(inputKey);
        try {
          assertCurrent();
          const saved = await this.deps.openSecretInput({
            ghostId, entry: entryRel, method: request.method as string,
            sessionId, signal, force: request.promptSecrets === true, assertCurrent,
          });
          assertCurrent();
          if (!saved) return errorResult('CANCELLED', 'Plugin credential input was not completed');
          secretInputCompleted = true;
        } catch {
          return errorResult('CANCELLED', 'Plugin credential input is no longer active');
        } finally {
          this.secretInputCalls.delete(inputKey);
        }
      } else if (request.promptSecrets === true) {
        return errorResult('PERMISSION_DENIED', 'Protected credential input requires a live task');
      }
    }
    if (secretBindings.length > 0) {
      hostSecrets = Object.create(null) as Record<string, string>;
      try {
        for (const binding of secretBindings) {
          if (!this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
            clearHostSecrets(hostSecrets);
            return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
          }
          let value: string | null;
          if (binding.oauthSecret !== undefined) {
            const source = ghost.manifest.network?.secrets?.find((s) => s.key === binding.oauthSecret);
            if (source?.source !== 'oauth' || !source.oauth || !this.deps.resolveOauthSecret) {
              clearHostSecrets(hostSecrets);
              return errorResult('PERMISSION_DENIED', 'Node OAuth 凭证声明无效或当前客户端不支持');
            }
            const resolved = await this.deps.resolveOauthSecret(
              ghostId, binding.oauthSecret, request.authAccount as string | undefined,
            );
            if (!requestStillCurrent() || !this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
              clearHostSecrets(hostSecrets);
              return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
            }
            if (!resolved.ok) {
              clearHostSecrets(hostSecrets);
              if (resolved.error === 'HOST_INJECTION_REQUIRED') return errorResult('HOST_INJECTION_REQUIRED', 'Use cindy.fetch for reused accounts');
              // NETWORK also covers resolver timeouts. Keep the existing Node error
              // envelope and never expose resolver details or invalidate the account.
              if (resolved.error === 'NETWORK') return errorResult('INTERNAL', 'OAuth 令牌刷新网络连接失败或超时，请检查网络或代理后重试');
              if (resolved.error === 'REFRESH_FAILED') return errorResult('INTERNAL', 'OAuth 令牌暂时刷新失败，请稍后重试');
              return errorResult('PERMISSION_DENIED', '账号不可用，请在插件详情页检查授权');
            }
            value = resolved.accessToken;
          } else {
            value = this.deps.readSecret?.(ghostId, binding.key) ?? null;
            if (value === GHOST_SAVED_CREDENTIAL_MARKER) {
              clearHostSecrets(hostSecrets);
              return errorResult('HOST_INJECTION_REQUIRED', 'Use cindy.fetch for reused credentials');
            }
          }
          if (value === null) {
            clearHostSecrets(hostSecrets);
            return errorResult(
              'PERMISSION_DENIED',
              `Node 请求需要先配置凭证「${binding.label}」`,
            );
          }
          hostSecrets[binding.key] = value;
        }
        if (!this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
          clearHostSecrets(hostSecrets);
          return errorResult('PERMISSION_DENIED', 'Plugin owner boundary is not stable');
        }
      } catch {
        clearHostSecrets(hostSecrets);
        return errorResult('INTERNAL', '读取 Node 请求所需凭证失败');
      }
    }

    let entry: WorkerEntry;
    try {
      if (signal?.aborted) {
        clearHostSecrets(hostSecrets);
        return errorResult('CANCELLED', 'The tool call was cancelled');
      }
      entry = await this.ensureWorker(ghost, entryRel, ownerScopeSnapshot);
      this.assertOwnerScopeUsable(ghostId, ownerScopeSnapshot);
      if (!requestStillCurrent()) {
        clearHostSecrets(hostSecrets);
        return errorResult('PERMISSION_DENIED', '插件已停止或更新，请重新发起调用');
      }
    } catch (error) {
      clearHostSecrets(hostSecrets);
      if (error instanceof WorkerStartError && error.ownerBoundary) {
        return errorResult('PERMISSION_DENIED', error.message);
      }
      return errorResult(
        'PROCESS_START_FAILED',
        error instanceof Error ? error.message : 'Node 工作进程启动失败',
      );
    }
    if (entry.pending.size >= MAX_PENDING_REQUESTS) {
      clearHostSecrets(hostSecrets);
      return errorResult('RATE_LIMITED', '这个插件同时等待的 Node 请求太多');
    }

    try {
      if (ghost.manifest.node.protocol === 'mcp-stdio') {
        await this.ensureMcpInitialized(entry);
        this.assertOwnerScopeUsable(ghostId, ownerScopeSnapshot);
        if (entry.pending.size >= MAX_PENDING_REQUESTS) {
          return errorResult('RATE_LIMITED', '这个插件同时等待的 Node 请求太多');
        }
      }
      if (hostSecrets) {
        if (!requestStillCurrent()) return errorResult('PERMISSION_DENIED', '插件已停止或更新，请重新发起调用');
        for (const v of Object.values(hostSecrets)) {
          if (v) entry.exposedSecretValues.add(v);
        }
      }
      if (recordActivity) this.deps.onActivity?.(ghostId);
      const pendingResult = this.sendRpc(
        entry,
        request.method,
        request.params ?? null,
        effectiveTimeoutMs,
        request.maxTotalMs as number | undefined,
        hostSecrets,
        ownerScopeSnapshot,
        signal,
        signal ? request.callId as string : undefined,
        secretInputCompleted,
      );
      // writeLine/JSON.stringify 在 sendRpc 内同步完成；随即抹掉本次临时对象，
      // 不让凭证明文跟随 Promise 生命周期常驻在 broker 闭包里。
      if (hostSecrets) {
        clearHostSecrets(hostSecrets);
        hostSecrets = undefined;
      }
      const result = await pendingResult;
      return { ok: true, result };
    } catch (error) {
      if (error instanceof NodeRpcError) {
        if (error.kind === 'cancelled') return errorResult('CANCELLED', error.message);
        if (error.kind === 'timeout') return errorResult('TIMEOUT', error.message);
        if (error.kind === 'exit') return errorResult('PROCESS_EXITED', error.message);
        return errorResult('PROTOCOL_ERROR', error.message, error.data);
      }
      return errorResult('INTERNAL', error instanceof Error ? error.message : String(error));
    } finally {
      if (recordActivity) this.deps.onActivity?.(ghostId);
      clearHostSecrets(hostSecrets);
      this.scheduleIdleStop(entry);
    }
  }

  /* ── 宿主代启子进程(childSpawn,2026-07-23)──────────────────────── */

  /** worker 引导层上行控制帧的总入口:形状不合静默丢,资格逐项查。 */
  private handleWorkerControl(entry: WorkerEntry, raw: unknown): void {
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    const message = parseGhostNodeChildToHostMessage(raw);
    if (!message) return;
    if (message.type === 'network-request') {
      void this.handleNetworkRequest(entry, message); return;
    }
    if (message.type === 'host-tool-request') {
      void this.handleHostToolRequest(entry, message); return;
    }
    if (message.type === 'device-authorize' || message.type === 'plugin-authorize') {
      this.authorizePlugin(entry, message);
      return;
    }
    if (message.type === 'authenticated-fetch') {
      void this.handlePrivateHostRequest(entry, message); return;
    }
    if (message.type === 'spawn-child') {
      void this.spawnChildForWorker(entry, message);
      return;
    }
    const child = entry.children.get(message.childId);
    if (!child || child.stopping) return;
    if (message.type === 'child-stdin') {
      child.proc.stdin.write(message.b64);
    } else if (message.type === 'child-stdin-end') {
      child.proc.sendControl?.({ type: 'stdin-end' });
    } else if (message.type === 'child-kill') {
      this.stopChild(entry, child, false);
    }
  }

  private workerHostCurrent(entry: WorkerEntry): boolean {
    const id = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const ghost = this.deps.getGhost(id);
    return !entry.stopping && this.workers.get(GhostNodeRuntimeBroker.keyOf(id, entry.entryRel)) === entry &&
      this.ownerScopeUsable(id, entry.ownerScopeSnapshot) && ghost?.enabled === true && ghost.dir === entry.hostToolIdentity.dir &&
      ghost.approval?.state === 'approved' && ghost.approval.revision === entry.hostToolIdentity.approvalRevision;
  }

  private async handleNetworkRequest(entry: WorkerEntry, message: Extract<GhostNodeChildToHostMessage, { type: 'network-request' }>) {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    let acquired = false;
    try {
      if (!this.workerHostCurrent(entry) || !this.deps.networkRequest) throw new Error('NODE_HOST_UNAVAILABLE');
      if (entry.networkRequests >= 8) throw new Error('NODE_HOST_BUSY');
      this.clearIdleTimer(entry);
      entry.networkRequests += 1;
      acquired = true;
      (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(ghostId);
      const result = await this.deps.networkRequest(ghostId, { ...message.request, callId: undefined });
      if (!this.workerHostCurrent(entry)) throw new Error('NODE_HOST_UNAVAILABLE');
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: true, result });
    } catch {
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: false });
    } finally {
      if (acquired) {
        entry.networkRequests -= 1;
        (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(ghostId);
        this.scheduleIdleStop(entry);
      }
    }
  }

  private async handleHostToolRequest(entry: WorkerEntry, message: Extract<GhostNodeChildToHostMessage, { type: 'host-tool-request' }>) {
    const id = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const current = () => this.workerHostCurrent(entry);
    const denied = { isError: true, content: [{ type: 'text', text: '{"ok":false,"errorCode":"PERMISSION_DENIED"}' }] };
    const callId = message.rpcId ? entry.pending.get(message.rpcId)?.callId : undefined;
    const forwarded = {
      type: message.type, server: message.server, tool: message.tool, args: message.args,
      ...(callId ? { callId } : {}),
    };
    this.clearIdleTimer(entry);
    entry.hostToolRequests += 1;
    (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(id);
    try {
      const result = current() && this.deps.hostToolRequest ? await this.deps.hostToolRequest(id, forwarded, current) : denied;
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: true, result: current() ? result : denied });
    } catch {
      this.replyToWorker(entry, { type: 'node-host-result', reqId: message.reqId, ok: true, result: denied });
    } finally {
      entry.hostToolRequests -= 1;
      (this.deps.onAutonomousActivity ?? this.deps.onActivity)?.(id);
      this.scheduleIdleStop(entry);
    }
  }

  private async handlePrivateHostRequest(entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'authenticated-fetch' }>) {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const pending = entry.pending.get(message.rpcId);
    const reply = (ok: boolean, result?: unknown) => this.replyToWorker(entry,
      { type: 'node-host-result', reqId: message.reqId, ok, ...(ok ? { result } : {}) });
    const assertCurrent = () => {
      const current = this.deps.getGhost(ghostId);
      if (!pending?.signal || pending.signal.aborted
        || (!pending.callId || this.deps.getCallSignal?.(ghostId, pending.callId) !== pending.signal)
        || entry.pending.get(message.rpcId) !== pending
        || this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry
        || !current?.enabled || current.dir !== entry.ghost.dir
        || JSON.stringify(current.manifest) !== pending.manifestSnapshot
        || (current.approval?.state === 'approved' ? current.approval.revision : undefined) !== pending.approvalRevision
        || !this.ownerScopeUsable(ghostId, pending.ownerScopeSnapshot)) throw new Error('NODE_HOST_UNAVAILABLE');
    };
    let acquired = false;
    try {
      assertCurrent();
      if ((pending!.hostRequests ?? 0) >= 4) throw new Error('NODE_HOST_BUSY');
      pending!.hostRequests = (pending!.hostRequests ?? 0) + 1;
      acquired = true;
        this.rememberPrivateSecret(entry, message.authorization.slice(7));
        if (!this.deps.authenticatedFetch) throw new Error('NODE_FETCH_UNAVAILABLE');
        const result = await this.deps.authenticatedFetch(ghostId,
          { ...message.request, callId: pending!.callId }, message.authorization, assertCurrent, pending!.hostAbort.signal);
        assertCurrent(); reply(true, result);
    } catch { reply(false); }
    finally { if (acquired && pending) pending.hostRequests = Math.max(0, (pending.hostRequests ?? 1) - 1); }
  }

  private authorizePlugin(
    entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'device-authorize' | 'plugin-authorize' }>,
  ): void {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const pending = entry.pending.get(message.rpcId);
    const reply = (ok: boolean, result?: Awaited<PluginAuthorizationHandle['result']>) =>
      this.replyToWorker(entry, message.type === 'device-authorize'
        ? { type: 'device-authorize-result', reqId: message.reqId, ok }
        : { type: 'plugin-authorize-result', reqId: message.reqId, ok, ...(result ? { result } : {}) });
    const sessionId = pending?.signal && pending.callId
      ? this.deps.getCallSessionId?.(ghostId, pending.callId)
      : null;
    if (
      !pending?.signal ||
      !sessionId ||
      !this.isLiveBoundRpc(entry, message.rpcId) ||
      !(message.type === 'device-authorize' ? this.deps.openDeviceAuthorization : this.deps.openAuthorization) ||
      pending.authorizationStarted
    ) {
      reply(false);
      return;
    }
    pending.authorizationStarted = true;
    try {
      const request = message.type === 'device-authorize'
        ? { kind: 'device' as const, url: parseDeviceAuthorizationUrl(message.url) } : message.request;
      const checkTarget = message.type === 'device-authorize'
        ? bindDeviceAuthorizationTarget(entry.ghost.manifest, request.url)
        : bindPluginAuthorizationTarget(entry.ghost.manifest, request);
      const assertCurrent = () => {
        const currentGhost = this.deps.getGhost(ghostId);
        if (!currentGhost || !currentGhost.enabled || currentGhost.dir !== entry.ghost.dir)
          throw new Error('DEVICE_AUTHORIZATION_UNAVAILABLE');
        checkTarget(currentGhost.manifest);
        if (
          entry.pending.get(message.rpcId) !== pending ||
          !this.isLiveBoundRpc(entry, message.rpcId) ||
          !this.ownerScopeUsable(ghostId, pending.ownerScopeSnapshot) ||
          this.deps.getCallSessionId?.(ghostId, pending.callId!) !== sessionId ||
          this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry
        )
          throw new Error('DEVICE_AUTHORIZATION_UNAVAILABLE');
      };
      assertCurrent();
      const input = {
        ghost: { id: ghostId, name: entry.ghost.manifest.name },
        sessionId,
        signal: pending.signal,
        assertCurrent,
        cancel: () => pending.cancel(),
      };
      let handle: DeviceAuthorizationHandle;
      let result: Promise<Awaited<PluginAuthorizationHandle['result']> | undefined>;
      if (message.type === 'device-authorize') {
        handle = this.deps.openDeviceAuthorization!({ ...input, url: request.url });
        result = handle.opened.then(() => undefined);
      } else {
        const authorization = this.deps.openAuthorization!({ ...input, request });
        handle = authorization;
        result = authorization.result;
      }
      pending.authorization = handle;
      void result
        .then(
          value => {
            assertCurrent();
            reply(true, value);
          },
          () => {
            reply(false);
            pending.cancel();
          },
        )
        .catch(() => {
          reply(false);
          pending.cancel();
        });
    } catch {
      reply(false);
      pending.cancel();
    }
  }

  /** 某插件当前在世的代启子进程总数(跨该插件全部 worker)。 */
  private childCountOf(ghostId: string): number {
    let count = 0;
    for (const entry of this.workers.values()) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId) count += entry.children.size;
    }
    return count;
  }

  private reconcileProcessExits(ghostId: string): void {
    for (const proc of [...(this.liveProcesses.get(ghostId) ?? [])]) proc.reconcileExit?.();
  }

  /**
   * 代生在途预约(ghostId → 数量):spawn 要等子进程就绪才记账,并发申请会在
   * 记账前一起挤过数量顶——预约位在检查的同一同步段占坑,堵死这条竞态。
   */
  private readonly childReservations = new Map<string, number>();

  private replyToWorker(entry: WorkerEntry, message: GhostNodeChildToWorkerMessage): void {
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    entry.child.sendControl?.(message);
  }

  /**
   * 代生一个原样 stdio 子进程。守门四连:childSpawn 开关(现查清单,停用即失效)
   * → 入口必须已申报(entry / entries 逐字命中)→ 数量顶 → 路径不越安装目录。
   * 全过才 fork;就绪后先记账、再挂字节中继、最后回执——worker 拿到 ok 时
   * 输出零丢失(Readable 在挂上 data 前自缓冲)。
   */
  private async spawnChildForWorker(
    entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'spawn-child' }>,
  ): Promise<void> {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    this.reconcileProcessExits(ghostId);
    const fail = (reason: string): void => {
      this.deps.log?.warn('ghost node child spawn rejected', { ghostId, reason });
      this.replyToWorker(entry, {
        type: 'spawn-child-result',
        reqId: message.reqId,
        ok: false,
        message: reason,
      });
    };
    // stopAndWait 已开始后不得再 fork 新 child；否则它会落在本轮快照之外，
    // 又把目录替换竞态带回来。仍在世的 worker 必须收到拒绝回执，避免它白等
    // 到自己的请求超时；已被移除的 worker 则不再可安全回信。
    if (this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry) {
      return;
    }
    if (this.stoppedGhosts.has(ghostId)) {
      fail('插件正在停止，不能再启动子进程');
      return;
    }
    if (message.rpcId !== undefined && !this.isLiveBoundRpc(entry, message.rpcId)) {
      fail('The originating Node request is no longer active');
      return;
    }
    if (!this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)) {
      fail('Plugin owner boundary changed before child process dispatch');
      return;
    }
    const ghost = this.deps.getGhost(ghostId);
    const node = ghost?.enabled ? ghost.manifest.node : undefined;
    if (!node || node.childSpawn !== true) {
      fail('插件未声明 node.childSpawn,或当前未启用');
      return;
    }
    const declared = [node.entry, ...(node.entries ?? [])];
    if (!declared.includes(message.entry)) {
      fail('子进程入口必须逐字命中 ghost.json 申报清单(node.entry / node.entries)');
      return;
    }
    const reserved = this.childReservations.get(ghostId) ?? 0;
    if (this.childCountOf(ghostId) + reserved >= GHOST_NODE_MAX_CHILDREN_PER_GHOST) {
      fail(`同时在世的子进程最多 ${GHOST_NODE_MAX_CHILDREN_PER_GHOST} 个`);
      return;
    }
    this.childReservations.set(ghostId, reserved + 1);
    try {
      await this.spawnChildReserved(entry, message, ghostId);
    } finally {
      const left = (this.childReservations.get(ghostId) ?? 1) - 1;
      if (left <= 0) this.childReservations.delete(ghostId);
      else this.childReservations.set(ghostId, left);
    }
  }

  /** 预约位已占的代生主体(spawnChildForWorker 的续段;失败路径自行回执)。 */
  private async spawnChildReserved(
    entry: WorkerEntry,
    message: Extract<GhostNodeChildToHostMessage, { type: 'spawn-child' }>,
    ghostId: string,
  ): Promise<void> {
    const fail = (reason: string): void => {
      this.deps.log?.warn('ghost node child spawn rejected', { ghostId, reason });
      this.replyToWorker(entry, {
        type: 'spawn-child-result',
        reqId: message.reqId,
        ok: false,
        message: reason,
      });
    };
    const entryPath = path.resolve(entry.ghost.dir, ...message.entry.split('/'));
    const root = path.resolve(entry.ghost.dir);
    if (entryPath === root || !entryPath.startsWith(`${root}${path.sep}`)) {
      fail('子进程入口越出插件安装目录');
      return;
    }

    let proc: NodeWorkerProcess;
    try {
      proc = this.deps.spawnChildProcess(
        entryPath,
        root,
        ghostId,
        message.args ?? [],
        entry.ghost.manifest.node?.inheritEnv === true,
      );
    } catch (error) {
      fail(error instanceof Error ? error.message : '子进程启动失败');
      return;
    }
    // fork 已经产生真实 OS 进程，但它要等 child-mode ready 才会写进
    // entry.children。原位更新不能漏掉这段空窗，否则 Windows rename 仍可能
    // 撞上子进程持有的插件文件句柄。
    const startingChild = this.trackStartingChild(ghostId, proc);
    const signal = message.rpcId === undefined ? undefined : entry.pending.get(message.rpcId)?.signal;
    const abortStarting = () => this.stopStartingChild(startingChild, true);
    signal?.addEventListener('abort', abortStarting, { once: true });
    if (signal?.aborted) abortStarting();
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let startTimer: NodeJS.Timeout | null = null;
        const settle = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          if (startTimer) this.clearTimer(startTimer);
          outcome();
        };
        startTimer = this.setTimer(
          () => settle(() => reject(new Error('子进程启动超时'))),
          DEFAULT_START_TIMEOUT_MS,
        );
        startTimer.unref?.();
        proc.once('spawn', () => settle(resolve));
        proc.once('error', (error) => settle(() => reject(error)));
        proc.once('exit', (code) => settle(() => reject(new Error(`子进程启动前退出(code=${code})`))));
        if (proc.reconcileExit?.()) settle(() => reject(new Error('子进程已退出')));
      });
    } catch (error) {
      // error 只表示进程通道失败，不保证 OS 进程已经退出。保留 starting
      // 记账直到真实 exit，并立即强杀；否则后续更新会漏掉仍持有文件句柄的进程。
      this.stopStartingChild(startingChild, true);
      fail(error instanceof Error ? error.message : '子进程启动失败');
      return;
    } finally {
      signal?.removeEventListener('abort', abortStarting);
    }

    // ready resolves asynchronously: an exit in the same turn must not promote
    // a dead process back into children, including custom adapters without probes.
    if (startingChild.exited || proc.reconcileExit?.()) {
      fail('子进程就绪后已退出');
      return;
    }

    // worker 在等待答复期间死了/被停:孩子不能变孤儿,就地收掉。
    if (
      this.workers.get(GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel)) !== entry
      || !this.ownerScopeUsable(ghostId, entry.ownerScopeSnapshot)
      || (message.rpcId !== undefined && !this.isLiveBoundRpc(entry, message.rpcId))
    ) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // no-op
      }
      return;
    }

    // 之后没有 await，先从启动中集合移到正式 children 不会留下可观察空窗。
    this.forgetStartingChild(startingChild);
    const child: ChildProcEntry = {
      childId: randomUUID(),
      ...(message.rpcId !== undefined ? { rpcId: message.rpcId } : {}),
      entryRel: message.entry,
      proc,
      hardKillTimer: null,
      stopping: false,
    };
    entry.children.set(child.childId, child);
    // 子进程在世期间 worker 不许被空闲回收(代理常驻正是这个形态)。
    this.clearIdleTimer(entry);
    proc.stdout.on('data', (chunk) => {
      this.replyToWorker(entry, {
        type: 'child-stdout',
        childId: child.childId,
        b64: Buffer.from(chunk).toString('base64'),
      });
    });
    proc.stderr.on('data', (chunk) => {
      this.replyToWorker(entry, {
        type: 'child-stderr',
        childId: child.childId,
        b64: Buffer.from(chunk).toString('base64'),
      });
    });
    proc.on('exit', (code) => this.handleChildExit(entry, child, code));
    // error 只说明进程通道失败，不证明 OS 进程已经退出。开始有界停止，
    // 但继续保留 children 记账直到真实 exit，供 stopAndWait 快照覆盖。
    proc.on('error', () => this.stopChild(entry, child, false));
    this.deps.log?.info('ghost node child spawned', {
      ghostId,
      entry: message.entry,
      childId: child.childId,
      pid: proc.pid,
    });
    this.replyToWorker(entry, {
      type: 'spawn-child-result',
      reqId: message.reqId,
      ok: true,
      childId: child.childId,
      ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
    });
  }

  private handleChildExit(entry: WorkerEntry, child: ChildProcEntry, code: number | null): void {
    if (entry.children.get(child.childId) !== child) return;
    entry.children.delete(child.childId);
    if (child.hardKillTimer) {
      this.clearTimer(child.hardKillTimer);
      child.hardKillTimer = null;
    }
    if (!entry.stopping) {
      this.replyToWorker(entry, { type: 'child-exit', childId: child.childId, code });
      // 最后一个孩子走了,worker 恢复正常的空闲回收节奏。
      this.scheduleIdleStop(entry);
    }
  }

  /** silent = 级联收尾(worker 已死,孩子不必也无法再收到 child-exit)。 */
  private stopChild(entry: WorkerEntry, child: ChildProcEntry, silent: boolean): void {
    if (child.stopping) return;
    child.stopping = true;
    if (silent) {
      entry.children.delete(child.childId);
    }
    try {
      child.proc.kill('SIGTERM');
      child.hardKillTimer = this.setTimer(() => {
        child.hardKillTimer = null;
        try {
          child.proc.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, PROCESS_STOP_GRACE_MS);
      child.hardKillTimer.unref?.();
    } catch {
      // 已退出即视为停止成功。
    }
  }

  /* ── 任务执行引擎进程(harnesses,2026-11-18)──────────────────────────── */

  /** 当前在世的执行引擎进程(ghostId → 记账;只认真实 exit 移除)。 */
  private readonly harnessProcesses = new Map<string, Set<HarnessProcEntry>>();
  /**
   * stop()/stopAndWait() 置入的启动闸:停用、更新、卸载开始后不得再起引擎进程,直到上层在
   * 「该在场了」的统一入口(启用、更新/回滚完成、应用启动)调用 resumeHarnesses。与
   * stoppedGhosts 分开:后者会被 main.js 的 node-request 清掉,而引擎由 Cindy 主进程发起,
   * 不能借插件页面的请求越过更新窗口。
   */
  private readonly harnessSpawnBlocked = new Set<string>();

  /** 上层确认插件已在场(启用/更新换代/回滚完成)后解除 stop 留下的引擎启动闸。 */
  resumeHarnesses(ghostId: string): void {
    this.harnessSpawnBlocked.delete(ghostId);
    this.cancelProcessDrainWaiters(ghostId);
  }

  /** 某插件当前在世的执行引擎进程数。 */
  harnessProcessCount(ghostId: string): number {
    return this.harnessProcesses.get(ghostId)?.size ?? 0;
  }

  /**
   * 只读运行态诊断快照(供同账号主控/跨电脑诊断使用)。
   * 只返回进程计数、入口相对路径与启动闸状态，绝不含凭证、环境变量或宿主绝对路径。
   */
  getDiagnosticsSnapshot(): GhostNodeRuntimeDiagnosticsSnapshot {
    const byGhost: Record<string, GhostNodePluginRuntimeDiagnostics> = Object.create(null);
    const ensure = (ghostId: string): GhostNodePluginRuntimeDiagnostics => {
      let item = byGhost[ghostId];
      if (!item) {
        item = {
          workerEntries: [],
          startingWorkerEntries: [],
          harnessProcessCount: 0,
          harnessSpawnBlocked: false,
          stopped: false,
          liveProcessCount: 0,
        };
        byGhost[ghostId] = item;
      }
      return item;
    };
    for (const [key, entry] of this.workers) {
      const sep = key.indexOf('::');
      const ghostId = sep >= 0 ? key.slice(0, sep) : GhostNodeRuntimeBroker.instanceId(entry.ghost);
      const item = ensure(ghostId);
      if (!item.workerEntries.includes(entry.entryRel)) item.workerEntries.push(entry.entryRel);
    }
    for (const key of this.startingWorkers.keys()) {
      const sep = key.indexOf('::');
      if (sep <= 0) continue;
      const ghostId = key.slice(0, sep);
      const entryRel = key.slice(sep + 2);
      const item = ensure(ghostId);
      if (entryRel && !item.startingWorkerEntries.includes(entryRel)) item.startingWorkerEntries.push(entryRel);
    }
    for (const [ghostId, set] of this.harnessProcesses) {
      ensure(ghostId).harnessProcessCount = set.size;
    }
    for (const ghostId of this.harnessSpawnBlocked) {
      ensure(ghostId).harnessSpawnBlocked = true;
    }
    for (const ghostId of this.stoppedGhosts) {
      ensure(ghostId).stopped = true;
    }
    for (const [ghostId, set] of this.liveProcesses) {
      ensure(ghostId).liveProcessCount = set.size;
    }
    return { destroyed: this.destroyed, byGhost };
  }

  /**
   * Returns OS PIDs of currently live ACP plugin harness processes (dedicated per-task
   * raw-stdio child processes; never includes shared JSON-RPC plugin workers).
   */
  listHarnessProcessPids(): number[] {
    const pids: number[] = [];
    for (const entries of this.harnessProcesses.values()) {
      for (const entry of entries) {
        const pid = entry.proc.pid;
        if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) pids.push(pid);
      }
    }
    return pids;
  }

  /**
   * 以原样 stdio 模式启动插件声明的任务执行引擎入口(Cindy 主进程发起,一个任务一个进程)。
   *
   * 与 childSpawn 走同一条 utilityProcess「原样 stdio」通道(`spawnChildProcess`),但不经
   * main.js、不挂在任何 worker 名下,因此不要求 `node.childSpawn`:能启动的只有 manifest
   * `harnesses[].entry` 指向、且在 `node.entries` 里申报过的包内 JS,没有命令或参数面。
   *
   * 守门(fork 前同步现查,fork 就绪后再核一次):未在停止/更新窗口、owner 代次可用、插件已
   * 启用且整包批准有效、声明了 node 与该引擎、协议为 `acp`、receipt `approvedHarnesses`
   * 明确批准、入口逐字命中 node.entries、解析后的路径不越出安装目录。引擎由 Cindy 主进程按
   * 用户任务发起(不同于插件自主 childSpawn),与内置引擎一致不设每插件固定进程数上限。
   *
   * 返回的进程:stdin.write 只收 base64 字节串;stdout 是未消费的原始字节流(调用方挂
   * 'data' 前自缓冲);stderr 已由 broker 有界写入插件日志,调用方后挂的监听只看到之后的
   * 片段。插件停用、更新、卸载与账号切换时,broker 在替换安装目录前结束这些进程。
   */
  async spawnHarness(
    ghostId: string,
    harnessId: string,
    options?: {
      remoteWorkspace?: boolean;
      guestWorkspace?: boolean;
      hostToolsOnly?: boolean;
      accountDir?: string;
      hostModelProxy?: import('./pluginHarnesses.js').PluginHarnessHostModelProxyConfig;
    },
  ): Promise<NodeWorkerProcess> {
    const readGhostSafely = (): InstalledGhost | null => {
      try {
        return this.deps.getGhost(ghostId);
      } catch {
        return null;
      }
    };
    const contextDetail = (ghost: InstalledGhost | null, extra?: string): string => {
      const pluginName = ghost?.manifest.name?.trim();
      const parts = [
        pluginName && pluginName !== ghostId ? `plugin=${pluginName}` : null,
        `ghostId=${ghostId}`,
        `harness=${harnessId}`,
        options?.remoteWorkspace ? 'remoteWorkspace=true' : null,
        extra ?? null,
      ].filter((part): part is string => Boolean(part));
      return `(${parts.join(', ')})`;
    };
    const logRejection = (reason: string, ghost: InstalledGhost | null): void => {
      this.deps.log?.warn('ghost harness spawn rejected', {
        ghostId,
        harnessId,
        pluginName: ghost?.manifest.name ?? null,
        enabled: ghost?.enabled ?? null,
        approvalState: ghost?.approval?.state ?? null,
        harnessSpawnBlocked: this.harnessSpawnBlocked.has(ghostId),
        remoteWorkspace: options?.remoteWorkspace === true,
        reason,
      });
    };
    const reject = (reason: string, ghost: InstalledGhost | null, extra?: string, publicMessage?: string): never => {
      const detailed = `${reason} ${contextDetail(ghost, extra)}`;
      logRejection(detailed, ghost);
      throw new AgentStartupStoppedError(new Error(publicMessage ?? detailed));
    };
    const enterprise = options?.hostModelProxy?.enterprise;
    const revokedStartup = () => new AcpConnectionClosedError({
      reason: 'closed-by-client', hostStopReason: 'enterprise-model-relay-revoked',
    });
    const rejectRevokedStartup = (): never => {
      const error = revokedStartup();
      logRejection(error.message, readGhostSafely());
      throw new AgentStartupStoppedError(error);
    };
    // This lease exists only after Desktop admission. Preserve the update cause if
    // a stopped engine is being replaced, rather than treating that stop as revocation.
    if (enterprise && this.stopGeneration.get(ghostId)?.blockingReason !== 'plugin-update'
      && !enterprise.current()) rejectRevokedStartup();
    if (this.destroyed) reject('Plugin runtime is shutting down', null);
    if (this.harnessSpawnBlocked.has(ghostId)) {
      reject('The plugin is stopping or updating; try again after it is enabled', readGhostSafely(), undefined,
        this.stopGeneration.get(ghostId)?.blockingReason === 'plugin-update'
          ? ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE : undefined);
    }
    const ownerScopeSnapshot = this.captureOwnerScope();
    if (!this.ownerScopeUsable(ghostId, ownerScopeSnapshot)) {
      reject('Plugin owner boundary changed', readGhostSafely());
    }
    const ghost = this.deps.getGhost(ghostId);
    const resolved = ghost ? this.resolveHarness(ghost, harnessId) : null;
    if (!ghost || !resolved) {
      return reject(
        'This task engine is not enabled, approved and declared by the plugin',
        ghost,
        `enabled=${ghost?.enabled ?? false}, approval=${ghost?.approval?.state ?? 'missing'}`,
      );
    }
    const identity = harnessIdentity(ghost);
    // Keep this opening's epoch: later stops/resumes must not overwrite its first cause.
    const openingGeneration = this.stopGeneration.get(ghostId) ?? { value: 0 };
    this.stopGeneration.set(ghostId, openingGeneration);
    const generation = openingGeneration.value;

    const stillApproved = (): boolean => {
      const current = this.deps.getGhost(ghostId);
      return !this.destroyed && !this.harnessSpawnBlocked.has(ghostId)
        && (this.stopGeneration.get(ghostId)?.value ?? 0) === generation
        && this.ownerScopeUsable(ghostId, ownerScopeSnapshot)
        && !!current && harnessIdentity(current) === identity && !!this.resolveHarness(current, harnessId);
    };
    let proc: NodeWorkerProcess;
    try {
      // 唯一的启动参数由宿主固定给出(任务的文件与命令在另一台电脑，以及是否为跨账号分享访客),插件仍然没有参数面。
      // 账号目录同样由宿主给出(注册表已核对它是这个引擎的账号目录),插件不能自选路径。
      const entryArgs = [
        ...(options?.guestWorkspace
          ? [GHOST_HARNESS_REMOTE_WORKSPACE_ARG, GHOST_HARNESS_GUEST_WORKSPACE_ARG]
          : options?.remoteWorkspace
            ? [GHOST_HARNESS_REMOTE_WORKSPACE_ARG]
            : []),
        ...(options?.accountDir ? [GHOST_HARNESS_ACCOUNT_DIR_ARG, options.accountDir] : []),
        ...(options?.hostToolsOnly ? [GHOST_HARNESS_HOST_TOOLS_ONLY_ARG] : []),
        ...(enterprise && options?.hostModelProxy ? [GHOST_ENTERPRISE_MODEL_RELAY_URL_ARG, options.hostModelProxy.url] : []),
      ];
      const isLocalWorkspace = !options?.remoteWorkspace && !options?.guestWorkspace;
      const pendingProxy = isLocalWorkspace
        ? this.deps.prepareLocalHarnessProxy?.() : undefined;
      const harnessProxy = pendingProxy ? await pendingProxy : undefined;
      if (pendingProxy && !enterprise && !stillApproved()) throw new Error('The plugin changed while the task engine was starting');
      let resolveExtraEnv: ResolvePluginChildExtraEnv | undefined;
      if (isLocalWorkspace && this.deps.resolveLocalHarnessExtraEnv) {
        resolveExtraEnv = (baseEnv) => {
          try {
            return this.deps.resolveLocalHarnessExtraEnv?.(baseEnv);
          } catch (error) {
            this.deps.log?.warn('failed to resolve local harness extra env (ignored)', {
              ghostId,
              harnessId,
              error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
          }
        };
      }
      if (enterprise && (!isLocalWorkspace || !stillApproved() || !enterprise.current()
        || !ghost.approvedEnterpriseModelRelay?.includes(harnessId))) {
        throw revokedStartup();
      }
      const hostModelEnv: Record<string, string> | undefined = options?.hostModelProxy
        ? enterprise ? {
            [GHOST_ENTERPRISE_MODEL_RELAY_TOKEN_ENV]: options.hostModelProxy.token,
            [GHOST_ENTERPRISE_MODEL_RELAY_METADATA_ENV]: JSON.stringify({
              modelId: enterprise.modelId, protocol: enterprise.protocol,
              contextWindow: enterprise.contextWindow, maxOutputTokens: enterprise.maxOutputTokens,
            }),
          } : {
            [GHOST_HARNESS_HOST_MODEL_PROXY_URL_ENV]: options.hostModelProxy.url,
            [GHOST_HARNESS_HOST_MODEL_PROXY_TOKEN_ENV]: options.hostModelProxy.token,
            [GHOST_HARNESS_HOST_MODEL_PROTOCOL_ENV]: options.hostModelProxy.protocol,
            [GHOST_HARNESS_HOST_MODEL_ID_ENV]: options.hostModelProxy.modelId,
          }
        : undefined;
      proc = hostModelEnv
        ? this.deps.spawnChildProcess(resolved.entryPath, resolved.root, ghostId, entryArgs,
            ghost.manifest.node?.inheritEnv === true, harnessProxy, resolveExtraEnv, hostModelEnv)
        : this.deps.spawnChildProcess(resolved.entryPath, resolved.root, ghostId, entryArgs,
            ghost.manifest.node?.inheritEnv === true, harnessProxy, resolveExtraEnv);
    } catch (error) {
      if (openingGeneration.reason === 'plugin-update') {
        logRejection(error instanceof Error ? error.message : 'Task engine failed to start', ghost);
        throw new AgentStartupStoppedError(new Error(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, { cause: error }));
      }
      if (error instanceof AcpConnectionClosedError && error.info.hostStopReason === 'enterprise-model-relay-revoked') {
        logRejection(error.message, ghost);
        throw new AgentStartupStoppedError(error);
      }
      return reject(error instanceof Error ? error.message : 'Task engine failed to start', ghost);
    }
    // fork 已产生真实 OS 进程:先记账再等握手,stop/stopAndWait 在启动空窗内也能收掉它。
    this.trackLiveProcess(ghostId, proc);
    const entry: HarnessProcEntry = { ghostId, harnessId, proc, hardKillTimer: null, stopping: false,
      ...(enterprise ? { revokeModelRelay: enterprise.revoke } : {}) };
    const processes = this.harnessProcesses.get(ghostId) ?? new Set<HarnessProcEntry>();
    processes.add(entry);
    this.harnessProcesses.set(ghostId, processes);
    let exited = false;
    const whenStopped = new Promise<void>((resolve) => {
      proc.once('exit', () => {
        exited = true;
        this.forgetHarnessProcess(entry);
        resolve();
      });
    });
    // error 不是退出证明:开始有界停止,记账保留到真实 exit。
    proc.on('error', () => this.stopHarnessProcess(entry, true));
    try {
      proc.redactStderr = !!enterprise || ghost.manifest.node?.inheritEnv === true;
      this.logHarnessStderr(entry);
      await new Promise<void>((resolve, fail) => {
        let settled = false;
        const settle = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          this.clearTimer(startTimer);
          outcome();
        };
        const startTimer = this.setTimer(() => settle(() => fail(new Error(`Task engine start timed out ${contextDetail(ghost)}`))), DEFAULT_START_TIMEOUT_MS);
        startTimer.unref?.();
        proc.once('spawn', () => settle(resolve));
        proc.once('error', (error) => settle(() => fail(error)));
        proc.once('exit', (code) => settle(() => fail(new Error(`Task engine exited before it was ready (code=${code}) ${contextDetail(ghost)}`))));
      });
      // Recheck admission after the handshake, before yielding the process.
      if (exited || entry.stopping || !stillApproved() || (enterprise && !enterprise.current())) {
        throw new Error(`The plugin changed while the task engine was starting ${contextDetail(ghost)}`);
      }
    } catch (error) {
      // Test authority before cleanup, which itself revokes the lease. A spontaneous
      // process exit without a host stop reason is still a startup failure.
      const revoked = enterprise && (proc.hostStopReason === 'enterprise-model-relay-revoked'
        || (!exited && !enterprise.current()));
      if (!exited) this.stopHarnessProcess(entry, true);
      const cause = proc.hostStopReason === 'plugin-update'
        ? new Error(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, { cause: error })
        : revoked ? revokedStartup()
        : error instanceof Error ? error : new Error(`Task engine failed to start ${contextDetail(ghost)}`);
      logRejection(cause.message, ghost);
      if (exited) throw new AgentStartupStoppedError(cause);
      throw new AgentStartupCleanupPendingError(cause.message, {
        cause,
        whenStopped,
        retryCleanup: async () => {
          if (exited) return;
          const stopped = this.waitForProcessExit(proc, ghostId);
          try { proc.kill('SIGKILL'); } catch { /* Wait for the exit event. */ }
          await stopped;
        },
      });
    }
    this.deps.log?.info('ghost harness spawned', { ghostId, harnessId, pid: proc.pid });
    return proc;
  }

  /** 现查守门:返回可启动的入口绝对路径,任一条件不满足返回 null。 */
  private resolveHarness(ghost: InstalledGhost, harnessId: string): { entryPath: string; root: string } | null {
    const node = ghost.manifest.node;
    if (!ghost.enabled || ghost.approval?.state !== 'approved' || !node) return null;
    const harness = approvedGhostHarnesses(ghost).find((item) => item.id === harnessId);
    if (!harness || harness.protocol !== 'acp' || !(node.entries ?? []).includes(harness.entry)) return null;
    const root = path.resolve(ghost.dir);
    const entryPath = path.resolve(root, ...harness.entry.split('/'));
    if (entryPath === root || !entryPath.startsWith(`${root}${path.sep}`)) return null;
    return { entryPath, root };
  }

  /**
   * 引擎 stderr 进插件日志:每段最多 4096 字符;每个进程收到的 stderr 累计到上限后只记一条
   * 截断说明,之后不再写日志,不给日志灌洪。
   */
  private logHarnessStderr(entry: HarnessProcEntry): void {
    const decoder = new StringDecoder('utf8');
    let seen = 0;
    let truncated = false;
    entry.proc.stderr.on('data', (chunk) => {
      if (truncated) return;
      const decoded = decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const remaining = HARNESS_STDERR_LOG_CAP - seen;
      seen += decoded.length;
      const text = (entry.proc.redactStderr && decoded ? '[REDACTED]' : decoded.trim()).slice(0, Math.min(4_096, remaining));
      if (text) this.deps.log?.warn('ghost harness stderr', { ghostId: entry.ghostId, harnessId: entry.harnessId, text });
      if (seen >= HARNESS_STDERR_LOG_CAP) {
        truncated = true;
        this.deps.log?.warn('ghost harness stderr truncated', { ghostId: entry.ghostId, harnessId: entry.harnessId });
      }
    });
  }

  private forgetHarnessProcess(entry: HarnessProcEntry): void {
    entry.revokeModelRelay?.();
    if (entry.hardKillTimer) {
      this.clearTimer(entry.hardKillTimer);
      entry.hardKillTimer = null;
    }
    const processes = this.harnessProcesses.get(entry.ghostId);
    if (!processes) return;
    processes.delete(entry);
    if (processes.size === 0) this.harnessProcesses.delete(entry.ghostId);
  }

  private stopHarnessProcess(entry: HarnessProcEntry, force = false, reason?: 'plugin-update', revokeAuthority = false): void {
    if (entry.stopping) return;
    entry.stopping = true;
    // Disable/uninstall can enter here before the install registry publishes its change.
    // Normal process exit, shutdown and planned updates keep their existing classifications.
    if (revokeAuthority && !reason && entry.revokeModelRelay) {
      entry.proc.hostStopReason = 'enterprise-model-relay-revoked';
    }
    entry.revokeModelRelay?.();
    const kill = (signal: NodeJS.Signals): void => {
      const previousReason = entry.proc.hostStopReason;
      let signalled = false;
      try {
        if (reason) entry.proc.hostStopReason = reason;
        signalled = entry.proc.kill(signal);
      } finally {
        // A rejected/throwing kill is not evidence that an update stopped this process.
        if (reason && !signalled) {
          if (previousReason) entry.proc.hostStopReason = previousReason;
          else delete entry.proc.hostStopReason;
        }
      }
    };
    try {
      kill(force ? 'SIGKILL' : 'SIGTERM');
      entry.hardKillTimer = this.setTimer(() => {
        entry.hardKillTimer = null;
        try {
          kill('SIGKILL');
        } catch {
          // already gone
        }
      }, PROCESS_STOP_GRACE_MS);
      entry.hardKillTimer.unref?.();
    } catch {
      // 已退出即视为停止成功；stopAndWait 会以 exit 或有界超时收口。
    }
  }

  /** 停用、更新或卸载一个插件时立即停止其名下**全部** Node 进程。 */
  stop(ghostId: string, reason?: 'plugin-update'): void {
    const previousGeneration = this.stopGeneration.get(ghostId);
    if (previousGeneration) previousGeneration.reason = reason;
    this.stopGeneration.set(ghostId, { value: (previousGeneration?.value ?? 0) + 1, blockingReason: reason });
    this.cancelProcessDrainWaiters(ghostId);
    this.stoppedGhosts.add(ghostId);
    this.harnessSpawnBlocked.add(ghostId);
    this.deps.onStopped?.(ghostId);
    for (const harness of [...(this.harnessProcesses.get(ghostId) ?? [])]) {
      this.stopHarnessProcess(harness, false, reason, true);
    }
    for (const starting of [...(this.startingChildren.get(ghostId) ?? [])]) {
      this.stopStartingChild(starting);
    }
    for (const [key, entry] of [...this.workers]) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) === ghostId) this.stopWorker(key, entry);
    }
  }

  /**
   * 停止并等待当前已运行的 Node 进程退出。
   *
   * 原位更新会把整个插件目录 rename 到备份位。在 Windows 上，即使已经向
   * utilityProcess 发出 SIGTERM，只要旧进程尚未触发 exit，目录中的入口文件
   * 仍可能被占用而让 rename 报 EPERM。已 fork 但尚未 ready 的 child 也在
   * 等待集合内；先订阅 exit、再 stop，避免在两步之间漏掉极快退出的事件。
   */
  async stopAndWait(ghostId: string, reason?: 'plugin-update'): Promise<void> {
    // 先封住新的 child spawn；这段没有 await，随后快照可覆盖所有已 fork 的进程。
    this.stoppedGhosts.add(ghostId);
    this.reconcileProcessExits(ghostId);
    // 以真实进程账本为准，而不是 workers/children 的业务状态。错误事件、父进程
    // 退出或上一次停止超时都可能先移除业务记账；只要没有真实 exit，重试更新
    // 仍必须等待同一 OS 进程，不能绕过 Windows 文件锁保护。
    const processes = new Set(this.liveProcesses.get(ghostId) ?? []);
    const exited = [...processes].map((process) => this.waitForProcessExit(process, ghostId));
    this.stop(ghostId, reason);
    const generation = this.stopGeneration.get(ghostId)?.value ?? 0;
    try {
      await Promise.all(exited);
    } catch (error) {
      this.notifyWhenStopSettlesLate(ghostId, processes, generation);
      throw error;
    }
  }

  /**
   * stopAndWait 超时后，调用方按约定保持停止态(不替换目录、不起第二份进程)，执行引擎
   * 启动闸也随之关闭。旧进程之后真正退出时，若期间没有新的 stop 接手，就请宿主按
   * 「该在场了」入口恢复；否则插件仍是启用状态，却会一直拒绝启动任务，直到重启应用。
   */
  private notifyWhenStopSettlesLate(
    ghostId: string,
    processes: ReadonlySet<NodeWorkerProcess>,
    generation: number,
  ): void {
    const live = this.liveProcesses.get(ghostId);
    const pending = [...processes].filter((process) => live?.has(process));
    const exits = pending.map((process) => new Promise<void>((resolve) => process.once('exit', () => resolve())));
    void Promise.all(exits).then(() => {
      // 放到下一轮：失败的那次更新/卸载先走完自己的 finally，释放变更锁。
      this.setTimer(() => {
        if (this.destroyed || (this.stopGeneration.get(ghostId)?.value ?? 0) !== generation) return;
        this.deps.onStopSettledLate?.(ghostId);
      }, 0);
    });
  }

  /** 原位更新时，进程异常或强杀后仍不退出都必须阻止目录替换。 */
  private waitForProcessExit(process: NodeWorkerProcess, ghostId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let processError: Error | null = null;
      let timer: NodeJS.Timeout | null = null;
      const settle = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) this.clearTimer(timer);
        outcome();
      };
      timer = this.setTimer(
        () =>
          settle(() =>
            reject(
              processError
                ? new Error(`插件 Node 进程停止失败(${ghostId}): ${processError.message}`)
                : new Error(`插件 Node 进程停止超时(${ghostId})`),
            ),
          ),
        PROCESS_STOP_WAIT_TIMEOUT_MS,
      );
      timer.unref?.();
      process.once('exit', () => settle(resolve));
      // error 不是进程退出证明。记住诊断，但继续等 exit 或有界超时，让
      // stopWorker / stopStartingChild 的 SIGKILL 兜底保持生效。
      process.once('error', (error) => {
        processError = error;
      });
    });
  }

  /**
   * 注册一次性“当前停止代次下已滞留旧进程全部真实 exit”回调。
   * 仅用于 stopAndWait 超时放弃更新后的安全恢复：
   * - 按注册瞬间的 liveProcesses 快照等待，不受后续新起的按需 worker 拖延；
   * - 若期间收到新的 stop() / resumeHarnesses() / destroyAll()，立即摘监听并作废；
   * - 若调用时快照已空，立刻执行（并捕获回调异常，避免掩盖上游 stopAndWait 报错）。
   */
  whenProcessesExited(ghostId: string, onDrained: () => void): void {
    if (this.destroyed) return;
    const generation = this.stopGeneration.get(ghostId)?.value ?? 0;
    this.reconcileProcessExits(ghostId);
    const pending = new Set(this.liveProcesses.get(ghostId) ?? []);
    const invokeSafely = (): void => {
      if (this.destroyed || (this.stopGeneration.get(ghostId)?.value ?? 0) !== generation) return;
      try {
        onDrained();
      } catch (error) {
        this.deps.log?.warn('ghost process drain recovery callback failed', {
          ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    if (pending.size === 0) {
      invokeSafely();
      return;
    }
    let cancelled = false;
    const listeners = new Map<NodeWorkerProcess, () => void>();
    const cleanup = (): void => {
      cancelled = true;
      for (const [proc, listener] of listeners) {
        proc.off?.('exit', listener);
      }
      listeners.clear();
      pending.clear();
    };
    const waiter = { cleanup };
    const waiters = this.processDrainWaiters.get(ghostId) ?? new Set<{ cleanup: () => void }>();
    waiters.add(waiter);
    this.processDrainWaiters.set(ghostId, waiters);
    for (const proc of pending) {
      const onExit = (): void => {
        if (cancelled) return;
        listeners.delete(proc);
        pending.delete(proc);
        if (pending.size > 0) return;
        const set = this.processDrainWaiters.get(ghostId);
        set?.delete(waiter);
        if (set && set.size === 0) this.processDrainWaiters.delete(ghostId);
        invokeSafely();
      };
      listeners.set(proc, onExit);
      proc.once('exit', onExit);
    }
  }

  private cancelProcessDrainWaiters(ghostId: string): void {
    const waiters = this.processDrainWaiters.get(ghostId);
    if (!waiters) return;
    this.processDrainWaiters.delete(ghostId);
    for (const waiter of waiters) waiter.cleanup();
  }

  /** 所有已创建的 OS 进程：只认真实 exit 移除，error 不算退出证明。 */
  private readonly liveProcesses = new Map<string, Set<NodeWorkerProcess>>();
  /** stopAndWait 超时后等待旧进程快照退出的恢复句柄。 */
  private readonly processDrainWaiters = new Map<string, Set<{ cleanup: () => void }>>();

  private trackLiveProcess(ghostId: string, process: NodeWorkerProcess): void {
    const processes = this.liveProcesses.get(ghostId) ?? new Set<NodeWorkerProcess>();
    if (processes.has(process)) return;
    processes.add(process);
    this.liveProcesses.set(ghostId, processes);
    process.once('exit', () => {
      const current = this.liveProcesses.get(ghostId);
      if (!current) return;
      current.delete(process);
      if (current.size === 0) this.liveProcesses.delete(ghostId);
    });
  }

  private readonly startingChildren = new Map<string, Set<StartingChildProcEntry>>();

  private trackStartingChild(ghostId: string, proc: NodeWorkerProcess): StartingChildProcEntry {
    this.trackLiveProcess(ghostId, proc);
    const entry: StartingChildProcEntry = { ghostId, proc, hardKillTimer: null, stopping: false, exited: false };
    const children = this.startingChildren.get(ghostId) ?? new Set<StartingChildProcEntry>();
    children.add(entry);
    this.startingChildren.set(ghostId, children);
    // error 不是进程已退出的证明，任何路径都保留记账直到真实 exit。
    proc.once('exit', () => {
      entry.exited = true;
      this.forgetStartingChild(entry);
    });
    return entry;
  }

  private forgetStartingChild(entry: StartingChildProcEntry): void {
    if (entry.hardKillTimer) {
      this.clearTimer(entry.hardKillTimer);
      entry.hardKillTimer = null;
    }
    const children = this.startingChildren.get(entry.ghostId);
    if (!children) return;
    children.delete(entry);
    if (children.size === 0) this.startingChildren.delete(entry.ghostId);
  }

  private stopStartingChild(entry: StartingChildProcEntry, force = false): void {
    if (entry.exited || entry.stopping) return;
    entry.stopping = true;
    try {
      entry.proc.kill(force ? 'SIGKILL' : 'SIGTERM');
      entry.hardKillTimer = this.setTimer(() => {
        entry.hardKillTimer = null;
        try {
          entry.proc.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, PROCESS_STOP_GRACE_MS);
      entry.hardKillTimer.unref?.();
    } catch {
      // 已退出即视为停止成功；stopAndWait 会以 exit/error 或有界超时收口。
    }
  }

  private stopWorker(key: string, entry: WorkerEntry): void {
    entry.stopping = true;
    this.workers.delete(key);
    this.exitGen.set(key, (this.exitGen.get(key) ?? 0) + 1);
    this.clearIdleTimer(entry);
    // 级联:先收孩子再收本体,不留孤儿进程。
    for (const child of [...entry.children.values()]) this.stopChild(entry, child, true);
    for (const pending of entry.pending.values()) {
      pending.cleanup();
      this.clearTimer(pending.timer);
      pending.reject(new NodeRpcError('exit', 'Node 工作进程已停止'));
    }
    entry.pending.clear();
    entry.exposedSecretValues.clear();
    entry.privateSecretValues.clear();
    // PID 是启动期已经捕获的只读 fact；停止关键路径前不再调用诊断 getter/logger。
    const stopPid = entry.diagnosticPid;
    let sigtermKillReturned = false;
    try {
      sigtermKillReturned = entry.child.kill('SIGTERM');
      entry.hardKillTimer = this.setTimer(() => {
        entry.hardKillTimer = null;
        try {
          const killReturned = entry.child.kill('SIGKILL');
          debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
            ghostId: entry.ghost.manifest.id,
            entry: entry.entryRel,
            appRunId: entry.appRunId,
            attemptId: entry.attemptId,
            ...(entry.diagnosticPid !== undefined ? { pid: entry.diagnosticPid } : {}),
            stage: 'sigkill-requested',
            killReturned,
          });
        } catch {
          // already gone
          debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
            ghostId: entry.ghost.manifest.id,
            entry: entry.entryRel,
            appRunId: entry.appRunId,
            attemptId: entry.attemptId,
            ...(entry.diagnosticPid !== undefined ? { pid: entry.diagnosticPid } : {}),
            stage: 'sigkill-requested',
            killReturned: false,
          });
        }
      }, PROCESS_STOP_GRACE_MS);
      entry.hardKillTimer.unref?.();
    } catch {
      // 已退出即视为停止成功。
    }
    this.sendStatus(entry.ghost, 'stopped', undefined, entry.entryRel);
    // 诊断计时从 HEAD 停止动作全部完成后开始；不得推迟 signal/grace timer/status。
    if (entry.stoppingStartedAt === undefined) entry.stoppingStartedAt = Date.now();
    debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
      ghostId: entry.ghost.manifest.id,
      entry: entry.entryRel,
      appRunId: entry.appRunId,
      attemptId: entry.attemptId,
      ...(stopPid !== undefined ? { pid: stopPid } : {}),
      stage: 'sigterm-requested',
      killReturned: sigtermKillReturned,
    });
  }

  /** Cindy 退出时收掉全部随包 Node 进程。 */
  destroyAll(): void {
    this.destroyed = true;
    for (const ghostId of [...this.processDrainWaiters.keys()]) {
      this.cancelProcessDrainWaiters(ghostId);
    }
    for (const processes of [...this.harnessProcesses.values()]) {
      for (const harness of [...processes]) this.stopHarnessProcess(harness);
    }
    for (const [key, entry] of [...this.workers]) this.stopWorker(key, entry);
  }

  /** 同 key 在途启动去重:重试退避窗口内的并发请求共享同一次启动,不双开进程。 */
  private readonly startingWorkers = new Map<string, Promise<WorkerEntry>>();
  private readonly startingWorkerScopes = new Map<string, unknown>();

  /** stop(ghostId) 置入:在途重试检测到后立即中止,不继续拉新进程。 */
  private readonly stoppedGhosts = new Set<string>();
  /** 阻止刷新 OAuth 令牌期间跨停用/升级边界交付旧调用。 */
  private readonly stopGeneration = new Map<string, {
    value: number;
    reason?: 'plugin-update';
    blockingReason?: 'plugin-update';
  }>();

  /** 每次 handleExit 递增,settleExit 仅在世代未推进时发布 crashed。 */
  private readonly exitGen = new Map<string, number>();

  /** destroyAll(主机退出)后置真:退避中的重试不得再拉新进程。 */
  private destroyed = false;

  private async ensureWorker(
    ghost: InstalledGhost,
    entryRel: string,
    ownerScopeSnapshot: unknown,
  ): Promise<WorkerEntry> {
    const key = GhostNodeRuntimeBroker.keyOf(GhostNodeRuntimeBroker.instanceId(ghost), entryRel);
    const inflight = this.startingWorkers.get(key);
    if (inflight) {
      const entry = await inflight;
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), entry.ownerScopeSnapshot);
      return entry;
    }
    const existing = this.workers.get(key);
    if (existing) {
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
      this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), existing.ownerScopeSnapshot);
      return existing;
    }
    this.startingWorkerScopes.set(key, ownerScopeSnapshot);
    const starting = this.startWorkerWithRetry(ghost, entryRel, key, ownerScopeSnapshot);
    this.startingWorkers.set(key, starting);
    try {
      return await starting;
    } finally {
      this.startingWorkers.delete(key);
      this.startingWorkerScopes.delete(key);
    }
  }

  private async startWorkerWithRetry(
    ghost: InstalledGhost,
    entryRel: string,
    key: string,
    ownerScopeSnapshot: unknown,
  ): Promise<WorkerEntry> {
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    if (this.destroyed || this.stoppedGhosts.has(GhostNodeRuntimeBroker.instanceId(ghost))) {
      throw new WorkerStartError('Node 工作进程启动已取消', false, true);
    }
    const blocked = this.deps.startBlockedReason?.(GhostNodeRuntimeBroker.instanceId(ghost)) ?? null;
    if (blocked !== null) throw new WorkerStartError(blocked, false);
    this.sendStatus(ghost, 'starting', undefined, entryRel);
    let current = ghost;
    let lastError = new Error('Node 工作进程启动失败');
    for (let attempt = 1; attempt <= WORKER_START_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        await this.delay(WORKER_START_RETRY_DELAYS_MS[attempt - 2] ?? 750);
        this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
        // 退避期间插件可能被停用/卸载/更新/停止,主机也可能正在退出:
        // 现查现用;已停用/已收摊/已停止就不再拉进程,也不补发状态事件。
        if (this.destroyed || this.stoppedGhosts.has(GhostNodeRuntimeBroker.instanceId(ghost))) throw lastError;
        const fresh = this.deps.getGhost(GhostNodeRuntimeBroker.instanceId(ghost));
        if (!fresh?.enabled) throw lastError;
        // 跨更新边界时重验入口:新 manifest 可能已不再申报该 entry。
        if (!fresh.manifest.node) throw lastError;
        const declaredEntries = [fresh.manifest.node.entry, ...(fresh.manifest.node.entries ?? [])];
        if (!declaredEntries.includes(entryRel)) throw lastError;
        current = fresh;
      }
      const attemptDiagnostic = this.createStartAttemptDiagnostic();
      debugDiagnostic(this.deps.log, 'ghost node startup attempt', {
        ghostId: ghost.manifest.id,
        entry: entryRel,
        attempt,
        appRunId: attemptDiagnostic.appRunId,
        attemptId: attemptDiagnostic.attemptId,
        stage: 'begin',
        observedMainWindowState: attemptDiagnostic.observedMainWindowState,
        observedScreenState: attemptDiagnostic.observedScreenState,
      });
      try {
        const entry = await this.startWorkerOnce(
          current,
          entryRel,
          key,
          ownerScopeSnapshot,
          attemptDiagnostic,
        );
        debugDiagnostic(this.deps.log, 'ghost node startup settlement', {
          ghostId: ghost.manifest.id,
          entry: entryRel,
          attempt,
          ...this.startupSettlementMeta(attemptDiagnostic, 'ready'),
        });
        return entry;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const retryable = error instanceof WorkerStartError ? error.retryable : true;
        const diagnostic = error instanceof WorkerStartError ? error.diagnostic : undefined;
        const cancelled = error instanceof WorkerStartError && error.silent;
        const settlement = {
          ghostId: ghost.manifest.id,
          entry: entryRel,
          attempt,
          ...this.startupSettlementMeta(attemptDiagnostic, cancelled ? 'cancelled' : 'failed'),
          error:
            diagnostic?.error ??
            (attemptDiagnostic.observedTimeoutClass ? 'startup-timeout' : 'worker-start-failed'),
          ...(attemptDiagnostic.observedTimeoutClass
            ? { observedTimeoutClass: attemptDiagnostic.observedTimeoutClass }
            : {}),
        };
        if (cancelled) {
          debugDiagnostic(this.deps.log, 'ghost node startup settlement', settlement);
        } else {
          warnDiagnostic(this.deps.log, 'ghost node start attempt failed', {
            ...settlement,
            ...(attemptDiagnostic.observedTimeoutClass
              ? {
                  messageCount: attemptDiagnostic.messageCount,
                  readySeen: attemptDiagnostic.readySeen,
                  adapterReady: attemptDiagnostic.adapterReady,
                  adapterKilledAtDeadline: attemptDiagnostic.adapterKilledAtDeadline,
                }
              : {}),
          });
        }
        if (!retryable) break;
      }
    }
    if (!(lastError instanceof WorkerStartError) || !lastError.silent) {
      this.sendStatus(current, 'crashed', lastError.message, entryRel);
    }
    throw lastError;
  }

  private async startWorkerOnce(
    ghost: InstalledGhost,
    entryRel: string,
    key: string,
    ownerScopeSnapshot: unknown,
    attemptDiagnostic: StartAttemptDiagnostic,
  ): Promise<WorkerEntry> {
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    const node = ghost.manifest.node;
    if (!node) throw new WorkerStartError('ghost.json 缺少 node 工作进程详单', false);
    const entryPath = path.resolve(ghost.dir, ...entryRel.split('/'));
    const root = path.resolve(ghost.dir);
    if (entryPath === root || !entryPath.startsWith(`${root}${path.sep}`)) {
      throw new WorkerStartError('node 入口越出插件安装目录', false);
    }
    const forkStartedAt = this.diagnosticNow();
    let child: NodeWorkerProcess;
    try {
      child = this.deps.spawnProcess(entryPath, root, ghost.manifest.id, node.inheritEnv === true);
    } catch (error) {
      throw new WorkerStartError(
        error instanceof Error ? error.message : String(error),
        true,
        false,
        false,
        { error: 'utility-process-fork-threw' },
      );
    }
    this.trackLiveProcess(GhostNodeRuntimeBroker.instanceId(ghost), child);
    const readChildDiagnosticPid = (): number | undefined => readDiagnosticPid(child);
    attemptDiagnostic.pid = readChildDiagnosticPid();
    const entry: WorkerEntry = {
      ghost,
      hostToolIdentity: { dir: ghost.dir,
        approvalRevision: ghost.approval?.state === 'approved' ? ghost.approval.revision : undefined },
      ownerScopeSnapshot,
      entryRel,
      child,
      startupPhase: true,
      startupStages: attemptDiagnostic.observedStages,
      appRunId: attemptDiagnostic.appRunId,
      attemptId: attemptDiagnostic.attemptId,
      diagnosticPid: attemptDiagnostic.pid,
      startupStderr: '',
      stderrSegments: [],
      stderrTotalChars: 0,
      stderrDecoder: new StringDecoder('utf8'),
      stdoutDecoder: new StringDecoder('utf8'),
      stdoutBuffer: '',
      nextId: 1,
      pending: new Map(),
      hostToolRequests: 0,
      networkRequests: 0,
      children: new Map(),
      idleTimer: null,
      hardKillTimer: null,
      mcpInitPromise: null,
      stopping: false,
      exposedSecretValues: new Set(),
      privateSecretValues: new Set(),
      exitDrain: null,
    };
    const recordStartupObservation = (observation: NodeWorkerStartupObservation): void => {
      if (
        observation.stage !== 'utility-process-spawned' &&
        observation.stage !== 'parent-port-ready'
      ) {
        return;
      }
      if (entry.startupStages.has(observation.stage)) return;
      entry.startupStages.add(observation.stage);
      const observedPid =
        typeof observation.pid === 'number' &&
        Number.isInteger(observation.pid) &&
        observation.pid > 0
          ? observation.pid
          : readChildDiagnosticPid();
      if (observedPid !== undefined) {
        attemptDiagnostic.pid = observedPid;
        entry.diagnosticPid = observedPid;
      }
      const observedAt = this.diagnosticNow();
      debugDiagnostic(this.deps.log, 'ghost node startup stage', {
        ghostId: ghost.manifest.id,
        entry: entryRel,
        appRunId: attemptDiagnostic.appRunId,
        attemptId: attemptDiagnostic.attemptId,
        ...(observedPid !== undefined ? { pid: observedPid } : {}),
        stage: observation.stage,
        // main 从 fork 调用开始到观测该阶段的延迟；不是 worker 源侧阶段耗时。
        ...(forkStartedAt !== undefined && observedAt !== undefined
          ? { elapsedMs: observedAt - forkStartedAt }
          : {}),
      });
    };
    try {
      child.onStartupObservation?.((observation) => {
        if (observation.stage === 'utility-process-spawned') {
          recordStartupObservation(observation);
        }
      });
    } catch {
      // 诊断订阅失败不能改变 ready / retry 语义。
    }
    this.workers.set(key, entry);
    if (this.destroyed || this.stoppedGhosts.has(GhostNodeRuntimeBroker.instanceId(ghost))) {
      this.workers.delete(key);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      throw new WorkerStartError('Node 工作进程启动已取消', false, true);
    }
    // 代启子进程的控制帧入口(childSpawn):帧形状严格把关,资格在 handle 里查。
    child.onControl?.((message) => this.handleWorkerControl(entry, message));
    child.stdout.on('data', (chunk) => this.handleStdout(entry, chunk));
    child.stderr.on('data', (chunk) => {
      // stop/排空结算已清掉令牌集合，不能把迟到输出当作无凭据的新进程日志。
      if (entry.stopping || (this.workers.get(key) !== entry && !entry.exitDrain)) return;
      const decoded = this.redactStderrChunk(entry,
        entry.stderrDecoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
      if (entry.startupPhase && entry.startupStderr.length < STARTUP_STDERR_CAP) {
        entry.startupStderr = (entry.startupStderr + decoded).slice(0, STARTUP_STDERR_CAP);
      }
      // 按段带时间戳截存,退出时只取回看窗口内的段,不让老日志被新 chunk 携带。
      if (decoded) entry.stderrSegments.push({ text: decoded, at: this.now() });
      entry.stderrTotalChars += decoded.length;
      // 总量控制:保留尾部 EXIT_STDERR_CAP 字符——部分裁剪最老段的头部。
      if (entry.stderrTotalChars > EXIT_STDERR_CAP) {
        let excess = entry.stderrTotalChars - EXIT_STDERR_CAP;
        while (excess > 0 && entry.stderrSegments.length > 0) {
          const oldest = entry.stderrSegments[0];
          if (excess >= oldest.text.length) {
            entry.stderrSegments.shift();
            excess -= oldest.text.length;
          } else {
            oldest.text = oldest.text.slice(excess);
            excess = 0;
          }
        }
        entry.stderrTotalChars = EXIT_STDERR_CAP;
      }
      const text = decoded.trim().slice(0, 4_096);
      if (text) this.deps.log?.warn('ghost node stderr', { ghostId: ghost.manifest.id, text });
      // 进程已退出后不再续命——定时器已冻结,由 settleExit 统一结算。
      if (
        !entry.exitDrain
        && this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)
      ) {
        // stderr 是手册钦定的日志口——构建刷日志就是活着的证据,给续命请求重置沉默窗口。
        this.renewPendingOnActivity(entry);
      }
    });
    child.on('exit', (code, signal) => this.handleExit(entry, code, signal, null));
    child.on('error', (error) => this.handleExit(entry, null, null, error));

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let startTimer: NodeJS.Timeout | null = null;
        const settle = (outcome: () => void) => {
          if (settled) return;
          settled = true;
          if (startTimer) this.clearTimer(startTimer);
          outcome();
        };
        startTimer = this.setTimer(
          () =>
            settle(() => {
              const observedTimeoutClass: NodeWorkerObservedTimeoutClass = entry.startupStages.has(
                'utility-process-spawned',
              )
                ? 'native-observed-ready-not-observed'
                : 'native-not-observed';
              attemptDiagnostic.observedTimeoutClass = observedTimeoutClass;
              attemptDiagnostic.observedStagesAtDeadline = STARTUP_STAGE_ORDER.filter((stage) =>
                entry.startupStages.has(stage),
              );
              attemptDiagnostic.messageCount = 'unknown';
              attemptDiagnostic.readySeen = 'unknown';
              attemptDiagnostic.adapterReady = 'unknown';
              const state = readDiagnosticStartupState(entry.child);
              attemptDiagnostic.messageCount = state.messageCount;
              attemptDiagnostic.readySeen = state.readySeen;
              attemptDiagnostic.adapterReady = state.adapterReady;
              attemptDiagnostic.adapterKilledAtDeadline = readDiagnosticAdapterKilled(entry.child);
              reject(new WorkerStartError('Node 工作进程启动超时', false));
            }),
          DEFAULT_START_TIMEOUT_MS,
        );
        startTimer.unref?.();
        child.once('spawn', () => {
          // HEAD 的 ready 结算必须先完成；PID/getter/clock/logger 都只能在其后旁路。
          settle(resolve);
          const pid = readChildDiagnosticPid();
          recordStartupObservation({
            stage: 'parent-port-ready',
            ...(pid !== undefined ? { pid } : {}),
          });
        });
        child.once('error', (error) =>
          settle(() =>
            reject(
              new WorkerStartError(error.message, true, false, false, {
                error: 'utility-process-error',
              }),
            ),
          ),
        );
        child.once('exit', (code, signal) => {
          // stderr 管道字节可能晚于 exit 事件到达:给在途 chunk 一个极短的
          // 落地窗口,诊断行(如杀软拦截的 EPERM)才截得到。
          const drainTimer = this.setTimer(() => {
            settle(() => {
              if (entry.stopping) {
                reject(new WorkerStartError('Node 工作进程启动已取消', false, true));
              } else {
                const hint = stderrHint(entry.startupStderr);
                reject(
                  new WorkerStartError(
                    `Node 工作进程启动前退出(code=${code}, signal=${signal ?? 'none'})${hint ? `:${hint}` : ''}`,
                    true,
                    false,
                    false,
                    { error: 'utility-process-exited-before-ready' },
                  ),
                );
              }
            });
          }, 10);
          drainTimer.unref?.();
        });
      });
    } catch (error) {
      if (this.workers.get(key) === entry) this.workers.delete(key);
      try {
        child.kill('SIGKILL');
      } catch {
        // no-op
      }
      const failedPid = readChildDiagnosticPid();
      if (failedPid !== undefined) attemptDiagnostic.pid = failedPid;
      throw error;
    }
    entry.startupPhase = false;
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(ghost), ownerScopeSnapshot);
    this.sendStatus(ghost, 'running', undefined, entryRel);
    this.scheduleIdleStop(entry);
    return entry;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.setTimer(resolve, ms);
      timer.unref?.();
    });
  }

  private async ensureMcpInitialized(entry: WorkerEntry): Promise<void> {
    if (!entry.mcpInitPromise) {
      entry.mcpInitPromise = this.sendRpc(
        entry,
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'Cindy', version: '1' },
        },
        10_000,
      ).then(() => {
        this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot);
        this.writeLine(entry, {
          jsonrpc: '2.0',
          method: 'notifications/initialized',
          params: {},
        });
      });
      entry.mcpInitPromise.catch(() => {
        entry.mcpInitPromise = null;
      });
    }
    await entry.mcpInitPromise;
  }

  private sendRpc(
    entry: WorkerEntry,
    method: string,
    params: unknown,
    timeoutMs: number,
    maxTotalMs?: number,
    hostSecrets?: Readonly<Record<string, string>>,
    ownerScopeSnapshot: unknown = entry.ownerScopeSnapshot,
    signal?: AbortSignal,
    callId?: string,
    secretInputCompleted = false,
  ): Promise<unknown> {
    this.assertOwnerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), ownerScopeSnapshot);
    if (signal?.aborted) return Promise.reject(new NodeRpcError('cancelled', 'The tool call was cancelled'));
    this.clearIdleTimer(entry);
    const id = String(entry.nextId++);
    return new Promise((resolve, reject) => {
      const pending: PendingRpc = {
        manifestSnapshot: JSON.stringify(entry.ghost.manifest),
        approvalRevision: entry.ghost.approval?.state === 'approved' ? entry.ghost.approval.revision : undefined,
        hostAbort: new AbortController(),
        resolve,
        reject,
        // 先占位,armPendingTimer 里立即赋真值(expire 闭包要先于 timer 存在)。
        timer: null as unknown as NodeJS.Timeout,
        timeoutMs,
        deadlineAt: maxTotalMs !== undefined ? this.now() + maxTotalMs : null,
        expire: () => {
          entry.pending.delete(id);
          pending.cleanup();
          reject(new NodeRpcError('timeout', `Node 请求 ${method} 等待超时`));
          this.scheduleIdleStop(entry);
        },
        ownerScopeSnapshot,
        signal,
        callId,
        cancel: () => abort(),
        cleanup: () => {
          pending.hostAbort.abort();
          pending.authorization?.dispose();
          signal?.removeEventListener('abort', abort);
          if (!signal) return;
          // Only explicitly call-bound work ends here; autonomous/background work is unchanged.
          try { entry.child.sendControl?.({ type: 'request-settled', rpcId: id }); }
          catch { /* A closed worker pipe must not prevent child cleanup or settlement. */ }
          for (const child of entry.children.values()) {
            if (child.rpcId === id) this.stopChild(entry, child, false);
          }
        },
      };
      const abort = () => {
        if (entry.pending.get(id) !== pending) return;
        entry.pending.delete(id);
        this.clearTimer(pending.timer);
        pending.cleanup();
        reject(new NodeRpcError('cancelled', 'The tool call was cancelled'));
        this.scheduleIdleStop(entry);
      };
      entry.pending.set(id, pending);
      this.armPendingTimer(pending);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      try {
        this.writeLine(entry, {
          jsonrpc: '2.0',
          id,
          method,
          params,
          ...(signal || (hostSecrets && Object.keys(hostSecrets).length > 0)
            ? { cindy: {
                ...(signal ? { cancelWithCall: true } : {}),
                ...(secretInputCompleted ? { secretInputCompleted: true } : {}),
                ...(hostSecrets && Object.keys(hostSecrets).length > 0 ? { secrets: hostSecrets } : {}),
              } }
            : {}),
        });
      } catch (error) {
        entry.pending.delete(id);
        this.clearTimer(pending.timer);
        pending.cleanup();
        reject(error);
      }
    });
  }

  private isLiveBoundRpc(entry: WorkerEntry, id: string): boolean {
    const signal = entry.pending.get(id)?.signal;
    return signal !== undefined && !signal.aborted;
  }

  /** 初臂/续命共用:按沉默窗口与绝对截止的较小者上闹钟。 */
  private armPendingTimer(pending: PendingRpc): void {
    const delay =
      pending.deadlineAt === null
        ? pending.timeoutMs
        : Math.min(pending.timeoutMs, Math.max(0, pending.deadlineAt - this.now()));
    pending.timer = this.setTimer(pending.expire, delay);
    pending.timer.unref?.();
  }

  /**
   * 续命(2026-07-23,长构建):worker 有任何动静(stdout 协议消息 / stderr
   * 日志)时,给声明了 maxTotalMs 的在途请求重置沉默窗口。手册要求日志走
   * stderr,所以只盯 stdout 会漏掉"边干活边打日志"的正常构建。未声明
   * maxTotalMs 的请求不碰——旧语义(总时长 = timeoutMs)零变化。
   */
  private renewPendingOnActivity(entry: WorkerEntry): void {
    if (entry.pending.size === 0) return;
    const now = this.now();
    for (const pending of entry.pending.values()) {
      if (pending.deadlineAt === null) continue;
      this.clearTimer(pending.timer);
      if (now >= pending.deadlineAt) {
        pending.expire();
        continue;
      }
      this.armPendingTimer(pending);
    }
  }

  private writeLine(entry: WorkerEntry, message: Record<string, unknown>): void {
    if (entry.child.stdin.destroyed) throw new NodeRpcError('exit', 'Node stdin 已关闭');
    entry.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleStdout(entry: WorkerEntry, chunk: Buffer | string): void {
    const key = GhostNodeRuntimeBroker.keyOf(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.entryRel);
    if (this.workers.get(key) !== entry) return;
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    entry.stdoutBuffer += entry.stdoutDecoder.write(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'),
    );
    for (;;) {
      const newline = entry.stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = entry.stdoutBuffer.slice(0, newline).trim();
      entry.stdoutBuffer = entry.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.failProtocol(entry, 'Node stdout 不是合法的逐行 JSON-RPC');
        return;
      }
      // stdout 每条合法协议消息(进度 notification / 别单的 response)都算动静。
      this.renewPendingOnActivity(entry);
      this.handleRpcMessage(entry, message);
      if (this.workers.get(key) !== entry) return;
    }
    // 只限制“还没遇到换行的一条消息”，同一 chunk 里很多合法短消息不会误伤。
    if (Buffer.byteLength(entry.stdoutBuffer, 'utf8') > MAX_STDIO_LINE_BYTES) {
      this.failProtocol(entry, 'Node stdout 单行超过 4MB');
    }
  }

  private handleRpcMessage(entry: WorkerEntry, message: unknown): void {
    if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.ownerScopeSnapshot)) return;
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.failProtocol(entry, 'Node 返回的 JSON-RPC 消息必须是对象');
      return;
    }
    let msg = message as Record<string, unknown>;
    // Only the private authenticated upload API adds this result boundary; legacy
    // Node replies retain their existing behavior. Reject rather than mutate data.
    const serialized = JSON.stringify(message);
    if ([...entry.privateSecretValues].some(value => serialized.includes(JSON.stringify(value).slice(1, -1)))) {
      if (msg.id === undefined) return;
      msg = { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'NODE_CREDENTIAL_OUTPUT_BLOCKED' } };
    }
    if (msg.jsonrpc !== '2.0') {
      this.failProtocol(entry, 'Node 返回的消息缺少 jsonrpc: "2.0"');
      return;
    }
    if (msg.id !== undefined && typeof msg.method !== 'string') {
      const pending = entry.pending.get(String(msg.id));
      if (!pending) return; // 迟到或未知 response，静默丢弃。
      const value = msg.result as {
        isError?: unknown;
        ok?: unknown;
        structuredContent?: { ok?: unknown };
      } | null;
      const authorizationOk =
        !msg.error &&
        'result' in msg &&
        !!value &&
        typeof value === 'object' &&
        value.isError !== true &&
        value.ok !== false &&
        value.structuredContent?.ok !== false;
      pending.authorization?.finish(authorizationOk);
      entry.pending.delete(String(msg.id));
      this.clearTimer(pending.timer);
      pending.cleanup();
      if (!this.ownerScopeUsable(GhostNodeRuntimeBroker.instanceId(entry.ghost), pending.ownerScopeSnapshot)) {
        pending.reject(new NodeRpcError('exit', 'Plugin owner boundary changed before response'));
        return;
      }
      if (msg.error && typeof msg.error === 'object') {
        const rpcError = msg.error as Record<string, unknown>;
        pending.reject(
          new NodeRpcError(
            'remote',
            typeof rpcError.message === 'string' ? rpcError.message : 'Node JSON-RPC 返回错误',
            rpcError.data,
          ),
        );
      } else if ('result' in msg) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new NodeRpcError('protocol', 'Node response 同时缺少 result 与 error'));
      }
      this.scheduleIdleStop(entry);
      return;
    }
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      // MCP server→client 反向请求不接 Cindy 能力，明确回“不支持”。这条是
      // Node 不能直接控制 Cindy 的代码边界，不靠作者自觉。
      this.writeLine(entry, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Cindy host does not expose reverse RPC methods' },
      });
      return;
    }
    if (typeof msg.method === 'string') {
      this.deps.sendToGhost?.(GhostNodeRuntimeBroker.instanceId(entry.ghost), {
        type: 'event',
        name: 'node-notification',
        method: msg.method,
        ...('params' in msg ? { params: msg.params } : {}),
        ts: this.now(),
      });
      return;
    }
    this.failProtocol(entry, '无法识别 Node JSON-RPC 消息');
  }

  private failProtocol(entry: WorkerEntry, message: string): void {
    for (const pending of entry.pending.values()) {
      pending.cleanup();
      this.clearTimer(pending.timer);
      pending.reject(new NodeRpcError('protocol', message));
    }
    entry.pending.clear();
    this.deps.log?.warn('ghost node protocol failed', {
      ghostId: entry.ghost.manifest.id,
      message,
    });
    try {
      entry.child.kill('SIGKILL');
    } catch {
      // exit handler still converges state when available
    }
  }

  private captureOwnerScope(): unknown {
    return this.deps.ownerScope?.capture();
  }

  private ownerScopeUsable(ghostId: string, captured: unknown): boolean {
    if (isGhostOwnerScopeUsable(this.deps.ownerScope, captured)) return true;
    let hasCurrentWorker = false;
    // Tear down every stale worker for this ghost, but preserve a worker that
    // already belongs to the new owner. The runtime-level invalidation callback
    // is only safe when no fresh generation exists for the same ghost.
    for (const [key, entry] of [...this.workers]) {
      if (GhostNodeRuntimeBroker.instanceId(entry.ghost) !== ghostId) continue;
      if (isGhostOwnerScopeUsable(this.deps.ownerScope, entry.ownerScopeSnapshot)) {
        hasCurrentWorker = true;
        continue;
      }
      this.stopWorker(key, entry);
    }
    if (!hasCurrentWorker) {
      for (const [key, scope] of this.startingWorkerScopes) {
        if (key.startsWith(`${ghostId}::`) && isGhostOwnerScopeUsable(this.deps.ownerScope, scope)) {
          hasCurrentWorker = true;
          break;
        }
      }
    }
    if (!hasCurrentWorker) this.deps.ownerScope?.onInvalidated?.(ghostId);
    return false;
  }

  private assertOwnerScopeUsable(ghostId: string, captured: unknown): void {
    if (this.ownerScopeUsable(ghostId, captured)) return;
    throw new WorkerStartError(
      'Plugin owner boundary changed before Node dispatch',
      false,
      true,
      true,
    );
  }

  private handleExit(
    entry: WorkerEntry,
    code: number | null,
    signal: string | null,
    error: Error | null,
  ): void {
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const key = GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel);
    if (this.workers.get(key) !== entry) {
      // stopWorker 已先移除 map。只有真实 exit 才能取消强杀；error 仍可能
      // 对应一个活着并占用插件目录的 utilityProcess。
      if (!error && entry.hardKillTimer) {
        this.clearTimer(entry.hardKillTimer);
        entry.hardKillTimer = null;
      }
      // stopWorker 或先到的 error 已完成业务收口；真实 exit 日志只能在其后。
      // error 路径没有 stopping baseline，但仍须记录随后到达的真实进程退出。
      if (!error) this.debugProcessExit(entry, code, signal, Date.now());
      return;
    }
    if (error && !entry.stopping && !entry.hardKillTimer) {
      // error 只说明 utilityProcess 通道失效。业务状态可以立即收口，但 OS
      // 进程仍须主动终止，并由 liveProcesses 保留到真实 exit。
      try {
        entry.child.kill('SIGTERM');
        entry.hardKillTimer = this.setTimer(() => {
          entry.hardKillTimer = null;
          try {
            entry.child.kill('SIGKILL');
          } catch {
            // already gone
          }
        }, PROCESS_STOP_GRACE_MS);
        entry.hardKillTimer.unref?.();
      } catch {
        // stopAndWait 仍会以真实 exit 或有界超时收口。
      }
    }
    if (!error && entry.hardKillTimer) {
      this.clearTimer(entry.hardKillTimer);
      entry.hardKillTimer = null;
    }
    this.workers.delete(key);
    this.clearIdleTimer(entry);
    // worker 意外死亡:孩子级联收掉,不留孤儿(silent——收件人已经不在了)。
    for (const child of [...entry.children.values()]) this.stopChild(entry, child, true);
    // 立即冻结所有 pending 请求的超时定时器,防止在 drain 窗口内误报 TIMEOUT。
    for (const pending of entry.pending.values()) this.clearTimer(pending.timer);
    // stderr stream 'end' 是权威排空信号——所有管道字节已到达。
    // 定时器仅作为"end 永远不来"的兜底安全网(500ms),不做 debounce。
    const gen = (this.exitGen.get(key) ?? 0) + 1;
    this.exitGen.set(key, gen);
    const settle = () => this.settleExit(entry, code, signal, error);
    const timer = this.setTimer(settle, 500);
    timer.unref?.();
    entry.exitDrain = {
      code,
      signal,
      error,
      timer,
      exitedAt: this.now(),
      exitObservedAt: Date.now(),
      gen,
    };
    entry.child.stderr.once?.('end', settle);
  }

  private settleExit(
    entry: WorkerEntry,
    code: number | null,
    signal: string | null,
    error: Error | null,
  ): void {
    if (!entry.exitDrain) return;
    const { exitedAt, exitObservedAt, gen } = entry.exitDrain;
    this.clearTimer(entry.exitDrain.timer);
    entry.exitDrain = null;
    // flush stderrDecoder 残留字节(多字节字符被切在最后一个 chunk 边界时)
    const tail = this.redactStderrChunk(entry, entry.stderrDecoder.end());
    if (tail) {
      entry.stderrSegments.push({ text: tail, at: this.now() });
      entry.stderrTotalChars += tail.length;
    }
    const ghostId = GhostNodeRuntimeBroker.instanceId(entry.ghost);
    const exitHint = this.exitStderrHint(entry, exitedAt);
    const detail = `${error ? this.redactSecrets(entry, error.message) : `code=${code}, signal=${signal ?? 'none'}`}${
      exitHint ? `:${exitHint}` : ''
    }`;
    for (const pending of entry.pending.values()) {
      pending.cleanup();
      this.clearTimer(pending.timer);
      pending.reject(new NodeRpcError('exit', `Node 工作进程已退出(${detail})`));
    }
    entry.pending.clear();
    entry.exposedSecretValues.clear();
    entry.privateSecretValues.clear();
    // 启动期退出不在这里报 crashed:ensureWorker 统一收口(可能还要重试,
    // 重试成功时插件不该看到一次假 crash)。
    if (!entry.stopping && !entry.startupPhase) {
      this.deps.log?.warn('ghost node process exited', { ghostId, entry: entry.entryRel, detail });
      // 抑制 crashed 广播:替代 worker 已启动(key 被占);drain 期间插件被
      // 主动停止/禁用;或同 key 有更新世代退出(本次已过时)。
      const key = GhostNodeRuntimeBroker.keyOf(ghostId, entry.entryRel);
      const isLatest = this.exitGen.get(key) === gen;
      if (!this.workers.has(key) && !this.stoppedGhosts.has(ghostId) && isLatest) {
        this.sendStatus(entry.ghost, 'crashed', detail, entry.entryRel);
      }
    }
    // pending reject、状态广播与所有 HEAD exit 收口完成后才允许诊断 logger 运行。
    if (!error) this.debugProcessExit(entry, code, signal, exitObservedAt);
  }

  private debugProcessExit(
    entry: WorkerEntry,
    code: number | null,
    signal: string | null,
    exitObservedAt: number,
  ): void {
    const pid = entry.diagnosticPid;
    debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
      ghostId: entry.ghost.manifest.id,
      entry: entry.entryRel,
      appRunId: entry.appRunId,
      attemptId: entry.attemptId,
      ...(pid !== undefined ? { pid } : {}),
      stage: 'exit',
      code,
      signal,
      // 基线在 signal/grace/status 完成后建立；elapsed 不包含诊断 logger 自身耗时。
      ...(entry.stoppingStartedAt !== undefined
        ? { stoppingElapsedMs: exitObservedAt - entry.stoppingStartedAt }
        : {}),
    });
  }

  /**
   * 意外死亡时的 stderr 诊断行:补上 startupStderr 那条路截不到的"就绪之后才崩"
   * (插件模块加载期抛错最典型)。绝对路径已由 stderrHint 收敛为文件名。
   * 主动 stop 不参与——那是预期内的收摊,拼诊断只会把无关日志说成死因;陈旧
   * 段同理,只认回看窗口内的段。
   */
  private exitStderrHint(entry: WorkerEntry, exitedAt: number): string | null {
    if (entry.stopping) return null;
    // 以退出时刻为锚点(而非结算时刻),避免兜底定时器延迟导致回看窗口偏移。
    // drain 期间到达的 chunk 时间戳 >= exitedAt,自然在窗口内。
    const recent = entry.stderrSegments
      .filter((seg) => exitedAt - seg.at <= EXIT_STDERR_LOOKBACK_MS)
      .map((seg) => seg.text)
      .join('');
    if (!recent) return null;
    return stderrHint(this.redactSecrets(entry, recent), true);
  }

  private rememberPrivateSecret(entry: WorkerEntry, value: string): void {
    if (entry.privateSecretValues.size >= 256 && !entry.privateSecretValues.has(value))
      throw new Error('NODE_CREDENTIAL_WORKER_RESTART_REQUIRED');
    entry.privateSecretValues.add(value); entry.exposedSecretValues.add(value);
  }

  private redactSecrets(entry: WorkerEntry, text: string): string {
    if (entry.ghost.manifest.node?.inheritEnv === true) return text ? '[REDACTED]' : text;
    if (!entry.exposedSecretValues.size) return text;
    const sorted = [...entry.exposedSecretValues].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (text.includes(secret)) text = text.replaceAll(secret, '[REDACTED]');
    }
    return text;
  }

  private redactStderrChunk(entry: WorkerEntry, chunk: string): string {
    // 继承完整环境或接收过凭据的 Worker 可能打印截断、分块或编码后的令牌，字符串匹配
    // 无法保证安全。整个 stderr 不落日志/诊断缓存，仅保留输出发生的标记；
    // 未注入凭据的 Worker 保留原始诊断，RPC 返回结果不受影响。
    return chunk && (entry.ghost.manifest.node?.inheritEnv === true || entry.exposedSecretValues.size > 0) ? '[REDACTED]' : chunk;
  }

  private scheduleIdleStop(entry: WorkerEntry): void {
    const key = GhostNodeRuntimeBroker.keyOf(GhostNodeRuntimeBroker.instanceId(entry.ghost), entry.entryRel);
    if (this.workers.get(key) !== entry) return;
    if (entry.ghost.manifest.node?.lifecycle === 'resident' || entry.pending.size > 0 || entry.hostToolRequests > 0 || entry.networkRequests > 0) return;
    // 有代启子进程在世时不空闲回收——收 worker 会级联杀掉正在干活的代理。
    if (entry.children.size > 0) return;
    this.clearIdleTimer(entry);
    const timeoutMs =
      (entry.ghost.manifest.node?.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_MS / 1_000) * 1_000;
    // 空闲只收本入口的进程,不牵连同插件其它入口。
    entry.idleTimer = this.setTimer(() => {
      if (this.workers.get(key) === entry) {
        const pid = entry.diagnosticPid;
        // 先执行 HEAD 的 stopWorker；idle reason 日志不能推迟 SIGTERM/grace timer。
        this.stopWorker(key, entry);
        debugDiagnostic(this.deps.log, 'ghost node process lifecycle', {
          ghostId: entry.ghost.manifest.id,
          entry: entry.entryRel,
          appRunId: entry.appRunId,
          attemptId: entry.attemptId,
          ...(pid !== undefined ? { pid } : {}),
          stage: 'idle-stop',
        });
      }
    }, timeoutMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: WorkerEntry): void {
    if (!entry.idleTimer) return;
    this.clearTimer(entry.idleTimer);
    entry.idleTimer = null;
  }

  private sendStatus(
    ghost: InstalledGhost,
    state: 'starting' | 'running' | 'stopped' | 'crashed',
    message?: string,
    entryRel?: string,
  ): void {
    // entry 字段只在非主入口时携带("缺省 = 主入口"的协议语义;老包零变化)。
    const isExtraEntry = entryRel !== undefined && entryRel !== ghost.manifest.node?.entry;
    this.deps.sendToGhost?.(GhostNodeRuntimeBroker.instanceId(ghost), {
      type: 'event',
      name: 'node-status',
      state,
      ...(message ? { message } : {}),
      ...(isExtraEntry ? { entry: entryRel } : {}),
      ts: this.now(),
    });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private diagnosticNow(): number | undefined {
    try {
      return this.deps.diagnosticNow?.() ?? Date.now();
    } catch {
      return undefined;
    }
  }

  private setTimer(callback: () => void, delayMs: number): NodeJS.Timeout {
    if (this.deps.setTimer) return this.deps.setTimer(callback, delayMs);
    return setTimeout(callback, delayMs) as NodeJS.Timeout;
  }

  private clearTimer(timer: NodeJS.Timeout): void {
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer);
  }
}
