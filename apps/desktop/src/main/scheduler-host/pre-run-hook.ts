import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type { PreRunHookRunResult, ScheduleWebhookEvent } from '@cindy/maker-scheduler';
import { capAppend as capAppendBase, killProcessTree } from './proc-util';
import { PRE_RUN_HOOK_SKIP_EXIT_CODE } from './pre-run-hook-protocol.js';
import { readPrCheckDiagnosis } from '@cindy/maker-shared/schedule-model';
import { deviceName } from '../device-link/deviceName.js';
import { createLogger } from '../logger';
import os from 'node:os';
import path from 'node:path';

const log = createLogger('scheduler:pre-run-hook');

let spawnNodeScript = (script: string, cwd: string, env?: NodeJS.ProcessEnv): ReturnType<typeof spawn> => {
  if (process.versions.electron) throw new Error('Node script hook runtime is not configured');
  return spawn(process.execPath, [script], { cwd, stdio: ['pipe', 'pipe', 'pipe'],
    env, windowsHide: true, detached: process.platform !== 'win32' });
};
export function configurePreRunNodeScriptSpawner(spawner: typeof spawnNodeScript): void {
  spawnNodeScript = spawner;
}

const OUTPUT_CAP = 8 * 1024;

export interface PreRunHookStdinPayload {
  event: 'schedule-pre-run';
  scheduleId: string;
  scheduleName: string;
  runId: string;
  firedAt: number;
  workingDir?: string;
  lastFinishedAt?: number;
  webhook?: { events: ScheduleWebhookEvent[]; omitted: number };
  trigger?: { kind: 'watch'; source: string; detail?: string; reason?: 'reconcile' };
}

export interface PreRunHookInput {
  command: string;
  timeoutMs?: number;
  cwd?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onSpawn?: (pid: number) => void;
  stdinPayload: PreRunHookStdinPayload;
}

const XDT_NODE_PREFIX = /^xdt-node\s+/;

export function usesLegacyNode(command: string): boolean {
  return XDT_NODE_PREFIX.test(command.trim());
}

function resolveHookCommand(command: string): string {
  if (usesLegacyNode(command)) {
    const rest = command.trim().replace(XDT_NODE_PREFIX, '');
    const runner = process.platform === 'win32' ? '"%CINDY_HOOK_NODE%"' : '"$CINDY_HOOK_NODE"';
    return `${runner} ${rest}`;
  }
  return command;
}

export async function legacyNodeExecutable(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!process.versions.electron) return process.execPath;
  for (const entry of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const directory = entry.replace(/^"|"$/g, '');
    if (!path.isAbsolute(directory)) continue;
    const file = path.join(directory, process.platform === 'win32' ? 'node.exe' : 'node');
    try {
      if (!(await stat(file)).isFile()) continue;
      if (process.platform !== 'win32') await access(file, constants.X_OK);
      return file;
    } catch { }
  }
  return undefined;
}

export type PreRunHookResult = PreRunHookRunResult;

export function buildSkipResultText(hook: PreRunHookResult): string {
  const head = `pre-run hook exit ${hook.exitCode ?? '?'} — ${hook.durationMs}ms`;
  const out = hook.stdout.trim();
  return out ? `${head} — ${firstLine(out)}` : head;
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

const NODE_CRASH_LOCATION = /^(?:node:|file:|\/|[A-Za-z]:[\\/]).*:\d+$/;
const NODE_ERROR_LINE = /^(?:Uncaught )?(?:[A-Z][\w$]*)?(?:Error|Exception)(?: \[[\w-]+\])?: \S/;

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
    }
  }
  const rawHead = text.split(/\r?\n/, 1)[0] ?? '';
  if (!NODE_CRASH_LOCATION.test(rawHead)) return firstLine(text);
  const errorLine = text.split(/\r?\n/).find(line => NODE_ERROR_LINE.test(line));
  return firstLine(errorLine ?? rawHead);
}

const POSIX_SHELL = '/bin/sh';
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;

const NODE_SCRIPT_COMMAND = /^cindy-node-script\s+"([^"\r\n]+)"\s*$/;

const SYNTAX_CACHE_MAX = 128;
const shellSyntaxCache = new Map<string, string | null>();

