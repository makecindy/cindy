import { moneyDiagnosticPrices, moneyDiagnosticPricesComplete, moneyDiagnosticReceiptPrices, moneyDiagnosticReceiptPricesComplete } from '../../shared/regionalMoney';
import type { TraceLink } from './lineage';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, SessionPreparationStage, NativeTurnObservation, LocalToolResultObserver, LocalInputAcceptanceCapture, LocalInputAcceptanceReceipt, LocalRequestPreparationObserver } from '@cindy/maker-core';
import { readTaskTraceContext, type TaskTraceContext } from '@cindy/device-link';
import { hasUserVisibleText } from '../../shared/visibleText';
import type { PerformanceReplyReceipt } from '../../shared/performanceReplyReceipt';
import { type NativeLayoutProof, noteNativeLayoutEvent, invalidateNativeLayoutProof, bindFinalSettlement, captureFinalBroadcast, captureFinalLayoutReceipt, captureProductTerminal } from './final-reply-layout.js';
import { currentLocalTrace, type DiagnosticSpan, type LocalTraceRecording } from './otel.js';
import { appendTaskUsage, claudeTaskUsage } from './task-usage.js';
import { observeInputQueueTiming } from './collection-input-queue.js';

type SessionIdentity = { id: string; instanceId: string; agentKind: string; model?: string | null;
  remoteHostId?: string | null; agentDeviceId?: string | null };
