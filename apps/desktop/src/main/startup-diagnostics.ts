/**
 * 启动诊断 —— 回答「上一次进程为什么没了」(issue #758)。
 *
 * 背景:用户多次遇到 app 无提示消失后重启,主日志里只有新的 `=== App started ===`,
 * 没有任何退出链路记录(无 forceQuit / before-quit / runQuitDisposers),WER 里也
 * 找不到 dump——完全无法区分 native crash / 外部 kill / 主进程 hang 后被杀。
 *
 * 三件事:
 *
 * 1. **run marker(退出尸检)**:每个进程实例在
 *    `<userData>/diagnostics/run-markers/run-<pid>.json` 维护一份状态标记:
 *      - 启动时写 `running`(`startedAt` 记**进程启动时刻**,`heartbeatAt` 记写标记时刻),
 *        之后每 HEARTBEAT_INTERVAL_MS 刷新 heartbeatAt
 *        (心跳跑在 main event loop 上——事后 heartbeatAt 冻结在死亡时刻之前
 *        很久,即为「主进程 event loop 被卡死(hang)」的直接证据);
 *      - lifecycle.beginShutdown → `shutdown-begin`(带 reason);
 *      - runQuitDisposers 跑完 → disposedAt;
 *      - process 'exit' 事件(任何 JS 层退出必经,含 process.exit 强退)→ `exited`。
 *    下次启动扫描所有 pid 已死的残留标记并分类:
 *      - `exited`          → 正常退出(info)
 *      - `shutdown-begin`  → 开始了 shutdown 但没跑完就死了(warn)
 *      - `running`         → 无任何退出记录 = native crash / 外部 kill / hang(error)
 *        (例外:停在睡眠中、之后系统重启过 → 系统结束了进程,info,不报崩溃)
 *    per-pid 文件天然容忍 dev 多实例共库与 packaged 单例锁 loser 实例——pid 还活着
 *    的标记跳过不动,不会把并存实例误判成崩溃,也不会互相踩写。
 *
 * 2. **crashReporter**:启动 Electron 内置 Crashpad(uploadToServer:false,只落
 *    本地),让 main / renderer / GPU / utility 的 native crash 从此有 minidump 可查
 *    (此前完全没开,native crash 一个 dump 都不留,这正是 issue 里"找不到 dump"
 *    的原因之一)。
 *
 * 3. **crash dump 扫描**:启动时扫 crashDumps 目录近 14 天的 .dmp,有异常退出记录
 *    时把 dump 清单一并打进日志,反馈排查不用再人肉翻 WER。
 *
 * 平台注记:process.kill(pid, 0) 探活在 macOS / Windows 均可用(Windows 上由
 * libuv 转 OpenProcess 探测);标记文件极小(<400B)、30s 一次写 userData,两端
 * I/O 开销可忽略。pid 复用会让死进程被误判"还活着":实测 Windows 上一份旧标记被
 * 复用 pid 连续保留 9 天,每次启动都误报并存实例。启动后台用 OS 进程启动时刻核对
 * (resolveReusedPids),确认复用后补出该实例的退出结论并清掉标记。
 */

import { app, crashReporter } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRunningUnderArm64Translation } from './arm64Translation';
import { createLogger } from './logger';
import { readProcessStartTimes } from './processIdentity';

const log = createLogger('startup-diagnostics');

/** 心跳刷新间隔。30s:足够定位 hang 的时间窗,又不构成可感知的 I/O 负担。 */
const HEARTBEAT_INTERVAL_MS = 30_000;
/**
 * 进程启动时刻与标记 startedAt 的比较容差:`ps` 只报到秒,再留一点采样偏差。
 * 标记 startedAt 就是写标记那个进程的启动时刻,容差只需覆盖采样精度,不必放大。
 */
const PID_REUSE_TOLERANCE_MS = 2_000;
/** PID 复用核对要拉起 PowerShell / ps,延后到启动高峰之后,不和首屏抢 CPU。 */
const PID_REUSE_CHECK_DELAY_MS = 15_000;
/** 后台核对不在启动关键路径上,给冷启动的 PowerShell 留足时间;超时按「读不到」处理。 */
const PID_REUSE_QUERY_TIMEOUT_MS = 10_000;
/** crash dump 扫描回看窗口。 */
const DUMP_SCAN_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** dump 清单最多列几个(按 mtime 降序),防日志刷屏。 */
const DUMP_LIST_CAP = 10;
/** 瞬态读锁(Windows 杀软/并发实例)最多尝试次数(1 次首读 + 2 次重试)。 */
const MARKER_READ_MAX_ATTEMPTS = 3;
/** 瞬态读锁重试退避时长(ms)。 */
const MARKER_READ_RETRY_DELAY_MS = 15;
/** 单次启动扫描的总重试次数上限,避免异常目录拖慢启动。 */
const MARKER_SCAN_RETRY_BUDGET = 6;
/**
 * 视为「文件系统不支持 fsync」而不阻断 renameSync 的错误码。
 * 真正的介质/空间错误(EIO/ENOSPC/EDQUOT/EBADF 等)不在此列,必须中止并清理 .tmp。
 */
const BENIGN_FSYNC_ERROR_CODES = new Set([
  'EINVAL',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EROFS',
  'EPERM',
]);
/** Windows 杀软扫描、索引器或并发实例导致的瞬态文件锁错误码。 */
const TRANSIENT_READ_ERROR_CODES = new Set(['EBUSY', 'EACCES', 'EPERM', 'EAGAIN']);

let _sleepScratch: Int32Array | null = null;
function defaultSleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    _sleepScratch ??= new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(_sleepScratch, 0, 0, ms);
  } catch {
    // 禁用 SharedArrayBuffer 时退回无等待重试,不阻塞或抛错。
  }
}

