import os from 'node:os';
import v8 from 'node:v8';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostMemorySampler, type HostMemoryReader, type HostMemorySnapshot } from '../../remote-agent/host/idleReclaimPolicy';
import { createClaudeIdleReleaseWatcher, createIdleReleaseMemoryPressure, type IdleClaudeSession } from '../claudeIdleReleaseWatcher';

const probe = vi.hoisted(() => ({
  execFile: vi.fn(), codeSpace: vi.fn(), retainedHeap: vi.fn((): number | undefined => undefined),
}));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFile: probe.execFile, default: { ...actual, execFile: probe.execFile } };
});
vi.mock('../../process-monitor/v8-code-space.js', () => ({
  V8_CODE_RANGE_LIMIT_BYTES: 256 * 2 ** 20,
  readV8CodeSpace: probe.codeSpace,
}));
vi.mock('../../process-monitor/v8-retained-heap.js', () => ({ readV8RetainedHeapBytes: probe.retainedHeap }));

const low = { totalBytes: 8 * 2 ** 30, availableBytes: 512 * 2 ** 20 };
const recovered = { ...low, availableBytes: 4 * 2 ** 30 };

beforeEach(() => { vi.useFakeTimers({ now: 0 }); });
afterEach(() => { vi.useRealTimers(); });

function fixture(read: HostMemoryReader, kind: 'claude-code' | 'acp' | 'codex' = 'codex', pressure = createIdleReleaseMemoryPressure(read)) {
  let generation = 0;
  let activity = () => {};
  const session: IdleClaudeSession = {
    id: kind, agentKind: kind, sdkSessionId: 'native', agentDeviceId: null, remoteHostId: null,
    getStatus: () => 'active', getTurnGeneration: () => generation,
    isTurnRunning: () => false, listBackgroundTasks: () => [], countPendingWakeContinuations: () => 0,
    canResumeAfterClose: () => true, hasLiveBackgroundWork: async () => false,
    manageAsyncUserQuestions: () => ({ questions: [] }),
    onEvent(listener) {
      activity = () => listener({ type: 'done', data: null });
      return () => {};
    },
    closeIfIdle: async () => true, close: async () => {},
  };
  const live = [session];
  const closes: number[] = [];
  const lock = vi.fn();
  const ordinary = vi.fn(async () => true);
  const released = vi.fn();
  const watcher = createClaudeIdleReleaseWatcher({
    agentKind: kind, listSessions: () => live, getSession: id => live.find(s => s.id === id),
    readMinutes: () => 30, memoryPressure: pressure, now: Date.now,
    isOrdinaryTask: ordinary, hasPendingInput: async () => false, isHostBusy: () => false,
    withLock: async (id, task) => { lock(id); return task(); },
    close: async s => { closes.push(Date.now()); live.splice(live.indexOf(s), 1); return true; },
    released, warn: vi.fn(),
  });
  return { watcher, session, live, closes, lock, ordinary, released, activity: () => activity(), turn: () => generation++ };
}

it.each([60_009, 60_010, 60_011, 60_020])('uses the completed sample at %i ms sweep spacing', async period => {
  const read = vi.fn(() => new Promise<HostMemorySnapshot>(resolve => setTimeout(() => resolve(low), 10)));
  const f = fixture(read);
  for (let i = 0; i <= 5; i++) {
    vi.setSystemTime(i * period);
    const scan = f.watcher.scanNow();
    expect(f.closes).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    await scan;
  }
  expect(f.closes).toEqual([5 * period + 10]);
  expect(read).toHaveBeenCalledTimes(6);
});

