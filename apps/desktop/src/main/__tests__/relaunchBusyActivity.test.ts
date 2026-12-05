/**
 * 手动更新重启的阻断判定 —— 六个活动来源的聚合与 fail-closed。
 *
 * 这个判定服务的是不可撤销的破坏性动作(forceQuit → process.exit(0)),所以两条不变量:
 *  1. **任一来源报忙就是忙**（六源等价，没有主次）;
 *  2. **任一来源读不出来也算忙**（「无法确认」不等于「确认没有」）。
 * 每个来源各有一条独立用例 —— 少一条就意味着少覆盖一个真实的静默中断入口。
 *
 * 有两个来源特别容易被漏，各自都有独立证据：scheduler 的 script 模式 / pre-run hook 阶段不
 * 创建 session；run_in_background 的 Bash 不调模型（点不亮 loopback 信号）也不折算 running。
 * 两者都只能单独查。
 */

import { describe, expect, it } from 'vitest';

import {
  evaluateRelaunchBusyActivity,
  evaluateUnattendedRelaunchBusyActivity,
} from '../relaunchBusyActivity.js';

const idle = {
  anySessionInTurn: () => false,
  listClaudeBackgroundSessions: () => [] as readonly string[],
  anyGhostSessionBusy: () => false,
  anyBackgroundBashRunning: () => false,
  anyCindySlotJobRunning: () => false,
  anyPiSubagentRunning: () => false,
  anySchedulerRunRunning: async () => false,
};

describe('evaluateRelaunchBusyActivity', () => {
  it('全部空闲时不阻断', async () => {
    await expect(evaluateRelaunchBusyActivity(idle)).resolves.toEqual({ busy: false, reasons: [] });
  });

  it('逻辑 turn 在跑时阻断', async () => {
    const r = await evaluateRelaunchBusyActivity({ ...idle, anySessionInTurn: () => true });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['session-in-turn']);
  });

  it('Claude 后台活动(turn 已结束但仍在调模型)时阻断', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      listClaudeBackgroundSessions: () => ['sess-a'],
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['claude-background-activity']);
  });

  it('Ghost card-action 后台活动时阻断(它完全不经 LLM turn)', async () => {
    const r = await evaluateRelaunchBusyActivity({ ...idle, anyGhostSessionBusy: () => true });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['ghost-background-activity']);
  });

  it('多个来源同时命中时全部记进 reasons(不短路,便于诊断)', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anySessionInTurn: () => true,
      listClaudeBackgroundSessions: () => ['sess-a'],
      anyGhostSessionBusy: () => true,
      anyBackgroundBashRunning: () => true,
      anyCindySlotJobRunning: () => true,
      anyPiSubagentRunning: () => true,
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual([
      'session-in-turn',
      'claude-background-activity',
      'ghost-background-activity',
      'background-bash',
      'cindy-slot-async-job',
      'pi-subagent',
    ]);
  });

  it.each([
    ['anySessionInTurn', 'session-in-turn'],
    ['listClaudeBackgroundSessions', 'claude-background-activity'],
    ['anyGhostSessionBusy', 'ghost-background-activity'],
    ['anyBackgroundBashRunning', 'background-bash'],
    ['anyCindySlotJobRunning', 'cindy-slot-async-job'],
    ['anyPiSubagentRunning', 'pi-subagent'],
  ] as const)('%s 抛错时 fail closed 并标记探针失败', async (key, label) => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      [key]: () => { throw new Error('probe exploded'); },
    });
    expect(r.busy).toBe(true);
    // 标签区分「真的有活动」与「探针坏了」—— 两者都拦，但排查方向完全不同。
    expect(r.reasons).toEqual([`${label}-probe-failed`]);
  });

  it('一个来源抛错不影响其它来源继续被读到', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anySessionInTurn: () => { throw new Error('probe exploded'); },
      anyGhostSessionBusy: () => true,
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['session-in-turn-probe-failed', 'ghost-background-activity']);
  });

  // 后台 Bash(run_in_background):不调模型 → 点不亮 Claude 后台活动信号;不折算 running →
  // 逻辑 turn 也看不到。重启会直接杀掉 dev server / 长跑脚本这类子进程。
  it('后台 Bash 任务在跑时阻断(其它内存源全空闲也要拦)', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anyBackgroundBashRunning: () => true,
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['background-bash']);
  });

  // Cindy slot 异步代办(mode:'submit' 的图片 / 视频生成):void runExec() 脱链执行,只记在
  // GhostCindySlot 私有 jobs Map,发起 turn 结束后其它来源全看不到。
  it('Cindy slot 异步代办在途时阻断', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anyCindySlotJobRunning: () => true,
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['cindy-slot-async-job']);
  });

  // scheduler:script 模式与 pre-run hook 阶段的 run 都不创建 session,内存探针看不到 ——
  // 漏掉它意味着重启会让 run 来不及落终态、脚本子进程变成失联进程。
  it('scheduler 有 run 在跑时阻断(内存源全空闲也要拦)', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anySchedulerRunRunning: async () => true,
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['scheduler-run-running']);
  });

  it('scheduler 查询 reject 时 fail closed', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anySchedulerRunRunning: async () => { throw new Error('sqlite is gone'); },
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['scheduler-run-probe-failed']);
  });

  it('内存源已命中时不再查 scheduler(省一次 SQLite 往返)', async () => {
    let called = 0;
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anySessionInTurn: () => true,
      anySchedulerRunRunning: async () => { called += 1; return false; },
    });
    expect(r.busy).toBe(true);
    expect(called).toBe(0);
  });

  it('查库期间新起的 turn 会被二次采样抓到', async () => {
    let turnRunning = false;
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      // 第一次读为空闲;scheduler 查询期间 turn 起来,复采时才为 true。
      anySessionInTurn: () => turnRunning,
      anySchedulerRunRunning: async () => { turnRunning = true; return false; },
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['session-in-turn']);
  });
});

