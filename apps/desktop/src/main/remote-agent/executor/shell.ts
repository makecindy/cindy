import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BackgroundTaskSnapshot } from '@cindy/maker-core';
import { classifyBackgroundCommand } from '@cindy/maker-core/background-command-kind';
import { createLogger } from '../../logger.js';
import type { BackgroundJobExitEvent } from '../controller/backgroundJobWakeup';
import { spawnPosixScopedProcess } from '../../scheduler-host/posix-scoped-process.js';
import { requirePosixLauncher, requireWindowsJobAddon } from '../../scheduler-host/process-scope-paths.js';
import type { SchedulerProcessHandle } from '../../scheduler-host/proc-util.js';
import { spawnWindowsJobProcess } from '../../scheduler-host/windows-background-process.js';
import { observeChildProcess, ownChildProcess } from '../../utils/process-observation';
import type { TrackedExecutionProcess } from '../../process-monitor/codex-process-registry.js';

export const CC_BASH_DEFAULT_TIMEOUT_MS = 120_000;
export const CC_BASH_MAX_TIMEOUT_MS = 600_000;
export const CC_BASH_BACKGROUND_WORK_DEFAULT_TIMEOUT_MS = 60 * 60_000;
export const CC_BASH_BACKGROUND_WORK_MAX_TIMEOUT_MS = 2 * 60 * 60_000;
export const CC_BASH_MAX_OUTPUT_CHARS = 30_000;
const RUN_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
const MAX_BACKGROUND_JOBS = 32;
const OUTPUT_OPEN_CODES = new Set([
  'EACCES', 'EPERM', 'ENOSPC', 'EMFILE', 'ENFILE', 'EEXIST', 'ENOENT', 'EISDIR', 'EROFS', 'EIO',
]);

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function findOnWindowsPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
    if (!dir) continue;
    const candidate = path.win32.join(dir.replace(/^"|"$/g, ''), name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function findWindowsGitBash(env: NodeJS.ProcessEnv = process.env): string | null {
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

export type ExecutorShellDialect = 'bash' | 'cmd';

export interface ExecutorShell {
  file: string;
  dialect: ExecutorShellDialect;
  scriptName: string;
  args: string[];
}

export function resolveExecutorShell(): ExecutorShell {
  if (process.platform === 'win32') {
    const gitBash = findWindowsGitBash();
    if (gitBash) return { file: gitBash, dialect: 'bash', scriptName: 'script.sh', args: ['script.sh'] };
    return {
      file: process.env.ComSpec || 'cmd.exe',
      dialect: 'cmd',
      scriptName: 'script.cmd',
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
  }
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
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
  try {
    process.kill(-child.pid, signal);
  } catch {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
      }
    }
  }
}

function terminate(child: ChildProcess): void {
  const pid = child.pid;
  const exited = child.exitCode !== null || child.signalCode !== null;
  if (exited && (process.platform === 'win32' || pid === undefined || !isProcessGroupAlive(pid))) return;
  killTree(child, 'SIGTERM');
  const timer = setTimeout(() => {
    if (process.platform !== 'win32' && pid !== undefined) {
      if (isProcessGroupAlive(pid)) killProcessGroup(pid, 'SIGKILL');
      return;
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

function siblingGitTool(shellFile: string, name: string): string | null {
  const dir = path.dirname(shellFile);
  for (const candidate of [path.join(dir, name), path.join(dir, '..', 'usr', 'bin', name)]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function runWindowsTool(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let output = '';
    let done = false;
    let child: ChildProcess;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(output);
    };
    try { child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); }
    catch { resolve(''); return; }
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.once('error', finish);
    child.once('close', finish);
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(); }, timeoutMs);
    timer.unref?.();
  });
}

export interface CleanupWindowsDeps {
  readPgidFile?: () => Promise<string>;
  resolveTool?: (name: string) => string | null;
  runTool?: (file: string, args: string[], timeoutMs: number) => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isChildRunning?: () => boolean;
}

export async function cleanupWindowsMsysGroup(
  child: { pid?: number | undefined; exitCode?: number | null; signalCode?: NodeJS.Signals | null },
  file: ScriptFile, shell: ExecutorShell, budgetMs = 1_500, deps: CleanupWindowsDeps = {},
): Promise<boolean> {
  if (process.platform !== 'win32' || shell.dialect !== 'bash') return false;
  const now = deps.now ?? Date.now;
  const deadline = now() + budgetMs;
  const runTool = async (tool: string, args: string[], timeoutMs: number): Promise<string> => {
    try { return await (deps.runTool ?? runWindowsTool)(tool, args, timeoutMs); }
    catch { return ''; }
  };
  const resolveTool = deps.resolveTool ?? ((name: string) => siblingGitTool(shell.file, name));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const childRunning = (): boolean => (deps.isChildRunning ? deps.isChildRunning() : child.exitCode === null && child.signalCode === null);
  const remaining = (): number => Math.max(0, deadline - now());
  const childPid = child.pid;
  let pgid: number | undefined;
  let bashWinPid: number | undefined;
  const readPgid = async (): Promise<void> => {
    try {
      const match = /^(\d+)(?:\s+(\d+))?\s*$/.exec(await (deps.readPgidFile ? deps.readPgidFile() : fsp.readFile(path.join(file.dir, '.cindy-pgid'), 'utf8')));
      if (match) { pgid = Number(match[1]); bashWinPid = match[2] ? Number(match[2]) : undefined; }
    } catch {}
  };
  await readPgid();
  if ((pgid === undefined || bashWinPid === undefined) && childRunning() && remaining() > 0) {
    const waitUntil = Math.min(deadline, now() + 300);
    while (pgid === undefined || bashWinPid === undefined) {
      if (!childRunning() || now() >= waitUntil || remaining() <= 0) break;
      await sleep(Math.min(30, waitUntil - now(), remaining()));
      await readPgid();
    }
  }
  let groupValidated = false;
  const winPids = new Set<number>();
  const ps = resolveTool('ps.exe');
  if (pgid !== undefined && bashWinPid !== undefined && ps && remaining() > 0) {
    const listing = await runTool(ps, [], remaining());
    const rows = listing.split(/\r?\n/).map((line) => /^(?:[A-Z]\s+)?(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\b/.exec(line.trim())).filter(Boolean) as RegExpExecArray[];
    const leader = rows.find((row) => Number(row[1]) === pgid);
    if (leader && Number(leader[4]) === bashWinPid) {
      groupValidated = true;
      for (const row of rows) if (Number(row[3]) === pgid) winPids.add(Number(row[4]));
    }
  }
  const pids: number[] = [];
  if (childPid !== undefined && childRunning()) pids.push(childPid);
  if (groupValidated) for (const pid of winPids) if (!pids.includes(pid)) pids.push(pid);
  if (pids.length && remaining() > 0) await runTool('taskkill', ['/T', '/F', ...pids.flatMap((pid) => ['/pid', String(pid)])], remaining());
  const kill = resolveTool('kill.exe');
  if (kill && groupValidated && remaining() > 0) await runTool(kill, ['-9', '--', `-${pgid}`], remaining());
  return groupValidated;
}

export interface RunResult {
  output: Buffer;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  signal?: NodeJS.Signals;
  observationUnconfirmed?: boolean;
  droppedBytes?: number;
}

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
  onLocalProcess?(child: TrackedExecutionProcess): void;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onData?: (chunk: Buffer) => void;
}

interface ScriptFile {
  dir: string;
  cleanup(): Promise<void>;
}

async function writeScriptFile(
  baseDir: string,
  shell: ExecutorShell,
  cwd: string,
  body: string,
  trackMsysGroup = false,
): Promise<ScriptFile> {
  const dir = await fsp.mkdtemp(path.join(baseDir, 'cindy-run-'));
  const content = shell.dialect === 'cmd'
    ? `@echo off\r\nchcp.com 65001 >nul 2>&1 || ver >nul\r\ncd /d "${cwd.replace(/"/g, '')}" || exit /b 1\r\n${body}\r\n`
    : `${trackMsysGroup ? 'read -r __cindy_winpid < /proc/$$/winpid 2>/dev/null; printf \'%s %s\\n\' "$$" "$__cindy_winpid" > .cindy-pgid\n' : ''}cd -- ${shellQuote(cwd)} || exit 1\n${body}\n`;
  await fsp.writeFile(path.join(dir, shell.scriptName), content);
  return {
    dir,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined),
  };
}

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
        file = await writeScriptFile(os.tmpdir(), shell, opts.cwd, script, process.platform === 'win32' && shell.dialect === 'bash');
      } catch (error) {
        reject(error);
        return;
      }
      if (opts.signal?.aborted) {
        try { await file.cleanup(); }
        catch (error) { reject(error); return; }
        resolve({ output: Buffer.alloc(0), exitCode: null, timedOut: false, aborted: true });
        return;
      }
      let scope: SchedulerProcessHandle;
      try {
        const options = { file: shell.file, cwd: file.dir, env: opts.env ?? process.env };
        scope = process.platform === 'win32'
          ? spawnWindowsJobProcess({ ...options, addon: requireWindowsJobAddon(),
              ...(shell.dialect === 'cmd' ? { shellCommand: '.\\script.cmd' } : { args: shell.args }) })
          : spawnPosixScopedProcess({ ...options, args: shell.args, launcher: requirePosixLauncher(),
              stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        await file.cleanup();
        reject(error);
        return;
      }
      const { child } = scope;
      child.stdin?.end();
      opts.onLocalProcess?.(child);
      const buffer = new OutputBuffer(RUN_MAX_OUTPUT_BYTES);
      let timedOut = false;
      let aborted = false;
      let settled = false;
      const onChunk = (chunk: Buffer) => {
        if (settled) return;
        buffer.push(chunk);
        opts.onData?.(chunk);
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        child.stdout?.removeListener('data', onChunk);
        child.stderr?.removeListener('data', onChunk);
        observation.cleanupStreams();
        void file.cleanup();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const hasDeadline = opts.timeoutMs !== undefined && opts.timeoutMs > 0;
      const completionBudget = KILL_GRACE_MS + 500;
      let termination: Promise<boolean> | undefined;
      const windowsMsysBash = process.platform === 'win32' && shell.dialect === 'bash';
      const releaseScope = () => (termination ??= (async () => {
        const msys = windowsMsysBash
          ? cleanupWindowsMsysGroup(child, file, shell, completionBudget, { isChildRunning: () => !observation.exit && !observation.spawnFailed }).catch(() => false)
          : undefined;
        const scoped = await observation.terminate(completionBudget);
        await msys;
        return scoped;
      })());
      const observation = ownChildProcess(child, {
        scopeEmpty: scope.scopeEmpty,
        terminate: scope.terminate,
        onExit: () => {
          if (!hasDeadline) observation.boundCompletion(completionBudget, () => {});
        },
        onError: error => {
          if (settled || termination) return;
          void releaseScope();
          fail(error);
        },
      });
      const requestTermination = () => {
        observation.boundCompletion(completionBudget, () => {});
        void releaseScope();
      };
      const timer = hasDeadline
        ? setTimeout(() => {
            if (termination || observation.close || observation.spawnFailed) return;
            timedOut = true;
            requestTermination();
          }, opts.timeoutMs)
        : undefined;
      const onAbort = () => {
        if (termination || observation.close || observation.spawnFailed) return;
        aborted = true;
        requestTermination();
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();
      void observation.completion.then(async result => {
        if (settled) return;
        if (result.kind === 'error') return fail(new Error(result.spawnError));
        settled = true;
        const exit = result.kind === 'close' ? result : observation.exit;
        const output = buffer.toBuffer();
        const forced = timedOut || aborted || exit?.signal != null;
        let confirmed = true;
        if (forced) confirmed = await releaseScope();
        else scope.abandon?.();
        cleanup();
        resolve({
          output, exitCode: exit?.code ?? null, timedOut, aborted,
          ...(exit?.signal ? { signal: exit.signal } : {}),
          ...(buffer.dropped > 0 ? { droppedBytes: buffer.dropped } : {}),
          ...(forced && (result.kind === 'kill-timeout' || !confirmed) ? { observationUnconfirmed: true } : {}),
        });
      });
    })();
  });
}

