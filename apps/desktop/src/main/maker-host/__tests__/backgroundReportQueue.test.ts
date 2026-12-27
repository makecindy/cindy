import { access } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { HostTerminalService } from '../../terminal/hostTerminalService.js';
import { inlineDeliveryId, notePersistedJobResult } from '../backgroundCommandReceipts.js';
import { createBackgroundReportQueue } from '../backgroundReportQueue.js';
import type { BackgroundCommandReportRequest } from '../background-commands.js';
import { buildService, createTestLogDir, removeTestLogDir } from './backgroundCommandsTestHarness.js';

function boundary() {
  let idle: (sessionId: string) => void = () => {};
  const busy = new Set<string>();
  return {
    busy: (sessionId: string) => busy.has(sessionId),
    ready: vi.fn(async (sessionId: string) => !busy.has(sessionId)),
    onIdle(observer: (sessionId: string) => void) {
      idle = observer;
      return () => { idle = () => {}; };
    },
    block(sessionId: string) { busy.add(sessionId); },
    release(sessionId: string) { busy.delete(sessionId); idle(sessionId); },
  };
}

it('removes only committed final reads from the idle wake and persists each remaining receipt', async () => {
  const cwd = await createTestLogDir();
  const sessionId = 'busy';
  const delivery = boundary();
  delivery.block(sessionId);
  const enqueue = vi.fn(async (req: BackgroundCommandReportRequest) => {
    req.assertDispatchCurrent?.();
    req.onSnapshotPersisted?.();
    return { clientId: req.origin.scheduleId };
  });
  const service = buildService(enqueue, cwd, { startGraceMs: 0, reportDelivery: delivery });
  const terminal = new HostTerminalService();
  const scope = { key: sessionId, revision: '1', defaultCwd: cwd, environment: process.env, assertCurrent() {} };
  try {
    const jobs = await Promise.all([0, 1, 0].map(code => terminal.start(scope, {
      mode: 'job', sessionId, sessionInstanceId: 'one', startJob: service.start,
      program: { command: process.execPath, args: ['-e', `process.stdout.write('x'.repeat(75000), () => process.exit(${code}))`] },
    })));
    await vi.waitFor(() => {
      expect(service.getStatusSnapshot().pendingReports).toHaveLength(3);
      expect(delivery.ready).toHaveBeenCalled();
    }, { timeout: 15_000 });
    const [read, failed, succeeded] = jobs;
    const partial = terminal.read(scope, read.id);
    expect(partial.hasMore).toBe(true);
    expect(partial).not.toHaveProperty('deliveryId');
    expect(terminal.read(scope, read.id, partial.cursor, 'old')).not.toHaveProperty('deliveryId');
    const final = terminal.read(scope, read.id, partial.cursor, read.generation);
    expect(final).toMatchObject({ hasMore: false, deliveryId: 'bgcmd:' + read.id, exit: { code: 0 } });
    const content = JSON.stringify({ ok: true, scope: 'local', ...final });
    notePersistedJobResult({ sessionId: 'other', role: 'tool_result', content });
    expect(service.getStatusSnapshot().pendingReports).toHaveLength(3);
    notePersistedJobResult({ sessionId, role: 'tool_result', content });
    expect(service.getStatusSnapshot().pendingReports).toHaveLength(2);
    expect(enqueue).not.toHaveBeenCalled();
    delivery.release(sessionId);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    const [report] = enqueue.mock.calls[0];
    expect([report.clientId, ...report.mergedDeliveryClientIds!].sort()).toEqual([failed, succeeded].map(job => 'bgcmd:' + job.id).sort());
    expect(report.text).not.toContain(read.id);
    expect(report.text).toContain('exit 1');
    expect(report.text).toContain('exit 0');
    expect(report.text).not.toContain('xxxxx');
    expect(service.getStatusSnapshot().pendingReports).toEqual([]);
    for (const job of jobs) await vi.waitFor(() => expect(access(job.logPath + '.meta.json')).rejects.toThrow());
  } finally {
    await service.dispose();
    await removeTestLogDir(cwd);
  }
}, 30_000);

function request(sessionId: string, clientId: string): BackgroundCommandReportRequest {
  return { sessionId, clientId, origin: { kind: 'scheduler', scheduleId: clientId, scheduleName: '后台命令' },
    text: clientId, persistedContent: clientId, onAccepted() {}, onAcceptedCommit: vi.fn(), onDiscarded: vi.fn() };
}

it('ignores receipt-shaped log output and incomplete or mismatched reads', () => {
  const deliveryId = 'bgcmd:bg-read';
  const result = { deliveryId, generation: 'bg-read', exit: { code: 1 }, hasMore: false, resetRequired: false };
  expect(inlineDeliveryId({ content: [{ type: 'text', text: JSON.stringify(result) }] })).toBe(deliveryId);
  const failure = { ok: false, data: { job: { id: 'bg-read', generation: 'bg-read', deliveryId } } };
  expect(inlineDeliveryId(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(failure) }] }))).toBe(deliveryId);
  expect(inlineDeliveryId({ chunks: [{ data: JSON.stringify(result) }] })).toBeUndefined();
  for (const partial of [{ exit: null }, { hasMore: true }, { resetRequired: true }, { generation: 'bg-old' }]) {
    expect(inlineDeliveryId({ ...result, ...partial })).toBeUndefined();
  }
});

it('wakes once for twenty unread results and never wakes for an entirely consumed group', async () => {
  vi.useFakeTimers();
  const delivery = boundary();
  const enqueue = vi.fn(async (req: BackgroundCommandReportRequest) => ({ clientId: req.origin.scheduleId }));
  const queue = createBackgroundReportQueue(delivery, enqueue);
  try {
    const results = [];
    for (const session of ['read', 'unread']) {
      delivery.block(session);
      for (let i = 0; i < 20; i++) results.push(queue.retain(request(session, session + i)));
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(enqueue).not.toHaveBeenCalled();
    for (let i = 0; i < 20; i++) queue.consume('read', 'read' + i);
    delivery.release('read');
    delivery.release('unread');
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(results);
    expect(enqueue).toHaveBeenCalledOnce();
    const [report] = enqueue.mock.calls[0];
    expect(report.sessionId).toBe('unread');
    expect(report.mergedDeliveryClientIds).toHaveLength(19);
  } finally {
    queue.close();
    vi.useRealTimers();
  }
});

it('keeps sessions separate and rechecks consumption at the last admission boundary', async () => {
  vi.useFakeTimers();
  const delivery = boundary();
  delivery.block('a');
  const sent: BackgroundCommandReportRequest[] = [];
  const queue = createBackgroundReportQueue(delivery, async req => {
    if (req.sessionId === 'a') queue.consume('a', 'read');
    req.assertDispatchCurrent?.();
    sent.push(req);
    await req.onAcceptedCommit?.();
    return { clientId: req.origin.scheduleId };
  });
  try {
    const requests = [request('a', 'read'), request('a', 'one'), request('a', 'two'), request('b', 'three')];
    const results = requests.map(req => queue.retain(req));
    await vi.advanceTimersByTimeAsync(50);
    expect(sent.map(req => req.text)).toEqual(['three']);
    delivery.release('a');
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(results);
    expect(sent.map(req => req.text)).toEqual(['three', 'one\ntwo']);
    expect(requests[0].onAcceptedCommit).not.toHaveBeenCalled();
    for (const req of requests.slice(1)) expect(req.onAcceptedCommit).toHaveBeenCalledOnce();
  } finally {
    queue.close();
    vi.useRealTimers();
  }
});
