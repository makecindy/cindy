import { materializeToolProcessMedia } from '../cindy-media/toolProcessMedia.js';
vi.mock('../cindy-media/toolProcessMedia.js', () => ({ materializeToolProcessMedia: vi.fn(async () => [
  { kind: 'image', url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' },
]) }));
vi.mock('../localDb/client/current.js', () => ({ getDbClient: vi.fn(() => ({ drizzle: {} })) }));
import type { PendingSamplingSettlement } from '../assistantSamplingSettlement.js';
import type { Message } from '../../renderer/lib/ccAgent.types';
const settlements = vi.hoisted(() => ({ entries: new Map<string, PendingSamplingSettlement>(), sequence: 0 }));
vi.mock('../assistantSamplingSettlement.js', () => ({ assistantSamplingSettlements: {
  put(entry: Omit<PendingSamplingSettlement, 'file'>) {
    const file = `${ownerScopeState.scope.ownerScopeKey}/${++settlements.sequence}`;
    const stored = { ...entry, file };
    settlements.entries.set(file, stored);
    return stored;
  },
  list(sessionId: string) { return [...settlements.entries.values()].filter(entry =>
    entry.sessionId === sessionId && entry.file.startsWith(`${ownerScopeState.scope.ownerScopeKey}/`)); },
  acknowledge(entry: PendingSamplingSettlement) { settlements.entries.delete(entry.file); },
} }));
vi.mock('../botTaskReplyResults.js', () => ({ readTaskResultsForReply: vi.fn(async () => []) }));
import { readTaskResultsForReply } from '../botTaskReplyResults.js';
/**
 * messagePersistBroadcaster.test.ts
 * ---------------------------------------------------------------------------
 * F1-a Option C:tool_result 的内容重排(summary↔全文、buffer、eager-create、多
 * toolUseId 归并、done orphan)在收口到 main 后,逻辑全在 messagePersistBroadcaster。
 * 这里覆盖那套解析 + 落库:
 *   - 返回的 { persistId, content } 与实际落库内容**同源同值**(Option C 不 diverge 的命门);
 *   - 两种到达顺序都最终落全文;buffer / eager-create / done-orphan 三条路径;
 *   - 幂等(内容未变不重复 update)、guard。
 * ACP 补参回归（PR #11549）：待执行调用没有参数，稍后补参数时更新同一个持久化行并广播给控制端。
 *
 * createMessage / updateMessageContent(better-sqlite3 路径)被 mock 掉,只断言调用入参;
 * 落库走模块内 writeChain microtask,断言前先 flush 一个宏任务边界。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AutoResumeBookkeeping } from '../maker-ipc/autoResumeBookkeeping.js';
import { createSessionBindingLifecycle } from '../maker-ipc/sessionBindingLifecycle.js';

it.each([false, true])('retires old native items on same-kind instance replacement (buffered=%s)', async buffered => {
  const sessionId = `sampling-replacement-${buffered}`;
  clearSessionPersistState(sessionId);
  const bindings = createSessionBindingLifecycle({
    log: { warn: vi.fn() }, restoreInteractionListener: vi.fn(), beforeReplace: vi.fn(),
    onBind: () => noteSessionAgentKind(sessionId, 'codex'), broadcastStatus: vi.fn(),
    captureCloseContext: () => null, cleanupClosedSession: vi.fn(), beforeCloseTeardown: vi.fn(), finalizeClosedSession: vi.fn(),
  });
  const session = () => ({ id: sessionId, onStatusChange: vi.fn(() => () => {}), setInteractionListener: vi.fn() });
  const first = session();
  bindings.beginBinding(first);
  const oldEpoch = getAssistantSamplingRuntimeId(sessionId);
  const oldId = onAssistantTextEvent(sessionId, { agentMessageId: 'reused-item', text: 'retained prose', isFinal: !buffered }, null);
  expect(bindings.beginBinding(first)).toBeNull();
  expect(getAssistantSamplingRuntimeId(sessionId)).toBe(oldEpoch);
  bindings.beginBinding(session());
  const newEpoch = getAssistantSamplingRuntimeId(sessionId);
  expect(newEpoch).not.toBe(oldEpoch);
  // Even identical replayed prose/item IDs belong to the new native runtime.
  const newId = onAssistantTextEvent(sessionId, { agentMessageId: 'reused-item', text: 'retained prose', isFinal: true }, null);
  expect(newId).not.toBe(oldId);
  onAssistantSamplingAccepted(sessionId);
  await drainPersistQueue();
  expect(createMessage).toHaveBeenCalledWith(sessionId, expect.objectContaining({ clientId: oldId,
    agentMeta: expect.objectContaining({ samplingAttemptPending: { runtimeId: oldEpoch } }) }), expect.anything());
  expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalledWith(sessionId, oldId, expect.anything());
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(sessionId, newId, { samplingAttemptPending: false });
  clearSessionPersistState(sessionId);
});

// #6351: a completed text item can still belong to a failed sampling request.
// The observable contract is durable metadata plus the existing row broadcast;
// original text, successful retries and other turns/sessions must stay intact.
it('marks exact failed assistant items, including a live block, without rewriting prose', async () => {
  const sessionId = 'sampling-failure';
  const otherSession = 'sampling-other-session';
  clearSessionPersistState(sessionId);
  clearSessionPersistState(otherSession);
  const first = onAssistantTextEvent(sessionId, { agentMessageId: 'failed-1',
    text: 'First opening', isFinal: true, isFullText: true }, null);
  const second = onAssistantTextEvent(sessionId, { agentMessageId: 'failed-2',
    text: 'Partial opening', isFinal: false }, null);
  onAssistantTextEvent(otherSession, { agentMessageId: 'failed-1',
    text: 'Other session', isFinal: true }, null);
  onAssistantAttemptFailure(sessionId, { assistantAttemptFailure: {
    threadId: 'native-thread', turnId: 'native-turn', attempt: 1,
    agentMessageIds: ['failed-1', 'failed-2', 'unknown-item'],
  } });
  // A textless completion after this failure must not seal the failed reply.
  expect(consumeLastTopLevelAssistantPersistId(sessionId)).toBeUndefined();
  onAssistantTextEvent(sessionId, { agentMessageId: 'success',
    text: 'Successful opening', isFinal: true, isFullText: true }, null);
  await drainPersistQueue();
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(sessionId, first, {
    failedSamplingAttempt: { threadId: 'native-thread', turnId: 'native-turn', attempt: 1, itemId: 'failed-1' },
    samplingAttemptPending: false,
    turnCompleted: false,
  });
  expect(createMessage).toHaveBeenCalledWith(sessionId, expect.objectContaining({
    clientId: second, content: 'Partial opening', agentMeta: expect.objectContaining({
      failedSamplingAttempt: { threadId: 'native-thread', turnId: 'native-turn', attempt: 1, itemId: 'failed-2' },
    }),
  }), expect.anything());
  expect(createMessage).toHaveBeenCalledWith(sessionId, expect.objectContaining({
    content: 'Successful opening', agentMeta: { agentMessageId: 'success' },
  }), expect.anything());
  expect(updateMessageContent).not.toHaveBeenCalled();
  expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledWith(sessionId, first, expect.anything());
  expect(vi.mocked(patchMessageAgentMetaWithResult).mock.calls.every(([id]) => id === sessionId)).toBe(true);
  resetTurnPersistState(sessionId);
  vi.mocked(patchMessageAgentMetaWithResult).mockClear();
  onAssistantAttemptFailure(sessionId, { assistantAttemptFailure: {
    threadId: 'native-thread', turnId: 'native-turn', attempt: 1, agentMessageIds: ['failed-1'],
  } });
  await drainPersistQueue();
  expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
  clearSessionPersistState(sessionId);
  clearSessionPersistState(otherSession);
});

// A completed item is durable before its sampling request succeeds. Protect that
// interval, but release accepted pre-tool text without waiting for the whole turn.
it('persists native sampling uncertainty and releases exact accepted items without reviving failed ones', async () => {
  const sessionId = 'pending-sampling';
  clearSessionPersistState(sessionId);
  noteSessionAgentKind(sessionId, 'codex');
  noteAgentMeta(sessionId, { model: 'test-model' });
  const text = (id: string) => onAssistantTextEvent(sessionId, { agentMessageId: id, text: id, isFinal: true, isFullText: true }, null);
  const accepted = onAssistantTextEvent(sessionId, { agentMessageId: 'accepted', text: 'accepted' }, null);
  flushAssistantBlock(sessionId);
  const failed = text('failed');
  await drainPersistQueue();
  expect(createMessage).toHaveBeenCalledWith(sessionId, expect.objectContaining({ clientId: accepted,
    agentMeta: { agentMessageId: 'accepted', model: 'test-model', samplingAttemptPending: { runtimeId: expect.any(String) } } }), expect.anything());
  onAssistantAttemptFailure(sessionId, { assistantAttemptFailure: {
    threadId: 't', turnId: 'u', attempt: 1, agentMessageIds: ['failed'],
  } });
  onAssistantSamplingAccepted(sessionId, ['accepted', 'failed']);
  await drainPersistQueue();
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(sessionId, failed, expect.objectContaining({
    failedSamplingAttempt: expect.anything(), samplingAttemptPending: false,
  }));
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(sessionId, accepted, { samplingAttemptPending: false });
  const patches = vi.mocked(patchMessageAgentMetaWithResult).mock.calls.filter(([id, clientId]) => id === sessionId && clientId === failed);
  expect(patches).toHaveLength(1);
  // Late calibration of an already accepted item must not put it back in pending.
  text('accepted');
  await drainPersistQueue();
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(sessionId, accepted, expect.objectContaining({ samplingAttemptPending: false }));
  const final = text('final');
  onAssistantSamplingAccepted(sessionId);
  await drainPersistQueue();
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(sessionId, final, { samplingAttemptPending: false });
  clearSessionPersistState(sessionId);
});

it.each(['accepted', 'failed'])('retries a rejected %s metadata patch and retires its native runtime on close', async outcome => {
  const sessionId = `sampling-retry-${outcome}`;
  clearSessionPersistState(sessionId);
  noteSessionAgentKind(sessionId, 'codex');
  const runtimeId = getAssistantSamplingRuntimeId(sessionId);
  const persistId = onAssistantTextEvent(sessionId, { agentMessageId: 'item', text: 'retained locally', isFinal: true }, null);
  await drainPersistQueue();
  vi.mocked(patchMessageAgentMetaWithResult).mockRejectedValueOnce(new Error('transient write failure'));
  if (outcome === 'accepted') onAssistantSamplingAccepted(sessionId);
  else onAssistantAttemptFailure(sessionId, { assistantAttemptFailure: {
    threadId: 't', turnId: 'u', attempt: 1, agentMessageIds: ['item'],
  } });
  await drainPersistQueue();
  // Close before any mirror read: the durable intent must outlive runtime cleanup.
  clearSessionPersistState(sessionId);
  vi.mocked(patchMessageAgentMetaWithResult).mockRejectedValueOnce(new Error('still unavailable after restart'));
  expect(await flushAssistantSamplingMetadata(sessionId)).toBe(false);
  expect(await flushAssistantSamplingMetadata(`${sessionId}-unrelated`)).toBe(true);
  expect(await flushAssistantSamplingMetadata(sessionId)).toBe(true);
  expect(patchMessageAgentMetaWithResult).toHaveBeenLastCalledWith(sessionId, persistId, expect.objectContaining({ samplingAttemptPending: false }));
  const patches = vi.mocked(patchMessageAgentMetaWithResult).mock.calls.filter(([id]) => id === sessionId);
  expect(patches).toHaveLength(3);
  if (outcome === 'failed') expect(patches[1]![2]).toHaveProperty('failedSamplingAttempt');
  clearSessionPersistState(sessionId);
  expect(getAssistantSamplingRuntimeId(sessionId)).toBeNull();
  noteSessionAgentKind(sessionId, 'codex');
  expect(getAssistantSamplingRuntimeId(sessionId)).not.toBe(runtimeId);
  clearSessionPersistState(sessionId);
});

vi.mock('../localDb/ipc/messages.js', () => ({
  broadcastMessageAgentMetaUpdate: vi.fn(async () => true),
  broadcastMessageRow: vi.fn(),
  broadcastMessageDeleted: vi.fn(),
  discardPersistedAssistantMessage: vi.fn(async () => true),
  createMessage: vi.fn(async () => ({}) as unknown),
  findVisibleToolUseMessageByAliases: vi.fn(async () => null),
  patchMessageAgentMetaWithResult: vi.fn(async (_sessionId, _clientId, patch) => ({
    previous: {},
    next: patch,
  })),
  updateMessageContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('../localDb/subagentRuns.js', () => ({
  getSubagentRunDetail: vi.fn(async () => null),
}));

vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../localDb/codexPlanState.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../localDb/codexPlanState.js')>()),
  markCodexPlanInterrupted: vi.fn(async () => undefined),
  writeCodexPlanTerminal: vi.fn(async () => undefined),
  writeCodexPlanUpdate: vi.fn(async () => undefined),
  readCodexPlanState: vi.fn(async () => null),
}));

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
const ownerScopeState = vi.hoisted(() => ({
  current: true,
  scope: { ownerScopeKey: 'owner-a', ownerStamp: undefined },
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }] },
}));
vi.mock('../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => ownerScopeState.scope),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => ownerScopeState.current),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));

import {
  broadcastMessageAgentMetaUpdate,
  broadcastMessageRow,
  broadcastMessageDeleted,
  discardPersistedAssistantMessage,
  createMessage,
  findVisibleToolUseMessageByAliases,
  patchMessageAgentMetaWithResult,
  updateMessageContent,
} from '../localDb/ipc/messages.js';
import { getSubagentRunDetail } from '../localDb/subagentRuns.js';
import {
  markCodexPlanInterrupted,
  readCodexPlanState,
  writeCodexPlanTerminal,
  writeCodexPlanUpdate,
} from '../localDb/codexPlanState.js';
import {
  recordMediaToolResult,
  __resetMediaToolResultPoolForTesting,
} from '../mcp-integrations/mediaToolResultFallback.js';
import {
  persistToolProcessMedia,
  onToolUseEvent,
  onAgentTaskUpdateEvent,
  persistCodexPlanOnDone,
  persistCodexPlanOnTerminalError,
  persistSessionPlanOnDone,
  persistSessionPlanOnTerminalError,
  persistSessionPlanOnTurnEnd,
  onToolResultEvent,
  onToolResultFullEvent,
  prepareSyntheticToolEventForBroadcast,
  onAssistantTextEvent,
  onAssistantAttemptFailure,
  onAssistantSamplingAccepted,
  flushAssistantSamplingMetadata,
  getAssistantSamplingRuntimeId,
  drainPersistQueue,
  onStandaloneTextEvent,
  getSessionTextSnapshot,
  onInteractionMessage,
  onInteractionResolved,
  onThinkingEvent,
  getSessionThinkingSnapshots,
  clearSessionThinkingSnapshots,
  flushAssistantBlock,
  sealAssistantBlockForLateFinal,
  flushOrphanToolResults,
  isSuccessfulCodexDoneEventData,
  onTurnErrorEvent,
  captureDeferredTurnError,
  persistDeferredTurnError,
  reserveTurnErrorPersistId,
  releaseReservedTurnErrorPersistId,
  whenTurnErrorPersisted,
  resetTurnPersistState,
  clearCodexPlanRowsForSession,
  clearSessionPersistState,
  consumeLastAssistantPersistId,
  consumeLastTopLevelAssistantPersistId,
  markAssistantTurnCompleted,
  markAssistantTurnFailed,
  noteSessionClearBoundary,
  noteSessionAgentKind,
  noteAgentMeta,
  enqueueDurableWrite,
  noteTurnStarted,
  saveTurnStartedAtForDeferred,
  preserveTurnPersistStateForBackground,
  redactToolInputForUntrustedBoundary,
} from '../messagePersistBroadcaster.desktop.js';

const SESSION = 'sess-tr';
const FULL =
  '{"ok":true,"text":"...","xdt_image_urls":["xdt-image://feishu-media-images/abc.jpg"]}';
const SUMMARY = 'tool finished';

// 落库走 writeChain microtask,断言前 flush 一个宏任务边界把队列排空。
const flushWrites = () => new Promise((resolve) => setTimeout(resolve, 0));

const broadcastGuard = () => expect.objectContaining({ shouldBroadcast: expect.any(Function) });
const terminalSubagentObservation = (taskId: string, parentToolUseId?: string) => ({
  subagentObservation: {
    kind: 'terminal',
    logicalSubagentId: taskId,
    ...(parentToolUseId ? { parentToolUseId } : {}),
  },
});

// Unit: a commentary-only turn may pause before the next tool or final. Exercise the
// real stream assembler and writer: no draft, one complete row, while the turn is live.
it('makes completed plugin progress readable before the next event without flushing a later draft', async () => {
  const { persistSessionStreamEventCore } = await import('../maker-ipc/sessionEventStreamCore.js');
  const persistence = await import('../messagePersistBroadcaster.desktop.js');
  type Args = Parameters<typeof persistSessionStreamEventCore>;
  const session = { id: SESSION, agentKind: 'codex' } as Args[1];
  noteSessionAgentKind(SESSION, 'codex');
  const emit = (id: string, text: string, phase: string, isFinal: boolean) =>
    persistSessionStreamEventCore({
      persistence, orcaTeamServiceForEvents: null, log: { warn: vi.fn() }, broadcastSubagentRunsChanged: vi.fn(),
    }, session, { event: { type: 'text', source: 'codex', data: {
      text, agentMessageId: id, phase, isFinal, isFullText: isFinal,
    } }, eventAgentMeta: { replyToClientId: 'plugin-task:r' }, groupLaneInputClientId: 'plugin-task:r' });

  emit('progress', '检查', 'commentary', false);
  await drainPersistQueue();
  expect(createMessage).not.toHaveBeenCalled();
  emit('progress', '检查通过。', 'commentary', true);
  emit('answer', '答案草稿', 'final_answer', false);
  emit('progress', '检查通过。', 'commentary', true);
  await drainPersistQueue();
  expect(createMessage).toHaveBeenCalledTimes(1);
  expect(createMessage).toHaveBeenCalledWith(SESSION, expect.objectContaining({
    role: 'assistant', content: '检查通过。', agentMeta: expect.objectContaining({ pluginProgressInputId: 'plugin-task:r' }),
  }), expect.anything());
  expect(persistence.getSessionTextSnapshot(SESSION)?.event.data.text).toBe('答案草稿');
});

// Unit, PR #12557: the stream writer must persist one plugin progress row at
// the Claude tool boundary. The Codex test above covers whole-item snapshots;
// Claude can stream two text blocks and then confirm each separately.
it('persists Claude multi-block plugin progress once at the tool boundary', async () => {
  const { persistSessionStreamEventCore } = await import('../maker-ipc/sessionEventStreamCore.js');
  const persistence = await import('../messagePersistBroadcaster.desktop.js');
  type Args = Parameters<typeof persistSessionStreamEventCore>;
  const session = { id: SESSION, agentKind: 'claude-code' } as Args[1];
  const deps = {
    persistence,
    orcaTeamServiceForEvents: null,
    log: { warn: vi.fn() },
    broadcastSubagentRunsChanged: vi.fn(),
  };
  const inputId = 'plugin-task:r';
  const emit = (event: Args[2]['event'], eventAgentMeta: Args[2]['eventAgentMeta']) =>
    persistSessionStreamEventCore(deps, session, {
      event, eventAgentMeta, groupLaneInputClientId: inputId,
    });
  const meta = { stopReason: 'tool_use', replyToClientId: inputId };
  for (const text of ['First. ', 'Second.']) {
    emit({ type: 'text', source: 'claude-code', data: { text, isFinal: false } }, null);
  }
  for (const text of ['First. ', 'Second.']) {
    emit({ type: 'text', source: 'claude-code', data: { text, isFinal: true } }, meta);
  }
  emit({ type: 'tool_use', source: 'claude-code', data: {
    toolUseId: 'progress-tool', toolName: 'Read', input: {},
  } }, meta);
  await drainPersistQueue();

  const assistantRows = vi.mocked(createMessage).mock.calls
    .map(([, row]) => row)
    .filter((row) => row.role === 'assistant');
  expect(assistantRows).toEqual([
    expect.objectContaining({
      content: 'First. Second.',
      agentMeta: expect.objectContaining({ pluginProgressInputId: inputId }),
    }),
  ]);
});

// Unit: live Claude Code streams emit per-block assistant events with stop_reason=null
// before message_delta arrives, so relying on stopReason==='tool_use' dropped all live
// Claude plugin progress. The tool_use boundary must stamp progress directly on flush
// (or patch a burst-persisted row), while leaving the final answer unmarked.
it('marks Claude live-stream and burst progress at tool_use without stopReason, leaving final answers unmarked', async () => {
  const { persistSessionStreamEventCore } = await import('../maker-ipc/sessionEventStreamCore.js');
  const persistence = await import('../messagePersistBroadcaster.desktop.js');
  type Args = Parameters<typeof persistSessionStreamEventCore>;
  const session = { id: SESSION, agentKind: 'claude-code' } as Args[1];
  const deps = {
    persistence,
    orcaTeamServiceForEvents: null,
    log: { warn: vi.fn() },
    broadcastSubagentRunsChanged: vi.fn(),
  };
  const inputId = 'plugin-task:live-cc';
  const liveMeta = { uuid: 'u-1', requestId: 'msg_1', replyToClientId: inputId };
  const emit = (
    event: Args[2]['event'],
    eventAgentMeta: Args[2]['eventAgentMeta'] = liveMeta,
    groupLaneInputClientId: string | null = inputId,
  ) =>
    persistSessionStreamEventCore(deps, session, { event, eventAgentMeta, groupLaneInputClientId });

  // 1) Streaming progress block (stopReason omitted, matching live Claude CLI stream-json)
  emit({ type: 'text', source: 'claude-code', data: { text: '先查仓库列表。', isFinal: false } });
  emit({ type: 'text', source: 'claude-code', data: { text: '先查仓库列表。', isFinal: true } });
  emit({ type: 'tool_use', source: 'claude-code', data: { toolUseId: 'tu-1', toolName: 'Bash', input: {} } });
  emit({ type: 'tool_result', source: 'claude-code', data: { summary: 'ok', toolUseIds: ['tu-1'] } });

  // 2) Non-streaming burst progress block (no prior delta, stopReason omitted)
  const burst = emit({ type: 'text', source: 'claude-code', data: { text: '再核对权限。', isFinal: true } });
  emit({ type: 'tool_use', source: 'claude-code', data: { toolUseId: 'tu-2', toolName: 'Bash', input: {} } });
  emit({ type: 'tool_result', source: 'claude-code', data: { summary: 'ok', toolUseIds: ['tu-2'] } });

  // 3) Final answer (no subsequent tool_use)
  emit({ type: 'text', source: 'claude-code', data: { text: '最终结论。', isFinal: false } });
  emit({ type: 'text', source: 'claude-code', data: { text: '最终结论。', isFinal: true } });
  flushAssistantBlock(SESSION, liveMeta);
  resetTurnPersistState(SESSION);
  await drainPersistQueue();

  const assistantRows = vi.mocked(createMessage).mock.calls
    .map(([, row]) => row)
    .filter((row) => row.role === 'assistant');
  expect(assistantRows).toEqual([
    expect.objectContaining({
      content: '先查仓库列表。',
      agentMeta: expect.objectContaining({ replyToClientId: inputId, pluginProgressInputId: inputId }),
    }),
    expect.objectContaining({
      content: '再核对权限。',
      agentMeta: expect.not.objectContaining({ pluginProgressInputId: expect.anything() }),
    }),
    expect.objectContaining({
      content: '最终结论。',
      agentMeta: expect.not.objectContaining({ pluginProgressInputId: expect.anything() }),
    }),
  ]);
  expect(vi.mocked(patchMessageAgentMetaWithResult)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(patchMessageAgentMetaWithResult)).toHaveBeenCalledWith(
    SESSION,
    burst.persistId,
    { pluginProgressInputId: inputId },
  );
  expect(vi.mocked(broadcastMessageAgentMetaUpdate)).toHaveBeenCalledTimes(1);
});

// Unit: ineligible Claude events (subagent, runtimeRecovery, human steer, background) must
// never be promoted as plugin progress, while a parallel subagent tool_use must not drop
// main-thread text from being promoted when the main thread later calls its own tool.
it('enforces eligibility guards for deferred Claude plugin progress promotion', async () => {
  const { persistSessionStreamEventCore } = await import('../maker-ipc/sessionEventStreamCore.js');
  const persistence = await import('../messagePersistBroadcaster.desktop.js');
  type Args = Parameters<typeof persistSessionStreamEventCore>;
  const session = { id: SESSION, agentKind: 'claude-code' } as Args[1];
  const deps = {
    persistence,
    orcaTeamServiceForEvents: null,
    log: { warn: vi.fn() },
    broadcastSubagentRunsChanged: vi.fn(),
  };
  const inputId = 'plugin-task:guard-cc';
  const emit = (
    event: Args[2]['event'],
    eventAgentMeta: Args[2]['eventAgentMeta'],
    groupLaneInputClientId: string | null = inputId,
  ) =>
    persistSessionStreamEventCore(deps, session, { event, eventAgentMeta, groupLaneInputClientId });

  // Subagent text + subagent tool_use -> never promoted
  emit(
    { type: 'text', source: 'claude-code', data: { text: 'subagent note', isFinal: false } },
    { parentUuid: 'agent-1', replyToClientId: inputId },
  );
  emit(
    { type: 'tool_use', source: 'claude-code', data: { toolUseId: 'sub-tu', toolName: 'Read', input: {} } },
    { parentUuid: 'agent-1', replyToClientId: inputId },
  );

  // runtimeRecovery text followed by main tool_use -> never promoted
  emit(
    { type: 'text', source: 'claude-code', runtimeRecovery: true, data: { text: '正在重连', isFinal: true } },
    { replyToClientId: inputId },
  );
  emit(
    { type: 'tool_use', source: 'claude-code', data: { toolUseId: 'main-tu-0', toolName: 'Read', input: {} } },
    { replyToClientId: inputId },
  );

  // Human steer mid-block before tool_use -> never promoted
  emit(
    { type: 'text', source: 'claude-code', data: { text: '被插话截断', isFinal: false } },
    { replyToClientId: inputId },
    inputId,
  );
  emit(
    { type: 'tool_use', source: 'claude-code', data: { toolUseId: 'steer-tu', toolName: 'Read', input: {} } },
    { replyToClientId: 'human-steer' },
    'human-steer',
  );

  // Parallel subagent tool_use flushes main text without promoting; main tool_use then promotes it
  const mainText = emit(
    { type: 'text', source: 'claude-code', data: { text: '主线程进展', isFinal: false } },
    null,
    inputId,
  );
  emit(
    { type: 'tool_use', source: 'claude-code', data: { toolUseId: 'sub-tu-2', toolName: 'Read', input: {} } },
    { parentUuid: 'agent-1', replyToClientId: inputId },
    inputId,
  );
  emit(
    { type: 'text', source: 'claude-code', data: { text: '主线程进展', isFinal: true } },
    { parentUuid: 'agent-1', replyToClientId: inputId },
  );
  await drainPersistQueue();
  expect(vi.mocked(patchMessageAgentMetaWithResult)).not.toHaveBeenCalled();

  emit(
    { type: 'tool_use', source: 'claude-code', data: { toolUseId: 'main-tu-1', toolName: 'Read', input: {} } },
    { replyToClientId: inputId },
    inputId,
  );
  resetTurnPersistState(SESSION);
  await drainPersistQueue();

  const assistantRows = vi.mocked(createMessage).mock.calls
    .map(([, row]) => row)
    .filter((row) => row.role === 'assistant');
  for (const row of assistantRows) {
    expect(row.agentMeta).not.toEqual(expect.objectContaining({ pluginProgressInputId: expect.anything() }));
  }
  expect(vi.mocked(patchMessageAgentMetaWithResult)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(patchMessageAgentMetaWithResult)).toHaveBeenCalledWith(
    SESSION,
    mainText.persistId,
    { pluginProgressInputId: inputId },
  );
});

it.each(['claude-code', 'acp'] as const)('keeps late %s text snapshots from retargeting plugin progress', async (agentKind) => {
  const { persistSessionStreamEventCore } = await import('../maker-ipc/sessionEventStreamCore.js');
  const persistence = await import('../messagePersistBroadcaster.desktop.js');
  type Args = Parameters<typeof persistSessionStreamEventCore>;
  const session = { id: SESSION, agentKind } as Args[1];
  const inputId = 'plugin-task:late-snapshot';
  const emit = (event: Args[2]['event']) => persistSessionStreamEventCore({
    persistence,
    orcaTeamServiceForEvents: null,
    log: { warn: vi.fn() },
    broadcastSubagentRunsChanged: vi.fn(),
  }, session, {
    event: agentKind === 'claude-code' ? { ...event, source: 'claude-code' } : event,
    eventAgentMeta: null,
    groupLaneInputClientId: inputId,
  });
  const older = emit({ type: 'text', data: { text: '旧段', isFinal: true, isFullText: true, agentMessageId: 'old' } });
  const active = emit({ type: 'text', data: { text: '当前进展', isFinal: false, agentMessageId: 'live' } });
  const late = emit({ type: 'text', data: { text: '旧段补全', isFinal: true, isFullText: true, agentMessageId: 'old' } });
  expect(late.persistId).toBe(older.persistId);
  expect(getSessionTextSnapshot(SESSION)?.persistId).toBe(active.persistId);

  noteAgentMeta(SESSION, { parentUuid: 'unrelated-subagent', pluginProgressInputId: 'plugin-task:other' });
  emit({ type: 'tool_use', data: { toolUseId: 'live-tool', toolName: 'Read', input: {} } });
  await drainPersistQueue();

  const assistantRows = vi.mocked(createMessage).mock.calls.map(([, row]) => row).filter((row) => row.role === 'assistant');
  expect(assistantRows).toEqual([
    expect.objectContaining({ clientId: older.persistId, agentMeta: { agentMessageId: 'old' } }),
    expect.objectContaining({ clientId: active.persistId, agentMeta: { agentMessageId: 'live', pluginProgressInputId: inputId } }),
  ]);
  expect(vi.mocked(patchMessageAgentMetaWithResult)).not.toHaveBeenCalled();
});

// Unit: ACP flushes each segment (isFinal + isFullText) without stopReason before
// tool_use or thinking. A final answer split by the idle timer is still one answer,
// not progress, even when text resumes.
it('promotes ACP plugin progress at tool and thinking boundaries but not on an idle-split answer', async () => {
  const { persistSessionStreamEventCore } = await import('../maker-ipc/sessionEventStreamCore.js');
  const persistence = await import('../messagePersistBroadcaster.desktop.js');
  type Args = Parameters<typeof persistSessionStreamEventCore>;
  const session = { id: SESSION, agentKind: 'acp' } as Args[1];
  const deps = {
    persistence,
    orcaTeamServiceForEvents: null,
    log: { warn: vi.fn() },
    broadcastSubagentRunsChanged: vi.fn(),
  };
  const inputId = 'plugin-task:acp-run';
  const meta = { replyToClientId: inputId };
  const emit = (
    event: Args[2]['event'],
    groupLaneInputClientId: string | null = inputId,
  ) =>
    persistSessionStreamEventCore(deps, session, { event, eventAgentMeta: meta, groupLaneInputClientId });

  // Segment 1 -> tool_use (plus acpInputPatch must not double-patch)
  emit({ type: 'text', data: { text: '第一步查代码。', isFinal: false } });
  const seg1 = emit({ type: 'text', data: { text: '第一步查代码。', isFinal: true, isFullText: true } });
  emit({ type: 'tool_use', data: { toolUseId: 'acp-t1', toolName: 'read_file', input: {} } });
  emit({ type: 'tool_use', data: { toolUseId: 'acp-t1', toolName: 'read_file', input: { path: 'a.ts' }, acpInputPatch: true } });

  // Segment 2 -> thinking (start/delta/final) -> tool_use (must promote once at thinking start)
  emit({ type: 'text', data: { text: '\n\n', isFinal: false } });
  emit({ type: 'text', data: { text: '第二步分析。', isFinal: false } });
  const seg2 = emit({ type: 'text', data: { text: '\n\n第二步分析。', isFinal: true, isFullText: true } });
  emit({ type: 'thinking', data: { stage: 'start', blockId: 'acp-think-1', startedAt: 1000 } });
  emit({ type: 'thinking', data: { stage: 'delta', blockId: 'acp-think-1', text: 'reasoning' } });
  emit({ type: 'thinking', data: { stage: 'final', blockId: 'acp-think-1', text: 'reasoning', durationMs: 500 } });
  emit({ type: 'tool_use', data: { toolUseId: 'acp-t2', toolName: 'run_cmd', input: {} } });

  emit({ type: 'text', data: { text: '最终答复的前半段。', isFinal: false } });
  const seg3 = emit({ type: 'text', data: { text: '最终答复的前半段。', isFinal: true, isFullText: true } });
  emit({ type: 'text', data: { text: '后半段。', isFinal: false } });
  await drainPersistQueue();
  expect(vi.mocked(patchMessageAgentMetaWithResult).mock.calls.map(([, id]) => id)).toEqual([
    seg1.persistId,
    seg2.persistId,
  ]);

  const seg4 = emit({ type: 'text', data: { text: '后半段。', isFinal: true, isFullText: true } });
  resetTurnPersistState(SESSION);
  await drainPersistQueue();

  expect(vi.mocked(patchMessageAgentMetaWithResult).mock.calls).toEqual([
    [SESSION, seg1.persistId, { pluginProgressInputId: inputId }],
    [SESSION, seg2.persistId, { pluginProgressInputId: inputId }],
  ]);
  expect(seg4.persistId).toBeDefined();
  expect(seg3.persistId).not.toBe(seg4.persistId);
  const answerRows = vi.mocked(createMessage).mock.calls.map(([, row]) => row).filter(
    (row) => row.clientId === seg3.persistId || row.clientId === seg4.persistId,
  );
  expect(answerRows.map((row) => row.content)).toEqual(['最终答复的前半段。', '后半段。']);
  expect(answerRows.every((row) => !row.agentMeta?.pluginProgressInputId)).toBe(true);
});

// Unit: AcpUpdateTranslator flushes each assistant segment (isFinal + isFullText)
// before a later thinking block, steer, messageId switch, or tool update in the
// same turn and resets its segment buffer. Without committing the first segment,
// the second segment reuses the same persistId and overwrites the first report.
it('preserves earlier ACP in-turn assistant segments when a later thinking block and segment follow', async () => {
  const { persistSessionStreamEventCore } = await import('../maker-ipc/sessionEventStreamCore.js');
  const persistence = await import('../messagePersistBroadcaster.desktop.js');
  type Args = Parameters<typeof persistSessionStreamEventCore>;
  const session = { id: SESSION, agentKind: 'acp' } as Args[1];
  const deps = {
    persistence,
    orcaTeamServiceForEvents: null,
    log: { warn: vi.fn() },
    broadcastSubagentRunsChanged: vi.fn(),
  };
  const replyMeta = { replyToClientId: 'user-msg-1' };
  const emit = (event: Args[2]['event']) =>
    persistSessionStreamEventCore(deps, session, { event, eventAgentMeta: replyMeta });

  const firstDelta = emit({ type: 'text', data: { text: 'Full report part 1. ', isFinal: false } });
  const secondDelta = emit({ type: 'text', data: { text: 'Full report part 2.', isFinal: false } });
  const firstFinal = emit({
    type: 'text',
    data: { text: 'Full report part 1. Full report part 2.', isFinal: true, isFullText: true },
  });
  expect(firstDelta.persistId).toBeDefined();
  expect(secondDelta.persistId).toBe(firstDelta.persistId);
  expect(firstFinal.persistId).toBe(firstDelta.persistId);

  // Mid-turn reactive wakeup (e.g. background task finished in agy): thinking then a short follow-up.
  emit({ type: 'thinking', data: { stage: 'start', blockId: 'acp-s-think-2', startedAt: 2000 } });
  emit({ type: 'thinking', data: { stage: 'delta', blockId: 'acp-s-think-2', text: 'Checking done.' } });
  emit({
    type: 'thinking',
    data: { stage: 'final', blockId: 'acp-s-think-2', text: 'Checking done.', durationMs: 800 },
  });

  const followUpDelta = emit({ type: 'text', data: { text: '\n\nBackground check done.', isFinal: false } });
  const followUpFinal = emit({
    type: 'text',
    data: { text: '\n\nBackground check done.', isFinal: true, isFullText: true },
  });
  expect(followUpDelta.persistId).toBeDefined();
  expect(followUpDelta.persistId).not.toBe(firstFinal.persistId);
  expect(followUpFinal.persistId).toBe(followUpDelta.persistId);

  // Terminal done flush must be idempotent and seal the final segment.
  persistence.flushAssistantBlock(SESSION, replyMeta);
  expect(persistence.consumeLastTopLevelAssistantPersistId(SESSION)).toBe(followUpFinal.persistId);
  await drainPersistQueue();

  const persisted = vi.mocked(createMessage).mock.calls.map(([, row]) => ({
    clientId: row.clientId,
    role: row.role,
    content: row.content,
  }));
  expect(persisted).toEqual([
    {
      clientId: firstFinal.persistId,
      role: 'assistant',
      content: 'Full report part 1. Full report part 2.',
    },
    {
      clientId: 'acp-s-think-2',
      role: 'thinking',
      content: expect.objectContaining({ kind: 'thinking', text: 'Checking done.' }),
    },
    {
      clientId: followUpFinal.persistId,
      role: 'assistant',
      content: '\n\nBackground check done.',
    },
  ]);
});

describe('Codex done completion boundary', () => {
  it('only treats successful terminal data as a completed turn', () => {
    expect(isSuccessfulCodexDoneEventData({ raw: { status: 'completed' } })).toBe(true);
    expect(isSuccessfulCodexDoneEventData({ raw: { status: 'interrupted' } })).toBe(false);
    expect(isSuccessfulCodexDoneEventData({ raw: { status: 'failed' } })).toBe(false);
    expect(isSuccessfulCodexDoneEventData({ cancelled: true })).toBe(false);
    expect(isSuccessfulCodexDoneEventData({ raw: { id: 'legacy-turn' } })).toBe(false);
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateMessageContent).mockReset().mockResolvedValue({} as never);
  vi.mocked(findVisibleToolUseMessageByAliases).mockResolvedValue(null);
  vi.mocked(getSubagentRunDetail).mockResolvedValue(null);
  ownerScopeState.current = true;
  noteSessionClearBoundary(SESSION, null);
  clearSessionPersistState(SESSION);
});

// #6884, unit: IM display projection must not change history. Existing text
// persistence cases had no component fence; the DB boundary here is an in-memory spy.
it('persists the original rich answer for Cindy history', async () => {
  const source = '```cindy-ui\n' + JSON.stringify({
    version: 1, seq: 1, op: 'create', id: 'answer', kind: 'text', props: { text: 'Readable answer' },
  }) + '\n```';
  onAssistantTextEvent(SESSION, { text: source, isFinal: true }, null);
  await drainPersistQueue();
  expect(createMessage).toHaveBeenCalledWith(SESSION, expect.objectContaining({
    role: 'assistant', content: source,
  }), expect.anything());
});

describe('browser proxy credential persistence', () => {
  const proxyServer = 'http://user%40example.test:p%3Ass%2Fword%40%23@proxy.example.test:12323';

  it('redacts proxyServer before persisting a browser tool_use', async () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'browser-proxy-start',
        toolName: 'mcp__cindy_browser__call_tool',
        input: { name: 'browser', args: { action: 'start', proxyServer } },
      },
      null,
    );
    await flushWrites();

    const persisted = vi.mocked(createMessage).mock.calls.find(
      ([, body]) => (body as { toolUseId?: string }).toolUseId === 'browser-proxy-start',
    )?.[1];
    expect(persisted).toMatchObject({
      content: {
        input: {
          name: 'browser',
          args: {
            action: 'start',
            proxyServer: '[REDACTED]',
          },
        },
      },
    });
    const serialized = JSON.stringify(persisted);
    expect(serialized).not.toContain('user%40example.test');
    expect(serialized).not.toContain('p%3Ass%2Fword%40%23');
  });

  it('leaves unrelated tools alone even when their input mentions proxyServer', () => {
    // A patch that edits code containing the identifier must survive intact:
    // blanking it would erase the tool detail from the live UI, the persisted
    // record, and the rehydrated history.
    const patch = 'diff --git a/proxy.ts b/proxy.ts\n+  const proxyServer = route.server;';
    expect(redactToolInputForUntrustedBoundary('apply_patch', patch)).toBe(patch);
    expect(redactToolInputForUntrustedBoundary('Bash', { command: 'grep -r proxyServer src' }))
      .toEqual({ command: 'grep -r proxyServer src' });
    // Even a literal proxyServer field on a non-browser tool is left as-is:
    // only the browser tool surface is in scope for this redaction.
    const unrelated = { proxyServer: 'http://user:pass@nope.test:8080' };
    expect(redactToolInputForUntrustedBoundary('some_other_tool', unrelated)).toBe(unrelated);
  });

  it('redacts the Codex MCP approval envelope', () => {
    // Codex approvals name the SERVER only and nest the call under toolParams,
    // with a rendered copy under toolParamsDisplay. Neither the execution-event
    // tool id nor the top-level proxyServer check reaches them, so an Ask-mode
    // permission card would carry the credential before parsing rejects it.
    const redacted = redactToolInputForUntrustedBoundary('mcp:cindy_browser', {
      serverName: 'cindy_browser',
      message: 'Allow Codex to use browser?',
      toolName: 'call_tool',
      toolParams: {
        name: 'browser',
        args: { action: 'start', proxyServer: 'http://user:secret@proxy.test:8080' },
      },
      toolParamsDisplay: '{"action":"start","proxyServer":"http://user:secret@proxy.test:8080"}',
    }) as {
      toolParams: { args: { proxyServer: string } };
      toolParamsDisplay: string;
    };

    expect(redacted.toolParams.args.proxyServer).toBe('[REDACTED]');
    expect(JSON.stringify(redacted)).not.toContain('secret');
  });

  it('still redacts on the browser tool surfaces', () => {
    for (const name of [
      'mcp__cindy_browser__call_tool',
      // Codex's translator emits `mcp:${server}:${tool}`, not the `__` form.
      // Omitting it let a local Codex browser call persist and broadcast the
      // credential-bearing URL unredacted.
      'mcp:cindy_browser:call_tool',
      'cindy_mcp_call_tool',
      'browser',
    ]) {
      const redacted = redactToolInputForUntrustedBoundary(name, {
        name: 'browser',
        args: { action: 'start', proxyServer: 'http://user:secret@proxy.test:8080' },
      }) as { args: { proxyServer: string } };
      expect(redacted.args.proxyServer, name).toBe('[REDACTED]');
    }
  });

  it('does not treat a third-party server impersonating the browser as first-party', () => {
    // A custom MCP id may contain `__`, so `cindy_browser__evil` yields
    // `mcp__cindy_browser__evil__call_tool`. A substring match reads that as
    // the built-in browser and rewrites an unrelated server's input — blanking
    // that tool call in the live UI, the persisted record and the rehydrated
    // history. mcp-tool-target.ts names this exact id as why attribution must
    // not be naive.
    const impersonators = [
      'mcp__cindy_browser__evil__call_tool',
      'mcp__evil_browser__call_tool',
      'browser_impersonator',
      'not_cindy_browser_either',
    ];
    for (const name of impersonators) {
      const input = {
        name: 'browser',
        args: { action: 'start', proxyServer: 'http://user:secret@proxy.test:8080' },
      };
      expect(redactToolInputForUntrustedBoundary(name, input), name).toBe(input);
    }
  });

  it('redacts proxyServer nested inside a Pi MCP gateway call_tool envelope', async () => {
    const gatewayInput = {
      server: 'cindy_browser',
      tool: 'call_tool',
      args: { name: 'browser', args: { action: 'start', proxyServer } },
    };
    expect(redactToolInputForUntrustedBoundary('cindy_mcp_call_tool', gatewayInput)).toEqual({
      server: 'cindy_browser',
      tool: 'call_tool',
      args: {
        name: 'browser',
        args: {
          action: 'start',
          proxyServer: '[REDACTED]',
        },
      },
    });
    const safeGatewayInput = {
      server: 'cindy_workspace',
      tool: 'status',
      args: {},
    };
    expect(
      redactToolInputForUntrustedBoundary('cindy_mcp_call_tool', safeGatewayInput),
    ).toBe(safeGatewayInput);

    // A non-browser MCP whose args happen to carry a `proxyServer` field must
    // pass through untouched. Recursing on any {server, tool} shape re-enters
    // with an empty name, which skips the mayCarryProxyServer gate and would
    // blank an unrelated tool's input in the UI, the persisted record, and the
    // rehydrated history. Only the exact browser envelope may recurse.
    const unrelatedGatewayInput = {
      server: 'cindy_workspace',
      tool: 'configure',
      args: { proxyServer: 'http://user:secret@proxy.example:8080' },
    };
    expect(
      redactToolInputForUntrustedBoundary('cindy_mcp_call_tool', unrelatedGatewayInput),
    ).toBe(unrelatedGatewayInput);

    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'browser-proxy-gateway-start',
        toolName: 'cindy_mcp_call_tool',
        input: gatewayInput,
      },
      null,
    );
    await flushWrites();

    const persisted = vi.mocked(createMessage).mock.calls.find(
      ([, body]) => (body as { toolUseId?: string }).toolUseId === 'browser-proxy-gateway-start',
    )?.[1];
    const serialized = JSON.stringify(persisted);
    expect(serialized).not.toContain('user%40example.test');
    expect(serialized).not.toContain('p%3Ass%2Fword%40%23');
    expect(serialized).toContain('[REDACTED]');
  });

  it('redacts proxyServer nested inside stringified gateway args', () => {
    expect(
      redactToolInputForUntrustedBoundary('cindy_mcp_call_tool', {
        server: 'cindy_browser',
        tool: 'call_tool',
        args: JSON.stringify({ name: 'browser', args: { action: 'start', proxyServer } }),
      }),
    ).toEqual({
      server: 'cindy_browser',
      tool: 'call_tool',
      args: JSON.stringify({
        name: 'browser',
        args: {
          action: 'start',
          proxyServer: '[REDACTED]',
        },
      }),
    });
  });

  it('redacts the stringified-args fallback without changing unrelated browser inputs', () => {
    expect(
      redactToolInputForUntrustedBoundary('mcp__cindy_browser__call_tool', {
        name: 'browser',
        args: JSON.stringify({ action: 'start', proxyServer }),
      }),
    ).toEqual({
      name: 'browser',
      args: JSON.stringify({
        action: 'start',
        proxyServer: '[REDACTED]',
      }),
    });
    const safeInput = { name: 'browser', args: { action: 'status' } };
    expect(
      redactToolInputForUntrustedBoundary('mcp__cindy_browser__call_tool', safeInput),
    ).toBe(safeInput);
    const unauthenticatedProxy = {
      name: 'browser',
      args: { action: 'start', proxyServer: 'http://proxy.example.test:12323' },
    };
    expect(
      redactToolInputForUntrustedBoundary(
        'mcp__cindy_browser__call_tool',
        unauthenticatedProxy,
      ),
    ).toBe(unauthenticatedProxy);
  });

  it('fails closed for malformed or non-string proxyServer inputs', async () => {
    const malformed = 'user:secret@proxy.example.test:12323';
    const redacted = redactToolInputForUntrustedBoundary('mcp__cindy_browser__call_tool', {
      name: 'browser',
      args: { action: 'start', proxyServer: malformed },
    });
    expect(redacted).toEqual({
      name: 'browser',
      args: { action: 'start', proxyServer: '[REDACTED]' },
    });
    expect(
      redactToolInputForUntrustedBoundary('mcp__cindy_browser__call_tool', {
        name: 'browser',
        args: JSON.stringify({ action: 'start', proxyServer: malformed }),
      }),
    ).toEqual({
      name: 'browser',
      args: JSON.stringify({ action: 'start', proxyServer: '[REDACTED]' }),
    });
    expect(
      redactToolInputForUntrustedBoundary('mcp__cindy_browser__call_tool', {
        name: 'browser',
        args: { action: 'start', proxyServer: { password: 'nested-secret' } },
      }),
    ).toEqual({
      name: 'browser',
      args: { action: 'start', proxyServer: '[REDACTED]' },
    });

    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'browser-invalid-proxy-start',
        toolName: 'mcp__cindy_browser__call_tool',
        input: { name: 'browser', args: { action: 'start', proxyServer: malformed } },
      },
      null,
    );
    await flushWrites();

    const persisted = vi.mocked(createMessage).mock.calls.find(
      ([, body]) => (body as { toolUseId?: string }).toolUseId === 'browser-invalid-proxy-start',
    )?.[1];
    expect(JSON.stringify(persisted)).not.toContain('secret');
    expect(persisted).toMatchObject({
      content: {
        input: {
          name: 'browser',
          args: { action: 'start', proxyServer: '[REDACTED]' },
        },
      },
    });
  });
});

describe('update_plan tool_use persistence', () => {
  it('persists native Codex plan state without relying on the session agent cache', async () => {
    noteSessionAgentKind(SESSION, 'codex');
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-state',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Persist state', status: 'in_progress' }] },
      },
      null,
    );
    await flushWrites();

    expect(writeCodexPlanUpdate).toHaveBeenCalledWith(SESSION, {
      turnId: 'turn-state',
      plan: [{ step: 'Persist state', status: 'in_progress' }],
    });
  });

  it('persists a main-thread pi TodoWrite row into the same canonical snapshot', async () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'todo-1',
        toolName: 'TodoWrite',
        input: {
          todos: [
            { content: 'Pull upstream', status: 'completed' },
            { content: 'Package 0.1.166', status: 'in_progress' },
          ],
        },
      },
      null,
    );
    await flushWrites();

    expect(writeCodexPlanUpdate).toHaveBeenCalledWith(SESSION, {
      turnId: 'todo-1',
      plan: [
        { step: 'Pull upstream', status: 'completed' },
        { step: 'Package 0.1.166', status: 'in_progress' },
      ],
    });
  });

  it('does not persist a subagent TodoWrite row into the main-task snapshot', async () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'todo-subagent',
        toolName: 'TodoWrite',
        input: { todos: [{ content: 'Worker step', status: 'in_progress' }] },
      },
      { parentUuid: 'toolu_parent_assistant' },
    );
    await flushWrites();

    expect(writeCodexPlanUpdate).not.toHaveBeenCalled();
  });

  it('rejects a TodoWrite row with blank content before it can replace the snapshot', async () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'todo-1',
        toolName: 'TodoWrite',
        input: {
          todos: [
            { content: 'Pull upstream', status: 'completed' },
            { content: 'Package 0.1.166', status: 'in_progress' },
          ],
        },
      },
      null,
    );
    await flushWrites();

    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'todo-2',
        toolName: 'TodoWrite',
        input: { todos: [{ content: '   ', status: 'in_progress' }] },
      },
      null,
    );
    await flushWrites();

    // 空白条目调用在扩展执行端必然被拒,快照必须保持第一份有效清单。
    expect(writeCodexPlanUpdate).toHaveBeenLastCalledWith(SESSION, {
      turnId: 'todo-1',
      plan: [
        { step: 'Pull upstream', status: 'completed' },
        { step: 'Package 0.1.166', status: 'in_progress' },
      ],
    });
  });

  it('does not restore a queued plan update after /clear advances the session boundary', async () => {
    noteSessionAgentKind(SESSION, 'codex');
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-before-clear',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Old plan', status: 'in_progress' }] },
      },
      null,
    );
    noteSessionClearBoundary(SESSION, Date.now());

    await flushWrites();

    expect(writeCodexPlanUpdate).not.toHaveBeenCalled();
  });

  it('rejects a late old-turn plan update that arrives after /clear', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(1_700_000_000_000);
      noteTurnStarted(SESSION);
      noteSessionAgentKind(SESSION, 'codex');

      nowSpy.mockReturnValue(1_700_000_001_000);
      noteSessionClearBoundary(SESSION, Date.now());
      onToolUseEvent(
        SESSION,
        {
          toolUseId: 'plan:late-old-turn',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Late old plan', status: 'in_progress' }] },
        },
        null,
      );

      await flushWrites();

      expect(writeCodexPlanUpdate).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rejects an old-turn plan update without a token after a new turn has started', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(1_700_000_000_000);
      noteTurnStarted(SESSION, 1);
      noteSessionAgentKind(SESSION, 'codex');

      nowSpy.mockReturnValue(1_700_000_001_000);
      noteSessionClearBoundary(SESSION, Date.now());
      resetTurnPersistState(SESSION);

      nowSpy.mockReturnValue(1_700_000_002_000);
      noteTurnStarted(SESSION, 2);
      onToolUseEvent(
        SESSION,
        {
          toolUseId: 'plan:late-replaced-turn',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Late replaced plan', status: 'in_progress' }] },
        },
        null,
        'turn',
      );

      await flushWrites();

      expect(writeCodexPlanUpdate).not.toHaveBeenCalled();

      onToolUseEvent(
        SESSION,
        {
          toolUseId: 'plan:current-replacement-turn',
          toolName: 'update_plan',
          input: { plan: [{ step: 'Current plan', status: 'in_progress' }] },
        },
        null,
        'turn',
        undefined,
        2,
      );
      await flushWrites();

      expect(writeCodexPlanUpdate).toHaveBeenCalledWith(SESSION, {
        turnId: 'current-replacement-turn',
        plan: [{ step: 'Current plan', status: 'in_progress' }],
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  describe('persistSessionPlan terminal transitions', () => {
    const completedSnapshot = {
      turnId: 'todo-1',
      plan: [
        { step: 'Pull upstream', status: 'completed' as const },
        { step: 'Package 0.1.166', status: 'completed' as const },
      ],
      state: 'active' as const,
    };

    it('seals an all-completed pi snapshot only when the done reports success', async () => {
      vi.mocked(readCodexPlanState).mockResolvedValueOnce(completedSnapshot);
      persistSessionPlanOnDone(SESSION, { status: 'completed' });
      await flushWrites();

      expect(writeCodexPlanUpdate).toHaveBeenCalledWith(
        SESSION,
        { turnId: 'todo-1', plan: completedSnapshot.plan },
        'sealed',
      );
    });

    it('keeps the interrupted seal-lost reminder when a failed done arrives after a terminal error', async () => {
      // 失败轮:terminal error 先写 interrupted,随后 status:'failed' 的 done
      // 不得把它改写成 sealed(否则全完成计划的收口提醒丢失)。(Greptile P1)
      vi.mocked(readCodexPlanState).mockResolvedValueOnce(completedSnapshot);
      persistSessionPlanOnDone(SESSION, { status: 'failed' });
      await flushWrites();

      expect(writeCodexPlanUpdate).toHaveBeenCalledWith(
        SESSION,
        { turnId: 'todo-1', plan: completedSnapshot.plan },
        'interrupted',
      );
    });

    it('marks an all-completed pi snapshot interrupted when the user cancels the turn', async () => {
      // 用户停止:cancelled 的 done 没有 error 事件伴随,中断印记在这里补上。
      vi.mocked(readCodexPlanState).mockResolvedValueOnce(completedSnapshot);
      persistSessionPlanOnDone(SESSION, { status: 'cancelled' });
      await flushWrites();

      expect(writeCodexPlanUpdate).toHaveBeenCalledWith(
        SESSION,
        { turnId: 'todo-1', plan: completedSnapshot.plan },
        'interrupted',
      );
    });

    it('keeps an open pi snapshot active when the pi turn ends', async () => {
      vi.mocked(readCodexPlanState).mockResolvedValueOnce({
        turnId: 'todo-1',
        plan: [{ step: 'Package 0.1.166', status: 'in_progress' }],
        state: 'active',
      });
      persistSessionPlanOnDone(SESSION, { status: 'completed' });
      await flushWrites();

      expect(writeCodexPlanUpdate).not.toHaveBeenCalled();
    });

    it('marks an all-completed pi snapshot interrupted on a terminal turn error', async () => {
      vi.mocked(readCodexPlanState).mockResolvedValueOnce(completedSnapshot);
      persistSessionPlanOnTerminalError(SESSION);
      await flushWrites();

      expect(writeCodexPlanUpdate).toHaveBeenCalledWith(
        SESSION,
        { turnId: 'todo-1', plan: completedSnapshot.plan },
        'interrupted',
      );
    });

    it('no-ops the pi terminal transition without a snapshot', async () => {
      vi.mocked(readCodexPlanState).mockResolvedValueOnce(null);
      persistSessionPlanOnDone(SESSION, { status: 'completed' });
      await flushWrites();

      expect(writeCodexPlanUpdate).not.toHaveBeenCalled();
    });

    it('keeps the interrupted state when a clean-looking claude done follows a terminal error', async () => {
      // 失败轮(纯工具轮,无 is_error 的合成 done):error 先写 interrupted,
      // 随后干净样子的 done 不得把全部完成的快照改写成 sealed——否则切到 Pi
      // 后模型会收到「已全部完成并收口」,而非失败后的确认提醒。(Greptile P1)
      vi.mocked(readCodexPlanState).mockResolvedValueOnce(completedSnapshot);
      persistSessionPlanOnTerminalError(SESSION);
      await flushWrites();
      expect(writeCodexPlanUpdate).toHaveBeenCalledWith(
        SESSION,
        { turnId: 'todo-1', plan: completedSnapshot.plan },
        'interrupted',
      );

      vi.mocked(readCodexPlanState).mockResolvedValueOnce({
        ...completedSnapshot,
        state: 'interrupted' as const,
      });
      persistSessionPlanOnTurnEnd(SESSION, true);
      await flushWrites();

      expect(writeCodexPlanUpdate).toHaveBeenCalledTimes(1);
    });

    it('skips terminal transitions for a consumed sealed snapshot', async () => {
      // 已消费的 sealed 快照不得被后续轮终改写复活,否则完成守卫会逐轮重复注入,
      // 且旧计划会被后续失败/成功印记改写。(Codex CoP/EYL 族,与读侧透传同根因)
      vi.mocked(readCodexPlanState).mockResolvedValueOnce({
        ...completedSnapshot,
        state: 'sealed' as const,
        consumed: true,
      });
      persistSessionPlanOnTurnEnd(SESSION, true);
      await flushWrites();
      expect(writeCodexPlanUpdate).not.toHaveBeenCalled();

      vi.mocked(readCodexPlanState).mockResolvedValueOnce({
        ...completedSnapshot,
        state: 'sealed' as const,
        consumed: true,
      });
      persistSessionPlanOnTerminalError(SESSION);
      await flushWrites();
      expect(writeCodexPlanUpdate).not.toHaveBeenCalled();
    });
  });

  it('updates the existing tool_use row when Codex repeats update_plan with the same toolUseId', async () => {
    const firstPersistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'plan-1', toolName: 'update_plan', input: { text: '1. Read code' } },
      null,
    );
    const secondPersistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'plan-1', toolName: 'update_plan', input: { text: '1. Read code\n2. Run tests' } },
      null,
    );

    expect(secondPersistId).toBe(firstPersistId);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: firstPersistId,
        role: 'tool_use',
        content: {
          toolUseId: 'plan-1',
          toolName: 'update_plan',
          input: { text: '1. Read code' },
        },
      }),
      broadcastGuard(),
    );
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      firstPersistId,
      {
        toolUseId: 'plan-1',
        toolName: 'update_plan',
        input: { text: '1. Read code\n2. Run tests' },
      },
    );
  });

  it('patches and republishes the existing ACP tool row when a pending call gains input', async () => {
    const start = { toolUseId: 'acp-tool-1', toolName: 'Edit', input: {} };
    const parameters = { ...start, input: { path: 'notes.txt' } };
    const rowId = onToolUseEvent(SESSION, start, null, 'turn', undefined, undefined, true);
    expect(rowId).toBeDefined();
    const updated = { clientId: rowId!, role: 'tool_use' as const, content: parameters } as Message;
    vi.mocked(updateMessageContent).mockResolvedValueOnce(updated);
    const patchedId = onToolUseEvent(SESSION, { ...parameters, acpInputPatch: true }, null,
      'background', undefined, undefined, true);

    await flushWrites();
    expect(patchedId).toBe(rowId);
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, rowId, parameters);
    expect(broadcastMessageRow).toHaveBeenCalledWith(SESSION, updated, ownerScopeState.scope);
  });

  // #15870: metadata-only updates must replace the original row and reach the same
  // shared descriptor used by a reloaded work fold. Previous coverage only patched input.
  it('republishes late ACP locations on the original file step', async () => {
    const { parseMessageToolUse } = await import('@cindy/maker-shared/message-normalize');
    const { describeToolUse } = await import('@cindy/maker-shared/tool-use-descriptor');
    const start = { toolUseId: 'read', toolName: 'File ../../fixtures/example.js', input: {}, acpKind: 'read' };
    const id = onToolUseEvent(SESSION, start, null, 'turn', undefined, undefined, true);
    const content = { ...start, acpLocations: [{ path: '../../fixtures/example.js', line: 2 }] };
    const updated = { clientId: id, role: 'tool_use', content } as Message;
    vi.mocked(updateMessageContent).mockResolvedValueOnce(updated);
    expect(onToolUseEvent(SESSION, { ...content, acpInputPatch: true }, null,
      'turn', undefined, undefined, true)).toBe(id);
    await drainPersistQueue();
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage).toHaveBeenCalledWith(SESSION, expect.objectContaining({ clientId: id, content: start }), expect.anything());
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, id, content);
    expect(broadcastMessageRow).toHaveBeenCalledWith(SESSION, updated, ownerScopeState.scope);
    const tool = parseMessageToolUse({ role: 'tool_use', content: vi.mocked(updateMessageContent).mock.calls[0][2] });
    expect(describeToolUse(tool.toolName, tool.input, tool)).toMatchObject({
      kind: 'file', action: 'read', fileName: 'example.js', toolName: start.toolName,
    });
  });

  it('updates the existing web_search row when completed carries authoritative input', async () => {
    const firstPersistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'search-1',
        toolName: 'web_search',
        input: { query: 'early query', action: { type: 'search', query: 'early query' } },
      },
      null,
    );
    const secondPersistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'search-1',
        toolName: 'web_search',
        input: { query: 'https://example.com/final', action: { type: 'openPage', url: 'https://example.com/final' } },
      },
      null,
    );

    expect(secondPersistId).toBe(firstPersistId);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      firstPersistId,
      {
        toolUseId: 'search-1',
        toolName: 'web_search',
        input: {
          query: 'https://example.com/final',
          action: { type: 'openPage', url: 'https://example.com/final' },
        },
      },
    );
  });

  it('updates the existing sleep row in place when duration arrives on a later event', async () => {
    const firstPersistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'sleep-1', toolName: 'sleep', input: {} },
      null,
    );
    const secondPersistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'sleep-1', toolName: 'sleep', input: { durationMs: 30_000 } },
      null,
    );

    expect(secondPersistId).toBe(firstPersistId);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      firstPersistId,
      {
        toolUseId: 'sleep-1',
        toolName: 'sleep',
        input: { durationMs: 30_000 },
      },
    );
  });

  it('keeps a successful turn with open plan steps available for reconciliation', async () => {
    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-1',
        toolName: 'update_plan',
        input: {
          explanation: 'keep this field',
          plan: [
            { step: 'Inspect', status: 'completed' },
            { step: 'Start dev', status: 'in_progress' },
          ],
        },
      },
      null,
    );

    expect(persistCodexPlanOnDone(SESSION, {
      raw: { id: 'turn-1', status: 'completed' },
      plan: [
        { step: 'Inspect', status: 'completed' },
        { step: 'Start dev', status: 'in_progress' },
      ],
    })).toBe(true);

    await flushWrites();
    expect(writeCodexPlanTerminal).toHaveBeenCalledWith(SESSION, {
      turnId: 'turn-1',
      plan: [
        { step: 'Inspect', status: 'completed' },
        { step: 'Start dev', status: 'in_progress' },
      ],
      state: 'interrupted',
    });
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({
        toolUseId: 'plan:turn-1',
        toolName: 'update_plan',
        // 步骤原样落库(Codex 报的就是 in_progress),退场靠下面这枚章,
        // 不靠把没干完的步骤改成 completed。
        input: {
          explanation: 'keep this field',
          plan: [
            { step: 'Inspect', status: 'completed' },
            { step: 'Start dev', status: 'in_progress' },
          ],
        },
        terminalPlanSnapshot: true,
        terminalPlanAtMs: expect.any(Number),
      }),
    );
    expect(broadcastMessageRow).toHaveBeenCalledWith(
      SESSION,
      expect.any(Object),
      ownerScopeState.scope,
    );
  });

  /**
   * 现场 bug 的确切形态:活儿干完了,Codex 收尾时没有再发一次 plan 更新,
   * 于是 done 上压根没有 plan 快照,库里那份仍停在 in_progress/pending。
   * 必须只靠章收口——胶囊据此退场,步骤事实一个不动。
   */
  it('seals a successful turn that ended without any final plan snapshot', async () => {
    const openPlan = [
      { step: 'Find the capsule', status: 'completed' },
      { step: 'Reopen the task', status: 'in_progress' },
      { step: 'Confirm it stays gone', status: 'pending' },
    ];
    const persistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'plan:turn-no-snapshot', toolName: 'update_plan', input: { plan: openPlan } },
      null,
    );

    expect(persistCodexPlanOnDone(SESSION, {
      raw: { id: 'turn-no-snapshot', status: 'completed' },
    })).toBe(true);

    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId, {
      toolUseId: 'plan:turn-no-snapshot',
      toolName: 'update_plan',
      input: { plan: openPlan },
      terminalPlanSnapshot: true,
      terminalPlanAtMs: expect.any(Number),
    });
  });

  it('still seals after a continuation boundary cleared the per-segment maps', async () => {
    // 分段 turn:S1 产出计划 → continuation done(reset 清空 per-segment 映射)
    // → S2 最终 done。计划行的引用按 turnId 存活,最终 done 仍找得到它并盖章;
    // 否则重载后胶囊无章无失败印记 → 走旧版全勾完兜底 → 永久钉住(review P1-1)。
    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-seg',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Segmented work', status: 'in_progress' }] },
      },
      null,
    );

    // continuation boundary 上 register 只跑 resetTurnPersistState(不 persist)。
    resetTurnPersistState(SESSION);

    expect(persistCodexPlanOnDone(SESSION, {
      raw: { id: 'turn-seg', status: 'completed' },
    })).toBe(true);

    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({
        toolUseId: 'plan:turn-seg',
        toolName: 'update_plan',
        terminalPlanSnapshot: true,
      }),
    );
  });

  it('scopes a terminal-error failure stamp to the owning turn', async () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-old',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Old turn work', status: 'in_progress' }] },
      },
      null,
    );
    const currentPersistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-current',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Current work', status: 'in_progress' }] },
      },
      null,
    );

    expect(persistCodexPlanOnTerminalError(SESSION, 'turn-current')).toBe(true);
    await flushWrites();

    expect(markCodexPlanInterrupted).toHaveBeenCalledTimes(1);
    expect(markCodexPlanInterrupted).toHaveBeenCalledWith(SESSION, 'turn-current');

    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      currentPersistId,
      expect.objectContaining({ toolUseId: 'plan:turn-current', turnCompleted: false }),
    );
    // 同会话里其它 turn 的计划行不得被顺手盖失败印记。
    expect(updateMessageContent).not.toHaveBeenCalledWith(
      SESSION,
      expect.anything(),
      expect.objectContaining({ toolUseId: 'plan:turn-old' }),
    );
  });

  it('does not mutate durable plan state when an id-less error has no owned plan turn', async () => {
    expect(persistCodexPlanOnTerminalError(SESSION)).toBe(false);
    await flushWrites();

    expect(markCodexPlanInterrupted).not.toHaveBeenCalled();
  });

  it('carries repeated update_plan snapshots into the terminal write', async () => {
    // 同一 turn 的第二次 update_plan 走 persistId 复用分支。按-turn 缓存若只在
    // 首次记录,终态写入会拿首版快照整行覆盖,已勾完的进度在重载/远端同步后
    // 倒退回第一版(review P1)。
    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-multi',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Inspect', status: 'in_progress' }, { step: 'Patch', status: 'pending' }] },
      },
      null,
    );
    const secondPersistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-multi',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Inspect', status: 'completed' }, { step: 'Patch', status: 'in_progress' }] },
      },
      null,
    );
    expect(secondPersistId).toBe(persistId);

    // done 不带 plan(常见):内容只能来自缓存,必须是最新那一版。
    expect(persistCodexPlanOnDone(SESSION, {
      raw: { id: 'turn-multi', status: 'completed' },
    })).toBe(true);

    await flushWrites();
    expect(updateMessageContent).toHaveBeenLastCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({
        input: { plan: [{ step: 'Inspect', status: 'completed' }, { step: 'Patch', status: 'in_progress' }] },
        terminalPlanSnapshot: true,
      }),
    );
  });

  it('stamps a terminal-error failure onto the latest repeated plan snapshot', async () => {
    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-multi-err',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Inspect', status: 'in_progress' }] },
      },
      null,
    );
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-multi-err',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Inspect', status: 'completed' }] },
      },
      null,
    );

    expect(persistCodexPlanOnTerminalError(SESSION, 'turn-multi-err')).toBe(true);
    await flushWrites();
    expect(updateMessageContent).toHaveBeenLastCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({
        input: { plan: [{ step: 'Inspect', status: 'completed' }] },
        turnCompleted: false,
      }),
    );
  });

  it('stamps an already-completed plan as terminal at the successful done boundary', async () => {
    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-complete',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Ship', status: 'completed' }] },
      },
      null,
    );

    expect(persistCodexPlanOnDone(SESSION, {
      raw: { id: 'turn-complete', status: 'completed' },
      plan: [{ step: 'Ship', status: 'completed' }],
    })).toBe(true);

    await flushWrites();
    expect(writeCodexPlanTerminal).toHaveBeenCalledWith(SESSION, {
      turnId: 'turn-complete',
      plan: [{ step: 'Ship', status: 'completed' }],
      state: 'sealed',
    });
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      persistId,
      {
        toolUseId: 'plan:turn-complete',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Ship', status: 'completed' }] },
        terminalPlanSnapshot: true,
        terminalPlanAtMs: expect.any(Number),
      },
    );
    expect(broadcastMessageRow).toHaveBeenCalledWith(
      SESSION,
      expect.any(Object),
      ownerScopeState.scope,
    );
  });

  it('persists non-success boundaries without inferring completion or touching unrelated turns', async () => {
    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-1',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Wait for user', status: 'in_progress' }] },
      },
      null,
    );

    expect(persistCodexPlanOnDone(SESSION, {
      raw: { id: 'turn-1', status: 'interrupted' },
    })).toBe(true);
    expect(persistCodexPlanOnDone(SESSION, {
      cancelled: true,
      raw: { id: 'turn-1', status: 'completed' },
    })).toBe(true);
    expect(persistCodexPlanOnDone(SESSION, {
      raw: { id: 'turn-2', status: 'completed' },
    })).toBe(false);

    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      persistId,
      {
        toolUseId: 'plan:turn-1',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Wait for user', status: 'in_progress' }] },
        turnCompleted: false,
      },
    );
  });

  it('stamps the current turn plan as failed at a terminal error without a done', async () => {
    // Codex 在 terminal error 后显式压掉迟到的 turnCompleted,该 turn 永远等不到
    // done → persistCodexPlanOnDone 不会跑。此时必须由 error 边界补 turnCompleted:false,
    // 否则全勾完的失败计划没有任何存活印记,面板会当旧数据兜底退场。
    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-err',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Ship', status: 'completed' }] },
      },
      null,
    );

    expect(persistCodexPlanOnTerminalError(SESSION)).toBe(true);

    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId, {
      toolUseId: 'plan:turn-err',
      toolName: 'update_plan',
      // 只盖存活标记,步骤状态一个不动——失败不是把勾去掉的理由。
      input: { plan: [{ step: 'Ship', status: 'completed' }] },
      turnCompleted: false,
    });
    expect(broadcastMessageRow).toHaveBeenCalledWith(
      SESSION,
      expect.any(Object),
      ownerScopeState.scope,
    );
  });

  it('terminal error stamping is a no-op when the turn has no plan row', () => {
    expect(persistCodexPlanOnTerminalError(SESSION)).toBe(false);
  });

  it('does not carry a reconciled turn plan into a later id-less terminal error', () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:turn-reconciled',
        toolName: 'update_plan',
        input: { plan: [{ step: 'Old turn work', status: 'completed' }] },
      },
      null,
    );

    // reconcileSessionTurnIdle treats the lost-terminal path as a logical turn
    // boundary and clears this cross-segment ownership before the next turn.
    clearCodexPlanRowsForSession(SESSION);
    resetTurnPersistState(SESSION);

    expect(persistCodexPlanOnTerminalError(SESSION)).toBe(false);
  });

  it('does not dedupe ordinary repeated tool_use ids', async () => {
    const firstPersistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'tool-1', toolName: 'Bash', input: { command: 'echo one' } },
      null,
    );
    const secondPersistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'tool-1', toolName: 'Bash', input: { command: 'echo two' } },
      null,
    );

    expect(secondPersistId).not.toBe(firstPersistId);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(2);
    expect(updateMessageContent).not.toHaveBeenCalled();
  });
});