it('shares a single read across engines and respects each pressure budget', async () => {
  const read = vi.fn(async () => low);
  const pressure = createIdleReleaseMemoryPressure(read);
  const engines = [fixture(read, 'codex', pressure), fixture(read, 'acp', pressure)];
  for (const f of engines) f.live.push({ ...f.session, id: 'b' }, { ...f.session, id: 'c' });
  const scan = () => Promise.all(engines.map(f => f.watcher.scanNow()));
  await scan();
  vi.setSystemTime(300_100);
  await scan();
  for (const f of engines) expect(f.closes).toEqual([300_100, 300_100]);
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(['recovery', 'failed', 'invalid', 'question', 'turn', 'event', 'identity', 'replacement', 'restart'] as const)(
  'does not close on %s during a refresh, even with a valid previous low sample', async change => {
    const read = vi.fn<HostMemoryReader>(async () => low);
    const f = fixture(read);
    await f.watcher.scanNow();
    vi.setSystemTime(240_010);
    await f.watcher.scanNow();
    vi.setSystemTime(300_010);
    let finish!: (sample: HostMemorySnapshot) => void;
    read.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = sample => change === 'failed' ? reject(Error('unavailable')) : resolve(sample);
    }));
    f.lock.mockClear();
    const scan = f.watcher.scanNow();
    expect(f.lock).not.toHaveBeenCalled();
    if (change === 'turn') f.turn();
    if (change === 'event') f.activity();
    if (change === 'identity') Object.defineProperty(f.session, 'sdkSessionId', { value: 'other' });
    if (change === 'replacement') f.live[0] = { ...f.session };
    if (change === 'restart') { f.watcher.stop(); f.watcher.start(); }
    if (change === 'question') f.session.manageAsyncUserQuestions = () => ({
      questions: [{ request_id: 'q', question: 'Proceed?', status: 'pending' }],
    });
    finish(change === 'recovery' ? recovered : change === 'invalid' ? { ...low, availableBytes: -1 } : low);
    await scan;
    expect(f.closes).toEqual([]);
    f.watcher.stop();
  },
);

it('bounds a stalled refresh, ignores its late result and keeps the ordinary deadline', async () => {
  let finish!: (sample: HostMemorySnapshot) => void;
  const read = vi.fn<HostMemoryReader>(async () => low);
  const f = fixture(read);
  await f.watcher.scanNow();
  vi.setSystemTime(300_000);
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const scan = f.watcher.scanNow();
  await vi.advanceTimersByTimeAsync(2_001);
  await scan;
  finish(low);
  await vi.advanceTimersByTimeAsync(1);
  await f.watcher.scanNow();
  expect(read).toHaveBeenCalledTimes(2);
  expect(f.closes).toEqual([]);
  vi.setSystemTime(1_800_000);
  read.mockRejectedValueOnce(Error('unavailable'));
  await f.watcher.scanNow();
  expect(f.closes).toEqual([1_800_000]);
});

it.each(['expired', 'recovered', 'failed'] as const)('rechecks %s pressure after a task lookup inside the lock', async change => {
  const read = vi.fn<HostMemoryReader>(async () => low);
  const pressure = createIdleReleaseMemoryPressure(read);
  const f = fixture(read, 'codex', pressure);
  await f.watcher.scanNow();
  vi.setSystemTime(300_000);
  f.ordinary.mockImplementationOnce(async () => {
    if (change === 'expired') vi.setSystemTime(360_001);
    else {
      vi.setSystemTime(315_000);
      read.mockResolvedValueOnce(change === 'recovered' ? recovered : null);
      await fixture(read, 'acp', pressure).watcher.scanNow();
    }
    return true;
  });
  await f.watcher.scanNow();
  expect(f.ordinary).toHaveBeenCalledTimes(2);
  expect(f.closes).toEqual([]);
});

it('does not let an invalidated read supply a later generation', async () => {
  let finish!: (sample: HostMemorySnapshot) => void;
  const read = vi.fn<HostMemoryReader>(async () => recovered);
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const sampler = createHostMemorySampler(read, { now: Date.now, sampleIntervalMs: 15_000, maxAgeMs: 60_000 });
  const previous = sampler.sampleFresh(0, 2_000);
  sampler.invalidate();
  expect(await sampler.sampleFresh(0, 2_000)).toEqual(recovered);
  finish(low);
  expect(await previous).toBeNull();
  expect(sampler.sample(0)).toEqual(recovered);
  sampler.dispose();
});

it('keeps the non-waiting sampler throttled and rejects expired cached samples', async () => {
  const read = vi.fn<HostMemoryReader>(async () => low);
  const sampler = createHostMemorySampler(read, { now: Date.now, sampleIntervalMs: 15_000, maxAgeMs: 60_000 });
  expect(sampler.sample(0)).toBeNull();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sampler.sample(Date.now())).toEqual(low);
  expect(read).toHaveBeenCalledTimes(1);
  vi.setSystemTime(60_000);
  expect(sampler.sample(Date.now())).toEqual(low);
  expect(sampler.sample(60_001)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  sampler.dispose();
});