function rememberSyntaxVerdict(command: string, error: string | null): void {
  shellSyntaxCache.delete(command);
  shellSyntaxCache.set(command, error);
  if (shellSyntaxCache.size > SYNTAX_CACHE_MAX) {
    const oldest = shellSyntaxCache.keys().next().value;
    if (oldest !== undefined) shellSyntaxCache.delete(oldest);
  }
}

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
            rememberSyntaxVerdict(command, null);
            resolve(undefined);
            return;
          }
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
      resolve(undefined);
    }
  });
}

export async function assertPreRunHookCommandSyntax(command: string): Promise<void> {
  if (NODE_SCRIPT_COMMAND.test(command.trim())) return;
  const syntaxError = await findShellSyntaxError(resolveHookCommand(command));
  if (syntaxError) {
    throw new Error(
      `invalid pre-run hook configuration: shell syntax error in command: ${firstLine(syntaxError)}`,
    );
  }
}

export function resolvePreRunHookTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  return Math.floor(timeoutMs);
}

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
  if (input.signal?.aborted) return abortedResult();

  const resolved = resolveHookCommand(input.command);
  const env = input.env ?? process.env;
  const legacy = usesLegacyNode(input.command);
  const nodeScript = NODE_SCRIPT_COMMAND.exec(input.command.trim());
  const syntaxError = nodeScript
    ? undefined
    : await findShellSyntaxError(resolved, {
        signal: input.signal,
        timeoutMs,
      });
  if (input.signal?.aborted) return abortedResult();
  const remainingTimeoutMs =
    timeoutMs === undefined ? undefined : timeoutMs - (Date.now() - startedAt);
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
      const diagnosis = status === 'failed' && !stdoutTruncated ? parsePrCheckOutput(stdout) : undefined;
      resolve({
        status,
        ...(diagnosis && { prCheckDiagnosis: diagnosis }),
        ...((status === 'passed' || status === 'skipped') && !stdoutTruncated
          && stdout.split(/\r?\n/).includes('CINDY_PRECHECK_OK') ? { checkSucceeded: true as const } : {}),
        decision: status === 'passed' ? 'run' : status === 'skipped' ? 'skip' : 'block',
        exitCode,
        durationMs: Date.now() - startedAt,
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

    const armForceSettle = (): void => {
      setTimeout(() => settle({ exitCode: null }), 1_000).unref?.();
    };

    const timer =
      remainingTimeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            if (child) killProcessTree(child.pid, child, armForceSettle);
            else settle({ exitCode: null });
          }, remainingTimeoutMs);
    timer?.unref?.();

    const onAbort = (): void => {
      aborted = true;
      if (child) killProcessTree(child.pid, child, armForceSettle);
      else settle({ exitCode: null });
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const start = (executable?: string): void => {
      if (settled || aborted || timedOut) return;
      try {
        if (legacy && !executable) throw new Error('xdt-node requires a Node executable on PATH');
        child = nodeScript ? spawnNodeScript(path.resolve(input.cwd || os.homedir(), nodeScript[1]), input.cwd || os.homedir(), input.env) : spawn(resolved, {
          shell: true,
          cwd: input.cwd?.trim() ? input.cwd : os.homedir(),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: executable ? { ...env, CINDY_HOOK_NODE: executable } : env,
          detached: process.platform !== 'win32',
        });
      } catch (err) {
        settle({ exitCode: null, spawnError: err instanceof Error ? err.message : String(err) });
        return;
      }

      if (child.pid && child.pid > 0 && input.onSpawn) {
        try {
          input.onSpawn(child.pid);
        } catch (err) {
          log.warn('pre-run hook onSpawn callback failed; keeping parent worktree lease active', {
            pid: child.pid,
            error: err instanceof Error ? err.message : String(err),
          });
        }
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
        child.once('exit', () => clearTimeout(timer));
      }
      child.on('close', (code) => {
        settle({ exitCode: code });
      });

      try {
        child.stdin?.on('error', () => undefined);
        child.stdin?.write(JSON.stringify(input.stdinPayload));
        child.stdin?.end();
      } catch {
      }
    };
    if (legacy) void legacyNodeExecutable(env).then(start, error => settle({ exitCode: null, spawnError: String(error) }));
    else start();
  });
}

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
  const reason = stderrFailureReason(result.stderr, result.stderrTruncated);
  return `pre-run hook failed with exit code ${result.exitCode ?? 'unknown'}${reason ? `: ${reason}` : ''}`;
}