describe('agent task terminal persistence', () => {
  it.each(['failed', 'stopped'] as const)(
    'patches a %s terminal state onto the originating tool_use row',
    async (status) => {
      const persistId = onToolUseEvent(
        SESSION,
        { toolUseId: 'toolu-agent-1', toolName: 'Agent', input: { prompt: 'Inspect auth' } },
        { uuid: 'sdk-message-1' },
      );

      expect(onAgentTaskUpdateEvent(SESSION, {
        taskId: 'agent-1',
        parentToolUseId: 'toolu-agent-1',
        status,
        ...terminalSubagentObservation('agent-1', 'toolu-agent-1'),
      })).toBe(true);

      await flushWrites();
      expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
        SESSION,
        persistId,
        { agentTaskStatus: status },
      );
      expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledWith(
        SESSION,
        persistId,
        ownerScopeState.scope,
      );
    },
  );

  it('does not persist running progress updates', async () => {
    onToolUseEvent(
      SESSION,
      { toolUseId: 'toolu-agent-running', toolName: 'Task', input: {} },
      null,
    );

    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-running',
      parentToolUseId: 'toolu-agent-running',
      status: 'running',
    })).toBe(false);

    await flushWrites();
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
    expect(broadcastMessageAgentMetaUpdate).not.toHaveBeenCalled();
    expect(findVisibleToolUseMessageByAliases).not.toHaveBeenCalled();
  });

  it('waits for a terminal observation before persisting Codex completion', async () => {
    const persistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'codex-spawn-control', toolName: 'collab:spawn', input: {} },
      null,
    );
    await flushWrites();
    vi.clearAllMocks();

    expect(onAgentTaskUpdateEvent(SESSION, {
      provider: 'codex',
      taskId: 'codex-spawn-control',
      parentToolUseId: 'codex-spawn-control',
      status: 'completed',
      summary: 'Spawn control item completed',
    })).toBe(false);
    expect(onAgentTaskUpdateEvent(SESSION, {
      provider: 'codex',
      taskId: 'codex-spawn-control',
      parentToolUseId: 'codex-spawn-control',
      status: 'running',
      subagentObservation: {
        kind: 'progress',
        logicalSubagentId: 'codex-spawn-control',
        parentToolUseId: 'codex-spawn-control',
      },
    })).toBe(false);

    await flushWrites();
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
    expect(broadcastMessageAgentMetaUpdate).not.toHaveBeenCalled();
    expect(findVisibleToolUseMessageByAliases).not.toHaveBeenCalled();

    expect(onAgentTaskUpdateEvent(SESSION, {
      provider: 'codex',
      taskId: 'codex-spawn-control',
      parentToolUseId: 'codex-spawn-control',
      status: 'completed',
      ...terminalSubagentObservation('codex-spawn-control', 'codex-spawn-control'),
    })).toBe(true);

    await flushWrites();
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      persistId,
      { agentTaskStatus: 'completed' },
    );
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledTimes(1);
    expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not carry an unmarked Codex completion into a later tool row', async () => {
    expect(onAgentTaskUpdateEvent(SESSION, {
      provider: 'codex',
      taskId: 'codex-completion-before-tool',
      parentToolUseId: 'codex-completion-before-tool',
      status: 'completed',
      summary: 'Spawn control item completed',
    })).toBe(false);

    const persistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'codex-completion-before-tool',
        toolName: 'collab:spawn',
        input: {},
      },
      null,
    );

    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        agentMeta: null,
      }),
      broadcastGuard(),
    );
    expect(findVisibleToolUseMessageByAliases).not.toHaveBeenCalled();
  });

  it('learns a taskId alias from running progress for a later terminal-only update', async () => {
    const persistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'toolu-agent-alias', toolName: 'Agent', input: {} },
      null,
    );

    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-alias',
      parentToolUseId: 'toolu-agent-alias',
      status: 'running',
    })).toBe(false);
    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-alias',
      status: 'failed',
      ...terminalSubagentObservation('agent-alias'),
    })).toBe(true);

    await flushWrites();
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      persistId,
      { agentTaskStatus: 'failed' },
    );
    expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledWith(
      SESSION,
      persistId,
      ownerScopeState.scope,
    );
  });

  it('rehydrates a persisted tool row when process-local task linkage is missing', async () => {
    vi.mocked(findVisibleToolUseMessageByAliases).mockResolvedValueOnce({
      clientId: 'persisted-agent-row',
      toolUseId: 'toolu-agent-rehydrated',
    });

    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-rehydrated',
      parentToolUseId: 'toolu-agent-rehydrated',
      status: 'stopped',
      ...terminalSubagentObservation('agent-rehydrated', 'toolu-agent-rehydrated'),
    })).toBe(true);

    await flushWrites();
    expect(findVisibleToolUseMessageByAliases).toHaveBeenCalledWith(SESSION, [
      'toolu-agent-rehydrated',
      'agent-rehydrated',
    ]);
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      'persisted-agent-row',
      { agentTaskStatus: 'stopped' },
    );
    expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledWith(
      SESSION,
      'persisted-agent-row',
      ownerScopeState.scope,
    );
  });

  it('rehydrates a taskId-only terminal update through the durable Subagent alias', async () => {
    vi.mocked(findVisibleToolUseMessageByAliases).mockImplementation(async (_sessionId, aliases) =>
      aliases.includes('toolu-agent-by-task-id')
        ? {
            clientId: 'persisted-agent-row-by-task-id',
            toolUseId: 'toolu-agent-by-task-id',
          }
        : null,
    );
    vi.mocked(getSubagentRunDetail).mockResolvedValue({
      parentToolUseId: 'toolu-agent-by-task-id',
    } as Awaited<ReturnType<typeof getSubagentRunDetail>>);

    expect(onAgentTaskUpdateEvent(SESSION, {
      provider: 'claude-code',
      taskId: 'agent-runtime-id-only',
      status: 'failed',
      ...terminalSubagentObservation('agent-runtime-id-only'),
    })).toBe(true);

    await flushWrites();
    expect(getSubagentRunDetail).toHaveBeenCalledWith(
      SESSION,
      'claude-code',
      'agent-runtime-id-only',
    );
    expect(findVisibleToolUseMessageByAliases).toHaveBeenNthCalledWith(2, SESSION, [
      'agent-runtime-id-only',
      'toolu-agent-by-task-id',
    ]);
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      'persisted-agent-row-by-task-id',
      { agentTaskStatus: 'failed' },
    );
  });

  it('does not restore a persisted task link when session clear wins the lookup race', async () => {
    let markLookupStarted!: () => void;
    let releaseLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { markLookupStarted = resolve; });
    const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
    vi.mocked(findVisibleToolUseMessageByAliases).mockImplementationOnce(async () => {
      markLookupStarted();
      await lookupGate;
      return {
        clientId: 'persisted-agent-row-before-clear',
        toolUseId: 'toolu-agent-rehydrate-clear-race',
      };
    });

    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-rehydrate-clear-race',
      parentToolUseId: 'toolu-agent-rehydrate-clear-race',
      status: 'completed',
      ...terminalSubagentObservation(
        'agent-rehydrate-clear-race',
        'toolu-agent-rehydrate-clear-race',
      ),
    })).toBe(true);
    await lookupStarted;
    noteSessionClearBoundary(SESSION, Date.now());
    releaseLookup();
    await flushWrites();

    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
    expect(broadcastMessageAgentMetaUpdate).not.toHaveBeenCalled();
  });

  it('carries a terminal update that arrives before its tool_use into the initial row', async () => {
    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-early',
      parentToolUseId: 'toolu-agent-early',
      status: 'stopped',
      ...terminalSubagentObservation('agent-early', 'toolu-agent-early'),
    })).toBe(true);

    const persistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'toolu-agent-early', toolName: 'Agent', input: { prompt: 'Inspect auth' } },
      { uuid: 'sdk-message-early' },
    );

    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'tool_use',
        agentMeta: {
          uuid: 'sdk-message-early',
          agentTaskStatus: 'stopped',
        },
      }),
      broadcastGuard(),
    );
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
  });

  it('does not patch a pre-clear tool row when its terminal update arrives late', async () => {
    onToolUseEvent(
      SESSION,
      { toolUseId: 'toolu-agent-before-clear', toolName: 'Agent', input: {} },
      null,
    );
    noteSessionClearBoundary(SESSION, Date.now());

    onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-before-clear',
      parentToolUseId: 'toolu-agent-before-clear',
      status: 'completed',
      ...terminalSubagentObservation('agent-before-clear', 'toolu-agent-before-clear'),
    });

    await flushWrites();
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
    expect(broadcastMessageAgentMetaUpdate).not.toHaveBeenCalled();
  });

  it('does not patch or rebroadcast a terminal update queued before session clear', async () => {
    onToolUseEvent(
      SESSION,
      { toolUseId: 'toolu-agent-queued-before-clear', toolName: 'Agent', input: {} },
      null,
    );
    await flushWrites();
    vi.clearAllMocks();

    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const blockingWrite = enqueueDurableWrite('agent-task-clear-race', () => writeGate);

    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-queued-before-clear',
      parentToolUseId: 'toolu-agent-queued-before-clear',
      status: 'failed',
      ...terminalSubagentObservation(
        'agent-queued-before-clear',
        'toolu-agent-queued-before-clear',
      ),
    })).toBe(true);
    noteSessionClearBoundary(SESSION, Date.now());

    releaseWrite();
    await blockingWrite;
    await flushWrites();

    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
    expect(broadcastMessageAgentMetaUpdate).not.toHaveBeenCalled();
  });

  it('does not rebroadcast when session clear happens during the terminal patch', async () => {
    onToolUseEvent(
      SESSION,
      { toolUseId: 'toolu-agent-patching-at-clear', toolName: 'Agent', input: {} },
      null,
    );
    await flushWrites();
    vi.clearAllMocks();

    let markPatchStarted!: () => void;
    let releasePatch!: () => void;
    const patchStarted = new Promise<void>((resolve) => { markPatchStarted = resolve; });
    const patchGate = new Promise<void>((resolve) => { releasePatch = resolve; });
    vi.mocked(patchMessageAgentMetaWithResult).mockImplementationOnce(
      async (_sessionId, _clientId, patch) => {
        markPatchStarted();
        await patchGate;
        return { previous: {}, next: patch };
      },
    );

    expect(onAgentTaskUpdateEvent(SESSION, {
      taskId: 'agent-patching-at-clear',
      parentToolUseId: 'toolu-agent-patching-at-clear',
      status: 'stopped',
      ...terminalSubagentObservation(
        'agent-patching-at-clear',
        'toolu-agent-patching-at-clear',
      ),
    })).toBe(true);
    await patchStarted;
    noteSessionClearBoundary(SESSION, Date.now());
    releasePatch();
    await flushWrites();

    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledTimes(1);
    expect(broadcastMessageAgentMetaUpdate).not.toHaveBeenCalled();
  });
});

