import type { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { DB_TRANSPORT_NOT_SENT, DB_TRANSPORT_OUTCOME_UNKNOWN, type LogEvent, type RpcRequest } from '../DbTransport';
const h = vi.hoisted(() => ({ worker: null as (EventEmitter & { sent: RpcRequest[] }) | null }));
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  return { Worker: class extends EventEmitter {
    sent: RpcRequest[] = [];
    readonly threadName?: string;
    constructor(_file: string, options: { name?: string }) {
      super();
      this.threadName = options.name;
      h.worker = this;
    }
    postMessage(req: RpcRequest) { this.sent.push(req); }
    async terminate() { this.emit('exit', 0); return 0; }
  } };
});
import { PluginTaskWriter } from '../../../maker-ipc/pluginTaskWriterCore.js';
import { RemoteInvokeTiming, observeRemoteInvoke } from '../../../device-link/remoteInvokeTiming.js';
import { WorkerThreadTransport } from '../WorkerThreadTransport';
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function replyToLatest(result?: unknown) {
  const worker = h.worker!;
  worker.emit('message', { id: worker.sent.at(-1)!.id, ok: true, result });
}

it.each([{ useInlineWorker: true }, { workerScriptPath: fileURLToPath(import.meta.url) }])(
  'identifies the DB thread by role without including the database path or user (%o)',
  async (options) => {
    const transport = new WorkerThreadTransport({ ...options, dbPath: '/private/tasks.db', userId: 'private-user' });
    const closing = transport.close();
    replyToLatest();
    await closing;
    expect(h.worker).toMatchObject({ threadName: 'cindy-db' });
  },
);

it.each(['reply', 'timeout', 'preSend'])('skips expired queued writes and admits fresh work on %s', async (trigger) => {
  vi.useFakeTimers({ now: 0 });
  const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1, rpcTimeoutMs: 100 });
  const first = transport.send('query');
  const preSend = vi.fn(() => { vi.setSystemTime(105); });
  const expired = transport.send('exec', {}, undefined, preSend);
  vi.advanceTimersByTime(20);
  const fresh = transport.send('queryOne');
  if (trigger === 'timeout') {
    vi.advanceTimersByTime(80);
  } else {
    vi.setSystemTime(trigger === 'reply' ? 105 : 95);
    replyToLatest('done');
  }
  expect(h.worker!.sent.map(request => request.op)).toEqual(['query', 'queryOne']);
  await expect(expired).rejects.toMatchObject({
    code: DB_TRANSPORT_NOT_SENT, message: expect.stringContaining('RPC queue timeout'),
  });
  if (trigger === 'timeout') await expect(first).rejects.toMatchObject({ code: DB_TRANSPORT_OUTCOME_UNKNOWN });
  else await expect(first).resolves.toBe('done');
  expect(preSend).toHaveBeenCalledTimes(trigger === 'preSend' ? 1 : 0);
  replyToLatest('fresh');
  await expect(fresh).resolves.toBe('fresh');
  const closing = transport.close();
  replyToLatest();
  await closing;
  expect(vi.getTimerCount()).toBe(0);
});

it('renews the queued budget after sleep even when a reply precedes the queue timer', async () => {
  vi.useFakeTimers({ now: 0 });
  const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1, rpcTimeoutMs: 100 });
  const first = transport.send('query');
  const queued = transport.send('exec');
  vi.setSystemTime(5_101);
  replyToLatest();
  await first;
  expect(h.worker!.sent.map(request => request.op)).toEqual(['query', 'exec']);
  vi.advanceTimersByTime(99);
  replyToLatest('saved');
  await expect(queued).resolves.toBe('saved');
  const closing = transport.close();
  replyToLatest();
  await closing;
  expect(vi.getTimerCount()).toBe(0);
});

