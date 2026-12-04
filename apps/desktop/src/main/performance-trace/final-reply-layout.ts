import type { AgentEvent } from '@cindy/maker-core';
import type { PerformanceReplyReceipt } from '../../shared/performanceReplyReceipt';
import type { DiagnosticSpan, LocalTraceRecording } from './otel';

// Only the Main callback that observed the original queued object can add it.
export type NativeLayoutProof = { invalid: boolean };
type EventOwner = { proof: NativeLayoutProof; parent: DiagnosticSpan };
const nativeEvents = new WeakMap<LocalTraceRecording, WeakMap<AgentEvent, EventOwner>>();
export function noteNativeLayoutEvent(rec: LocalTraceRecording, parent: DiagnosticSpan, proof: NativeLayoutProof, event: AgentEvent): void {
  let events = nativeEvents.get(rec);
  if (!events) {
    events = new WeakMap();
    nativeEvents.set(rec, events);
    rec.onFinish(() => nativeEvents.delete(rec));
  }
  const prior = events.get(event);
  if (prior && prior.proof !== proof) {
    invalidateNativeLayoutProof(rec, prior.parent, prior.proof);
    invalidateNativeLayoutProof(rec, parent, proof);
  } else if (!prior && !proof.invalid) {
    events.set(event, { proof, parent });
  }
}
type Attempt = number | NativeLayoutProof;
function attempt(rec: LocalTraceRecording, event: AgentEvent, proof?: NativeLayoutProof): Attempt | undefined {
  if (event.turnAttemptToken !== undefined)
    return Number.isSafeInteger(event.turnAttemptToken) ? event.turnAttemptToken : undefined;
  if (!proof || proof.invalid || nativeEvents.get(rec)?.get(event)?.proof !== proof || event.source !== 'codex'
    || event.turnScope === 'background' || event.runtimeRecovery || event.hostProjection) return;
  return proof;
}
type Row = { parent: DiagnosticSpan; token: Attempt; ambiguous: boolean };
type FinalReceipt = Extract<PerformanceReplyReceipt, { stage: 'final-layout' | 'final-ingress' }>;
const attempts = new WeakMap<DiagnosticSpan, Attempt>();
const rows = new WeakMap<LocalTraceRecording, Map<string, Row>>();
const rowKey = (sessionId: string, persistId: string) => JSON.stringify([sessionId, persistId]);
const epoch = () => performance.timeOrigin + performance.now();
const mark = (
  rec: LocalTraceRecording,
  parent: DiagnosticSpan,
  name: string,
  at = epoch(),
  lag?: number,
) => {
  const span = parent.run(() => rec.start('agent.ui.final_' + name, at));
  span?.end(true, lag === undefined ? {} : { 'agent.ui.renderer_lag_ms': lag }, at);
};

// Fixed, content-free reason marks. One per reason per root keeps repeated
// snapshots from consuming the recording budget. These never bind a layout.
type FinalDiagnostic = 'block_only' | 'invalid_attempt' | 'duplicate_row' | 'cross_turn_row'
  | 'settlement_mismatch' | 'terminal_mismatch';
const reported = new WeakMap<DiagnosticSpan, Set<FinalDiagnostic>>();
function diagnose(rec: LocalTraceRecording, parent: DiagnosticSpan, reason: FinalDiagnostic): void {
  let reasons = reported.get(parent);
  if (!reasons) {
    reasons = new Set();
    reported.set(parent, reasons);
  }
  if (!reasons.has(reason)) {
    reasons.add(reason);
    mark(rec, parent, 'diagnostic_' + reason);
  }
}

export function invalidateNativeLayoutProof(rec: LocalTraceRecording, parent: DiagnosticSpan, proof: NativeLayoutProof): void {
  if (proof.invalid) return;
  proof.invalid = true;
  if (attempts.get(parent) === proof) mark(rec, parent, 'ambiguous');
}

export function captureFinalBroadcast(
  rec: LocalTraceRecording,
  parent: DiagnosticSpan,
  event: AgentEvent,
  sessionId: string,
  persistId: string,
  proof?: NativeLayoutProof,
): void {
  const data = event.data as { isFullText?: boolean; isFinal?: boolean } | undefined;
  if (data?.isFinal !== true) return;
  if (data.isFullText !== true) {
    diagnose(rec, parent, 'block_only');
    return;
  }
  const token = attempt(rec, event, proof);
  let map = rows.get(rec);
  if (!map) {
    map = new Map();
    rows.set(rec, map);
    rec.onFinish(() => rows.delete(rec));
  }
  const key = rowKey(sessionId, persistId);
  const prior = map.get(key);
  if (prior || token === undefined || map.size >= 3000) {
    if (token === undefined) diagnose(rec, parent, 'invalid_attempt');
    if (prior) {
      diagnose(rec, parent, prior.parent === parent ? 'duplicate_row' : 'cross_turn_row');
      prior.ambiguous = true;
      if (prior.parent !== parent) mark(rec, prior.parent, 'ambiguous');
    }
    mark(rec, parent, 'ambiguous');
    return;
  }
  attempts.set(parent, token);
  map.set(key, { parent, token, ambiguous: false });
  if (typeof token !== 'number') mark(rec, parent, 'native_attempt_bound');
  mark(rec, parent, 'broadcast');
}

// The product terminal's selected assistant row must match the full final snapshot.
export function bindFinalSettlement(
  rec: LocalTraceRecording,
  parent: DiagnosticSpan,
  event: AgentEvent,
  sessionId: string,
  persistId: string,
  proof?: NativeLayoutProof,
): void {
  if (event.type !== 'done' || !attempts.has(parent)) return;
  const row = rows.get(rec)?.get(rowKey(sessionId, persistId));
  const matched =
    row && row.parent === parent && !row.ambiguous && row.token === attempt(rec, event, proof);
  if (!matched) diagnose(rec, parent, 'settlement_mismatch');
  mark(rec, parent, matched ? 'settled_row' : 'ambiguous');
}

export function captureProductTerminal(
  rec: LocalTraceRecording,
  parent: DiagnosticSpan,
  event: AgentEvent,
  ok: boolean,
  proof?: NativeLayoutProof,
): void {
  // Presence of the separate settlement marker proves the selected row. The
  // attempt token also has to match at this exact lifecycle callback.
  if (!attempts.has(parent)) return;
  const data = event.data as { silentStop?: boolean } | undefined;
  if (
    !ok ||
    event.turnScope === 'background' ||
    event.hostProjection ||
    event.runtimeRecovery ||
    data?.silentStop ||
    attempts.get(parent) !== attempt(rec, event, proof)
  ) {
    diagnose(rec, parent, 'terminal_mismatch');
    mark(rec, parent, 'ambiguous');
    return;
  }
  mark(rec, parent, 'product_terminal');
}

export function captureFinalLayoutReceipt(rec: LocalTraceRecording, receipt: FinalReceipt): void {
  const row = rows.get(rec)?.get(rowKey(receipt.sessionId, receipt.persistId));
  if (!row || row.ambiguous || (typeof row.token !== 'number' && row.token.invalid)) return;
  const received = epoch();
  if (receipt.stage === 'final-ingress') mark(rec, row.parent, 'ingress_receipt', received);
  else {
    mark(rec, row.parent, 'layout_receipt', received, receipt.rendererLagMs);
    if (Math.abs(receipt.commitEpochMs - received) <= 120_000)
      mark(rec, row.parent, 'layout_epoch', receipt.commitEpochMs);
  }
}