/**
 * 提取并收窄系统错误码:文件系统错误消息、堆栈和 path 可能包含本机路径,
 * 上报日志只允许带出固定形态的系统错误码。
 */
function extractErrnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]{1,31}$/.test(code) ? code : 'UNKNOWN';
}

function isBenignFsyncError(err: unknown): boolean {
  return BENIGN_FSYNC_ERROR_CODES.has(extractErrnoCode(err));
}

/**
 * rename 成功后尽力刷盘父目录项(POSIX)。
 * - POSIX(macOS/Linux):fsync(tmpFd) 只持久化文件内容,rename 更新的父目录项还需对目录 fd 做 fsync,
 *   否则断电后新标记可能丢失或退回旧标记。
 * - Windows:Node 的 openSync/promises.open(dir, 'r') 不支持以 FlushFileBuffers 方式打开目录
 *   (会报 EISDIR/EPERM),而 NTFS 日志本身持久化目录 rename 元数据,故直接跳过。
 * - rename 已提交:目录 fsync 遇到虚拟文件系统/容器/权限不支持时静默降级,不把已成功的落盘判为失败。
 */
function syncDirBestEffort(dir: string, platform: NodeJS.Platform): void {
  if (platform === 'win32') return;
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dir, 'r');
    fs.fsyncSync(dirFd);
  } catch {
    // 见上方平台回退说明:rename 已完成,忽略目录 fsync 失败。
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // 清理阶段忽略关闭目录 fd 失败。
      }
    }
  }
}

async function syncDirBestEffortAsync(dir: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32') return;
  let dirHandle: fs.promises.FileHandle | null = null;
  try {
    dirHandle = await fs.promises.open(dir, 'r');
    await dirHandle.sync();
  } catch {
    // 见 syncDirBestEffort 平台回退说明。
  } finally {
    if (dirHandle !== null) {
      try {
        await dirHandle.close();
      } catch {
        // 清理阶段忽略关闭目录句柄失败。
      }
    }
  }
}

function isValidRunMarker(value: unknown): value is RunMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.pid === 'number' &&
    Number.isInteger(m.pid) &&
    m.pid > 0 &&
    (m.state === 'running' || m.state === 'shutdown-begin' || m.state === 'exited')
  );
}

/**
 * Windows 结束会话(关机 / 重启 / 注销)时 lifecycle 写入的 shutdownReason。系统随后几秒内
 * 就会终止进程,标记常停在 shutdown-begin;下次启动据此认作系统行为而非崩溃(issue #9600)。
 */
export const WINDOWS_SESSION_END_REASON = 'session-end';

export type RunMarkerState = 'running' | 'shutdown-begin' | 'exited';

/** 单个进程实例的运行标记(落盘 JSON 的完整 schema)。 */
export interface RunMarker {
  pid: number;
  version: string;
  /** 进程启动时刻(ISO),不是写标记的时刻——写标记发生在启动后段,慢启动时差几十秒。 */
  startedAt: string;
  heartbeatAt: string; // ISO
  heartbeatIntervalMs: number;
  state: RunMarkerState;
  /** 退出原因,e.g. 'before-quit' / 'uncaughtException' / 'update-relaunch' */
  shutdownReason?: string;
  shutdownAt?: string;
  /** runQuitDisposers 全链跑完的时刻;缺失 = disposer chain 没跑完 */
  disposedAt?: string;
  exitCode?: number;
  exitedAt?: string;
  /** 系统挂起(睡眠)的时刻;收到 resume 后清掉。缺失 = 最后一次已知状态是醒着。 */
  suspendedAt?: string;
}

/** 标记文件损坏的固定枚举原因(绝不携带原始文件内容或完整路径)。 */
export type CorruptMarkerReason = 'empty' | 'null-bytes' | 'invalid-json' | 'invalid-schema';

export type PreviousRunReportKind =
  | 'clean' // exited + exitCode 0 — 正常退出
  | 'crash-exit' // exited + 非零退出码或未捕获异常 — 经过 lifecycle 的崩溃退出
  | 'shutdown-incomplete' // shutdown-begin — 开始 shutdown 但没跑完
  | 'abnormal' // running — 无任何退出记录(crash / kill / hang)
  | 'ended-asleep' // running 且停在睡眠中,之后系统重启过 — 系统结束了进程,不是崩溃
  | 'still-running' // pid 还活着 — 并存实例,跳过
  | 'corrupt' // 标记文件内容损坏(如断电零填充 / 空文件 / 截断 JSON / 字段非法)
  | 'unreadable'; // 标记文件因锁或权限暂时不可读 — 跳过且保留文件,不误判为崩溃

export interface PreviousRunReport {
  kind: PreviousRunReportKind;
  file: string;
  marker?: RunMarker;
  /** 标记的 pid 仍存活、但已被这一时刻启动的另一个进程占用(PID 复用)。 */
  pidReusedSince?: string;
  /** 由最后一次心跳推算的存活下界(秒);算不出时为 undefined。 */
  aliveAtLeastSec?: number;
  /** kind === 'corrupt' 时的固定枚举原因。 */
  corruptReason?: CorruptMarkerReason;
  /** kind === 'corrupt' 时的文件字节数。 */
  fileSizeBytes?: number;
  /** kind === 'unreadable' 时的系统错误码(仅 /^E[A-Z0-9]{1,31}$/ 或 'UNKNOWN')。 */
  errorCode?: string;
}

type MarkerReadOutcome =
  | { status: 'ok'; marker: RunMarker }
  | { status: 'missing' }
  | { status: 'unreadable'; errorCode: string }
  | { status: 'corrupt'; reason: CorruptMarkerReason; sizeBytes: number };