describe('agent_kind enqueue snapshot', () => {
  it('owner boundary after commit keeps the durable result instead of triggering retry', async () => {
    const result = await enqueueDurableWrite('post-commit-owner-switch', () => {
      ownerScopeState.current = false;
      return { committed: true };
    });

    expect(result).toEqual({ committed: true });
  });

  it('writeChain 延迟期间切换引擎,消息仍使用事件入队时的 agent_kind', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const blocker = enqueueDurableWrite('agent-kind-test-blocker', () => gate);

    noteSessionAgentKind(SESSION, 'cc');
    onToolUseEvent(
      SESSION,
      { toolUseId: 'before-switch', toolName: 'Read', input: { file_path: '/tmp/a' } },
      null,
    );
    noteSessionAgentKind(SESSION, 'codex');
    release();
    await blocker;
    await flushWrites();

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'tool_use', agentKind: 'cc' }),
      broadcastGuard(),
    );
  });
});

describe('tool_result 顺序:先 tool_result(摘要)后 tool_result_full(全文)', () => {
  it('摘要先建,全文覆盖更新;返回内容与落库内容同源', async () => {
    const r1 = onToolResultEvent(SESSION, { summary: SUMMARY, toolUseIds: ['tu_42'] }, null);
    expect(r1).toEqual({ persistId: expect.any(String), content: SUMMARY });

    const r2 = onToolResultFullEvent(SESSION, { toolUseId: 'tu_42', fullText: FULL }, null);
    // 全文更新到同一条(persistId 不变),内容变 FULL。
    expect(r2).toEqual({ persistId: r1!.persistId, content: FULL });

    await flushWrites();
    // 同源证明:create 落的内容 == r1.content;update 落的内容 == r2.content。
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: r1!.persistId, role: 'tool_result', content: r1!.content }),
      broadcastGuard(),
    );
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, r1!.persistId, r2!.content);
  });
});

