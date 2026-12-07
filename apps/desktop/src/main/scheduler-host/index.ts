import { primaryHostTargetIsRemote, withPluginAutomationHost } from './pluginAutomationHostGuard.js';
/** Shared scheduler startup, target validation, locking and account-bound teardown. */
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';
import { Scheduler, type Logger, type FireContext, type PreRunPluginConfig, type Schedule, type ScheduleRunner, type SchedulerOptions, type Notifier } from '@cindy/maker-scheduler';
import { isGitlabMrTriggerUrl } from '@cindy/maker-scheduler/pr-trigger';
import type { Maker } from '@cindy/maker-core';
import type { GhostControlPointResult, GhostScheduleRunPointData } from '../../shared/ghost.js';
import type { DiagnosePreRunHookFailure } from './pre-run-hook-diagnosis';
import type { PluginSkillProjectionRemapTarget } from './hookCommandCore';
import { schedules, sessions } from '../localDb/schema.js';
import { isReviewSessionSource } from '../../shared/sessionSource.js';
import { dbToMakerEngineKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { assertScheduledHarnessSupported } from '../maker-ipc/scheduledModelSelection';
import { isDisallowedPluginEngineDeviceId } from '../maker-ipc/pluginEngineSessionAdmission';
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

export interface SchedulerHostStartDeps {
  /** Reconcile a timed PR check through this host’s status observer. */
  refreshSchedulePr?(url: string, schedule?: Schedule): Promise<number | null>;
  /** Merge time of a followed PR/MR from the shared status cache; null while open or unknown. */
  readPrMergedAt?(url: string): Promise<number | null>;
  /** Zero-network cache-only merge time check used to retire already-merged PR watch wakeups. */
  readCachedPrMergedAt?(url: string): Promise<number | null>;
  maker: Maker;
  getDb: () => SchedulerDrizzleDb;
  logger: Logger;
  beforeDispatchUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onUndispatchedUserTurn?: (sessionId: string) => void;
  /** 插件控制节点 will-schedule-run：任务选了插件前置检查时，每次执行前(不含恢复中断的续跑)询问它。 */
  screenControlPoint?: (
    point: 'will-schedule-run',
    data: GhostScheduleRunPointData,
    target: PreRunPluginConfig,
  ) => Promise<GhostControlPointResult>;
  onPluginControlApplied?: Parameters<typeof screenScheduleRun>[4];
  /** 保存插件前置检查时把插件解析为实例 id;插件不可选时抛错。 */
  resolvePreRunPlugin?: (pluginId: string) => string;
  /** 检查脚本失败时识别「所属插件未安装或未启用」，让失败提示能指向安装。 */
  diagnosePreRunHookFailure?: DiagnosePreRunHookFailure;
  /** 当前 owner 的插件技能投影目标（目录 + 已确认实例注册表查找）；用于按同 owner 与已确认逻辑身份重映射跨实例缺失的插件技能 hook 路径。 */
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
  /** Wraps the runner, e.g. to skip a teammate project's automations on a computer it was handed away from. */
  wrapRunner?(runner: ScheduleRunner): ScheduleRunner;
  wrapInterruptedRunner?(runner: ScheduleRunner): ScheduleRunner;
  automationAccount?: Parameters<typeof withPluginAutomationHost>[1];
  captureFireContext?: () => () => void;
  createBackgroundInterval?: SchedulerOptions['createBackgroundInterval'];
  canTick?: () => boolean;
  assertScheduleAvailable?: (schedule: Schedule) => void;
  /**
   * Host-only: admission re-check before pause/delete persists or cancels
   * anything (a withdrawn or held request must stop nothing).
   */
  assertMutationAdmitted?: () => void;
  /** Host-only: the paused decision is durable; the caller may now disconnect. */
  noteMutationCommitted?: () => void;
  validateScheduleModel?: (schedule: Schedule) => Promise<void>;
  beforeAutomaticTimers?: (active: Iterable<Schedule>, deps: Deps) => Promise<void>;
  canManageAutomaticSchedule?: (schedule: Schedule) => boolean;
  projectAutomations?: boolean | 'explicit';
  /** Existing teammate projects sync directly; deleted ones cannot be recreated by late writes. */
  getTeammateProjectState?(workingDir: string): Promise<TeammateProjectState | null>;
  supportsProjectDesktopNotification?: boolean;
  validateProjectSchedule?: ConstructorParameters<typeof ProjectAutomationLoader>[0]['validateSchedule'];
  /** Advances task activity & wakes snooze on host-level failure notifications (plugin stops and stall-guard forced failures). */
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

/**
 * Hardware-aware concurrency limit for heavy Agent runs (8–24).
 * Lightweight `preRunHook` checks run in a separate 24-slot precheck pool so
 * Agent concurrency strictly tracks real CPU/RAM headroom without starving PR gates.
 */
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
  // Extreme OOM backpressure: macOS `os.freemem()` excludes reclaimable file cache,
  // so only throttle macOS on severe cliffs (<256 MiB & <1% free); Linux/Windows use <1 GiB & <5%.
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
  // Reset increments this before awaiting stop(). A start that was already
  // blocked in scheduler.start() must not publish its stale instance after the
  // account boundary has moved on.
  let _startupGeneration = 0;
  // resetScheduler must wait for the old account's complete startup operation,
  // not only fence its eventual publication.
  let _startupPromise: Promise<Scheduler> | null = null;

  function startScheduler(deps: Deps): Promise<Scheduler> {
    if (_scheduler) return Promise.resolve(_scheduler);
    if (_startupPromise) return _startupPromise;
    const startup = startSchedulerInternal(deps);
    _startupPromise = startup;
    void startup.finally(() => {
      if (_startupPromise === startup) _startupPromise = null;
    }).catch(() => {});
    return startup;
  }

  async function startSchedulerInternal(deps: Deps): Promise<Scheduler> {
    const startupGeneration = _startupGeneration;

    const storage = runtime.createStorage(deps.getDb);
    _storage = storage;
    const { notifier, promptRunner, scriptRunner } = runtime.createRunners(deps, storage);
    // 与检查脚本拦下时同一条失败通知：先认领，避免卡死守卫再投第二条；同时按统一口径补记活动时间。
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
      fire: (schedule, ctx) =>
        withScheduleLock(schedule.id, ctx.signal, async () => {
          ctx.assertFireContext?.();
          runtime.assertScheduleAvailable?.(schedule);
          // Reconciliation and the merge decision share the same fresh response.
          // GitHub follow scripts with an 'any' trigger still run their own gate.
          const trigger = schedule.prTrigger;
          const reconciliation = ctx.timed && trigger &&
            (isGitlabMrTriggerUrl(trigger.url) || trigger.change !== 'any' || !schedule.preRunHook);
          let refreshedMergedAt: number | null = null;
          if (reconciliation) {
            if (!deps.refreshSchedulePr) throw new Error('PR status lookup is unavailable on this host');
            refreshedMergedAt = await deps.refreshSchedulePr(trigger.url, schedule);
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
              return { sessionId: '', skipped: true, resultText: ended };
            }
            ctx.assertFireContext?.();
          }
          if (reconciliation) return { sessionId: '', skipped: true };
          // 所有定时任务(Agent / 脚本)的唯一入口：插件前置检查放在检查脚本、建任务之前。
          const stopped = deps.screenControlPoint
            ? await screenScheduleRun(deps.screenControlPoint, schedule, ctx,
              (errorMsg) => notifyPluginStop(schedule, ctx, errorMsg), deps.onPluginControlApplied)
            : null;
          ctx.assertFireContext?.();
          if (stopped) return stopped;
          return schedule.executionMode === 'script'
            ? scriptRunner.fire(schedule, ctx)
            : promptRunner.fire(schedule, ctx);
        }),
    };
    const primaryGuard = withPluginAutomationHost(baseRunner, runtime.automationAccount);
    const runner = runtime.wrapRunner ? runtime.wrapRunner(primaryGuard) : primaryGuard;

    // 双开让位开关:同一台机器同时跑 dev + release(共用同一 userData/DB)时,
    // 给其中一个实例(通常 dev)设 XDT_SCHEDULER_PASSIVE=1 → 本实例不参与自动触发
    // (不 tick、不把另一实例 in-flight 的 run 误标 interrupted),定时任务全交对方跑;
    // 本实例的任务管理 UI / MCP / 手动"立即运行"不受影响。正常单开不要设。
    // 仅 dev 生效:packaged 版本无条件忽略(与 devCliFlags 的 --passive 同一语义)——
    // 否则用户 shell 里残留的全局 env 会让正式版静默停摆所有定时任务。
    // 不设时 claimDueFire 的 DB 级 CAS 兜底去重,但有已知窄窗口:一实例 start() 归一
    // 无法区分"崩溃残留的空 nextFireAt"和"另一实例 in-flight 的认领",长 run 期间对方
    // 重启可能并发跑一次(根治需 claim 租约字段,follow-up)——双开期间优先用本开关。
    const passive = runtime.isPassive();

    const scheduler = new Scheduler({
      storage,
      runner,
      getMaxConcurrentRuns: () => computeDynamicMaxConcurrentRuns(),
      captureFireContext: runtime.captureFireContext,
      createBackgroundInterval: runtime.createBackgroundInterval,
      canTick: runtime.canTick,
      assertScheduleAvailable: runtime.assertScheduleAvailable,
      assertMutationAdmitted: runtime.assertMutationAdmitted,
      noteMutationCommitted: runtime.noteMutationCommitted,
      beforeAutomaticTimers: runtime.beforeAutomaticTimers && (active => runtime.beforeAutomaticTimers!(active, deps)),
      canManageAutomaticSchedule: runtime.canManageAutomaticSchedule,
      logger: deps.logger,
      passive,
      instanceId: `${process.pid}:${randomUUID()}`,
      processId: process.pid,
      // 对话工作区根目录(userData/dialogues)下的路径都是 app 内部分配的会话 cwd。
      // agent 在对话里建任务时常把自己的 cwd 当 workingDir 传入 —— 引擎据此归一成
      // 对话任务,避免任务/会话错误归入项目分组。path.relative 同时兼容两端分隔符。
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
      // Review sessions are host-owned read-only tasks, not normal unattended
      // automation targets. Re-read their durable source for CRUD and every fire
      // so renderer filtering or a restored schedule row cannot bypass isolation.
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
        // 绑定非 SSH、非复核任务允许在内置与插件引擎(含另一台电脑与分享)之间运行与临时切换。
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
      // 卡死收口的通知出口。通知投递平时住在两个 runner 里(它们各自持 notifier),而
      // 卡死收口刻意绕过 runner —— 要么它压根不返回、要么它把守卫 abort 当普通中断处理。
      // 没有这条线,用户配了桌面/飞书通知也只会看到一个未读红点(PR #944 review P1)。
      // notify() 自身保证不 throw;这里再读回真实 run 行,让通知内容与历史一致。
      notifyForcedFailure: async ({ scheduleId, runId, errorMsg }) => {
        const schedule = await storage.get(scheduleId);
        if (!schedule) return;
        const run = (await storage.listRuns(scheduleId, 20)).find((r) => r.id === runId);
        // 读回的行**不一定是终态**(落库失败时它还停在 'running'),判据与理由见
        // buildForcedFailureRun。强制失败绕过 runner，这里同步补记任务活动时间。
        await deliverForcedFailureNotification({
          schedule,
          runId,
          errorMsg,
          run,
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
    // archived 兜底要 scheduler.pause/update，runner 反向持有 scheduler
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

  /** Called only by the host's validated, explicit Continue input path. */
  async function resumeInterruptedScheduleRun(
    sessionId: string,
    enqueuePrompt: SchedulerQueueDeps['enqueuePrompt'],
  ) {
    const runner = _promptRunner;
    if (!_scheduler || !runner) return null;
    const continuation = withPluginAutomationHost({
      fire: (schedule, ctx) => runner.fireManualContinuation(schedule, ctx, enqueuePrompt),
    }, runtime.automationAccount);
    return _scheduler.resumeInterruptedRun(sessionId, runtime.wrapInterruptedRunner?.(continuation) ?? continuation);
  }

  /** Cold-start probe for callers that own a durable deferred queue. */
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

  /**
   * Non-throwing lifecycle probe for callers that run before localDb/scheduler startup.
   * Once storage exists, callers must still let query errors propagate so real DB
   * failures are not confused with the expected cold-start state.
   */
  function getScheduleStorageIfInitialized(): DrizzleScheduleStorage | null {
    return _storage;
  }

  function getProjectAutomationLoader(): ProjectAutomationLoader {
    if (!_loader) {
      throw new Error('project automation loader not started: call startScheduler() first');
    }
    return _loader;
  }

  /**
   * Phase 4+ 切账号时调；Phase 3 不接入 bootstrap 流程。
   * 当前 resetMaker（maker-host:131）也不会调本函数。
   */
  async function resetScheduler(options?: { interrupted?: boolean }): Promise<void> {
    await runtime.beforeReset();
    _startupGeneration++;
    const pendingStartup = _startupPromise;
    if (pendingStartup) {
      try {
        await pendingStartup;
      } catch {
        // Superseded startup rejects after stopping itself; teardown continues.
      }
    }
    setSilencedRunProbe(null);
    if (_scheduler) {
      await _scheduler.stop(options);
    }
    _scheduler = null;
    _promptRunner = null;
    _storage = null;
    _loader = null;
  }
  return { startScheduler, resumeInterruptedScheduleRun, getSchedulerIfInitialized, getScheduler, getScheduleStorage, getScheduleStorageIfInitialized, getProjectAutomationLoader, resetScheduler };
}
