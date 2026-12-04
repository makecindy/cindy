import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { WebContents } from 'electron';
import { beginNativeTrace, sampleCurrentDatabaseWorker } from '../capture';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current';
import type { DbClient } from '../../localDb/client/DbClient';
import { unknownWorkerResources, type WorkerResourceObservation } from '../../localDb/client/workerResources';
import { projectDatabaseWorkerSample, buildTraceCoverage, type TraceReport, type TraceSample } from '../report';
import { PerformanceTraceController } from '../controller';

// Unit regression: real beginNativeTrace previously stopped all evidence at 95% buffer.
// Controller tests inject the capture and cannot exercise this failure. This separate
// environment mocks Electron/inspector, uses fake time and bounded OS-temp files.
// Observable contract: save early Chromium evidence, retain later resource samples,
// report its coverage, and discard early files on owner invalidation.
const native = vi.hoisted(() => ({
  stop: vi.fn(), usage: vi.fn(), post: vi.fn(), metrics: vi.fn(() => [] as unknown[]),
}));
vi.mock('electron', () => ({
  app: { getAppMetrics: native.metrics, getAppPath: () => '/test' },
  BrowserWindow: { fromWebContents: () => null },
  contentTracing: { startRecording: async () => {}, stopRecording: native.stop, getTraceBufferUsage: native.usage },
}));
vi.mock('node:inspector', () => ({ Session: class {
  connect() {} disconnect() {}
  post(method: string, _params: unknown, callback: (error: null, value: unknown) => void) {
    native.post(method); callback(null, { profile: { nodes: [], startTime: 0, endTime: 5000, samples: [], timeDeltas: [] } });
  }
} }));
afterEach(() => { clearCurrentDbClient(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); native.metrics.mockReset(); native.metrics.mockReturnValue([]); });
async function writeChromiumFixture(file: string) {
  await writeFile(file, '{"traceEvents":[]}');
  return file;
}
describe('native capture coverage', () => {
  it.each([false, true])('keeps sampling after Chromium fills and handles discard=%s', async discard => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-native-trace-'));
    native.stop.mockImplementation(writeChromiumFixture);
    native.usage.mockResolvedValue({ percentage: 0.99 });
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
    vi.useFakeTimers();
    const source = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      debugger: { isAttached: () => false, attach: () => {}, detach: () => {}, sendCommand: async () => ({ profile: { nodes: [], startTime: 0, endTime: 5000 } }) },
    });
    const onStop = vi.fn(async () => {}), onSample = vi.fn();
    let current = true;
    const capture = await beginNativeTrace({ dir, source: source as unknown as WebContents,
      startedAt: Date.now(), isCurrent: () => current, onSample, onEvent: () => {}, onStop });
    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(onStop).not.toHaveBeenCalled();
      expect(onSample).toHaveBeenCalledTimes(3);
      expect(native.post.mock.calls.flat()).not.toContain('Profiler.stop');
      current = !discard;
      const result = await capture.stop({ discard });
      expect(result.chromium).toMatchObject({ stopReason: 'buffer-full', durationMs: 1000, bufferUsage: 0.99 });
      expect(result.partial).toBe(true);
      expect(result.chromium?.exportStatus).toBe(discard ? 'discarded' : 'published');
      expect(native.stop).toHaveBeenCalledTimes(1);
      if (discard) await expect(readFile(path.join(dir, 'chromium-trace.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(JSON.parse(await readFile(path.join(dir, 'chromium-trace.json'), 'utf8'))).toEqual({ traceEvents: [] });
    } finally { await capture.stop({ discard: true }); await rm(dir, { recursive: true, force: true }); }
  });
});

// Main-only resources: same user/client object can be re-registered at a newer epoch.
// Public capture entry must suppress stale getter results and late writes after stop (unit, fake time).