/**
 * 由标记推算的存活下界(秒)。最后一次心跳只证明那一刻进程还活着,不给出退出时刻或
 * 退出原因;startedAt 是进程启动时刻,所以差值是「至少存活多久」。
 * 只能向下取整:21.8 秒的心跳间隔只证明进程活了至少 21 个完整秒,四舍五入成 22 会
 * 报出证据撑不住的数(维护者在 #11838 里明确要求向下取整)。
 */
function aliveLowerBoundSec(marker: RunMarker): number | null {
  const started = Date.parse(marker.startedAt);
  const lastBeat = Date.parse(marker.heartbeatAt);
  if (!Number.isFinite(started) || !Number.isFinite(lastBeat)) return null;
  return Math.max(0, Math.floor((lastBeat - started) / 1000));
}

/**
 * 本进程真实启动时刻(epoch ms)。Electron 主进程在全局 process 上挂了
 * getCreationTime()(OS 进程创建时刻);非 Electron 环境没有这个方法。读不到时按 uptime
 * 估算;再不行返回 null,由调用方退回写标记时刻。
 */
function readProcessStartedAtMs(): number | null {
  const getCreationTime = (process as { getCreationTime?: () => number | null }).getCreationTime;
  const created = typeof getCreationTime === 'function' ? getCreationTime.call(process) : null;
  if (typeof created === 'number' && Number.isFinite(created) && created > 0) return created;
  const uptimeSec = process.uptime();
  return Number.isFinite(uptimeSec) && uptimeSec > 0 ? Date.now() - uptimeSec * 1000 : null;
}

/**
 * 进程停在睡眠中、随后系统重启过:Windows 更新常在 Modern Standby 里直接重启,被冻结的
 * 进程收不到 session-end,标记停在 running(issue #10071)。三条都满足才这样认定:
 * 睡下后没收到 resume、睡下后心跳没再走(进程确实没醒过)、系统启动时刻晚于睡下时刻。
 */
function endedWhileAsleep(marker: RunMarker, bootTimeMs: number | null): boolean {
  if (marker.state !== 'running' || !marker.suspendedAt || bootTimeMs === null) return false;
  const suspendedAtMs = Date.parse(marker.suspendedAt);
  const heartbeatAtMs = Date.parse(marker.heartbeatAt);
  if (!Number.isFinite(suspendedAtMs) || !Number.isFinite(heartbeatAtMs)) return false;
  const interval = marker.heartbeatIntervalMs > 0 ? marker.heartbeatIntervalMs : HEARTBEAT_INTERVAL_MS;
  return heartbeatAtMs <= suspendedAtMs + interval && bootTimeMs > suspendedAtMs;
}

/** pid 已不属于写标记的实例时,按标记最后状态给出它的退出结论。 */
function classifyEndedRun(marker: RunMarker, bootTimeMs: number | null): PreviousRunReportKind {
  if (marker.state === 'exited') {
    // Electron 进入 app.exit 后可能已锁定退出码，销毁窗口期间仍可能出现异常。
    const failed = marker.shutdownReason === 'uncaughtException' ||
      (marker.exitCode != null && marker.exitCode !== 0);
    return failed ? 'crash-exit' : 'clean';
  }
  if (marker.state === 'shutdown-begin') return 'shutdown-incomplete';
  return endedWhileAsleep(marker, bootTimeMs) ? 'ended-asleep' : 'abnormal';
}

function defaultBootTimeMs(): number | null {
  const uptimeSec = os.uptime();
  return Number.isFinite(uptimeSec) && uptimeSec > 0 ? Date.now() - uptimeSec * 1000 : null;
}

export interface RunMarkerStoreDeps {
  /** 标记文件目录(调用方保证是 userData 下的路径,勿落仓库工作区) */
  dir: string;
  pid: number;
  version: string;
  now?: () => Date;
  /** 探活钩子,默认 process.kill(pid, 0);测试注入 */
  isPidAlive?: (pid: number) => boolean;
  /** 本次系统启动时刻(epoch ms),读不到返回 null;默认由 os.uptime() 推算。测试注入 */
  bootTimeMs?: () => number | null;
  /**
   * 进程启动时刻(epoch ms),读不到返回 null;默认读 Electron 的 process.getCreationTime(),
   * 再退回 uptime 估算。测试注入。
   */
  processStartedAtMs?: () => number | null;
  /** 瞬态读锁重试的同步退避函数;默认使用 Atomics.wait,单测注入无等待桩。 */
  sleepSync?: (ms: number) => void;
  /** 目标平台(用于区分 POSIX 目录 fsync 与 Windows 跳过路径);默认 process.platform,测试注入。 */
  platform?: NodeJS.Platform;
  warn?: (msg: string, err?: unknown) => void;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 进程存在但无权限(POSIX);其余(ESRCH 等)视为已死。
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * run marker 的读写与尸检核心。不 import electron —— 依赖全部注入,单测可在
 * os.tmpdir 下直接驱动(规则 14 / 23)。
 */
export class RunMarkerStore {
  private readonly dir: string;
  private readonly pid: number;
  private readonly version: string;
  private readonly now: () => Date;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly bootTimeMs: () => number | null;
  private readonly processStartedAtMs: () => number | null;
  private readonly sleepSync: (ms: number) => void;
  private readonly platform: NodeJS.Platform;
  private readonly warn: (msg: string, err?: unknown) => void;
  private current: RunMarker | null = null;
  private writeFailureLogged = false;
  private persistSeq = 0;
  private asyncPersistInFlight = false;

