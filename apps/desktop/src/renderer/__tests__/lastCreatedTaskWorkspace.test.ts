// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  beginPendingCreatedTaskWorkspace,
  endPendingCreatedTaskWorkspace,
  getLastCreatedTaskWorkspace,
  getLastDeviceTaskWorkspace,
  rememberCreatedTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
} from '@/state/lastCreatedTaskWorkspace';

// 测试价值（engineering-conventions §3.2）：
// - 生产入口与可观察结果：乐观发送跳转前登记的在途工作区应立即被 getLastCreatedTaskWorkspace /
//   getLastDeviceTaskWorkspace 读到（供通用新建 / 切换设备立即回填），发送失败退出 finally 时自动回滚，
//   既避免新开任务闪回旧设备/旧项目，也不把未落库的失败目标污染进 localStorage。
// - 最小失败输入（unit）：先持久记住旧项目 A，再乐观发起新项目 B（未持久化），验证读到 B；
//   然后模拟失败结束 pending，验证自动回退回 A，并验证并发栈与多账号隔离。

describe('pending optimistic created task workspace memory', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  afterEach(() => {
    localStorage.clear();
    resetPendingCreatedTaskWorkspacesForTests();
  });

  it('recalls an in-flight optimistic workspace immediately and rolls back to persisted state if creation fails', () => {
    rememberCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/old-repo',
    });

    const token = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: 'studio-mac',
      deviceName: 'Studio Mac',
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });

    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual({
      deviceId: 'studio-mac',
      deviceName: 'Studio Mac',
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-mac')).toEqual({
      remoteHostId: null,
      workingDir: '/remote/new-repo',
    });
    // Another account never sees owner-a's in-flight optimistic target.
    expect(getLastCreatedTaskWorkspace('owner-b')).toBeNull();

    // Creation failed before rememberCreatedTaskWorkspace persisted anything: rollback restores old persisted target.
    endPendingCreatedTaskWorkspace(token);
    expect(getLastCreatedTaskWorkspace('owner-a')).toEqual({
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/old-repo',
    });
    expect(getLastDeviceTaskWorkspace('owner-a', 'studio-mac')).toBeNull();
  });

  it('keeps the latest concurrent pending workspace active when an older one finishes first', () => {
    const first = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/first',
    });
    const second = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: null,
      deviceName: null,
      remoteHostId: null,
      workingDir: '/local/second',
    });

    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBe('/local/second');
    endPendingCreatedTaskWorkspace(first);
    expect(getLastCreatedTaskWorkspace('owner-a')?.workingDir).toBe('/local/second');
    endPendingCreatedTaskWorkspace(second);
    expect(getLastCreatedTaskWorkspace('owner-a')).toBeNull();
  });
});
