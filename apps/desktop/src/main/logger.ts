/**
 * Unified main-process logger.
 *
 * Outputs (dev: 仓库内 `apps/desktop/logs/`; packaged: `<userData>/logs/`)。所有最终
 * 日志按天 rotate (跨天开新文件) + 只保留最近 30 天:
 *   · sessions/<sessionId>/YYYY-MM-DD.ndjson — 某 session 的 agent 结构化流:
 *       maker   : scope `maker/s:<id>/*` / `r:maker*` (该 session 的 agent 运行时)
 *       cc-debug: 该 session 的 cc 子进程 debug (经 writeCcDebugLine 汇入, 见下)
 *     目录名 = 完整 sessionId; 每条 NDJSON 带 source / sessionId / 归一化 epoch ms。
 *     30 天没活动的整个 session 目录由 cleanupOldSessions 删除。
 *   · agent-YYYY-MM-DD.ndjson — 无 session 关联的 agent 日志: proxy (cc-proxy/* /
 *     codex-proxy/*, 全局单例, 请求不带 business session) + 启动期 / 全局基础设施 maker 日志。
 *   · main-YYYY-MM-DD.log — everything else (electron lifecycle, IPC, vendor, console)。
 *   dev 额外镜像到 terminal stdout/stderr; packaged 无 console。
 *
 * 注意: cc 子进程的内部 debug 由 cc 二进制通过 SDK debugFile 选项直接 fopen 写入一个
 * raw 中转文件 (sessions/<id>/cc-debug.raw.log, 路径由 resolveSessionCcDebugFile 给出;
 * 无 session 时回退全局 cc-debug.raw.log), **不经过本 logger 的 emit**。tailer 跟踪当前
 * CC 进程注册的 raw 文件, 有界读取并调 writeCcDebugLine() 汇入对应 session 的 agent 流。
 *
 * 旧的 maker.log / cc-proxy.log / cc-debug.log 已并入, 启动期由 purgeLegacyAgentLogs()
 * 清掉, 不再生成 (旧 main.log 保留作历史归档, 不删)。
 *
 * Filtering:
 *   - Default level: dev=trace (everything), packaged=info
 *   - Override priority (highest first):
 *       1. process.env.LOG_LEVEL
 *       2. `log-config.json` → { "level": "debug" }   ← persistent
 *          across restarts without touching OS env. Packaged: `<userData>/`.
 *          Dev: the checkout's `apps/desktop/logs/` first, then `<userData>/`
 *          (个人版每次更新换一份新 checkout,只放在 checkout 里的设置会随更新丢失)
 *       3. Default for current mode
 *
 * Renderer logs come in via IPC `renderer:log` and route through this same
 * writer (with scope prefixed `r:`) so the right stream holds the full picture
 * (`r:maker*` 也归入 agent 流)。
 *
 * ⚠️ 安全不变量: main-*.log 的**记录边界**(行首 `[ts] [LEVEL] [scope] `)是日志上报判断
 * 「这条记录来自哪个来源、要不要放行」的依据。写侧因此必须保证除记录首行外没有行以该特征
 * 开头 —— emit() 对 msg 走 escapeMainLogContinuationLines(), 且每次打开 main 当天文件写一行
 * 格式哨兵。正文与理由见 shared/mainLogRecordFormat.ts; 放宽任一侧都是隐私变更。
 *
 * Rotation: main-*.log / agent-*.ndjson / sessions/<id>/*.ndjson 统一按天切 + 保留 30 天
 * (30 天没活动的 session 目录整个删)。例外: cc-debug.raw.log (cc 外部进程写的中转文件,
 * 没法按天) 启动期砍头保尾 (keepRecentSync)。
 */

import path from 'node:path';
import fs from 'node:fs';
import util from 'node:util';
import { BoundedLogWriter } from './bounded-log-writer.js';
import { CcDebugRawTailer } from './cc-debug-raw-tailer.js';

import { LOG_RETENTION_DAYS } from '../shared/logRetention';
import {
  escapeMainLogContinuationLines,
  RECORD_FORMAT_SENTINEL_MSG,
  RECORD_FORMAT_SENTINEL_SCOPE,
} from '../shared/mainLogRecordFormat';

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5,
};

const LEVEL_TAG: Record<LogLevel, string> = {
  trace: 'TRACE', debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR', fatal: 'FATAL',
};

function parseLevel(s: string | undefined, fallback: LogLevel): LogLevel {
  if (!s) return fallback;
  const l = s.toLowerCase();
  if (l in LEVEL_PRIORITY) return l as LogLevel;
  return fallback;
}

let currentLevel: LogLevel = 'info';
let isDevMode = false;
let initialized = false;
let appVersion = 'unknown';

// ── 落盘 slot + 按天 rotate ───────────────────────────────────────────────────
// 所有最终日志统一按天: main 与 agent 各一个 DailySlot, 跨天开新文件 + 只保留最近
// LOG_RETENTION_DAYS 天 (cleanupOldDailyLogs)。main 写纯文本行, agent 写结构化 NDJSON。
const AGENT_LOG_EXT = '.ndjson';

// cc-debug.raw.log 例外: cc 子进程自己 fopen 写的中转文件, 没法按天切, 仍用启动期
// 砍头保尾 (keepRecentSync, 见下)。它内容最终汇入 agent 流, 不是给用户直接看的最终日志。
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;
const KEEP_RECENT_BYTES = 2 * 1024 * 1024;

type AgentSource = 'maker' | 'proxy' | 'cc-debug';
interface AgentLogRecord {
  ts: number;        // epoch ms (UTC 绝对时刻) — 唯一排序基准
  tz: number;        // 本地时区 offset (分钟; 东八区 = 480), UI 显示用
  seq: number;       // 进程内单调递增, 同 ms 内定序
  level: LogLevel;
  source: AgentSource;
  scope: string;
  sessionId: string; // 从 scope 提取的 business session id 前 8 位, 无则 ''
  msg: string;
}

// 失败后的重试节奏:曾经每条日志都重开一次流(失败机器上会把 open 系统调用刷爆,
// 还把保留期清理的 readdir 变成每条日志一次)。短抖动快速恢复,持续失败退避到上限。
const STREAM_RETRY_MIN_MS = 1_000;
const STREAM_RETRY_MAX_MS = 30_000;
// 流已经失效后再写抛的派生错误:根因另有其人(ENOSPC 之类),不要让它顶掉根因。
const DERIVED_STREAM_ERROR_CODES = new Set(['ERR_STREAM_DESTROYED', 'ERR_STREAM_ALREADY_FINISHED']);

/**
 * 落盘失败的原因(#10790)。
 *
 * 曾经流开不起来或写不进去时,错误被整段吞掉:当天日志文件 0 字节一整天,
 * 没人知道是磁盘满了、权限变了还是文件被锁。这里把原因留下来(错误码 + 消息
 * + 时刻),供健康自检与诊断使用。
 *
 * ⚠️ message 里可能带本地绝对路径:要进上报或界面时只带 stage 与 code。
 */
export interface LogStreamFailure {
  /** 失败环节:开文件还是写内容。 */
  stage: 'open' | 'write';
  /** 系统错误码(ENOSPC / EACCES / EBUSY …);没有就空串。 */
  code: string;
  message: string;
  at: number;
}

/** 当天日志流的自检结果:诊断工具或界面据此判断「今天有没有在写」。 */
export interface LogStreamHealth {
  /** logger 是否已初始化(未初始化时不该判成故障)。 */
  initialized: boolean;
  /** 当天文件当前是否有活跃写流。 */
  active: boolean;
  /** 最近一次失败;写入恢复成功后清空,未恢复期间一直留着,便于事后回看。 */
  lastFailure: LogStreamFailure | null;
}

// 按天 rotate slot: main 与 agent 共用。文件名 = <prefix><YYYY-MM-DD><ext>。
// dateKey 变了就切文件; 不砍头 (按天 rotate + 保留期清理)。
interface DailySlot {
  stream: fs.WriteStream | null;
  dir: string;
  dateKey: string; // 'YYYY-MM-DD' (本地)
  prefix: string;  // 'main-' | 'agent-'
  ext: string;     // '.log' | '.ndjson'
  /** 最近一次落盘失败(开文件或写内容);null = 还没失败过。 */
  lastFailure: LogStreamFailure | null;
  /** 下一次允许重试的时刻(epoch ms)。 */
  nextRetryAt: number;
  /** 失败后的重试间隔(epoch ms):翻倍退避,恢复后复位。 */
  retryDelayMs: number;
  /** 主日志当天文件的格式哨兵是否已落地(读侧只看第 0 字节)。 */
  sentinelWritten: boolean;
  /** 已经报告过的失败签名:同一原因不反复刷 stderr。 */
  reportedFailure: string;
}
function createDailySlot(dir: string, prefix: string, ext: string): DailySlot {
  return {
    stream: null,
    dir,
    dateKey: '',
    prefix,
    ext,
    lastFailure: null,
    nextRetryAt: 0,
    retryDelayMs: STREAM_RETRY_MIN_MS,
    sentinelWritten: false,
    reportedFailure: '',
  };
}
const mainSlot: DailySlot = createDailySlot('', 'main-', '.log');
// 无 session 关联的 agent 日志 (启动期 / 全局基础设施) → logs 根的 agent-<date>.ndjson。
const agentSlot: DailySlot = createDailySlot('', 'agent-', AGENT_LOG_EXT);
let agentSeq = 0;

