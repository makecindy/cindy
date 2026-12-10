import { describe, expect, it } from 'vitest';

import {
  evaluateRelaunchActivityStatus,
  evaluateRelaunchBusyActivity,
  evaluateUnattendedRelaunchBusyActivity,
  readNonResumableScheduleBusy,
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

  it('后台 Bash 任务在跑时阻断(其它内存源全空闲也要拦)', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anyBackgroundBashRunning: () => true,
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['background-bash']);
  });

  it('Cindy slot 异步代办在途时阻断', async () => {
    const r = await evaluateRelaunchBusyActivity({
      ...idle,
      anyCindySlotJobRunning: () => true,
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['cindy-slot-async-job']);
  });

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
      anySessionInTurn: () => turnRunning,
      anySchedulerRunRunning: async () => { turnRunning = true; return false; },
    });
    expect(r.busy).toBe(true);
    expect(r.reasons).toEqual(['session-in-turn']);
  });
});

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

describe('readNonResumableScheduleBusy and evaluateRelaunchActivityStatus', () => {
  it('treats running schedule turns whose sessions are in turn as resumable, and script/hook runs as non-resumable', async () => {
    await expect(readNonResumableScheduleBusy(null, [])).resolves.toBe(false);
    await expect(
      readNonResumableScheduleBusy(
        { hasRunningRuns: async () => true, listRunningRunSessionIds: async () => ['sched-sess'] },
        ['sched-sess'],
      ),
    ).resolves.toBe(false);
    await expect(
      readNonResumableScheduleBusy(
        { hasRunningRuns: async () => true, listRunningRunSessionIds: async () => ['sched-sess', null] },
        ['sched-sess'],
      ),
    ).resolves.toBe(true);
    await expect(
      readNonResumableScheduleBusy(
        { hasRunningRuns: async () => true, listRunningRunSessionIds: async () => ['other-sess'] },
        ['sched-sess'],
      ),
    ).resolves.toBe(true);
  });

  it('reports hasNonResumableBackgroundWork false when the only running schedule is an active conversation turn', async () => {
    const status = await evaluateRelaunchActivityStatus(
      {
        ...idle,
        anySessionInTurn: () => true,
        anySchedulerRunRunning: async () => true,
        anyNonResumableSchedulerRunRunning: async () => false,
      },
      () => ['sched-sess'],
    );
    expect(status).toEqual({
      busy: true,
      activeTaskCount: 1,
      hasNonResumableBackgroundWork: false,
    });
  });

  it('reports hasNonResumableBackgroundWork true when a non-resumable schedule script is running alongside a turn', async () => {
    const status = await evaluateRelaunchActivityStatus(
      {
        ...idle,
        anySessionInTurn: () => true,
        anySchedulerRunRunning: async () => true,
        anyNonResumableSchedulerRunRunning: async () => true,
      },
      () => ['task-sess'],
    );
    expect(status).toEqual({
      busy: true,
      activeTaskCount: 1,
      hasNonResumableBackgroundWork: true,
    });
  });
});
