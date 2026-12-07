/**
 * 测试价值
 * - 生产入口与可观察结果：deriveRemoteConnectionStatus 与 untrustedTransportDevicesStore；
 *   对端在线但因 Agent-Net 传输签名校验失败被拦截时，会话状态返回 identity-untrusted 而非误报 host-offline，
 *   恢复可信后回到 connected。
 * - Bug／规则依据：issue #16270 —— 控制端顶部误报「远程设备已离线」与设备面板「在线/忙碌中」矛盾。
 * - 现有覆盖缺口：此前无 identity-untrusted 状态与 untrustedTransportDevicesStore 的单测。
 * - 最小失败输入：linkStatus='online'、hostOnline=false、hostIdentityUntrusted=true；以及 store 的 apply/set/clearAll。
 * - tier：unit（纯函数 + 内存 store，无 DOM/IPC）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { deriveRemoteConnectionStatus } from '../useRemoteSessionConnection';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';

describe('deriveRemoteConnectionStatus & untrustedTransportDevicesStore', () => {
  afterEach(() => {
    untrustedTransportDevicesStore.clearAll();
  });

  it('prioritizes identity-untrusted over host-offline while self link is online', () => {
    expect(deriveRemoteConnectionStatus('online', false, false, true)).toBe('identity-untrusted');
    expect(deriveRemoteConnectionStatus('online', true, true, true)).toBe('identity-untrusted');
    // Self disconnect still takes precedence over peer-level status.
    expect(deriveRemoteConnectionStatus('connecting', false, false, true)).toBe('reconnecting');
    // Once peer recovers, normal status resumes.
    expect(deriveRemoteConnectionStatus('online', true, false, false)).toBe('connected');
    expect(deriveRemoteConnectionStatus('online', false, false, false)).toBe('host-offline');
  });

  it('tracks untrusted peer ids with referential stability and notifies subscribers on change', () => {
    const listener = vi.fn();
    const off = untrustedTransportDevicesStore.subscribe(listener);
    try {
      const initial = untrustedTransportDevicesStore.getSnapshot();
      expect(initial.size).toBe(0);

      untrustedTransportDevicesStore.apply('mac-1', true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(untrustedTransportDevicesStore.getSnapshot().has('mac-1')).toBe(true);

      // Idempotent apply does not notify or allocate a new snapshot.
      const afterAdd = untrustedTransportDevicesStore.getSnapshot();
      untrustedTransportDevicesStore.apply('mac-1', true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(untrustedTransportDevicesStore.getSnapshot()).toBe(afterAdd);

      untrustedTransportDevicesStore.apply('mac-2', true);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(untrustedTransportDevicesStore.has('mac-2')).toBe(true);
      expect(Array.from(untrustedTransportDevicesStore.getSnapshot())).toEqual(['mac-1', 'mac-2']);

      untrustedTransportDevicesStore.apply('mac-1', false);
      expect(listener).toHaveBeenCalledTimes(3);
      expect(Array.from(untrustedTransportDevicesStore.getSnapshot())).toEqual(['mac-2']);

      untrustedTransportDevicesStore.clearAll();
      expect(listener).toHaveBeenCalledTimes(4);
      expect(untrustedTransportDevicesStore.getSnapshot().size).toBe(0);
    } finally {
      off();
    }
  });
});
