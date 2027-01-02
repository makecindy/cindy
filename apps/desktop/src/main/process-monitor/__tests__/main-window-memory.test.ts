import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ipcListeners = vi.hoisted(() => new Map<string, (...args: unknown[]) => void>());
const ipcRendererListeners = vi.hoisted(() => new Map<string, Set<(...args: unknown[]) => void>>());
const ipcRendererSent = vi.hoisted(() => [] as Array<{ channel: string; args: unknown[] }>);
const trustedGuard = vi.hoisted(() => ({ allow: true }));

vi.mock('electron', () => ({
  ipcMain: {
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, listener);
    }),
  },
  ipcRenderer: {
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const set = ipcRendererListeners.get(channel) ?? new Set();
      set.add(listener);
      ipcRendererListeners.set(channel, set);
    }),
    removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      ipcRendererListeners.get(channel)?.delete(listener);
    }),
    send: vi.fn((channel: string, ...args: unknown[]) => {
      ipcRendererSent.push({ channel, args });
    }),
  },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  guardTrustedAppRendererIpcOnEvent: vi.fn(() => trustedGuard.allow),
}));

import {
  WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL,
  WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL,
  formatMemorySampleError,
  parseRendererMemorySample,
} from '../../../shared/rendererMemorySample.js';
import {
  createWindowMemorySampleBridge,
  readPreloadProcessMemory,
} from '../../../preload/windowMemorySampleBridge.js';
import { MAX_MSG_CHARS } from '../../log-upload/limits.js';
import { redact } from '../../log-upload/redact.js';
import { formatMemoryRecord, startMemoryLog } from '../memory-log.js';
import { trackMemoryWorker } from '../worker-memory.js';
import {
  RENDERER_MEMORY_SKIP_CODE,
  formatMainWindowMemorySample,
  handleRendererMemorySampleAnswer,
  registerMainWindowMemorySampleIpc,
  resetMainWindowMemorySampleStateForTests,
  sampleMainWindowMemory,
  type MainWindowMemoryTarget,
} from '../main-window-memory.js';

function createMockWindow(overrides: {
  id?: number;
  pid?: number;
  visible?: boolean;
  minimized?: boolean;
  backgroundThrottlingAllowed?: boolean;
  destroyed?: boolean;
  crashed?: boolean;
  loading?: boolean;
  loadingMainFrame?: boolean;
  onSend?: (channel: string, payload: { requestId: string }) => void;
} = {}): {
  win: MainWindowMemoryTarget;
  contents: EventEmitter & MainWindowMemoryTarget['webContents'] & { isLoading: () => boolean };
} {
  const contents = Object.assign(new EventEmitter(), {
    id: overrides.id ?? 10,
    isDestroyed: () => Boolean(overrides.destroyed),
    getOSProcessId: () => overrides.pid ?? 4242,
    getBackgroundThrottling: () => overrides.backgroundThrottlingAllowed ?? false,
    isCrashed: () => Boolean(overrides.crashed),
    isLoading: () => Boolean(overrides.loading),
    isLoadingMainFrame: () => Boolean(overrides.loadingMainFrame),
    send: vi.fn((channel: string, payload: { requestId: string }) => {
      overrides.onSend?.(channel, payload);
    }),
  });
  const win: MainWindowMemoryTarget = {
    isDestroyed: () => Boolean(overrides.destroyed),
    isVisible: () => overrides.visible ?? true,
    isMinimized: () => overrides.minimized ?? false,
    webContents: contents,
  };
  return { win, contents };
}

afterEach(() => {
  resetMainWindowMemorySampleStateForTests();
  trustedGuard.allow = true;
  ipcRendererListeners.clear();
  ipcRendererSent.length = 0;
  vi.useRealTimers();
});

