import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, WebContents } from 'electron';

const mocks = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  ipcRemoveHandler: vi.fn(),
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: vi.fn().mockReturnValue(true),
  fromWebContents: vi.fn().mockReturnValue({}),
  killPinnedWindowsProcessTree: vi.fn(),
  killProcessTree: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/userData', getAppMetrics: () => [] },
  ipcMain: { handle: mocks.ipcHandle, removeHandler: mocks.ipcRemoveHandler },
  webContents: { getAllWebContents: () => [] },
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: mocks.assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow: mocks.isTrustedAppRendererWindow,
}));

vi.mock('../../claude-orphan-reaper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../claude-orphan-reaper.js')>();
  return {
    ...actual,
    killPinnedWindowsProcessTree: mocks.killPinnedWindowsProcessTree,
    killProcessTree: mocks.killProcessTree,
  };
});

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

import {
  PROCESS_MONITOR_SAMPLE_CHANNEL,
  PROCESS_MONITOR_SUBSCRIBE_CHANNEL,
  PROCESS_MONITOR_TERMINATE_CHANNEL,
  PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL,
} from '../../../shared/processMonitor.js';
import { buildChildrenByParent, type OsProcessRow } from '../agent-scan.js';
import { readRegisteredProcessIdentity } from '../codex-process-registry.js';
import { _resetProcessMonitorIpcForTests, registerProcessMonitorIpc } from '../ipc.js';
import { createAsyncWindowsAgentProcessTermination } from '../terminateAgentCore.js';
import { ResourceUsageWindowController } from '../../resource-usage-window/controller.js';

const SELF_PID = 4242;

function osRow(partial: Partial<OsProcessRow> & { pid: number; ppid: number }): OsProcessRow {
  return {
    state: 'S',
    cmdLineLower: '',
    memoryKb: 0,
    cpuPercent: 0,
    cpuTimeMs: null,
    startIdentity: `start:${partial.pid}`,
    ...partial,
  };
}

function terminateRequest(pid: number, processInstanceId = `start:${pid}`) {
  return { pid, processInstanceId };
}

function handlerFor(channel: string) {
  const call = mocks.ipcHandle.mock.calls.find(([ch]) => ch === channel);
  expect(call, `handler for ${channel}`).toBeDefined();
  return call![1] as (...args: unknown[]) => unknown;
}

interface FakeWebContents {
  isDestroyed(): boolean;
  send: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
}

function fakeSender(): FakeWebContents {
  return {
    isDestroyed: () => false,
    send: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
  };
}

function register(overrides: Parameters<typeof registerProcessMonitorIpc>[0] = {}) {
  registerProcessMonitorIpc({
    sampler: { sample: vi.fn().mockResolvedValue({ capturedAtMs: 1, entries: [] }) },
    scanOsProcessesSync: vi.fn().mockReturnValue({ rows: [], childrenByParent: new Map() }),
    classify: () => null,
    resolveAgentProcessRegistration: (pid) => ({
      kind: 'claude',
      role: 'task-host',
      sessionId: null,
      instanceId: `start:${pid}`,
    }),
    killProcessTree: vi.fn().mockReturnValue(true),
    signalProcess: vi.fn(),
    platform: 'linux',
    selfPid: SELF_PID,
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  });
}

beforeEach(() => {
  _resetProcessMonitorIpcForTests();
  mocks.ipcHandle.mockClear();
  mocks.assertTrustedAppRendererEvent.mockReset();
  mocks.isTrustedAppRendererWindow.mockReset().mockReturnValue(true);
  mocks.killPinnedWindowsProcessTree.mockReset();
  mocks.killProcessTree.mockReset();
});