type Turn = {
  preparation: Array<{ name: string; start: number; end?: number; ok?: boolean }>;
  generation: number; started: number; ordinal: number; sessionOrdinal: number;
  parent?: DiagnosticSpan; root?: DiagnosticSpan; sdk?: DiagnosticSpan; firstText?: DiagnosticSpan;
  inputConversion?: DiagnosticSpan;
  inputConversionSucceeded?: boolean;
  nativeLayoutProof?: NativeLayoutProof;
  inputAcceptance?: { span: DiagnosticSpan; at: number; identity: string; receipt: LocalInputAcceptanceReceipt; invalid: boolean; settled: boolean };
  tools: Map<string, DiagnosticSpan>;
  claudeToolResults: Map<string, { span: DiagnosticSpan; parent?: string; starts: number; fullResults: number; invalid?: boolean; endedAt?: number }>;
  claudeToolCallbacks: Map<string, { count: number; isError: boolean }>;
  responses: Map<number, { span: DiagnosticSpan; first?: DiagnosticSpan }>;
  inputLinks: DiagnosticSpan[];
  restoredLinks: TraceLink[];
  inputBound?: boolean;
  knownTools: Map<string, DiagnosticSpan | undefined>; waits: Map<string, DiagnosticSpan>; closed: boolean;
};
type State = {
  streamRows: Map<string, Turn>;
  turns: Map<string, Turn>; current: Map<string, Turn>; sessions: Map<string, number>;
  replyReceipts: Map<string, { turn: Turn; broadcastAt: number; ingressAt?: number; committed?: boolean }>;
  deliveries: Map<string, { parent?: DiagnosticSpan; wait?: DiagnosticSpan; queued?: DiagnosticSpan; remote?: TraceLink }>; tasks: Map<string, DiagnosticSpan>; seenTasks: Set<string>; count: number;
  settlements: Map<string, { parent: DiagnosticSpan; ordinal: number; revision: number; signature?: string }>;
};
const states = new WeakMap<LocalTraceRecording, State>();
const delegation = new AsyncLocalStorage<{ recording: LocalTraceRecording; span: DiagnosticSpan }>();
const toolPersistence = new AsyncLocalStorage<{ recording: LocalTraceRecording; span: DiagnosticSpan }>();
let deliveryObserver: ((recording: LocalTraceRecording, parent: DiagnosticSpan) => void) | undefined;
export function setTaskDeliveryObserver(observer: typeof deliveryObserver): void { deliveryObserver = observer; }
const now = () => performance.timeOrigin + performance.now();
const key = (session: SessionIdentity, generation: number) => `${session.instanceId}:${generation}`;
const deliveryKey = (sessionId: string, clientId: string) => JSON.stringify([sessionId, clientId]);
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
function state() {
  const recording = currentLocalTrace();
  if (!recording) return;
  let value = states.get(recording);
  if (!value) {
    value = { turns: new Map(), current: new Map(), sessions: new Map(), streamRows:new Map(),replyReceipts: new Map(), deliveries: new Map(), tasks: new Map(), seenTasks: new Set(), settlements: new Map(), count: 0 };
    states.set(recording, value);
    recording.onFinish(() => states.delete(recording));
  }
  return { recording, value };
}
/** Diagnostics never throw into authorization, scheduling or the agent event fan-out. */
function observe(fn: () => void): void { try { fn(); } catch { /* best effort */ } }
function child(recording: LocalTraceRecording, parent: DiagnosticSpan | undefined, name: string, start?: number) {
  return parent?.run(() => recording.start(name, start));
}
function createTurn(session: SessionIdentity, generation: number) {
  const s = state();
  if (!s || s.value.count >= 3000) return;
  const previous = s.value.turns.get(key(session, generation));
  if (previous) return previous;
  const ordinal = ++s.value.count;
  if (!s.value.sessions.has(session.instanceId)) s.value.sessions.set(session.instanceId, s.value.sessions.size + 1);
  const inherited = delegation.getStore();
  const turn: Turn = { generation, started: now(), ordinal,
    sessionOrdinal: s.value.sessions.get(session.instanceId)!,
    parent: inherited?.recording === s.recording ? inherited.span : undefined,
    preparation: [], tools: new Map(), claudeToolResults: new Map(), claudeToolCallbacks: new Map(), responses: new Map(), inputLinks: [], restoredLinks: [], knownTools: new Map(), waits: new Map(), closed: false };
  s.value.turns.set(key(session, generation), turn);
  s.value.current.set(session.id, turn);
  return turn;
}
/** Request headers provide the exact native thread. An active session alone cannot prove its owner. */
export function captureTaskRequestParent(sessionId: string, threadId: string): DiagnosticSpan | undefined {
  try {
    const turn = state()?.value.current.get(sessionId);
    const input = turn?.inputAcceptance;
    if (!turn || turn.closed || !turn.root || !input || input.invalid || input.receipt.engine !== 'codex'
      || input.receipt.outcome !== 'accepted') return;
    const identity: unknown = JSON.parse(input.identity);
    if (Array.isArray(identity) && identity.length === 2 && identity[0] === threadId
      && typeof identity[1] === 'string' && identity[1]) return turn.sdk ?? turn.root;
  } catch { /* Diagnostics cannot change a provider request. */ }
}
export function captureTaskRequestPreparationObserver(session: SessionIdentity, generation: number): LocalRequestPreparationObserver | undefined {
  if(session.remoteHostId || session.agentDeviceId || session.agentKind!=='pi')return;
  const captured=state(),turn=captured?.value.turns.get(key(session,generation));
  if(!captured || !turn?.root || turn.closed)return;
  return sample=>observe(()=>{
    if(currentLocalTrace()!==captured.recording || captured.value.current.get(session.id)!==turn || turn.closed)return;
    if(!Number.isSafeInteger(sample.requestSequence)||sample.requestSequence<=0||captured.value.count>=3000)return;
    const at=now(),span=child(captured.recording,turn.sdk??turn.root,'agent.request.prepare_receipt',at);
    if(!span)return;
    captured.value.count++;
    const attributes:Record<string,number>={'gen_ai.request.sequence':sample.requestSequence};
    for(const [input,key,limit] of [
      ['preparationMs','agent.request.preparation_ms',60_000],
      ['diagnosticProjectionMs','agent.request.diagnostic_projection_ms',60_000],
      ['payloadBytes','agent.request.payload_bytes',512*1024*1024],
      ['toolCount','agent.request.tool_count',1_000_000],
      ['messageCount','agent.request.message_count',1_000_000],
    ] as const){
      const value=sample[input];
      if(typeof value==='number' && Number.isFinite(value)&&value>=0&&value<=limit)attributes[key]=value;
    }
    span.end(undefined,attributes,at);
  });
}
/** The authenticated bridge supplies the session and the native extension supplies the observed tool ID. */
export function traceImportedToolCall<T>(sessionId: string | undefined, nativeToolCallId: unknown, fn: () => Promise<T>): Promise<T> {
  const captured=state(),turn=sessionId?captured?.value.current.get(sessionId):undefined;
  const tool=typeof nativeToolCallId==='string' && nativeToolCallId.length<=256?turn?.tools.get(nativeToolCallId):undefined;
  let span:DiagnosticSpan|undefined;
  if(captured && tool && !turn?.closed)observe(()=>{
    span=child(captured.recording,tool,'agent.mcp.http_to_stdio');
  });
  try {
    const result=span?span.run(fn):fn();
    return result.then(value=>{observe(()=>span?.end(true));return value;},
      error=>{observe(()=>span?.end(false));throw error;});
  }catch(error){observe(()=>span?.end(false));throw error;}
}
function start(session: SessionIdentity, turn: Turn, recording: LocalTraceRecording, dispatched = true) {
  if (turn.root) return;
  turn.root = turn.parent
    ? child(recording, turn.parent, 'task.turn', turn.started)
    : recording.start('task.turn', turn.started, true);
  turn.root?.model(session.model);
  for (const link of turn.inputLinks) turn.root?.link(link);
  for (const link of turn.restoredLinks) turn.root?.linkContext(link);
  turn.root?.annotate({ 'task.session': turn.sessionOrdinal, 'task.turn': turn.ordinal,
    'task.remote': session.remoteHostId || session.agentDeviceId ? 1 : 0 });
  const preparation = child(recording, turn.root, 'task.prepare', turn.started);
  preparation?.end(dispatched);
  for (const phase of turn.preparation) {
    const span = child(recording, turn.root, phase.name, phase.start);
    span?.end(phase.ok, phase.end === undefined ? { 'task.unfinished': 1 } : {}, phase.end);
  }
  turn.preparation.length = 0;
  if (!dispatched) return;
  // This is a host-observed SDK turn, including tools and transport, NOT a provider HTTP request.
  const engine = ['codex', 'claude-code', 'pi'].includes(session.agentKind) ? session.agentKind : 'unknown';
  turn.sdk = child(recording, turn.root, `agent.sdk_turn.${engine}`);
  turn.sdk?.model(session.model);
  turn.firstText = child(recording, turn.root, 'agent.wait_first_text');
}
export function prepareTaskTrace(session: SessionIdentity, generation: number): void {
  observe(() => { createTurn(session, generation); });
}
const inputConversionEngines: Partial<Record<SessionPreparationStage, string>> = {
  claude_input_conversion: 'claude-code',
  codex_input_conversion: 'codex',
  pi_input_conversion: 'pi',
};
export function observeTaskPreparationStage(session: SessionIdentity, generation: number,
  stage: SessionPreparationStage, outcome: 'start' | 'success' | 'failure'): boolean {
  let observed = false;
  observe(() => {
    if (session.agentDeviceId) return;
    const s = state();
    const turn = s?.value.turns.get(key(session, generation));
    if (!turn || turn.closed) return;
    const conversionEngine = inputConversionEngines[stage];
    if (conversionEngine) {
      // Each adapter brackets its own Cindy-owned input conversion after dispatch.
      // Provider-internal history, tokenization and request processing remain outside it.
      if (!turn.root || session.agentKind !== conversionEngine) return;
      if (outcome === 'start') {
        turn.inputConversionSucceeded = false;
        if (turn.inputConversion || !s || s.value.count >= 3000) return;
        turn.inputConversion = child(s.recording, turn.root, 'task.local_input_conversion');
        if (!turn.inputConversion) return;
        s.value.count++;
      } else {
        if (!turn.inputConversion) return;
        turn.inputConversion.end(outcome === 'success'); turn.inputConversion = undefined;
        turn.inputConversionSucceeded = outcome === 'success';
      }
      observed = true;
      return;
    }
    if (turn.root) return;
    observed = true;
    const name = `task.prepare.${stage}`;
    if (outcome === 'start') {
      if (turn.preparation.length < 16) turn.preparation.push({ name, start: now() });
    } else {
      const phase = turn.preparation.find(p => p.name === name && p.end === undefined);
      if (phase) { phase.end = now(); phase.ok = outcome === 'success'; }
    }
  });
  return observed;
}
const toolResultKey = (id: string, parent?: string) => JSON.stringify([parent ?? null, id]);
/** The timestamp is Main receiving a validated native response, never native internal acceptance start. */
function finishInputAcceptance(turn: Turn): void {
  const pending = turn.inputAcceptance;
  if (!pending || pending.settled) return;
  pending.settled = true;
  pending.span.end(pending.invalid ? undefined : pending.receipt.outcome === 'accepted', {}, pending.at);
}
export function captureTaskInputAcceptanceObserver(session: SessionIdentity, generation: number): LocalInputAcceptanceCapture | undefined {
  if (session.remoteHostId || session.agentDeviceId || !['codex', 'pi'].includes(session.agentKind)) return;
  const s = state(), turn = s?.value.turns.get(key(session, generation));
  if (!s || !turn?.root || turn.closed) return;
  const root = turn.root;
  // Two observers for one reservation cannot independently claim its native events.
  if (turn.nativeLayoutProof) invalidateNativeLayoutProof(s.recording, root, turn.nativeLayoutProof);
  const proof = session.agentKind === 'codex'
    ? turn.nativeLayoutProof ??= { invalid: false }
    : undefined;
  let settled = false;
  const live = () => !settled && currentLocalTrace() === s.recording
    && s.value.turns.get(key(session, generation)) === turn && !turn.closed;
  return {
    onReceipt(receipt) {
      observe(() => {
        if (!live() || !turn.inputConversionSucceeded || receipt?.engine !== session.agentKind
          || receipt.source !== (session.agentKind === 'codex' ? 'codex-turn-start-response' : 'pi-prompt-rpc-response')
          || typeof receipt.nativeInputId !== 'string' || !receipt.nativeInputId.trim() || receipt.nativeInputId.length > 2048
          || /[\r\n]/.test(receipt.nativeInputId)
          || !['accepted','rejected'].includes(receipt.outcome)
          || (receipt.engine === 'codex' && receipt.outcome !== 'accepted')) return;
        const previous = turn.inputAcceptance;
        if (previous) {
          if (!previous.settled && (previous.identity !== receipt.nativeInputId || previous.receipt.outcome !== receipt.outcome)) {
            previous.invalid = true;
            if (proof) invalidateNativeLayoutProof(s.recording, root, proof);
          }
          return;
        }
        if (s.value.count >= 3000) return;
        const at = now(), span = child(s.recording, turn.root, `task.sdk_input_confirmation.${session.agentKind}`, at);
        if (!span) return;
        s.value.count++;
        // Raw native IDs stay only in this bounded Main memory, never OTel fields.
        turn.inputAcceptance = { span, at, identity: receipt.nativeInputId, receipt: { ...receipt }, invalid: false, settled: false };
      });
    },
    onNativeEvent(event, nativeInputId) {
      observe(() => {
        const pending = turn.inputAcceptance;
        if (!proof || proof.invalid || !pending || pending.invalid || turn.closed
          || currentLocalTrace() !== s.recording || s.value.current.get(session.id) !== turn
          || s.value.turns.get(key(session, generation)) !== turn) return;
        if (pending.identity !== nativeInputId) {
          invalidateNativeLayoutProof(s.recording, root, proof);
          return;
        }
        if (event.source !== 'codex' || event.turnScope === 'background' || event.runtimeRecovery || event.hostProjection
          || (event.sessionInstanceId !== undefined && event.sessionInstanceId !== session.instanceId)
          || (event.sessionTurnGeneration !== undefined && event.sessionTurnGeneration !== generation)) return;
        const data = record(event.data);
        if ((event.type === 'text' && data.isFullText === true && data.isFinal === true)
          || (event.type === 'done' && !data.silentStop)) noteNativeLayoutEvent(s.recording, root, proof, event);
      });
    },
    onNativeEventInvalidated() {
      if (proof && currentLocalTrace() === s.recording)
        observe(() => invalidateNativeLayoutProof(s.recording, root, proof));
    },
    onSettled() {
      if (live()) observe(() => finishInputAcceptance(turn));
      settled = true;
    },
  };
}

