/**
 * remoteSessionActivityHostPhaseReconcile.test.ts —— 控制端远程会话行「回合结束了还在转圈」的对账(#16374)。
 *
 * 根因:被控端灵动岛 relay 经 `local-db:sessions:activity` 推相位。收尾帧(phase=completed)
 * 是该会话键的**最后一帧**,弱网 / 拥塞下整帧丢失后再没有后继帧补偿(device-link 传输层对这点
 * 有明确注记),而控制端的活动镜像此前只有这一条收敛路径 —— 丢了就永远转圈,没有自愈。
 * 被控端自己已经确认回合结束(相位 completed),控制端那一行却还在转。
 *
 * 本测试锁:
 *  - 生产对账入口跑完后,被控端已报非活跃相位的镜像条目被删掉,侧栏行右侧回到「时间」;
 *  - 被控端仍报 running / needs-interaction → 镜像保留(不误熄正在跑的任务,#14938 的口径);
 *  - 相位拉不到 / 被控端没提到这条会话 → 镜像保留(宁可多转一会儿,也不误熄);
 *  - 未读终态(绿点 / 红点)不受对账影响;被控端报的是未读终态时补一条未读终态,别把绿点一起抹掉;
 *  - 运行时从完整快照里消失时,补出来的未读终态仍然留着(未读归属被控端,运行时没了≠已读);
 *  - 相位读在飞期间又来过新推送 → 那份相位快照已过期,不动镜像(评审 P1);
 *  - 相位读撞上「访问已被撤销」→ 这一轮按 revoked 收口,不当成普通读失败(评审 P2)。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
} from '@/features/cc-agent/sidebar/sidebarRightStatus';

const DEVICE = 'host-device-1';

const invoke = vi.fn();

function session(id: string): Session {
  return {
    id,
    userId: 'user-1',
    title: id,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: 'model-1',
    effort: 'medium',
    permissionMode: 'default',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'acp',
    extraDirs: [],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  } as unknown as Session;
}

/** 被控端 `maker:list-active` 的行:相位就是被控端自己侧栏显示运行中的那一口径。 */
function hostActiveRow(sessionId: string, activityPhase: string, activityAttention = false) {
  return {
    sessionId,
    isTurnRunning: activityPhase === 'running',
    activityPhase,
    activityAttention,
  };
}

/** 侧栏行右侧状态:走 SessionItem 用的同一套投影。 */
function remoteRowRightStatus(sessionId: string): string {
  const row = { id: sessionId, source: 'user', preview: null } as unknown as Session;
  const remoteActivity = getRemoteSessionActivity(sessionId, DEVICE);
  const activity = projectSidebarSessionActivity({
    sessionId,
    title: sessionId,
    recordStatus: 'active',
    liveActivity: resolvePluginPageListActivity(row, remoteActivity),
    attentionKind: undefined,
    isUrgentFromContext: false,
    isRunning: remoteActivity?.phase === 'running',
    hasAttentionNotification: false,
  });
  return resolveSessionRowRightStatus(activity, false);
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation((_device: string, channel: string) => {
    if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
    if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    if (channel === 'maker:list-active') {
      return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'completed')] });
    }
    return Promise.resolve([]);
  });
  vi.stubGlobal('window', {
    electronAPI: { deviceLink: { invoke: (...args: unknown[]) => invoke(...args) } },
  });
});

afterEach(() => {
  unresponsiveDevicesStore.clearAll();
  remoteProjectsStore.clear();
  clearRemoteSessionActivity();
  vi.unstubAllGlobals();
});