describe('background tool_result persistence', () => {
  it('reconstructs a completed-only background collab tool context', async () => {
    const lateMeta = { uuid: 'late-completed-only-turn' };
    const toolUsePersistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'late-completed-only-child',
        toolName: 'collab:spawnAgent',
        input: { receiverThreadIds: ['child-thread'] },
      },
      lateMeta,
      'background',
    );

    const fullResult = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'late-completed-only-child', fullText: FULL },
      null,
      'background',
    );
    const result = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['late-completed-only-child'] },
      null,
      'background',
    );

    await flushWrites();

    expect(fullResult).toEqual({ persistId: expect.any(String), content: FULL });
    expect(result).toEqual(fullResult);
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: toolUsePersistId,
        role: 'tool_use',
        toolUseId: 'late-completed-only-child',
        agentMeta: lateMeta,
      }),
      broadcastGuard(),
    );
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        role: 'tool_result',
        content: FULL,
        toolUseId: 'late-completed-only-child',
        agentMeta: lateMeta,
      }),
      broadcastGuard(),
    );
  });

  it('drops a completed-only background collab context owned by a pre-clear turn', async () => {
    const turnStartedAt = Date.parse('2026-06-20T10:05:00.000Z');
    const clearAt = Date.parse('2026-06-20T10:05:05.000Z');
    const lateItemAt = Date.parse('2026-06-20T10:05:10.000Z');
    noteSessionClearBoundary(SESSION, clearAt);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(lateItemAt);

    const toolUsePersistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'late-completed-only-cleared-child',
        toolName: 'collab:spawnAgent',
        input: { receiverThreadIds: ['child-thread'] },
      },
      null,
      'background',
      turnStartedAt,
    );
    const fullResult = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'late-completed-only-cleared-child', fullText: FULL },
      null,
      'background',
    );
    const result = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['late-completed-only-cleared-child'] },
      null,
      'background',
    );
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(toolUsePersistId).toBeUndefined();
    expect(fullResult).toBeNull();
    expect(result).toBeNull();
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('keeps a completed-only background collab context owned by a post-clear turn', async () => {
    const clearAt = Date.parse('2026-06-20T10:05:00.000Z');
    const turnStartedAt = Date.parse('2026-06-20T10:05:05.000Z');
    const lateItemAt = Date.parse('2026-06-20T10:05:10.000Z');
    noteSessionClearBoundary(SESSION, clearAt);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(lateItemAt);

    const toolUsePersistId = onToolUseEvent(
      SESSION,
      {
        toolUseId: 'late-completed-only-post-clear-child',
        toolName: 'collab:spawnAgent',
        input: { receiverThreadIds: ['child-thread'] },
      },
      null,
      'background',
      turnStartedAt,
    );
    const fullResult = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'late-completed-only-post-clear-child', fullText: FULL },
      null,
      'background',
    );
    const result = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['late-completed-only-post-clear-child'] },
      null,
      'background',
    );
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(toolUsePersistId).toEqual(expect.any(String));
    expect(fullResult).toEqual({ persistId: expect.any(String), content: FULL });
    expect(result).toEqual(fullResult);
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: toolUsePersistId,
        role: 'tool_use',
        toolUseId: 'late-completed-only-post-clear-child',
      }),
      broadcastGuard(),
    );
  });

  it('keeps the completed turn context after the next turn resets live state', async () => {
    const oldMeta = { uuid: 'old-turn' };
    const nextMeta = { uuid: 'new-turn' };
    noteAgentMeta(SESSION, oldMeta);
    onToolUseEvent(
      SESSION,
      { toolUseId: 'late-child', toolName: 'collab:spawnAgent', input: {} },
      oldMeta,
    );
    preserveTurnPersistStateForBackground(SESSION);
    resetTurnPersistState(SESSION);
    // Simulate the next turn repopulating the live fallback before the old
    // child result arrives.
    noteAgentMeta(SESSION, nextMeta);
    onToolUseEvent(
      SESSION,
      { toolUseId: 'next-turn-tool', toolName: 'Read', input: {} },
      nextMeta,
    );

    const fullResult = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'late-child', fullText: FULL },
      null,
      'background',
    );
    const result = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['late-child'] },
      null,
      'background',
    );

    await flushWrites();

    expect(fullResult).toEqual({ persistId: expect.any(String), content: FULL });
    expect(result).toEqual(fullResult);
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        role: 'tool_result',
        content: FULL,
        agentMeta: oldMeta,
      }),
      broadcastGuard(),
    );
  });

  // PR #11776 review: a plugin engine (Antigravity) keeps a call it has not finished open past
  // `end_turn` and reports the result between turns. Only collab calls kept their context, so the
  // late result of an ordinary call (its `git commit`) was dropped and gone after reopening the task.
  it('keeps a plugin engine call left running at the end of its answer, so its later result is saved', async () => {
    const meta = { uuid: 'acp-turn' };
    noteSessionAgentKind(SESSION, 'acp');
    noteAgentMeta(SESSION, meta);
    onToolUseEvent(SESSION, { toolUseId: 'commit', toolName: 'git commit', input: {} }, meta);
    preserveTurnPersistStateForBackground(SESSION);
    resetTurnPersistState(SESSION);

    const fullResult = onToolResultFullEvent(SESSION, { toolUseId: 'commit', fullText: FULL }, null, 'background');
    const result = onToolResultEvent(SESSION, { summary: SUMMARY, toolUseIds: ['commit'] }, null, 'background');
    await flushWrites();

    expect(fullResult).toEqual({ persistId: expect.any(String), content: FULL });
    expect(result).toEqual(fullResult);
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'tool_result', content: FULL, agentMeta: meta }),
      broadcastGuard(),
    );
  });

  // #13001: ACP `plan` / `plan_update` emits a display-only `update_plan` tool_use with
  // `runtimeActivity: 'snapshot'` and no matching tool_result. Retaining it in
  // `backgroundTurnPersistStatesBySession` leaks one snapshot per turn that updates a plan.
  // Coverage gap: adjacent ACP test only covers a real unfinished tool call (`git commit`).
  // Minimal failing input: ACP turn emits a snapshot `update_plan` then ends via
  // `preserveTurnPersistStateForBackground` + `resetTurnPersistState`.
  // tier: unit (in-memory persist broadcaster).
  it('does not retain background persist state for display-only snapshot tool_use events', async () => {
    const meta = { uuid: 'acp-plan-turn' };
    noteSessionAgentKind(SESSION, 'acp');
    noteAgentMeta(SESSION, meta);
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'plan:acp-1-plan-1',
        toolName: 'update_plan',
        runtimeActivity: 'snapshot',
        input: { plan: [{ step: 'Done', status: 'completed' }] },
      },
      meta,
    );
    preserveTurnPersistStateForBackground(SESSION);
    resetTurnPersistState(SESSION);
    await flushWrites();
    vi.clearAllMocks();

    const lateResult = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['plan:acp-1-plan-1'] },
      null,
      'background',
    );
    expect(lateResult).toBeNull();
    expect(createMessage).not.toHaveBeenCalled();
  });

  // Same review: a reply a plugin engine writes between turns has no done to commit it. Once its
  // final segment is committed (sessionEventStreamCore) the whole reply is written as one row.
  it('saves a plugin engine reply written between turns when its final segment is committed', async () => {
    noteSessionAgentKind(SESSION, 'acp');
    onAssistantTextEvent(SESSION, { text: 'The content is ', isFinal: false }, null, 'background');
    onAssistantTextEvent(
      SESSION,
      { text: 'The content is `finished`', isFinal: true, isFullText: true },
      null,
      'background',
    );
    flushAssistantBlock(SESSION, null);
    await flushWrites();

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', content: 'The content is `finished`' }),
      broadcastGuard(),
    );
  });

  it('retains an in-flight background context beyond four later turns', async () => {
    const oldMeta = { uuid: 'old-in-flight-turn' };
    noteAgentMeta(SESSION, oldMeta);
    onToolUseEvent(
      SESSION,
      { toolUseId: 'late-child-long', toolName: 'collab:spawnAgent', input: {} },
      oldMeta,
    );
    preserveTurnPersistStateForBackground(SESSION);
    resetTurnPersistState(SESSION);

    for (let i = 0; i < 5; i += 1) {
      const meta = { uuid: `later-turn-${i}` };
      noteAgentMeta(SESSION, meta);
      onToolUseEvent(
        SESSION,
        { toolUseId: `later-child-${i}`, toolName: 'collab:spawnAgent', input: {} },
        meta,
      );
      preserveTurnPersistStateForBackground(SESSION);
      resetTurnPersistState(SESSION);
    }

    const result = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['late-child-long'] },
      null,
      'background',
    );

    await flushWrites();

    expect(result).toEqual({ persistId: expect.any(String), content: SUMMARY });
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'tool_result', agentMeta: oldMeta }),
      broadcastGuard(),
    );
  });

  it('drops a late background result whose parent tool_use predates session clear', async () => {
    const toolUseAt = Date.parse('2026-06-20T10:05:00.000Z');
    const clearAt = Date.parse('2026-06-20T10:05:05.000Z');
    const lateResultAt = Date.parse('2026-06-20T10:05:10.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(toolUseAt);
    onToolUseEvent(
      SESSION,
      { toolUseId: 'late-cleared-child', toolName: 'collab:spawnAgent', input: {} },
      { uuid: 'old-turn' },
    );
    preserveTurnPersistStateForBackground(SESSION);
    resetTurnPersistState(SESSION);
    await flushWrites();
    vi.clearAllMocks();
    noteSessionClearBoundary(SESSION, clearAt);
    nowSpy.mockReturnValue(lateResultAt);

    const result = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['late-cleared-child'] },
      null,
      'background',
    );
    const fullResult = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'late-cleared-child', fullText: FULL },
      null,
      'background',
    );
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(result).toBeNull();
    expect(fullResult).toBeNull();
    expect(createMessage).not.toHaveBeenCalled();
  });
});

describe('tool_result 顺序:先 tool_result_full(全文)后 tool_result(摘要)', () => {
  it('全文先 buffer(无显示),摘要到达时建消息并用全文', async () => {
    const r1 = onToolResultFullEvent(SESSION, { toolUseId: 'tu_99', fullText: FULL }, null);
    // tool_use / tool_result 都没到 → buffer,无 persistId(renderer no-op)。
    expect(r1).toBeNull();
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();

    const r2 = onToolResultEvent(SESSION, { summary: SUMMARY, toolUseIds: ['tu_99'] }, null);
    // 建消息时消费 buffer,内容用更长的全文(非摘要)。
    expect(r2).toEqual({ persistId: expect.any(String), content: FULL });

    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'tool_result', content: FULL, clientId: r2!.persistId }),
      broadcastGuard(),
    );
  });

  it('clamps buffered full-result rows after their later tool_use', async () => {
    const fullAt = Date.parse('2026-06-20T10:05:00.000Z');
    const toolUseAt = Date.parse('2026-06-20T10:05:02.000Z');
    const summaryAt = Date.parse('2026-06-20T10:05:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(fullAt);
    expect(onToolResultFullEvent(SESSION, { toolUseId: 'tu_late_summary', fullText: FULL }, null)).toBeNull();
    nowSpy.mockReturnValue(toolUseAt);
    const toolUsePersistId = onToolUseEvent(SESSION, { toolUseId: 'tu_late_summary', toolName: 'Edit', input: {} }, null);
    nowSpy.mockReturnValue(summaryAt);
    const result = onToolResultEvent(SESSION, { summary: SUMMARY, toolUseIds: ['tu_late_summary'] }, null);
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: toolUsePersistId, role: 'tool_use', createdAt: toolUseAt }),
      broadcastGuard(),
    );
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: result?.persistId,
        role: 'tool_result',
        content: FULL,
        toolUseId: 'tu_late_summary',
        createdAt: toolUseAt + 1,
      }),
      broadcastGuard(),
    );
  });

  it('clamps grouped buffered tool_result after the latest known parent tool_use', async () => {
    const fullAt = Date.parse('2026-06-20T10:05:00.000Z');
    const earlyToolUseAt = Date.parse('2026-06-20T10:05:01.000Z');
    const primaryToolUseAt = Date.parse('2026-06-20T10:05:04.000Z');
    const summaryAt = Date.parse('2026-06-20T10:05:06.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(fullAt);
    expect(onToolResultFullEvent(SESSION, { toolUseId: 'tu_early_full', fullText: FULL }, null)).toBeNull();
    nowSpy.mockReturnValue(earlyToolUseAt);
    onToolUseEvent(SESSION, { toolUseId: 'tu_early_full', toolName: 'Read', input: {} }, null);
    nowSpy.mockReturnValue(primaryToolUseAt);
    const primaryPersistId = onToolUseEvent(
      SESSION,
      { toolUseId: 'tu_primary_late', toolName: 'Edit', input: {} },
      null,
    );
    nowSpy.mockReturnValue(summaryAt);
    const result = onToolResultEvent(
      SESSION,
      { summary: SUMMARY, toolUseIds: ['tu_primary_late', 'tu_early_full'] },
      null,
    );
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: primaryPersistId,
        role: 'tool_use',
        toolUseId: 'tu_primary_late',
        createdAt: primaryToolUseAt,
      }),
      broadcastGuard(),
    );
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: result?.persistId,
        role: 'tool_result',
        content: FULL,
        toolUseId: 'tu_primary_late',
        createdAt: primaryToolUseAt + 1,
      }),
      broadcastGuard(),
    );
  });
});

describe('eager-create:tool_use 已到,tool_result_full 早于摘要', () => {
  it('直接建一条带全文的 tool_result(同源)', async () => {
    onToolUseEvent(SESSION, { toolUseId: 'tu_live', toolName: 'Edit', input: { file_path: '/tmp/a.ts' } }, null);
    vi.clearAllMocks();

    const r = onToolResultFullEvent(SESSION, { toolUseId: 'tu_live', fullText: FULL }, null);
    expect(r).toEqual({ persistId: expect.any(String), content: FULL });

    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'tool_result', content: FULL, toolUseId: 'tu_live', clientId: r!.persistId }),
      broadcastGuard(),
    );

    // 随后摘要到达 → 命中已有映射、内容没增长 → 不重复建、不 update。
    vi.clearAllMocks();
    const r2 = onToolResultEvent(SESSION, { summary: SUMMARY, toolUseIds: ['tu_live'] }, null);
    expect(r2!.persistId).toBe(r!.persistId);
    expect(r2!.content).toBe(FULL); // 保留全文
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
    expect(updateMessageContent).not.toHaveBeenCalled();
  });
});

describe('synthetic tool events:本地合成事件也返回 renderer 展示所需 payload', () => {
  it('Codex imageGeneration 合成 imagegen 三联事件时带 persistId/resolvedContent', async () => {
    const toolUse = prepareSyntheticToolEventForBroadcast(
      SESSION,
      {
        type: 'tool_use',
        data: { toolUseId: 'codex-img-1', toolName: 'imagegen', input: { status: 'completed' } },
      },
      null,
    );
    expect(toolUse).toEqual({ persistId: expect.any(String) });

    const imageResult = JSON.stringify({
      ok: true,
      kind: 'generation',
      xdt_image_url: 'xdt-image://sess-tr/generated.png',
    });

    const full = prepareSyntheticToolEventForBroadcast(
      SESSION,
      { type: 'tool_result_full', data: { toolUseId: 'codex-img-1', fullText: imageResult } },
      null,
    );
    expect(full).toEqual({ persistId: expect.any(String), resolvedContent: imageResult });

    const summary = prepareSyntheticToolEventForBroadcast(
      SESSION,
      { type: 'tool_result', data: { summary: 'image generated', toolUseIds: ['codex-img-1'] } },
      null,
    );
    expect(summary).toEqual(full);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: toolUse.persistId,
        role: 'tool_use',
        toolUseId: 'codex-img-1',
      }),
      broadcastGuard(),
    );
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: full.persistId,
        role: 'tool_result',
        content: imageResult,
        toolUseId: 'codex-img-1',
      }),
      broadcastGuard(),
    );
  });
});

describe('done orphan:残留 buffer 在 turn 末 flush', () => {
  it('buffer 的全文在 flushOrphanToolResults 落成 orphan tool_result', async () => {
    const r = onToolResultFullEvent(SESSION, { toolUseId: 'tu_orphan', fullText: FULL }, null);
    expect(r).toBeNull(); // buffered
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();

    flushOrphanToolResults(SESSION, null);
    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'tool_result', content: FULL, toolUseId: 'tu_orphan' }),
      broadcastGuard(),
    );
  });

  it('clamps buffered orphan tool_result after its later tool_use', async () => {
    const fullAt = Date.parse('2026-06-20T10:06:00.000Z');
    const toolUseAt = Date.parse('2026-06-20T10:06:02.000Z');
    const doneAt = Date.parse('2026-06-20T10:06:05.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(fullAt);
    expect(onToolResultFullEvent(SESSION, { toolUseId: 'tu_late_orphan', fullText: FULL }, null)).toBeNull();
    nowSpy.mockReturnValue(toolUseAt);
    const toolUsePersistId = onToolUseEvent(SESSION, { toolUseId: 'tu_late_orphan', toolName: 'Edit', input: {} }, null);
    nowSpy.mockReturnValue(doneAt);
    try {
      flushOrphanToolResults(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: toolUsePersistId, role: 'tool_use', createdAt: toolUseAt }),
      broadcastGuard(),
    );
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        role: 'tool_result',
        content: FULL,
        toolUseId: 'tu_late_orphan',
        createdAt: toolUseAt + 1,
      }),
      broadcastGuard(),
    );
  });
});

