// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('@/lib/secondaryWindow', () => ({ isSecondaryWindow: () => false }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));

import { EnvCheckProvider, useEnvCheck } from '../EnvCheckContext';

interface Deferred<T> {
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

type BinaryPayload = Record<string, unknown>;
type UpdatePayload = Record<string, unknown>;

let binaryCb: (p: BinaryPayload) => void = () => {};
let updateCb: (p: UpdatePayload) => void = () => {};
let envCheckCalls: Array<Deferred<unknown>> = [];
let appUpdateCalls: Array<Deferred<unknown>> = [];

beforeEach(() => {
  binaryCb = () => {};
  updateCb = () => {};
  envCheckCalls = [];
  appUpdateCalls = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    onBinaryDownloadProgress: (cb: (p: BinaryPayload) => void) => {
      binaryCb = cb;
      return () => {};
    },
    onAppUpdateProgress: (cb: (p: UpdatePayload) => void) => {
      updateCb = cb;
      return () => {};
    },
    checkEnvironment: () =>
      new Promise((resolve, reject) => {
        envCheckCalls.push({ resolve, reject });
      }),
    checkAppUpdate: () =>
      new Promise((resolve, reject) => {
        appUpdateCalls.push({ resolve, reject });
      }),
  };
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <EnvCheckProvider>{children}</EnvCheckProvider>
);

async function mountAndKick() {
  const view = renderHook(() => useEnvCheck(), { wrapper });
  await waitFor(() => expect(envCheckCalls.length).toBe(1));
  await act(async () => {
    void view.result.current.checkEnvironment();
  });
  await waitFor(() => expect(envCheckCalls.length).toBe(2));
  expect(appUpdateCalls.length).toBe(1);
  return view;
}

const flush = () => act(async () => {});

describe('EnvCheckContext dev 短路径的 ripgrep fail-fast (#1956)', () => {
  it('dev:ripgrep failed 进 failed 态,不被 dev 的无条件放行吞掉', async () => {
    const view = renderHook(() => useEnvCheck(), { wrapper });
    await waitFor(() => expect(envCheckCalls.length).toBe(1));

    await act(async () => {
      envCheckCalls[0].resolve({
        allPassed: false,
        ripgrep: { status: 'failed', error: 'Bundled ripgrep not found' },
      });
    });

    await waitFor(() => expect(view.result.current.status).toBe('failed'));
  });

  it('dev:claude/codex 缺失维持既有放行(只有 ripgrep 失败才拦)', async () => {
    const view = renderHook(() => useEnvCheck(), { wrapper });
    await waitFor(() => expect(envCheckCalls.length).toBe(1));

    await act(async () => {
      envCheckCalls[0].resolve({
        allPassed: false,
        claudeCode: { status: 'failed', error: 'no claude binary' },
      });
    });

    await waitFor(() => expect(view.result.current.status).toBe('passed'));
  });
});

describe('EnvCheckContext 启动下载进度时序', () => {
  it('热更先下(常态):Phase 2 在途期间热更进度直接驱动 splash,二进制接管时归零', async () => {
    const { result } = await mountAndKick();
    expect(result.current.status).toBe('checking');
    const reset0 = result.current.resetSignal;

    act(() => updateCb({ progress: 30, received: 30 * 1024 * 1024, total: 100 * 1024 * 1024 }));
    expect(result.current.status).toBe('updating');
    expect(result.current.downloadProgress).toBe(30);

    act(() => updateCb({ progress: 100, received: 100 * 1024 * 1024, total: 100 * 1024 * 1024 }));
    expect(result.current.downloadProgress).toBe(100);
    expect(result.current.resetSignal).toBe(reset0);

    appUpdateCalls[0].resolve({ hasUpdate: true, action: 'relaunch', version: '9.9.9' });
    await flush();

    act(() => binaryCb({ progress: 5, step: 1, totalSteps: 2 }));
    expect(result.current.status).toBe('downloading');
    expect(result.current.downloadProgress).toBe(5);
    expect(result.current.step).toBe(1);
    expect(result.current.resetSignal).toBe(reset0 + 1);

    act(() => updateCb({ progress: 100, received: 100, total: 100 }));
    expect(result.current.status).toBe('downloading');
    expect(result.current.downloadProgress).toBe(5);

    act(() => binaryCb({ progress: 100, step: 1, totalSteps: 2 }));

    await act(async () => {
      envCheckCalls[1].resolve({ allPassed: true });
    });
    await waitFor(() => expect(result.current.status).toBe('update_done'));
    expect(result.current.updateVersion).toBe('9.9.9');
  });

  it('二进制先下:Phase 2 结束后热更接管,二进制乱序尾包被丢弃', async () => {
    const { result } = await mountAndKick();
    const reset0 = result.current.resetSignal;

    act(() => binaryCb({ progress: 40 }));
    expect(result.current.status).toBe('downloading');
    expect(result.current.downloadProgress).toBe(40);
    expect(result.current.resetSignal).toBe(reset0);

    act(() => binaryCb({ progress: 100 }));

    await act(async () => {
      envCheckCalls[1].resolve({ allPassed: true });
    });

    act(() => binaryCb({ progress: 77 }));
    expect(result.current.downloadProgress).toBe(100);

    act(() => updateCb({ progress: 10, received: 10, total: 100 }));
    expect(result.current.status).toBe('updating');
    expect(result.current.downloadProgress).toBe(10);
    expect(result.current.resetSignal).toBe(reset0 + 1);

    appUpdateCalls[0].resolve({ hasUpdate: true, action: 'relaunch', version: '9.9.9' });
    await waitFor(() => expect(result.current.status).toBe('update_done'));
  });

  it('D 场景 reset payload:归零一次,不重复 bump', async () => {
    const { result } = await mountAndKick();
    const reset0 = result.current.resetSignal;

    act(() => binaryCb({ progress: 100, step: 1, totalSteps: 2 }));
    act(() => binaryCb({ progress: 0, step: 2, totalSteps: 2, reset: true }));
    expect(result.current.resetSignal).toBe(reset0 + 1);
    expect(result.current.downloadProgress).toBe(0);
    expect(result.current.step).toBe(2);
  });

  it('二进制检查失败是终态:后台热更进度事件不得刷回 updating(防 splash 卡死)', async () => {
    const { result } = await mountAndKick();

    act(() => binaryCb({ failed: true, error: 'NETWORK' }));
    expect(result.current.status).toBe('failed');

    act(() => updateCb({ progress: 50, received: 50, total: 100 }));
    expect(result.current.status).toBe('failed');

    await act(async () => {
      envCheckCalls[1].resolve({ allPassed: false });
    });
    expect(result.current.status).toBe('failed');
  });

  it('热更下载失败不阻断本地功能', async () => {
    const { result } = await mountAndKick();

    await act(async () => {
      envCheckCalls[1].resolve({ allPassed: true });
    });

    act(() => updateCb({ progress: 20, received: 20, total: 100 }));
    expect(result.current.status).toBe('updating');

    act(() => updateCb({ failed: true, error: 'NETWORK' }));
    expect(result.current.status).toBe('updating');

    appUpdateCalls[0].resolve({ hasUpdate: true, action: 'none', error: 'download_failed' });
    await flush();
    await waitFor(() => expect(result.current.status).toBe('passed'));
  });

  it('下载开始后断网，在固定预算后进入主界面且不被迟到事件拉回', async () => {
    const { result } = await mountAndKick();
    vi.useFakeTimers();
    try {
      await act(async () => envCheckCalls[1].resolve({ allPassed: true }));
      act(() => updateCb({ progress: 20 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(result.current.status).toBe('passed');
      act(() => updateCb({ failed: true }));
      await act(async () => appUpdateCalls[0].resolve({ hasUpdate: true, action: 'relaunch', version: '9.9.9' }));
      expect(result.current.status).toBe('passed');
    } finally { vi.useRealTimers(); }
  });

  it('manifest 拉取失败:放行进 app(离线用户不能被锁在 splash)', async () => {
    const { result } = await mountAndKick();

    await act(async () => {
      envCheckCalls[1].resolve({ allPassed: true });
    });
    appUpdateCalls[0].resolve({ hasUpdate: false, action: 'none', error: 'manifest_failed' });
    await waitFor(() => expect(result.current.status).toBe('passed'));
  });

  it('update_done 终态不被热更进度尾包刷掉(既有保护回归)', async () => {
    const { result } = await mountAndKick();

    await act(async () => {
      envCheckCalls[1].resolve({ allPassed: true });
    });
    appUpdateCalls[0].resolve({ hasUpdate: true, action: 'relaunch', version: '9.9.9' });
    await waitFor(() => expect(result.current.status).toBe('update_done'));

    act(() => updateCb({ progress: 100, received: 100, total: 100 }));
    expect(result.current.status).toBe('update_done');
  });
});
