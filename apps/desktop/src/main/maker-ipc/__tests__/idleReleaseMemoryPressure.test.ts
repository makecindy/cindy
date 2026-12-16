import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHostMemorySampler, type HostMemoryReader, type HostMemorySnapshot } from '../../remote-agent/host/idleReclaimPolicy';
import { createClaudeIdleReleaseWatcher, createIdleReleaseMemoryPressure, type IdleClaudeSession } from '../claudeIdleReleaseWatcher';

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
  const watcher = createClaudeIdleReleaseWatcher({
    agentKind: kind, listSessions: () => live, getSession: id => live.find(s => s.id === id),
    readMinutes: () => 30, memoryPressure: pressure, now: Date.now,
    isOrdinaryTask: ordinary, hasPendingInput: async () => false, isHostBusy: () => false,
    withLock: async (id, task) => { lock(id); return task(); },
    close: async s => { closes.push(Date.now()); live.splice(live.indexOf(s), 1); return true; },
    released: vi.fn(), warn: vi.fn(),
  });
  return { watcher, session, live, closes, lock, ordinary, activity: () => activity(), turn: () => generation++ };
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