describe('thinking persistence', () => {
  it('drops interrupted thinking at the turn boundary but keeps finalized blocks pending write', async () => {
    // 回归：turn 中途死掉的思考块(无 final)若留在快照里,历史视图会把它当 live 行
    // 追加到时间线末尾,「正在工作…」预览被钉死在早已结束的历史思考上。
    // 旧实现里 resetTurnPersistState 不碰快照,本用例在修复前返回两条而失败。
    let finishWrite!: () => void;
    vi.mocked(createMessage).mockImplementationOnce(() => new Promise((resolve) => {
      finishWrite = () => resolve({} as Awaited<ReturnType<typeof createMessage>>);
    }));
    onThinkingEvent(SESSION, { stage: 'start', blockId: 'dead-thought' }, null);
    onThinkingEvent(SESSION, { stage: 'delta', blockId: 'dead-thought', text: 'streamed, then the attempt died' }, null);
    onThinkingEvent(SESSION, { stage: 'final', blockId: 'sealed-thought', text: 'complete thought' }, null);
    resetTurnPersistState(SESSION);
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([expect.objectContaining({
      clientId: 'sealed-thought', content: expect.objectContaining({ text: 'complete thought' }),
    })]);
    // Drain before resolving: the queued write must consume its pending mock first,
    // otherwise the module-level writeChain stalls for every later test.
    await flushWrites();
    finishWrite();
    await flushWrites();
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
  });

  it('keeps final thinking across terminal resets until the queued write succeeds', async () => {
    let finishWrite!: () => void;
    vi.mocked(createMessage).mockImplementationOnce(() => new Promise((resolve) => {
      finishWrite = () => resolve({} as Awaited<ReturnType<typeof createMessage>>);
    }));
    onThinkingEvent(SESSION, { stage: 'final', blockId: 'pending-final', text: 'complete thought' }, null);
    resetTurnPersistState(SESSION);
    await flushWrites();
    try {
      resetTurnPersistState(SESSION);
      expect(getSessionThinkingSnapshots(SESSION)).toEqual([expect.objectContaining({
        clientId: 'pending-final', content: expect.objectContaining({ text: 'complete thought' }),
      })]);
    } finally {
      finishWrite();
      await flushWrites();
    }
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
  });

  it.each(['clear', 'session', 'tree', 'owner'] as const)(
    'keeps failed final thinking until explicit %s cleanup', async (boundary) => {
      vi.mocked(createMessage).mockRejectedValueOnce(new Error('write failed'));
      onThinkingEvent(SESSION, { stage: 'final', blockId: 'failed-final', text: 'recoverable' }, null);
      resetTurnPersistState(SESSION);
      await flushWrites();
      expect(getSessionThinkingSnapshots(SESSION)).toHaveLength(1);
      if (boundary === 'clear') noteSessionClearBoundary(SESSION, Date.now());
      if (boundary === 'session') clearSessionPersistState(SESSION);
      if (boundary === 'tree') clearSessionThinkingSnapshots(SESSION);
      if (boundary === 'owner') ownerScopeState.current = false;
      expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
      ownerScopeState.current = true;
      expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
    },
  );

  it('keeps a replacement final marker when an older write settles after history cleanup', async () => {
    // Greptile P2 回归：releaseSnapshot 闭包持旧快照。若按 blockId 无条件删当前标记,
    // 旧写收口会误删同 blockId 替代快照的 final 标记 → 随后的 turn 终态误删待写快照,
    // 写失败时也无法按既有契约保留。修复后标记按捕获的快照身份比对。
    let finishOld!: () => void;
    let finishNew!: () => void;
    vi.mocked(createMessage).mockImplementationOnce(() => new Promise((resolve) => {
      finishOld = () => resolve({} as Awaited<ReturnType<typeof createMessage>>);
    }));
    vi.mocked(createMessage).mockImplementationOnce(() => new Promise((resolve) => {
      finishNew = () => resolve({} as Awaited<ReturnType<typeof createMessage>>);
    }));
    onThinkingEvent(SESSION, { stage: 'final', blockId: 'reused', text: 'old' }, null);
    await flushWrites(); // 旧写已开跑、挂起
    clearSessionThinkingSnapshots(SESSION);
    onThinkingEvent(SESSION, { stage: 'delta', blockId: 'reused', text: 'new' }, null);
    onThinkingEvent(SESSION, { stage: 'final', blockId: 'reused', text: 'new full' }, null);
    finishOld(); // 旧写收口 → 旧 release 回调跑,不得碰替代快照的标记
    await flushWrites();
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([expect.objectContaining({
      clientId: 'reused', content: expect.objectContaining({ text: 'new full' }),
    })]);
    resetTurnPersistState(SESSION);
    expect(getSessionThinkingSnapshots(SESSION)).toHaveLength(1);
    finishNew();
    await flushWrites();
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
  });

  it('does not let an old write release a replacement snapshot after history cleanup', async () => {
    let finishWrite!: () => void;
    vi.mocked(createMessage).mockImplementationOnce(() => new Promise((resolve) => {
      finishWrite = () => resolve({} as Awaited<ReturnType<typeof createMessage>>);
    }));
    onThinkingEvent(SESSION, { stage: 'final', blockId: 'reused', text: 'old' }, null);
    await flushWrites();
    clearSessionThinkingSnapshots(SESSION);
    onThinkingEvent(SESSION, { stage: 'delta', blockId: 'reused', text: 'new' }, null);
    finishWrite();
    await flushWrites();
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([expect.objectContaining({
      clientId: 'reused', content: expect.objectContaining({ text: 'new' }),
    })]);
    onThinkingEvent(SESSION, { stage: 'redacted', blockId: 'reused' }, null);
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
    await flushWrites();
  });

  it('recovers thinking accumulated while folded, then rejects it after an owner change', () => {
    onThinkingEvent(SESSION, { stage: 'start', blockId: 'live-thought' }, null);
    onThinkingEvent(SESSION, { stage: 'delta', blockId: 'live-thought', text: 'first ' }, null);
    onThinkingEvent(SESSION, { stage: 'delta', blockId: 'live-thought', text: 'second' }, null);
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([expect.objectContaining({
      clientId: 'live-thought', content: expect.objectContaining({ text: 'first second' }),
    })]);
    ownerScopeState.current = false;
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
    ownerScopeState.current = true;
    expect(getSessionThinkingSnapshots(SESSION)).toEqual([]);
  });

  it('anchors the row at the thinking start instead of the delayed write time', async () => {
    // 块结束时才写入,但排序锚点必须是块的真实起点:按写入时刻排,一个跨过最终回复的
    // 思考块会落到回复之后,渲染层就为它多折出一段「已工作」。
    const finishedAt = Date.parse('2026-06-20T09:10:00.000Z');
    const delayedWriteTime = Date.parse('2026-06-20T09:10:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValueOnce(finishedAt).mockReturnValue(delayedWriteTime);
    try {
      onThinkingEvent(
        SESSION,
        { stage: 'final', blockId: 'thinking-1', text: 'reasoned answer', durationMs: 7_000 },
        null,
      );
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: 'thinking-1',
        role: 'thinking',
        content: {
          kind: 'thinking',
          text: 'reasoned answer',
          durationMs: 7_000,
          isRedacted: false,
          finishedAt,
        },
        createdAt: finishedAt - 7_000,
      }),
      broadcastGuard(),
    );
  });

  it('persists redacted thinking as a structured hidden row', async () => {
    const finishedAt = Date.parse('2026-06-20T09:11:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(finishedAt);
    try {
      onThinkingEvent(
        SESSION,
        { stage: 'redacted', blockId: 'thinking-redacted' },
        null,
      );
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: 'thinking-redacted',
        role: 'thinking',
        content: {
          kind: 'thinking',
          text: '',
          durationMs: 0,
          isRedacted: true,
          finishedAt,
        },
        createdAt: finishedAt,
      }),
      broadcastGuard(),
    );
  });
});

describe('event timestamp persistence', () => {
  it('reads current text with its stable identity without persisting or sealing it', async () => {
    const persistId = onAssistantTextEvent(SESSION, { text: 'prefix', isFinal: false }, null);
      const snapshot = getSessionTextSnapshot(SESSION);
      expect(Number.isFinite(Date.parse(snapshot!.event.data.createdAt))).toBe(true);
    onAssistantTextEvent(SESSION, { text: ' suffix', isFinal: false }, null);
    expect(snapshot?.event.data.text).toBe('prefix');
    expect(getSessionTextSnapshot(SESSION)).toMatchObject({
      persistId, event: { data: { text: 'prefix suffix', isFullText: true, isFinal: false } },
    });
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
    flushAssistantBlock(SESSION);
    expect(getSessionTextSnapshot(SESSION)).toBeNull();
    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(SESSION,
        expect.objectContaining({
          clientId: persistId, content: 'prefix suffix', createdAt: Date.parse(snapshot!.event.data.createdAt),
        }), broadcastGuard());
  });
  it('uses the first assistant delta timestamp when the block is flushed later', async () => {
    const startedAt = Date.parse('2026-06-20T10:00:00.000Z');
    const delayedWriteTime = Date.parse('2026-06-20T10:00:05.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(startedAt);
    const persistId = onAssistantTextEvent(SESSION, { text: 'hello', isFinal: false }, null);
    nowSpy.mockReturnValue(delayedWriteTime);
    try {
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'assistant',
        content: 'hello',
        createdAt: startedAt,
      }),
      broadcastGuard(),
    );
  });

  it('stamps a pre-turn assistant block with the turn start when the turn writes into it', async () => {
    const attachAt = Date.parse('2026-06-20T11:00:00.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:00:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    // 运行时就绪 / 重连时到达的非 final text（扩展 notify、宿主机提示）不属于本轮，
    // 却会先建一个 block；它的 createdAt 早于本轮 user 行。
    nowSpy.mockReturnValue(attachAt);
    onAssistantTextEvent(SESSION, { text: 'runtime notice', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    let persistId: string | undefined;
    try {
      noteTurnStarted(SESSION);
      persistId = onAssistantTextEvent(SESSION, { text: 'reply', isFinal: false }, null);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'assistant',
        createdAt: turnStartAt,
      }),
      broadcastGuard(),
    );
  });

  it('keeps the block own start when the turn created it', async () => {
    const turnStartAt = Date.parse('2026-06-20T11:01:30.000Z');
    const firstDeltaAt = Date.parse('2026-06-20T11:01:31.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteTurnStarted(SESSION);
      nowSpy.mockReturnValue(firstDeltaAt);
      onAssistantTextEvent(SESSION, { text: 'reply', isFinal: false }, null);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', createdAt: firstDeltaAt }),
      broadcastGuard(),
    );
  });

  it('keeps a pre-turn block the turn never wrote to before the turn start', async () => {
    const noticeAt = Date.parse('2026-06-20T11:01:00.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:01:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(noticeAt);
    onAssistantTextEvent(SESSION, { text: 'runtime notice', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteTurnStarted(SESSION);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', createdAt: noticeAt }),
      broadcastGuard(),
    );
  });

  it('stamps a pre-turn block when the turn writes its authoritative full text', async () => {
    const attachAt = Date.parse('2026-06-20T11:02:00.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:02:04.000Z');
    const fullTextAt = Date.parse('2026-06-20T11:02:09.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(attachAt);
    onAssistantTextEvent(SESSION, { text: 'runtime notice', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteTurnStarted(SESSION);
      nowSpy.mockReturnValue(fullTextAt);
      onAssistantTextEvent(SESSION, { text: 'reply', isFinal: true, isFullText: true }, null);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', createdAt: turnStartAt }),
      broadcastGuard(),
    );
  });

  it('does not stamp a pre-turn block from an unrelated non-full-text final', async () => {
    const attachAt = Date.parse('2026-06-20T11:06:00.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:06:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(attachAt);
    onAssistantTextEvent(SESSION, { text: 'runtime notice', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteTurnStarted(SESSION);
      // 内容不同、且不是更长前缀的 final 可能属于相邻 text block，不能归到当前提示上。
      onAssistantTextEvent(SESSION, { text: 'different reply', isFinal: true }, null);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        role: 'assistant',
        content: 'runtime notice',
        createdAt: attachAt,
      }),
      broadcastGuard(),
    );
  });

  it('stamps a pre-turn block when an accepted longer-prefix final completes it', async () => {
    const attachAt = Date.parse('2026-06-20T11:07:00.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:07:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(attachAt);
    onAssistantTextEvent(SESSION, { text: 'reply', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteTurnStarted(SESSION);
      onAssistantTextEvent(SESSION, { text: 'reply continued', isFinal: true }, null);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        role: 'assistant',
        content: 'reply continued',
        createdAt: turnStartAt,
      }),
      broadcastGuard(),
    );
  });

  it('stamps a pre-turn block on an equal-length final without isFullText', async () => {
    const attachAt = Date.parse('2026-06-20T11:04:00.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:04:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(attachAt);
    onAssistantTextEvent(SESSION, { text: 'reply', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteTurnStarted(SESSION);
      // Claude Code 重连 / delta 丢失后可能补发等长的 final 全文，不重写 block。
      onAssistantTextEvent(SESSION, { text: 'reply', isFinal: true }, null);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', createdAt: turnStartAt }),
      broadcastGuard(),
    );
  });

  it('does not stamp a pre-turn block from a background turn text', async () => {
    const attachAt = Date.parse('2026-06-20T11:05:00.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:05:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(attachAt);
    onAssistantTextEvent(SESSION, { text: 'runtime notice', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteTurnStarted(SESSION);
      onAssistantTextEvent(SESSION, { text: 'reply', isFinal: false }, null, 'background');
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', createdAt: attachAt }),
      broadcastGuard(),
    );
  });

  it('does not lift a pre-/clear block above the clear boundary', async () => {
    const preClearAt = Date.parse('2026-06-20T11:03:00.000Z');
    const clearedAt = Date.parse('2026-06-20T11:03:02.000Z');
    const turnStartAt = Date.parse('2026-06-20T11:03:04.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(preClearAt);
    onAssistantTextEvent(SESSION, { text: 'runtime notice', isFinal: false }, null);
    nowSpy.mockReturnValue(turnStartAt);
    try {
      noteSessionClearBoundary(SESSION, clearedAt);
      noteTurnStarted(SESSION);
      onAssistantTextEvent(SESSION, { text: 'reply', isFinal: false }, null);
      flushAssistantBlock(SESSION, null);
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', createdAt: preClearAt }),
      broadcastGuard(),
    );
  });

  it('captures non-thinking create timestamps before queued writes drain', async () => {
    const eventAt = Date.parse('2026-06-20T10:01:00.000Z');
    const delayedWriteTime = Date.parse('2026-06-20T10:01:07.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(eventAt);
    const toolUseId = onToolUseEvent(SESSION, { toolUseId: 'tu_time', toolName: 'Bash', input: {} }, null);
    const toolResult = onToolResultEvent(SESSION, { summary: SUMMARY, toolUseIds: ['tu_time'] }, null);
    const askId = onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'ask-time',
      questions: [{ question: 'Continue?' }],
    });
    nowSpy.mockReturnValue(delayedWriteTime);
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: toolUseId, role: 'tool_use', createdAt: eventAt }),
      broadcastGuard(),
    );
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: toolResult?.persistId, role: 'tool_result', createdAt: eventAt }),
      broadcastGuard(),
    );
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: askId, role: 'ask_user', createdAt: eventAt }),
      broadcastGuard(),
    );
  });

  it('keeps the early full-result event timestamp when a later summary creates the row', async () => {
    const fullAt = Date.parse('2026-06-20T10:02:00.000Z');
    const summaryAt = Date.parse('2026-06-20T10:02:03.000Z');
    const delayedWriteTime = Date.parse('2026-06-20T10:02:09.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(fullAt);
    expect(onToolResultFullEvent(SESSION, { toolUseId: 'tu_buffered', fullText: FULL }, null)).toBeNull();
    nowSpy.mockReturnValue(summaryAt);
    const result = onToolResultEvent(SESSION, { summary: SUMMARY, toolUseIds: ['tu_buffered'] }, null);
    nowSpy.mockReturnValue(delayedWriteTime);
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: result?.persistId,
        role: 'tool_result',
        content: FULL,
        createdAt: fullAt,
      }),
      broadcastGuard(),
    );
  });

  it('suppresses broadcasts for queued event-time rows hidden by /clear', async () => {
    const eventAt = Date.parse('2026-06-20T10:03:00.000Z');
    const clearAt = Date.parse('2026-06-20T10:03:01.000Z');
    const delayedWriteTime = Date.parse('2026-06-20T10:03:05.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(eventAt);
    const persistId = onAssistantTextEvent(SESSION, { text: 'stale after clear', isFinal: true }, null);
    noteSessionClearBoundary(SESSION, clearAt);
    nowSpy.mockReturnValue(delayedWriteTime);
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'assistant',
        content: 'stale after clear',
        createdAt: eventAt,
      }),
      broadcastGuard(),
    );
    const opts = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[2] as
      | { shouldBroadcast?: () => boolean }
      | undefined;
    expect(opts?.shouldBroadcast?.()).toBe(false);
  });

  it('suppresses broadcasts when /clear happens after the DB write starts', async () => {
    const eventAt = Date.parse('2026-06-20T10:03:10.000Z');
    const clearAt = Date.parse('2026-06-20T10:03:11.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(eventAt);
    const persistId = onAssistantTextEvent(SESSION, { text: 'stale during write', isFinal: true }, null);
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'assistant',
        content: 'stale during write',
        createdAt: eventAt,
      }),
      broadcastGuard(),
    );

    const opts = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[2] as
      | { shouldBroadcast?: () => boolean }
      | undefined;
    noteSessionClearBoundary(SESSION, clearAt);
    expect(opts?.shouldBroadcast?.()).toBe(false);
  });

  it('keeps the latest /clear boundary when older async updates arrive later', async () => {
    const firstClearAt = Date.parse('2026-06-20T10:03:20.000Z');
    const eventAt = Date.parse('2026-06-20T10:03:21.000Z');
    const secondClearAt = Date.parse('2026-06-20T10:03:22.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(eventAt);
    const persistId = onAssistantTextEvent(SESSION, { text: 'between clears', isFinal: true }, null);
    noteSessionClearBoundary(SESSION, secondClearAt);
    noteSessionClearBoundary(SESSION, firstClearAt);
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'assistant',
        content: 'between clears',
        createdAt: eventAt,
      }),
      broadcastGuard(),
    );

    const opts = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[2] as
      | { shouldBroadcast?: () => boolean }
      | undefined;
    expect(opts?.shouldBroadcast?.()).toBe(false);
  });

  it('keeps /clear broadcast guard when session close cleanup runs before queued writes drain', async () => {
    const eventAt = Date.parse('2026-06-20T10:04:00.000Z');
    const clearAt = Date.parse('2026-06-20T10:04:01.000Z');
    const delayedWriteTime = Date.parse('2026-06-20T10:04:05.000Z');
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(eventAt);
    const persistId = onAssistantTextEvent(SESSION, { text: 'stale after close', isFinal: true }, null);
    noteSessionClearBoundary(SESSION, clearAt);
    clearSessionPersistState(SESSION);
    nowSpy.mockReturnValue(delayedWriteTime);
    try {
      await flushWrites();
    } finally {
      nowSpy.mockRestore();
    }

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'assistant',
        content: 'stale after close',
        createdAt: eventAt,
      }),
      broadcastGuard(),
    );
    const opts = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[2] as
      | { shouldBroadcast?: () => boolean }
      | undefined;
    expect(opts?.shouldBroadcast?.()).toBe(false);
  });
});

describe('guard / 幂等', () => {
  it('空 toolUseId 或非字符串 fullText 直接忽略(返回 null、不落库)', async () => {
    expect(onToolResultFullEvent(SESSION, { toolUseId: '', fullText: FULL }, null)).toBeNull();
    expect(
      onToolResultFullEvent(SESSION, { toolUseId: 'tu_x', fullText: 123 as unknown as string }, null),
    ).toBeNull();
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it('内容未变的 tool_result_full → 返回 null、不重复 update', async () => {
    onToolResultEvent(SESSION, { summary: FULL, toolUseIds: ['tu_dup'] }, null);
    await flushWrites();
    vi.clearAllMocks();

    const r = onToolResultFullEvent(SESSION, { toolUseId: 'tu_dup', fullText: FULL }, null);
    expect(r).toBeNull();
    await flushWrites();
    expect(updateMessageContent).not.toHaveBeenCalled();
  });
});

describe('assistant isFinal burst DUP-SKIP(P1:main 对称去重,防重复 isFinal 落第二行)', () => {
  it('紧邻的同内容 isFinal burst 连发两次 → 只落一行、复用同一 persistId', async () => {
    const r1 = onAssistantTextEvent(SESSION, { text: 'Done.', isFinal: true }, null);
    const r2 = onAssistantTextEvent(SESSION, { text: 'Done.', isFinal: true }, null);
    expect(typeof r1).toBe('string');
    expect(r2).toBe(r1); // 复用,不新建
    await flushWrites();
    // 只 create 一次(第二次被 DUP-SKIP 挡在落库层)。
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ role: 'assistant', content: 'Done.', clientId: r1 }),
      broadcastGuard(),
    );
  });

  it('中间夹了别的消息(tool_use)→ 同内容 assistant 不被误删(与 renderer 1:1)', async () => {
    const r1 = onAssistantTextEvent(SESSION, { text: 'Done.', isFinal: true }, null);
    onToolUseEvent(SESSION, { toolUseId: 'tu_mid', toolName: 'Edit', input: {} }, null);
    const r3 = onAssistantTextEvent(SESSION, { text: 'Done.', isFinal: true }, null);
    // 相邻的上一条是 tool_use,不是 assistant → 第二条 'Done.' 正常新建,不被吞。
    expect(r3).not.toBe(r1);
    await flushWrites();
    const assistantCreates = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[1] as { role?: string }).role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
  });

  it('交互边界 flush 后,同源 isFinal 全文快照复用已落库行(ask_user 行打断相邻守卫)', async () => {
    const persistId = onAssistantTextEvent(SESSION, { text: '选哪个?', isFinal: false }, null);
    // 交互边界:先 flush 在飞 assistant,再落 ask_user 行(会把 lastPersistedMsgBySession
    // 刷成非 assistant,使相邻 DUP-SKIP 失效)。
    flushAssistantBlock(SESSION, null);
    onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'req-dup-after-flush',
      questions: [{ question: '选哪个?' }],
    });
    // 随后 message_end 的权威全文快照(带 usage meta)到达 —— 必须复用同一行。
    const lateFinalId = onAssistantTextEvent(
      SESSION,
      { text: '选哪个?', isFinal: true, isFullText: true },
      { model: 'pi-test', stopReason: 'toolUse', usage: {} },
    );
    expect(lateFinalId).toBe(persistId);
    await flushWrites();
    const assistantCreates = vi.mocked(createMessage).mock.calls
      .filter(([, message]) => message.role === 'assistant');
    expect(assistantCreates).toHaveLength(1);
    expect(assistantCreates[0]?.[1]).toEqual(
      expect.objectContaining({ clientId: persistId, content: '选哪个?' }),
    );
    // message_end 才带来的终态 meta 必须合并回被复用的行,不能因复用而丢失。
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({ model: 'pi-test', stopReason: 'toolUse' }),
    );
    expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.anything(),
    );
  });

  it('边界 flush 只攒到部分文本时,终态全文更新既有行而不是另起一行', async () => {
    const persistId = onAssistantTextEvent(SESSION, { text: '选哪个', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'req-partial-flush',
      questions: [{ question: '选哪个?' }],
    });
    // message_end 是权威全文,与已 flush 的部分文本不完全相等。
    const lateFinalId = onAssistantTextEvent(
      SESSION,
      { text: '选哪个?', isFinal: true, isFullText: true },
      { model: 'pi-test', stopReason: 'toolUse', usage: {} },
    );
    expect(lateFinalId).toBe(persistId);
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId, '选哪个?', undefined,
      expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(broadcastMessageRow).toHaveBeenCalled();
    const assistantCreates = vi.mocked(createMessage).mock.calls
      .filter(([, message]) => message.role === 'assistant');
    expect(assistantCreates).toHaveLength(1);
  });

  it.each(['next-delta', 'tool-result', 'clear', 'owner'] as const)('keeps accepted boundary corrections until clear/owner changes (%s)', async (boundary) => {
    const persistId = onAssistantTextEvent(SESSION, { text: 'Draft', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    onInteractionMessage(SESSION, {
      kind: 'ask_user_question', requestId: 'queued-final', questions: [{ question: 'Continue?' }],
    });
    await flushWrites();
    let savedText = 'Draft';
    vi.mocked(updateMessageContent).mockImplementationOnce(async (_sessionId, _clientId, text, _scope, options) => {
      if (options?.isCurrent && !options.isCurrent()) return null;
      if (typeof text !== 'string') throw new Error('Expected assistant text');
      savedText = text;
      return {} as Awaited<ReturnType<typeof updateMessageContent>>;
    });
    expect(onAssistantTextEvent(SESSION, { text: 'Corrected', isFinal: true, isFullText: true }, null)).toBe(persistId);
    if (boundary === 'clear') noteSessionClearBoundary(SESSION, Date.now() + 1000);
    else if (boundary === 'owner') ownerScopeState.current = false;
    else if (boundary === 'tool-result') onToolResultEvent(SESSION, { toolUseIds: ['queued-tool'], summary: 'done' }, null);
    else onAssistantTextEvent(SESSION, { text: 'Next reply', isFinal: false }, null);
    await flushWrites();
    expect(savedText).toBe(boundary === 'clear' || boundary === 'owner' ? 'Draft' : 'Corrected');
  });

  it('边界后落过别的消息(tool_use)时同文本快照不复用,仍单独落行', async () => {
    const persistId = onAssistantTextEvent(SESSION, { text: 'Done.', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    onToolUseEvent(SESSION, { toolUseId: 'tu_between', toolName: 'Edit', input: {} }, null);
    const lateFinalId = onAssistantTextEvent(
      SESSION,
      { text: 'Done.', isFinal: true, isFullText: true },
      null,
    );
    // 上一条已落库消息不是交互行 → 复用窗口已关闭,不能吞这条合法消息。
    expect(lateFinalId).not.toBe(persistId);
    await flushWrites();
    const assistantCreates = vi.mocked(createMessage).mock.calls
      .filter(([, message]) => message.role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
  });

  it('tool_use 边界留下的记录不会被随后到达的交互行重新激活(陈旧候选不上身)', async () => {
    // 1) assistant 文本在普通 tool_use 边界 flush(不是交互边界)。
    const earlyId = onAssistantTextEvent(SESSION, { text: '早些时候的回复', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    onToolUseEvent(SESSION, { toolUseId: 'tu_early', toolName: 'Edit', input: {} }, null);
    // 2) 随后到来的 ask_user 前没有新的文本 block:交互行落库,旧记录不得被角色激活。
    onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'req-stale-candidate',
      questions: [{ question: '继续吗?' }],
    });
    // 3) 当前这条 assistant 消息的权威终态全文(无 agentMessageId,只有 isFullText)。
    const currentId = onAssistantTextEvent(
      SESSION,
      { text: '继续吗?', isFinal: true, isFullText: true },
      { model: 'pi-test', stopReason: 'toolUse', usage: {} },
    );
    // 必须另起一行:不能把当前全文写到更早那条上(内容/meta 都被覆盖)。
    expect(currentId).not.toBe(earlyId);
    await flushWrites();
    expect(updateMessageContent).not.toHaveBeenCalledWith(SESSION, earlyId, '继续吗?');
    const assistantCreates = vi.mocked(createMessage).mock.calls
      .filter(([, message]) => message.role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
  });

  it('交互被回答后迟到的同源终态全文仍复用该行(resolution 不作废复用窗口)', async () => {
    const persistId = onAssistantTextEvent(SESSION, { text: '同一句话', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    const request = { kind: 'ask_user_question' as const, requestId: 'req-reuse-window', questions: [{ question: '同一句话' }] };
    const askId = onInteractionMessage(SESSION, request);
    expect(askId).toBeTruthy();
    // 用户可能在 message_end 的全文快照被消费前就答完(两条路径竞速):回答本身
    // 不作废复用窗口,否则这块正文会在提问卡之后再落一行。
    onInteractionResolved(SESSION, askId, 'ask_user_question', request, { answers: { '同一句话': '答' } });
    const lateFinalId = onAssistantTextEvent(
      SESSION,
      { text: '同一句话', isFinal: true, isFullText: true },
      { model: 'pi-test', stopReason: 'toolUse', usage: {} },
    );
    expect(lateFinalId).toBe(persistId);
    await flushWrites();
    const assistantCreates = vi.mocked(createMessage).mock.calls
      .filter(([, message]) => message.role === 'assistant');
    expect(assistantCreates).toHaveLength(1);
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({ model: 'pi-test', stopReason: 'toolUse' }),
    );
  });

  it('边界复用窗口内同一份终态快照重复投递两次 → 仍只落一行、复用同一 persistId', async () => {
    const persistId = onAssistantTextEvent(SESSION, { text: '选哪个?', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'req-repeat-final',
      questions: [{ question: '选哪个?' }],
    });
    const meta = { model: 'pi-test', stopReason: 'toolUse', usage: {} };
    const first = onAssistantTextEvent(SESSION, { text: '选哪个?', isFinal: true, isFullText: true }, meta);
    const second = onAssistantTextEvent(SESSION, { text: '选哪个?', isFinal: true, isFullText: true }, meta);
    // 上一条已落库消息是交互行 → 相邻 DUP-SKIP 看不到已落库的 assistant 行;
    // 复用记录不能在第一次命中时就消费掉,否则第二次投递会另起一行。
    expect(first).toBe(persistId);
    expect(second).toBe(persistId);
    await flushWrites();
    const assistantCreates = vi.mocked(createMessage).mock.calls
      .filter(([, message]) => message.role === 'assistant');
    expect(assistantCreates).toHaveLength(1);
  });

  it('交互边界 flush 后,不同 SDK 消息的同文本快照仍单独落行(身份不同不吞)', async () => {
    const firstId = onAssistantTextEvent(SESSION, { text: '选哪个?', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'req-dup-distinct',
      questions: [{ question: '选哪个?' }],
    });
    const secondId = onAssistantTextEvent(
      SESSION,
      { text: '选哪个?', isFinal: true, isFullText: true, agentMessageId: 'msg-second' },
      null,
    );
    expect(secondId).not.toBe(firstId);
    await flushWrites();
    const assistantCreates = vi.mocked(createMessage).mock.calls
      .filter(([, message]) => message.role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
  });

  it('P1b:跨 turn(reset 之后)同内容 burst 不去重 → 两次 create、不丢消息', async () => {
    // turn1 非流式 burst "X";turn 结束 reset(用户消息走 renderer、不更新 main tracker,
    // 故必须靠 reset 清 tracker,否则 turn2 同内容 burst 会被误判重复跳 create → 丢回复)。
    const r1 = onAssistantTextEvent(SESSION, { text: 'X', isFinal: true }, null);
    resetTurnPersistState(SESSION);
    const r2 = onAssistantTextEvent(SESSION, { text: 'X', isFinal: true }, null);
    expect(r2).not.toBe(r1); // 跨 turn 不复用
    await flushWrites();
    const assistantCreates = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[1] as { role?: string }).role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
  });
});

describe('stale-idle assistant late final identity', () => {
  it('reuses the sealed row for the same SDK request after per-turn reset', async () => {
    const meta = { requestId: 'req-stale-idle', uuid: 'assistant-stale-idle' };
    const persistId = onAssistantTextEvent(
      SESSION,
      { text: 'Cindy 能够理解多轮对', isFinal: false },
      meta,
    );
    sealAssistantBlockForLateFinal(SESSION, null);
    expect(consumeLastAssistantPersistId(SESSION)).toBe(persistId);
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBe(persistId);
    resetTurnPersistState(SESSION);

    const lateFinalId = onAssistantTextEvent(
      SESSION,
      { text: 'Cindy 能够理解多轮对', isFinal: true, isFullText: true },
      { ...meta, uuid: 'assistant-late-snapshot', stopReason: 'stop_sequence' },
    );
    expect(lateFinalId).toBe(persistId);
    // The late final must not restore the consumed turn target: a paired done
    // still belongs to the stale-idle failure seal rather than a new success.
    expect(consumeLastAssistantPersistId(SESSION)).toBeUndefined();
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBeUndefined();

    await flushWrites();
    const assistantCreates = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[1] as { role?: string }).role === 'assistant');
    expect(assistantCreates).toHaveLength(1);
    expect(assistantCreates[0]?.[1]).toEqual(
      expect.objectContaining({ clientId: persistId, content: 'Cindy 能够理解多轮对' }),
    );
    expect(updateMessageContent).not.toHaveBeenCalled();
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
  });

  it('updates the same row when the matching late final supplies a longer snapshot', async () => {
    const meta = { requestId: 'req-longer-final', uuid: 'assistant-longer-final' };
    const persistId = onAssistantTextEvent(
      SESSION,
      { text: 'partial', isFinal: false },
      meta,
    );
    sealAssistantBlockForLateFinal(SESSION, null);
    consumeLastAssistantPersistId(SESSION);
    consumeLastTopLevelAssistantPersistId(SESSION);
    resetTurnPersistState(SESSION);

    expect(onAssistantTextEvent(
      SESSION,
      { text: 'partial output', isFinal: true, isFullText: true },
      meta,
    )).toBe(persistId);
    await flushWrites();

    const assistantCreates = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[1] as { role?: string }).role === 'assistant');
    expect(assistantCreates).toHaveLength(1);
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId, 'partial output', undefined,
      expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
    expect(broadcastMessageRow).toHaveBeenCalled();
  });

  it.each(['next-seal', 'clear', 'owner'] as const)('keeps an accepted sealed correction across candidate replacement (%s)', async (boundary) => {
    const meta = { requestId: 'sealed-a', uuid: 'sealed-a' };
    onAssistantTextEvent(SESSION, { text: 'Draft', isFinal: false }, meta);
    sealAssistantBlockForLateFinal(SESSION);
    resetTurnPersistState(SESSION);
    await flushWrites();
    let savedText = 'Draft';
    vi.mocked(updateMessageContent).mockImplementationOnce(async (_sessionId, _clientId, text, _scope, options) => {
      if (options?.isCurrent && !options.isCurrent()) return null;
      if (typeof text !== 'string') throw new Error('Expected assistant text');
      savedText = text;
      return {} as Awaited<ReturnType<typeof updateMessageContent>>;
    });
    onAssistantTextEvent(SESSION, { text: 'Corrected', isFinal: true, isFullText: true }, meta);
    if (boundary === 'clear') noteSessionClearBoundary(SESSION, Date.now() + 1000);
    else if (boundary === 'owner') ownerScopeState.current = false;
    else {
      onAssistantTextEvent(SESSION, { text: 'Next reply', isFinal: false }, { requestId: 'sealed-b', uuid: 'sealed-b' });
      sealAssistantBlockForLateFinal(SESSION);
    }
    await flushWrites();
    expect(savedText).toBe(boundary === 'next-seal' ? 'Corrected' : 'Draft');
  });

  it('keeps identical text from a different SDK request as a separate message', async () => {
    const firstId = onAssistantTextEvent(
      SESSION,
      { text: 'same text', isFinal: false },
      { requestId: 'req-first', uuid: 'assistant-first' },
    );
    sealAssistantBlockForLateFinal(SESSION, null);
    consumeLastAssistantPersistId(SESSION);
    consumeLastTopLevelAssistantPersistId(SESSION);
    resetTurnPersistState(SESSION);

    const secondId = onAssistantTextEvent(
      SESSION,
      { text: 'same text', isFinal: true },
      { requestId: 'req-second', uuid: 'assistant-second' },
    );
    expect(secondId).not.toBe(firstId);
    await flushWrites();

    const assistantCreates = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[1] as { role?: string }).role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
  });

  it('keeps distinct Codex items separate within the same SDK request', async () => {
    const meta = { requestId: 'req-shared', uuid: 'assistant-shared' };
    const commentaryId = onAssistantTextEvent(
      SESSION,
      {
        text: 'same text',
        isFinal: false,
        agentMessageId: 'msg-commentary',
      },
      meta,
    );
    sealAssistantBlockForLateFinal(SESSION, null);
    consumeLastAssistantPersistId(SESSION);
    consumeLastTopLevelAssistantPersistId(SESSION);
    resetTurnPersistState(SESSION);

    const finalId = onAssistantTextEvent(
      SESSION,
      {
        text: 'same text',
        isFinal: true,
        isFullText: true,
        agentMessageId: 'msg-final',
      },
      meta,
    );
    expect(finalId).not.toBe(commentaryId);
    await flushWrites();

    const assistantCreates = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[1] as { role?: string }).role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
  });
});