it('rejects account epoch ABA and live worker identity changes', async () => {
  let finish!: (value: WorkerResourceObservation) => void;
  const client = { sampleWorkerResources: () => new Promise<WorkerResourceObservation>(resolve => { finish = resolve; }) } as unknown as DbClient;
  setCurrentDbClient(client, 'PRIVATE_OWNER');
  const reading = sampleCurrentDatabaseWorker();
  setCurrentDbClient(client, 'PRIVATE_OWNER');
  finish({ data: { ...unknownWorkerResources('no-worker'), status: 'available', cpuUserMicros: 99 }, isCurrent: () => true });
  const result = await reading;
  expect(result.isCurrent()).toBe(false);
  expect(result.sample).toMatchObject({ reason: 'stale', cpuUserMicros: null, clientEpoch: null });
  expect(JSON.stringify(result.sample)).not.toContain('PRIVATE');
});
it('projects only anonymous numbers/states, never userId/path/SQL or live handles', () => {
  const value = projectDatabaseWorkerSample({ ...unknownWorkerResources('failed'),
    userId: 'PRIVATE', path: 'PRIVATE', sql: 'PRIVATE', worker: { secret: 'PRIVATE' },
    workingSetBytes: 1234, cpuUserMicros: NaN, threadId: Infinity });
  expect(JSON.stringify(value)).not.toContain('PRIVATE');
  expect(value).toMatchObject({ workingSetBytes: null, cpuUserMicros: null, threadId: null });
});
it('does not publish a pending resource result after stop', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-worker-stop-'));
  native.stop.mockImplementation(writeChromiumFixture); native.usage.mockResolvedValue({ percentage: 0.1 });
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined); vi.useFakeTimers();
  let finish!: (value: WorkerResourceObservation) => void;
  setCurrentDbClient({ sampleWorkerResources: () => new Promise<WorkerResourceObservation>(resolve => { finish = resolve; }) } as unknown as DbClient, 'PRIVATE');
  const source = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    debugger: { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({ profile: { nodes: [], startTime: 0, endTime: 1 } }) } });
  const onSample = vi.fn();
  const capture = await beginNativeTrace({ dir, source: source as unknown as WebContents, startedAt: Date.now(),
    isCurrent: () => true, onSample, onEvent() {}, onStop: async () => {} });
  try {
    await vi.advanceTimersByTimeAsync(1000); expect(onSample).not.toHaveBeenCalled();
    await capture.stop();
    finish({ data: unknownWorkerResources('unsupported'), isCurrent: () => true });
    await vi.advanceTimersByTimeAsync(300); expect(onSample).not.toHaveBeenCalled();
  } finally { await capture.stop({ discard: true }); await rm(dir, { recursive: true, force: true }); }
});

