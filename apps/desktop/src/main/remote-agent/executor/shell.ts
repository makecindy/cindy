/**
 * 远程 Agent 执行器的命令执行(控制端)。
 *
 * 命令在本机执行，进程组可整体结束；输出合并 stdout/stderr(与终端里看到的顺序一致)。
 *  - `runOnce`：一次性执行，给 Pi 的 bash 用(Pi 自己负责截断与超时提示)；
 *  - `ShellSession`：给 Claude Code 风格的 Bash 用，跨调用保留当前目录(环境变量不保留，
 *    与 Claude Code 一致)，默认 2 分钟、最长 10 分钟超时，输出超过 30000 字符时保留首尾；
 *    支持后台命令，输出写到本机临时文件，可查看增量输出、可结束。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BackgroundTaskSnapshot } from '@cindy/maker-core';
import { classifyBackgroundCommand } from '@cindy/maker-core/background-command-kind';
import type { BackgroundJobExitEvent } from '../controller/backgroundJobWakeup';

export const CC_BASH_DEFAULT_TIMEOUT_MS = 120_000;
export const CC_BASH_MAX_TIMEOUT_MS = 600_000;
/** 工作类后台命令的默认运行上限（60 分钟）：兼容长构建/Windows tsc，同时防止挂死进程永久滞留。 */
export const CC_BASH_BACKGROUND_WORK_DEFAULT_TIMEOUT_MS = 60 * 60_000;
/** 工作类后台命令允许显式放宽的最大运行上限（2 小时，与 background-command-kind.ts 同源）。 */
export const CC_BASH_BACKGROUND_WORK_MAX_TIMEOUT_MS = 2 * 60 * 60_000;
export const CC_BASH_MAX_OUTPUT_CHARS = 30_000;
/** 一次性执行的输出上限(超出部分丢弃头部，保留最新输出)。 */
const RUN_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
const MAX_BACKGROUND_JOBS = 32;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** PATH 上的可执行文件(Windows)。 */
function findOnWindowsPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
    if (!dir) continue;
    const candidate = path.win32.join(dir.replace(/^"|"$/g, ''), name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Windows 上的 Git Bash(Agent 的命令都是 bash 写法；与 Claude Code 在 Windows 上的要求一致)：
 * CLAUDE_CODE_GIT_BASH_PATH → PATH 上 git.exe 旁的 bin\bash.exe → 常见安装位置。找不到返回 null。
 */
export function findWindowsGitBash(env: NodeJS.ProcessEnv = process.env): string | null {
  // 只接受名为 bash.exe 的现存文件，避免环境变量里的任意字符串被当成可执行体。
  const valid = (value: string | undefined): string | null =>
    value && /[/\\]bash\.exe$/i.test(value) && fs.existsSync(value) ? value : null;
  const explicit = valid(env.CLAUDE_CODE_GIT_BASH_PATH);
  if (explicit) return explicit;
  const git = findOnWindowsPath('git.exe', env);
  if (git) {
    const gitDir = path.win32.dirname(git);
    for (const candidate of [
      path.win32.join(path.win32.dirname(gitDir), 'bin', 'bash.exe'),
      path.win32.join(gitDir, 'bash.exe'),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs')]
    .filter((root): root is string => !!root);
  for (const root of roots) {
    const candidate = path.win32.join(root, 'Git', 'bin', 'bash.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 脚本方言：bash 系与 cmd 的包装语法完全不同，按方言生成脚本。 */
export type ExecutorShellDialect = 'bash' | 'cmd';

export interface ExecutorShell {
  file: string;
  dialect: ExecutorShellDialect;
  /** 脚本文件名(固定值；执行目录即脚本所在目录)。 */
  scriptName: string;
  /** 执行脚本文件的命令行参数(只放固定字符串，脚本内容与路径都不进命令行)。 */
  args: string[];
}

/** 本机用于执行命令的 shell。 */
export function resolveExecutorShell(): ExecutorShell {
  if (process.platform === 'win32') {
    const gitBash = findWindowsGitBash();
    if (gitBash) return { file: gitBash, dialect: 'bash', scriptName: 'script.sh', args: ['script.sh'] };
    return {
      file: process.env.ComSpec || 'cmd.exe',
      dialect: 'cmd',
      scriptName: 'script.cmd',
      // Do not depend on cwd executable search (disabled by NoDefaultCurrentDirectoryInExePath).
      args: ['/d', '/s', '/c', '.\\script.cmd'],
    };
  }
  const preferred = process.env.SHELL;
  const file = preferred && /\/(zsh|bash)$/.test(preferred) && fs.existsSync(preferred)
    ? preferred
    : fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  return { file, dialect: 'bash', scriptName: 'script.sh', args: ['script.sh'] };
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // 进程组已退出。
  }
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程组仍在运行（无权发信号）；ESRCH 说明整个进程组已退出。
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      .on('error', () => undefined);
    return;
  }
  // POSIX 上子进程以 detached 启动并成为进程组组长（-pid）：即便外层 shell 已先退出，
  // 仍须向整个进程组发信号，避免忽略 SIGTERM 的构建/测试子进程继续残留。
  try {
    process.kill(-child.pid, signal);
  } catch {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // 进程已退出。
      }
    }
  }
}

function terminate(child: ChildProcess): void {
  const pid = child.pid;
  killTree(child, 'SIGTERM');
  const timer = setTimeout(() => {
    if (process.platform !== 'win32' && pid !== undefined) {
      killProcessGroup(pid, 'SIGKILL');
    }
    killTree(child, 'SIGKILL');
  }, KILL_GRACE_MS);
  timer.unref?.();
  child.once('exit', () => {
    if (process.platform === 'win32' || pid === undefined || !isProcessGroupAlive(pid)) {
      clearTimeout(timer);
    }
  });
}

export interface RunResult {
  output: Buffer;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}

/** 有上限的输出缓冲：超过上限时丢弃最早的内容。 */
class OutputBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  dropped = 0;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.max && this.chunks.length > 1) {
      const first = this.chunks.shift()!;
      this.size -= first.length;
      this.dropped += first.length;
    }
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

export interface RunOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onData?: (chunk: Buffer) => void;
}

interface ScriptFile {
  /** 脚本所在目录(执行时作为 cwd，脚本里再 cd 到真正的命令目录)。 */
  dir: string;
  cleanup(): Promise<void>;
}

/**
 * 把脚本内容写成临时脚本文件，交给 shell 按文件执行。
 *
 * 脚本内容与任何动态路径都不进命令行(命令行只带固定脚本文件名)：既避免路径里的
 * 引号 / 空格 / 元字符改变命令行语义，也绕开 Windows 命令行长度上限；bash 与 cmd
 * 各按自己的方言包装开头的 `cd`(脚本目录是临时目录，命令目录在脚本里切过去)。
 */
async function writeScriptFile(
  baseDir: string,
  shell: ExecutorShell,
  cwd: string,
  body: string,
): Promise<ScriptFile> {
  const dir = await fsp.mkdtemp(path.join(baseDir, 'cindy-run-'));
  const content = shell.dialect === 'cmd'
    ? `@echo off\r\ncd /d "${cwd.replace(/"/g, '')}" || exit /b 1\r\n${body}\r\n`
    : `cd -- ${shellQuote(cwd)} || exit 1\n${body}\n`;
  await fsp.writeFile(path.join(dir, shell.scriptName), content);
  return {
    dir,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined),
  };
}

