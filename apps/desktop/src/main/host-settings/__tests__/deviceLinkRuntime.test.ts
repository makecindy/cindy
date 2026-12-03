/**
 * 测试价值
 * - 生产入口与可观察结果：createDeviceRemoteSettingsHandler（`device-link:remote-settings:v1` 的主进程入口）。
 *   覆盖 open 能力握手、readBatch/update 委托到核心读写、manage 委托到同账号管理运行时、
 *   拒绝 CIS 专属的 channel/desktop 指令，以及账号切换/权限撤销围栏拦截。
 * - Bug/规则依据：2026-12-02 全设备远程设置（摆脱 CIS 依赖，任何同账号桌面/Host 可远程修改设置）。
 * - 最小失败输入：非同账号/已撤销访问、ownerGeneration 漂移、畸形请求、非法 channel/desktop 命令。
 * - tier：unit（进程内 fake ports，无磁盘与网络 I/O）。
 */
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_REMOTE_SETTINGS_VERSION } from '@cindy/device-link';
import { createDeviceRemoteSettingsHandler, type DeviceRemoteSettingsPorts } from '../deviceLinkRuntime.js';

const MOCK_CORE_RESULT = {
  ok: true as const,
  entries: [
    {
      domain: 'newTaskDefaults' as const,
      result: {
        ok: true as const,
        settings: {
          domain: 'newTaskDefaults' as const,
          status: 'unavailable' as const,
          revision: null,
        },
      },
    },
  ],
  remainingDomains: [],
};

const MOCK_MANAGE_RESULT = {
  kind: 'page' as const,
  section: 'providers' as const,
  items: [],
};

function createSetup() {
  let owner: { dataOwnerId: string; ownerGeneration: number } | null = {
    dataOwnerId: 'user-1',
    ownerGeneration: 7,
  };
  const executeCore = vi.fn<DeviceRemoteSettingsPorts['executeCore']>(async () => MOCK_CORE_RESULT);
  const executeManage = vi.fn<NonNullable<DeviceRemoteSettingsPorts['executeManage']>>(async () => MOCK_MANAGE_RESULT);

  const handler = createDeviceRemoteSettingsHandler({
    runtimeId: 'rt-desktop-1',
    runtimeKind: 'desktop',
    domains: ['providers', 'im'],
    managementV1: true,
    cpuCores: () => 8,
    currentOwner: () => owner,
    assertOwner: (expected) => {
      if (!owner || owner.dataOwnerId !== expected.dataOwnerId || owner.ownerGeneration !== expected.ownerGeneration) {
        throw new Error('SETTINGS_OWNER_CHANGED');
      }
    },
    executeCore,
    executeManage,
  });

  return {
    handler,
    executeCore,
    executeManage,
    setOwner: (next: { dataOwnerId: string; ownerGeneration: number } | null) => {
      owner = next;
    },
  };
}

describe('createDeviceRemoteSettingsHandler', () => {
  it('returns runtime handshake metadata on open', async () => {
    const ctx = createSetup();
    const reply = await ctx.handler.handle({ op: 'open' }, 'ctrl-mac-1', () => {});
    expect(reply).toEqual({
      version: DEVICE_REMOTE_SETTINGS_VERSION,
      runtimeId: 'rt-desktop-1',
      ownerGeneration: 7,
      domains: ['providers', 'im'],
      managementV1: true,
      resourceCpuCores: 8,
      runtimeKind: 'desktop',
    });
  });

  it('routes readBatch/update commands to core and manage commands to management runtime', async () => {
    const ctx = createSetup();
    const readCommand = { kind: 'readBatch', domains: ['newTaskDefaults'] };
    await expect(
      ctx.handler.handle({ op: 'command', command: readCommand }, 'ctrl-mac-1', () => {}),
    ).resolves.toEqual(MOCK_CORE_RESULT);
    expect(ctx.executeCore).toHaveBeenCalledTimes(1);

    const manageCommand = {
      kind: 'manage',
      command: { operation: 'list', section: 'providers' },
    };
    await expect(
      ctx.handler.handle({ op: 'command', command: manageCommand }, 'ctrl-mac-1', () => {}),
    ).resolves.toEqual({ ok: true, management: MOCK_MANAGE_RESULT });
    expect(ctx.executeManage).toHaveBeenCalledTimes(1);
    expect(ctx.executeManage.mock.calls[0]?.[0]).toBe('ctrl-mac-1');
  });

  it('rejects CIS-only channel and desktop commands on the Device Link path', async () => {
    const ctx = createSetup();
    await expect(
      ctx.handler.handle(
        { op: 'command', command: { kind: 'channel', channel: 'cloud:im-settings:v1', args: [] } },
        'ctrl-1',
        () => {},
      ),
    ).resolves.toEqual({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
    await expect(
      ctx.handler.handle(
        { op: 'command', command: { kind: 'desktop', request: { action: 'status' } } },
        'ctrl-1',
        () => {},
      ),
    ).resolves.toEqual({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
    expect(ctx.executeCore).not.toHaveBeenCalled();
    expect(ctx.executeManage).not.toHaveBeenCalled();
  });

  it('enforces access revocation and owner scope changes before executing', async () => {
    const ctx = createSetup();
    await expect(
      ctx.handler.handle({ op: 'open' }, 'ctrl-revoked', () => {
        throw new Error('ACCESS_REVOKED');
      }),
    ).rejects.toThrow('ACCESS_REVOKED');

    ctx.setOwner(null);
    await expect(ctx.handler.handle({ op: 'open' }, 'ctrl-1', () => {})).rejects.toThrow(
      '[CLOUD_SETTINGS_SCOPE_CHANGED]',
    );
  });

  it('rejects malformed requests', async () => {
    const ctx = createSetup();
    await expect(ctx.handler.handle({ op: 'bad' }, 'ctrl-1', () => {})).rejects.toThrow(
      '[CLOUD_SETTINGS_INVALID_RESPONSE]',
    );
    await expect(
      ctx.handler.handle({ op: 'command', command: { kind: 'not-a-command' } }, 'ctrl-1', () => {}),
    ).resolves.toEqual({ ok: false, code: 'INVALID_PARAMS' });
  });
});
