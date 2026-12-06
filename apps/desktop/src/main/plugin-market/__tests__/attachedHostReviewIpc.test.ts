/*
 * 测试价值
 * - 生产入口与可观察结果：真实的 registerPluginMarketIpc 在附着模式下注册的窗口 handler；
 *   三条评价族通道经 claimProxiedChannels 之后仍以 UNSUPPORTED_CAPABILITY 拒绝，且本地
 *   市场 service 一次都没有被调用。
 * - Bug／规则依据：4C-1 第 2 轮复审 P1——附着窗口此前直接命中桌面本地的
 *   review-target / reviews / my-review；这两族事实（installedVersion、canReadOwnReview）
 *   在附着模式下必须由 Host 提供，本地 token 与安装快照不能代替。
 * - 现有覆盖缺口：既有 ipcErrorBoundary 只做源码字符串断言，没有真正走到注册出来的 handler。
 * - 最小失败输入：附着模式 + 已通过可信窗口校验的调用。
 * - tier：unit（假 ipcMain + mock service/trusted 判断，不启动 Electron）。
 */
import { ipcMain } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  service: {
    reviewTarget: vi.fn(),
    reviews: vi.fn(),
    myReview: vi.fn(),
  },
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../service.js', () => ({
  getPluginMarketService: () => mocks.service,
}));
vi.mock('../../security/trustedAppRenderer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../security/trustedAppRenderer.js')>()),
  assertTrustedAppRendererEvent: mocks.assertTrustedAppRendererEvent,
}));

import { claimProxiedChannels } from '../../host-delegation.js';
import {
  HOST_SERVED_REVIEW_CHANNELS,
  registerPluginMarketIpc,
} from '../registerIpc.js';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type FakeIpcMain = { handle(channel: string, handler: Handler): void; __originalHandle?: unknown };

/** Install a recording handler map on the Electron stub module registerIpc reads. */
function fakeIpcMain(): { handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const target = ipcMain as unknown as FakeIpcMain;
  delete target.__originalHandle;
  target.handle = (channel: string, handler: Handler) => {
    if (handlers.has(channel)) throw new Error(`duplicate handler ${channel}`);
    handlers.set(channel, handler);
  };
  return { handlers };
}

describe('attached Host review IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses the review family without touching the local service', async () => {
    const { handlers } = fakeIpcMain();
    // 附着模式下这些通道不在 Host 合同里，claimProxiedChannels 不会替换它们——
    // 上一版正是因此把桌面本地 handler 暴露给了附着窗口。
    claimProxiedChannels(ipcMain, () => {}, []);
    registerPluginMarketIpc({ hostAttached: true });

    const event = { sender: { id: 1 } };
    for (const channel of HOST_SERVED_REVIEW_CHANNELS) {
      const handler = handlers.get(channel);
      expect(handler, channel).toBeTypeOf('function');
      await expect((async () => handler!(event, { instanceId: 'instance-a' }, null))()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: `[UNSUPPORTED_CAPABILITY] ${channel} is served by the attached Host`,
      });
    }
    expect(mocks.assertTrustedAppRendererEvent).toHaveBeenCalledTimes(3);
    expect(mocks.service.reviewTarget).not.toHaveBeenCalled();
    expect(mocks.service.reviews).not.toHaveBeenCalled();
    expect(mocks.service.myReview).not.toHaveBeenCalled();
  });

});