/** 执行一条 shell 命令直到结束；超时 / 取消时结束整个进程组。 */
export function runOnce(script: string, opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      resolve({ output: Buffer.alloc(0), exitCode: null, timedOut: false, aborted: true });
      return;
    }
    void (async () => {
      const shell = resolveExecutorShell();
      let file: ScriptFile;
      try {
        file = await writeScriptFile(os.tmpdir(), shell, opts.cwd, script);
      } catch (error) {
        reject(error);
        return;
      }
      // Cancellation can arrive during asynchronous filesystem preparation,
      // before a child exists and before its abort listener is installed.
      if (opts.signal?.aborted) {
        try { await file.cleanup(); }
        catch (error) { reject(error); return; }
        resolve({ output: Buffer.alloc(0), exitCode: null, timedOut: false, aborted: true });
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(shell.file, shell.args, {
          cwd: file.dir,
          env: opts.env ?? process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (error) {
        await file.cleanup();
        reject(error);
        return;
      }
      const buffer = new OutputBuffer(RUN_MAX_OUTPUT_BYTES);
      let timedOut = false;
      let aborted = false;
      const onChunk = (chunk: Buffer) => {
        buffer.push(chunk);
        opts.onData?.(chunk);
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      const timer = opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminate(child);
          }, opts.timeoutMs)
        : undefined;
      const onAbort = () => {
        aborted = true;
        terminate(child);
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.once('error', (error) => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        void file.cleanup();
        reject(error);
      });
      child.once('close', (code) => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        void file.cleanup();
        resolve({ output: buffer.toBuffer(), exitCode: code, timedOut, aborted });
      });
    })();
  });
}

