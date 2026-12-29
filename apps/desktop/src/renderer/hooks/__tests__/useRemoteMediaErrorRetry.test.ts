// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useRemoteMediaErrorRetry,
  REMOTE_MEDIA_RETRY_MAX,
  REMOTE_MEDIA_RETRY_BASE_MS,
} from '../useRemoteMediaErrorRetry';
import { buildRemoteMediaUrl } from '../../../shared/remoteMediaUrl';

const REMOTE_URL = buildRemoteMediaUrl(
  { kind: 'device', deviceId: 'dev-1' },
  `cindy-media://blobs/${'a'.repeat(64)}.png`,
);
const LOCAL_URL = 'xdt-image://session-1/clipboard-1.png';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useRemoteMediaErrorRetry', () => {
  it('远程媒体失败 → 退避后清除错误态;三次用尽后固化', () => {
    const { result } = renderHook(() => useRemoteMediaErrorRetry(REMOTE_URL));
    expect(result.current.errored).toBe(false);

    for (let attempt = 0; attempt < REMOTE_MEDIA_RETRY_MAX; attempt++) {
      act(() => result.current.onLoadError());
      expect(result.current.errored).toBe(true);
      const delay = REMOTE_MEDIA_RETRY_BASE_MS * 2 ** attempt;
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(result.current.errored).toBe(true);
      act(() => vi.advanceTimersByTime(1));
      expect(result.current.errored).toBe(false);
    }

    act(() => result.current.onLoadError());
    act(() => vi.advanceTimersByTime(60 * 60 * 1000));
    expect(result.current.errored).toBe(true);
  });

  it('本机 scheme 失败 → 不重试,错误态固化', () => {
    const { result } = renderHook(() => useRemoteMediaErrorRetry(LOCAL_URL));
    act(() => result.current.onLoadError());
    act(() => vi.advanceTimersByTime(60 * 60 * 1000));
    expect(result.current.errored).toBe(true);
  });

  it('src 变化 → 错误态与重试计数重置(新地址重新有完整额度)', () => {
    const { result, rerender } = renderHook(({ src }) => useRemoteMediaErrorRetry(src), {
      initialProps: { src: LOCAL_URL },
    });
    act(() => result.current.onLoadError());
    expect(result.current.errored).toBe(true);

    rerender({ src: REMOTE_URL });
    expect(result.current.errored).toBe(false);

    act(() => result.current.onLoadError());
    act(() => vi.advanceTimersByTime(REMOTE_MEDIA_RETRY_BASE_MS));
    expect(result.current.errored).toBe(false);
  });

  it('卸载 → 挂起的重试 timer 被清理', () => {
    const { result, unmount } = renderHook(() => useRemoteMediaErrorRetry(REMOTE_URL));
    act(() => result.current.onLoadError());
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('手动 retry 与 focus/online 都会重置错误态与重试额度', () => {
    const { result } = renderHook(() => useRemoteMediaErrorRetry(REMOTE_URL));
    expect(result.current.manualRetryToken).toBeNull();
    for (let attempt = 0; attempt < REMOTE_MEDIA_RETRY_MAX; attempt++) {
      act(() => result.current.onLoadError());
      expect(result.current.manualRetryToken).toBeNull();
      act(() => vi.advanceTimersByTime(REMOTE_MEDIA_RETRY_BASE_MS * 2 ** attempt));
      expect(result.current.manualRetryToken).toBeNull();
    }
    act(() => result.current.onLoadError());
    act(() => vi.advanceTimersByTime(60_000));
    expect(result.current.errored).toBe(true);

    act(() => result.current.retry());
    expect(result.current.errored).toBe(false);
    const firstToken = result.current.manualRetryToken;
    expect(firstToken).toBeTruthy();

    act(() => result.current.onLoadError());
    expect(result.current.errored).toBe(true);
    expect(result.current.manualRetryToken).toBeNull();
    act(() => vi.advanceTimersByTime(REMOTE_MEDIA_RETRY_BASE_MS));
    expect(result.current.errored).toBe(false);
    expect(result.current.manualRetryToken).toBeNull();

    act(() => result.current.onLoadError());
    expect(result.current.errored).toBe(true);
    act(() => window.dispatchEvent(new Event('online')));
    expect(result.current.errored).toBe(false);
    expect(result.current.manualRetryToken).toBeNull();

    act(() => result.current.onLoadError());
    act(() => result.current.retry());
    expect(result.current.manualRetryToken).toBeTruthy();
    expect(result.current.manualRetryToken).not.toBe(firstToken);
  });

  it('本机 scheme 手动 retry 不附带远程 manualRetryToken', () => {
    const { result } = renderHook(() => useRemoteMediaErrorRetry(LOCAL_URL));
    act(() => result.current.onLoadError());
    act(() => result.current.retry());
    expect(result.current.errored).toBe(false);
    expect(result.current.manualRetryToken).toBeNull();
  });

  it('disabled 期间不排重试定时器,恢复 enabled 后自动清除错误态', () => {
    const { result, rerender } = renderHook(
      ({ enabled }) => useRemoteMediaErrorRetry(REMOTE_URL, enabled),
      { initialProps: { enabled: false } },
    );
    act(() => result.current.onLoadError());
    expect(result.current.errored).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    rerender({ enabled: true });
    expect(result.current.errored).toBe(false);
  });
});