// 测试价值：
// - 依据：正式版空闲自动更新探针曾漏掉 5 类后台长活（Claude 后台、Ghost、后台 Bash、Cindy slot、Pi subagent），
//   导致 10 分钟空闲后直接 forceQuit 强杀正在跑的后台任务。
// - 现有覆盖缺口：上述 describe 只覆盖手动重启探针，未覆盖无人值守自动更新组合探针（含异步 Pi 探针、远程/登录边界与二次采样）。
// - 最小失败输入：turn 空闲、无 scheduler running，仅 background-bash 或异步 Pi subagent 为 true。
// - 生产入口与可观察结果：evaluateUnattendedRelaunchBusyActivity，断言各活跃源与抛错均返回 busy=true 且短路不误跑重 I/O。
// - 依赖策略：纯依赖注入，零真实 I/O（unit tier）。
describe('evaluateUnattendedRelaunchBusyActivity', () => {
  const unattendedIdle = {
    ...idle,
    anyUnattendedSessionBlocker: () => false,
    anyPiSubagentRunningAsync: async () => false,
  };

  it('全部空闲时放行无人值守自动重启', async () => {
    await expect(evaluateUnattendedRelaunchBusyActivity(unattendedIdle)).resolves.toEqual({
      busy: false,
      reasons: [],
    });
  });

  it.each([
    ['unattended-session-blocker', { anyUnattendedSessionBlocker: () => true }],
    ['claude-background-activity', { listClaudeBackgroundSessions: () => ['sess-bg'] }],
    ['ghost-background-activity', { anyGhostSessionBusy: () => true }],
    ['background-bash', { anyBackgroundBashRunning: () => true }],
    ['cindy-slot-async-job', { anyCindySlotJobRunning: () => true }],
    ['scheduler-run-running', { anySchedulerRunRunning: async () => true }],
    ['pi-subagent', { anyPiSubagentRunningAsync: async () => true }],
  ] as const)('任一活动源命中 %s 时阻断自动重启', async (expectedReason, patch) => {
    const r = await evaluateUnattendedRelaunchBusyActivity({ ...unattendedIdle, ...patch });
    expect(r.busy).toBe(true);
    expect(r.reasons).toContain(expectedReason);
  });

  it('提供异步 Pi 探针时不调用同步 anyPiSubagentRunning 且 reject 时 fail closed', async () => {
    let syncPiCalls = 0;
    const r = await evaluateUnattendedRelaunchBusyActivity({
      ...unattendedIdle,
      anyPiSubagentRunning: () => {
        syncPiCalls += 1;
        return false;
      },
      anyPiSubagentRunningAsync: async () => {
        throw new Error('agent home unreadable');
      },
    });
    expect(syncPiCalls).toBe(0);
    expect(r).toEqual({ busy: true, reasons: ['pi-subagent-probe-failed'] });
  });

  it('异步 Pi 扫描期间新起的后台 Bash 或远程阻断会被二次采样抓到', async () => {
    let bgBashStarted = false;
    const r = await evaluateUnattendedRelaunchBusyActivity({
      ...unattendedIdle,
      anyBackgroundBashRunning: () => bgBashStarted,
      anyPiSubagentRunningAsync: async () => {
        bgBashStarted = true;
        return false;
      },
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['background-bash']);
  });

  it('异步 Pi 扫描期间新起的 scheduler 任务（无 session 的 script/pre-run hook）会被后续检查抓到', async () => {
    let schedulerRunning = false;
    let schedulerCalls = 0;
    const r = await evaluateUnattendedRelaunchBusyActivity({
      ...unattendedIdle,
      anyPiSubagentRunningAsync: async () => {
        schedulerRunning = true;
        return false;
      },
      anySchedulerRunRunning: async () => {
        schedulerCalls += 1;
        return schedulerRunning;
      },
    });
    expect(schedulerCalls).toBe(1);
    expect(r).toEqual({ busy: true, reasons: ['scheduler-run-running'] });
  });

  it('异步 Pi 已命中时短路不再查 scheduler（省一次 SQLite 往返）', async () => {
    let schedulerCalls = 0;
    const r = await evaluateUnattendedRelaunchBusyActivity({
      ...unattendedIdle,
      anyPiSubagentRunningAsync: async () => true,
      anySchedulerRunRunning: async () => {
        schedulerCalls += 1;
        return false;
      },
    });
    expect(schedulerCalls).toBe(0);
    expect(r).toEqual({ busy: true, reasons: ['pi-subagent'] });
  });
});
