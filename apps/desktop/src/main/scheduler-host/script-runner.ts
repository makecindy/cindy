import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { eq } from 'drizzle-orm';

import type {
  FireContext,
  FireResult,
  Logger,
  Notifier,
  Schedule,
  ScheduleRun,
  Scheduler,
  ScriptCapability,
} from '@cindy/maker-scheduler';
import { TASK_MOVING_DEFER_REASON } from '@cindy/maker-scheduler';

import { sessions } from '../localDb/schema';
import { readTaskMoveStateSafely, taskMoveInputMessage } from '../task-migration/moveFence';
import { buildSkipResultText, executePreRunHook, formatPreRunHookFailure } from './pre-run-hook';
import {
  acquireLeasedWorktreeAfterRestore,
  acquireScheduledWorktreeLease,
  recordScheduledWorktreeChild,
  releaseScheduledWorktreeLease,
  resolveScheduledWorkingDir,
  scheduledManagedWorktreeRoot,
  type WorktreeRuntimeLease,
} from './preRunHookWorktreeLease.js';
import { remapMissingPluginSkillProjection, type PluginSkillProjectionRemapTarget } from './hookCommandCore';
import { withPreRunHookDiagnosis, type DiagnosePreRunHookFailure } from './pre-run-hook-diagnosis';
import { capAppend, killProcessTree } from './proc-util';
import { skippedInvalidatedProjectFire } from './fireAdmissionCore';
import type { SchedulerDrizzleDb } from './storage.desktop';
import type { isManagedScheduledTarget, restoreScheduledTarget } from './restore-target.desktop';

const PROTOCOL = 'cindy-script/1' as const;
const LEGACY_PROTOCOL = 'xdt-maker-script/1' as const;
type ScriptProtocol = typeof PROTOCOL | typeof LEGACY_PROTOCOL;

const OUTPUT_CAP = 64 * 1024;
const FRAME_CAP = 256 * 1024;
const RESULT_CAP = 8 * 1024;
const MAX_INFLIGHT_CALLS = 16;
const POST_EXIT_CALL_SETTLE_TIMEOUT_MS = 30_000;

const SCRIPT_ENV_ALLOWLIST = new Set([
  'APPDATA',
  'COMSPEC',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOCALAPPDATA',
  'LOGNAME',
  'PATH',
  'PATHEXT',
  'PROGRAMDATA',
  'SHELL',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
]);
const SENSITIVE_ENV_NAME_RE = /(?:AUTH|BEARER|COOKIE|CREDENTIAL|KEY|PASS(?:WORD|WD)?|SECRET|SESSION|TOKEN|JWT|PRIVATE)/i;

export function buildScriptEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (!SCRIPT_ENV_ALLOWLIST.has(name.toUpperCase())) continue;
    if (SENSITIVE_ENV_NAME_RE.test(name)) continue;
    env[name] = value;
  }
  env.CINDY_SCRIPT_PROTOCOL = '1';
  env.XDT_MAKER_SCRIPT_PROTOCOL = '1';
  env.PYTHONUTF8 = '1';
  return env;
}

export interface ScriptCapabilityCall {
  method: string;
  params: Record<string, unknown>;
}

export interface ScriptCapabilityBroker {
  call(
    request: ScriptCapabilityCall,
    granted: ReadonlySet<ScriptCapability>,
    context: { schedule: Schedule; runId?: string },
  ): Promise<unknown>;
  finalizeActiveCalls?(runId: string): void;
}

export interface ScriptScheduleRunnerDeps {
  broker: ScriptCapabilityBroker;
  logger: Logger;
  notifier?: Notifier;
  scheduler?: Scheduler;
  getDb?: () => SchedulerDrizzleDb;
  diagnosePreRunHookFailure?: DiagnosePreRunHookFailure;
  resolvePluginSkillProjection?: () => PluginSkillProjectionRemapTarget | undefined;
  hookEnv?: () => NodeJS.ProcessEnv;
}

interface CompleteFrame {
  protocol: ScriptProtocol;
  type: 'complete';
  resultText?: string;
  primarySessionId?: string | null;
}