  constructor(deps: RunMarkerStoreDeps) {
    this.dir = deps.dir;
    this.pid = deps.pid;
    this.version = deps.version;
    this.now = deps.now ?? (() => new Date());
    this.isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
    this.bootTimeMs = deps.bootTimeMs ?? defaultBootTimeMs;
    this.processStartedAtMs = deps.processStartedAtMs ?? readProcessStartedAtMs;
    this.sleepSync = deps.sleepSync ?? defaultSleepSync;
    this.platform = deps.platform ?? process.platform;
    this.warn = deps.warn ?? ((msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err)));
  }

  private get markerPath(): string {
    return path.join(this.dir, `run-${this.pid}.json`);
  }

  /**
   * 落盘当前标记。同步写:调用点要么是低频状态转换,要么是 process 'exit'
   * 钩子(只能同步)。使用 open → write → fsync → close → rename → (POSIX)dir-fsync 保证原子性与
   * 掉电持久性:
   *  - 同目录 rename 在 macOS/Windows 均为原子替换,消除并存实例读到半写内容的窗口;
   *  - rename 前 fsyncSync 刷盘,防止 Windows NTFS 突然断电/蓝屏时目录项先于数据页
   *    落盘导致重启后 marker 变成 0 字节或全 `\0` 零填充;
   *  - rename 后在 POSIX 上对父目录做 best-effort fsync 持久化目录项(Windows 跳过,见 syncDirBestEffort);
   *  - 对虚拟文件系统/只读卷不支持 fsync 返回的 EINVAL/ENOSYS/ENOTSUP/EOPNOTSUPP/
   *    EROFS/EPERM 做降级容错,但对真实介质/空间故障(EIO/ENOSPC 等)中止并清理 .tmp,
   *    确保不破坏既有 marker 文件且不泄漏文件句柄。
   */
  private persist(): void {
    if (!this.current) return;
    this.persistSeq += 1;
    const tmp = `${this.markerPath}.${this.pid}.tmp`;
    let fd: number | null = null;
    let tmpCreated = false;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const data = JSON.stringify(this.current);
      fd = fs.openSync(tmp, 'w');
      tmpCreated = true;
      fs.writeFileSync(fd, data, 'utf8');
      try {
        fs.fsyncSync(fd);
      } catch (syncErr) {
        if (!isBenignFsyncError(syncErr)) throw syncErr;
      }
      const handle = fd;
      fd = null;
      fs.closeSync(handle);
      fs.renameSync(tmp, this.markerPath);
      tmpCreated = false;
      this.writeFailureLogged = false;
      syncDirBestEffort(this.dir, this.platform);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // 清理阶段忽略 close 失败,仍继续尝试清理半写 .tmp。
        }
        fd = null;
      }
      if (tmpCreated) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // 忽略清理失败(如文件已不存在或被锁定),既有 markerPath 保持原样。
        }
      }
      if (!this.writeFailureLogged) {
        this.writeFailureLogged = true;
        this.warn(`failed to persist run marker (code=${extractErrnoCode(err)}; will not repeat)`);
      }
    }
  }

  /**
   * 异步原子落盘，仅供周期心跳调用（避免每 30s 在 Electron 主线程同步阻塞事件循环）。
   * 与 persist() 保持同一掉电持久性（open → write → sync → close → rename → POSIX dir-fsync）与脱敏告警；
   * 若落盘途中发生了同步状态切换（shutdown/exit/suspend），persistSeq 递增，直接放弃覆盖并清理临时文件。
   */
  private async persistAsync(): Promise<void> {
    if (!this.current || this.asyncPersistInFlight) return;
    const seq = this.persistSeq;
    const payload = JSON.stringify(this.current);
    const tmp = `${this.markerPath}.${this.pid}.async.tmp`;
    this.asyncPersistInFlight = true;
    let fh: fs.promises.FileHandle | null = null;
    let tmpCreated = false;
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      fh = await fs.promises.open(tmp, 'w');
      tmpCreated = true;
      await fh.writeFile(payload, 'utf8');
      try {
        await fh.sync();
      } catch (syncErr) {
        if (!isBenignFsyncError(syncErr)) throw syncErr;
      }
      const handle = fh;
      fh = null;
      await handle.close();
      if (this.persistSeq !== seq || this.current?.state !== 'running') {
        await fs.promises.unlink(tmp).catch(() => {});
        tmpCreated = false;
        return;
      }
      // Keep the heavy mkdir + writeFile + sync off-thread while running the final sequence check
      // and atomic rename in one JS turn so synchronous shutdown/suspend/exit markers can
      // never race with or be overwritten by an in-flight libuv rename (including Windows).
      fs.renameSync(tmp, this.markerPath);
      tmpCreated = false;
      this.writeFailureLogged = false;
      await syncDirBestEffortAsync(this.dir, this.platform);
    } catch (err) {
      if (fh !== null) {
        try {
          await fh.close();
        } catch {
          // 清理阶段忽略关闭句柄失败,仍继续尝试清理半写 .async.tmp。
        }
        fh = null;
      }
      if (tmpCreated) {
        await fs.promises.unlink(tmp).catch(() => {});
      }
      if (!this.writeFailureLogged) {
        this.writeFailureLogged = true;
        this.warn(`failed to persist run marker (code=${extractErrnoCode(err)}; will not repeat)`);
      }
    } finally {
      this.asyncPersistInFlight = false;
    }
  }

  /**
   * 标记的 startedAt 取**进程启动时刻**,不是写标记的时刻:写标记发生在 crashReporter
   * 初始化之后,慢启动时进程已经跑了几十秒,用写标记时刻会把退出报告的存活时长算成
   * ~0s(issue #11838)。读不到进程启动时刻时退回写标记时刻。
   */
  private startedAtIso(fallbackIso: string): string {
    const startedAtMs = this.processStartedAtMs();
    return startedAtMs !== null && Number.isFinite(startedAtMs) && startedAtMs > 0
      ? new Date(startedAtMs).toISOString()
      : fallbackIso;
  }

  /** 本实例启动:写 running 标记。 */
  begin(): void {
    const nowIso = this.now().toISOString();
    this.current = {
      pid: this.pid,
      version: this.version,
      startedAt: this.startedAtIso(nowIso),
      heartbeatAt: nowIso,
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      state: 'running',
    };
    this.persist();
  }

  heartbeat(): void {
    if (!this.current) return;
    this.current.heartbeatAt = this.now().toISOString();
    this.persist();
  }

  /** 周期心跳异步落盘版本：不阻塞 Electron 主线程，且绝不覆盖同步写入的退出/挂起标记。 */
  heartbeatAsync(): Promise<void> {
    if (!this.current || this.current.state !== 'running') return Promise.resolve();
    this.current.heartbeatAt = this.now().toISOString();
    return this.persistAsync();
  }

  /** 系统即将挂起:记下时刻。进程若在睡眠中被系统重启结束,下次启动据此不报崩溃。 */
  markSuspended(): void {
    if (!this.current) return;
    this.current.suspendedAt = this.now().toISOString();
    this.persist();
  }

  /** 系统已唤醒:清掉挂起时刻,之后的死亡照常按崩溃判断。 */
  markResumed(): void {
    if (!this.current?.suspendedAt) return;
    delete this.current.suspendedAt;
    this.persist();
  }

  /** shutdown 入口(lifecycle.beginShutdown / updateService.forceQuit)。首个 reason 保留。 */
  markShutdownBegin(reason: string): void {
    if (!this.current) return;
    if (this.current.state === 'running') {
      this.current.state = 'shutdown-begin';
      this.current.shutdownReason = reason;
      this.current.shutdownAt = this.now().toISOString();
      this.persist();
    }
  }

  /** 正常退出期间出现未捕获异常时更新归因，保留清理开始时间。 */
  markUncaughtExceptionDuringQuit(): void {
    if (this.current?.shutdownReason !== 'before-quit') return;
    this.current.shutdownReason = 'uncaughtException';
    this.persist();
  }

  /** runQuitDisposers 全链完成。 */
  markDisposed(): void {
    if (!this.current) return;
    this.current.disposedAt = this.now().toISOString();
    this.persist();
  }

  /** process 'exit' 钩子 —— JS 层任何退出路径的最后一站。 */
  markExited(exitCode: number): void {
    if (!this.current) return;
    this.current.state = 'exited';
    this.current.exitCode = exitCode;
    this.current.exitedAt = this.now().toISOString();
    this.persist();
  }

  /**
   * 尸检:扫描目录里其它实例遗留的标记,分类并清理(还活着的留着)。
   * 在 begin() 之前调用,自己的标记尚未写入。
   */
  analyzePreviousRuns(): PreviousRunReport[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return []; // 目录不存在 = 首次启动
    }
    const reports: PreviousRunReport[] = [];
    let remainingRetryBudget = MARKER_SCAN_RETRY_BUDGET;
    for (const name of entries) {
      // 清理已死实例遗留的孤立 .tmp / .async.tmp 文件,避免崩溃残留长期堆积;活进程的临时文件绝不动。
      const tmpMatch = /^run-(\d+)\.json\.(\d+)(?:\.async)?\.tmp$/.exec(name);
      if (tmpMatch) {
        const writerPid = Number(tmpMatch[2]);
        if (writerPid !== this.pid && !this.isPidAlive(writerPid)) {
          this.remove(path.join(this.dir, name));
        }
        continue;
      }
      const markerMatch = /^run-(\d+)\.json$/.exec(name);
      if (!markerMatch) continue;
      const filePid = Number(markerMatch[1]);
      if (filePid === this.pid) continue; // 理论不可达,防御
      const file = path.join(this.dir, name);
      const outcome = this.readMarkerFile(file, () => {
        if (remainingRetryBudget <= 0) return false;
        remainingRetryBudget -= 1;
        return true;
      });
      if (outcome.status === 'missing') continue;
      if (outcome.status === 'unreadable') {
        reports.push({ kind: 'unreadable', file, errorCode: outcome.errorCode });
        continue;
      }
      if (outcome.status === 'corrupt') {
        reports.push({
          kind: 'corrupt',
          file,
          corruptReason: outcome.reason,
          fileSizeBytes: outcome.sizeBytes,
        });
        this.remove(file);
        continue;
      }
      const { marker } = outcome;
      if (marker.pid === this.pid) continue; // 理论不可达,防御
      if (this.isPidAlive(marker.pid)) {
        reports.push({
          kind: 'still-running',
          file,
          marker,
          aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
        });
        continue;
      }
      reports.push({
        kind: classifyEndedRun(marker, this.bootTimeMs()),
        file,
        marker,
        aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
      });
      this.remove(file);
    }
    return reports;
  }

  /**
   * analyzePreviousRuns 只凭 PID 存活判 still-running。Windows / macOS 会复用 PID:旧实例
   * 早已退出、编号被别的程序占用时,它的标记会被永久保留,每次启动都误报「另一个实例在运行」,
   * 而它真正的退出结论永远不会出现。
   *
   * 用 OS 报告的进程启动时刻核对:marker.startedAt 就是写标记那个进程的启动时刻,当前占用
   * 该 PID 的进程若明显晚于它启动,就不可能是写标记的那个实例——按标记状态补出退出结论并清掉
   * 标记。读不到启动时刻或时刻对不上时保持 still-running,不臆断。
   *
   * 核对发生在启动之后:期间旧实例可能已正常退出并写下 exited,所以按此刻重读的标记下结论——
   * exited 由 process 'exit' 钩子写下,本身就证明该实例已结束,不必再看 PID 查询结果;
   * 标记已不在(被别的实例尸检清掉)就不再报。
   */
  async resolveReusedPids(
    stillRunning: readonly PreviousRunReport[],
    readStartTimes: (pids: readonly number[]) => Promise<ReadonlyMap<number, number>>,
  ): Promise<PreviousRunReport[]> {
    const pids = stillRunning.flatMap((r) => (r.marker ? [r.marker.pid] : []));
    if (pids.length === 0) return [...stillRunning];
    const startTimes = await readStartTimes(pids);
    return stillRunning.flatMap((report) => {
      if (!report.marker) return [report];
      const marker = this.readMarker(report.file);
      if (!marker || marker.pid !== report.marker.pid) return [];
      if (marker.state === 'exited') {
        this.remove(report.file);
        return [{
          kind: classifyEndedRun(marker, this.bootTimeMs()),
          file: report.file,
          marker,
          aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
        }];
      }
      const ownerStartedAtMs = startTimes.get(marker.pid);
      const markerStartedAtMs = Date.parse(marker.startedAt);
      if (
        ownerStartedAtMs === undefined ||
        !Number.isFinite(markerStartedAtMs) ||
        ownerStartedAtMs <= markerStartedAtMs + PID_REUSE_TOLERANCE_MS
      ) {
        return [{ ...report, marker, aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined }];
      }
      this.remove(report.file);
      return [
        {
          kind: classifyEndedRun(marker, this.bootTimeMs()),
          file: report.file,
          marker,
          aliveAtLeastSec: aliveLowerBoundSec(marker) ?? undefined,
          pidReusedSince: new Date(ownerStartedAtMs).toISOString(),
        },
      ];
    });
  }

  private readMarkerFile(
    file: string,
    consumeRetryBudget: () => boolean = () => true,
  ): MarkerReadOutcome {
    let raw: Buffer;
    for (let attempt = 1; ; attempt += 1) {
      try {
        raw = fs.readFileSync(file);
        break;
      } catch (err) {
        const code = extractErrnoCode(err);
        if (code === 'ENOENT') return { status: 'missing' };
        if (
          attempt < MARKER_READ_MAX_ATTEMPTS &&
          TRANSIENT_READ_ERROR_CODES.has(code) &&
          consumeRetryBudget()
        ) {
          this.sleepSync(MARKER_READ_RETRY_DELAY_MS);
          continue;
        }
        return { status: 'unreadable', errorCode: code };
      }
    }
    if (raw.length === 0) {
      return { status: 'corrupt', reason: 'empty', sizeBytes: 0 };
    }
    if (raw.every((byte) => byte === 0)) {
      return { status: 'corrupt', reason: 'null-bytes', sizeBytes: raw.length };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      return { status: 'corrupt', reason: 'invalid-json', sizeBytes: raw.length };
    }
    if (!isValidRunMarker(parsed)) {
      return { status: 'corrupt', reason: 'invalid-schema', sizeBytes: raw.length };
    }
    return { status: 'ok', marker: parsed };
  }

  private readMarker(file: string): RunMarker | null {
    const outcome = this.readMarkerFile(file);
    return outcome.status === 'ok' ? outcome.marker : null;
  }

  private remove(file: string): void {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      const code = extractErrnoCode(err);
      if (code === 'ENOENT') return;
      this.warn(`failed to remove processed run marker ${path.basename(file)} (code=${code})`);
    }
  }
}

