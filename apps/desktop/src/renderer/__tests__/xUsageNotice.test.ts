// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acknowledgeXUsage,
  isXUsageAcknowledged,
  resetXUsageNoticeMemoryState,
} from '@/state/xUsageNotice';

const STORAGE_KEY = 'xUsageNotice.acknowledgedPrincipals';

describe('xUsageNotice', () => {
  beforeEach(() => {
    localStorage.clear();
    resetXUsageNoticeMemoryState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetXUsageNoticeMemoryState();
  });

  it('确认过的账号判已知晓, 没确认过的不判', () => {
    expect(isXUsageAcknowledged('x-user-1')).toBe(false);
    acknowledgeXUsage('x-user-1');
    expect(isXUsageAcknowledged('x-user-1')).toBe(true);
    expect(isXUsageAcknowledged('x-user-2')).toBe(false);
  });

  it('空 principalId 既不记账也不判已知晓: 别把「拿不到账号 id」当成已确认', () => {
    acknowledgeXUsage('');
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(isXUsageAcknowledged('')).toBe(false);
  });

  it('多次确认累积而不是互相覆盖', () => {
    acknowledgeXUsage('x-user-1');
    acknowledgeXUsage('x-user-2');
    expect(isXUsageAcknowledged('x-user-1')).toBe(true);
    expect(isXUsageAcknowledged('x-user-2')).toBe(true);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')).toHaveLength(2);
  });

  it('坏数据按「没确认过」处理, 不抛错', () => {
    for (const bad of ['not json', '{"a":1}', '42', '"x-user-1"']) {
      localStorage.setItem(STORAGE_KEY, bad);
      expect(() => isXUsageAcknowledged('x-user-1')).not.toThrow();
      expect(isXUsageAcknowledged('x-user-1')).toBe(false);
    }
  });

  it('数组里的非字符串项被过滤掉, 不影响同数组里的合法项', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([null, 1, { a: 1 }, 'x-user-1']));
    expect(isXUsageAcknowledged('x-user-1')).toBe(true);
  });

  it('localStorage 写不进去时退到进程内兜底: 本次会话内不重复弹', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    acknowledgeXUsage('x-user-1');
    expect(isXUsageAcknowledged('x-user-1')).toBe(true);
  });

  it('localStorage 一直写不进去时, 多个账号在内存兜底里累积而不是互相覆盖', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    acknowledgeXUsage('x-user-1');
    acknowledgeXUsage('x-user-2');
    expect(isXUsageAcknowledged('x-user-1'), '第一个账号不该被第二个覆盖掉').toBe(true);
    expect(isXUsageAcknowledged('x-user-2')).toBe(true);
  });

  it('storage 从坏转好: 第一次写成功把内存里攒下的账号一并落盘', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    acknowledgeXUsage('x-user-1');
    acknowledgeXUsage('x-user-2');
    setItem.mockRestore();
    acknowledgeXUsage('x-user-3');

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]').sort()).toEqual([
      'x-user-1',
      'x-user-2',
      'x-user-3',
    ]);
    localStorage.clear();
    for (const id of ['x-user-1', 'x-user-2', 'x-user-3']) {
      expect(isXUsageAcknowledged(id), `${id} 应随 storage 清空回到未确认`).toBe(false);
    }
  });

  it('写成功后不留内存态: 别人清掉 key 之后本窗口要跟着回到未确认', () => {
    acknowledgeXUsage('x-user-1');
    expect(isXUsageAcknowledged('x-user-1')).toBe(true);
    localStorage.clear();
    expect(isXUsageAcknowledged('x-user-1')).toBe(false);
  });
});