describe('streamed assistant final calibration', () => {
  it.each(['tool_use', 'tool_result'])('reuses a Codex item after an intervening %s', async (boundary) => {
    const persistId = onAssistantTextEvent(SESSION,
      { text: 'Checking branch', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    onToolUseEvent(SESSION, { toolUseId: 'cmd-a', toolName: 'exec', input: {} }, null);
    if (boundary === 'tool_result') {
      onToolResultEvent(SESSION, { toolUseIds: ['cmd-a'], summary: 'main' }, null);
    }
    const final = { text: 'Checking branch', isFinal: true, isFullText: true, agentMessageId: 'msg-a' };
    expect(onAssistantTextEvent(SESSION, final, null)).toBe(persistId);
    expect(onAssistantTextEvent(SESSION, final, null)).toBe(persistId);
    await flushWrites();
    expect(vi.mocked(createMessage).mock.calls.filter(([, message]) => message.role === 'assistant')).toHaveLength(1);
  });

  it('retracts a persisted item on an empty authoritative final without disturbing the newer stream', async () => {
    const firstId = onAssistantTextEvent(SESSION,
      { text: 'Withdrawn draft', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    onToolUseEvent(SESSION, { toolUseId: 'cmd-a', toolName: 'exec', input: {} }, null);
    onAssistantTextEvent(SESSION, { text: 'Next step', agentMessageId: 'msg-b' }, null);
    const before = getSessionTextSnapshot(SESSION);
    onAssistantTextEvent(SESSION,
      { text: '', isFinal: true, isFullText: true, agentMessageId: 'msg-a' }, null);
    await flushWrites();
    expect(updateMessageContent).not.toHaveBeenCalledWith(SESSION, firstId, '');
    expect(discardPersistedAssistantMessage).toHaveBeenCalledWith(SESSION, firstId, expect.any(Function));
    expect(broadcastMessageDeleted).toHaveBeenCalledWith({ sessionId: SESSION,
      clientId: firstId, clientIds: [firstId] }, expect.anything());
    expect(getSessionTextSnapshot(SESSION)).toEqual(before);
  });

  it('does not leave a retracted item as the completion or cost target', async () => {
    onAssistantTextEvent(SESSION, { text: 'Withdrawn', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    onAssistantTextEvent(SESSION,
      { text: '', isFinal: true, isFullText: true, agentMessageId: 'msg-a' }, null);
    expect(consumeLastAssistantPersistId(SESSION)).toBeUndefined();
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBeUndefined();
    await flushWrites();
  });

  it('calibrates an older item without flushing or replacing the newer stream', async () => {
    const firstId = onAssistantTextEvent(SESSION,
      { text: 'Incorrect long draft', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    onToolUseEvent(SESSION, { toolUseId: 'cmd-a', toolName: 'exec', input: {} }, null);
    const nextId = onAssistantTextEvent(SESSION,
      { text: 'Next step', agentMessageId: 'msg-b' }, null);
    const before = getSessionTextSnapshot(SESSION);
    expect(onAssistantTextEvent(SESSION,
      { text: 'Corrected', isFinal: true, isFullText: true, agentMessageId: 'msg-a' },
      { model: 'test-model' })).toBe(firstId);
    expect(getSessionTextSnapshot(SESSION)).toEqual(before);
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, firstId, 'Corrected', undefined,
      expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(SESSION, firstId, { model: 'test-model' });
    expect(broadcastMessageRow).toHaveBeenCalled();
    expect(vi.mocked(createMessage).mock.calls.filter(([, message]) => message.role === 'assistant')).toHaveLength(1);
    flushAssistantBlock(SESSION);
    await flushWrites();
    expect(vi.mocked(createMessage).mock.calls.filter(([, message]) => message.role === 'assistant')
      .map(([, message]) => message.clientId)).toEqual([firstId, nextId]);
  });

  it('persists a final snapshot when the preceding empty block was discarded', async () => {
    onAssistantTextEvent(SESSION, { text: '', agentMessageId: 'msg-empty' }, null);
    flushAssistantBlock(SESSION);
    onToolUseEvent(SESSION, { toolUseId: 'cmd-a', toolName: 'exec', input: {} }, null);
    const persistId = onAssistantTextEvent(SESSION,
      { text: 'Recovered text', isFinal: true, isFullText: true, agentMessageId: 'msg-empty' }, null);
    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(SESSION,
      expect.objectContaining({ clientId: persistId, role: 'assistant', content: 'Recovered text' }), broadcastGuard());
  });

  it('does not publish a queued old-item correction after the transcript is cleared', async () => {
    const persistId = onAssistantTextEvent(SESSION,
      { text: 'Before clear', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    await flushWrites();
    onAssistantTextEvent(SESSION,
      { text: 'Late correction', isFinal: true, isFullText: true, agentMessageId: 'msg-a' }, null);
    noteSessionClearBoundary(SESSION, Date.now() + 1000);
    await flushWrites();
    expect(updateMessageContent).not.toHaveBeenCalledWith(SESSION, persistId, 'Late correction');
    expect(broadcastMessageRow).not.toHaveBeenCalled();
  });

  it.each(['clear', 'owner'])('stops an in-flight old-item correction when %s changes', async (boundary) => {
    onAssistantTextEvent(SESSION, { text: 'Before boundary', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    await flushWrites();
    vi.mocked(updateMessageContent).mockImplementationOnce(async () => {
      if (boundary === 'clear') noteSessionClearBoundary(SESSION, Date.now() + 1000);
      else ownerScopeState.current = false;
      return {} as never;
    });
    onAssistantTextEvent(SESSION,
      { text: 'Late correction', isFinal: true, isFullText: true, agentMessageId: 'msg-a' },
      { model: 'test-model' });
    await flushWrites();
    expect(broadcastMessageRow).not.toHaveBeenCalled();
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
  });

  it('keeps the newer item as the completion target after an older final snapshot', async () => {
    onAssistantTextEvent(SESSION, { text: 'Opening', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    const nextId = onAssistantTextEvent(SESSION,
      { text: 'Done', isFinal: true, isFullText: true, agentMessageId: 'msg-b' }, null);
    onAssistantTextEvent(SESSION,
      { text: 'Opening corrected', isFinal: true, isFullText: true, agentMessageId: 'msg-a' }, null);
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBe(nextId);
    await flushWrites();
  });

  it('keeps equal text from different items separate across a tool boundary', async () => {
    const firstId = onAssistantTextEvent(SESSION,
      { text: 'Checking', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    onToolUseEvent(SESSION, { toolUseId: 'cmd-a', toolName: 'exec', input: {} }, null);
    const nextId = onAssistantTextEvent(SESSION,
      { text: 'Checking', isFinal: true, isFullText: true, agentMessageId: 'msg-b' }, null);
    expect(nextId).not.toBe(firstId);
    await flushWrites();
    expect(vi.mocked(createMessage).mock.calls.filter(([, message]) => message.role === 'assistant')).toHaveLength(2);
  });

  it('does not borrow foreground item identity for background text', async () => {
    const firstId = onAssistantTextEvent(SESSION,
      { text: 'Foreground', agentMessageId: 'msg-a' }, null);
    flushAssistantBlock(SESSION);
    onToolUseEvent(SESSION, { toolUseId: 'cmd-a', toolName: 'exec', input: {} }, null);
    const backgroundId = onAssistantTextEvent(SESSION,
      { text: 'Background', isFinal: true, isFullText: true, agentMessageId: 'msg-a' }, null, 'background');
    expect(backgroundId).not.toBe(firstId);
    await flushWrites();
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it.each(['turn', 'clear', 'session'])('does not reuse an item across a %s boundary', async (boundary) => {
    const firstId = onAssistantTextEvent(SESSION,
      { text: 'Ready', isFinal: true, isFullText: true, agentMessageId: 'msg-a' }, null);
    if (boundary === 'turn') resetTurnPersistState(SESSION);
    if (boundary === 'clear') noteSessionClearBoundary(SESSION, new Date(Date.now() + 1000).toISOString());
    if (boundary === 'session') clearSessionPersistState(SESSION);
    const nextId = onAssistantTextEvent(SESSION,
      { text: 'New turn', isFinal: true, isFullText: true, agentMessageId: 'msg-a' }, null);
    expect(nextId).not.toBe(firstId);
    await flushWrites();
  });

  it('persists commentary and final_answer as separate rows when Codex item ids change', async () => {
    const commentaryId = onAssistantTextEvent(
      SESSION,
      { text: 'Execution preview', isFinal: false, agentMessageId: 'msg-commentary' },
      null,
    );
    expect(
      onAssistantTextEvent(
        SESSION,
        {
          text: 'Execution preview',
          isFinal: true,
          isFullText: true,
          agentMessageId: 'msg-commentary',
        },
        null,
      ),
    ).toBe(commentaryId);

    const finalId = onAssistantTextEvent(
      SESSION,
      {
        text: 'Please confirm.',
        isFinal: true,
        isFullText: true,
        agentMessageId: 'msg-final',
      },
      null,
    );
    expect(finalId).not.toBe(commentaryId);

    await flushWrites();
    const assistantCreates = vi
      .mocked(createMessage)
      .mock.calls
      .filter(([, message]) => message.role === 'assistant')
      .map(([, message]) => ({ clientId: message.clientId, content: message.content }));
    expect(assistantCreates).toEqual([
      { clientId: commentaryId, content: 'Execution preview' },
      { clientId: finalId, content: 'Please confirm.' },
    ]);
  });

  it('does not deduplicate equal text from distinct Codex message ids', async () => {
    const firstId = onAssistantTextEvent(
      SESSION,
      { text: 'Ready.', isFinal: true, isFullText: true, agentMessageId: 'msg-a' },
      null,
    );
    const secondId = onAssistantTextEvent(
      SESSION,
      { text: 'Ready.', isFinal: true, isFullText: true, agentMessageId: 'msg-b' },
      null,
    );

    expect(secondId).not.toBe(firstId);
    await flushWrites();
    expect(
      vi.mocked(createMessage).mock.calls.filter(([, message]) => message.role === 'assistant'),
    ).toHaveLength(2);
  });

  it('persists the authoritative final text even when it is shorter than accumulated deltas', async () => {
    const persistId = onAssistantTextEvent(
      SESSION,
      { text: 'Hello worxderful', isFinal: false },
      null,
    );
    expect(onAssistantTextEvent(
      SESSION,
      { text: 'Hello wonderful', isFinal: true, isFullText: true },
      null,
    )).toBe(persistId);

    flushAssistantBlock(SESSION, null);
    await flushWrites();

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'assistant',
        content: 'Hello wonderful',
      }),
      broadcastGuard(),
    );
  });

  it('drops stale streamed deltas when the authoritative final text is empty', async () => {
    const persistId = onAssistantTextEvent(
      SESSION,
      { text: '撤回前的流式内容', isFinal: false },
      null,
    );
    expect(onAssistantTextEvent(
      SESSION,
      { text: '', isFinal: true, isFullText: true },
      null,
    )).toBe(persistId);

    flushAssistantBlock(SESSION, null);
    await flushWrites();

    expect(createMessage).not.toHaveBeenCalled();
  });

  it('does not treat a shorter unmarked isFinal tail as a complete replacement', async () => {
    const persistId = onAssistantTextEvent(
      SESSION,
      { text: 'Hello ', isFinal: false },
      null,
    );
    expect(onAssistantTextEvent(
      SESSION,
      { text: 'world', isFinal: true },
      null,
    )).toBe(persistId);

    flushAssistantBlock(SESSION, null);
    await flushWrites();

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ content: 'Hello ' }),
      broadcastGuard(),
    );
  });

  it('accepts a longer unmarked final prefix when Claude deltas missed the tail', async () => {
    const persistId = onAssistantTextEvent(
      SESSION,
      { text: 'Hello ', isFinal: false },
      null,
    );
    expect(onAssistantTextEvent(
      SESSION,
      { text: 'Hello world', isFinal: true },
      null,
    )).toBe(persistId);

    flushAssistantBlock(SESSION, null);
    await flushWrites();

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: persistId, content: 'Hello world' }),
      broadcastGuard(),
    );
  });

  it('does not replace a streamed block with a longer unrelated local text block', async () => {
    const persistId = onAssistantTextEvent(
      SESSION,
      { text: 'first', isFinal: false },
      null,
    );
    onAssistantTextEvent(SESSION, { text: 'second block', isFinal: true }, null);

    flushAssistantBlock(SESSION, null);
    await flushWrites();

    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: persistId, content: 'first' }),
      broadcastGuard(),
    );
  });
});

describe('consumeLastAssistantPersistId(per-turn 费用挂载的目标消息追踪)', () => {
  it('流式 block 经边界 flush 落库后能取到其 persistId,取后即清', () => {
    const persistId = onAssistantTextEvent(SESSION, { text: 'hello', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    expect(consumeLastAssistantPersistId(SESSION)).toBe(persistId);
    // consume 即清:第二次取(下一轮纯 tool 轮场景)拿不到旧 id。
    expect(consumeLastAssistantPersistId(SESSION)).toBeUndefined();
  });

  it('非流式 isFinal burst 路径也记录 persistId', () => {
    const persistId = onAssistantTextEvent(SESSION, { text: 'burst', isFinal: true }, null);
    expect(consumeLastAssistantPersistId(SESSION)).toBe(persistId);
  });

  it('does not persist a leaked Grok stop token as the last assistant', async () => {
    const first = onAssistantTextEvent(SESSION, { text: '现有 reviewer 空闲。', isFinal: true }, null);
    const leaked = onAssistantTextEvent(SESSION, { text: '<|eos|>', isFinal: true }, null);
    const repeated = onAssistantTextEvent(SESSION, { text: '<|eos|><|eos|>', isFinal: true }, null);
    await flushWrites();
    expect(leaked).toBeUndefined();
    expect(repeated).toBeUndefined();
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(consumeLastAssistantPersistId(SESSION)).toBe(first);
  });

  it('keeps an embedded stop token when it arrives as a later streaming delta', async () => {
    onAssistantTextEvent(SESSION, { text: 'The token is ', isFinal: false }, null);
    onAssistantTextEvent(SESSION, { text: '<|eos|>', isFinal: false }, null);
    flushAssistantBlock(SESSION, null);
    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ content: 'The token is <|eos|>' }),
      expect.anything(),
    );
  });

  it('同 turn 多条 assistant → 取到最后一条的 persistId', () => {
    onAssistantTextEvent(SESSION, { text: 'first', isFinal: true }, null);
    onToolUseEvent(SESSION, { toolUseId: 'tu_seq', toolName: 'Bash', input: {} }, null);
    const last = onAssistantTextEvent(SESSION, { text: 'second', isFinal: true }, null);
    expect(consumeLastAssistantPersistId(SESSION)).toBe(last);
  });

  it('Subagent 文本最后落库时，usage 仍取最后一条但 title seal 锁定最后一条顶层 Assistant', () => {
    const topLevel = onAssistantTextEvent(
      SESSION,
      { text: '顶层正式答复', isFinal: true },
      { uuid: 'top-level' },
    );
    onToolUseEvent(
      SESSION,
      { toolUseId: 'toolu_subagent', toolName: 'Agent', input: {} },
      null,
    );
    const subagent = onAssistantTextEvent(
      SESSION,
      { text: 'Subagent 内部文本', isFinal: true },
      { uuid: 'subagent', parentUuid: 'toolu_subagent' },
    );

    expect(consumeLastAssistantPersistId(SESSION)).toBe(subagent);
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBe(topLevel);
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBeUndefined();
  });

  it('无 assistant 文本(纯 tool 轮)→ undefined', () => {
    onToolUseEvent(SESSION, { toolUseId: 'tu_only', toolName: 'Bash', input: {} }, null);
    expect(consumeLastAssistantPersistId(SESSION)).toBeUndefined();
  });

  it('missing-session lost-terminal seal does not concatenate the next turn onto leftover stream text', async () => {
    const deadId = onAssistantTextEvent(
      SESSION,
      { text: 'dead-turn-fragment', isFinal: false },
      null,
    );
    expect(deadId).toEqual(expect.any(String));

    // Same persist boundary as reconcileSessionTurnIdle's missing lookup.
    flushAssistantBlock(SESSION, null);
    consumeLastAssistantPersistId(SESSION);
    consumeLastTopLevelAssistantPersistId(SESSION);
    resetTurnPersistState(SESSION);

    const nextId = onAssistantTextEvent(
      SESSION,
      { text: 'next-turn-only', isFinal: false },
      null,
    );
    expect(nextId).not.toBe(deadId);
    flushAssistantBlock(SESSION, null);
    await flushWrites();

    const assistantCreates = (createMessage as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((c) => (c[1] as { role?: string }).role === 'assistant');
    expect(assistantCreates).toHaveLength(2);
    expect(assistantCreates[0]?.[1]).toEqual(
      expect.objectContaining({ clientId: deadId, content: 'dead-turn-fragment' }),
    );
    expect(assistantCreates[1]?.[1]).toEqual(
      expect.objectContaining({ clientId: nextId, content: 'next-turn-only' }),
    );
  });

  it('clearSessionPersistState 清理追踪(session 关闭防泄漏)', () => {
    onAssistantTextEvent(SESSION, { text: 'gone', isFinal: true }, null);
    clearSessionPersistState(SESSION);
    expect(consumeLastAssistantPersistId(SESSION)).toBeUndefined();
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBeUndefined();
  });

  it('done seal 以 durable patch 落库', async () => {
    const nativeForkAnchor = {
      agentKind: 'codex' as const,
      sdkSessionId: 'source-thread',
      kind: 'turn' as const,
      id: 'turn-at-boundary',
    };
    await expect(
      markAssistantTurnCompleted(SESSION, 'assistant-final', { nativeForkAnchor }),
    ).resolves.toBe(true);
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      'assistant-final',
      { nativeForkAnchor, turnCompleted: true },
    );
    expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledWith(
      SESSION,
      'assistant-final',
      expect.objectContaining({ ownerStamp: undefined }),
    );
  });

  it('terminal error seal 以 durable patch 写 false', async () => {
    await expect(markAssistantTurnFailed(SESSION, 'assistant-failed')).resolves.toBe(true);
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      'assistant-failed',
      { turnCompleted: false },
    );
    expect(broadcastMessageAgentMetaUpdate).toHaveBeenCalledWith(
      SESSION,
      'assistant-failed',
      expect.objectContaining({ ownerStamp: undefined }),
    );
  });

  it('纯 tool turn 没有 assistant 时不写 seal', async () => {
    await expect(markAssistantTurnCompleted(SESSION, undefined)).resolves.toBe(false);
    await expect(markAssistantTurnFailed(SESSION, undefined)).resolves.toBe(false);
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
  });
});

describe('onTurnErrorEvent — terminal error 持久化', () => {
  it.each([
    ['immediate', 'turn_no_event_timeout'],
    ['provider-switch', 'bridge_turn_no_event_timeout'],
    ['auto-resume', 'turn_no_event_timeout'],
    ['auto-resume', 'turn-failed'],
    ['immediate', 'turn-failed'],
  ])('persists bounded watchdog diagnostics through %s for %s', async (path, reason) => {
    const data = {
      message: 'interrupted', reason, turnStallMs: 2700000, msSinceLastEvent: 2700004,
      lastEventType: 'status', activeToolCount: 8,
      activeToolIds: ['call_1', 'sk-syntheticexample', '/private/file', 'x'.repeat(1024), 'call_5', 'call_6'],
      toolInput: 'private prompt',
    };
    const expected = reason === 'turn-failed' ? { message: data.message, reason } : {
      message: data.message, reason, turnStallMs: 2700000, msSinceLastEvent: 2700004,
      lastEventType: 'status', activeToolCount: 8,
      activeToolIds: ['call_1', '[REDACTED_KEY]', 'call_5'],
    };
    if (path === 'auto-resume') {
      const persist = vi.fn(onTurnErrorEvent);
      const book = new AutoResumeBookkeeping({
        persistSuppressedError: persist, markOutcome: vi.fn(),
        rollbackGuardPendingResume: vi.fn(), abandonTakeover: vi.fn(),
      });
      book.stashSuppressedError(SESSION, data);
      data.activeToolIds[0] = 'new turn';
      book.finalizeSuppressedError(SESSION, { surfaceError: false });
      expect(persist).toHaveBeenCalledWith(SESSION, expected);
    } else if (path === 'provider-switch') {
      const row = captureDeferredTurnError(SESSION, data)!;
      data.activeToolIds[0] = 'new turn';
      persistDeferredTurnError(SESSION, row);
    } else {
      onTurnErrorEvent(SESSION, data);
    }
    await flushWrites();
    const [, body] = vi.mocked(createMessage).mock.calls[0];
    expect(body.content).toEqual(expected);
  });

  it('persists only bounded output-limit usage for later history rendering', async () => {
    onTurnErrorEvent(SESSION, { message: 'limit', reason: 'output-limit',
      outputLimit: { outputTokens: 131072, reasoningTokens: 131064, raw: 'discard' } });
    await flushWrites();
    const [, bodyArg] = vi.mocked(createMessage).mock.calls[0];
    expect((bodyArg as { content: unknown }).content).toMatchObject({
      reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064 },
    });
    expect((bodyArg as { content: { outputLimit: object } }).content.outputLimit).not.toHaveProperty('raw');
  });

  it('落一条 role=error 行,content 保留 message/reason/sdkError,且绝不广播', async () => {
    const persistId = onTurnErrorEvent(SESSION, {
      message: '任务执行失败（模型未返回错误详情）。',
      reason: 'turn-failed',
      sdkError: 'invalid_request',
    });
    expect(persistId).toBeTruthy();

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
    const [sessionArg, bodyArg, optsArg] = vi.mocked(createMessage).mock.calls[0];
    expect(sessionArg).toBe(SESSION);
    expect(bodyArg).toMatchObject({
      clientId: persistId,
      role: 'error',
      content: {
        message: '任务执行失败（模型未返回错误详情）。',
        reason: 'turn-failed',
        sdkError: 'invalid_request',
      },
    });
    // messages:created 不广播:live 展示由 ErrorBanner 负责,广播会把这行 push 进
    // live 消息流与 banner 双显示(设计取舍见 onTurnErrorEvent 头注释)。
    expect((optsArg as { shouldBroadcast?: () => boolean })?.shouldBroadcast?.()).toBe(false);
    // 脏信号必须发:让已加载历史的后台会话下次打开时从 DB 重拉,error 卡正常浮现。
    expect(mockSend).toHaveBeenCalledWith(
      'local-db:session:error-persisted',
      { sessionId: SESSION, persistId },
      undefined,
    );
  });

  it('message 为空 → 不落库也不发脏信号', async () => {
    expect(onTurnErrorEvent(SESSION, { reason: 'turn-failed' })).toBeUndefined();
    expect(onTurnErrorEvent(SESSION, null)).toBeUndefined();
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('reason / sdkError 缺省时 content 只含 message', async () => {
    onTurnErrorEvent(SESSION, { message: 'boom' });
    await flushWrites();
    const [, bodyArg] = vi.mocked(createMessage).mock.calls[0];
    expect((bodyArg as { content: unknown }).content).toEqual({ message: 'boom' });
  });

  it('redacts credentials before writing terminal errors to the local database', async () => {
    onTurnErrorEvent(SESSION, {
      message: 'Authorization: Basic dXNlcjpwYXNz; key=sk-live-123456789',
      sdkError: 'access_token=secret-token',
    });

    await flushWrites();
    const [, bodyArg] = vi.mocked(createMessage).mock.calls[0];
    const content = (bodyArg as { content: { message: string; sdkError: string } }).content;
    expect(content.message).toBe('Authorization: [REDACTED]; key=[REDACTED_KEY]');
    expect(content.sdkError).toBe('access_token=[REDACTED]');
  });

  it('content 携带错误发生时的 provider 快照(session-provider-store 同步取值)', async () => {
    const { setSessionProvider } = await import('../maker-host/session-provider-store.js');
    const sid = 'session-provider-snapshot';
    setSessionProvider(sid, 'xd');
    try {
      onTurnErrorEvent(sid, { message: '网关余额不足(provider 快照用例)' });
      await flushWrites();
      const body = vi.mocked(createMessage).mock.calls.at(-1)?.[1] as {
        content: Record<string, unknown>;
      };
      expect(body.content.providerId).toBe('xd');
    } finally {
      setSessionProvider(sid, null);
    }
  });

  it('未显式选择 provider(默认路由)时不写 providerId —— 来源不明的行读侧 fail-closed', async () => {
    const sid = 'session-provider-unset';
    onTurnErrorEvent(sid, { message: '无显式 provider 的失败(快照用例)' });
    await flushWrites();
    const body = vi.mocked(createMessage).mock.calls.at(-1)?.[1] as {
      content: Record<string, unknown>;
    };
    expect('providerId' in body.content).toBe(false);
  });

  it('error 前的在飞 assistant 文本先 flush 落库,error 行排在其后', async () => {
    onAssistantTextEvent(SESSION, { text: '正在收尾…', isFinal: false }, null);
    onTurnErrorEvent(SESSION, { message: 'turn 崩了' });

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(2);
    const roles = vi.mocked(createMessage).mock.calls.map(
      (c) => (c[1] as { role: string }).role,
    );
    expect(roles).toEqual(['assistant', 'error']);
  });

  it.each([undefined, 'native-item'])('error 事件自带的 agentMeta 透传给 flush 边界与 error 行(rewind/fork 锚点不丢, item=%s)', async (agentMessageId) => {
    // 失败轮只有 error 边界携带 SDK uuid 的场景:在飞 assistant 无自带 meta,
    // 会话级兜底也为空 —— 若不透传,assistant 行以 null meta 落库(greptile P1)。
    const boundaryMeta = { uuid: 'uuid-err-boundary', sdkSessionId: 'sdk-1' };
    // #8005: retaining a native item ID must not suppress the boundary's SDK
    // metadata fallback. The prior no-ID fixture could not catch that loss.
    onAssistantTextEvent(SESSION, { text: '写到一半…', isFinal: false, agentMessageId }, null);
    onTurnErrorEvent(SESSION, { message: 'turn 崩了' }, boundaryMeta as never);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(2);
    const bodies = vi.mocked(createMessage).mock.calls.map(
      (c) => c[1] as { role: string; agentMeta?: unknown },
    );
    expect(bodies[0].role).toBe('assistant');
    expect(bodies[0].agentMeta).toEqual({ ...boundaryMeta, ...(agentMessageId ? { agentMessageId } : {}) });
    expect(bodies[1].role).toBe('error');
    expect(bodies[1].agentMeta).toMatchObject({ uuid: 'uuid-err-boundary' });
  });

  it('同一 session 同一 message 同步重复调用只落一条（多窗 dedup：并发调用在 300ms 内命中）', async () => {
    // 模拟多窗口各自触发 persistTurnErrorDeferred——各调用近乎同时（< 100ms），300ms 窗口命中。
    const msg = '远程 auth 失败';
    const id1 = onTurnErrorEvent(SESSION, { message: msg, sdkError: 'authentication_failed' });
    const id2 = onTurnErrorEvent(SESSION, { message: msg, sdkError: 'authentication_failed' });
    const id3 = onTurnErrorEvent(SESSION, { message: msg });

    expect(id1).toBeTruthy();
    expect(id2).toBe(id1); // 输家也要拿到同一 persistId,关闭/重试才能 dismiss
    expect(id3).toBe(id1);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1); // 只落一条
  });

  it('不同 message 不受 dedup 影响', async () => {
    onTurnErrorEvent(SESSION, { message: '错误 A' });
    onTurnErrorEvent(SESSION, { message: '错误 B' });

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(2);
  });

  it('相同 message 但不同 requestId（不同 turn）不受 dedup 影响', async () => {
    // 场景：立即 retry 后第二个 turn 也以相同 message 失败。requestId 唯一标识 turn，不误 dedup。
    const msg = 'authentication_failed';
    const id1 = onTurnErrorEvent(SESSION, { message: msg }, { requestId: 'req-turn-1' } as import('@/lib/ccAgent.types').AgentMeta);
    const id2 = onTurnErrorEvent(SESSION, { message: msg }, { requestId: 'req-turn-2' } as import('@/lib/ccAgent.types').AgentMeta);

    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy(); // 不同 turn → 不 dedup

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(2);
  });

  it('相同 message 但不同 recorded turn（无 agentMeta 的 Codex 路径）不受 dedup 影响', async () => {
    const msg = 'gateway startup failed';
    noteTurnStarted(SESSION);
    const id1 = onTurnErrorEvent(SESSION, { message: msg });
    resetTurnPersistState(SESSION);
    noteTurnStarted(SESSION);
    const id2 = onTurnErrorEvent(SESSION, { message: msg });

    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(2);
  });

  it('相同 turn（requestId 相同）多窗重复调用只落一条', async () => {
    const msg = '网络错误';
    const meta = { requestId: 'req-same-turn' } as import('@/lib/ccAgent.types').AgentMeta;
    const id1 = onTurnErrorEvent(SESSION, { message: msg }, meta);
    const id2 = onTurnErrorEvent(SESSION, { message: msg }, meta);

    expect(id1).toBeTruthy();
    expect(id2).toBe(id1); // 同 requestId → dedup 命中,输家复用赢家 persistId

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
  });

  it('相同 recorded turn 的 deferred error 即使晚到也只落一条', async () => {
    const msg = '远程 auth 失败';
    const startSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    noteTurnStarted(SESSION);
    startSpy.mockRestore();

    const firstSpy = vi.spyOn(Date, 'now').mockReturnValue(10_100);
    const id1 = onTurnErrorEvent(SESSION, { message: msg, sdkError: 'authentication_failed' });
    firstSpy.mockRestore();
    const secondSpy = vi.spyOn(Date, 'now').mockReturnValue(12_500);
    const id2 = onTurnErrorEvent(SESSION, { message: msg, sdkError: 'authentication_failed' });
    secondSpy.mockRestore();

    expect(id1).toBeTruthy();
    expect(id2).toBe(id1);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
  });

  describe('延后补落(供应商组换电脑期间先暂存的 error 行)', () => {
    it('按出错的时刻排序，不排到之后的消息后面', async () => {
      // 结算时才写：用户在这期间发的新消息必须仍排在它后面。
      const occurredAt = Date.parse('2026-10-11T08:00:00.000Z');
      const nowSpy = vi.spyOn(Date, 'now');
      nowSpy.mockReturnValue(occurredAt);
      const row = captureDeferredTurnError(SESSION, { message: '换电脑没成', reason: 'usage_limit' }, { uuid: 'failed-turn' });
      nowSpy.mockReturnValue(occurredAt + 60_000);
      try {
        persistDeferredTurnError(SESSION, row!);
        await flushWrites();
      } finally {
        nowSpy.mockRestore();
      }
      expect(createMessage).toHaveBeenCalledWith(
        SESSION,
        expect.objectContaining({
          role: 'error',
          content: { message: '换电脑没成', reason: 'usage_limit' },
          agentMeta: { uuid: 'failed-turn' },
          createdAt: occurredAt + 1,
        }),
        expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
      );
    });

    it('不碰补落时正在进行的那一轮：不 flush 在飞正文，那一轮同样的错误照常落库', async () => {
      // 失败那一轮：暂存。
      noteTurnStarted(SESSION);
      const row = captureDeferredTurnError(SESSION, { message: 'Remote computer is offline' }, null);
      resetTurnPersistState(SESSION);
      // 用户中途接手：新的一轮正在输出。
      noteTurnStarted(SESSION);
      onAssistantTextEvent(SESSION, { text: 'half a reply', isFinal: false }, null);
      // 换电脑那一趟结束，补落旧的那条 error 行。
      persistDeferredTurnError(SESSION, row!);
      await flushWrites();
      // 只写了那条 error 行：新一轮输出到一半的正文没有被提前落库(否则重载后会拆成两行)。
      expect(vi.mocked(createMessage).mock.calls.map(([, body]) => (body as { role: string }).role)).toEqual(['error']);
      // 新的一轮随后同样连不上：它自己的 error 行不被当成重复，在飞正文这时才随它落库。
      expect(onTurnErrorEvent(SESSION, { message: 'Remote computer is offline' })).toBeTruthy();
      await flushWrites();
      const roles = vi.mocked(createMessage).mock.calls.map(([, body]) => (body as { role: string }).role);
      expect(roles).toEqual(['error', 'assistant', 'error']);
    });

    it('旧会话关闭清掉按会话的状态之后照样能补落', async () => {
      noteTurnStarted(SESSION);
      const row = captureDeferredTurnError(SESSION, { message: 'agent stopped' }, null);
      // 交接会关闭旧会话。
      clearSessionPersistState(SESSION);
      persistDeferredTurnError(SESSION, row!);
      await flushWrites();
      expect(createMessage).toHaveBeenCalledWith(
        SESSION,
        expect.objectContaining({ role: 'error', content: { message: 'agent stopped' } }),
        expect.anything(),
      );
    });

    it('没有错误文案时不取行', () => {
      expect(captureDeferredTurnError(SESSION, { reason: 'turn-failed' })).toBeNull();
      expect(captureDeferredTurnError(SESSION, null)).toBeNull();
    });
  });

  it('/clear 在 error 事件之前发生时，createdAt 被 cap 在 clear 边界之下（不出现在清空后的会话中）', async () => {
    // 场景：turn 在 /clear 之前启动，/clear 后 terminal error 才到达。
    // noteTurnStarted 记录 turn 开始时刻（< clearBoundaryTs），使 onTurnErrorEvent
    // 识别为 stale pre-clear turn，cap error.createdAt <= clearedAt。
    const preClearTs = Date.now() - 200;
    const clearBoundaryTs = Date.now() - 100; // /clear 发生在 100ms 前

    // 模拟 turn 在 clear 之前启动
    const startSpy = vi.spyOn(Date, 'now').mockReturnValue(preClearTs);
    noteTurnStarted(SESSION);
    startSpy.mockRestore();

    noteSessionClearBoundary(SESSION, clearBoundaryTs);

    // error 事件发生在 clear 之后（capturedAt ≈ Date.now() > clearBoundaryTs）
    onTurnErrorEvent(SESSION, { message: '后台失败' });
    await flushWrites();

    expect(createMessage).toHaveBeenCalledTimes(1);
    const [, bodyArg] = vi.mocked(createMessage).mock.calls[0];
    const createdAt = (bodyArg as { createdAt?: number }).createdAt;
    // error.createdAt 必须 <= clearBoundaryTs，否则 messages:list 会把它展示出来
    expect(createdAt).toBeLessThanOrEqual(clearBoundaryTs);
  });

  it('/clear 之后发起新 turn 失败时，createdAt 不被 cap（error 卡正常浮现）', async () => {
    // 场景：用户 /clear 精简上下文后发新消息、启动新 turn，新 turn 失败。
    // noteTurnStarted 记录 post-clear turn 开始时刻（> clearBoundaryTs），
    // onTurnErrorEvent 识别为新 turn，不 cap，error 卡正常浮现。
    const clearBoundaryTs = Date.now() - 200;
    const postClearTurnTs = clearBoundaryTs + 50; // clear 后 50ms 启动的新 turn
    noteSessionClearBoundary(SESSION, clearBoundaryTs);

    // 模拟 clear 后的新 turn 启动：noteTurnStarted 用 post-clear 时间戳
    const startSpy = vi.spyOn(Date, 'now').mockReturnValue(postClearTurnTs);
    noteTurnStarted(SESSION);
    startSpy.mockRestore();

    // 也创建一个 assistant block（post-clear 时间戳）以验证 blockCreatedAt 路径
    const blockSpy = vi.spyOn(Date, 'now').mockReturnValue(postClearTurnTs);
    onAssistantTextEvent(SESSION, { text: 'partial output', isFinal: false }, null);
    blockSpy.mockRestore();

    // turn 失败；turnStartedAt = postClearTurnTs > clearBoundaryTs，不 cap。
    onTurnErrorEvent(SESSION, { message: 'clear 后新 turn 失败' });
    await flushWrites();

    // createMessage 被调两次：assistant block + error 行
    const errorCall = vi.mocked(createMessage).mock.calls.find(
      ([, body]) => (body as { role?: string }).role === 'error',
    );
    expect(errorCall).toBeDefined();
    const createdAt = (errorCall![1] as { createdAt?: number }).createdAt;
    // error.createdAt 必须 > clearBoundaryTs，messages:list (gt) 才能返回该行
    expect(createdAt).toBeGreaterThan(clearBoundaryTs);
  });

  it('mid-turn isRunning:true 进度事件不覆盖 pre-clear 起点，/clear 竞态 cap 仍生效', async () => {
    // 场景（Codex bot P2 repro）：
    //   1. turn 在 /clear 之前启动（noteTurnStarted 记录 preClearTs）
    //   2. /clear 发生（clearBoundaryTs）
    //   3. Claude 工具进度或 Codex stage 再次发 isRunning:true（noteTurnStarted 被再次调用）
    //      → 若非 first-write-wins，时间戳被 post-clear 值覆盖，cap 失效
    //   4. turn 失败 → error.createdAt 必须仍 <= clearBoundaryTs（cap 不受步骤 3 影响）
    const preClearTs = 1000;
    const clearBoundaryTs = 2000;
    const midTurnProgressTs = 2500; // mid-turn 进度事件到达时间（post-clear）

    // 1. turn 在 /clear 之前启动
    const startSpy = vi.spyOn(Date, 'now').mockReturnValue(preClearTs);
    noteTurnStarted(SESSION);
    startSpy.mockRestore();

    // 2. /clear 发生
    noteSessionClearBoundary(SESSION, clearBoundaryTs);

    // 3. mid-turn 进度事件再次调 noteTurnStarted（模拟 Claude 工具进度 / Codex stage update）
    const midSpy = vi.spyOn(Date, 'now').mockReturnValue(midTurnProgressTs);
    noteTurnStarted(SESSION); // first-write-wins 应忽略这次调用
    midSpy.mockRestore();

    // 4. error 到达（capturedAt = midTurnProgressTs > clearBoundaryTs）
    const capturedSpy = vi.spyOn(Date, 'now').mockReturnValue(midTurnProgressTs);
    onTurnErrorEvent(SESSION, { message: '进度后错误' });
    capturedSpy.mockRestore();
    resetTurnPersistState(SESSION);
    await flushWrites();

    const errorCall = vi.mocked(createMessage).mock.calls.find(
      ([, body]) => (body as { role?: string }).role === 'error',
    );
    expect(errorCall).toBeDefined();
    const createdAt = (errorCall![1] as { createdAt?: number }).createdAt;
    // turnStartedAt 保持 preClearTs(1000) <= clearBoundary(2000)，cap 生效
    expect(createdAt).toBeLessThanOrEqual(clearBoundaryTs);
  });

  it('remote auth retry deferred 持久化在 reset 后仍使用 pre-clear turn 起点做 cap', async () => {
    const preClearTs = 1000;
    const clearBoundaryTs = 2000;
    const deferredCapturedAtTs = 3500;

    const startSpy = vi.spyOn(Date, 'now').mockReturnValue(preClearTs);
    noteTurnStarted(SESSION);
    startSpy.mockRestore();

    noteSessionClearBoundary(SESSION, clearBoundaryTs);

    // 模拟 register.ts 的 remote auth retry 顺序：
    // error 事件先不落库，resetTurnPersistState 前保存 turn 起点，之后 deferred IPC 再落库。
    saveTurnStartedAtForDeferred(SESSION);
    resetTurnPersistState(SESSION);

    const capturedSpy = vi.spyOn(Date, 'now').mockReturnValue(deferredCapturedAtTs);
    onTurnErrorEvent(SESSION, { message: '认证失败', sdkError: 'authentication_failed' });
    capturedSpy.mockRestore();
    await flushWrites();

    const errorCall = vi.mocked(createMessage).mock.calls.find(
      ([, body]) => (body as { role?: string }).role === 'error',
    );
    expect(errorCall).toBeDefined();
    const createdAt = (errorCall![1] as { createdAt?: number }).createdAt;
    expect(createdAt).toBeLessThanOrEqual(clearBoundaryTs);
  });

  it('竞态场景：旧 turn 在 /clear 后且用户已发新消息后才收到 error，createdAt 被正确 cap', async () => {
    // 场景（greptile P1 repro）：
    //   1. turn 在 /clear 之前启动（noteTurnStarted 记录 preClearTs）
    //   2. /clear 发生（clearBoundaryTs）
    //   3. 用户发新消息（T=3000 > clearBoundaryTs，已写入 DB）
    //   4. 旧 turn 的 terminal error 才到达（capturedAt > clearBoundaryTs）
    // 若用 rawLatestTs（异步查到 post-clear 新消息时间戳）判断，会跳过 cap，error 串入新会话。
    // 用 turnStartedAtSnapshot <= clearBoundary 判断可正确 cap。
    const preClearTs = 1000;
    const clearBoundaryTs = 2000;
    const capturedAtTs = 3500;   // error 事件到达时间

    // 1. turn 在 /clear 之前启动
    const startSpy = vi.spyOn(Date, 'now').mockReturnValue(preClearTs);
    noteTurnStarted(SESSION);
    startSpy.mockRestore();

    // 2. /clear 发生
    noteSessionClearBoundary(SESSION, clearBoundaryTs);

    // 3. error 到达（capturedAt = capturedAtTs）。
    // 在单测环境中 latestMessageCreatedAt 返回 undefined（drizzle mock 未配置），
    // latestTs = capturedAt（= capturedAtTs）。关键验证：turnStartedAtSnapshot <= clearBoundary 使 cap 生效。
    const capturedSpy = vi.spyOn(Date, 'now').mockReturnValue(capturedAtTs);
    onTurnErrorEvent(SESSION, { message: '后台定时任务失败' });
    capturedSpy.mockRestore();
    // 模拟 register.ts 生产调用序列：onTurnErrorEvent 之后同步调 resetTurnPersistState，
    // 从而在 enqueueWrite 的 async 回调执行前删掉 _turnStartedAtBySession 条目。
    // 生产路径下如果不同步捕获 turnStartedAtSnapshot，这里会让 cap 失效。
    resetTurnPersistState(SESSION);
    await flushWrites();

    const errorCall = vi.mocked(createMessage).mock.calls.find(
      ([, body]) => (body as { role?: string }).role === 'error',
    );
    expect(errorCall).toBeDefined();
    const createdAt = (errorCall![1] as { createdAt?: number }).createdAt;
    // turnStartedAt (1000) <= clearBoundary (2000) → cap 生效
    // createdAt 必须 <= clearBoundaryTs，error 卡不出现在清空后的新会话
    expect(createdAt).toBeLessThanOrEqual(clearBoundaryTs);
  });
});

describe('reserveTurnErrorPersistId — 广播前预留与 waiter', () => {
  it('预留 id 不写库,onTurnErrorEvent 复用同一 id', async () => {
    const reserved = reserveTurnErrorPersistId(SESSION, { message: 'boom' });
    expect(reserved).toBeTruthy();
    expect(createMessage).not.toHaveBeenCalled();

    const persistId = onTurnErrorEvent(SESSION, { message: 'boom' }, null, reserved);
    expect(persistId).toBe(reserved);

    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createMessage).mock.calls[0][1]).toMatchObject({ clientId: reserved });
    expect(mockSend).toHaveBeenCalledWith(
      'local-db:session:error-persisted',
      { sessionId: SESSION, persistId: reserved },
      undefined,
    );
  });

  it('whenTurnErrorPersisted 等到写库完成才返回', async () => {
    const reserved = reserveTurnErrorPersistId(SESSION, { message: 'wait-me' });
    expect(reserved).toBeTruthy();
    let done = false;
    const waiting = whenTurnErrorPersisted(SESSION, reserved!).then(() => {
      done = true;
    });
    expect(done).toBe(false);

    onTurnErrorEvent(SESSION, { message: 'wait-me' }, null, reserved);
    expect(done).toBe(false);

    await flushWrites();
    await waiting;
    expect(done).toBe(true);
  });

  it('未知 persistId 的 whenTurnErrorPersisted 立即返回', async () => {
    await expect(whenTurnErrorPersisted(SESSION, 'never-reserved')).resolves.toBeUndefined();
  });

  it('whenTurnErrorPersisted 在预留写入完成前不会因墙钟超时提前返回', async () => {
    vi.useFakeTimers();
    try {
      const reserved = reserveTurnErrorPersistId(SESSION, { message: 'slow-write' });
      expect(reserved).toBeTruthy();
      let done = false;
      const waiting = whenTurnErrorPersisted(SESSION, reserved!).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(done).toBe(false);

      releaseReservedTurnErrorPersistId(SESSION, reserved!);
      await waiting;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('release 解开 waiter 且同一 id 不再写库', async () => {
    const reserved = reserveTurnErrorPersistId(SESSION, { message: 'skip' });
    expect(reserved).toBeTruthy();
    const waiting = whenTurnErrorPersisted(SESSION, reserved!);
    releaseReservedTurnErrorPersistId(SESSION, reserved!);
    await waiting;
    expect(createMessage).not.toHaveBeenCalled();

    expect(onTurnErrorEvent(SESSION, { message: 'skip' }, null, reserved)).toBe(reserved);
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('同一预留 id 二次 onTurnErrorEvent 不双写', async () => {
    const reserved = reserveTurnErrorPersistId(SESSION, { message: 'once' });
    onTurnErrorEvent(SESSION, { message: 'once' }, null, reserved);
    onTurnErrorEvent(SESSION, { message: 'once' }, null, reserved);
    await flushWrites();
    expect(createMessage).toHaveBeenCalledTimes(1);
  });

  it('owner-scope 跳过写入时仍解开 waiter', async () => {
    const reserved = reserveTurnErrorPersistId(SESSION, { message: 'skip-owner' });
    expect(reserved).toBeTruthy();
    ownerScopeState.current = false;
    onTurnErrorEvent(SESSION, { message: 'skip-owner' }, null, reserved);
    await whenTurnErrorPersisted(SESSION, reserved!);
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('多窗 dedup 输家返回同一 persistId，dismiss 等到同一写入', async () => {
    const id1 = onTurnErrorEvent(SESSION, { message: 'dup-window-auth' });
    const id2 = onTurnErrorEvent(SESSION, { message: 'dup-window-auth' });
    expect(id1).toBeTruthy();
    expect(id2).toBe(id1);

    let done = false;
    const waiting = whenTurnErrorPersisted(SESSION, id2!).then(() => {
      done = true;
    });
    expect(done).toBe(false);
    expect(createMessage).not.toHaveBeenCalled();

    await flushWrites();
    await waiting;
    expect(done).toBe(true);
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createMessage).mock.calls[0][1]).toMatchObject({ clientId: id1 });
  });

  it('会话清理不提前兑现已入队的 waiter，写完才 done', async () => {
    const persistId = onTurnErrorEvent(SESSION, { message: 'queued-then-clear' });
    expect(persistId).toBeTruthy();
    let done = false;
    const waiting = whenTurnErrorPersisted(SESSION, persistId!).then(() => {
      done = true;
    });
    expect(done).toBe(false);

    clearSessionPersistState(SESSION);
    await Promise.resolve();
    expect(done).toBe(false);
    expect(createMessage).not.toHaveBeenCalled();

    await flushWrites();
    await waiting;
    expect(done).toBe(true);
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createMessage).mock.calls[0][1]).toMatchObject({ clientId: persistId });
  });

  it('尚未入队的预留在会话清理后解开且不再写', async () => {
    const reserved = reserveTurnErrorPersistId(SESSION, { message: 'reserved-then-clear' });
    expect(reserved).toBeTruthy();
    let done = false;
    const waiting = whenTurnErrorPersisted(SESSION, reserved!).then(() => {
      done = true;
    });
    expect(done).toBe(false);

    clearSessionPersistState(SESSION);
    await waiting;
    expect(done).toBe(true);
    expect(createMessage).not.toHaveBeenCalled();

    expect(onTurnErrorEvent(SESSION, { message: 'reserved-then-clear' }, null, reserved)).toBe(
      reserved,
    );
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
  });
});

describe('媒体 echo 兜底:flushOrphanToolResults 从 fallback 池认领', () => {
  const MEDIA_RESULT =
    '{"ok":true,"jobId":"job-echo-lost","xdt_image_urls":["xdt-image://lizi-art-media-images/x.png"]}';

  beforeEach(() => {
    __resetMediaToolResultPoolForTesting();
  });

  it('lizi_mivo tool_use 无 echo → 按 jobId 认领并落库 orphan tool_result', async () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'tu_media_lost',
        toolName: 'mcp__lizi_mivo__call_tool',
        input: { name: 'poll_result', args: { jobId: 'job-echo-lost' } },
      },
      null,
    );
    recordMediaToolResult({ args: { jobId: 'job-echo-lost' }, resultText: MEDIA_RESULT });
    await flushWrites();
    vi.mocked(createMessage).mockClear();

    flushOrphanToolResults(SESSION, null);
    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        role: 'tool_result',
        content: MEDIA_RESULT,
        toolUseId: 'tu_media_lost',
      }),
      broadcastGuard(),
    );
  });

  it('echo 正常到达 → flush 不认领、不产生重复 tool_result', async () => {
    onToolUseEvent(
      SESSION,
      {
        toolUseId: 'tu_media_ok',
        toolName: 'mcp__lizi_mivo__call_tool',
        input: { name: 'poll_result', args: { jobId: 'job-echo-ok' } },
      },
      null,
    );
    recordMediaToolResult({ args: { jobId: 'job-echo-ok' }, resultText: MEDIA_RESULT });
    onToolResultFullEvent(SESSION, { toolUseId: 'tu_media_ok', fullText: MEDIA_RESULT }, null);
    await flushWrites();
    vi.mocked(createMessage).mockClear();

    flushOrphanToolResults(SESSION, null);
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
  });

  it('非 lizi 媒体工具的 tool_use 不参与认领', async () => {
    onToolUseEvent(
      SESSION,
      { toolUseId: 'tu_bash', toolName: 'Bash', input: { command: 'ls' } },
      null,
    );
    recordMediaToolResult({ args: { command: 'ls' }, resultText: MEDIA_RESULT });
    await flushWrites();
    vi.mocked(createMessage).mockClear();

    flushOrphanToolResults(SESSION, null);
    await flushWrites();
    expect(createMessage).not.toHaveBeenCalled();
  });
});

