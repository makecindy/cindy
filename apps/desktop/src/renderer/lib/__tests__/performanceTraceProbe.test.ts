// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { beginComposerSubmitTrace, installPerformanceTraceProbe } from '../performanceTraceProbe';
import { createSendRoundtripProbe } from '../../../preload/performanceTraceSend';
import type { PerformanceTraceState } from '../../../shared/performanceTrace';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { noteReplyStreamBatchApplied, noteReplyStreamDeltaIngress, noteReplyTextIngress,
  pendingReplyCommitIds, reportReplyRowsCommittedInViewport } from '../replyReceiptProbe';
import type { PerformanceReplyReceipt } from '../../../shared/performanceReplyReceipt';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// Test value: production live ingress must not call a DOM receipt for a virtualized
// placeholder or a row outside the viewport; owner changes must discard pending work.
it('reports the first committed reply row only after it enters the viewport', () => {
  const receipts = vi.fn((_receipt: PerformanceReplyReceipt) => true);
  const previous = window.electronAPI;
  window.electronAPI = { performanceTrace: { replyReceipt: receipts } } as unknown as Window['electronAPI'];
  setDataOwnerGeneration('receipt-test-owner', 100);
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  try {
    noteReplyTextIngress('session', 'message');
    noteReplyTextIngress('session', 'message');
    expect(receipts).toHaveBeenCalledTimes(1);
    const root = document.createElement('div');
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 500,
      width: 500, height: 500 } as DOMRect);
    const row = document.createElement('div');
    row.dataset.messageClientId = 'message';
    row.setAttribute('data-message-placeholder', '');
    row.getBoundingClientRect = () => ({ left: 0, top: 600, right: 200, bottom: 650,
      width: 200, height: 50 } as DOMRect);
    root.append(row);
    reportReplyRowsCommittedInViewport('session', root);
    expect(receipts).toHaveBeenCalledTimes(1);
    row.removeAttribute('data-message-placeholder');
    reportReplyRowsCommittedInViewport('session', root);
    expect(receipts).toHaveBeenCalledTimes(1);
    row.getBoundingClientRect = () => ({ left: 0, top: 100, right: 200, bottom: 150,
      width: 200, height: 50 } as DOMRect);
    reportReplyRowsCommittedInViewport('session', root);
    expect(receipts).toHaveBeenCalledTimes(2);
    expect(receipts.mock.calls[1][0]).toMatchObject({ stage: 'dom-commit', sessionId: 'session', persistId: 'message' });
    reportReplyRowsCommittedInViewport('session', root);
    expect(receipts).toHaveBeenCalledTimes(2);
    noteReplyTextIngress('session', 'another-message');
    setDataOwnerGeneration('another-owner', 101);
    reportReplyRowsCommittedInViewport('session', root);
    expect(receipts).toHaveBeenCalledTimes(3);
  } finally {
    window.electronAPI = previous;
    setDataOwnerGeneration(null, 0);
  }
});
it('clears receipt dedupe and stale DOM work across recording epochs', () => {
  const receipts = vi.fn((_receipt: PerformanceReplyReceipt) => true);
  const previous = window.electronAPI;
  let recordingId: string | null = 'report-one';
  window.electronAPI = { performanceTrace: {
    replyReceipt: receipts, replyReceiptRecordingId: () => recordingId,
  } } as unknown as Window['electronAPI'];
  setDataOwnerGeneration('receipt-epoch-owner', 102);
  try {
    noteReplyTextIngress('session', 'message');
    expect(receipts).toHaveBeenCalledTimes(1);
    recordingId = null;
    expect(pendingReplyCommitIds('session')).toEqual([]);
    noteReplyTextIngress('session', 'message');
    expect(receipts).toHaveBeenCalledTimes(1);
    recordingId = 'report-two';
    noteReplyTextIngress('session', 'message');
    expect(receipts).toHaveBeenCalledTimes(2);
    expect(receipts.mock.calls.map(([receipt]) => receipt.stage)).toEqual(['ingress', 'ingress']);
  } finally {
    window.electronAPI = previous;
    setDataOwnerGeneration(null, 0);
  }
});
it('reports coalesced real-delta counts only after the message row commits in the viewport', () => {
  const events = vi.fn();
  const previous = window.electronAPI;
  let recordingId: string | null = 'stream-report';
  window.electronAPI = { performanceTrace: {
    events, replyReceiptRecordingId: () => recordingId,
  } } as unknown as Window['electronAPI'];
  setDataOwnerGeneration('stream-owner', 103);
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const root = document.createElement('div');
  root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 500,
    width: 500, height: 500 } as DOMRect);
  const row = document.createElement('div');
  row.dataset.messageClientId = 'stream-message';
  row.getBoundingClientRect = () => ({ left: 0, top: 600, right: 200, bottom: 650,
    width: 200, height: 50 } as DOMRect);
  root.append(row);
  try {
    noteReplyStreamDeltaIngress('session', 'stream-message');
    noteReplyStreamDeltaIngress('session', 'stream-message');
    noteReplyStreamBatchApplied('session', 'stream-message');
    noteReplyStreamDeltaIngress('session', 'stream-message');
    noteReplyStreamBatchApplied('session', 'stream-message');
    reportReplyRowsCommittedInViewport('session', root);
    expect(events).toHaveBeenCalledWith([expect.objectContaining({
      label: 'reply.stream.skipped_offscreen', deltaCount: 3, storeBatchCount: 2,
    })]);
    row.getBoundingClientRect = () => ({ left: 0, top: 100, right: 200, bottom: 150,
      width: 200, height: 50 } as DOMRect);
    reportReplyRowsCommittedInViewport('session', root);
    expect(events).toHaveBeenCalledTimes(1);
    noteReplyStreamDeltaIngress('session', 'stream-message');
    noteReplyStreamDeltaIngress('session', 'stream-message');
    noteReplyStreamBatchApplied('session', 'stream-message');
    reportReplyRowsCommittedInViewport('session', root);
    expect(events).toHaveBeenCalledTimes(2);
    expect(events.mock.calls[1][0]).toEqual([expect.objectContaining({
      kind: 'reply-stream', label: 'reply.stream.dom_commit',
      deltaCount: 2, storeBatchCount: 1,
    })]);
    reportReplyRowsCommittedInViewport('session', root);
    expect(events).toHaveBeenCalledTimes(2);
    row.setAttribute('aria-hidden', 'true');
    noteReplyStreamDeltaIngress('session', 'stream-message');
    noteReplyStreamBatchApplied('session', 'stream-message');
    reportReplyRowsCommittedInViewport('session', root);
    expect(events).toHaveBeenCalledWith([expect.objectContaining({
      label: 'reply.stream.skipped_hidden', deltaCount: 1, storeBatchCount: 1,
    })]);
    recordingId = null;
    reportReplyRowsCommittedInViewport('session', root);
    expect(events).toHaveBeenCalledTimes(3);
  } finally {
    window.electronAPI = previous;
    setDataOwnerGeneration(null, 0);
  }
});
const state = (startedAt: number, phase: PerformanceTraceState['phase'] = 'recording'): PerformanceTraceState =>
  ({ phase, startedAt, reportId: `report-${startedAt}`, uploaded: false, partial: false, durationMs: 0, mode: 'task-chain' });