interface PendingMainWrite {
  dateKey: string;
  line: string;
  isSentinel?: boolean;
  isFatal?: boolean;
}

interface InFlightMainWrite {
  stream: fs.WriteStream;
  dateKey: string;
  payload: string;
  hasSentinel: boolean;
  fatalLines: string[];
}

/**
 * `mainSlot` 异步写流的显式待写队列与在途写状态。
 *
 * 正常路径仍走异步 `fs.WriteStream`（不阻塞事件循环），但把未提交给 `WriteStream` 的行
 * 保留在 `mainPendingQueue`，由 `setImmediate` 单飞批量泵入（等待 `fs.open` 完成，不把待写
 * 过早推入未打开流的私有队列）。完成状态严格以写操作回调为准：在致命崩溃/退出热路径调用
 * `flushMainLogSync()` 时，所有尚未回调确认的 `mainInFlights` 批次都会中止旧流并排在
 * `mainPendingQueue` 之前按严格原序同步落盘，绝不通过文件内容后缀猜测完成态，避免重复行被
 * 误判已落盘而丢失或乱序。
 */
const mainPendingQueue: PendingMainWrite[] = [];
const MAX_BACKOFF_FATAL_QUEUE = 32;
let mainPumpTimer: ReturnType<typeof setImmediate> | null = null;
const mainInFlights: InFlightMainWrite[] = [];
/**
 * 跨天退役流异步报错（或旧日期退避期跨天）时保留的有界 FATAL 行：
 * 不进入新一天流、不阻塞新一天泵，仅在 `flushMainLogSync()` 时按各自原始 `dateKey` 同步落盘。
 */
const mainFailedRetiredFatals: PendingMainWrite[] = [];
/** 进入不可逆退出/致命崩溃阶段后置为 true：后续所有 main 日志直接同步落盘，不再进异步缓冲。 */
let mainSyncMode = false;

// 有 session 关联的 agent 日志 → sessions/<full-id>/<date>.ndjson (per-session 目录, 目录内按天)。
// sessionSlots LRU 缓存打开的 slot 控制并发 fd 数; 超过 MAX_OPEN_SESSION_SLOTS 关掉最久未用的。
const SESSIONS_DIR = 'sessions';
const MAX_OPEN_SESSION_SLOTS = 32;
const sessionSlots = new Map<string, DailySlot>();
let logRootDir = '';
/** 当实际日志目录与 `<userData>/logs` 不同(如 dev / 个人构建)时，也在 `<userData>/logs/current.log` 维护稳定指针。 */
let userDataLogsPointerDir = '';
const CURRENT_MAIN_LOG_POINTER = 'current.log';
const agentLogWriter = new BoundedLogWriter();
let droppedAgentRecords = 0;
const ccDebugRawTailer = new CcDebugRawTailer(writeCcDebugLine);

/** Called once per local CC process; release on that process's exit/error. */
export function trackSessionCcDebugFile(file: string, sessionId = ''): () => void {
  return ccDebugRawTailer.register(file, sessionId);
}

export function setCcDebugTailingEnabled(enabled: boolean): void {
  ccDebugRawTailer.setEnabled(enabled);
}

// scope 路由: maker-host adapter 用 'maker' / 'maker/xxx' 作为根 scope,
// renderer 转发会被加 'r:' 前缀, 所以 'r:maker' / 'r:maker/xxx' 也算。
function isMakerScope(scope: string): boolean {
  return /^(r:)?maker(\/|$)/.test(scope);
}

// proxy 单独路由: anthropic-compat-proxy-host 用 'cc-proxy' 作为根 scope,
// codex-proxy-host 用 'codex-proxy' 作为根 scope。内部 child logger 会继续带
// '/xxx' 后缀,renderer 不会转发这条 scope (proxy 完全在 main 进程内,renderer
// 不感知),所以这里不需要 'r:' 兼容。
function isCcProxyScope(scope: string): boolean {
  return /^cc-proxy(\/|$)/.test(scope);
}

function isCodexProxyScope(scope: string): boolean {
  return /^codex-proxy(\/|$)/.test(scope);
}

// agent 统一流: maker 系 + cc-proxy 系都并入 (cc-debug 由 writeCcDebugLine 单独汇入)。
function isAgentScope(scope: string): boolean {
  return isMakerScope(scope) || isCcProxyScope(scope) || isCodexProxyScope(scope);
}

function sourceForScope(scope: string): AgentSource {
  return isCcProxyScope(scope) || isCodexProxyScope(scope) ? 'proxy' : 'maker';
}

// 从 scope 抽 business session id。maker-core 用 's:<id>/' 编码 (agent 层), session.ts
// 用 'session/<id>' (Session 层); 两种前缀都认。完整 UUID (36 字符, 带连字符) 或旧式
// 8 位都匹配; 捕获到的整串就是 session 目录名。无匹配返回 ''。
const AGENT_SESSION_ID_RE = /(?:^|\/)(?:s:|session\/)([0-9a-fA-F-]{8,36})(?:\/|$)/;
function extractSessionId(scope: string): string {
  const m = AGENT_SESSION_ID_RE.exec(scope);
  return m ? m[1] : '';
}

/**
 * 砍头保尾的核心实现。逻辑参数化, 拆出 read/write 两个钩子让 sync/async 两个壳子复用。
 *
 * 从尾部往前读 KEEP_RECENT_BYTES, 找第一个 \n, 从下一字节起算 (避免半行), 然后整块覆写。
 * 读失败 → 全文丢弃 (truncate to 0); 写失败 → 摆烂下次再说。
 */
function trimPlan(size: number): { keep: number; start: number } {
  const keep = Math.min(size, KEEP_RECENT_BYTES);
  return { keep, start: size - keep };
}

function trimBuffer(recent: Buffer): Buffer {
  // 找第一个 \n, 从下一字节起算, 避免把半行当完整行
  const nl = recent.indexOf(0x0a);
  return nl >= 0 && nl < recent.length - 1 ? recent.subarray(nl + 1) : recent;
}

/**
 * 同步版 — 仅用于 app 启动期一次性裁剪 (logger init / cc-debug 启动 trim)。
 * 启动期 IO 全是同步, 多这一下不影响。运行时一律走 async 版本。
 *
 * 调用前提: 对该文件的 fd 都已关掉 (否则 writeFileSync 在 Windows 上可能失败)。
 */
export function keepRecentSync(filePath: string): void {
  let size = 0;
  try { size = fs.statSync(filePath).size; } catch { return; }
  if (size <= MAX_FILE_SIZE_BYTES) return;

  const { keep, start } = trimPlan(size);
  let recent: Buffer | null = null;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      recent = Buffer.alloc(keep);
      fs.readSync(fd, recent, 0, keep, start);
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  } catch { /* read failed — fall through to truncate */ }

  try {
    fs.writeFileSync(filePath, recent ? trimBuffer(recent) : '');
  } catch { /* 维护失败就让它去, 下次再说 */ }
}

/**
 * 启动期把所有 sessions/<id>/cc-debug.raw.log 也砍头保尾 (跟全局 cc-debug.raw.log 同策略)。
 *
 * per-session raw 由 cc 子进程 fopen 写、不经 emit, 平时只靠 cleanupOldSessions 30 天整目录删;
 * 期间一个开着 NODE_DEBUG 的活跃 session 能把单个 raw 写到几百 MB ~ 数 GB。它内容已被 bootstrap
 * 的 tailer 汇入 <date>.ndjson, raw 只是中转, 砍头保尾 (留最近 KEEP_RECENT_BYTES) 不丢有效信息。
 * 启动期没有 session 在跑 (用户起 session 才 fopen), 此时 sync trim 安全 (同 keepRecentSync 的
 * fd 前提)。运行中超大的 raw 等下次启动收口。
 */
export function keepRecentSessionCcDebugSync(): void {
  if (!logRootDir) return;
  const base = path.join(logRootDir, SESSIONS_DIR);
  let dirs: fs.Dirent[];
  try { dirs = fs.readdirSync(base, { withFileTypes: true }); } catch { return; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    keepRecentSync(path.join(base, d.name, 'cc-debug.raw.log'));
  }
}

// Original stdout/stderr handles, captured before init so dev terminal
// mirroring keeps working even if some other code rebinds console.*.
const origStdout = process.stdout.write.bind(process.stdout);
const origStderr = process.stderr.write.bind(process.stderr);
let devTerminalMirrorEnabled = true;