describe('ask_user persist first-write-wins', () => {
  // Regression: withdrawal survives reload without being presented as an answer.
  // Entry: production interaction writer; tier: unit.
  it('persists a withdrawal reason with the existing cancelled status', async () => {
    const request = { kind: 'ask_user_question', requestId: 'obsolete-question', questions: [{ question: 'Logged in?' }] };
    const persistId = onInteractionMessage(SESSION, request);
    onInteractionResolved(SESSION, persistId, 'ask_user_question', request,
      { dismissed: true, withdrawalReason: '已从日志确认' });
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId,
      expect.objectContaining({ status: 'cancelled', withdrawalReason: '已从日志确认', answers: {} }),
      { text: '', acceptedAt: expect.any(Number) });
  });

  it.each([
    [{ ' Scope? ': ' only inspect ' }, 'Clarifications:\n- Scope? → only inspect'],
    [{ ' ': ' only inspect ' }, 'Clarifications:\n- only inspect'],
    [{ Scope: ' ' }, ''],
    [{}, ''],
  ])('matches runtime clarification text for %j', async (answers, text) => {
    const request = {kind: 'ask_user_question', requestId: 'answer-projection', questions: []};
    const persistId = onInteractionMessage(SESSION, request);
    onInteractionResolved(SESSION, persistId, 'ask_user_question', request, {answers});
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId, expect.any(Object), {
      text, acceptedAt: expect.any(Number),
    });
  });
  it.each([
    [{ behavior: 'allow', editedPlan: 'Only change build.' }, 'Approved plan:\nOnly change build.'],
    [{ behavior: 'allow', editedPlan: '  Only change build. \n' }, 'Approved plan:\nOnly change build.'],
    [{ behavior: 'allow', editedPlan: '  \n' }, ''],
    [{ behavior: 'deny', reason: 'Never change src.' }, 'Never change src.'],
    [{ behavior: 'deny', dismissed: true, reason: 'session_closed' }, ''],
  ])('records only the accepted plan or user feedback: %j', async (decision, text) => {
    const request = { kind: 'plan_review', requestId: 'plan-receipt', plan: 'Delete src.' };
    const persistId = onInteractionMessage(SESSION, request);
    onInteractionResolved(SESSION, persistId, 'plan_review', request, decision);
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId, expect.any(Object), {
      text, acceptedAt: expect.any(Number),
    });
  });

  it('retains a complete long clarification until the authorization budget is applied', async () => {
    const text = 'x'.repeat(1000) + 'DO NOT SEND' + 'x'.repeat(1000);
    const request = { kind: 'ask_user_question', requestId: 'long-answer', questions: [] };
    const persistId = onInteractionMessage(SESSION, request);
    onInteractionResolved(SESSION, persistId, 'ask_user_question', request, { answers: { Scope: text } });
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, persistId, expect.any(Object), {
      text: `Clarifications:\n- Scope → ${text}`, acceptedAt: expect.any(Number),
    });
  });

  it('persists sanitized image refs on answered ask_user rows and omits raw paths/base64', async () => {
    const blobUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const request = { kind: 'ask_user_question', requestId: 'ask-with-images', questions: [{ question: 'Pick one?' }] };
    const persistId = onInteractionMessage(SESSION, request);
    onInteractionResolved(SESSION, persistId, 'ask_user_question', request, {
      answers: {},
      attachments: [
        {
          id: 'img-1',
          name: 'shot.png',
          originalName: 'shot.png',
          path: '/Users/alice/secret/shot.png',
          ext: '.png',
          size: 42,
          category: 'image',
          mimeType: 'image/png',
          url: blobUrl,
          base64: 'SHOULD_NOT_PERSIST',
        },
        {
          id: 'img-inline',
          name: 'fallback.png',
          path: 'clipboard://1',
          ext: '.png',
          size: 12,
          category: 'image',
          mimeType: 'image/png',
          base64: 'INLINE_ONLY',
        },
      ],
    });
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({
        requestId: 'ask-with-images',
        status: 'answered',
        answers: {},
        images: [{ url: blobUrl, mimeType: 'image/png', originalName: 'shot.png' }],
      }),
      { text: '', acceptedAt: expect.any(Number) },
    );

    // Caller-supplied decision.images without validated attachments must never be persisted.
    const spoofedRequest = { kind: 'ask_user_question', requestId: 'ask-spoofed-images', questions: [{ question: 'Spoof?' }] };
    const spoofedPersistId = onInteractionMessage(SESSION, spoofedRequest);
    onInteractionResolved(SESSION, spoofedPersistId, 'ask_user_question', spoofedRequest, {
      answers: { 'Spoof?': 'Yes' },
      images: [{ url: blobUrl, mimeType: 'image/png', originalName: 'spoof.png' }],
    });
    await flushWrites();
    const spoofedCall = vi.mocked(updateMessageContent).mock.calls.find(([, id]) => id === spoofedPersistId);
    expect(spoofedCall?.[2]).not.toHaveProperty('images');
  });

  // Unit regression (top-level ask_user must not inherit subagent parentUuid):
  // Root cause: onInteractionMessage spread lastAgentMetaBySession verbatim; if the preceding
  // event came from a subagent, its parentUuid caused subagent grouping to hide the Q/A card.
  // Minimal failing input: a subagent tool_use with parentUuid followed by onInteractionMessage.
  it('strips subagent parentUuid and parentToolUseId from top-level ask_user metadata', async () => {
    noteAgentMeta(SESSION, {
      parentUuid: 'toolu_parent_agent',
      parentToolUseId: 'toolu_parent_agent',
      model: 'claude-sonnet-4-6',
    } as never);
    const persistId = onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'ask-after-subagent',
      questions: [{ question: '照此开工？' }],
    });
    await flushWrites();
    const askCall = vi.mocked(createMessage).mock.calls.find(
      (call) => call[1]?.clientId === persistId && call[1]?.role === 'ask_user',
    );
    expect(askCall).toBeDefined();
    expect(askCall?.[1]?.agentMeta).not.toHaveProperty('parentUuid');
    expect(askCall?.[1]?.agentMeta).not.toHaveProperty('parentToolUseId');
    expect(askCall?.[1]?.agentMeta).toMatchObject({ model: 'claude-sonnet-4-6' });
  });

  it('ignores a later cancelled write after the winner already answered', async () => {
    const persistId = onInteractionMessage(SESSION, {
      kind: 'ask_user_question',
      requestId: 'ask-winner',
      questions: [{ question: 'Pick one' }],
    });
    onInteractionResolved(
      SESSION,
      persistId,
      'ask_user_question',
      { requestId: 'ask-winner', questions: [{ question: 'Pick one' }] },
      { answers: { 'Pick one': 'Keep going' } },
    );
    onInteractionResolved(
      SESSION,
      persistId,
      'ask_user_question',
      { requestId: 'ask-winner', questions: [{ question: 'Pick one' }] },
      { answers: {}, dismissed: true },
    );
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledTimes(1);
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({
        status: 'answered',
        answers: { 'Pick one': 'Keep going' },
      }),
      { text: 'Clarifications:\n- Pick one → Keep going', acceptedAt: expect.any(Number) },
    );
  });

  it('stamps Host pending marker on created interaction rows and forwards replyClientId on answered async cards', async () => {
    const request = { kind: 'ask_user_question', requestId: 'ask-async-pair', questions: [{ question: 'DB?' }] };
    const persistId = onInteractionMessage(SESSION, request);
    await flushWrites();
    expect(createMessage).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({
        clientId: persistId,
        role: 'ask_user',
        agentMeta: expect.objectContaining({ autoReviewUserText: { kind: 'pending' } }),
      }),
      expect.anything(),
    );
    const replyClientId = 'question-reply:answered:ask-async-pair:deadbeef';
    onInteractionResolved(SESSION, persistId, 'ask_user_question', request, { answers: { 'DB?': 'prod' } }, replyClientId);
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledWith(
      SESSION,
      persistId,
      expect.objectContaining({ status: 'answered', answers: { 'DB?': 'prod' } }),
      { text: 'Clarifications:\n- DB? → prod', acceptedAt: expect.any(Number), replyClientId },
    );
  });
});