export function collapseCarriageReturnProgress(text: string): string {
  if (!/\r(?!\n)/.test(text)) return text;
  const lines = text.split('\n');
  const lastIndex = lines.length - 1;
  return lines.map((line, index) => {
    const crlf = index < lastIndex && line.endsWith('\r');
    const body = crlf ? line.slice(0, -1) : line;
    if (!body.includes('\r')) return line;
    const parts = body.split('\r');
    let latest = '';
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i].length > 0) {
        latest = parts[i];
        break;
      }
    }
    return crlf ? `${latest}\r` : latest;
  }).join('\n');
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clampHeadEnd(text: string, end: number): number {
  let clamped = Math.max(0, Math.min(end, text.length));
  if (clamped > 0 && clamped < text.length
    && isHighSurrogate(text.charCodeAt(clamped - 1))
    && isLowSurrogate(text.charCodeAt(clamped))) {
    clamped -= 1;
  }
  return clamped;
}

function clampTailStart(text: string, start: number): number {
  let clamped = Math.max(0, Math.min(start, text.length));
  if (clamped > 0 && clamped < text.length
    && isLowSurrogate(text.charCodeAt(clamped))
    && isHighSurrogate(text.charCodeAt(clamped - 1))) {
    clamped += 1;
  }
  return clamped;
}