describe('parseRendererMemorySample', () => {
  it('keeps only finite non-negative numeric allowlisted fields and rejects empty or non-object payloads', () => {
    expect(parseRendererMemorySample(null)).toBeNull();
    expect(parseRendererMemorySample([])).toBeNull();
    expect(parseRendererMemorySample('bad')).toBeNull();
    expect(parseRendererMemorySample({})).toBeNull();
    expect(parseRendererMemorySample({ title: 'only-string', sessions: -1, messages: Number.NaN })).toBeNull();
    expect(
      parseRendererMemorySample({
        heapUsedKiB: 12345.6,
        blinkAllocatedKiB: 900,
        domNodes: 2500,
        sessions: -1,
        messages: Number.NaN,
        messageChars: Number.POSITIVE_INFINITY,
        title: 'sensitive session title',
        extra: 99,
      }),
    ).toEqual({
      heapUsedKiB: 12346,
      blinkAllocatedKiB: 900,
      domNodes: 2500,
    });
  });

  it('formats single-line bounded error chains without exposing SyntaxError bodies', () => {
    const inner = Object.assign(new Error('disk\nbusy'), { code: 'EBUSY' });
    const outer = new Error('probe failed', { cause: inner });
    expect(formatMemorySampleError(outer)).toBe('probe failed <- disk busy (EBUSY)');
    expect(formatMemorySampleError(new SyntaxError('Unexpected token secret'))).toBe('SyntaxError');
  });
});