export function disableDevTerminalMirror(): void {
  devTerminalMirrorEnabled = false;
}

/**
 * dev 终端被关掉 / pipe 断开后,后续 stdio 写入会抛 EIO/EPIPE。这两种码不应
 * 视为致命错,文件日志仍然有效,只需把终端镜像静默降级即可。
 * 导出给 lifecycle.ts 的 uncaughtException 兜底处理器共用,避免多处复制。
 */
export function isBrokenStdioError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EIO' || code === 'EPIPE';
}

/**
 * 识别"瞬时网络错误" —— 主要场景: main 进程里某个 fetch / TCP socket 没有 catch,
 * VPN 断开或目标域名国内不可达时抛出的 ETIMEDOUT / ECONNRESET / ENOTFOUND 等。
 *
 * 历史案例: 用户 VPN 断开后, main 进程后台请求外网 (e.g. Cloudflare/Dropbox/
 * Twitter CDN 网段) 触发 connect ETIMEDOUT, 没人 catch 直接冒泡成 uncaughtException
 * → lifecycle 杀进程 → App 反复闪退。
 *
 * 命中后 lifecycle 的 uncaughtException handler 会跳过 shutdown 只 log.error 留
 * 全栈; logger 自己的镜像仍然按 [FATAL] 打 —— 故意保留这个显眼关键词方便后续
 * `grep FATAL main.log` 反查崩点。这只是兜底降级, 真正的 fix 是给漏 catch 的
 * 调用点补 try/catch。
 *
 * AggregateError 的 .code 会直接挂在父对象上 (e.g. multi-DNS 同时 ETIMEDOUT),
 * 简单读 err.code 就能命中, 不需要递归 .errors。
 */
export function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  switch (code) {
    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'ECONNREFUSED':
    case 'ECONNABORTED':
    case 'ENETUNREACH':
    case 'ENETDOWN':
    case 'EHOSTUNREACH':
    case 'EHOSTDOWN':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'UND_ERR_SOCKET':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return true;
    default:
      break;
  }
  // `ws` 把 HTTP upgrade 握手超时抛成没有 code 的普通 Error
  // (ws/lib/websocket.js → abortHandshake)；代理/VPN 抖动时 Discord 网关已经
  // 在自己的重连循环里，这条错误没有可恢复的调用点，不该带走整个进程 (#11354)。
  // 只认这一条完整消息: ws 的其它握手失败（例如无效的 Sec-WebSocket-Accept）
  // 仍应视为致命错误，不能因为都是「握手」就被降级。
  return (err as Error).message === 'Opening handshake has timed out';
}

// dev 终端镜像的单行上限。终端只是人眼实时观察通道,超长行(典型:透传大 payload
// 的 debug dump)全量镜像毫无阅读价值,却要在 main event loop 上做整行拷贝、且
// Windows console 消费极慢会持续堆积内核缓冲;截断到 8KiB,完整内容永远在日志文件里。
const DEV_TERMINAL_LINE_MAX_CHARS = 8 * 1024;

// 背压:write() 返回 false = 内核 stdio 缓冲已满(典型:Windows console 慢消费 +
// 日志风暴)。此时暂停镜像、只计数丢弃,等 'drain' 恢复时补一条汇总提示。
// 只影响终端镜像,文件日志一行不丢。stdout/stderr 共用一个暂停位(同一个终端)。
let devTerminalPaused = false;
let devTerminalDroppedLines = 0;

/** 导出仅供单测:镜像行截断规则(超限截断 + 提示后缀,保住行尾换行)。 */
export function truncateDevTerminalLine(line: string): string {
  if (line.length <= DEV_TERMINAL_LINE_MAX_CHARS) return line;
  return (
    line.slice(0, DEV_TERMINAL_LINE_MAX_CHARS) +
    `... (terminal mirror truncated, ${line.length} chars; full line in log file)\n`
  );
}

function writeDevTerminal(write: (chunk: string) => boolean, line: string): void {
  if (!devTerminalMirrorEnabled) return;
  if (devTerminalPaused) {
    devTerminalDroppedLines++;
    return;
  }
  try {
    const flushed = write(truncateDevTerminalLine(line));
    if (!flushed) {
      // 缓冲满:数据已排队不丢,但继续写只会无限堆积内存。暂停镜像等 drain。
      // write 是启动期捕获的 bound 方法,stream 对象仍是 process.stdout/stderr
      // 本体(console 劫持只换 write 方法),once('drain') 挂在流上是安全的。
      const stream = write === origStderr ? process.stderr : process.stdout;
      devTerminalPaused = true;
      stream.once('drain', () => {
        devTerminalPaused = false;
        if (devTerminalDroppedLines > 0) {
          const dropped = devTerminalDroppedLines;
          devTerminalDroppedLines = 0;
          try {
            write(`[logger] terminal mirror dropped ${dropped} line(s) under backpressure (files kept full content)\n`);
          } catch { /* 终端断开走下方同款降级,这里静默即可 */ }
        }
      });
    }
  } catch (err) {
    if (isBrokenStdioError(err)) {
      // Dev terminals can disappear before Electron exits. File logging remains
      // valid, so stdout/stderr mirroring must degrade instead of killing main.
      devTerminalMirrorEnabled = false;
      return;
    }
    throw err;
  }
}

export interface InitOptions {
  isDev?: boolean;
  level?: LogLevel;
  logDir?: string;
  /**
   * Caller-supplied runtime facts. Keeping them out of an `electron` import is
   * what lets the same logger (and the modules that depend on it) load in the
   * Node `cindy-host` process. Desktop passes its Electron values at startup.
   */
  isPackaged?: boolean;
  userDataDir?: string;
  version?: string;
}

function readLevelFromConfigFile(userDataDir: string): LogLevel | undefined {
  // Persistent override that survives restarts without OS env. Edit
  // `<userData>/log-config.json` → { "level": "debug" }, restart the app.
  try {
    const cfgPath = path.join(userDataDir, 'log-config.json');
    const raw = fs.readFileSync(cfgPath, 'utf-8');
    const parsed = JSON.parse(raw) as { level?: string };
    if (parsed.level && parsed.level.toLowerCase() in LEVEL_PRIORITY) {
      return parsed.level.toLowerCase() as LogLevel;
    }
  } catch { /* missing / unreadable / malformed → fall through */ }
  return undefined;
}

/**
 * 启动日志级别: env > log-config.json > opts.level > 模式默认(dev=trace, packaged=info)。
 * dev 先读 checkout 日志目录里的配置,再读 `<userData>/log-config.json`:
 * 个人版每次更新都换一份新 checkout,用户在数据目录里定的级别要能跨更新保留。
 */
export function resolveInitialLogLevel(input: {
  envLevel: string | undefined;
  isDev: boolean;
  configDirs: readonly string[];
  optsLevel?: LogLevel;
}): LogLevel {
  let fileLevel: LogLevel | undefined;
  for (const dir of input.configDirs) {
    fileLevel = readLevelFromConfigFile(dir);
    if (fileLevel) break;
  }
  return parseLevel(input.envLevel, fileLevel ?? input.optsLevel ?? (input.isDev ? 'trace' : 'info'));
}

/** Packaged logging has no safe default: callers must name the real profile. */
function requireUserDataDir(userDataDir: string | undefined): string {
  if (!userDataDir) {
    throw new Error('initLogger: userDataDir is required when packaged (pass logDir instead)');
  }
  return userDataDir;
}

