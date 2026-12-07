/**
 * maker-host/background-commands.ts —— 会话的后台命令 + 完成回注。
 *
 * 动机:模型可调的 bash 是同步阻塞的(Cindy 默认 300s、封顶 1800s),长测试 /
 * 门禁 / `gh run watch` 只能干等或 sleep 轮询。本服务让会话把一条 shell 命令
 * 交给宿主在后台运行:立即返回 runId/日志路径,回合可以结束;进程退出时复用
 * scheduler 撞忙排队桥(enqueueSchedulerPrompt)把「宿主口吻的完成报告」注入
 * 原会话 —— 会话空闲即派发,正忙则进可见队列按序派发,没有轮询。
 *
 * 边界(v1 明确不做的):
 *  - 应用重启丢回注:注册表只在内存。进程本身不杀(POSIX detached / Windows
 *    无父子连带),日志保留在磁盘,重启后模型可凭 log_path 自行读取。
 *  - 不跨电脑:命令在会话所属的本机运行;远程会话由工具层直接拒绝。
 *  - 名额与治理分离：并发名额在命令 exit 时让出，已退出的命令不占名额（2026-11-13
 *    事故：win32 名额占到硬顶，秒死命令堵满全局 8 槽，所有会话 TOO_MANY_RUNS）；
 *    其后代（`&`/`start /b`）的治理照旧到硬顶——POSIX 上 detached 进程组到点随组
 *    被杀；Windows 上 shell 退出后宿主不再按 PID 查杀（仓库既有约定，防 PID 复用
 *    误杀），到点只日志留痕。工具描述已把「不要自行后台化」写成使用约束。
 *  - 解释器点名（2026-11-14）：shell 参数与前台 bash/powershell 工具同一份菜单
 *    （默认 bash=Git Bash），模型用什么语法写就由什么解释。此前 spawn(shell:true)
 *    落宿主 cmd，前台口径（cd /e、$()、裸 bash→WSL）整类秒败——同一命令前台能跑
 *    后台必死,才有这条收敛。
 *  - 受理宽限窗(2026-11-14):spawn 后等 ~3s,窗口内就退出的命令(写错/秒败/短
 *    命令)结果作为工具结果同步返回、不再回注——秒败不占轮次(回投时机问题的
 *    拆解:病态的短尾巴走前台语义,正常的长尾巴走后台语义)。
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { access, readFile, readdir, rename, stat, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { killProcessTree } from '../scheduler-host/proc-util.js';
import {
  isShellDesktopInputCommand,
  SHELL_DESKTOP_INPUT_DENIAL_CODE,
  SHELL_DESKTOP_INPUT_DENIAL_REASON,
} from '@cindy/maker-core';
import type { SchedulerQueuedPromptRequest } from '../maker-ipc/register.js';

/** 后台命令的最长存活:防孤儿进程无限挂(默认与显式上限共用这条硬顶)。 */
export const BACKGROUND_COMMAND_MAX_MS = 24 * 60 * 60 * 1000;
/** 同一应用实例内并发后台命令上限;超出直接拒绝,逼模型先收敛。 */
export const BACKGROUND_COMMAND_MAX_CONCURRENT = 8;
/** meta 心跳过期线：超过即认定写它的宿主实例已不在（崩溃/被杀），启动对账才补投。 */
export const BACKGROUND_COMMAND_META_STALE_MS = 5_000;
/** 对账时心跳「看似新鲜」的记录延后复查的等待：等一个 capPoll 周期（500ms touch）
 * 的整数倍，mtime 前进过即真活写者，没动即崩溃残留，接管补投。 */
export const BACKGROUND_COMMAND_RECONCILE_RECHECK_MS = 6_000;

/** 退出遗言的就地等待预算：退出流程 async 阶段有限，耗尽后交给启动对账。 */
const BACKGROUND_COMMAND_FLUSH_BUDGET_MS = 1_500;
/** 单条日志文件上限(保头部,超出丢弃并写截断标记);报告用内存尾部不受此限。 */
export const BACKGROUND_COMMAND_LOG_CAP_BYTES = 5 * 1024 * 1024;
/** 报告附带的内存日志尾部(保留最后的输出,不受文件截断影响)。 */
const TAIL_CAP_BYTES = 64 * 1024;
/** 完成报告注入撞上排队暂停/快照未恢复时的重试间隔与次数(与 runner 顺延同量级)。 */
const REPORT_RETRY_DELAY_MS = 60_000;
const REPORT_RETRY_MAX_DELAY_MS = 300_000;
/** 日志保留天数;过期文件在服务使用时清理(报告可能已消费,磁盘不应无限涨)。 */
const LOG_RETENTION_DAYS = 14;
/** exit 后读日志文件尾部的短延迟:容让杀毒/索引器对日志文件的瞬时锁。 */
const SETTLE_READ_DELAY_MS = 200;
/** 受理宽限窗:spawn 后等这么久,窗口内退出(秒败/短命令)的结果随调用同步返回、不再回注。 */
export const BACKGROUND_COMMAND_START_GRACE_MS = 3_000;

export interface BackgroundCommandStartInput {
  sessionId: string;
  /** 调用时的会话实例;由工具层传入、宿主层用于拒绝过期实例,服务本身不消费。 */
  sessionInstanceId?: string;
  command: string;
  /** 解释命令的 shell;缺省 bash。与前台 bash/powershell 工具同一份菜单。 */
  shell?: BackgroundCommandShell;
  cwd: string;
  timeoutMs?: number;
}

/** 后台命令的解释器菜单;与工具层(lizi-mcps)的字面量联合保持一致。 */
export type BackgroundCommandShell = 'bash' | 'powershell';

/** Git Bash 解析(win32):只认常见安装位置的完整路径。PATH 里的裸 `bash` 会落到
 * WSL(E: 盘不可见、gh 不在),正是口径事故的根;POSIX 固定 /bin/bash。 */
/**
 * Windows 上解析 Git Bash。这是桌面侧自带的发现链,不是 pi 前台 bash 工具那套:
 * pi 的解析在 pi 运行时内部,宿主进程没有可导入的 API,跨进程拿它的结果需要
 * 桥接协议上报(协议变更,单独立项)。发现顺序(逐个 existsSync):
 *   1. CINDY_GIT_BASH 环境变量(运维逃生舱,指向 bash.exe);
 *   2. PATH 上 git.exe 推导 Git 根(cmd/bin/mingw64 布局都认)——覆盖
 *      scoop/winget/自定义目录等一切 Git for Windows 安装位;
 *   3. PATH 上 bash.exe(排除 System32 的 WSL 与 WindowsApps);
 *   4. 三个默认安装目录兑底。
 *
 * 结果进程级缓存:where.exe 是同步子进程,不缓存的话每次 start 都堵主进程
 * 事件循环几十毫秒,并发启动时会把宽限窗计时器集体推退。
 */