export function truncateOutput(
  text: string,
  max = CC_BASH_MAX_OUTPUT_CHARS,
  fullOutputPath?: string,
  outputDropped = false,
): string {
  const cleaned = collapseCarriageReturnProgress(text);
  if (cleaned.length <= max) return cleaned;
  const headBudget = Math.floor(max / 3);
  const tailBudget = max - headBudget;
  let headEnd = clampHeadEnd(cleaned, headBudget);
  const headNewline = cleaned.lastIndexOf('\n', headEnd);
  if (headNewline >= Math.floor(headBudget / 2)) headEnd = headNewline;
  let tailStart = clampTailStart(cleaned, cleaned.length - tailBudget);
  const tailNewline = cleaned.indexOf('\n', tailStart);
  if (tailNewline !== -1 && cleaned.length - (tailNewline + 1) >= Math.floor(tailBudget / 2)) {
    tailStart = tailNewline + 1;
  }
  if (tailStart <= headEnd) {
    headEnd = clampHeadEnd(cleaned, headBudget);
    tailStart = clampTailStart(cleaned, Math.max(headEnd, cleaned.length - tailBudget));
  }
  const head = cleaned.slice(0, headEnd);
  const tail = cleaned.slice(tailStart);
  let omittedLines = 0;
  for (let pos = cleaned.indexOf('\n', headEnd); pos !== -1 && pos < tailStart; pos = cleaned.indexOf('\n', pos + 1)) {
    omittedLines += 1;
  }
  const omittedChars = tailStart - headEnd;
  const countLabel = omittedLines > 0
    ? `${omittedLines} lines truncated`
    : `${omittedChars} chars truncated`;
  const savedNote = fullOutputPath
    ? outputDropped
      ? `; retained tail output saved to: ${fullOutputPath} (earlier output exceeded 8 MiB capture limit)`
      : `; full output saved to: ${fullOutputPath}`
    : '';
  return `${head}\n\n... [${countLabel}${savedNote}] ...\n\n${tail}`;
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
  title: string;
  command: string;
  summary?: string;
  outputFile: string;
}