/** Captured before send; a callback can never migrate into a later recording or generation. */
export function captureTaskToolResultObserver(session: SessionIdentity, generation: number): LocalToolResultObserver | undefined {
  const s = state();
  const turn = s?.value.turns.get(key(session, generation));
  if (!s || !turn?.root || turn.closed || session.agentKind !== 'claude-code'
    || session.remoteHostId || session.agentDeviceId) return;
  return result => observe(() => {
    if (currentLocalTrace() !== s.recording || turn.closed || s.value.current.get(session.id) !== turn
      || s.value.turns.get(key(session, generation)) !== turn
      || typeof result.toolUseId !== 'string' || !result.toolUseId || result.toolUseId.length > 512
      || (result.parentToolUseId !== undefined && (typeof result.parentToolUseId !== 'string'
        || !result.parentToolUseId || result.parentToolUseId.length > 512))
      || typeof result.isError !== 'boolean') return;
    const identity = toolResultKey(result.toolUseId, result.parentToolUseId);
    const previous = turn.claudeToolCallbacks.get(identity);
    if (previous) previous.count++;
    else if (turn.claudeToolCallbacks.size < 3000) {
      turn.claudeToolCallbacks.set(identity, { count: 1, isError: result.isError });
      const tool = turn.claudeToolResults.get(result.toolUseId);
      // Some real native results (e.g. ToolSearch references) have no display event.
      // A late callback must not close an already displayed result or a different parent.
      if (result.displaySuppressed && tool && !tool.invalid && tool.starts === 1 && tool.parent === result.parentToolUseId
        && tool.endedAt === undefined && turn.tools.get(result.toolUseId) === tool.span) {
        tool.endedAt = now();
        tool.span.end(!result.isError, {}, tool.endedAt);
        turn.tools.delete(result.toolUseId);
      }
    }
  });
}
/** Outcome-only receipts: original tool spans already ended at their real result receipt. */
function finishClaudeToolOutcomes(turn: Turn, recording: LocalTraceRecording): void {
  for (const [id, result] of turn.claudeToolResults) {
    if (result.endedAt === undefined) continue;
    const callback = turn.claudeToolCallbacks.get(toolResultKey(id, result.parent));
    const known = !result.invalid && result.starts === 1 && result.fullResults <= 1 && callback?.count === 1;
    const receipt = child(recording, result.span, 'agent.tool.callback_outcome', result.endedAt);
    receipt?.end(known ? !callback!.isError : undefined, {}, result.endedAt);
  }
  turn.claudeToolResults.clear(); turn.claudeToolCallbacks.clear();
}
/** Buffer bounded, observed local intervals until the exact accepted input establishes the parent. */
export function traceTaskPreparation<T>(session: SessionIdentity, generation: number,
  stage: 'permission' | 'local_preflight' | 'model_route' | 'sidecar' | 'lease' | 'channel',
  fn: () => T | Promise<T>): Promise<T> {
  if (!currentLocalTrace()) return Promise.resolve(fn());
  let phase: Turn['preparation'][number] | undefined;
  observe(() => {
    if (session.agentDeviceId) return;
    const s = state(); const turn = s?.value.turns.get(key(session, generation));
    if (!turn || turn.root || turn.closed || turn.preparation.length >= 16) return;
    phase = { name: `task.prepare.${stage}`, start: now() };
    turn.preparation.push(phase);
  });
  try {
    return Promise.resolve(fn()).then(result => {
      observe(() => { if (phase) { phase.end = now(); phase.ok = true; } });
      return result;
    }, error => {
      observe(() => { if (phase) { phase.end = now(); phase.ok = false; } });
      throw error;
    });
  } catch (error) {
    observe(() => { if (phase) { phase.end = now(); phase.ok = false; } });
    throw error;
  }
}
export function dispatchTaskTrace(session: SessionIdentity): void {
  observe(() => {
    const s = state(); const turn = s?.value.current.get(session.id);
    if (s && turn && !turn.closed) start(session, turn, s.recording);
  });
}
/** Synchronous Main work only: completion means submission, never durable write or renderer receipt. */
export function traceTaskToolEventStage<T>(session: SessionIdentity, event: AgentEvent,
  stage: 'prepare' | 'persistence_submit' | 'delivery_submit', fn: () => T): T {
  if (!currentLocalTrace()) return fn();
  let span: DiagnosticSpan | undefined;
  let recording: LocalTraceRecording | undefined;
  observe(() => {
    if (!['tool_use', 'tool_result', 'tool_result_full'].includes(event.type)
      || event.runtimeRecovery || event.hostProjection || event.turnScope === 'background'
      || session.agentDeviceId
      || event.sessionInstanceId !== session.instanceId || event.sessionTurnGeneration === undefined) return;
    const s = state();
    const turn = s?.value.turns.get(key(session, event.sessionTurnGeneration));
    if (!s || !turn?.root || turn.closed) return;
    // Parent by exact generation, including when another turn becomes current.
    // No tool names, payload, error text or business IDs enter the report.
    span = child(s.recording, turn.root, `agent.tool_event.${stage}`);
    const data = record(event.data);
    const ids = typeof data.toolUseId === 'string' ? [data.toolUseId]
      : Array.isArray(data.toolUseIds) ? data.toolUseIds : [];
    for (const id of [...new Set(ids)].slice(0, 16)) {
      const tool = typeof id === 'string' ? turn.knownTools.get(id) : undefined;
      if (tool) span?.link(tool);
    }
    recording = s.recording;
  });
  try {
    const result = span && recording && stage === 'persistence_submit'
      ? toolPersistence.run({ recording, span }, fn) : fn();
    observe(() => span?.end(true));
    if (stage === 'delivery_submit' && span && recording) observe(() => deliveryObserver?.(recording!, span!));
    return result;
  } catch (error) {
    observe(() => span?.end(false));
    throw error;
  }
}
/** Actual message IO call through promise settlement; includes IPC/broadcast, not SQLite fsync alone. */
export function traceTaskMessageWrite<T>(operation: 'create' | 'update' | 'metadata',
  fn: () => Promise<T>): Promise<T> {
  const inherited = toolPersistence.getStore();
  if (!inherited || currentLocalTrace() !== inherited.recording) return fn();
  let span: DiagnosticSpan | undefined;
  observe(() => { span = child(inherited.recording, inherited.span, `agent.tool_persistence.${operation}`); });
  try {
    const result = span ? span.run(fn) : fn();
    return result.then(value => { observe(() => span?.end(true)); return value; },
      error => { observe(() => span?.end(false)); throw error; });
  } catch (error) { observe(() => span?.end(false)); throw error; }
}
export function providerInitiatedTaskTrace(session: SessionIdentity, generation: number): void {
  prepareTaskTrace(session, generation); dispatchTaskTrace(session);
}
/** Claim durable lineage before binding; concurrent processes cannot reuse the same link. */
export function captureTaskInputStages(sessionId: string, clientId: string) {
  const s = state();
  const delivery = s?.value.deliveries.get(deliveryKey(sessionId, clientId));
  const parent = delivery?.parent ?? delivery?.wait;
  // Capture the explicit input before binding consumes it. Never fall back to
  // the session's current turn, which can change across these asynchronous steps.
  return <T>(stage: 'lineage_claim' | 'seal_wait_before' | 'finalize_previous' | 'seal_wait_after' | 'snapshot_begin'
    | 'user_write_queue' | 'user_write' | 'git_baseline',
    fn: () => Promise<T>): Promise<T> => {
    if (!s || !parent || currentLocalTrace() !== s.recording) return fn();
    let span: DiagnosticSpan | undefined;
    observe(() => { span = child(s.recording, parent, `task.input.acceptance.${stage}`); });
    try {
      return (span ? span.run(fn) : fn()).then(result => { observe(() => span?.end(true)); return result; },
        error => { observe(() => span?.end(false)); throw error; });
    } catch (error) { observe(() => span?.end(false)); throw error; }
  };
}
export async function bindDurableTaskTraceInput(sessionId: string, clientId: string): Promise<void> {
  const recording = currentLocalTrace();
  try { await recording?.lineage?.claim(deliveryKey(sessionId, clientId)); } catch { /* diagnostics only */ }
  if (currentLocalTrace() === recording) bindTaskTraceInput(sessionId, clientId);
}
/** Called with the exact accepted message anchor, before provider dispatch. */
export function bindTaskTraceInput(sessionId: string, clientId: string): void {
  observe(() => {
    const s = state(); if (!s) return;
    const id = deliveryKey(sessionId, clientId);
    const delivery = s.value.deliveries.get(id);
    const restored = s.recording.lineage?.take(id);
    s.value.deliveries.delete(id);
    delivery?.wait?.end(true);
    delivery?.queued?.end(undefined, { 'task.unfinished': 1 });
    const turn = s.value.current.get(sessionId);
    const origin = delivery?.parent ?? delivery?.wait;
    if (!turn || turn.closed) return;
    if (delivery?.remote && turn.restoredLinks.length < 16) {
      turn.restoredLinks.push(delivery.remote); turn.root?.linkContext(delivery.remote);
    }
    if (!delivery && restored && turn.restoredLinks.length < 16) {
      turn.restoredLinks.push(restored); turn.root?.linkContext(restored);
    }
    if (!turn.inputBound && !turn.root) {
      turn.inputBound = true;
      // An explicit unmatched anchor must clear any incidental queue-drain ALS inheritance.
      turn.parent = origin;
    } else if (origin && origin !== turn.parent && !turn.inputLinks.includes(origin) && turn.inputLinks.length < 16) {
      // Only explicitly accepted anchors, never titles/current-session guesses. Keep the
      // original parent and express additional inputs as causal links, including steering.
      turn.inputLinks.push(origin); turn.root?.link(origin);
    }
  });
}
/** Capture only in-memory lineage, before enqueue (which may synchronously schedule a drain). */
export function queueTaskTraceInput(sessionId: string, clientId: string, queued = false): void {
  observe(() => {
    const s = state(); const inherited = delegation.getStore();
    if (!s || s.value.deliveries.size >= 3000) return;
    const id = deliveryKey(sessionId, clientId);
    if (s.value.deliveries.has(id)) return;
    const parent = inherited?.recording === s.recording ? inherited.span : undefined;
    const wait = queued ? parent ? child(s.recording, parent, 'task.input.await_acceptance')
      : s.recording.start('task.input.await_acceptance', undefined, true) : undefined;
    s.value.deliveries.set(id, { parent, wait });
    const origin = parent ?? wait;
    if (origin) s.recording.lineage?.put(id, origin.context());
  });
}
export function discardTaskTraceInput(sessionId: string, clientId: string): void {
  observe(() => {
    const s = state(); if (!s) return;
    const id = deliveryKey(sessionId, clientId);
    s.recording.lineage?.take(id);
    s.value.deliveries.get(id)?.queued?.end(false, { 'task.cancelled': 1 });
    s.value.deliveries.get(id)?.wait?.end(false, { 'task.cancelled': 1 });
    s.value.deliveries.delete(id);
  });
}
/** Queue mutation timestamps, independent of provider preparation/acceptance. Restores have no invented start. */
export function observeTaskInputQueue(sessionId: string, clientId: string, phase: 'enqueued' | 'dequeued'): void {
  observeInputQueueTiming(sessionId, clientId, phase);
  observe(() => {
    if (phase === 'enqueued') queueTaskTraceInput(sessionId, clientId, true);
    const s = state(); const delivery = s?.value.deliveries.get(deliveryKey(sessionId, clientId));
    if (!s || !delivery) return;
    if (phase === 'enqueued') {
      if (!delivery.queued) delivery.queued = child(s.recording, delivery.wait ?? delivery.parent, 'task.input.queue_residence');
    } else {
      delivery.queued?.end(true); delivery.queued = undefined;
    }
  });
}
/** Capture at authorized ingress; later record/account changes cannot adopt a stale peer context. */
export function captureRemoteTaskInput(opts: unknown, sameAccount: boolean): (sessionId: string, clientId: string) => void {
  const recording = currentLocalTrace();
  const link = sameAccount && recording ? readTaskTraceContext(record(opts).taskTraceContext) : undefined;
  return (sessionId, clientId) => observe(() => {
    if (!link || !recording || currentLocalTrace() !== recording) return;
    const delivery = state()?.value.deliveries.get(deliveryKey(sessionId, clientId));
    // First accepted delivery owns the link. Retransmission cannot replace it.
    if (delivery && !delivery.remote) delivery.remote = { traceId: link.traceId, spanId: link.spanId };
  });
}
/** Strip untrusted extension even for old peers. No capability probe or diagnostic retry is sent. */
export function remoteTaskTraceArgs(channel: string, args: unknown[], supported: boolean): {
  args: unknown[]; beforeSend(supported: boolean): void; finish(ok: boolean): void;
} {
  const unchanged = () => ({ args, beforeSend: () => {}, finish: () => {} });
  if (channel === 'maker:remote-agent:v1') {
    const request = record(args[0]);
    if (request.op !== 'call') return unchanged();
    const recording = currentLocalTrace();
    let span: DiagnosticSpan | undefined;
    let link: TaskTraceContext | undefined;
    observe(() => {
      if (supported && (request.method === 'send' || request.method === 'steer')) {
        span = recording?.start('task.remote.method_dispatch', undefined, true);
        if (span) link = { version: 1, ...span.context() };
      }
    });
    if (!link && !Object.hasOwn(request, 'taskTraceContext')) return unchanged();
    const next = { ...request };
    delete next.taskTraceContext;
    if (link) next.taskTraceContext = link;
    return { args: [next, ...args.slice(1)],
      beforeSend: enabled => { if (!enabled || currentLocalTrace() !== recording) delete next.taskTraceContext; },
      finish: ok => observe(() => span?.end(ok)) };
  }
  if (channel !== 'maker:input:enqueue' && channel !== 'maker:input:steer')
    return unchanged();
  // Diagnostics must not normalize invalid business options into an accepted object.
  if (args[2] !== undefined && (!args[2] || typeof args[2] !== 'object' || Array.isArray(args[2])))
    return unchanged();
  const originalOptions = record(args[2]);
  const suppliedContext = Object.hasOwn(originalOptions, 'taskTraceContext');
  let span: DiagnosticSpan | undefined;
  let link: TaskTraceContext | undefined;
  const recording = currentLocalTrace();
  observe(() => {
    if (!supported || typeof args[0] !== 'string' || typeof record(args[1]).clientId !== 'string') return;
    span = recording?.start('task.remote.dispatch', undefined, true);
    if (span) link = { version: 1, ...span.context() };
  });
  if (!link && !suppliedContext) return unchanged();
  const options = { ...originalOptions };
  delete options.taskTraceContext;
  const next = args.slice();
  const originalLength = next.length;
  const hadOptions = Object.hasOwn(next, 2);
  const originalValue = next[2];
  next[2] = link ? { ...options, taskTraceContext: link } : options;
  return { args: next,
    beforeSend: stillSupported => observe(() => {
      if (stillSupported && currentLocalTrace() === recording) return;
      if (suppliedContext) next[2] = options;
      else if (hadOptions) next[2] = originalValue;
      else delete next[2];
      next.length = originalLength;
    }),
    finish: ok => observe(() => span?.end(ok)) };
}
/** Called only after host authorization and exact callId dedupe. No remote clock or inferred turn owner. */
export function observeRemoteMethodSettlement(context: unknown): () => void {
  let span: DiagnosticSpan | undefined;
  observe(() => {
    const link = readTaskTraceContext(context); if (!link) return;
    span = currentLocalTrace()?.start('task.remote.method_settlement', undefined, true);
    span?.linkContext(link);
  });
  // runHost handles business errors internally; settlement alone cannot imply success.
  return () => observe(() => span?.end(undefined));
}
const nativeObservationLinks = new WeakMap<NativeTurnObservation, { recording: NonNullable<ReturnType<typeof currentLocalTrace>>; link: NonNullable<ReturnType<typeof readTaskTraceContext>> }>();
/** Only an adapter's explicit native acceptance can open execution; never a method receipt. */
export function observeRemoteNativeTurn(context: unknown): NativeTurnObservation | undefined {
  const link = readTaskTraceContext(context), recording = currentLocalTrace();
  if (!link || !recording) return;
  const observation: NativeTurnObservation = { onUnavailable(reason) {
    if (currentLocalTrace() === recording) recording.skipObservation(reason === 'capacity' ? 'native_identity_capacity' : 'native_identity_invalid');
  }, onAccepted(identity, options) {
    if (currentLocalTrace() !== recording) return;
    const id = randomUUID();
    const session = { id, instanceId: id, agentKind: identity.engine };
    const turn = createTurn(session, 1);
    if (!turn) return;
    // Raw native IDs remain exclusively in the adapter's bounded memory map.
    turn.root = recording.start(identity.engine === 'codex' ? 'task.native_turn.codex' : 'task.native_terminal.claude-code', undefined, true);
    turn.root?.linkContext(link);
    const linked = new Set<string>([JSON.stringify(link)]);
    for (const other of (options?.linkedObservations ?? []).slice(0, 16)) {
      const source = nativeObservationLinks.get(other);
      if (!source || source.recording !== recording) continue;
      const key = JSON.stringify(source.link);
      if (linked.has(key)) continue;
      linked.add(key); turn.root?.linkContext(source.link);
    }
    if (identity.coveragePhase === 'terminal-only') turn.root?.annotate({ 'task.coverage_terminal_only': 1, 'task.usage_mirror': 1 });
    turn.root?.annotate({ 'task.native_identity_observed': 1, 'task.coverage_from_acceptance': identity.coveragePhase === 'terminal-only' ? 0 : 1 });
    turn.sdk = child(recording, turn.root, identity.engine === 'codex' ? 'agent.native_execution.codex' : 'agent.native_terminal.claude-code');
    if (identity.coveragePhase !== 'terminal-only') turn.firstText = child(recording, turn.sdk, 'agent.wait_first_text');
    return {
      onEvent(event) {
        if (currentLocalTrace() !== recording || turn.closed) return;
        const attributed = { ...event, sessionInstanceId: id, sessionTurnGeneration: 1 };
        observeTaskTraceEvent(session, attributed);
        if (event.type === 'done' || (event.type === 'error' && record(event.data).isTerminal === true))
          finishTaskTrace(session, 1, attributed);
      },
      onClosed() {
        if (currentLocalTrace() !== recording) return;
        if (!turn.closed) {
          // Missing/late native terminal is a coverage gap, not a fabricated successful done.
          recording.skipObservation('native_terminal_unobserved');
          const incomplete = { 'task.unfinished': 1 };
          turn.firstText?.end(undefined, incomplete);
          turn.inputConversion?.end(undefined, incomplete);
          turn.sdk?.end(undefined, incomplete);
          for (const tool of turn.tools.values()) tool.end(undefined, incomplete);
          for (const wait of turn.waits.values()) wait.end(undefined, incomplete);
          turn.root?.end(undefined, incomplete);
          turn.closed = true;
        }
        disposeTaskTrace(session);
      },
    };
  } };
  nativeObservationLinks.set(observation, { recording, link });
  return observation;
}
export async function traceSessionDelegation<T extends { ok: boolean }>(
  sourceSessionId: string | undefined, fn: () => Promise<T>,
): Promise<T> {
  let context: { recording: LocalTraceRecording; span: DiagnosticSpan } | undefined;
  observe(() => {
    const s = state(); const turn = sourceSessionId ? s?.value.current.get(sourceSessionId) : undefined;
    if (!s || !turn?.root || turn.closed) return;
    const span = child(s.recording, turn.root, 'task.session.dispatch');
    if (span) context = { recording: s.recording, span };
  });
  if (!context) return fn();
  const captured = context;
  try {
    const result = await delegation.run(captured, () => captured.span.run(fn));
    observe(() => captured.span.end(result.ok));
    return result;
  } catch (error) { observe(() => captured.span.end(false)); throw error; }
}

