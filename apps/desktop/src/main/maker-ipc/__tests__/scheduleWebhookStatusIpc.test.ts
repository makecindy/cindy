/**
 * 测试价值：
 * - 防退化点：maker:schedule:webhook-status IPC handler 必须区分后台周期轮询与显式刷新、按任务来源隔离 target，
 *   并对来自 renderer 的可选 options 参数做严格运行时校验（拒绝非 plain object / 非 boolean background）。
 * - 触发条件：调用已注册的 MAKER_INVOKE.SCHEDULE_WEBHOOK_STATUS handler，传入普通任务、github-app 任务、plugin 任务、
 *   省略 options、{ background: true } 及非法 options。
 * - 生产入口与可观察结果：registerScheduleHandlers() 注册的真实 IPC handler -> ScheduleWebhookHost.refreshStatus 参数与 INVALID_PARAMS 错误。
 * - 依赖策略：纯单测边界 mock Electron ipcMain 与 webhook host，不启动真实 scheduler 或网络。
 * - 对应规则或根因：docs/dev-rules/electron-security-and-process-boundaries.md & docs/dev-rules/server-channel-review.md。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  refreshStatus: vi.fn(),
  status: vi.fn(),
  schedules: new Map<string, Schedule>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((name: string, handler: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(name, handler)) },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  app: {
    getPath: vi.fn(() => '/tmp/cindy-test-user-data'),
    getAppPath: vi.fn(() => '/tmp/cindy-test-app'),
    isPackaged: false,
  },
}));

vi.mock('../../cindy-brain/index.js', () => ({
  getGhostManager: vi.fn(),
  getActiveOwnerPluginSkillProjection: vi.fn(() => []),
}));

vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  captureDataOwnerBroadcastScope: vi.fn(() => ({ ownerScopeKey: 'owner-a:1' })),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => true),
  tapWindowBroadcast: vi.fn(),
}));

vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => null,
}));

vi.mock('../../scheduler-host/webhook/runtime.js', () => ({
  getScheduleWebhookHost: () => ({
    refreshStatus: h.refreshStatus,
    status: h.status,
  }),
  scheduleWebhookReceiver: () => 'cloud',
}));

import { MAKER_INVOKE } from '../channels';
import { __resetReadinessForTest, registerScheduleHandlers, setSchedulerReady } from '../schedule';

describe('maker:schedule:webhook-status IPC boundary', () => {
  beforeEach(() => {
    __resetReadinessForTest();
    h.handlers.clear();
    h.refreshStatus.mockReset();
    h.status.mockReset();
    h.schedules.clear();
    registerScheduleHandlers();
    setSchedulerReady(
      { get: async (id: string) => h.schedules.get(id) ?? null } as never,
      {} as never,
    );
  });

  it('routes background vs explicit refreshes and isolates endpoint vs github targets', async () => {
    const ordinary = {
      id: 'ord-1',
      name: 'Ordinary',
      status: 'active',
      webhookTrigger: { endpointId: 'ep-1', source: { preset: 'github' } },
    } as Schedule;
    const githubApp = {
      id: 'gh-1',
      name: 'GitHub App',
      status: 'active',
      webhookTrigger: { endpointId: 'ep-2', source: { preset: 'github-app', repositories: ['org/repo'] } },
    } as Schedule;
    const plugin = {
      id: 'pl-1',
      name: 'Plugin',
      status: 'active',
      webhookTrigger: { endpointId: 'ep-3', source: { preset: 'plugin', sources: [] } },
    } as unknown as Schedule;
    h.schedules.set(ordinary.id, ordinary);
    h.schedules.set(githubApp.id, githubApp);
    h.schedules.set(plugin.id, plugin);
    h.status.mockReturnValue({ receiver: 'cloud', hasSecret: true, received: 0, ignored: 0 });

    const handler = h.handlers.get(MAKER_INVOKE.SCHEDULE_WEBHOOK_STATUS)!;
    await handler({}, 'ord-1');
    expect(h.refreshStatus).toHaveBeenLastCalledWith({ respectRateLimit: false, target: 'endpoints' });

    await handler({}, 'ord-1', { background: true });
    expect(h.refreshStatus).toHaveBeenLastCalledWith({ respectRateLimit: true, target: 'endpoints' });

    await handler({}, 'gh-1', { background: true });
    expect(h.refreshStatus).toHaveBeenLastCalledWith({ respectRateLimit: true, target: 'github' });

    h.refreshStatus.mockClear();
    await handler({}, 'pl-1', { background: true });
    await handler({}, 'missing-id', { background: true });
    expect(h.refreshStatus).not.toHaveBeenCalled();
  });

  it('rejects malformed options payloads at the IPC boundary', async () => {
    const handler = h.handlers.get(MAKER_INVOKE.SCHEDULE_WEBHOOK_STATUS)!;
    await expect(handler({}, 'ord-1', null)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(handler({}, 'ord-1', ['background'])).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(handler({}, 'ord-1', new Date())).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(handler({}, 'ord-1', new Map())).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(handler({}, 'ord-1', { background: 'true' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.refreshStatus).not.toHaveBeenCalled();
  });
});