interface CrashDumpEntry {
  path: string;
  mtimeMs: number;
  sizeBytes: number;
}

interface CrashDumpScanResult {
  dumps: CrashDumpEntry[];
  /** 首个扫描错误的系统错误码。null 表示扫描完成。 */
  errorCode: string | null;
}

/**
 * 递归扫描 crashDumps 目录下 sinceMs 之后的 .dmp(Crashpad 在 mac/win 的完成、
 * pending 子目录布局不同,直接递归覆盖)。深度限 4,防御性避免异常目录结构。
 */
export function scanCrashDumps(rootDir: string, sinceMs: number): CrashDumpScanResult {
  const dumps: CrashDumpEntry[] = [];
  let errorCode: string | null = null;
  const recordError = (err: unknown): void => {
    errorCode ??= extractErrnoCode(err);
  };
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      recordError(err);
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.dmp')) {
        try {
          const st = fs.statSync(p);
          if (st.mtimeMs >= sinceMs) {
            dumps.push({ path: p, mtimeMs: st.mtimeMs, sizeBytes: st.size });
          }
        } catch (err) {
          recordError(err);
        }
      }
    }
  };
  walk(rootDir, 0);
  dumps.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { dumps, errorCode };
}

// ── module-level 单例接线(electron 侧) ──────────────────────────────────────

