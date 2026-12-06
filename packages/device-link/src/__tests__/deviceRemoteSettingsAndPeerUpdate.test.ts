/**
 * 测试价值
 * - 生产入口与可观察结果：@cindy/device-link 导出的 deviceRemoteSettings、peerAppUpdate（含 AutoUpdateWindow）
 *   与 allowlist/timeout 路由规则。
 * - Bug/规则依据：2026-12-02 全设备远程设置与跨设备更新时段能力；保证跨午夜更新时段判定正确、
 *   set-policy 与 remote-settings 校验严格拒绝畸形入参，且新频道只进入同账号远程白名单。
 * - tier：unit（纯函数进程内测试，无 I/O）。
 */
import { describe, expect, it } from 'vitest';
import {
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  DEVICE_REMOTE_SETTINGS_TIMEOUT_MS,
  DEVICE_REMOTE_SETTINGS_VERSION,
  PEER_APP_UPDATE_CHANNEL,
  REMOTE_INVOKE_ALLOWLIST,
  formatAutoUpdateWindow,
  isHourInAutoUpdateWindow,
  parseAutoUpdateWindow,
  parseDeviceRemoteSettingsOpenReply,
  parseDeviceRemoteSettingsRequest,
  parsePeerAppUpdateRequest,
  parsePeerAppUpdateStatus,
  resolveRemoteInvokeTimeoutMs,
} from '../index.js';

describe('deviceRemoteSettings protocol', () => {
  it('allows DEVICE_REMOTE_SETTINGS_CHANNEL with 30s timeout in allowlist', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(DEVICE_REMOTE_SETTINGS_CHANNEL)).toBe(true);
    expect(resolveRemoteInvokeTimeoutMs(DEVICE_REMOTE_SETTINGS_CHANNEL, [], 'desktop')).toBe(
      DEVICE_REMOTE_SETTINGS_TIMEOUT_MS,
    );
    expect(REMOTE_INVOKE_ALLOWLIST.has(PEER_APP_UPDATE_CHANNEL)).toBe(true);
  });

  it('parses valid open/command requests and rejects malformed inputs', () => {
    expect(parseDeviceRemoteSettingsRequest({ op: 'open' })).toEqual({ op: 'open' });
    expect(parseDeviceRemoteSettingsRequest({ op: 'command', command: { type: 'readBatch' } })).toEqual({
      op: 'command',
      command: { type: 'readBatch' },
    });
    expect(parseDeviceRemoteSettingsRequest(null)).toBeNull();
    expect(parseDeviceRemoteSettingsRequest({ op: 'command', command: 'bad' })).toBeNull();
    expect(parseDeviceRemoteSettingsRequest({ op: 'unknown' })).toBeNull();
  });

  it('parses valid open replies including runtimeKind and rejects invalid domain lists', () => {
    expect(
      parseDeviceRemoteSettingsOpenReply({
        version: DEVICE_REMOTE_SETTINGS_VERSION,
        runtimeId: 'rt-1',
        ownerGeneration: 4,
        domains: ['providers', 'im'],
        managementV1: true,
        resourceCpuCores: 8,
        runtimeKind: 'desktop',
      }),
    ).toEqual({
      version: 1,
      runtimeId: 'rt-1',
      ownerGeneration: 4,
      domains: ['providers', 'im'],
      managementV1: true,
      resourceCpuCores: 8,
      runtimeKind: 'desktop',
    });

    expect(
      parseDeviceRemoteSettingsOpenReply({
        version: DEVICE_REMOTE_SETTINGS_VERSION,
        runtimeId: 'rt-1',
        ownerGeneration: 4,
        domains: ['providers', '', 123],
        managementV1: true,
      }),
    ).toBeNull();
    expect(parseDeviceRemoteSettingsOpenReply({ runtimeId: '', ownerGeneration: 0, domains: [], managementV1: false })).toBeNull();
  });
});