interface CallFrame {
  protocol: ScriptProtocol;
  type: 'call';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

type ScriptFrame = CompleteFrame | CallFrame;

function safeError(error: unknown): { code: string; message: string } {
  const value = error as { errorCode?: unknown; code?: unknown; message?: unknown };
  const code =
    typeof value?.errorCode === 'string'
      ? value.errorCode
      : typeof value?.code === 'string'
        ? value.code
        : 'INTERNAL';
  return {
    code,
    message: typeof value?.message === 'string' ? value.message : String(error),
  };
}

function isSameOrChildPath(candidate: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = process.platform === 'win32'
    ? path.win32.relative(resolvedRoot.toLowerCase(), resolvedCandidate.toLowerCase())
    : path.relative(resolvedRoot, resolvedCandidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function taskMoveOutcome(schedule: Schedule): FireResult | null {
  const moved = schedule.targetSessionId ? readTaskMoveStateSafely(schedule.targetSessionId) : null;
  if (!moved) return null;
  return moved.state === 'moving'
    ? { sessionId: '', deferred: true, deferReason: TASK_MOVING_DEFER_REASON }
    : { sessionId: '', skipped: true, resultText: taskMoveInputMessage(moved) };
}

export class ScriptScheduleRunner {
  constructor(
    private readonly deps: ScriptScheduleRunnerDeps,
    private readonly targets: {
      isManagedScheduledTarget: typeof isManagedScheduledTarget;
      restoreScheduledTarget: typeof restoreScheduledTarget;
    },
  ) {}

  attachScheduler(scheduler: Scheduler): void {
    this.deps.scheduler = scheduler;
  }

  async fire(schedule: Schedule, ctx: FireContext): Promise<FireResult> {
    const hookState: {
      quietFailure?: boolean;
      preRunHookResult?: ScheduleRun['preRunHookResult'];
    } = {};
    try {
      return await this.fireInner(schedule, ctx, hookState);
    } catch (error) {
      if (!ctx.signal.aborted && !hookState.quietFailure) {
        await this.notifyFailure(
          schedule,
          ctx,
          error instanceof Error ? error.message : String(error),
          hookState.preRunHookResult,
        );
      }
      throw error;
    }
  }

  private async retireUnavailableOwner(
    schedule: Schedule,
    ctx: FireContext,
    restoreMode: 'none' | 'worktree-only' | 'full' = 'none',
  ): Promise<FireResult | null> {
    if (schedule.targetSessionId) {
      if (!this.deps.getDb || !this.deps.scheduler) {
        throw new Error('bound script execution requires session storage and scheduler');
      }
      const [owner] = await this.deps.getDb()
        .select({ status: sessions.status, workingDir: sessions.workingDir, remoteHostId: sessions.remoteHostId,
          source: sessions.source, orcaRole: sessions.orcaRole, orcaRemoteLead: sessions.orcaRemoteLead }).from(sessions)
        .where(eq(sessions.id, schedule.targetSessionId)).limit(1);
      if (!owner || owner.status === 'deleted' || (owner.status === 'archived' && this.targets.isManagedScheduledTarget(owner))) {
        await this.deps.scheduler.pause(schedule.id, { exemptRunId: ctx.runId });
        return { sessionId: '', skipped: true,
          resultText: `Script stopped: target session ${owner?.status ?? 'missing'}` };
      }
      const scriptUsesOwnerWorktree =
        !!owner.workingDir &&
        !!schedule.workingDir?.trim() &&
        isSameOrChildPath(schedule.workingDir, owner.workingDir);
      if (restoreMode !== 'none') {
        const restoreOptions = {
          ...(scriptUsesOwnerWorktree ? { allowUnrestoredWorktreeFallback: false } : {}),
          ...(restoreMode === 'worktree-only' && owner.status === 'archived'
            ? { restoreArchivedStatus: false }
            : {}),
        };
        await this.targets.restoreScheduledTarget(
          schedule.targetSessionId,
          owner,
          ctx.signal,
          ...(Object.keys(restoreOptions).length > 0 ? [restoreOptions] : []),
        );
      }
    }

    return null;
  }

  private async fireInner(
    schedule: Schedule,
    ctx: FireContext,
    hookState: { quietFailure?: boolean; preRunHookResult?: ScheduleRun['preRunHookResult'] },
  ): Promise<FireResult> {
    const config = schedule.scriptConfig;
    if (schedule.executionMode !== 'script' || !config?.command.trim()) {
      throw new Error('script execution requires a non-empty command');
    }
    if (schedule.workspaceKind !== 'project' || !schedule.workingDir?.trim()) {
      throw new Error('script execution requires a local project workspace');
    }
    if (schedule.useWorktree || schedule.persistentSession) {
      throw new Error('script execution does not support worktrees or persistent sessions');
    }

    const effectiveWorkingDir = resolveScheduledWorkingDir(schedule.workingDir) ?? schedule.workingDir;
    const hasPreRunHook = Boolean(schedule.preRunHook?.command?.trim());
    let worktreeLease: WorktreeRuntimeLease | null = null;
    try {
      if (schedule.targetSessionId) {
        const moved = taskMoveOutcome(schedule);
        const restoreMode = moved ? 'none' : hasPreRunHook ? 'worktree-only' : 'full';
        const retired = await this.retireUnavailableOwner(schedule, ctx, restoreMode);
        if (retired) return retired;
        if (moved) return moved;
        if (restoreMode === 'worktree-only' && scheduledManagedWorktreeRoot(effectiveWorkingDir)) {
          let retriedOutcome: FireResult | null = null;
          worktreeLease = await acquireLeasedWorktreeAfterRestore(
            `script-schedule:${schedule.targetSessionId}:${ctx.runId}`,
            effectiveWorkingDir,
            async () => {
              retriedOutcome = await this.retireUnavailableOwner(schedule, ctx, 'worktree-only');
              return retriedOutcome === null;
            },
            this.deps.logger,
          );
          if (retriedOutcome) return retriedOutcome;
        } else if (scheduledManagedWorktreeRoot(effectiveWorkingDir)) {
          worktreeLease = await acquireScheduledWorktreeLease(
            `script-schedule:${schedule.targetSessionId}:${ctx.runId}`,
            effectiveWorkingDir,
          );
        }
      } else if (scheduledManagedWorktreeRoot(effectiveWorkingDir)) {
        worktreeLease = await acquireScheduledWorktreeLease(
          `script-schedule:${schedule.id}:${ctx.runId}`,
          effectiveWorkingDir,
        );
      }

    if ((ctx.confirmDispatch && !await ctx.confirmDispatch()) || ctx.canDispatch?.() === false) {
      return skippedInvalidatedProjectFire(schedule, ctx, '') ?? { sessionId: '', deferred: true };
    }
    const movedBeforeHook = taskMoveOutcome(schedule);
    if (movedBeforeHook) return movedBeforeHook;
    if (schedule.preRunHook?.command?.trim()) {
      const effectiveHookCommand = this.deps.resolvePluginSkillProjection
        ? remapMissingPluginSkillProjection(schedule.preRunHook.command, this.deps.resolvePluginSkillProjection())
        : schedule.preRunHook.command;
      const hook = await withPreRunHookDiagnosis(await executePreRunHook({
        command: effectiveHookCommand,
        timeoutMs: schedule.preRunHook.timeoutMs,
        cwd: effectiveWorkingDir,
        signal: ctx.signal,
        env: this.deps.hookEnv?.(),
        onSpawn: (pid) => recordScheduledWorktreeChild(worktreeLease, pid),
        stdinPayload: {
          event: 'schedule-pre-run',
          scheduleId: schedule.id,
          scheduleName: schedule.name,
          runId: ctx.runId,
          firedAt: ctx.firedAt,
          ...(ctx.webhook ? { webhook: ctx.webhook } : {}),
          workingDir: effectiveWorkingDir,
          lastFinishedAt: schedule.lastFinishedAt,
          ...(ctx.trigger ? { trigger: ctx.trigger } : {}),
        },
      }), effectiveHookCommand, this.deps.diagnosePreRunHookFailure);
      const hookOutcome = await ctx.onPreRunHookCompleted?.(hook);
      hookState.preRunHookResult = hook;
      if (hook.aborted || ctx.signal.aborted) {
        this.deps.logger.info?.('[script-runner] pre-run hook aborted by pause/delete', {
          scheduleId: schedule.id,
          runId: ctx.runId,
        });
        throw new Error('fire aborted during pre-run hook');
      }
      if (hook.decision === 'skip') {
        this.deps.logger.info?.('[script-runner] pre-run hook blocked this fire', {
          scheduleId: schedule.id,
          runId: ctx.runId,
          exitCode: hook.exitCode,
          durationMs: hook.durationMs,
        });
        return {
          sessionId: '',
          skipped: true,
          resultText: buildSkipResultText(hook),
        };
      }
      if (hook.decision === 'block') {
        hookState.quietFailure = hookOutcome?.quietFailure === true;
        const errMsg = formatPreRunHookFailure(hook);
        this.deps.logger.warn?.('[script-runner] pre-run hook failed; fail-closed (script blocked)', {
          scheduleId: schedule.id,
          runId: ctx.runId,
          status: hook.status,
          exitCode: hook.exitCode,
          error: hook.error,
          stderr: hook.stderr.slice(0, 500),
        });
        throw new Error(errMsg);
      }
      this.deps.logger.info?.('[script-runner] pre-run hook passed (exit 0); script proceeds', {
        scheduleId: schedule.id,
        runId: ctx.runId,
        durationMs: hook.durationMs,
        stdout: hook.stdout.slice(0, 200),
      });
    }

    if ((ctx.confirmDispatch && !await ctx.confirmDispatch()) || ctx.canDispatch?.() === false) {
      return skippedInvalidatedProjectFire(schedule, ctx, '') ?? { sessionId: '', deferred: true };
    }
    const movedBeforeSpawn = taskMoveOutcome(schedule);
    if (movedBeforeSpawn) return movedBeforeSpawn;
    if (hasPreRunHook && schedule.targetSessionId) {
      const retiredAfterHook = await this.retireUnavailableOwner(schedule, ctx, 'full');
      if (retiredAfterHook) return retiredAfterHook;
    }
    const granted = new Set(config.capabilities);
    const startedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(config.command, {
        shell: true,
        cwd: effectiveWorkingDir,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildScriptEnv(),
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      throw new Error(`script spawn failed: ${safeError(error).message}`);
    }
    recordScheduledWorktreeChild(worktreeLease, child.pid);
    child.stdin?.on('error', () => {});

    let stdoutBuffer = '';
    let stderr = '';
    let stderrTail = '';
    const collectStderr = (chunk: string): void => {
      stderr = capAppend(stderr, chunk, OUTPUT_CAP);
      stderrTail = (stderrTail + chunk).slice(-1_000);
    };
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let scheduleForceSettle: () => void = () => {};
    let childHasExited = false;
    const killTree = (): void => {
      if (childHasExited) return;
      killProcessTree(child.pid, child, () => scheduleForceSettle());
    };
    let completed: CompleteFrame | null = null;
    let completeReceived = false;
    let pendingComplete: CompleteFrame | null = null;
    let deferredCallFailure: Error | null = null;
    let protocolError: Error | null = null;
    let timedOut = false;
    let inflight = 0;
    const seenIds = new Set<string>();
    const inflightCalls = new Set<Promise<void>>();
    let cutoffReject: ((error: Error) => void) | null = null;
    let peerProtocol: ScriptProtocol | null = null;

    const writeFrame = (frame: Record<string, unknown>): void => {
      if (!child.stdin?.writable) return;
      child.stdin.write(`${JSON.stringify({ protocol: peerProtocol ?? LEGACY_PROTOCOL, ...frame })}\n`);
    };

    const finalizeCompletion = (frame: CompleteFrame): void => {
      completed = frame;
      child.stdin?.end();
    };

    const handleCall = async (frame: CallFrame): Promise<void> => {
      if (completeReceived) {
        protocolError = new Error('script protocol call frame received after complete');
        killTree();
        return;
      }
      if (!frame.id || seenIds.has(frame.id)) {
        protocolError = new Error('script protocol duplicate or empty call id');
        killTree();
        return;
      }
      seenIds.add(frame.id);
      if (inflight >= MAX_INFLIGHT_CALLS) {
        writeFrame({
          type: 'call_result',
          id: frame.id,
          ok: false,
          error: { code: 'TOO_MANY_REQUESTS', message: 'too many in-flight calls' },
        });
        return;
      }
      inflight += 1;
      try {
        const result = await this.deps.broker.call(
          { method: frame.method, params: frame.params ?? {} },
          granted,
          { schedule, runId: ctx.runId },
        );
        const responseResult =
          frame.method === 'host.capabilities' &&
          result !== null &&
          typeof result === 'object' &&
          !Array.isArray(result)
            ? { ...result, protocol: frame.protocol }
            : result;
        writeFrame({ type: 'call_result', id: frame.id, ok: true, result: responseResult });
      } catch (error) {
        const failure = safeError(error);
        if (schedule.targetSessionId && frame.method === 'sessions.dispatch'
          && (!frame.params?.target_session_id || frame.params.target_session_id === schedule.targetSessionId)
          && ['ARCHIVED', 'DELETED', 'NOT_FOUND'].includes(failure.code)) {
          try {
            await this.retireUnavailableOwner(schedule, ctx);
          } catch (pauseError) {
            deferredCallFailure = pauseError instanceof Error ? pauseError : new Error(String(pauseError));
          }
        }
        writeFrame({ type: 'call_result', id: frame.id, ok: false, error: failure });
        if (completeReceived && !deferredCallFailure) {
          deferredCallFailure = error instanceof Error ? error : new Error(safeError(error).message);
        }
      } finally {
        inflight -= 1;
        if (inflight === 0 && pendingComplete) {
          const readyFrame = pendingComplete;
          pendingComplete = null;
          finalizeCompletion(readyFrame);
        }
      }
    };

    const handleLine = (line: string): void => {
      if (!line.trim()) return;
      if (line.length > FRAME_CAP) {
        protocolError = new Error('script protocol frame too large');
        killTree();
        return;
      }
      let frame: ScriptFrame;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          protocolError = new Error(
            'script stdout must contain JSONL protocol frames only; each line must be a complete cindy-script/1 JSON object, and logs belong on stderr',
          );
          killTree();
          return;
        }
        const record = parsed as Record<string, unknown>;
        if (record.protocol !== PROTOCOL && record.protocol !== LEGACY_PROTOCOL) {
          protocolError = new Error(
            `script stdout frame has an unsupported protocol; expected "${PROTOCOL}" or "${LEGACY_PROTOCOL}"`,
          );
          killTree();
          return;
        }
        if (peerProtocol !== null && record.protocol !== peerProtocol) {
          protocolError = new Error('script changed protocol versions within one run');
          killTree();
          return;
        }
        peerProtocol = record.protocol;
        if (record.type === 'call') {
          frame = record as unknown as CallFrame;
        } else if (record.type === 'complete') {
          frame = record as unknown as CompleteFrame;
        } else {
          protocolError = new Error(
            'script stdout frame has an invalid or missing type; expected "call" or "complete"',
          );
          killTree();
          return;
        }
      } catch {
        protocolError = new Error(
          'script stdout must contain JSONL protocol frames only; each line must be valid JSON for a cindy-script/1 frame, and logs belong on stderr',
        );
        killTree();
        return;
      }
      if (frame.type === 'call') {
        const callPromise = handleCall(frame);
        inflightCalls.add(callPromise);
        void callPromise.finally(() => inflightCalls.delete(callPromise));
        return;
      }
      if (frame.type === 'complete') {
        if (completeReceived) {
          protocolError = new Error('script emitted more than one complete frame');
          killTree();
          return;
        }
        completeReceived = true;
        if (inflight > 0) {
          pendingComplete = frame;
          return;
        }
        finalizeCompletion(frame);
        return;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += stdoutDecoder.write(chunk);
      while (true) {
        const newline = stdoutBuffer.indexOf('\n');
        if (newline < 0) break;
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
      }
      if (stdoutBuffer.length > FRAME_CAP) {
        protocolError = new Error('script protocol frame too large');
        killTree();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      collectStderr(stderrDecoder.write(chunk));
    });

    writeFrame({
      type: 'start',
      context: {
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        runId: ctx.runId,
        firedAt: ctx.firedAt,
        workingDir: schedule.workingDir,
        ...(schedule.targetSessionId ? { targetSessionId: schedule.targetSessionId } : {}),
        ...(ctx.webhook ? { webhook: ctx.webhook } : {}),
      },
    });

    const exitPromise = new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
      let settled = false;
      const settle = (value: { code: number | null; spawnError?: string }): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      scheduleForceSettle = () => {
        const timer = setTimeout(
          () => settle({ code: null, spawnError: 'process did not exit after kill' }),
          1_500,
        );
        timer.unref?.();
      };
      child.on('error', (error) => settle({ code: null, spawnError: error.message }));
      child.on('close', (code) => settle({ code }));
    });

    const onAbort = (): void => {
      killTree();
      cutoffReject?.(new Error('script execution aborted'));
    };
    if (ctx.signal.aborted) {
      killTree();
    } else {
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timeoutMs = config.timeoutMs;
    const timer =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree();
            cutoffReject?.(new Error(`script execution timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    const exit = await exitPromise;
    childHasExited = true;
    stdoutBuffer += stdoutDecoder.end();
    collectStderr(stderrDecoder.end());

    const drainInflightCalls = async (): Promise<void> => {
      if (inflightCalls.size === 0) return;
      await new Promise<void>((resolve) => {
        const guard = setTimeout(resolve, POST_EXIT_CALL_SETTLE_TIMEOUT_MS);
        guard.unref?.();
        Promise.all(inflightCalls).then(
          () => {
            clearTimeout(guard);
            resolve();
          },
          () => {
            clearTimeout(guard);
            resolve();
          },
        );
      });
    };

    try {
      const preTerminalError = ctx.signal.aborted
        ? new Error('script execution aborted')
        : protocolError ??
          (timedOut
            ? new Error(`script execution timed out after ${timeoutMs}ms`)
            : exit.spawnError
              ? new Error(`script spawn failed: ${exit.spawnError}`)
              : exit.code !== 0
                ? new Error(`script exited with code ${exit.code}: ${stderrTail}`)
                : null);
      if (preTerminalError) {
        await drainInflightCalls();
        throw preTerminalError;
      }
      if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
      if (inflightCalls.size > 0) {
        await new Promise<void>((resolve, reject) => {
          const guard = setTimeout(
            () =>
              reject(
                new Error(
                  `host call did not settle within ${POST_EXIT_CALL_SETTLE_TIMEOUT_MS}ms after script exit`,
                ),
              ),
            POST_EXIT_CALL_SETTLE_TIMEOUT_MS,
          );
          guard.unref?.();
          const settleWait = (fn: () => void): void => {
            clearTimeout(guard);
            fn();
          };
          cutoffReject = (error) => settleWait(() => reject(error));
          Promise.all(inflightCalls).then(
            () => settleWait(resolve),
            () => settleWait(resolve),
          );
        });
      }
      if (ctx.signal.aborted) throw new Error('script execution aborted');
      if (protocolError) throw protocolError;
      if (timedOut) throw new Error(`script execution timed out after ${timeoutMs}ms`);
    } finally {
      if (timer) clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      cutoffReject = null;
      this.deps.broker.finalizeActiveCalls?.(ctx.runId);
    }
    const failedDeferredCall = deferredCallFailure as Error | null;
    if (failedDeferredCall) {
      throw new Error(
        `script declared completion before a host call it made had finished, and that call failed: ${failedDeferredCall.message}`,
      );
    }
    const finished = completed as CompleteFrame | null;
    if (!finished) {
      throw new Error(
        'script exited without a complete frame; it must finish with a cindy-script/1 "complete" frame',
      );
    }

    let primarySessionId = finished.primarySessionId ?? '';
    if (primarySessionId && this.deps.getDb) {
      try {
        const [row] = await this.deps
          .getDb()
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.id, primarySessionId))
          .limit(1);
        if (!row) {
          this.deps.logger.warn?.('[script-runner] script reported an unknown primarySessionId; dropping it', {
            scheduleId: schedule.id,
            runId: ctx.runId,
            primarySessionId,
          });
          primarySessionId = '';
        }
      } catch (err) {
        this.deps.logger.warn?.('[script-runner] primarySessionId validation failed; dropping it', err);
        primarySessionId = '';
      }
    }

    if (primarySessionId) {
      try {
        await ctx.onSessionBound?.(primarySessionId);
      } catch (err) {
        this.deps.logger.warn?.('[script-runner] onSessionBound failed (non-fatal)', err);
      }
    }

    this.deps.logger.info?.('[script-runner] script completed', {
      scheduleId: schedule.id,
      runId: ctx.runId,
      durationMs: Date.now() - startedAt,
      stderr: stderr.slice(0, 500),
    });
    const result: FireResult = {
      sessionId: primarySessionId,
      resultText: finished.resultText?.slice(0, RESULT_CAP),
    };
    if (this.deps.notifier) {
      const finalRun: ScheduleRun = {
        id: ctx.runId,
        scheduleId: schedule.id,
        sessionId: result.sessionId || undefined,
        firedAt: ctx.firedAt,
        finishedAt: Date.now(),
        status: 'success',
        resultText: result.resultText,
      };
      try {
        await this.deps.notifier.notify(schedule, finalRun);
      } catch (err) {
        this.deps.logger.warn?.('script notifier.notify threw (should not happen)', err);
      }
    }
    return result;
    } finally {
      await releaseScheduledWorktreeLease(worktreeLease, this.deps.logger);
    }
  }

  private async notifyFailure(
    schedule: Schedule,
    ctx: FireContext,
    errMsg: string,
    preRunHookResult?: ScheduleRun['preRunHookResult'],
  ): Promise<void> {
    if (!this.deps.notifier) return;
    const fauxRun: ScheduleRun = {
      id: ctx.runId,
      scheduleId: schedule.id,
      firedAt: ctx.firedAt,
      finishedAt: Date.now(),
      status: 'failed',
      errorMsg: errMsg,
      ...(preRunHookResult ? { preRunHookResult } : {}),
    };
    try {
      await this.deps.notifier.notify(schedule, fauxRun);
    } catch {
    }
  }
}
