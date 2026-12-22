import { describe, it, expect, beforeEach } from 'vitest';

import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';

beforeEach(() => {
  dataOwnerTesting.reset();
  revokedDevicesStore.clearAll();
});

describe('revokedDevicesStore', () => {
  it('mark / has / clear 基本语义', () => {
    expect(revokedDevicesStore.has('dev-1')).toBe(false);
    revokedDevicesStore.markRevoked('dev-1');
    expect(revokedDevicesStore.has('dev-1')).toBe(true);
    expect(revokedDevicesStore.getSnapshot().has('dev-1')).toBe(true);
    revokedDevicesStore.clearRevoked('dev-1');
    expect(revokedDevicesStore.has('dev-1')).toBe(false);
  });

  it('快照引用:内容不变(重复 mark / clear 不存在项)不换引用;变化才换', () => {
    const s0 = revokedDevicesStore.getSnapshot();
    revokedDevicesStore.clearRevoked('absent');
    expect(revokedDevicesStore.getSnapshot()).toBe(s0);

    revokedDevicesStore.markRevoked('dev-1');
    const s1 = revokedDevicesStore.getSnapshot();
    expect(s1).not.toBe(s0);
    revokedDevicesStore.markRevoked('dev-1');
    expect(revokedDevicesStore.getSnapshot()).toBe(s1);
  });

  it('subscribe 在内容变化时收到通知;clearAll 一次性清空', () => {
    let n = 0;
    const off = revokedDevicesStore.subscribe(() => {
      n += 1;
    });
    revokedDevicesStore.markRevoked('a');
    revokedDevicesStore.markRevoked('b');
    revokedDevicesStore.markRevoked('a');
    expect(n).toBe(2);
    revokedDevicesStore.clearAll();
    expect(revokedDevicesStore.has('a')).toBe(false);
    expect(revokedDevicesStore.has('b')).toBe(false);
    expect(n).toBe(3);
    off();
    revokedDevicesStore.markRevoked('c');
    expect(n).toBe(3);
  });

  it('切换 DataOwnerGeneration 时自动清空撤权集合并通知订阅方', () => {
    setDataOwnerGeneration('owner-a', 1);
    revokedDevicesStore.markRevoked('peer-a');
    let notifications = 0;
    const off = revokedDevicesStore.subscribe(() => {
      notifications += 1;
    });
    setDataOwnerGeneration('owner-b', 2);
    expect(revokedDevicesStore.has('peer-a')).toBe(false);
    expect(revokedDevicesStore.getSnapshot().size).toBe(0);
    expect(notifications).toBe(1);
    off();
  });
});
