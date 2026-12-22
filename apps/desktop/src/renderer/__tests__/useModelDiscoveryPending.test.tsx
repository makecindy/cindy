// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  useModelDiscoveryPending,
  type ModelDiscoveryPending,
} from '@/components/new-chat/useModelDiscoveryPending';

function deferred(): { promise: Promise<void>; resolve(): void; reject(e: unknown): void } {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function mount(): { current: ModelDiscoveryPending } {
  const ref = { current: null as unknown as ModelDiscoveryPending };
  function Probe(): null {
    ref.current = useModelDiscoveryPending();
    return null;
  }
  render(<Probe />);
  return ref;
}

afterEach(() => {
  cleanup();
});

describe('useModelDiscoveryPending', () => {
  it('begin 进入 pending，完成后收起', async () => {
    const hook = mount();
    expect(hook.current.pending).toBe(false);

    const flight = deferred();
    act(() => {
      hook.current.begin(() => flight.promise);
    });
    expect(hook.current.pending).toBe(true);

    await act(async () => {
      flight.resolve();
      await flight.promise;
    });
    expect(hook.current.pending).toBe(false);
  });

  it('发现失败也收起状态行（失败归因另有通道，不在这行讲）', async () => {
    const hook = mount();
    const flight = deferred();
    act(() => {
      hook.current.begin(() => flight.promise);
    });

    await act(async () => {
      flight.reject(new Error('app-server spawn failed'));
      await flight.promise.catch(() => undefined);
    });
    expect(hook.current.pending).toBe(false);
  });

  it('run 同步抛出时也不会卡在 pending', async () => {
    const hook = mount();
    await act(async () => {
      hook.current.begin(() => {
        throw new Error('ipc bridge missing');
      });
    });
    expect(hook.current.pending).toBe(false);
  });

  it('同步发起 run —— 打开面板那一刻就该发出请求，不推迟到微任务', () => {
    const hook = mount();
    const run = vi.fn(async () => undefined);
    act(() => {
      hook.current.begin(run);
    });
    expect(run).toHaveBeenCalledOnce();
  });

  it('先发起的那次回来不会清掉后发起的状态', async () => {
    const hook = mount();
    const first = deferred();
    const second = deferred();

    act(() => {
      hook.current.begin(() => first.promise);
    });
    act(() => {
      hook.current.begin(() => second.promise);
    });
    expect(hook.current.pending).toBe(true);

    await act(async () => {
      first.resolve();
      await first.promise;
    });
    expect(hook.current.pending).toBe(true);

    await act(async () => {
      second.resolve();
      await second.promise;
    });
    expect(hook.current.pending).toBe(false);
  });

  it('reset 立即收起，但不夺走在途请求的归属', async () => {
    const hook = mount();
    const stale = deferred();
    act(() => {
      hook.current.begin(() => stale.promise);
    });
    act(() => {
      hook.current.reset();
    });
    expect(hook.current.pending).toBe(false);

    const fresh = deferred();
    act(() => {
      hook.current.begin(() => fresh.promise);
    });
    expect(hook.current.pending).toBe(true);

    await act(async () => {
      stale.resolve();
      await stale.promise;
    });
    expect(hook.current.pending).toBe(true);

    await act(async () => {
      fresh.resolve();
      await fresh.promise;
    });
    expect(hook.current.pending).toBe(false);
  });

  it('begin 的身份稳定，可安全进 useCallback 依赖', () => {
    const seen: ModelDiscoveryPending[] = [];
    function Probe(): null {
      seen.push(useModelDiscoveryPending());
      return null;
    }
    const { rerender } = render(<Probe />);
    rerender(<Probe />);

    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[1].begin).toBe(seen[0].begin);
    expect(seen[1].reset).toBe(seen[0].reset);
  });
});