/** 超过上限时保留首尾，中间注明省略了多少行。 */
export function truncateOutput(text: string, max = CC_BASH_MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  const head = text.slice(0, half);
  const tail = text.slice(text.length - half);
  const omitted = text.slice(half, text.length - half);
  const omittedLines = omitted.split('\n').length - 1;
  return `${head}\n\n... [${omittedLines} lines truncated] ...\n\n${tail}`;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}

export interface ShellCommandResult {
  text: string;
  isError: boolean;
}

export interface LocalBackgroundJobReconnectSummary {
  id: string;
  status: 'running' | 'completed' | 'timed_out' | 'failed';
  exitCode: number | null;
}

export interface LocalBackgroundTaskLifecycleUpdate {
  taskId: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  backgroundCommandKind: 'work' | 'service';
  /** Agent 给的一句话说明；没有时为命令原文。 */
  title: string;
  /** 命令原文。 */
  command: string;
  /** 结束时的退出码说明(「Exit code N」)，与 Claude Code 后台命令摘要同一写法，界面按同一规则解析。 */
  summary?: string;
  outputFile: string;
}

interface BackgroundJob {
  id: string;
  command: string;
  /** Agent 给的一句话说明(Bash 的 description)；没有时界面显示命令原文。 */
  label?: string;
  kind: 'work' | 'service';
  outputPath: string;
  child: ChildProcess;
  cleanupScript: () => Promise<void>;
  exitCode: number | null;
  done: boolean;
  /** 底层子进程是否已真正触发 exit/error（超时兜底 finalize 后可能仍为 false，close 时需继续终止）。 */
  exited: boolean;
  killed: boolean;
  timedOut: boolean;
  errored: boolean;
  readOffset: number;
  notifyOnExit: boolean;
  startedEpoch: number;
  completedObserved: boolean;
  exitNotified: boolean;
  terminalTaskUpdateEmitted: boolean;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  timeoutFallbackTimer?: ReturnType<typeof setTimeout>;
}

export interface ShellSessionOptions {
  workingDir: string;
  /** 当前目录离开这些目录时重置回工作目录(与 Claude Code 一致)。 */
  isAllowedCwd: (cwd: string) => boolean;
  /** 后台命令输出文件所在目录(本机)。 */
  tempDir?: string;
  /** 工作类后台命令的默认超时（毫秒）；未指定时使用 CC_BASH_BACKGROUND_WORK_DEFAULT_TIMEOUT_MS。 */
  backgroundWorkTimeoutMs?: number;
  /** 读取当前停止代次，用于在后台命令启动时快照归属代次。 */
  backgroundNotificationEpoch?: () => number;
  /** 工作类后台命令自然退出时通知上层续跑。 */
  onBackgroundJobExit?: (event: BackgroundJobExitEvent, startedEpoch: number) => void;
  /** 模型读到已完成态或主动结束后台命令时通知上层去重/撤回待发续跑。 */
  onBackgroundJobObserved?: (id: string) => void;
  /**
   * 「仍在运行、退出时会唤醒会话」的后台命令数变化时通知(启动、退出、KillShell、停止代次变化、关闭)。
   * 回合在命令跑完之前就结束了，界面靠它显示任务仍在后台工作。每次给的都是当前总数，不靠调用方配对。
   */
  onBackgroundWorkChanged?: (workingCount: number) => void;
  /** 本机后台命令的开始/结束生命周期变更（供控制端推送 agent_task_update 保持后台任务面板实时同步）。 */
  onBackgroundTaskUpdate?: (update: LocalBackgroundTaskLifecycleUpdate) => void;
}