describe('peerAppUpdate policy & AutoUpdateWindow', () => {
  it('validates AutoUpdateWindow bounds and formats 24h ranges', () => {
    expect(parseAutoUpdateWindow({ startHour: 3, durationHours: 2 })).toEqual({ startHour: 3, durationHours: 2 });
    expect(formatAutoUpdateWindow({ startHour: 3, durationHours: 2 })).toBe('03:00–05:00');
    expect(formatAutoUpdateWindow({ startHour: 23, durationHours: 2 })).toBe('23:00–01:00');
    expect(parseAutoUpdateWindow({ startHour: -1, durationHours: 2 })).toBeNull();
    expect(parseAutoUpdateWindow({ startHour: 24, durationHours: 2 })).toBeNull();
    expect(parseAutoUpdateWindow({ startHour: 3, durationHours: 0 })).toBeNull();
    expect(parseAutoUpdateWindow({ startHour: 3, durationHours: 25 })).toBeNull();
    expect(parseAutoUpdateWindow({ startHour: 3.5, durationHours: 2 })).toBeNull();
  });

  it('evaluates normal, midnight-wrapping, full-day, and unrestricted update windows', () => {
    expect(isHourInAutoUpdateWindow(14, null)).toBe(true);
    expect(isHourInAutoUpdateWindow(14, undefined)).toBe(true);
    expect(isHourInAutoUpdateWindow(14, { startHour: 0, durationHours: 24 })).toBe(true);

    const night = { startHour: 3, durationHours: 2 };
    expect(isHourInAutoUpdateWindow(2, night)).toBe(false);
    expect(isHourInAutoUpdateWindow(3, night)).toBe(true);
    expect(isHourInAutoUpdateWindow(4, night)).toBe(true);
    expect(isHourInAutoUpdateWindow(5, night)).toBe(false);

    const wrap = { startHour: 23, durationHours: 2 };
    expect(isHourInAutoUpdateWindow(22, wrap)).toBe(false);
    expect(isHourInAutoUpdateWindow(23, wrap)).toBe(true);
    expect(isHourInAutoUpdateWindow(0, wrap)).toBe(true);
    expect(isHourInAutoUpdateWindow(1, wrap)).toBe(false);
  });

  it('parses extended peerAppUpdate status and set-policy requests while keeping legacy compatibility', () => {
    expect(parsePeerAppUpdateRequest({ action: 'status' })).toEqual({ action: 'status' });
    expect(parsePeerAppUpdateRequest({ action: 'status', forceRefresh: true })).toEqual({
      action: 'status',
      forceRefresh: true,
    });
    expect(parsePeerAppUpdateRequest({ action: 'status', forceRefresh: 'yes' })).toBeNull();

    expect(
      parsePeerAppUpdateRequest({
        action: 'set-policy',
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 3, durationHours: 2 },
      }),
    ).toEqual({
      action: 'set-policy',
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 3, durationHours: 2 },
    });
    expect(parsePeerAppUpdateRequest({ action: 'set-policy', autoUpdateWindow: null })).toEqual({
      action: 'set-policy',
      autoUpdateWindow: null,
    });
    expect(parsePeerAppUpdateRequest({ action: 'set-policy' })).toBeNull();
    expect(parsePeerAppUpdateRequest({ action: 'set-policy', autoRelaunchOnIdle: 'true' })).toBeNull();

    // Legacy minimal status still parses cleanly.
    expect(parsePeerAppUpdateStatus({ version: 1, state: 'up-to-date', currentVersion: '0.2.0' })).toEqual({
      version: 1,
      state: 'up-to-date',
      currentVersion: '0.2.0',
    });

    // Extended status preserves policy & runtimeKind.
    expect(
      parsePeerAppUpdateStatus({
        version: 1,
        state: 'available',
        currentVersion: '0.2.0',
        targetVersion: '0.2.1',
        autoRelaunchOnIdle: true,
        autoUpdateWindow: { startHour: 23, durationHours: 2 },
        unattendedInstallSupported: true,
        canManageAutoUpdate: true,
        timeZone: 'Asia/Shanghai',
        runtimeKind: 'desktop',
        activeTaskCount: 3,
        hasNonResumableBackgroundWork: false,
      }),
    ).toMatchObject({
      state: 'available',
      autoRelaunchOnIdle: true,
      autoUpdateWindow: { startHour: 23, durationHours: 2 },
      unattendedInstallSupported: true,
      canManageAutoUpdate: true,
      timeZone: 'Asia/Shanghai',
      runtimeKind: 'desktop',
      activeTaskCount: 3,
      hasNonResumableBackgroundWork: false,
    });

    // Rejects invalid negative/float activeTaskCount cleanly.
    const invalidCount = parsePeerAppUpdateStatus({
      version: 1,
      state: 'available',
      currentVersion: '0.2.0',
      targetVersion: '0.2.1',
      activeTaskCount: -1,
    });
    expect(invalidCount?.activeTaskCount).toBeUndefined();
  });
});
