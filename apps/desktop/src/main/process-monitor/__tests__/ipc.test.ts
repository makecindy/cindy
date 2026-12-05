import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, WebContents } from 'electron';

const mocks = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  ipcRemoveHandler: vi.fn(),
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: vi.fn().mockReturnValue(true),
  fromWebContents: vi.fn().mockReturnValue({}),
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
import { _resetProcessMonitorIpcForTests, registerProcessMonitorIpc } from '../ipc.js';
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

  // Unit regression for slow prewarm: drive the real controller and IPC handlers,
  // not just a mocked gate. The missing case is subscribe arriving after timeout
  // but before rendererReady. Verify delivered samples, single ticking and cleanup
  // through late ready → first snapshot → open → close/reopen → dispose in flight.
  // Single-file Vitest run: 1.78s (2026-11-10); OS sampling is injected, time is fake.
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
        // One immediate sample and one interval tick, even with duplicate opens/subscribes.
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
    // 等一个微任务链走完:采样发生但没有 send。
    await new Promise((r) => setTimeout(r, 0));
    expect(sender.send).not.toHaveBeenCalled();

    // 失信 sender 已从订阅集合移除；恢复可信后会重新登记 destroyed 监听。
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
    // 标题查询在后台缓存,首帧可能还没有;轮询后续帧直到标题出现。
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

  it('terminates a resident script registered by the control plane', () => {
    const rows = [osRow({ pid: 975, ppid: SELF_PID, cmdLineLower: 'sh -c python resident.py' })];
    const signal = vi.fn();
    let scanCount = 0;
    register({
      scanOsProcessesSync: vi.fn(() => {
        scanCount += 1;
        const current = scanCount === 1 ? rows : rows.map((row) => ({ ...row, state: 'T' }));
        return { rows: current, childrenByParent: buildChildrenByParent(current) };
      }),
      classify: () => null,
      resolveAgentProcessRegistration: (pid) => ({
        kind: 'script',
        role: 'control-plane-service',
        sessionId: null,
        label: '夜间巡检',
        instanceId: `gen:${pid}`,
      }),
      signalProcess: signal,
    });
    const result = handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)(
      { sender: fakeSender() },
      terminateRequest(975, 'gen:975'),
    );
    expect(result).toEqual({ pid: 975, kind: 'script' });
    expect(signal).toHaveBeenCalledWith(975, 'SIGSTOP');
  });

  it.each([
    ['控制面服务', 'control-plane-service' as const],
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
        role ? { kind: 'codex', role, sessionId: null, instanceId: 'start:970' } : null,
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
        // POSIX lstart 只有秒级；故意与旧进程保持相同，证明它不再承担授权身份。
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

  // 测试价值
  // - 生产入口与可观察结果：PROCESS_MONITOR_TERMINATE_CHANNEL 放行经 NodeService utility 形态
  //   与活体 ACP 登记双重核验的任务树终止(含冻结与多级后代清理),同时拒绝未登记的共享插件 worker
  //   与命令行形态不匹配的假登记。
  // - Bug／规则依据：electron-security-and-process-boundaries.md §1(不信任 renderer pid)与
  //   process-monitor 终止安全边界。
  // - 现有覆盖缺口：ipc.test 此前仅验证带内置二进制 marker 的 claude/codex 终止路径。
  // - 最小失败输入：同命令行形态的已登记 ACP harness 与未登记共享 worker,及非 utility 命令行的假 ACP 登记。
  // - tier：unit(同步扫描与 signal 函数注入)。
  it('terminates verified ACP task-host trees and rejects unregistered shared plugin workers or mismatched command lines', () => {
    const nodeServiceCmd =
      '/applications/cindy.app/contents/frameworks/electron helper --type=utility --utility-sub-type=node.mojom.nodeservice';
    const acpRows = [
      osRow({ pid: 980, ppid: SELF_PID, cmdLineLower: nodeServiceCmd }),
      osRow({ pid: 981, ppid: 980, cmdLineLower: '/users/me/.local/bin/agy acp' }),
      osRow({ pid: 982, ppid: 981, cmdLineLower: 'node vitest' }),
      osRow({ pid: 985, ppid: SELF_PID, cmdLineLower: nodeServiceCmd }), // 未登记共享插件 worker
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

    // 未登记共享插件 worker 必须拒绝
    expect(() =>
      handlerFor(PROCESS_MONITOR_TERMINATE_CHANNEL)({ sender: fakeSender() }, terminateRequest(985, 'gen:985')),
    ).toThrow('NOT_FOUND');
    // 命令行不是 NodeService utility 即使有登记也必须拒绝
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
});
