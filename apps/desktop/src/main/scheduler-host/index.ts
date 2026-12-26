import { primaryHostTargetIsRemote, withPluginAutomationHost } from './pluginAutomationHostGuard.js';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';
import { Scheduler, type Logger, type FireContext, type PreRunPluginConfig, type Schedule, type ScheduleRunner, type SchedulerOptions, type Notifier } from '@cindy/maker-scheduler';
import { isGitlabMrTriggerUrl, isGithubPrTriggerUrl } from '@cindy/maker-scheduler/pr-trigger';
import type { Maker } from '@cindy/maker-core';
import type { GhostControlPointResult, GhostScheduleRunPointData } from '../../shared/ghost.js';
import type { DiagnosePreRunHookFailure } from './pre-run-hook-diagnosis';
import type { PluginSkillProjectionRemapTarget } from './hookCommandCore';
import { schedules, sessions } from '../localDb/schema.js';
import { isReviewSessionSource } from '../../shared/sessionSource.js';
import { dbToMakerEngineKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { assertScheduledCompanionModelSupported, assertScheduledHarnessSupported } from '../maker-ipc/scheduledModelSelection';
import { isDisallowedPluginEngineDeviceId } from '../maker-ipc/pluginEngineSessionAdmission';
import { effectiveScheduledTargetModel } from '../../shared/scheduledCompanionModel';
import type { DrizzleScheduleStorage, SchedulerDrizzleDb } from './storage';
import { ProjectAutomationLoader } from './project-automation-loader';
import type { TeammateProjectState } from './ownTeammateProject';
import type { MakerScheduleRunner, SchedulerQueueDeps } from './runner';
import type { ScriptScheduleRunner } from './script-runner';
import { setSilencedRunProbe } from './silent-output';
import { deliverForcedFailureNotification, deliverScheduleRunNotification } from './forcedFailureRun';
import { screenScheduleRun } from '../cindy-brain/scheduleControlPointGate.js';
import { withScheduleLock } from './scheduleLock';
import { endMergedPrFollow } from './prFollowEnd';
import { runSchedulerStartup } from './scheduler-startup-lifecycle';
import { SchedulerProcessScope } from './proc-util';
import { ScheduleProcessScopes } from './schedule-process-scopes';

export interface SchedulerHostStartDeps {
  refreshSchedulePr?(url: string, schedule?: Schedule): Promise<number | null>;
  readPrMergedAt?(url: string): Promise<number | null>;
  readCachedPrMergedAt?(url: string): Promise<number | null>;
  maker: Maker;
  getDb: () => SchedulerDrizzleDb;
  logger: Logger;
  beforeDispatchUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onUndispatchedUserTurn?: (sessionId: string) => void;
  screenControlPoint?: (
    point: 'will-schedule-run',
    data: GhostScheduleRunPointData,
    target: PreRunPluginConfig,
  ) => Promise<GhostControlPointResult>;
  onPluginControlApplied?: Parameters<typeof screenScheduleRun>[4];
  resolvePreRunPlugin?: (pluginId: string) => string;
  diagnosePreRunHookFailure?: DiagnosePreRunHookFailure;
  resolvePluginSkillProjection?: () => PluginSkillProjectionRemapTarget | undefined;
}

export interface SchedulerHostRuntime<Deps extends SchedulerHostStartDeps> {
  createStorage(getDb: () => SchedulerDrizzleDb): DrizzleScheduleStorage;
  createRunners(deps: Deps, storage: DrizzleScheduleStorage): {
    notifier: Notifier;
    promptRunner: MakerScheduleRunner;
    scriptRunner: Pick<ScriptScheduleRunner, 'attachScheduler' | 'fire'>;
  };
  isPassive(): boolean;
  dialogueWorkspaceRoots(): string[];
  onStarted(scheduler: Scheduler, deps: Deps, passive: boolean): void;
  wrapRunner?(runner: ScheduleRunner): ScheduleRunner;
  ensureResidentExecutor?: ScheduleRunner['ensureResidentExecutor'];
  releaseResidentExecutor?: ScheduleRunner['releaseResidentExecutor'];
  refreshResidentSchedule?: ScheduleRunner['refreshResidentSchedule'];
  wrapInterruptedRunner?(runner: ScheduleRunner): ScheduleRunner;
  automationAccount?: Parameters<typeof withPluginAutomationHost>[1];
  captureFireContext?: () => () => void;
  createBackgroundInterval?: SchedulerOptions['createBackgroundInterval'];
  runInBackground: NonNullable<SchedulerOptions['runInBackground']>;
  canTick?: SchedulerOptions['canTick'];
  didSystemSuspendSince?: SchedulerOptions['didSystemSuspendSince'];
  assertScheduleAvailable?: (schedule: Schedule) => void;
  assertMutationAdmitted?: () => void;
  noteMutationCommitted?: () => void;
  validateScheduleModel?: (schedule: Schedule) => Promise<void>;
  modelGroupExists?: (groupId: string) => boolean;
  beforeAutomaticTimers?: (active: Iterable<Schedule>, deps: Deps) => Promise<void>;
  canManageAutomaticSchedule?: (schedule: Schedule) => boolean;
  projectAutomations?: boolean | 'explicit';
  getTeammateProjectState?(workingDir: string): Promise<TeammateProjectState | null>;
  supportsProjectDesktopNotification?: boolean;
  validateProjectSchedule?: ConstructorParameters<typeof ProjectAutomationLoader>[0]['validateSchedule'];
  touchUserSendInDb?: (sessionId: string, atMs?: number) => Promise<void>;
  beforeReset(): Promise<void>;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export interface DynamicConcurrencyInput {
  totalMemBytes?: number;
  freeMemBytes?: number;
  cpuCount?: number;
  platform?: NodeJS.Platform;
  envOverride?: string;
}

export function computeDynamicMaxConcurrentRuns(input?: DynamicConcurrencyInput): number {
  const overrideRaw = input?.envOverride ?? process.env.CINDY_MAX_CONCURRENT_RUNS;
  if (overrideRaw !== undefined && overrideRaw.trim() !== '') {
    const parsed = Number(overrideRaw.trim());
    if (Number.isInteger(parsed) && parsed >= 1) {
      return Math.min(64, parsed);
    }
  }
  const totalMem = input?.totalMemBytes ?? os.totalmem();
  const freeMem = input?.freeMemBytes ?? os.freemem();
  const cpuCount = input?.cpuCount ?? Math.max(1, os.cpus().length);
  const platform = input?.platform ?? process.platform;
  const totalGb = totalMem / GIB;
  const memCap = totalGb >= 64 ? 20 : totalGb >= 32 ? 14 : totalGb >= 24 ? 12 : 8;
  const cpuCap = Math.max(8, Math.min(24, cpuCount * 2));
  let limit = Math.max(8, Math.min(24, memCap, cpuCap));
  const severeLowMem = totalMem > 0 && freeMem < 256 * MIB && freeMem / totalMem < 0.01;
  const softLowMem = platform !== 'darwin' && totalMem > 0 && freeMem < GIB && freeMem / totalMem < 0.05;
  if (severeLowMem || softLowMem) {
    limit = Math.max(4, Math.floor(limit / 2));
  }
  return limit;
}

export function createSchedulerHost<Deps extends SchedulerHostStartDeps>(runtime: SchedulerHostRuntime<Deps>) {
  let _scheduler: Scheduler | null = null;
  let _promptRunner: MakerScheduleRunner | null = null;
  let _storage: DrizzleScheduleStorage | null = null;
  let _loader: ProjectAutomationLoader | null = null;
  let _startupGeneration = 0;
  let _startupPromise: Promise<Scheduler> | null = null;
  let resetPromise: Promise<void> | null = null;
  let processScope: SchedulerProcessScope | null = null;
  let scheduleProcessScopes: ScheduleProcessScopes | null = null;
  const retiredScopes = new Set<SchedulerProcessScope>();

  function startScheduler(deps: Deps): Promise<Scheduler> {
    if (resetPromise) return Promise.reject(new Error('Scheduler reset is in progress'));
    if ([...retiredScopes].some(scope => scope.hasChildren)) {
      return Promise.reject(new Error('Scheduler process release was not confirmed'));
    }
    if (_scheduler) return Promise.resolve(_scheduler);
    if (_startupPromise) return _startupPromise;
    const startup = startSchedulerInternal(deps).catch(async error => {
      const failedScope = processScope;
      const failedScheduler = _scheduler;
      _scheduler = null;
      _promptRunner = null;
      _storage = null;
      _loader = null;
      setSilencedRunProbe(null);
      if (failedScope) {
        retiredScopes.add(failedScope);
        await failedScope.shutdown();
        if (!failedScope.hasChildren) retiredScopes.delete(failedScope);
      }
      if (failedScheduler) await failedScheduler.stop().catch(() => {});
      throw error;
    });
    _startupPromise = startup;
    void startup.finally(() => {
      if (_startupPromise === startup) _startupPromise = null;
    }).catch(() => {});
    return startup;
  }

  async function startSchedulerInternal(deps: Deps): Promise<Scheduler> {
    const startupGeneration = _startupGeneration;
    const scope = new SchedulerProcessScope(retired => retiredScopes.add(retired));
    processScope = scope;
    const runScopes = new ScheduleProcessScopes(scope);
    scheduleProcessScopes = runScopes;

    const storage = runtime.createStorage(deps.getDb);
    _storage = storage;
    const { notifier, promptRunner, scriptRunner } = runtime.createRunners(deps, storage);
    const notifyPluginStop = async (schedule: Schedule, ctx: FireContext, errorMsg: string) => {
      if (_scheduler?.isRunAbandoned(ctx.runId)) return;
      ctx.onRunnerNotified?.('failure');
      const now = Date.now();
      await deliverScheduleRunNotification({
        schedule,
        run: {
          id: ctx.runId,
          scheduleId: schedule.id,
          firedAt: ctx.firedAt,
          finishedAt: now,
          status: 'failed',
          errorMsg,
        },
        now,
        notifier,
        touchUserSendInDb: runtime.touchUserSendInDb,
        logger: deps.logger,
        logTag: '[scheduler-host] touchUserSend on plugin stop failed',
        swallowNotifyError: true,
      });
    };
    const baseRunner: ScheduleRunner = {
      fire: (schedule, ctx) => {
        ctx.signal.throwIfAborted();
        return runScopes.run(schedule.id, ctx.runId, () => withScheduleLock(schedule.id, ctx.signal, async () => {
          ctx.assertFireContext?.();
          runtime.assertScheduleAvailable?.(schedule);
          const trigger = schedule.prTrigger;
          const reconciliation = ctx.timed && trigger &&
            (isGitlabMrTriggerUrl(trigger.url) || trigger.change !== 'any' || !schedule.preRunHook);
          let refreshedMergedAt: number | null = null;
          const reconciliationStartedAt = reconciliation ? Date.now() : 0;
          if (reconciliation) {
            try {
              if (!deps.refreshSchedulePr) throw new Error('PR status lookup is unavailable on this host');
              refreshedMergedAt = await deps.refreshSchedulePr(trigger.url, schedule);
            } catch (error) {
              if (!ctx.signal.aborted) {
                await ctx.onPreRunHookCompleted?.({
                  status: 'failed',
                  decision: 'block',
                  checkSource: 'pr-status',
                  exitCode: null,
                  durationMs: Math.max(0, Date.now() - reconciliationStartedAt),
                  stdout: '',
                  stderr: '',
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  timedOut: false,
                  aborted: false,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              throw error;
            }
          }
          const readPrMergedAt = deps.readPrMergedAt;
          const isPrStatusWatch = ctx.trigger?.source === 'pr-status';
          const readMergedForEnd =
            ctx.timed && (reconciliation || readPrMergedAt)
              ? (url: string) =>
                  reconciliation && url === trigger?.url
                    ? Promise.resolve(refreshedMergedAt)
                    : (readPrMergedAt?.(url).catch(() => null) ?? Promise.resolve(null))
              : isPrStatusWatch && deps.readCachedPrMergedAt
                ? (url: string) => deps.readCachedPrMergedAt!(url).catch(() => null)
                : null;
          if (readMergedForEnd) {
            const ended = await endMergedPrFollow(schedule, {
              readPrMergedAt: readMergedForEnd,
              hasSuccessfulRunSince: (id, since) => storage.hasSuccessfulRunSince(id, since),
              get: (id) => storage.get(id),
              expire: (id, expireAt, expected) => {
                ctx.signal.throwIfAborted();
                ctx.assertFireContext?.();
                return storage.update(id, { expireAt }, expected, 'pr-follow-expiry');
              },
            });
            if (ended) {
              deps.logger.info?.('[scheduler-host] PR follow-up ended after merge', { scheduleId: schedule.id, runId: ctx.runId });
              return { sessionId: '', skipped: true, resultText: ended, preRunCheckSucceeded: true };
            }
            ctx.assertFireContext?.();
          }
          if (reconciliation) {
            const hasPreRunHook = Boolean(schedule.preRunHook?.command.trim());
            await ctx.onPreRunHookCompleted?.({
              status: 'skipped',
              decision: 'skip',
              checkSource: 'pr-status',
              exitCode: null,
              durationMs: Math.max(0, Date.now() - reconciliationStartedAt),
              checkSucceeded: true,
              stdout: '',
              stderr: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              timedOut: false,
              aborted: false,
            });
            return {
              sessionId: '', skipped: true,
              preRunCheckSucceeded: true,
              ...(hasPreRunHook && isGithubPrTriggerUrl(trigger.url) && trigger.change !== 'any'
                ? { resultText: '[PR_HOOK_STATUS_ONLY] Scheduled round checked PR status only; the pre-run hook was not executed. The hook runs when the selected PR change occurs. Set the trigger to any to run the hook every scheduled round.' }
                : {}),
            };
          }
          const stopped = deps.screenControlPoint
            ? await screenScheduleRun(deps.screenControlPoint, schedule, ctx,
              (errorMsg) => notifyPluginStop(schedule, ctx, errorMsg), deps.onPluginControlApplied)
            : null;
          ctx.assertFireContext?.();
          if (stopped) return stopped;
          return schedule.executionMode === 'script'
            ? scriptRunner.fire(schedule, ctx)
            : promptRunner.fire(schedule, ctx);
        }));
      },
    };
    const hookedBase: ScheduleRunner = {
      ...baseRunner,
      ...(runtime.ensureResidentExecutor ? { ensureResidentExecutor: runtime.ensureResidentExecutor } : {}),
      ...(runtime.releaseResidentExecutor ? { releaseResidentExecutor: runtime.releaseResidentExecutor } : {}),
      ...(runtime.refreshResidentSchedule ? { refreshResidentSchedule: runtime.refreshResidentSchedule } : {}),
    };
    const primaryGuard = withPluginAutomationHost(hookedBase, runtime.automationAccount);
    const runner = runtime.wrapRunner ? runtime.wrapRunner(primaryGuard) : primaryGuard;

    const passive = runtime.isPassive();

    const scheduler = new Scheduler({
      storage,
      runner,
      residentDeliveryOwner: 'runner',
      getMaxConcurrentRuns: () => computeDynamicMaxConcurrentRuns(),
      captureFireContext: runtime.captureFireContext,
      createBackgroundInterval: runtime.createBackgroundInterval,
      runInBackground: (work) => runtime.runInBackground(work),
      canTick: runtime.canTick,
      didSystemSuspendSince: runtime.didSystemSuspendSince,
      assertScheduleAvailable: runtime.assertScheduleAvailable,
      assertMutationAdmitted: runtime.assertMutationAdmitted,
      releaseScheduleProcesses: (id, exempt) => runScopes.release(id, exempt),
      noteMutationCommitted: runtime.noteMutationCommitted,
      beforeAutomaticTimers: runtime.beforeAutomaticTimers && (active => runtime.beforeAutomaticTimers!(active, deps)),
      canManageAutomaticSchedule: runtime.canManageAutomaticSchedule,
      logger: deps.logger,
      passive,
      instanceId: `${process.pid}:${randomUUID()}`,
      processId: process.pid,
      resolvePreRunPlugin: deps.resolvePreRunPlugin,
      async validateModelSelection(schedule, previous) {
        if (runtime.validateScheduleModel) await runtime.validateScheduleModel(schedule);
        return promptRunner.validateModelSelection(schedule, previous);
      },
      isManagedWorkspaceDir: (dir) => {
        return runtime.dialogueWorkspaceRoots().some((root) => {
          const rel = path.relative(root, dir);
          return !rel.startsWith('..') && !path.isAbsolute(rel);
        });
      },
      validateTargetSession: async (targetSessionId, _operation, selection) => {
        const [row] = await deps
          .getDb()
          .select({ source: sessions.source, agentKind: sessions.agentKind,
            providerId: sessions.providerId, status: sessions.status,
            agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId,
            orcaRole: sessions.orcaRole, orcaRemoteLead: sessions.orcaRemoteLead })
          .from(sessions)
          .where(eq(sessions.id, targetSessionId))
          .limit(1);
        if (primaryHostTargetIsRemote(selection, row)) {
          throw new Error('The persistent task must run on the selected automation computer.');
        }
        if (isReviewSessionSource(row?.source)) {
          throw new Error('Review tasks cannot be targets of scheduled automations');
        }
        if (row && row.status !== 'deleted' && selection.modelGroup?.trim()) {
          selection = effectiveScheduledTargetModel(selection, runtime.modelGroupExists?.(selection.modelGroup.trim()) ?? false);
        }
        assertScheduledCompanionModelSupported(row ? { ...row, agentKind: dbToMakerEngineKind(row.agentKind) } : null,
          selection);
        if (selection.modelAgentKind === 'acp') {
          if (row?.remoteHostId) {
            throw new Error('SSH automation targets must keep their current Harness');
          }
          if (isDisallowedPluginEngineDeviceId(selection.modelAgentDeviceId)) {
            throw new Error('This plugin engine location cannot be used for scheduled tasks');
          }
        }
        if (isPluginEngineKind(row?.agentKind)) {
          if (row?.remoteHostId) {
            throw new Error('SSH automation targets must keep their current Harness');
          }
          if (isDisallowedPluginEngineDeviceId(row?.agentDeviceId)) {
            throw new Error('This plugin engine task location cannot be used for scheduled tasks');
          }
          if (!(selection.modelAgentKind && selection.model?.trim())
            && (selection.modelAgentKind || selection.model?.trim() || selection.providerId?.trim() || selection.effort)) {
            throw new Error('An automation linked to a plugin engine task uses the task\'s own model; save it without choosing a model');
          }
        }
        assertScheduledHarnessSupported(row ? {
          ...row, agentKind: dbToMakerEngineKind(row.agentKind),
        } : null, selection.modelAgentKind, selection.modelAgentDeviceId === undefined
          ? undefined : selection.modelAgentDeviceId || null, selection.providerId);
      },
      notifyForcedFailure: async ({ scheduleId, runId, errorMsg, autoPaused }) => {
        const schedule = await storage.get(scheduleId);
        if (!schedule) return;
        const run = (await storage.listRuns(scheduleId, 20)).find((r) => r.id === runId);
        await deliverForcedFailureNotification({
          schedule,
          runId,
          errorMsg,
          run,
          ...(autoPaused ? { autoPaused: true } : {}),
          now: Date.now(),
          notifier,
          touchUserSendInDb: runtime.touchUserSendInDb,
          logger: deps.logger,
        });
      },
    });
    const loader = runtime.projectAutomations === false ? null : new ProjectAutomationLoader({
      scheduler,
      storage,
      getDb: deps.getDb,
      logger: deps.logger,
      ...(runtime.getTeammateProjectState ? { getTeammateProjectState: runtime.getTeammateProjectState } : {}),
      supportsDesktopNotification: runtime.supportsProjectDesktopNotification,
      validateSchedule: runtime.validateProjectSchedule,
    });
    promptRunner.attachScheduler(scheduler);
    scriptRunner.attachScheduler(scheduler);

    await runSchedulerStartup(startupGeneration, () => _startupGeneration, {
      create: () => scheduler,
      afterStart: async () => {
        try {
          const orphans = await storage.deleteOrphanRuns();
          if (orphans > 0) deps.logger.info?.(`[scheduler-host] cleaned ${orphans} orphan run(s)`);
        } catch (err) {
          deps.logger.warn?.(`[scheduler-host] deleteOrphanRuns failed (non-fatal): ${String(err)}`);
        }
      },
    });
    _scheduler = scheduler;
    _promptRunner = promptRunner;
    setSilencedRunProbe((runId) => scheduler.isRunSilenced(runId));
    _loader = loader;
    runtime.onStarted(scheduler, deps, passive);
    deps.logger.info?.(`[scheduler-host] started${passive ? ' (passive: auto-fire disabled)' : ''}`);
    if (runtime.projectAutomations !== 'explicit') void loader?.reconcileAll().catch((err) => {
      deps.logger.warn?.(
        `[project-automation] reconcileAll failed (non-fatal): ${String(err)}`,
      );
    });
    return scheduler;
  }

  async function resumeInterruptedScheduleRun(
    sessionId: string,
    enqueuePrompt: SchedulerQueueDeps['enqueuePrompt'],
    expectedRunId?: string,
  ) {
    const runner = _promptRunner;
    if (!_scheduler || !runner) return null;
    const runScopes = scheduleProcessScopes!;
    const continuation = withPluginAutomationHost({
      fire: (schedule, ctx) => {
        ctx.signal.throwIfAborted();
        return runScopes.run(schedule.id, ctx.runId, () => runner.fireManualContinuation(schedule, ctx, enqueuePrompt));
      },
    }, runtime.automationAccount);
    return _scheduler.resumeInterruptedRun(sessionId, runtime.wrapInterruptedRunner?.(continuation) ?? continuation, expectedRunId);
  }

  async function canPrecheckBusyPrWatch(schedule: Schedule): Promise<boolean> {
    return await _promptRunner?.canPrecheckBusyPrWatch(schedule) ?? false;
  }

  function getSchedulerIfInitialized(): Scheduler | null {
    return _scheduler;
  }

  function getScheduler(): Scheduler {
    if (!_scheduler) {
      throw new Error('scheduler not started: call startScheduler() first');
    }
    return _scheduler;
  }

  function getScheduleStorage(): DrizzleScheduleStorage {
    if (!_storage) {
      throw new Error('schedule storage not started: call startScheduler() first');
    }
    return _storage;
  }

  function getScheduleStorageIfInitialized(): DrizzleScheduleStorage | null {
    return _storage;
  }

  function getProjectAutomationLoader(): ProjectAutomationLoader {
    if (!_loader) {
      throw new Error('project automation loader not started: call startScheduler() first');
    }
    return _loader;
  }

  function resetScheduler(options?: { interrupted?: boolean }): Promise<void> {
    if (resetPromise) return resetPromise;
    const resetting = Promise.resolve().then(() => resetSchedulerInternal(options));
    resetPromise = resetting;
    void resetting.finally(() => {
      if (resetPromise === resetting) resetPromise = null;
    }).catch(() => {});
    return resetting;
  }

  async function resetSchedulerInternal(options?: { interrupted?: boolean }): Promise<void> {
    _startupGeneration++;
    const stoppingScheduler = _scheduler;
    const stopping = stoppingScheduler?.stop(options);
    if (processScope) retiredScopes.add(processScope);
    const drainingRuns = scheduleProcessScopes?.shutdown();
    const draining = Promise.all([...retiredScopes].map(scope => scope.shutdown()));
    await runtime.beforeReset();
    const pendingStartup = _startupPromise;
    if (pendingStartup) {
      try {
        await pendingStartup;
      } catch {
      }
    }
    setSilencedRunProbe(null);
    await stopping;
    if (_scheduler && _scheduler !== stoppingScheduler) {
      await _scheduler.stop(options);
    }
    await drainingRuns;
    await draining;
    processScope = null;
    scheduleProcessScopes = null;
    _scheduler = null;
    _promptRunner = null;
    _storage = null;
    _loader = null;
    for (const scope of retiredScopes) {
      if (!scope.hasChildren) retiredScopes.delete(scope);
    }
    if (retiredScopes.size) throw new Error('Scheduler process release was not confirmed');
  }
  return { startScheduler, resumeInterruptedScheduleRun, canPrecheckBusyPrWatch, getSchedulerIfInitialized, getScheduler, getScheduleStorage, getScheduleStorageIfInitialized, getProjectAutomationLoader, resetScheduler };
}
