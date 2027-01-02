import { spawn } from 'node:child_process';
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
import { buildSkipResultText, executePreRunHook, formatPreRunHookFailure, formatSpawnCwdError } from './pre-run-hook';
import { buildPreRunHookPayload, isPreRunHookAborted } from './pre-run-hook-protocol.js';
import { remapMissingPluginSkillProjection, type PluginSkillProjectionRemapTarget } from './hookCommandCore';
import { withPreRunHookDiagnosis, type DiagnosePreRunHookFailure } from './pre-run-hook-diagnosis';
import { runPreRunHookWithReport, type OnPreRunHookReport } from './pre-run-hook-report.js';
import { capAppend, ownProcess, assertSchedulerProcessScopeOpen, type ProcessCompletion } from './proc-util';
import { spawnWindowsJobProcess } from './windows-background-process.js';
import { spawnPosixScopedProcess } from './posix-scoped-process.js';
import type { ObservedProcess } from '../utils/process-observation.js';
import {
  SCRIPT_FRAME_CAP,
  SCRIPT_MAX_INFLIGHT_CALLS,
  SCRIPT_PROTOCOL_LEGACY,
  SCRIPT_RESULT_CAP,
  createScriptFrameSession,
  serializeScriptFrame,
  type CallFrame,
  type CompleteFrame,
  type ScriptFrame,
} from './script-protocol';
import { ScriptLineBuffer, trackCall, callFailure } from './script-io';
import { skippedInvalidatedProjectFire } from './fireAdmissionCore';
import type { SchedulerDrizzleDb } from './storage.desktop';
import type { isManagedScheduledTarget, restoreScheduledTarget } from './restore-target.desktop';
import type { ResidentSupervisor } from './resident-supervisor';

const OUTPUT_CAP = 64 * 1024;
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
    context: { schedule: Schedule; runId?: string; generation?: number },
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
  windowsProcessJobAddon?: string;
  posixScopeLauncher?: string;
  residentSupervisor?: Pick<ResidentSupervisor, 'deliver'>;
  onPreRunHookReport?: OnPreRunHookReport;
  isPrWebhookHealthy?: (schedule: Schedule) => boolean;
}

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