it('distinguishes a timeout after dispatch from a different request expiring in the queue', async () => {
  vi.useFakeTimers({ now: 0 });
  const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1, rpcTimeoutMs: 100 });
  const sent = new RemoteInvokeTiming(undefined, 'local-db:messages:view');
  const queued = new RemoteInvokeTiming(undefined, 'maker:close-session');
  const requests = Promise.allSettled([
    sent.measure('handler', () => transport.send('query')),
    queued.measure('handler', () => transport.send('queryOne')),
  ]);
  vi.advanceTimersByTime(100);
  await expect(requests).resolves.toMatchObject([
    { status: 'rejected', reason: { code: DB_TRANSPORT_OUTCOME_UNKNOWN } },
    { status: 'rejected', reason: { code: DB_TRANSPORT_NOT_SENT } },
  ]);
  expect(sent.database).toMatchObject({ submitted: 1, dispatched: 1, timeouts: 1, queueTimeouts: 0, measured: 0 });
  expect(queued.database).toMatchObject({ submitted: 1, dispatched: 0, timeouts: 0, queueTimeouts: 1, maxQueueMs: 100 });
  expect(new RemoteInvokeTiming(undefined, 'unknown').database).toBeUndefined();
  const closing = transport.close();
  replyToLatest();
  await closing;
});

it('keeps a queued remote read attached to its own handler across an unrelated worker reply', async () => {
  vi.useFakeTimers();
  const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1 });
  const report = vi.fn();
  const timing = new RemoteInvokeTiming(undefined, 'local-db:messages:nav-index');
  const finish = observeRemoteInvoke(timing, report);
  const blocker = transport.send('rawAll', { sql: 'SECRET_BLOCKER' });
  const read = timing.measure('handler', () => transport.send('rawAll', { sql: 'SECRET_PROMPT' }));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(report.mock.calls[0]?.[0].database).toMatchObject({ submitted: 1, dispatched: 0, replies: 0 });
  replyToLatest();
  await blocker;
  expect(JSON.stringify(h.worker!.sent)).not.toContain('invokeTiming');
  const start = performance.timeOrigin + performance.now();
  await vi.advanceTimersByTimeAsync(300);
  h.worker!.emit('message', { id: h.worker!.sent.at(-1)!.id, ok: true, result: 'SECRET_RESULT',
    timing: { startedAt: start + 20, finishedAt: start + 270 } });
  await expect(read).resolves.toBe('SECRET_RESULT');
  finish();
  expect(report.mock.calls[0]?.[0].database.dispatched).toBe(0);
  expect(report.mock.calls[1]?.[0]).toMatchObject({ outcome: 'settled', database: {
    submitted: 1, dispatched: 1, replies: 1, measured: 1, queueTimeouts: 0, timeouts: 0,
    maxQueueMs: 5_000, maxWorkerWaitMs: 20, maxWorkerExecutionMs: 250, maxDeliveryMs: 30,
  } });
  expect(JSON.stringify(report.mock.calls)).not.toContain('SECRET');
  const closing = transport.close();
  replyToLatest();
  await closing;
});

it('adds where a slow message write spent its time to the existing slow record', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const transport = new WorkerThreadTransport({ useInlineWorker: true });
  const logs: LogEvent[] = [];
  transport.on('log', (event) => logs.push(event));
  const slowWrite = {
    cpuMs: 4, lockMs: 0, statementsMs: 3, commitMs: 1_497, contentChars: 13, walPages: 4_010, walCheckpointedPages: 4_010,
  };
  const write = transport.send('tx', { name: 'message.insert', args: { content: 'SECRET_PROMPT' } });
  const epoch = performance.timeOrigin;
  now = 1_500;
  h.worker!.emit('message', {
    id: h.worker!.sent[0]!.id, ok: true, result: { changes: 1 }, timing: { startedAt: epoch, finishedAt: epoch + 1_500, slowWrite },
  });
  await write;
  expect(logs).toEqual([expect.objectContaining({
    level: 'warn',
    payload: expect.objectContaining({ event: 'rpc.slow', target: 'message.insert', workerExecutionMs: 1_500, ...slowWrite }),
  })]);
  expect(JSON.stringify(logs)).not.toContain('SECRET');
  const closing = transport.close();
  replyToLatest();
  await closing;
});