it.each(['claude-code', 'codex', 'acp'] as const)('reclaims idle %s runtimes on V8 heap pressure even on a high-RAM host and recovers below exit ratio', async kind => {
  const highRam = { totalBytes: 256 * 2 ** 30, availableBytes: 243 * 2 ** 30 };
  const heapLimit = 4 * 2 ** 30;
  let sample: HostMemorySnapshot = { ...highRam, v8HeapUsedBytes: Math.round(heapLimit * 0.60), v8HeapLimitBytes: heapLimit };
  const read = vi.fn<HostMemoryReader>(async () => sample);
  const pressure = createIdleReleaseMemoryPressure(read, Date.now, kind === 'claude-code' ? { v8HeapOnly: true } : undefined);
  const f = fixture(read, kind, pressure);
  f.live.push({ ...f.session, id: 'second' }, { ...f.session, id: 'third' });
  await f.watcher.scanNow();
  vi.setSystemTime(300_100);
  await f.watcher.scanNow();
  expect(f.closes).toEqual([300_100, 300_100]);
  expect(f.live).toHaveLength(1);

  sample = { ...highRam, v8HeapUsedBytes: Math.round(heapLimit * 0.48), v8HeapLimitBytes: heapLimit };
  vi.setSystemTime(360_200);
  await f.watcher.scanNow();
  expect(f.closes).toEqual([300_100, 300_100, 360_200]);

  f.live.push({ ...f.session, id: 'fourth' });
  sample = { ...highRam, v8HeapUsedBytes: Math.round(heapLimit * 0.35), v8HeapLimitBytes: heapLimit };
  await f.watcher.scanNow();
  vi.setSystemTime(660_300);
  await f.watcher.scanNow();
  expect(f.live).toHaveLength(1);
  f.watcher.stop();
});

it('keeps v8HeapOnly pressure inactive when only OS compressed memory is elevated', async () => {
  const compressedOnly: HostMemorySnapshot = {
    totalBytes: 64 * 2 ** 30,
    availableBytes: 30 * 2 ** 30,
    compressedBytes: 22 * 2 ** 30,
    pressureLevel: 'normal',
    v8HeapUsedBytes: 200 * 2 ** 20,
    v8HeapLimitBytes: 4 * 2 ** 30,
  };
  const read = vi.fn<HostMemoryReader>(async () => compressedOnly);
  const f = fixture(read, 'claude-code', createIdleReleaseMemoryPressure(read, Date.now, { v8HeapOnly: true }));
  await f.watcher.scanNow();
  vi.setSystemTime(600_000);
  await f.watcher.scanNow();
  expect(f.closes).toEqual([]);
  f.watcher.stop();
});

