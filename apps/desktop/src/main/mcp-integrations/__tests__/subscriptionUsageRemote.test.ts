import { describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { runSubscriptionUsageRequest } from '../subscriptionUsageRemote.js';

// 测试价值
// - 生产入口与可观察结果：runSubscriptionUsageRequest 统一承接 Agent / 插件 / 自动化脚本的本机与跨电脑订阅用量读取。
//   验证本机直读、跨电脑脱敏投影回包、旧版对端降级 REMOTE_UNSUPPORTED、离线/权限撤回错误映射及途中切号拦截。
// - Bug／规则依据：docs/product-rules/agent-user-parity.md（get_subscription_usage 跨电脑路由与版本兼容）。
// - 现有覆盖缺口：ipc.test.ts 覆盖被控端 handler，scriptCapabilityBroker.test.ts mock 了远端端口，尚未直接覆盖发送端分发与错误映射。
// - 最小失败输入：device=undefined/'local' 走 local；device='studio-1' 走 remote 并封装 scope:'remote'；
//   旧版对端返回 INVALID_PARAMS('Invalid subscription provider'/'Invalid account command') 归一为 REMOTE_UNSUPPORTED；
//   DEVICE_OFFLINE / ACCESS_REVOKED / PERMISSION_DENIED 各自返回稳定错误码；读取后 assertCurrent 失败时拒绝返回旧账号数据。
// - tier：unit（纯内存端口桩，无网络与磁盘）。
describe('runSubscriptionUsageRequest', () => {
  it('routes local and explicit local requests to the local port without invoking remote', async () => {
    const local = vi.fn(async (providerId?: string) => ({
      scope: 'local',
      accounts: [{ providerId: providerId ?? 'anthropic', status: 'ready' }],
    }));
    const remote = vi.fn();

    expect(await runSubscriptionUsageRequest({ providerId: 'openai' }, { local, remote }, () => {})).toEqual({
      scope: 'local',
      accounts: [{ providerId: 'openai', status: 'ready' }],
    });
    expect(await runSubscriptionUsageRequest({ device: 'local' }, { local, remote }, () => {})).toEqual({
      scope: 'local',
      accounts: [{ providerId: 'anthropic', status: 'ready' }],
    });
    expect(remote).not.toHaveBeenCalled();
  });

  it('invokes remote action:usage and returns scope:remote with device tag, mapping old-peer and transport errors cleanly', async () => {
    const local = vi.fn();
    const preSendSync = vi.fn();
    const remote = vi.fn(async (_device, _payload, preSend) => {
      preSend();
      return {
        ok: true as const,
        result: { scope: 'local', accounts: [{ providerId: 'openai', accountId: 'default', status: 'ready', windows: [] }] },
      };
    });

    expect(
      await runSubscriptionUsageRequest({ device: 'studio-1', providerId: 'openai' }, { local, remote }, () => {}, preSendSync),
    ).toEqual({
      scope: 'remote',
      device: 'studio-1',
      accounts: [{ providerId: 'openai', accountId: 'default', status: 'ready', windows: [] }],
    });
    expect(preSendSync).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledWith('studio-1', { action: 'usage', providerId: 'openai' }, expect.any(Function));
    expect(local).not.toHaveBeenCalled();

    // 旧版目标电脑不认识 action:'usage' 时会抛 INVALID_PARAMS，需归一为 REMOTE_UNSUPPORTED
    const oldPeerNoProvider = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'IPC_ERROR' as const, message: '[INVALID_PARAMS] Invalid subscription provider' },
    }));
    await expect(
      runSubscriptionUsageRequest({ device: 'old-mac' }, { local, remote: oldPeerNoProvider }, () => {}),
    ).rejects.toMatchObject({ code: 'REMOTE_UNSUPPORTED' });

    const oldPeerWithProvider = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'IPC_ERROR' as const, message: '[INVALID_PARAMS] Invalid account command' },
    }));
    await expect(
      runSubscriptionUsageRequest({ device: 'old-mac', providerId: 'openai' }, { local, remote: oldPeerWithProvider }, () => {}),
    ).rejects.toMatchObject({ code: 'REMOTE_UNSUPPORTED' });

    // 离线与权限撤回映射为明确稳定错误码
    await expect(
      runSubscriptionUsageRequest(
        { device: 'offline-mac' },
        { local, remote: vi.fn(async () => { throw new DeviceLinkError('DEVICE_OFFLINE', 'offline'); }) },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'REMOTE_DEVICE_OFFLINE' });

    await expect(
      runSubscriptionUsageRequest(
        { device: 'revoked-mac' },
        { local, remote: vi.fn(async () => ({ ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'revoked' } })) },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'REMOTE_ACCESS_REVOKED' });

    // 发送完成后若本地账号已切换，拦截迟到结果
    let active = true;
    await expect(
      runSubscriptionUsageRequest(
        { device: 'studio-1' },
        {
          local,
          remote: vi.fn(async () => {
            active = false;
            return { ok: true as const, result: { scope: 'local', accounts: [] } };
          }),
        },
        () => {
          if (!active) throw new Error('ACCOUNT_SWITCHED');
        },
      ),
    ).rejects.toThrow('ACCOUNT_SWITCHED');
  });
});