/** Git Bash 的 pwd 使用 MSYS 挂载路径，权限与后续文件工具必须回到 Windows 本机路径。 */
export function normalizeShellCwd(cwd: string): string {
  if (process.platform !== 'win32') return cwd;
  if (/^\/tmp(?:\/|$)/.test(cwd)) return path.join(os.tmpdir(), cwd.slice(4));
  const drive = /^\/([A-Za-z])(?:\/|$)/.exec(cwd);
  return drive ? path.win32.normalize(drive[1].toUpperCase() + ':/' + cwd.slice(drive[0].length)) : cwd;
}

export class ShellSession {
  private cwd: string;
  private readonly jobs = new Map<string, BackgroundJob>();
  private readonly tempDir: string;
  private closed = false;
  private reportedWork = 0;

  constructor(private readonly opts: ShellSessionOptions) {
    this.cwd = opts.workingDir;
    this.tempDir = opts.tempDir ?? path.join(os.tmpdir(), 'cindy-remote-agent');
  }

  getCwd(): string {
    return this.cwd;
  }

  getTempDir(): string {
    return this.tempDir;
  }

  /** 执行一条命令；命令结束后记下它所在的目录，下一条命令从那里开始。 */
  async run(command: string, startCwd: string, timeoutMs: number | undefined, signal?: AbortSignal): Promise<ShellCommandResult> {
    if (this.closed) return { text: 'The shell session has ended.', isError: true };
    const timeout = Math.min(Math.max(1, Math.floor(timeoutMs ?? CC_BASH_DEFAULT_TIMEOUT_MS)), CC_BASH_MAX_TIMEOUT_MS);
    await fsp.mkdir(this.tempDir, { recursive: true });
    const cwdFile = path.join(this.tempDir, `cwd-${randomUUID()}`);
    const shell = resolveExecutorShell();
    // 开头的 `cd` 到命令目录由 runOnce 按方言包装；cmd 没有 eval 也没有 /dev/null
    // 重定向，脚本体按方言分别生成(cmd 不跟踪 cwd，与 cmd 回退路径的既有行为一致)。
    const script = shell.dialect === 'cmd'
      ? command
      : `eval ${shellQuote(command)} < /dev/null; __cindy_status=$?; pwd -P >| ${shellQuote(cwdFile)}; exit $__cindy_status`;
    const started = Date.now();
    let result: RunResult;
    try {
      result = await runOnce(script, { cwd: startCwd, timeoutMs: timeout, signal });
    } catch (error) {
      await fsp.rm(cwdFile, { force: true });
      return { text: `Failed to run command: ${(error as Error).message}`, isError: true };
    }
    let resetNote = '';
    try {
      const next = normalizeShellCwd((await fsp.readFile(cwdFile, 'utf8')).trim());
      if (next) {
        if (this.opts.isAllowedCwd(next)) this.cwd = next;
        else {
          this.cwd = this.opts.workingDir;
          resetNote = `\nShell cwd was reset to ${this.opts.workingDir}`;
        }
      }
    } catch {
      // 命令中途退出(exit / 超时 / 取消)时没有写出目录，保持原目录。
    } finally {
      await fsp.rm(cwdFile, { force: true });
    }
    const output = truncateOutput(result.output.toString('utf8').replace(/\s+$/, ''));
    if (result.aborted) {
      return { text: `${output}\n[Command was interrupted]`.trim(), isError: true };
    }
    if (result.timedOut) {
      return { text: `${output}\nCommand timed out after ${formatDuration(Date.now() - started)}`.trim(), isError: true };
    }
    if (result.exitCode !== 0) {
      return { text: `${output}${resetNote}\nExit code ${String(result.exitCode)}`.trim(), isError: true };
    }
    return { text: `${output}${resetNote}`.trim() || '(No output)', isError: false };
  }