describe('default macOS sampling failure', () => {
  const heapLimit = 4 * 2 ** 30;
  const codeLimit = 256 * 2 ** 20;
  const originalPlatform = process.platform;
  let vmStat: 'fail' | 'hang' | 'unparsable' | 'low' | 'ample';
  let heap: number;
  let code: number;

  const setPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value, configurable: true });
  const vmStatOutput = (availableBytes: number) =>
    `Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: ${availableBytes / 4096}.\nPages inactive: 0.\n`;

  beforeEach(() => {
    setPlatform('darwin');
    vmStat = 'fail';
    heap = 0.6;
    code = 0.1;
    vi.spyOn(os, 'totalmem').mockReturnValue(low.totalBytes);
    vi.spyOn(v8, 'getHeapStatistics').mockImplementation(() => ({
      used_heap_size: heap * heapLimit, heap_size_limit: heapLimit,
    }) as ReturnType<typeof v8.getHeapStatistics>);
    probe.codeSpace.mockImplementation(() => ({ usedBytes: 0, committedBytes: code * codeLimit }));
    probe.retainedHeap.mockReturnValue(undefined);
    probe.execFile.mockImplementation((file: string, ...rest: unknown[]) => {
      const done = rest.at(-1) as (error: Error | null, value?: { stdout: string }) => void;
      if (file.endsWith('sysctl')) return done(null, { stdout: '1' });
      if (vmStat === 'hang') return;
      if (vmStat === 'fail') return done(Error('unavailable'));
      done(null, { stdout: vmStat === 'unparsable' ? 'unexpected'
        : vmStatOutput(vmStat === 'low' ? low.availableBytes : recovered.availableBytes) });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setPlatform(originalPlatform);
  });

  const unusedReader: HostMemoryReader = () => null;
  it.each(['claude-code', 'codex', 'acp'] as const)('reports the pressure sample that released %s', async kind => {
    vmStat = kind === 'acp' ? 'fail' : 'ample';
    heap = 0.14;
    code = 0.8;
    const pressure = createIdleReleaseMemoryPressure(undefined, Date.now, { v8HeapOnly: kind === 'claude-code' });
    const f = fixture(unusedReader, kind, pressure);
    await f.watcher.scanNow();
    vi.setSystemTime(300_000);
    await f.watcher.scanNow();
    expect(f.released).toHaveBeenCalledWith(kind, 300_000, {
      trigger: 'memory-pressure', pressureSources: ['v8-code'],
      v8HeapUsedBytes: heap * heapLimit, v8HeapLimitBytes: heapLimit,
      v8CodeCommittedBytes: code * codeLimit, v8CodeLimitBytes: codeLimit,
    });
  });

  it.each([
    ['claude-code', 'ample'], ['codex', 'ample'], ['acp', 'ample'], ['codex', 'fail'], ['acp', 'fail'],
  ] as const)('keeps idle %s runtimes when uncollected garbage fills the heap and vm_stat is %s', async (kind, mode) => {
    vmStat = mode;
    heap = 0.6;
    probe.retainedHeap.mockReturnValue(0.27 * heapLimit);
    const f = fixture(unusedReader, kind, createIdleReleaseMemoryPressure(undefined, Date.now, { v8HeapOnly: kind === 'claude-code' }));
    await f.watcher.scanNow();
    vi.setSystemTime(300_000);
    await f.watcher.scanNow();
    expect(f.closes).toEqual([]);

    probe.retainedHeap.mockReturnValue(0.56 * heapLimit);
    vi.setSystemTime(360_000);
    await f.watcher.scanNow();
    expect(f.closes).toEqual([360_000]);
    expect(f.released).toHaveBeenCalledWith(kind, 360_000, expect.objectContaining({
      pressureSources: ['v8-heap'], v8HeapUsedBytes: 0.6 * heapLimit, v8HeapRetainedBytes: 0.56 * heapLimit,
    }));
  });

  it.each([
    { used: 0.77, closes: [] },
    { used: 0.78, closes: [300_000] },
  ])('treats a heap at $used of its limit as pressure only once the last full collection is too old to trust', async ({ used, closes }) => {
    vmStat = 'ample';
    heap = used;
    probe.retainedHeap.mockReturnValue(0.27 * heapLimit);
    const f = fixture(unusedReader, 'codex', createIdleReleaseMemoryPressure());
    await f.watcher.scanNow();
    vi.setSystemTime(300_000);
    await f.watcher.scanNow();
    expect(f.closes).toEqual(closes);
  });

  describe('rechecking a heap above the enter line that the last full collection does not confirm', () => {
    const engines = [
      ['claude-code', 'ample'], ['codex', 'ample'], ['acp', 'ample'], ['codex', 'fail'], ['acp', 'fail'],
    ] as const;
    const watch = (kind: 'claude-code' | 'codex' | 'acp', mode: 'ample' | 'fail') => {
      vmStat = mode;
      heap = 0.6;
      probe.retainedHeap.mockReturnValue(0.27 * heapLimit);
      return fixture(unusedReader, kind, createIdleReleaseMemoryPressure(undefined, Date.now, { v8HeapOnly: kind === 'claude-code' }));
    };

    it.each(engines)('releases an idle %s runtime within ten seconds of confirmation (vm_stat %s)', async (kind, mode) => {
      const f = watch(kind, mode);
      await f.watcher.scanNow();
      f.watcher.start();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(f.closes).toEqual([]);
      probe.retainedHeap.mockReturnValue(0.56 * heapLimit);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.closes).toEqual([310_000]);
      f.watcher.stop();
    });

    it.each(engines)('keeps checking %s every ten seconds without releasing it while the heap is only garbage (vm_stat %s)', async (kind, mode) => {
      const f = watch(kind, mode);
      await f.watcher.scanNow();
      vi.setSystemTime(300_000);
      await f.watcher.scanNow();
      probe.retainedHeap.mockClear();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(probe.retainedHeap).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(probe.retainedHeap).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(290_000);
      expect(f.closes).toEqual([]);
      expect(vi.getTimerCount()).toBe(1);

      heap = 0.3;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(vi.getTimerCount()).toBe(0);
      f.watcher.stop();
    });

    it('keeps one pending recheck across repeated scans and drops it on stop', async () => {
      const f = watch('claude-code', 'ample');
      await f.watcher.scanNow();
      vi.setSystemTime(300_000);
      await f.watcher.scanNow();
      await f.watcher.scanNow();
      expect(vi.getTimerCount()).toBe(1);
      f.watcher.stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not schedule a recheck when the watcher stops during a scan', async () => {
      const f = watch('codex', 'ample');
      await f.watcher.scanNow();
      vi.setSystemTime(300_000);
      const scan = f.watcher.scanNow();
      f.watcher.stop();
      await scan;
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      { reason: 'is busy', at: 300_000, busy: true },
      { reason: 'has not been idle long enough', at: 200_000, busy: false },
    ])('does not schedule a recheck when the only runtime $reason', async ({ at, busy }) => {
      const f = watch('claude-code', 'ample');
      f.session.isTurnRunning = () => busy;
      await f.watcher.scanNow();
      vi.setSystemTime(at);
      await f.watcher.scanNow();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  function idle(kind: 'codex' | 'acp' = 'codex', pressure = createIdleReleaseMemoryPressure(), count = 3) {
    const f = fixture(unusedReader, kind, pressure);
    for (let i = 1; i < count; i++) f.live.push({ ...f.session, id: `${kind}-${i}` });
    return f;
  }

  it.each([
    ['codex', 'fail', 0.6, 0.1], ['acp', 'fail', 0.6, 0.1],
    ['codex', 'fail', 0.1, 0.6], ['acp', 'fail', 0.1, 0.6],
    ['codex', 'unparsable', 0.6, 0.1],
  ] as const)('reclaims one %s batch after five minutes when vm_stat is %s (heap %d, code %d)', async (kind, mode, heapRatio, codeRatio) => {
    vmStat = mode;
    heap = heapRatio;
    code = codeRatio;
    const f = idle(kind);
    await f.watcher.scanNow();
    vi.setSystemTime(299_999);
    await f.watcher.scanNow();
    expect(f.closes).toEqual([]);
    vi.setSystemTime(300_000);
    await Promise.all([f.watcher.scanNow(), f.watcher.scanNow()]);
    expect(f.closes).toEqual([300_000, 300_000]);
    expect(f.live).toHaveLength(1);
  });

  it('falls back only after a stalled vm_stat reaches the existing read timeout', async () => {
    const f = idle();
    await f.watcher.scanNow();
    vi.setSystemTime(300_000);
    vmStat = 'hang';
    const scan = f.watcher.scanNow();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f.closes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await scan;
    expect(f.closes).toEqual([302_000, 302_000]);
  });

  it.each(['normal', 'heap-invalid', 'code-invalid', 'throws'] as const)(
    'keeps idle runtimes until the ordinary deadline when the V8 reading is %s', async reading => {
      if (reading === 'normal') heap = 0.35;
      if (reading === 'heap-invalid') heap = Number.NaN;
      if (reading === 'code-invalid') { heap = 0.35; code = Number.NaN; }
      if (reading === 'throws') vi.mocked(v8.getHeapStatistics).mockImplementation(() => { throw Error('unavailable'); });
      const f = idle();
      await f.watcher.scanNow();
      vi.setSystemTime(300_000);
      await f.watcher.scanNow();
      expect(f.closes).toEqual([]);
      vi.setSystemTime(1_800_000);
      await f.watcher.scanNow();
      expect(f.closes).toHaveLength(3);
    },
  );

  it.each(['recovered', 'invalid', 'throws', 'turn', 'stop'] as const)('rechecks inside the lock and keeps the runtime on %s', async change => {
    const f = idle('codex', undefined, 1);
    await f.watcher.scanNow();
    vi.setSystemTime(300_000);
    f.ordinary.mockImplementationOnce(async () => {
      if (change === 'recovered') heap = 0.35;
      if (change === 'invalid') code = Number.NaN;
      if (change === 'throws') vi.mocked(v8.getHeapStatistics).mockImplementation(() => { throw Error('unavailable'); });
      if (change === 'turn') f.turn();
      if (change === 'stop') f.watcher.stop();
      return true;
    });
    if (change === 'invalid') { heap = 0.5; code = 0.6; }
    await f.watcher.scanNow();
    expect(f.ordinary).toHaveBeenCalled();
    expect(f.closes).toEqual([]);
  });

  it('does not carry pressure from an earlier system sample into the V8 hysteresis band', async () => {
    vmStat = 'low';
    heap = 0.48;
    const f = idle();
    await f.watcher.scanNow();
    vi.setSystemTime(300_000);
    vmStat = 'fail';
    await f.watcher.scanNow();
    expect(f.closes).toEqual([]);
  });

  it('keeps the V8 hysteresis between failed samples and clears it once a system sample shows recovery', async () => {
    const pressure = createIdleReleaseMemoryPressure();
    const active = async () => {
      const signal = await pressure();
      return typeof signal === 'boolean' ? signal : signal();
    };
    const at = async (time: number, mode: typeof vmStat, ratio: number) => {
      vi.setSystemTime(time);
      vmStat = mode;
      heap = ratio;
      return active();
    };
    expect(await at(0, 'fail', 0.48)).toBe(false);
    expect(await at(60_000, 'fail', 0.6)).toBe(true);
    expect(await at(120_000, 'fail', 0.48)).toBe(true);
    expect(await at(180_000, 'ample', 0.35)).toBe(false);
    expect(await at(240_000, 'fail', 0.48)).toBe(false);
  });

  describe('interleaved system samples', () => {
    type Step = readonly [mode: 'fail' | 'low' | 'ample', heapRatio: number, active: boolean];
    it.each<{ name: string; steps: readonly Step[] }>([
      { name: 'an inactive system sample inside the V8 band clears fallback pressure',
        steps: [['fail', 0.6, true], ['ample', 0.48, false], ['fail', 0.48, false], ['fail', 0.6, true], ['fail', 0.48, true]] },
      { name: 'V8 pressure seen by system samples keeps its own hysteresis',
        steps: [['ample', 0.6, true], ['ample', 0.48, true], ['fail', 0.48, true], ['fail', 0.35, false], ['fail', 0.48, false]] },
      { name: 'low system memory does not create V8 pressure',
        steps: [['fail', 0.48, false], ['low', 0.48, true], ['fail', 0.48, false]] },
      { name: 'low system memory does not revive recovered V8 pressure',
        steps: [['fail', 0.6, true], ['low', 0.35, true], ['fail', 0.48, false]] },
    ])('$name', async ({ steps }) => {
      const pressure = createIdleReleaseMemoryPressure();
      const read = async () => {
        const signal = await pressure();
        return typeof signal === 'boolean' ? signal : signal();
      };
      const seen: boolean[][] = [];
      for (const [index, [mode, heapRatio]] of steps.entries()) {
        vi.setSystemTime(index * 60_000);
        vmStat = mode;
        heap = heapRatio;
        seen.push(await Promise.all([read(), read()]));
      }
      expect(seen).toEqual(steps.map(([, , active]) => [active, active]));
    });

    it('stops a fallback release when the other engine reads an inactive system sample during the lookup', async () => {
      const pressure = createIdleReleaseMemoryPressure();
      const f = idle('codex', pressure, 1);
      const other = idle('acp', pressure, 1);
      await f.watcher.scanNow();
      vi.setSystemTime(300_000);
      f.ordinary.mockImplementationOnce(async () => {
        vi.setSystemTime(315_000);
        vmStat = 'ample';
        heap = 0.48;
        await other.watcher.scanNow();
        return true;
      });
      await f.watcher.scanNow();
      expect(f.ordinary).toHaveBeenCalled();
      expect(f.closes).toEqual([]);
      expect(other.closes).toEqual([]);
    });
  });

  it('gives each engine its own batch from one shared failed probe', async () => {
    const pressure = createIdleReleaseMemoryPressure();
    const engines = [idle('codex', pressure), idle('acp', pressure)];
    const scan = () => Promise.all(engines.map(f => f.watcher.scanNow()));
    await scan();
    vi.setSystemTime(300_000);
    await scan();
    for (const f of engines) expect(f.closes).toEqual([300_000, 300_000]);
    expect(probe.execFile.mock.calls.filter(([file]) => String(file).endsWith('vm_stat'))).toHaveLength(2);
  });

  it.each(['linux', 'win32', 'injected'] as const)('does not fall back to V8 for %s sampling failures', async source => {
    if (source !== 'injected') {
      setPlatform(source);
      vi.mocked(os.totalmem).mockReturnValue(0);
    }
    const f = idle('codex', source === 'injected' ? createIdleReleaseMemoryPressure(async () => null) : undefined);
    await f.watcher.scanNow();
    vi.setSystemTime(300_000);
    await f.watcher.scanNow();
    expect(f.closes).toEqual([]);
  });
});