it('publishes current numeric metrics but refuses a switched epoch at delivery', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-worker-epoch-'));
  native.stop.mockImplementation(writeChromiumFixture); native.usage.mockResolvedValue({ percentage: 0.1 });
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined); vi.useFakeTimers();
  const data: WorkerResourceObservation['data'] & { userId: string } = { ...unknownWorkerResources('no-worker'), status: 'available', reason: 'none',
    threadId: 7, cpuState: 'available', cpuUserMicros: 20, cpuSystemMicros: 10,
    heapState: 'available', heapUsedBytes: 100, heapTotalBytes: 200, userId: 'PRIVATE' };
  const getter = vi.fn(async (): Promise<WorkerResourceObservation> => ({ data, isCurrent: () => true }));
  const client = { sampleWorkerResources: getter } as unknown as DbClient;
  setCurrentDbClient(client, 'PRIVATE');
  const source = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    debugger: { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({ profile: { nodes: [], startTime: 0, endTime: 1 } }) } });
  const onSample = vi.fn();
  const capture = await beginNativeTrace({ dir, source: source as unknown as WebContents, startedAt: Date.now(),
    isCurrent: () => true, onSample, onEvent() {}, onStop: async () => {} });
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(onSample.mock.calls[0][0].databaseWorker).toMatchObject({ status: 'available', cpuUserMicros: 20, workingSetBytes: null, cpuAttribution: 'observed-thread-including-sampling' });
    expect(JSON.stringify(onSample.mock.calls)).not.toContain('PRIVATE');
    let finish!: (value: WorkerResourceObservation) => void;
    getter.mockImplementationOnce(() => new Promise<WorkerResourceObservation>(resolve => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(1000);
    setCurrentDbClient(client, 'PRIVATE');
    finish({ data, isCurrent: () => true });
    await vi.advanceTimersByTimeAsync(0);
    expect(onSample.mock.calls.at(-1)![0].databaseWorker).toMatchObject({ reason: 'stale', threadId: null, cpuUserMicros: null });
  } finally { await capture.stop({ discard: true }); await rm(dir, { recursive: true, force: true }); }
});
it('keeps absent and legacy client resource interfaces explicitly unknown', async () => {
  clearCurrentDbClient();
  expect((await sampleCurrentDatabaseWorker()).sample).toMatchObject({ status: 'unknown', reason: 'no-worker', cpuUserMicros: null });
  setCurrentDbClient({} as unknown as DbClient, 'PRIVATE');
  expect((await sampleCurrentDatabaseWorker()).sample).toMatchObject({ status: 'unknown', reason: 'unsupported', threadId: null, heapUsedBytes: null });
});
it('distinguishes a Worker observation deadline from a failed getter without leaking errors', async () => {
  vi.useFakeTimers();
  setCurrentDbClient({ sampleWorkerResources: () => new Promise<WorkerResourceObservation>(() => {}) } as unknown as DbClient, 'PRIVATE');
  const pending = sampleCurrentDatabaseWorker();
  await vi.advanceTimersByTimeAsync(251);
  const timeout = await pending;
  expect(timeout.sample).toMatchObject({ status: 'unknown', reason: 'timeout', cpuState: 'timeout', heapState: 'timeout', cpuUserMicros: null, heapUsedBytes: null });
  expect(timeout.isCurrent()).toBe(true);
  setCurrentDbClient({ sampleWorkerResources: async () => { throw Error('PRIVATE_PATH_SQL'); } } as unknown as DbClient, 'PRIVATE');
  const failure = await sampleCurrentDatabaseWorker();
  expect(failure.sample.reason).toBe('failed');
  expect(JSON.stringify([timeout.sample, failure.sample])).not.toContain('PRIVATE');
});

// Unit: a healthy point must survive one failed tick, and overflow/busy ticks cannot claim complete coverage.
it.each(['failure', 'overflow', 'busy'] as const)('retains successful resource points and reports %s as partial', async kind => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-resource-gap-'));
  native.stop.mockImplementation(writeChromiumFixture); native.usage.mockResolvedValue({ percentage: 0.1 });
  native.metrics.mockReturnValue([{ pid: 10, type: 'Browser', cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: 100 } }]);
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined); vi.useFakeTimers();
  const source = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    debugger: { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({ profile: { nodes: [], startTime: 0, endTime: 1 } }) } });
  const samples: TraceSample[] = [];
  const startedAt = Date.now();
  const capture = await beginNativeTrace({ dir, source: source as unknown as WebContents, startedAt,
    isCurrent: () => true, onSample: sample => samples.push(sample), onEvent() {}, onStop: async () => {} });
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(samples[0].processes[0].pid).toBe(10);
    if (kind === 'failure') native.metrics.mockImplementationOnce(() => { throw Error('PRIVATE'); });
    if (kind === 'overflow') native.metrics.mockReturnValue(Array.from({ length: 67 }, (_, i) => ({ pid: i + 1, type: 'Utility', cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 1 } })));
    if (kind === 'busy') {
      let finish!: (value: WorkerResourceObservation) => void;
      setCurrentDbClient({ sampleWorkerResources: () => new Promise<WorkerResourceObservation>(resolve => { finish = resolve; }) } as unknown as DbClient, 'PRIVATE');
      await vi.advanceTimersByTimeAsync(1000);
      // Simulate a delayed event loop: the next tick runs before the timeout continuation settles.
      vi.advanceTimersByTime(1000);
      finish({ data: unknownWorkerResources('unsupported'), isCurrent: () => true });
      await vi.advanceTimersByTimeAsync(0);
    } else await vi.advanceTimersByTimeAsync(1000);
    const result = await capture.stop(); expect(result.partial).toBe(true);
    const coverage = buildTraceCoverage({ mode: 'performance', startedAt, samples, profiles: [] } as unknown as TraceReport);
    expect(coverage.resources.status).toBe('partial');
    if (kind === 'failure') expect(coverage.resources).toMatchObject({ failedSamples: 1, reason: 'resource-sampling-failed' });
    if (kind === 'overflow') {
      expect(samples[1].processes).toHaveLength(64);
      expect(coverage.resources).toMatchObject({ droppedProcesses: 3, reason: 'process-limit' });
    }
    if (kind === 'busy') expect(coverage.resources.skippedSamples).toBe(1);
    expect(JSON.stringify(samples)).not.toContain('PRIVATE');
  } finally { await capture.stop({ discard: true }); await rm(dir, { recursive: true, force: true }); }
});