  /** 后台执行：立即返回编号与输出文件位置。 */
  async startBackground(
    command: string,
    startCwd: string,
    startedEpochOverride?: number,
    timeoutMs?: number,
    label?: string,
  ): Promise<ShellCommandResult> {
    if (this.closed) return { text: 'The shell session has ended.', isError: true };
    // 在任何异步准备（mkdir / 写临时脚本）之前快照停止代次，避免停止期间启动的旧作业落到新代次。
    const startedEpoch = startedEpochOverride ?? (this.opts.backgroundNotificationEpoch?.() ?? 0);
    this.pruneJobs();
    if ([...this.jobs.values()].filter((job) => !job.done).length >= MAX_BACKGROUND_JOBS) {
      return { text: `Too many background commands are running (limit ${MAX_BACKGROUND_JOBS}). Stop one with KillShell first.`, isError: true };
    }
    await fsp.mkdir(this.tempDir, { recursive: true });
    if (this.closed) return { text: 'The shell session has ended.', isError: true };
    const id = `bash_${randomUUID().slice(0, 8)}`;
    const outputPath = path.join(this.tempDir, `${id}.output`);
    const shell = resolveExecutorShell();
    // 后台命令同样按方言生成脚本(cmd 没有 eval / /dev/null)：脚本写临时文件，
    // 命令行只带固定脚本文件名，脚本内容与路径都不进命令行。
    const body = shell.dialect === 'cmd' ? command : `eval ${shellQuote(command)} < /dev/null`;
    let file: ScriptFile;
    try {
      file = await writeScriptFile(this.tempDir, shell, startCwd, body);
    } catch (error) {
      return { text: `Failed to start command: ${(error as Error).message}`, isError: true };
    }
    if (this.closed) {
      void file.cleanup();
      return { text: 'The shell session has ended.', isError: true };
    }
    // 以追加模式打开输出文件，确保子进程收到终止信号后若继续写出清理日志也不会覆盖后续超时标记。
    const out = fs.openSync(outputPath, 'a');
    let child: ChildProcess;
    try {
      child = spawn(shell.file, shell.args, {
        cwd: file.dir,
        env: process.env,
        stdio: ['ignore', out, out],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      fs.closeSync(out);
      void file.cleanup();
      return { text: `Failed to start command: ${(error as Error).message}`, isError: true };
    }
    fs.closeSync(out);
    const kind = classifyBackgroundCommand(command);
    const notifyOnExit = this.opts.onBackgroundJobExit !== undefined && kind === 'work';
    const workTimeoutMs = kind === 'work'
      ? this.resolveBackgroundWorkTimeoutMs(timeoutMs)
      : undefined;
    const job: BackgroundJob = {
      id,
      command,
      ...(label ? { label } : {}),
      kind,
      outputPath,
      child,
      cleanupScript: file.cleanup,
      exitCode: null,
      done: false,
      exited: false,
      killed: false,
      timedOut: false,
      errored: false,
      readOffset: 0,
      notifyOnExit,
      startedEpoch,
      completedObserved: false,
      exitNotified: false,
      terminalTaskUpdateEmitted: false,
    };
    const clearTimers = (): void => {
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = undefined;
      }
      if (job.timeoutFallbackTimer) {
        clearTimeout(job.timeoutFallbackTimer);
        job.timeoutFallbackTimer = undefined;
      }
    };
    const emitExit = (exitCode: number | null, errored: boolean): void => {
      if (job.exitNotified || this.closed || job.killed || job.completedObserved || !job.notifyOnExit) return;
      job.exitNotified = true;
      this.opts.onBackgroundJobExit?.(
        { id, exitCode, errored, ...(job.timedOut ? { timedOut: true } : {}) },
        job.startedEpoch,
      );
    };
    const finalize = (exitCode: number | null, errored: boolean): void => {
      if (job.done) return;
      clearTimers();
      job.exitCode = exitCode;
      job.errored = errored;
      job.done = true;
      if (job.timedOut && workTimeoutMs !== undefined) {
        try {
          fs.appendFileSync(
            job.outputPath,
            `\n[Background command timed out after ${formatDuration(workTimeoutMs)}]\n`,
          );
        } catch {
          // 输出文件已清理时忽略。
        }
      }
      this.syncBackgroundWork();
      if (!job.killed) {
        const terminalStatus = errored || job.timedOut || (exitCode !== null && exitCode !== 0)
          ? 'failed'
          : 'completed';
        this.emitBackgroundTaskUpdate(job, terminalStatus);
      }
      emitExit(exitCode, errored);
    };
    child.once('exit', (code) => {
      job.exited = true;
      void file.cleanup();
      finalize(code, false);
    });
    child.once('error', () => {
      job.exited = true;
      void file.cleanup();
      finalize(null, true);
    });
    // 只给工作类后台命令设上限，常驻服务(dev server / watcher)永不因超时被杀。
    // 模型常把前台上限 600s 一并传入 run_in_background，故低于默认 60m 时仍保底默认上限，
    // 仅在显式高于默认时放宽到最高 2h；单测可通过 backgroundWorkTimeoutMs 覆盖默认值。
    if (workTimeoutMs !== undefined) {
      job.timeoutTimer = setTimeout(() => {
        job.timeoutTimer = undefined;
        if (this.closed || job.done || job.killed) return;
        job.timedOut = true;
        terminate(job.child);
        job.timeoutFallbackTimer = setTimeout(() => {
          job.timeoutFallbackTimer = undefined;
          if (!job.exited) killTree(job.child, 'SIGKILL');
          finalize(null, false);
        }, KILL_GRACE_MS + 500);
        job.timeoutFallbackTimer.unref?.();
      }, workTimeoutMs);
      job.timeoutTimer.unref?.();
    }
    this.jobs.set(id, job);
    this.syncBackgroundWork();
    this.emitBackgroundTaskUpdate(job, 'running');
    const stillCurrentEpoch = this.opts.backgroundNotificationEpoch === undefined
      || this.opts.backgroundNotificationEpoch() === startedEpoch;
    const autoNotifyHint = notifyOnExit && stillCurrentEpoch
      ? ' You will be notified automatically when it finishes; no need to poll or set a timer.'
      : '';
    return {
      text: `Command running in background with ID: ${id}. Output is being written to: ${outputPath}. Use BashOutput with this ID to read new output, and KillShell to stop it.${autoNotifyHint}`,
      isError: false,
    };
  }

  private resolveBackgroundWorkTimeoutMs(requestedMs?: number): number | undefined {
    const base = this.opts.backgroundWorkTimeoutMs !== undefined
      ? Math.floor(this.opts.backgroundWorkTimeoutMs)
      : CC_BASH_BACKGROUND_WORK_DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(base) || base <= 0) return undefined;
    if (requestedMs !== undefined && Number.isFinite(requestedMs) && requestedMs > base) {
      return Math.min(Math.floor(requestedMs), CC_BASH_BACKGROUND_WORK_MAX_TIMEOUT_MS);
    }
    return Math.min(base, CC_BASH_BACKGROUND_WORK_MAX_TIMEOUT_MS);
  }

