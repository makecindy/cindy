/**
 * queuedInputStatus.test.ts
 * ---------------------------------------------------------------------------
 * 会话「还在等队列里的消息」这条判定的输入矩阵(#11299)。
 *
 * 队列里的消息在派发前只存在于主进程内存态，气泡上标「排队中」；会话级状态
 * (侧栏行、底部状态栏)必须用同一份事实，否则「气泡说排队、会话说空闲」两边
 * 矛盾，用户无法判断这条排队消息还会不会执行。
 *
 * 这里锁住三条边界：队列为空 → 不等；用户 Stop 暂停的队列 → 有意搁置，不算等；
 * 回合正在跑 → 队列会在这轮结束后自动接续，会话有别的状态可以解释。
 */

import { describe, expect, it } from 'vitest';

import {
  hasUnpausedQueuedInput,
  resolveComposerBackgroundWork,
  resolveComposerRuntimeStatus,
} from '@/features/cc-agent/lib/queuedInputStatus';

describe('hasUnpausedQueuedInput', () => {
  it('treats an execution pause like a paused queue and ignores temporary interaction locks', () => {
    const queued = { queuedCount: 1, queuePaused: false, queueInteractionLocks: [] };
    expect(hasUnpausedQueuedInput(queued)).toBe(true);
    expect(hasUnpausedQueuedInput({ ...queued, queuedCount: 0 })).toBe(false);
    expect(hasUnpausedQueuedInput({ ...queued, queuePaused: true })).toBe(false);
    expect(hasUnpausedQueuedInput({ ...queued, queueInteractionLocks: ['execution-pause'] })).toBe(false);
    expect(hasUnpausedQueuedInput({ ...queued, queueInteractionLocks: ['drag'] })).toBe(true);
  });
});

describe('resolveComposerRuntimeStatus', () => {
  const idle = {
    pendingPlanReview: false,
    isRunning: false,
    reconnecting: false,
    waitingRemoteStart: false,
    backgroundTasksActive: false,
    hasRunningWorkflow: false,
    hasQueuedInput: false,
  };

  it('keeps the status bar visible while a queued message waits, and hides it when idle', () => {
    expect(resolveComposerRuntimeStatus(idle).visible).toBe(false);
    expect(resolveComposerRuntimeStatus({ ...idle, hasQueuedInput: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, isRunning: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, waitingRemoteStart: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, backgroundTasksActive: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, hasRunningWorkflow: true }).visible).toBe(true);
    // 计划审阅有自己的接管界面，状态栏整体让位。
    expect(resolveComposerRuntimeStatus({ ...idle, pendingPlanReview: true, hasQueuedInput: true }).visible).toBe(false);
  });

  // #11299, unit: an active recovery alongside a second queued message must
  // keep the recovery presentation, including its elapsed clock.
  it('keeps the recovery status when another input is queued', () => {
    expect(resolveComposerRuntimeStatus({ ...idle, reconnecting: true, hasQueuedInput: true }))
      .toEqual({ visible: true, queuedWaiting: false });
  });
});

// 测试价值
// - 生产入口与可观察结果：`resolveComposerBackgroundWork`(CCAgentSessionView 的底部状态栏后台模式);用户看到的是
//   状态栏是否保持点亮、是否写「正在后台继续工作」、消息流是否按进行中显示。
// - Bug／规则依据：2026-12-02 Antigravity 插件引擎用 cindy_exec 后台跑测试、回合先结束，唤醒前状态栏收起、输入框像空闲。
// - 现有覆盖缺口：状态栏只读本机 Claude Code 的后台任务事件与模型活动信号，没有覆盖 cindy_exec 后台命令。
// - 最小失败输入：Agent 在另一台电脑上运行、回合已结束、main 广播后台命令仍在工作，其余信号为空。
// - tier：unit(纯函数)。
describe('resolveComposerBackgroundWork', () => {
  const ended = {
    hasSession: true,
    foregroundRunning: false,
    modelActive: false,
    bashTaskCount: 0,
    pluginEngine: false,
    agentOnAnotherComputer: false,
    commandWorkActive: false,
  };

  it.each([
    ['nothing in the background', ended, { active: false, pluginEngineWork: false, executorWork: false, continuingWork: false }],
    ['a plugin engine on another computer still running a cindy_exec command',
      { ...ended, pluginEngine: true, agentOnAnotherComputer: true, commandWorkActive: true },
      { active: true, pluginEngineWork: false, executorWork: true, continuingWork: true }],
    ['Claude Code on another computer still running a cindy_exec command',
      { ...ended, agentOnAnotherComputer: true, commandWorkActive: true },
      { active: true, pluginEngineWork: false, executorWork: true, continuingWork: true }],
    // 本机任务：同一信号只是本机 Claude Code 后台 Bash 的投影，由任务数表达，行为不变。
    ['a local task whose only signal is the command-work broadcast',
      { ...ended, commandWorkActive: true },
      { active: false, pluginEngineWork: false, executorWork: false, continuingWork: false }],
    ['a local Claude Code background Bash task',
      { ...ended, bashTaskCount: 1, commandWorkActive: true },
      { active: true, pluginEngineWork: false, executorWork: false, continuingWork: false }],
    ['a plugin engine still working after its answer',
      { ...ended, modelActive: true, pluginEngine: true },
      { active: true, pluginEngineWork: true, executorWork: false, continuingWork: true }],
    ['a running turn (the wake-up turn has started)',
      { ...ended, foregroundRunning: true, agentOnAnotherComputer: true, commandWorkActive: true },
      { active: false, pluginEngineWork: false, executorWork: false, continuingWork: false }],
  ] as const)('%s', (_label, input, expected) => {
    expect(resolveComposerBackgroundWork(input)).toEqual(expected);
  });
});