type ScriptTargetContext = Pick<FireContext, 'signal' | 'onTargetRestoredFromArchive'> & { runId?: string };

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

  private async retireUnavailableOwner(schedule: Schedule, ctx: ScriptTargetContext, restore = false): Promise<FireResult | null> {
    if (schedule.targetSessionId) {
      if (!this.deps.getDb || !this.deps.scheduler) {
        throw new Error('bound script execution requires session storage and scheduler');
      }
      const [owner] = await this.deps.getDb()
        .select({ status: sessions.status, workingDir: sessions.workingDir, worktreePath: sessions.worktreePath,
          remoteHostId: sessions.remoteHostId, source: sessions.source, orcaRole: sessions.orcaRole,
          orcaRemoteLead: sessions.orcaRemoteLead }).from(sessions)
        .where(eq(sessions.id, schedule.targetSessionId)).limit(1);
      if (!owner || owner.status === 'deleted' || (owner.status === 'archived' && this.targets.isManagedScheduledTarget(owner))) {
        if (ctx.runId !== undefined) {
          await this.deps.scheduler.pause(schedule.id, { exemptRunId: ctx.runId });
        }
        return { sessionId: '', skipped: true,
          resultText: `Script stopped: target session ${owner?.status ?? 'missing'}` };
      }
      const scriptUsesOwnerWorktree =
        !!owner.workingDir &&
        !!schedule.workingDir?.trim() &&
        isSameOrChildPath(schedule.workingDir, owner.workingDir);
      if (restore) {
        await this.targets.restoreScheduledTarget(schedule.targetSessionId, owner, ctx.signal, {
          allowUnrestoredWorktreeFallback: !scriptUsesOwnerWorktree,
          onTargetRestoredFromArchive: ctx.onTargetRestoredFromArchive,
        });
      }
    }

    return null;
  }

  async admitResidentExecutor(schedule: Schedule, ctx: Pick<FireContext, 'signal'>): Promise<FireResult | null> {
    this.validateScriptConfig(schedule);
    return this.admitScriptTarget(schedule, ctx);
  }

  private async admitScriptTarget(schedule: Schedule, ctx: ScriptTargetContext): Promise<FireResult | null> {
    if (!schedule.targetSessionId) return null;
    const moved = taskMoveOutcome(schedule);
    const retired = await this.retireUnavailableOwner(schedule, ctx, !moved);
    return retired ?? moved ?? taskMoveOutcome(schedule);
  }

  private validateScriptConfig(schedule: Schedule) {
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

    return config;
  }

  private async fireInner(
    schedule: Schedule,
    ctx: FireContext,
    hookState: { quietFailure?: boolean; preRunHookResult?: ScheduleRun['preRunHookResult'] },
  ): Promise<FireResult> {
    const config = this.validateScriptConfig(schedule);
    if (schedule.targetSessionId) {
      const blocked = await this.admitScriptTarget(schedule, ctx);
      if (blocked) return blocked;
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
      const webhookHealthy = this.deps.isPrWebhookHealthy?.(schedule) === true;
      const onReport = this.deps.onPreRunHookReport;
      const hook = await withPreRunHookDiagnosis(await runPreRunHookWithReport({
        assertCurrent: ctx.assertFireContext,
        command: effectiveHookCommand,
        timeoutMs: schedule.preRunHook.timeoutMs,
        cwd: schedule.workingDir,
        signal: ctx.signal,
        env: this.deps.hookEnv?.(),
        stdinPayload: buildPreRunHookPayload(schedule, ctx, schedule.workingDir, webhookHealthy),
      }, executePreRunHook, this.deps.logger, onReport && ((report) => onReport(schedule, ctx, report))),
        effectiveHookCommand, this.deps.diagnosePreRunHookFailure);
      const hookOutcome = await ctx.onPreRunHookCompleted?.(hook);
      if (hook.precheckContext && hookOutcome?.precheckFailures !== undefined) {
        hook.precheckContext.failures = hookOutcome.precheckFailures;
      }
      hookState.preRunHookResult = hook;
      if (isPreRunHookAborted(hook, ctx.signal)) {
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
          ...(hook.nextCheckAt !== undefined ? { nextCheckAt: hook.nextCheckAt } : {}),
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

    if (ctx.acquireExecutionSlot && !ctx.acquireExecutionSlot()) {
      return { sessionId: '', deferred: true, deferRetryMs: 15_000, deferReason: 'concurrency-gate' };
    }

    if ((ctx.confirmDispatch && !await ctx.confirmDispatch()) || ctx.canDispatch?.() === false) {
      return skippedInvalidatedProjectFire(schedule, ctx, '') ?? { sessionId: '', deferred: true };
    }
    const movedBeforeSpawn = taskMoveOutcome(schedule);
    if (movedBeforeSpawn) return movedBeforeSpawn;
    if (schedule.lifecycle === 'resident') {
      ctx.assertFireContext?.();
      ctx.signal.throwIfAborted();
      const supervisor = this.deps.residentSupervisor;
      if (!supervisor) throw new Error('resident executor supervisor is not wired');
      const result = await supervisor.deliver(schedule, ctx);
      if (!result.quiet && !result.deferred && !result.skipped) {
        await this.notifySuccess(schedule, ctx, result);
      }
      return result;
    }
    const granted = new Set(config.capabilities);
    const startedAt = Date.now();
    let owner: ReturnType<typeof ownProcess>;
    let child: ObservedProcess;
    try {
      assertSchedulerProcessScopeOpen();
      const env = buildScriptEnv();
      if (process.platform === 'win32') {
        const shell = env.ComSpec || env.COMSPEC || path.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'cmd.exe');
        let handle: ReturnType<typeof spawnWindowsJobProcess> | ReturnType<typeof spawn>;
        try {
          handle = spawnWindowsJobProcess({ file: shell, shellCommand: config.command, cwd: schedule.workingDir, env, addon: this.deps.windowsProcessJobAddon });
        } catch {
          handle = spawn(config.command, { shell: true, cwd: schedule.workingDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env, detached: false });
        }
        child = 'child' in handle ? handle.child : handle;
        owner = ownProcess(handle);
      } else {
        const launcher = this.deps.posixScopeLauncher;
        const handle = launcher && path.isAbsolute(launcher)
          ? spawnPosixScopedProcess({ file: '/bin/sh', args: ['-c', config.command], cwd: schedule.workingDir, env, launcher })
          : spawn(config.command, { shell: true, cwd: schedule.workingDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env, detached: true });
        child = 'child' in handle ? handle.child : handle;
        owner = ownProcess(handle);
      }
    } catch (error) {
      throw new Error(`script spawn failed: ${await formatSpawnCwdError(error, schedule.workingDir, { signal: ctx.signal })}`);
    }
    child.stdin?.on('error', () => {});

    const stdout = new ScriptLineBuffer();
    let stderr = '';
    let stderrTail = '';
    const collectStderr = (chunk: string): void => {
      stderr = capAppend(stderr, chunk, OUTPUT_CAP);
      stderrTail = (stderrTail + chunk).slice(-1_000);
    };
    const stderrDecoder = new StringDecoder('utf8');
    const killTree = (): void => {
      owner.boundCompletion(1_500, () => {});
      void owner.terminate(1_500);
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
    let cutoffAfterExit = false;
    const session = createScriptFrameSession({ mode: 'one-shot' });

    const writeFrame = (frame: Record<string, unknown>): void => {
      if (!child.stdin?.writable) return;
      child.stdin.write(serializeScriptFrame(frame, session.peerProtocol ?? SCRIPT_PROTOCOL_LEGACY));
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
      if (inflight >= SCRIPT_MAX_INFLIGHT_CALLS) {
        writeFrame(callFailure(frame.id, 'TOO_MANY_REQUESTS', 'too many in-flight calls'));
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
        writeFrame(callFailure(frame.id, failure.code, failure.message));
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
      const parsedFrame = session.parse(line);
      if (!parsedFrame.ok) {
        protocolError = parsedFrame.error;
        killTree();
        return;
      }
      const frame: ScriptFrame = parsedFrame.frame;
      if (frame.type === 'call') {
        trackCall(inflightCalls, handleCall(frame));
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

    const onStdout = (chunk: Buffer): void => {
      stdout.write(chunk, handleLine);
      if (stdout.pending.length > SCRIPT_FRAME_CAP) {
        protocolError = new Error('script protocol frame too large');
        killTree();
      }
    };
    const onStderr = (chunk: Buffer): void => {
      collectStderr(stderrDecoder.write(chunk));
    };
    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);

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

    const onAbort = (): void => {
      cutoffAfterExit ||= !!(owner.exit || owner.close);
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
            cutoffAfterExit ||= !!(owner.exit || owner.close);
            killTree();
            cutoffReject?.(new Error(`script execution timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    const diagnosedExit = owner.physicalCompletion.then(async (physical): Promise<ProcessCompletion> => {
      if (physical.kind === 'spawn-failure') {
        return {
          kind: 'error',
          code: null,
          spawnError: await formatSpawnCwdError(physical.error, schedule.workingDir, { signal: ctx.signal }),
        };
      }
      if (process.platform !== 'win32') void owner.terminate(1_500);
      return await owner.drain(1_500) ?? { kind: 'close', code: physical.code, signal: physical.signal };
    });
    const exit = await Promise.race([
      owner.completion.then(result => (result.kind === 'error' ? diagnosedExit : result)),
      diagnosedExit,
    ]);
    if (exit.kind === 'kill-timeout') owner.cleanupStreams();
    child.stdout?.removeListener('data', onStdout);
    child.stderr?.removeListener('data', onStderr);
    stdout.end();
    collectStderr(stderrDecoder.end());

    const drainInflightCalls = async (terminalFailure: boolean): Promise<void> => {
      if (inflightCalls.size === 0) return;
      if (terminalFailure && cutoffAfterExit) return;
      await new Promise<void>((resolve, reject) => {
        const settleWait = (fn: () => void): void => {
          clearTimeout(guard);
          fn();
        };
        const guard = setTimeout(() => {
          if (terminalFailure) resolve();
          else reject(new Error(
            `host call did not settle within ${POST_EXIT_CALL_SETTLE_TIMEOUT_MS}ms after script exit`,
          ));
        }, POST_EXIT_CALL_SETTLE_TIMEOUT_MS);
        guard.unref?.();
        cutoffReject = (error) => settleWait(() => terminalFailure ? resolve() : reject(error));
        const settled = () => settleWait(resolve);
        void Promise.all(inflightCalls).then(settled, settled);
      });
    };

    const timeoutMessage = `script execution timed out after ${timeoutMs}ms` +
      (exit.kind === 'kill-timeout' ? '; process termination unconfirmed' : '');
    let runnerFinished = false;
    let ownershipReleased = false;
    const cleanupCancellation = () => {
      if (!runnerFinished || !ownershipReleased) return;
      if (timer) clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
    };
    void owner.ownershipReleased.then(() => { ownershipReleased = true; cleanupCancellation(); });
    try {
      const preTerminalError = ctx.signal.aborted
        ? new Error('script execution aborted')
        : protocolError ??
          (timedOut
            ? new Error(timeoutMessage)
            : exit.kind === 'error'
              ? new Error(`script spawn failed: ${exit.spawnError}`)
              : exit.kind === 'kill-timeout'
                ? new Error('script termination unconfirmed: process did not exit after kill')
                : exit.code !== 0
                  ? new Error(exit.signal ? `script terminated by signal ${exit.signal}: ${stderrTail}` : `script exited with code ${exit.code}: ${stderrTail}`)
                  : null);
      if (preTerminalError) {
        await drainInflightCalls(true);
        throw preTerminalError;
      }
      if (stdout.pending.trim()) handleLine(stdout.pending);
      await drainInflightCalls(false);
      if (ctx.signal.aborted) throw new Error('script execution aborted');
      if (protocolError) throw protocolError;
      if (timedOut) throw new Error(timeoutMessage);
    } finally {
      runnerFinished = true;
      cleanupCancellation();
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
      resultText: finished.resultText?.slice(0, SCRIPT_RESULT_CAP),
    };
    await this.notifySuccess(schedule, ctx, result);
    return result;
  }

  private async notifySuccess(schedule: Schedule, ctx: FireContext, result: FireResult): Promise<void> {
    if (!this.deps.notifier) return;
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
    await this.deps.notifier.notify(schedule, fauxRun).catch(() => undefined);
  }
}