/** Bind exact persisted assistant identity before asynchronous billing starts. Never use latest session. */
export function bindTaskSettlement(session: SessionIdentity, event: AgentEvent, messageId: string | undefined): void {
  observe(() => {
    const s = state(); if (!s || !messageId || event.sessionInstanceId !== session.instanceId
      || event.sessionTurnGeneration === undefined || s.value.settlements.size >= 3000) return;
    const turn = s.value.turns.get(key(session, event.sessionTurnGeneration));
    if (!turn?.root) return;
    if (!session.remoteHostId && !session.agentDeviceId)
      bindFinalSettlement(s.recording, turn.root, event, session.id, messageId, turn.nativeLayoutProof);
    const id = deliveryKey(session.id, messageId);
    if (!s.value.settlements.has(id)) s.value.settlements.set(id, {
      parent: turn.root, ordinal: s.value.settlements.size + 1, revision: 0,
    });
  });
}
/** Existing ledger values only. Each snapshot replaces the prior revision; never sum revisions. */
export function captureTaskSettlement(sessionId: string, messageId: string) {
  const s = state(); const entry = s?.value.settlements.get(deliveryKey(sessionId, messageId));
  return (money: unknown): void => observe(() => {
    if (!s || !entry || currentLocalTrace() !== s.recording) return;
    const value = record(money);
    if (typeof value.amount !== 'number' || !Number.isFinite(value.amount) || value.amount < 0
      || !['USD', 'CNY'].includes(String(value.currency)) || !['actual-cost', 'value-estimate'].includes(String(value.kind))) return;
    const attrs = { 'billing.amount': value.amount, 'billing.estimate': value.kind === 'value-estimate' ? 1 : 0,
      'billing.approximate': value.approximate === true ? 1 : 0, 'billing.settlement': entry.ordinal };
    const prices = moneyDiagnosticPrices(value);
    const complete = moneyDiagnosticPricesComplete(value);
    const signature = JSON.stringify([value.currency, attrs, prices, complete, moneyDiagnosticReceiptPrices(value), moneyDiagnosticReceiptPricesComplete(value)]);
    if (signature === entry.signature) return;
    entry.signature = signature;
    const revision = ++entry.revision;
    // A request-price association must have its owning settlement in the export.
    // Span capacity exhaustion is already counted by start(); do not leave orphan rows.
    const bill = child(s.recording, entry.parent, `task.billing.snapshot.${value.currency}`);
    if (!bill) return;
    const receiptPrices = moneyDiagnosticReceiptPrices(value);
    const receiptCounts = new Map<string, number>();
    for (const receipt of receiptPrices) receiptCounts.set(receipt.receiptId, (receiptCounts.get(receipt.receiptId) ?? 0) + 1);
    let mappedReceipts = 0;
    for (const receipt of receiptPrices) if (receiptCounts.get(receipt.receiptId) === 1) {
      if (s.recording.recordReceiptPricing(entry.parent, entry.ordinal, revision, receipt)) mappedReceipts++;
    }
    let referenced = 0;
    for (const price of prices) {
      const id = s.recording.priceSnapshot(price);
      if (id !== undefined) {
        referenced++;
        child(s.recording, bill, 'task.billing.price_reference')?.end(undefined,
          { 'billing.price_snapshot': id, 'billing.settlement': entry.ordinal, 'billing.revision': revision });
      }
    }
    bill?.end(true, { ...attrs, 'billing.receipt_pricing_count': mappedReceipts,
      'billing.receipt_pricing_complete': moneyDiagnosticReceiptPricesComplete(value)
        && mappedReceipts === receiptPrices.length ? 1 : 0, 'billing.revision': revision, 'billing.price_known': referenced ? 1 : 0,
      'billing.price_complete': complete && referenced === prices.length ? 1 : 0 });
  });
}
export function finishTaskTrace(session: SessionIdentity, generation: number, event?: AgentEvent): void {
  observe(() => {
    const s = state(); const turn = s?.value.turns.get(key(session, generation));
    if (!s || !turn) return;
    if (turn.closed) {
      if (event && turn.root) captureProductTerminal(s.recording, turn.root, event, false, turn.nativeLayoutProof);
      return;
    }
    if (!turn.root) start(session, turn, s.recording, false);
    finishInputAcceptance(turn);
    turn.closed = true;
    const data = record(event?.data);
    appendTaskUsage(s.recording, turn.root, event?.source === 'claude-code' ? claudeTaskUsage(data) : data.usage);
    const cancelled = data.cancelled === true || data.interrupted === true || data.stopped === true
      || data.status === 'cancelled' || data.status === 'interrupted';
    const ok = event?.type === 'done' && !cancelled && data.status !== 'failed' && data.is_error !== true;
    if (event && turn.root && !session.agentDeviceId && !session.remoteHostId)
      captureProductTerminal(s.recording, turn.root, event, ok && s.value.current.get(session.id) === turn && event.sessionInstanceId === session.instanceId
        && event.sessionTurnGeneration === generation, turn.nativeLayoutProof);
    turn.firstText?.end(false, { 'task.unfinished': 1 }); turn.firstText = undefined;
    turn.inputConversion?.end(undefined, { 'task.unfinished': 1 }); turn.inputConversion = undefined;
    for (const response of turn.responses.values()) {
      response.first?.end(undefined, { 'task.unfinished': 1 });
      response.span.end(undefined, { 'task.unfinished': 1 });
    }
    turn.responses.clear();
    turn.sdk?.end(ok); turn.sdk = undefined;
    finishClaudeToolOutcomes(turn, s.recording);
    for (const span of turn.tools.values()) span.end(false, { 'task.unfinished': 1 });
    turn.tools.clear();
    for (const span of turn.waits.values()) span.end(undefined, { 'task.unfinished': 1 });
    turn.waits.clear();
    // Native background subagents may outlive this foreground turn. Their own terminal closes them.
    // Only the owning foreground product event establishes terminal provenance.
    const observedTerminal = event && event.source === session.agentKind &&
      event.sessionInstanceId === session.instanceId && event.sessionTurnGeneration === generation &&
      !event.hostProjection && !event.runtimeRecovery && event.turnScope !== 'background' && data.silentStop !== true &&
      (event.type === 'done' || (event.type === 'error' && data.isTerminal !== false));
    turn.root?.end(ok, { 'task.session': turn.sessionOrdinal, 'task.turn': turn.ordinal,
      'task.cancelled': cancelled ? 1 : 0,
      ...(observedTerminal ? { 'task.terminal_event_observed': 1 } : {}),
      'task.remote': session.remoteHostId || session.agentDeviceId ? 1 : 0 });
  });
}
/** Session can reserve the same generation again after an undispatched attempt. */
export function abandonTaskTraceAttempt(session: SessionIdentity, generation: number): void {
  observe(() => {
    const s = state();
    const id = key(session, generation);
    const turn = s?.value.turns.get(id);
    if (!s || !turn) return;

    finishTaskTrace(session, generation);
    if (!turn.closed) return;
    // The ended span remains in the recording. Release only its live lookup.
    s.value.turns.delete(id);
    if (s.value.current.get(session.id) === turn) s.value.current.delete(session.id);
  });
}