it('records only preparation and callback settlement, with no DOM listeners in light mode', () => {
  const send = vi.fn(); const dom = vi.spyOn(document, 'addEventListener');
  const stop = installPerformanceTraceProbe(send, true);
  const trace = beginComposerSubmitTrace(); trace.handoff(); trace.settled('ok'); trace.close(); stop();
  expect(dom).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toEqual([
    expect.objectContaining({ label: 'composer.submit.prepare', outcome: 'ok' }),
    expect.objectContaining({ label: 'composer.submit.handoff', outcome: 'ok' }),
  ]);
});
it('ignores disabled work and late completions across stop/restart', () => {
  const disabled = beginComposerSubmitTrace(); const first = vi.fn(); const second = vi.fn();
  const stop = installPerformanceTraceProbe(first, true);
  disabled.handoff(); disabled.settled('ok'); disabled.close();
  const trace = beginComposerSubmitTrace(); stop();
  const stopNext = installPerformanceTraceProbe(second, true);
  trace.handoff(); trace.settled('error'); trace.close(); stopNext();
  expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled();
});
it.each(['maker:send.roundtrip', 'maker:input:enqueue.roundtrip'] as const)('preserves %s results and errors, drops stale receipts and emits nothing when disabled', async (label) => {
  const send = vi.fn(); const probe = createSendRoundtripProbe(send);
  expect(await probe.invoke(async () => false)).toBe(false); expect(send).not.toHaveBeenCalled();
  probe.state(state(1));
  const result = { accepted: false }; expect(await probe.invoke(async () => result, label)).toBe(result);
  const error = new Error('private'); await expect(probe.invoke(async () => { throw error; }, label)).rejects.toBe(error);
  let resolve!: () => void;
  const pending = probe.invoke(() => new Promise<void>(r => { resolve = r; }));
  probe.state(state(1, 'saving')); probe.state(state(2)); resolve(); await pending;
  expect(send.mock.calls.flatMap(c => c[0]).map(e => [e.label, e.outcome])).toEqual([
    [label, 'ok'], [label, 'error'],
  ]);
  expect(JSON.stringify(send.mock.calls)).not.toMatch(/accepted|private/);
});
it('does not confuse recordings with identical start times, but keeps same-report broadcasts', async () => {
  const send = vi.fn(); const probe = createSendRoundtripProbe(send); probe.state(state(1));
  let resolve!: () => void;
  const old = probe.invoke(() => new Promise<void>(r => { resolve = r; }));
  probe.state({ ...state(1), reportId: 'another-report' }); resolve(); await old;
  expect(send).not.toHaveBeenCalled();
  const current = probe.invoke(() => new Promise<void>(r => { resolve = r; }));
  probe.state({ ...state(1), reportId: 'another-report' }); resolve(); await current;
  expect(send).toHaveBeenCalledTimes(1);
});
it('distinguishes failed preparation from an early return without masking the thrown error', async () => {
  const send = vi.fn(); const stop = installPerformanceTraceProbe(send, true);
  const error = new Error('private preparation');
  const run = async () => {
    const trace = beginComposerSubmitTrace();
    try { throw error; } catch (e) { trace.failed(); throw e; } finally { trace.close(); }
  };
  await expect(run()).rejects.toBe(error);
  beginComposerSubmitTrace().close(); stop();
  expect(send.mock.calls[0][0].map((event: { outcome: string }) => event.outcome)).toEqual(['error', 'cancelled']);
  expect(JSON.stringify(send.mock.calls)).not.toContain('private preparation');
});
