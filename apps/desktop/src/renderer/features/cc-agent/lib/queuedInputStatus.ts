import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';

/**
 * queuedInputStatus —— 会话「还在等队列里的消息」这一条判定。
 * ---------------------------------------------------------------------------
 * 队列里的消息在真正派发出去之前只存在于主进程内存态(设计见 #761),气泡上标
 * 「排队中」。会话级状态(侧栏行、底部状态栏)必须用同一份事实：排队中的会话
 * 不是空闲，否则「气泡说排队、会话说空闲」两边矛盾，用户只能猜这条消息还会不会
 * 被执行(#11299)。
 *
 * 三条输入各自的含义：
 * - `queuedCount` 队列里还没派发的条数。
 * - `queuePaused` 用户按过 Stop、队列被暂停 —— 那是有意搁置，不是「还在等」。
 *   状态可以解释，不需要额外的等待提示。
 *
 * 同一底部状态栏的另一条判定 `resolveComposerBackgroundWork`：回合已结束、任务还在后台
 * 工作时状态栏切到后台模式。
 */

/** 队列中是否有输入，且队列和任务执行均未暂停。 */
export function hasUnpausedQueuedInput(input: {
  queuedCount: number;
  queuePaused: boolean;
  queueInteractionLocks?: readonly string[];
}): boolean {
  return input.queuedCount > 0 && !isQueueEffectivelyPaused(input);
}

/**
 * 底部状态栏是否常驻。
 *
 * 除了「在跑 / 在准备 / 后台任务 / workflow」，还有一种：队列里还有没派发的
 * 消息。会话在等，状态栏要说明在等什么，不能按空闲收起(#11299)。
 * 计划审阅有自己的接管界面，这时状态栏整体让位。
 */
type ComposerRuntimeInput = {
  pendingPlanReview: boolean;
  isRunning: boolean;
  reconnecting: boolean;
  waitingRemoteStart: boolean;
  backgroundTasksActive: boolean;
  hasRunningWorkflow: boolean;
  hasQueuedInput: boolean;
};

export function resolveComposerRuntimeStatus(input: ComposerRuntimeInput) {
  const runtimeActive = input.isRunning
    || input.reconnecting
    || input.waitingRemoteStart
    || input.backgroundTasksActive
    || input.hasRunningWorkflow;
  const queuedWaiting = !runtimeActive && !input.pendingPlanReview && input.hasQueuedInput;
  return {
    queuedWaiting,
    visible: !input.pendingPlanReview && (runtimeActive || queuedWaiting),
  };
}

type ComposerBackgroundWorkInput = {
  hasSession: boolean;
  /** 回合在跑或仍在流式输出：列表与状态栏本来就显示运行中，后台模式让位。 */
  foregroundRunning: boolean;
  /** 后台子 agent 仍在调模型，或插件引擎回答完仍在回合外工作。 */
  modelActive: boolean;
  /** 本机 Claude Code 仍在运行的后台 Bash 任务数(含长驻服务)。 */
  bashTaskCount: number;
  pluginEngine: boolean;
  /** Agent 在另一台电脑上运行、文件与命令经 cindy_exec 留在本机执行的任务。 */
  agentOnAnotherComputer: boolean;
  /** main 广播的「回合已结束但后台命令仍在工作」。 */
  commandWorkActive: boolean;
};

/**
 * 底部状态栏的后台模式：回合已结束，任务还在后台工作。
 *
 * Agent 在另一台电脑上运行时，run_in_background 的 Bash 经 cindy_exec 在本机执行，工具调用立即返回、
 * 没有本机任务事件；命令跑完执行器会唤醒会话续跑。这段时间只有 main 按执行器上报广播的
 * `commandWorkActive`，状态栏写「正在后台继续工作」，不让会话看起来已经空闲。
 * 本机任务的 `commandWorkActive` 是本机 Claude Code 后台 Bash 的另一份投影，已由 `bashTaskCount`
 * 表达，这里不再计入，本机行为不变。
 */
export function resolveComposerBackgroundWork(input: ComposerBackgroundWorkInput) {
  const executorWork = input.agentOnAnotherComputer && input.commandWorkActive;
  const active = input.hasSession
    && !input.foregroundRunning
    && (input.modelActive || input.bashTaskCount > 0 || executorWork);
  // 插件引擎回合外工作：消息流按进行中显示(Agent 还没报完成的工具调用带转圈)。
  const pluginEngineWork = active && input.modelActive && input.pluginEngine;
  return {
    active,
    pluginEngineWork,
    executorWork: active && executorWork,
    /** 状态栏写「正在后台继续工作」：Agent 自己接着干活，不是后台子任务。 */
    continuingWork: pluginEngineWork || (active && executorWork),
  };
}