export function initLogger(opts?: InitOptions): void {
  if (initialized) return;
  initialized = true;
  appVersion = opts?.version ?? 'unknown';

  isDevMode = opts?.isDev ?? !(opts?.isPackaged ?? true);
  // dev: 仓库内 apps/desktop/logs/ —— vite 把 main 编译到 apps/desktop/.vite/build/,
  // 所以 __dirname 上跳两级正好是 apps/desktop/。
  // packaged: <userData>/logs/ (asar 内不可写,且用户不该去仓库找日志)。
  const logDir = opts?.logDir ?? (isDevMode
    ? path.resolve(__dirname, '../../logs')
    : path.join(requireUserDataDir(opts?.userDataDir), 'logs'));

  // Level resolution: env > config file > opts.level > built-in default.
  // log-config.json: dev 先 apps/desktop/logs/ 再 <userData>/, packaged 放 <userData>/。
  const cfgDir = isDevMode ? logDir : path.dirname(logDir);
  currentLevel = resolveInitialLogLevel({
    envLevel: process.env.LOG_LEVEL,
    isDev: isDevMode,
    configDirs: isDevMode && opts?.userDataDir ? [cfgDir, opts.userDataDir] : [cfgDir],
    optsLevel: opts?.level,
  });

  // File output: 两种模式都开文件; dev 额外保留终端输出 (见 emit())。按天 rotate:
  //   main-<date>.log              — electron / IPC / vendor / console (纯文本)
  //   agent-<date>.ndjson          — 无 session 关联的 agent 日志 (proxy + 全局基础设施)
  //   sessions/<id>/<date>.ndjson  — 各 session 的 maker + cc-debug 日志
  // 共用 ensureDailySlot + cleanupOldDailyLogs (按天切 + 保留 30 天); 整个 session 目录
  // 30 天没活动由 cleanupOldSessions 删。旧的无日期 maker.log / cc-proxy.log / cc-debug.log
  // 已并入, 启动期清掉不再生成 (purgeLegacyAgentLogs; 旧 main.log 保留作历史归档, 不删)。
  try {
    fs.mkdirSync(logDir, { recursive: true });
    logRootDir = logDir;
    const candidatePointerDir = opts?.userDataDir ? path.join(opts.userDataDir, 'logs') : '';
    userDataLogsPointerDir = candidatePointerDir && path.resolve(candidatePointerDir) !== path.resolve(logDir)
      ? candidatePointerDir
      : '';
    mainSlot.dir = logDir;
    agentSlot.dir = logDir;
    const bootNow = new Date();
    ensureDailySlot(mainSlot, bootNow);
    ensureDailySlot(agentSlot, bootNow);
    purgeLegacyAgentLogs(logDir);
    void cleanupOldSessions(logDir);
  } catch (err) {
    origStderr(`[logger init] failed to setup log dir: ${(err as Error).message}\n`);
  }
  if (isDevMode) {
    // 把实际路径打到终端,方便用户/AI 直接 tail。
    writeDevTerminal(origStdout, `[logger] dev log dir: ${logDir}\n`);
  }

  // Safety net: any code that still calls console.* (third-party libs we
  // can't migrate, or pre-init dependencies) gets captured here. After the
  // full in-house migration this is mostly insurance against regressions
  // and noisy upstream packages.
  const fallback = createLogger('console');
  // Node 的 ExperimentalWarning / DeprecationWarning 通过 process.emit('warning')
  // 触发, 默认 handler 走 console.error 打出 "(node:<pid>) <Kind>: <msg>"。
  // 这些是上游依赖(undici 顶层 require('node:sqlite') / 某个包用 url.parse 等)
  // 的提醒, 不是我们代码的错误, 不应当污染 ERROR 等级。识别 "(node:<pid>) " 前缀
  // 降级到 WARN: 仍然可见 (DeprecationWarning 提示的旧 API 将来要追到具体调用点),
  // 但不再被当成"应用出错"。
  const NODE_PROC_WARNING_PREFIX = /^\(node:\d+\)\s/;
  console.log = (...args: unknown[]) => fallback.info(...args);
  console.info = (...args: unknown[]) => fallback.info(...args);
  console.warn = (...args: unknown[]) => fallback.warn(...args);
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && NODE_PROC_WARNING_PREFIX.test(args[0])) {
      fallback.warn(...args);
      return;
    }
    fallback.error(...args);
  };
  console.debug = (...args: unknown[]) => fallback.debug(...args);
  console.trace = (...args: unknown[]) => fallback.trace(...args);

  process.on('uncaughtException', (err) => {
    // EIO/EPIPE 是 dev 终端断开导致的无害 stdio 错误,lifecycle 那条会负责忽略
    // 它不触发 shutdown;此处也跟着静默,避免在 main.log 里产生 FATAL 噪音误导排查。
    if (isBrokenStdioError(err)) return;
    // 瞬时网络错误 (ETIMEDOUT/ECONNRESET/ENOTFOUND 等) lifecycle 已经降级为不杀
    // 进程, 但这里仍然按 [FATAL] 打 —— 故意保留这个显眼的关键词, 方便后续从日志
    // grep 反查"哪次 VPN 抖动崩在哪个调用点"。日志层只负责"留全栈据可查", 是否
    // 致命由 lifecycle 决定。
    emit('fatal', 'process', ['uncaughtException:', err?.stack || err?.message || err]);
  });
  process.on('unhandledRejection', (reason) => {
    emit('fatal', 'process', ['unhandledRejection:', reason]);
  });
  process.on('exit', () => {
    flushMainLogSync({ enterSyncMode: true });
  });

  emit('info', 'logger', [
    `=== App started === v${appVersion} level=${currentLevel} isDev=${isDevMode}`,
  ]);
}

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

export function getLogLevel(): LogLevel {
  return currentLevel;
}

// agent 日志根目录 (= 各 logger 文件所在目录)。host 用它拼 per-session cc-debug 路径。
export function getLogDir(): string {
  return logRootDir;
}

/** 当前活跃 `main-<date>.log` 的绝对路径；未初始化时返回空串。 */
export function getCurrentMainLogPath(): string {
  if (!mainSlot.dir || !mainSlot.dateKey) return '';
  return dailyLogPath(mainSlot, mainSlot.dateKey);
}

/**
 * best-effort 原子更新 `current.log` 符号链接指向当前活跃的 `main-<date>.log`。
 * 便于开发者与诊断工具在 dev / 个人构建多目录切换下直接定位当前主日志；失败静默忽略，
 * 绝不阻断或降级正常日志写入，也不影响 `log-upload/collect.ts`(它只按名读取 `main-<date>.log`)。
 */