// Integration unit: real controller enters saving before native stop; terminal receipts must survive that order.
it.each(['pending-at-stop', 'all-failed'] as const)('saves truthful resource coverage through controller for %s', async kind => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-resource-controller-'));
  native.stop.mockImplementation(writeChromiumFixture); native.usage.mockResolvedValue({ percentage: 0.1 });
  native.metrics.mockReturnValue([{ pid: 10, type: 'Browser', cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: 100 } }]);
  if (kind === 'all-failed') native.metrics.mockImplementation(() => { throw Error('PRIVATE'); });
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined); vi.useFakeTimers();
  const source = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    debugger: { isAttached: () => false, attach() {}, detach() {}, sendCommand: async () => ({ profile: { nodes: [], startTime: 0, endTime: 1 } }) } });
  const reports: TraceReport[] = []; let stoppingPhase: string | undefined;
  let controller: PerformanceTraceController;
  controller = new PerformanceTraceController({ now: Date.now, owner: () => 'synthetic:1', reportId: () => 'ABCD-EFGH',
    environment: () => ({ appVersion: 'test', platform: 'win32', arch: 'x64' }),
    begin: async (_id, startedAt, isCurrent) => {
      const capture = await beginNativeTrace({ dir, source: source as unknown as WebContents, startedAt, isCurrent,
        onSample: sample => controller.sample(sample), onEvent: () => {}, onStop: async () => {} });
      return { stop: options => { stoppingPhase = controller.snapshot().phase; return capture.stop(options); } };
    }, save: async report => { reports.push(structuredClone(report)); }, upload: async () => {}, reveal: async () => {}, changed: () => {},
  });
  let finish: ((value: WorkerResourceObservation) => void) | undefined;
  try {
    await controller.start(); await vi.advanceTimersByTimeAsync(1000);
    if (kind === 'pending-at-stop') setCurrentDbClient({ sampleWorkerResources: () => new Promise<WorkerResourceObservation>(resolve => { finish = resolve; }) } as unknown as DbClient, 'PRIVATE');
    await vi.advanceTimersByTimeAsync(1000); await controller.stop();
    expect(stoppingPhase).toBe('saving'); expect(reports).toHaveLength(1);
    const report = reports[0]; expect(report.partial).toBe(true);
    if (kind === 'pending-at-stop') {
      expect(report.samples).toHaveLength(1); expect(report.samples[0].processes[0].pid).toBe(10);
      expect(report.resourceCapture).toMatchObject({ attempted: 2, sampled: 1, inFlightAtStop: 1, failed: 0 });
      expect(report.coverage?.resources).toMatchObject({ status: 'partial', reason: 'in-flight-at-stop', sampledPoints: 1, inFlightAtStop: 1 });
      finish!({ data: unknownWorkerResources('unsupported'), isCurrent: () => true }); await vi.advanceTimersByTimeAsync(300);
      expect(reports[0].samples).toHaveLength(1); expect(reports).toHaveLength(1);
    } else {
      expect(report.resourceCapture).toMatchObject({ attempted: 2, sampled: 0, failed: 2 });
      expect(report.coverage?.resources).toMatchObject({ status: 'unavailable', reason: 'resource-sampling-failed', failedSamples: 2, sampledPoints: 0 });
    }
    expect(JSON.stringify(report)).not.toContain('PRIVATE');
  } finally { await controller.close(); await rm(dir, { recursive: true, force: true }); }
});
