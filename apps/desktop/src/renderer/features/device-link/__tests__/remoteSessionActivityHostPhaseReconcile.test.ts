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
 *  - 未读终态(绿点 / 红点)不受对账影响。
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
function hostActiveRow(sessionId: string, activityPhase: string) {
  return {
    sessionId,
    isTurnRunning: activityPhase === 'running',
    activityPhase,
    activityAttention: false,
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
   * - 生产入口与可观察结果：被控端的活跃列表里没有这条会话时镜像条目保留（不能因为
   *   「没提到」就当成「没在跑」）。
   * - 规则依据：缺席不等于终态——只有被控端明确报了非活跃相位才收敛。
   * - 现有覆盖缺口：没有覆盖「被控端没提到这条会话」这条边界。
   * - 最小失败输入：活跃列表里没有 remote-task，对账后条目被删。
   * - tier：unit（进程内 DI + 真实 store / 真实对账函数）。
   * - 实测耗时：见 PR 描述。
   */
  it('被控端没提到这条会话时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('other-task', 'running')] });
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
});