  /** 读取后台命令自上次读取以来的新输出。 */
  async readBackground(id: string, filter?: string): Promise<ShellCommandResult> {
    const job = this.jobs.get(id);
    if (!job) return { text: `No background command found with ID: ${id}`, isError: true };
    let text = '';
    try {
      const handle = await fsp.open(job.outputPath, 'r');
      try {
        const stat = await handle.stat();
        const length = Math.max(0, stat.size - job.readOffset);
        if (length > 0) {
          const buffer = Buffer.alloc(Math.min(length, 4 * 1024 * 1024));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, job.readOffset);
          job.readOffset += bytesRead;
          text = buffer.subarray(0, bytesRead).toString('utf8');
        }
      } finally {
        await handle.close();
      }
    } catch {
      text = '';
    }
    if (filter) {
      try {
        const pattern = new RegExp(filter);
        text = text.split('\n').filter((line) => pattern.test(line)).join('\n');
      } catch {
        return { text: `Invalid filter regular expression: ${filter}`, isError: true };
      }
    }
    // 仅在 finalize() 后才报告 timed_out，保证观察到终态时必同步触发 completedObserved / onBackgroundJobObserved，
    // 避免在终止宽限期内读到 timed_out 后又收到重复自动续跑。
    const status = job.killed ? 'killed' : !job.done ? 'running' : job.timedOut ? 'timed_out' : 'completed';
    if (job.done && !job.completedObserved) {
      job.completedObserved = true;
      this.opts.onBackgroundJobObserved?.(id);
    }
    const lines = [
      `<status>${status}</status>`,
      ...(job.done && job.exitCode !== null ? [`<exit_code>${job.exitCode}</exit_code>`] : []),
      text ? `<output>\n${truncateOutput(text.replace(/\s+$/, ''))}\n</output>` : '<output>(No new output)</output>',
    ];
    return { text: lines.join('\n'), isError: false };
  }

  killBackground(id: string): ShellCommandResult {
    const job = this.jobs.get(id);
    if (!job) return { text: `No background command found with ID: ${id}`, isError: true };
    if (job.timeoutTimer) {
      clearTimeout(job.timeoutTimer);
      job.timeoutTimer = undefined;
    }
    if (job.timeoutFallbackTimer) {
      clearTimeout(job.timeoutFallbackTimer);
      job.timeoutFallbackTimer = undefined;
    }
    if (job.done) {
      if (!job.completedObserved) {
        job.completedObserved = true;
        this.opts.onBackgroundJobObserved?.(id);
      }
      return { text: `Background command ${id} has already finished.`, isError: false };
    }
    job.killed = true;
    job.completedObserved = true;
    this.opts.onBackgroundJobObserved?.(id);
    terminate(job.child);
    // 被结束的命令不会再唤醒会话：不等进程真正退出就不再算作仍在工作，并立即推送终态事件收口任务列表。
    this.syncBackgroundWork();
    this.emitBackgroundTaskUpdate(job, 'stopped');
    return { text: `Successfully killed background command ${id} (${job.command})`, isError: false };
  }

  private emitBackgroundTaskUpdate(
    job: BackgroundJob,
    status: LocalBackgroundTaskLifecycleUpdate['status'],
  ): void {
    if (status !== 'running') {
      if (job.terminalTaskUpdateEmitted) return;
      job.terminalTaskUpdateEmitted = true;
    }
    try {
      const exitSummary = status === 'completed' || status === 'failed'
        ? job.timedOut
          ? 'Timed out'
          : job.exitCode !== null ? `Exit code ${job.exitCode}` : undefined
        : undefined;
      this.opts.onBackgroundTaskUpdate?.({
        taskId: job.id,
        status,
        backgroundCommandKind: job.kind,
        title: job.label ?? job.command,
        command: job.command,
        ...(exitSummary ? { summary: exitSummary } : {}),
        outputFile: job.outputPath,
      });
    } catch {
      // 展示事件不应打断命令执行或收尾。
    }
  }

  /** 结束一个由本执行器管理的后台命令；不属于本执行器时返回 false。 */
  stopBackgroundTask(id: string): boolean {
    if (!this.jobs.has(id)) return false;
    this.killBackground(id);
    return true;
  }

  /** 当前仍在运行的本机后台命令快照（供控制端 listBackgroundTasks 合并展示与重启/闲置守卫）。 */
  listActiveBackgroundTasks(): BackgroundTaskSnapshot[] {
    if (this.closed) return [];
    const snapshots: BackgroundTaskSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (job.done || job.killed) continue;
      snapshots.push({
        taskId: job.id,
        taskType: 'local_bash',
        backgroundCommandKind: job.kind,
        title: job.label ?? job.command,
        outputFile: job.outputPath,
      });
    }
    return snapshots;
  }

  /** 后台命令(运行中，或已结束但输出尚未被清理)的输出文件；不属于本会话时返回 undefined。 */
  findBackgroundTaskOutputFile(id: string): string | undefined {
    if (this.closed) return undefined;
    return this.jobs.get(id)?.outputPath;
  }

  /**
   * 远端 Agent 重连后需要告知模型的本机后台命令摘要（当前代次内仍在运行或已完成但尚未经 BashOutput 观察）。
   * 仅携带 bash_id 与状态，不带命令正文、本机路径或输出内容。
   */
  listLocalBackgroundJobsForReconnectNotice(): LocalBackgroundJobReconnectSummary[] {
    if (this.closed) return [];
    const epoch = this.opts.backgroundNotificationEpoch?.();
    const items: LocalBackgroundJobReconnectSummary[] = [];
    for (const job of this.jobs.values()) {
      if (job.killed) continue;
      if (epoch !== undefined && job.startedEpoch !== epoch) continue;
      if (job.done && job.completedObserved) continue;
      const status = !job.done
        ? 'running'
        : job.timedOut
          ? 'timed_out'
          : job.errored
            ? 'failed'
            : 'completed';
      items.push({
        id: job.id,
        status,
        exitCode: job.done ? job.exitCode : null,
      });
    }
    return items;
  }

  /**
   * 重新统计「仍在运行、退出时会唤醒会话」的后台命令并在数目变化时上报。用户停止回合(停止代次变化)
   * 后由上层调用：停止前启动的命令跑完也不会再唤醒，不再算作仍在工作。
   */
  syncBackgroundWork(): void {
    let working = 0;
    if (!this.closed) {
      const epoch = this.opts.backgroundNotificationEpoch?.();
      for (const job of this.jobs.values()) {
        if (job.done || job.killed || !job.notifyOnExit) continue;
        if (epoch !== undefined && job.startedEpoch !== epoch) continue;
        working += 1;
      }
    }
    if (working === this.reportedWork) return;
    this.reportedWork = working;
    try {
      this.opts.onBackgroundWorkChanged?.(working);
    } catch {
      // 只影响展示，不为它打断命令收尾。
    }
  }

  /** 任务结束：结束所有后台命令并清理输出文件。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.syncBackgroundWork();
    for (const job of this.jobs.values()) {
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = undefined;
      }
      if (job.timeoutFallbackTimer) {
        clearTimeout(job.timeoutFallbackTimer);
        job.timeoutFallbackTimer = undefined;
      }
      if (!job.done && !job.killed) {
        this.emitBackgroundTaskUpdate(job, 'stopped');
      }
      // 超时兜底 finalize 后底层子进程可能仍未真正退出，close() 仍须对其补发终止并清理脚本目录。
      if (!job.exited) terminate(job.child);
      await job.cleanupScript();
      await fsp.rm(job.outputPath, { force: true });
    }
    this.jobs.clear();
  }

  private pruneJobs(): void {
    if (this.jobs.size < MAX_BACKGROUND_JOBS * 2) return;
    for (const [id, job] of this.jobs) {
      if (job.done && job.exited) {
        void fsp.rm(job.outputPath, { force: true });
        this.jobs.delete(id);
      }
    }
  }

  /** 批准前确定目录，执行时沿用同一路径，即使其他命令中途切换目录。 */
  async resolveCwd(): Promise<string> {
    const cwd = this.cwd;
    try {
      const stat = await fsp.stat(cwd);
      if (stat.isDirectory()) return cwd;
    } catch {
      // 目录被删时退回工作目录。
    }
    if (this.cwd === cwd) this.cwd = this.opts.workingDir;
    return this.opts.workingDir;
  }
}