let _store: RunMarkerStore | null = null;
let _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
/**
 * 本次启动的尸检结论,供日志上报的「原生崩溃兜底」路径消费(它要知道上次运行有没有
 * 「异常退出且无任何退出记录」)。只读快照,消费方不得改动。
 */
let _previousRunReports: PreviousRunReport[] = [];

function logPreviousRunReports(reports: PreviousRunReport[]): boolean {
  let hadAbnormal = false;
  for (const r of reports) {
    const m = r.marker;
    if (r.pidReusedSince) {
      log.info(
        `[exit-diagnosis] pid=${m!.pid} now belongs to another process started at ${r.pidReusedSince}, ` +
          `not the v=${m!.version} instance started at ${m!.startedAt} — that instance is gone:`,
      );
    }
    switch (r.kind) {
      case 'clean':
        log.info(
          `[exit-diagnosis] previous run exited cleanly: pid=${m!.pid} v=${m!.version} ` +
            `exitCode=${m!.exitCode ?? '?'} reason=${m!.shutdownReason ?? 'n/a'} ` +
            `disposersCompleted=${m!.disposedAt ? 'yes' : 'no'} exitedAt=${m!.exitedAt ?? '?'}`,
        );
        break;
      case 'crash-exit':
        hadAbnormal = true;
        log.error(
          `[exit-diagnosis] previous run exited abnormally: pid=${m!.pid} v=${m!.version} ` +
            `exitCode=${m!.exitCode ?? '?'} reason=${m!.shutdownReason ?? '?'} ` +
            `disposersCompleted=${m!.disposedAt ? 'yes' : 'no'} exitedAt=${m!.exitedAt ?? '?'} — ` +
            `process went through lifecycle shutdown but exited abnormally (renderer crash / uncaughtException / fatal signal)`,
        );
        break;
      case 'shutdown-incomplete': {
        if (m!.shutdownReason === WINDOWS_SESSION_END_REASON) {
          log.info(
            `[exit-diagnosis] previous run ended with the Windows session (shutdown / restart / sign-out): ` +
              `pid=${m!.pid} v=${m!.version} shutdownAt=${m!.shutdownAt ?? '?'} lastHeartbeatAt=${m!.heartbeatAt}`,
          );
          break;
        }
        hadAbnormal = true;
        const disposersCompleted = m!.disposedAt ? 'yes' : 'no';
        const detail = m!.disposedAt
          ? 'disposers completed but process died before exit (post-cleanup crash)'
          : 'process died mid-shutdown (disposer hang or crash during cleanup)';
        log.warn(
          `[exit-diagnosis] previous run began shutdown but never completed: pid=${m!.pid} ` +
            `v=${m!.version} reason=${m!.shutdownReason ?? '?'} shutdownAt=${m!.shutdownAt ?? '?'} ` +
            `disposersCompleted=${disposersCompleted} lastHeartbeatAt=${m!.heartbeatAt} — ${detail}`,
        );
        break;
      }
      case 'ended-asleep':
        log.info(
          `[exit-diagnosis] previous run was asleep when the system restarted or shut down ` +
            `(e.g. an OS update restart from standby): pid=${m!.pid} v=${m!.version} ` +
            `suspendedAt=${m!.suspendedAt} lastHeartbeatAt=${m!.heartbeatAt}`,
        );
        break;
      case 'abnormal': {
        hadAbnormal = true;
        // 心跳跑在 main event loop:若进程死前 event loop 已被卡死(hang),
        // heartbeatAt 会冻结在卡死时刻 —— 与「用户看到 app 消失」的时间差即 hang 时长。
        // 末次心跳只证明那一刻还活着,所以只给存活下界,不给退出时刻或退出原因。
        const aliveSec = aliveLowerBoundSec(m!);
        const beatIntervalSec = m!.heartbeatIntervalMs > 0 ? Math.round(m!.heartbeatIntervalMs / 1000) : null;
        log.error(
          `[exit-diagnosis] previous run exited abnormally with NO exit record: pid=${m!.pid} ` +
            `v=${m!.version} startedAt=${m!.startedAt} lastHeartbeatAt=${m!.heartbeatAt} ` +
            `(${aliveSec !== null ? `alive at least ${aliveSec}s` : 'alive duration unknown'}` +
            `${beatIntervalSec !== null ? `, heartbeat interval ${beatIntervalSec}s` : ''}) — ` +
            `no graceful shutdown was recorded; ` +
            `likely native crash, external kill, or main-process hang. ` +
            `If lastHeartbeatAt is much earlier than the disappearance time, the main event loop was hung. ` +
            `Check the crash dumps listed below and Windows WER (AppHang) records.`,
        );
        break;
      }
      case 'still-running':
        log.info(
          `[exit-diagnosis] another instance appears to be running: pid=${m!.pid} v=${m!.version} ` +
            `startedAt=${m!.startedAt} (marker kept)`,
        );
        break;
      case 'corrupt':
        hadAbnormal = true;
        log.warn(
          `[exit-diagnosis] found corrupt run marker ${path.basename(r.file)} ` +
            `(reason=${r.corruptReason ?? 'unknown'}, size=${r.fileSizeBytes ?? '?'}) — ` +
            `previous process likely died while writing it`,
        );
        break;
      case 'unreadable':
        log.warn(
          `[exit-diagnosis] unable to read run marker ${path.basename(r.file)} ` +
            `(code=${r.errorCode ?? 'UNKNOWN'}) — skipped without deleting`,
        );
        break;
    }
  }
  return hadAbnormal;
}