export function disposeTaskTrace(session: SessionIdentity): void {
  observe(() => {
    const s = state(); if (!s) return;
    for (const [id, turn] of s.value.turns) {
      if (!id.startsWith(`${session.instanceId}:`)) continue;
      finishTaskTrace(session, turn.generation);
      s.value.turns.delete(id);
    }
    for (const [id, span] of s.value.tasks) {
      if (id.startsWith(`${session.instanceId}:`)) {
        span.end(false, { 'task.unfinished': 1 }); s.value.tasks.delete(id);
      }
    }
    if (s.value.current.get(session.id)?.sessionOrdinal === s.value.sessions.get(session.instanceId))
      s.value.current.delete(session.id);
  });
}
export function observeTaskTraceEvent(session: SessionIdentity, event: AgentEvent): void {
  observe(() => {
    const s = state();
    if (!s || event.runtimeRecovery || event.hostProjection || event.sessionInstanceId !== session.instanceId
      || event.sessionTurnGeneration === undefined) return;
    const turn = s.value.turns.get(key(session, event.sessionTurnGeneration));
    if (!turn?.root) return; // Never manufacture a complete turn from a mid-recording event.
    const data = record(event.data);
    if (event.type === 'agent_task_update') {
      const id = data.taskId;
      if (typeof id !== 'string') return;
      const taskKey = `${session.instanceId}:${id}`;
      let span = s.value.tasks.get(taskKey);
      if (!span && !turn.closed && data.status === 'running' && !s.value.seenTasks.has(taskKey)
        && s.value.count < 3000) {
        s.value.seenTasks.add(taskKey); s.value.count++;
        const tool = typeof data.parentToolUseId === 'string' ? turn.tools.get(data.parentToolUseId) : undefined;
        span = child(s.recording, tool ?? turn.root, 'agent.native_task');
        if (span) s.value.tasks.set(taskKey, span);
      }
      if (span && ['completed', 'failed', 'stopped'].includes(String(data.status))) {
        span.end(data.status === 'completed', { 'task.cancelled': data.status === 'stopped' ? 1 : 0 });
        s.value.tasks.delete(taskKey);
      }
      return;
    }
    if (turn.closed || event.turnScope === 'background') return;
    if (event.type === 'compact_boundary' && ['codex', 'claude-code', 'pi'].includes(event.source ?? '')
      && s.value.count < 3000) {
      // A receipt at Main, not a synthetic span spanning the provider's work.
      // Pi/Codex pair native start/end locally; Claude only reports SDK metadata.
      s.value.count++;
      const receipt = child(s.recording, turn.sdk ?? turn.root, 'agent.compaction.receipt');
      const duration = data.durationMs;
      const validDuration = typeof duration === 'number' && Number.isFinite(duration) && duration >= 0;
      const preTokens = data.preTokens;
      const postTokens = data.postTokens;
      receipt?.annotate({
        'agent.compaction.duration_known': validDuration ? 1 : 0,
        'agent.compaction.trigger_manual': data.trigger === 'manual' ? 1 : 0,
        ...(validDuration ? { [event.source === 'claude-code'
          ? 'agent.compaction.sdk_reported_ms' : 'agent.compaction.local_interval_ms']: duration } : {}),
        ...(typeof preTokens === 'number' && Number.isFinite(preTokens) && preTokens > 0
          ? { 'agent.compaction.pre_tokens': preTokens } : {}),
        ...(typeof postTokens === 'number' && Number.isFinite(postTokens) && postTokens > 0
          ? { 'agent.compaction.post_tokens': postTokens } : {}),
      });
      receipt?.end(undefined);
    }
    const timing = record(data.diagnosticTiming);
    const deliveryMs = !session.agentDeviceId && event.source === 'codex'
      && timing.origin === performance.timeOrigin && typeof timing.receivedAt === 'number'
      && Number.isFinite(timing.receivedAt) && timing.receivedAt >= 0
      ? performance.now() - timing.receivedAt : undefined;
    // Only explicit translator provenance can establish a reported model. Generic metadata
    // may contain configuration fallbacks or a child model and must not label the whole SDK turn.
    const review = record(data.guardianObservation);
    if (event.type === 'status' && event.source === 'codex' && !session.remoteHostId && !session.agentDeviceId
      && typeof review.reviewId === 'string') {
      const id = `guardian:${review.reviewId}`;
      if (review.phase === 'start' && !turn.waits.has(id) && turn.waits.size < 128) {
        const tool = typeof review.toolUseId === 'string' ? turn.tools.get(review.toolUseId) : undefined;
        const span = child(s.recording, tool ?? turn.sdk ?? turn.root, 'agent.approval.automatic');
        if (span) turn.waits.set(id, span);
      } else if (review.phase === 'end') {
        const span = turn.waits.get(id);
        if (typeof review.providerDurationMs === 'number')
          span?.annotate({ 'tool.provider_review_ms': review.providerDurationMs });
        span?.end(undefined); turn.waits.delete(id);
      }
    }
    const retry = record(data.retryObservation);
    if (event.type === 'status' && !session.agentDeviceId
      && ((event.source === 'claude-code' && retry.boundary === 'claude-api-retry')
        || (event.source === 'pi' && retry.boundary === 'pi-auto-retry'))
      && typeof retry.attempt === 'number' && Number.isSafeInteger(retry.attempt) && retry.attempt > 0) {
      const receipt = child(s.recording, turn.sdk ?? turn.root, session.remoteHostId ? 'gen_ai.retry.notice_received' : 'gen_ai.retry.notice');
      receipt?.annotate({ 'gen_ai.retry.attempt': retry.attempt, 'gen_ai.retry.request_link_known': 0 });
      if (typeof retry.plannedDelayMs === 'number')
        receipt?.annotate({ 'gen_ai.retry.planned_delay_ms': retry.plannedDelayMs });
      if (typeof retry.noResponseWaitedMs === 'number') receipt?.annotate({ 'gen_ai.retry.no_response_waited_ms': retry.noResponseWaitedMs });
      if (typeof retry.noResponseRetryWindowMs === 'number') receipt?.annotate({ 'gen_ai.retry.next_header_window_ms': retry.noResponseRetryWindowMs });
      // Receipt only: neither a measured backoff nor a provider request span.
      receipt?.end(undefined);
    }
    const observation = record(data.responseObservation);
    const boundary = observation.boundary;
    const supported = event.type === 'status' && !session.agentDeviceId
      && ((event.source === 'claude-code' && boundary === 'claude-response-stream')
        || (event.source === 'pi' && boundary === 'pi-assistant-message'));
    const sequence = observation.sequence;
    if (supported && typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence > 0) {
      const response = turn.responses.get(sequence);
      if (observation.phase === 'start' && !response && turn.responses.size < 128) {
        const span = child(s.recording, turn.sdk ?? turn.root,
          (boundary === 'claude-response-stream' ? 'gen_ai.response_stream.claude' : 'gen_ai.assistant_message.pi')
            + (session.remoteHostId ? '_received' : ''));
        if (span) {
          span.annotate({ 'gen_ai.request.sequence': sequence, 'gen_ai.request_start_observed': 0,
            'task.remote_receipt': session.remoteHostId ? 1 : 0 });
          if (boundary === 'claude-response-stream') {
            span.model(observation.model, true);
            if (typeof observation.model === 'string') span.annotate({ 'gen_ai.model_source.claude_message_start': 1 });
          }
          turn.responses.set(sequence, { span, first: child(s.recording, span, session.remoteHostId ? 'gen_ai.wait_first_content_received' : 'gen_ai.wait_first_content') });
        }
      } else if (response && observation.phase === 'first-content') {
        response.first?.end(true); response.first = undefined;
      } else if (response && (observation.phase === 'end' || observation.phase === 'superseded')) {
        if (observation.phase === 'end' && boundary === 'pi-assistant-message' && typeof observation.model === 'string') {
          response.span.model(observation.model, true);
          response.span.annotate({ 'gen_ai.model_source.pi_response_model': 1 });
        }
        response.first?.end(undefined, { 'task.unfinished': 1 });
        response.span.end(observation.phase === 'end' && observation.failed !== true,
          observation.phase === 'superseded' ? { 'task.unfinished': 1 } : {});
        turn.responses.delete(sequence);
      }
    }
    if (event.type === 'text' && hasUserVisibleText(data.text) && turn.firstText) {
      turn.firstText.end(true); turn.firstText = undefined;
    }
    const localClaudeTool = session.agentKind === 'claude-code' && event.source === 'claude-code'
      && !session.remoteHostId && !session.agentDeviceId;
    const parentToolId = typeof event.agentMeta?.parentUuid === 'string' ? event.agentMeta.parentUuid : undefined;
    if (localClaudeTool && event.type === 'tool_use' && typeof data.toolUseId === 'string') {
      const prior = turn.claudeToolResults.get(data.toolUseId);
      if (prior) { prior.starts++; if (prior.parent !== parentToolId) prior.invalid = true; }
    }
    if (event.type === 'tool_use' && typeof data.toolUseId === 'string' && !turn.knownTools.has(data.toolUseId)
      && s.value.count < 3000) {
      s.value.count++;
      const span = child(s.recording, turn.sdk ?? turn.root, 'agent.tool.observed');
      span?.annotate({ 'task.remote_receipt': session.remoteHostId || session.agentDeviceId ? 1 : 0 });
      turn.knownTools.set(data.toolUseId, span);
      if (deliveryMs !== undefined && deliveryMs >= 0) span?.annotate({ 'tool.started_delivery_ms': deliveryMs });
      if (span) {
        turn.tools.set(data.toolUseId, span);
        if (localClaudeTool) turn.claudeToolResults.set(data.toolUseId, {
          span, parent: parentToolId, starts: 1, fullResults: 0,
        });
      }
    }
    if (event.type === 'tool_result_full' || event.type === 'tool_result') {
      const ids = typeof data.toolUseId === 'string' ? [data.toolUseId] : Array.isArray(data.toolUseIds) ? data.toolUseIds : [];
      for (const id of ids) {
        if (typeof id !== 'string') continue;
        if (localClaudeTool) {
          const result = turn.claudeToolResults.get(id);
          if (result) {
            if (result.parent !== parentToolId) continue;
            result.endedAt ??= now();
            if (event.type === 'tool_result_full') {
              result.fullResults++;
            }
          }
        }
        // Provider execution duration is distinct from the host-observed tool interval.
        // It is neither CPU time nor proof of a particular startup/approval breakdown.
        turn.tools.get(id)?.end(typeof data.isError === 'boolean' ? !data.isError : undefined,
          { ...(typeof data.providerDurationMs === 'number' ? { 'tool.provider_execution_ms': data.providerDurationMs } : {}),
            ...(deliveryMs !== undefined && deliveryMs >= 0 ? { 'tool.result_delivery_ms': deliveryMs } : {}) },
          localClaudeTool ? turn.claudeToolResults.get(id)?.endedAt : undefined);
        turn.tools.delete(id);
      }
    }
  });
}