describe('process monitor IPC authorization', () => {
  it('三个 handler 都先过 app-content 高权限断言', async () => {
    register();
    const event = { sender: fakeSender() };
    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)(event);
    await handlerFor(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL)(event);
    mocks.assertTrustedAppRendererEvent.mockImplementation(() => {
      throw new Error('[PERMISSION_DENIED] nope');
    });
    expect(() => handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(event, terminateRequest(1))).toThrow(
      'PERMISSION_DENIED',
    );
    expect(mocks.assertTrustedAppRendererEvent).toHaveBeenCalledTimes(3);
  });

  it('Main retains but does not sample a hidden prewarm subscription', async () => {
    const sample = vi.fn().mockResolvedValue({ capturedAtMs: 1, entries: [] });
    const allowsSampling = vi.fn().mockReturnValue(false);
    const sender = fakeSender();
    register({ sampler: { sample }, allowsSampling });

    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    await Promise.resolve();

    expect(allowsSampling).toHaveBeenCalledWith(sender);
    expect(sample).not.toHaveBeenCalled();
    expect(sender.once).toHaveBeenCalledOnce();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('recovers a timed-out prewarm subscription without duplicate sampling or leaked timers', async () => {
    vi.useFakeTimers();
    let destroyed = false;
    let visible = false;
    const sender = Object.assign(new EventEmitter(), {
      id: 1,
      isDestroyed: () => destroyed,
      send: vi.fn(),
    });
    const win = Object.assign(new EventEmitter(), {
      webContents: sender,
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      isMinimized: () => false,
      setTitle: vi.fn(),
      focus: vi.fn(),
      show: () => {
        visible = true;
        win.emit('show');
      },
      hide: () => {
        visible = false;
        win.emit('hide');
      },
      destroy: () => {
        destroyed = true;
        sender.emit('destroyed');
        win.emit('closed');
      },
    });
    const createWindow = vi.fn(() => win as unknown as BrowserWindow);
    const mainSender = { id: 100 } as WebContents;
    const resourceSender = sender as unknown as WebContents;
    const controller = new ResourceUsageWindowController({
      createWindow,
      isOpenSender: (wc) => wc === mainSender,
      resolveNativeTitle: () => 'Activity Monitor',
      platform: 'linux',
      prewarmTimeoutMs: 1000,
    });
    const snapshot = { capturedAtMs: 1, entries: [] };
    const sample = vi.fn().mockResolvedValue(snapshot);
    register({
      sampler: { sample },
      allowsSampling: (wc) => controller.allowsProcessMonitorSampling(wc),
      sampleIntervalMs: 100,
    });
    const subscribe = () => handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    const unsubscribe = () => handlerFor(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL)({ sender });
    const deliveredSamples = () =>
      sender.send.mock.calls.filter(([channel]) => channel === PROCESS_MONITOR_SAMPLE_CHANNEL);
    try {
      controller.prewarm();
      await vi.advanceTimersByTimeAsync(1000);
      subscribe();
      subscribe();
      expect(sample).not.toHaveBeenCalled();
      controller.markRendererReady(resourceSender);
      await vi.advanceTimersByTimeAsync(100);
      expect(deliveredSamples()).toEqual([[PROCESS_MONITOR_SAMPLE_CHANNEL, snapshot]]);
      controller.markPresentationReady(resourceSender);
      unsubscribe();
      expect(visible).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      for (let opening = 0; opening < 2; opening += 1) {
        const samplesBeforeOpen = sample.mock.calls.length;
        controller.open(mainSender);
        controller.open(mainSender);
        subscribe();
        subscribe();
        await vi.advanceTimersByTimeAsync(100);
        expect(sample).toHaveBeenCalledTimes(samplesBeforeOpen + 2);
        expect(deliveredSamples()).toHaveLength(samplesBeforeOpen + 2);
        expect(visible).toBe(true);
        controller.close(resourceSender);
        unsubscribe();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(500);
        expect(sample).toHaveBeenCalledTimes(samplesBeforeOpen + 2);
      }

      let finishSample!: (value: typeof snapshot) => void;
      sample.mockImplementationOnce(() => new Promise((resolve) => { finishSample = resolve; }));
      controller.open(mainSender);
      subscribe();
      const deliveredBeforeDispose = deliveredSamples().length;
      controller.dispose();
      finishSample(snapshot);
      await vi.advanceTimersByTimeAsync(1000);
      expect(deliveredSamples()).toHaveLength(deliveredBeforeDispose);
      expect(vi.getTimerCount()).toBe(0);
      expect(sender.listenerCount('destroyed')).toBe(0);
      expect(createWindow).toHaveBeenCalledOnce();
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it('rechecks the Main sampling gate before each tick and before publishing', async () => {
    let resolveFirstSample!: (sample: { capturedAtMs: number; entries: [] }) => void;
    const firstSample = new Promise<{ capturedAtMs: number; entries: [] }>((resolve) => {
      resolveFirstSample = resolve;
    });
    const sample = vi
      .fn()
      .mockImplementationOnce(() => firstSample)
      .mockResolvedValue({ capturedAtMs: 2, entries: [] });
    let allowed = true;
    const sender = fakeSender();
    register({ sampler: { sample }, allowsSampling: () => allowed, sampleIntervalMs: 5 });
    const subscribe = handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL);
    const unsubscribe = handlerFor(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL);

    await subscribe({ sender });
    await vi.waitFor(() => expect(sample).toHaveBeenCalledOnce());
    allowed = false;
    resolveFirstSample({ capturedAtMs: 1, entries: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sender.send).not.toHaveBeenCalled();
    expect(sample).toHaveBeenCalledOnce();

    allowed = true;
    await vi.waitFor(() => expect(sample.mock.calls.length).toBeGreaterThan(1));
    await unsubscribe({ sender });
  });

  it('logs a stable child-process source before the first Windows OS scan', async () => {
    const scanOsProcesses = vi.fn().mockResolvedValue({ rows: [], childrenByParent: new Map() });
    const log = { info: vi.fn(), warn: vi.fn() };
    const sender = fakeSender();
    register({
      sampler: undefined,
      scanOsProcesses,
      platform: 'win32',
      log,
    });

    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    await vi.waitFor(() => expect(scanOsProcesses).toHaveBeenCalledOnce());

    expect(log.info).toHaveBeenCalledWith(
      'Windows OS process scan requested by resource usage sampling',
      { childProcessSource: 'process-monitor.windows-os-scan' },
    );
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('-NoProfile');
  });

  it('订阅后立即推送一帧;窗口不再可信时不推', async () => {
    const sample = { capturedAtMs: 7, entries: [] };
    const sampleNow = vi.fn().mockResolvedValue(sample);
    register({ sampler: { sample: sampleNow } });
    const sender = fakeSender();
    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    await vi.waitFor(() => {
      expect(sender.send).toHaveBeenCalledWith(PROCESS_MONITOR_SAMPLE_CHANNEL, sample);
    });

    sender.send.mockClear();
    mocks.isTrustedAppRendererWindow.mockReturnValue(false);
    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    await new Promise((r) => setTimeout(r, 0));
    expect(sender.send).not.toHaveBeenCalled();

    mocks.isTrustedAppRendererWindow.mockReturnValue(true);
    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    await vi.waitFor(() => expect(sender.once).toHaveBeenCalledTimes(2));
    expect(sender.removeListener).toHaveBeenCalledTimes(1);
  });

  it('does not fabricate an empty snapshot after failure and recovers on the next tick', async () => {
    const recovered = { capturedAtMs: 8, entries: [] };
    const sample = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('read ENOTCONN'), { code: 'ENOTCONN', syscall: 'read' }),
      )
      .mockResolvedValue(recovered);
    const log = { info: vi.fn(), warn: vi.fn() };
    const sender = fakeSender();
    register({ sampler: { sample }, log, sampleIntervalMs: 5 });

    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    await vi.waitFor(() => expect(sample).toHaveBeenCalledOnce());
    expect(sender.send).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith('process monitor sample failed', {
      error: 'read ENOTCONN',
    });

    await vi.waitFor(() => {
      expect(sender.send).toHaveBeenCalledWith(PROCESS_MONITOR_SAMPLE_CHANNEL, recovered);
    });
  });

  it('反复切换面板时清理旧 destroyed 监听器', async () => {
    register();
    const sender = fakeSender();
    const subscribe = handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL);
    const unsubscribe = handlerFor(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL);

    await subscribe({ sender });
    await unsubscribe({ sender });
    await subscribe({ sender });
    await unsubscribe({ sender });

    expect(sender.once).toHaveBeenCalledTimes(2);
    expect(sender.removeListener).toHaveBeenCalledTimes(2);
    expect(sender.removeListener).toHaveBeenNthCalledWith(1, 'destroyed', expect.any(Function));
    expect(sender.removeListener).toHaveBeenNthCalledWith(2, 'destroyed', expect.any(Function));
  });

  it('drops subscription, stops polling, and ignores in-flight sample on render-process-gone', async () => {
    vi.useFakeTimers();
    let resolveInFlight!: (value: { capturedAtMs: number; entries: [] }) => void;
    const inFlight = new Promise<{ capturedAtMs: number; entries: [] }>((resolve) => {
      resolveInFlight = resolve;
    });
    const sample = vi
      .fn()
      .mockImplementationOnce(() => inFlight)
      .mockResolvedValue({ capturedAtMs: 2, entries: [] });
    const sender = Object.assign(new EventEmitter(), {
      id: 77,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    register({ sampler: { sample }, sampleIntervalMs: 50 });
    const subscribe = handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL);
    try {
      await subscribe({ sender });
      expect(sample).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      sender.emit('render-process-gone');

      expect(vi.getTimerCount()).toBe(0);
      expect(sender.eventNames()).toEqual([]);

      resolveInFlight({ capturedAtMs: 1, entries: [] });
      await vi.advanceTimersByTimeAsync(200);

      expect(sender.send).not.toHaveBeenCalled();
      expect(sample).toHaveBeenCalledTimes(1);

      await subscribe({ sender });
      await Promise.resolve();
      expect(sample).toHaveBeenCalledTimes(2);
      expect(sender.send).toHaveBeenCalledWith(PROCESS_MONITOR_SAMPLE_CHANNEL, {
        capturedAtMs: 2,
        entries: [],
      });
    } finally {
      resolveInFlight({ capturedAtMs: 1, entries: [] });
      _resetProcessMonitorIpcForTests();
      vi.useRealTimers();
    }
  });

  it('drops subscription on committed main-frame navigation or load failure while retaining cancelled, same-document, and subframe navigations', async () => {
    vi.useFakeTimers();
    const sample = vi.fn().mockResolvedValue({ capturedAtMs: 1, entries: [] });
    const sender = Object.assign(new EventEmitter(), {
      id: 78,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    register({ sampler: { sample }, sampleIntervalMs: 50 });
    const subscribe = handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL);
    try {
      await subscribe({ sender });
      await Promise.resolve();
      expect(sample).toHaveBeenCalledTimes(1);

      sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      sender.emit('did-start-navigation', {}, 'https://example.invalid', false, true);
      sender.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://example.invalid', true);
      sender.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'https://example.invalid/frame', false);
      sender.emit('did-navigate-in-page', {}, 'https://app.invalid/#next', true);
      await vi.advanceTimersByTimeAsync(50);
      expect(sample).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);

      sender.emit('did-navigate', {}, 'https://app.invalid/reloaded');
      expect(vi.getTimerCount()).toBe(0);
      expect(sender.eventNames()).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(sample).toHaveBeenCalledTimes(2);

      await subscribe({ sender });
      await Promise.resolve();
      expect(sample).toHaveBeenCalledTimes(3);

      sender.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'https://app.invalid', true);
      expect(vi.getTimerCount()).toBe(0);
      expect(sender.eventNames()).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(sample).toHaveBeenCalledTimes(3);
    } finally {
      _resetProcessMonitorIpcForTests();
      vi.useRealTimers();
    }
  });

  it('ignores subscribe from an already-destroyed WebContents without arming timers or listeners', async () => {
    vi.useFakeTimers();
    let resolveInFlight!: (value: { capturedAtMs: number; entries: [] }) => void;
    const inFlight = new Promise<{ capturedAtMs: number; entries: [] }>((resolve) => {
      resolveInFlight = resolve;
    });
    const sample = vi.fn().mockImplementationOnce(() => inFlight);
    const liveSender = Object.assign(new EventEmitter(), {
      id: 790,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const destroyedSender = Object.assign(new EventEmitter(), {
      id: 79,
      isDestroyed: () => true,
      send: vi.fn(),
    });
    const destroyedOnSpy = vi.spyOn(destroyedSender, 'on');
    register({ sampler: { sample }, sampleIntervalMs: 50 });
    const subscribe = handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL);
    const unsubscribe = handlerFor(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL);
    try {
      await subscribe({ sender: liveSender });
      await subscribe({ sender: destroyedSender });

      expect(destroyedOnSpy).not.toHaveBeenCalled();
      expect(destroyedSender.eventNames()).toEqual([]);

      await unsubscribe({ sender: liveSender });
      expect(vi.getTimerCount()).toBe(0);

      resolveInFlight({ capturedAtMs: 1, entries: [] });
      await vi.advanceTimersByTimeAsync(200);
      expect(destroyedSender.send).not.toHaveBeenCalled();
      expect(sample).toHaveBeenCalledTimes(1);
    } finally {
      resolveInFlight({ capturedAtMs: 1, entries: [] });
      _resetProcessMonitorIpcForTests();
      vi.useRealTimers();
    }
  });

  it('生产装配把 resolveSessionLabel 传入采样器,后续帧的 agent 条目带归属标题', async () => {
    const sender = fakeSender();
    register({
      sampler: undefined,
      platform: 'linux',
      sampleIntervalMs: 10,
      scanOsProcesses: vi.fn().mockResolvedValue({
        rows: [osRow({ pid: 511, ppid: SELF_PID, cmdLineLower: 'pi-marker host' })],
        childrenByParent: new Map(),
      }),
      classify: (cmd) => (cmd.includes('pi-marker') ? 'pi' : null),
      resolveAgentProcessRegistration: (pid) => ({
        kind: 'pi',
        role: 'task-host',
        sessionId: 'session-9',
        instanceId: `start:${pid}`,
      }),
      resolveSessionLabel: (sessionId) =>
        sessionId === 'session-9' ? Promise.resolve('写发布说明') : Promise.resolve(null),
    });

    await handlerFor(PROCESS_MONITOR_SUBSCRIBE_CHANNEL)({ sender });
    await vi.waitFor(
      () => {
        const withLabel = sender.send.mock.calls
          .map((call) => call[1] as { entries: Array<{ pid: number; sessionLabel?: string }> })
          .some((sample) =>
            sample.entries.some(
              (entry) => entry.pid === 511 && entry.sessionLabel === '写发布说明',
            ),
          );
        expect(withLabel).toBe(true);
      },
      { timeout: 2_000, interval: 20 },
    );
  }, 5_000);
});

describe('terminate ownership validation', () => {
  const ownedRows = [
    osRow({ pid: 900, ppid: SELF_PID, cmdLineLower: 'claude-marker main' }),
    osRow({ pid: 901, ppid: 900, cmdLineLower: 'bash child' }),
    osRow({ pid: 902, ppid: 901, cmdLineLower: 'node tool child' }),
    osRow({ pid: 950, ppid: 1, cmdLineLower: 'claude-marker orphan' }),
    osRow({ pid: 960, ppid: SELF_PID, cmdLineLower: 'not-an-agent' }),
  ];
  const classify = (cmd: string) => (cmd.includes('claude-marker') ? ('claude' as const) : null);

  function registerWithRows(
    killProcessTree = vi.fn().mockReturnValue(true),
    signalProcess = vi.fn(),
  ) {
    let scanCount = 0;
    register({
      scanOsProcessesSync: vi.fn(() => {
        scanCount += 1;
        const rows =
          scanCount === 1
            ? ownedRows
            : ownedRows.map((candidate) => ({ ...candidate, state: 'T' }));
        return { rows, childrenByParent: buildChildrenByParent(rows) };
      }),
      classify,
      killProcessTree,
      signalProcess,
    });
    return killProcessTree;
  }

  it('POSIX 暂停根后逐层冻结并终止多级后代', () => {
    const signal = vi.fn();
    const kill = registerWithRows(undefined, signal);
    const result = handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
      { sender: fakeSender() },
      terminateRequest(900),
    );
    expect(result).toEqual({ pid: 900, kind: 'claude' });
    expect(kill).not.toHaveBeenCalled();
    expect(signal.mock.calls).toEqual([
      [900, 'SIGSTOP'],
      [901, 'SIGSTOP'],
      [902, 'SIGSTOP'],
      [902, 'SIGKILL'],
      [901, 'SIGKILL'],
      [900, 'SIGKILL'],
    ]);
  });

  it('Windows 仍由 taskkill /T 展开树，只扫描和校验一次', () => {
    const snapshot = {
      rows: ownedRows,
      childrenByParent: buildChildrenByParent(ownedRows),
    };
    const scan = vi.fn().mockReturnValue(snapshot);
    const kill = vi.fn().mockReturnValue(true);
    register({
      platform: 'win32',
      scanOsProcessesSync: scan,
      classify,
      killProcessTree: kill,
    });

    expect(
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(900),
      ),
    ).toEqual({ pid: 900, kind: 'claude' });
    expect(scan).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(900, new Map());
  });

  it.each([
    [
      '出生身份改变',
      osRow({
        pid: 900,
        ppid: SELF_PID,
        cmdLineLower: 'claude-marker main',
        startIdentity: 'start:new',
      }),
      false,
    ],
    ['父进程改变', osRow({ pid: 900, ppid: 1, cmdLineLower: 'claude-marker main' }), true],
    ['marker 消失', osRow({ pid: 900, ppid: SELF_PID, cmdLineLower: 'replacement process' }), true],
  ])('POSIX 暂停后复核发现根进程%s时拒绝终止', (_description, recheckedRoot, shouldResume) => {
    const first = { rows: ownedRows, childrenByParent: buildChildrenByParent(ownedRows) };
    const secondRows = [recheckedRoot, ...ownedRows.filter((row) => row.pid !== 900)];
    const second = { rows: secondRows, childrenByParent: buildChildrenByParent(secondRows) };
    const scan = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const kill = vi.fn().mockReturnValue(true);
    const signal = vi.fn();
    register({ scanOsProcessesSync: scan, classify, killProcessTree: kill, signalProcess: signal });

    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(900),
      ),
    ).toThrow('NOT_FOUND');
    expect(kill).not.toHaveBeenCalled();
    expect(signal.mock.calls).toEqual(
      shouldResume
        ? [
            [900, 'SIGSTOP'],
            [900, 'SIGCONT'],
          ]
        : [[900, 'SIGSTOP']],
    );
  });

  it('POSIX 暂停后的扫描失败时恢复根进程并返回 INTERNAL', () => {
    const snapshot = { rows: ownedRows, childrenByParent: buildChildrenByParent(ownedRows) };
    const scan = vi
      .fn()
      .mockReturnValueOnce(snapshot)
      .mockImplementationOnce(() => {
        throw new Error('second ps failed');
      });
    const kill = vi.fn().mockReturnValue(true);
    const signal = vi.fn();
    const log = { info: vi.fn(), warn: vi.fn() };
    register({
      scanOsProcessesSync: scan,
      classify,
      killProcessTree: kill,
      signalProcess: signal,
      log,
    });

    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(900),
      ),
    ).toThrow('INTERNAL');
    expect(kill).not.toHaveBeenCalled();
    expect(signal.mock.calls).toEqual([
      [900, 'SIGSTOP'],
      [900, 'SIGCONT'],
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      'process monitor POSIX tree termination failed',
      expect.objectContaining({ error: 'second ps failed' }),
    );
  });

  it.each([
    ['ppid 不是本进程(别家实例的 agent)', 950],
    ['本进程子进程但没有 agent marker', 960],
    ['进程根本不存在', 12345],
  ])('拒绝:%s', async (_desc, pid) => {
    const kill = registerWithRows();
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(pid),
      ),
    ).toThrow('NOT_FOUND');
    expect(kill).not.toHaveBeenCalled();
  });

  it.each([
    ['负数', terminateRequest(-1)],
    ['非整数', terminateRequest(1.5)],
    ['字符串 pid', { pid: '900', processInstanceId: 'start:900' }],
    ['缺少出生身份', { pid: 900 }],
    ['空出生身份', { pid: 900, processInstanceId: '' }],
    ['旧版裸 pid', 900],
    ['自身 pid', terminateRequest(SELF_PID)],
  ])('拒绝非法参数:%s', async (_desc, raw) => {
    const kill = registerWithRows();
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)({ sender: fakeSender() }, raw),
    ).toThrow('INVALID_PARAMS');
    expect(kill).not.toHaveBeenCalled();
  });

  it('Windows taskkill 失败返回 INTERNAL', async () => {
    const snapshot = { rows: ownedRows, childrenByParent: buildChildrenByParent(ownedRows) };
    register({
      platform: 'win32',
      scanOsProcessesSync: vi.fn().mockReturnValue(snapshot),
      classify,
      killProcessTree: vi.fn().mockReturnValue(false),
    });
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(900),
      ),
    ).toThrow('INTERNAL');
  });

  it('Windows 结构化终止结果将身份不符/失踪映射为 NOT_FOUND，超时/失败记 warn 并返回 INTERNAL', () => {
    const snapshot = { rows: ownedRows, childrenByParent: buildChildrenByParent(ownedRows) };

    for (const [outcome, expectedCode, expectWarn] of [
      [{ status: 'identity-mismatch' as const, via: 'native' as const }, 'NOT_FOUND', false],
      [{ status: 'not-found' as const, via: 'native' as const }, 'NOT_FOUND', false],
      [
        { status: 'timeout' as const, via: 'powershell' as const, reason: 'ETIMEDOUT' },
        'INTERNAL',
        true,
      ],
      [
        { status: 'failed' as const, via: 'native' as const, reason: 'terminate-process-failed-5' },
        'INTERNAL',
        true,
      ],
    ] as const) {
      _resetProcessMonitorIpcForTests();
      mocks.ipcHandle.mockClear();
      const log = { info: vi.fn(), warn: vi.fn() };
      register({
        platform: 'win32',
        scanOsProcessesSync: vi.fn().mockReturnValue(snapshot),
        classify,
        killProcessTree: vi.fn().mockReturnValue(outcome),
        log,
      });
      expect(() =>
        handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
          { sender: fakeSender() },
          terminateRequest(900),
        ),
      ).toThrow(expectedCode);
      if (expectWarn) {
        expect(log.warn).toHaveBeenCalledWith(
          'process monitor Windows tree termination failed',
          expect.objectContaining({ pid: 900, kind: 'claude', status: outcome.status }),
        );
      } else {
        expect(log.warn).not.toHaveBeenCalled();
      }
    }

    _resetProcessMonitorIpcForTests();
    mocks.ipcHandle.mockClear();
    register({
      platform: 'win32',
      scanOsProcessesSync: vi.fn().mockReturnValue(snapshot),
      classify,
      killProcessTree: vi.fn().mockReturnValue({ status: 'terminated', via: 'native' }),
    });
    expect(
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(900),
      ),
    ).toEqual({ pid: 900, kind: 'claude' });
  });

  it('Windows 默认装配将带身份登记的终止路由到 killPinnedWindowsProcessTree 并保留结构化映射', () => {
    const targetPid = process.pid;
    const selfPid = targetPid === SELF_PID ? SELF_PID + 1 : SELF_PID;
    const osIdentity = readRegisteredProcessIdentity(targetPid);
    expect(osIdentity).not.toBeNull();
    const rows = [osRow({ pid: targetPid, ppid: selfPid, cmdLineLower: 'claude-marker main' })];
    const snapshot = { rows, childrenByParent: buildChildrenByParent(rows) };
    const log = { info: vi.fn(), warn: vi.fn() };
    register({
      platform: 'win32',
      selfPid,
      scanOsProcessesSync: vi.fn().mockReturnValue(snapshot),
      classify,
      resolveAgentProcessRegistration: (pid) => ({
        kind: 'claude',
        role: 'task-host',
        sessionId: null,
        instanceId: `start:${pid}`,
        osIdentity: osIdentity!,
      }),
      killProcessTree: undefined,
      log,
    });

    mocks.killPinnedWindowsProcessTree.mockReturnValueOnce({
      status: 'identity-mismatch',
      via: 'native',
    });
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(targetPid),
      ),
    ).toThrow('NOT_FOUND');
    expect(mocks.killPinnedWindowsProcessTree).toHaveBeenCalledWith(targetPid, osIdentity);
    expect(mocks.killProcessTree).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();

    mocks.killPinnedWindowsProcessTree.mockReturnValueOnce({
      status: 'timeout',
      via: 'powershell',
      reason: 'ETIMEDOUT',
    });
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(targetPid),
      ),
    ).toThrow('INTERNAL');
    expect(log.warn).toHaveBeenCalledTimes(1);

    mocks.killPinnedWindowsProcessTree.mockReturnValueOnce({
      status: 'terminated',
      via: 'native',
    });
    expect(
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(targetPid),
      ),
    ).toEqual({ pid: targetPid, kind: 'claude' });
  });

  it('归属扫描失败时包装为 IPC INTERNAL 且不泄露原始错误', async () => {
    const kill = vi.fn().mockReturnValue(true);
    const log = { info: vi.fn(), warn: vi.fn() };
    register({
      scanOsProcessesSync: vi.fn().mockImplementation(() => {
        throw new Error('private powershell details');
      }),
      classify,
      killProcessTree: kill,
      log,
    });
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(900),
      ),
    ).toThrow('INTERNAL');
    expect(kill).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'process monitor ownership scan failed',
      expect.objectContaining({ error: 'private powershell details' }),
    );
  });

  it.each([
    ['控制面服务', 'control-plane-service' as const],
    ['本机执行进程', 'task-executor' as const],
    ['角色未知', null],
  ])('Codex %s 即使归属校验通过也不可终止', async (_description, role) => {
    const rows = [osRow({ pid: 970, ppid: SELF_PID, cmdLineLower: 'codex-marker service' })];
    const kill = vi.fn().mockReturnValue(true);
    register({
      scanOsProcessesSync: vi.fn().mockReturnValue({
        rows,
        childrenByParent: buildChildrenByParent(rows),
      }),
      classify: () => 'codex',
      resolveAgentProcessRegistration: () =>
        role ? { kind: 'codex', role, sessionId: role === 'task-executor' ? 'build' : null, instanceId: 'start:970' } : null,
      killProcessTree: kill,
    });
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(970),
      ),
    ).toThrow('NOT_FOUND');
    expect(kill).not.toHaveBeenCalled();
  });

  it('同秒复用 pid 时按 spawn generation 拒绝旧终止授权', async () => {
    const reusedRows = [
      osRow({
        pid: 900,
        ppid: SELF_PID,
        cmdLineLower: 'claude-marker replacement',
        startIdentity: 'same-second-lstart',
      }),
    ];
    const kill = vi.fn().mockReturnValue(true);
    register({
      scanOsProcessesSync: vi.fn().mockReturnValue({
        rows: reusedRows,
        childrenByParent: buildChildrenByParent(reusedRows),
      }),
      classify,
      resolveAgentProcessRegistration: () => ({
        kind: 'claude',
        role: 'task-host',
        sessionId: null,
        instanceId: 'spawn:new',
      }),
      killProcessTree: kill,
    });

    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
        { sender: fakeSender() },
        terminateRequest(900, 'spawn:old'),
      ),
    ).toThrow('NOT_FOUND');
    expect(kill).not.toHaveBeenCalled();
  });

  it('terminates verified ACP task-host trees and rejects unregistered shared plugin workers or mismatched command lines', () => {
    const nodeServiceCmd =
      '/applications/cindy.app/contents/frameworks/electron helper --type=utility --utility-sub-type=node.mojom.nodeservice';
    const acpRows = [
      osRow({ pid: 980, ppid: SELF_PID, cmdLineLower: nodeServiceCmd }),
      osRow({ pid: 981, ppid: 980, cmdLineLower: '/users/me/.local/bin/agy acp' }),
      osRow({ pid: 982, ppid: 981, cmdLineLower: 'node vitest' }),
      osRow({ pid: 985, ppid: SELF_PID, cmdLineLower: nodeServiceCmd }),
      osRow({ pid: 986, ppid: SELF_PID, cmdLineLower: '/usr/bin/not-electron-utility' }),
    ];
    const signal = vi.fn();
    let scanCount = 0;
    register({
      scanOsProcessesSync: vi.fn(() => {
        scanCount += 1;
        const rows =
          scanCount === 1
            ? acpRows
            : acpRows.map((candidate) => ({ ...candidate, state: 'T' }));
        return { rows, childrenByParent: buildChildrenByParent(rows) };
      }),
      classify: () => null,
      resolveAgentProcessRegistration: (pid) => {
        if (pid === 980 || pid === 986) {
          return { kind: 'acp', role: 'task-host', sessionId: 'sess-1', label: 'Antigravity', instanceId: `gen:${pid}` };
        }
        return null;
      },
      signalProcess: signal,
    });

    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)({ sender: fakeSender() }, terminateRequest(985, 'gen:985')),
    ).toThrow('NOT_FOUND');
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)({ sender: fakeSender() }, terminateRequest(986, 'gen:986')),
    ).toThrow('NOT_FOUND');
    expect(signal).not.toHaveBeenCalled();

    scanCount = 0;
    const result = handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
      { sender: fakeSender() },
      terminateRequest(980, 'gen:980'),
    );
    expect(result).toEqual({ pid: 980, kind: 'acp' });
    expect(signal.mock.calls).toEqual([
      [980, 'SIGSTOP'],
      [981, 'SIGSTOP'],
      [982, 'SIGSTOP'],
      [982, 'SIGKILL'],
      [981, 'SIGKILL'],
      [980, 'SIGKILL'],
    ]);
  });

  it.each(['d:\\tools\\claude.exe', 'd:\\links\\claude.exe'])('本机 Claude 从 %s 启动时只允许终止身份仍匹配的任务进程', async (launchPath) => {
    const executable = 'd:\\tools\\claude.exe';
    const osIdentity = { start: 'start:995', executable, commandHash: 'hash' };
    let executablePath = 'd:\\other.exe';
    const killTreeAsync = vi.fn(async () => true);
    const readIdentityAsync = vi.fn(async () => osIdentity);
    const terminate = createAsyncWindowsAgentProcessTermination({
      selfPid: SELF_PID,
      classify: () => null,
      isAcpHarnessCmd: () => false,
      listLocalAgentProcesses: () => [{ pid: 995, kind: 'claude', executablePath: executable }],
      resolveAgentRegistration: () => ({ kind: 'claude', role: 'task-host', sessionId: null, instanceId: 'local', osIdentity }),
      ownershipScan: async () => ({
        rows: [osRow({
          pid: 995, ppid: SELF_PID, executablePath,
          cmdLineLower: launchPath + ' --stdio', startIdentity: osIdentity.start,
        })],
        childrenByParent: new Map(),
      }),
      readIdentityAsync,
      killTreeAsync,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await expect(terminate(terminateRequest(995, 'local'))).rejects.toThrow('NOT_FOUND');
    expect(killTreeAsync).not.toHaveBeenCalled();
    executablePath = executable;
    readIdentityAsync.mockResolvedValueOnce({ ...osIdentity, commandHash: 'changed' });
    await expect(terminate(terminateRequest(995, 'local'))).rejects.toThrow('NOT_FOUND');
    expect(killTreeAsync).not.toHaveBeenCalled();
    await expect(terminate(terminateRequest(995, 'local'))).resolves.toEqual({ pid: 995, kind: 'claude' });
    expect(killTreeAsync).toHaveBeenCalledWith(995, osIdentity);
  });

  it('terminates Windows agent processes asynchronously using off-thread scan, identity check, and pinned kill', async () => {
    const originalIdentity = {
      start: '133500000000000000',
      executable: 'c:\\program files\\cindy\\claude.exe',
      commandHash: 'hash-1',
    };
    const ownershipScan = vi.fn(async () => ({
      rows: [osRow({ pid: 995, ppid: SELF_PID, cmdLineLower: 'claude.exe --stdio', startIdentity: originalIdentity.start })],
      childrenByParent: new Map(),
    }));
    let registration: { kind: 'claude'; role: 'task-host'; sessionId: null; instanceId: string; osIdentity: typeof originalIdentity } | null = {
      kind: 'claude', role: 'task-host', sessionId: null, instanceId: 'inst-995', osIdentity: originalIdentity,
    };
    const readIdentityAsync = vi.fn(async () => originalIdentity);
    const killTreeAsync = vi.fn(async () => ({ status: 'terminated' as const, via: 'native' as const }));
    const terminate = createAsyncWindowsAgentProcessTermination({
      selfPid: SELF_PID,
      classify: (cmd) => (cmd.includes('claude') ? 'claude' : null),
      isAcpHarnessCmd: () => false,
      resolveAgentRegistration: () => registration,
      ownershipScan,
      readIdentityAsync,
      killTreeAsync,
      log: { info: vi.fn(), warn: vi.fn() },
    });

    await expect(terminate(terminateRequest(995, 'inst-995'))).resolves.toEqual({ pid: 995, kind: 'claude' });
    expect(ownershipScan).toHaveBeenCalledTimes(1);
    expect(readIdentityAsync).toHaveBeenCalledWith(995);
    expect(killTreeAsync).toHaveBeenCalledWith(995, originalIdentity);

    readIdentityAsync.mockResolvedValueOnce({ ...originalIdentity, commandHash: 'changed-hash' });
    await expect(terminate(terminateRequest(995, 'inst-995'))).rejects.toThrow('NOT_FOUND');
    expect(killTreeAsync).toHaveBeenCalledTimes(1);

    const identityRead = Promise.withResolvers<typeof originalIdentity>();
    readIdentityAsync.mockReturnValueOnce(identityRead.promise);
    const pending = terminate(terminateRequest(995, 'inst-995'));
    await vi.waitFor(() => expect(readIdentityAsync).toHaveBeenCalledTimes(3));
    registration = null;
    identityRead.resolve(originalIdentity);
    await expect(pending).rejects.toThrow('NOT_FOUND');
    expect(killTreeAsync).toHaveBeenCalledTimes(1);
  });
});