interface BackgroundJob {
  owner: ShellSession;
  id: string;
  command: string;
  label?: string;
  kind: 'work' | 'service';
  outputPath: string;
  child: ChildProcess;
  file: ScriptFile;
  shell: ExecutorShell;
  stopCleanup?: Promise<void>;
  stopCleanupDone?: boolean;
  exitCode: number | null;
  done: boolean;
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

function stopBackgroundChild(job: BackgroundJob): Promise<void> {
  if (process.platform === 'win32' && job.shell.dialect === 'bash' && !job.stopCleanupDone) {
    if (!job.stopCleanup) {
      job.stopCleanup = cleanupWindowsMsysGroup(job.child, job.file, job.shell, KILL_GRACE_MS + 500)
        .catch(() => false)
        .finally(() => {
          job.stopCleanupDone = true;
          if (job.child.exitCode === null && job.child.signalCode === null) terminate(job.child);
        })
        .then(() => undefined, () => undefined);
    }
    return job.stopCleanup;
  }
  terminate(job.child);
  return Promise.resolve();
}

async function removeBackgroundOutput(job: BackgroundJob): Promise<void> {
  if (job.shell.dialect !== 'cmd') {
    await fsp.rm(job.outputPath, { force: true });
    return;
  }
  try {
    await fsp.rm(job.outputPath, { force: true, recursive: true, maxRetries: 8, retryDelay: 50 });
  } catch (error) {
    createLogger('remote-agent-executor').warn('Background command output cleanup failed', {
      code: (error as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN',
    });
  }
}

export interface ShellSessionOptions {
  env?: () => NodeJS.ProcessEnv;
  onLocalProcess?(child: TrackedExecutionProcess): void;
  workingDir: string;
  isAllowedCwd: (cwd: string) => boolean;
  tempDir?: string;
  backgroundWorkTimeoutMs?: number;
  backgroundNotificationEpoch?: () => number;
  onBackgroundJobExit?: (event: BackgroundJobExitEvent, startedEpoch: number) => void;
  onBackgroundJobObserved?: (id: string) => void;
  onBackgroundWorkChanged?: (workingCount: number) => void;
  onBackgroundTaskUpdate?: (update: LocalBackgroundTaskLifecycleUpdate) => void;
}

export function normalizeShellCwd(cwd: string): string {
  if (process.platform !== 'win32') return cwd;
  if (/^\/tmp(?:\/|$)/.test(cwd)) return path.join(os.tmpdir(), cwd.slice(4));
  const drive = /^\/([A-Za-z])(?:\/|$)/.exec(cwd);
  return drive ? path.win32.normalize(drive[1].toUpperCase() + ':/' + cwd.slice(drive[0].length)) : cwd;
}

const MAX_FOREGROUND_OUTPUT_FILES = 32;

export class ShellSession {
  private cwd: string;
  private readonly jobs = new Map<string, BackgroundJob>();
  private readonly foregroundOutputFiles: string[] = [];
  private foregroundOutputPersistFailureKey: string | null = null;
  private foregroundOutputPersistSuppressed = 0;
  private readonly foregroundAbort = new AbortController();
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

  runForeground(script: string, options: RunOptions): Promise<RunResult> {
    const signal = options.signal
      ? AbortSignal.any([this.foregroundAbort.signal, options.signal])
      : this.foregroundAbort.signal;
    return runOnce(script, { ...options, signal, onLocalProcess: this.opts.onLocalProcess });
  }

  async run(command: string, startCwd: string, timeoutMs: number | undefined, signal?: AbortSignal): Promise<ShellCommandResult> {
    if (this.closed) return { text: 'The shell session has ended.', isError: true };
    const timeout = Math.min(Math.max(1, Math.floor(timeoutMs ?? CC_BASH_DEFAULT_TIMEOUT_MS)), CC_BASH_MAX_TIMEOUT_MS);
    await fsp.mkdir(this.tempDir, { recursive: true });
    const cwdFile = path.join(this.tempDir, `cwd-${randomUUID()}`);
    const shell = resolveExecutorShell();
    const script = shell.dialect === 'cmd'
      ? command
      : `eval ${shellQuote(command)} < /dev/null; __cindy_status=$?; pwd -P >| ${shellQuote(cwdFile)}; exit $__cindy_status`;
    const started = Date.now();
    let result: RunResult;
    try {
      result = await this.runForeground(script, { cwd: startCwd, timeoutMs: timeout, signal, env: this.opts.env?.() });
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
          resetNote = `\nShell working directory was outside the project and was reset to the project directory: ${this.opts.workingDir}`;
        }
      }
    } catch {
    } finally {
      await fsp.rm(cwdFile, { force: true });
    }
    const cleaned = collapseCarriageReturnProgress(result.output.toString('utf8')).replace(/\s+$/, '');
    const outputDropped = (result.droppedBytes ?? 0) > 0;
    const fullOutputPath = cleaned.length > CC_BASH_MAX_OUTPUT_CHARS
      ? await this.persistFullForegroundOutput(cleaned)
      : undefined;
    const output = truncateOutput(cleaned, CC_BASH_MAX_OUTPUT_CHARS, fullOutputPath, outputDropped) +
      (result.observationUnconfirmed ? '\n[Could not confirm that the command and its descendants stopped and closed their output]' : '');
    if (result.aborted) {
      return { text: `${output}\n[Command was interrupted]`.trim(), isError: true };
    }
    if (result.timedOut) {
      return { text: `${output}\nCommand timed out after ${formatDuration(Date.now() - started)}`.trim(), isError: true };
    }
    if (result.exitCode !== 0) {
      return { text: `${output}${resetNote}\n${result.signal ? `Terminated by signal ${result.signal}` : result.exitCode === null ? 'Exit result unknown' : `Exit code ${result.exitCode}`}`.trim(), isError: true };
    }
    return { text: `${output}${resetNote}`.trim() || '(No output)', isError: false };
  }