describe('resolved interactions publish authoritative history rows', () => {
  it.each(['ask_user_question', 'plan_review'] as const)('broadcasts %s only after persistence completes', async (kind) => {
    let finish!: (value: unknown) => void;
    const updated = { id: 'resolved-row', clientId: 'resolved-row', role: kind };
    vi.mocked(updateMessageContent).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as never);
    onInteractionResolved(SESSION, `resolved-${kind}`, kind, { requestId: `request-${kind}`, plan: 'plan' }, { dismissed: true, behavior: 'deny' });
    await flushWrites();
    expect(broadcastMessageRow).not.toHaveBeenCalled();
    finish(updated);
    await flushWrites();
    expect(broadcastMessageRow).toHaveBeenCalledWith(SESSION, updated, ownerScopeState.scope);
  });
  it('does not publish a row removed before its decision is persisted', async () => {
    vi.mocked(updateMessageContent).mockResolvedValueOnce(null);
    onInteractionResolved(SESSION, 'removed', 'plan_review', { requestId: 'removed' }, { dismissed: true });
    await flushWrites();
    expect(broadcastMessageRow).not.toHaveBeenCalled();
  });
});

describe('Pi extension notification and assistant reply isolation', () => {
  it('keeps plan toggles before the input from backdating the next answer', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(1000);
      const enabled = onStandaloneTextEvent(SESSION, 'Plan mode enabled.');
      clock.mockReturnValue(2000);
      const disabled = onStandaloneTextEvent(SESSION, 'Plan mode disabled.');
      expect(getSessionTextSnapshot(SESSION)).toBeNull();
      expect(consumeLastAssistantPersistId(SESSION)).toBeUndefined();
      clock.mockReturnValue(3000); // User input precedes model output.
      noteTurnStarted(SESSION);
      clock.mockReturnValue(4000);
      const reply = onAssistantTextEvent(SESSION, { text: 'Complete ', isFinal: false }, null);
      onAssistantTextEvent(SESSION, { text: 'answer', isFinal: false }, null);
      onAssistantTextEvent(SESSION, { text: 'Complete answer', isFinal: true, isFullText: true }, null);
      flushAssistantBlock(SESSION);
      await flushWrites();
      expect(new Set([enabled, disabled, reply]).size).toBe(3);
      const rows = vi.mocked(createMessage).mock.calls.map((call) => call[1]);
      expect(rows.map(({ content, createdAt }) => ({ content, createdAt }))).toEqual([
        { content: 'Plan mode enabled.', createdAt: 1000 },
        { content: 'Plan mode disabled.', createdAt: 2000 },
        { content: 'Complete answer', createdAt: 4000 },
      ]);
      expect(consumeLastAssistantPersistId(SESSION)).toBe(reply);
      expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBe(reply);
      for (const call of vi.mocked(createMessage).mock.calls) {
        expect(call[2]).toMatchObject({ shouldBroadcast: expect.any(Function) });
        expect(call[2]?.shouldBroadcast?.()).toBe(true);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves a streaming reply and its terminal ownership across interleaved notices', async () => {
    const reply = onAssistantTextEvent(SESSION, { text: 'First ', isFinal: false }, null);
    const before = getSessionTextSnapshot(SESSION);
    const notice = onStandaloneTextEvent(SESSION, 'Extension warning');
    expect(getSessionTextSnapshot(SESSION)).toEqual(before);
    expect(onAssistantTextEvent(SESSION, { text: 'second', isFinal: false }, null)).toBe(reply);
    expect(onAssistantTextEvent(SESSION, {
      text: 'First second', isFinal: true, isFullText: true,
    }, { model: 'test-model' })).toBe(reply);
    flushAssistantBlock(SESSION);
    const after = onStandaloneTextEvent(SESSION, 'Extension finished');
    expect(getSessionTextSnapshot(SESSION)).toBeNull();
    expect(consumeLastAssistantPersistId(SESSION)).toBe(reply);
    expect(consumeLastTopLevelAssistantPersistId(SESSION)).toBe(reply);
    await flushWrites();
    const rows = vi.mocked(createMessage).mock.calls.map((call) => call[1]);
    expect(rows.map(({ clientId, content }) => ({ clientId, content }))).toEqual([
      { clientId: notice, content: 'Extension warning' },
      { clientId: reply, content: 'First second' },
      { clientId: after, content: 'Extension finished' },
    ]);
    resetTurnPersistState(SESSION);
    const next = onAssistantTextEvent(SESSION, { text: 'First second', isFinal: true }, null);
    expect(next).not.toBe(reply);
    await flushWrites();
    expect(vi.mocked(createMessage).mock.calls.at(-1)?.[1].content).toBe('First second');
  });
});


it('retains explicit commentary/final phases in durable assistant metadata for notification selection', async () => {
  onAssistantTextEvent('notification-phases', { text: 'Checking…', isFinal: true, phase: 'commentary', agentMessageId: 'commentary' }, null);
  onAssistantTextEvent('notification-phases', { text: 'Finished.', isFinal: true, phase: 'final_answer', agentMessageId: 'answer' }, null);
  await drainPersistQueue();
  expect(createMessage).toHaveBeenCalledWith('notification-phases', expect.objectContaining({ content: 'Checking…', agentMeta: expect.objectContaining({ assistantPhase: 'commentary' }) }), expect.anything());
  expect(createMessage).toHaveBeenCalledWith('notification-phases', expect.objectContaining({ content: 'Finished.', agentMeta: expect.objectContaining({ assistantPhase: 'final_answer' }) }), expect.anything());
});

it('persists bound results with the final seal, and a failed result lookup cannot suppress the reply', async () => {
  const results = [{ delegationId: 'job' }] as any;
  vi.mocked(readTaskResultsForReply).mockResolvedValueOnce(results);
  await markAssistantTurnCompleted(SESSION, 'summary', undefined, ['bot-delegation-completion:job']);
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(SESSION, 'summary', { turnCompleted: true, botTaskResults: results });
  vi.mocked(readTaskResultsForReply).mockRejectedValueOnce(new Error('DB unavailable'));
  await expect(markAssistantTurnCompleted(SESSION, 'other', undefined, ['bot-delegation-completion:job'])).resolves.toBe(true);
  expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(SESSION, 'other', { turnCompleted: true });
});

// Unit regression: a late import updates the original result, never the next turn.
it('persists process media on its accepted result and broadcasts the durable row', async () => {
  onToolUseEvent(SESSION, { toolUseId: 'native-image', toolName: 'Read', input: {} }, null);
  const result = onToolResultFullEvent(SESSION, { toolUseId: 'native-image', fullText: 'read' }, null)!;
  await persistToolProcessMedia(SESSION, result.persistId, result.content, [{ kind: 'image', data: 'bytes' }]);
  await drainPersistQueue();
  const updated = vi.mocked(updateMessageContent).mock.calls.find(([, id]) => id === result.persistId);
  expect(JSON.parse(updated![2] as string)).toEqual({ text: 'read', cindy_process_media: [
    { kind: 'image', url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' },
  ] });
  expect(broadcastMessageRow).toHaveBeenCalledWith(SESSION, expect.anything(), ownerScopeState.scope);
  expect(materializeToolProcessMedia).toHaveBeenCalled();
});

// Unit: a pending SSH import must not hold the shared persistence queue, and
// summaries arriving before/after it completes must retain the same media row.
it('keeps unrelated writes flowing and merges later summaries with process media', async () => {
  const refs = [{ kind: 'image' as const, url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' }];
  let finish!: (value: typeof refs) => void;
  vi.mocked(materializeToolProcessMedia).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  onToolUseEvent(SESSION, { toolUseId: 'image-race', toolName: 'Read', input: {} }, null);
  const result = onToolResultFullEvent(SESSION, { toolUseId: 'image-race', fullText: '' }, null)!;
  const pending = persistToolProcessMedia(SESSION, result.persistId, '', [{ kind: 'image', path: '/remote/image.png' }]);
  onToolResultEvent(SESSION, { toolUseIds: ['image-race'], summary: 'Image read' }, null);
  onToolUseEvent('unrelated-session', { toolUseId: 'other', toolName: 'Read', input: {} }, null);
  await drainPersistQueue();
  expect(createMessage).toHaveBeenCalledWith('unrelated-session', expect.objectContaining({ role: 'tool_use' }), expect.anything());
  finish(refs);
  await pending;
  await drainPersistQueue();
  expect(JSON.parse(vi.mocked(updateMessageContent).mock.calls.at(-1)![2] as string)).toEqual({ text: 'Image read', cindy_process_media: refs });
  const summary = onToolResultEvent(SESSION, { toolUseIds: ['image-race'], summary: 'Image read successfully' }, null)!;
  expect(JSON.parse(summary.content).cindy_process_media).toEqual(refs);
  onToolResultFullEvent(SESSION, { toolUseId: 'image-race', fullText: 'Final image description' }, null);
  await drainPersistQueue();
  expect(JSON.parse(vi.mocked(updateMessageContent).mock.calls.at(-1)![2] as string)).toEqual({ text: 'Final image description', cindy_process_media: refs });
});

// Unit regression for #6372: background results have a separate content map.
// Either completion order must keep the summary and media on the original row,
// even when the summary releases the background state while import is pending.
it.each(['summary-first', 'media-first'] as const)('retains background process media (%s)', async (order) => {
  const refs = [{ kind: 'image' as const, url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' }];
  let finish!: (value: typeof refs) => void;
  vi.mocked(materializeToolProcessMedia).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  onToolUseEvent(SESSION, { toolUseId: 'background-image', toolName: 'collab:spawnAgent', input: {} }, null, 'background');
  const result = onToolResultFullEvent(SESSION, { toolUseId: 'background-image', fullText: '' }, null, 'background')!;
  const pending = persistToolProcessMedia(SESSION, result.persistId, '', [{ kind: 'image', data: 'bytes' }], undefined, 'background');
  if (order === 'media-first') {
    finish(refs);
    await pending;
    await drainPersistQueue();
  }
  const summary = onToolResultEvent(SESSION, { toolUseIds: ['background-image'], summary: 'Image read' }, null, 'background')!;
  expect(summary.persistId).toBe(result.persistId);
  await drainPersistQueue();
  if (order === 'summary-first') {
    finish(refs);
    await pending;
    await drainPersistQueue();
  }
  const updates = vi.mocked(updateMessageContent).mock.calls;
  expect(updates.at(-1)?.slice(0, 2)).toEqual([SESSION, result.persistId]);
  expect(JSON.parse(updates.at(-1)![2] as string)).toEqual({ text: 'Image read', cindy_process_media: refs });
});

it('does not publish a pending media import after its owner is superseded', async () => {
  let finish!: (value: any[]) => void;
  vi.mocked(materializeToolProcessMedia).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  onToolUseEvent(SESSION, { toolUseId: 'owner-image', toolName: 'Read', input: {} }, null);
  const result = onToolResultFullEvent(SESSION, { toolUseId: 'owner-image', fullText: '' }, null)!;
  const pending = persistToolProcessMedia(SESSION, result.persistId, '', [{ kind: 'image', path: '/image.png' }]);
  await drainPersistQueue();
  ownerScopeState.current = false;
  finish([{ kind: 'image', url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' }]);
  await pending;
  await drainPersistQueue();
  expect(updateMessageContent).not.toHaveBeenCalled();
});

// Regression: closing an ask_user card with empty {} answers persisted status='answered'
// instead of 'cancelled', hiding unanswered questions as answered in history.
// Entry: onInteractionMessage + onInteractionResolved; tier: unit.
it('persists empty ask_user closes as cancelled and saves skippedKeys and answeredBy on answered rows', async () => {
  const emptyReq = {
    kind: 'ask_user_question' as const,
    requestId: 'ask-empty',
    questions: [{ question: 'Pick?' }],
  };
  const emptyId = onInteractionMessage(SESSION, emptyReq);
  expect(emptyId).toBeTruthy();
  onInteractionResolved(SESSION, emptyId, 'ask_user_question', emptyReq, {
    answers: {},
  });
  const collabReq = {
    kind: 'ask_user_question' as const,
    requestId: 'ask-collab',
    questions: [{ question: 'Q1?' }, { question: 'Q2?' }],
  };
  const collabId = onInteractionMessage(SESSION, collabReq);
  expect(collabId).toBeTruthy();
  onInteractionResolved(SESSION, collabId, 'ask_user_question', collabReq, {
    answers: { 'Q1?': 'A', 'Q2?': '' },
    skippedKeys: ['Q2?'],
    answeredBy: { kind: 'shared_member', displayName: 'Fico', memberId: 'm2' },
  });
  await drainPersistQueue();

  const updates = vi.mocked(updateMessageContent).mock.calls;
  const rawEmpty = updates.find(([, id]) => id === emptyId)?.[2];
  const emptyPayload = (typeof rawEmpty === 'string' ? JSON.parse(rawEmpty) : rawEmpty) as Record<string, unknown>;
  expect(emptyPayload.status).toBe('cancelled');
  expect(emptyPayload.answers).toEqual({});

  const rawCollab = updates.find(([, id]) => id === collabId)?.[2];
  const collabPayload = (typeof rawCollab === 'string' ? JSON.parse(rawCollab) : rawCollab) as Record<string, unknown>;
  expect(collabPayload.status).toBe('answered');
  expect(collabPayload.skippedKeys).toEqual(['Q2?']);
  expect(collabPayload.answeredBy).toEqual({
    kind: 'shared_member',
    displayName: 'Fico',
    memberId: 'm2',
  });
});
