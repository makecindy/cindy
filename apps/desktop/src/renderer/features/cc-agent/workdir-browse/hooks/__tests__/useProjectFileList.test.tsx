// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAllFiles: vi.fn(),
}));

vi.mock('@/lib/fileBrowserTransport', () => ({
  fileBrowserApiFor: () => ({
    listAllFiles: mocks.listAllFiles,
  }),
}));

import { _resetProjectFileListCache, useProjectFileList } from '../useProjectFileList';

type HookProps = {
  workdir: string;
  enabled?: boolean;
};

function renderList(initial: HookProps) {
  return renderHook(
    ({ workdir, enabled }: HookProps) =>
      useProjectFileList(workdir, null, null, enabled === undefined ? undefined : { enabled }),
    { initialProps: initial },
  );
}

function listResult(files: string[], truncated = false) {
  return { files, truncated, elapsedMs: 5 };
}

describe('useProjectFileList', () => {
  beforeEach(() => {
    _resetProjectFileListCache();
    mocks.listAllFiles.mockReset();
    mocks.listAllFiles.mockResolvedValue(listResult(['a.ts', 'src/b.ts']));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      fileBrowser: { listAllFiles: () => undefined },
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-25T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('不传 options 时保持旧语义:挂载即拉', async () => {
    const { result } = renderList({ workdir: '/repo' });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);
    expect(result.current.files).toEqual(['a.ts', 'src/b.ts']);
  });

  it('keeps incomplete status in the cache and clears it after a successful refresh', async () => {
    mocks.listAllFiles.mockResolvedValueOnce({ ...listResult(['a.ts']), skippedPaths: true })
      .mockResolvedValueOnce(listResult(['a.ts', 'locked/b.ts']));
    const { result, rerender } = renderList({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.skippedPaths).toBe(true));
    rerender({ workdir: '/repo', enabled: false });
    rerender({ workdir: '/repo', enabled: true });
    expect(result.current.skippedPaths).toBe(true);
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.files).toContain('locked/b.ts'));
    expect(result.current.skippedPaths).toBeUndefined();
  });

  it('enabled=false 时不发 IPC,不进入 loading', () => {
    const { result } = renderList({ workdir: '/repo', enabled: false });
    expect(mocks.listAllFiles).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.files).toEqual([]);
  });

  it('enabled 翻 true 时才发起首次拉取', async () => {
    const { result, rerender } = renderList({ workdir: '/repo', enabled: false });
    expect(mocks.listAllFiles).not.toHaveBeenCalled();

    rerender({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.files).toEqual(['a.ts', 'src/b.ts']));
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);
  });

  it('true→false→true 且缓存新鲜:不重复拉取', async () => {
    const { result, rerender } = renderList({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.files.length).toBe(2));

    rerender({ workdir: '/repo', enabled: false });
    rerender({ workdir: '/repo', enabled: true });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);
    expect(result.current.files).toEqual(['a.ts', 'src/b.ts']);
  });

  it('普通快照 30s 过期:重新 enabled 时重拉', async () => {
    const { result, rerender } = renderList({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.files.length).toBe(2));

    rerender({ workdir: '/repo', enabled: false });
    vi.setSystemTime(new Date('2026-07-25T12:00:31Z'));
    rerender({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(mocks.listAllFiles).toHaveBeenCalledTimes(2));
  });

  it('truncated 快照放宽到 5 分钟:31s 不重拉,5 分钟后重拉', async () => {
    mocks.listAllFiles.mockResolvedValue(listResult(['a.ts'], true));
    const { result, rerender } = renderList({ workdir: '/big', enabled: true });
    await waitFor(() => expect(result.current.truncated).toBe(true));
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);

    rerender({ workdir: '/big', enabled: false });
    vi.setSystemTime(new Date('2026-07-25T12:00:31Z'));
    rerender({ workdir: '/big', enabled: true });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);

    rerender({ workdir: '/big', enabled: false });
    vi.setSystemTime(new Date('2026-07-25T12:05:32Z'));
    rerender({ workdir: '/big', enabled: true });
    await waitFor(() => expect(mocks.listAllFiles).toHaveBeenCalledTimes(2));
  });

  it('refresh 在 enabled=false 时只失效缓存不扫描;下次 enabled 拉新', async () => {
    const { result, rerender } = renderList({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.files.length).toBe(2));

    rerender({ workdir: '/repo', enabled: false });
    act(() => {
      result.current.refresh();
    });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);

    rerender({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(mocks.listAllFiles).toHaveBeenCalledTimes(2));
  });

  it('refresh 在 enabled=true 时立即重拉(旧语义)', async () => {
    const { result } = renderList({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.files.length).toBe(2));

    act(() => {
      result.current.refresh();
    });
    await waitFor(() => expect(mocks.listAllFiles).toHaveBeenCalledTimes(2));
  });

  it('error token(如 RG_UNAVAILABLE)随缓存保留:enabled 翻转 + 缓存命中后不丢', async () => {
    mocks.listAllFiles.mockResolvedValue({ files: [], truncated: false, elapsedMs: 5, error: 'RG_UNAVAILABLE' });
    const { result, rerender } = renderList({ workdir: '/remote', enabled: true });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.error).toBe('RG_UNAVAILABLE');

    rerender({ workdir: '/remote', enabled: false });
    expect(result.current.error).toBe('RG_UNAVAILABLE');
    rerender({ workdir: '/remote', enabled: true });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe('RG_UNAVAILABLE');
    expect(result.current.files).toEqual([]);
  });

  it('disabled refresh 清空 state:重新 enabled 拉取期间不闪 stale 结果', async () => {
    const { result, rerender } = renderList({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.files.length).toBe(2));

    rerender({ workdir: '/repo', enabled: false });
    act(() => {
      result.current.refresh();
    });
    expect(result.current.files).toEqual([]);

    rerender({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(mocks.listAllFiles).toHaveBeenCalledTimes(2));
  });

  it('enabled=true 的 refresh 作废在途请求并发起新扫描,最终展示新快照', async () => {
    let resolveOld!: (v: { files: string[]; truncated: boolean; elapsedMs: number }) => void;
    mocks.listAllFiles.mockImplementationOnce(
      () => new Promise((done) => { resolveOld = done; }),
    );
    const { result } = renderList({ workdir: '/repo', enabled: true });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);

    mocks.listAllFiles.mockResolvedValue(listResult(['fresh.ts']));
    act(() => {
      result.current.refresh();
    });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveOld(listResult(['stale.ts']));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.files).toEqual(['fresh.ts']));
  });

  it('piggyback 消费 inflight 的解析值:fetch 失败(不写缓存)时搭车方同样拿到 error', async () => {
    let rejectFetch!: (err: Error) => void;
    mocks.listAllFiles.mockImplementationOnce(
      () => new Promise((_done, fail) => { rejectFetch = fail; }),
    );
    const first = renderList({ workdir: '/repo', enabled: true });
    const second = renderList({ workdir: '/repo', enabled: true });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectFetch(new Error('boom'));
      await Promise.resolve();
    });
    await waitFor(() => expect(first.result.current.error).toContain('boom'));
    await waitFor(() => expect(second.result.current.error).toContain('boom'));
    expect(second.result.current.isLoading).toBe(false);
  });

  it('另一实例 refresh 时,在途实例不卡 loading,追上新请求的结果', async () => {
    let resolveOld!: (v: { files: string[]; truncated: boolean; elapsedMs: number }) => void;
    mocks.listAllFiles.mockImplementationOnce(
      () => new Promise((done) => { resolveOld = done; }),
    );
    const x = renderList({ workdir: '/repo', enabled: true });
    const y = renderList({ workdir: '/repo', enabled: true });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);

    mocks.listAllFiles.mockResolvedValue(listResult(['fresh.ts']));
    act(() => {
      y.result.current.refresh();
    });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveOld(listResult(['stale.ts']));
      await Promise.resolve();
    });
    await waitFor(() => expect(x.result.current.isLoading).toBe(false));
    expect(x.result.current.files).toEqual(['fresh.ts']);
    await waitFor(() => expect(y.result.current.files).toEqual(['fresh.ts']));
  });

  it('拉取失败回退缓存时保留 truncated 标志', async () => {
    mocks.listAllFiles.mockResolvedValue(listResult(['a.ts'], true));
    const { result, rerender } = renderList({ workdir: '/big', enabled: true });
    await waitFor(() => expect(result.current.truncated).toBe(true));

    rerender({ workdir: '/big', enabled: false });
    vi.setSystemTime(new Date('2026-07-25T12:06:00Z'));
    mocks.listAllFiles.mockRejectedValueOnce(new Error('boom'));
    rerender({ workdir: '/big', enabled: true });
    await waitFor(() => expect(result.current.error).toContain('boom'));
    expect(result.current.files).toEqual(['a.ts']);
    expect(result.current.truncated).toBe(true);
  });

  it('refresh 期间完成的在途请求不得把旧快照写回缓存', async () => {
    let resolveFetch!: (v: { files: string[]; truncated: boolean; elapsedMs: number }) => void;
    mocks.listAllFiles.mockImplementationOnce(
      () => new Promise((done) => { resolveFetch = done; }),
    );
    const { result, rerender } = renderList({ workdir: '/repo', enabled: true });
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(1);

    rerender({ workdir: '/repo', enabled: false });
    act(() => {
      result.current.refresh();
    });
    await act(async () => {
      resolveFetch(listResult(['stale.ts']));
      await Promise.resolve();
    });

    mocks.listAllFiles.mockResolvedValue(listResult(['fresh.ts']));
    rerender({ workdir: '/repo', enabled: true });
    await waitFor(() => expect(result.current.files).toEqual(['fresh.ts']));
    expect(mocks.listAllFiles).toHaveBeenCalledTimes(2);
  });
});