let cachedGitBash: string | null = null;
function resolveGitBash(): string {
  if (process.platform !== 'win32') return '/bin/bash';
  if (cachedGitBash !== null) return cachedGitBash;
  const fromEnv = process.env['CINDY_GIT_BASH'];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  // 兼容 Claude Code 的同名约定:用户为 claude-code 配过 bash 路径时,后台命令
  // 沿用同一份,而不是再报一次「找不到 Git Bash」。
  const fromClaudeEnv = process.env['CLAUDE_CODE_GIT_BASH_PATH'];
  if (fromClaudeEnv && existsSync(fromClaudeEnv)) return fromClaudeEnv;
  const candidates: string[] = [];
  const where = (name: string): string[] => {
    try {
      return execFileSync('where.exe', [name], { encoding: 'utf8' })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  for (const git of where('git')) {
    const lower = git.toLowerCase();
    // <root>\cmd\git.exe / <root>\bin\git.exe → Git 根;...\mingw64\bin\git.exe(scoop)再上一层。
    // mingw64 分支必须先判:它也包含 \bin\git.exe。
    const root = lower.includes('\\mingw64\\bin\\git.exe')
      ? path.dirname(path.dirname(path.dirname(git)))
      : lower.includes('\\cmd\\git.exe') || lower.includes('\\bin\\git.exe')
        ? path.dirname(path.dirname(git))
        : null;
    if (!root) continue;
    candidates.push(path.join(root, 'bin', 'bash.exe'), path.join(root, 'usr', 'bin', 'bash.exe'));
  }
  // System32\bash.exe 是 WSL;WindowsApps 是商店壳,都不是 Git Bash。
  for (const bash of where('bash')) {
    const lower = bash.toLowerCase();
    if (lower.includes('\\system32\\') || lower.includes('\\windowsapps\\')) continue;
    candidates.push(bash);
  }
  const roots = [
    process.env['ProgramFiles'],
    process.env['ProgramFiles(x86)'],
    process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'], 'Programs'),
  ];
  for (const root of roots) {
    if (!root) continue;
    candidates.push(path.join(root, 'Git', 'bin', 'bash.exe'));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return (cachedGitBash = candidate);
  }
  return (cachedGitBash = '');
}

function buildShellInvocation(
  shell: BackgroundCommandShell,
  command: string,
): { file: string; args: string[] } | { error: string } {
  if (shell === 'powershell') {
    // pwsh(MSI 默认路径)优先,缺了落系统自带的 powershell.exe;EncodedCommand 以
    // UTF-16LE base64 整体传入,命令不经两层引号转义(Node Windows argv 转义 ×
    // PS 解析规则不同)。PS 5.1 重定向输出的编码跟随 OEM 代码页(本机 cp936),
    // 开头统一钉 UTF-8,报告按 UTF-8 读尾部才不乱码;对 pwsh 无害。
    let file = 'pwsh';
    if (process.platform === 'win32') {
      const pwsh = path.join(
        process.env['ProgramFiles'] ?? 'C:\\Program Files',
        'PowerShell',
        '7',
        'pwsh.exe',
      );
      file = existsSync(pwsh) ? pwsh : 'powershell.exe';
    }
    const text = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
    return {
      file,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(text, 'utf16le').toString('base64'),
      ],
    };
  }
  const bash = resolveGitBash();
  if (!bash) {
    return {
      error: '未找到 Git Bash:请安装 Git for Windows,或设 CINDY_GIT_BASH 环境变量指向 bash.exe,或改用 shell:"powershell"',
    };
  }
  return { file: bash, args: ['-lc', command] };
}

export type BackgroundCommandStartResult =
  | {
      ok: true;
      runId: string;
      logPath: string;
      pid: number | undefined;
      /** 命令在受理宽限窗内退出:结果随本调用同步返回(工具结果即报告,不再回注)。 */
      completed?: {
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        outputCapped: boolean;
        spawnError?: string;
        tail: string;
      };
    }
  | {
      ok: false;
      errorCode: 'INVALID_ARGS' | 'TOO_MANY_RUNS' | 'SPAWN_FAILED' | 'LOG_FAILED' | 'DISPOSED' | 'DESKTOP_INPUT_BLOCKED';
      message: string;
    };

export interface BackgroundCommandServiceDeps {
  /** scheduler 撞忙排队桥的导出薄封装;会话忙则排队、空闲即派发。 */
  enqueueReport: (
    req: SchedulerQueuedPromptRequest,
  ) => Promise<{ clientId: string } | { duplicate: true } | { retry: true }>;
  /** 日志目录按当前账号解析(owner 隔离);每次 start 时现取,账号切换后落到新目录。 */
  resolveLogDir: () => string;
  /** 报告 retry 首次间隔;仅测试注入,生产默认 60s 指数退避、封顶 5min。 */
  reportRetryDelayMs?: number;
  /** 报告 retry 间隔封顶;仅测试注入,与首间隔配套用。 */
  reportRetryMaxDelayMs?: number;
  /** 对账「新鲜记录」的延后复查等待;仅测试注入,生产默认 6s。 */
  reconcileRecheckDelayMs?: number;
  /** 受理宽限窗时长;仅测试注入,生产默认 3s。 */
  startGraceMs?: number;
  logger: {
    info?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
  };
}

export function createBackgroundCommandService(deps: BackgroundCommandServiceDeps) {
  // active=false：命令已退出、并发名额已让出；条目保留是因为治理计时器（硬顶杀树 /
  // POSIX 组探测）仍在管进程树，树死透或硬顶到点才整体移除。
  const running = new Map<string, {
    runId: string;
    sessionId: string;
    command: string;
    startedAt: number;
    logPath: string;
    metaPath: string | null;
    terminationDelivered: boolean;
    timeoutTimer: NodeJS.Timeout;
    groupPoll: NodeJS.Timeout | null;
    killTree: () => void;
    capPoll: NodeJS.Timeout;
    active: boolean;
  }>();
  const activeCommandCount = (): number => {
    let n = 0;
    for (const entry of running.values()) if (entry.active) n += 1;
    return n;
  };
  // 回注投递状态:已退出但完成报告还在重试/失败/被丢弃的条目。生命周期独立于
  // running(治理收尾会删条目,retry 循环可能仍在跑)。这是宿主侧的交付诊断面:
  // 首次 retry 与丢弃都会打 WARN(2026-12-04 打包会话事故:报告入队后未派发,
  // 日志零痕迹);后续宿主侧自愈/升级看护也以此为数据源。
  const pendingReports = new Map<string, BackgroundCommandPendingReport>();
  // 在途投递的 meta 心跳登记表:deliverReport 闭包里的 setInterval 不在 running
  // 表里,dispose 清不到——报告已进内存队列(retry 循环已结束)时 attempt 不会再
  // 跑、disposed 检查永不触发,心跳会带着 mtime 永久前进,新实例对账把无主记录
  // 当活写者永远跳过,凭证与诊断记录永驻(Greptile P1)。dispose 在此统一停表:
  // mtime 冻结 = 投递责任交出,下个实例按陈旧接管补投。
  const activeDeliveryTouches = new Set<() => void>();
  // 切账号时置位:在途报告(含 retry 循环)不再投递——旧账号会话的回注不能落进新账号。
  let disposed = false;
  // 孤儿日志巡检只随服务起一次(start 可能多次),dispose 收。
  let orphanPoll: NodeJS.Timeout | null = null;

  function pruneOldLogs(): void {
    const logDir = deps.resolveLogDir();
    const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    void readdir(logDir)
      .then((entries) => {
        for (const entry of entries) {
          if (!entry.startsWith('bg-') || !entry.endsWith('.log')) continue;
          const full = path.join(logDir, entry);
          stat(full)
            .then((info) => {
              if (info.mtimeMs < cutoff) return unlink(full);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }

  // 孤儿巡检的上一轮体量:判断日志是否仍有活写者(多实例场景 = 另一实例的在册
  // capPoll 在管)。写句柄不是 O_APPEND,活写者的 fd 按自身位置续写——截断只会
  // 留下零洞并被续写重新撑大,所以只截「已确认不再增长」的陈旧孤儿。
  const orphanLogSizes = new Map<string, number>();
  function truncateOrphanLogs(): void {
    // 孤儿日志兜底(体量上限的「重启后存活」):注册表只在内存,重启后上一版进程
    // 直写的输出没人限流。把不在册且超上限且不再增长的日志截回上限——只缩日志、
    // 不杀进程(与「重启不杀」同一口径);在册条目与仍在增长的日志由各自的
    // capPoll 管。
    const logDir = deps.resolveLogDir();
    const owned = new Set<string>();
    for (const entry of running.values()) owned.add(entry.logPath);
    void readdir(logDir)
      .then((entries) => {
        for (const entry of entries) {
          if (!entry.startsWith('bg-') || !entry.endsWith('.log')) continue;
          const full = path.join(logDir, entry);
          if (owned.has(full)) continue;
          stat(full)
            .then((info) => {
              const last = orphanLogSizes.get(full);
              orphanLogSizes.set(full, info.size);
              if (last === undefined) return; // 首轮只记录,下轮才有增长判据
              if (info.size > last) return; // 仍在增长:有活写者,别截
              if (info.size <= BACKGROUND_COMMAND_LOG_CAP_BYTES) return;
              return truncate(full, BACKGROUND_COMMAND_LOG_CAP_BYTES);
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
  }

  function buildReport(input: {
    command: string;
    logPath: string;
    logTruncated: boolean;
    durationMs: number;
    exit: {
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      spawnError?: string;
      hostTerminated?: boolean;
      hostKilled?: boolean;
    };
    tail: string;
  }): { text: string; persistedContent: string } {
    const seconds = Math.max(0, Math.round(input.durationMs / 1000));
    const duration =
      seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
    // 退出码只说明进程怎么结束,不代表命令达到了预期(exit 0 也可能带着错误走完,
    // 非 0 也可能是预期结果):如实报码,不替读的人下「成功/失败」结论。
    const status = input.exit.hostTerminated
      ? '宿主失去观察（应用退出/重启/崩溃），结果未知——命令可能仍在运行、已完成或已终止'
      : input.exit.hostKilled
        ? `被宿主终止（${
            input.exit.signal
              ? `信号 ${input.exit.signal}`
              : input.exit.code !== null
                ? `exit ${input.exit.code}`
                : '结果确定'
          }）——切账号/作废时宿主主动结束，非命令自身失败`
        : input.exit.spawnError
        ? `启动失败（${input.exit.spawnError}）`
        : input.exit.timedOut
          ? '超过时限被强制终止（结果未知；若命令有副作用请先核实）'
          : input.exit.code !== null
            ? `exit ${input.exit.code}`
            : `被信号终止（${input.exit.signal ?? 'unknown'}）`;
    const head = input.command.length > 160 ? `${input.command.slice(0, 160)}…` : input.command;
    // 摘要行只放一行:终端最后两行通常一起构成结果(报错行 + 收尾标记如 TSC-DONE),
    // 只取一行会被自己的收尾 echo 挤掉真报错。命令本身用户刚写过,排后面且截短。
    // 按 \r 也切:进度条用回车原地刷,终端最后看到的是最后一段。
    const lastLines = input.tail
      .split(/[\r\n]+/)
      .map((line) => line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trim())
      .filter(Boolean)
      .slice(-2)
      // 逐行封顶而不是整段截断：否则第二行（收尾标记）会被第一行的长报错吃没。
      .map((line) => (line.length > 100 ? `${line.slice(0, 100)}…` : line));
    const digest = lastLines.length ? `末尾「${lastLines.join('」「')}」` : '无输出';
    const shortHead = input.command.length > 60 ? `${input.command.slice(0, 60)}…` : input.command;
    // 「以日志判断成败」只在确实报了退出码时说得通:被杀/启动失败/超时都没码。
    const plainExit =
      !input.exit.hostTerminated &&
      !input.exit.spawnError &&
      !input.exit.timedOut &&
      input.exit.code !== null;
    const logLine = input.logTruncated
      ? `输出超过 ${BACKGROUND_COMMAND_LOG_CAP_BYTES} 字节上限，进程树已被终止。日志文件（终止前的记录）：${input.logPath}`
      : `完整日志：${input.logPath}`;
    const intro = input.exit.hostTerminated
      ? `〔后台命令观察中断〕宿主退出/重启/崩溃，不再观察这条命令：它可能仍在运行、可能已完成、也可能已终止。不要凭空重跑；先核实副作用（读日志尾部、查进程或产物），确认已停止且未完成才重新启动。`
      : `〔后台命令完成〕这条消息由宿主在后台命令结束时自动发来，不是用户输入。`;
    const text =
      `${intro}\n` +
      `命令：${head}\n状态：${status}\n耗时：${duration}\n` +
      (input.tail.trim() ? `日志尾部：\n---\n${input.tail}\n---\n` : '') +
      `${logLine}\n` +
      (plainExit
        ? `请以日志尾部判断成败：exit ${input.exit.code} 只说明进程怎么结束——0 也可能带着错误走完，非 0 也可能是预期结果。\n`
        : '') +
      `请根据结果继续推进任务；不需要用户决策时向用户简短汇报即可。`;
    return {
      text,
      persistedContent: `${input.exit.hostTerminated ? '后台命令观察中断' : '后台命令完成'} · ${status} · ${duration} · ${digest} · ${shortHead}`,
    };
  }

  function deliverReport(params: {
    sessionId: string;
    runId: string;
    command: string;
    logPath: string;
    logTruncated: boolean;
    durationMs: number;
    // preset(对账补投的定格报告)存在时不会用它;实时路径必传。
    tail?: string;
    exit: {
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      spawnError?: string;
      hostTerminated?: boolean;
    };
    preset?: { text: string; persistedContent: string };
    metaPath?: string;
    /**
     * 本条报告来自启动对账：它接管的 meta 与队列里可能同名的那份都来自磁盘，
     * 因此「队列里已有同一条」就是已落盘的证明。仅对账路径置 true。
     */
    snapshotBackfilled?: boolean;
  }): Promise<void> {
    let attempts = 0;
    // 投递在途期间维持 meta 心跳(每 2s touch):对账的新鲜判定靠 mtime,滞留重试的
    // 报告若心跳停滞,会被其他实例当孤儿接走造成双投;活着的心跳 = 有人正在负责
    // 投递。受理/失败/作废任一收尾都停表。
    let metaTouch: NodeJS.Timeout | undefined;
    // 停表同时从登记表除名:所有收尾路径(落盘确认/不可逆受理/用户拒收/失败/
    // 作废)都走这里,正常收尾即自动除名。
    const stopMetaTouch = (): void => {
      if (metaTouch) clearInterval(metaTouch);
      metaTouch = undefined;
      activeDeliveryTouches.delete(stopMetaTouch);
    };
    if (params.metaPath) {
      const touch = () => {
        void utimes(params.metaPath!, new Date(), new Date()).catch(() => {});
      };
      touch();
      metaTouch = setInterval(touch, 2_000);
      metaTouch.unref?.();
      activeDeliveryTouches.add(stopMetaTouch);
    }
    // 投递责任凭证的唯一释放口：任何「报告已完成持久交接」的证明都走这里，幂等。
    // 证明只有两条：① 含本条的队列快照落盘（onSnapshotPersisted）；② 会话不可逆
    // 接受了这一轮（onAcceptedCommit，强于①：空闲会话当场派发的补投往往永不再写
    // 快照，只有这条能收尾）。缺任何一条能到位的出口，凭证、心跳与诊断记录就会
    // 永驻，下次重启重复唤醒旧报告（Greptile P1）。
    let receiptReleased = false;
    const releaseReceipt = (): void => {
      if (receiptReleased) return;
      receiptReleased = true;
      pendingReports.delete(params.runId);
      stopMetaTouch();
      if (params.metaPath) void unlink(params.metaPath).catch(() => undefined);
    };
    const textPreview = params.command.length > 120 ? `${params.command.slice(0, 120)}…` : params.command;
    const setPending = (state: BackgroundCommandPendingReport['state']) => {
      pendingReports.set(params.runId, {
        runId: params.runId,
        sessionId: params.sessionId,
        textPreview,
        attempts,
        state,
        sinceMs: Date.now(),
      });
    };
    setPending('retrying');
    const attempt = async (): Promise<void> => {
      attempts += 1;
      // preset(启动对账从 settled meta 读出的定格报告)存在时直接用:补投的是
      // 当时的真实结果,不是按当前日志重新拼的。
      const { text, persistedContent } = params.preset ?? buildReport({ ...params, tail: params.tail ?? '' });
      if (disposed) {
        // 服务已被账号边界作废:报告丢弃,也不再排下一次 retry。
        stopMetaTouch();
        setPending('discarded');
        deps.logger.warn?.('[background-command] report dropped: service disposed (account boundary)', {
          runId: params.runId,
        });
        return;
      }
      let result: Awaited<ReturnType<typeof deps.enqueueReport>>;
      try {
        result = await deps.enqueueReport({
          sessionId: params.sessionId,
          text,
          persistedContent,
          inheritTargetPlanMode: true,
          origin: {
            kind: 'scheduler',
            scheduleId: `bgcmd:${params.runId}`,
            scheduleName: '后台命令',
          },
          onAccepted: () => {},
          onDiscarded: () => {
            // 用户删了队列行 / stop 清了队列:这份报告被用户明确拒收,停表、
            // 删凭证、清状态——不再重试,也不留给对账复活(那会违背用户意愿)。
            releaseReceipt();
          },
          // 内存受理 ≠ 落盘:队列快照写盘成功才删 meta。写失败不触发(协调器有界
          // 重试),meta 留盘交给下次启动对账兜底。
          onSnapshotPersisted: releaseReceipt,
          // 会话真正开始跑这一轮 = 报告已不可逆送达,比快照落盘更强。派发后条目
          // 不再进快照的补写确认路径,没这条凭证就永远删不掉。
          onAcceptedCommit: releaseReceipt,
        });
      } catch (error) {
        // 会话被删/归档时这里会抛;报告无处投递,记日志后放弃。meta 留盘(停表后
        // 心跳冻结),下个实例对账接管。
        stopMetaTouch();
        setPending('failed');
        deps.logger.warn?.('[background-command] report delivery failed', {
          runId: params.runId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (result && 'retry' in result) {
        setPending('retrying');
        // retry 是等待型(队列未恢复/用户暂停,只有用户显式操作解除):不按次数
        // 放弃——旧上限 10 分钟会把暂停超时的完成报告永久丢掉。任务被删/归档
        // 时 enqueueReport 会 throw,走上方的放弃分支,这里不会空转。60s 起步
        // 指数退避、封顶 5min,避免长时间暂停时空转刷调用。
        const base = deps.reportRetryDelayMs ?? REPORT_RETRY_DELAY_MS;
        const cap = deps.reportRetryMaxDelayMs ?? REPORT_RETRY_MAX_DELAY_MS;
        const delay = Math.min(base * 2 ** (attempts - 1), cap);
        if (attempts === 1) {
          // 首次 retry 打点:此前投递停滞完全静默(2026-12-04 打包会话事故日志零痕迹),
          // 从这条起宿主日志可查「报告滞留队列」。
          deps.logger.warn?.(
            '[background-command] report delivery retrying: session queue did not accept (busy or paused)',
            { runId: params.runId, sessionId: params.sessionId, attempts, nextDelayMs: delay },
          );
        }
        const timer = setTimeout(() => void attempt(), delay);
        timer.unref?.();
      } else if (result && 'duplicate' in result) {
        // 队列里已经有一份同 runId 的报告，投递责任在那一条手上：本路径不再重试，
        // 也不能无限心跳。能不能删 meta 取决于那一条是不是已落盘：
        // - 对账补投命中：同名的份只能来自本次启动读回的队列快照（刚启动的实例
        //   不可能自己投过同一个 run），它就是磁盘上那一条 → 凭证可以删，否则每次
        //   重启都会重跟一遍旧报告（Greptile P1）。
        // - 同进程重投命中：同名的份可能只在内存里，它的落盘确认由重投那一轮自己
        //   收尾；这里删早了崩溃就丢投，宁可双投不丢投，只停本路径的表与重试。
        pendingReports.delete(params.runId);
        stopMetaTouch();
        if (params.snapshotBackfilled) {
          if (params.metaPath) void unlink(params.metaPath).catch(() => undefined);
        }
        deps.logger.info?.(
          '[background-command] report already queued; delivery responsibility transferred',
          { runId: params.runId, sessionId: params.sessionId, fromReconcile: params.snapshotBackfilled === true },
        );
      } else {
        // clientId（已受理）只说明进了内存队列：凭证与状态表交给上面两条证明
        // （落盘确认 / 不可逆接爱）收尾。retry/失败路径都不删，重启对账还靠 meta 兜底。
      }
    };
    // 返回 attempt:遗言/对账路径要 await 首次投递(退出窗口内必须落队);
    // 完成报告路径用 void 前缀刻意不等待。
    return attempt();
  }

  /** 读日志文件末尾 TAIL_CAP_BYTES;文件不可读(被移走等)返回空串。 */
  function readTailFromFile(tailPath: string): string {
    try {
      const size = statSync(tailPath).size;
      const start = Math.max(0, size - TAIL_CAP_BYTES);
      const length = Math.min(size, TAIL_CAP_BYTES);
      const buffer = Buffer.alloc(length);
      const handle = openSync(tailPath, 'r');
      try {
        readSync(handle, buffer, 0, length, start);
      } finally {
        closeSync(handle);
      }
      return buffer.toString('utf8');
    } catch {
      return '';
    }
  }

  // 启动对账(崩溃/被杀兜底):上一个实例没来得及投的报告在这里补投。
  // meta 心跳过期(>BACKGROUND_COMMAND_META_STALE_MS) = 写它的实例已不在;
  // 多实例并存时活写者靠新鲜心跳跳过。
  function reconcileInterruptedRuns(): void {
    const logDir = deps.resolveLogDir();
    void readdir(logDir)
      .then(async (entries) => {
        const now = Date.now();
        const candidates: string[] = [];
        for (const entry of entries) {
          if (entry.startsWith('bg-') && entry.endsWith('.meta.json')) {
            candidates.push(path.join(logDir, entry));
          }
        }
        if (candidates.length === 0) return;
        // 心跳新鲜的记录延后复查：可能是并存实例的活写者，也可能只是崩溃/快速
        // 重开后的残留（修复 Greptile P1：此前新鲜记录被永久跳过——实例只扫
        // 一次，崩溃后几秒内重开就永远漏投）。复查时 mtime 前进过 = 真活写者
        // （capPoll/投递心跳每 500ms-2s touch）；没动 = 死残留，接管补投。
        const deferred: { full: string; seenMtimeMs: number }[] = [];
        await Promise.all(
          candidates.map(async (full) => {
            try {
              const info = await stat(full);
              if (now - info.mtimeMs < BACKGROUND_COMMAND_META_STALE_MS) {
                deferred.push({ full, seenMtimeMs: info.mtimeMs });
                return;
              }
              await reconcileOne(full, now);
            } catch {
              // 已被其他实例认领(受理后删除)或读取失败：跳过。
            }
          }),
        );
        if (deferred.length === 0) return;
        const recheck = setTimeout(() => {
          for (const item of deferred) {
            void (async () => {
              let info: Awaited<ReturnType<typeof stat>>;
              try {
                info = await stat(item.full);
              } catch {
                return; // 已被其他实例认领(受理后删除)
              }
              if (info.mtimeMs > item.seenMtimeMs) return; // 活写者仍在管
              await reconcileOne(item.full, Date.now());
            })().catch(() => {});
          }
        }, deps.reconcileRecheckDelayMs ?? BACKGROUND_COMMAND_RECONCILE_RECHECK_MS);
        recheck.unref?.();
      })
      .catch(() => {});
  }

  // 接管单条 meta:把要补投的报告定格写回 meta(投递责任凭证),再带着 metaPath
  // 交付——队列受理时由 deliverReport 删除,滞留重试期间心跳由它维持;实例在此
  // 期间死亡,下个实例照常对账接管(修复 Greptile P1:此前先删 meta 再投,队列
  // 暂停 + 退出 = 报告永久丢失)。多实例同瞬双读的窗口可能双投一次,宁可双投
  // 不丢投;此后心跳让后来者让位。
  async function reconcileOne(full: string, now: number): Promise<void> {
    let meta: {
      sessionId?: string;
      command?: string;
      runId?: string;
      logPath?: string;
      startedAt?: number;
      state?: string;
      report?: { text?: string; persistedContent?: string };
    };
    try {
      meta = JSON.parse(await readFile(full, 'utf8'));
    } catch {
      meta = {};
    }
    if (!meta.sessionId || !meta.command || !meta.runId || !meta.logPath) {
      return void unlink(full).catch(() => {});
    }
    const durationMs = Math.max(0, now - (meta.startedAt ?? now));
    const preset:
      | { text: string; persistedContent: string }
      | undefined =
      meta.state === 'settled' && meta.report?.text && meta.report?.persistedContent
        ? { text: meta.report.text, persistedContent: meta.report.persistedContent }
        : undefined;
    const observationReport =
      preset ??
      buildReport({
        command: meta.command,
        logPath: meta.logPath,
        logTruncated: false,
        durationMs,
        exit: { code: null, signal: null, timedOut: false, hostTerminated: true },
        tail: readTailFromFile(meta.logPath),
      });
    // 定格写回走临时文件 + rename 原子替换(修复 Greptile P1):writeFile 直接
    // 截断唯一副本,写失败(磁盘满等)连原记录一起毁——报告已读进内存却再也投
    // 不出去,凭证永久丢失。任何写失败都保留原记录并照常补投:原记录(可能仍是
    // running 态)与日志文件都在,进程若在交接前崩溃,下次对账按原样再补一遍,
    // 宁双投不丢投。定格成功只是优化(重投内容定格、收尾更及时),失败不阻断补投。
    const staging = `${full}.reconcile.tmp`;
    try {
      await writeFile(
        staging,
        JSON.stringify({
          sessionId: meta.sessionId,
          command: meta.command,
          runId: meta.runId,
          logPath: meta.logPath,
          startedAt: meta.startedAt ?? now,
          state: 'settled',
          report: observationReport,
        }),
        'utf8',
      );
      await rename(staging, full);
    } catch {
      await unlink(staging).catch(() => {});
    }
    deliverReport({
      sessionId: meta.sessionId,
      runId: meta.runId,
      command: meta.command,
      logPath: meta.logPath,
      logTruncated: false,
      durationMs,
      exit: { code: null, signal: null, timedOut: false },
      tail: '',
      preset: observationReport,
      metaPath: full,
      // 同名的排队项（若命中 duplicate）只可能来自本次启动读回的队列快照，即磁盘
      // 上已有这一份，凭证可以交接给那条。
      snapshotBackfilled: true,
    });
  }
  reconcileInterruptedRuns();

  return {
    async start(input: BackgroundCommandStartInput): Promise<BackgroundCommandStartResult> {
      if (disposed) {
        return {
          ok: false,
          errorCode: 'DISPOSED',
          message: 'service disposed (account boundary); a fresh service is created on next use',
        };
      }
      const command = input.command?.trim();
      if (!command || !input.sessionId || !input.cwd) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          message: 'command, sessionId and cwd are required',
        };
      }
      const shell = input.shell ?? 'bash';
      if (shell !== 'bash' && shell !== 'powershell') {
        return { ok: false, errorCode: 'INVALID_ARGS', message: `unknown shell: ${shell}` };
      }
      // 解释器在名额/日志之前解析:点名的 shell 不存在时立即拒绝,不占名额不建目录。
      const invocation = buildShellInvocation(shell, command);
      if ('error' in invocation) {
        return { ok: false, errorCode: 'SPAWN_FAILED', message: invocation.error };
      }
      // 桌面键鼠只走 cindy_computer：后台命令是独立执行入口（不经过 Bash 的 PreToolUse
      // 守卫），完全访问档也不会在这里再弹审批，必须在宿主入口复用同一份判定，
      // 否则 osascript keystroke / cliclick 可绕过键鼠保护（CU-014 同类事故）。
      if (isShellDesktopInputCommand(command)) {
        return {
          ok: false,
          errorCode: 'DESKTOP_INPUT_BLOCKED',
          message: `${SHELL_DESKTOP_INPUT_DENIAL_CODE}: ${SHELL_DESKTOP_INPUT_DENIAL_REASON}`,
        };
      }
      const activeCommands = activeCommandCount();
      if (activeCommands >= BACKGROUND_COMMAND_MAX_CONCURRENT) {
        return {
          ok: false,
          errorCode: 'TOO_MANY_RUNS',
          message: `already ${activeCommands} background commands running (max ${BACKGROUND_COMMAND_MAX_CONCURRENT})`,
        };
      }
      const timeoutMs = Math.min(
        Math.max(input.timeoutMs ?? BACKGROUND_COMMAND_MAX_MS, 1000),
        BACKGROUND_COMMAND_MAX_MS,
      );
      const runId = `bg-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const logDir = deps.resolveLogDir();
      const logPath = path.join(logDir, `${runId}.log`);
      const startedAt = Date.now();
      pruneOldLogs();
      // 孤儿日志巡检每秒一轮:快写者的越限窗口 ≤ 写入速率×1s,磁盘有界。
      if (!orphanPoll) {
        orphanPoll = setInterval(truncateOrphanLogs, 1000);
        orphanPoll.unref?.();
      }

      // 日志:子进程直接持有 append fd 写文件,宿主侧没有管道读端 —— 应用退出/
      // 重启不再把在跑命令的输出写断(POSIX SIGPIPE/win32 EPIPE)。体量上限改由
      // 体量巡检兜底(capPoll):超限杀树,文件有界。尾部报告在结算时读文件末尾 ——
      // 长命令的结论都在最后,不能丢。
      try {
        mkdirSync(logDir, { recursive: true });
      } catch {
        // 日志建不出来就兑现不了「完成时有日志可核对」:拒绝启动,不静默无日志。
        return {
          ok: false,
          errorCode: 'LOG_FAILED',
          message: `cannot create background command log (dir not writable?): ${logDir}`,
        };
      }
      let logFd: number;
      try {
        // 必须用 'w' 而非 'a':libuv 对 O_APPEND 开出的 FILE_APPEND_DATA 句柄,
        // MSYS bash(即 Git Bash)无法写入——命令 exit 1 且零输出(2026-11-14 实测;
        // powershell/cmd 不受影响)。每次 run 本就是独立新文件,'w' 语义也更准。
        logFd = openSync(logPath, 'w');
      } catch {
        return {
          ok: false,
          errorCode: 'LOG_FAILED',
          message: `cannot open background command log (dir not writable?): ${logPath}`,
        };
      }
      const closeHostFd = (): void => {
        // 宿主自己的 fd 副本即关即了;子进程继承的副本不受影响。重复关闭按 EBADF 吞掉。
        try {
          closeSync(logFd);
        } catch {
          // already closed
        }
      };

      let child: ChildProcess;
      try {
        child = spawn(invocation.file, invocation.args, {
          cwd: input.cwd,
          windowsHide: true,
          // stdio 直接接日志文件 fd:子进程及其后代都写同一文件,宿主重启无感。
          stdio: ['ignore', logFd, logFd],
          detached: process.platform !== 'win32',
          env: {
            ...process.env,
            // Windows 下 Python piped stdout 默认走 locale encoding(cp936/GBK),不看 chcp 65001;
            // 完成报告按 UTF-8 读尾部,不强制的话中文输出会变乱码。与 commands/builtins.ts 同一做法。
            PYTHONUTF8: process.env.PYTHONUTF8 ?? '1',
            PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? 'utf-8',
          },
        });
      } catch (error) {
        closeHostFd();
        return {
          ok: false,
          errorCode: 'SPAWN_FAILED',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      // spawn 成功后宿主立即关掉自己的 fd 副本;子进程的继承副本不受影响。
      child.once('spawn', closeHostFd);

      // spawn error 与 close 在个别路径可能都到达;同一次 run 只回注一份报告,
      // 且时长在退出时刻定格(不含排队/重试等待),报告各次重试内容一致。
      const durationMs = () => Date.now() - startedAt;
      let reportSent = false;
      // 报告尾部从文件末尾读:子进程直写,宿主没有内存副本。读不到(文件被外部
      // 清掉等)按空尾部处理,报告主体不受影响。
      const readLogTail = (): string => readTailFromFile(logPath);
      const reportOnce = (exit: {
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        spawnError?: string;
      }, preset?: { text: string; persistedContent: string }) => {
        if (reportSent) {
          // 宽限窗同步消费:结果已随工具结果返回,投递责任解除——meta 一并清掉,
          // 否则下次启动对账会补投一份已消费过的结果。
          void unlink(metaPath).catch(() => {});
          return;
        }
        reportSent = true;
        void deliverReport({
          sessionId: input.sessionId,
          runId,
          command,
          logPath,
          logTruncated: outputCapped,
          durationMs: durationMs(),
          exit,
          tail: readLogTail(),
          preset,
          metaPath,
        });
      };

      // 名额与硬顶治理整棵树（含 `&` 脱离的后代）分两本账：并发名额在命令 exit 时
      // 让出（报告即时回注，新命令不被已死命令堵住）；治理（硬顶杀树 / POSIX 组探测）
      // 留到树死透或硬顶到点才整体移除。
      let groupPoll: NodeJS.Timeout | null = null;
      const releaseSlot = () => {
        const entry = running.get(runId);
        if (entry) entry.active = false;
      };
      const endGovernance = () => {
        if (!running.has(runId)) return;
        running.delete(runId);
        clearTimeout(timeoutTimer);
        if (groupPoll) clearInterval(groupPoll);
        clearInterval(capPoll);
      };
      if (process.platform !== 'win32' && child.pid) {
        // detached(setsid)后整棵树同组，组 id = shell pid；组空即树死透。
        // Windows 无轻量等价探测，治理计时器占到硬顶（名额已在 exit 让出）。
        const checkGroupGone = () => {
          try {
            process.kill(-child.pid!, 0);
          } catch {
            // 树死透：整体移除（治理对象已不存在）。
            endGovernance();
          }
        };
        const firstCheck = setTimeout(checkGroupGone, 1_000);
        firstCheck.unref?.();
        groupPoll = setInterval(checkGroupGone, 30_000);
        groupPoll.unref?.();
      }
      let timedOut = false;
      // 宿主主动终止标记：dispose 杀树前置位，settle 据此用「宿主失去观察」口径
      // 定格报告（命令是宿主杀的，不是自己败的）。硬顶杀树不走 killTree，不置位。
      let hostKilled = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        // child 已退出时 killProcessTree 不再按 PID 查杀后代(仓库既有约定,防
        // PID 复用误杀):Windows 上自行脱离的后代因此不受硬顶治理,记日志留痕。
        // POSIX 不同:detached 进程组仍在,可按组清理(组可能已空,则什么也没杀)。
        const childAlive =
          typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string';
        killProcessTree(child.pid, child, () => {});
        deps.logger.warn?.(
          childAlive
            ? '[background-command] killed after hard cap (process tree included)'
            : process.platform === 'win32'
              ? '[background-command] hard cap reached after command exit; detached descendants are not tracked'
              : '[background-command] hard cap reached after command exit; cleared remaining process group (if any)',
          { runId, platform: process.platform },
        );
        endGovernance();
      }, timeoutMs);
      timeoutTimer.unref?.();

      // 体量巡检(替代管道时代的转写截断):输出是子进程直写文件,宿主拦不住写入,
      // 只能看体量——超上限即按异常输出杀树,`yes` 之类的裸输出写不穿磁盘。巡检
      // 持续到治理结束:shell 已退而后代仍持 fd 续写时,POSIX 按组清得掉;Windows
      // 按既有约定查杀不到后代,只记日志留痕(与硬顶治理同一口径)。
      let outputCapped = false;
      const capPoll = setInterval(() => {
        // meta 心跳:每次巡检 touch 一次 mtime,就是「本实例还活着在管这条命令」
        // 的凭据;其他实例启动对账时靠它跳过活写者。一次 utimes,无额外进程/IO。
        try {
          const now = new Date();
          utimesSync(metaPath, now, now);
        } catch {
          // meta 已被 settle/对账删除时失败,静默即可。
        }
        if (outputCapped) return;
        try {
          if (statSync(logPath).size <= BACKGROUND_COMMAND_LOG_CAP_BYTES) return;
        } catch {
          return; // stat 失败的 tick 跳过(文件被外部移动等)
        }
        outputCapped = true;
        deps.logger.warn?.(
          '[background-command] output log exceeded cap; killing process tree',
          { runId, logPath },
        );
        killProcessTree(child.pid, child, () => {});
      }, 500);
      capPoll.unref?.();

      // 结算以 exit(进程退出)为准。注意：结算只管报告，名额在 exit 让出
      // （releaseSlot），治理由 timeoutTimer/组探测继续，不随后代一起结束。
      let settled = false;
      // 受理宽限窗的等待端:settle 时通知 start() 里的 race;start 已返回(转后台)
      // 后无人等待,通知落空即可。
      let notifySettled:
        | ((exit: {
            code: number | null;
            signal: NodeJS.Signals | null;
            timedOut: boolean;
            outputCapped: boolean;
            spawnError?: string;
          }) => void)
        | null = null;
      const settledWithinGrace = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        outputCapped: boolean;
        spawnError?: string;
      }>((resolve) => {
        notifySettled = resolve;
      });
      const settle = (exit: {
        code: number | null;
        signal: NodeJS.Signals | null;
        timedOut: boolean;
        outputCapped: boolean;
        spawnError?: string;
      }) => {
        if (settled) return;
        settled = true;
        notifySettled?.(exit);
        // 报告在 settle 时刻定格一次(尾部/耗时/exit),reportOnce 与 meta 共用同一份。
        // meta 从「运行中凭证」升级为「投递责任凭证」:完成报告还没被队列受理之前
        // (内存 retry 循环/滞留队列),崩溃或重启后启动对账凭它补投真实结果——
        // 2026-12-04 事故的丢失窗口正是「settle 即删 meta,reportOnce 还在内存重试」:
        // 宿主一死,报告无凭证无持久化,永久丢失。写入失败只少这层兑底(退化为
        // running meta,对账按「观察中断」补投),不阻断回注。
        // 宿主主动终止(dispose/杀树)触发的 exit 带 hostKilled:报告用「被宿主终止」
        // 口径——命令是宿主杀的,结果是确定的,不能说「结果未知」,也不能把宿主的
        // 处置定格成命令自身失败。
        const preset = buildReport({
          command,
          logPath,
          logTruncated: exit.outputCapped,
          durationMs: Date.now() - startedAt,
          exit: { ...exit, hostKilled },
          tail: readLogTail(),
        });
        try {
          writeFileSync(
            metaPath,
            JSON.stringify({
              sessionId: input.sessionId,
              command,
              runId,
              logPath,
              startedAt,
              state: 'settled',
              report: preset,
            }),
            'utf8',
          );
        } catch {
          deps.logger.warn?.('[background-command] settled meta write failed', { runId });
        }
        // stdio 直写文件后没有 pipe EOF 要等;短延迟只为读尾部时避开杀毒/索引器
        // 的瞬时文件锁。同步消费(start 在宽限窗内拿到结果)时 reportSent 已置位,
        // 这里的回注定时器在 reportOnce 里解除投递责任并清掉 meta。
        const grace = setTimeout(() => reportOnce(exit, preset), SETTLE_READ_DELAY_MS);
        grace.unref?.();
      };

      // meta 旁车:投递责任凭证。running=崩溃对账按「观察中断」补投;settled(settle
      // 时重写)=按定格的真实报告补投。受理后由 deliverReport 删除。写失败不阻断
      // 运行,只少一份兑底。
      const metaPath = `${logPath}.meta.json`;
      try {
        writeFileSync(
          metaPath,
          JSON.stringify({
            sessionId: input.sessionId,
            command,
            runId,
            logPath,
            startedAt,
            state: 'running',
          }),
          'utf8',
        );
      } catch {
        deps.logger.warn?.('[background-command] meta sidecar write failed', { runId });
      }
      const entry = {
        runId,
        sessionId: input.sessionId,
        command,
        startedAt,
        logPath,
        metaPath,
        terminationDelivered: false,
        timeoutTimer,
        groupPoll,
        capPoll,
        killTree: () => {
          hostKilled = true;
          killProcessTree(child.pid, child, () => {});
        },
        active: true,
      };
      running.set(runId, entry);
      child.once('exit', (code, signal) => {
        // 命令已退出即让出并发名额：报告跟着回注，新命令不被死名额堵住。
        releaseSlot();
        // timedOut 必须穿透:超时杀树后的 exit 也走这里,硬编码 false 会把
        // 「超过时限被强制终止」吞成普通失败(2026-11-14 review 回归)。
        settle({ code, signal, timedOut, outputCapped });
      });
      child.once('error', (error) => {
        deps.logger.warn?.('[background-command] spawn error', { runId, error: error.message });
        // spawn 失败没有进程树，直接整体移除；kill 失败等后续 error 不影响幂等性。
        endGovernance();
        closeHostFd();
        settle({ code: null, signal: null, timedOut: false, outputCapped: false, spawnError: error.message });
      });
      // 受理宽限窗:窗口内退出(写错/秒败/短命令)的结果直接作为工具结果同步返回,
      // 不占额外轮次;仍在运行的转后台,完成报告照旧回合边界投递。
      const graceMs = Math.min(
        Math.max(deps.startGraceMs ?? BACKGROUND_COMMAND_START_GRACE_MS, 0),
        30_000,
      );
      const outcome = await Promise.race([
        settledWithinGrace.then((exit) => ({ kind: 'exit' as const, exit })),
        new Promise<{ kind: 'grace' }>((resolve) => {
          const timer = setTimeout(() => resolve({ kind: 'grace' }), graceMs);
          timer.unref?.();
        }),
      ]);
      if (outcome.kind === 'exit') {
        // 结果随本调用同步消费:settle 里的回注定时器成为空操作。
        reportSent = true;
        return {
          ok: true,
          runId,
          logPath,
          pid: child.pid,
          completed: { ...outcome.exit, tail: readLogTail() },
        };
      }
      return { ok: true, runId, logPath, pid: child.pid };
    },

    runningCount(): number {
      return activeCommandCount();
    },

    /**
     * 交付诊断快照(测试与后续宿主侧看护用):运行中条目 + 回注未收尾条目。
     * 已退出且报告已受理的条目只剩治理收尾(杀树计时),不算滞留,不列。
     */
    getStatusSnapshot(): BackgroundCommandStatusSnapshot {
      // failed/discarded 诊断条目 2h 过期;retrying 由退避循环维持,进程重启后
      // 随内存消失,由启动对账接管。
      const now = Date.now();
      for (const [key, value] of pendingReports) {
        if (value.state !== 'retrying' && now - value.sinceMs > 2 * 3600_000) pendingReports.delete(key);
      }
      return {
        entries: [...running.values()]
          .filter((entry) => entry.active || pendingReports.has(entry.runId))
          .map((entry) => ({
            runId: entry.runId,
            sessionId: entry.sessionId,
            commandPreview: entry.command.length > 120 ? `${entry.command.slice(0, 120)}…` : entry.command,
            startedAt: entry.startedAt,
            logPath: entry.logPath,
            active: entry.active,
          })),
        pendingReports: [...pendingReports.values()],
      };
    },

    /**
     * 账号边界作废:杀掉在途进程树、清掉硬顶计时器、丢弃待投递报告。
     * 切号后旧账号的运行不能继续占用并发名额(否则新账号直接 TOO_MANY_RUNS),
     * 报告也不能投进新账号;单例引用由调用方清空,下次懒建全新服务。
     * 被杀命令的 settle 会把定格报告写进 meta:切回本账号时启动对账补投真实
     * 结果(「被信号终止」而非「观察中断」)。
     */
    dispose(): void {
      disposed = true;
      if (orphanPoll) clearInterval(orphanPoll);
      // 投递心跳统一停表(修复 Greptile P1):dispose 后 retry 循环由 disposed
      // 检查拦下,但已进内存队列的条目不会再跑 attempt——闭包里的 metaTouch 若
      // 不停,mtime 永久前进,切回本账号的新实例对账会把无主记录当活写者永远
      // 跳过。停表即冻结:凭证(meta)不动,下个实例按陈旧接管补投,不丢投。
      for (const stop of [...activeDeliveryTouches]) stop();
      for (const [runId, entry] of running) {
        clearTimeout(entry.timeoutTimer);
        // POSIX 的进程组探测定时器一并清掉：记录已删后 releaseSlot 查不到条目，
        // 不清的话每 30s 的轮询会带着闭包活到进程退出。
        if (entry.groupPoll) clearInterval(entry.groupPoll);
        clearInterval(entry.capPoll);
        try {
          entry.killTree();
        } catch {
          // child 已退出时 killProcessTree 本就是 no-op;这里只防拒绁性异常。
        }
        running.delete(runId);
      }
    },

    /**
     * 宿主退出前的遗言:对每个在跑命令投「宿主中断」报告。报告队列跨重启持久
     * (persistedContent + 排队快照恢复),重启后送达——会话不会「永远等不到回注」
     * (2026-11-15 ab-old3 事故:宿主重启吞掉报告,会话永久等待)。崩溃时这步
     * 来不及跑,由下次实例创建的对账(reconcileInterruptedRuns)补投。只投一次
     * (terminationDelivered 标记);dispose 纯杀树,不投。
     */
    async flushTerminationReports(): Promise<void> {
      const pending = [...running.values()].filter(
        (entry) => entry.active && !entry.terminationDelivered,
      );
      for (const entry of pending) {
        entry.terminationDelivered = true;
        // settle 不删 meta（投递受理才删）：遗言没进队列时 meta 留给启动对账。
      }
      await Promise.allSettled(
        pending.map(async (entry) => {
          const { text, persistedContent } = buildReport({
            command: entry.command,
            logPath: entry.logPath,
            logTruncated: false,
            durationMs: Math.max(0, Date.now() - entry.startedAt),
            exit: { code: null, signal: null, timedOut: false, hostTerminated: true },
            tail: readTailFromFile(entry.logPath),
          });
          // 有界等待进队列，不用 deliverReport 的内存重试：retry 是等待型（队列
          // 暂停/未恢复），内存重试会随进程死亡一起丢——retry 信号就地小步重试，
          // 预算（退出流程 async 阶段有限）耗尽仍未进队列 → meta 已保留，
          // 下次启动对账按「结果未知」接管。
          const deadline = Date.now() + BACKGROUND_COMMAND_FLUSH_BUDGET_MS;
          // 退出窗口内的两段收尾:先进队列,再等同一条的落盘确认(内存受理 ≠ 落盘:
          // 受理后立刻删 meta,快照写盘前宿主死掉 = 永久丢)。预算内等不到确认就留
          // meta,下次启动对账按 settled 补投;快照里那份被 duplicate 去重,宁双不丢。
          let persisted: (() => void) | undefined;
          let persistedFlag = false;
          const persistedPromise = new Promise<void>((resolve) => {
            persisted = () => {
              persistedFlag = true;
              resolve();
            };
          });
          let accepted = false;
          let transferredToQueuedRow = false;
          while (Date.now() < deadline && !accepted) {
            let result: Awaited<ReturnType<typeof deps.enqueueReport>>;
            try {
              result = await deps.enqueueReport({
                sessionId: entry.sessionId,
                text,
                persistedContent,
                inheritTargetPlanMode: true,
                origin: {
                  kind: 'scheduler',
                  scheduleId: `bgcmd:${entry.runId}`,
                  scheduleName: '后台命令',
                },
                onAccepted: () => {},
                onSnapshotPersisted: persisted,
              });
            } catch {
              // 会话已删/归档：重试无意义，与 deliverReport 同口径放弃。
              accepted = true;
              break;
            }
            if (result && 'duplicate' in result) {
              // 队列里已有同一条（本轮之前投过）：落盘确认在那一轮手上，这里继续等
              // 只会白烧退出预算。meta 保留给下次启动对账（宁双不丢）。
              accepted = true;
              transferredToQueuedRow = true;
              break;
            }
            if (!(result && 'retry' in result && result.retry)) {
              accepted = true;
              break;
            }
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, 150);
              timer.unref?.();
            });
          }
          // 受理后在剩余预算内等落盘确认:等到才删 meta;没等到(预算尽/没受理)meta 保留
          // (心跳已停,下次启动对账接管)。
          if (accepted && !transferredToQueuedRow) {
            await Promise.race([
              persistedPromise,
              new Promise((resolve) => {
                const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
                timer.unref?.();
              }),
            ]);
            // 落盘确认到了:meta 使命完成。没到:meta 保留给下次启动对账。
            if (persistedFlag && entry.metaPath) void unlink(entry.metaPath).catch(() => undefined);
          }
        }),
      );
    },
  };
}

export type BackgroundCommandService = ReturnType<typeof createBackgroundCommandService>;

/** 投递诊断的单条状态：运行中、或已退出且回注未收尾的条目。 */
export interface BackgroundCommandStatusEntry {
  runId: string;
  sessionId: string;
  /** 命令前 120 字 + 省略号；完整命令看任务消息与日志。 */
  commandPreview: string;
  startedAt: number;
  logPath: string;
  /** true=仍在运行；false=已退出、治理收尾中。 */
  active: boolean;
}

/** 已退出但完成回注尚未被任务队列受理（或投递失败/被丢弃）的条目。 */
export interface BackgroundCommandPendingReport {
  runId: string;
  sessionId: string;
  textPreview: string;
  attempts: number;
  /** retrying=退避重试中；failed=投递异常已放弃；discarded=服务作废丢弃。 */
  state: 'retrying' | 'failed' | 'discarded';
  /** 进入当前状态的时刻（Date.now()），用于快照侧的过期清理与展示。 */
  sinceMs: number;
}

export interface BackgroundCommandStatusSnapshot {
  entries: BackgroundCommandStatusEntry[];
  pendingReports: BackgroundCommandPendingReport[];
}