describe('preload windowMemorySampleBridge', () => {
  it('reads KiB heap and Blink stats and reports errors via hooks', () => {
    const onError = vi.fn();
    const onSuccess = vi.fn();
    expect(
      readPreloadProcessMemory({
        getHeapStatistics: () => ({
          usedHeapSize: 100_000.4,
          totalHeapSize: 150_000,
          totalPhysicalSize: 130_000,
          mallocedMemory: 2_000,
        }),
        getBlinkMemoryInfo: () => ({ allocated: 40_000, total: 60_000 }),
      }, { onError, onSuccess }),
    ).toEqual({
      heapUsedKiB: 100_000,
      heapTotalKiB: 150_000,
      heapPhysicalKiB: 130_000,
      v8MallocKiB: 2_000,
      blinkAllocatedKiB: 40_000,
      blinkTotalKiB: 60_000,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledTimes(2);

    expect(
      readPreloadProcessMemory({
        getHeapStatistics: () => {
          throw new Error('sandboxed');
        },
        getBlinkMemoryInfo: undefined,
      }, { onError, onSuccess }),
    ).toEqual({});
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBe('heapStatistics');
  });

  it('subscribes, unsubscribes, forwards valid requests, sends answers, and throttles repeated warnings', () => {
    const onWarning = vi.fn();
    const bridge = createWindowMemorySampleBridge(onWarning);
    const received: string[] = [];
    const unsubscribe = bridge.onRequest((requestId) => received.push(requestId));

    const listeners = [...(ipcRendererListeners.get(WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL) ?? [])];
    expect(listeners).toHaveLength(1);
    listeners[0]({}, { requestId: 'mem-10' });
    listeners[0]({}, { requestId: 123 });
    listeners[0]({}, null);
    expect(received).toEqual(['mem-10']);

    bridge.answer('mem-10', { domNodes: 42 });
    expect(ipcRendererSent).toEqual([
      { channel: WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL, args: ['mem-10', { domNodes: 42 }] },
    ]);

    unsubscribe();
    expect(ipcRendererListeners.get(WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL)?.size).toBe(0);

    const originalGetHeap = (process as unknown as { getHeapStatistics?: () => unknown }).getHeapStatistics;
    const failingHeap = vi.fn<() => { usedHeapSize?: number }>(() => {
      throw new Error('boom');
    });
    Object.defineProperty(process, 'getHeapStatistics', {
      configurable: true,
      writable: true,
      value: failingHeap,
    });
    try {
      bridge.readProcessMemory();
      bridge.readProcessMemory();
      expect(onWarning).toHaveBeenCalledTimes(1);
      expect(onWarning.mock.calls[0][0]).toBe('heapStatistics');

      failingHeap.mockImplementationOnce(() => ({ usedHeapSize: 10 }));
      expect(bridge.readProcessMemory().heapUsedKiB).toBe(10);
      bridge.readProcessMemory();
      expect(onWarning).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(process, 'getHeapStatistics', {
        configurable: true,
        writable: true,
        value: originalGetHeap,
      });
    }
  });
});

describe('sampleMainWindowMemory', () => {
  it('reports absent main window without IPC', async () => {
    expect(await sampleMainWindowMemory(null, [])).toEqual({ present: 0 });
    const { win } = createMockWindow({ destroyed: true });
    expect(await sampleMainWindowMemory(win, [])).toEqual({ present: 0 });
  });

  it('matches pid against app metrics, tracks awayCover and backgroundThrottlingAllowed, and samples despite iframe loading', async () => {
    const { win } = createMockWindow({
      id: 7,
      pid: 2002,
      visible: true,
      minimized: false,
      backgroundThrottlingAllowed: true,
      loading: true,
      loadingMainFrame: false,
      onSend: (channel, payload) => {
        expect(channel).toBe(WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL);
        expect(handleRendererMemorySampleAnswer(999, payload.requestId, { domNodes: 1 })).toBe(false);
        expect(handleRendererMemorySampleAnswer(7, 'wrong-id', { domNodes: 1 })).toBe(false);
        expect(
          handleRendererMemorySampleAnswer(7, payload.requestId, {
            heapUsedKiB: 120_000,
            heapTotalKiB: 160_000,
            heapPhysicalKiB: 140_000,
            v8MallocKiB: 3_000,
            blinkAllocatedKiB: 25_000,
            blinkTotalKiB: 32_000,
            domNodes: 1840,
            sessions: 42,
            activeSessions: 2,
            historyViews: 1,
            historyItems: 320,
            messages: 510,
            messageChars: 88_000,
            secret: 'never-logged',
          }),
        ).toBe(true);
      },
    });

    const metrics = [
      { pid: 1001, type: 'Tab', memory: { workingSetSize: 900 * 1024 } },
      { pid: 2002, type: 'Tab', memory: { workingSetSize: 312 * 1024 } },
    ];
    const counters = await sampleMainWindowMemory(win, metrics, {
      isDisplayInactive: () => false,
      isAwayCoverActive: () => true,
    });
    expect(counters).toEqual({
      present: 1,
      pid: 2002,
      workingSetMb: 312,
      hidden: 0,
      displayInactive: 0,
      awayCover: 1,
      backgroundThrottlingAllowed: 1,
      rendererSampled: 1,
      heapUsedKiB: 120_000,
      heapTotalKiB: 160_000,
      heapPhysicalKiB: 140_000,
      v8MallocKiB: 3_000,
      blinkAllocatedKiB: 25_000,
      blinkTotalKiB: 32_000,
      domNodes: 1840,
      sessions: 42,
      activeSessions: 2,
      historyViews: 1,
      historyItems: 320,
      messages: 510,
      messageChars: 88_000,
    });

    const record = formatMemoryRecord('mainWindow', counters);
    expect(record).toBe(
      'sample mainWindow{present=1 pid=2002 workingSetMb=312 hidden=0 displayInactive=0 awayCover=1 '
        + 'backgroundThrottlingAllowed=1 rendererSampled=1 heapUsedKiB=120000 heapTotalKiB=160000 '
        + 'heapPhysicalKiB=140000 v8MallocKiB=3000 blinkAllocatedKiB=25000 blinkTotalKiB=32000 '
        + 'domNodes=1840 sessions=42 activeSessions=2 historyViews=1 historyItems=320 messages=510 messageChars=88000}',
    );
    expect(record.length).toBeLessThan(MAX_MSG_CHARS);
    expect(redact(record)).toBe(record);
  });

  it('records explicit skip codes for loadingMainFrame, crashed, empty sample, destroyed, rendererGone, sendFailed, inFlight, and timeout', async () => {
    vi.useFakeTimers();

    const loading = createMockWindow({ id: 21, loadingMainFrame: true });
    expect(await sampleMainWindowMemory(loading.win, [])).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.loadingMainFrame,
    });
    expect(loading.contents.send).not.toHaveBeenCalled();

    const crashed = createMockWindow({ id: 22, crashed: true });
    expect(await sampleMainWindowMemory(crashed.win, [])).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.crashed,
    });
    expect(crashed.contents.send).not.toHaveBeenCalled();

    const empty = createMockWindow({
      id: 23,
      onSend: (_channel, payload) => {
        expect(handleRendererMemorySampleAnswer(23, payload.requestId, {})).toBe(false);
      },
    });
    expect(await sampleMainWindowMemory(empty.win, [], { timeoutMs: 5_000 })).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.emptySample,
    });

    const destroyTarget = createMockWindow({ id: 24 });
    const destroyPending = sampleMainWindowMemory(destroyTarget.win, [], { timeoutMs: 5_000 });
    destroyTarget.contents.emit('destroyed');
    expect(await destroyPending).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.destroyed,
    });

    const warn = vi.fn();
    let shouldThrow = true;
    const sendTarget = createMockWindow({
      id: 25,
      onSend: (_channel, payload) => {
        if (shouldThrow) throw new Error('ipc closed');
        handleRendererMemorySampleAnswer(25, payload.requestId, { domNodes: 12 });
      },
    });
    expect(await sampleMainWindowMemory(sendTarget.win, [], { log: { warn } })).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.sendFailed,
    });
    expect(await sampleMainWindowMemory(sendTarget.win, [], { log: { warn } })).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.sendFailed,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('main window memory probe phase failed', {
      phase: 'send',
      error: 'ipc closed',
    });
    shouldThrow = false;
    expect(await sampleMainWindowMemory(sendTarget.win, [], { log: { warn } })).toMatchObject({
      rendererSampled: 1,
      domNodes: 12,
    });
    shouldThrow = true;
    expect(await sampleMainWindowMemory(sendTarget.win, [], { log: { warn } })).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.sendFailed,
    });
    expect(warn).toHaveBeenCalledTimes(2);

    let capturedRequestId = '';
    const slow = createMockWindow({
      id: 26,
      onSend: (_channel, payload) => {
        capturedRequestId = payload.requestId;
      },
    });
    const first = sampleMainWindowMemory(slow.win, [], { timeoutMs: 200 });
    const concurrent = sampleMainWindowMemory(slow.win, [], { timeoutMs: 200 });
    expect(await concurrent).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.inFlight,
    });
    expect(slow.contents.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(200);
    expect(await first).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.timeout,
    });
    expect(handleRendererMemorySampleAnswer(26, capturedRequestId, { domNodes: 999 })).toBe(false);
  });

  it('cancels pending probe on render-process-gone and guards IPC sender trust', async () => {
    registerMainWindowMemorySampleIpc();
    const ipcHandler = ipcListeners.get(WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL);
    expect(ipcHandler).toBeTypeOf('function');

    let lastRequestId = '';
    const { win, contents } = createMockWindow({
      id: 15,
      pid: 5005,
      onSend: (_channel, payload) => {
        lastRequestId = payload.requestId;
      },
    });

    const pending = sampleMainWindowMemory(win, [], { timeoutMs: 5_000 });
    trustedGuard.allow = false;
    ipcHandler?.({ sender: { id: 15 } }, lastRequestId, { domNodes: 100 });
    contents.emit('render-process-gone');
    expect(await pending).toMatchObject({
      rendererSampled: 0,
      rendererSkipCode: RENDERER_MEMORY_SKIP_CODE.rendererGone,
    });

    const trustedPending = sampleMainWindowMemory(win, [], { timeoutMs: 5_000 });
    trustedGuard.allow = true;
    ipcHandler?.({ sender: { id: 15 } }, lastRequestId, { domNodes: 777 });
    const result = await trustedPending;
    expect(result.rendererSampled).toBe(1);
    expect(result.rendererSkipCode).toBeUndefined();
    expect(result.domNodes).toBe(777);
  });

  it('emits sample main and sample mainWindow as separate lines under MAX_MSG_CHARS even with all four worker roles', async () => {
    vi.useFakeTimers();
    const heap = {
      used_heap_size: 80_000_000,
      total_heap_size: 120_000_000,
      total_physical_size: 110_000_000,
      external_memory: 15_000_000,
      malloced_memory: 5_000_000,
    };
    const workers = (['db', 'libraryDb', 'cliProxy', 'speaker'] as const).map((role) => {
      const source = Object.assign(new EventEmitter(), {
        getHeapStatistics: async () => heap,
      });
      trackMemoryWorker(
        role,
        source,
        role === 'db'
          ? () => ({
              dbRpcInFlight: 3,
              dbRpcQueued: 12,
              dbRpcWindowReplies: 1200,
              dbRpcWindowQueryRows: 45_000,
              dbRpcWindowTransferredBytes: 9_876_543,
            })
          : undefined,
      );
      return source;
    });

    const { win } = createMockWindow({
      id: 30,
      pid: 98765,
      visible: true,
      minimized: false,
      backgroundThrottlingAllowed: true,
      onSend: (_channel, payload) => {
        handleRendererMemorySampleAnswer(30, payload.requestId, {
          heapUsedKiB: 512_000,
          heapTotalKiB: 768_000,
          heapPhysicalKiB: 700_000,
          v8MallocKiB: 24_000,
          blinkAllocatedKiB: 128_000,
          blinkTotalKiB: 192_000,
          domNodes: 45_000,
          sessions: 120,
          activeSessions: 3,
          historyViews: 8,
          historyItems: 2400,
          messages: 4800,
          messageChars: 2_500_000,
        });
      },
    });
    const metrics = [
      { pid: 1000, type: 'Browser', memory: { workingSetSize: 900 * 1024 } },
      { pid: 2000, type: 'GPU', memory: { workingSetSize: 250 * 1024 } },
      { pid: 98765, type: 'Tab', memory: { workingSetSize: 1400 * 1024 } },
      { pid: 98766, type: 'Tab', memory: { workingSetSize: 320 * 1024 } },
      { pid: 98767, type: 'Tab', memory: { workingSetSize: 180 * 1024 } },
      { pid: 3000, type: 'Utility', memory: { workingSetSize: 95 * 1024 } },
    ];
    const log = { info: vi.fn(), warn: vi.fn() };
    const stop = startMemoryLog({
      intervalMs: 50,
      getMetrics: () => metrics,
      getProcessMemoryInfo: async () => ({ private: 900_000, shared: 120_000 }),
      memoryUsage: () => process.memoryUsage(),
      counters: () => ({
        mcpBridgeSessions: 12,
        remoteMediaPayloadBytes: 12_345_678,
        remoteMediaBackingBytes: 16_777_216,
        eventLoopDelayP99Ms: 18,
        eventLoopDelayMaxMs: 120,
      }),
      sampleExtraLines: async (currentMetrics) => [
        await formatMainWindowMemorySample(win, currentMetrics, {
          isDisplayInactive: () => false,
          isAwayCoverActive: () => false,
          log,
        }),
      ],
      log,
    });
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(log.warn).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledTimes(2);
      const [mainLine, windowLine] = log.info.mock.calls.map((call) => call[0] as string);
      expect(mainLine).toMatch(/^sample main\{/);
      expect(mainLine).toContain('Tab=1400,320,180');
      expect(mainLine).not.toContain('mainWindow');
      expect(mainLine.length).toBeLessThan(MAX_MSG_CHARS);

      expect(windowLine).toMatch(/^sample mainWindow\{present=1 pid=98765 workingSetMb=1400 /);
      expect(windowLine).toContain('backgroundThrottlingAllowed=1 rendererSampled=1 heapUsedKiB=512000');
      expect(windowLine).toContain('messageChars=2500000}');
      expect(windowLine.length).toBeLessThan(MAX_MSG_CHARS);
      expect(redact(windowLine)).toBe(windowLine);
    } finally {
      stop();
      for (const source of workers) source.emit('exit');
    }
  });

  it('isolates sampleExtraLines errors inside startMemoryLog', async () => {
    vi.useFakeTimers();
    const log = { info: vi.fn(), warn: vi.fn() };
    const stop = startMemoryLog({
      intervalMs: 50,
      memoryUsage: () => process.memoryUsage(),
      sampleExtraLines: async () => {
        throw new Error('probe failed');
      },
      log,
    });
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(log.warn).toHaveBeenCalledWith('memory sample extra failed', { error: 'probe failed' });
      expect(log.info).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });
});
