import { isGitlabMrTriggerUrl, normalizePrTrigger, schedulePrTriggers } from '../pr-trigger.js';
import { EventEmitter } from 'node:events';
import type {
  Schedule,
  ScheduleRun,
  ScheduleClosureFailure,
  CreateScheduleInput,
  UpdateScheduleInput,
  ListFilter,
  SchedulerEvent,
  ScheduleFireSource,
  SchedulerInflightRun,
  SchedulerInflightRunPolicy,
  SchedulerRuntimeSnapshot,
  SchedulerWaitingSchedule,
  ScheduleRunPhase,
  ScriptCapability,
  ScriptExecutionConfig,
  PreRunHookRunResult,
  PreRunPluginConfig,
  ScheduleMutationGuard,
  ScheduleWebhookTrigger,
  ScheduleWebhookTriggerInput,
  ScheduleRunTrigger,
} from '../types.js';
import {
  normalizePreRunPlugin,
  normalizeScheduleLifecycle,
  normalizeScheduleResidentConfig,
  resolveResidentConfig,
  residentConfigEquals,
  normalizeScheduleGroupDelivery,
  SCRIPT_CAPABILITIES,
} from '../types.js';
import {
  isTransientPrecheckHookFailure,
  shouldEscalateTransientPrecheckFailure,
} from '../precheck-transient.js';
import { isLegalPhaseTransition } from './attemptLifecycle.js';
import type { ScheduleStorage } from '../interfaces/schedule-storage.js';
import { ScheduleQueueInterruptedError, TASK_MOVING_DEFER_REASON } from '../interfaces/schedule-runner.js';
import type {
  ChildRunInput,
  FireContext,
  PreRunHookCompletionOutcome,
  ScheduleRunner,
} from '../interfaces/schedule-runner.js';
import type { Clock } from '../interfaces/clock.js';
import type { Logger } from '../interfaces/logger.js';
import { nextCronOrMonthlyFire } from './monthlyClamp.js';
import { GITHUB_APP_EVENTS, isManagedWebhookSource, normalizeScheduleWebhookSource, sameManagedWebhookScope } from '../webhook-formats.js';

/**
 * Interval-mode 下次触发时间。`baseMs` 是参考锚点（上次完成或 createdAt），保留原相位：
 *   - baseMs + intervalMs 在未来 → 用它（尊重原 schedule，重启不重置）
 *   - baseMs + intervalMs 已过去 → 向前对齐到严格大于 now 的下一个 `baseMs + k * intervalMs`
 *     相位槽（落在 `(now, now + intervalMs]`），既不补发漏掉的触发，又保持多条任务原本错开的相位，
 *     避免重启/休眠恢复后全部坍缩到同一秒形成惊群。
 */
function nextIntervalFire(baseMs: number, intervalMs: number, now: number): number {
  const planned = baseMs + intervalMs;
  if (planned > now) return planned;
  const skippedCycles = Math.floor((now - planned) / intervalMs) + 1;
  return planned + skippedCycles * intervalMs;
}

/** 自动 interval 触发晚于原计划达到该阈值且本次快速收口时，按原创建相位重排以打破积压排空后的相位锁定。 */
const OVERDUE_PHASE_PRESERVE_MS = 30_000;

/** 在途请求计数的分组键:每条换发路径各记各的。 */
function expireWriteKey(scheduleId: string): string {
  return `expire-write:${scheduleId}`;
}

function guardReadKey(scheduleId: string): string {
  return `guard-read:${scheduleId}`;
}

function expiryReadKey(scheduleId: string): string {
  return `expiry-read:${scheduleId}`;
}

function replanKey(scheduleId: string): string {
  return `replan:${scheduleId}`;
}

const SWEEP_REQUEST_KEY = 'sweep';

function sameSingleWatchedPr(schedule: Schedule, trigger?: ScheduleRunTrigger): boolean {
  if (trigger?.kind !== 'watch' || trigger.source !== 'pr-status' || !trigger.detail) return false;
  if (schedule.webhookTrigger) return false;
  const watched = schedulePrTriggers(schedule);
  return watched.length === 1 && watched[0]!.url.toLowerCase() === trigger.detail.toLowerCase();
}

function collectExemptRunIds(opts?: { exemptRunId?: string; exemptRunIds?: readonly string[] }): ReadonlySet<string> {
  const exempt = new Set<string>();
  if (opts?.exemptRunId) exempt.add(opts.exemptRunId);
  if (opts?.exemptRunIds) {
    for (const runId of opts.exemptRunIds) {
      if (runId) exempt.add(runId);
    }
  }
  return exempt;
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function assertScheduleMutationGuard(expected: ScheduleMutationGuard | undefined, current: Schedule): void {
  if (!expected) return;
  const expectedSchedule = { ...expected };
  delete expectedSchedule.effectiveWorkingDir;
  if (stableJson(expectedSchedule) !== stableJson(current)) {
    throw new Error('Schedule changed; refresh before executing the approved action');
  }
}

const SCRIPT_CAPABILITY_SET: ReadonlySet<ScriptCapability> = new Set(SCRIPT_CAPABILITIES);

export interface RunNowOptions {
  deferToCaller?: boolean;
  internalRoutine?: true;
  canDispatch?: () => boolean;
  expectedSchedule?: ScheduleMutationGuard;
  webhook?: FireContext['webhook'];
  trigger?: ScheduleRunTrigger;
  mrObservation?: ScheduleRun['mrObservation'];
  /** Internal durable-queue handoff. Awaited after insertRun, before any runner side effects. */
  onRunCreated?: () => Promise<void>;
}

/** Colons allow resource:action names such as Bitbucket's pullrequest:created. */
const WEBHOOK_EVENT_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

const WEBHOOK_MAX_RUNS_LIMIT = 1_000;

function normalizeWebhookMaxRuns(
  value: number | null | undefined,
  existing: number | undefined,
): number | undefined {
  if (value === undefined) return existing;
  if (value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > WEBHOOK_MAX_RUNS_LIMIT) {
    throw new Error(`invalid webhook maxRuns: must be an integer between 1 and ${WEBHOOK_MAX_RUNS_LIMIT}`);
  }
  return value;
}

/**
 * Callers choose the event filter and the sender; the route is host-generated and survives edits.
 * An omitted source keeps the current one, so clients that predate sources cannot reset it.
 */
function normalizeWebhookTrigger(
  input: ScheduleWebhookTriggerInput | null | undefined,
  existing: ScheduleWebhookTrigger | undefined,
  generateId: () => string,
): ScheduleWebhookTrigger | undefined {
  if (!input) return undefined;
  const events = Array.from(new Set((input.events ?? []).map((name) => name.trim()).filter(Boolean)));
  if (events.length > 32 || events.some((name) => !WEBHOOK_EVENT_NAME.test(name))) {
    throw new Error('invalid webhook event filter');
  }
  const source = input.source === undefined ? existing?.source : normalizeScheduleWebhookSource(input.source);
  if (source?.preset === 'github-app' && events.some(name =>
    !(GITHUB_APP_EVENTS as readonly string[]).includes(name.split('.')[0]!))) {
    throw new Error('unsupported GitHub App event filter');
  }
  // Plugin sources choose their event types per plugin; a top-level filter would be ambiguous.
  if (source?.preset === 'plugin' && events.length) throw new Error('plugin events choose event types per plugin source');
  const maxRuns = normalizeWebhookMaxRuns(input.maxRuns, existing?.maxRuns);
  const managedScopeChanged = existing && (isManagedWebhookSource(source) || isManagedWebhookSource(existing.source))
    && !sameManagedWebhookScope({ source, events }, existing);
  return {
    // App routes have no public URL/secret. Rotate their local queue identity when
    // scope changes so an already prepared run cannot execute under a new scope.
    endpointId: !managedScopeChanged && existing?.endpointId || generateId(),
    ...(events.length ? { events } : {}),
    ...(source ? { source } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
  };
}

function normalizeScriptConfig(
  config: ScriptExecutionConfig | null | undefined,
): ScriptExecutionConfig | undefined {
  if (!config) return undefined;
  const command = config.command.trim();
  const capabilities = Array.from(
    new Set(
      config.capabilities.filter((capability): capability is ScriptCapability =>
        SCRIPT_CAPABILITY_SET.has(capability),
      ),
    ),
  );
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : undefined;
  return { command, capabilities, ...(timeoutMs ? { timeoutMs } : {}) };
}

/** Plugin-engine route id prefix; same value as maker-core ACP_PLUGIN_PROVIDER_PREFIX. */
const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';

function validateScheduleExecutionShape(
  schedule: Pick<Schedule, 'primaryHostKey' | 'lifecycle' | 'agentKind' | 'executionMode' | 'scriptConfig' | 'workspaceKind' | 'workingDir' | 'useWorktree' | 'targetSessionId' | 'persistentSession' | 'prompt' | 'silentWhenIdle' | 'modelAgentKind' | 'modelAgentDeviceId' | 'agentDeviceId' | 'model' | 'providerId' | 'webhookTrigger' | 'prTrigger' | 'recurring' | 'manual' | 'preRunHook' | 'preRunPlugin'>,
  opts: { checkAgentPrompt: boolean; residentSupported?: boolean; residentReleaseSupported?: boolean } = {
    checkAgentPrompt: true,
  },
): void {
  const modelDeviceId = schedule.modelAgentDeviceId ?? schedule.agentDeviceId;
  if (schedule.primaryHostKey && (modelDeviceId || (schedule.targetSessionId && !schedule.persistentSession))) {
    throw new Error('Choose a model on the tidy-up host and run it in its own task.');
  }
  // 持续运行第一期只支持脚本执行：脚本本来就只在本机项目工作区跑，也不挑模型。
  // AI 任务的执行体在两次触发之间如何保活，等对话型保温立项后再放开（spec「准入条件」）。
  if (schedule.lifecycle === 'resident') {
    // 本宿主没装持续运行执行体（runner 未接线）：拒绝准入，别让任务落库成一条永远
    // 等不到执行体的 active 行——UI 会显示「在保」而实际什么都没跑
    // （codex r19 P2）。只在「进入 resident」时判：已经落库的 resident 分配仍可改名、
    // 改 cadence 或切回一次性，不会因为宿主降级就锁死编辑。
    if (opts.residentSupported === false) {
      throw new Error('Resident schedules are not available on this host');
    }
    if (opts.residentReleaseSupported === false) {
      // 只有 ensure 钩子而没有 release 钩子：暂停/删除/停止时本引擎没有清理目标，
      // 保活中的执行体会被丢在外面跑（codex r20 P2）。准入必须两端齐备。
      throw new Error('Resident schedules are not available on this host');
    }
    if ((schedule.executionMode ?? 'agent') !== 'script') {
      throw new Error('Resident schedules require script execution mode');
    }
    if (schedule.workspaceKind !== undefined && schedule.workspaceKind !== 'project') {
      throw new Error('Resident schedules must use the project workspace');
    }
    if (schedule.preRunHook || schedule.preRunPlugin) {
      throw new Error('Resident schedules cannot use pre-run checks');
    }
  }
  // 一次事件就会把定时的一次性任务用完。手动任务的 recurring 不参与调度，不受此限。
  if (schedule.prTrigger && schedule.webhookTrigger) throw new Error('Choose a PR trigger or a Webhook trigger');
  if (isGitlabMrTriggerUrl(schedule.prTrigger?.url) && (schedule.manual || !schedule.recurring)) {
    throw new Error('Invalid GitLab MR trigger: use recurring=true and manual=false for timed status checks.');
  }
  if ((schedule.webhookTrigger || schedule.prTrigger) && !schedule.recurring && !schedule.manual) {
    throw new Error('webhook trigger requires a recurring schedule');
  }
  // A bound agent run only overrides its task's location with an explicit model
  // selection. Reject a local-only patch instead of silently inheriting remote.
  if (schedule.modelAgentDeviceId === '' && (schedule.targetSessionId || schedule.persistentSession) &&
    (schedule.executionMode ?? 'agent') === 'agent' &&
    (!schedule.modelAgentKind || !schedule.model?.trim())) {
    throw new Error('Explicit scheduled Agent location for a bound task requires a Harness and model');
  }
  if (schedule.modelAgentDeviceId !== undefined && (
    typeof schedule.modelAgentDeviceId !== 'string' ||
    (schedule.modelAgentDeviceId !== '' && (!/^[A-Za-z0-9_.:-]{1,128}$/.test(schedule.modelAgentDeviceId) ||
      !schedule.modelAgentKind || !schedule.model?.trim() || !schedule.providerId?.trim()))
  )) throw new Error('Scheduled remote model selection requires a device, Harness, model and provider');
  if (schedule.modelAgentKind != null) {
    if (!['claude-code', 'codex', 'pi', 'acp'].includes(schedule.modelAgentKind) || !schedule.model?.trim()) {
      throw new Error('Explicit scheduled model Harness requires a supported Harness and model');
    }
  }
  // 插件引擎(docs/plans/acp-plugin-bridge.md)支持新建任务(含 worktree 与另一台电脑)、
  // 持续会话及绑定任意非 SSH 任务(含临时切换)；仅脚本执行不可用。
  // 独立任务只改了其中一半(例如旧端把 agentKind 写回内置引擎)时整份拒绝，不悄悄换引擎。
  if (schedule.agentKind === 'acp' || schedule.modelAgentKind === 'acp') {
    const boundTask = Boolean(schedule.targetSessionId);
    const boundFollowsOwnTask = boundTask && !schedule.modelAgentKind && !schedule.model?.trim();
    const boundBuiltinOverride = boundTask && schedule.modelAgentKind != null && schedule.modelAgentKind !== 'acp';
    if (!boundFollowsOwnTask && !boundBuiltinOverride) {
      if (schedule.modelAgentKind !== 'acp' || (!boundTask && schedule.agentKind !== 'acp')) {
        throw new Error('A plugin engine schedule must choose the plugin engine as its model');
      }
      if (!schedule.providerId?.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)
        || schedule.providerId.length <= PLUGIN_ENGINE_PROVIDER_PREFIX.length) {
        throw new Error('A plugin engine schedule needs providerId acp-plugin:<plugin>:<harness>');
      }
      if ((schedule.executionMode ?? 'agent') !== 'agent') {
        throw new Error('Script schedules cannot use a plugin engine');
      }
    }
  }
  if (schedule.agentDeviceId !== undefined) {
    // 运行位置只配显式模型:那台电脑的默认模型无法在本机解析。
    // 与创建任务时 agentDeviceId 的校验同一口径。
    if (typeof schedule.agentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(schedule.agentDeviceId)) {
      throw new Error('agentDeviceId must be a valid device id');
    }
    if (schedule.modelAgentDeviceId === undefined && (schedule.executionMode ?? 'agent') === 'script') {
      throw new Error('script execution does not support agentDeviceId');
    }
    if (schedule.modelAgentDeviceId === undefined && !schedule.model?.trim()) {
      throw new Error('agentDeviceId requires an explicit model');
    }
  }
  if ((schedule.executionMode ?? 'agent') !== 'script') {
    // 堵 update 逃逸:script 任务(prompt 合法为空)经 patch 只切 executionMode='agent'
    // 时,若不校验会落库空提示词的 agent 任务,触发即烧一轮空输入。checkAgentPrompt
    // 仅在 create 与"patch 显式动了 executionMode/prompt"时为 true——存量任务改
    // 无关字段(改名/暂停等)不受影响。
    if (opts.checkAgentPrompt && !schedule.prompt?.trim()) {
      throw new Error('invalid schedule: prompt is required for agent execution mode');
    }
    return;
  }
  if (schedule.modelAgentDeviceId) {
    throw new Error('script execution does not support remote model sources; select a local model before switching modes');
  }
  if (!schedule.scriptConfig?.command.trim()) {
    throw new Error('script execution requires a non-empty command');
  }
  if (schedule.workspaceKind !== 'project' || !schedule.workingDir?.trim()) {
    throw new Error('script execution requires a local project workspace');
  }
  if (schedule.useWorktree || schedule.persistentSession) {
    throw new Error('script execution does not support worktrees or persistent sessions');
  }
  // silentWhenIdle 的静默协议依赖 agent 在会话里调 silence 工具,script 任务无
  // agent、该语义整体不适用;显式传入按不支持字段拒绝(UI 提交层恒为 false)。
  if (schedule.silentWhenIdle) {
    throw new Error('script execution does not support silentWhenIdle');
  }
}

export interface SchedulerOptions {
  storage: ScheduleStorage;
  runner: ScheduleRunner;
  /** Capture host state before asynchronous fire preparation. */
  captureFireContext?: () => () => void;
  createBackgroundInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  /** A launcher sharing the owner profile can defer tick work until it regains the profile. */
  canTick?: () => boolean;
  /** Launcher-specific capabilities; omitted where all schedule paths are assembled. */
  assertScheduleAvailable?: (schedule: Schedule) => void;
  /**
   * Host-only: re-check the launcher's admission (client abort, profile hold,
   * owner) after pause/delete read the row and before they persist or cancel
   * anything. A request that was withdrawn or held must stop nothing.
   */
  assertMutationAdmitted?: () => void;
  /**
   * Host-only: the paused decision is durable. Settling the cancelled runs then
   * belongs to the plan, not to the caller that may disconnect meanwhile.
   */
  noteMutationCommitted?: () => void;
  /** Inspect loaded schedules once before automatic dispatch begins. */
  beforeAutomaticTimers?: (active: Iterable<Schedule>) => Promise<void>;
  /** Skip definitions this launcher cannot own before changing their automatic timing. */
  canManageAutomaticSchedule?: (schedule: Schedule) => boolean;
  clock?: Clock;
  logger?: Logger;
  tickIntervalMs?: number;
  generateId?: () => string;
  /**
   * 判定一个 workingDir 是否是宿主 app 管理的对话工作区目录(实现细节路径,
   * 不应被当成用户项目)。由 host 注入 —— 引擎不感知 userData 等平台路径。
   * 命中时 create/update 会把任务归一成对话任务(清 workingDir + workspaceKind='dialogue')。
   */
  isManagedWorkspaceDir?: (dir: string) => boolean;
  /**
   * 保存插件前置检查时把插件解析为实例 id;插件不可选时抛错。由 host 注入(引擎不认识插件)。
   * 未注入时拒绝新设插件前置检查,已保存的不受影响。
   */
  resolvePreRunPlugin?: (pluginId: string) => string;
  /** Read-only model admission before create/update persistence; never starts a task. */
  validateModelSelection?: (schedule: Schedule, previous?: Schedule) => Promise<void>;
  /**
   * Host-owned validation for a persisted bound-session target. The scheduler
   * calls it before CRUD persistence and again immediately before every fire,
   * so a row restored from an older process cannot bypass a newer host policy.
   */
  validateTargetSession?: (
    targetSessionId: string,
    operation: 'create' | 'update' | 'fire',
    selection: Pick<Schedule, 'modelAgentKind' | 'modelAgentDeviceId' | 'primaryHostKey' | 'model' | 'providerId' | 'effort' | 'source' | 'persistentSession'>,
  ) => Promise<void>;
  /**
   * 被动模式:本实例不参与自动触发 —— start() 不装 tick 时钟、不做僵尸 run 清理
   * (那是活跃实例的 in-flight,不能被本实例误标 interrupted)。CRUD / runNow /
   * 事件广播全部照常。用途:同一台机器 dev / release 双开共用同一 DB 时,给其中
   * 一个实例(通常是 dev)设被动,把自动触发让给另一个,避免同一任务两边各跑一次。
   */
  passive?: boolean;
  /**
   * 全局并发闸门:同时 in-flight 的 run(自动触发 + 手动 runNow)达到该值时,tick
   * 不再放行新的自动触发。到点未放行的任务不丢 —— 它们保留在 activeSchedules 里,
   * nextFireAt 停在过去,后续每个 tick 天然重试,槽位释放后按「等得最久优先」依次
   * 放行(错过的 cron 点不补发,与 nextIntervalFire 的语义一致)。手动 runNow 是
   * 用户显式动作,不被闸门拦截,但计入占用、会挤压后续自动触发。
   * 背景:每个 run 都会在宿主进程里实例化完整会话上下文(agent 子进程 + MCP 注册),
   * 无上限并发触发在任务堆积时会耗尽宿主内存(2026-07-07 凌晨实际 OOM 崩溃)。
   */
  maxConcurrentRuns?: number;
  /**
   * 卡死判定阈值:一条占槽的 run 连续这么久没有任何进展信号(见
   * FireContext.onProgress)就被视为卡死并 abort。默认 RUN_STALL_MS。
   * 判"无反馈"而非"总时长"——真在干活的长任务持续有事件,不会被误砍。
   */
  runStallMs?: number;
  /**
   * abort 后的宽限:超过这么久 runner 仍不 settle,就强制收回槽位(见
   * forceReleaseStalledRun)。默认 RUN_STALL_ABORT_GRACE_MS。
   */
  runStallAbortGraceMs?: number;
  /**
   * 心跳间隔缺口超过它 → 判为系统挂起(合盖睡眠),把这段时间从卡死判定里剔除
   * (见 absorbSuspendGap)。默认 SUSPEND_GAP_MS;传 0 关闭。
   *
   * 测试里默认关闭:假时钟"一次跳 60 秒再跑一拍心跳"与真实的"睡了 60 秒"在壁钟上
   * 完全同形,开着会把用例想制造的静默当成睡眠吞掉。挂起行为本身由专门的用例覆盖。
   */
  suspendGapMs?: number;
  /**
   * **强制释放路径专用**的通知出口。通知投递平时住在 host 的两个 runner 里(它们各自
   * 持有 Notifier),但 runner 永不返回时那条链路根本不会执行 —— 用户配了 desktop /
   * feishu 通知也只会看到一个未读红点(review #944 P1)。
   *
   * 只在 forceReleaseStalledRun 里调用。守卫 abort 被 runner 老实响应的那条路径**不**
   * 走这里:那时 runner 已经 settle 并自己投过通知,引擎再投一次就是重复推送
   * (review #944 第二轮)。
   *
   * 由 host 注入,内部自行处理失败;引擎 fire-and-forget 调用,绝不因通知失败影响收口。
   */
  notifyForcedFailure?: (input: {
    scheduleId: string;
    runId: string;
    errorMsg: string;
  }) => Promise<void> | void;
  /** 宿主注入的 Scheduler 实例标识，用于区分同机多实例日志。 */
  instanceId?: string;
  /** 可选宿主进程标识；package 本身不读取 process，保持运行环境解耦。 */
  processId?: number;
  /**
   * 预闸门 storage await 的硬上限(见 DEFAULT_PRE_GATE_STORAGE_TIMEOUT_MS 与
   * tick() 各阶段的 withStorageTimeout 包裹)。测试注入小值;非法值回落缺省。
   */
  preGateStorageTimeoutMs?: number;
}

const DEFAULT_TICK_MS = 1_000;

/**
 * maxConcurrentRuns 缺省值。内部常量,宿主可经 SchedulerOptions 覆盖,不进用户设置。
 *
 * 历史:原为 4,是 2026-07-07 凌晨 OOM 后的应急闸门。那次崩溃的真因是**一夜累积
 * 186 个未关闭会话句柄**(见 desktop runner 的 ephemeral 会话收尾注释),泄漏已由
 * run 终态 closeSession 修掉,上限却一直没随根因修复重新评估。2026-07-29 排队心跳
 * 占满全部 4 个槽导致整体停摆 3.5 小时后一并调整:纯等待不再占槽(见
 * ScheduleRunPhase 的 'queued'),同时把上限提到 8 —— 槽位现在只被真正在执行的
 * run 占用,4 个显著偏紧。
 */
export const DEFAULT_MAX_CONCURRENT_RUNS = 8;

/** 并发闸门「有任务在排队」日志的节流间隔 —— tick 每秒一次,不节流会刷屏。 */
const GATE_LOG_THROTTLE_MS = 30_000;

/**
 * 预闸门存储等待的缺省上限(#11490):DB 同步 / 僵尸清扫 / 补排重试这些发生在
 * 并发闸门**之前**的 storage await 卡死时,不再无限等 —— 放弃该阶段、让 tick
 * 用内存状态继续走 due-fire,并打一条节流的独立告警。存储正常是毫秒级,5 秒
 * 已是宽裕余量;卡死事故里每阶段最多拖 5 秒,而不是整段静默数小时。
 */
const DEFAULT_PRE_GATE_STORAGE_TIMEOUT_MS = 5_000;

/** 预闸门超时告警的节流间隔 —— 与并发闸门日志同档,tick 每秒重试不刷屏。 */
const PRE_GATE_TIMEOUT_LOG_THROTTLE_MS = 30_000;

/** 预闸门阶段等待 storage 超时的信号;由 withStorageTimeout 抛出。 */
class StorageAwaitTimeoutError extends Error {
  constructor(readonly phase: string) {
    super(`storage await timed out in pre-gate phase: ${phase}`);
    this.name = 'StorageAwaitTimeoutError';
  }
}

/**
 * 给 storage await 加硬上限。永不 settle 的 storage promise 会把调用方挂死,
 * try/catch 帮不上忙(#11490:预闸门阶段挂死让并发闸门数小时不放行)。
 *
 * 超时抛 StorageAwaitTimeoutError;原 promise 此后才 settle 的结果(含拒绝)
 * 被静默吞掉 —— 阶段已经放弃,迟到的结果没有消费者,拒绝也绝不能变成
 * unhandled rejection。未能取消的底层调用照常在后台跑完。
 *
 * 时长钳进 [1, 2^31-1]:Node 对超上限的 setTimeout 按 1ms 触发而不是延长等待,
 * 宿主传「极大值等效关闭」会反过来变成立刻超时(Greptile P2 on #11577)。
 */
async function withStorageTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  phase: string,
): Promise<T> {
  const ms = Math.min(Math.max(1, Math.floor(timeoutMs)), 2_147_483_647);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 先挂处理器再 race:无论谁赢,迟到的拒绝都已被消化。
    const guarded = promise.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    const outcome = await Promise.race([
      guarded,
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms);
      }),
    ]);
    if ('timedOut' in outcome) throw new StorageAwaitTimeoutError(phase);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 本轮预闸门共享预算的剩余毫秒(墙钟)。耗尽后返回 ≤0,调用方直接放弃该阶段。 */
function preGateRemaining(deadline: number): number {
  return deadline - Date.now();
}

/** 单条执行超过该时长后输出周期性长跑诊断。 */
const LONG_RUNNING_DIAGNOSTIC_MS = 10 * 60_000;

/**
 * 卡死判定阈值(缺省):占槽的 run 连续这么久收不到任何进展信号即视为卡死。
 *
 * 为什么是 60min —— 分层不抢跑。卡死自愈按内到外分四层,每层阈值都大于内层,
 * 保证内层先有机会自愈:
 *   1. cc 子进程原生 stream watchdog(300s):网络层断流,透明降级恢复。
 *   2. agent 层上游静默 watchdog(30min):球在上游却一个字都不吐 → interrupt turn。
 *   3. Session 层 turn 零事件看门狗(45min):兜工具自己 hang / stdio 通道 wedge。
 *   4. **本层(60min)**:兜上面全部失灵、runner.fire 永不返回的情形,以及压根没进
 *      turn 的阶段(会话创建、凭证锁、workspace 分配)——那些阶段 2/3 层都不在计时。
 * 判据是"无进展"而非"总时长":真在干活的长任务持续有事件,不会被误砍。
 */
export const RUN_STALL_MS = 60 * 60_000;

/**
 * abort 之后的宽限(缺省)。超过它 runner 仍不 settle,就不再等它 —— 强制把槽位
 * 收回、run 落终态。abort 本身只是"请求停止",runner 不接信号或底层卡死时它不会
 * 生效;既有 abortInflightAndWait 也只等 5s。槽位释放不能依赖对方配合,否则一条
 * 卡死的 run 就能永久吃掉一格调度能力。
 */
export const RUN_STALL_ABORT_GRACE_MS = 60_000;

/**
 * In-flight run 心跳续期间隔。执行实例每隔这么久把自己 in-flight run 的
 * heartbeatAt 刷到 DB，作为跨实例的"我还活着在跑"租约信号。
 */
export const RUN_HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * 心跳过期阈值（≈4 个心跳周期）。'running' 行的 COALESCE(heartbeatAt, firedAt)
 * 落后当前时间超过它，才被僵尸清理视为无主并改写 interrupted。
 * 必须显著大于 RUN_HEARTBEAT_INTERVAL_MS，容忍偶发的写盘延迟 / 事件循环卡顿。
 */
export const RUN_HEARTBEAT_STALE_MS = 60_000;

/**
 * tick 间隔缺口超过它视为进程刚从系统挂起（睡眠）恢复。同机双实例一起睡一起醒，
 * 醒来瞬间所有实例的心跳都停留在睡前——必须先给 owner 一个完整过期窗口续心跳，
 * 再恢复僵尸清扫，否则会把对方仍然活着的 run 误判成僵尸。
 */
const SUSPEND_GAP_MS = 30_000;

/**
 * 老版本(无心跳字段)写入的 'running' 行在运行期清扫里的过期窗口(按 firedAt)。
 * 两难权衡:NULL 心跳行既可能是"跨版本双开时老版本活实例正在跑"(不能动),也
 * 可能是"老版本崩溃残留的僵尸"(必须收,否则 running 行永久卡死,auto-relaunch
 * 的 busy probe 一直看到"忙"、更新自动重启被无限期阻塞)。心跳无法区分两者,
 * 只能按时长赌:绝大多数真实 run 远短于本窗口,超过它仍 'running' 的 NULL 行按
 * 僵尸收掉;极端长跑的老版本活 run 被误标的后果(瞬时假红点,完成时被 owner 覆写)
 * 与老版本自身长期以来的启动清理行为同类,且仅存在于版本过渡期。
 */
export const RUN_LEGACY_STALE_MS = 2 * 60 * 60 * 1000;

/**
 * activeSchedules 内存副本与 DB 的周期性同步间隔。多实例共库时,另一实例对任务
 * 的增删改与触发认领只落在 DB,本进程收不到任何事件 —— 定期重灌让本实例
 * (a) 看到对方新建/修改的任务 (b) 在对方退出后接管其任务的后续触发。
 * 触发互斥不依赖本同步(靠 claimDueFire 的 CAS),同步只解决"不漏、不永久滞后"。
 */
const DB_SYNC_INTERVAL_MS = 30_000;

/**
 * 同一条路径上**同时在途**的存储请求条数上限(见 trackOutstandingRequest)。
 *
 * 代次前进(listActive 从失败恢复)时,换发路径会覆盖登记并再发一条请求 —— 旧的
 * promise 无法取消也收不掉。通道楔住(单条请求永不 settle)而批量读一直健康时,
 * 恢复信号每来一次就多挂一条在途请求:过期写入按同步周期无界增长、守卫回读按
 * 排队任务扇出、清扫与补排各留一份孤儿,再次压垮存储(Codex P1 on #12087)。到顶后
 * 不再换发:这些请求停着等通道恢复(settle 后计数回落,换发重新发得出)。三条足够
 * 把「通道彻底楔住」与「这一条只是慢」区分开。
 */
const MAX_OUTSTANDING_STORAGE_REQUESTS = 3;

/**
 * 在途请求超过这么久还没 settle,基本可以断定它是孤儿:健康的存储请求都是毫秒级
 * (跨网络也就百毫秒级),挂十分钟不回来就是死了。到顶之后正是靠这条尺子判定
 * 「最老那条已经死了」,才敢退役它、腾一个位去探测通道是否恢复
 * (见 mayIssueStorageRequest)。
 */
const OUTSTANDING_REQUEST_ORPHAN_MS = 10 * 60_000;

/**
 * 探测的最小间隔(有界退避的起点)。通道楔住时探测按 5 分钟 → 10 分钟 → 20 分钟
 * → 30 分钟(封顶)拉开间隔:在途量仍然有界,而恢复后的通道总能自己走通
 * (Codex P2 on #12087)。
 */
const OUTSTANDING_PROBE_BASE_MS = 5 * 60_000;

/** 探测间隔的封顶(退避上限)。 */
const OUTSTANDING_PROBE_MAX_MS = 30 * 60_000;

/**
 * 每条路径在**通道没有给出新回包之前**,最多允许多少条探测请求。
 *
 * 探测会退役一条挂死的在途请求腾位,但那条请求**取消不了**(底层 promise 仍在途)——
 * 记账上把它摘掉不等于真实在途量少了一条。若不额外设预算,退避每到期一次就再挂
 * 一条永挂请求,真实在途的 DB 调用照样按时间无界增长,再次压垮存储
 * (Codex P1 on #12087 的第五轮复评)。
 *
 * 所以:被探测退役的请求照样计入真实在途量(见 outstandingOrphans),每条路径的
 * 真实在途因此有硬上限 —— MAX_OUTSTANDING_STORAGE_REQUESTS + MAX_OUTSTANDING_PROBES
 * 条。探测额度按**退役仍在途**的真实条数算:探测自己随通道回包离场,额度自然还
 * 回来;留下的孤儿照样占着额度,恢复后的通道照样能自己走通(Codex P2 on #12087)。
 */
const MAX_OUTSTANDING_PROBES = 2;

type ScheduleRowStorage = Pick<ScheduleStorage, 'get' | 'update'>;

// Scope the actual DB calls, including expiry fallback reads. Notifications
// and their subscribers still use the connection's normal admission policy.
function replanRowStorage(storage: ScheduleStorage): ScheduleRowStorage {
  const withLimit = storage.withReplanRequestLimit?.bind(storage);
  if (!withLimit) return storage;
  const limit = MAX_OUTSTANDING_STORAGE_REQUESTS + MAX_OUTSTANDING_PROBES;
  return {
    get: id => withLimit(id, limit, () => storage.get(id)),
    update: (...args) => withLimit(args[0], limit, () => storage.update(...args)),
  };
}

/** 公开快照字段之外，再保留最近一次长跑诊断时间用于日志节流。 */
/**
 * 排期补偿只需要这四项。单独抽出来是为了让"补排失败后的重试凭据"能纯内存留存:
 * 整个 InflightAttempt 在收口时就被删了,而重试要在之后的 tick 里发生
 * (见 pendingReplans / retryPendingReplans,review #944 第十八轮 P1)。
 */
interface StalledClaimPlan {
  scheduleId: string;
  runId: string;
  startedAt: number;
  source: ScheduleFireSource;
}

/**
 * 一次**签发**的补排(凭据 + 签发身份)。
 *
 * 签发序号(issueSeq)与代次(generation)是这一次的身份:同一凭据换发出来的补排与
 * 被换发取代的那次共享 startedAt,只有签发序号能分出先后(Codex P1 on #12087)。
 */
interface ReplanAttempt extends StalledClaimPlan {
  /** 签发序号(单调递增,见 replanLatestIssue)。 */
  issueSeq: number;
  /** 签发时的 listActive 代次(代次前进 = 存储从失败中恢复过)。 */
  generation: number;
}

interface ReplanWriteReceipt {
  value: number;
  issueSeq: number;
  generation: number;
  /** 实际持久化那一版的 CAS 身份 + 行修订。 */
  identity: string;
}

interface InflightAttempt extends SchedulerInflightRun {
  completionNotificationRequested?: boolean;
  lastLongRunningLogAt?: number;
  /** 卡死判定命中并已发出 abort 的时刻；用于计算强制收回槽位的宽限。 */
  stallAbortedAt?: number;
  /**
   * 本轮的 AbortController 是否已注册过（registerInflight 跑过）。
   *
   * attempt 在第一次 await 前就登记，而 controller 只在 run 行插入之后注册，两者之间
   * 有一段前置窗口（claimDueFire / insertRun / runNow 的 storage.get）。缺了这个标记
   * 就无法区分「controller 从未注册」和「runner 已 settle、finally 已摘掉 controller」
   * —— 卡死守卫据此做过相反的处置，见 enforceStallGuard（review #944 第五轮 P1）。
   */
  controllerRegistered?: boolean;
  /** 存储卡死告警的上次输出时刻；节流用（心跳每 15s 会重入判定）。 */
  storageStallLoggedAt?: number;
  /**
   * 进入 'finalizing' 的时刻。终态落库卡死从这里起算，而不是从最后一次进展信号：
   * 守卫 abort 生效的正常路径下 lastProgressAt 已经旧了整个 runStallMs，用它判定会在
   * 落库刚开始的那一刻就误报卡死。
   */
  finalizingSince?: number;
  /** runner 已经投过一条**失败**通知；守卫收口时据此决定是否补发。见 onRunnerNotified。 */
  runnerNotifiedFailure?: boolean;
  /**
   * 强制收口已认领这条 attempt 的清理权。置位期间 finishInflightAttempt 一律让位 ——
   * 只有 forceReleaseStalledRun 的 finally 能删它（review #944 第十三轮 P1）。
   */
  forceReleaseOwnsCleanup?: boolean;
}

interface InflightRunDiagnostic extends SchedulerInflightRun {
  durationMs: number;
}

/** 模型组 id：去空白；空或 null = 没选模式。过长的 id 不是 model-groups.json 里能有的，拒绝。 */
export function normalizeScheduleModelGroup(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('modelGroup must be a model group id');
  const id = value.trim();
  if (id.length > 64) throw new Error('modelGroup is not a model group id');
  return id || undefined;
}

/** Maximum retry delay when a schedule is repeatedly deferred without running (15 min). */
const DEFER_ESCALATION_MAX_RETRY_MS = 15 * 60_000;
/** Emit a structured warning after this many consecutive deferrals, and periodically thereafter. */
const DEFER_WARN_FIRST_COUNT = 5;
const DEFER_WARN_EVERY_COUNT = 10;

function computeDeferredRetryMs(baseRetryMs: number, consecutiveCount: number): number {
  const safeBase = Math.max(1, baseRetryMs);
  if (consecutiveCount <= 3) return safeBase;
  const multiplier = consecutiveCount <= 6 ? 2 : consecutiveCount <= 10 ? 4 : 10;
  return Math.max(safeBase, Math.min(safeBase * multiplier, DEFER_ESCALATION_MAX_RETRY_MS));
}

/**
 * 一条在飞拉起。控制器、关联行、结算 promise 与两个完成标志曾分四份维护，
 * 任一出口漏掉一项就留下半清理的登记（review r2 P1-2、r3 P1-A、r9 P2、
 * r16 P1、r21 P2 都是这一类）。合并成一条记录后，登记与摘除只有一个出口。
 */
interface ResidentEnsureRecord {
  readonly schedule: Schedule;
  readonly controller: AbortController;
  readonly settlement: Promise<void>;
  readonly markSettled: () => void;
  hookSettled: boolean;
  handoffDone: boolean;
  /** 已被中止：不再计入在飞拉起、也不再作为中止目标，但记录保留到真正结算——
   * 停机必须等被中止的拉起迟到成功并放掉（review r21 Codex P2）。 */
  aborted: boolean;
}

export class Scheduler extends EventEmitter {
  private readonly storage: ScheduleStorage;
  private readonly replanStorage: ScheduleRowStorage;
  private readonly runner: ScheduleRunner;
  private readonly captureFireContext?: () => () => void;
  private readonly createBackgroundInterval: NonNullable<SchedulerOptions['createBackgroundInterval']>;
  private readonly canTick?: SchedulerOptions['canTick'];
  private readonly assertScheduleAvailable?: SchedulerOptions['assertScheduleAvailable'];
  private readonly assertMutationAdmitted?: SchedulerOptions['assertMutationAdmitted'];
  private readonly noteMutationCommitted?: SchedulerOptions['noteMutationCommitted'];
  private readonly beforeAutomaticTimers?: SchedulerOptions['beforeAutomaticTimers'];
  private readonly canManageAutomaticSchedule?: SchedulerOptions['canManageAutomaticSchedule'];
  private readonly clock: Clock;
  private readonly logger?: Logger;
  private readonly tickIntervalMs: number;
  private readonly generateId: () => string;

  private readonly activeSchedules = new Map<string, Schedule>();
  /** Tracks consecutive deferred fires per schedule to apply bounded backoff and warn on stuck loops. */
  private readonly consecutiveDeferrals = new Map<string, { count: number; firstAt: number; lastReason?: string }>();
  /**
   * 在途的过期写入:scheduleId → 那次 storage.update 的 promise **连同它发起时
   * 那一版的 updatedAt**。
   *
   * 存储挂死时(事故 #11490 的形态)过期写入永不 settle,而过期扫描每轮 tick 都会
   * 再跑一次:不登记在途写入,每秒就为同一条任务多发一条 UPDATE,未完成的请求无界
   * 增长,恰好在存储故障期间进一步压制其它任务(Codex P2 on #11577)。
   * 一条 schedule 同时只保留一次在途过期写入,settle 前不再重发,也不派发。
   *
   * 登记必须带版本:只按 scheduleId 压制的话,挂死的那一次会把**用户改期之后的
   * 新截止时间**一起挡掉 —— 存储其实接受了那次编辑,行已经是新的一版,而每个 tick
   * 都在「还有在途写入」处退出,新快照的过期写入永远发不出去,持久行和 UI 一直停在
   * active 且截止时间已过,直到进程重启(Codex P1 on #11577)。只有同一版本才压制
   * 重试;版本前进了就放行一次新的写入(旧那次挂死的 promise 随之退出登记,它的
   * 迟到结果仍受代次与版本判据约束)。
   */
  private readonly pendingExpireWrites = new Map<string, {
    version: number;
    update: Promise<Schedule | null>;
  }>();
  /**
   * 在途未 settle 的存储请求,按路径记 token 集合(见 trackOutstandingRequest)。
   *
   * 换发路径(过期写入 / 守卫回读 / 过期回读 / 清扫 / 补排)在代次前进时会覆盖登记
   * 并再发一条请求 —— 旧请求无法取消。通道整体楔住时那些请求永远不 settle,每个
   * 恢复周期都多留一批在途调用,在途量按时间无界增长,再次压垮存储
   * (Codex P1 on #12087)。这里给每条路径的在途条数封顶。
   *
   * 按 token 记而不是按数字加减:stop() 会清掉计数,而上一段生命周期挂死的请求
   * 在之后才 settle —— 那时按数字减一,减掉的是**新**一段生命周期刚发的请求的
   * 额度,硬上限形同虚设(Codex P2 on #12087)。
   */
  private readonly outstandingRequests = new Map<string, Set<{ issuedAt: number }>>();
  /**
   * 被探测退役、但**底层请求仍在途**的 token(见 mayIssueStorageRequest)。
   *
   * 探测腾位时不能只把记账摘掉:被退役的那条 promise 取消不了,真实在途的 DB 调用
   * 并没有减少。摘掉记账等于让真实在途量按退避周期无界增长,再次压垮存储
   * (Codex P1 on #12087 的第五轮复评)。所以退役的 token 挪到这里**照样计入**
   * 真实在途量,每条路径因此有硬上限(在途 3 + 退役 2)。
   */
  private readonly outstandingOrphans = new Map<string, Set<{ issuedAt: number }>>();
  /**
   * 每条路径的探测节奏(见 mayIssueStorageRequest):到顶之后允许放一条新请求去试
   * 通道是否恢复,探测之间按退避拉开间隔,通道有响应就复位。
   *
   * 探测预算**不**记在这里:预算按 outstandingOrphans 的真实条数算(硬上限见
   * MAX_OUTSTANDING_PROBES)—— 记成退避轮次里的计数,任何一条请求 settle 时删掉
   * 整份状态就把预算清零,而留下的孤儿不参与计数,下一轮又能退役两条 live
   * (Codex P1 on #12087 的第六轮复评)。
   */
  private readonly outstandingProbes = new Map<string, { nextProbeAt: number; backoffMs: number }>();
  /**
   * 最近一次**存储确实回包**的时刻(成功的批量读,或任意一条在途请求 settle)。
   *
   * 探测要靠它判断「这条路径楔住的是这一条 RPC,还是整个存储都死了」:存储整体
   * 还死着时再挂一条探测只会多一条永挂请求(Codex P1 on #12087 的第五轮复评)。
   */
  private lastStorageResponseAt = 0;
  /**
   * 生命周期代次:每次 stop() +1。
   *
   * 用来给「stop 之前发起、stop 之后才回来」的回调划界 —— 典型是存储挂死时那次
   * 永不 settle 的过期写入:它 settle 之后仍会走进迟到收口。stop() 已经清掉了
   * activeSchedules,过期快照检查因此「查无新版」而判定为最新,旧账号的结果会被
   * 写回缓存并广播 changed —— 切账号(resetScheduler)后新用户会收到上一段生命
   * 周期的时间线(Codex P1 on #11577)。代次变了就说明这份结果属于上一段生命周期,
   * 一律不再改本地状态、不再发事件。
   */
  private lifecycleGeneration = 0;
  // 同一 schedule 的用户态 CRUD 必须把“持久化写入 + activeSchedules 同步”视作一个
  // 临界区。否则 update 恢复 expired 的 await 返回后，pause 可能先删缓存，旧 update
  // 再把 active 快照加回来。不同 schedule 仍可并发，避免全局锁拖慢无关任务。
  private readonly scheduleMutationTails = new Map<string, Promise<void>>();
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private started = false;
  /**
   * stop() 已开始、尚未再次 start()。与 `started` 分开:实例构造后、start() 完成前
   * runNow 照常可用(被动实例、启动期手动触发),只有 stop() 之后才拒收新的触发。
   * 退出时 stop() 在同步阶段先于 Maker 拒绝建会话执行;不设这道栅栏,stop 之后
   * 才到的自动触发(PR 状态监听、Webhook)会登记新 run、跑完检查脚本再撞上
   * 「Maker is shutting down」,被记成执行失败并弹出运行受阻告警。
   */
  private stopRequested = false;
  // In-flight run 心跳定时器:inflight registry 非空时运行(fireOne / runNow /
  // passive 实例的手动触发都靠它续租),清空时停,见 startHeartbeatLoopIfNeeded。
  private heartbeatHandle: ReturnType<typeof setInterval> | null = null;
  // 僵尸清扫的挂起唤醒防误杀:上次 tick 时刻 + 清扫解禁时刻(见 SUSPEND_GAP_MS)。
  private lastTickAt = 0;
  private sweepBlockedUntil = 0;
  // 卡死守卫的挂起唤醒防误杀:上次心跳时刻(见 absorbSuspendGap)。
  private lastHeartbeatAt = 0;

  // In-flight run registry — 让 delete / pause 能真正中断已经在跑的 runner.fire()。
  //   inflightControllers: runId → AbortController (deleteRun 可精准 abort 单条)
  //   inflightByschedule:  scheduleId → Set<runId>   (delete/pause 一次 abort 全部)
  // 两个 map 在 fireOne / runNow 的 try 顶部注册,在 finally 中清理,确保不泄漏。
  private readonly inflightControllers = new Map<string, AbortController>();
  private readonly inflightByschedule = new Map<string, Set<string>>();
  // 被 silenceInflightRuns 标记为"本轮静默"的 runId。仅内存(进程重启丢失 →
  // 通知照发,fail-safe);fireOne/runNow 终态落库后清理对应条目。
  private readonly silencedRuns = new Set<string>();
  /** 在飞的保活拉起，按控制器登记。一个自动化可同时有多条在飞拉起（创建的后台
   * 拉起与首次投递的拉起重叠），全部各自登记：新拉起不得覆盖旧拉起的中止入口
   * （review r3 P1-A）。同一条记录同时承载「属于哪一行」——暂停行上的强制投递
   * 既不进 activeSchedules 也不进自动派发表，停机只能靠它并入释放目标（r21）——
   * 与「何时结算」，含钩子迟到成功后的放掉，停机返回前要等（r21）。 */
  private readonly residentEnsures = new Map<AbortController, ResidentEnsureRecord>();
  /** 在飞放掉的结算。放掉一进入就同步摘除持有登记（撤销归属必须立刻生效），
   * 只看登记表的话停机以为这条执行体已经交接完毕，钩子还在关闭进程就返回并拆
   * Host。停机返回前等它们落地，与在飞拉起同预算（review r28 Codex P2）。 */
  private readonly residentReleaseSettlements = new Set<Promise<void>>();
  /** 已成功拉起的持续运行执行体登记表（review r5）：手动强投可发生在非 active
   * 行上（任务列表允许强投暂停行），执行体持有状态不能只从自动派发登记表推断。
   * ensure 成功即登记、release 单点注销——停机经此遍历全部持有者，暂停/删除/
   * 编辑/过期/手动结算放掉时同步摘除。 */
  private readonly residentExecutorHolders = new Map<string, Schedule>();
  /**
   * claim 阶段被拆除打标的 runId:abortInflightAndWait 清扫时,attempt 已登记
   * (inflightAttempts)但尚未进入 inflightByschedule 的派发管线没有 controller 可
   * abort,登记点(registerInflight)又在其后的 await 之外——pause/delete/retire
   * 对这段管线原本不可见,认领通过后仍会向已拆除的任务投递(review r4)。打标 +
   * 派发端停机守卫合并判定 + 等待计数纳入,三点共同把 claim→register 窗口纳入
   * 既有等待机制。runId 全局唯一,残标无害;消费点与 finishInflightAttempt 双点
   * 清理。
   */
  private readonly claimTeardownAbortedRunIds = new Set<string>();

  /**
   * 持续运行拆除栅栏：pause / delete / update(受影响) 放掉执行体期间，行在库里
   * 还是 active —— 30s reload 与 fireOne 尾部回填会把它放回调度表，下个 tick
   * 就重新认领一个正在拆除的任务，旧执行体刚放掉又拉起新的（review r3 Codex P2）。
   * 执行点只设两处（tick 派发选环 + reload 回表），fireOne 尾部回填不派发、
   * 无需各自设防。栅栏生命周期用重入深度管理（enter/exit + try/finally 收口，
   * review r4）：手写清除点数量 = 逻辑出口数，新增一条抛出路径漏补一处 =
   * 永久 fail-closed 泄漏；finally 兜底把「新增 await 必须补出口」从纪律降为
   * 不变量（updateUnlocked 的守卫 throw 走递归、没有 catch 回滚，就是漏补
   * 实例）。进程级清零在 stop()（与 activeSchedules 同点）。
   */
  private readonly residentTeardownFences = new Map<string, number>();

  private enterResidentTeardownFence(id: string): void {
    this.residentTeardownFences.set(id, (this.residentTeardownFences.get(id) ?? 0) + 1);
  }

  private exitResidentTeardownFence(id: string): void {
    const depth = (this.residentTeardownFences.get(id) ?? 0) - 1;
    if (depth <= 0) this.residentTeardownFences.delete(id);
    else this.residentTeardownFences.set(id, depth);
  }

  /**
   * 生命周期换代门卫:一次写库/拉起在发起时属于这一段调度器生命周期,若返回时
   * `stop()` 已经换代,这段续体就是上一段生命周期的收尾——不得再回表、拉起执行体
   * 或广播,否则清理完成后会启动一个没人再扫的执行体(Codex P1 on #11577 的过期
   * 写入、Codex r17 P1 的 resume、Codex r18 P1 的 update 是同一族的三个落点)。
   * 同族所有落点共用这一把尺子,别在各自的续体里再手写一遍代次比较。
   */
  private outlivedSchedulerGeneration(generation: number, operation: string, scheduleId: string): boolean {
    if (generation === this.lifecycleGeneration) return false;
    this.logger?.info?.('scheduler: discarding continuation that outlived its scheduler generation', {
      operation,
      scheduleId,
    });
    return true;
  }
  // 瞬时前置检查故障（限流／超时／DNS）在 24 小时静默期内的 runId：落库生而已读、
  // 不外发通知、不顶任务、归档目标放回已归档；超过 1 天未恢复后不再加入此集合。
  private readonly quietFailedRuns = new Set<string>();
  // sessionId → 当前 in-flight runId 的反向映射。让 MCP 静默工具无需 agent 传 runId,
  // 直接按"是谁在调我"(调用方 session)定位本轮 run —— 把易漂移的 LLM 传参收回代码。
  //   sessionIdToRunId: sessionId → runId(正向,resolveInflightRunForSession 读)
  //   runIdToSessionId: runId → sessionId(反向,仅供 unregister 清理用,免去遍历)
  // 写入点:buildOnTurnActive 回调(runner 在 turn 被会话**接受后**才调,不在 send 之前)。
  // 刻意不在 onSessionBound(send 前)写:同一 session 上重叠的两个 run 里,被
  // SESSION_RUNNING 拒的那个永不写映射,不会覆盖/带走仍在执行的活跃 run 的映射
  // (codex review P2)。heartbeat 同 sessionId 跨轮复用 → 每轮接受时覆盖为最新活跃
  // runId,session 内 turn 串行,覆盖语义正确。清理点:unregisterInflight + stop。
  private readonly sessionIdToRunId = new Map<string, string>();
  private readonly runIdToSessionId = new Map<string, string>();
  // onSessionBound 早于 send accept,不能用于 sessionId→runId 解析;但显式
  // silenceRun(runId) 已经锁定了 run,可用该 sessionId 尽早广播静默抑制信号。
  private readonly runIdToBoundSessionId = new Map<string, string>();

  private readonly notifyForcedFailureHook?: SchedulerOptions['notifyForcedFailure'];
  private readonly isManagedWorkspaceDir?: (dir: string) => boolean;
  private readonly resolvePreRunPlugin?: (pluginId: string) => string;
  private readonly validateTargetSession?: SchedulerOptions['validateTargetSession'];
  private readonly validateModelSelection?: SchedulerOptions['validateModelSelection'];
  private readonly passive: boolean;
  private lastDbSyncAt = 0;
  /**
   * `listActive()` **从失败恢复成功**时前进的代次(见 tick 的 DB sync 块)。
   *
   * 只在「上次失败、这次成功」时 +1:存储一直健康时它不动,单飞登记照旧只等
   * settle —— listActive 正常而某一条 RPC 挂死属于局部故障,那期间未完成的调用
   * 仍是一条任务一份,不重新打开无界增长的口子(Codex P2 on #11577 的既有回归)。
   * 整体楔住期间它冻结,恢复的那一次让它前进,登记在旧代次上的孤儿
   * (守卫回读 / 过期写入压制 / 清扫 / 补排)下次被需要时退役换新
   * (Codex P2 on #12087)。
   */
  private listActiveGeneration = 0;
  /** 上一次 `listActive()` 是否失败;恢复成功时翻回 false 并推进代次。 */
  private listActiveFailed = false;
  /**
   * 每条任务最近一次**发出**的守卫回读的签发记号(见 armGuardLateApply)。
   * getGuardFallbackRead 发新读时换新;读 settle 后不删 —— 它要活到旧读的
   * 迟到收口跑完,才能把已退役读的回调作废(Greptile P1 on #12087)。
   */
  private readonly guardReadIssueTokens = new Map<string, object>();

  // ── 并发闸门状态 ──────────────────────────────────────────────────────────
  // fireOne / runNow 包装层在第一次 await 前同步写入 attempts，tick 直接读取 Map.size。
  // 这样既保留原计数的无超发窗口，又让每个占用都能追溯到具体 run/source/phase。
  private readonly maxConcurrentRuns: number;
  private readonly runStallMs: number;
  private readonly runStallAbortGraceMs: number;
  private readonly suspendGapMs: number;
  private readonly schedulerInstanceId: string;
  private readonly processId?: number;
  private readonly preGateStorageTimeoutMs: number;
  private lastPreGateTimeoutLogAt = 0;
  /** 过期写入换发到上限的告警节流时刻(见 logExpireWriteBackoff)。 */
  private lastExpireWriteBackoffLogAt = 0;
  private readonly inflightAttempts = new Map<string, InflightAttempt>();
  // Keep deadline edits visible while an automatic run is preparing/queued,
  // including edits that remove it from activeSchedules by expiring it.
  private readonly automaticDispatchSchedules = new Map<string, Schedule>();
  private readonly manualContinuations = new Set<string>();
  private readonly waitingSchedules = new Map<string, SchedulerWaitingSchedule>();
  private lastGateLogAt = 0;
  /**
   * 已被卡死守卫强制收口的 runId。这些 run 的槽位已收回、run 行已落终态、schedule
   * 已重排 —— 若 runner 事后才 settle(可能几小时后),它的终态落库与事件广播必须整体
   * 跳过,否则会把用户已经看到的 failed 覆写回 success、并二次重排 nextFireAt。
   * 只存内存:进程重启后这些 run 行已是终态,不需要再记。
   */
  private readonly abandonedRuns = new Set<string>();
  /**
   * 已知当前没有待恢复前置检查/中断失败的 scheduleId。create() 与成功/健康检查后置位;
   * 任何 failed / interrupted / stop() 清掉 —— 随后第一次 checkSucceeded 的 skipped 会立即补发
   * changed,保证旧版桌面与手机也能即时清除失败告警和未读红点,而常态连续空跳保持静默。
   */
  private readonly schedulesWithKnownCleanCheck = new Set<string>();
  /**
   * 排期补偿失败待重试的 schedule（key = scheduleId）。存储瞬时错误不能让一条活跃的
   * recurring 任务停摆到进程重启 —— 周期 DB sync 只重灌行、不会补 nextFireAt，僵尸清扫
   * 也只看 'running' 的 run 行（第十八轮 P1）。每个 tick 就地重试，成功即摘除。
   * 只存内存：真到了重启，start() 的归一本来就会补上。
   */
  private readonly pendingReplans = new Map<string, StalledClaimPlan>();
  /**
   * 每条任务最近一次**签发**的补排序号(见 replanAfterStalledClaim)。
   *
   * 换发出来的那次补排与被换发取代的那次共享同一条凭据、也就共享同一个 startedAt ——
   * 只按登记时刻分不出谁更新,旧那次迟到的失败会把已经成功的凭据重新上膛,之后每个
   * tick 都在给已经被新 run 认领的任务再排一次触发(Codex P1 on #12087)。
   * 序号在**签发**时单调递增(不是结论时),所以「比它新的一次已经发出」永远判得出来:
   * 旧那次的迟到结论(无论成功还是失败)都不再碰凭据。
   */
  private readonly replanLatestIssue = new Map<string, number>();
  /**
   * 补排写下的 nextFireAt 收据:每次补排落笔都留一份(值 + 签发序号 + 代次 +
   * 写入时那一版的 CAS 身份)。
   *
   * 用来识别「退役写入」—— 某次已被换发取代(或发端于上一代次)的补排写进库里的那个
   * 排期。指纹必须是**签发身份**而不是「已经到期」:并发闸门会刻意让合法到期的任务
   * nextFireAt 停在过去(等槽位),用户在补排挂起期间改出的排期也会在恢复前到期 ——
   * 那些行不是退役写入。拿时间当指纹会把它们 CAS 到未来、静默吞掉一次该触发的任务
   * (Codex P1 on #12087 的第二轮复评)。
   *
   * 光比 nextFireAt 的**数值**也不够:旧补排把时间 X 写进库、用户随后改了 cadence
   * 却恰好算出同一个 X 时,只比数值会把用户那一版误判成退役写入,接管过去就把用户
   * 这次的触发静默跳过。指纹因此绑在写入时那一版的 **CAS 身份 + 行修订**上(见
   * replanWriteIdentity):身份一致 = 行里这个值确实是我们写下的那一个,且行没有
   * 被后续更新推进过(防 ABA)。
   */
  private readonly replanWriteReceipts = new Map<string, ReplanWriteReceipt[]>();
  /** 补排签发序号(单调递增,见 replanLatestIssue)。 */
  private replanIssueSeq = 0;
  /**
   * 在途的过期回读（key = scheduleId）。CAS 败者后要回读真实行,这一读也可能超上限;
   * 超时后迟到收口必须用**原来那次**读的结果 —— 另起一次读,那次更慢(或失败)时
   * 这一行就丢了,缓存一直停在旧的(已过期)截止时间。同一任务只保留一份在途读,
   * 免得存储故障期间每 tick 堆一次读(Codex P1 on #11577)。值带登记时的 listActive
   * 代次:登记之后 listActive 成功过,下次需要时退役换新读(Codex P2 on #11577)。
   */
  private readonly pendingExpireReads = new Map<string, { read: Promise<Schedule | null>; generation: number }>();
  /**
   * 在途的排期补偿（key = scheduleId，值带**这一轮 run** 的 runId）。补排卡死时
   * (预闸门超时只放弃「等」,活儿还在跑),后续 tick 不能再对同一条任务重入 ——
   * 条目要等这次补排 settle 才摘掉,否则每 tick 都会再起一份,堆出无界的存储调用,
   * 反而饿死 due-fire(Codex P1 on #11577)。
   *
   * 压制只对**同一轮 run** 生效:任务被编辑重新触发又跑挂了新一轮时,新 run 的凭据
   * 顶替了旧条目,旧那一轮还挂在存储里的补排不能继续把新 run 的补排挡掉
   * (Codex P1 on #11577)。
   */
  private readonly inFlightReplans = new Map<string, {
    startedAt: number;
    attempt: Promise<void>;
    generation: number;
  }>();
  /**
   * 在途的派发守卫回读(key = scheduleId)。批量 listActive 超时后每条守卫都要
   * 回读一次(Codex P2 on #11577),而读同样可能挂死:不登记在途读的话,之后每个
   * 30 秒的 DB sync 块都会把同样的读再发一遍,存储故障期间未完成的 RPC 工作无界
   * 增长,把认领和过期写入也挤掉(Codex P1 on #11577)。同一任务只保留一份在途读,
   * settle 后清位;每条守卫仍各自挂上身份 guard 的迟到收口,迟到结果不丢。值带登记
   * 时的 listActive 代次:登记之后 listActive 成功过,下次需要时退役换新读
   * (Codex P2 on #11577)。
   */
  private readonly inFlightGuardReads = new Map<string, { read: Promise<Schedule | null>; generation: number }>();
  /**
   * 在途的僵尸清扫。与 inFlightReplans 同一类问题:markRunningAsInterrupted 永不
   * settle 时,预闸门超时只放弃「等」,活儿还在跑 —— 而清扫挂在每个 30 秒的 DB sync
   * 块里,之后每一轮都会再起一份,存储故障期间挂起的 DB/RPC 工作无界增长,把认领和
   * 过期写入的调用也挤掉(Codex P2 on #11577)。在途的那一份不再重入,settle 后清位;
   * 值带登记时的恢复代次:listActive 从失败恢复后,登记在旧代次上的孤儿清扫退役换新
   * (Codex P2 on #12087)。
   */
  private inFlightSweep: { sweep: Promise<void>; generation: number } | undefined;
  /**
   * 严格 cron 解析上线前可能落库的畸形 active 任务。清空 nextFireAt 若遇到存储故障，
   * 周期 DB 同步仍会读回旧的到期时间；在用户修正表达式前必须持续把它们隔离在内存里。
   */
  private readonly invalidScheduleIds = new Set<string>();

  constructor(opts: SchedulerOptions) {
    super();
    this.storage = opts.storage;
    this.replanStorage = replanRowStorage(opts.storage);
    this.runner = opts.runner;
    this.captureFireContext = opts.captureFireContext;
    this.createBackgroundInterval = opts.createBackgroundInterval ?? ((callback, delayMs) => setInterval(callback, delayMs));
    this.canTick = opts.canTick;
    this.assertScheduleAvailable = opts.assertScheduleAvailable;
    this.assertMutationAdmitted = opts.assertMutationAdmitted;
    this.noteMutationCommitted = opts.noteMutationCommitted;
    this.beforeAutomaticTimers = opts.beforeAutomaticTimers;
    this.canManageAutomaticSchedule = opts.canManageAutomaticSchedule;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.logger = opts.logger;
    this.tickIntervalMs = opts.tickIntervalMs ?? DEFAULT_TICK_MS;
    this.generateId = opts.generateId ?? defaultGenerateId;
    this.isManagedWorkspaceDir = opts.isManagedWorkspaceDir;
    this.resolvePreRunPlugin = opts.resolvePreRunPlugin;
    this.validateTargetSession = opts.validateTargetSession;
    this.validateModelSelection = opts.validateModelSelection;
    this.notifyForcedFailureHook = opts.notifyForcedFailure;
    this.passive = opts.passive ?? false;
    this.maxConcurrentRuns = Math.max(1, opts.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS);
    // 0 / 负值 = 关闭卡死守卫(逃生阀:守卫误伤时宿主可一键停掉,不必回滚版本)。
    this.runStallMs = opts.runStallMs ?? RUN_STALL_MS;
    this.runStallAbortGraceMs = Math.max(
      0,
      opts.runStallAbortGraceMs ?? RUN_STALL_ABORT_GRACE_MS,
    );
    this.suspendGapMs = Math.max(0, opts.suspendGapMs ?? SUSPEND_GAP_MS);
    this.schedulerInstanceId = opts.instanceId ?? `scheduler-${defaultGenerateId()}`;
    this.processId = opts.processId;
    this.preGateStorageTimeoutMs =
      typeof opts.preGateStorageTimeoutMs === 'number' &&
      Number.isFinite(opts.preGateStorageTimeoutMs) &&
      opts.preGateStorageTimeoutMs > 0
        // 钳进 setTimeout 的合法区间:超 2^31-1 的值会被 Node 按 1ms 触发。
        ? Math.min(Math.max(1, Math.floor(opts.preGateStorageTimeoutMs)), 2_147_483_647)
        : DEFAULT_PRE_GATE_STORAGE_TIMEOUT_MS;
  }

  /**
   * workingDir 指向 app 管理的对话工作区时归一成对话任务。
   * agent 在对话里建/改任务时常把自己的 cwd(对话的随机管理目录)当 workingDir
   * 传进来 —— 这个目录是实现细节,按 project 对待会让任务与生成的会话错误地
   * 归入项目分组。命中时清掉 workingDir(runner 每次 fire 另行分配)并强制
   * workspaceKind='dialogue'。create 与 update 共用。
   */
  private normalizeManagedWorkingDir<
    T extends { workingDir?: string; workspaceKind?: Schedule['workspaceKind'] },
  >(input: T): T {
    const dir = (input.workingDir ?? '').trim();
    if (!dir || !this.isManagedWorkspaceDir?.(dir)) return input;
    return { ...input, workingDir: undefined, workspaceKind: 'dialogue' };
  }

  // ===== 持续运行（resident lifecycle）====

  /**
   * 持续运行投递前保证执行体就绪（spec「触发是投递」）。钩子在事件硬上限内
   * 未返回即抛错，本轮由调用方以失败收尾；中止信号直达钩子。
   */
  private async ensureResidentExecutorForFire(
    schedule: Schedule,
    outerSignal: AbortSignal,
    budgetMs?: number,
  ): Promise<void> {
    if (!this.runner.ensureResidentExecutor) {
      throw new Error('Resident executor is not ready: runner does not implement ensureResidentExecutor');
    }
    // 停机准入否定（review r31 Codex P2-A）：stop() 在第一个 await 之前就置位
    // stopRequested，而 lifecycleGeneration 要等排空完才递增——只看代次的话，
    // 卡在 storage.update() 里的 resume/update 续体可以在停机快照之后从这里
    // 拉起执行体，停机漏掉这个新持有者。判据挂在唯一的拉起入口上，停机一旦
    // 开始就不可能再有新执行体诞生，停机侧不需要复扫。
    if (this.stopRequested) {
      throw new Error('Resident executor ensure rejected: scheduler stop has begun');
    }
    const config = resolveResidentConfig(schedule.residentConfig);
    const capMs = budgetMs ?? config.eventHardCapMs;
    // 控制器在本函数登记，fire/quiet 两路共用：暂停/删除/停机经
    // abortResidentEnsure 能中止任意一路在飞的拉起（review r2 P1-1）。
    // 重叠拉起各自登记、settle 只摘自己（review r3 P1-A）。
    const controller = new AbortController();
    const { id } = schedule;
    let markEnsureSettled!: () => void;
    const ensureSettlement = new Promise<void>((resolve) => {
      markEnsureSettled = resolve;
    });
    const record: ResidentEnsureRecord = {
      schedule,
      controller,
      settlement: ensureSettlement,
      markSettled: markEnsureSettled,
      hookSettled: false,
      handoffDone: false,
      aborted: false,
    };
    this.residentEnsures.set(controller, record);
    const settle = (): void => this.settleResidentEnsure(record);
    // 强行收尾（钩子没起或已注定中止）：这条拉起不再需要被中止，登记当场摘。
    const finishEnsure = (): void => {
      record.hookSettled = true;
      record.handoffDone = true;
      settle();
    };
    // 登记要同时盖住两件事才允许摘除（review r2 P1-2 + r16 Codex P1）：
    //  1. 钩子自身 settle：race 超时后钩子仍可能在跑，编辑/删除/停机要还能
    //     经 abortResidentEnsure 中止它；
    //  2. 交接完成：钩子 settle 与「登记持有者」之间有一步续体调度，这期间若
    //     已摘登记，stop()/pause/delete 扫描既看不到持有者（还没登记）也看不到
    //     在飞拉起（已摘）——续体随后登记持有者落在快照之外，执行体绕过停机存活。
    const markHookSettled = (): void => {
      record.hookSettled = true;
      settle();
    };
    // 中止观察必须先于钩子启动就绪（review r3 N-2）：abort 监听先挂，再处理
    // 已中止的外层 signal——AbortSignal 不重播已发生的 abort，后挂的监听
    // 永远不触发，race 就看不到这次中止，慢钩子仍会被调起。
    const abortPromise = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('resident executor ensure aborted')), { once: true });
    });
    abortPromise.catch(() => {}); // race 定胜负后吞掉迟到的 reject，避免 unhandled rejection
    // 外层 signal（投递轮的 run signal / quiet 的哑 signal）转发给控制器；
    // 已中止的 signal 不会再触发事件，必须先行短路（review r2 P2-5）。
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', () => controller.abort(), { once: true });
    // 结局已定为中止：不再调钩子，按中止收尾（review r3 N-2）。
    if (controller.signal.aborted) {
      finishEnsure();
      throw await abortPromise;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hookPromise: ReturnType<NonNullable<ScheduleRunner['ensureResidentExecutor']>> | undefined;
    try {
      // 条目挂在钩子自身的 settle 上而非 race 上：race 超时后钩子还在跑，
      // 此时编辑/删除仍要能经 abortResidentEnsure 中止它（review r2 P1-2）。
      try {
        hookPromise = this.runner.ensureResidentExecutor({
          schedule,
          config,
          signal: controller.signal,
        });
      } catch (syncErr) {
        // 钩子同步 throw（预检失败、未返回 promise）：不存在「迟到成功」，
        // 当场收尾 controller 直接冒泡，不挂迟到来排水——静默 rejection 会
        // 走迟来排水路径，对从未启动的执行体误调 release（review r9 Codex P2：
        // 核心诉求是登记必须收尾）。
        finishEnsure();
        throw syncErr;
      }
      // 钩子成败只决定 race 结果；登记摘除在「胜出交接」或「迟到成功排水」里做。
      void hookPromise.catch(() => {}).then(markHookSettled, markHookSettled);
      const ensured = await Promise.race([
        hookPromise,
        abortPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            try { controller.abort(); } catch { /* 已中止 */ }
            reject(new Error(`Resident executor is not ready within ${capMs}ms`));
          }, capMs);
        }),
      ]);
      // 胜出与「登记持有者」之间不得有 await：登记与上面 settle() 之间若插入
      // 轮次，扫描就可能落在两者之间的空档上（见 settle 注释）。先登记持有者
      // 再摘登记，两个动作同步完成；若这期间已被 abortResidentEnsure 摘走，
      // 说明拆除/停机已认领这条拉起——持有登记不得复活，直接放掉执行体
      // （review r16 Codex P1）。
      const stillRegistered = this.residentEnsures.has(controller) && !record.aborted;
      if (!stillRegistered) {
        record.handoffDone = true;
        settle();
        await this.releaseResidentExecutorQuiet(schedule);
        finishEnsure();
        throw new Error('resident executor ensure aborted');
      }
      // 执行体就绪即登记持有（review r5 A2）：登记表是停机的完整释放目标源，
      // 覆盖手动强投在非 active 行上建立的持有。
      this.residentExecutorHolders.set(id, schedule);
      finishEnsure();
      return ensured;
    } catch (err) {
      // 本路不再认领执行体，但登记不摘（review r2 P1-2：钩子可能仍在跑，
      // 编辑/删除仍要能中止它）；钩子真正落地后由下面排水收尾。
      record.handoffDone = true;
      // race 已判负（中止/超时）：钩子可能无视 signal 迟到成功，留下一个新就绪
      // 却无人认领的执行体——持有登记只发生在 race 胜出路径（review r6 Codex P2）。
      // 迟到的成功此刻若既无持有、也无在飞拉起即将认领（它胜出后会登记持有），
      // 就地放掉，不留孤儿；有在飞拉起时放行，避免跟新持有打架。
      if (hookPromise) {
        // 结算覆盖「迟到的成功 + 它引出的放掉」：停机等这份结算，才能保证
        // 返回时钩子创建的执行体已经被放掉（review r21 Codex P2）。
        void hookPromise.catch(() => {}).then(async () => {
          try {
            // markHookSettled 已在挂钩时执行（hookSettled=true）；这里补交接收尾。
            settle();
            if (this.residentExecutorHolders.has(id)) return;
            if (this.hasResidentEnsure(id)) return;
            await this.releaseResidentExecutorQuiet(schedule);
          } finally {
            finishEnsure();
          }
        });
      } else {
        finishEnsure();
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 启用/恢复/配置变更后按当前配置拉起执行体；失败只记日志，不阻断调用流程。
   * 返回已接住失败的 Promise：发射后调用点 fire-and-forget，编辑/恢复等
   * 用户操作点可 await 以获得确定性的放掉→拉起时序。 */
  private ensureResidentExecutorQuiet(
    schedule: Schedule,
    options?: { budgetMs?: number },
  ): Promise<void> {
    // 控制器登记/清理在 ensureResidentExecutorForFire 内（fire/quiet 共用）。
    return this.ensureResidentExecutorForFire(schedule, new AbortController().signal, options?.budgetMs)
      .catch((err) => {
        // 停机拒绝是预期结果，不是故障：记 info，别在退出时为每条自动化刷 warn。
        const rejectedByStop = this.stopRequested;
        const level = rejectedByStop ? 'info' : 'warn';
        this.logger?.[level]?.('scheduler: resident executor ensure failed', {
          scheduleId: schedule.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /** 中止在飞的保活 ensure（该自动化的全部拉起）：放掉/停机前先调，
   * 防止钩子迟到的拉起复活旧执行体。 */
  private abortResidentEnsure(scheduleId: string): void {
    for (const record of [...this.residentEnsures.values()]) {
      if (record.schedule.id !== scheduleId || record.aborted) continue;
      // 先置位再中止：中止观察者可能同步跑续体，未置位就会被当成仍在册。
      record.aborted = true;
      try {
        record.controller.abort();
      } catch {
        // abort 观察者抛错也按已中止处理
      }
    }
  }

  /** 登记摘除的唯一出口：钩子 settle 与交接完成两者齐备才摘。 */
  private settleResidentEnsure(record: ResidentEnsureRecord): void {
    if (!record.hookSettled || !record.handoffDone) return;
    if (!this.residentEnsures.delete(record.controller)) return;
    record.markSettled();
  }

  /** 该自动化是否还有在飞拉起。判据取在最后一个 await 之后（codex r27 P2）。 */
  private hasResidentEnsure(scheduleId: string): boolean {
    for (const record of this.residentEnsures.values()) {
      if (record.schedule.id === scheduleId && !record.aborted) return true;
    }
    return false;
  }

  /** 持续运行终结（到期/用尽）的统一收口：中止在飞拉起 → 中止并等待在飞
   * 事件结算 → 放掉执行体。过期悬挂没有监督器兜底——行已不在 activeSchedules，
 * stop() 扫不到，心跳新鲜会一直续（review r2 P1-3）。放掉不打断正在处理的
 * 事件，与停机/暂停/删除同序（spec「停用与删除时放掉执行体」，review r3 P1-C）。到期
 * 放掉本身是 review P1-4 的工程决定，spec 原文未列。调用点 fire-and-forget：
 * 两条异步链各有上限（中止等待 5s / 放掉 stopGraceMs），不占 tick 预算。 */
  private retireResident(row: Schedule | undefined | null, settlingRunId?: string): void {
    if (!row || row.lifecycle !== 'resident' || row.status !== 'expired') return;
    this.abortResidentEnsure(row.id);
    // 豁免结算中的 run 自己：结算路径里它的 attempt 尚未由外层 finally 注销，
    // 不豁免会让每轮过期收口空等一个轮询周期（用尽放掉回归）。
    void this.abortInflightAndWait(row.id, settlingRunId ? new Set([settlingRunId]) : new Set()).then(() => {
      // 复查与真正动钩子必须与用户态 CRUD 同序（review r31 Codex P2-B）：慢 release
      // 与复活交错时，旧收口会关掉接任者——用户把期限接上、updateUnlocked 拉起
      // 替代者，旧 release 随后又把替代者停掉，留下「active 却没有执行体」。
      // 判据只在该 schedule 的临界区里取一次（单一判据点），排队的 CRUD 与本次
      // 收口因此不可能交错。临界区不跨越 abortInflightAndWait：收口等 in-flight
      // run 结算时空占着锁，会把 resume/runNow 挡在门外形成自锁（r29 回归形态）。
      void this.serializeScheduleMutation(row.id, async () => {
        // 等待上限内可能插进一次 resume（review r4 Greptile P1-B）：结算时刻复检
        // 行身份，已按当前 active 配置回表（复活）就保住执行体不放掉。注意只认
        // 非 expired 行：到期收口自身也会短暂带着已过期行在册，只看成员关系会把
        // 正常过期误判成复活（用尽放掉回归）。
        const current = this.activeSchedules.get(row.id);
        if (current && current.status !== 'expired') return;
        // 手动强投正在用这个执行体时不许放掉（review r32 Codex P2）：expired 行早
        // 在收口前就离册，上面的复查看不到它；abortInflightAndWait 又刻意跳过
        // run-now 源，于是「用户点了立即运行、事件还在跑」和「收口放掉执行体」
        // 能同时发生。放过之后由手动结算的 releaseUnownedPausedHolderFor 兜底。
        if (this.hasInflightManualUse(row.id)) return;
        await this.releaseResidentExecutorQuiet(row);
      });
    });
  }

  /** 放掉执行体；等待上限 stopGraceMs，超时经 signal 通知钩子后继续——钩子
   * 无视 signal 时由监督器心跳超时兜底（变更 3）。失败只记日志。所有终结
   * 路径（停机/删除/暂停/编辑/过期收口）共用，卡死的释放钩子不拖死调用方
   * （review r3 P2-D）。 */
  private releaseResidentExecutorQuiet(schedule: Schedule): Promise<void> {
    const release = this.performResidentExecutorRelease(schedule);
    // 放掉登记为在飞结算（review r28 Codex P2）：持有登记在进入时就同步摘除了
    // （撤销归属必须立刻生效），只看登记表的话 stop() 会以为这条执行体已经交接
    // 完毕，钩子还在关闭进程就返回并拆 Host。放掉自身两条异步链都有上限、不会
    // reject，登记只用于停机等待。
    this.residentReleaseSettlements.add(release);
    const forget = (): void => {
      this.residentReleaseSettlements.delete(release);
    };
    void release.then(forget, forget);
    return release;
  }

  private performResidentExecutorRelease(schedule: Schedule): Promise<void> {
    // 单点注销（review r5）：所有放掉路径都经此函数，持有登记同步摘除。
    // 没有 release 钩子就不能当作「已清理」：准入已要求双钩子（codex r20 P2），
    // 能走到这里的只有降级宿主或测试替身，执行体此时确实无人接走——记 warn
    // 让现场可见，不要静默当成清理成功。
    this.residentExecutorHolders.delete(schedule.id);
    if (!this.runner.releaseResidentExecutor) {
      this.logger?.warn?.('scheduler: resident executor release hook missing', {
        scheduleId: schedule.id,
      });
      return Promise.resolve();
    }
    const controller = new AbortController();
    const capMs = resolveResidentConfig(schedule.residentConfig).stopGraceMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {
          // 已中止
        }
        this.logger?.warn?.('scheduler: resident executor release timed out', {
          scheduleId: schedule.id,
          capMs,
        });
        resolve();
      }, capMs);
    });
    let invoked: Promise<void>;
    try {
      invoked = Promise.resolve(
        this.runner.releaseResidentExecutor({ schedule, signal: controller.signal }),
      );
    } catch (syncErr) {
      // 钩子同步 throw（review r9 Codex P2）：转 rejection 走同一条安静
      // 失败路径。update/delete 在栅栏在持窗口里调用本函数，同步异常
      // 向上冒泡会把栅栏卡到 stop()。
      invoked = Promise.reject(syncErr);
    }
    return Promise.race([
      invoked.catch((err) => {
        this.logger?.warn?.('scheduler: resident executor release failed', {
          scheduleId: schedule.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }),
      timeoutPromise,
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.stopRequested = false;
    // 启动同样受生命周期代次约束（review r24 Codex P2）：装载、过期清理、启动
    // 通知都要等 storage，期间宿主可能已经 stop()（退出 / 切账号）。stop 的续体
    // 会清表并发起放掉，启动的续体若接着补装 tick、拉起执行体，就把已经关掉的
    // 调度器又复活了。代次在第一条 await 之前采样，返回后变了即放弃本轮启动；
    // 同代内只是 stop 先到（换代发生在 stop 末尾），用 stopRequested 识别。
    const startupGeneration = this.lifecycleGeneration;
    const loadedDuringStartup = new Map<string, Schedule>();
    const startupSuperseded = (): boolean => {
      if (this.lifecycleGeneration === startupGeneration && !this.stopRequested) {
        return false;
      }
      // 只撤本轮自己装入的条目（按引用比对）：换代之后新周期可能已经接管内存表，
      // 删它的副本会把新启动的装载结果也抹掉。
      for (const [id, schedule] of loadedDuringStartup) {
        if (this.activeSchedules.get(id) === schedule) this.activeSchedules.delete(id);
      }
      return true;
    };
    // 隔离名单只描述本次运行周期里看到的存量坏记录。stop() 后再 start()
    // 必须从持久化事实重新判定，不能把已删除或已修正任务的 id 带进新周期。
    this.invalidScheduleIds.clear();
    // 被动模式:不装 tick 时钟、不做僵尸清理(可能误伤另一个活跃实例正在跑的
    // run)、不预载 activeSchedules(反正不 tick)。CRUD / runNow 照常可用。
    if (this.passive) {
      this.started = true;
      this.logger?.info?.('scheduler: started in passive mode (auto-fire disabled for this instance)');
      return;
    }
    // 先清理残留的 'running' 僵尸：app 关闭/崩溃时正在跑的 run 没机会走到
    // fireOne 的 finally 分支，DB 里仍是 status='running'。这里改写为
    // 'interrupted' 给 UI 区分，并防止未读 badge 永远卡着不消化。
    // 只清心跳过期的行——共库的另一个活实例正在跑的 run 心跳仍新鲜，绝不能
    // 误标（曾把对方 in-flight 心跳 run 标成 interrupted，在对方静默完成后
    // 给本实例 UI 留下一个永远消不掉的假失败红点）。刚崩溃（<过期窗口）的
    // 自家僵尸此处会被暂时放过，由运行期周期清扫（见 tick）在窗口过后收尾。
    const startNow = this.clock.now();
    try {
      const affected = await this.storage.markRunningAsInterrupted(
        startNow - RUN_HEARTBEAT_STALE_MS,
      );
      if (affected.length > 0) {
        this.logger?.info?.(
          `scheduler: marked ${affected.length} stale running run(s) as interrupted`,
        );
      }
    } catch (err) {
      this.logger?.error?.('scheduler: markRunningAsInterrupted failed', err);
    }
    // 运行期清扫也从"启动 + 完整过期窗口"后才开始:启动时未过期的行要么是活
    // 实例的(会持续续期),要么是刚死的僵尸(过窗口后自然过期),都不必抢着判。
    this.sweepBlockedUntil = startNow + RUN_HEARTBEAT_STALE_MS;
    const loadIntoActive = (schedule: Schedule): void => {
      this.activeSchedules.set(schedule.id, schedule);
      loadedDuringStartup.set(schedule.id, schedule);
    };
    const actives = await this.storage.listActive();
    if (startupSuperseded()) return;
    const now = this.clock.now();
    this.lastTickAt = now;
    for (const sch of actives) {
      if (startupSuperseded()) return;
      if (this.canManageAutomaticSchedule?.(sch) === false) continue;
      if (await this.expireSchedule(sch, this.clock.now())) continue;
      // 注意：这里**不做** intervalMs 回填。曾有一段"老数据迁移"逻辑会把 interval
      // 形态 cron（`*/10 * * * *` 等）的任务在启动时打上 intervalMs——但它无法区分
      // 老数据和新建任务，MCP 创建的纯 cron 任务会被误转成 interval 语义并永久冻结
      // 节奏（cron 后续怎么改都不生效）。迁移已于 2026-05 上线并跑了一个月，存量
      // 老任务均已转换完，该逻辑只剩误伤，故移除。
      let current = sch;
      let next: number | undefined;
      // A claimed Once with unfinished work waits for explicit Continue. Do
      // not recreate its initial prompt while preserving the active schedule
      // and original lastFiredAt ownership used by recovery completion.
      const unfinishedOnce = await this.hasUnfinishedOnceClaim(current);
      // A second instance must not turn another owner's in-flight claim into a
      // fresh periodic slot merely because claimDueFire cleared nextFireAt.
      if (current.recurring && current.nextFireAt === undefined &&
        await this.storage.hasFreshRunningRuns(current.id, now - RUN_HEARTBEAT_STALE_MS)) {
        loadIntoActive(current);
        continue;
      }
      try {
        next = unfinishedOnce ? undefined : computeNextFireAt(current, now);
        this.invalidScheduleIds.delete(current.id);
      } catch (err) {
        // 旧版本曾接受 parseInt 可部分解析的畸形 cron（例如 `5abc * * * *`）。
        // 升级后严格解析会拒绝它们，但一条存量坏记录不能让整个 scheduler 启动失败。
        // 清空旧的 nextFireAt，保留记录供用户修正；内存副本同样禁用，避免陈旧时间误触发。
        this.logger?.warn?.('scheduler: skipped invalid active schedule during startup', {
          scheduleId: current.id,
          error: String(err),
        });
        this.invalidScheduleIds.add(current.id);
        try {
          const updated = await this.storage.update(current.id, { nextFireAt: undefined });
          current = updated ?? { ...current, nextFireAt: undefined };
        } catch (clearErr) {
          current = { ...current, nextFireAt: undefined };
          this.logger?.warn?.('scheduler: failed to clear invalid schedule nextFireAt', {
            scheduleId: current.id,
            error: String(clearErr),
          });
        }
        loadIntoActive(current);
        continue;
      }
      if (next !== current.nextFireAt) {
        const updated = await this.storage.update(current.id, { nextFireAt: next });
        if (updated) current = updated;
        else current = { ...current, nextFireAt: next };
      }
      loadIntoActive(current);
    }
    if (startupSuperseded()) return;
    try {
      await this.beforeAutomaticTimers?.(this.activeSchedules.values());
    } catch (error) {
      this.logger?.warn?.('scheduler: startup notice failed', error);
    }
    // 通知也是等待点：等待期间 stop() 可能在清理之后回来，这里再核一次代次，
    // 避免停止之后又拉起执行体、装回 tick（review r24 Codex P2）。
    if (startupSuperseded()) return;
    // 启动装载完成后拉起全部活跃持续运行执行体（spec「生命周期」）；失败只记
    // 日志。被动实例（passive）不走这里 —— start() 已提前返回。
    for (const schedule of this.activeSchedules.values()) {
      if (schedule.lifecycle === 'resident') {
        // 启动序列是用户操作点，等待预算同 create/resume/update 用
        // startTimeoutMs，不占 eventHardCapMs（review r2 P2-4）。
        void this.ensureResidentExecutorQuiet(schedule, {
          budgetMs: resolveResidentConfig(schedule.residentConfig).startTimeoutMs,
        });
      }
    }
    // 刚做完全量加载,视作一次已完成的 DB 同步。
    this.lastDbSyncAt = now;
    if (startupSuperseded()) return;
    const tickHandle = this.createBackgroundInterval(() => {
      if (this.tickHandle !== tickHandle) return;
      this.tick().catch((err) => this.logger?.error?.('scheduler tick error', err));
    }, this.tickIntervalMs);
    this.tickHandle = tickHandle;
    this.started = true;
  }

  private async hasUnfinishedOnceClaim(schedule: Schedule): Promise<boolean> {
    return !schedule.manual && !schedule.recurring && schedule.nextFireAt === undefined &&
      schedule.lastFiredAt === undefined && await this.storage.hasUnfinishedRuns(schedule.id);
  }

  async stop(options?: { interrupted?: boolean }): Promise<void> {
    this.stopRequested = true;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    this.started = false;
    // Fence late provider-close events before aborting any runner. A normal app
    // exit interrupts work; it is neither a user cancellation nor a run failure.
    const interrupted = options?.interrupted
      ? [...this.inflightAttempts.values()].filter((run) =>
          run.phase !== 'finalizing' && this.runIdToSessionId.has(run.runId) &&
          !this.abandonedRuns.has(run.runId))
      : [];
    for (const run of interrupted) this.abandonedRuns.add(run.runId);
    // 切账号 / 进程退出前主动 abort 所有 in-flight —— 不然 runner 还在跑,事件流
    // 已断,run 行 stuck 在 'running'(心跳过期后由任一实例的清扫/start() 兜底,
    // 但当下的 agent 子进程仍在烧 token)。
    for (const controller of this.inflightControllers.values()) {
      try { controller.abort(); } catch (err) {
        this.logger?.warn?.('scheduler.stop: controller.abort threw', err);
      }
    }
    // 应用关闭：spec「停用与删除时放掉执行体」原文「先中止并等待其结束，再放
    // 掉」（review P1-5）。在飞等待预算由 abortInflightAndWait 自带上限，退出
    // 不被拖死。被动实例没有装载任务。
    // 派发中的任务已被 tick 从 activeSchedules 摘走，只留在 automaticDispatchSchedules
    // （runId 键，见 tick 认领注释）。stop 必须合并两处再按 id 去重，否则在飞事件的
    // 执行体既不被 abort ensure 也不被放掉，成为孤儿（review r3 Codex P1）。
    const residentById = new Map<string, Schedule>();
    // 持有登记表并入目标源（review r5 P1）：手动强投在非 active 行上建立的
    // 执行体持有不在 activeSchedules/automaticDispatchSchedules 内，只看这两张
    // 表停机会漏放。
    for (const s of [...this.activeSchedules.values(), ...this.automaticDispatchSchedules.values(), ...this.residentExecutorHolders.values()]) {
      if (s.lifecycle === 'resident') residentById.set(s.id, s);
    }
    const residentStopTargets = [...residentById.values()];
    for (const schedule of residentStopTargets) this.abortResidentEnsure(schedule.id);
    await Promise.all(residentStopTargets.map((schedule) => this.abortInflightAndWait(schedule.id, new Set())));
    // spec「停用与删除时放掉执行体」原文「之后才落库或返回」：放掉也等——上限
    // 在共用放掉函数内（stopGraceMs，超时先中止钩子信号），退出不被拖死
    // （review r2 P2-1，review r3 P2-D 收敛到共用函数）。
    // 排水窗口重扫（review r11 Codex P1）：排水期间完成回滚的 pause/update
    // 会按旧配置补拉执行体，其持有登记发生在上方目标快照之后；在飞拉起的
    // 控制器同理。把登记表快照并入放掉集、中止新拉起（幂等），迟到的钩子
    // 成功由共用排水钩子放掉，不留孤儿执行体越过 stop()。
    const residentReleaseTargets = new Map<string, Schedule>(residentStopTargets.map((s) => [s.id, s]));
    for (const [holderId, holder] of this.residentExecutorHolders) residentReleaseTargets.set(holderId, holder);
    // 在飞拉起既是中止目标也是释放目标，先快照行：abortResidentEnsure 会摘掉登记。
    const pendingEnsureSchedules = [...this.residentEnsures.values()].map((record) => record.schedule);
    for (const pending of pendingEnsureSchedules) this.abortResidentEnsure(pending.id);
    // 在飞拉起同样是释放目标（review r21 Codex P2）：暂停行上的强制投递既不在
    // activeSchedules/自动派发表内，交接前也没有持有登记，上面两张表都构造不出
    // 目标；只中止挡不住无视 signal 的钩子，它迟到成功会在 stop() 返回后创建
    // 执行体。放掉本身幂等，先补目标不影响未拉起的情形。
    for (const pendingSchedule of pendingEnsureSchedules) {
      if (pendingSchedule.lifecycle === 'resident') residentReleaseTargets.set(pendingSchedule.id, pendingSchedule);
    }
    await Promise.all([...residentReleaseTargets.values()].map((schedule) => this.releaseResidentExecutorQuiet(schedule)));
    // 迟到成功的执行体由各自的结算路径放掉（放掉已并入结算）；等它们落地再返回，
    // 否则停机返回后执行体仍可能被钩子创建出来。预算同其余排水窗口，超时只
    // 留 warn，不拖死退出（review r21 Codex P2）。
    const unsettledEnsures = await this.waitForResidentEnsureSettlement();
    if (unsettledEnsures > 0) {
      this.logger?.warn?.('scheduler.stop: resident executor ensures did not settle before the shutdown wait budget', { remaining: unsettledEnsures });
    }
    // 结算期间胜出的交接会把持有者登记在快照之后（race 已定、续体还没跑），
    // 这一步把它们一并放掉：停机返回时登记表必须为空（review r21 Codex P2）。
    const lateHolders = [...this.residentExecutorHolders.values()];
    if (lateHolders.length > 0) {
      await Promise.all(lateHolders.map((schedule) => this.releaseResidentExecutorQuiet(schedule)));
    }
    // 在飞放掉也要等（review r28 Codex P2）：暂停/删除/编辑派出的放掉已同步摘除
    // 持有登记，上面三张表都构造不出这条目标；不等就会让钩子在 Host 拆除之后才
    // 关闭进程。预算同上，不拖死退出。
    const unsettledReleases = await this.waitForResidentReleaseSettlement();
    if (unsettledReleases > 0) {
      this.logger?.warn?.('scheduler.stop: resident executor releases did not settle before the shutdown wait budget', { remaining: unsettledReleases });
    }
    if (options?.interrupted) {
      // A returned runner no longer owns a live turn, but its original terminal
      // writes still own the attempt. Keep those writes (and silence) alive.
      // Release other attempts synchronously so delayed setup cannot dispatch.
      for (const attempt of [...this.inflightAttempts.values()]) {
        if (attempt.phase === 'finalizing') continue;
        this.unregisterInflight(attempt.scheduleId, attempt.runId);
        this.silencedRuns.delete(attempt.runId);
        this.quietFailedRuns.delete(attempt.runId);
        this.finishInflightAttempt(attempt.runId);
      }
      const remaining = await this.waitForRunSettlement(() => this.inflightAttempts.size);
      if (remaining > 0) {
        this.logger?.warn?.('scheduler.stop: terminal storage writes did not settle before the shutdown wait budget', { remaining });
      }
    }
    if (this.inflightAttempts.size > 0) {
      const now = this.clock.now();
      this.logger?.info?.('scheduler: releasing in-flight runs on stop', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        inFlightBefore: this.inflightAttempts.size,
        inFlightAfter: 0,
        runs: this.describeInflightRuns(now),
      });
    }
    this.inflightAttempts.clear();
    this.waitingSchedules.clear();
    this.inflightControllers.clear();
    this.inflightByschedule.clear();
    this.consecutiveDeferrals.clear();
    // abandonedRuns **刻意不清**:stop 只是发出 abort,被强制收口过的 run 的 runner
    // 可能仍在跑、几分钟后才 settle。清掉保护会让那次迟到 settle 覆写用户已看到的
    // failed 并二次重排 schedule(review #944 P1)。集合只存 runId,留到进程退出无成本。
    this.stopHeartbeatLoopIfIdle();
    this.sessionIdToRunId.clear();
    this.runIdToSessionId.clear();
    this.runIdToBoundSessionId.clear();
    // silencedRuns 与上面同为 runId 键控登记,必须随 stop 一起清:留着会让重启后
    // 第一次 begin 的不变量断言把它当悬挂登记抛错(codex review P1)。语义上也与
    // silenceRun 文档一致 —— 标记丢失的安全方向就是照常通知。
    this.silencedRuns.clear();
    // 无响应钩子的拉起登记不留给下一代（已在上方预算内等过结算）：清掉只丢
    // 跟踪，迟到成功的放掉仍由各自结算闭包完成（review r21 Codex P2）。
    this.residentEnsures.clear();
    // 在飞放掉的登记同理：已在上方预算内等过结算，清掉只丢跟踪；迟到落地仍会
    // 执行钩子的既有收尾（review r28 Codex P2）。
    this.residentReleaseSettlements.clear();
    this.quietFailedRuns.clear();
    this.activeSchedules.clear();
    // 拆除栅栏随生命周期一起清零（段内泄漏的 fail-closed 条目不能带进新周期）。
    this.residentTeardownFences.clear();
    // 生命周期换代:stop 之前发起、之后才回来的回调(迟到过期写入收口)不得再改
    // 本地状态或广播事件(Codex P1 on #11577)。
    this.lifecycleGeneration += 1;
    // 挂死的过期写入不会 settle,它的登记不能跨生命周期留着:否则重启后的调度器
    // 会以为「这条任务还有在途过期写入」而永远不再发过期写入。promise 本身取消
    // 不了,但它的迟到结果已被上面的代次挡住。
    this.pendingExpireWrites.clear();
    // 在途计数同理:上一段生命周期那些挂死的过期写入不再占用新用户的换发额度。
    // 按 token 记的集合整体清掉 —— 那些挂死请求的迟到 settle 会发现自己那条
    // token 已经不在集合里,不会去动新一段生命周期的计数(见 trackOutstandingRequest)。
    this.outstandingRequests.clear();
    // 被探测退役、底层请求仍在途的那些同理:上一段生命周期的退役请求不能占着
    // 新用户的真实在途额度。
    this.outstandingOrphans.clear();
    // 通道回包证据同理:上一段生命周期攒下的「存储是活的」不该给新用户的探测
    // 直接开绿灯(它自己先回一次包才算数)。
    this.lastStorageResponseAt = 0;
    // 在途的过期回读同理:挂死的读取消不了,登记也不能跨生命周期留着(否则重启
    // 后的调度器会一直复用上一段生命周期那一份挂死的读)。
    this.pendingExpireReads.clear();
    // 在途补排同理:上一段生命周期的补排可能永远不 settle,不能让它把新用户的
    // 补排挡在门外。
    this.inFlightReplans.clear();
    this.replanLatestIssue.clear();
    this.replanWriteReceipts.clear();
    // 探测节奏同理:上一段生命周期攒下的退避不该让新用户的探测一直等。
    this.outstandingProbes.clear();
    // 在途清扫同理:挂死的那一份不能把新用户的清扫一直挡在门外。
    this.inFlightSweep = undefined;
    // 在途的守卫回读同理:挂死的读不能跨生命周期留着,否则新用户一直复用上一段
    // 生命周期那一份永远不 settle 的读。
    this.inFlightGuardReads.clear();
    this.guardReadIssueTokens.clear();
    this.schedulesWithKnownCleanCheck.clear();
    this.listActiveFailed = false;
    this.emitRuntimeState();
    await Promise.all(interrupted.map(async (run) => {
      await this.storage.updateRun(run.runId, {
        status: 'interrupted',
        finishedAt: this.clock.now(),
        errorMsg: 'app restarted',
      });
      this.emitEvent({ type: 'changed', scheduleId: run.scheduleId });
    }));
  }

  // Public for testing — tests construct Scheduler with a long tickIntervalMs to disable
  // the real interval, then call tick() directly with a fake clock. Production code should
  // rely on the interval scheduled in start(); use runNow() (not tick) for force-fire.
  async tick(): Promise<void> {
    if (this.canTick?.() === false) return;
    // stop clears this existing interval identity; a restart installs another.
    // A late callback/snapshot must never acquire work for the new lifecycle.
    const tickHandle = this.tickHandle;
    const now = this.clock.now();
    // 本轮预闸门共享预算(墙钟):所有闸门前的 storage 等待共用这一份,整轮最多
    // 拖 preGateStorageTimeoutMs —— 逐阶段各给 5s 时,多条过期任务的串行写入
    // 仍能把 due-fire 推迟几十秒(Greptile P1 on #11577)。
    const preGateDeadline = Date.now() + this.preGateStorageTimeoutMs;
    // 挂起唤醒防误杀:tick 间隔出现大缺口说明进程刚从系统睡眠恢复。同机共库的
    // 实例一起睡一起醒,此刻所有 in-flight 心跳都停留在睡前——立刻清扫会把对方
    // 仍活着的 run 误判成僵尸。推迟一个完整过期窗口,给所有 owner 续心跳的机会。
    if (this.lastTickAt > 0 && now - this.lastTickAt > SUSPEND_GAP_MS) {
      this.sweepBlockedUntil = now + RUN_HEARTBEAT_STALE_MS;
    }
    this.lastTickAt = now;
    // 周期性从 DB 重灌 activeSchedules。多实例共库时另一实例的增删改/认领只发生
    // 在 DB,本进程收不到事件;不同步的话,输掉一次认领的任务会以 nextFireAt=空
    // 永远留在内存里,对方退出后本实例也无法接管。重灌是安全的:触发互斥由
    // fireOne 的 claimDueFire CAS 保证,即使重灌回一条过期副本,认领时 CAS 对不上
    // 也只是空转一次。lastDbSyncAt 在 await 前先置位,防重叠 tick 并发同步。
    if (now - this.lastDbSyncAt >= DB_SYNC_INTERVAL_MS) {
      this.lastDbSyncAt = now;
      try {
        const dispatchSnapshots = new Map(this.automaticDispatchSchedules);
        // 超时 → StorageAwaitTimeoutError → 记下来继续走,内存里的 activeSchedules
        // 原样保留(due-fire 继续用它,不因同步卡死而停摆);但**派发守卫仍要收口**
        // (见下面 dispatchSnapshots 循环)。
        let actives: Schedule[] | undefined;
        let listActiveTimeout: StorageAwaitTimeoutError | undefined;
        try {
          actives = await withStorageTimeout(
            this.storage.listActive(),
            Math.max(1, preGateRemaining(preGateDeadline)),
            'listActive',
          );
        } catch (err) {
          if (!(err instanceof StorageAwaitTimeoutError)) {
            this.listActiveFailed = true;
            throw err;
          }
          listActiveTimeout = err;
        }
        if (this.tickHandle !== tickHandle) return;
        if (actives) {
          // 从失败恢复:上次 listActive 没应答、这次应答了 = 存储整体恢复。
          // 代次前进,登记在旧代次上的在途孤儿(单飞读 / 过期写压制 / 清扫 /
          // 补排)下次被需要时退役换新(Codex P2 on #12087)。一直健康时不动,
          // 局部单条 RPC 挂死仍走单飞压制(Codex P2 on #11577)。
          if (this.listActiveFailed) {
            this.listActiveGeneration += 1;
            this.listActiveFailed = false;
          }
          // 批量读确实回包了 → 存储此刻是活的(某条路径楔住的是那一条 RPC,
          // 不是整个存储)。探测通道靠这个证据判断「值不值得再挂一条请求」
          // (见 mayIssueStorageRequest)。
          this.lastStorageResponseAt = now;
          const previousSchedules = new Map(this.activeSchedules);
          this.activeSchedules.clear();
          const activeIds = new Set(actives.map((sch) => sch.id));
          for (const scheduleId of this.invalidScheduleIds) {
            if (!activeIds.has(scheduleId)) this.invalidScheduleIds.delete(scheduleId);
          }
          let deferralsChanged = false;
          for (const scheduleId of this.consecutiveDeferrals.keys()) {
            if (!activeIds.has(scheduleId) && this.consecutiveDeferrals.delete(scheduleId)) {
              deferralsChanged = true;
            }
          }
          if (deferralsChanged) this.emitRuntimeState();
          for (const sch of actives) {
            // 存储能应答、批量结果仍含同版本的 active 行 = 那次过期写入没落地
            // (可能是永不 settle 的孤儿)。压制登记只有 settle/stop 才清,不淘汰
            // 的话恢复后每个 tick 都在「还有在途写入」处退出,过期写入永远发不出去
            // (Codex P2 on #12087)。写入若即将落地,重复一次 UPDATE 由版本判据兜住。
            //
            // 但淘汰不能无限换发:写通道整体楔住时那些写入永远不 settle,每个同步
            // 周期都多挂一条在途 UPDATE,在途写入无界增长,再次压垮存储
            // (Codex P1 on #12087)。在途条数到顶就不再淘汰 —— 过期写入停着等写通道
            // 恢复(写入 settle 后计数回落,过期写入重新发得出去)。
            const pendingWrite = this.pendingExpireWrites.get(sch.id);
            if (pendingWrite && pendingWrite.version <= sch.updatedAt) {
              // 到顶就不再淘汰 —— 过期写入停着等写通道恢复(写入 settle 后计数回落,
              // 过期写入重新发得出去)。计数真的回落不了时由探测通道兜底:最老那条
              // 在途写入超龄即被退役,腾一个位重新发(Codex P2 on #12087)。
              if (this.mayIssueStorageRequest(expireWriteKey(sch.id))) {
                this.pendingExpireWrites.delete(sch.id);
              } else {
                this.logExpireWriteBackoff(sch.id, this.outstandingRequestCount(expireWriteKey(sch.id)));
              }
            }
            const previous = previousSchedules.get(sch.id);
            const cadenceChanged =
              !previous ||
              previous.cronExpr !== sch.cronExpr ||
              previous.timezone !== sch.timezone ||
              previous.intervalMs !== sch.intervalMs ||
              previous.manual !== sch.manual;
            // 拆除栅栏内的任务不回表：此刻行在库里还是 active，回表会让
            // 列表快照与派发守卫重新看到它（review r3 Codex P2）。
            if (this.residentTeardownFences.has(sch.id)) continue;
            const current = this.keepInvalidScheduleQuarantined(sch, now, cadenceChanged);
            this.activeSchedules.set(current.id, current);
          }
        } else {
          // 批量读超时:存储没能应答,标失败;下次成功时按恢复推进代次。
          this.listActiveFailed = true;
        }
        // Other instances can edit the deadline while a claimed run waits in
        // its runner. Include rows that have just left listActive after expiry.
        // 批量 listActive 超时也要走这里:那一轮没有任何行信息,等于每条守卫都不在
        // listActive 里,各自回读一次 —— 否则排队中的 run 一直拿着旧 deadline,而
        // lastDbSyncAt 已经前移,要等下一次 30 秒同步才恢复,期间别的实例改短了
        // 截止时间的 run 仍会被放行(Codex P2 on #11577)。
        const currentById = new Map((actives ?? []).map((sch) => [sch.id, sch]));
        // 一条守卫的回读超时不能带崩整轮:后面几条的读同样必须发出去(迟到结果由
        // 各自的 handler 收口),否则它们的守卫一直停在旧 deadline,而 lastDbSyncAt
        // 已经前移,要等下一次 30 秒同步才恢复 —— 期间别的实例改短了截止时间的
        // 排队 run 仍会被放行(Codex P2 on #11577)。超时记下来,循环走完后照旧
        // 上抛给外层告警(预闸门超时的节流告警语义不变)。
        let dispatchReadTimeout: StorageAwaitTimeoutError | undefined;
        for (const [runId, previous] of dispatchSnapshots) {
          let current: Schedule | null | undefined = currentById.get(previous.id);
          if (!current) {
            // 迟到的成功不能丢(Codex P2 on #11577),但要用**原来那次**读的
            // 结果:超时之后再另起一次读,那次读更慢或失败时,排队中的 dispatch
            // 会一直拿着旧 deadline 放行 —— 别的实例已经过期掉的任务仍会被
            // 派发出去。身份 guard 兜底后仍要应用迟到结果。
            // 读本身也要 single-flight(Codex P1 on #11577):批量读超时后每条守卫
            // 都会走到这里,而读同样可能挂死 —— 不登记在途读的话,之后每个 30 秒的
            // DB sync 块都把同样的读再发一遍,存储故障期间未完成的 RPC 工作无界
            // 增长,把认领和过期写入也挤掉。
            const readPromise = this.getGuardFallbackRead(previous.id);
            const remaining = preGateRemaining(preGateDeadline);
            if (remaining <= 0) {
              // 共享预算已经耗尽(批量 listActive 自己就吃光了,或本轮前面的过期
              // 写入吃光了):不再逐条等。排队中的自动 attempt 不计入
              // maxConcurrentRuns,条数可以是几十条 —— 每条再等一个 1ms 定时器、
              // 再发一次读,这一轮 advertised 的硬上限就变成 timeout + O(排队 run
              // 数),存储楔住时反而把预闸门本该让位的 due-fire 又推迟下去。改成只
              // 挂迟到收口、不当场等:读一旦落地由收口应用(单飞保证不重复发),本轮
              // 立刻往下走。
              this.armGuardLateApply(runId, previous, readPromise);
              dispatchReadTimeout ??= new StorageAwaitTimeoutError('dispatchSnapshotGet');
              continue;
            }
            try {
              current = await withStorageTimeout(
                readPromise,
                Math.max(1, remaining),
                'dispatchSnapshotGet',
              );
            } catch (err) {
              if (err instanceof StorageAwaitTimeoutError) {
                dispatchReadTimeout = err;
                this.armGuardLateApply(runId, previous, readPromise);
                if (this.tickHandle !== tickHandle) return;
                continue;
              }
              throw err;
            }
          }
          if (this.tickHandle !== tickHandle) return;
          // An awaited read must not overwrite a newer local edit or reinsert
          // a dispatch guard whose attempt has already finished. 同理,等回来的
          // 这一版也不能比本地快照更旧(见上面迟到收口的版本判据):单飞复用的
          // 在途读发端于用户改期之前时,回包里是改期前那一行。
          if (current && this.automaticDispatchSchedules.get(runId) === previous) {
            if (this.isSupersededSnapshot(current)) continue;
            this.automaticDispatchSchedules.set(runId, current);
          }
        }
        // 批量读的超时优先上抛:它才是这一轮没拿到行信息的原因,告警里的 phase 也
        // 该是 listActive。
        if (listActiveTimeout) throw listActiveTimeout;
        if (dispatchReadTimeout) throw dispatchReadTimeout;
      } catch (err) {
        if (err instanceof StorageAwaitTimeoutError) this.logPreGateTimeout(err.phase);
        else this.logger?.warn?.('scheduler: active-schedule DB sync failed', err);
      }
      // 顺路做运行期僵尸清扫:另一实例崩溃留下的 'running' 行不再等谁重启才收尾,
      // 本实例在心跳过期后就地改写 interrupted 并广播 'changed' 刷 UI。
      // excludeRunIds 兜底排除本进程 in-flight(即使自家心跳续期停摆也绝不自伤)。
      if (this.tickHandle !== tickHandle) return;
      await this.runPreGatePhase('sweep', preGateDeadline, () => this.runSweepSingleFlight(now));
    }
    if (this.tickHandle !== tickHandle) return;
    // 补排重试要排在挑选 due 之前:本次刚补上的 nextFireAt 若已到期,同一个 tick 就能
    // 把它捞进 due,不必再等一整个 tick 间隔。
    await this.runPreGatePhase('retryPendingReplans', preGateDeadline, () => this.retryPendingReplans(now));
    if (this.tickHandle !== tickHandle) return;
    const due: Schedule[] = [];
    for (const sch of this.activeSchedules.values()) {
      if (this.canManageAutomaticSchedule?.(sch) === false) continue;
      // 拆除栅栏 choke：一切回表路径（reload / fireOne 尾部 / 过期兜底）最终都
      // 要经这里才能被派发，栅栏期间一律不认领（review r3 Codex P2）。
      if (this.residentTeardownFences.has(sch.id)) continue;
      // expireSchedule 只要在途(探针写 pending / 预算超时 / CAS 败者回读)一律
      // 返回 true → continue,本轮不派发;返回 false 的 !hasExpired 函数体是同步的,
      // 但 await 本身仍让渡一次微任务(见下方 await 后复检注释)。
      // 真正的认领后窗口在 insertRun 之后,由 fireOneInner 的 DB 真值复查扼流。
      if (await this.expireSchedule(sch, this.clock.now(), preGateDeadline)) continue;
      if (this.tickHandle !== tickHandle) return;
      // await 窗口后复检(review r11 Codex P1,家族口径同 runNow 落库窗口复查):
      // expireSchedule 声明为 async,await 即便走同步快路径也让渡一次微任务;
      // 窗口内完成的拆除(栅栏在持或缓存行已摘)不得再进 due。非 resident 行
      // 中途被摘同样不再可派发,一并保守跳过。
      if (this.residentTeardownFences.has(sch.id) || !this.activeSchedules.has(sch.id)) continue;
      if (sch.nextFireAt !== undefined && sch.nextFireAt <= now && !this.inflightByschedule.has(sch.id)) {
        due.push(sch);
      }
    }
    if (due.length === 0) {
      this.syncWaitingSchedules([]);
      return;
    }
    // 并发闸门:只放行「上限 - 当前 in-flight」个触发,等得最久的优先。未放行的
    // **不从 activeSchedules 删除** —— nextFireAt 停在过去,下个 tick 天然重试,
    // 这就是等待队列本身:无新增状态、无新增持久化,进程重启后由 start() 归一接管。
    // 排队任务的认领(claimDueFire)只在真正放行时发生,跨实例互斥语义不变。
    // 闸门只数**真正占槽**的 run:'queued' 的纯等待项(心跳排在忙会话的队列里等派发)
    // 不消耗 agent 子进程 / MCP 注册 / token,让它们占配额等于让一个卡住的会话拖死
    // 整个调度器(见 ScheduleRunPhase 注释的 2026-07-29 事故)。
    due.sort((a, b) => (a.nextFireAt ?? 0) - (b.nextFireAt ?? 0));
    const slots = Math.max(0, this.maxConcurrentRuns - this.countSlotsInUse());
    const toFire = due.slice(0, slots);
    const gatedSchedules = due.slice(slots);
    const gated = gatedSchedules.length;
    for (const sch of toFire) {
      // Synchronous removal prevents another concurrent tick from picking the same one.
      this.activeSchedules.delete(sch.id);
    }
    // 调用 async fireOne 会在返回 promise 前同步登记 attempt；先构造 promises 再记 gate
    // 日志，日志里的 inFlightRuns 就同时包含本 tick 刚占槽的 run，不再出现 0/1 却 gated。
    const firePromises = toFire.map((schedule) => this.fireOne(schedule, tickHandle));
    this.syncWaitingSchedules(gatedSchedules);
    if (gated > 0 && now - this.lastGateLogAt >= GATE_LOG_THROTTLE_MS) {
      this.lastGateLogAt = now;
      this.logger?.info?.('scheduler: concurrency gate holding due fires', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        inFlight: this.inflightAttempts.size,
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.maxConcurrentRuns,
        inFlightRuns: this.describeInflightRuns(now),
        gatedSchedules: gatedSchedules.map((schedule) => ({
          scheduleId: schedule.id,
          scheduleName: schedule.name,
          waitingMs: Math.max(0, now - (schedule.nextFireAt ?? now)),
        })),
      });
    }
    if (firePromises.length === 0) return;
    await Promise.all(firePromises);
  }

  /**
   * 预闸门阶段的统一兜底(#11490):整轮共享预算耗尽 → 直接放弃本阶段;等待超时
   * → 节流独立告警并放弃,due-fire 继续用内存状态跑;其它错误照旧上抛给调用方
   * (行为与未包裹时一致)。
   */
  private async runPreGatePhase(
    phase: string,
    deadline: number,
    work: () => Promise<void>,
  ): Promise<void> {
    const remaining = preGateRemaining(deadline);
    if (remaining <= 0) {
      this.logPreGateTimeout(phase);
      return;
    }
    try {
      await withStorageTimeout(work(), remaining, phase);
    } catch (err) {
      if (err instanceof StorageAwaitTimeoutError) {
        this.logPreGateTimeout(phase);
        return;
      }
      throw err;
    }
  }

  /**
   * 预闸门 storage 等待超时的节流告警。与「storage await appears wedged」
   * (logStorageStall,run 终态持久化卡死)是两条独立信号:那条说某个 run 收不了口,
   * 这条说 tick 的预闸门阶段被卡住、已放弃该阶段以保住 due-fire(#11490 事故里
   * 闸门数小时不放行却无任何「调度器不能触发」的信号)。
   */
  private logPreGateTimeout(phase: string): void {
    const now = this.clock.now();
    if (now - this.lastPreGateTimeoutLogAt < PRE_GATE_TIMEOUT_LOG_THROTTLE_MS) return;
    this.lastPreGateTimeoutLogAt = now;
    this.logger?.warn?.(
      'scheduler: pre-gate storage await timed out — skipping phase so due-fire can proceed',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        phase,
        timeoutMs: this.preGateStorageTimeoutMs,
      },
    );
  }

  /** 过期写入换发到上限时的告警(节流):写通道多半整体楔住了。 */
  private logExpireWriteBackoff(scheduleId: string, outstanding: number): void {
    const now = this.clock.now();
    if (now - this.lastExpireWriteBackoffLogAt < PRE_GATE_TIMEOUT_LOG_THROTTLE_MS) return;
    this.lastExpireWriteBackoffLogAt = now;
    this.logger?.warn?.(
      'scheduler: expiry write retry capped — the write channel looks wedged',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        scheduleId,
        outstanding,
        cap: MAX_OUTSTANDING_STORAGE_REQUESTS,
      },
    );
  }

  /** Deadline expiry never aborts an already running turn. Match the persisted
   * snapshot so another instance extending the deadline wins over this scan.
   *
   * `preGateDeadline` 是 tick 整轮的共享预算墙钟截止:过期扫描串行逐条等写入,
   * 逐条各给全量上限时多条过期任务会把 due-fire 推迟数十秒(Greptile P1 on
   * #11577)。预算耗尽 → 不再等存储,但过期任务本轮仍不得派发(与真实异常同向)。
   * 其它调用方(start / runNow 等)不传,退回单次全量上限。 */
  private async expireSchedule(
    schedule: Schedule,
    now: number,
    preGateDeadline?: number,
    storage: ScheduleRowStorage = this.storage,
  ): Promise<boolean> {
    if (!hasExpired(schedule, now)) return false;
    // 同一条任务的过期写入还在途(上一轮的 storage.update 没 settle):这一轮不再
    // 重发 UPDATE —— 存储挂死时每秒一轮 tick 会把在途请求堆成无界的量,把存储
    // 故障放大成整台调度器的停摆(Codex P2 on #11577)。等待在途写入 settle,
    // 由迟到收口对齐缓存;期间本轮不派发。
    // 只压制**同一版本**:在途写入发起后用户又编辑了这条任务(改期最典型),行已经
    // 是新的一版,旧那次挂死的写入不能把新截止时间的过期一起挡掉 —— 否则新快照的
    // 过期写入永远发不出去,行和 UI 停在 active 且截止时间已过,直到重启
    // (Codex P1 on #11577)。
    const pendingWrite = this.pendingExpireWrites.get(schedule.id);
    if (pendingWrite && pendingWrite.version >= schedule.updatedAt) return true;
    if (preGateDeadline !== undefined && preGateRemaining(preGateDeadline) <= 0) {
      this.logPreGateTimeout('expireSchedule');
      return true;
    }
    const budget = Math.max(1, preGateRemaining(
      preGateDeadline ?? Date.now() + this.preGateStorageTimeoutMs,
    ));
    // Admission must happen before the UPDATE is sent. trackPendingExpireWrite only
    // records an already-issued promise; its boolean cap cannot undo an over-cap write
    // (Codex P2 on #12087).
    if (!this.mayIssueStorageRequest(expireWriteKey(schedule.id))) return true;
    let updatePromise: Promise<Schedule | null> | undefined;
    let fallbackRead: Promise<Schedule | null> | undefined;
    // 生命周期代次必须在**发起** UPDATE 时取,不能在超时之后才取:等待期间宿主
    // 可能 stop() 换代(切账号 / 重启),那时取到的已经是新用户的代次,上一段
    // 生命周期发起的写入回来时会通过代次校验,广播上一账号的时间线
    // (Codex P1 on #11577)。
    const generation = this.lifecycleGeneration;
    try {
      updatePromise = storage.update(schedule.id, {
        status: 'expired', nextFireAt: undefined,
      }, schedule);
      this.trackPendingExpireWrite(schedule.id, schedule.updatedAt, updatePromise);
      const updated = await withStorageTimeout(updatePromise, budget, 'expireSchedule');
      // 在预算内回来同样要过代次栅栏:等待期间宿主 stop()(切账号 / 重启)会把
      // lifecycleGeneration +1,这次 UPDATE 属于上一段生命周期,它的 CAS 结果不得
      // 写回缓存、不得广播 changed —— 否则新用户会看到上一个账号的时间线
      // (Codex P1 on #11577)。栅栏取在发起时的代次,与迟到收口同一把尺子。
      if (generation !== this.lifecycleGeneration) return true;
      let current: Schedule | null;
      if (updated) {
        current = updated;
      } else {
        // CAS 败者(这一行已被别的实例改过):回读真实行。这一读同样可能超上限 ——
        // 保留**原来那次**读的 promise,超时后的迟到收口用它,不再另起一次读
        // (Codex P1 on #11577:另起的那次更慢或失败时,这一行的结果就丢了,
        // 缓存一直停在旧的截止时间,临近的触发要等到下一次 DB sync 才恢复)。
        fallbackRead = this.getExpiryFallbackRead(schedule.id, storage);
        current = await withStorageTimeout(
          fallbackRead,
          Math.max(1, preGateRemaining(
            preGateDeadline ?? Date.now() + this.preGateStorageTimeoutMs,
          )),
          'expireSchedule',
        );
        if (generation !== this.lifecycleGeneration) return true;
      }
      if (current) {
        // 在预算内回来同样可能已经是旧版:等待期间截止时间被延长(用户改期 / 别的
        // 实例),缓存里已经是更新的一版,而这一份是早先那次写入返回的 expired
        // 快照。无条件覆盖会把刚恢复的任务又从缓存里抹掉、把派发守卫退回旧
        // deadline,临近的触发要等到下一次 30 秒 DB sync 才恢复(Codex P2 on
        // #11577)。与迟到收口同一把尺子,判据只比版本 updatedAt;不带上
        // isStaleExpireResult 的 expireAt 那一项 —— CAS 败者回读回来的正是「别的
        // 实例改过之后的那一行」,expireAt 天然与缓存不同,拿它判旧会把合法的新版
        // 一起拒掉(见 getExpiryFallbackRead)。
        if (this.isSupersededSnapshot(current)) return true;
        this.refreshAutomaticDispatchSchedules(current);
        if (current.status === 'active') this.activeSchedules.set(current.id, current);
        else {
          this.activeSchedules.delete(schedule.id);
          // 过期落定：放掉在保执行体；幂等且安静（统一收口见 retireResident）。
          this.retireResident(current);
          if (this.consecutiveDeferrals.delete(schedule.id)) this.emitRuntimeState();
        }
      } else {
        // 回读拿到空(行被删掉):缓存里这一条也要下去。
        this.activeSchedules.delete(schedule.id);
        if (this.consecutiveDeferrals.delete(schedule.id)) this.emitRuntimeState();
      }
      if (updated) this.emitScheduleChanged(schedule.id, updated);
    } catch (err) {
      if (err instanceof StorageAwaitTimeoutError) {
        // Codex P2 on #11577:update 已提交但回包晚于上限时,吞掉迟到结果会让
        // 唯一的 CAS 胜者永远不发 changed —— 界面把已过期任务一直显示成 active。
        // 迟到收口按状态对齐缓存并补发事件;迟到的 CAS 败者只对齐缓存(胜者
        // 自己已发过)。与真实异常同向:本轮绝不派发,持久化下轮重试。
        this.logPreGateTimeout(err.phase);
        if (updatePromise) this.armExpireLateApply(schedule.id, updatePromise, generation, storage, fallbackRead);
        return true;
      }
      // Keep it available for persistence retry, but never dispatch past deadline.
      this.activeSchedules.set(schedule.id, schedule);
      this.logger?.warn?.('scheduler: could not persist deadline expiry', { scheduleId: schedule.id, error: String(err) });
    }
    return true;
  }

  /** 过期写入在超时后才 settle 时的迟到收口(见 expireSchedule catch)。
   *
   * `generation` 是**发起**这次写入时的生命周期代次,由调用方在等待之前取好:
   * 超时之后才取会拿到 stop() 换代后的新代次,上一段生命周期的迟到写入就会
   * 混过代次校验(Codex P1 on #11577)。
   *
   * `fallbackRead` 是 CAS 败者后那一次回读(CAS 赢时没有):超时后的迟到收口
   * 必须用它,而不是另起一次读 —— 另起的那次更慢或失败时,这一行的结果就丢了
   * (Codex P1 on #11577)。 */
  private armExpireLateApply(
    scheduleId: string,
    update: Promise<Schedule | null>,
    generation: number,
    storage: ScheduleRowStorage,
    fallbackRead?: Promise<Schedule | null>,
  ): void {
    void update.then(
      (late) => {
        if (generation !== this.lifecycleGeneration) return;
        if (late) {
          // 迟到快照可能已经被更新的一版取代:过期写入已提交但回包晚于上限时,
          // 用户可能在回包前延长了截止时间 —— update() 把重新 active 的新行放回
          // 缓存,而 late 仍是早先那次 UPDATE 返回的 expired 快照。无条件应用它
          // 会把刚恢复的任务又从缓存里抹掉,下一次 30 秒 DB sync 之前 tick() 看不到
          // 它,临近的 cron 触发被延后(Codex P2 on #11577)。
          if (this.isStaleExpireResult(late)) return;
          this.refreshAutomaticDispatchSchedules(late);
          if (late.status === 'active') this.activeSchedules.set(late.id, late);
          else {
            this.activeSchedules.delete(late.id);
            // 迟到收口同样是过期出口：执行体不放掉会孤儿悬挂（review r2 P1-3）。
            this.retireResident(late);
            if (this.consecutiveDeferrals.delete(late.id)) this.emitRuntimeState();
          }
          this.emitScheduleChanged(late.id, late);
          return;
        }
        // CAS 败者:回读真实行。优先用**原来那次**读;没有就取一份在途的
        // (同一任务只保留一份,见 getExpiryFallbackRead)。
        const read = fallbackRead ?? this.getExpiryFallbackRead(scheduleId, storage);
        void read.then(
          (current) => {
            if (generation !== this.lifecycleGeneration) return;
            if (!current) return;
            // 这一读发起的时刻可能早于用户后来的改期:回包迟到时代里已经是新的
            // (更晚的)截止时间。与迟到的 UPDATE 同一把尺子 —— 旧版快照不得覆盖
            // 缓存和派发守卫,否则排队中的 run 会拿着已作废的、更长的 expireAt
            // 放行(Codex P1 on #11577)。
            // 判据只比版本 updatedAt,不带 isStaleExpireResult 的 expireAt 那一项:
            // 这次回读要拿到的正是「别的实例改过之后的那一行」,它的 expireAt 天然
            // 与缓存不同,拿 expireAt 判旧会把合法的新版一起拒掉,回读就白做了
            // (见 reconciles the expiry cache … 一例)。
            if (this.isSupersededSnapshot(current)) return;
            this.refreshAutomaticDispatchSchedules(current);
            if (current.status === 'active') this.activeSchedules.set(current.id, current);
            else {
              this.activeSchedules.delete(current.id);
              // CAS 败者回读到 expired：同一收口（review r2 P1-3）。
              this.retireResident(current);
              if (this.consecutiveDeferrals.delete(current.id)) this.emitRuntimeState();
            }
          },
          () => undefined,
        );
      },
      () => undefined,
    );
  }

  /**
   * 取一条任务在途的过期回读(CAS 败者后的那一次)。同一任务只保留一份:回读卡死
   * 时后续 tick 复用它,既不丢它最终的结果,也不堆出无界的读(Codex P1 on #11577)。
   *
   * 复用只在「登记之后 listActive 没有从失败恢复」时成立。代次前进说明存储从
   * 故障中恢复应答,此时还抱着那份可能永不 settle 的孤儿读,这一行的最新状态就
   * 永远对齐不进来(Codex P2 on #11577 / #12087)。代次不前进(一直健康或整体
   * 楔住)时照旧复用:未完成的 RPC 仍是一条任务一份,不重新打开无界增长的口子。
   */
  private getExpiryFallbackRead(scheduleId: string, storage: ScheduleRowStorage): Promise<Schedule | null> {
    const existing = this.pendingExpireReads.get(scheduleId);
    if (existing && existing.generation >= this.listActiveGeneration) return existing.read;
    // 换发到上限:旧请求取消不了,再发一条就是无界的存储调用堆积(Codex P1 on
    // #12087)。这一轮沿用在途那一份,等通道恢复、计数回落再换发;计数真的回落
    // 不了时由探测通道兜底(Codex P2 on #12087)。
    if (
      existing &&
      !this.mayIssueStorageRequest(expiryReadKey(scheduleId))
    ) {
      return existing.read;
    }
    const read = storage.get(scheduleId);
    this.pendingExpireReads.set(scheduleId, { read, generation: this.listActiveGeneration });
    this.trackOutstandingRequest(expiryReadKey(scheduleId), read);
    const clear = () => {
      const current = this.pendingExpireReads.get(scheduleId);
      if (current?.read === read) this.pendingExpireReads.delete(scheduleId);
    };
    // 两个分支都挂 clear:拒绝的 promise 不能变成未处理的 rejection。
    void read.then(clear, clear);
    return read;
  }

  /**
   * 取一条任务在途的派发守卫回读(见 inFlightGuardReads)。与
   * getExpiryFallbackRead 同一形状:同一任务只保留一份在途读,settle 后清位;
   * 读挂死时后续 tick 复用它,既不丢它最终的结果,也不堆出无界的读
   * (Codex P1 on #11577)。每条守卫仍各自挂上自己的迟到收口。
   *
   * 退役规则同 getExpiryFallbackRead。守卫这条路上孤儿读的伤害更直接:行已离开
   * listActive 的守卫每个 30 秒同步都要点读,复用孤儿读就永远发不出新读,别的实例
   * 写下的过期/新截止时间刷不进 canDispatch,排队中的 run 在用户过期之后仍被放行
   * (Codex P2 on #11577)。
   */
  private getGuardFallbackRead(scheduleId: string): Promise<Schedule | null> {
    const existing = this.inFlightGuardReads.get(scheduleId);
    if (existing && existing.generation >= this.listActiveGeneration) return existing.read;
    // 换发到上限:旧请求取消不了,再发一条就是无界的存储调用堆积 —— 守卫读还按
    // 排队任务扇出,一条任务能挂住一批在途调用(Codex P1 on #12087)。这一轮沿用在途
    // 那一份,等通道恢复、计数回落再换发;计数真的回落不了时由探测通道兜底
    // (Codex P2 on #12087)。
    if (
      existing &&
      !this.mayIssueStorageRequest(guardReadKey(scheduleId))
    ) {
      return existing.read;
    }
    const read = this.storage.get(scheduleId);
    // 换发新读 = 退役旧读:签发记号换新,旧读已挂上的迟到收口在回包时作废
    // (Greptile P1 on #12087)。
    this.guardReadIssueTokens.set(scheduleId, {});
    this.inFlightGuardReads.set(scheduleId, { read, generation: this.listActiveGeneration });
    this.trackOutstandingRequest(guardReadKey(scheduleId), read);
    const clear = () => {
      const current = this.inFlightGuardReads.get(scheduleId);
      if (current?.read === read) this.inFlightGuardReads.delete(scheduleId);
    };
    void read.then(clear, clear);
    return read;
  }

  /**
   * 给一条守卫回读挂迟到收口:超时路径与「本轮预算已耗尽、不再逐条等」路径共用。
   *
   * 后者同样不能丢结果:排队中的 run 一直拿着旧 deadline,而要等下一次 30 秒同步才
   * 恢复,期间别的实例改短了截止时间的 run 仍会被放行(Codex P2 on #11577)。
   *
   * 收口过两道闸:身份 guard(`automaticDispatchSchedules` 里仍是**原来那一版**)
   * 与版本判旧。后者见 isSupersededSnapshot —— 单飞复用在途读时,读可能发端于
   * 本地快照前进之前,回包里是改期前那一行,直接应用会把派发快照退回更长的
   * expireAt,canDispatch 在用户新截止时间之后仍放行(Codex P2 on #11577)。
   */
  private armGuardLateApply(runId: string, previous: Schedule, read: Promise<Schedule | null>): void {
    // 挂载时抄下签发记号:回包时记号已被换新 = 这份读在回包之前就退役了,它的
    // 迟到收口必须作废 —— 否则旧回包先把守卫换成同版本的另一对象,随后新读的
    // 更新回包因身份闸(`=== previous`)失败被丢,守卫停在旧 deadline,排队中的
    // run 在用户过期之后仍被放行(Greptile P1 on #12087)。用户编辑保护仍由下面
    // 两道闸负责,不因退役作废而放宽。
    const token = this.guardReadIssueTokens.get(previous.id);
    void read.then(
      (value) => {
        if (!value) return;
        if (this.guardReadIssueTokens.get(previous.id) !== token) return;
        if (this.automaticDispatchSchedules.get(runId) !== previous) return;
        if (this.isSupersededSnapshot(value)) return;
        this.automaticDispatchSchedules.set(runId, value);
      },
      () => undefined,
    );
  }

  /**
   * 迟到的过期快照是不是已经被更新的一版取代。
   *
   * 判据都指向「这条任务在我们写过期之后被人动过」:当前这一版比迟到快照更新
   * (updatedAt 更晚),或者截止时间被改过(延长后任务重新 active)。两条都不成立
   * 时,迟到快照就是当前最新版本,照常应用。
   *
   * 「当前这一版」不能只看 activeSchedules:到点被放行派发的任务会从
   * activeSchedules 里摘走(见 tick 的删除),只留在 automaticDispatchSchedules
   * 里。只查前者会把已经重新 active、并且正在派发途中的任务当成「查无此行」
   * 而接受迟到快照,进而用过期快照覆盖派发守卫、让 canDispatch 推迟一次本该
   * 触发的运行(Codex P1 on #11577)。
   */
  private isStaleExpireResult(late: Schedule): boolean {
    const cached = this.currentScheduleSnapshot(late.id);
    if (!cached) return false;
    if (cached.updatedAt > late.updatedAt) return true;
    return cached.expireAt !== late.expireAt;
  }

  /**
   * 这条任务当前最新的一版快照:优先 activeSchedules,其次派发途中保留在
   * automaticDispatchSchedules 的那一份(取 updatedAt 更晚的)。
   */
  private currentScheduleSnapshot(scheduleId: string): Schedule | undefined {
    const cached = this.activeSchedules.get(scheduleId);
    let newest = cached;
    for (const snapshot of this.automaticDispatchSchedules.values()) {
      if (snapshot.id !== scheduleId) continue;
      if (!newest || snapshot.updatedAt > newest.updatedAt) newest = snapshot;
    }
    return newest;
  }

  /**
   * 存储回来的这一版是不是已经被本地更新的一版取代(只比版本 updatedAt)。
   *
   * 所有「等存储期间本地可能已经前进」的收口共用这一把尺子:过期写入在预算内
   * 回来、迟到的 UPDATE / CAS 败者回读、派发守卫的 fallback 回读。回读发起的
   * 时刻可能早于用户后来的改期,回包里带的仍是改期前那一行 —— 拿它盖掉缓存或
   * 派发守卫,就把已作废的截止时间重新放了出来。
   *
   * 判据**不能**带上 expireAt 那一项(见 isStaleExpireResult 为什么不用于回读):
   * CAS 败者回读要拿到的正是「别的实例改过之后的那一行」,它的 expireAt 天然与
   * 缓存不同,拿 expireAt 判旧会把合法的新版一起拒掉,回读就白做了。
   */
  private isSupersededSnapshot(current: Schedule): boolean {
    const cached = this.currentScheduleSnapshot(current.id);
    return Boolean(cached && current.updatedAt < cached.updatedAt);
  }

  /** 某条路径上当前在途未 settle 的请求条数。 */
  private outstandingRequestCount(key: string): number {
    return this.outstandingRequests.get(key)?.size ?? 0;
  }

  /**
   * 登记一条在途请求,并给同路径的在途条数封顶。
   *
   * 返回 false 表示这条路径的在途条数已经到顶 —— 调用方**不要**再发新请求。
   * 换发路径(过期写入 / 守卫回读 / 过期回读 / 清扫 / 补排)在代次前进时会覆盖
   * 登记并再发一条请求,旧请求无法取消;通道楔住时每个恢复周期都多留一批在途
   * 调用,无界增长,再次压垮存储(Codex P1 on #12087)。到顶后沿用在途的那一份,
   * 等通道恢复、计数回落,换发重新发得出 —— 真的回落不了时由 mayIssueStorageRequest
   * 的探测通道兜底(Codex P2 on #12087)。
   *
   * 计数按 token 记,跟着 promise 的 settle 走(成功/失败都算),不跟着登记走:
   * 登记会被「孤儿淘汰」删掉(好让过期写入重新发得出去),但那条挂死的请求仍然
   * 在途。按数字加减则会被上一段生命周期的迟到 settle 减错(见 outstandingRequests
   * 的注释)。
   */
  private trackOutstandingRequest(key: string, request: Promise<unknown>): boolean {
    if (this.outstandingRequestCount(key) >= MAX_OUTSTANDING_STORAGE_REQUESTS) return false;
    // token 带签发时刻:到顶之后要靠它判断「最老那条是不是已经死了」(见
    // mayIssueStorageRequest)。
    const token = { issuedAt: this.clock.now() };
    const live = this.outstandingRequests.get(key) ?? new Set<{ issuedAt: number }>();
    live.add(token);
    this.outstandingRequests.set(key, live);
    const clear = () => {
      const current = this.outstandingRequests.get(key);
      if (current?.has(token)) {
        current.delete(token);
        if (current.size === 0) this.outstandingRequests.delete(key);
      } else {
        // 这条是被探测退役的:底层请求刚刚回来 —— 把它从「退役仍在途」里摘掉,
        // 真实在途量跟着回落一条。
        const orphans = this.outstandingOrphans.get(key);
        if (!orphans?.has(token)) return;
        orphans.delete(token);
        if (orphans.size === 0) this.outstandingOrphans.delete(key);
      }
      // 通道有回包(成功或失败都算)→ 探测退避复位(额度不在这里复位:它按
      // outstandingOrphans 的真实条数算,见 mayIssueStorageRequest)。
      this.lastStorageResponseAt = this.clock.now();
      this.outstandingProbes.delete(key);
    };
    // 两个分支都传 clear:rejected 的 promise 不能变成未处理的 rejection。
    void request.then(clear, clear);
    return true;
  }

  /**
   * 这条路径现在还能不能再发一条存储请求:硬上限 + 到顶之后的有界探测。
   *
   * 硬上限:同一条路径上同时在途的请求不超过 MAX_OUTSTANDING_STORAGE_REQUESTS ——
   * 通道整体楔住时换发路径每轮多挂一条,无界增长,再次压垮存储
   * (Codex P1 on #12087)。
   *
   * 但硬上限自己有个死口:到顶时若那几条**永不 settle**(孤儿),计数永远不回落,
   * 于是连已经恢复的通道也发不出新请求 —— 已认领、nextFireAt 为空的周期任务只能
   * 等进程重启(Codex P2 on #12087)。所以到顶之后留一条**有界退避**的探测通道:
   * 最老那条在途请求超过 OUTSTANDING_REQUEST_ORPHAN_MS 还没 settle(健康的存储请求
   * 都是毫秒级)时,退役它腾一个位,放一条新请求去试通道;探测之间按退避拉开间隔
   * (5 分钟起步,封顶 30 分钟),通道有响应就复位。恢复后的通道因此总能自己走通,
   * 而楔住时的在途量仍然有界。
   *
   * 探测的两条硬约束(Codex P1 on #12087 的第五轮复评):
   * ① **退役不等于少了一条在途**:被退役的请求取消不了,底层 promise 仍在途。
   *    记账上把它摘掉只会让真实在途量按退避周期无界增长(每次退避到期再挂一条
   *    永挂请求)。所以退役的 token 挪进 outstandingOrphans **照样计入**真实在途,
   *    每条路径的真实在途因此有硬上限(在途 3 + 退役 2)。
   * ② **通道确实在应答才发探测**:存储整体还死着时再挂一条只会多一条永挂请求;
   *    有回包才说明楔住的是这一条 RPC,探测大概率能走通。
   * ③ **探测额度按退役仍在途的条数算**(Codex P1 on #12087 的第六轮复评):记成
   *    退避轮次里的计数,任意一条请求 settle 删掉整份状态就把额度清零,留下的孤儿
   *    不参与计数 —— 下一轮又能退役两条 live,真实在途突破 3 + 2。所以额度直接看
   *    outstandingOrphans:探测自己回来额度就还回来,还在挂着的孤儿继续占额度。
   */
  private mayIssueStorageRequest(key: string): boolean {
    const live = this.outstandingRequests.get(key);
    if ((live?.size ?? 0) < MAX_OUTSTANDING_STORAGE_REQUESTS) return true;
    // 集合按签发顺序插入 → 第一个就是最老那条。
    const oldest = live?.values().next().value;
    if (!oldest) return true;
    const now = this.clock.now();
    if (now - oldest.issuedAt < OUTSTANDING_REQUEST_ORPHAN_MS) return false;
    const probe = this.outstandingProbes.get(key);
    if (probe && now < probe.nextProbeAt) return false;
    // 探测预算看**退役仍在途**的真实条数,不看退避轮次:探测随通道回包离开
    // outstandingOrphans,额度自然还回来;留下的孤儿照样占着额度,不会再退役 live
    // 把真实在途推过「在途 3 + 退役 2」(Codex P1 on #12087 的第六轮复评)。
    if ((this.outstandingOrphans.get(key)?.size ?? 0) >= MAX_OUTSTANDING_PROBES) return false;
    // 通道确实在应答才发探测:存储整体还死着时再挂一条只会多一条永挂请求。
    if (this.lastStorageResponseAt === 0 || now - this.lastStorageResponseAt > OUTSTANDING_PROBE_MAX_MS) {
      return false;
    }
    const backoffMs = probe?.backoffMs ?? OUTSTANDING_PROBE_BASE_MS;
    this.outstandingProbes.set(key, {
      nextProbeAt: now + backoffMs,
      backoffMs: Math.min(backoffMs * 2, OUTSTANDING_PROBE_MAX_MS),
    });
    // 退役最老那条孤儿,腾一个位给探测请求。被退役的那条**底层请求仍在途**,
    // 记账挪进「退役仍在途」集合 —— 真实在途量不因探测而少算。
    live.delete(oldest);
    if (live.size === 0) this.outstandingRequests.delete(key);
    const orphans = this.outstandingOrphans.get(key) ?? new Set<{ issuedAt: number }>();
    orphans.add(oldest);
    this.outstandingOrphans.set(key, orphans);
    this.logger?.warn?.('scheduler: capped storage path probed for recovery', {
      key,
      oldestAgeMs: now - oldest.issuedAt,
      cap: MAX_OUTSTANDING_STORAGE_REQUESTS,
      orphans: orphans.size,
    });
    return true;
  }

  /**
   * 登记在途的过期写入。`version` 是**发起时那一版**的 updatedAt(见
   * pendingExpireWrites):只有同一版本才压制后续重试,版本前进了就放行新写入。
   * settle 之后清位(成功、失败都一样),settle 之前不再为同一条任务重发。
   */
  private trackPendingExpireWrite(
    scheduleId: string,
    version: number,
    update: Promise<Schedule | null>,
  ): void {
    this.pendingExpireWrites.set(scheduleId, { version, update });
    // 在途条数与登记分开记:登记会被「孤儿淘汰」删掉(好让过期写入重新发得出去),
    // 但那条挂死的请求仍然在途 —— 计数要跟着 promise 的 settle 走,不能跟着登记走。
    this.trackOutstandingRequest(expireWriteKey(scheduleId), update);
    const clear = () => {
      const tracked = this.pendingExpireWrites.get(scheduleId);
      if (tracked && tracked.update === update) this.pendingExpireWrites.delete(scheduleId);
    };
    // 两个分支都传 clear:rejected 的 promise 不能变成未处理的 rejection。
    void update.then(clear, clear);
  }

  private refreshAutomaticDispatchSchedules(schedule: Schedule): void {
    for (const [runId, previous] of this.automaticDispatchSchedules) {
      if (previous.id === schedule.id) this.automaticDispatchSchedules.set(runId, schedule);
    }
  }

  /** 并发登记包装:同步注册/释放让 tick 的槽位计算无超发窗口(见字段注释)。 */
  private async fireOne(schedule: Schedule, tickHandle: ReturnType<typeof setInterval> | null): Promise<void> {
    if (this.tickHandle !== tickHandle || this.canTick?.() === false) return;
    const runId = this.generateId();
    const now = this.clock.now();
    this.beginInflightAttempt({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      runId,
      source: 'automatic',
      executionMode: schedule.executionMode ?? 'agent',
      slotWaitMs: Math.max(0, now - (schedule.nextFireAt ?? now)),
      phase: 'claiming',
    });
    // Track edits across claim/persistence awaits, before runner.fire exists.
    this.automaticDispatchSchedules.set(runId, schedule);
    try {
      await this.fireOneInner(schedule, runId, this.captureFireContext?.());
    } finally {
      this.automaticDispatchSchedules.delete(runId);
      this.finishInflightAttempt(runId);
    }
  }

  private async fireOneInner(schedule: Schedule, runId: string, assertFireContext?: () => void): Promise<void> {
    // Capture planned fire timing before claimDueFire clears schedule.nextFireAt so
    // backlog-delayed automatic interval runs can restore their staggered phase on finish.
    const plannedFireAt = schedule.nextFireAt;
    const scheduledIntervalMs = schedule.intervalMs;
    // 跨进程互斥:先在 DB 对这次触发做原子认领(CAS:nextFireAt 必须仍等于本进程
    // 内存里看到的值)。dev / release 双开共用同一 DB 时两边引擎会同时判定"到点
    // 了",只有认领成功的一方真正执行;失败方刷新内存副本后放弃,保证同一次到点
    // 只跑一次。认领把 nextFireAt 置空(运行期间无下次排期),结束时按 recurring
    // 语义重排;若进程运行中途崩溃,任一实例下次 start() 的归一会重新排期。
    // ⚠️ 已知窄窗口:空 nextFireAt 同时承担"in-flight 认领"和"崩溃残留"两种语义,
    // start() 归一无法区分——另一实例在本实例长 run 期间启动,会把认领标记重排回
    // 可触发时间,该任务可能被并发跑一次。根治需给认领加租约字段(claim owner +
    // 心跳续期,follow-up);过渡期双开场景建议其中一端开 passive 模式让位。
    if (schedule.nextFireAt !== undefined) {
      let claimed: Schedule | null;
      try {
        // An edit can change the required capabilities while retaining this slot.
        const expectedUpdatedAt = this.canManageAutomaticSchedule ? schedule.updatedAt : undefined;
        claimed = await this.storage.claimDueFire(schedule.id, schedule.nextFireAt, expectedUpdatedAt);
      } catch (err) {
        // DB 竞争(如另一进程持写锁)拿不到结论 → 原样放回内存,下个 tick 重试。
        this.logger?.warn?.('scheduler: claimDueFire errored, retry next tick', {
          scheduleId: schedule.id,
          error: String(err),
        });
        this.activeSchedules.set(schedule.id, schedule);
        return;
      }
      if (!claimed) {
        // 被另一实例抢先(或任务已被改期/暂停/删除)。刷新内存副本跟上 DB 真值。
        const fresh = await this.storage.get(schedule.id);
        if (fresh && fresh.status === 'active') this.activeSchedules.set(fresh.id, fresh);
        else this.activeSchedules.delete(schedule.id);
        this.logger?.info?.('scheduler: due fire already claimed elsewhere, skipped', {
          scheduleId: schedule.id,
        });
        return;
      }
      if (this.automaticDispatchSchedules.get(runId) === schedule) {
        this.automaticDispatchSchedules.set(runId, claimed);
      }
      schedule = claimed;
      if (await this.expireSchedule(schedule, this.clock.now())) return;
      // The CAS protects the fire time, not the rest of the row. Another
      // instance can therefore change cron metadata while retaining the same
      // nextFireAt and still return its new row here. Validate the claimed
      // source of truth before creating a run so that 30-second cache windows
      // cannot execute a newly malformed schedule once.
      try {
        computeNextFireAt(schedule, this.clock.now());
        this.invalidScheduleIds.delete(schedule.id);
      } catch (err) {
        this.invalidScheduleIds.add(schedule.id);
        this.logger?.warn?.('scheduler: quarantined invalid schedule after due-fire claim', {
          scheduleId: schedule.id,
          error: String(err),
        });
        return;
      }
    }
    this.updateInflightAttempt(runId, 'persisting');
    const firedAt = this.clock.now();
    const initialRun: ScheduleRun = {
      id: runId,
      scheduleId: schedule.id,
      firedAt,
      ...(schedule.prTrigger || schedulePrTriggers(schedule).length > 0
        ? { triggerSource: 'pr-check' as const }
        : {}),
      status: 'running',
      // Script 不产生 agent token，零费用是确定值；agent 费用在 turn done 后异步归因。
      costAttribution: schedule.executionMode === 'script' ? 'zero' : 'unavailable',
      heartbeatAt: firedAt,
    };
    try {
      await this.storage.insertRun(initialRun);
    } catch (err) {
      this.logger?.error?.('insertRun failed', err);
      return;
    }
    // 拆除竞态守卫(review r4):claim 只锁触发槽位,不锁行。claim→registerInflight
    // 的 await 期间 pause/update(impacted)/delete 可落库,claim 快照感知不到,不
    // 复查就给已拆除的任务投递事件。拆除「进行中」由栅栏子句拦(行归属拆除方,
    // 不回填不动表);拆除「已完成」由 abortInflightAndWait 的 claim 阶段打标拦
    // (见该函数与下方停机守卫的合并判定)——管线内不读存储:派发链插存储读会
    // 改变重放脚本可见的调用序列,且读失败需要新的失败语义。
    if (this.residentTeardownFences.has(schedule.id)) {
      try {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: 'schedule torn down before dispatch',
        });
      } catch (err) {
        this.logger?.warn?.('scheduler: failed to mark pre-dispatch run aborted', {
          runId, error: String(err),
        });
      }
      this.logger?.info?.('scheduler: due fire dropped, schedule torn down during claim->persist', {
        scheduleId: schedule.id,
        runId,
      });
      // 收尾 attempt 并清掉 claim 阶段残标:不收尾的话拆除方的 pendingCount 永不
      // 归零,只能等 5s 上限;finishInflightAttempt 幂等且让位强制收口。
      this.finishInflightAttempt(runId);
      return;
    }
    // stop() 竞态守卫(codex review P1):前置 await(claimDueFire/insertRun)期间
    // stop() 会清掉 attempt,且此时还没有 controller 可 abort 本 continuation。恢复后
    // attempt 已不在账就不得再登记 controller/索引——悬挂登记会让停机后同实例的每次
    // begin 都被不变量断言拦下。尚未派发的运行没有可恢复的 user turn，取消即可。
    const claimTeardownAborted = this.claimTeardownAbortedRunIds.delete(runId);
    if (!this.inflightAttempts.has(runId) || claimTeardownAborted) {
      if (!this.consumeAbandonedRun(runId)) {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: claimTeardownAborted ? 'schedule teardown in progress' : 'scheduler stopped before dispatch',
        });
      }
      this.logger?.info?.('scheduler: attempt released during pre-register await (stopped); dropping fire', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: schedule.id,
      });
      return;
    }
    const controller = new AbortController();
    this.registerInflight(schedule.id, runId, controller);
    if (schedule.silentWhenIdle) {
      this.silencedRuns.add(runId);
    }
    this.emitEvent({
      type: 'fired',
      scheduleId: schedule.id,
      runId,
      ...(schedule.silentWhenIdle ? { silent: true } : {}),
    });

    let sessionId: string | undefined;
    let resultText: string | undefined;
    let runError: string | undefined;
    let queueInterrupted = false;
    let deferred = false;
    let deferRetryMs: number | undefined;
    let deferReason: string | undefined;
    let skipped = false;
    let residentQuiet = false;
    let preRunCheckSucceeded = false;
    // unregisterInflight 会清掉 session 映射,终态 emit 必须用 finally 之前捕获的值。
    let knownSessionId: string | undefined;
    this.updateInflightAttempt(runId, 'running');
    const assertAgentContext = schedule.executionMode === 'script' ? undefined : assertFireContext;
    try {
      assertAgentContext?.();
      // 持续运行：到点/手动/唤醒都是「投递事件」。投递前先保证执行体已就绪；
      // 钩子缺失或未在事件硬上限内就绪 → 本轮以「执行体未就绪」失败收尾
      // （spec「触发是投递」）。
      if (schedule.lifecycle === 'resident') {
        await this.ensureResidentExecutorForFire(schedule, controller.signal);
        // 等待执行体期间被中止（pause/delete/stop）：本轮直接以 aborted 收尾，
        // 不再把已中止的 signal 交给 runner——script runner 第一方接 signal，
        // 拿到已中止的 signal 会让 fire 永不返回，settlement 等待只能耗满超时。
        if (controller.signal.aborted) {
          throw new Error('resident executor wait aborted');
        }
      }
      if (schedule.targetSessionId) {
        await this.validateTargetSession?.(schedule.targetSessionId, 'fire', schedule);
      }
      assertAgentContext?.();
      const result = await this.runner.fire(schedule, {
        timed: true,
        runId,
        firedAt,
        assertFireContext: assertAgentContext,
        signal: controller.signal,
        canDispatch: () => !hasExpired(this.automaticDispatchSchedules.get(runId) ?? schedule, this.clock.now()),
        onSessionBound: this.buildOnSessionBound(schedule.id, runId),
        onPreRunHookCompleted: this.buildOnPreRunHookCompleted(schedule.id, runId, firedAt, (hook) => {
          preRunCheckSucceeded = hook.checkSucceeded === true;
        }),
        onTurnActive: this.buildOnTurnActive(runId),
        createChildRun: this.buildCreateChildRun(schedule.id, firedAt),
        onQueueWaitStart: this.buildOnQueueWaitStart(runId),
        endQueueWait: this.buildEndQueueWait(runId),
        onRunnerNotified: this.buildOnRunnerNotified(runId),
        onProgress: this.buildOnProgress(runId),
      });
      sessionId = result.sessionId;
      resultText = result.resultText;
      residentQuiet = result.quiet === true;
      deferred = result.deferred ?? false;
      deferRetryMs = result.deferRetryMs;
      deferReason = result.deferReason;
      skipped = result.skipped ?? false;
    } catch (err) {
      runError = err instanceof Error ? err.message : String(err);
      queueInterrupted = err instanceof ScheduleQueueInterruptedError;
      this.logger?.warn?.('schedule fire failed', { scheduleId: schedule.id, runId, error: runError });
    } finally {
      knownSessionId = this.resolveTerminalSessionId(runId, sessionId, schedule.targetSessionId);
      this.unregisterInflight(schedule.id, runId);
      this.updateInflightAttempt(runId, 'finalizing');
    }

    // 卡死守卫已经强制收口过这条 run(槽位收回、run 落 failed、schedule 重排、顺延计数已在收口时重置)。
    // 迟到的 settle 不能再写任何东西(含 consecutiveDeferrals),否则会把用户已看到的失败覆写回 success,
    // 或清掉后续新一轮已经积累的顺延计数。
    if (this.consumeAbandonedRun(runId)) {
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      return;
    }

    // 如果是被 delete/pause 主动 abort 的,把 run 标 'aborted' 而非 'failed' —— 让 UI
    // 用 RunHistoryCard 渲染时能区分"用户中断"和"agent 自爆"。判定见 wasRunAborted。
    const wasAborted = queueInterrupted || this.wasRunAborted(schedule, controller.signal, runError);
    // 守卫 abort 与用户 abort 的收口语义相反(见 wasStallAborted):必须在写 run 行与
    // 决定是否重排之前把两者分开。
    const stallAborted = this.wasStallAborted(runId);

    // Mark the run row (schedule_runs table). The schedule row update below is a SEPARATE
    // table — do not collapse the two storage.update calls.
    const finishedAt = this.clock.now();

    // 顺延(目标 session 正忙 / 活跃礼让):本轮没真跑。撤销预插的 running run
    // (不留可见记录)、不 emit completed/failed(不亮红点不通知)、不写 lastFiredAt
    // (没真跑)。只把 nextFireAt 前移 deferRetryMs 后重试 —— 必须前移,否则
    // nextFireAt<=now 会让下个 tick 立刻再触发,变忙循环。被 abort 时让 abort 优先。
    if (deferred && !wasAborted) {
      try {
        await this.storage.deleteRun(runId);
      } catch (err) {
        this.logger?.warn?.('deleteRun on defer failed', { scheduleId: schedule.id, runId, error: String(err) });
      }
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      const deferral = this.recordDeferral(schedule.id, runId, finishedAt, deferRetryMs ?? 60_000, deferReason);
      const retryAt = finishedAt + deferral.retryMs;
      const updated = await this.updateSchedulingSnapshot(schedule.id, (current) => ({
        ...(deferReason !== TASK_MOVING_DEFER_REASON || (plannedFireAt !== undefined &&
          current.status === 'active' && current.nextFireAt === undefined && current.manual === schedule.manual)
          ? { nextFireAt: beforeDeadline(current, retryAt) } : {}),
        ...(current.status === 'active' && hasExpired(current, finishedAt) ? { status: 'expired' as const } : {}),
      }));
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(updated.id, updated);
      } else {
        this.activeSchedules.delete(schedule.id);
        // 顺延落库顺带把行标成 expired(到期/用尽):这条早退绕过了终态收口,必须
        // 就地放掉执行体,否则行已不在 activeSchedules、后续到期扫描也扫不到,
        // 在保执行体要一直挂到停机(统一收口见 retireResident;r29 codex P2)。
        this.retireResident(updated);
      }
      // 'deferred' 配对先前的 'fired',让 UI 清掉 ephemeral running 态(不留可见 run);
      // 'changed' 让列表 revalidate 新的 nextFireAt。
      this.emitEvent({
        type: 'deferred',
        scheduleId: schedule.id,
        runId,
        ...(deferReason ? { deferReason } : {}),
        consecutiveDeferrals: deferral.count,
      });
      this.emitScheduleChanged(schedule.id, updated?.status === 'expired' ? updated : undefined);
      return;
    }
    // pause/delete/stop 已在对应边界清零 consecutiveDeferrals;仅非外部中断(含守卫 abort)才清零,
    // 避免超时后迟到返回的中断 run 抹掉恢复后新一轮已经积累的顺延计数。
    if (!controller.signal.aborted || stallAborted) {
      this.consecutiveDeferrals.delete(schedule.id);
    }

    // 整段"写 run 行 + 广播终态"包在 try 里:任何一次 storage.updateRun 抛存储瞬时错误
    // 都不能把下面的 schedule 重排一起吞掉 —— claimDueFire 已清空 nextFireAt,异常直接
    // 冒泡会让这条活跃的 recurring 任务静默停摆到进程重启(review #944 第九轮 P1)。
    // run 行本身交给心跳过期后的僵尸清扫兜底(与 forceReleaseStalledRun 的落库失败分支
    // 同款处置),这里只保证排期一定被恢复。
    let skippedPersisted = false;
    try {
      if (stallAborted) {
        // 卡死守卫中断:run 记 'failed'(异常必须可见),且下方重排照常执行。
        const errorMsg = this.describeStallAbort(runError);
        // finally 而不是顺序执行:落库抛存储瞬时错误时,控制流会直接跳到外层 catch,
        // 补发通知被整段跳过 —— 而"守卫在 setup 阶段就中断、runner 一条通知都没投过"
        // 恰恰是最需要补发的场景,用户配了桌面/飞书通知却什么都收不到(第十八轮 P1)。
        // 通知权认领与终态落库是两件独立的事,不能让前者依赖后者成功。
        try {
          await this.storage.updateRun(runId, {
            status: 'failed',
            finishedAt,
            errorMsg,
            ...(knownSessionId ? { sessionId: knownSessionId } : {}),
          });
          this.emitFailed(schedule.id, runId, errorMsg, knownSessionId);
        } finally {
          // 补发判据只看 runner 有没有真的投过**失败**通知(onRunnerNotified),不再用
          // "有没有 runError"推断:守卫的 abort 可能落在前置检查 / 会话创建这类 setup
          // await 上,runner 会在走到任何 notifier 调用之前抛错 —— 有 runError 却一条
          // 通知都没发,旧判据会静默吞掉唯一的失败提醒(review #944 第五轮 P1)。
          // runner 无错返回时它投的是**成功**通知,与本轮记为 failed 矛盾,照样要补
          // (第三轮已确立)。
          if (this.needsForcedFailureNotification(runId)) {
            void this.notifyForcedFailure(schedule.id, runId, errorMsg);
          }
        }
      } else if (wasAborted) {
        await this.storage.updateRun(runId, {
          status: 'aborted',
          finishedAt,
          errorMsg: queueInterrupted && !controller.signal.aborted
            ? runError
            : 'cancelled by user (schedule deleted or paused)',
          // 系统/用户主动收口,不是要处理的失败;生而已读,侧栏不涂红。
          readAt: finishedAt,
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        this.emitFailed(schedule.id, runId, 'aborted', knownSessionId);
      } else if (runError !== undefined) {
        const quietFailure = this.quietFailedRuns.has(runId);
        await this.storage.updateRun(runId, {
          status: 'failed',
          finishedAt,
          errorMsg: runError,
          ...(quietFailure ? { readAt: finishedAt } : {}),
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        this.emitFailed(schedule.id, runId, runError, knownSessionId, quietFailure);
      } else if (skipped) {
        // 前置检查拦截(preRunHook exit 2):run 记录保留为 'skipped'(与 deferred 的
        // "撤销不留痕"不同——跳过是本轮的最终结果,用户要能在历史里看到"这几轮是
        // hook 拦的",与"调度器坏了"区分)。生而已读(readAt),不通知不亮红点;
        // sessionId: 跳过时为空(不再创建留痕会话)。schedule 行照常走下方重排逻辑。
        await this.storage.updateRun(runId, {
          status: 'skipped',
          sessionId: sessionId || undefined,
          finishedAt,
          costAttribution: 'zero',
          resultText,
          readAt: finishedAt,
        });
        skippedPersisted = true;
      } else {
        // No error path: runner resolved. sessionId is whatever runner returned (string per
        // FireResult contract); empty string is still treated as success — runner is responsible
        // for throwing if it has no session to report.
        const finalSessionId = sessionId ?? '';
        // 静默 run(agent 经 silenceInflightRuns 声明"本轮无需关注")与持续运行的
        // 安静结局(runner 以 quiet=true 结束:本轮没有值得打扰用户的发现,spec
        // 「安静结局」)同样处理:落库生而已读,completed 事件带 silenced;失败与
        // 人工停止不豁免(异常必须可见)。
        const quietSuccess = residentQuiet || this.silencedRuns.has(runId);
        await this.storage.updateRun(runId, {
          status: 'success',
          sessionId: finalSessionId,
          finishedAt,
          resultText,
          ...(quietSuccess ? { readAt: finishedAt } : {}),
        });
        this.schedulesWithKnownCleanCheck.add(schedule.id);
        this.emitEvent({
          type: 'completed',
          scheduleId: schedule.id,
          runId,
          sessionId: finalSessionId,
          ...(quietSuccess ? { silenced: true } : {}),
        });
      }
    } catch (err) {
      this.logger?.error?.(
        'scheduler: run terminal persistence failed; continuing so the schedule still gets replanned',
        {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          scheduleId: schedule.id,
          runId,
          error: String(err),
        },
      );
    }
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);

    // A controller abort comes from the scheduler (pause/delete/stop). A
    // queue takeover interrupts only this run and must restore its recurring slot.
    const replanInterruptedQueue = queueInterrupted && !controller.signal.aborted;
    if (wasAborted && !stallAborted && !replanInterruptedQueue) return;

    const finish = () =>
      this.finishRunSchedule(schedule, firedAt, finishedAt, 'automatic', undefined, plannedFireAt, scheduledIntervalMs,
        replanInterruptedQueue && !stallAborted, runId);
    if (skippedPersisted) {
      await this.finishSkippedRun(schedule, runId, sessionId ?? '', preRunCheckSucceeded, finish);
    } else {
      const updated = await finish();
      this.emitScheduleChanged(schedule.id, updated?.status !== schedule.status ? updated : undefined);
    }
  }

  private async finishSkippedRun(
    schedule: Schedule,
    runId: string,
    sessionId: string,
    preRunCheckSucceeded: boolean,
    finish: () => Promise<Schedule | null>,
  ): Promise<void> {
    let updated: Schedule | null = null;
    try {
      updated = await finish();
    } finally {
      // The terminal run has already been persisted. Subscribers need its
      // outcome even when replanning fails and no timing patch is available.
      const recoversPotentialFailure =
        preRunCheckSucceeded && !this.schedulesWithKnownCleanCheck.has(schedule.id);
      if (preRunCheckSucceeded) this.schedulesWithKnownCleanCheck.add(schedule.id);
      this.emitEvent({
        type: 'skipped',
        scheduleId: schedule.id,
        runId,
        sessionId,
        ...(updated
          ? {
              lastFiredAt: updated.lastFiredAt,
              lastFinishedAt: updated.lastFinishedAt,
              nextFireAt: updated.nextFireAt,
            }
          : {}),
        ...(preRunCheckSucceeded ? { preRunCheckSucceeded: true } : {}),
      });
      const statusChanged = updated?.status !== schedule.status;
      if (statusChanged || recoversPotentialFailure) {
        this.emitScheduleChanged(schedule.id, statusChanged ? updated : undefined);
      }
    }
  }

  /** A scheduling patch is derived from a row snapshot. Re-read and recompute
   * after a concurrent claim/edit/completion instead of overwriting it. */
  private async updateSchedulingSnapshot(
    id: string,
    buildPatch: (current: Schedule) => Partial<Schedule>,
  ): Promise<Schedule | null> {
    for (;;) {
      const current = await this.storage.get(id);
      if (!current) return null;
      const updated = await this.storage.update(id, buildPatch(current), current);
      if (updated) return updated;
    }
  }

  private async finishRunSchedule(
    schedule: Schedule,
    firedAt: number,
    finishedAt: number,
    source: 'automatic' | 'pr-watch' | 'run-now' | 'recovery',
    watchTrigger?: ScheduleRunTrigger,
    plannedFireAt?: number,
    scheduledIntervalMs?: number,
    interruptedAutomaticRun = false,
    settlingRunId?: string,
  ): Promise<Schedule | null> {
    // Update the schedule row (schedules table — different from schedule_runs above).
    // lastFinishedAt 跟随终态写入：success/failed 都算"跑完了一次"，UI 列表
    // "Last X ago" 用本字段，避免显示出 fired vs finished 间的间隙感。
    //
    // 重排前必须重读 DB 行：run 进行中 schedule 可能已被 update()（典型：任务内
    // agent 调 schedule_update 自适应降档改 cron）。用 fire 时刻的快照重排会把
    // 刚改好的新节奏覆盖回旧值。快照冲突后重新判定归属及 Once 消费状态。
    const updated = await this.updateSchedulingSnapshot(schedule.id, (current) => {
      if (interruptedAutomaticRun && (current.status !== 'active' || !current.recurring || current.manual ||
          current.nextFireAt !== undefined)) return {};
      // runNow records its fire before dispatch; automatic fire records it on
      // completion. Recovery must yield ownership to a recorded or newer fire.
      const ownsSchedule = source === 'automatic' || (source === 'recovery' &&
        !current.manual && (current.lastFiredAt === undefined || current.lastFiredAt < firedAt));
      const patch: Partial<Schedule> = { lastFinishedAt: finishedAt };
      if (ownsSchedule) {
        patch.lastFiredAt = interruptedAutomaticRun
          ? Math.max(current.lastFiredAt ?? firedAt, firedAt)
          : firedAt;
        if (current.recurring) {
          let nextAt: number;
          if (current.intervalMs !== undefined) {
            const intervalMs = current.intervalMs;
            // When an automatic interval run was delayed past its planned fire time (e.g. sleep
            // or maxConcurrentRuns backlog drain) and finished quickly, realign to its original
            // createdAt phase at least intervalMs/2 ahead so drained tasks re-stagger instead of
            // locking into a permanent thundering herd.
            const delayedByBacklog =
              source === 'automatic' &&
              plannedFireAt !== undefined &&
              scheduledIntervalMs === intervalMs &&
              firedAt - plannedFireAt >= OVERDUE_PHASE_PRESERVE_MS &&
              finishedAt - firedAt < intervalMs / 2;
            nextAt = delayedByBacklog
              ? nextIntervalFire(
                  current.createdAt <= finishedAt ? current.createdAt : plannedFireAt,
                  intervalMs,
                  finishedAt + Math.floor(intervalMs / 2),
                )
              : finishedAt + intervalMs;
          } else {
            nextAt = nextCronOrMonthlyFire(current.cronExpr, finishedAt, current.timezone);
          }
          patch.nextFireAt = beforeDeadline(current, nextAt);
        } else if (current.status !== 'paused') {
          patch.status = 'expired';
          patch.nextFireAt = undefined;
        }
      } else if (
        source === 'pr-watch' &&
        current.status === 'active' &&
        current.recurring &&
        !current.manual &&
        current.nextFireAt !== undefined &&
        sameSingleWatchedPr(current, watchTrigger)
      ) {
        // Merge duplicate checks ONLY when a PR-status watch run just checked the exact
        // single PR this schedule's fallback timer watches (and no independent webhookTrigger
        // is attached). Ordinary webhook + interval tasks keep their independent timer untouched.
        if (current.intervalMs !== undefined) {
          patch.nextFireAt = beforeDeadline(current, finishedAt + current.intervalMs);
        } else if (current.nextFireAt <= finishedAt) {
          patch.nextFireAt = beforeDeadline(
            current,
            nextCronOrMonthlyFire(current.cronExpr, finishedAt, current.timezone),
          );
        }
      }
      if (current.status === 'expired' || (current.status === 'active' && hasExpired(current, finishedAt))) {
        patch.status = 'expired';
        patch.nextFireAt = undefined;
      }
      return patch;
    });
    if (updated?.status === 'active') this.activeSchedules.set(updated.id, updated);
    else {
      this.activeSchedules.delete(schedule.id);
      // 到期/用尽而结束的持续运行：放掉执行体（过期悬挂是 review P1-4 的工程
      // 决定，spec 原文未列；统一收口见 retireResident）。
      this.retireResident(updated, settlingRunId);
    }
    return updated;
  }

  // Force-fire a schedule now.
  // - lastFiredAt 也更新 —— "上次触发"语义包含手动 fire，UI 列表的 "Last X ago"
  //   应该反映最近一次实际执行（cron / manual 均算）。
  // - nextFireAt 不动 —— 手动触发不应改变下一次按 cron 排定的时间。
  // - 副作用：recurring=false 的任务被手动 runNow 后 lastFiredAt 落地，
  //   重启 app 时 computeNextFireAt 会返回 undefined → 不会再被 cron 触发。
  //   这反而更贴合"Once"语义：用户手动跑过一次就视作用完。
  // Internal callers with their own durable queue may own the deferred retry.
  // This option is not exposed through schedule CRUD or public MCP arguments.
  async runNow(id: string, options?: RunNowOptions): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    // 手动触发不受并发闸门拦截(用户显式动作要即时响应),但计入 in-flight 占用,
    // 会挤压后续自动触发的槽位。
    const runId = this.generateId();
    // Webhook and automatic PR-status watch triggers are automatic work sharing the run-now path.
    // Check and reserve synchronously: simultaneous arrivals cannot all pass one slot.
    const automaticRunNow = Boolean(
      options?.webhook || (options?.deferToCaller && options?.trigger?.source === 'pr-status'),
    );
    // stop() 之后不再接新 run:自动触发交回调用方自己的队列(无副作用、可重试,
    // 下次启动由 PR 监听 / Webhook 队列重新对账);手动触发直接报错,与
    // runNowInner 里「登记期间被 stop」的守卫同一语义。
    if (this.stopRequested) {
      if (automaticRunNow) return { runId, deferred: true };
      throw new Error(`scheduler stopped; refusing runNow (scheduleId=${id})`);
    }
    if (automaticRunNow && (this.inflightByschedule.has(id)
      || this.countSlotsInUse() >= this.maxConcurrentRuns)) return { runId, deferred: true };
    this.beginInflightAttempt({
      scheduleId: id,
      runId,
      source: 'run-now',
      phase: 'loading',
    });
    try {
      return await this.runNowInner(id, runId, options);
    } finally {
      this.finishInflightAttempt(runId);
    }
  }

  /** Only an explicit user continuation can reclaim an interrupted run. */
  async resumeInterruptedRun(
    sessionId: string,
    runner: ScheduleRunner = this.runner,
  ): Promise<{ completion: Promise<{ runId: string; deferred?: boolean }> } | null> {
    if (!this.storage.claimInterruptedRun || !this.started) return null;
    if (this.manualContinuations.has(sessionId)) {
      throw new Error('Interrupted scheduled run is already continuing');
    }
    this.manualContinuations.add(sessionId);
    try {
      const assertFireContext = this.captureFireContext?.();
      const run = await this.storage.claimInterruptedRun(sessionId, this.clock.now());
      if (!run) {
        this.manualContinuations.delete(sessionId);
        return null;
      }
      if (!this.started) {
        await this.storage.updateRun(run.id, { status: 'interrupted', errorMsg: 'app restarted' });
        throw new Error('scheduler stopped while resuming interrupted run');
      }
      this.beginInflightAttempt({ scheduleId: run.scheduleId, runId: run.id, source: 'run-now', phase: 'loading' });
      // The claim proved this original turn was already accepted before exit.
      // Restore its ownership even while the new Continue waits to dispatch.
      this.buildOnTurnActive(run.id)(sessionId);
      const completion = this.runNowInner(run.scheduleId, run.id, undefined, run, runner, assertFireContext)
        .finally(() => {
          this.finishInflightAttempt(run.id);
          this.manualContinuations.delete(sessionId);
        });
      return { completion };
    } catch (error) {
      this.manualContinuations.delete(sessionId);
      throw error;
    }
  }

  /** 内存派发可见性：activeSchedules 在册，或该任务有自动派发轮在途（tick 摘行
   * 窗口）。用于手动投递的拆除复查与非活跃结算判定，避免把 tick 自摘行误判
   * 为拆除。 */
  private isScheduleDispatchableInMemory(id: string): boolean {
    if (this.activeSchedules.has(id)) return true;
    for (const s of this.automaticDispatchSchedules.values()) {
      if (s.id === id) return true;
    }
    return false;
  }

  /** 本调度器是否还有别的在飞使用者占用该任务的执行体。
   *
   * `isScheduleDispatchableInMemory` 只看得见「自动派发」那半边：手动 runNow 的
   * 并发重入不受 automaticRunNow 闸门约束（用户显式动作要即时响应），也从不进入
   * automaticDispatchSchedules。因此两次手动 run 重叠时，先结算那次会以为执行体
   * 无人使用而放掉，把兄弟 run 正在用的事件打断（codex r27 P2）。
   *
   * inflightAttempts 是全局在飞登记表（含手动 run），是这里唯一完整的视野。
   * 调用方传入自己的 runId：当前 run 的 attempt 由外层 finally 注销，不豁免会
   * 永远判为「还有人用」。 */
  private hasOtherInflightUses(scheduleId: string, exceptRunId?: string): boolean {
    for (const attempt of this.inflightAttempts.values()) {
      if (attempt.scheduleId !== scheduleId) continue;
      if (attempt.runId !== exceptRunId) return true;
    }
    return false;
  }

  /** 过期收口放掉执行体前的手动使用者判据（review r32 Codex P2）：`runNow` 对
   * expired 行是受支持的流程（列表显式提供「立即运行」，`runNowInner` 不做状态
   * 门控），而它的整个生命周期都登记在 inflightAttempts 里。但
   * abortInflightAndWait 只扫 automatic 源、刻意跳过 run-now（见该函数注释），
   * 收口因此看不见正握着执行体的手动 run。
   *
   * 只认 run-now 源：automatic 源的 run 由 abortInflightAndWait 中止并等待，超时
   * 也该放掉（否则执行体永久悬挂）；run-now 不被收口中止，放掉会打断调用方自己
   * 的事件（spec「触发是投递」）。手动结算路径自带 releaseUnownedPausedHolderFor
   * 兜底放掉，所以这里放过不会留下孤儿。 */
  private hasInflightManualUse(scheduleId: string): boolean {
    for (const attempt of this.inflightAttempts.values()) {
      if (attempt.scheduleId === scheduleId && attempt.source === 'run-now') return true;
    }
    return false;
  }

  private async runNowInner(id: string, runId: string, options?: RunNowOptions, recovery?: ScheduleRun, runner: ScheduleRunner = this.runner, assertFireContext = this.captureFireContext?.()): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    // The original turn's restored mapping is not acceptance of this Continue.
    // One owner covers both engine setup and host/queue preparation failures.
    let continuationAccepted = false;
    // 非活跃行手动结算放掉执行体（review r5 A3 / r9 Codex P2）：任务列表允许强投
    // 暂停行；结算时行仍非在册且无自动派发在途 → 本次持有无归属，放掉（release
    // 幂等且安静；expired 已由 retireResident 放过，二次放掉无害）。声明在 try 外
    // 并显式传参：终局写失败的 catch 兜底也要调它，那时 runNowInner 块内的局部
    // 变量均已出栈，只能经 settledSchedule/settledWasAborted 捕获。
    const releaseUnownedPausedHolderFor = async (
      schedule: Schedule,
      wasAborted: boolean,
    ): Promise<void> => {
      if (
        schedule.lifecycle === 'resident' &&
        !wasAborted &&
        !this.isScheduleDispatchableInMemory(schedule.id)
      ) {
        // 判据与放掉必须同处一条 lane（review r36 Codex P2）：释放钩子挂在这个保留态
        // 之外时，用户点恢复可以先落库并 ensure 出替代执行体，随后旧放掉把替代者停掉，
        // 留下没有执行体的活动行。把「复查 + 放掉」整体排进 per-schedule lane 后，复活
        // 要么在复查之前落库（这里看到 active，放手不动），要么排在放掉之后（替代者由
        // 它自己拉起）。临界区只跨这一次钩子，不跨 abortInflightAndWait —— 跨后者会与
        // 在飞 run 的结算形成等待环（review r27/r4 的形态）。
        const releaseCurrentHolder = async (): Promise<void> => {
          const fresh = await this.storage.get(schedule.id).catch(() => undefined);
          if (
            fresh &&
            fresh.status !== 'active' &&
            // 判据取在最后一个 await 之后（codex r27 P2）：`isScheduleDispatchableInMemory`
            // 只看得见自动派发那半边，手动 runNow 从不入册也不去重，兄弟手动 run 与
            // 在飞 ensure 都是这个执行体的真实使用者；放掉会打断它们的事件。仓库存取
            // 期间在飞者可能已自行结算，所以只在放掉前的最后一刻下判断。
            !this.hasOtherInflightUses(schedule.id, runId) &&
            !this.hasResidentEnsure(schedule.id)
          ) {
            await this.releaseResidentExecutorQuiet(fresh);
          }
        };
        await this.serializeScheduleMutation(schedule.id, releaseCurrentHolder);
      }
    };
    let settledSchedule: Schedule | null = null;
    let settledWasAborted = false;
    try {
    const schedule = await this.storage.get(id);
    settledSchedule = schedule;
    if (!schedule || (schedule.source === 'bot' && !options?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    assertScheduleMutationGuard(options?.expectedSchedule, schedule);
    this.assertScheduleAvailable?.(schedule);
    const assertAgentContext = schedule.executionMode === 'script' ? undefined : assertFireContext;
    if (recovery && schedule.status !== 'active') {
      await this.storage.updateRun(runId, { status: 'interrupted', errorMsg: 'app restarted' });
      return { runId, deferred: true };
    }
    this.updateInflightAttempt(runId, 'persisting', schedule);
    // 入窗快照（review r5 A1）：后续 lastFiredAt 落库等 await 窗口内 pause/
    // delete 可整体完成且手动 run 未登记（abortInflightAndWait 不可见），
    // 需要在最后一个等待后以「是否仍在册」复查。
    const dispatchableAtEntry = !recovery && this.isScheduleDispatchableInMemory(schedule.id);
    const firedAt = recovery?.firedAt ?? this.clock.now();
    const initialRun: ScheduleRun = {
      id: runId,
      scheduleId: schedule.id,
      firedAt,
      status: 'running',
      costAttribution: schedule.executionMode === 'script' ? 'zero' : 'unavailable',
      heartbeatAt: firedAt,
      ...(options?.webhook ? { triggerSource: 'webhook' as const } : options?.trigger?.source === 'pr-status' ? { triggerSource: 'pr-status' as const } : {}),
    };
    if (initialRun.triggerSource === 'pr-status' && options?.mrObservation) {
      initialRun.mrObservation = options.mrObservation;
    }
    if (!recovery) await this.storage.insertRun(initialRun);
    if (!recovery && options?.onRunCreated) {
      try {
        await options.onRunCreated();
      } catch (error) {
        // Nothing has reached the runner. The durable caller still owns this batch.
        await this.storage.deleteRun(runId).catch(() => undefined);
        throw error;
      }
    }
    // 拆除竞态守卫(review r4):runNow 未与 pause/delete 串行化(serializeSchedule
    // Mutation 只盖 CRUD),insertRun 的 await 窗口内拆除可开栅栏。以内存栅栏单
    // 子句复查(不读存储,理由同 fireOneInner):手工强投本身是用户主动行为,对
    // 已 paused/expired 行放行(r3 恢复路径语义);只拦「拆除进行中」,避免给
    // 正在拆除的任务落一笔新 run。fail-closed 时 run 已标记 aborted,调用方拿
    // 到 runId 而不抛错,"跑了但没有事件"即可见结果。
    if (!recovery) {
      if (this.residentTeardownFences.has(schedule.id)) {
        try {
          await this.storage.updateRun(runId, {
            status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
            errorMsg: 'schedule torn down before dispatch',
          });
        } catch (err) {
          this.logger?.warn?.('scheduler: failed to mark pre-dispatch runNow aborted', {
            runId, error: String(err),
          });
        }
        this.logger?.info?.('scheduler: manual run dropped, schedule teardown in progress', {
          scheduleId: schedule.id,
          runId,
        });
        return { runId };
      }
    }
    // 立刻把 lastFiredAt 落到 schedule row —— 不等 finished，让 UI 列表立刻反映
    // "刚跑了一次"。同时若 activeSchedules 里有这条，同步内存副本。
    // 捕获返回值（review r9 Codex P1）：预登记 await 窗口内 delete 可整体完成
    // （排水看不见未登记的 run，r9 起 delete 改栅栏先行也关不住「删除先于
    // 恢复」的变体），update 对已删行返回 null（内存与 Drizzle 存储同语义），
    // 以此识别行已删，不再为已删任务拉起执行体/投递。无 expected → 无 CAS，
    // null 只可能意味着行不存在。
    const updatedSchedule = !recovery
      ? await this.storage.update(schedule.id, { lastFiredAt: firedAt })
      : null;
    const cached = this.activeSchedules.get(schedule.id);
    if (cached && !recovery && updatedSchedule) this.activeSchedules.set(schedule.id, { ...cached, lastFiredAt: firedAt });
    // stop() 竞态守卫,与 fireOneInner 同款(codex review P1):storage.get/insertRun/
    // update 期间 stop() 清掉 attempt 后不得再登记 controller/索引。runNow 契约上
    // 以抛错收场(调用方显式动作,静默吞掉会让"没跑"看起来像"跑了")。
    if (!this.inflightAttempts.has(runId)) {
      if (!this.consumeAbandonedRun(runId)) {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: 'scheduler stopped before dispatch',
        });
      }
      this.logger?.info?.('scheduler: attempt released during pre-register await (stopped); dropping runNow', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: schedule.id,
      });
      throw new Error(`scheduler stopped while starting runNow (scheduleId=${schedule.id})`);
    }
    // 拆除/定义复查（review r5 A1 + r25 Greptile P1）：storage.update(lastFiredAt)
    // 的 await 窗口内可能发生两件事——① pause/delete 整体完成（栅栏已退场，仅
    // 重查栅栏不够）：以入窗快照判定「在册→离册」，离册且无自动派发轮在途即
    // 拆除已完成；② 一次改命令/能力清单/工作目录/阈值的编辑整体完成：任务被
    // 重新入册（故「仍在册」为真）、旧执行体已被拆除释放，此时若拿旧快照拉起
    // 并投递，就会在旧配置已停用后再按旧身份拉起执行体。判定源用 update 已
    // 返回的整行（无额外存储读，符合派发链不读存储的约束）；比较只限执行体
    // 身份字段，lastFiredAt/updatedAt/scheduleRevision 等本次写自身推进的易
    // 变字段不参与。
    if (!recovery && schedule.lifecycle === 'resident') {
      const fenceHeld = this.residentTeardownFences.has(schedule.id);
      const leftRegistry = dispatchableAtEntry && !this.isScheduleDispatchableInMemory(schedule.id);
      // update 返回 null = 行已在窗口内被删（review r9 Codex P1 的「删除先于
      // 恢复」变体：删除整体完成后 fence 已退场，栅栏/离册复查都拦不住）。
      const deletedMidWindow = updatedSchedule === null;
      const definitionChanged =
        updatedSchedule !== null && !residentExecutorIdentityEquals(schedule, updatedSchedule);
      if (fenceHeld || leftRegistry || deletedMidWindow || definitionChanged) {
        try {
          await this.storage.updateRun(runId, {
            status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
            errorMsg: fenceHeld
              ? 'schedule torn down before dispatch'
              : deletedMidWindow
                ? 'schedule deleted before dispatch'
                : definitionChanged
                  ? 'schedule changed before dispatch'
                  : 'schedule no longer active before dispatch',
          });
        } catch (err) {
          this.logger?.warn?.('scheduler: failed to mark runNow dropped after teardown window', {
            runId, error: String(err),
          });
        }
        this.logger?.info?.('scheduler: manual run dropped, schedule torn down before dispatch', {
          scheduleId: schedule.id,
          runId,
          fenceHeld,
          deletedMidWindow,
          definitionChanged,
        });
        return { runId };
      }
    }
    const controller = new AbortController();
    this.registerInflight(schedule.id, runId, controller);
    if (schedule.silentWhenIdle) {
      this.silencedRuns.add(runId);
    }
    this.emitEvent({
      type: 'fired',
      scheduleId: schedule.id,
      runId,
      ...(schedule.silentWhenIdle ? { silent: true } : {}),
    });

    let finishedAt = firedAt;
    let runError: string | undefined;
    let queueInterrupted = false;
    let runSessionId: string | undefined;
    let runResultText: string | undefined;
    let deferred = false;
    let deferRetryMs: number | undefined;
    let deferReason: string | undefined;
    let skipped = false;
    let residentQuiet = false;
    let preRunCheckSucceeded = false;
    // unregisterInflight 会清掉 session 映射,终态 emit 必须用 finally 之前捕获的值。
    let knownSessionId: string | undefined;
    // 非活跃行手动结算放掉执行体的助手 releaseUnownedPausedHolderFor 声明在
    // try 外（continuationAccepted 前，r9 Codex P2）：catch 的终局写失败兜底也要调它。
    this.updateInflightAttempt(runId, 'running');
    try {
      assertAgentContext?.();
      const targetSessionId = recovery?.sessionId ?? schedule.targetSessionId;
      if (targetSessionId) {
        await this.validateTargetSession?.(targetSessionId, 'fire', schedule);
      }
      assertAgentContext?.();
      // 持续运行：手动「立即运行」同样是投递事件（spec「触发是投递」）。
      if (schedule.lifecycle === 'resident') {
        await this.ensureResidentExecutorForFire(schedule, controller.signal);
        // 同 fireOneInner：ensure 等待期间被中止就不再投递。
        if (controller.signal.aborted) {
          throw new Error('resident executor wait aborted');
        }
      }
      const result = await runner.fire(schedule, {
        runId,
        firedAt,
        assertFireContext: assertAgentContext,
        deferToCaller: options?.deferToCaller,
        webhook: options?.webhook,
        resumeSessionId: recovery?.sessionId,
        canDispatch: options?.canDispatch,
        ...(options?.trigger ? { trigger: options.trigger } : {}),
        ...(options?.expectedSchedule?.effectiveWorkingDir
          ? { expectedPreRunWorkingDir: options.expectedSchedule.effectiveWorkingDir } : {}),
        signal: controller.signal,
        onSessionBound: this.buildOnSessionBound(schedule.id, runId),
        onPreRunHookCompleted: this.buildOnPreRunHookCompleted(schedule.id, runId, firedAt, (hook) => {
          preRunCheckSucceeded = hook.checkSucceeded === true;
        }),
        onTurnActive: (sessionId) => {
          continuationAccepted = true;
          this.buildOnTurnActive(runId)(sessionId);
        },
        createChildRun: this.buildCreateChildRun(schedule.id, firedAt),
        onQueueWaitStart: this.buildOnQueueWaitStart(runId),
        endQueueWait: this.buildEndQueueWait(runId),
        onRunnerNotified: this.buildOnRunnerNotified(runId),
        onProgress: this.buildOnProgress(runId),
      });
      runSessionId = result.sessionId;
      runResultText = result.resultText;
      residentQuiet = result.quiet === true;
      deferred = result.deferred ?? false;
      deferRetryMs = result.deferRetryMs;
      deferReason = result.deferReason;
      skipped = result.skipped ?? false;
    } catch (err) {
      if (recovery && !continuationAccepted && !this.abandonedRuns.has(runId)) throw err;
      runError = err instanceof Error ? err.message : String(err);
      queueInterrupted = err instanceof ScheduleQueueInterruptedError;
    } finally {
      knownSessionId = this.resolveTerminalSessionId(runId, runSessionId, schedule.targetSessionId);
      this.unregisterInflight(schedule.id, runId);
      this.updateInflightAttempt(runId, 'finalizing');
    }
    finishedAt = this.clock.now();

    // 语义同 fireOneInner:被卡死守卫强制收口过的 run,迟到 settle 整体丢弃(不动 consecutiveDeferrals)。
    if (this.consumeAbandonedRun(runId)) {
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      return { runId };
    }

    const wasAborted = queueInterrupted || this.wasRunAborted(schedule, controller.signal, runError);
    settledWasAborted = wasAborted;
    const stallAborted = this.wasStallAborted(runId);

    // 顺延(手动触发撞忙也礼让,与 cron 路径一致):撤销预插的 running run、不通知。
    // runNow 正常路径不动 nextFireAt;但顺延必须把 nextFireAt 前移到短延后,让 cron
    // tick 在会话空闲后接力真跑(否则手动触发撞忙就石沉大海)。
    // deferToCaller 由宿主持久队列接力，保留原 nextFireAt，不建立第二个重试来源。
    if (deferred && !wasAborted) {
      if (recovery) {
        this.consecutiveDeferrals.delete(schedule.id);
        await this.storage.updateRun(runId, {
          status: 'interrupted', finishedAt, errorMsg: 'app restarted',
        });
        this.silencedRuns.delete(runId);
        this.quietFailedRuns.delete(runId);
        this.emitEvent({ type: 'changed', scheduleId: schedule.id });
        return { runId, deferred: true };
      }
      try {
        await this.storage.deleteRun(runId);
      } catch (err) {
        this.logger?.warn?.('deleteRun on defer failed', { scheduleId: schedule.id, runId, error: String(err) });
      }
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      const keepTiming = options?.deferToCaller || deferReason === TASK_MOVING_DEFER_REASON;
      const deferral = keepTiming
        ? null
        : this.recordDeferral(schedule.id, runId, finishedAt, deferRetryMs ?? 60_000, deferReason);
      const retryAt = finishedAt + (deferral?.retryMs ?? (deferRetryMs ?? 60_000));
      // 还原 lastFiredAt:runNow 在 fire 前已乐观写 lastFiredAt=firedAt(让 UI 立刻
      // 反映"刚跑了一次");但顺延意味着没真跑,必须撤销这次乐观写,恢复到 fire 前的
      // schedule.lastFiredAt。否则:① 顺延却显示成"已触发",违背"顺延不留可见记录";
      // ② 对 recurring=false 的 Once 任务,lastFiredAt 一旦落地,重启时
      // computeNextFireAt 会因 lastFiredAt 已设而返回 undefined → 顺延的重试被吞掉。
      const updated = await this.updateSchedulingSnapshot(schedule.id, (current) => ({
        ...(keepTiming ? {} : { nextFireAt: beforeDeadline(current, retryAt) }),
        ...(current.status === 'active' && hasExpired(current, finishedAt) ? { status: 'expired' as const } : {}),
        ...(current.lastFiredAt === firedAt ? { lastFiredAt: schedule.lastFiredAt } : {}),
      }));
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(updated.id, updated);
      } else {
        this.activeSchedules.delete(schedule.id);
        // 同 fireOneInner 的顺延早退:顺延落库顺带过期时在这里收口放掉执行体,
        // 否则没有后续扫描会再认领这条行(r29 codex P2)。
        this.retireResident(updated);
      }
      // 'deferred' 配对先前的 'fired'(清 UI running 态、不留可见 run);'changed' revalidate。
      this.emitEvent({
        type: 'deferred',
        scheduleId: schedule.id,
        runId,
        ...(deferReason ? { deferReason } : {}),
        ...(deferral ? { consecutiveDeferrals: deferral.count } : {}),
      });
      this.emitScheduleChanged(schedule.id, updated?.status !== schedule.status ? updated : undefined);
      // 手动强投被顺延时同样要放掉本次持有的执行体（review r36 Codex P2）：本分支是
      // runNow 自己的出口，不走下面的终局段，漏掉这步会在暂停行上留下没人使用的执行体。
      // 与终局段共用同一判据（判据与钩子同处一条 lane，见该函数内注释）。
      await releaseUnownedPausedHolderFor(schedule, wasAborted);
      return { runId, deferred: true };
    }
    if (!controller.signal.aborted || stallAborted) {
      this.consecutiveDeferrals.delete(schedule.id);
    }

    // 静默汇总在分支链前统一声明：success 分支与函数级 return 都要用（作用域修复）。
    const quietSuccess = residentQuiet || this.silencedRuns.has(runId);

    if (stallAborted) {
      // 语义同 fireOneInner:守卫中断记 failed(可见)而不是 aborted(伪装成用户操作);
      // 通知按 runner 有没有真的投过失败通知补发(判据理由见 fireOneInner 同名分支)。
      const errorMsg = this.describeStallAbort(runError);
      // try/finally 的理由同 fireOneInner:落库失败不能把唯一的失败提醒一起吞掉。
      // 这里刻意不 catch —— runNow 是用户主动触发,落库失败照旧向调用方冒泡。
      try {
        await this.storage.updateRun(runId, {
          status: 'failed',
          finishedAt,
          errorMsg,
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        this.emitFailed(schedule.id, runId, errorMsg, knownSessionId);
      } finally {
        if (this.needsForcedFailureNotification(runId)) {
          void this.notifyForcedFailure(schedule.id, runId, errorMsg);
        }
      }
    } else if (wasAborted) {
      await this.storage.updateRun(runId, {
        status: 'aborted',
        finishedAt,
        errorMsg: queueInterrupted && !controller.signal.aborted
          ? runError
          : 'cancelled by user (schedule deleted or paused)',
        readAt: finishedAt,
        ...(knownSessionId ? { sessionId: knownSessionId } : {}),
      });
      this.emitFailed(schedule.id, runId, 'aborted', knownSessionId);
    } else if (runError !== undefined) {
      const quietFailure = this.quietFailedRuns.has(runId);
      await this.storage.updateRun(runId, {
        status: 'failed',
        finishedAt,
        errorMsg: runError,
        ...(quietFailure ? { readAt: finishedAt } : {}),
        ...(knownSessionId ? { sessionId: knownSessionId } : {}),
      });
      this.emitFailed(schedule.id, runId, runError, knownSessionId, quietFailure);
    } else if (skipped) {
      // 前置检查拦截:语义同 fireOne 的 skipped 分支(run 保留为 'skipped'、生而
      // 已读、不通知)。手动触发被 hook 拦下同样留痕,让用户点"立即运行"后能看到
      // "被前置检查拦了"而不是石沉大海。
      await this.storage.updateRun(runId, {
        status: 'skipped',
        sessionId: runSessionId || undefined,
        finishedAt,
        costAttribution: 'zero',
        resultText: runResultText,
        readAt: finishedAt,
      });
    } else {
      // 静默语义与 fireOne 一致:success 落库带 readAt,失败路径不豁免。
      // 持续运行的安静结局（result.quiet）同样生效（spec「安静结局」）。
      // （quietSuccess 声明已上提到分支链前。）
      await this.storage.updateRun(runId, {
        status: 'success',
        ...(recovery ? { errorMsg: undefined } : {}),
        sessionId: runSessionId,
        finishedAt,
        resultText: runResultText,
        ...(quietSuccess ? { readAt: finishedAt } : {}),
      });
      this.schedulesWithKnownCleanCheck.add(schedule.id);
      this.emitEvent({
        type: 'completed',
        scheduleId: schedule.id,
        runId,
        sessionId: runSessionId ?? '',
        ...(quietSuccess ? { silenced: true } : {}),
      });
    }
    const silenced = this.silencedRuns.has(runId) || quietSuccess;
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);

    // Aborted 路径同 fireOne:schedule 大概率已被 delete/pause,不要重写 lastFinishedAt
    // (避免污染已删除/已暂停 schedule 的字段)。守卫 abort 例外:schedule 仍在,
    // "跑完了一次(以失败收场)"该如实反映到列表。
    const finishSource = recovery
      ? 'recovery'
      : !options?.webhook && options?.trigger?.source === 'pr-status'
        ? 'pr-watch'
        : 'run-now';
    const finish = () =>
      this.finishRunSchedule(schedule, firedAt, finishedAt, finishSource, options?.trigger, undefined, undefined, false, runId);
    if (skipped && !wasAborted && !stallAborted && runError === undefined) {
      await this.finishSkippedRun(schedule, runId, runSessionId ?? '', preRunCheckSucceeded, finish);
    } else {
      const updated = !wasAborted || stallAborted ? await finish() : undefined;
      this.emitScheduleChanged(schedule.id, updated?.status !== schedule.status ? updated : undefined);
    }
    // 非活跃行手动结算放掉执行体（助手声明在 try 外，见 continuationAccepted 前注释）。
    await releaseUnownedPausedHolderFor(schedule, wasAborted);
    return { runId, ...(silenced ? { silenced: true } : {}) };
    } catch (error) {
      // 终局写失败（updateRun/finishRunSchedule 拒绝）也必须放掉无归属持有
      // （review r9 Codex P2）：否则强投暂停行时执行体留到 stop()。
      // 放掉自身失败安静吞掉，不遮蔽原始错误。
      if (settledSchedule) {
        try {
          await releaseUnownedPausedHolderFor(settledSchedule, settledWasAborted);
        } catch {
          // releaseQuiet 不 reject；防御性兜底。
        }
      }
      // Stop/forced settlement already owns an abandoned or removed attempt.
      // Accepted turns retain their success/failure even if finalization rejects.
      if (recovery && !continuationAccepted && this.inflightAttempts.has(runId) && !this.abandonedRuns.has(runId)) {
        await this.storage.updateRun(runId, {
          status: 'interrupted', finishedAt: this.clock.now(), errorMsg: 'app restarted',
        });
        this.emitEvent({ type: 'changed', scheduleId: id });
      }
      throw error;
    }
  }

  // ---------- CRUD ----------

  async list(filter?: ListFilter): Promise<Schedule[]> {
    return (await this.storage.list(filter)).filter((schedule) => schedule.source !== 'bot');
  }

  async get(id: string): Promise<Schedule | null> {
    const schedule = await this.storage.get(id);
    return schedule?.source === 'bot' ? null : schedule;
  }

  async listRuns(scheduleId: string, limit?: number): Promise<ScheduleRun[]> {
    if ((await this.storage.get(scheduleId))?.source === 'bot')
      throw new Error(`Schedule not found: ${scheduleId}`);
    return this.storage.listRuns(scheduleId, limit);
  }

  /**
   * 删除单条历史 run 记录。
   * - 找不到 → throw 'Schedule run not found'（与其他 NOT_FOUND 路径文案统一）
   * - running 状态的 run 不该删（fireOne 后续 updateRun 会找不到行）—— 调用前应过滤；
   *   storage 层已经 delete 之后才发现的话只 warn 兜底。
   * - 成功 → emit 'changed'，订阅 useRuns 的 UI 自动刷新。
   */
  async deleteRun(runId: string): Promise<void> {
    const target = await this.storage.deleteRun(runId, { excludeBotSchedules: true });
    if (!target) throw new Error(`Schedule run not found: ${runId}`);
    if (target.status === 'running') {
      this.logger?.warn?.('deleteRun removed a running row', { runId, scheduleId: target.scheduleId });
    }
    this.emitEvent({ type: 'changed', scheduleId: target.scheduleId });
  }

  async create(input: CreateScheduleInput): Promise<Schedule> {
    return this.createSchedule(input);
  }

  async restoreMovedSchedule(
    input: CreateScheduleInput,
    move: { id: string; paused: boolean; pendingFireAt?: number },
  ): Promise<Schedule> {
    if (!input.targetSessionId) throw new Error('Invalid moved schedule target');
    // 与 create 同一条尺子：代次在入口处取样，早于 storage.get 的等待。搬家期间
    // stop() 换代时，续体不得按新代次插回这一行并拉起执行体（r23 同族漏点）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(move.id, async () => {
      const existing = await this.storage.get(move.id);
      if (!existing) return this.createSchedule(input, move, generation);
      if (existing.targetSessionId !== input.targetSessionId || existing.source === 'bot') {
        throw new Error('Invalid moved schedule identity');
      }
      return existing;
    });
  }

  private async createSchedule(
    input: CreateScheduleInput,
    move?: Parameters<Scheduler['restoreMovedSchedule']>[1],
    // 代次默认在**本函数入口**取，早于下面的每一条 await：校验等待期间宿主可能
    // stop() 换代，那时再取已是新代次，这段续体会通过代次校验、回表并拉起一个
    // 没人再扫的执行体（codex r23 P2；与 r18 的 create 落点、r20 的 update 拆除
    // 等待同一把尺子）。搬家入口另需在 storage.get 之前取样，见 restoreMovedSchedule。
    generation = this.lifecycleGeneration,
  ): Promise<Schedule> {
    if ((input as Partial<Schedule>).source === 'bot') throw new Error('invalid schedule source');
    if (input.primaryHostKey !== undefined && (typeof input.primaryHostKey !== 'string' ||
        !/^(?:public|local|org\.[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?)\/[a-z0-9][a-z0-9-]{0,31}$/.test(input.primaryHostKey))) {
      throw new Error('Invalid plugin primary host key');
    }
    // Older mobile clients only carry the Contacts draft's name and prompt back to the computer.
    const prompt = input.prompt;
    if (input.primaryHostKey === undefined && (input.executionMode ?? 'agent') === 'agent' &&
        prompt?.startsWith('整理我的通讯录（cindy-contacts 插件）。') &&
        ['maintenance', 'begin', 'run_id'].every(part => prompt.includes(part)) &&
        !prompt.includes('不要传 namespace')) {
      const namespace = prompt.match(/namespace 传「([a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?)」。$/)?.[1];
      if (namespace || !prompt.includes('namespace 传「')) {
        const channel = !namespace ? 'public' : namespace === 'local' ? 'local' : 'org.' + namespace;
        input = { ...input, primaryHostKey: channel + '/cindy-contacts' };
      }
    }
    input = this.normalizeManagedWorkingDir(input);
    const now = this.clock.now();
    const id = move?.id ?? this.generateId();
    const manual = input.manual ?? false;
    // intervalMs 只决定下一次何时触发，不会让 cronExpr / timezone 变成可跳过的
    // 元数据。否则用户能先持久化一个坏表达式，等未来清掉 intervalMs 时才在调度
    // 路径报错。此处纯校验，不影响 interval 的 now + N 首次触发语义。
    nextCronOrMonthlyFire(input.cronExpr, now, input.timezone);
    // 首次 nextFireAt：
    //   - manual → undefined（永不自动 fire）
    //   - intervalMs 设了 → createdAt + intervalMs（让"每 N 分钟"有 N 分钟暖场期）
    //   - 其它 → 第一个壁钟 cron 槽位
    let firstFireAt: number | undefined;
    if (!manual) {
      const pendingFireAt = input.recurring ? undefined : move?.pendingFireAt;
      firstFireAt = pendingFireAt ?? (
        input.intervalMs !== undefined
          ? now + input.intervalMs
          : nextCronOrMonthlyFire(input.cronExpr, now, input.timezone));
    }
    // 未显式传 workspaceKind 时按目标推断:非 heartbeat、不开 worktree、也没给
    // workingDir → 视为对话任务(runner 分配 app 管理的工作区,会话归入"对话"分组)。
    // MCP / 对话路径创建的任务通常不带 workspaceKind,此前一律落成 'project'
    // 却没有目录,UI 归组与 fire 行为都不自洽。
    const inferredWorkspaceKind: Schedule['workspaceKind'] =
      input.workspaceKind ??
      (!input.targetSessionId && !input.useWorktree && !(input.workingDir ?? '').trim()
        ? 'dialogue'
        : 'project');
    const status = move?.paused ? 'paused' : hasExpired(input, now) ? 'expired' : 'active';
    const schedule: Schedule = {
      ...input,
      id,
      // Script callers may omit prompt. Agent-mode validation below still requires text.
      prompt: prompt ?? '',
      prTrigger: input.prTrigger ? normalizePrTrigger(input.prTrigger) : input.prTrigger,
      webhookTrigger: normalizeWebhookTrigger(input.webhookTrigger, undefined, this.generateId),
      workspaceKind: inferredWorkspaceKind,
      // null(JSON 边界的"清空"表达)归一成 undefined,Schedule 内存形态只有两态
      preRunHook: input.preRunHook ?? undefined,
      preRunPlugin: this.resolveNewPreRunPlugin(normalizePreRunPlugin(input.preRunPlugin) ?? undefined),
      groupDelivery: normalizeScheduleGroupDelivery(input.groupDelivery) ?? undefined,
      agentDeviceId: input.agentDeviceId ?? undefined,
      modelGroup: normalizeScheduleModelGroup(input.modelGroup),
      executionMode: input.executionMode ?? 'agent',
      lifecycle: normalizeScheduleLifecycle(input.lifecycle),
      residentConfig: normalizeScheduleResidentConfig(input.residentConfig) ?? null,
      scriptConfig: normalizeScriptConfig(input.scriptConfig),
      manual,
      persistentSession: input.persistentSession ?? false,
      // A missing choice may be a reminder, even when a pre-run hook gates delivery.
      // Only a caller that knows this is a check may opt into quiet reporting.
      silentWhenIdle: input.silentWhenIdle ?? false,
      expireAt: normalizeExpireAt(input.expireAt),
      status,
      createdAt: now,
      updatedAt: now,
      nextFireAt: status === 'active' ? beforeDeadline(input, firstFireAt) : undefined,
    };
    validateScheduleExecutionShape(schedule, {
      checkAgentPrompt: true,
      residentSupported: typeof this.runner.ensureResidentExecutor === 'function',
      residentReleaseSupported: typeof this.runner.releaseResidentExecutor === 'function',
    });
    if (schedule.targetSessionId) {
      await this.validateTargetSession?.(schedule.targetSessionId, 'create', schedule);
    }
    this.assertScheduleAvailable?.(schedule);
    await this.validateModelSelection?.(schedule);
    // 插入在「发起」时的生命周期里成立;返回时若 stop() 已换代,这段续体不得回表
    // 也不得拉起——清理后启动的执行体没人再扫(codex r18 P1 同族落点)。
    const inserted = await this.storage.insert(schedule);
    this.schedulesWithKnownCleanCheck.add(id);
    if (this.outlivedSchedulerGeneration(generation, 'create', id)) return inserted;
    if (inserted.status === 'active') {
      this.activeSchedules.set(id, inserted);
      if (inserted.lifecycle === 'resident' && this.canManageAutomaticSchedule?.(inserted) !== false) {
        // 启用即拉起（spec「新建、启用与启动恢复时保证已启动」）；失败只记日志，
        // 不阻断创建。无保活资格的实例不拉起（spec 同章，review P1-3）。等待期
        // 按 startTimeoutMs 预算，不占 eventHardCapMs（review r2 P2-4 的同类
        // 落点：create，review r3 P1-A 一并指出）。
        void this.ensureResidentExecutorQuiet(inserted, {
          budgetMs: resolveResidentConfig(inserted.residentConfig).startTimeoutMs,
        });
      }
    }
    this.emitScheduleChanged(id, inserted);
    return inserted;
  }

  async update(id: string, patch: UpdateScheduleInput, expected?: ScheduleMutationGuard): Promise<Schedule> {
    // 代次在**入队前**取：serializeScheduleMutation 会把这次编辑排在别的 CRUD 之后，
    // 排队期间 stop() 换代时，队内再取到的已是新代次，写库后照样回表拉起
    // （codex r23 P2：队列等待也是一条发起等待）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(id, () =>
      this.updateUnlocked(id, patch, expected, { originGeneration: generation }));
  }

  /**
   * 在同一条 per-schedule 串行边界内读取最新任务、异步生成 patch 并更新。
   * 供 patch 依赖当前持久化值的调用方使用，避免锁外快照覆盖并发写入。
   */
  async updateFromCurrent(
    id: string,
    buildPatch: (current: Schedule) => Promise<UpdateScheduleInput>,
    expected?: ScheduleMutationGuard,
  ): Promise<Schedule> {
    // 同上：入队前取代次，排队与 patch 生成期间换代都不能当成新发起（codex r23 P2）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(id, async () => {
      const current = await this.get(id);
      if (!current) throw new Error(`Schedule not found: ${id}`);
      assertScheduleMutationGuard(expected, current);
      return this.updateUnlocked(id, await buildPatch(current), expected, { originGeneration: generation });
    });
  }

  private resolveNewPreRunPlugin(plugin: PreRunPluginConfig | undefined): PreRunPluginConfig | undefined {
    if (!plugin) return undefined;
    if (!this.resolvePreRunPlugin) throw new Error('Plugin pre-run checks are not available');
    return { ...plugin, pluginId: this.resolvePreRunPlugin(plugin.pluginId) };
  }

  /** 拆除后回滚（review r2 P2-2 / r4 Codex P2-D / r7 Codex P2）：行仍在库里且
   * active 时把缓存行放回调度表；已放掉执行体的还要按行上配置补拉。在飞拉起
   * 或持有已在册时不重复拉起——回滚 catch 串联（递归轮自身写库拒绝已回滚、
   * 外轮再回滚）时不会二次调钩子。 */
  // shouldEnsure 传 boolean | undefined（undefined 视为不拉起）：updateUnlocked
  // 的调用点把 internal?.residentReleased 与 residentImpacted 相或，desktop/
  // mobile / host 的严格 tsconfig 不接受 boolean | undefined 实参（review r9 CI）。
  private rollbackResidentTeardown(row: Schedule, now: number, shouldEnsure?: boolean): void {
    if (row.status === 'active' && !this.activeSchedules.has(row.id)) {
      this.activeSchedules.set(row.id, this.keepInvalidScheduleQuarantined(row, now));
    }
    if (
      shouldEnsure && row.lifecycle === 'resident' && row.status === 'active' &&
      this.canManageAutomaticSchedule?.(row) !== false &&
      !this.residentExecutorHolders.has(row.id)
    ) {
      if (!this.hasResidentEnsure(row.id)) {
        void this.ensureResidentExecutorQuiet(row, {
          budgetMs: resolveResidentConfig(row.residentConfig).startTimeoutMs,
        });
      }
    }
  }

  private async updateUnlocked(
    id: string,
    patch: UpdateScheduleInput,
    expected?: ScheduleMutationGuard,
    internal?: { residentReleased?: boolean; originGeneration?: number },
  ): Promise<Schedule> {
    if ((patch as Partial<Schedule>).source === 'bot') throw new Error('invalid schedule source');
    // 生命周期代次必须在**发起**这次编辑时取，且必须早于本函数里的任何 await
    // （含拆除阶段的 abortInflightAndWait / releaseResidentExecutorQuiet）：等待期间
    // 宿主可能 stop() 换代（切账号 / 重启），那时取到的已经是换代后的代次，这一段
    // 续体会通过代次校验，回表并拉起一个没人再扫的执行体。（codex r20 P1；与过期
    // 写入「Codex P1 on #11577」、resume「r17 P1」同一把尺子。）公开入口在入队前
    // 取代次并透传（originGeneration），排队等待同属发起等待（codex r23 P2）。
    // 递归重试轮继承外层发起时的代次（originGeneration），否则重试轮自己「发起」于
    // 换代之后，门卫会判绿并照常回表拉起。
    const generation = internal?.originGeneration ?? this.lifecycleGeneration;
    patch = this.normalizeManagedWorkingDir(patch);
    // patch 显式给了真实 workingDir 而未指明 workspaceKind 时,同步翻成 project
    // (与 create 的推断对称)—— 否则 dialogue 任务被改了目录后仍是 dialogue,
    // 下次 fire 会忽略新目录、照走管理工作区分配,显式设置被静默丢弃。
    // (managed 目录已在上面被归一清掉,走不到这里。)
    if (
      patch.workspaceKind === undefined &&
      typeof patch.workingDir === 'string' &&
      patch.workingDir.trim() !== ''
    ) {
      patch = { ...patch, workspaceKind: 'project' };
    }
    const now = this.clock.now();
    const updates = { ...patch, updatedAt: now } as Partial<Schedule>;
    if (patch.prTrigger) updates.prTrigger = normalizePrTrigger(patch.prTrigger);
    const expiryChanged = Object.prototype.hasOwnProperty.call(patch, 'expireAt');
    if (expiryChanged) updates.expireAt = normalizeExpireAt(patch.expireAt);
    if (Object.prototype.hasOwnProperty.call(patch, 'scriptConfig')) {
      updates.scriptConfig = normalizeScriptConfig(patch.scriptConfig);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lifecycle')) {
      updates.lifecycle = normalizeScheduleLifecycle(patch.lifecycle);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'residentConfig')) {
      // 带 key 的 undefined/null（JSON 边界"清空"）→ null 列；非法值直接拒绝。
      updates.residentConfig = normalizeScheduleResidentConfig(patch.residentConfig) ?? null;
    }
    // preRunHook 显式传 null(JSON 边界的"清空"表达)→ 归一成 undefined,
    // 但保留 key(storage patch 按 hasOwnProperty 判定,key 在且 undefined = 双列清 NULL)。
    if (Object.prototype.hasOwnProperty.call(patch, 'preRunHook') && patch.preRunHook === null) {
      updates.preRunHook = undefined;
    }
    const existing = await this.get(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    if (Object.prototype.hasOwnProperty.call(patch, 'primaryHostKey') && patch.primaryHostKey !== existing.primaryHostKey) {
      throw new Error('The automation binding cannot be changed');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'webhookTrigger')) {
      updates.webhookTrigger = normalizeWebhookTrigger(patch.webhookTrigger, existing.webhookTrigger, this.generateId);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'preRunPlugin')) {
      const next = normalizePreRunPlugin(patch.preRunPlugin) ?? undefined;
      // 只在换了插件时校验:插件后来被停用,用户仍能改出错处理或别的字段。
      updates.preRunPlugin = next && next.pluginId !== existing.preRunPlugin?.pluginId
        ? this.resolveNewPreRunPlugin(next)
        : next;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'groupDelivery')) {
      updates.groupDelivery = normalizeScheduleGroupDelivery(patch.groupDelivery) ?? undefined;
    }
    assertScheduleMutationGuard(expected, existing);
    // Old clients can rename an automation without losing its route. A model edit,
    // however, must carry the location once one has been explicitly selected.
    if (existing.modelAgentDeviceId !== undefined && patch.modelAgentDeviceId === undefined &&
      !Object.prototype.hasOwnProperty.call(patch, 'modelAgentDeviceId') &&
      (['agentKind', 'modelAgentKind', 'model', 'providerId', 'agentDeviceId'] as const).some(
        (key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== existing[key],
      )) throw new Error('Editing this scheduled model route requires a newer client');
    // Agent-only quiet reporting does not apply when changing to script mode.
    // Keep explicit invalid combinations subject to the existing validation.
    if (patch.executionMode === 'script' && existing.executionMode !== 'script'
      && patch.silentWhenIdle === undefined) {
      updates.silentWhenIdle = false;
    }
    // 换引擎(agentKind 变了)时,上一引擎的 model / providerId / effort 是另一套模型
    // 目录里的路由,对新引擎没有意义,patch 没显式给就丢弃(带 key 的 undefined →
    // storage 清列 NULL),让任务回到新引擎的默认路由。否则陈旧路由会被原样带过去:
    // fire 时路由守卫对「没有任何来源提供该模型」的组合放行,runner 再把绑定会话的
    // 凭证/模型切到这条跑不通的路由上,每轮都以上游拒绝失败,会话 meta 也被写坏
    // (伙伴接管期用 Codex 模型钉过的任务改回 Claude Code 后即复现)。
    // 显式给了(含带 key 的 undefined)按调用方意图,不覆盖。fastMode 同属完整运行路由
    // (harness + provider + model + effort + fastMode),旧引擎的 Fast 开关同样不该
    // 潜伏到下一次切回 Codex/Pi 时复活(codex review),未显式给则关掉。
    if (patch.agentKind !== undefined && patch.agentKind !== existing.agentKind) {
      for (const key of ['model', 'providerId', 'effort'] as const) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) updates[key] = undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(patch, 'fastMode')) updates.fastMode = false;
    }
    // 模型组：显式给了按调用方意图(空 = 去掉模式)。改了具体模型或运行位置却没提模式的调用方(旧版手机端、
    // 只认识具体模型的工具)选的是一个具体来源，沿用旧模式会让新选的来源永远不生效，所以一并去掉模式；
    // 原样回传不算改。modelAgentDeviceId 的 '' (本机)与不设(跟着任务)意思不同，不合并。
    if (Object.prototype.hasOwnProperty.call(patch, 'modelGroup')) {
      updates.modelGroup = normalizeScheduleModelGroup(patch.modelGroup);
    } else if (existing.modelGroup && (
      (['agentKind', 'modelAgentKind', 'model', 'providerId', 'agentDeviceId'] as const).some((key) =>
        Object.prototype.hasOwnProperty.call(patch, key) &&
        (patch[key] || undefined) !== (existing[key] || undefined))
      || (Object.prototype.hasOwnProperty.call(patch, 'modelAgentDeviceId') &&
        (patch.modelAgentDeviceId ?? undefined) !== (existing.modelAgentDeviceId ?? undefined)))) {
      updates.modelGroup = undefined;
    }
    // 运行位置与来源/模型成对:来源属于那台电脑的目录。改了路由却没带运行位置的
    // 调用方(旧版手机端 / 旧版桌面远程编辑不认识这个字段)选的是本机目录,
    // 沿用旧位置会把本机来源派到另一台电脑上,所以回到本机。路由原样回传不算改。
    if (
      !Object.prototype.hasOwnProperty.call(patch, 'agentDeviceId') &&
      (['agentKind', 'modelAgentKind', 'model', 'providerId'] as const).some((key) =>
        Object.prototype.hasOwnProperty.call(patch, key) &&
        (patch[key] || undefined) !== (existing[key] || undefined))
    ) {
      updates.agentDeviceId = undefined;
    } else if ((patch as { agentDeviceId?: string | null }).agentDeviceId === null) {
      updates.agentDeviceId = undefined;
    }
    // A fresh ACP task needs an explicit startup route. Binding it to an existing
    // task without selecting a model should follow that task's current route.
    const routeFields = ['modelAgentKind', 'model', 'providerId', 'effort', 'fastMode',
      'modelAgentDeviceId', 'agentDeviceId', 'modelGroup'] as const;
    if (existing.modelAgentKind === 'acp' && !existing.targetSessionId && !existing.persistentSession
      && patch.targetSessionId && !patch.persistentSession
      && !routeFields.some(key => Object.prototype.hasOwnProperty.call(patch, key))
      && (patch.agentKind === undefined || patch.agentKind === existing.agentKind)) {
      for (const key of routeFields) updates[key] = undefined;
      updates.fastMode = false;
    }
    const candidate: Schedule = { ...existing, ...updates };
    validateScheduleExecutionShape(
      candidate,
      {
        checkAgentPrompt:
          Object.prototype.hasOwnProperty.call(patch, 'executionMode') ||
          Object.prototype.hasOwnProperty.call(patch, 'prompt'),
        // 只在「进入 resident」时判：已经是 resident 的行（比如降级后的旧库）仍可
        // 改名/改 cadence/切回一次性，不因宿主缺钩子而锁死编辑。
        residentSupported:
          typeof this.runner.ensureResidentExecutor === 'function' || existing.lifecycle === 'resident',
        residentReleaseSupported:
          typeof this.runner.releaseResidentExecutor === 'function' || existing.lifecycle === 'resident',
      },
    );
    if (candidate.targetSessionId) {
      await this.validateTargetSession?.(candidate.targetSessionId, 'update', candidate);
    }
    this.assertScheduleAvailable?.(candidate);
    await this.validateModelSelection?.(candidate, existing);
    // 到期但尚未执行的 Once 可以通过修改截止时间恢复；已经消费的 Once 保持终态。
    // 改成循环任务也可恢复。状态恢复集中在引擎层，让各调用方共享相同语义。
    const shouldReactivateExpired =
      existing.status === 'expired' && !candidate.manual && !hasExpired(candidate, now) &&
      (candidate.recurring || (expiryChanged && existing.expireAt !== undefined && existing.lastFiredAt === undefined));
    if (shouldReactivateExpired) {
      updates.status = 'active';
    }
    // cronExpr 即使暂时被 intervalMs 覆盖，也会在调用方显式清除 interval 后重新
    // 成为调度依据。不能让一次 interval 模式更新把畸形 cron 持久化，留到以后才
    // 在重排或启动时爆炸；timezone 变更同样需要验证现有表达式在新时区可解析。
    const intervalKeyPresent = Object.prototype.hasOwnProperty.call(patch, 'intervalMs');
    if (
      patch.cronExpr !== undefined ||
      patch.timezone !== undefined ||
      patch.manual === false ||
      intervalKeyPresent ||
      shouldReactivateExpired
    ) {
      nextCronOrMonthlyFire(candidate.cronExpr, now, candidate.timezone);
    }
    // manual / intervalMs / cronExpr / timezone 任一变化，或 expired 恢复 active 时，
    // 都要重算 nextFireAt：
    //   - manual:true  → 强制清空 nextFireAt（不再自动 fire）
    //   - manual:false 且 触发字段变 → 按新表达式重算（intervalMs 优先于 cron）
    //   - manual:false 且 触发字段没动 → nextFireAt 保留（避免 update 副作用）
    // intervalMs 按「key 是否在场」判定而不是「值是否 undefined」：显式清空
    // （key 在、值 undefined）同样是触发字段变化，必须重算回 cron 槽位。
    const needsRecompute =
      (expiryChanged && existing.nextFireAt === undefined && !this.inflightByschedule.has(id)) ||
      patch.cronExpr !== undefined ||
      patch.timezone !== undefined ||
      patch.manual !== undefined ||
      intervalKeyPresent ||
      shouldReactivateExpired;
    let recomputeFromTo: { from: number | undefined; to: number | undefined } | null = null;
    if (needsRecompute) {
      // intervalMs 遵循真 partial 契约：**patch 没带 key 就不动**。
      //
      // 历史上这里曾在「patch 带 cronExpr 但没带 intervalMs」时隐式清空 intervalMs——
      // 那是 MCP 工具 schema 还不暴露 intervalMs 时代的权宜（不清的话旧 intervalMs
      // 永远获胜，改 cron 形同虚设）。intervalMs 对所有调用方开放后，这个隐式清空
      // 反过来成了静默事故源：调用方只更新 prompt + cronExpr（cadence 展示对齐的
      // 常见形态）就把 interval 任务打回 cron 槽位语义（2026-07-29 #211 心跳实测
      // 中招），所有调用方被迫记住「改 prompt 必须把 intervalMs 一起带上」。
      //
      // 现在清空只有一种表达：**显式带 key 且值为 undefined**（JSON 边界写 null，
      // 由 MCP 工具层翻译成带 key 的 undefined），与 GUI 表单「恒带 key」的既有
      // 行为一致。interval 任务只改 cronExpr 时，interval 语义保持权威（cron 仅作
      // 展示），nextFireAt 按 now + intervalMs 重新起算。仍然刻意**不做**「按形态
      // 推导 interval」：cron 就是 cron，与 create()（不推导）对称。
      const merged: Schedule = { ...existing, ...updates };
      if (merged.manual) {
        updates.nextFireAt = undefined;
      } else if (
        patch.cronExpr !== undefined ||
        patch.timezone !== undefined ||
        patch.manual === false ||
        intervalKeyPresent ||
        shouldReactivateExpired || expiryChanged
      ) {
        // intervalMs 模式：把"修改"视作冷启动，从 now 起新一轮 N 倒计时。
        // cron 模式：照旧从 now 找下一个壁钟槽位。
        updates.nextFireAt =
          merged.intervalMs !== undefined
            ? now + merged.intervalMs
            : nextCronOrMonthlyFire(merged.cronExpr, now, merged.timezone);
      }
      recomputeFromTo = { from: existing.nextFireAt, to: updates.nextFireAt };
    }
    const nextSchedule = { ...existing, ...updates };
    if (needsRecompute || expiryChanged) {
      updates.nextFireAt = beforeDeadline(nextSchedule, nextSchedule.nextFireAt);
    }
    if (nextSchedule.status === 'expired' || hasExpired(nextSchedule, now)) {
      updates.nextFireAt = undefined;
      if (nextSchedule.status === 'active') updates.status = 'expired';
    }
    // 持续运行：命令、工作目录或阈值任一变化（或退出持续运行）都让在保执行体
    // 失效 —— 落库前先中止在飞投递并放掉旧执行体（spec「修改与配置变更」）；
    // 放掉失败不阻断保存，残留执行体由监督器心跳超时兜底（变更 3）。
    const residentImpacted =
      existing.lifecycle === 'resident' &&
      !residentExecutorIdentityEquals(existing, nextSchedule);
    if (residentImpacted) {
      // 摘出调度表必须最先做：abortInflightAndWait 最长等 5s，摘出晚了 tick 的
      // claimDueFire 仍能用旧快照认领并放行（review r2 P2-2）。
      this.activeSchedules.delete(id);
      // 拆除栅栏：放掉等待与落库期间行在库里还是 active，reload 回表会让下个
      // tick 重新认领旧版（review r3 Codex P2）。重试轮递归沿用同一栅栏
      // （深度 +1）；出口收敛到下方成功出口与 finally 兜底（review r4）。
      this.enterResidentTeardownFence(id);
      // 先中止在飞 ensure 再放掉：迟到的拉起不得复活旧执行体（review P2-1）。
      this.abortResidentEnsure(id);
      await this.abortInflightAndWait(id, new Set());
      await this.releaseResidentExecutorQuiet(existing);
    }
    let updated: Schedule | null | undefined;
    // 落库后复核出的「并发定义漂移」（review r28 Codex P2）：写入成功但返回行的
    // 执行体身份已经不等于本次读到的行——这只能来自别的实例在本次读与写之间改掉
    // 了定义（我们的 patch 若有意改定义，residentImpacted 已为 true）。漂移同样要
    // 走拆除收口，所以它和 residentImpacted 一起并入下面两处判断。
    let residentDrifted = false;
    try {
      try {
        updated = await this.storage.update(id, updates, existing);
      } catch (err) {
        // 摘出后写库失败：把旧行放回调度表，否则该任务最长 30s 无执行体也无调度
        // （review r2 P2-2）。已放掉的还要按旧配置补拉执行体——回滚的是「这次
        // 编辑」，不是「已放掉」这个事实（review r4 Codex P2-D）。统一走
        // rollbackResidentTeardown（review r7 Codex P2）。
        if (!this.outlivedSchedulerGeneration(generation, 'update-rollback', id)) {
          this.rollbackResidentTeardown(existing, now, residentImpacted || internal?.residentReleased);
        }
        throw err;
      }
      // Do not reuse scheduling or validation decisions after a concurrent write.
      // A deleted row or stale approval guard is rejected by the fresh read.
      if (!updated) {
        // 重试轮递归：守卫 throw 会穿过外层 finally 退栅栏（review r4）；栅栏
        // 深度让内外两轮安全共用同一栅栏。
        // 递归轮在自身写库之前抛出（fresh read 守卫不匹配 / 校验拒绝 / 行已删）
        // 不经过它自己的写库 catch：外轮已摘表放掉执行体，这里若行仍在库里且
        // active 就按回滚语义恢复缓存行与执行体；行已删则保持收尾态
        // （review r7 Codex P2）。递归轮自身的写库拒绝已由它自己的 catch 回滚，
        // rollbackResidentTeardown 靠持有/在飞拉起在册检查去重，不会二次调钩子。
        try {
          return await this.updateUnlocked(id, patch, expected, {
            residentReleased: (internal?.residentReleased ?? false) || residentImpacted,
            originGeneration: generation,
          });
        } catch (retryErr) {
          const fresh = await this.get(id);
          if (fresh && !this.outlivedSchedulerGeneration(generation, 'update-retry-rollback', id)) {
            this.rollbackResidentTeardown(fresh, now, (internal?.residentReleased ?? false) || residentImpacted);
          }
          throw retryErr;
        }
      }
      // 落库成功但已换代：行留在库里，由下一段生命周期启动时的读恢复；本段不得
      // 回表、不得拉起（codex r18 P1）。
      if (this.outlivedSchedulerGeneration(generation, 'update', id)) return updated;
      // 落库后按**返回行**复核执行体身份（review r28 Codex P2）：storage.update 的
      // CAS 只覆盖排期字段，lifecycle / residentConfig / scriptConfig 不在其中——另一个
      // 实例可能在本次读与写之间改掉持续运行定义，本次元数据编辑照样成功并返回对方
      // 那一版。只比「读到的行 vs 想写的行」看不见这种漂移：residentImpacted 保持
      // false，于是既不放掉也不按新定义补拉，执行体留在旧配置上，而库里已是新定义。
      // 行在本次读之前就是 resident 才有本实例的执行体要收，所以判据挂在
      // existing.lifecycle 上；「本次才变成 resident」由下方补拉条件
      // (existing.lifecycle !== 'resident') 覆盖，不重复收一次不存在的执行体。
      residentDrifted =
        !residentImpacted &&
        existing.lifecycle === 'resident' &&
        !residentExecutorIdentityEquals(existing, updated);
      if (residentDrifted) {
        // 与落库前拆除同一把尺子，只是顺序相反：行已按新定义落库，此刻要收的是
        // 旧执行体。摘表与栅栏同上——收回期间不得被 tick 用旧快照认领。
        this.activeSchedules.delete(id);
        this.enterResidentTeardownFence(id);
        this.abortResidentEnsure(id);
        await this.abortInflightAndWait(id, new Set());
        await this.releaseResidentExecutorQuiet(existing);
      }
      this.refreshAutomaticDispatchSchedules(updated);
      if (updated.status === 'active') {
        this.activeSchedules.set(id, this.keepInvalidScheduleQuarantined(updated, now));
      } else {
        this.invalidScheduleIds.delete(id);
        this.activeSchedules.delete(id);
        // 编辑把截止时间改进过去 → 直接 expired：同样按过期出口收口（review r2 P2-3）。
        this.retireResident(updated);
      }
      // 落库已定、缓存已对齐：解除拆除栅栏（成功出口；finally 里的再退是无害的
      // 空操作）。
      this.exitResidentTeardownFence(id);
    } finally {
      // 一切抛出路径（守卫不匹配、新增 await 路径）统一兜底退栅栏，不再逐出口
      // 手写（review r4 Greptile P1-A / Codex P2-E）。
      this.exitResidentTeardownFence(id);
    }
    if (
      updated.status === 'active' && updated.lifecycle === 'resident' &&
      this.canManageAutomaticSchedule?.(updated) !== false &&
      (residentImpacted || residentDrifted || internal?.residentReleased ||
        existing.lifecycle !== 'resident' || existing.status !== 'active')
    ) {
      // 启用/恢复/配置变更后按新配置拉起（spec「修改与配置变更」「生命周期」）；
      // 未触及这些的普通编辑不重新拉起，避免重启抖动；非归属实例不拉起
      // （review P1-3）；重试轮按「本轮已放掉过」无条件补拉（review P2-4）。
      // 用户操作点等待期按 startTimeoutMs 预算，不占 eventHardCapMs（review P2-1）。
      // 递归成功轮的外层栅栏还压着，放掉登记的执行体注册不查栅栏——这里按的
      // 是刚落库的新配置，不是孤儿场景（review r4 Codex P2-C，扼流收口在
      // 派发路径的 claim→persist 复查，见 fireOneInner）。
      await this.ensureResidentExecutorQuiet(updated, {
        budgetMs: resolveResidentConfig(updated.residentConfig).startTimeoutMs,
      });
    }
    // 用户的编辑只要动到排期字段(排期、cron / interval / 时区 / 截止时间 /
    // recurring / manual / status / lastFiredAt),这一版就不再是任何一次补排写下的
    // 排期 —— 作废该任务名下的签发收据:用户把 cadence 改走再改回原表达式时,行里的
    // CAS 身份与 nextFireAt 会重新等于旧收据(ABA),不动作废就会把用户那一版误认成
    // 退役写入接管掉,静默跳过用户选中的槽位(Codex P1 on #12087 第六、十轮复评)。
    // 只改 name / prompt 等元数据时排期原样保留,收据继续有效。
    if (replanWriteIdentity(updated) !== replanWriteIdentity(existing)) {
      this.invalidateReplanWriteReceipts(id);
    }
    // DEBUG: 帮排查"编辑后 pending fire 没刷新"问题；只在触发字段变更时打。
    // 看 dev 日志能直接确认 nextFireAt 是否被引擎正确重排。
    if (recomputeFromTo) {
      this.logger?.info?.('scheduler: update recomputed nextFireAt', {
        scheduleId: id,
        from: recomputeFromTo.from,
        to: recomputeFromTo.to,
        fromIso: recomputeFromTo.from ? new Date(recomputeFromTo.from).toISOString() : null,
        toIso: recomputeFromTo.to ? new Date(recomputeFromTo.to).toISOString() : null,
      });
    }
    if (this.consecutiveDeferrals.delete(id)) this.emitRuntimeState();
    this.emitScheduleChanged(id, existing, updated);
    return updated;
  }

  private recordDeferral(
    scheduleId: string,
    runId: string,
    finishedAt: number,
    baseRetryMs: number,
    deferReason?: string,
  ): { retryMs: number; count: number } {
    const prev = this.consecutiveDeferrals.get(scheduleId);
    const count = (prev?.count ?? 0) + 1;
    const firstAt = prev?.firstAt ?? finishedAt;
    this.consecutiveDeferrals.set(scheduleId, { count, firstAt, lastReason: deferReason });
    const retryMs = computeDeferredRetryMs(baseRetryMs, count);
    if (count === DEFER_WARN_FIRST_COUNT || (count > DEFER_WARN_FIRST_COUNT && count % DEFER_WARN_EVERY_COUNT === 0)) {
      this.logger?.warn?.('schedule repeatedly deferred without running', {
        scheduleId,
        runId,
        consecutiveDeferrals: count,
        deferredForMs: Math.max(0, finishedAt - firstAt),
        ...(deferReason ? { deferReason } : {}),
        nextRetryMs: retryMs,
      });
    }
    return { retryMs, count };
  }

  async pause(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<Schedule> {
    return this.serializeScheduleMutation(id, () => this.pauseUnlocked(id, opts));
  }

  private async pauseUnlocked(
    id: string,
    opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true },
  ): Promise<Schedule> {
    const schedule = await this.storage.get(id);
    if (!schedule || (schedule.source === 'bot' && !opts?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    // Admission is checked first; the decision is then written before anything is
    // cancelled, so a busy database or a failed write stops no run.
    this.assertMutationAdmitted?.();
    const updated = await this.persistPaused(id);
    // Durable from here: settling the cancelled runs must not depend on whether
    // this caller is still connected.
    this.noteMutationCommitted?.();
    // 先中断这条 schedule 名下所有 in-flight run。pause 语义 = 立刻停 + 不再触发,
    // in-flight 跑完才算停就跟用户预期不符(且老行为还会更新 lastFinishedAt 把 schedule
    // 数据弄脏)。abort 触发后 fireOne 的 wasAborted 分支会自己把 run 标 'aborted'。
    // exemptRunId(s):调用方自己所在的 run(agent 或插件代调在任务内 pause 自己的 schedule)不 abort,
    // 让它自然跑完 —— 语义与豁免理由见 abortInflightAndWait。
    // 持续运行拆除栅栏：先中止在飞的拉起（含 create/编辑刚发出的静默 ensure），
    // 迟到的拉起不得在暂停后启动执行体——暂停后的任务不在 activeSchedules，
    // stop() 扫不到，孤儿执行体只能靠心跳超时兜底（review r2 P1-1）。
    //
    // 与上游「先落库、后撤销」合并后的口径：`persistPaused` 已经摘掉调度表并
    // 广播，写库失败/连接断开时根本还没撤销任何运行，计划与在跑 run 都保持原状，
    // 最小代价重试即可——原先「拆除后写库失败再回滚补拉」（review r6 Codex P2）
    // 因此整体作废，栅栏只需守「落库成功之后、放掉完成之前」这一段。
    // 出口收敛到成功出口与 finally 兜底，不再逐 catch 手写（review r4）。
    // 拆除目标以**落库后**的行为准（review r26 Codex P2）：persistPaused 之前
    // 读到的快照可能已被另一实例把 lifecycle 从 oneshot 改成 resident，拿旧快照
    // 判断会跳过栅栏与放掉，让那次并发更新拉起的执行体在暂停之后继续挂着——
    // 行已 paused 且不在调度表，stop() 也扫不到。持久化行才是这次暂停真正要拆的
    // 对象，放掉钩子同样按它派发。
    const fenced = updated.lifecycle === 'resident';
    if (fenced) {
      this.enterResidentTeardownFence(id);
      this.abortResidentEnsure(id);
    }
    try {
      await this.abortInflightAndWait(id, collectExemptRunIds(opts));
      // 停用放掉执行体（spec「停用与恢复」）；放不掉的由监督器兜底。
      if (fenced) await this.releaseResidentExecutorQuiet(updated);
      return updated;
    } finally {
      // 取消/放掉路径抛出时统一兜底退栅栏（review r4，同 update）。
      // 此时行已落库 paused：不再恢复缓存行，也不再补拉执行体。
      if (fenced) this.exitResidentTeardownFence(id);
    }
  }

  /**
   * Persist `paused` together with its bookkeeping. pause and delete both call
   * this before cancelling runs, so a busy database, a failed write or a request
   * withdrawn at that point leaves the plan and its runs untouched.
   */
  private async persistPaused(id: string): Promise<Schedule> {
    const updated = await this.storage.update(id, { status: 'paused', updatedAt: this.clock.now() });
    if (!updated) throw new Error(`Schedule not found: ${id}`);
    // pause 是**排期语义**的改动(用户改主意了,这条任务不再按原排期跑),这一版不再是
    // 任何一次补排写下的排期 —— 作废该任务名下的补排收据。
    //
    // 为什么必须在这里作废:收据指纹只带 CAS 身份(不带行级 updatedAt,见
    // replanWriteIdentity),而 pause → resume 之后行会回到 active 且 nextFireAt
    // 可能与暂停前逐项相同(用户在同一个槽位前暂停又恢复,resume 算出的还是那个
    // 槽位)。不动作废的话,收据会把这**用户恢复出来的那一版**认成退役写入,恢复
    // 时刻的补排把它顶到下一个槽位,用户恢复的那次触发被静默跳过
    // (Codex P1 on #12087 的第十一轮复评)。
    this.invalidateReplanWriteReceipts(id);
    this.invalidScheduleIds.delete(id);
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    this.activeSchedules.delete(id);
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, updated);
    return updated;
  }

  async resume(id: string, expected?: ScheduleMutationGuard): Promise<Schedule> {
    // 代次在入队前取，排队期间 stop() 换代不得被当成新发起（codex r23 P2）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(id, () => this.resumeUnlocked(id, expected, generation));
  }

  private async resumeUnlocked(
    id: string,
    expected?: ScheduleMutationGuard,
    originGeneration?: number,
  ): Promise<Schedule> {
    // 与 update 同一把尺子：公开入口已透传发起时代次，本函数内的读取/校验/排期
    // 计算都在「发起」之后，不能再采样（codex r17 P1 / r23 P2）。
    const generation = originGeneration ?? this.lifecycleGeneration;
    const existing = await this.get(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    assertScheduleMutationGuard(expected, existing);
    // A host that cannot execute a desktop-only definition may still change
    // its paused state. Automatic dispatch remains gated by canManageAutomaticSchedule.
    if (this.canManageAutomaticSchedule?.(existing) !== false) this.assertScheduleAvailable?.(existing);
    const now = this.clock.now();
    // 与 create/update 对齐：恢复 interval 任务前也验证它保留的 cron 元数据，不能
    // 重新激活一条未来清 interval 后必坏的记录。
    nextCronOrMonthlyFire(existing.cronExpr, now, existing.timezone);
    // resume 视作冷启动：interval 模式起新一轮 N 倒计时（从 now 起算，与 update() 一致）；
    // cron 模式找下一个壁钟槽位。不要复用 nextIntervalFire —— 它按 lastFinishedAt+N 尊重原
    // 节奏（restart 语义），会让「上次完成不到一个 N 就 resume」比冷启动更早触发。
    // 手动任务的 cron 只是占位，恢复后不能开始按它自动触发。
    const next = existing.manual
      ? undefined
      : existing.intervalMs !== undefined
        ? now + existing.intervalMs
        : nextCronOrMonthlyFire(existing.cronExpr, now, existing.timezone);
    // 生命周期代次必须在**发起**写入时取（与过期写入同一把尺子）：等待期间宿主
    // 可能 stop() 换代（切账号 / 重启）。stop() 不等待 CRUD 串行队列，也不等待
    // 这条在途写入，所以它既不在 stop 的释放目标快照里（行仍是 paused，缺席
    // activeSchedules/持有登记/在飞拉起），也不是 stop 能中止的 in-flight ——
    // 写入返回后若照常回表并拉起，就会在清理完成之后启动一个无人再扫的执行体
    // （codex r17 P1）。换代即认作上一段生命周期的恢复：不再回表、不再拉起。
    const updated = await this.storage.update(id, {
      status: hasExpired(existing, now) ? 'expired' : 'active',
      updatedAt: now,
      nextFireAt: hasExpired(existing, now) ? undefined : beforeDeadline(existing, next),
    });
    if (!updated) throw new Error(`Schedule not found: ${id}`);
    if (this.outlivedSchedulerGeneration(generation, 'resume', id)) return updated;
    // resume 同样是**排期语义**的改动(这一版的排期由用户重新起算),作废该任务名下
    // 的补排收据 —— 与 pause 同一把尺子:pause → resume 之后行回到 active 且
    // nextFireAt 可能与暂停前逐项相同,不动作废的话收据会把用户恢复出来的那一版
    // 认成退役写入,恢复时刻的补排把它顶到下一个槽位,用户恢复的那次触发被静默
    // 跳过(Codex P1 on #12087 的第十一轮复评)。
    this.invalidateReplanWriteReceipts(id);
    this.invalidScheduleIds.delete(id);
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    if (updated.status === 'active') this.activeSchedules.set(id, updated);
    else this.activeSchedules.delete(id);
    if (
      updated.status === 'active' && updated.lifecycle === 'resident' &&
      this.canManageAutomaticSchedule?.(updated) !== false
    ) {
      // 恢复启用即拉起（spec「停用与恢复」）；非归属实例不拉起。用户操作点
      // 等待期按 startTimeoutMs 预算，不占 eventHardCapMs（review P2-1）。
      await this.ensureResidentExecutorQuiet(
        updated,
        { budgetMs: resolveResidentConfig(updated.residentConfig).startTimeoutMs },
      );
    }
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, updated);
    return updated;
  }

  async delete(id: string): Promise<void>;
  async delete(id: string, opts: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true } | undefined): Promise<ScheduleClosureFailure | undefined>;
  async delete(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<ScheduleClosureFailure | void> {
    return this.serializeScheduleMutation(id, () => this.deleteUnlocked(id, opts));
  }

  private keepInvalidScheduleQuarantined(
    schedule: Schedule,
    now: number,
    validate = false,
  ): Schedule {
    const wasKnownInvalid = this.invalidScheduleIds.has(schedule.id);
    if (!validate && !wasKnownInvalid) return schedule;
    try {
      computeNextFireAt(schedule, now);
      this.invalidScheduleIds.delete(schedule.id);
      return schedule;
    } catch (err) {
      this.invalidScheduleIds.add(schedule.id);
      if (!wasKnownInvalid) {
        this.logger?.warn?.('scheduler: quarantined invalid active schedule during DB sync', {
          scheduleId: schedule.id,
          error: String(err),
        });
      }
      return { ...schedule, nextFireAt: undefined };
    }
  }

  private async deleteUnlocked(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<ScheduleClosureFailure | undefined> {
    const schedule = await this.storage.get(id);
    if (!schedule || (schedule.source === 'bot' && !opts?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    // Same admission point as pause. Deletion cancels work, so the recoverable
    // paused decision is committed first: if the final delete fails (busy, hold,
    // disconnect) the plan stays paused with its runs stopped and can be retried.
    this.assertMutationAdmitted?.();
    // 落库行留作拆除判据：见 pauseUnlocked 里同一条（review r26 Codex P2）。
    const paused = await this.persistPaused(id);
    // 先中断 in-flight,等它们 settle,再删 schedule 行。否则被删 schedule 名下的
    // in-flight run 会继续跑到底(原行为),用户点删除后看到的是"还在跑"。
    // abort + 等待逻辑见 abortInflightAndWait。
    //
    // exemptRunId(s):调用方自己所在的 run 不 abort。典型场景是心跳任务收口 ——
    // agent 或插件代调在任务 run 内调 schedule_delete 删除自己的 schedule,若不豁免,
    // delete 会 abort 发起删除的这轮 run 自己:turn 被强杀(收尾汇报被掐断、
    // in-flight 的 delete 工具调用被 SDK 以 rejection 收场,尽管删除已成功)、
    // run 被记 aborted 而非 success。豁免后该 run 自然跑完;它的 run 行随
    // schedule 级联删除,结束时 updateRun 落在已删行上是 no-op(storage 容错),
    // fireOne 尾部对 schedule 行的重排 update 同样 no-op —— 均无副作用。
    const exempt = collectExemptRunIds(opts);
    // 栅栏先于排水（review r9 Codex P1，与 pause/update 的先栅栏后排水对齐）：
    // runNow 可能还挂在首次 storage.get 等预登记 await 里，对排水不可见；先
    // 排水再立栅栏时，这类 run 会在删除全程越过自身栅栏/离册复查，删除完成后
    // 仍按旧配置拉起执行体并投递。先立栅栏+摘表：迟到的 run 一律被自己的复查
    // 拦下（fenceHeld → torn down；见 runNowInner 两处复查），已登记的在途仍
    // 由排水正常中止，豁免 run 照常结算。
    const fenced = paused.lifecycle === 'resident';
    try {
      if (fenced) {
        this.enterResidentTeardownFence(id);
        this.activeSchedules.delete(id);
        this.abortResidentEnsure(id);
      }
      await this.abortInflightAndWait(id, exempt);
      const inflight = this.inflightByschedule.get(id);
      let matchedRunId: string | undefined;
      if (inflight && exempt.size > 0) {
        for (const runId of exempt) {
          if (inflight.has(runId)) {
            matchedRunId = runId;
            break;
          }
        }
      }
      const ownSession = matchedRunId ? this.runIdToSessionId.get(matchedRunId) : undefined;
      // Only the task ending its own follow-up gets a receipt. An ordinary delete
      // retains no run history. A diagnostic read must never prevent cleanup.
      const previousFailure = ownSession
        ? await this.storage.latestClosureFailure?.(id, ownSession).catch(() => undefined)
        : undefined;
      // 删除顺序 = 中止 → 放掉 → 才落库（spec「生命周期」明文，review P1-2）；
      // 行级联删除后租约随行消失，无需单独清理。
      // 放掉执行体在排水之后：卸载等待期间行已摘出调度表且栅栏在持，reload
      // 回表会让下个 tick 重新认领一个即将删除的任务（review r3 Codex P2）。
      // 出口收敛到成功出口与 finally 兜底（review r4，同 pause/update）。
      if (fenced) {
        await this.releaseResidentExecutorQuiet(paused);
      }
      // 删除失败不恢复缓存行、不补拉执行体：上游「先落库再撤销」已经把这行写成
      // paused（persistPaused 摘表 + 广播），此刻恢复 active 缓存行并拉起执行体
      // 会让一条已落库暂停的计划在内存里复活。用户重试删除即可，行保持 paused
      // （原先「拆除后删除失败再回滚补拉」因此作废，review r6 Codex P2）。
      await this.storage.delete(id);
      this.invalidScheduleIds.delete(id);
      const deferralCleared = this.consecutiveDeferrals.delete(id);
      this.pendingReplans.delete(id);
      this.replanLatestIssue.delete(id);
      this.replanWriteReceipts.delete(id);
      this.activeSchedules.delete(id);
      if (fenced) this.exitResidentTeardownFence(id); // 成功出口
      if (deferralCleared) this.emitRuntimeState();
      this.emitScheduleChanged(id, schedule);
      return previousFailure;
    } finally {
      // 写库失败等一切抛出路径统一兜底退栅栏（review r4）。
      if (fenced) this.exitResidentTeardownFence(id);
    }
  }

  /** 按 schedule id 串行执行 CRUD，并在队尾完成后释放对应条目。 */
  private async serializeScheduleMutation<T>(id: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.scheduleMutationTails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.scheduleMutationTails.set(id, tail);

    await previous;
    try {
      return await mutation();
    } finally {
      release();
      if (this.scheduleMutationTails.get(id) === tail) {
        this.scheduleMutationTails.delete(id);
      }
    }
  }

  /**
   * 返回当前实例的瞬时执行/排队快照。用于 renderer 首次加载补快照和运行期诊断，
   * 不查 DB、不修改调度状态。
   */
  getRuntimeSnapshot(): SchedulerRuntimeSnapshot {
    return {
      schedulerInstanceId: this.schedulerInstanceId,
      ...(this.processId !== undefined ? { processId: this.processId } : {}),
      inFlight: this.inflightAttempts.size,
      slotsInUse: this.countSlotsInUse(),
      maxConcurrentRuns: this.maxConcurrentRuns,
      inFlightRuns: [...this.inflightAttempts.values()].map((attempt) => ({
        scheduleId: attempt.scheduleId,
        scheduleName: attempt.scheduleName,
        runId: attempt.runId,
        source: attempt.source,
        executionMode: attempt.executionMode,
        startedAt: attempt.startedAt,
        slotWaitMs: attempt.slotWaitMs,
        phase: attempt.phase,
        lastProgressAt: attempt.lastProgressAt,
      })),
      waitingSchedules: [...this.waitingSchedules.values()].map((waiting) => ({ ...waiting })),
      deferredSchedules: [...this.consecutiveDeferrals.entries()].map(([scheduleId, deferral]) => {
        const active = this.activeSchedules.get(scheduleId);
        return {
          scheduleId,
          scheduleName: active?.name ?? scheduleId,
          ...(active?.targetSessionId ? { targetSessionId: active.targetSessionId } : {}),
          count: deferral.count,
          firstAt: deferral.firstAt,
          ...(deferral.lastReason ? { lastReason: deferral.lastReason } : {}),
        };
      }),
    };
  }

  /**
   * 返回该 schedule 当前有多少个 in-flight run(被 runner.fire 正在执行的)。
   * UI 在 delete/pause 前用它决定是否弹"有 N 次执行正在进行"二次确认。
   * 无 in-flight → 0(包括 schedule 已 paused / expired / 不存在的情况)。
   */
  /** Passive instances leave automatic runs to another instance on the same data (manual run-now still works). */
  isPassive(): boolean {
    return this.passive;
  }

  /** stop() has begun (app quit / account switch); no new run may start on this instance. */
  isStopping(): boolean {
    return this.stopRequested;
  }

  /** A run started now would get a slot under maxConcurrentRuns (run-now itself never waits for one). */
  hasFreeSlot(): boolean {
    return this.countSlotsInUse() < this.maxConcurrentRuns;
  }

  getInflightCount(id: string): number {
    return this.inflightByschedule.get(id)?.size ?? 0;
  }

  /**
   * 当前所有 in-flight run 的 runId(跨 schedule)。这是「某个 run 还在不在跑」的**权威
   * 来源** —— 引擎内存态,不依赖 run 行是否还在库里。
   *
   * 为什么需要它:自删除场景下 run 行会先消失、run 却仍在跑。agent 在任务 run 内调
   * `schedule_delete` 删自己的 schedule 时,`deleteUnlocked` 用 `exemptRunId` 豁免 caller
   * run 不 abort,该 run 的行随 schedule 级联删除后它继续跑到底(见那里的注释与
   * `delete with exemptRunId leaves caller run running` 用例)。因此「DB 里查不到这条
   * run」既可能是「已结束并被清理」,也可能是「正在跑的自删除 run」,只有这份 in-flight
   * 快照能区分。消费方(renderer 的抑制标记对账)据此决定能不能清标记。
   */
  listInflightRunIds(): string[] {
    return [...this.inflightControllers.keys()];
  }

  /**
   * 当前 in-flight run 的展示 / 通知策略快照。消费方在 hook 晚挂或事件丢失时用它
   * 重建 silenced / schedulerOwned 标记;sessionId 尚未绑定时可为空。
   */
  listInflightRunPolicies(): SchedulerInflightRunPolicy[] {
    return [...this.inflightControllers.keys()].map((runId) => ({
      runId,
      sessionId: this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId),
      silenced: this.silencedRuns.has(runId),
    }));
  }

  /**
   * 把**指定的单条 in-flight run** 标记为"静默":任务内 agent 确认本轮无需用户
   * 关注(如 PR 巡检无新动态)时,经 MCP 工具传自己这一轮的 runId 调用本方法。
   * 静默的 run 在 success 落库时直接置 readAt(生而已读,小红点天然排除),且
   * runner 会跳过完成通知。失败/中止路径忽略静默标记(fail-safe:异常必须可见)。
   *
   * 只标该 runId 一条 —— 同一 schedule 若有多个 run 并发在跑(如定时 fire 撞上
   * runNow),静默一个不会误伤另一个。runId 必须当前在 in-flight,否则返回 false
   * (调用方据此报 NOT_FOUND:静默只能在该 run 执行中调)。标记只存内存:进程重启
   * 丢失 → 通知照发,安全方向正确。
   */
  silenceRun(runId: string): boolean {
    if (!this.inflightControllers.has(runId)) return false;
    const scheduleId = this.findInflightScheduleId(runId);
    if (!scheduleId) return false;
    this.silencedRuns.add(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt) attempt.completionNotificationRequested = false;
    const sessionId = this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId);
    if (sessionId) this.emitEvent({ type: 'silenced', scheduleId, runId, sessionId });
    return true;
  }

  /**
   * 静默运行中的单条 in-flight run 主动请求提醒用户。成功后该 run 恢复普通
   * completion 路径:success 不再自动置 readAt,runner 会按通知渠道提醒。
   */
  notifyRun(runId: string, options?: { overrideProjectMute?: boolean }): boolean {
    if (!this.inflightControllers.has(runId)) return false;
    const scheduleId = this.findInflightScheduleId(runId);
    if (!scheduleId) return false;
    const wasSilenced = this.silencedRuns.delete(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt && options?.overrideProjectMute) attempt.completionNotificationRequested = true;
    if (wasSilenced) {
      const sessionId = this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId);
      if (sessionId) this.emitEvent({ type: 'notified', scheduleId, runId, sessionId });
    }
    return true;
  }

  /**
   * 该 run 是否已被卡死守卫强制收口(runner 在投通知前查询)。
   *
   * 命中说明引擎已经把这一轮记成 failed 并按任务配置投过通知了。迟到 settle 的 runner
   * 若再走自己的 finalizeRun / notifyFailureSilent,用户会为同一轮收到两条通知
   * (review #944 第十四轮 P1)。常见顺序正是"引擎先投、runner 几分钟后才 settle",
   * 所以只靠引擎侧的 needsForcedFailureNotification 挡不住,必须 runner 侧也自查。
   */
  isRunAbandoned(runId: string): boolean {
    return this.abandonedRuns.has(runId);
  }

  /** run 是否被标记静默(runner 在完成通知前查询)。 */
  isRunSilenced(runId: string): boolean {
    return this.silencedRuns.has(runId);
  }

  isRunCompletionNotificationRequested(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.completionNotificationRequested === true;
  }

  /** run 是否为静默期内的瞬时前置检查故障(quietRunArchive 在异常出口查询)。 */
  isRunQuietFailure(runId: string): boolean {
    return this.quietFailedRuns.has(runId);
  }

  /**
   * 僵尸清扫的 single-flight 入口(见 inFlightSweep)。上一份还在途时本轮不重复
   * 发起 —— 预闸门超时只放弃「等」,活儿还在跑,每个 30 秒的 DB sync 块都再起一份
   * 就是无界的存储调用堆积。刻意**不返回在途那一份**:它可能是已 reject 的
   * promise,反复 await 同一个失败只会把每个 tick 都拖进同一条错误。
   */
  private runSweepSingleFlight(now: number): Promise<void> {
    const existing = this.inFlightSweep;
    // 代次前进(listActive 从失败恢复)后,在途的那一份可能是永不 settle 的孤儿:
    // 不清退的话之后每个 30 秒同步都在这里直接返回,僵尸清扫永远发不出去
    // (Codex P2 on #12087)。代次不前进(一直健康或整体楔住)时照旧压制,
    // 故障期间仍是一份在途,不重新打开无界增长的口子。
    if (existing && existing.generation >= this.listActiveGeneration) return Promise.resolve();
    // 换发到上限:旧的清扫请求取消不了,再发一份就是无界的存储调用堆积
    // (Codex P1 on #12087)。这一轮跳过,等通道恢复、计数回落再换发;计数真的回落
    // 不了时由探测通道兜底 —— 最老那条在途清扫超龄即被退役,腾一个位重新发
    // (Codex P2 on #12087)。
    if (
      existing &&
      !this.mayIssueStorageRequest(SWEEP_REQUEST_KEY)
    ) {
      return Promise.resolve();
    }
    const sweep = this.sweepStaleRunningRuns(now);
    this.inFlightSweep = { sweep, generation: this.listActiveGeneration };
    this.trackOutstandingRequest(SWEEP_REQUEST_KEY, sweep);
    const clear = () => {
      if (this.inFlightSweep?.sweep === sweep) this.inFlightSweep = undefined;
    };
    void sweep.then(clear, clear);
    return sweep;
  }

  /**
   * 运行期僵尸清扫:把心跳过期的 'running' 行改写 interrupted,恢复崩溃认领悬置
   * 的排期,并按 schedule 广播 'changed'。清扫窗口受 sweepBlockedUntil 节制
   * (启动暖场 + 挂起唤醒宽限);本进程 in-flight run 无条件排除。
   * tick 的 DB-sync 块内周期调用(经 runSweepSingleFlight 单飞)。
   */
  private async sweepStaleRunningRuns(now: number): Promise<void> {
    if (now < this.sweepBlockedUntil) return;
    try {
      // 带心跳的行按心跳窗口(60s)判僵尸;NULL 心跳行(老版本实例写入,活着也不会
      // 续心跳)单独用宽得多的 RUN_LEGACY_STALE_MS 按 firedAt 判 —— 既不把跨版本
      // 双开时对方正在跑的 run 秒杀,也不让老版本崩溃残留永久卡死 busy probe
      // (codex review P2:一刀切跳过 NULL 行会让启动时未过期的残留永远无人收)。
      const affected = await this.storage.markRunningAsInterrupted(
        now - RUN_HEARTBEAT_STALE_MS,
        [...this.inflightControllers.keys()],
        { legacyStaleBefore: now - RUN_LEGACY_STALE_MS },
      );
      if (affected.length === 0) return;
      this.logger?.info?.(
        `scheduler: swept ${affected.length} stale running run(s) as interrupted`,
      );
      for (const scheduleId of new Set(affected)) {
        this.schedulesWithKnownCleanCheck.delete(scheduleId);
        // 先恢复排期再广播,让 UI 一次刷新就读到最终状态。
        await this.rescheduleAfterSweep(scheduleId, now);
        this.emitEvent({ type: 'changed', scheduleId });
      }
    } catch (err) {
      this.logger?.warn?.('scheduler: stale running-run sweep failed', err);
    }
  }

  /**
   * 清扫善后:被清扫 run 若是另一实例经 claimDueFire 认领后崩溃留下的,该 schedule
   * 的 nextFireAt 已被认领置空且永远等不到 fireOne 收口时的重排 —— 不补排的话,
   * 本实例的 DB 同步会一直重灌回这条"active 但无排期"的 schedule,due 循环永远
   * 跳过它,任务无声停摆直到某个实例重启(start() 归一)。这里按 start() 同款
   * 语义就地补排(codex review P1)。
   */
  private async rescheduleAfterSweep(scheduleId: string, now: number): Promise<void> {
    try {
      const schedule = await this.storage.get(scheduleId);
      if (!schedule || schedule.status !== 'active' || this.canManageAutomaticSchedule?.(schedule) === false) return;
      if (await this.expireSchedule(schedule, now)) return;
      // nextFireAt 仍在 = 悬置的不是认领(如 runNow 僵尸),排期没坏,不动。
      if (schedule.nextFireAt !== undefined) return;
      // 该 schedule 仍有 running 行(如清的是 runNow 僵尸、cron 认领正被另一活
      // 实例执行)→ 不抢排,等执行方 fireOne 收口时按 recurring 语义重排。
      // 必须用无上限的状态查询:listRuns 带展示上限,活跃 claim run 被更新的
      // runNow/终态行挤出窗口会漏判并误补排(codex review P2)。
      if (await this.storage.hasRunningRuns(scheduleId)) return;
      if (await this.hasUnfinishedOnceClaim(schedule)) return;
      // manual / 已消耗的一次性任务 computeNextFireAt 返回 undefined → 与 start()
      // 归一同款:保持无排期,不强行续命。
      const next = computeNextFireAt(schedule, now);
      if (next === undefined) return;
      const updated = await this.storage.update(scheduleId, { nextFireAt: next });
      // 内存副本同步跟上,不等下一轮 30s DB 同步。
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(scheduleId, updated);
      }
      this.logger?.info?.('scheduler: rescheduled orphaned claim after sweep', {
        scheduleId,
        nextFireAt: next,
      });
    } catch (err) {
      // 补排失败不阻塞其余 schedule 的清扫善后;下一轮清扫/任一实例重启仍会兜底。
      this.logger?.warn?.('scheduler: reschedule after sweep failed', { scheduleId, error: String(err) });
    }
  }

  /**
   * inflight registry 非空期间维持心跳续期定时器。挂在 register/unregister 上而
   * 不是 tick:passive 实例不 tick,但 runNow 的手动触发同样需要续租,否则会被
   * 对面活跃实例的清扫误判成僵尸。
   */
  private startHeartbeatLoopIfNeeded(): void {
    if (this.heartbeatHandle !== null) return;
    // 基准必须在这里就播种,不能等第一拍回调:run 起来之后、第一拍心跳(15s)之前机器就
    // 睡下去的话,醒来那一拍还没有可比的间隔,整段睡眠会被 enforceStallGuard 当成无反馈
    // 直接砍掉一条健康 run(review #944 第十四轮 P1)。
    this.lastHeartbeatAt = this.clock.now();
    this.heartbeatHandle = this.createBackgroundInterval(() => {
      const runIds = [...this.inflightControllers.keys()];
      const now = this.clock.now();
      this.absorbSuspendGap(now);
      this.logLongRunningAttempts(now);
      this.enforceStallGuard(now);
      if (runIds.length > 0) {
        void this.storage.touchRunHeartbeats(runIds, now).catch((err) => {
          this.logger?.warn?.('scheduler: touchRunHeartbeats failed', err);
        });
      }
    }, RUN_HEARTBEAT_INTERVAL_MS);
    // 不让心跳定时器拖住进程退出(Electron main 常驻无感,vitest / CLI 宿主有感)。
    (this.heartbeatHandle as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * 判据必须是 controller registry 而不是 attempts:'queued' 的纯等待 run 虽然不占
   * 并发槽,DB 里的 run 行仍是 'running',心跳一停 heartbeatAt 就不再续期,60s 后会被
   * 僵尸清扫误标 interrupted。两个 registry 的生命周期本来也是 controller 更长
   * (register 在 insertRun 之后、unregister 在 fire settle 时)。
   */
  private stopHeartbeatLoopIfIdle(): void {
    if (
      this.inflightAttempts.size === 0 &&
      this.inflightControllers.size === 0 &&
      this.heartbeatHandle !== null
    ) {
      clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = null;
    }
  }

  /**
   * 阶段转移的唯一写入口(#1016):合法性由 attemptLifecycle 的显式转移表判定,
   * 非法转移**抛错**——「静默少做一件事」正是 #944 review 里同型出现四次的缺陷形态,
   * 宁可响亮失败也不静默容忍。幂等重入(from === to)按 no-op 放行并返回 false
   * (强制收口与迟到 settle 会各自把 attempt 置一次 'finalizing')。
   */
  private transitionAttempt(
    attempt: InflightAttempt,
    next: ScheduleRunPhase,
    via: string,
  ): boolean {
    const from = attempt.phase;
    if (from === next) return false;
    if (!isLegalPhaseTransition(from, next)) {
      throw new Error(
        `scheduler: illegal attempt phase transition ${from} -> ${next} ` +
          `(via ${via}, runId=${attempt.runId}, scheduleId=${attempt.scheduleId})`,
      );
    }
    attempt.phase = next;
    if (next === 'finalizing' && attempt.finalizingSince === undefined) {
      attempt.finalizingSince = this.clock.now();
    }
    return true;
  }

  /**
   * 单一出口的「出口清单」矫正(#1016):attempt 删除时校验并清掉所有仍指向它的
   * 登记(controller / per-schedule 索引 / session 双向映射 / 静默标记)。这些登记
   * 本应由各路径自己收干净(unregisterInflight / 强制收口);此处发现残留说明某条
   * 出口路径漏了收口动作 —— 矫正之余响亮告警,让这类缺陷在日志/测试里直接可见,
   * 而不是留成"槽位对不上 / 映射悬挂"的静默账。abandonedRuns 刻意不碰:它就是
   * 设计为跨 attempt 生命周期存活、由迟到 settle 消费的(见字段注释)。
   */
  private reapAttemptResiduals(runId: string, scheduleId: string): void {
    const residuals: string[] = [];
    if (this.inflightControllers.delete(runId)) residuals.push('controller');
    const set = this.inflightByschedule.get(scheduleId);
    if (set?.delete(runId)) {
      residuals.push('scheduleIndex');
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.runIdToSessionId.get(runId);
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) this.sessionIdToRunId.delete(sessionId);
      this.runIdToSessionId.delete(runId);
      residuals.push('sessionMap');
    }
    if (this.runIdToBoundSessionId.delete(runId)) residuals.push('boundSessionMap');
    if (this.silencedRuns.delete(runId)) residuals.push('silencedRuns');
    if (this.quietFailedRuns.delete(runId)) residuals.push('quietFailedRuns');
    if (residuals.length > 0) {
      this.logger?.warn?.(
        'scheduler: attempt exit found unreaped registrations (cleaned; a lifecycle path skipped its cleanup)',
        {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId,
          scheduleId,
          residuals,
        },
      );
    }
  }

  /**
   * 登记一致性不变量(#1016):所有按 runId 键控的登记必须指向仍在账的 attempt。
   * 违反 = 某条出口漏了收口且 reap 也没兜住(理论不可达;可达即缺陷),抛错让
   * 单测与运行期都响亮失败。只在 begin(注册面唯一的扩张点)校验,O(登记数),
   * 上限受并发闸门约束,代价可忽略。
   */
  private assertAttemptRegistryInvariants(): void {
    for (const runId of this.inflightControllers.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: controller without attempt (runId=${runId})`);
      }
    }
    for (const [scheduleId, runIds] of this.inflightByschedule) {
      for (const runId of runIds) {
        if (!this.inflightAttempts.has(runId)) {
          throw new Error(
            `scheduler invariant violated: schedule index entry without attempt (runId=${runId}, scheduleId=${scheduleId})`,
          );
        }
      }
    }
    for (const runId of this.runIdToSessionId.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: session map entry without attempt (runId=${runId})`);
      }
    }
    for (const runId of this.runIdToBoundSessionId.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(
          `scheduler invariant violated: bound-session map entry without attempt (runId=${runId})`,
        );
      }
    }
    for (const runId of this.silencedRuns) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: silenced mark without attempt (runId=${runId})`);
      }
    }
    for (const runId of this.quietFailedRuns) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: quiet-failed mark without attempt (runId=${runId})`);
      }
    }
  }

  /** 在第一次 await 前同步登记一次槽位占用，并输出可配对的注册日志。 */
  private beginInflightAttempt(
    input: Omit<SchedulerInflightRun, 'startedAt' | 'lastProgressAt'>,
  ): void {
    if (this.inflightAttempts.has(input.runId)) {
      throw new Error(`duplicate scheduler run id: ${input.runId}`);
    }
    const before = this.inflightAttempts.size;
    this.assertAttemptRegistryInvariants();
    const startedAt = this.clock.now();
    const attempt: InflightAttempt = { ...input, startedAt, lastProgressAt: startedAt };
    this.inflightAttempts.set(input.runId, attempt);
    this.startHeartbeatLoopIfNeeded();
    this.logger?.info?.('scheduler: in-flight run registered', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, attempt.startedAt),
      inFlightBefore: before,
      inFlightAfter: this.inflightAttempts.size,
      maxConcurrentRuns: this.maxConcurrentRuns,
    });
    this.emitRuntimeState();
  }

  /** 推进诊断阶段；runNow 在读到 schedule 后也通过这里补齐名称与 runner 类型。 */
  private updateInflightAttempt(
    runId: string,
    phase: ScheduleRunPhase,
    schedule?: Schedule,
  ): void {
    const current = this.inflightAttempts.get(runId);
    if (!current) return;
    this.transitionAttempt(current, phase, 'updateInflightAttempt');
    if (schedule) {
      current.scheduleName = schedule.name;
      current.executionMode = schedule.executionMode ?? 'agent';
    }
  }

  /** finally 配对释放；stop() 已统一清空时，迟到的 finally 保持幂等 no-op。 */
  private finishInflightAttempt(runId: string): void {
    // 残标清理:打标后管线若不经停机守卫 settle(如 claim 失败提前 return),
    // 标记随 attempt 收尾一起清掉;runId 全局唯一,泄漏只浪费内存不影响正确性。
    this.claimTeardownAbortedRunIds.delete(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (!attempt) return;
    if (attempt.forceReleaseOwnsCleanup) {
      // 强制收口正在进行:它独占这条 attempt 的清理权(见 forceReleaseStalledRun)。
      // 迟到 settle 的 fire 走到自己的外层 finally 时必须让位,否则未完成的收口会从
      // 槽位记账和守卫视野里一起消失(review #944 第十三轮 P1)。
      this.logger?.info?.('scheduler: deferring attempt cleanup to the in-progress force release', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: attempt.scheduleId,
      });
      return;
    }
    const before = this.inflightAttempts.size;
    this.inflightAttempts.delete(runId);
    this.reapAttemptResiduals(runId, attempt.scheduleId);
    const now = this.clock.now();
    this.logger?.info?.('scheduler: in-flight run released', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, now),
      inFlightBefore: before,
      inFlightAfter: this.inflightAttempts.size,
      maxConcurrentRuns: this.maxConcurrentRuns,
    });
    this.stopHeartbeatLoopIfIdle();
    this.emitRuntimeState();
  }

  /** 同步真实被并发闸门扣住的任务集合；无变化时不重复广播。 */
  private syncWaitingSchedules(schedules: Schedule[]): void {
    const next = new Map<string, SchedulerWaitingSchedule>();
    const now = this.clock.now();
    for (const schedule of schedules) {
      next.set(schedule.id, {
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        waitingSince: schedule.nextFireAt ?? now,
      });
    }
    const unchanged =
      next.size === this.waitingSchedules.size &&
      [...next].every(([id, value]) => {
        const previous = this.waitingSchedules.get(id);
        return (
          previous?.scheduleName === value.scheduleName &&
          previous.waitingSince === value.waitingSince
        );
      });
    if (unchanged) return;
    this.waitingSchedules.clear();
    for (const [id, value] of next) this.waitingSchedules.set(id, value);
    this.emitRuntimeState();
  }

  /** 心跳周期内对超长执行输出节流诊断，即使当前没有其它任务排队也能被发现。 */
  private logLongRunningAttempts(now: number): void {
    const due: InflightRunDiagnostic[] = [];
    for (const attempt of this.inflightAttempts.values()) {
      const durationMs = Math.max(0, now - attempt.startedAt);
      if (durationMs < LONG_RUNNING_DIAGNOSTIC_MS) continue;
      if (
        attempt.lastLongRunningLogAt !== undefined &&
        now - attempt.lastLongRunningLogAt < LONG_RUNNING_DIAGNOSTIC_MS
      ) {
        continue;
      }
      attempt.lastLongRunningLogAt = now;
      due.push(this.describeInflightRun(attempt, now));
    }
    if (due.length === 0) return;
    this.logger?.warn?.('scheduler: long-running in-flight runs detected', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      thresholdMs: LONG_RUNNING_DIAGNOSTIC_MS,
      runs: due,
    });
  }

  private describeInflightRun(
    attempt: SchedulerInflightRun,
    now: number,
  ): InflightRunDiagnostic {
    return {
      scheduleId: attempt.scheduleId,
      scheduleName: attempt.scheduleName,
      runId: attempt.runId,
      source: attempt.source,
      executionMode: attempt.executionMode,
      phase: attempt.phase,
      startedAt: attempt.startedAt,
      slotWaitMs: attempt.slotWaitMs,
      lastProgressAt: attempt.lastProgressAt,
      durationMs: Math.max(0, now - attempt.startedAt),
    };
  }

  private describeInflightRuns(now: number): InflightRunDiagnostic[] {
    return [...this.inflightAttempts.values()].map((attempt) =>
      this.describeInflightRun(attempt, now),
    );
  }

  private emitRuntimeState(): void {
    this.emitEvent({ type: 'runtime-state', snapshot: this.getRuntimeSnapshot() });
  }

  /**
   * 本轮的 abort 是否由卡死守卫发起(而非用户 delete/pause)。
   *
   * 两者收口语义相反,必须分开:用户中断 → run 记 'aborted' 且**不重排**(schedule
   * 大概率已被删/停);守卫中断 → run 记 'failed' 且**照常重排** —— claimDueFire 已
   * 把 nextFireAt 清空,不补排的话 recurring 任务会静默停摆到进程重启。
   *
   * 这正是 review #944 抓到的 P1:守卫 abort 生效(runner 在宽限内老实响应)时,
   * 原实现把它当成用户中断,于是守卫"正常工作"反而让任务永久停摆 —— 比不加守卫更糟。
   */
  private wasStallAborted(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.stallAbortedAt !== undefined;
  }

  /**
   * 一次 fire 是否属于"被 delete/pause 主动中断"(fireOne/runNow 共用判定)。
   * controller.signal.aborted 是 source of truth;runError 文本里的 'abort' 只是
   * **agent 模式**的兜底(runner 没接 signal 但 Session.abort 已经触发了——agent
   * 侧错误文本由我们自己产生,可控)。script 模式**绝不做文本匹配**:script
   * runner 第一方接了 signal(真 abort 时 signal 必已置位),而它的失败消息携带
   * 脚本自己的 stderr,任意文本(如 "operation aborted by remote server")都可能
   * 撞上 /abort/i——误判成 aborted 会走"不重排 nextFireAt"的分支,而 claimDueFire
   * 已把 nextFireAt 清空,recurring 任务就此静默停摆到重启(codex review #966)。
   */
  private wasRunAborted(schedule: Schedule, signal: AbortSignal, runError: string | undefined): boolean {
    if (signal.aborted) return true;
    if ((schedule.executionMode ?? 'agent') === 'script') return false;
    return runError !== undefined && /abort/i.test(runError);
  }

  /** 注册一次 fire 的 controller(fireOne/runNow 顶部调用)。两个 map 都要写。 */
  private registerInflight(scheduleId: string, runId: string, controller: AbortController): void {
    this.inflightControllers.set(runId, controller);
    // 打上"注册过"的水印:此后 controller 缺席只可能是 finally 已摘（已 settle）。
    const attempt = this.inflightAttempts.get(runId);
    if (attempt) attempt.controllerRegistered = true;
    let set = this.inflightByschedule.get(scheduleId);
    if (!set) {
      set = new Set();
      this.inflightByschedule.set(scheduleId, set);
    }
    set.add(runId);
    this.startHeartbeatLoopIfNeeded();
  }

  /** 清理一次 fire 的 controller(fireOne/runNow 的 finally 调用,确保不泄漏)。 */
  private unregisterInflight(scheduleId: string, runId: string): void {
    this.inflightControllers.delete(runId);
    const set = this.inflightByschedule.get(scheduleId);
    if (set) {
      set.delete(runId);
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    // 同步清反向映射:仅当 sessionId 当前仍指向本 runId 才删正向条目
    // (heartbeat 同 sessionId 已被后一轮覆盖时不能误删新 run 的映射)。
    const sessionId = this.runIdToSessionId.get(runId);
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) {
        this.sessionIdToRunId.delete(sessionId);
      }
      this.runIdToSessionId.delete(runId);
    }
    this.runIdToBoundSessionId.delete(runId);
    this.stopHeartbeatLoopIfIdle();
  }

  /**
   * 按调用方 session 解析其当前 in-flight 的 runId。MCP 静默工具用它把"静默本轮"
   * 落到具体 run —— agent 无需(也无法)传 runId,从根上消除传参漂移,并天然只能
   * 命中调用方自己 session 的 run(caller-ownership)。无 in-flight run 时返回 undefined。
   */
  resolveInflightRunForSession(sessionId: string): string | undefined {
    return this.sessionIdToRunId.get(sessionId);
  }

  /**
   * 中断该 schedule 名下所有 in-flight run,polling 等它们 settle(map 清空)。
   * 5s 超时兜底 —— 极端情况下 runner 不响应 abort 也不能让 delete/pause 永远卡死;
   * 超时后 schedule 该删/该停继续走,fireOne 后续 storage.update 找不到 schedule
   * 是 no-op(schedule 行已删)或更新到 paused 行(无害,wasAborted 短路了重排)。
   *
   * exemptRunId(caller-ownership 豁免):delete/pause 请求来自该 schedule 自己的
   * 任务 run 内部时(agent 收口场景,经 MCP 层用 resolveInflightRunForSession 解析),
   * 这条 run 不 abort 也不等待 —— abort 它等于让删除动作自杀:发起方 turn 被强杀,
   * 等待它则互相死锁(run 等 delete 返回,delete 等 run settle,只能靠 5s 超时脱困)。
   * 传入的 exemptRunId 若不属于本 schedule 的 in-flight set,filter 不命中,天然无影响。
   */
  private async abortInflightAndWait(scheduleId: string, exempt?: ReadonlySet<string>): Promise<void> {
    const set = this.inflightByschedule.get(scheduleId);

    // 复制 runIds 防迭代中 set 被 fireOne finally 改写。
    // claim 阶段 attempt(已登记、尚未 registerInflight)没有 controller 可 abort:
    // 打标,由派发端 insertRun 之后的停机守卫按 aborted 收尾(review r4)。豁免
    // 口径与 in-flight run 一致——caller-ownership 的 run 不得被自家拆除动作打断。
    // 只扫 automatic 源:run-now 的加载期 attempt 属调用方自身管线
    // (runNowInner 自带栅栏/停机守卫收尾),sweep 打标会把它误判成
    // 「认领阶段」并让每次过期收口空等一个轮询周期(用尽放掉回归)。
    const claimRunIds: string[] = [];
    for (const [runId, attempt] of this.inflightAttempts) {
      if (attempt.source === 'run-now') continue;
      if (attempt.scheduleId !== scheduleId || exempt?.has(runId)) continue;
      if (set?.has(runId)) continue;
      claimRunIds.push(runId);
      this.claimTeardownAbortedRunIds.add(runId);
    }
    if ((!set || set.size === 0) && claimRunIds.length === 0) return;
    const runIds = Array.from(set ?? []).filter((runId) => !exempt?.has(runId));
    if (runIds.length === 0 && claimRunIds.length === 0) return;
    for (const runId of runIds) {
      this.inflightControllers.get(runId)?.abort();
    }
    // 等待条件同样排除豁免 run:它要等本次 delete/pause 返回后才会结束,算上它
    // 必然把 5s 超时耗满。
    const pendingCount = (): number => {
      const current = this.inflightByschedule.get(scheduleId);
      let n = 0;
      for (const runId of current ?? []) {
        if (!exempt?.has(runId)) n += 1;
      }
      // claim 阶段 attempt 同样计入等待:打标只是请求中止,管线要真正 settle
      // (updateRun aborted + finishInflightAttempt)之后 pause/delete 才继续。
      for (const runId of claimRunIds) {
        if (this.inflightAttempts.has(runId)) n += 1;
      }
      return n;
    };
    const remaining = await this.waitForRunSettlement(pendingCount);
    if (remaining > 0) {
      this.logger?.warn?.(
        `scheduler: abortInflightAndWait timed out, ${remaining} run(s) still in-flight for schedule ${scheduleId}`,
      );
    }
  }

  /** Shared pause/delete/quit drain; storage stalls retain the existing budget. */
  private async waitForRunSettlement(pendingCount: () => number): Promise<number> {
    const deadline = this.clock.now() + 5000;
    while (pendingCount() > 0 && this.clock.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return pendingCount();
  }

  /** 停机等在飞放掉落地；预算同其余排水窗口。钩子不响应时不拖死退出，
   * 返回仍未结算的数量，供调用方留 warn（review r28 Codex P2）。 */
  private async waitForResidentReleaseSettlement(): Promise<number> {
    if (this.residentReleaseSettlements.size === 0) return 0;
    const pending = [...this.residentReleaseSettlements];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budgetExceeded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 5000);
    });
    await Promise.race([Promise.allSettled(pending), budgetExceeded]);
    if (timer) clearTimeout(timer);
    return this.residentReleaseSettlements.size;
  }

  /** 等在飞的执行体拉起结算（含钩子迟到成功后的放掉），预算同其余排水窗口。
   * 用真实的 5s 计时而非轮询：钩子不响应中止时不拖死退出。返回仍未结算的
   * 数量，供调用方留 warn（review r21 Codex P2）。 */
  private async waitForResidentEnsureSettlement(): Promise<number> {
    const pending = [...this.residentEnsures.values()].map((record) => record.settlement);
    if (pending.length === 0) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budgetExceeded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 5000);
    });
    await Promise.race([Promise.allSettled(pending), budgetExceeded]);
    if (timer) clearTimeout(timer);
    return this.residentEnsures.size;
  }

  // ---------- typed event API ----------

  on(event: 'fired', listener: (e: Extract<SchedulerEvent, { type: 'fired' }>) => void): this;
  on(event: 'completed', listener: (e: Extract<SchedulerEvent, { type: 'completed' }>) => void): this;
  on(event: 'failed', listener: (e: Extract<SchedulerEvent, { type: 'failed' }>) => void): this;
  on(event: 'silenced', listener: (e: Extract<SchedulerEvent, { type: 'silenced' }>) => void): this;
  on(event: 'notified', listener: (e: Extract<SchedulerEvent, { type: 'notified' }>) => void): this;
  on(event: 'deferred', listener: (e: Extract<SchedulerEvent, { type: 'deferred' }>) => void): this;
  on(event: 'skipped', listener: (e: Extract<SchedulerEvent, { type: 'skipped' }>) => void): this;
  on(event: 'session-bound', listener: (e: Extract<SchedulerEvent, { type: 'session-bound' }>) => void): this;
  on(event: 'changed', listener: (
    event: Extract<SchedulerEvent, { type: 'changed' }>, projectDirs?: readonly string[],
  ) => void): this;
  on(event: 'runtime-state', listener: (e: Extract<SchedulerEvent, { type: 'runtime-state' }>) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  /** Project dirs are local routing context, kept outside the event payload. */
  private emitScheduleChanged(id: string, ...snapshots: (Schedule | null | undefined)[]): void {
    const event = { type: 'changed' as const, scheduleId: id };
    const dirs = new Set<string>();
    for (const row of snapshots) {
      if (row?.source === 'project' && row.workingDir) dirs.add(row.workingDir);
    }
    if (dirs.size) this.emit(event.type, event, [...dirs]);
    else this.emitEvent(event);
  }

  private emitEvent(e: SchedulerEvent): void {
    this.emit(e.type, e);
  }

  /**
   * 终态归因用的 session。runner 回报优先,其次运行/绑定映射,最后才是 schedule
   * 上的目标会话 —— 绑定前失败(目标会话校验拒绝等)没有映射,仍要把红点落到
   * 用户绑定的那条任务上。空字符串视为没有回报,继续往下找。
   */
  private resolveTerminalSessionId(
    runId: string,
    resultSessionId?: string,
    targetSessionId?: string,
  ): string | undefined {
    return (
      resultSessionId ||
      this.runIdToSessionId.get(runId) ||
      this.runIdToBoundSessionId.get(runId) ||
      targetSessionId ||
      undefined
    );
  }

  private emitFailed(
    scheduleId: string,
    runId: string,
    error: string,
    sessionId?: string,
    silenced?: boolean,
  ): void {
    this.schedulesWithKnownCleanCheck.delete(scheduleId);
    this.emitEvent({
      type: 'failed',
      scheduleId,
      runId,
      error,
      ...(sessionId ? { sessionId } : {}),
      ...(silenced ? { silenced: true } : {}),
    });
  }

  private findInflightScheduleId(runId: string): string | undefined {
    for (const [scheduleId, runIds] of this.inflightByschedule) {
      if (runIds.has(runId)) return scheduleId;
    }
    return undefined;
  }

  /**
   * 构造一个传给 runner 的 onSessionBound 回调：拿到 sessionId 后立刻 UPDATE
   * schedule_runs.sessionId + emit 'session-bound' 事件，让 UI 在 run 还在 running
   * 状态时就能拿到 sessionId（"Open session" 按钮即时可用，不必等 completion）。
   *
   * 内部 try/catch 兜底，存储/广播失败只 warn，不向 runner 传染异常。
   */
  /**
   * 构造 createChildRun 回调：多 session runner 为每个子任务
   * 创建独立 run 记录。每条 child run 拥有独立 sessionId，UI 各自显示 "Open session"。
   */
  private buildCreateChildRun(scheduleId: string, firedAt: number): (input: ChildRunInput) => Promise<string> {
    return async (input: ChildRunInput) => {
      const childRunId = this.generateId();
      const childRun: ScheduleRun = {
        id: childRunId,
        scheduleId,
        sessionId: input.sessionId,
        firedAt,
        finishedAt: this.clock.now(),
        status: input.status,
        costAttribution: input.status === 'skipped' ? 'zero' : 'unavailable',
        resultText: input.resultText,
        errorMsg: input.errorMsg,
      };
      await this.storage.insertRun(childRun);
      if (input.sessionId) {
        this.emitEvent({ type: 'session-bound', scheduleId, runId: childRunId, sessionId: input.sessionId });
      }
      this.emitEvent({ type: 'completed', scheduleId, runId: childRunId, sessionId: input.sessionId ?? '' });
      return childRunId;
    };
  }

  private buildOnSessionBound(scheduleId: string, runId: string): (sessionId: string) => Promise<void> {
    return async (sessionId: string) => {
      if (!sessionId) return;
      // 与 onTurnActive 同款迟到守卫:run 已被强制收口时不再写绑定映射(悬挂
      // 登记会触发 begin 的不变量断言),也不再往已定案 failed 的 run 行补状态。
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt || attempt.phase === 'finalizing') return;
      try {
        this.runIdToBoundSessionId.set(runId, sessionId);
        await this.storage.updateRun(runId, { sessionId });
        this.emitEvent({ type: 'session-bound', scheduleId, runId, sessionId });
        if (this.silencedRuns.has(runId)) {
          this.emitEvent({ type: 'silenced', scheduleId, runId, sessionId });
        }
      } catch (err) {
        this.logger?.warn?.('updateRun(sessionId) failed', err);
      }
    };
  }

  /** 前置检查发生在 session 创建之前，结束后立即把完整结果写到当前 run。 */
  private buildOnPreRunHookCompleted(
    scheduleId: string,
    runId: string,
    firedAt: number,
    onResult?: (result: PreRunHookRunResult) => void,
  ): (result: PreRunHookRunResult) => Promise<PreRunHookCompletionOutcome> {
    return async (result: PreRunHookRunResult) => {
      onResult?.(result);
      let quietFailure = false;
      if (isTransientPrecheckHookFailure(result)) {
        try {
          const outage = this.storage.getTransientPrecheckOutageState
            ? await this.storage.getTransientPrecheckOutageState(scheduleId, runId)
            : { firstUnrecoveredFiredAt: null, lastEscalatedFiredAt: null };
          quietFailure = !shouldEscalateTransientPrecheckFailure(outage, firedAt);
        } catch (err) {
          // 历史查询失败不隐藏原故障，按正常失败提醒。
          this.logger?.warn?.('lookup transient precheck outage state failed', {
            scheduleId,
            runId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (quietFailure && !this.inflightAttempts.has(runId)) {
        quietFailure = false;
      }
      const persistedResult: PreRunHookRunResult = quietFailure
        ? { ...result, transientQuiet: true }
        : result;
      if (quietFailure) {
        this.quietFailedRuns.add(runId);
      }
      try {
        await this.storage.updateRun(runId, { preRunHookResult: persistedResult });
      } catch (err) {
        // 诊断结果落库是 best-effort：短暂 BUSY / I/O 错误不能覆盖已经得到的
        // run / skip / block 业务判定，最终 run 状态仍由 fire 主流程收敛。
        this.logger?.warn?.('persist pre-run hook result failed', {
          runId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { quietFailure };
    };
  }

  /**
   * 构造 onTurnActive 回调:runner 在本轮 turn **被会话接受后**调一次,这才落定
   * sessionId → 本轮 runId 的反向映射(供 resolveInflightRunForSession 解析)。
   * 刻意不在 onSessionBound(send 之前)写——见 sessionIdToRunId 声明处注释:
   * 避免同 session 重叠 run 里被拒的那个覆盖/带走活跃 run 的映射(codex review P2)。
   */
  private buildOnTurnActive(runId: string): (sessionId: string) => void {
    return (sessionId: string) => {
      if (!sessionId) return;
      const attempt = this.inflightAttempts.get(runId);
      // 迟到回调竞态同 onQueueWaitStart:强制收口删除 attempt 后 runner 的
      // continuation 仍可能报 turn active,此时写映射会留下悬挂登记,被下一次
      // begin 的 assertAttemptRegistryInvariants 当成缺陷抛错(codex review P1)。
      if (!attempt || attempt.phase === 'finalizing') return;
      this.sessionIdToRunId.set(sessionId, runId);
      this.runIdToSessionId.set(runId, sessionId);
    };
  }

  /**
   * 构造 onQueueWaitStart 回调:把 run 切进「纯等待」并让出执行槽。
   * 'queued' 期间该 run 不计入并发闸门(见 countSlotsInUse),也不受卡死守卫判定
   * (等一个忙会话是正常状态,不是卡死;排队本身的上限由 runner 侧负责)。
   *
   * 切换时把 lastProgressAt 推到当下:排队那段时间不该算进"多久没反馈"的额度,
   * 否则一条排了很久才被派发的 run 会在刚开始执行时就被守卫误判。
   */
  private buildOnQueueWaitStart(runId: string): () => void {
    return () => {
      const attempt = this.inflightAttempts.get(runId);
      // 迟到回调竞态是**预期**而非状态机缺陷:强制收口把 attempt 置 'finalizing' 后,
      // runner 的异步 continuation 仍可能调进来 —— 与 endQueueWait 同款按 no-op 处理,
      // 不让正常竞态伪装成非法转移错误(review 反馈)。
      if (!attempt || attempt.phase === 'finalizing') return;
      if (!this.transitionAttempt(attempt, 'queued', 'onQueueWaitStart')) return;
      attempt.lastProgressAt = this.clock.now();
      this.logger?.info?.('scheduler: in-flight run entered pure queue wait (slot released)', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, attempt.lastProgressAt),
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.maxConcurrentRuns,
      });
      this.emitRuntimeState();
    };
  }

  /**
   * 构造 endQueueWait 回调 —— 契约见 FireContext.endQueueWait。
   *
   * reclaimSlot=true 时这是一次**原子的占槽尝试**:让出的槽早已被 tick 补上新任务,
   * 所以必须重新过闸门。拿不到就返回 false,由 runner 在 vendor dispatch 之前中断本轮
   * (它有现成的路径:与"目标路由已停用"同款的 abort + rollback)。这样瞬时并发严格
   * 不超过 maxConcurrentRuns —— 上一轮用"让槽配额"把峰值压到 2× 只是缓解,reviewer
   * 指出 2×(默认 16)仍然暴露 CPU / token / 宿主过载,确实如此(review #944 第三轮)。
   *
   * 检查与占位之间没有 await:main 进程单线程,两个同时恢复的排队 run 不会都拿到
   * 最后一个槽。
   */
  private buildEndQueueWait(runId: string): (reclaimSlot: boolean) => boolean {
    return (reclaimSlot: boolean) => {
      const attempt = this.inflightAttempts.get(runId);
      // attempt 已不在(被强制收口 / 已 settle):没有记账要复位,也不必拦调用方。
      if (!attempt) return true;
      if (attempt.phase !== 'queued') return true;
      if (!reclaimSlot) {
        // 本轮不再执行 → 'cancelling':它已经不是纯等待(卡死守卫照常看得住),但也明确
        // 不会执行,所以不该占并发槽 —— 复位成 'running' 会让 slotsInUse 临时超过
        // maxConcurrentRuns、UI 冒出 9/8,也与 endQueueWait 契约里"只复位记账"矛盾
        // (review #944 第十五轮)。
        this.transitionAttempt(attempt, 'cancelling', 'endQueueWait');
        attempt.lastProgressAt = this.clock.now();
        this.emitRuntimeState();
        return true;
      }
      if (this.countSlotsInUse() >= this.maxConcurrentRuns) {
        this.logger?.info?.('scheduler: queued run cannot reclaim a slot, caller must stand down', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId,
          scheduleId: attempt.scheduleId,
          slotsInUse: this.countSlotsInUse(),
          maxConcurrentRuns: this.maxConcurrentRuns,
        });
        return false;
      }
      this.transitionAttempt(attempt, 'running', 'endQueueWait-reclaim');
      attempt.lastProgressAt = this.clock.now();
      this.logger?.info?.('scheduler: queued run reclaimed a slot', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, attempt.lastProgressAt),
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.maxConcurrentRuns,
      });
      this.emitRuntimeState();
      return true;
    };
  }

  /**
   * 构造 onProgress 回调:热路径,只更新时间戳(不落库、不广播 runtime-state ——
   * 每个会话事件广播一次 IPC 会把 renderer 打爆)。卡死守卫读它做判定。
   */
  private buildOnProgress(runId: string): () => void {
    return () => {
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt) return;
      attempt.lastProgressAt = this.clock.now();
      // 刻意**不**清 stallAbortedAt:abort 已经发出后,判据就从"你还在动吗"变成
      // "你停下来了吗"。此时继续冒事件不代表健康(abort 收口本身也会产生事件),
      // 让进展信号重置宽限会让强制释放永远等不到,卡死的槽位又收不回来了。
    };
  }

  /** runner 上报"我投了一条通知"。只记 failure —— 判据理由见 onRunnerNotified。 */
  private buildOnRunnerNotified(runId: string): (kind: 'success' | 'failure') => void {
    return (kind) => {
      if (kind !== 'failure') return;
      const attempt = this.inflightAttempts.get(runId);
      if (attempt) attempt.runnerNotifiedFailure = true;
    };
  }

  /**
   * 守卫收口时是否还需要补一条失败通知。attempt 缺席(理论上不会:本判定跑在
   * finishInflightAttempt 之前)按"没投过"处理 —— 宁可重复,不可静默。
   */
  private needsForcedFailureNotification(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.runnerNotifiedFailure !== true;
  }

  /**
   * 把"系统挂起(合盖睡眠)的那段时间"从卡死判定里剔除。
   *
   * 判定用的是壁钟(clock.now):机器睡 8 小时,醒来第一次心跳看到的 noProgressMs 就是
   * 8 小时,于是把一条完全健康的 run —— 甚至是睡前正在跑长工具的 run —— 直接 abort
   * (review #944 第十二轮 P1)。心跳每 15s 一次,间隔突然出现远大于它的缺口,只可能是
   * 进程被冻结过,不是"对方没动静"。
   *
   * 处置是把所有 in-flight 的时间戳整体前移这段缺口 —— 等价于"睡着的时间不算数",
   * 醒来后各 run 的剩余额度与睡前一致。与 tick 里僵尸清扫的挂起处理同源(SUSPEND_GAP_MS),
   * 只是那边推迟清扫窗口、这边平移判定基准。
   */
  private absorbSuspendGap(now: number): void {
    const last = this.lastHeartbeatAt;
    this.lastHeartbeatAt = now;
    // 基准由 startHeartbeatLoopIfNeeded 播种,正常不会是 0;留作防御(stop 后的迟到回调)。
    if (last === 0) return;
    if (this.suspendGapMs <= 0) return; // 显式关闭(测试默认)
    const gap = now - last - RUN_HEARTBEAT_INTERVAL_MS;
    if (gap <= this.suspendGapMs) return;
    let shifted = 0;
    for (const attempt of this.inflightAttempts.values()) {
      attempt.lastProgressAt += gap;
      if (attempt.stallAbortedAt !== undefined) attempt.stallAbortedAt += gap;
      if (attempt.finalizingSince !== undefined) attempt.finalizingSince += gap;
      if (attempt.storageStallLoggedAt !== undefined) attempt.storageStallLoggedAt += gap;
      if (attempt.lastLongRunningLogAt !== undefined) attempt.lastLongRunningLogAt += gap;
      attempt.startedAt += gap;
      shifted += 1;
    }
    this.logger?.info?.('scheduler: absorbed system-suspend gap into stall accounting', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      gapMs: gap,
      shiftedRuns: shifted,
    });
  }

  /** 真正占用并发槽的 run 数：'queued'（纯等待）与 'cancelling'（已放弃执行）都不计入。 */
  private countSlotsInUse(): number {
    let n = 0;
    for (const attempt of this.inflightAttempts.values()) {
      // 'queued' = 纯等待;'cancelling' = 已决定本轮不执行、正在收口。两者都不占槽。
      if (attempt.phase !== 'queued' && attempt.phase !== 'cancelling') n += 1;
    }
    return n;
  }

  /**
   * 卡死守卫。挂在已有的 15s 心跳 loop 上(不新增定时器),两段式:
   *   1. 无进展超过 runStallMs → abort,给 runner 一个体面收口的机会(它若响应
   *      signal,会走正常的 aborted 终态路径,与用户 pause/delete 同款)。
   *   2. abort 后再过 runStallAbortGraceMs 仍不 settle → 强制收回槽位(见
   *      forceReleaseStalledRun)。槽位释放不能依赖对方配合。
   * 'queued' 的纯等待项不参与判定:等忙会话是正常状态,且它本来就不占槽。
   */
  private enforceStallGuard(now: number): void {
    if (this.runStallMs <= 0) return;
    for (const attempt of [...this.inflightAttempts.values()]) {
      if (attempt.phase === 'queued') continue;
      // script 模式不参与本守卫(review #944 P1)。本守卫的判据是"事件静默",而 script
      // run 的正常形态就是长时间不出声——静默跑两小时的 build / 同步脚本很常见,按"无
      // 反馈"判它卡死是错的语义。script 的超时治理归它自己的 scriptConfig.timeoutMs
      // (用户显式配置,ScriptScheduleRunner 第一方执行)。
      // 残留缺口:没配 timeoutMs 又真卡死的 script 仍会长期占槽,只能靠用户 pause/delete
      // (script runner 第一方接 signal,abort 对它有效)。要根治应给 script 补默认超时,
      // 属独立改动,不塞进本 PR。
      if ((attempt.executionMode ?? 'agent') === 'script') continue;
      // 强制收口只针对"runner 在场却不理 abort"这一种卡死。runner 不在场的两端都不能
      // 走强制收口,共同点是 abort 无从下手、而删掉 attempt 会让这条 fire 从槽位记账和
      // 守卫视野里一起消失 —— 挂起的 await 一旦返回它还会继续往下写:
      //   - controller 未注册:fire 卡在 claimDueFire / insertRun / runNow 的 storage.get
      //     上,runner 根本没启动(review #944 第五轮 P1);
      //   - phase === 'finalizing':runner 已经返回,但终态落库(updateRun / get / update)
      //     卡住。此时 unregisterInflight 已经摘掉 controller,"controller 缺席"并不等于
      //     "这条 fire 结束了" —— 第五轮我在 forceReleaseStalledRun 里正是这么断言的,
      //     于是 finalizing 卡死会被当成已收口而删掉 attempt,run 行停在 'running'、
      //     自动认领清空的 nextFireAt 也没人补,任务停摆到重启(第六轮 P1)。
      // 两端一律保持追踪(继续占槽、继续出现在诊断快照里)并节流告警。本地 SQLite 卡住
      // 一小时意味着整个宿主已经不可用,不是单条 run 能自愈的层级;真值得做的是把它暴露
      // 出来,而不是悄悄把账做平。
      if (!attempt.controllerRegistered || attempt.phase === 'finalizing') {
        // 先过阈值:正常 fire 也会有几毫秒处于这两个窗口,不能一进窗口就报卡死。
        // finalizing 从进入该阶段起算 —— 守卫 abort 生效的正常路径下 lastProgressAt
        // 已经旧了整个 runStallMs,用它判定会在落库刚开始那一刻就误报(见 finalizingSince)。
        const wedgedSince =
          attempt.phase === 'finalizing'
            ? attempt.finalizingSince ?? attempt.lastProgressAt
            : attempt.lastProgressAt;
        if (now - wedgedSince < this.runStallMs) continue;
        this.logStorageStall(attempt, now, now - wedgedSince);
        continue;
      }
      if (attempt.stallAbortedAt === undefined) {
        if (now - attempt.lastProgressAt < this.runStallMs) continue;
        attempt.stallAbortedAt = now;
        this.logger?.warn?.('scheduler: run stalled with no progress, aborting', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          ...this.describeInflightRun(attempt, now),
          noProgressMs: now - attempt.lastProgressAt,
          runStallMs: this.runStallMs,
        });
        try {
          this.inflightControllers.get(attempt.runId)?.abort();
        } catch (err) {
          this.logger?.warn?.('scheduler: stall abort threw', err);
        }
        continue;
      }
      if (now - attempt.stallAbortedAt < this.runStallAbortGraceMs) continue;
      // fire-and-forget 必须自带 catch:本函数跑在心跳定时器回调里,emitEvent 的
      // listener 抛错会变成 unhandled rejection 并可能拖垮宿主进程(review P2)。
      void this.forceReleaseStalledRun(attempt, now).catch((err) => {
        this.logger?.error?.('scheduler: forceReleaseStalledRun threw', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId: attempt.runId,
          scheduleId: attempt.scheduleId,
          error: String(err),
        });
      });
    }
  }

  /**
   * runner 不在场的卡死(前置 await 未注册 controller / 终态落库卡住)的告警。不做处置,
   * 只保证可发现 —— 见 enforceStallGuard 里的理由。心跳每 15s 重入,按 runStallMs 节流。
   */
  private logStorageStall(attempt: InflightAttempt, now: number, wedgedMs: number): void {
    const last = attempt.storageStallLoggedAt;
    if (last !== undefined && now - last < this.runStallMs) return;
    attempt.storageStallLoggedAt = now;
    this.logger?.error?.(
      attempt.controllerRegistered
        ? 'scheduler: run stalled while persisting its terminal state — storage await appears wedged'
        : 'scheduler: run stalled before its abort controller was registered — storage await appears wedged',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, now),
        wedgedMs,
        runStallMs: this.runStallMs,
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.maxConcurrentRuns,
      },
    );
  }

  /**
   * 强制收回一条卡死 run 的槽位并就地收口。abort 没能让 runner settle 时的最后手段。
   *
   * 收口顺序与 fireOneInner 的失败分支保持一致:先落 run 行终态,再按 recurring
   * 语义重排 schedule。**必须重排** —— claimDueFire 已把 nextFireAt 清空,不补排的话
   * 这条 recurring 任务会静默停摆到下次进程重启(与 rescheduleAfterSweep 同款理由)。
   *
   * run 记 'failed' 而不是 'aborted':卡死是异常,必须可见(红点 + 按任务 notify
   * 配置通知)。'aborted' 在 UI 上呈现为"用户中断",会把故障伪装成正常操作。
   */
  private async forceReleaseStalledRun(attempt: InflightAttempt, now: number): Promise<void> {
    const { runId, scheduleId } = attempt;
    // 竞态收窄:runner 在宽限最后一刻 settle 时,fire 的 finally 已经同步摘掉
    // controller、正在走自己的终态收口。此时不抢 —— 否则会把一次真实成功记成
    // failed。controller 还在 = runner 确实没动静,继续强制收口。
    //
    // 让位时**不删 attempt**:controller 缺席只说明"runner 返回了",不说明"这条 fire
    // 结束了" —— 它可能正卡在终态落库上。删掉就等于让一条仍在往下写的 fire 从槽位记账
    // 和守卫视野里一起消失(第六轮 P1)。槽位一律由 fire 自己的 finally 经
    // finishInflightAttempt 释放;真卡住了就留在账上,由 logStorageStall 持续暴露。
    if (!this.inflightControllers.has(runId)) return;
    // 摘 controller + 转 'finalizing':同步完成,保证本轮之后的 tick / 守卫都不再重复
    // 走强制收口(phase='finalizing' 会被守卫分流到 logStorageStall 那条只观测的分支)。
    //
    // **attempt 留到收口真正结束再删**(第七轮 P1)。下面的 updateRun / 重排若卡住,提前
    // 删掉 attempt 就等于:run 行还停在 'running'、自动认领清空的 nextFireAt 还没补,而这
    // 条 run 已经从槽位记账和守卫视野里一起消失 —— 与第六轮修的 runner-finalization
    // 同一个坑,只是这次发生在强制收口自己的落库上。槽位统一由下面 finally 里的
    // finishInflightAttempt 释放;真卡住就留在账上,由 logStorageStall 持续暴露。
    this.abandonedRuns.add(runId);
    this.inflightControllers.delete(runId);
    this.transitionAttempt(attempt, 'finalizing', 'force-release');
    const set = this.inflightByschedule.get(scheduleId);
    if (set) {
      set.delete(runId);
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.resolveTerminalSessionId(
      runId,
      undefined,
      this.activeSchedules.get(scheduleId)?.targetSessionId,
    );
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) this.sessionIdToRunId.delete(sessionId);
      this.runIdToSessionId.delete(runId);
    }
    this.runIdToBoundSessionId.delete(runId);
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);
    this.consecutiveDeferrals.delete(scheduleId);
    const noProgressMs = now - attempt.lastProgressAt;
    this.logger?.error?.('scheduler: force-releasing stalled run slot (runner never settled)', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, now),
      noProgressMs,
      abortGraceMs: this.runStallAbortGraceMs,
      // 槽位在下面的收口结束后才释放,所以这里的 slotsInUse 仍含本条。
      slotsInUse: this.countSlotsInUse(),
      slotReleasePending: true,
      maxConcurrentRuns: this.maxConcurrentRuns,
    });
    this.emitRuntimeState();
    // 认领 attempt 的清理权,**必须紧贴 try**:此后只有下面的 finally 能删它。
    // 否则一条迟到 settle 的 runner(在 abandonedRuns 标记之后、收口 await 期间返回)
    // 会让 fireOne / runNow 自己的外层 finally 先把 attempt 删掉 —— 未完成的收口
    // 就此从槽位记账和守卫视野里消失,落库若卡住,run 行停在 'running'、自动认领清空的
    // nextFireAt 也没人补,而新任务照常放行(review #944 第十三轮 P1)。
    attempt.forceReleaseOwnsCleanup = true;
    try {
      await this.finishForceReleasedRun(attempt, now, noProgressMs, sessionId);
    } finally {
      // 唯一的槽位释放出口(收口成功 / 落库失败 / 抛错都要走到)。
      attempt.forceReleaseOwnsCleanup = false;
      this.finishInflightAttempt(runId);
    }
  }

  /** forceReleaseStalledRun 的收口段:落 run 行终态 + 恢复排期。见那里的注释。 */
  private async finishForceReleasedRun(
    attempt: InflightAttempt,
    now: number,
    noProgressMs: number,
    sessionId?: string,
  ): Promise<void> {
    const { runId, scheduleId } = attempt;
    const errorMsg =
      `run stalled: no progress for ${Math.round(noProgressMs / 60_000)}min ` +
      `and did not stop within ${Math.round(this.runStallAbortGraceMs / 1000)}s of abort`;
    // 终态落库失败时**不能**继续按"已收口"广播:那样 UI 会显示 failed,而 DB 行仍是
    // 'running' 并稍后被僵尸清扫改成 interrupted,两边对不上(review P1)。此时槽位已经
    // 收回(目的达到),run 行交给心跳过期后的清扫兜底,并显式告警。
    let persisted = false;
    try {
      persisted = (await this.storage.updateRun(runId, {
        status: 'failed',
        finishedAt: now,
        errorMsg,
        ...(sessionId ? { sessionId } : {}),
      })) !== null;
    } catch (err) {
      this.logger?.warn?.('scheduler: stalled run updateRun failed', { runId, error: String(err) });
    }
    if (!persisted) {
      this.logger?.error?.(
        'scheduler: stalled run terminal state not persisted; leaving row to the stale-run sweep',
        { schedulerInstanceId: this.schedulerInstanceId, processId: this.processId, runId, scheduleId },
      );
      // 不广播 failed —— 不制造一个数据库里不存在的终态(UI 会显示失败,DB 行却还是
      // 'running' 并稍后被清扫改成 interrupted,两边分叉)。
      //
      // 但**排期照旧要恢复**:run 行的终态与 schedule 的下次触发是两件独立的事。
      // 自动 claim 已经清空 nextFireAt,这里若一并跳过重排,周期任务会静默停摆到
      // 进程重启 —— 上一轮为修"落库失败仍广播 failed"加的 early return 恰好引入了
      // 这个新问题(review #944 第三轮)。
      await this.replanAfterStalledClaim(attempt, now);
      this.emitEvent({ type: 'changed', scheduleId });
      // **通知也照旧要投**。它与 'failed' 事件是两条独立通道:不广播事件是为了不让 UI
      // 和 DB 分叉,但这一轮确实失败了,用户配的桌面 / 飞书提醒不该因为一次写盘失败就
      // 消失。尤其是 runner 迟到 settle 的那条竞态:它已经因为 isRunAbandoned 而主动
      // 让出了通知权,这里再跳过就等于两边都不投,用户什么都收不到
      // (review #944 第十五轮 P1)。
      if (this.needsForcedFailureNotification(runId)) {
        void this.notifyForcedFailure(scheduleId, runId, errorMsg);
      }
      return;
    }
    this.emitFailed(scheduleId, runId, errorMsg, sessionId);
    // 迟到 settle 的 runner 可能已经先投过失败通知(第十三轮起 attempt 在收口期间保留,
    // 所以 onRunnerNotified 的记录此刻是可读的)。两侧都自查才能做到"恰好一条":
    // runner 先投 → 这里跳过;这里先投 → runner 经 isRunAbandoned 跳过
    // (review #944 第十四轮 P1)。
    if (this.needsForcedFailureNotification(runId)) {
      void this.notifyForcedFailure(scheduleId, runId, errorMsg);
    }
    // 重排:**不能**复用 rescheduleAfterSweep —— 它遇到"该 schedule 仍有 running 行"
    // 就放弃补排,而同一 schedule 上并发的 runNow 正好构成这种情形;runNow 收口只写
    // lastFinishedAt、从不重排,于是没人恢复排期,任务永久停摆(review P1)。这里明确
    // 知道被弃的是一个自动 claim,直接按 recurring 语义补排。
    await this.replanAfterStalledClaim(attempt, now);
    this.emitEvent({ type: 'changed', scheduleId });
  }

  /**
   * 卡死自动 claim 的排期补偿。语义与 fireOneInner 的正常重排一致:读回真实行(run
   * 期间用户可能改过 cron / 暂停 / 删除)、尊重 manual 与已消耗的一次性任务、不覆盖
   * 已 paused 的行。与 rescheduleAfterSweep 的唯一区别:不因"还有别的 running 行"
   * 而放弃 —— 调用方已经确定这条自动 claim 的排期需要恢复。
   *
   * **只补偿自动 claim**。runNow 从不认领自动触发、也从不改 nextFireAt(见 runNow 顶注:
   * "手动触发不应改变下一次按 cron 排定的时间"),所以强制收口一条卡死的手动 run 时不能
   * 顺手补排:那会替一个自己没持有的 claim 写排期 —— 同 schedule 上真正在跑的自动 run
   * 可能与新排出来的这次重叠,一次性任务还会因为 lastFiredAt 尚未落定而被当成没消耗过、
   * 就此复活(第六轮 P1)。手动 run 卡死只收自己的槽位和 run 行。
   *
   * recurring=false 的自动 claim 走**过期**而不是重排 —— 见函数体内注释(第七轮 P1)。
   */
  private async replanAfterStalledClaim(plan: StalledClaimPlan, now: number): Promise<void> {
    const { scheduleId } = plan;
    // 每次**签发**一个单调递增的序号:同一凭据换发出来的补排与被换发取代的那次
    // 共享 startedAt,只按登记时刻分不出先后(Codex P1 on #12087)。
    const attempt: ReplanAttempt = {
      ...plan,
      issueSeq: (this.replanIssueSeq += 1),
      generation: this.listActiveGeneration,
    };
    this.replanLatestIssue.set(scheduleId, attempt.issueSeq);
    try {
      const settled = await this.applyStalledClaimReplan(attempt, now);
      // **任何确定性结论都要摘除重试凭据**:补上了 / 行已删 / 已 paused / 已消耗 /
      // 别的路径已经补过。只要还留着,这条凭据就永久上膛 —— 等那次合法触发被认领、
      // nextFireAt 又被清空时,重叠的 tick 会把这条陈旧重试再应用一次,凭空排出一次
      // 触发,与正在跑的那一轮重叠(第十八轮 P1:上一版只在 try 尾部 delete,函数体里
      // 每一个早退分支都绕过了它)。
      //
      // 但只摘**自己这一轮**的凭据:比它新的一次已经签发时,迟到的结论不碰凭据 ——
      // 摘了就没人接手它按故障前时刻写下的排期,任务停在没有 nextFireAt 的状态
      // (Codex P1 on #12087)。
      if (this.isSupersededReplanAttempt(scheduleId, attempt)) return;
      if (settled && attempt.generation === this.listActiveGeneration) {
        this.pendingReplans.delete(scheduleId);
        return;
      }
      // 没做成(本次没写成),或本次已被代次换发(它写下的排期可能按故障前时刻算出):
      // 凭据继续/重新上膛,由后续 tick 重试 —— 换发出来的那次按恢复时刻接管排期。
      this.pendingReplans.set(scheduleId, {
        scheduleId,
        runId: attempt.runId,
        startedAt: attempt.startedAt,
        source: attempt.source,
      });
    } catch (err) {
      // 只有"这次没做成"才保留/上膛,由后续 tick 重试(见 retryPendingReplans)。
      // 同样只碰自己这一轮:旧一轮迟到的失败不能把新 run 的凭据换成自己的陈旧副本
      // (Codex P1 on #11577);也不能在换发出来的那次已经成功之后把凭据重新上膛 ——
      // 那样下一轮会给已经被新 run 认领的任务再排一次触发,跨实例重叠执行
      // (Codex P1 on #12087)。
      if (!this.isSupersededReplanAttempt(scheduleId, attempt)) {
        this.pendingReplans.set(scheduleId, {
          scheduleId,
          runId: attempt.runId,
          startedAt: attempt.startedAt,
          source: attempt.source,
        });
      }
      this.logger?.warn?.('scheduler: replan after stalled run failed — queued for retry', {
        scheduleId,
        runId: attempt.runId,
        error: String(err),
      });
    }
  }

  /**
   * 本次补排是不是已经被**更新的一次签发**顶替了。
   *
   * 两条尺子:
   * - 队列里已经放着更新一轮的凭据 → 本轮结论不能碰它(Codex P1 on #11577)。
   * - 签发序号比本轮新的一次已经发出 → 本轮迟到的结论(无论成功还是失败)都不再碰
   *   凭据。同一凭据换发出来的补排与被换发取代的那次共享 startedAt,只按登记时刻
   *   分不出先后:换发出来的那次先成功、旧那次随后失败时,旧那次会把已经摘掉的
   *   凭据重新上膛,之后每个 tick 都给已经被新 run 认领的任务再排一次触发
   *   (Codex P1 on #12087)。
   */
  private isSupersededReplanAttempt(scheduleId: string, attempt: ReplanAttempt): boolean {
    const tracked = this.pendingReplans.get(scheduleId);
    if (tracked && tracked.startedAt > attempt.startedAt) return true;
    const latest = this.replanLatestIssue.get(scheduleId);
    return latest !== undefined && latest > attempt.issueSeq;
  }

  /**
   * 行里的 nextFireAt 是不是某次**已被换发取代**的补排写下的值(退役写入)。
   *
   * 指纹是**签发身份**:每次补排落笔都留一份收据(见 replanWriteReceipts),行里的
   * 排期与收据记的那一版 **CAS 身份**一致(说明这个值确实是我们写下的),且那次签发
   * 已被更新的一次取代(签发序号更小)或发端于上一代次(存储从失败中恢复过),才算
   * 退役写入。
   *
   * 拿「已经到期」当指纹是错的:并发闸门会刻意让合法到期的任务 nextFireAt 停在
   * 过去(等槽位),用户在补排挂起期间改出的排期也会在恢复前到期 —— 那些行不是退役
   * 写入。拿时间当指纹会把它们 CAS 到未来、静默吞掉一次该触发的任务
   * (Codex P1 on #12087 的第二轮复评)。
   *
   * 光比 nextFireAt 的**数值**同样不够:旧补排写入的时间 X 与用户改 cadence 后恰好
   * 算出的时间值可能相同,只比数值会把用户那一版当成退役写入接管掉,静默跳过用户
   * 这次的触发。指纹因此绑在写入时那一版的 CAS 身份 + 行修订上(Codex P1 on #12087
   * 的第五、六轮复评):CAS 字段存在 ABA —— 用户改走 cadence 再改回原表达式时,
   * 这些字段与 nextFireAt 可能再次与旧收据相同,只有 `updatedAt` 被用户那次更新
   * 推进过。
   */
  private isRetiredReplanWrite(scheduleId: string, row: Schedule | undefined): boolean {
    if (!row || row.nextFireAt === undefined) return false;
    const receipt = this.replanWriteReceipts
      .get(scheduleId)
      ?.find((r) => r.identity === replanWriteIdentity(row));
    if (!receipt) return false;
    const latest = this.replanLatestIssue.get(scheduleId);
    const superseded = latest !== undefined && receipt.issueSeq < latest;
    const olderGeneration = receipt.generation < this.listActiveGeneration;
    return superseded || olderGeneration;
  }

  /**
   * 记下这次补排写下的排期(签发收据),供后续补排识别退役写入。
   *
   * 先用发起时的快照登记,让「数据库已落笔但回包仍挂起」的恢复路径也有收据可认。
   * 若写入成功,再用存储返回的持久行修订校准身份:CAS 不比较 name / prompt 等元数据,
   * 另一实例可能在 UPDATE 真正执行前只推进了 `updatedAt`,但调度字段仍允许这次写入。
   */
  private recordReplanWrite(
    scheduleId: string,
    value: number,
    issueSeq: number,
    base: Schedule,
  ): ReplanWriteReceipt {
    const receipts = this.replanWriteReceipts.get(scheduleId) ?? [];
    const receipt: ReplanWriteReceipt = {
      value,
      issueSeq,
      generation: this.listActiveGeneration,
      identity: replanWriteIdentity({ ...base, nextFireAt: value }),
    };
    receipts.push(receipt);
    this.replanWriteReceipts.set(scheduleId, receipts);
    return receipt;
  }

  /** 成功回包提供实际持久化修订;更新时仍在账本里的那一份签发收据。 */
  private refreshReplanWriteReceipt(
    scheduleId: string,
    receipt: ReplanWriteReceipt,
    persisted: Schedule,
  ): void {
    if (!this.replanWriteReceipts.get(scheduleId)?.includes(receipt)) return;
    receipt.identity = replanWriteIdentity(persisted);
  }

  /** 这次写入落空(CAS 败 / 失败):行里不会有这个值,收据作废。 */
  private dropReplanWrite(scheduleId: string, value: number, issueSeq: number): void {
    const receipts = this.replanWriteReceipts.get(scheduleId);
    if (!receipts) return;
    const rest = receipts.filter((r) => !(r.value === value && r.issueSeq === issueSeq));
    if (rest.length === 0) this.replanWriteReceipts.delete(scheduleId);
    else this.replanWriteReceipts.set(scheduleId, rest);
  }

  /** 这次写入落地:行里只剩这个值,更早的收据作废。 */
  private settleReplanWrite(scheduleId: string, value: number, issueSeq: number): void {
    const receipts = this.replanWriteReceipts.get(scheduleId);
    if (!receipts) return;
    const rest = receipts.filter((r) => r.issueSeq >= issueSeq);
    if (rest.length === 0) this.replanWriteReceipts.delete(scheduleId);
    else this.replanWriteReceipts.set(scheduleId, rest);
  }

  /**
   * 用户改动动到**排期语义**时作废该任务名下的全部补排收据。
   *
   * 退役写入的指纹是「写入时那一版的 CAS 身份 + nextFireAt 值」(见
   * replanWriteIdentity)。用户把 cadence 改走再改回原表达式时,落库后的 CAS 字段
   * 与 nextFireAt 可能再次与旧收据逐项相同(ABA)—— 所以指纹本身认不出"这行是用户
   * 改回来的"。解法不在指纹里堆更多字段,而是**在源头作废**:用户的编辑只要改了排期
   * 字段,这一版就不再是任何一次补排写下的排期,收据全部作废。
   *
   * 只改 name / prompt 等元数据时**不动作排期字段**,按语义 nextFireAt 原样保留 ——
   * 那份排期仍是补排写下的那一个,收据必须继续有效(Codex P1 on #12087 的第十轮复评)。
   */
  private invalidateReplanWriteReceipts(scheduleId: string): void {
    if (this.replanWriteReceipts.delete(scheduleId)) {
      this.logger?.info?.('scheduler: invalidated replan write receipts after a scheduling edit', {
        scheduleId,
      });
    }
  }

  /**
   * replanAfterStalledClaim 的函数体。
   *
   * 返回 true = 结论已定(凭据可以摘掉);返回 false = 这次没做成 —— 本次补排已被
   * 退役(代次前进,换发出来的那次接手),凭据继续上膛,不能摘。
   * 抛错同样表示"这次没做成",由调用方决定重试。
   */
  private async applyStalledClaimReplan(attempt: ReplanAttempt, now: number): Promise<boolean> {
    const { scheduleId } = attempt;
    if (attempt.source !== 'automatic') {
      this.logger?.info?.('scheduler: skipping replan for stalled non-automatic run', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        scheduleId,
        runId: attempt.runId,
        source: attempt.source,
      });
      return true;
    }
    {
      // 代次快照:代次前进(listActive 从失败恢复)说明本次补排已被退役 —— 换发出来
      // 的那次会按恢复时刻落笔,本次不落笔(Codex P1 on #12087)。
      const generation = this.listActiveGeneration;
      const current = await this.replanStorage.get(scheduleId);
      if (!current) return true; // 行已删,无需补排
      if (current.status !== 'active') return true; // paused / expired:resume 时自己会重算
      if (await this.expireSchedule(current, now, undefined, this.replanStorage)) return true;
      if (this.listActiveGeneration !== generation) {
        // 本次补排已被退役:让换发出来的那次落笔。凭据继续上膛 —— 换发出来的那次
        // 补排要靠它才发得出去(它按同一个凭据换发),摘掉就永远发不出去了。
        this.logger?.info?.('scheduler: retired replan skipped before writing', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          scheduleId,
          runId: attempt.runId,
        });
        return false;
      }
      // 行里已经有排期 —— 那是别的路径补上的(用户改的 / 别的实例写的 / 正常重排
      // 写的),照旧不覆盖。
      //
      // 唯一要接管的是**退役写入**:某次已被换发取代(或发端于上一代次)的补排写进库
      // 里的排期 —— 它按故障前的时刻算出,长故障之后那个时刻已经落在过去,任务会在
      // 恢复后立即补跑,而不是从恢复时刻重新计时(Codex P1 on #12087)。
      //
      // 指纹必须是**签发身份**而不是「已经到期」:并发闸门会刻意让合法到期的任务
      // nextFireAt 停在过去(等槽位才派发),用户在补排挂起期间改出的排期也会在恢复
      // 前到期 —— 那些行不是退役写入。拿时间当指纹会把它们 CAS 到未来并摘掉凭据,
      // 静默吞掉一次该触发的任务(Codex P1 on #12087 的第二轮复评)。
      const retiredWrite = this.isRetiredReplanWrite(scheduleId, current);
      if (current.nextFireAt !== undefined && !retiredWrite) return true;
      // 一次性任务(Once)必须**过期**而不是重排。强制收口没走 fireOneInner 的正常终态段,
      // lastFiredAt 从未落定,computeNextFireAt 因此把它当成"还没跑过"又排一次 —— 一个
      // 失败的 Once 任务会自己再跑一遍(第七轮 P1)。这里补上正常路径的那套写入:记下
      // 这次已消耗的触发 + 置 expired + 清 nextFireAt。
      // lastFiredAt 用 attempt.startedAt(登记时刻):强制收口路径手里没有 run 行的
      // firedAt,两者只差一次 claim 的毫秒级延迟。
      //
      // manual 排除在外(防御性):manual 的 nextFireAt 永不被设置,tick 也就永远不会产生
      // 自动 attempt,这个分支理论上到不了 manual 行;但真到了也不能把它标 expired ——
      // 那会让一个"只按需手动跑"的任务在 UI 上变成已过期。
      if (!current.recurring && !current.manual) {
        const updated = await this.expireStalledOneShot(scheduleId, current, attempt, now);
        if (updated) return true;
        // CAS 落空:行已经被改过。**不能**就此收尾 —— 用户可能把这条一次性任务改
        // 成了周期任务,而改「recurring」本身不触发重算(重算的触发字段是 cron /
        // 时区 / interval / manual / 截止时间),于是新版仍是 active 且 nextFireAt
        // 为空:按一次性语义收尾,这条任务就停摆到进程重启(周期 DB sync 只重灌行、
        // 不补 nextFireAt,Codex P1 on #12087 的第五轮复评)。回读新版,按它自己的
        // recurring 语义补排。
        const fresh = await this.replanStorage.get(scheduleId);
        if (
          fresh &&
          fresh.status === 'active' &&
          fresh.recurring &&
          !fresh.manual &&
          fresh.nextFireAt === undefined
        ) {
          // await 而不是直接 return 那个 promise:直接 return 会让 async 栈里
          // 少掉本函数这一帧(调用栈被压平),按栈认「补排路径」的调用方会认不出
          // 这次写入。结论照样要往外传(见下面的 settled)。
          const settled = await this.replanRecurringSchedule(scheduleId, fresh, attempt, now);
          return settled;
        }
        return true;
      }
      const settled = await this.replanRecurringSchedule(scheduleId, current, attempt, now);
      return settled;
    }
  }

  /**
   * 一次性任务的过期落笔(卡死收口路径):记下这次已消耗的触发 + 置 expired +
   * 清 nextFireAt —— 与 fireOneInner 的正常终态段一致。
   *
   * lastFiredAt 用 attempt.startedAt(登记时刻):强制收口路径手里没有 run 行的
   * firedAt,两者只差一次 claim 的毫秒级延迟。
   *
   * CAS 落空返回 null:行在这期间又被改过(用户改了 cadence / 截止时间 /
   * recurring),过期没有落笔 —— 缓存里此刻是用户改好的新版,顺手删掉的话 due
   * 循环要等下一次 30 秒 DB 同步才重新看到它,期间该触发的任务被延后
   * (Codex P2 on #12087)。
   */
  private async expireStalledOneShot(
    scheduleId: string,
    row: Schedule,
    attempt: ReplanAttempt,
    now: number,
  ): Promise<Schedule | null> {
    const updated = await this.replanStorage.update(scheduleId, {
      lastFiredAt: attempt.startedAt,
      lastFinishedAt: now,
      status: 'expired',
      nextFireAt: undefined,
    }, row);
    // 只有真落笔过期了才把缓存里的这条摘掉。
    if (updated?.status === 'expired') this.activeSchedules.delete(scheduleId);
    this.logger?.info?.('scheduler: expired one-shot schedule after stalled run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      scheduleId,
      runId: attempt.runId,
      persisted: updated !== null,
    });
    return updated;
  }

  /**
   * 按 fresh 这一版算出下一次排期并落笔(CAS + 签发收据)。返回落笔后的行,
   * 落空返回 null(CAS 败:行在这期间又被改过)。
   *
   * 收据在**发写之前**登记:覆盖「已落库但回包挂起」的恢复路径 —— 那种情况下
   * 我们没有拿到回包,却已经写下了 nextFireAt,后续补排要能认出「这是谁写的」。
   */
  private writeReplanNextFireAt(
    scheduleId: string,
    fresh: Schedule,
    freshNext: number,
    attempt: ReplanAttempt,
  ): Promise<Schedule | null> {
    const write = this.replanStorage.update(scheduleId, { nextFireAt: freshNext }, fresh, 'replan');
    const receipt = this.recordReplanWrite(scheduleId, freshNext, attempt.issueSeq, fresh);
    void write.then(
      (row) => {
        if (row) {
          this.refreshReplanWriteReceipt(scheduleId, receipt, row);
          this.settleReplanWrite(scheduleId, freshNext, attempt.issueSeq);
        } else this.dropReplanWrite(scheduleId, freshNext, attempt.issueSeq);
      },
      () => this.dropReplanWrite(scheduleId, freshNext, attempt.issueSeq),
    );
    return write;
  }

  /**
   * 周期任务(或被用户改成周期任务的一次性任务)的补排落笔。
   *
   * CAS:这一版读到的行必须还是当前行才能落笔。
   * 补排可能在途很久(存储写通道挂死),期间代次前进会换发第二次补排;第二次
   * 先把按恢复时刻算出的排期写进库,第一条旧 RPC 随后恢复 —— 它按故障前时刻
   * 算出的值会把新排期盖回去,周期任务因此可能提前或重复触发(Codex P1 on
   * #12087)。CAS 让两者只有一次能落地:换发出来的那次写入之后,行已经不是
   * 读到的这一版,旧的那次写入落空(返回 null),既不覆盖持久行,也不覆盖缓存。
   * 落笔前先留收据:这次写下的排期值要能被后续补排认出「这是谁写的」——
   * 退役写入的识别靠签发身份 + 写入时那一版的 CAS 身份,不靠「这个值是不是已经
   * 过期」(见 isRetiredReplanWrite)。
   *
   * 返回 true = 结论已定(凭据可以摘掉);返回 false = 这次没做成 —— 行在我们
   * 落笔期间又被改过,还没拿到确定结论,凭据继续上膛,由后续 tick 重试。
   */
  private async replanRecurringSchedule(
    scheduleId: string,
    current: Schedule,
    attempt: ReplanAttempt,
    now: number,
  ): Promise<boolean> {
    const next = computeNextFireAt(current, now, { ignorePersistedNextFireAt: true });
    if (next === undefined) return true; // manual:按语义不续命
    const write = this.writeReplanNextFireAt(scheduleId, current, next, attempt);
    let updated = await write;
    if (!updated) {
      // CAS 落空:读之后行被别人改过 —— 用户改了任务,或者被退役的那次补排把按
      // 故障前时刻算出的旧排期写了进去(**旧 RPC 先落地**的那一种顺序,CAS 只
      // 挡住了"新写先落库")。重读一次,按**回读到的那一版自己的语义**重新判定:
      //
      // - 行里是**退役写入**(按签发身份认,不看它是否已经到期)→ 用按恢复时刻
      //   算出的值接管。
      // - 行里**没有排期**(nextFireAt 为空)→ 这条任务当下没有下一次触发的时间。
      //   周期任务按它自己的 cadence 从恢复时刻补排;一次性任务按一次性语义过期
      //   (这次触发已经被消耗掉了)。
      // - 行里有排期且不是退役写入 → 保留对方的结果:用户改的 cadence 优先于
      //   我们算的值(Codex P1 on #12087)。
      const fresh = await this.replanStorage.get(scheduleId);
      if (
        fresh &&
        fresh.status === 'active' &&
        this.isRetiredReplanWrite(scheduleId, fresh)
      ) {
        const freshNext = computeNextFireAt(fresh, now, { ignorePersistedNextFireAt: true });
        if (freshNext !== undefined) {
          updated = await this.writeReplanNextFireAt(scheduleId, fresh, freshNext, attempt);
          // 接管写也落空:行里留着的是按故障前时刻算出的旧排期,长故障之后已经落在
          // 过去 —— 恢复后立即补跑 / 与新一轮重叠。这次没做成,凭据继续上膛,由后续
          // tick 重试(Codex P1 on #12087)。
          if (!updated) return false;
        }
      } else if (
        fresh &&
        fresh.status === 'active' &&
        !fresh.manual &&
        fresh.nextFireAt === undefined
      ) {
        if (fresh.recurring) {
          // 新版仍是周期任务却没有排期:并发的手动触发(runNow)只落 lastFiredAt /
          // lastFinishedAt、**从不恢复** nextFireAt,于是这一版仍是没有排期的
          // 周期任务。不补排的话它不会被触发(没有排期),周期 DB sync 也只重灌行、
          // 不补 nextFireAt —— 任务停摆到进程重启(Codex P1 on #12087)。按它自己
          // 的 cadence 从恢复时刻补排。
          const freshNext = computeNextFireAt(fresh, now, { ignorePersistedNextFireAt: true });
          if (freshNext !== undefined) {
            updated = await this.writeReplanNextFireAt(scheduleId, fresh, freshNext, attempt);
            // 补排写也落空:又一个并发写(再一次 runNow / 用户编辑)在回读之后落了
            // 一笔,行仍是没有排期的周期任务。收尾会把重试凭据摘掉,而 runNow 收口与
            // 周期 DB sync 都不补 nextFireAt —— 任务停摆到进程重启。这次没做成,
            // 凭据继续上膛,由后续 tick 重试(Codex P1 on #12087)。
            if (!updated) return false;
          }
        } else {
          // 新版是**一次性**任务:用户在补排挂起期间把周期任务改成了一次性(改
          // 「recurring」本身不触发重算,于是新版是 active 且 nextFireAt 为空),
          // 而这次触发已经被卡死的那一轮消耗掉 —— 按一次性语义它应当**过期**。
          //
          // 不处理的话这条行既不会被触发(没有排期),也不会自动过期(周期 DB sync
          // 只重灌行、不补 nextFireAt),只能等进程重启才被当成"还没跑过"重新排
          // 一次 —— 一次性任务因此多跑一轮(Codex P1 on #12087)。
          //
          // 过期写入再落空说明行又被改过:这次没做成,凭据继续上膛,由后续 tick
          // 重试(重试时按新一版重新判定)。
          const expired = await this.expireStalledOneShot(scheduleId, fresh, attempt, now);
          return expired !== null;
        }
      }
    }
    if (updated && updated.status === 'active') {
      this.activeSchedules.set(scheduleId, updated);
    }
    this.logger?.info?.('scheduler: replanned schedule after stalled run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      scheduleId,
      runId: attempt.runId,
      nextFireAt: next,
      persisted: updated !== null,
    });
    return true;
  }

  /**
   * 重试上一次因存储瞬时错误而没做成的排期补偿。每个 tick 跑一次,顺序、串行、不并发 ——
   * 队列通常是空的,非空时也只有个别条目(卡死本身是罕见事件)。
   * 仍失败的条目留在队列里等下一个 tick;成功或确定无需补排的由 replanAfterStalledClaim
   * 自己摘除。
   *
   * **在途的那一条不重入**:预闸门超时只放弃「等」,活儿还在跑(补排卡在一次永远不
   * 返回的 storage 调用上)。条目要等这次补排 settle 才摘掉,所以后续 tick 若再对
   * 同一条任务起一份,存储故障期间就会每 tick 堆一次调用,把 due-fire 饿死
   * (Codex P1 on #11577)。
   *
   * 压制按 **runId** 判定,不只看 scheduleId:凭据是单条的,上一轮的补排永久挂死
   * 时,任务仍可能被编辑重新触发、又跑挂新一轮,新 run 的凭据顶替旧条目。此时旧
   * 那一轮的在途登记还在,只看 scheduleId 会让后续每个 tick 都跳过,新 run 的补排
   * 永远发不出去 —— 它认领过的任务没有 nextFireAt,直到进程重启才恢复
   * (Codex P1 on #11577)。换了 run 就放行新补排,旧那一轮的迟到结论由
   * ownsPendingReplan 拦在凭据外面。
   */
  private async retryPendingReplans(now: number): Promise<void> {
    if (this.pendingReplans.size === 0) return;
    for (const pending of [...this.pendingReplans.values()]) {
      const inFlight = this.inFlightReplans.get(pending.scheduleId);
      // 在途的那一次属于**同一轮或更新的一轮**才压制重试。更旧的在途不能继续挡:
      // 任务被编辑重新触发又跑挂了新一轮,凭据已经换成新的,旧那一轮还挂在存储里
      // 的补排若还算数,新凭据的补排永远发不出去(Codex P1 on #11577)。尺子与
      // isSupersededReplanAttempt 同一条 —— 按登记时刻比,不按 scheduleId 一棍子打死。
      // 另外代次前进(listActive 从失败恢复)后,在途的那一次可能是永不 settle 的
      // 孤儿:同一凭据会被它永久挡住,补排永远发不出去 —— 认领过的任务 nextFireAt
      // 已空,批量重载不会重算,周期任务停摆到进程重启(Codex P2 on #12087)。
      // 迟到结果仍由 isSupersededReplanAttempt 拦在凭据外面。
      if (
        inFlight &&
        inFlight.startedAt >= pending.startedAt &&
        inFlight.generation >= this.listActiveGeneration
      ) continue;
      // 换发到上限:旧的补排请求取消不了,再发一份就是无界的存储调用堆积
      // (Codex P1 on #12087)。这一轮跳过 —— 凭据继续上膛,通道恢复、计数回落
      // 之后自然会重试;计数真的回落不了时由探测通道兜底(Codex P2 on #12087)。
      if (!this.mayIssueStorageRequest(replanKey(pending.scheduleId))) {
        continue;
      }
      const attempt = this.replanAfterStalledClaim(pending, now);
      this.inFlightReplans.set(pending.scheduleId, {
        startedAt: pending.startedAt,
        attempt,
        generation: this.listActiveGeneration,
      });
      this.trackOutstandingRequest(replanKey(pending.scheduleId), attempt);
      try {
        await attempt;
      } finally {
        const tracked = this.inFlightReplans.get(pending.scheduleId);
        if (tracked && tracked.attempt === attempt) {
          this.inFlightReplans.delete(pending.scheduleId);
        }
      }
    }
  }

  /** 卡死收口的 run 错误文案(强制释放与"守卫 abort 被 runner 响应"两条路径共用)。 */
  private describeStallAbort(runError: string | undefined): string {
    const base =
      `run aborted by stall guard: no progress for over ` +
      `${Math.round(this.runStallMs / 60_000)}min`;
    return runError ? `${base} (${runError})` : base;
  }

  /** 把卡死收口经 host 注入的出口投出去;通知失败绝不影响收口。 */
  private async notifyForcedFailure(
    scheduleId: string,
    runId: string,
    errorMsg: string,
  ): Promise<void> {
    if (!this.notifyForcedFailureHook) return;
    try {
      await this.notifyForcedFailureHook({ scheduleId, runId, errorMsg });
    } catch (err) {
      this.logger?.warn?.('scheduler: notifyForcedFailure hook threw', {
        scheduleId,
        runId,
        error: String(err),
      });
    }
  }

  /** Skip a late terminal write after shutdown or forced stall release. */
  private consumeAbandonedRun(runId: string): boolean {
    if (!this.abandonedRuns.has(runId)) return false;
    this.abandonedRuns.delete(runId);
    this.logger?.warn?.('scheduler: discarding late settle of force-released run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      runId,
    });
    return true;
  }
}

/**
 * 一行排期的 **CAS 身份**:`storage.update` 的 expected 判据就是这一组字段
 * (lastFiredAt / nextFireAt / status / recurring / manual / cronExpr / timezone /
 * intervalMs / expireAt)—— 判据一致 = 写它的时候行还是读到的那一版。
 *
 * 补排的退役写入指纹绑在它上面:只比 nextFireAt 的数值分不出「行里这个值是我们
 * 写下的」与「用户改了 cadence、恰好算出同一个时间值」,后者被误判成退役写入就
 * 会把用户这次的触发静默跳过(Codex P1 on #12087 的第五轮复评)。
 */
/**
 * 收据指纹:写入时那一版的 **CAS 身份**(storage.update 的 expected 判据那一组字段:
 * lastFiredAt / nextFireAt / status / recurring / manual / cronExpr / timezone /
 * intervalMs / expireAt)。判据一致 = 行里这个值确实是补排写下的那一个,且行没有被
 * 后续**排期**改动动过。
 *
 * 刻意**不带**行级修订 `updatedAt`:它会被任何一次编辑推进 —— 包括只改 name /
 * prompt 的元数据编辑(那种编辑按语义保留 nextFireAt)。带上它,退役补排写下的旧排期
 * 会在用户改个名字之后再也认不出来,恢复时按"别人写的排期"保留它,长故障后立即补跑
 * 或重叠(Codex P1 on #12087 的第十轮复评)。
 *
 * 那么 ABA(用户把 cadence 改走再改回原表达式)怎么办?靠**签发账本的作废**:用户
 * 的编辑只要动到排期字段,updateUnlocked 就作废该任务名下的全部补排收据(见
 * invalidateReplanWriteReceipts)—— 改回来时收据早已不在,不会把用户那一版误认成
 * 退役写入。元数据编辑不动作排期字段,收据照旧有效。
 */
function replanWriteIdentity(row: Schedule): string {
  return JSON.stringify([
    row.scheduleRevision ?? 0,
    row.lastFiredAt ?? null,
    row.nextFireAt ?? null,
    row.status,
    row.recurring,
    row.manual ?? false,
    row.cronExpr ?? null,
    row.timezone ?? null,
    row.intervalMs ?? null,
    row.expireAt ?? null,
  ]);
}

function computeNextFireAt(
  schedule: Schedule,
  fromMs: number,
  options?: { ignorePersistedNextFireAt?: boolean },
): number | undefined {
  if (hasExpired(schedule, fromMs)) return undefined;
  // manual schedule 永远不参与自动触发，跳过 cron 计算（runNow 是单独路径）
  if (schedule.manual) return undefined;
  if (!schedule.recurring && schedule.lastFiredAt !== undefined) return undefined;
  // interval schedules still persist cron metadata. Validate it before taking
  // the interval fast path so legacy rows accepted by older parsers cannot
  // evade startup/DB-sync quarantine and fire from a stale nextFireAt.
  nextCronOrMonthlyFire(schedule.cronExpr, fromMs, schedule.timezone);
  if (schedule.intervalMs !== undefined) {
    const intervalMs = schedule.intervalMs;
    const maxPreservedNextFireAt = fromMs + intervalMs + Math.floor(intervalMs / 2);
    // 冷启动优先保留合法的未来 nextFireAt（含积压排空按 createdAt 打散后写入的
    // (finishedAt + intervalMs/2, finishedAt + 1.5*intervalMs] 相位槽，以及 resume/update
    // 刚写入的排期），避免一间隔内重启时被共享的 lastFinishedAt + intervalMs 覆盖重聚。
    if (
      !options?.ignorePersistedNextFireAt &&
      schedule.nextFireAt !== undefined &&
      schedule.nextFireAt > fromMs &&
      schedule.nextFireAt <= maxPreservedNextFireAt
    ) {
      return beforeDeadline(schedule, schedule.nextFireAt);
    }
    // 仅当持久化 nextFireAt 缺失/被忽略（如认领后崩溃、接管退役补排）或超出合法窗口时，
    // 才回退参考 (lastFinishedAt ?? createdAt) + intervalMs；若持久化 nextFireAt 明确已过期，
    // 直接按 createdAt 相位向前对齐，避免部分错过错开槽位的积压任务被吸附回同一 lastFinishedAt + intervalMs。
    const hasOverduePersistedNext =
      !options?.ignorePersistedNextFireAt &&
      schedule.nextFireAt !== undefined &&
      schedule.nextFireAt <= fromMs;
    if (!hasOverduePersistedNext) {
      const planned = (schedule.lastFinishedAt ?? schedule.createdAt) + intervalMs;
      if (planned > fromMs && planned <= fromMs + intervalMs) {
        return beforeDeadline(schedule, planned);
      }
    }
    const phaseAnchor =
      schedule.createdAt <= fromMs
        ? schedule.createdAt
        : (schedule.lastFinishedAt ?? schedule.createdAt);
    return beforeDeadline(schedule, nextIntervalFire(phaseAnchor, intervalMs, fromMs));
  }
  return beforeDeadline(schedule, nextCronOrMonthlyFire(schedule.cronExpr, fromMs, schedule.timezone));
}

function normalizeExpireAt(value: number | null | undefined): number | undefined {
  if (value == null) return undefined;
  if (!Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
    throw new Error('expireAt must be a valid Unix millisecond timestamp');
  }
  return value;
}

/**
 * 持续运行的「执行体身份」：决定保活成哪一个执行体的定义字段——运行方式、执行
 * 模式、命令、能力清单、工作目录与阈值配置。修改路径据此拆除旧执行体（身份一
 * 变即换代，见 updateUnlocked）；投递路径据此判断等待窗口内身份是否已换代
 * （review r25 Greptile P1：只查「是否仍在册」会漏掉一次编辑整体完成——栅栏已
 * 退场、行按新配置重新入册——之后仍拿旧快照投递的窗口）。
 * 身份不含排期与易变字段（lastFiredAt / nextFireAt / updatedAt /
 * scheduleRevision / lastFinishedAt），投递前的 lastFiredAt 落库本身会推进后两者。
 */
function residentExecutorIdentityEquals(
  a: Pick<Schedule, 'lifecycle' | 'executionMode' | 'scriptConfig' | 'workingDir' | 'residentConfig'>,
  b: Pick<Schedule, 'lifecycle' | 'executionMode' | 'scriptConfig' | 'workingDir' | 'residentConfig'>,
): boolean {
  return (
    a.lifecycle === b.lifecycle &&
    a.executionMode === b.executionMode &&
    (a.scriptConfig?.command ?? '') === (b.scriptConfig?.command ?? '') &&
    scriptCapabilitiesEquals(a.scriptConfig?.capabilities, b.scriptConfig?.capabilities) &&
    (a.workingDir ?? '') === (b.workingDir ?? '') &&
    residentConfigEquals(resolveResidentConfig(a.residentConfig), resolveResidentConfig(b.residentConfig))
  );
}

/** 能力清单按集合比较（顺序无关）；单边缺失视为不同。 */
function scriptCapabilitiesEquals(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

function hasExpired(schedule: { expireAt?: number | null }, now: number): boolean {
  return schedule.expireAt != null && now >= schedule.expireAt;
}

function beforeDeadline(schedule: { expireAt?: number | null }, next: number | undefined): number | undefined {
  return next !== undefined && schedule.expireAt != null && next >= schedule.expireAt ? undefined : next;
}

function defaultGenerateId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
