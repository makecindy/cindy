import { withDbCollection, noteDbSnapshot } from '../../collection';
import type { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { LogEvent, RpcRequest } from '../DbTransport';
const h = vi.hoisted(() => ({ worker: null as (EventEmitter & { sent: RpcRequest[] }) | null,
  onPost: undefined as (() => void) | undefined }));
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  return { Worker: class extends EventEmitter {
    sent: RpcRequest[] = [];
    constructor() { super(); h.worker = this; }
    postMessage(req: RpcRequest) { h.onPost?.(); this.sent.push(req); }
    async terminate() { return 0; }
  } };
});
import { WorkerThreadTransport } from '../WorkerThreadTransport';
import { setCollectionSink } from '../../../performance-trace/collection-context';
import type { PerformanceObservation } from '@cindy/maker-shared/performance-observation';
afterEach(() => { h.onPost = undefined; setCollectionSink(undefined); vi.restoreAllMocks(); });

// Unit / real transport entry: old instrumentation omitted request send cost.
// An opaque request must be sent exactly once, without walking its args
// or manufacturing physical bytes/pure encoder duration from the API interval.
it('records request and response postMessage intervals separately without inspecting payloads', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  h.onPost = () => { now += 3; };
  const transport = new WorkerThreadTransport({ useInlineWorker: true });
  const observations: PerformanceObservation[] = [];
  setCollectionSink(event => observations.push(event));
  const payload = { get privateValue() { throw new Error('observer inspected private payload'); } };
  const task = transport.send('rawAll', payload);
  expect(h.worker!.sent).toHaveLength(1);
  expect(h.worker!.sent[0].args).toBe(payload);
  h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: true, result: [] });
  h.worker!.emit('message', { event: 'rpc-transfer', payload: { id: h.worker!.sent[0].id, durationMs: 2, origin: performance.timeOrigin } });
  await task;
  const posts = observations.filter(e => e.eventName === 'db.encode');
  expect(posts.map(e => [e.attributes?.direction, e.measurements.find(m => m.name === 'postMessageSyncMs')?.value]))
    .toEqual([['request', 3], ['response', 2]]);
  expect(posts[0].operationId).toBe(posts[1].operationId);
  expect(posts[0].measurements.some(m => m.name === 'structuredCloneAndEnqueue')).toBe(false);
  expect(posts[1].measurements.find(m => m.name === 'structuredCloneAndEnqueue')?.value).toBe(2);
  expect(observations.find(e => e.eventName === 'db.stages')?.measurements.find(m => m.name === 'encode')?.value).toBeNull();
  const closing = transport.close();
  h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: true, result: undefined });
  await closing;
});
it('separates transport queue, worker wait, execution and main delivery without logging private arguments', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => BigInt(now * 1e6));
  const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1 });
  const observations: PerformanceObservation[] = [];
  setCollectionSink(event => observations.push(event));
  const logs: LogEvent[] = [];
  transport.on('log', (event) => logs.push(event));
  const first = withDbCollection('messages.view', {before:'SECRET_CURSOR'}, 'db:1000000000000:1', () => { noteDbSnapshot('SECRET_SNAPSHOT'); return transport.send('rawAll', { sql: 'SECRET_SQL', params: ['SECRET_PARAMETER'] }); });
  const second = transport.send('rawAll', { sql: 'SECRET_SQL' });
  const epoch = performance.timeOrigin;
  now = 400;
  h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: true, result: [], timing: { startedAt: epoch + 100, finishedAt: epoch + 300,
    monotonic: { pid: process.pid, startedNs: '100000000', finishedNs: '300000000' } } });
  h.worker!.emit('message', {event:'rpc-transfer',payload:{id:h.worker!.sent[0].id,durationMs:2,origin:epoch}});
  await first;
  expect(observations.find(e=>e.eventName==='db.enqueue')?.attributes).toMatchObject({logicalQuery:'messages.view',logicalOperationId:'db:1000000000000:1'});
  expect(observations.find(e=>e.eventName==='db.encode' && e.attributes?.direction === 'response')?.measurements[0].value).toBe(2);
  expect(h.worker!.sent).toHaveLength(2);
  now = 600;
  h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: false, error: { code: 'TEST', message: 'SECRET_ERROR' },
    timing: { startedAt: epoch + 450, finishedAt: epoch + 550,
      monotonic: { pid: process.pid, startedNs: '450000000', finishedNs: '550000000' } } });
  await expect(second).rejects.toThrow('SECRET_ERROR');
  expect(logs.map((e) => e.payload)).toEqual([
    expect.objectContaining({ totalMs: 400, queueMs: 0, workerWaitMs: 100, workerExecutionMs: 200, deliveryMs: 100 }),
    expect.objectContaining({ totalMs: 600, queueMs: 400, workerWaitMs: 50, workerExecutionMs: 100, deliveryMs: 50, ok: false }),
  ]);
  expect(JSON.stringify(logs)).not.toContain('SECRET');
  expect(JSON.stringify(observations)).not.toContain('SECRET');
  const stages = observations.filter(e => e.eventName === 'db.stages');
  expect(stages[1].measurements.find(m => m.name === 'queue')?.value).toBe(400);
  expect(stages[1].measurements.find(m => m.name === 'workerExecution')?.value).toBe(100);
  expect(stages[1].measurements.find(m => m.name === 'delivery')?.value).toBe(50);
  expect(stages[1].measurements.find(m => m.name === 'workerWait')?.value).toBe(50);
  expect(stages[1].attributes?.clockCalibration).toBe('same-process-hrtime');
  expect(new Set(observations.filter(e=>e.eventName==='db.enqueue').slice(0, 2).map(e => e.operationId)).size).toBe(2);
  transport.on('log', () => { throw new Error('broken debug sink'); });
  const third = transport.send('rawAll', {});
  now = 900;
  expect(() => h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: true, result: [] })).not.toThrow();
  await expect(third).resolves.toEqual([]);
  const closing = transport.close();
  h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: true, result: undefined });
  await closing;
});

