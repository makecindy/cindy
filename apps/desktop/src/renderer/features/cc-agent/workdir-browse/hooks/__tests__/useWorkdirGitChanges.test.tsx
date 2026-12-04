// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReviewData } from '@/lib/gitReview.types';
import { notifyWorkdirFileSaved } from '../../lib/workdirGitEvents';
import { useWorkdirGitChanges } from '../useWorkdirGitChanges';

const get = vi.fn(
  async (): Promise<ReviewData> =>
    ({
      scope: { workdir: '/repo', repoRoot: '/repo' },
      status: { files: [] },
      diffs: { staged: [], unstaged: [] },
    }) as unknown as ReviewData,
);

vi.mock('@/lib/gitReviewTransport', () => ({
  gitReviewApiFor: () => ({ get }),
}));

describe('useWorkdirGitChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', { gitReview: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('re-reads status after a save in the same workdir and ignores other workdirs', async () => {
    // Tier: unit — 评审 #10979 P2：应用内保存文件后「已更改」列表必须重读状态，
    // 且只对同一 workdir 的保存事件做刷新。最小失败输入：保存事件后未触发 get。
    renderHook(() => useWorkdirGitChanges('session-1', '/repo', null));
    await act(async () => {
      await Promise.resolve();
    });
    expect(get).toHaveBeenCalledTimes(1);

    act(() => {
      notifyWorkdirFileSaved('/another-repo');
      vi.advanceTimersByTime(500);
    });
    expect(get).toHaveBeenCalledTimes(1);

    act(() => {
      // 结尾斜杠不同也算同一 workdir（保存方与侧栏拿到的路径写法不一定相同）。
      notifyWorkdirFileSaved('/repo/');
      vi.advanceTimersByTime(500);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(get).toHaveBeenCalledTimes(2);
  });
});