function updateSymlinkPointer(linkDir: string, target: string): void {
  if (!linkDir || !target) return;
  const linkPath = path.join(linkDir, CURRENT_MAIN_LOG_POINTER);
  const tmpPath = path.join(linkDir, `.${CURRENT_MAIN_LOG_POINTER}.${process.pid}.tmp`);
  try {
    fs.mkdirSync(linkDir, { recursive: true });
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    fs.symlinkSync(target, tmpPath);
    fs.renameSync(tmpPath, linkPath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    try {
      // 某些文件系统不支持跨类型覆盖 rename，退回 unlink + symlink。
      fs.unlinkSync(linkPath);
      fs.symlinkSync(target, linkPath);
    } catch {
      /* Windows 无符号链接权限或只读目录等情形静默跳过。 */
    }
  }
}

function updateCurrentMainLogPointers(targetFilePath: string): void {
  if (!targetFilePath) return;
  if (mainSlot.dir) {
    updateSymlinkPointer(mainSlot.dir, path.basename(targetFilePath));
  }
  if (userDataLogsPointerDir && path.resolve(userDataLogsPointerDir) !== path.resolve(mainSlot.dir)) {
    updateSymlinkPointer(userDataLogsPointerDir, path.resolve(targetFilePath));
  }
}

/**
 * 当天日志流的自检入口(#10790)。
 *
 * 「今天有没有在写日志」不能只看文件大小:文件可能按设计是空的(会话日志在
 * sessions/<id>/ 下),也可能是开写失败后留下的 0 字节空壳。这里给出落盘流
 * 本身的状态,诊断工具或界面据此提示「日志写入异常」。
 *
 * ⚠️ lastFailure.message 可能含本地绝对路径:展示或上报时只取 stage 与 code。
 */
export function getLogStreamHealth(): { main: LogStreamHealth; agent: LogStreamHealth } {
  return { main: slotHealth(mainSlot), agent: slotHealth(agentSlot) };
}
function slotHealth(slot: DailySlot): LogStreamHealth {
  const active = slot.stream !== null || (slot === mainSlot && mainSyncMode && slot.lastFailure === null);
  return { initialized: slot.dir !== '', active, lastFailure: slot.lastFailure };
}

// host 用: 拼某 session 的 cc-debug raw 落盘路径 + mkdir, 给 ClaudeCodeAgent 的
// resolveCcDebugFile 注入用。无 sessionId / 未 init → undefined (agent 回退全局 raw)。
export function resolveSessionCcDebugFile(sessionId?: string): string | undefined {
  if (!logRootDir || !sessionId) return undefined;
  const dir = path.join(logRootDir, SESSIONS_DIR, sessionId);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
  return path.join(dir, 'cc-debug.raw.log');
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[currentLevel];
}

/**
 * Local-time ISO-like timestamp with timezone offset, e.g.
 *   2026-05-07T20:34:12.345+08:00
 * 比 toISOString() 的 UTC 时间更易读,offset 也保留下来防止跨时区误读。
 */
function localTimestamp(d: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const tzMin = -d.getTimezoneOffset(); // 例如东八区 → 480
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  const tzH = pad(Math.floor(abs / 60));
  const tzM = pad(abs % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${tzH}:${tzM}`
  );
}

// ── 按天 rotate: main + agent 共用 ────────────────────────────────────────────

function dateKeyLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dailyLogPath(slot: DailySlot, dateKey: string): string {
  return path.join(slot.dir, `${slot.prefix}${dateKey}${slot.ext}`);
}

// 删除文件名日期早于保留窗口的 <prefix>*<ext> (main-*.log / agent-*.ndjson)。
// 启动 + 每次跨天切文件时调一次。
async function cleanupOldDailyLogs(dir: string, prefix: string, ext: string): Promise<void> {
  let files: string[];
  try { files = await fs.promises.readdir(dir); } catch { return; }
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const f of files) {
    if (!f.startsWith(prefix) || !f.endsWith(ext)) continue;
    const dateStr = f.slice(prefix.length, f.length - ext.length);
    const t = Date.parse(`${dateStr}T00:00:00`);
    if (!Number.isFinite(t) || t >= cutoff) continue;
    try { await fs.promises.unlink(path.join(dir, f)); } catch { /* ignore */ }
  }
}

// 一次性清掉旧的无日期日志 (maker.log / cc-proxy.log / cc-debug.log + .1 备份)。它们的
// 内容现在并入 agent 流, 不再生成。**不删**旧的无日期 main.log (留作历史归档, 新内容写
// main-<date>.log)。同步删 (启动期, 量小)。
const LEGACY_AGENT_LOG_FILES = ['maker.log', 'cc-proxy.log', 'cc-debug.log'];
function purgeLegacyAgentLogs(dir: string): void {
  for (const name of LEGACY_AGENT_LOG_FILES) {
    for (const f of [name, `${name}.1`]) {
      try { fs.unlinkSync(path.join(dir, f)); } catch { /* not exist */ }
    }
  }
}

/**
 * 往 main 当天文件写一行「记录格式哨兵」。
 *
 * 上报侧只采**第 0 字节就是哨兵**的文件(整份可信), 否则整份不采: 本模块引入续行转义之前
 * 写下的日志没有转义, 其中可能含伪造的记录头 (见 shared/mainLogRecordFormat.ts)。
 * 注意判据是「第 0 字节」而不是「出现过」—— 哨兵行的形状正文可以逐字构造, 见
 * log-upload/mainLogReader.startsWithFormatSentinel。所以这里对**追加**到存量文件的那一次
 * 写入只是留个人工可读的标记, 不会让那份文件变成可采的。
 *
 * 故意**绕过 emit 的等级过滤**直接写流: 走 emit 的话, `LOG_LEVEL=warn` 这类配置会让
 * 哨兵不落地, 上报侧于是跳过整个文件、一条也采不到 —— 一个日志等级配置不该把上报能力
 * 静默关掉。
 *
 * 写成功(flush 回调无错)才记为已落地: 第一次开流就失败时哨兵会跟着一起丢掉,重试时
 * 必须再排一次,否则当天文件第 0 字节不是哨兵,整份不可上报。
 */
function formatRecordSentinelLine(now = new Date()): string {
  return (
    `[${localTimestamp(now)}] [${LEVEL_TAG.info}] ` +
    `[${RECORD_FORMAT_SENTINEL_SCOPE}] ${RECORD_FORMAT_SENTINEL_MSG}\n`
  );
}

function cancelMainPump(): void {
  if (mainPumpTimer !== null) {
    clearImmediate(mainPumpTimer);
    mainPumpTimer = null;
  }
}

function canPumpMainStream(stream: fs.WriteStream | null): stream is fs.WriteStream {
  return stream !== null && !stream.writableEnded && !stream.destroyed;
}

function hasInFlightForStream(stream: fs.WriteStream | null): boolean {
  if (!stream) return false;
  return mainInFlights.some((f) => f.stream === stream);
}

function removeMainInFlightsForStream(stream: fs.WriteStream): InFlightMainWrite[] {
  const removed: InFlightMainWrite[] = [];
  let writeIdx = 0;
  for (let i = 0; i < mainInFlights.length; i++) {
    if (mainInFlights[i].stream !== stream) {
      mainInFlights[writeIdx++] = mainInFlights[i];
    } else {
      removed.push(mainInFlights[i]);
    }
  }
  mainInFlights.length = writeIdx;
  return removed;
}

function removeMainInFlight(flight: InFlightMainWrite): boolean {
  const idx = mainInFlights.indexOf(flight);
  if (idx === -1) return false;
  mainInFlights.splice(idx, 1);
  return true;
}

/**
 * 流失效进入退避时丢弃普通待写行（防止磁盘持续故障期间内存无限增长），
 * 但保留有界上限内的当前日期 FATAL 行（含刚失败流中在途的 FATAL 行），
 * 供紧随其后的 `flushMainLogSync()` 或流恢复后落盘。
 */
function retainFatalMainEntriesOnFailure(
  dateKey: string,
  failedFlights: readonly InFlightMainWrite[] = [],
): void {
  const retained: PendingMainWrite[] = [];
  for (const flight of failedFlights) {
    if (flight.dateKey !== dateKey) continue;
    for (const line of flight.fatalLines) {
      if (retained.length >= MAX_BACKOFF_FATAL_QUEUE) break;
      retained.push({ dateKey, line, isFatal: true });
    }
  }
  for (const entry of mainPendingQueue) {
    if (retained.length >= MAX_BACKOFF_FATAL_QUEUE) break;
    if (entry.isFatal && entry.dateKey === dateKey) {
      retained.push(entry);
    }
  }
  mainPendingQueue.length = 0;
  mainPendingQueue.push(...retained);
}

function retainFailedRetiredFatals(failedFlights: readonly InFlightMainWrite[]): void {
  for (const flight of failedFlights) {
    for (const line of flight.fatalLines) {
      if (mainFailedRetiredFatals.length >= MAX_BACKOFF_FATAL_QUEUE) return;
      mainFailedRetiredFatals.push({ dateKey: flight.dateKey, line, isFatal: true });
    }
  }
}

function scheduleMainPump(): void {
  const stream = mainSlot.stream;
  const blockedByPendingOpen = stream?.pending === true;
  const blockedByInFlight = hasInFlightForStream(stream) && (!stream || stream.writableCorked === 0);
  if (
    mainSyncMode ||
    mainPumpTimer !== null ||
    blockedByPendingOpen ||
    blockedByInFlight ||
    mainPendingQueue.length === 0
  ) {
    return;
  }
  mainPumpTimer = setImmediate(() => {
    mainPumpTimer = null;
    pumpMainQueue();
  });
}

function flushQueuedLinesForOldStream(oldStream: fs.WriteStream, oldDateKey: string): void {
  let count = 0;
  let payload = '';
  let hasSentinel = false;
  const fatalLines: string[] = [];
  while (count < mainPendingQueue.length && mainPendingQueue[count].dateKey === oldDateKey) {
    const entry = mainPendingQueue[count];
    payload += entry.line;
    if (entry.isSentinel) hasSentinel = true;
    if (entry.isFatal) fatalLines.push(entry.line);
    count++;
  }
  if (count === 0) return;
  mainPendingQueue.splice(0, count);
  if (!canPumpMainStream(oldStream)) {
    // 旧流已提前销毁/结束时，避免跨天静默丢弃旧日期待写行，直接 fail-safe 同步追加到旧日期文件。
    if (!appendMainLinesSync(oldDateKey, payload, hasSentinel) && fatalLines.length > 0) {
      retainFailedRetiredFatals([{ stream: oldStream, dateKey: oldDateKey, payload, hasSentinel, fatalLines }]);
    }
    return;
  }
  // 将跨天收尾批次纳入 mainInFlights 跟踪：
  // 1) 不阻塞新一天的活跃流（hasInFlightForStream 按 stream 隔离）；
  // 2) 若跨天后立刻发生致命崩溃，flushMainLogSync() 仍能接管并同步落盘旧日期未完成批次；
  // 3) 若退役旧流随后异步报错，保留其 FATAL 行供紧随其后的 flushMainLogSync() 补写。
  const flight: InFlightMainWrite = {
    stream: oldStream,
    dateKey: oldDateKey,
    payload,
    hasSentinel,
    fatalLines,
  };
  mainInFlights.push(flight);
  try {
    oldStream.write(payload, (err?: Error | null) => {
      const wasTracked = removeMainInFlight(flight);
      if (err && wasTracked && !mainSyncMode) {
        const remaining = removeMainInFlightsForStream(oldStream);
        retainFailedRetiredFatals([flight, ...remaining]);
      }
    });
  } catch {
    removeMainInFlight(flight);
    if (!appendMainLinesSync(oldDateKey, payload, hasSentinel) && fatalLines.length > 0) {
      retainFailedRetiredFatals([flight]);
    }
  }
}

function dropStaleMainQueueEntries(keepDateKey: string): void {
  let writeIdx = 0;
  for (let i = 0; i < mainPendingQueue.length; i++) {
    const entry = mainPendingQueue[i];
    if (entry.dateKey === keepDateKey) {
      mainPendingQueue[writeIdx++] = entry;
    } else if (entry.isFatal && mainFailedRetiredFatals.length < MAX_BACKOFF_FATAL_QUEUE) {
      mainFailedRetiredFatals.push(entry);
    }
  }
  mainPendingQueue.length = writeIdx;
}

function pumpMainQueue(): void {
  if (mainSyncMode || mainPendingQueue.length === 0) return;
  const stream = mainSlot.stream;
  if (!canPumpMainStream(stream)) {
    const failedFlights = stream ? removeMainInFlightsForStream(stream) : [];
    if (stream && mainSlot.stream === stream) mainSlot.stream = null;
    retainFatalMainEntriesOnFailure(mainSlot.dateKey, failedFlights);
    return;
  }
  // 真实 fs.WriteStream 在异步 open 完成前（stream.pending === true）不移出队列，
  // 防止启动/跨天瞬间崩溃时日志卡在未打开流的内部队列中；'open' 事件会立即触发 scheduleMainPump()。
  if (stream.pending === true) return;
  // 正常未 cork 流对当前活跃流保持单飞，避免未提交行进入 Node Writable 私有队列；
  // 跨天退役旧流的在途写不阻塞新一天流；若外部（如测试夹具）主动 cork 了流，允许继续写入其 cork 缓冲。
  if (hasInFlightForStream(stream) && stream.writableCorked === 0) return;
  const targetDateKey = mainSlot.dateKey;
  // 仅跳过并移除队头不属于当前活跃日期的过期条目，绝不整队清空以免误丢新一天日志。
  let staleCount = 0;
  while (staleCount < mainPendingQueue.length && mainPendingQueue[staleCount].dateKey !== targetDateKey) {
    staleCount++;
  }
  if (staleCount > 0) {
    mainPendingQueue.splice(0, staleCount);
  }
  if (mainPendingQueue.length === 0) return;

  let batchCount = 0;
  let hasSentinel = false;
  let payload = '';
  const fatalLines: string[] = [];
  while (batchCount < mainPendingQueue.length && mainPendingQueue[batchCount].dateKey === targetDateKey) {
    const entry = mainPendingQueue[batchCount];
    payload += entry.line;
    if (entry.isSentinel) hasSentinel = true;
    if (entry.isFatal) fatalLines.push(entry.line);
    batchCount++;
  }
  mainPendingQueue.splice(0, batchCount);
  const flight: InFlightMainWrite = {
    stream,
    dateKey: targetDateKey,
    payload,
    hasSentinel,
    fatalLines,
  };
  mainInFlights.push(flight);
  try {
    stream.write(payload, (err?: Error | null) => {
      const wasTracked = removeMainInFlight(flight);
      if (err) {
        if (wasTracked && !mainSyncMode) {
          const remaining = removeMainInFlightsForStream(stream);
          const failed = [flight, ...remaining];
          if (mainSlot.stream === stream) {
            retainFatalMainEntriesOnFailure(flight.dateKey, failed);
          } else {
            retainFailedRetiredFatals(failed);
          }
        }
        return;
      }
      if (hasSentinel && mainSlot.dateKey === targetDateKey) {
        mainSlot.sentinelWritten = true;
      }
      // 仅当未进入同步模式且当前活跃流仍是本 stream 时才复位健康并续泵：
      // 已退役流（切入同步模式或跨天换流）的晚到写回调不得抹掉新流/同步落盘记下的 lastFailure。
      if (!mainSyncMode && mainSlot.stream === stream) {
        markSlotHealthy(mainSlot);
        if (mainPendingQueue.length > 0 && canPumpMainStream(mainSlot.stream)) {
          pumpMainQueue();
        }
      }
    });
  } catch (err) {
    const failedFlights = removeMainInFlightsForStream(stream);
    // 写不进去时不再静默:留下原因,并让下一次写入重新开流。
    reportSlotFailure(mainSlot, 'write', err);
    if (mainSlot.stream === stream) {
      mainSlot.stream = null;
      scheduleSlotRetry(mainSlot);
    }
    retainFatalMainEntriesOnFailure(mainSlot.dateKey, failedFlights);
    try { stream.destroy(); } catch { /* ignore */ }
  }
}

/**
 * 将一批格式化好的 main 日志行同步追加到 `main-<dateKey>.log`（fail-safe，绝不抛异常）。
 *
 * 安全不变量：若当天文件尚未确认写入格式哨兵且目标文件尚不存在或为 0 字节，会在批次头部
 * 补写 `#cindy-log-format:2`，保证第 0 字节始终是格式哨兵。
 *
 * 使用 `fs.appendFileSync`：内部以追加模式打开、循环写完所有字节并在 finally 中自动关闭 fd，
 * 零句柄泄漏，兼容 Windows 与 POSIX，且不触碰 `mainSlot.stream` 的 fd。
 */
function appendMainLinesSync(dateKey: string, payload: string, hasSentinel: boolean): boolean {
  if (!mainSlot.dir || !dateKey || !payload) return true;
  const filePath = dailyLogPath(mainSlot, dateKey);
  let toWrite = payload;
  let wroteSentinel = hasSentinel;

  if (!wroteSentinel && !(mainSlot.dateKey === dateKey && mainSlot.sentinelWritten)) {
    let isFileEmptyOrMissing = false;
    try {
      isFileEmptyOrMissing = fs.statSync(filePath).size === 0;
    } catch (err) {
      isFileEmptyOrMissing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (isFileEmptyOrMissing) {
      toWrite = `${formatRecordSentinelLine()}${toWrite}`;
      wroteSentinel = true;
    }
  }

  try {
    fs.appendFileSync(filePath, toWrite, 'utf8');
    if (wroteSentinel && mainSlot.dateKey === dateKey) {
      mainSlot.sentinelWritten = true;
    }
    markSlotHealthy(mainSlot);
    return true;
  } catch (err) {
    // 坏盘 / 只读 / 权限失败 / ENOSPC 时绝不抛二次异常，记录失败原因后静默降级。
    reportSlotFailure(mainSlot, 'write', err);
    if (!mainSyncMode && mainSlot.stream === null) {
      scheduleSlotRetry(mainSlot);
    }
    return false;
  }
}

export interface FlushMainLogSyncOptions {
  /**
   * 是否同时将 `mainSlot` 切入同步落盘模式（用于不可逆的退出/致命崩溃热路径）。
   * 切入后不再走异步 `WriteStream` 缓冲，确保 `runQuitDisposers` 期间、退出中途的
   * `uncaughtException` 以及 `app.exit()` 前的最后一条日志全部同步落盘。
   */
  enterSyncMode?: boolean;
}

/**
 * 同步将 `mainSlot` 待写队列中的主日志刷盘（fail-safe，绝不抛异常）。
 *
 * 用于致命崩溃与退出热路径（`uncaughtException`、`render-process-gone`、`beginShutdown`、
 * `app.exit()` 前、`session-end`、`process.on('exit')`），避免日志滞留在异步 `WriteStream`
 * 内存缓冲中随进程退出丢失，并确保 `notifyFatalShutdown` 触发 `crash-immediate` 读盘前
 * 核心崩溃日志已落盘。
 *
 * ⚠️ 调用顺序约束：在退出/崩溃路径上，必须排在 `armShutdownHardKillWatchdog()` 之后，
 * 防止坏盘/网络盘阻塞同步磁盘 IO 时外部硬杀 watchdog 尚未布防。
 */
export function flushMainLogSync(options?: FlushMainLogSyncOptions): void {
  if (options?.enterSyncMode) {
    mainSyncMode = true;
  }
  cancelMainPump();

  if (!mainSlot.dir) {
    mainFailedRetiredFatals.length = 0;
    mainPendingQueue.length = 0;
    mainInFlights.length = 0;
    return;
  }

  const toFlush: PendingMainWrite[] = [];

  if (mainFailedRetiredFatals.length > 0) {
    toFlush.push(...mainFailedRetiredFatals.splice(0));
  }

  // 严格以写操作自身回调状态为准（不通过文件内容后缀推测完成态）：
  // 凡仍在 mainInFlights 中尚未回调确认的批次，一律中止对应旧流并排在 mainPendingQueue
  // 之前按严格原序同步落盘，确保重复相同日志不会被误判跳过，也不丢行、不乱序、不破坏 byte-0 哨兵。
  if (mainInFlights.length > 0) {
    const flights = mainInFlights.splice(0);
    const streamsToDestroy = new Set<fs.WriteStream>();
    for (const flight of flights) {
      toFlush.push({
        dateKey: flight.dateKey,
        line: flight.payload,
        isSentinel: flight.hasSentinel,
      });
      streamsToDestroy.add(flight.stream);
    }
    for (const staleStream of streamsToDestroy) {
      if (mainSlot.stream === staleStream) {
        mainSlot.stream = null;
      }
      try {
        staleStream.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  if (mainPendingQueue.length > 0) {
    toFlush.push(...mainPendingQueue.splice(0));
  }

  let idx = 0;
  while (idx < toFlush.length) {
    const dateKey = toFlush[idx].dateKey;
    let payload = '';
    let hasSentinel = false;
    while (idx < toFlush.length && toFlush[idx].dateKey === dateKey) {
      payload += toFlush[idx].line;
      if (toFlush[idx].isSentinel) hasSentinel = true;
      idx++;
    }
    appendMainLinesSync(dateKey, payload, hasSentinel);
  }

  // 进入不可逆同步模式后停用剩余的异步 WriteStream：end() 平稳收尾并释放 fd，不泄漏句柄。
  if (mainSyncMode && mainSlot.stream) {
    const retiring = mainSlot.stream;
    mainSlot.stream = null;
    try {
      retiring.end();
    } catch {
      /* ignore */
    }
  }
}

function writeRecordFormatSentinel(slot: DailySlot): void {
  if (!slot.stream) return;
  const line = formatRecordSentinelLine();
  if (slot === mainSlot) {
    // 哨兵必须排在当天任何未写行之前，保证新文件第 0 字节永远是格式哨兵。
    mainPendingQueue.unshift({ dateKey: slot.dateKey, line, isSentinel: true });
    scheduleMainPump();
    return;
  }
  try {
    slot.stream.write(line, (err?: Error | null) => {
      if (!err) {
        slot.sentinelWritten = true;
        markSlotHealthy(slot);
      }
    });
  } catch (err) {
    reportSlotFailure(slot, 'write', err);
  }
}

/**
 * 记录并报告一次落盘失败(#10790)。
 *
 * 失败原因(ENOSPC / EACCES / EBUSY…)必须留下:曾经这里什么都不做,流被置空后
 * 当天文件就 0 字节一整天,没人看得出是磁盘满了还是文件被锁。同一原因只报一次,
 * 免得持续故障把 stderr 刷爆。
 */
function reportSlotFailure(slot: DailySlot, stage: 'open' | 'write', err: unknown): void {
  const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
    ? (err as { code: string }).code : '';
  const message = err instanceof Error ? err.message : String(err);
  // 流已经失效之后再写只会抛派生错误(ERR_STREAM_DESTROYED 之类),根因(例如
  // ENOSPC)已经在案,不要让派生错误顶掉它。
  if (slot.lastFailure && DERIVED_STREAM_ERROR_CODES.has(code)) return;
  slot.lastFailure = { stage, code, message, at: Date.now() };
  const signature = `${stage}:${code}:${message}`;
  if (slot.reportedFailure === signature) return;
  slot.reportedFailure = signature;
  const where = `${slot.prefix}${slot.dateKey}${slot.ext}`;
  try {
    origStderr(`[logger] ${where} ${stage} failed: ${code ? `${code} ` : ''}${message}\n`);
  } catch {
    /* stderr 也不可写时只能放弃:健康状态里仍有原因。 */
  }
}

/** 失败后按退避节奏安排下一次重试;成功一次就复位。 */
function scheduleSlotRetry(slot: DailySlot): void {
  slot.nextRetryAt = Date.now() + slot.retryDelayMs;
  slot.retryDelayMs = Math.min(slot.retryDelayMs * 2, STREAM_RETRY_MAX_MS);
}

/**
 * 一次写入真的落盘了:退避复位,失败原因与去重状态一起清空。
 *
 * 判据只能是「写成功」,不能是「文件打开成功」——ENOSPC 时 open 照样成功、写才失败。
 * 在 open 上复位会同时坏掉两件事:退避永远停在 1 秒(每条日志都重开一次流),以及
 * 去重状态被清空(同一个错误每一轮重刷一遍 stderr);`lastFailure` 也会在写仍失败的
 * 时候被清掉,健康自检误报成健康。
 */
function markSlotHealthy(slot: DailySlot): void {
  slot.retryDelayMs = STREAM_RETRY_MIN_MS;
  slot.lastFailure = null;
  slot.reportedFailure = '';
}

// 按天切换: dateKey 变了就关旧 stream、开当天文件, 并触发保留清理。main / agent 共用。
function ensureDailySlot(slot: DailySlot, now: Date): void {
  if (!slot.dir) return; // 未 init
  const key = dateKeyLocal(now);
  if (key === slot.dateKey) {
    if (slot.stream) return;                     // 同一天,流还活着
    // 刚失败过:等退避窗口,别每条日志都重开。
    // 注意按墙上时钟判,不按 `now` —— `now` 可能是记录自带的时间戳(cc-debug 重试旧行时
    // 它一直停在原地),而 nextRetryAt 是墙上时钟设的,拿旧时间戳比会把窗口判成永远没过。
    if (Date.now() < slot.nextRetryAt) return;
  } else {
    if (slot.stream) {
      if (slot === mainSlot) {
        flushQueuedLinesForOldStream(slot.stream, slot.dateKey);
      }
      try { slot.stream.end(); } catch { /* ignore */ }
      slot.stream = null;
    }
    if (slot === mainSlot) {
      // 无论旧流是否仍存活（例如退避期 slot.stream === null 时暂存的旧日期 FATAL 行），
      // 跨天切换时清掉队列里无法再发往旧流的旧日期残留条目；旧流仍未完成的在途批次留在
      // mainInFlights 中继续跟踪（不阻塞新一天流），以便紧随其后发生崩溃时仍能同步落盘。
      dropStaleMainQueueEntries(key);
    }
    slot.dateKey = key;
    // 换了一天:格式哨兵要重新排一次(读侧只看第 0 字节)。
    slot.sentinelWritten = false;
  }
  try {
    const filePath = dailyLogPath(slot, key);
    const stream = fs.createWriteStream(filePath, { flags: 'a' });
    slot.stream = stream;
    if (slot === mainSlot) updateCurrentMainLogPointers(filePath);
    let opened = false;
    stream.on('open', () => {
      opened = true;
      if (slot === mainSlot) {
        updateCurrentMainLogPointers(filePath);
        scheduleMainPump();
      }
    });
    stream.on('error', (err) => {
      if (slot === mainSlot) {
        const failedFlights = removeMainInFlightsForStream(stream);
        if (slot.stream === stream) {
          retainFatalMainEntriesOnFailure(slot.dateKey, failedFlights);
        } else if (!mainSyncMode && failedFlights.length > 0) {
          retainFailedRetiredFatals(failedFlights);
        }
      }
      if (slot.stream === stream) {
        slot.stream = null;
        scheduleSlotRetry(slot);
      }
      reportSlotFailure(slot, opened ? 'write' : 'open', err);
    });
  } catch (err) {
    slot.stream = null;
    scheduleSlotRetry(slot);
    reportSlotFailure(slot, 'open', err);
  }
  // 只有 main 流是纯文本按行解析的, 需要哨兵; agent / session 流是 NDJSON, 记录边界由
  // JSON 行本身保证, 不存在伪造记录头的问题。哨兵只在还没落地时排:第一次开流失败时
  // 它会跟着一起丢掉,重试时要再排一次,否则当天文件第 0 字节不是哨兵,整份不可上报。
  if (slot === mainSlot && !slot.sentinelWritten) writeRecordFormatSentinel(slot);
  void cleanupOldDailyLogs(slot.dir, slot.prefix, slot.ext);
}

// 取/建某 session 的 per-session agent slot (LRU)。目录 sessions/<full-id>/, 文件 <date>.ndjson。
function sessionAgentSlot(sessionId: string): DailySlot | null {
  if (!logRootDir) return null;
  const existing = sessionSlots.get(sessionId);
  if (existing) {
    // LRU touch: 删了重插到尾部 (Map 迭代顺序 = 插入顺序, 头部最旧)
    sessionSlots.delete(sessionId);
    sessionSlots.set(sessionId, existing);
    return existing;
  }
  // 超过上限先关掉最久未用的
  if (sessionSlots.size >= MAX_OPEN_SESSION_SLOTS) {
    const oldest = sessionSlots.keys().next().value as string | undefined;
    if (oldest !== undefined) {
      const ev = sessionSlots.get(oldest);
      if (ev?.stream) { try { ev.stream.end(); } catch { /* ignore */ } }
      sessionSlots.delete(oldest);
    }
  }
  const dir = path.join(logRootDir, SESSIONS_DIR, sessionId);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
  const slot = createDailySlot(dir, '', AGENT_LOG_EXT);
  sessionSlots.set(sessionId, slot);
  return slot;
}

// 删除 30 天没活动的整个 session 目录 (含 <date>.ndjson + cc-debug.raw.log)。启动期调一次。
// 活跃 session 目录最新文件 mtime > cutoff, 不会被删。
async function cleanupOldSessions(rootDir: string): Promise<void> {
  const base = path.join(rootDir, SESSIONS_DIR);
  let dirs: fs.Dirent[];
  try { dirs = await fs.promises.readdir(base, { withFileTypes: true }); } catch { return; }
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const sdir = path.join(base, d.name);
    let newest = 0;
    try {
      const files = await fs.promises.readdir(sdir);
      for (const f of files) {
        try { newest = Math.max(newest, (await fs.promises.stat(path.join(sdir, f))).mtimeMs); } catch { /* ignore */ }
      }
    } catch { continue; }
    if (newest > 0 && newest < cutoff) {
      try { await fs.promises.rm(sdir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// main 纯文本行写入: 正常路径入队由 setImmediate 单飞泵入异步 WriteStream；
// 进入不可逆退出/致命崩溃同步模式后直接同步追加落盘。
function writeMainLine(line: string, now: Date, isFatal = false): void {
  if (mainSyncMode) {
    if (!mainSlot.dir) return;
    const key = dateKeyLocal(now);
    if (key !== mainSlot.dateKey) {
      mainSlot.dateKey = key;
      mainSlot.sentinelWritten = false;
      updateCurrentMainLogPointers(dailyLogPath(mainSlot, key));
    }
    appendMainLinesSync(key, line, false);
    return;
  }
  ensureDailySlot(mainSlot, now);
  if (!mainSlot.stream) {
    // 处于失败退避期时不重开流；仅对极少数 FATAL 行在有界上限内暂存，
    // 以便紧随其后的 flushMainLogSync() 在磁盘恢复时仍能把崩溃堆栈落盘。
    if (isFatal && mainSlot.dir && mainPendingQueue.length < MAX_BACKOFF_FATAL_QUEUE) {
      mainPendingQueue.push({ dateKey: mainSlot.dateKey || dateKeyLocal(now), line, isFatal: true });
    }
    return;
  }
  mainPendingQueue.push({ dateKey: mainSlot.dateKey, line, isFatal });
  scheduleMainPump();
}

// agent NDJSON 写入点: maker/proxy (经 emit) 与 cc-debug (经 writeCcDebugLine) 都汇到这里。
// 有 sessionId → 写 sessions/<id>/<date>.ndjson; 无 → 写 logs 根 agent-<date>.ndjson。
function writeAgentRecord(rec: Omit<AgentLogRecord, 'seq'>, retryable = false): boolean {
  // Bound serialization too. Raw debug is already fragmented by the tailer.
  const msg = rec.msg.length > 128 * 1024
    ? `${rec.msg.slice(0, 128 * 1024)} [log record truncated]` : rec.msg;
  const full = { ...rec, msg, seq: agentSeq, ...(droppedAgentRecords ? { droppedRecords: droppedAgentRecords } : {}) };
  const line = `${JSON.stringify(full)}\n`;
  const rejected = (): false => {
    // Raw diagnostics remain on disk and the tailer retries; other synchronous
    // producers cannot wait, so report omitted records on the next accepted one.
    if (!retryable) droppedAgentRecords = Math.min(Number.MAX_SAFE_INTEGER, droppedAgentRecords + 1);
    return false;
  };
  // Check before opening a new session stream: LRU eviction must not turn a
  // saturated writer into an unbounded queue of pending open/close operations.
  if (!agentLogWriter.canAccept(line)) return rejected();
  const slot = rec.sessionId ? sessionAgentSlot(rec.sessionId) : agentSlot;
  if (!slot) return rejected();
  ensureDailySlot(slot, new Date(rec.ts));
  // 落盘成功才算健康:open 成功但写失败(ENOSPC)时不能复位退避,见 markSlotHealthy。
  const settled = (err?: Error | null): void => {
    if (!err) markSlotHealthy(slot);
  };
  if (!slot.stream || !agentLogWriter.write(slot.stream, line, settled)) return rejected();
  agentSeq++;
  droppedAgentRecords = 0;
  return true;
}

// cc 子进程 debug 行 (格式 "<UTC-ISO> [LEVEL] [scope?] msg") 解析归一化后汇入 agent 流。
// 由进程注册驱动的 cc-debug tailer 调用, sessionId 来自启动参数。无 sessionId 时归根 agent 流。
const CC_DEBUG_LINE_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+\[(\w+)\]\s*(?:\[([^\]]+)\])?\s*([\s\S]*)$/;
export function writeCcDebugLine(rawLine: string, sessionId = ''): boolean {
  const m = CC_DEBUG_LINE_RE.exec(rawLine);
  let ts: number;
  let level: LogLevel;
  let scope: string;
  let msg: string;
  if (m) {
    ts = Date.parse(m[1]);
    if (!Number.isFinite(ts)) ts = Date.now();
    level = parseLevel(m[2], 'debug');
    scope = m[3] ? `cc/${m[3]}` : 'cc';
    msg = m[4];
  } else {
    ts = Date.now();
    level = 'debug';
    scope = 'cc';
    msg = rawLine;
  }
  return writeAgentRecord({ ts, tz: -new Date(ts).getTimezoneOffset(), level, source: 'cc-debug', scope, sessionId, msg }, true);
}

function emit(level: LogLevel, scope: string, args: unknown[]): void {
  if (!shouldLog(level)) return;
  const now = new Date();
  const ts = localTimestamp(now);
  let msg: string;
  try {
    msg = args.length === 0 ? '' : util.format(...(args as [unknown, ...unknown[]]));
  } catch {
    msg = args.map((a) => String(a)).join(' ');
  }

  // 路由:
  //   agent scope (maker/* + cc-proxy/* + codex-proxy/* + renderer r:maker*) → agent-YYYY-MM-DD.ndjson
  //       统一结构化流, 三源 (maker / proxy / cc-debug) 合并, 按天 rotate + 保留 30 天,
  //       每条带 source / sessionId / 归一化 epoch ms, 供 UI 按 session 过滤显示。
  //       cc-debug 不走这里 (cc 子进程自己 fopen 写 raw), 由 writeCcDebugLine 汇入同一流。
  //   其余 → main.log (electron 生命周期 / IPC / vendor / console 兜底), 砍头保尾不变。
  if (isAgentScope(scope)) {
    writeAgentRecord({
      ts: now.getTime(),
      tz: -now.getTimezoneOffset(),
      level,
      source: sourceForScope(scope),
      scope,
      sessionId: extractSessionId(scope),
      msg,
    });
    if (isDevMode) {
      const line = `[${ts}] [${LEVEL_TAG[level]}] [${scope}] ${msg}\n`;
      if (level === 'error' || level === 'fatal') writeDevTerminal(origStderr, line);
      else writeDevTerminal(origStdout, line);
    }
    return;
  }

  // 续行转义是**安全不变量**, 不是排版: 上报侧按行首特征切记录并据此放行来源,
  // 续行若能伪装成放行来源的记录头, 被封禁来源的多行内容就能把用户内容送出去。
  // 详见 shared/mainLogRecordFormat.ts。
  const line = `[${ts}] [${LEVEL_TAG[level]}] [${scope}] ${escapeMainLogContinuationLines(msg)}\n`;
  writeMainLine(line, now, level === 'fatal');
  if (isDevMode) {
    // dev 额外双写终端,实时观察用
    if (level === 'error' || level === 'fatal') writeDevTerminal(origStderr, line);
    else writeDevTerminal(origStdout, line);
  }
}

export interface Logger {
  trace(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
}

export function createLogger(scope: string): Logger {
  return {
    trace: (...args) => emit('trace', scope, args),
    debug: (...args) => emit('debug', scope, args),
    info: (...args) => emit('info', scope, args),
    warn: (...args) => emit('warn', scope, args),
    error: (...args) => emit('error', scope, args),
    fatal: (...args) => emit('fatal', scope, args),
  };
}

/**
 * Entry point for the IPC handler that ferries renderer log lines into this
 * writer. Renderer scopes get an `r:` prefix so origin is obvious in main.log.
 * Not for general use — callers should construct their own logger via
 * createLogger().
 */
export function writeFromRenderer(level: LogLevel, scope: string, msg: string): void {
  emit(level, `r:${scope}`, [msg]);
}

// ── PII helpers ──────────────────────────────────────────────────────────────
// Centralized so every "I want to log a path / email" decision goes through
// the same mask. Tightening the mask here tightens it everywhere.

/**
 * Reduce an absolute path to its trailing 2 segments preceded by `.../`,
 * stripping the user's home prefix entirely.
 *
 * Examples:
 *   C:\Users\admin\AppData\Roaming\xdt-maker → ...\Roaming\xdt-maker
 *   /Users/sam/projects/xdt-maker            → .../projects/xdt-maker
 *   /tmp                                      → /tmp (already short)
 *
 * Use for: workingDir, execPath, resourcesPath, userData, file paths in logs.
 */
export function maskPath(p: string | null | undefined): string {
  if (!p) return '<null>';
  // Detect separator from the path itself; mixing seps would be weird but
  // we honor whatever's in the input.
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(sep).filter((s) => s.length > 0);
  if (parts.length <= 2) return p; // already short — show as-is
  const tail = parts.slice(-2).join(sep);
  // Preserve a leading separator so absolute paths still look absolute-ish.
  return `...${sep}${tail}`;
}

/**
 * Reduce an email to first letter + `***@<domain>` so log readers can
 * correlate "same user across log lines" without learning who.
 *
 * Examples:
 *   carol@example.com → c***@example.com
 *   l@x.com            → ***@x.com   (too short for a 1-char prefix)
 *   null / undefined   → '<none>'
 */
export function maskEmail(e: string | null | undefined): string {
  if (!e) return '<none>';
  const at = e.indexOf('@');
  if (at <= 0) return '***'; // no domain — bail out
  const domain = e.slice(at);
  const local = e.slice(0, at);
  if (local.length < 2) return `***${domain}`;
  return `${local[0]}***${domain}`;
}