// Production transport regression: old epoch subtraction can manufacture delivery
// values from unrelated clocks. Unit tier uses fake worker messages, no real wait.
it('keeps legacy, foreign, reversed and malformed worker clocks unknown while settling RPCs', async () => {
  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => BigInt(now * 1e6));
  const transport = new WorkerThreadTransport({ useInlineWorker: true });
  const observations: PerformanceObservation[] = [];
  setCollectionSink(event => observations.push(event));
  const clocks = [undefined,
    { pid: process.pid + 1, startedNs: '110000000', finishedNs: '120000000' },
    { pid: process.pid, startedNs: '120000000', finishedNs: '110000000' },
    { pid: process.pid, startedNs: 'SECRET', finishedNs: '120000000' },
    { pid: process.pid, startedNs: '110000000', finishedNs: '999999999999999999' },
  ];
  for (const monotonic of clocks) {
    now = 100;
    const result = transport.send('rawAll', {});
    const id = h.worker!.sent.at(-1)!.id;
    now = 500;
    h.worker!.emit('message', { id, ok: true, result: [], timing: { startedAt: 1, finishedAt: 2, monotonic } });
    await expect(result).resolves.toEqual([]);
  }
  const stages = observations.filter(event => event.eventName === 'db.stages');
  expect(stages).toHaveLength(clocks.length);
  for (const stage of stages) {
    expect(stage.measurements.find(m => m.name === 'delivery')).toMatchObject({ value: null,
      missingReason: 'worker-monotonic-clock-unavailable-or-invalid' });
  }
  expect(JSON.stringify(observations)).not.toContain('SECRET');
  const closing = transport.close();
  h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: true, result: undefined });
  await closing;
});