/** Called after Main reserves the durable assistant ID, before it broadcasts the text. */
export function noteTaskReplyBroadcast(session: SessionIdentity, event: AgentEvent, persistId: string | undefined): void {
  observe(() => {
    const s = state();
    if (!s) return;
    if (event.type !== 'text' || event.runtimeRecovery || event.hostProjection
      || event.turnScope === 'background' || event.sessionInstanceId !== session.instanceId
      || event.sessionTurnGeneration === undefined || session.agentDeviceId
      || !hasUserVisibleText(record(event.data).text)
      || !persistId || persistId.length > 128 || session.id.length > 128) return;
    const turn = s.value.turns.get(key(session, event.sessionTurnGeneration));
    if (!turn?.root) return;
    const streamKey=deliveryKey(session.id,persistId);
    if(!s.value.streamRows.has(streamKey) && s.value.streamRows.size<3000)s.value.streamRows.set(streamKey,turn);
    if (!session.remoteHostId) captureFinalBroadcast(s.recording, turn.root, event, session.id, persistId, turn.nativeLayoutProof);
    if (turn.closed || s.value.replyReceipts.size >= 3000) return;
    const receiptKey = deliveryKey(session.id, persistId);
    if (s.value.replyReceipts.has(receiptKey)) return;
    s.value.replyReceipts.set(receiptKey, { turn, broadcastAt: now() });
  });
}