function logCrashDumpScan(hadAbnormal: boolean): void {
  if (!hadAbnormal) return;
  let dumpDir: string;
  try {
    dumpDir = app.getPath('crashDumps');
  } catch (err) {
    log.warn('cannot resolve crashDumps path', err);
    return;
  }
  const { dumps, errorCode } = scanCrashDumps(dumpDir, Date.now() - DUMP_SCAN_WINDOW_MS);
  if (errorCode !== null) {
    log.warn(`[exit-diagnosis] crash dump scan incomplete (code=${errorCode})`);
  }
  if (dumps.length > 0) {
    const listed = dumps
      .slice(0, DUMP_LIST_CAP)
      .map((d) => `${d.path} (${new Date(d.mtimeMs).toISOString()}, ${Math.round(d.sizeBytes / 1024)}KB)`)
      .join('; ');
    const line =
      `[exit-diagnosis] ${dumps.length} crash dump(s) in the last 14 days under ${dumpDir}: ${listed}` +
      (dumps.length > DUMP_LIST_CAP ? ` … +${dumps.length - DUMP_LIST_CAP} more` : '');
    log.warn(line);
  } else if (errorCode === null) {
    log.warn(`[exit-diagnosis] no crash dumps found under ${dumpDir} in the last 14 days`);
  }
}