  async startBackground(
    command: string,
    startCwd: string,
    startedEpochOverride?: number,
    timeoutMs?: number,
    label?: string,
    onSettled?: () => void,
  ): Promise<ShellCommandResult> {
    if (this.closed) return { text: 'The shell session has ended.', isError: true };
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
    const body = shell.dialect === 'cmd' ? command : `eval ${shellQuote(command)} < /dev/null`;
    let file: ScriptFile;
    try {
      file = await writeScriptFile(this.tempDir, shell, startCwd, body, process.platform === 'win32' && shell.dialect === 'bash');
    } catch (error) {
      return { text: `Failed to start command: ${(error as Error).message}`, isError: true };
    }
    if (this.closed) {
      void file.cleanup();
      return { text: 'The shell session has ended.', isError: true };
    }
    let out: number;
    try {
      out = fs.openSync(outputPath, process.platform === 'win32' && shell.dialect === 'bash' ? 'wx' : 'a');
    } catch (error) {
      await file.cleanup();
      const code = (error as NodeJS.ErrnoException | null)?.code;
      createLogger('remote-agent-executor').warn('Background command start failed', {
        stage: 'open-output', code: code && OUTPUT_OPEN_CODES.has(code) ? code : 'UNKNOWN',
      });
      return { text: 'Failed to open background command output.', isError: true };
    }
    const cmd = shell.dialect === 'cmd';
    if (cmd) fs.closeSync(out);
    let child: ChildProcess;
    try {
      const args = cmd ? [...shell.args, '>>', '..\\' + id + '.output', '2>&1'] : shell.args;
      child = spawn(shell.file, args, {
        cwd: file.dir,
        env: this.opts.env?.() ?? process.env,
        stdio: cmd ? 'ignore' : ['ignore', out, out],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      if (!cmd) fs.closeSync(out);
      void file.cleanup();
      return { text: `Failed to start command: ${(error as Error).message}`, isError: true };
    }
    if (!cmd) fs.closeSync(out);
    this.opts.onLocalProcess?.(child);
    const kind = classifyBackgroundCommand(command);
    const notifyOnExit = this.opts.onBackgroundJobExit !== undefined && kind === 'work';
    const workTimeoutMs = kind === 'work'
      ? this.resolveBackgroundWorkTimeoutMs(timeoutMs)
      : undefined;
    const job: BackgroundJob = {
      owner: this,
      id,
      command,
      ...(label ? { label } : {}),
      kind,
      outputPath,
      child,
      file,
      shell,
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
      if (job.exitNotified || job.owner.closed || job.killed || job.completedObserved || !job.notifyOnExit) return;
      job.exitNotified = true;
      job.owner.opts.onBackgroundJobExit?.(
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
      onSettled?.();
      if (job.timedOut && workTimeoutMs !== undefined) {
        try {
          fs.appendFileSync(
            job.outputPath,
            `\n[Background command timed out after ${formatDuration(workTimeoutMs)}]\n`,
          );
        } catch {
        }
      }
      job.owner.syncBackgroundWork();
      if (!job.killed) {
        const terminalStatus = errored || job.timedOut || (exitCode !== null && exitCode !== 0)
          ? 'failed'
          : 'completed';
        job.owner.emitBackgroundTaskUpdate(job, terminalStatus);
      }
      emitExit(exitCode, errored);
    };
    observeChildProcess(child, {
      onExit: ({ code }) => {
        job.exited = true;
        const finish = (): void => {
          void job.file.cleanup();
          finalize(code, false);
        };
        if (job.stopCleanup) void job.stopCleanup.finally(finish);
        else finish();
      },
      onError: (_error, spawnFailed) => {
        if (spawnFailed) job.exited = true;
        void file.cleanup();
        finalize(null, true);
      },
    });
    if (workTimeoutMs !== undefined) {
      job.timeoutTimer = setTimeout(() => {
        job.timeoutTimer = undefined;
        if (job.owner.closed || job.done || job.killed) return;
        job.timedOut = true;
        void stopBackgroundChild(job);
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
    const autoNotifyHint = this.opts.onBackgroundJobExit !== undefined && stillCurrentEpoch
      ? this.describeExitNotification(job)
      : '';
    return {
      text: `Command running in background with ID: ${id}. Output is being written to: ${outputPath}. Use BashOutput with this ID to read new output, and KillShell to stop it.${autoNotifyHint}`,
      isError: false,
    };
  }

  private describeExitNotification(job: BackgroundJob): string {
    const others = [...this.jobs.values()].filter(other => other !== job && !other.killed);
    if (job.notifyOnExit) {
      return others.some(other => !other.done)
        ? ' Other background commands are still running, so you will only be notified after all of them finish. If you need this result, check it with BashOutput before ending your turn; do not start it again or poll in a loop.'
        : ' You will be notified automatically when it finishes; no need to poll or set a timer.';
    }
    const unreported = others.some(other => other.notifyOnExit && !other.completedObserved && other.startedEpoch === job.startedEpoch);
    return unreported
      ? ' While this keeps running, you will not be notified when other background commands finish. If you need their results, check them with BashOutput before ending your turn; do not poll in a loop.'
      : '';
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
    const status = job.killed ? 'killed' : !job.done ? 'running' : job.timedOut ? 'timed_out' : 'completed';
    if (job.done && !job.completedObserved) {
      job.completedObserved = true;
      job.owner.opts.onBackgroundJobObserved?.(id);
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
      if (!job.exited) {
        terminate(job.child);
        return { text: `Termination requested for background command ${id} (${job.command})`, isError: false };
      }
      return { text: `Background command ${id} has already finished.`, isError: false };
    }
    job.killed = true;
    job.completedObserved = true;
    this.opts.onBackgroundJobObserved?.(id);
    void stopBackgroundChild(job);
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
    }
  }

  stopBackgroundTask(id: string): boolean {
    if (!this.jobs.has(id)) return false;
    this.killBackground(id);
    return true;
  }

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

  findBackgroundTaskOutputFile(id: string): string | undefined {
    if (this.closed) return undefined;
    return this.jobs.get(id)?.outputPath;
  }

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

  transferBackgroundJobsTo(target: ShellSession): void {
    if (this.closed || target.closed) throw new Error('The shell session has ended.');
    if (target === this || !this.jobs.size) return;
    for (const id of this.jobs.keys()) {
      if (target.jobs.has(id)) throw new Error('Background command ID is already in use.');
    }
    const epoch = this.opts.backgroundNotificationEpoch?.();
    const nextEpoch = target.opts.backgroundNotificationEpoch?.() ?? 0;
    for (const [id, job] of this.jobs) {
      if (epoch !== undefined && epoch !== job.startedEpoch) {
        job.notifyOnExit = false;
        job.startedEpoch = -1;
      } else {
        job.startedEpoch = nextEpoch;
      }
      job.owner = target;
      target.jobs.set(id, job);
    }
    this.jobs.clear();
    target.syncBackgroundWork();
    this.syncBackgroundWork();
  }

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
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.foregroundAbort.abort();
    this.syncBackgroundWork();
    const stopping: Promise<void>[] = [];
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
      if (!job.exited) {
        stopping.push(stopBackgroundChild(job));
      } else if (job.stopCleanup) {
        stopping.push(job.stopCleanup);
      }
    }
    await Promise.all(stopping);
    await Promise.all([...this.jobs.values()].map(async (job) => {
      await job.file.cleanup();
      await removeBackgroundOutput(job);
    }));
    this.jobs.clear();
    await Promise.all(
      this.foregroundOutputFiles.splice(0).map((file) => fsp.rm(file, { force: true }).catch(() => {})),
    );
  }

  private recordForegroundOutputPersistFailure(stage: 'mkdir' | 'open' | 'write' | 'close', error: unknown): void {
    const rawCode = (error as NodeJS.ErrnoException | null)?.code;
    const code = rawCode && OUTPUT_OPEN_CODES.has(rawCode) ? rawCode : 'UNKNOWN';
    const key = `${stage}:${code}`;
    if (this.foregroundOutputPersistFailureKey === key) {
      this.foregroundOutputPersistSuppressed += 1;
      return;
    }
    const previousSuppressed = this.foregroundOutputPersistSuppressed;
    this.foregroundOutputPersistFailureKey = key;
    this.foregroundOutputPersistSuppressed = 0;
    createLogger('remote-agent-executor').warn('Foreground output persistence failed', {
      stage,
      code,
      ...(previousSuppressed > 0 ? { previousSuppressed } : {}),
    });
  }

  private async persistFullForegroundOutput(content: string): Promise<string | undefined> {
    if (this.closed) return undefined;
    const outputPath = path.join(this.tempDir, `output-${randomUUID()}.log`);
    let handle: fsp.FileHandle;
    let stage: 'mkdir' | 'open' | 'write' | 'close' = 'mkdir';
    try {
      await fsp.mkdir(this.tempDir, { recursive: true });
      stage = 'open';
      handle = await fsp.open(outputPath, 'wx', 0o600);
    } catch (error) {
      this.recordForegroundOutputPersistFailure(stage, error);
      return undefined;
    }
    let closedHandle = false;
    try {
      stage = 'write';
      await handle.writeFile(content, 'utf8');
      stage = 'close';
      await handle.close();
      closedHandle = true;
    } catch (error) {
      if (!closedHandle) await handle.close().catch(() => {});
      await fsp.rm(outputPath, { force: true }).catch(() => {});
      this.recordForegroundOutputPersistFailure(stage, error);
      return undefined;
    }
    if (this.closed) {
      await fsp.rm(outputPath, { force: true }).catch(() => {});
      return undefined;
    }
    if (this.foregroundOutputPersistFailureKey !== null) {
      const suppressed = this.foregroundOutputPersistSuppressed;
      this.foregroundOutputPersistFailureKey = null;
      this.foregroundOutputPersistSuppressed = 0;
      createLogger('remote-agent-executor').info('Foreground output persistence recovered', {
        ...(suppressed > 0 ? { suppressed } : {}),
      });
    }
    this.foregroundOutputFiles.push(outputPath);
    while (this.foregroundOutputFiles.length > MAX_FOREGROUND_OUTPUT_FILES) {
      const oldest = this.foregroundOutputFiles.shift();
      if (oldest) void fsp.rm(oldest, { force: true }).catch(() => {});
    }
    return outputPath;
  }

  private pruneJobs(): void {
    if (this.jobs.size < MAX_BACKGROUND_JOBS * 2) return;
    for (const [id, job] of this.jobs) {
      if (job.done && job.exited) {
        void removeBackgroundOutput(job);
        this.jobs.delete(id);
      }
    }
  }

  async resolveCwd(): Promise<string> {
    const cwd = this.cwd;
    try {
      const stat = await fsp.stat(cwd);
      if (stat.isDirectory()) return cwd;
    } catch {
    }
    if (this.cwd === cwd) this.cwd = this.opts.workingDir;
    return this.opts.workingDir;
  }
}