/** Main receipt times use Main's own clock; renderer supplies only its internal lag. */
export function observeTaskReplyReceipt(receipt: PerformanceReplyReceipt): void {
  observe(() => {
    const s = state();
    if (receipt.stage === 'final-ingress' || receipt.stage === 'final-layout') {
      if (s) captureFinalLayoutReceipt(s.recording, receipt);
      return;
    }
    if(receipt.stage==='stream-commit'){
      const turn=s?.value.streamRows.get(deliveryKey(receipt.sessionId,receipt.persistId));
      if(!s || !turn?.root || s.value.current.get(receipt.sessionId)!==turn || s.value.count>=3000)return;
      const at=now(),span=child(s.recording,turn.root,'agent.ui.stream_commit',at);
      if(span){s.value.count++;span.end(undefined,{'reply.stream.oldest_age_ms':receipt.oldestAgeMs,
        'reply.stream.latest_age_ms':receipt.latestAgeMs,'reply.stream.delta_count':receipt.deltaCount,
        'reply.stream.store_batch_count':receipt.storeBatchCount},at);}
      return;
    }
    const entry = s?.value.replyReceipts.get(deliveryKey(receipt.sessionId, receipt.persistId));
    if (!s || !entry) return;
    if (receipt.stage === 'ingress') {
      if (entry.ingressAt !== undefined) return;
      entry.ingressAt = now();
      child(s.recording, entry.turn.root, 'agent.ui.wait_renderer_ingress_receipt', entry.broadcastAt)
        ?.end(true, {}, entry.ingressAt);
      return;
    }
    if (entry.ingressAt === undefined || entry.committed) return;
    entry.committed = true;
    child(s.recording, entry.turn.root, 'agent.ui.wait_dom_commit_receipt', entry.ingressAt)
      ?.end(true, { 'agent.ui.renderer_lag_ms': receipt.rendererLagMs }, now());
    s.value.replyReceipts.delete(deliveryKey(receipt.sessionId, receipt.persistId));
  });
}

/** Measures the host interaction router's whole wait; does not equate it to human thinking time. */
export function observeTaskTraceInteraction(session: SessionIdentity, requestId: string, starting: boolean): void {
  observe(() => {
    const s = state(); const turn = s?.value.current.get(session.id);
    if (!s || !turn?.root || turn.closed) return;
    if (starting && !turn.waits.has(requestId) && s.value.count < 3000) {
      s.value.count++;
      const span = child(s.recording, turn.root, 'agent.interaction.wait');
      if (span) turn.waits.set(requestId, span);
    } else if (!starting) {
      turn.waits.get(requestId)?.end(true); turn.waits.delete(requestId);
    }
  });
}