describe('远程活动镜像按被控端相位对账(#16374)', () => {
  /**
   * 测试价值
   * - 生产入口与可观察结果：周期对账走的生产入口 refreshRemoteDeviceSessions 跑完后，
   *   远程会话行右侧的状态从「运行中」回到「时间」（不再转圈）。
   * - 规则依据：issue #16374（远程桌面侧栏在回合正常结束后仍显示运行中）；收尾帧是
   *   sessions:activity 通道里该会话键的最后一帧，丢了没有后继帧补偿。
   * - 现有覆盖缺口：remoteSessionActivityStore 的用例只覆盖「收到收尾帧时删条目」，
   *   没有覆盖「收尾帧根本没到」这条路径。
   * - 最小失败输入：镜像里放一条 phase=running 的 remote-task，被控端相位报 completed，
   *   对账后 getRemoteSessionActivity 仍返回该条目（行继续转圈）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数，无网络无定时器）。
   * - 实测耗时：见 PR 描述（pnpm --dir apps/desktop exec vitest run 本文件）。
   */
  it('被控端已报 completed 时删掉镜像里残留的运行中条目，侧栏行不再转圈', async () => {
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    expect(remoteRowRightStatus('remote-task')).toBe('running');

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(remoteRowRightStatus('remote-task')).toBe('time');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：同一生产入口下，被控端仍报 running 时镜像条目保留，行继续显示运行中。
   * - 规则依据：#14938「插件引擎回答后仍在后台干活时，其他电脑和手机也显示运行中」——
   *   那条正当的运行中状态不能被对账误熄。
   * - 现有覆盖缺口：上一条只覆盖「该删的删掉」，没有覆盖「不该删的不删」。
   * - 最小失败输入：镜像 running，被控端相位 running，对账后条目被删（正在跑的任务被误熄）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('被控端仍报 running 时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'running')] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：相位读失败（被控端离线 / 老版本没有这个通道）时镜像条目保留，
   *   行继续显示运行中，下一拍再对账。
   * - 规则依据：对账读失败按未确认处理——宁可多转一会儿，也不误熄正在跑的任务。
   * - 现有覆盖缺口：没有覆盖「对账自身失败」这条退路。
   * - 最小失败输入：maker:list-active 抛错，对账后条目被删。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('相位读不到时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT]'));
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：老被控端回的是数组(不是 v2 完整信封)、活跃列表里没有这条会话
   *   时镜像条目保留(不能因为「没提到」就当成「没在跑」)。
   * - 规则依据：缺席不等于终态——只有被控端**明确**报了非活跃相位，或给了完整的 v2 快照，
   *   才收敛;老被控端的数组保持原义(宁可多转一会儿，也不误熄正在跑的任务)。
   * - 现有覆盖缺口：没有覆盖「老被控端回数组、这条会话缺席」这条边界。
   * - 最小失败输入：活跃列表里没有 remote-task，对账后条目被删。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('老被控端回数组、没提到这条会话时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        // 老被控端:回数组,没有 v2 信封,缺席保持原义。
        return Promise.resolve([hostActiveRow('other-task', 'running')]);
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：被控端回了**完整 v2 信封**、里面没有这条会话(会话已关闭 /
   *   主机重启后运行时不在了)时，对账后镜像里残留的运行中条目被删掉，侧栏行回到「时间」。
   * - 规则依据：v2 信封(active-sessions-v2)的约定 ——「只有选择加入的控制端才能把缺席的
   *   运行时当成空闲」(host register.ts 的注释)，手机端 setActiveSessionSnapshots 就是
   *   这么用的:完整快照里缺席 = 那边已经没有这个运行时了。#16374 报的正是「收尾帧丢了之后
   *   镜像永远转圈」，而收尾帧丢失时被控端那边往往已经把会话关掉了。
   * - 现有覆盖缺口：上一条只覆盖「老被控端回数组、缺席保持原义」，没有覆盖「完整快照里
   *   缺席 = 已经不在跑」这一支。
   * - 最小失败输入：镜像 running，被控端回 { format:'active-sessions-v2', sessions: [] }，
   *   对账后条目仍在（行一直转圈，收敛不了）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('完整快照里没有这条会话时删掉残留的运行中条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        // 完整 v2 信封,但被控端那边已经没有这个运行时了。
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(remoteRowRightStatus('remote-task')).toBe('time');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：未读终态（完成绿点 / 出错红点）不是「在跑」，对账不碰它，
   *   行上的绿点 / 红点还在。
   * - 规则依据：镜像的保留语义——running / needs-interaction 是活跃态，completed / error
   *   且 attention=true 是未读终态，两者不能混为一谈。
   * - 现有覆盖缺口：没有覆盖「对账误删未读终态」这条风险。
   * - 最小失败输入：镜像放一条 completed + attention=true 的条目，对账后条目消失（绿点没了）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('未读终态不受对账影响', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        // 另有一条活跃条目把对账拉起来(镜像里没有活跃条目时那次相位读根本不发);
        // 被控端说 remote-task 是未读完成 → 那条未读终态留着,不被当成「不在跑」抹掉。
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('other-task', 'running'), hostActiveRow('remote-task', 'completed', true)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'other-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('completed');
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：相位读在飞期间控制端又收到同一会话的新一轮运行中推送，
   *   这一轮对账结束后镜像条目仍在，行继续显示运行中。
   * - 规则依据：评审 P1 —— 被控端先拍快照、控制端后收到新一轮时，那份快照已经过期，
   *   拿它收敛会把正在跑的新一轮的运行中标记清掉（而且清掉后没有活跃条目，
   *   后续对账连相位都不再问，那一行会一直显示成时间）。
   * - 现有覆盖缺口：上一条只覆盖「快照回来时没有新活动」，没有覆盖「快照回来时已经有新活动」。
   * - 最小失败输入：相位读挂起期间推一条内容完全相同的 running 帧（内容相同分不出新旧，
   *   只能靠「有没有来过新推送」判断），再放回一份说 completed 的旧快照，
   *   对账后镜像条目被删（行不再转圈，正在跑的任务被误熄）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数，无网络无定时器）。
   * - 实测耗时：见 PR 描述。
   */
  it('相位读在飞时又收到新一轮的运行中推送，旧相位不能把它清掉', async () => {
    let releasePhaseRead: ((value: unknown) => void) | undefined;
    let phaseReadStarted: (() => void) | undefined;
    const phaseReadStartedPromise = new Promise<void>((resolve) => {
      phaseReadStarted = resolve;
    });
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReadStarted?.();
        return new Promise((resolve) => {
          releasePhaseRead = resolve;
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    const refresh = refreshRemoteDeviceSessions(DEVICE);
    await phaseReadStartedPromise;
    // 请求在飞:被控端这份快照说的是上一轮的结束,控制端已经收到新一轮的运行中推送。
    // 内容与上一轮完全一样 —— 光看内容分不出新旧,只能靠「有没有来过新推送」判断。
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    releasePhaseRead?.({
      format: 'active-sessions-v2',
      sessions: [hostActiveRow('remote-task', 'completed')],
    });
    await refresh;

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：丢掉的收尾帧是「未读完成」那一帧时，对账后镜像里补上一条
   *   未读终态，行上仍是完成绿点，而不是退回时间。
   * - 规则依据：评审 P2 —— 被控端的相位快照里带着 attention 位（未读完成 / 未读出错），
   *   丢掉它就等于把「任务完成了」的信号一起抹掉。
   * - 现有覆盖缺口：没有覆盖「收尾帧丢的是未读终态」这条分支（前面的用例是未读位为 false）。
   * - 最小失败输入：镜像 running，被控端相位 completed + activityAttention=true，
   *   对账后条目消失（绿点没了，用户看不到远程任务已经完成）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('被控端报未读终态时补一条未读终态，行上保留完成绿点', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('remote-task', 'completed', true)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('completed');
    expect(activity?.attention).toBe(true);
    expect(remoteRowRightStatus('remote-task')).toBe('done');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：相位读把残留的运行中补成未读终态(绿点)之后，下一拍被控端说
   *   已读时，这条补出来的未读终态被清掉 —— 不再挂在行上当绿点。
   * - 规则依据：评审 P2 —— 补出来的条目没有收尾帧可等(收尾帧正是丢的那一帧)，清掉它只能
   *   靠下一次相位读；而镜像里没有活跃条目时那次读根本不发，绿点会一直挂着。
   * - 现有覆盖缺口：没有覆盖「补出来的未读终态被清掉」这条回收路径。
   * - 最小失败输入：补出未读终态后被控端改报 attention=false，对账后条目仍在(绿点不清)。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('补出来的未读终态在下一拍被清掉(被控端说已读)', async () => {
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        // 第一拍:未读完成(丢的就是这一帧);第二拍:被控端那边已读。
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('remote-task', 'completed', phaseReads === 1)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('completed');
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：相位读把残留的运行中补成未读终态(绿点)之后，即使被控端的
   *   运行时随后从完整快照里消失(会话关闭 / 主机重启)，这条补出来的未读终态仍然留着 ——
   *   运行时没了不等于那边已读，绿点不会被对账悄悄抹掉。
   * - 规则依据：评审 P2 —— 被控端收尾(agent 进程关闭 / 临时会话跑完)时会**故意保留**
   *   未读终态快照(handleSessionClosed 的 reason='process-closed' →
   *   closeAgentIslandSessionPreservingUnread)，完整快照里缺席只说明「那边没有这个运行时了」。
   * - 现有覆盖缺口：上一条只覆盖「被控端说已读(attention=false)时清掉」，没有覆盖
   *   「被控端那边会话已经不在活跃列表里」这一支。
   * - 最小失败输入：补出未读终态后被控端回 { format:'active-sessions-v2', sessions: [] }，
   *   对账后条目消失(绿点没了，而被控端那边还留着未读完成)。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('完整快照里没有这条会话时保留补出来的未读终态', async () => {
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        // 第一拍:未读完成(丢的就是这一帧);第二拍:运行时已经不在列表里(会话关闭 / 主机重启)。
        return Promise.resolve(phaseReads === 1
          ? { format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'completed', true)] }
          : { format: 'active-sessions-v2', sessions: [] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.recovered).toBe(true);

    await refreshRemoteDeviceSessions(DEVICE);
    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('completed');
    expect(activity?.attention).toBe(true);
    expect(activity?.recovered).toBe(true);
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：相位读报「访问已被撤销」时，这一轮刷新按 revoked 收口
   *   （调用方据此 handleRevoked 移除设备与镜像），而不是当成一次普通读失败。
   * - 规则依据：评审 P2 —— ACCESS_REVOKED 是语义性终态，同函数里其它可选读都把这条标记
   *   往上抛；吞掉它会让调用方继续留着已失效的目标。
   * - 现有覆盖缺口：没有覆盖「对账这次读撞上撤销」这条路径。
   * - 最小失败输入：maker:list-active 抛 [DEVICE_LINK_ACCESS_REVOKED]，
   *   刷新结果被当成 ok（调用方不会 handleRevoked）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('相位读报访问被撤销时按 revoked 收口', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked'));
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    const result = await refreshRemoteDeviceSessions(DEVICE);

    expect(result).toBe('revoked');
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：被控端报了我们不认识的相位名(版本错配)时，镜像条目保留，
   *   侧栏行继续显示运行中。
   * - 规则依据：评审 P2 —— `SessionActivityPhase` 是开放集(shared/src/sessionActivity.ts)，
   *   隧道会转发被控端报的任何相位名；认不出的相位是**证据不足**，不是「不在跑」。
   *   把它当成非活跃相位删掉，会让正在干活的行停止转圈，而且删掉后没有活跃条目，
   *   后续对账连相位都不再问，那一行会一直显示成时间。
   * - 现有覆盖缺口：没有覆盖「相位名不在已知集合里」这条边界(此前的用例只覆盖已知相位)。
   * - 最小失败输入：镜像 running，被控端相位报一个未知相位名 'streaming'，
   *   对账后条目被删（正在跑的任务被误熄，行不再转圈）。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('被控端报了我们不认识的相位时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        // 版本错配:更新的被控端报了我们不认识的相位名 —— 证据不足,不是「不在跑」。
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'streaming')] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });
});