it('separates transport queue, worker wait, execution and main delivery without logging private arguments', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1 });
  const logs: LogEvent[] = [];
  transport.on('log', (event) => logs.push(event));
  const sensitiveSql = "SELECT id FROM messages WHERE content = 'SECRET_LITERAL' AND created_at > 1700000000";
  const first = transport.send('rawAll', { sql: sensitiveSql, params: ['SECRET_PARAMETER'] });
  const second = transport.send('rawAll', { sql: sensitiveSql });
  const epoch = performance.timeOrigin;
  now = 400;
  h.worker!.emit('message', { id: h.worker!.sent[0]!.id, ok: true, result: [], timing: { startedAt: epoch + 100, finishedAt: epoch + 300 } });
  await first;
  expect(h.worker!.sent).toHaveLength(2);
  now = 600;
  h.worker!.emit('message', { id: h.worker!.sent[1]!.id, ok: false, error: { code: 'TEST', message: 'SECRET_ERROR' },
    timing: { startedAt: epoch + 450, finishedAt: epoch + 550 } });
  await expect(second).rejects.toThrow('SECRET_ERROR');
  expect(logs.map((e) => e.payload)).toEqual([
    expect.objectContaining({ totalMs: 400, queueMs: 0, workerWaitMs: 100, workerExecutionMs: 200, deliveryMs: 100, target: 'SELECT id FROM messages WHERE content = ? AND created_at > ?' }),
    expect.objectContaining({ totalMs: 600, queueMs: 400, workerWaitMs: 50, workerExecutionMs: 100, deliveryMs: 50, ok: false, target: 'SELECT id FROM messages WHERE content = ? AND created_at > ?' }),
  ]);
  expect(JSON.stringify(logs)).not.toContain('SECRET');
  transport.on('log', () => { throw new Error('broken debug sink'); });
  const third = transport.send('rawAll', {});
  now = 900;
  expect(() => replyToLatest([])).not.toThrow();
  await expect(third).resolves.toEqual([]);
  const closing = transport.close();
  replyToLatest();
  await closing;
});

it.each(['retiring', 'expired', 'sent'] as const)('distinguishes %s permission RPCs at the real dispatch boundary', async state => {
  vi.useFakeTimers({ now: 0 });
  const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1, rpcTimeoutMs: 100 });
  const writer = new PluginTaskWriter();
  const leave = writer.enter();
  const first = transport.send('query');
  const grant = writer.persistPermission(writer.assertOpen, check =>
    transport.send('tx', { name: 'bots.persistSessionPermission' }, undefined, check)).finally(leave);
  expect(h.worker!.sent.map(request => request.op)).toEqual(['query']);
  if (state === 'retiring') void writer.retire();
  if (state === 'expired') vi.setSystemTime(101);
  replyToLatest('ready');
  await first;
  const code = state === 'retiring' ? 'PERMISSION_DENIED'
    : state === 'expired' ? DB_TRANSPORT_NOT_SENT : DB_TRANSPORT_OUTCOME_UNKNOWN;
  const rejected = expect(grant).rejects.toMatchObject({ code });
  if (state === 'sent') vi.advanceTimersByTime(100);
  await rejected;
  expect(h.worker!.sent.map(request => request.op)).toEqual(state === 'sent' ? ['query', 'tx'] : ['query']);
  if (state === 'sent') await expect(writer.retire()).rejects.toThrow('HANDOVER_UNVERIFIED');
  else await expect(writer.retire()).resolves.toBeUndefined();
  const closing = transport.close();
  replyToLatest();
  await closing;
  expect(vi.getTimerCount()).toBe(0);
});