/**
 * still-running 的结论等 PID 复用核对完再记日志,避免先写一行「另一个实例在运行」的误报。
 * 核对出的退出结论只进日志、不回填 _previousRunReports:复用往往发生在很久以后,
 * 不应据此为一次陈旧的退出触发日志上报的原生崩溃兜底。
 */
function scheduleReusedPidCheck(store: RunMarkerStore, stillRunning: PreviousRunReport[]): void {
  const timer = setTimeout(() => {
    store
      .resolveReusedPids(stillRunning, (pids) =>
        readProcessStartTimes(pids, { timeoutMs: PID_REUSE_QUERY_TIMEOUT_MS }),
      )
      .then((resolved) => logPreviousRunReports(resolved))
      .catch((err) => log.warn('run marker pid reuse check failed (non-fatal)', err));
  }, PID_REUSE_CHECK_DELAY_MS);
  timer.unref?.();
}

/**
 * 启动诊断入口。必须在 app ready 之前、userData 定型之后调用(bootstrap-electron
 * 顶层满足两者)。幂等;整体 try/catch —— 诊断永不阻断启动。
 */
export function initStartupDiagnostics(): void {
  if (_store) return;
  // 1) Crashpad:main/renderer/GPU/utility 的 native crash 从此有本地 minidump。
  //    不上传(uploadToServer:false),dump 只落 app.getPath('crashDumps')。
  try {
    crashReporter.start({ uploadToServer: false });
    log.info(`crashReporter started (local-only), dumps dir: ${app.getPath('crashDumps')}`);
  } catch (err) {
    log.warn('crashReporter.start failed (non-fatal)', err);
  }
  // 1.5) 架构转译：Apple 芯片上跑 x64 包时整体慢一个数量级，日志里只有 arch=x64
  //      看不出来(NZWG-9FC9 曾因此被当作功能卡顿排查)。直接写明，免得再靠推断。
  try {
    if (isRunningUnderArm64Translation()) {
      log.warn(
        `[arch] ${process.platform}-${process.arch} build is running under ARM64 translation ` +
          '(Rosetta on macOS) — startup and CPU use will be much worse than the native arm64 build',
      );
    }
  } catch (err) {
    log.warn('arm64 translation check failed (non-fatal)', err);
  }
  // 2) run marker 尸检 + 本实例标记 + 心跳。
  try {
    const store = new RunMarkerStore({
      dir: path.join(app.getPath('userData'), 'diagnostics', 'run-markers'),
      pid: process.pid,
      version: app.getVersion(),
    });
    const reports = store.analyzePreviousRuns();
    _previousRunReports = reports;
    const stillRunning = reports.filter((r) => r.kind === 'still-running');
    const hadAbnormal = logPreviousRunReports(reports.filter((r) => r.kind !== 'still-running'));
    logCrashDumpScan(hadAbnormal);
    if (stillRunning.length > 0) scheduleReusedPidCheck(store, stillRunning);
    store.begin();
    _store = store;
    _heartbeatTimer = setInterval(() => {
      void _store?.heartbeatAsync();
    }, HEARTBEAT_INTERVAL_MS);
    // 心跳定时器不该阻止进程退出(Electron main 实际由 app 生命周期决定,unref 纯防御)。
    _heartbeatTimer.unref?.();
    // process 'exit' 是 JS 层一切退出路径(含 process.exit 强退)的最后同步时机。
    process.on('exit', (code) => {
      _store?.markExited(code);
    });
  } catch (err) {
    log.warn('startup diagnostics init failed (non-fatal)', err);
  }
}

/**
 * 本次启动的退出尸检结论。
 *
 * 此前这些结论只写进日志、没有任何程序化出口,「上次是原生崩溃」这个事实无法被别的模块
 * 消费。日志上报的原生崩溃兜底路径需要它(需求 §4.1 的第四条触发路径)。
 * `initStartupDiagnostics()` 之前调用返回空数组。
 */
export function getPreviousRunReports(): readonly PreviousRunReport[] {
  return _previousRunReports;
}

/** lifecycle.beginShutdown → 记录 shutdown 入口。init 前调用是 no-op。 */
export function noteShutdownBegin(reason: string): void {
  _store?.markShutdownBegin(reason);
}

export function noteUncaughtExceptionDuringQuit(): void {
  _store?.markUncaughtExceptionDuringQuit();
}

/** powerMonitor 'suspend' → 记录挂起时刻。init 前调用是 no-op。 */
export function noteSystemSuspend(): void {
  _store?.markSuspended();
}

/** powerMonitor 'resume' → 清掉挂起时刻。 */
export function noteSystemResume(): void {
  _store?.markResumed();
}

/** runQuitDisposers 全链完成 → 记录 disposedAt。 */
export function noteQuitDisposersCompleted(): void {
  _store?.markDisposed();
}

/**
 * 绕过 lifecycle 的预期强退(updateService.forceQuit 的 process.exit 路径)——
 * 先把 reason 写进标记,随后 process 'exit' 钩子补 exited 终态,下次启动不会
 * 被误判成异常退出。
 */
export function noteExpectedExit(reason: string): void {
  _store?.markShutdownBegin(reason);
}
