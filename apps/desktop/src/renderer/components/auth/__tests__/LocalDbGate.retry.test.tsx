// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggerMock = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => loggerMock,
}));

const authState = vi.hoisted(() => ({
  current: {
    user: { id: 'user-1' },
    dataOwnerId: 'user-1',
    dataOwnerGeneration: 1,
    mode: 'cloud',
    logout: vi.fn().mockResolvedValue(undefined),
    exitLocalMode: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => authState.current,
}));

import { LocalDbGate } from '../LocalDbGate';

type ElectronApiStub = {
  localDb: {
    onRuntimeCorruption?: ElectronAPI['localDb']['onRuntimeCorruption'];
    ensureReady: ReturnType<typeof vi.fn<ElectronAPI['localDb']['ensureReady']>>;
  };
  appReadyForBot: ReturnType<typeof vi.fn>;
  copyTextToClipboard: ReturnType<typeof vi.fn>;
  getUpdateStatus: ReturnType<typeof vi.fn>;
  onUpdateStatus: ReturnType<typeof vi.fn>;
};

function stubElectronApi(): ElectronApiStub {
  const api: ElectronApiStub = {
    localDb: {
      ensureReady: vi.fn<ElectronAPI['localDb']['ensureReady']>().mockResolvedValue({ ready: true }),
    },
    appReadyForBot: vi.fn().mockResolvedValue(undefined),
    copyTextToClipboard: vi.fn().mockResolvedValue(undefined),
    getUpdateStatus: vi.fn().mockResolvedValue({ status: 'idle' }),
    onUpdateStatus: vi.fn(() => () => {}),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = api;
  return api;
}

function gateTree() {
  return (
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route element={<LocalDbGate />}>
          <Route index element={<div data-testid="main-content" />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

function renderGate() {
  return render(gateTree());
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advanceRetryDelay(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await flushAsync();
}

describe('LocalDbGate 有限重试', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    authState.current.user = { id: 'user-1' };
    authState.current.dataOwnerId = 'user-1';
    authState.current.mode = 'cloud';
    authState.current.dataOwnerGeneration = 1;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('决策一次成功 → 直接放行主内容', async () => {
    stubElectronApi();
    renderGate();
    await flushAsync();
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('waits for the new generation and ignores a late result from the old one', async () => {
    const api = stubElectronApi();
    let finishOld!: (value: { ready: true }) => void;
    let finishNew!: (value: { ready: true }) => void;
    api.localDb.ensureReady
      .mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { finishNew = resolve; }));
    const view = renderGate();
    authState.current.dataOwnerGeneration = 2;
    view.rerender(gateTree());
    await act(async () => { finishOld({ ready: true }); });
    expect(api.localDb.ensureReady).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('main-content')).toBeNull();
    await act(async () => { finishNew({ ready: true }); });
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('reopens the original account after a lease failure instead of installing an available update', async () => {
    const api = stubElectronApi();
    api.getUpdateStatus.mockResolvedValue({ status: 'ready' });
    api.localDb.ensureReady.mockResolvedValueOnce({
      ready: false,
      error: { code: 'DB_SCHEMA_LOCKED', message: 'fixture lock requires recovery' },
    });
    renderGate();
    await flushAsync();
    expect(screen.queryByTestId('main-content')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1');
  });

  it('init-failed 的复制按钮走主进程剪贴板,失败时展开技术细节供手动复制', async () => {
    const api = stubElectronApi();
    api.localDb.ensureReady.mockResolvedValue({ ready: false, error: { code: 'DB_INIT_FAILED', message: 'plugin dir EPERM' } });
    renderGate();
    await flushAsync();
    const details = () => document.querySelector('details') as HTMLDetailsElement;
    expect(details().open).toBe(false);
    api.copyTextToClipboard.mockRejectedValueOnce(new Error('clipboard unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.corrupt.copy' }));
    await flushAsync();
    expect(api.copyTextToClipboard).toHaveBeenCalledWith({ text: 'DB_INIT_FAILED\nplugin dir EPERM' });
    expect(details().open).toBe(true);
    expect(details().textContent).toContain('plugin dir EPERM');
  });

  it('transient 失败 2 次后成功 → 重试后放行,不落 fatal', async () => {
    const api = stubElectronApi();
    api.localDb.ensureReady
      .mockRejectedValueOnce(new Error('db worker RPC timeout: op="queryOne" (sleep)'))
      .mockRejectedValueOnce(new Error('db worker RPC timeout: op="queryOne" (sleep)'))
      .mockResolvedValue({ ready: true });

    renderGate();
    await flushAsync();
    expect(screen.queryByTestId('main-content')).toBeNull();

    await advanceRetryDelay();
    expect(screen.queryByTestId('main-content')).toBeNull();

    await advanceRetryDelay();
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('retrying (1/2)'),
      expect.anything(),
    );
  });

  it('重试等待期 user 变化 → 新决策重置重试额度,不继承已消耗计数', async () => {
    const api = stubElectronApi();
    api.localDb.ensureReady
      .mockRejectedValueOnce(new Error('transient #1'))
      .mockRejectedValueOnce(new Error('transient #2'))
      .mockRejectedValueOnce(new Error('transient #3'))
      .mockResolvedValue({ ready: true });

    const view = renderGate();
    await flushAsync();

    authState.current.user = { id: 'user-2' };
    authState.current.dataOwnerId = 'user-2';
    await act(async () => {
      view.rerender(gateTree());
    });
    await flushAsync();

    await advanceRetryDelay();
    await advanceRetryDelay();

    expect(api.localDb.ensureReady).toHaveBeenCalledTimes(4);
    expect(loggerMock.error).not.toHaveBeenCalled();
    view.unmount();
  });

  it('持续失败耗尽重试 → 落 fatal:阻断主内容,渲染全屏恢复界面', async () => {
    const api = stubElectronApi();
    api.localDb.ensureReady.mockRejectedValue(
      new Error('db worker RPC timeout: op="queryOne"'),
    );

    renderGate();
    await flushAsync();
    await advanceRetryDelay();
    await advanceRetryDelay();
    await flushAsync();

    expect(screen.queryByTestId('main-content')).toBeNull();
    expect(loggerMock.error).toHaveBeenCalledWith(
      'local-db gate decision failed after retries',
      expect.anything(),
    );
    expect(api.localDb.ensureReady).toHaveBeenCalledTimes(3);
  });
  it('isolates runtime corruption in the current generation and allows an explicit retry', async () => {
    const api = stubElectronApi();
    let report!: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void;
    const unsubscribe = vi.fn();
    api.localDb.onRuntimeCorruption = (callback) => { report = callback; return unsubscribe; };
    const view = renderGate();
    await flushAsync();
    expect(screen.getByTestId('main-content')).toBeTruthy();
    act(() => report({ dataOwnerId: 'other', ownerGeneration: 1 }));
    act(() => report({ dataOwnerId: 'user-1', ownerGeneration: 0 }));
    expect(screen.getByTestId('main-content')).toBeTruthy();
    expect(api.localDb.ensureReady).toHaveBeenCalledWith('user-1');
    act(() => report({ dataOwnerId: 'user-1', ownerGeneration: 1 }));
    await flushAsync();
    expect(screen.queryByTestId('main-content')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.corrupt.copy' }));
    await flushAsync();
    expect(api.copyTextToClipboard).toHaveBeenCalledWith({ text: 'DB_RUNTIME_CORRUPT' });
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1', { dataOwnerId: 'user-1', ownerGeneration: 1 });
    expect(screen.getByTestId('main-content')).toBeTruthy();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });
  it('does not let late startup readiness overwrite runtime corruption', async () => {
    const api = stubElectronApi();
    let finish!: (ready: { ready: true }) => void;
    api.localDb.ensureReady.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    let report!: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void;
    api.localDb.onRuntimeCorruption = (callback) => { report = callback; return () => {}; };
    renderGate();
    act(() => report({ dataOwnerId: 'user-1', ownerGeneration: 1 }));
    await act(async () => { finish({ ready: true }); });
    expect(screen.queryByTestId('main-content')).toBeNull();
  });

  it('cancels a previously scheduled transient retry when corruption arrives', async () => {
    const api = stubElectronApi();
    api.localDb.ensureReady.mockRejectedValueOnce(new Error('temporary startup failure'));
    let report!: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void;
    api.localDb.onRuntimeCorruption = (callback) => { report = callback; return () => {}; };
    renderGate();
    await flushAsync();
    act(() => report({ dataOwnerId: 'user-1', ownerGeneration: 1 }));
    await advanceRetryDelay();
    expect(api.localDb.ensureReady).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('main-content')).toBeNull();
  });

  it('preserves the runtime corruption recovery stamp across transient IPC retries and schema lock retries', async () => {
    const api = stubElectronApi();
    let report!: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void;
    api.localDb.onRuntimeCorruption = (callback) => {
      report = callback;
      return () => {};
    };
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: true })
      .mockRejectedValueOnce(new Error('transient IPC error'))
      .mockResolvedValueOnce({
        ready: false,
        error: { code: 'DB_SCHEMA_LOCKED', message: 'fixture lock during recovery' },
      })
      .mockResolvedValueOnce({ ready: true });

    renderGate();
    await flushAsync();
    expect(screen.getByTestId('main-content')).toBeTruthy();

    act(() => report({ dataOwnerId: 'user-1', ownerGeneration: 1 }));
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();
    await advanceRetryDelay();

    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(2, 'user-1', { dataOwnerId: 'user-1', ownerGeneration: 1 });
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(3, 'user-1', { dataOwnerId: 'user-1', ownerGeneration: 1 });
    expect(screen.queryByTestId('main-content')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();
    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(4, 'user-1', { dataOwnerId: 'user-1', ownerGeneration: 1 });
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('keeps runtime corruption recovery retryable on the real fatal screen after IPC retries exhaust', async () => {
    const api = stubElectronApi();
    let report!: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void;
    api.localDb.onRuntimeCorruption = (callback) => {
      report = callback;
      return () => {};
    };
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: true })
      .mockRejectedValueOnce(new Error('ipc down #1'))
      .mockRejectedValueOnce(new Error('ipc down #2'))
      .mockRejectedValueOnce(new Error('ipc down #3'))
      .mockResolvedValueOnce({ ready: true });

    renderGate();
    await flushAsync();
    expect(screen.getByTestId('main-content')).toBeTruthy();

    act(() => report({ dataOwnerId: 'user-1', ownerGeneration: 1 }));
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();
    await advanceRetryDelay();
    await advanceRetryDelay();
    await flushAsync();

    expect(screen.queryByTestId('main-content')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();

    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(5, 'user-1', { dataOwnerId: 'user-1', ownerGeneration: 1 });
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

  it('retries runtime corruption recovery in-place without reloading when ensureReady returns DB_INIT_FAILED', async () => {
    const api = stubElectronApi();
    let report!: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => void;
    api.localDb.onRuntimeCorruption = (callback) => {
      report = callback;
      return () => {};
    };
    api.localDb.ensureReady
      .mockResolvedValueOnce({ ready: true })
      .mockResolvedValueOnce({
        ready: false,
        error: { code: 'DB_INIT_FAILED', message: 'recovery busy' },
      })
      .mockResolvedValueOnce({ ready: true });

    renderGate();
    await flushAsync();
    expect(screen.getByTestId('main-content')).toBeTruthy();

    act(() => report({ dataOwnerId: 'user-1', ownerGeneration: 1 }));
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.schemaLease.retry' }));
    await flushAsync();
    expect(screen.queryByTestId('main-content')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'localDbFatal.initFailed.retry' }));
    await flushAsync();

    expect(api.localDb.ensureReady).toHaveBeenNthCalledWith(3, 'user-1', { dataOwnerId: 'user-1', ownerGeneration: 1 });
    expect(screen.getByTestId('main-content')).toBeTruthy();
  });

});
