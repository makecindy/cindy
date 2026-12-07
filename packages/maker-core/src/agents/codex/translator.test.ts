/**
 * translator.translateErrorNotification — auth retry-loop dedupe + isAuthMissing 触发。
 *
 * 覆盖 fix(desktop,maker-core): 远端 codex daemon 重启 / auth 状态异常的端到端恢复
 * 这一 commit 里 ❶+❹ 修法的核心 invariant (❶ 后经 issue #677 泛化):
 *   1. willRetry=true + transient (非 auth) → 同一段重试首次透出
 *      **一条**非终止提示 (#677 起不再限定 networkish pattern), 之后静默
 *   2. willRetry=true + auth 关键字 → push 第一条, 同 thread+turn 后续 dedupe
 *   3. willRetry=true + auth + 不同 turn → key reset, 又能 push
 *   4. willRetry=false → 不论 auth 与否都 push
 */

import { describe, expect, it, vi } from 'vitest';
import { replay, type CaptureLine } from '../../../../../scripts/token-speed-replay.js';
import { llamaContextSizeRejection } from '../shared/context-overflow-error.js';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';

import {
  classifyCodexError,
  extractRolloutUpdatePlanFunctionCallEvent,
  newCodexRuntimeState,
  finalizeCodexCitationText,
  normalizeCodexFileCitations,
  stableCitationBoundary,
  translateErrorNotification,
  translateAgentMessageDelta,
  translateReasoningSummaryTextDelta,
  translateReasoningTextDelta,
  translateAccountRateLimitsUpdated,
  translateItemNotification,
  translateOmittedItem,
  translatePlanUpdatedNotification,
  beginCodexGenerationTurn,
  codexGenerationDurationMs,
  finalizeCodexGenerationTurn,
  finishCodexSamplingTurn,
  pauseCodexGeneration,
  resetCodexGenerationTiming,
  resumeCodexGeneration,
  codexSpeedSnapshot,
  codexUsageRefreshDue,
  noteCodexResponseEnded,
  noteCodexResponseTiming,
  settleCodexSpeedUsage,
} from './translator.js';
import type { CodexRuntimeState } from './translator.js';
import type { CodexErrorInfo } from './app-server/protocol.js';
import { createAsyncQueue } from '../shared/async-queue.js';
import type { AsyncQueue } from '../shared/async-queue.js';
import type { AgentEvent } from '../../types/events.js';
import { makeGhostManual64KiBFixture } from '../shared/ghost-manual-fixture.js';
import { expandCodexStream, type RecordedCodexStream } from './recorded-stream-fixture.js';
import recordedAnswer from './fixtures/recorded-stream-answer.json';
import recordedToolLoop from './fixtures/recorded-stream-tool-loop.json';
import recordedToolCallsTimed from './fixtures/recorded-stream-tool-calls-timed.json';
import recordedHeldAnswerTimed from './fixtures/recorded-stream-held-answer-timed.json';

function noopLog(): {
  info: () => void;
  warn: () => void;
  error: () => void;
  debug: () => void;
} {
  return { info: (): void => undefined, warn: (): void => undefined, error: (): void => undefined, debug: (): void => undefined };
}

function makeCtx(rt: CodexRuntimeState): {
  rt: CodexRuntimeState;
  log: ReturnType<typeof noopLog>;
} {
  return { rt, log: noopLog() };
}

function makeParams(opts: {
  willRetry: boolean;
  message: string;
  threadId?: string;
  turnId?: string;
  codexErrorInfo?: CodexErrorInfo;
}): {
  threadId: string;
  turnId: string;
  willRetry: boolean;
  error: { message: string; codexErrorInfo?: CodexErrorInfo };
} {
  return {
    threadId: opts.threadId ?? 't1',
    turnId: opts.turnId ?? 'turn-a',
    willRetry: opts.willRetry,
    error: {
      message: opts.message,
      ...(opts.codexErrorInfo !== undefined ? { codexErrorInfo: opts.codexErrorInfo } : {}),
    },
  };
}

async function collect(queue: AsyncQueue<AgentEvent>): Promise<AgentEvent[]> {
  queue.end();
  const out: AgentEvent[] = [];
  for await (const ev of queue) out.push(ev);
  return out;
}

describe('Codex assistant text streaming contract', () => {
  it.each(['completed', 'failed', 'interrupted'])('isolates failed sampling items when the retry turn is %s', async (status) => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const delta = (turnId: string, itemId: string) => translateAgentMessageDelta({
      threadId: 't1', turnId, itemId, delta: 'Opening',
    }, q, ctx);
    delta('turn-a', 'first');
    delta('turn-b', 'other-turn');
    translateErrorNotification(makeParams({ willRetry: true, message: 'stream disconnected',
      codexErrorInfo: { responseStreamDisconnected: {} } }), q, ctx);
    delta('turn-a', 'retry');
    expect(finishCodexSamplingTurn(rt, 't1', 'turn-a', status)).toEqual(status === 'completed'
      ? undefined : { threadId: 't1', turnId: 'turn-a', attempt: 2, agentMessageIds: ['retry'] });
    expect(finishCodexSamplingTurn(rt, 't1', 'turn-a', status)).toBeUndefined();
    translateErrorNotification(makeParams({ turnId: 'turn-b', willRetry: false, message: 'stream disconnected' }), q, ctx);
    const failures = (await collect(q)).filter(event => event.type === 'error').map(event =>
      (event.data as { assistantAttemptFailure?: { agentMessageIds: string[] } }).assistantAttemptFailure?.agentMessageIds);
    expect(failures).toEqual([['first'], ['other-turn']]);
    resetCodexGenerationTiming(rt);
  });
  // #6351: item/completed is not response completion. Existing text-delta tests
  // never inject a stream failure after an assistant item has already completed.
  it('attributes a failed sampling segment without discarding earlier tool progress or final retry output', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const complete = (id: string, text: string, phase: 'commentary' | 'final_answer') =>
      translateItemNotification('completed', { threadId: 't1', turnId: 'turn-a',
        item: { type: 'agentMessage', id, text, phase } }, q, ctx);
    complete('progress', 'Checking the workspace', 'commentary');
    translateItemNotification('completed', { threadId: 't1', turnId: 'turn-a',
      item: { type: 'commandExecution', id: 'tool', command: 'pwd', cwd: '/repo',
        status: 'completed', aggregatedOutput: '/repo', exitCode: 0 } }, q, ctx);
    complete('failed-commentary', 'Preparing the answer', 'commentary');
    complete('failed-answer', 'Hello from attempt one', 'final_answer');
    translateErrorNotification(makeParams({ willRetry: true,
      message: 'stream disconnected - retrying sampling request (1/5 in 212ms)...',
      codexErrorInfo: { responseStreamDisconnected: {} } }), q, ctx);
    complete('successful-commentary', 'Preparing the accepted answer', 'commentary');
    complete('successful-intro', 'Hello from attempt two', 'final_answer');
    complete('successful-answer', 'The accepted answer continues', 'final_answer');
    expect(finishCodexSamplingTurn(rt, 't1', 'turn-a', 'completed')).toBeUndefined();
    const events = await collect(q);
    expect(events.filter(event => event.type === 'text').map(event =>
      (event.data as { agentMessageId?: string }).agentMessageId)).toEqual([
      'progress', 'failed-commentary', 'failed-answer',
      'successful-commentary', 'successful-intro', 'successful-answer',
    ]);
    expect(events.filter(event => (event.data as { assistantSamplingAccepted?: unknown }).assistantSamplingAccepted))
      .toEqual([expect.objectContaining({ type: 'tool_result_full', source: 'codex',
        data: expect.objectContaining({ assistantSamplingAccepted: { agentMessageIds: ['progress'] } }) })]);
    expect(events.filter(event => event.type === 'status')).toHaveLength(0);
    expect(events.find(event => event.type === 'error')).toMatchObject({
      data: { isTerminal: false, willRetry: true, assistantAttemptFailure: {
        threadId: 't1', turnId: 'turn-a', attempt: 1,
        agentMessageIds: ['failed-commentary', 'failed-answer'],
      } },
    });
    expect(events.some(event => event.type === 'done')).toBe(false);
    resetCodexGenerationTiming(rt);
  });

  // #8412, unit: a late background completion cannot replace the foreground
  // generation clock. Earlier late-event tests checked only emitted events.
  it.each(['normal', 'omitted'])('keeps foreground timing across a %s background completion', (kind) => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const item = { type: 'commandExecution', id: 'old-tool', command: 'pwd', cwd: '/repo',
      status: 'inProgress', aggregatedOutput: '', exitCode: null };
    translateItemNotification('started', { threadId: 't1', turnId: 'old', item }, q, makeCtx(rt));
    beginCodexGenerationTurn(rt, 'foreground', 200);
    const ctx = { ...makeCtx(rt), background: true };
    if (kind === 'normal') translateItemNotification('completed', {
      threadId: 't1', turnId: 'old', item: { ...item, status: 'completed' },
    }, q, ctx);
    else translateOmittedItem('completed', { threadId: 't1', turnId: 'old',
      item: { id: item.id, type: item.type } }, q, ctx);
    finalizeCodexGenerationTurn(rt, 'foreground', 400);
    expect(codexGenerationDurationMs(rt)).toBe(200);
    resetCodexGenerationTiming(rt);
  });

  // #8412 review, unit: an oversized tool result arrives through itemOmitted,
  // not item/completed. It still proves the earlier commentary was accepted, so
  // a later stream retry must not mark that commentary failed.
  it.each(['commandExecution', 'fileChange'])('accepts earlier commentary when a completed %s body was omitted', async (itemType) => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    translateItemNotification('completed', { threadId: 't1', turnId: 'turn-a',
      item: { type: 'agentMessage', id: 'progress', text: 'Writing the file', phase: 'commentary' } }, q, ctx);
    if (itemType === 'commandExecution') translateItemNotification('started', { threadId: 't1', turnId: 'turn-a',
      item: { type: 'commandExecution', id: 'tool', command: 'cat big', cwd: '/repo',
        status: 'inProgress', aggregatedOutput: '', exitCode: null } } as never, q, ctx);
    translateOmittedItem('completed', { threadId: 't1', turnId: 'turn-a',
      item: { id: 'tool', type: itemType } }, q, ctx);
    translateErrorNotification(makeParams({ willRetry: true, message: 'stream disconnected',
      codexErrorInfo: { responseStreamDisconnected: {} } }), q, ctx);
    const events = await collect(q);
    if (itemType === 'commandExecution') {
      expect(events.find(event => event.type === 'tool_result_full')?.data)
        .toMatchObject({ toolUseId: 'tool', assistantSamplingAccepted: { agentMessageIds: ['progress'] } });
    } else {
      expect(events.some(event => event.type === 'tool_use' || event.type === 'tool_result')).toBe(false);
    }
    expect(events.filter(event => event.type === 'error' &&
      (event.data as { assistantAttemptFailure?: unknown }).assistantAttemptFailure)).toEqual([]);
    resetCodexGenerationTiming(rt);
  });

  it('uses dedicated deltas for live text, dedupes item snapshots, and keeps completed as final calibration', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateAgentMessageDelta(
      { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'Hello ' },
      q,
      ctx,
    );
    translateAgentMessageDelta(
      { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'world' },
      q,
      ctx,
    );
    // 新 app-server 可能同时发送专用 delta 与 item/updated 全文快照；不得重复正文。
    translateItemNotification(
      'updated',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Hello world' },
      },
      q,
      ctx,
    );
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Hello world' },
      },
      q,
      ctx,
    );

    expect((await collect(q)).filter((event) => event.type === 'text')).toEqual([
      { type: 'text', data: { text: 'Hello ', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
      { type: 'text', data: { text: 'world', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
      {
        type: 'text',
        data: { text: 'Hello world', isFinal: true, isFullText: true, agentMessageId: 'msg-1' },
        source: 'codex',
      },
    ]);
  });

  it('dedupes a snapshot that arrives before its dedicated deltas and resumes after catch-up', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification(
      'updated',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Hello ' },
      },
      q,
      ctx,
    );
    translateAgentMessageDelta(
      { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'Hello ' },
      q,
      ctx,
    );
    translateAgentMessageDelta(
      { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'world' },
      q,
      ctx,
    );
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Hello world' },
      },
      q,
      ctx,
    );

    expect((await collect(q)).filter((event) => event.type === 'text')).toEqual([
      { type: 'text', data: { text: 'Hello ', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
      { type: 'text', data: { text: 'world', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
      {
        type: 'text',
        data: { text: 'Hello world', isFinal: true, isFullText: true, agentMessageId: 'msg-1' },
        source: 'codex',
      },
    ]);
    expect(rt.itemRawText.has('msg-1')).toBe(false);
    expect(rt.itemDeltaText.has('msg-1')).toBe(false);
    expect(rt.itemSnapshotText.has('msg-1')).toBe(false);
  });

  it('keeps interleaved snapshots and dedicated deltas append-only without replaying text', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateAgentMessageDelta(
      { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'Hel' },
      q,
      ctx,
    );
    translateItemNotification(
      'updated',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Hello ' },
      },
      q,
      ctx,
    );
    translateAgentMessageDelta(
      { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'world' },
      q,
      ctx,
    );

    expect((await collect(q)).filter((event) => event.type === 'text')).toEqual([
      { type: 'text', data: { text: 'Hel', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
      { type: 'text', data: { text: 'lo ', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
      { type: 'text', data: { text: 'world', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
    ]);
  });

  it('never mixes a divergent snapshot tail into an already emitted dedicated stream', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateAgentMessageDelta(
      { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'Hello worxd' },
      q,
      ctx,
    );
    translateItemNotification(
      'updated',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Hello wonderful' },
      },
      q,
      ctx,
    );
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'Hello wonderful' },
      },
      q,
      ctx,
    );

    expect((await collect(q)).filter((event) => event.type === 'text')).toEqual([
      { type: 'text', data: { text: 'Hello worxd', isFinal: false, agentMessageId: 'msg-1' }, source: 'codex' },
      {
        type: 'text',
        data: { text: 'Hello wonderful', isFinal: true, isFullText: true, agentMessageId: 'msg-1' },
        source: 'codex',
      },
    ]);
  });

  it('preserves distinct Codex message identities and completed phases', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(newCodexRuntimeState());

    for (const item of [
      {
        type: 'agentMessage' as const,
        id: 'msg-commentary',
        text: 'Execution preview',
        phase: 'commentary',
      },
      {
        type: 'agentMessage' as const,
        id: 'msg-final',
        text: 'Please confirm.',
        phase: 'final_answer',
      },
    ]) {
      translateItemNotification(
        'completed',
        { threadId: 'thread-1', turnId: 'turn-1', item },
        q,
        ctx,
      );
    }

    expect((await collect(q)).filter((event) => event.type === 'text')).toEqual([
      {
        type: 'text',
        data: {
          text: 'Execution preview',
          isFinal: true,
          isFullText: true,
          agentMessageId: 'msg-commentary',
          phase: 'commentary',
        },
        source: 'codex',
      },
      {
        type: 'text',
        data: {
          text: 'Please confirm.',
          isFinal: true,
          isFullText: true,
          agentMessageId: 'msg-final',
          phase: 'final_answer',
        },
        source: 'codex',
      },
    ]);
  });
});

describe('translateItemNotification ghost_manual boundary', () => {
  it('preserves a 64KB high-escape MCP envelope without truncation', async () => {
    const { content, wire } = makeGhostManual64KiBFixture();
    expect(Buffer.byteLength(wire, 'utf8')).toBeGreaterThan(64 * 1024);

    const q = createAsyncQueue<AgentEvent>();
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-manual',
        turnId: 'turn-manual',
        item: {
          type: 'mcpToolCall',
          id: 'manual-call',
          server: 'cindy',
          tool: 'ghost_manual',
          status: 'completed',
          result: { content: [{ type: 'text', text: wire }] },
        },
      },
      q,
      makeCtx(newCodexRuntimeState()),
    );
    const events = await collect(q);
    const full = events.find((event) => event.type === 'tool_result_full');
    expect(full).toMatchObject({ data: { fullText: wire }, source: 'codex' });
    expect(JSON.parse((full!.data as { fullText: string }).fullText).content).toBe(content);
  });
});

describe('translateAccountRateLimitsUpdated', () => {
  it('normalizes Codex 0.144 windowDurationMins before emitting account usage', async () => {
    const q = createAsyncQueue<AgentEvent>();
    translateAccountRateLimitsUpdated({
      rateLimits: {
        primary: { usedPercent: 100, windowDurationMins: 300 },
        secondary: { usedPercent: 25, windowMinutes: 10080, windowDurationMins: 60 },
      },
    }, q, makeCtx(newCodexRuntimeState()));

    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'account_usage',
      source: 'codex',
      data: {
        primary: { usedPercent: 100, windowMinutes: 300, windowDurationMins: 300 },
        secondary: { usedPercent: 25, windowMinutes: 10080, windowDurationMins: 60 },
      },
    });
  });
});

describe('translateAccountRateLimitsUpdated timestamp (#11093)', () => {
  it('stamps the observation time so a fresh value cannot inherit the previous snapshot time', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const before = Date.now();
    translateAccountRateLimitsUpdated({
      rateLimits: { primary: { usedPercent: 78, windowMinutes: 300 } },
    }, q, makeCtx(newCodexRuntimeState()));
    const after = Date.now();

    const [event] = await collect(q);
    const data = (event?.data ?? {}) as { primary?: { usedPercent?: number }; updatedAt?: number };
    expect(data.primary?.usedPercent).toBe(78);
    expect(typeof data.updatedAt).toBe('number');
    expect(data.updatedAt).toBeGreaterThanOrEqual(before);
    expect(data.updatedAt).toBeLessThanOrEqual(after);
  });

  it('reuses the host-supplied observation time when the snapshot is replayed', async () => {
    const q = createAsyncQueue<AgentEvent>();
    // host 在首次收到时打上 observedAt；重放时必须沿用，不能把旧额度标成新数据。
    const observedAt = Date.now() - 90 * 60_000;
    translateAccountRateLimitsUpdated({
      rateLimits: { primary: { usedPercent: 96, windowMinutes: 300 } },
      observedAt,
    }, q, makeCtx(newCodexRuntimeState()));

    const [event] = await collect(q);
    expect((event?.data as { updatedAt?: number }).updatedAt).toBe(observedAt);
  });
});

describe('Codex generation timing', () => {
  it('includes TTFT and thinking while excluding a tool interval', async () => {
    let now = 4_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    try {
      beginCodexGenerationTurn(rt, 'turn-1', 1_000);
      translateItemNotification('started', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        startedAtMs: 400_000,
        item: { type: 'commandExecution', id: 'tool-1', command: 'pwd', status: 'inProgress' },
      }, q, ctx);
      now = 10_000;
      translateItemNotification('completed', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        completedAtMs: 406_000,
        item: { type: 'commandExecution', id: 'tool-1', command: 'pwd', status: 'completed' },
      }, q, ctx);
      now = 11_000;
      translateItemNotification('started', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        startedAtMs: 407_000,
        item: { type: 'agentMessage', id: 'msg-1', text: '' },
      }, q, ctx);
      translateItemNotification('updated', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'hello' },
      }, q, ctx);
      now = 11_500;
      translateItemNotification('completed', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        completedAtMs: 407_500,
        item: { type: 'agentMessage', id: 'msg-1', text: 'hello' },
      }, q, ctx);
      finalizeCodexGenerationTurn(rt, 'turn-1', 12_000);
      await collect(q);
      // Local 1s→4s includes initial TTFT/thinking; 4s→10s tool time is excluded;
      // 10s→12s includes the post-tool API call. Remote timestamps are offset by 396s.
      expect(codexGenerationDurationMs(rt)).toBe(5_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('omits timing when a tool completion has no matching start boundary', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    beginCodexGenerationTurn(rt, 'turn-1', 1_000);
    translateItemNotification('completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      completedAtMs: 3_500,
      item: { type: 'commandExecution', id: 'tool-1', command: 'pwd', status: 'completed' },
    }, q, ctx);
    finalizeCodexGenerationTurn(rt, 'turn-1', 4_000);
    await collect(q);
    expect(codexGenerationDurationMs(rt)).toBeUndefined();
  });

  it('omits timing when an item arrives before the local turn-start boundary', async () => {
    let now = 2_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    try {
      translateItemNotification('started', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        startedAtMs: 500_000,
        item: { type: 'commandExecution', id: 'tool-1', command: 'pwd', status: 'inProgress' },
      }, q, makeCtx(rt));
      now = 4_000;
      translateItemNotification('completed', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        completedAtMs: 502_000,
        item: { type: 'commandExecution', id: 'tool-1', command: 'pwd', status: 'completed' },
      }, q, makeCtx(rt));
      finalizeCodexGenerationTurn(rt, 'turn-1', 5_000);
      await collect(q);
      expect(codexGenerationDurationMs(rt)).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not require a start boundary for completion-only file changes', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    beginCodexGenerationTurn(rt, 'turn-1', 1_000);
    translateItemNotification('completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      completedAtMs: 3_500,
      item: { type: 'fileChange', id: 'patch-1', changes: [], status: 'completed' },
    }, q, makeCtx(rt));
    finalizeCodexGenerationTurn(rt, 'turn-1', 4_000);
    await collect(q);
    expect(codexGenerationDurationMs(rt)).toBe(3_000);
  });

  it('omits timing when context compaction has no matching start boundary', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(3_000);
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    try {
      beginCodexGenerationTurn(rt, 'turn-1', 1_000);
      translateItemNotification('completed', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'contextCompaction', id: 'compact-1' },
      }, q, makeCtx(rt));
      finalizeCodexGenerationTurn(rt, 'turn-1', 4_000);
      const events = await collect(q);

      expect(events).toEqual([
        expect.objectContaining({
          type: 'compact_boundary',
          data: expect.objectContaining({ boundaryId: 'compact-1' }),
        }),
      ]);
      expect(codexGenerationDurationMs(rt)).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('excludes approval waits from generation timing', () => {
    const rt = newCodexRuntimeState();
    beginCodexGenerationTurn(rt, 'turn-1', 1_000);
    pauseCodexGeneration(rt, 'turn-1', 'approval:cmd-1', 2_000);
    resumeCodexGeneration(rt, 'turn-1', 'approval:cmd-1', 10_000);
    finalizeCodexGenerationTurn(rt, 'turn-1', 12_000);
    expect(codexGenerationDurationMs(rt)).toBe(3_000);
  });

  it('omits timing when the first observed boundary is an interaction pause', () => {
    const rt = newCodexRuntimeState();
    pauseCodexGeneration(rt, 'turn-1', 'approval:cmd-1', 2_000);
    resumeCodexGeneration(rt, 'turn-1', 'approval:cmd-1', 10_000);
    finalizeCodexGenerationTurn(rt, 'turn-1', 12_000);
    expect(codexGenerationDurationMs(rt)).toBeUndefined();
  });

  it('omits timing when the model-active event loop has a suspend-sized gap', () => {
    const wallClockSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const rt = newCodexRuntimeState();
      beginCodexGenerationTurn(rt, 'turn-1', 1_000);
      settleCodexSpeedUsage(rt, { outputTokens: 10 }, 2_000);
      expect(rt.tokenSpeed.snapshot()).toMatchObject({ tokens: 10 });
      wallClockSpy.mockReturnValue(40_000);
      finalizeCodexGenerationTurn(rt, 'turn-1', 2_000);
      expect(codexGenerationDurationMs(rt)).toBeUndefined();
      // The suspended wall clock would dilute the live speed too.
      expect(rt.tokenSpeed.snapshot()).toBeUndefined();
    } finally {
      wallClockSpy.mockRestore();
    }
  });
});

describe('translateErrorNotification', () => {
  it('redacts producer logs and preserves non-secret error signals', async () => {
    const rt = newCodexRuntimeState();
    const warnings: Record<string, unknown>[] = [];
    const ctx = {
      rt,
      log: {
        ...noopLog(),
        warn: (_message: string, data?: Record<string, unknown>) => {
          if (data) warnings.push(data);
        },
      },
    };
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'Authorization: Bearer secret-token, quota exhausted, status=429',
      }),
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events[0]!.data).toMatchObject({
      message: 'Authorization: [REDACTED]',
      errorStatus: 429,
      usageLimit: true,
    });
    expect(JSON.stringify(warnings)).not.toContain('secret-token');
    expect(warnings[0]).toMatchObject({ message: 'Authorization: [REDACTED]' });
  });
  it('willRetry=true transient → one non-terminal progress event', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'transient 502 from upstream' }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
  });

  it('willRetry=true + 401 → push first event', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: true,
        message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
      }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
  });

  it('willRetry=true + Unauthorized + Missing bearer 都命中 isAuthMissing', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'auth: Missing bearer or basic authentication' }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
  });

  // #9836: the shared signal extraction also serves Codex errors before text redaction.
  it('preserves provider 403 when credential redaction consumes its text', async () => {
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(makeParams({ willRetry: false,
      message: 'Authorization: Bearer secret-token, HTTP 403: Forbidden',
    }), q, makeCtx(newCodexRuntimeState()));
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ errorStatus: 403, message: 'Authorization: [REDACTED]' });
  });

  it('preserves Missing bearer classification when Authorization redaction consumes the phrase', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: true,
        message: 'Authorization: Bearer secret-token, Missing bearer',
      }),
      q,
      makeCtx(rt),
    );

    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({
      message: 'Authorization: [REDACTED]',
      errorStatus: 401,
      isTerminal: false,
      willRetry: true,
    });
    expect(JSON.stringify(events)).not.toContain('secret-token');
  });

  it.each(['authentication_error', 'invalid api key'])(
    'preserves %s classification when Authorization redaction consumes the marker',
    async (authMarker) => {
      const rt = newCodexRuntimeState();
      const q = createAsyncQueue<AgentEvent>();
      translateErrorNotification(
        makeParams({
          willRetry: true,
          message: `Authorization: Bearer secret-token, ${authMarker}`,
        }),
        q,
        makeCtx(rt),
      );

      const events = await collect(q);
      expect(events).toHaveLength(1);
      expect(events[0].data).toMatchObject({
        message: 'Authorization: [REDACTED]',
        errorStatus: 401,
        isTerminal: false,
        willRetry: true,
      });
      expect(JSON.stringify(events)).not.toContain('secret-token');
    },
  );

  it('willRetry=true + 401 同 thread+turn 再次触发 → dedupe (no push)', async () => {
    const rt = newCodexRuntimeState();
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    // 第一条: emit
    translateErrorNotification(
      makeParams({ willRetry: true, message: '401 Unauthorized cf-ray:a1' }),
      q,
      ctx,
    );
    // 第二条: 同 thread+turn, cf-ray 不同但 isAuthMissing 命中 → dedupe
    translateErrorNotification(
      makeParams({ willRetry: true, message: '401 Unauthorized cf-ray:b2 different request-id' }),
      q,
      ctx,
    );
    // 第三条: 同上
    translateErrorNotification(
      makeParams({ willRetry: true, message: '401 Unauthorized cf-ray:c3' }),
      q,
      ctx,
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
  });

  it('willRetry=true + 401 不同 turn → key reset, 各 emit 一次', async () => {
    const rt = newCodexRuntimeState();
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: true, message: '401 cf-ray:a', turnId: 'turn-A' }),
      q,
      ctx,
    );
    // 模拟新 turn 开始: codex/index.ts turnStarted handler 会 reset 这个 key。
    rt.lastAuthErrorKey = null;
    translateErrorNotification(
      makeParams({ willRetry: true, message: '401 cf-ray:b', turnId: 'turn-B' }),
      q,
      ctx,
    );
    const events = await collect(q);
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.data)).toEqual([
      expect.objectContaining({ isTerminal: false, willRetry: true }),
      expect.objectContaining({ isTerminal: false, willRetry: true }),
    ]);
  });

  it('willRetry=false 真错误 → 一律 push, 不受 dedupe key 影响', async () => {
    const rt = newCodexRuntimeState();
    // 预置一个 dedupe key (假装上轮 retry 已经触发过)
    rt.lastAuthErrorKey = 't1|turn-a';
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: false, message: '401 final upgrade after 10 retries' }),
      q,
      ctx,
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
    expect(events[0].data).toMatchObject({ isTerminal: true, willRetry: false });
  });

  it('willRetry=false 非 auth 错误 → push', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: false, message: 'rate limit reached' }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: true, willRetry: false });
  });

  it('willRetry=false 模型容量不足 + agent 层接管 → 非终止 + 带重投进度', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const calls: number[] = [];
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'Selected model is at capacity. Please try a different model.',
      }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverOverload: () => {
          calls.push(1);
          return { attempt: 2, maxAttempts: 4 };
        },
      },
    );
    const events = await collect(q);
    expect(calls).toHaveLength(1);
    expect(events).toHaveLength(1);
    // 必须是非终止：终止会让 UI 先收口成失败，用户看到假失败闪烁。
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
    // 原始错误原文保留（renderer 折叠可查），进度以后缀编码。
    expect((events[0].data as { message: string }).message).toBe(
      'Selected model is at capacity. Please try a different model. (auto-retry 2/4)',
    );
  });

  it('过载错误带稳定 reason key，供 renderer 隔 IPC 判定（非终止与终止两条路径）', async () => {
    // renderer 拿不到 codexErrorInfo(跨 IPC 投影只留 message 字符串), 靠这个 key 渲染
    // 本地化重试进度与过载引导。两条路径都必须带, 否则退避窗口内或耗尽后有一边退回
    // 英文原文 —— 也就是本次改动要消除的依赖在 UI 侧原样残留。
    const rt = newCodexRuntimeState();
    const q1 = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'The upstream declined this request.',
        codexErrorInfo: 'serverOverloaded',
      }),
      q1,
      { ...makeCtx(rt), tryTakeOverOverload: () => ({ attempt: 1, maxAttempts: 4 }) },
    );
    const nonTerminal = await collect(q1);
    expect(nonTerminal[0]!.data).toMatchObject({
      reason: 'upstream-overload',
      isTerminal: false,
    });

    // 接管不成立(预算耗尽 / 本 turn 已有产出) → 终止路径, reason 同样要带。
    const q2 = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'The upstream declined this request.',
        codexErrorInfo: 'serverOverloaded',
      }),
      q2,
      { ...makeCtx(rt), tryTakeOverOverload: () => null },
    );
    const terminal = await collect(q2);
    expect(terminal[0]!.data).toMatchObject({
      reason: 'upstream-overload',
      isTerminal: true,
    });
  });

  it('非过载错误不得带过载 reason key', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: false, message: 'tool failed: file not found' }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events[0]!.data).not.toHaveProperty('reason');
  });

  it('Codex 远端 compact 密文 400 保留独立原因并交给 host 换窗', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message:
          'Error running remote compact task: { "type": "error", "error": { "code": "invalid_encrypted_content", "message": "The encrypted content cind...9ln0 could not be verified." } }',
      }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events[0]!.data).toMatchObject({
      reason: 'remote-compact-encrypted-content',
      isTerminal: true,
    });
  });

  it('单独的 invalid_encrypted_content 不冒充超限换窗', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message:
          'Encrypted content could not be decrypted or parsed. code=invalid_encrypted_content',
      }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events[0]!.data).not.toHaveProperty('reason');
  });

  it('上下文超限终止错误带 context-overflow reason(#1429): 原样重试必败, renderer 靠它换恢复动作', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message:
          '400 Bad Request: {"error": {"message": "Your input exceeds the context window of this model.", "code": "context_length_exceeded"}}',
      }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events[0]!.data).toMatchObject({
      reason: 'context-overflow',
      isTerminal: true,
    });
  });

  it.each([
    'unexpected status 400 Bad Request: {"error":{"code":"model_not_found"}}',
    "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
  ])('tells the user to switch models on a definitive Codex error: %s', async message => {
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(makeParams({ willRetry: false, message }), q, makeCtx(newCodexRuntimeState()));
    expect(await collect(q)).toEqual([
      expect.objectContaining({ type: 'error', data: expect.objectContaining({
        message: expect.stringContaining('[MODEL_SELECTION_UNAVAILABLE]'),
        reason: 'model_unavailable', isTerminal: true,
      }) }),
    ]);
  });

  // #11061: real native reconnect errors flatten the denial into additionalDetails.
  // Unit tier: classification must reach the existing actionable model-selection path.
  it.each([
    { message: 'Reconnecting... 1/5', additionalDetails: 'unexpected status 403 Forbidden: user not allowed to access model. This user can only access models=[qwen/synthetic]. Tried to access group/synthetic-model',
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 403 } } },
    { message: 'unexpected status 403 Forbidden: user not allowed to access model' },
    { message: 'HTTP 403: {"error":{"code":"user_model_access_denied"}}' },
    { message: 'Error running remote compact task', additionalDetails: '{"error":{"type":"user_model_access_denied"}}' },
    { message: '{"code":"user_model_access_denied"}' },
  ])('classifies an explicit model permission denial: %j', error => {
    expect(classifyCodexError(error as Parameters<typeof classifyCodexError>[0])).toMatchObject({
      reason: 'model_unavailable', usageLimit: false, isCapacityError: false,
      message: expect.stringContaining('[MODEL_SELECTION_UNAVAILABLE]'),
    });
  });

  it.each([
    { message: 'HTTP 403: Forbidden' },
    { message: 'HTTP 403: {"error":{"code":"model_not_found"}}' },
    { message: 'HTTP 403: {"error":{"metadata":{"code":"user_model_access_denied"}}}' },
    { message: 'user not allowed to access model' },
    { message: 'HTTP 401: user not allowed to access model' },
    { message: 'HTTP 429: user not allowed to access model' },
    { message: 'HTTP 503: user not allowed to access model' },
    { message: 'HTTP 403: authentication_failed user not allowed to access model' },
    { message: 'Reconnecting... 1/5', additionalDetails: '{"error":{"code":"user_model_access_denied"}}', codexErrorInfo: 'unauthorized' },
    { message: 'Reconnecting... 1/5', additionalDetails: 'HTTP 403: user not allowed to access model',
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } } },
  ])('preserves ambiguous, authentication and transient failures: %j', error => {
    expect(classifyCodexError(error as Parameters<typeof classifyCodexError>[0]).reason).not.toBe('model_unavailable');
  });

  // #11484 unit: existing 403 fixtures do not cover JSON nested in gateway messages.
  // Exercise the production classifier, including safe projection and status precedence.
  it('classifies only the nested account-denial envelope and preserves its safe explanation', () => {
    const body = JSON.stringify({ error: { code: '407', message: 'NovaException - ' + JSON.stringify({ error: {
      code: 'ACCOUNT_SHARING_ACCESS_DENIED', message: 'Apply: https://example.invalid/apply',
      privateDetail: 'PRIVATE_RESPONSE',
    } }) } });
    const error = { message: 'Reconnecting... 1/5', additionalDetails: `unexpected status 407: ${body}`,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 407 } } } as const;
    const classified = classifyCodexError(error);
    expect(classified.data).toEqual({ reason: 'account_access_denied', willRetry: false,
      message: JSON.stringify({ error: { code: 'ACCOUNT_SHARING_ACCESS_DENIED', message: 'Apply: https://example.invalid/apply' } }),
    });
    expect(JSON.stringify(classified)).not.toMatch(/PRIVATE_RESPONSE|httpConnectionFailed|Reconnecting/);
    for (const status of [401, 408, 429, 500, 503]) {
      expect(classifyCodexError({ ...error, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: status } } }).reason)
        .not.toBe('account_access_denied');
    }
    for (const message of ['HTTP 407: Proxy Authentication Required', 'HTTP 403: Forbidden',
      'HTTP 407: ACCOUNT_SHARING_ACCESS_DENIED', 'HTTP 407: {"metadata":{"code":"ACCOUNT_SHARING_ACCESS_DENIED"}}']) {
      expect(classifyCodexError({ message }).reason).not.toBe('account_access_denied');
    }
  });

  it('does not interpret a generic HTTP 404 or reconnect notice as an unavailable model', () => {
    expect(classifyCodexError({ message: 'unexpected status 404 Not Found' }).reason).toBeUndefined();
    expect(classifyCodexError({ message: 'Reconnecting... 1/5' }).reason).toBeUndefined();
    expect(classifyCodexError({
      message: '{"error":{"code":"invalid_request","metadata":{"code":"model_not_found"}}}',
    }).reason).toBeUndefined();
  });

  it('keeps structured rate limits and explicit 5xx failures on their existing error paths', () => {
    const modelCode = '{"error":{"code":"model_not_found"}}';
    expect(classifyCodexError({
      message: modelCode,
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
    }).reason).toBeUndefined();
    expect(classifyCodexError({ message: `HTTP/1.1 503: ${modelCode}` }).reason).toBeUndefined();
    expect(classifyCodexError({ message: `unexpected status code 502: ${modelCode}` }).reason).toBeUndefined();
  });

  // #8309 / unit: the native stream wrapper loses its nested 529 diagnosis.
  // Existing capacity tests cover retryable top-level errors, not an exhausted
  // sampling error. Keep its current terminal behavior and omit private details.
  it('preserves exhausted nested 529 overload as a presentation-only reason', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const takeOver = vi.fn(() => ({ attempt: 1, maxAttempts: 4 }));
    const error = {
      message: 'stream disconnected before completion',
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 529 } } as CodexErrorInfo,
      additionalDetails: 'upstream HTTP 529: server_is_overloaded https://private.invalid/?token=secret',
    };
    expect(classifyCodexError(error)).toMatchObject({
      reason: 'UPSTREAM_OVERLOADED', isCapacityError: false, usageLimit: false,
    });
    translateErrorNotification({ threadId: 't1', turnId: 'turn-a', willRetry: false, error }, q, {
      ...makeCtx(newCodexRuntimeState()), tryTakeOverOverload: takeOver,
    });
    const events = await collect(q);
    expect(events).toEqual([expect.objectContaining({ type: 'error', data: {
      message: error.message, codexErrorInfo: 'responseTooManyFailedAttempts',
      reason: 'UPSTREAM_OVERLOADED', isTerminal: true, willRetry: false,
    } })]);
    expect(takeOver).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toMatch(/private|secret|server_is_overloaded/);
  });

  it.each([
    ['Request timed out', 529],
    ['stream disconnected before completion', 503],
    ['stream disconnected before completion', 401],
    ['stream disconnected before completion', 429],
    ['stream disconnected before completion', null],
    ['stream disconnected before completion', '529'],
  ])('does not change existing classification for %s / %s', (message, status) => {
    const classified = classifyCodexError({ message: message as string,
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: status } } as never });
    expect(classified.reason).toBeUndefined();
  });

  it.each([
    'stream disconnected before completion: stream closed before response.completed',
    'The request failed during streaming.',
  ])('classifies Codex stream-interrupt "%s" as upstream-stream-interrupted while preserving reconnect and HTTP 5xx handling', async message => {
    const q = createAsyncQueue<AgentEvent>();
    const error = {
      message,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } as never,
    };
    expect(classifyCodexError(error)).toMatchObject({
      reason: 'upstream-stream-interrupted',
      isCapacityError: false,
      usageLimit: false,
    });
    translateErrorNotification(
      { threadId: 't-sse', turnId: 'turn-sse', willRetry: false, error },
      q,
      makeCtx(newCodexRuntimeState()),
    );
    const events = await collect(q);
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      data: expect.objectContaining({
        message: error.message,
        reason: 'upstream-stream-interrupted',
        isTerminal: true,
        willRetry: false,
      }),
    })]);
    // Reconnecting progress must stay on the live reconnect path, and explicit HTTP 502 stays network-recoverable.
    expect(classifyCodexError({
      message: `Reconnecting... 1/5 (${message})`,
    }).reason).toBeUndefined();
    const with502 = classifyCodexError({
      message: error.message,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } as never,
    });
    expect(with502.errorStatus).toBe(502);
    expect(with502.reason).toBeUndefined();
  });

  // #11032: native gateway status must survive the real notification translator;
  // details may contain credentials/user content and are never forwarded (unit).
  it.each(['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts'] as const)(
    'preserves only the safe gateway status from %s', async tag => {
      const q = createAsyncQueue<AgentEvent>();
      translateErrorNotification({
        threadId: 'thread-1', turnId: 'turn-1', willRetry: true,
        error: { message: 'Reconnecting... 1/5',
          codexErrorInfo: { [tag]: { httpStatusCode: 502 } } as never,
          additionalDetails: 'https://private.invalid/?token=secret PRIVATE_RESPONSE EOF',
        },
      }, q, makeCtx(newCodexRuntimeState()));
      const events = await collect(q);
      expect(events).toEqual([expect.objectContaining({ type: 'error', data: {
        message: 'Reconnecting... 1/5 (HTTP 502)', errorStatus: 502,
        codexErrorInfo: tag, isTerminal: false, willRetry: true,
      } })]);
      expect(JSON.stringify(events)).not.toMatch(/private|secret|PRIVATE_RESPONSE|EOF/);
    },
  );

  it.each([undefined, null, 200, 401, 403, 429, 529, 502.5, '502', NaN])(
    'does not invent gateway diagnostics for an absent or other status: %s', status => {
      const result = classifyCodexError({ message: 'Reconnecting... 1/5',
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: status } } as never,
        additionalDetails: 'HTTP 502 secret body',
      });
      expect(result.data).toEqual({ message: 'Reconnecting... 1/5', codexErrorInfo: 'responseStreamDisconnected' });
    },
  );

  // Production error classification feeds both live errors and turn/completed.
  // Native response.incomplete previously missed existing output-limit guidance.
  // Minimal input: native's exact incomplete message; tier: unit (no IO).
  it('preserves output truncation as output-limit without inventing usage or retrying', async () => {
    const message = 'Incomplete response returned, reason: max_output_tokens';
    const queue = createAsyncQueue<AgentEvent>();
    translateErrorNotification(makeParams({ message, willRetry: false }), queue, makeCtx(newCodexRuntimeState()));
    expect(await collect(queue)).toMatchObject([{ type: 'error', data: {
      message, reason: 'output-limit', isTerminal: true, willRetry: false,
    } }]);
    expect(classifyCodexError({ message }).data).not.toHaveProperty('outputLimit');
    for (const other of ['max_output_tokens is not supported', 'Incomplete response returned, reason: content_filter',
      'stream disconnected before completion', 'You have exceeded your quota']) {
      expect(classifyCodexError({ message: other }).reason).not.toBe('output-limit');
    }
    expect(classifyCodexError({ message, codexErrorInfo: 'contextWindowExceeded' }).reason).toBe('context-overflow');
  });

  it('classifies structured llama.cpp rejections and preserves the measured prompt in Codex errors', () => {
    const error = { type: 'exceed_context_size_error', n_prompt_tokens: 41007, n_ctx: 40960 };
    const raw = JSON.stringify({ error });
    const quoted = JSON.stringify({ error: { ...error, message: 'detail "with quotes", url: {placeholder}' } });
    const wrap = (body: string) => `unexpected status 400 Bad Request: ${body}, url: http://localhost/v1/responses`;
    const nested = JSON.stringify({ error: { code: 'upstream_error', message: raw } });
    for (const message of [raw, wrap(raw), nested, wrap(nested), wrap(quoted)]) {
      const classified = classifyCodexError({ message });
      expect(classified.reason).toBe('context-overflow');
      expect(llamaContextSizeRejection(classified.message)).toEqual({ promptTokens: 41007, contextWindow: 40960 });
    }
    for (const message of [wrap(raw.slice(0, -1)), wrap(JSON.stringify({ request: error })),
      wrap(JSON.stringify({ error: { ...error, type: 'invalid_request_error' } })),
      wrap('unrelated text') + raw]) {
      const classified = classifyCodexError({ message });
      expect(classified.reason).not.toBe('context-overflow');
      expect(llamaContextSizeRejection(classified.message)).toBeUndefined();
    }
  });

  it('classifyCodexError 把 contextWindowExceeded 与 overload 映射成稳定 reason', () => {
    expect(classifyCodexError({
      message: 'window full',
      codexErrorInfo: 'contextWindowExceeded',
    })).toMatchObject({
      reason: 'context-overflow',
      errorInfoTag: 'contextWindowExceeded',
    });
    expect(classifyCodexError({
      message: 'The upstream declined this request.',
      codexErrorInfo: 'serverOverloaded',
    }).reason).toBe('upstream-overload');
    expect(classifyCodexError({
      message: 'stream dropped',
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
    }).errorInfoTag).toBe('responseStreamDisconnected');
    expect(
      classifyCodexError({
        message:
          'Error running remote compact task: { "type": "error", "error": { "code": "invalid_encrypted_content" } }',
      }).reason,
    ).toBe('remote-compact-encrypted-content');
    expect(
      classifyCodexError({
        message: 'Error running remote compact task',
        additionalDetails: 'code=invalid_encrypted_content',
      }).reason,
    ).toBe('remote-compact-encrypted-content');
    expect(
      classifyCodexError({
        message: 'Encrypted content could not be decrypted or parsed. code=invalid_encrypted_content',
      }).reason,
    ).toBeUndefined();
  });

  it('Codex 结构化 contextWindowExceeded tag 不依赖错误文案措辞', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'The request cannot be processed.',
        codexErrorInfo: 'contextWindowExceeded',
      }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events[0]!.data).toMatchObject({
      codexErrorInfo: 'contextWindowExceeded',
      reason: 'context-overflow',
      isTerminal: true,
    });
  });

  it('serverOverloaded tag 优先于文案里的上下文超限信号', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'Your input exceeds the context window of this model.',
        codexErrorInfo: 'serverOverloaded',
      }),
      q,
      { ...makeCtx(rt), tryTakeOverOverload: () => null },
    );
    const events = await collect(q);
    expect(events[0]!.data).toMatchObject({
      codexErrorInfo: 'serverOverloaded',
      reason: 'upstream-overload',
      isTerminal: true,
    });
  });

  it('终态 429 被 agent 接管时透成非终止限流进度且不冒充过载', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'exceeded retry limit, last status: 429 Too Many Requests',
      }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverTerminalRateLimit: () => ({ attempt: 1, maxAttempts: 2 }),
      },
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({
      errorStatus: 429,
      isTerminal: false,
      willRetry: true,
      reason: 'terminal-rate-limit-retry',
    });
    expect((events[0]!.data as { message: string }).message).toContain(
      'rate-limit-retry 1/2',
    );
    expect((events[0]!.data as { message: string }).message).not.toContain('auto-retry');
  });

  it('容量拒绝改了文案措辞时，结构化 tag 仍触发接管重投', async () => {
    // 本用例锁的是这次改动的核心目标: 重投不再依赖 codex 的英文文案。
    // message 故意完全不含 "at capacity" —— 模拟 codex 升级改了措辞。若判定回退到
    // 文案匹配, tryTakeOverOverload 不会被调用, 这里立刻失败。
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const calls: number[] = [];
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'The upstream declined this request.',
        codexErrorInfo: 'serverOverloaded',
      }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverOverload: () => {
          calls.push(1);
          return { attempt: 1, maxAttempts: 4 };
        },
      },
    );
    const events = await collect(q);
    expect(calls).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
    expect((events[0].data as { message: string }).message).toBe(
      'The upstream declined this request. (auto-retry 1/4)',
    );
  });

  it('上游文案带 rate limit exceeded 时仍按容量接管重投,且不再标记 usageLimit', async () => {
    // Kimi 编码端点回的原文: 半句 rate limit exceeded 会让既有信号抽取置 usageLimit,
    // 只归 overloaded 时这轮既不会被接管重投, 还会被续跑判定当成账号用量上限拒掉。
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const calls: number[] = [];
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'rate limit exceeded: The engine is currently overloaded, please try again later',
      }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverOverload: () => {
          calls.push(1);
          return { attempt: 1, maxAttempts: 4 };
        },
      },
    );
    const events = await collect(q);
    expect(calls).toHaveLength(1);
    expect(events[0].data).toMatchObject({
      isTerminal: false,
      willRetry: true,
      reason: 'upstream-overload',
    });
    // 容量问题不是账号用量上限: 这个字段会让续跑与限额自动继续走错分支。
    expect(events[0].data).not.toHaveProperty('usageLimit');
    expect((events[0].data as { message: string }).message).toBe(
      'rate limit exceeded: The engine is currently overloaded, please try again later (auto-retry 1/4)',
    );
  });

  it('classifyCodexError 把 currently overloaded 归容量,不保留 rate limit 信号', () => {
    const classified = classifyCodexError({
      message: 'rate limit exceeded: The engine is currently overloaded, please try again later',
    });
    expect(classified.isCapacityError).toBe(true);
    expect(classified.reason).toBe('upstream-overload');
    expect(classified.usageLimit).toBe(false);
    expect(classified.data).not.toHaveProperty('usageLimit');
  });

  it('结构化 tag 透出到 error data，且不干扰既有 errorStatus 推断', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'Selected model is at capacity.',
        codexErrorInfo: 'serverOverloaded',
      }),
      q,
      { ...makeCtx(rt), tryTakeOverOverload: () => null },
    );
    const events = await collect(q);
    expect(events[0].data).toMatchObject({ codexErrorInfo: 'serverOverloaded' });
    // 容量文案里没有 401/429 信号, 既有推断必须保持不变(不得被新字段带偏)。
    expect(events[0].data).not.toHaveProperty('errorStatus');
    expect(events[0].data).not.toHaveProperty('usageLimit');
  });

  // 测试价值
  // - 生产入口与可观察结果：translateErrorNotification 在 willRetry=true 且携带 serverOverloaded 时首轮显示进行态，记录结构化日志并回调 onCapacityRetry 通知看门狗收紧超时。
  // - Bug／规则依据：Codex 重试首轮若未走 Reconnecting... N/M 文案，旧实现仅丢弃并丢失 codexErrorInfo 日志，导致看门狗退回 120s 死等。
  // - 现有覆盖缺口：相邻用例只验证不走 takeOver 且 UI 静默，未验证结构化日志字段与 onCapacityRetry 通知。
  // - 最小失败输入：willRetry=true、codexErrorInfo='serverOverloaded'、message='Selected model is at capacity.'。
  // - tier：unit；纯内存转译调用，毫秒级完成。
  it('willRetry=true 的容量过载错误首轮显示重试进度并通知 onCapacityRetry 并记录 codexErrorInfo 与 reason', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const warn = vi.fn();
    const onCapacityRetry = vi.fn();
    const ctx = makeCtx(rt);
    translateErrorNotification(
      makeParams({
        willRetry: true,
        message: 'Selected model is at capacity. Please try a different model.',
        codexErrorInfo: 'serverOverloaded',
      }),
      q,
      { ...ctx, log: { ...ctx.log, warn }, onCapacityRetry },
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
    expect(onCapacityRetry).toHaveBeenCalledWith({ turnId: 'turn-a' });
    expect(warn).toHaveBeenCalledWith(
      'codex error (will retry)',
      expect.objectContaining({
        codexErrorInfo: 'serverOverloaded',
        reason: 'upstream-overload',
      }),
    );
  });

  it('对象形态的 codexErrorInfo 取单键作为 tag，且不误判成过载', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const calls: number[] = [];
    translateErrorNotification(
      makeParams({
        willRetry: false,
        message: 'stream disconnected before completion',
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
      }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverOverload: () => {
          calls.push(1);
          return { attempt: 1, maxAttempts: 4 };
        },
      },
    );
    const events = await collect(q);
    // 流断开不是容量拒绝: 不得接管重投(它有自己的重连路径)。
    expect(calls).toHaveLength(0);
    expect(events[0].data).toMatchObject({
      codexErrorInfo: 'responseStreamDisconnected',
      isTerminal: true,
    });
  });

  it('老 daemon 不发 codexErrorInfo 时按文案兜底，行为不变', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const calls: number[] = [];
    translateErrorNotification(
      makeParams({ willRetry: false, message: 'Selected model is at capacity.' }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverOverload: () => {
          calls.push(1);
          return { attempt: 1, maxAttempts: 4 };
        },
      },
    );
    const events = await collect(q);
    expect(calls).toHaveLength(1);
    expect(events[0].data).not.toHaveProperty('codexErrorInfo');
  });

  it('willRetry=false 模型容量不足 + agent 层不接管 → 落回终止错误', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: false, message: 'Selected model is at capacity.' }),
      q,
      // 预算耗尽 / 本 turn 已有产出 / 会话已关时 agent 层返回 null。
      { ...makeCtx(rt), tryTakeOverOverload: () => null },
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: true, willRetry: false });
    // 没接管就不能挂进度后缀，否则 renderer 会把已放弃的错误显示成"正在重试"。
    expect((events[0].data as { message: string }).message).not.toContain('auto-retry');
  });

  it('没有注入接管钩子时容量错误按原终止路径报', async () => {
    // 非 codex/index.ts 的调用方（既有测试、其它宿主）不受本分支影响。
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: false, message: 'Selected model is at capacity.' }),
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: true, willRetry: false });
  });

  it('willRetry=true 的容量错误不走接管（server 自己还在重试）', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    let takeOverCalled = false;
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'Selected model is at capacity.' }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverOverload: () => {
          takeOverCalled = true;
          return { attempt: 1, maxAttempts: 4 };
        },
      },
    );
    const events = await collect(q);
    // 双层重试是反模式：server 说自己会重试时我们绝不插手。
    expect(takeOverCalled).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
  });

  it('非容量类的终止错误不触发接管', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    let takeOverCalled = false;
    translateErrorNotification(
      makeParams({ willRetry: false, message: 'context window exceeded' }),
      q,
      {
        ...makeCtx(rt),
        tryTakeOverOverload: () => {
          takeOverCalled = true;
          return { attempt: 1, maxAttempts: 4 };
        },
      },
    );
    const events = await collect(q);
    expect(takeOverCalled).toBe(false);
    expect(events[0].data).toMatchObject({ isTerminal: true });
  });

  it('newCodexRuntimeState() 初始 lastAuthErrorKey 为 null', () => {
    const rt = newCodexRuntimeState();
    expect(rt.lastAuthErrorKey).toBeNull();
    expect(rt.networkRetryNotice).toBeNull();
  });

  it('willRetry=true Codex 重连进度 → 每一档都透出为非终止状态', async () => {
    const rt = newCodexRuntimeState();
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'Reconnecting... 1/5' }),
      q,
      ctx,
    );
    translateErrorNotification(
      makeParams({
        willRetry: true,
        message: 'Reconnecting... 2/5 (stream disconnected before completion)',
      }),
      q,
      ctx,
    );
    const events = await collect(q);
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.data)).toEqual([
      expect.objectContaining({
        message: 'Reconnecting... 1/5',
        isTerminal: false,
        willRetry: true,
      }),
      expect.objectContaining({
        message: 'Reconnecting... 2/5 (stream disconnected before completion)',
        isTerminal: false,
        willRetry: true,
      }),
    ]);
  });

  it('仅按脱敏后的可见文案识别重连进度', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({
        willRetry: true,
        message: 'Authorization: Bearer secret-token Reconnecting... 1/5',
      }),
      q,
      makeCtx(rt),
    );

    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
    expect(JSON.stringify(events)).not.toContain('secret-token');
    expect((events[0].data as { message: string }).message).not.toContain('1/5');
  });

  it('willRetry=true 网络类错误同一段重试首次透出非终止提示，之后去重', async () => {
    const rt = newCodexRuntimeState();
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    const message =
      'unexpected status 502 Bad Gateway: upstream unreachable: AggregateError, url: http://127.0.0.1:56928/responses';
    // 首次显示重试状态，后续相同通知合并。
    translateErrorNotification(makeParams({ willRetry: true, message }), q, ctx);
    translateErrorNotification(makeParams({ willRetry: true, message }), q, ctx);
    // 第 3、4 次:同 turn 已透出过,防风暴不再发。
    translateErrorNotification(makeParams({ willRetry: true, message }), q, ctx);
    translateErrorNotification(makeParams({ willRetry: true, message }), q, ctx);
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true, message });
  });

  it('willRetry=true 网络类错误跨 turn:turnStarted 重置后可再透出', async () => {
    const rt = newCodexRuntimeState();
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'ECONNREFUSED 127.0.0.1:56928', turnId: 'turn-A' }),
      q,
      ctx,
    );
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'ECONNREFUSED 127.0.0.1:56928', turnId: 'turn-A' }),
      q,
      ctx,
    );
    // 模拟新 turn 开始: codex/index.ts turnStarted handler 重置透出状态。
    rt.networkRetryNotice = null;
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'ECONNREFUSED 127.0.0.1:56928', turnId: 'turn-B' }),
      q,
      ctx,
    );
    translateErrorNotification(
      makeParams({ willRetry: true, message: 'ECONNREFUSED 127.0.0.1:56928', turnId: 'turn-B' }),
      q,
      ctx,
    );
    const events = await collect(q);
    expect(events).toHaveLength(2);
  });

  it('willRetry=true 非网络非 auth 错误 → 首次同样透出一条(issue #677 泛化),之后静默', async () => {
    // #677 之前只透 networkish pattern; 但 "rate limit backing off" / 403 /
    // websocket unreachable 这类持续性重试同样是「daemon 空转」信号, 用户必须
    // 能看到一条非终止提示。终局收口由 TurnRetryTracker 升级负责 (不在这里)。
    const rt = newCodexRuntimeState();
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    for (let i = 0; i < 3; i += 1) {
      translateErrorNotification(
        makeParams({ willRetry: true, message: 'rate limit reached, backing off' }),
        q,
        ctx,
      );
    }
    const events = await collect(q);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
  });

  it('willRetry=true 远端后端不可达文案 (403 / websocket unreachable) → 首次透出提示', async () => {
    // issue #677 的原始断链面: 这两类文案不匹配旧的 networkish pattern,
    // 远端 daemon retry-loop 时 UI 一条事件都收不到。
    const rt = newCodexRuntimeState();
    const ctx = makeCtx(rt);
    const q = createAsyncQueue<AgentEvent>();
    const messages = [
      'unexpected status 403 Forbidden, url: https://chatgpt.com/backend-api/codex/responses',
      'failed to connect to websocket: Network unreachable',
    ];
    for (let round = 0; round < 2; round += 1) {
      for (const message of messages) {
        translateErrorNotification(makeParams({ willRetry: true, message }), q, ctx);
      }
    }
    const events = await collect(q);
    // 同 thread+turn 只透一条 (第 2 次触发时), 与其余重试风暴隔离。
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ isTerminal: false, willRetry: true });
  });
});

describe('translateItemNotification contextCompaction', () => {
  it('preserves the Codex item id as the compact boundary identity', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();

    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'contextCompaction',
          id: 'compact-item-1',
        },
      },
      q,
      makeCtx(rt),
    );

    const events = await collect(q);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'compact_boundary',
        data: expect.objectContaining({ boundaryId: 'compact-item-1' }),
      }),
    ]);
  });
});

describe('translateItemNotification commandExecution output normalization', () => {
  it.each(['declined', 'failed', 'completed'] as const)('keeps empty %s command results truthful and readable', async (status) => {
    const queue = createAsyncQueue<AgentEvent>();
    translateItemNotification('completed', { threadId: 't', turnId: 'turn',
      item: { type: 'commandExecution', id: 'empty', command: 'pwd', status, aggregatedOutput: '' },
    }, queue, makeCtx(newCodexRuntimeState()));
    queue.end();
    const events: AgentEvent[] = [];
    for await (const event of queue) events.push(event);
    const result = events.find(event => event.type === 'tool_result_full')!;
    expect(result.data).toMatchObject({ isError: status !== 'completed',
      fullText: status === 'completed' ? '' : expect.stringMatching(/declined|failed/),
    });
    expect(JSON.stringify(result)).not.toContain('rejected by user');
  });

  it('keeps the raw PowerShell wrapper command and emits a display command for tool_use display', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const rawCommand =
      '"C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.3.0_x64__8wekyb3d8bbwe\\pwsh.exe" -Command \'pnpm --filter @cindy/maker-core build\'';

    translateItemNotification(
      'started',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-wrapper',
          command: rawCommand,
          cwd: 'E:\\xdt-maker',
          status: 'inProgress',
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events[0]).toMatchObject({
      type: 'tool_use',
      data: {
        toolUseId: 'cmd-wrapper',
        toolName: 'exec',
        input: {
          command: rawCommand,
          cwd: 'E:\\xdt-maker',
          displayCommand: 'pnpm --filter @cindy/maker-core build',
        },
      },
    });
  });

  it('keeps escaped quotes inside quoted PowerShell wrapper command arguments', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const rawCommand = '"C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.3.0_x64__8wekyb3d8bbwe\\pwsh.exe" -Command "Write-Output \\"hello world\\""';

    translateItemNotification(
      'started',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-wrapper-escaped-quotes',
          command: rawCommand,
          cwd: 'E:\\xdt-maker',
          status: 'inProgress',
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events[0]).toMatchObject({
      type: 'tool_use',
      data: {
        input: {
          command: rawCommand,
          displayCommand: 'Write-Output "hello world"',
        },
      },
    });
  });

  it('keeps PowerShell backtick-escaped quotes inside quoted wrapper command arguments', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const rawCommand = '"C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.3.0_x64__8wekyb3d8bbwe\\pwsh.exe" -Command "Write-Output `"hello world`""';

    translateItemNotification(
      'started',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-wrapper-backtick-quotes',
          command: rawCommand,
          cwd: 'E:\\xdt-maker',
          status: 'inProgress',
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events[0]).toMatchObject({
      type: 'tool_use',
      data: {
        input: {
          command: rawCommand,
          displayCommand: 'Write-Output "hello world"',
        },
      },
    });
  });

  it('passes commandActions through into the tool_use input verbatim', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const commandActions = [
      { type: 'search', command: 'rg foo src', query: 'foo', path: 'src' },
      { type: 'unknown', command: 'head -5' },
    ];

    translateItemNotification(
      'started',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-actions',
          command: 'rg foo src | head -5',
          cwd: '/repo',
          status: 'inProgress',
          commandActions,
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events[0]).toMatchObject({
      type: 'tool_use',
      data: {
        toolUseId: 'cmd-actions',
        toolName: 'exec',
        input: {
          command: 'rg foo src | head -5',
          cwd: '/repo',
          commandActions,
        },
      },
    });
  });

  it('omits commandActions from the tool_use input when absent or empty', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification(
      'started',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-no-actions',
          command: 'git status',
          cwd: '/repo',
          status: 'inProgress',
          commandActions: [],
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    const input = (events[0] as { data: { input: Record<string, unknown> } }).data.input;
    expect(input).not.toHaveProperty('commandActions');
  });

  it('does not emit a display command when the quoted wrapper command has unsafe trailing text', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const rawCommand = '"C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.3.0_x64__8wekyb3d8bbwe\\pwsh.exe" -Command "Write-Output "hello world""';

    translateItemNotification(
      'started',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-wrapper-unsafe-quotes',
          command: rawCommand,
          cwd: 'E:\\xdt-maker',
          status: 'inProgress',
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect((events[0]?.data as { input?: Record<string, unknown> }).input).toMatchObject({
      command: rawCommand,
      cwd: 'E:\\xdt-maker',
    });
    expect((events[0]?.data as { input?: Record<string, unknown> }).input).not.toHaveProperty('displayCommand');
  });

  it('does not rewrite an explicit bare pwsh command', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification(
      'started',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-pwsh',
          command: "pwsh -Command 'echo hi'",
          cwd: '/tmp/project',
          status: 'inProgress',
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events[0]).toMatchObject({
      type: 'tool_use',
      data: {
        toolUseId: 'cmd-pwsh',
        toolName: 'exec',
        input: {
          command: "pwsh -Command 'echo hi'",
          cwd: '/tmp/project',
        },
      },
    });
    expect((events[0]?.data as { input?: Record<string, unknown> }).input).not.toHaveProperty('displayCommand');
  });

  it('strips terminal control sequences before emitting tool_result_full', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-ansi',
          command: 'Select-String -Pattern codegraph',
          cwd: 'E:\\xdt-maker',
          status: 'completed',
          aggregatedOutput: '\u001B[7mcodegraph\u001B[0m\n\u001B]8;;https://example.com\u0007link\u001B]8;;\u0007',
          exitCode: 0,
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    const full = events.find((event) => event.type === 'tool_result_full');
    expect(full?.data).toMatchObject({
      toolUseId: 'cmd-ansi',
      fullText: 'codegraph\nlink',
      isError: false,
    });
  });

  // #3793:bwrap 沙箱初始化失败(命令从未执行)的 failed exec 追加宿主归因标注;
  // 普通失败不受影响。
  it('annotates a failed exec whose output is pure bwrap init diagnostics', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-sandbox',
          command: 'ls',
          status: 'failed',
          aggregatedOutput: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n',
          exitCode: 1,
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    const full = events.find((event) => event.type === 'tool_result_full');
    const fullText = (full?.data as { fullText?: string }).fullText ?? '';
    expect(fullText).toContain('Failed RTM_NEWADDR');
    expect(fullText).toContain('[Cindy] The Codex command sandbox (bubblewrap) failed to initialize');
    expect(full?.data).toMatchObject({ isError: true });
  });

  it('does not annotate an ordinary failed exec', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'cmd-fail',
          command: 'tsc',
          status: 'failed',
          aggregatedOutput: 'error TS2322: type mismatch\n',
          exitCode: 2,
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    const full = events.find((event) => event.type === 'tool_result_full');
    expect((full?.data as { fullText?: string }).fullText).toBe('error TS2322: type mismatch\n');
  });
});

describe('translateItemNotification collabAgentToolCall', () => {
  it('does not create a Subagent card for a provisional spawn with no child thread', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(newCodexRuntimeState());
    const provisional = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'spawn-before-validation',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-1',
        receiverThreadIds: [],
        prompt: 'Use the configured default model',
        reasoningEffort: 'medium',
        agentsStates: {},
      },
    };

    translateItemNotification('started', provisional, q, ctx);
    translateItemNotification('updated', provisional, q, ctx);

    expect(await collect(q)).toEqual([]);
    expect(ctx.rt.emittedToolUse.has('spawn-before-validation')).toBe(false);
  });

  it('publishes the same provisional spawn once a child receiver appears', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(newCodexRuntimeState());
    const provisional = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'spawn-after-validation',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-1',
        receiverThreadIds: [],
        prompt: 'Use the configured default model',
        reasoningEffort: 'medium',
        agentsStates: {},
      },
    };

    translateItemNotification('started', provisional, q, ctx);
    translateItemNotification(
      'updated',
      {
        ...provisional,
        item: {
          ...provisional.item,
          receiverThreadIds: ['thread-2'],
          model: 'gpt-5.6-terra',
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events.map((event) => event.type)).toEqual(['tool_use', 'agent_task_update']);
    expect(events[0].data).toMatchObject({
      toolUseId: 'spawn-after-validation',
      input: { receiverThreadIds: ['thread-2'], model: 'gpt-5.6-terra' },
    });
    expect(events[1].data).toMatchObject({
      taskId: 'spawn-after-validation',
      status: 'running',
      model: 'gpt-5.6-terra',
      subagentObservation: {
        kind: 'spawn',
        providerRunIds: ['thread-2'],
      },
    });
  });

  it('emits provider-neutral task updates alongside existing tool events', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const started = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'collab-1',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['thread-2'],
        prompt: 'Review the auth flow',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        agentsStates: {},
      },
    };
    const completed = {
      ...started,
      item: {
        ...started.item,
        status: 'completed',
        agentsStates: { 'thread-2': { status: 'done' } },
      },
    };

    translateItemNotification('started', started, q, ctx);
    translateItemNotification('completed', completed, q, ctx);

    const events = await collect(q);
    expect(events.map((event) => event.type)).toEqual([
      'tool_use',
      'agent_task_update',
      'tool_result_full',
      'tool_result',
      'agent_task_update',
    ]);
    expect(events[1].data).toMatchObject({
      provider: 'codex',
      taskId: 'collab-1',
      parentToolUseId: 'collab-1',
      status: 'running',
      title: 'spawnAgent',
      description: 'Review the auth flow',
      receiverThreadIds: ['thread-2'],
      subagentObservation: {
        kind: 'spawn',
        logicalSubagentId: 'collab-1',
        parentToolUseId: 'collab-1',
        providerRunIds: ['thread-2'],
      },
    });
    expect(events[2].data).toMatchObject({
      toolUseId: 'collab-1',
      fullText: 'thread-2: done',
    });
    expect(events[4].data).toMatchObject({
      provider: 'codex',
      status: 'completed',
      summary: 'thread-2: done',
    });
    expect(events[4].data).not.toHaveProperty('subagentObservation');
  });

  it('marks a completed-only spawn as a creation-capable Subagent observation', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(newCodexRuntimeState());
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'collabAgentToolCall',
          id: 'completed-only-spawn',
          tool: 'spawnAgent',
          status: 'completed',
          senderThreadId: 'thread-1',
          receiverThreadIds: ['thread-2'],
          prompt: 'Finish without a started notification',
          agentsStates: { 'thread-2': { status: 'done' } },
        },
      },
      q,
      ctx,
    );

    const events = await collect(q);
    expect(events.map((event) => event.type)).toEqual([
      'tool_use',
      'tool_result_full',
      'tool_result',
      'agent_task_update',
    ]);
    expect(events[3].data).toMatchObject({
      provider: 'codex',
      taskId: 'completed-only-spawn',
      status: 'completed',
      subagentObservation: {
        kind: 'spawn',
        logicalSubagentId: 'completed-only-spawn',
        parentToolUseId: 'completed-only-spawn',
        providerRunIds: ['thread-2'],
      },
    });
  });

  it.each(['wait', 'sendInput', 'resumeAgent', 'closeAgent'])(
    'keeps the %s control call out of the Subagent card pipeline',
    async (tool) => {
      const q = createAsyncQueue<AgentEvent>();
      const ctx = makeCtx(newCodexRuntimeState());
      const base = {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'collabAgentToolCall',
          id: `${tool}-1`,
          tool,
          status: 'inProgress',
          senderThreadId: 'thread-1',
          receiverThreadIds: ['child-a', 'child-b'],
          agentsStates: {},
        },
      };

      translateItemNotification('started', base, q, ctx);
      translateItemNotification('completed', {
        ...base,
        item: { ...base.item, status: 'completed' },
      }, q, ctx);

      const events = await collect(q);
      // 控制调用是普通工具步骤:工具边界照发,但不发 agent_task_update ——
      // 否则每轮 wait 都会长出一张 "Subagent wait" 卡和一条后台任务行。
      expect(events.filter((event) => event.type === 'agent_task_update')).toEqual([]);
      expect(events.map((event) => event.type)).toEqual([
        'tool_use',
        'tool_result_full',
        'tool_result',
      ]);
      expect(events[0].data).toMatchObject({ toolUseId: `${tool}-1`, toolName: `collab:${tool}` });
    },
  );

  it('resolves active subagent names for empty-receiver V2 collab:wait and substitutes names in agentsStates', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    // Spawn two V2 subagents via subAgentActivity(started)
    translateItemNotification('started', {
      threadId: 'root-1',
      turnId: 'turn-1',
      item: {
        type: 'subAgentActivity',
        id: 'spawn-1',
        kind: 'started',
        agentThreadId: '019d8f44-1111-7222-8333-444444444444',
        agentPath: '/root/scout',
      },
    }, q, ctx);
    translateItemNotification('started', {
      threadId: 'root-1',
      turnId: 'turn-1',
      item: {
        type: 'subAgentActivity',
        id: 'spawn-2',
        kind: 'started',
        agentThreadId: '019d8f44-2222-7222-8333-444444444444',
        agentPath: '/root/reviewer',
      },
    }, q, ctx);

    // V2 wait_agent arrives with empty receiverThreadIds and empty agentsStates
    translateItemNotification('started', {
      threadId: 'root-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'wait-1',
        tool: 'wait',
        status: 'inProgress',
        senderThreadId: 'root-1',
        receiverThreadIds: [],
        agentsStates: {},
      },
    }, q, ctx);
    translateItemNotification('completed', {
      threadId: 'root-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'wait-1',
        tool: 'wait',
        status: 'completed',
        senderThreadId: 'root-1',
        receiverThreadIds: [],
        agentsStates: {},
      },
    }, q, ctx);

    // sendInput targeting a known thread resolves name and substitutes it in agentsStates
    translateItemNotification('completed', {
      threadId: 'root-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'send-1',
        tool: 'sendInput',
        status: 'completed',
        senderThreadId: 'root-1',
        receiverThreadIds: ['019d8f44-1111-7222-8333-444444444444'],
        prompt: 'Check edge cases',
        agentsStates: {
          '019d8f44-1111-7222-8333-444444444444': { status: 'done' },
        },
      },
    }, q, ctx);

    const events = await collect(q);
    const waitToolUse = events.find(
      (event) => event.type === 'tool_use' && (event.data as { toolUseId?: string }).toolUseId === 'wait-1',
    );
    expect(waitToolUse?.data).toMatchObject({
      toolName: 'collab:wait',
      input: {
        targets: ['scout', 'reviewer'],
        targetCount: 2,
      },
    });
    const waitResultFull = events.find(
      (event) => event.type === 'tool_result_full' && (event.data as { toolUseId?: string }).toolUseId === 'wait-1',
    );
    expect(waitResultFull?.data).toMatchObject({ fullText: '', isError: false });

    const sendToolUse = events.find(
      (event) => event.type === 'tool_use' && (event.data as { toolUseId?: string }).toolUseId === 'send-1',
    );
    expect(sendToolUse?.data).toMatchObject({
      toolName: 'collab:sendInput',
      input: {
        targets: ['scout'],
        targetCount: 1,
        prompt: 'Check edge cases',
      },
    });
    const sendResultFull = events.find(
      (event) => event.type === 'tool_result_full' && (event.data as { toolUseId?: string }).toolUseId === 'send-1',
    );
    expect(sendResultFull?.data).toMatchObject({ fullText: 'scout: done', isError: false });
  });
});

describe('translateItemNotification subAgentActivity', () => {
  function activityParams(kind: string, id = 'spawn-1', model?: string) {
    return {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'subAgentActivity',
        id,
        kind,
        agentThreadId: 'thread-2',
        agentPath: '/root/survey_startup',
        ...(model ? { model } : {}),
      },
    };
  }

  it('renders a running spawn card for kind=started (0.145 v2 emits no collab item)', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification('started', activityParams('started', 'spawn-1', 'gpt-5.6-terra'), q, ctx);

    const events = await collect(q);
    expect(events.map((event) => event.type)).toEqual([
      'tool_use',
      'tool_result_full',
      'tool_result',
      'agent_task_update',
    ]);
    expect(events[0].data).toMatchObject({
      toolUseId: 'spawn-1',
      toolName: 'collab:spawn',
      input: { name: '/root/survey_startup', agentThreadId: 'thread-2', model: 'gpt-5.6-terra' },
    });
    // fullText 是纯数据(agentPath 原文),本地化句子由 renderer 组装,不持久化英文。
    expect(events[1].data).toMatchObject({
      toolUseId: 'spawn-1',
      fullText: '/root/survey_startup',
      isError: false,
    });
    // tool_result 就地收口(不留悬空工具调用),卡片状态由 update 主导 → 仍显示运行中,
    // 后续 tokens / 工具数 / 终态由子线程通知按同一 taskId 增量刷新。
    expect(events[3].data).toMatchObject({
      provider: 'codex',
      taskId: 'spawn-1',
      parentToolUseId: 'spawn-1',
      status: 'running',
      title: '/root/survey_startup',
      model: 'gpt-5.6-terra',
      receiverThreadIds: ['thread-2'],
      subagentObservation: {
        kind: 'spawn',
        logicalSubagentId: 'spawn-1',
        parentToolUseId: 'spawn-1',
        providerRunIds: ['thread-2'],
      },
    });
  });

  it('dedupes the started/completed phase pair and releases the dedupe entry', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification('started', activityParams('started'), q, ctx);
    translateItemNotification('completed', activityParams('started'), q, ctx);

    const events = await collect(q);
    expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
    // completed 清理去重登记,长会话大量 spawn 不留内存增长(review r3698551514)。
    expect(rt.emittedToolUse.has('spawn-1')).toBe(false);
  });

  it('stays silent for interacted/interrupted kinds', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);

    translateItemNotification('completed', activityParams('interacted', 'act-1'), q, ctx);
    translateItemNotification('completed', activityParams('interrupted', 'act-2'), q, ctx);

    const events = await collect(q);
    expect(events).toEqual([]);
  });
});

describe('translateItemNotification plan', () => {
  it('emits update_plan on started and completed, with result only on completed', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(rt);
    const params = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'plan',
        id: 'plan-1',
        text: '1. Read code\n2. Patch UI\n3. Run tests',
      },
    };

    translateItemNotification('started', params, q, ctx);
    translateItemNotification('completed', params, q, ctx);

    const events = await collect(q);
    expect(events.map((event) => event.type)).toEqual([
      'tool_use',
      'tool_use',
      'tool_result_full',
      'tool_result',
    ]);
    expect(events[0].data).toMatchObject({
      toolUseId: 'plan-1',
      toolName: 'update_plan',
      input: { text: '1. Read code\n2. Patch UI\n3. Run tests' },
    });
    expect(events[1].data).toMatchObject({
      toolUseId: 'plan-1',
      toolName: 'update_plan',
      input: { text: '1. Read code\n2. Patch UI\n3. Run tests' },
    });
    expect(events[2].data).toMatchObject({
      toolUseId: 'plan-1',
      fullText: '1. Read code\n2. Patch UI\n3. Run tests',
      isError: false,
    });
    expect(events[3].data).toMatchObject({
      summary: 'plan updated',
      toolUseIds: ['plan-1'],
    });
  });
});

describe('translatePlanUpdatedNotification', () => {
  it('emits stable update_plan tool_use events for Codex native plan updates', async () => {
    const q = createAsyncQueue<AgentEvent>();

    translatePlanUpdatedNotification(
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        explanation: 'Working through the implementation.',
        plan: [
          { step: 'Read logs', status: 'completed' },
          { step: 'Patch translator', status: 'in_progress' },
          { step: 'Run tests', status: 'pending' },
        ],
      },
      q,
    );
    translatePlanUpdatedNotification(
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        plan: [
          { step: 'Read logs', status: 'completed' },
          { step: 'Patch translator', status: 'completed' },
          { step: 'Run tests', status: 'in_progress' },
        ],
      },
      q,
    );

    const events = await collect(q);
    expect(events).toHaveLength(2);
    expect(events[0].data).toMatchObject({
      toolUseId: 'plan:turn-1',
      toolName: 'update_plan',
      runtimeActivity: 'snapshot',
      input: {
        explanation: 'Working through the implementation.',
        plan: [
          { step: 'Read logs', status: 'completed' },
          { step: 'Patch translator', status: 'in_progress' },
          { step: 'Run tests', status: 'pending' },
        ],
      },
    });
    expect(events[1].data).toMatchObject({
      toolUseId: 'plan:turn-1',
      toolName: 'update_plan',
      runtimeActivity: 'snapshot',
      input: {
        plan: [
          { step: 'Read logs', status: 'completed' },
          { step: 'Patch translator', status: 'completed' },
          { step: 'Run tests', status: 'in_progress' },
        ],
      },
    });
  });
});

describe('extractRolloutUpdatePlanFunctionCallEvent', () => {
  it('extracts Codex rollout response_item function_call update_plan entries', () => {
    const parsed = extractRolloutUpdatePlanFunctionCallEvent(
      {
        timestamp: '2026-06-24T02:44:14.833Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'update_plan',
          arguments: JSON.stringify({
            plan: [
              { step: 'Read logs', status: 'completed' },
              { step: 'Patch fallback', status: 'in_progress' },
            ],
          }),
          call_id: 'call_1',
          internal_chat_message_metadata_passthrough: {
            turn_id: 'turn-1',
          },
        },
      },
      undefined,
      { requireTurnId: true },
    );

    expect(parsed?.callId).toBe('call_1');
    expect(parsed?.turnId).toBe('turn-1');
    expect(parsed?.event).toMatchObject({
      type: 'tool_use',
      source: 'codex',
      data: {
        toolUseId: 'plan:turn-1',
        toolName: 'update_plan',
        runtimeActivity: 'snapshot',
        input: {
          plan: [
            { step: 'Read logs', status: 'completed' },
            { step: 'Patch fallback', status: 'in_progress' },
          ],
        },
      },
    });
  });

  it('requires turn id when requested so old rollout entries without metadata are ignored', () => {
    const parsed = extractRolloutUpdatePlanFunctionCallEvent(
      {
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'update_plan',
          arguments: JSON.stringify({ plan: [{ step: 'Old plan', status: 'pending' }] }),
          call_id: 'call_old',
        },
      },
      undefined,
      { requireTurnId: true },
    );

    expect(parsed).toBeNull();
  });
});

describe('codex internal citation 归一化 (#785)', () => {
  // 测试价值：通过 dedicated delta / completed 生产入口验证每步可见文本与既有全文口径相同。
  // 依据：maker-core-and-agent-behavior §3.2–3.3，增量化不得丢失、错序或改写正文。
  // 缺口：既有引用用例以 updated 全文为主，未覆盖专用流在任意字符边界拆分、两类引用嵌套
  // 与引用剥除后暴露停止串。最小输入包括 ['正文 ', '<|eos|>']，逐尾转换不能吞掉后一段。
  // tier：unit；复用公开全文转换作为每步参考，不复制解析实现，也不以计时阈值判断通过。
  // 实测：pnpm --dir packages/maker-core exec vitest run src/agents/codex/translator.test.ts，0.43 秒。
  it.each([
    ['普通文本', '正文 😀\n第二行。'],
    ['文件路径内引号、转义和花括号', String.raw`前 :codex-file-citation{path="/tmp/a{b}\"c.md" line=2} 后`],
    ['文件路径内嵌引用开头', '前 :codex-file-citation{path="/tmp/:codex-file-citation{a.md"} 后'],
    ['裸花括号畸形后仍有有效引用', '前 :codex-file-citation{oops{ 后 :codex-file-citation{path="a.md"}。'],
    ['删除文件引用后拼成 web 开头', 'a\uE200ci:codex-file-citation{}te\uE202x\uE201b'],
    ['并列文件和 web 引用及截断残尾', '前 :codex-file-citation{path="a.md"} \uE200cite\uE202turn1\uE201 后 \uE200ci'],
    ['正文后停止标记', '正文 <|eos|><|eo 后'],
    ['独立混合停止串', ' \n<|eos|> <|eot_id|>\n'],
    ['仅 web 引用和停止串后恢复正文', '\uE200cite\uE202turn1\uE201<|eos|> 后'],
    ['无 path 引用和停止串后恢复正文', ':codex-file-citation{line=2}<|eos|> 后'],
    ['文件路径内嵌 web 引用', '前 :codex-file-citation{path="a\uE200cite\uE202turn1\uE201b.md"} 后'],
    ['web 引用载荷内嵌文件引用', '前 \uE200cite\uE202:codex-file-citation{path="a.md"}\uE201 后'],
  ])('dedicated delta 任意切分保持全文转换语义：%s', async (_name, raw) => {
    const chunkings = Array.from({ length: raw.length + 1 }, (_, split) => [raw.slice(0, split), raw.slice(split)]);
    chunkings.push(raw.split(''));
    for (const chunks of chunkings) {
      const rt = newCodexRuntimeState();
      const q = createAsyncQueue<AgentEvent>();
      const ctx = makeCtx(rt);
      const expected: string[] = [];
      let accumulated = '';
      let previousLength = 0;
      for (const delta of chunks) {
        translateAgentMessageDelta({ threadId: 't', turnId: 'turn', itemId: 'm', delta }, q, ctx);
        accumulated += delta;
        const visible = stripInternalWebCitations(
          normalizeCodexFileCitations(accumulated.slice(0, stableCitationBoundary(accumulated))),
        );
        const next = visible.slice(previousLength);
        if (next) expected.push(next);
        previousLength = visible.length;
      }
      translateItemNotification('completed', {
        threadId: 't', turnId: 'turn', item: { type: 'agentMessage', id: 'm', text: raw },
      }, q, ctx);
      // Reusing the identity after completed must start with fresh parser context.
      translateAgentMessageDelta({ threadId: 't', turnId: 'next', itemId: 'm', delta: '<|eos|>' }, q, ctx);
      translateAgentMessageDelta({ threadId: 't', turnId: 'next', itemId: 'm', delta: 'answer' }, q, ctx);
      const events = (await collect(q)).filter(event => event.type === 'text');
      expect(events, JSON.stringify(chunks)).toEqual([
        ...expected.map(text => ({ type: 'text', source: 'codex', data: { text, isFinal: false, agentMessageId: 'm' } })),
        { type: 'text', source: 'codex', data: { text: finalizeCodexCitationText(raw), isFinal: true, isFullText: true, agentMessageId: 'm' } },
        { type: 'text', source: 'codex', data: { text: '<|eos|>answer', isFinal: false, agentMessageId: 'm' } },
      ]);
    }
  });

  // Long replies exercise repeated prefix commits, unlike the short split-marker cases above.
  // Unit: verify the actual stream and final calibration retain all 1,000 chunks, without a timing assertion.
  it('preserves a long mixed-citation reply in the delta stream and completed full text', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(newCodexRuntimeState());
    const chunk = `${'文'.repeat(20)}:codex-file-citation{path="src/index.ts" line=10} \uE200cite\uE202turn1\uE201 后\n`;
    const visibleChunk = `${'文'.repeat(20)}\`src/index.ts\`  后\n`;
    for (let i = 0; i < 1_000; i += 1) {
      translateAgentMessageDelta({ threadId: 't', turnId: 'turn', itemId: 'm', delta: chunk }, q, ctx);
    }
    translateItemNotification('completed', {
      threadId: 't', turnId: 'turn', item: { type: 'agentMessage', id: 'm', text: chunk.repeat(1_000) + '完成。' },
    }, q, ctx);
    const events = (await collect(q)).filter(event => event.type === 'text');
    const deltas = events.filter(event => !(event.data as { isFinal: boolean }).isFinal);
    expect(deltas.map(event => (event.data as { text: string }).text).join('')).toBe(visibleChunk.repeat(1_000));
    expect(events.filter(event => (event.data as { isFinal: boolean }).isFinal)).toEqual([
      { type: 'text', source: 'codex', data: {
        text: visibleChunk.repeat(1_000) + '完成。', isFinal: true, isFullText: true, agentMessageId: 'm',
      } },
    ]);
  });

  // The existing divergent snapshot test contains only plain text; this one retains a pending citation
  // across the rejected branch and checks final calibration, not just the internal parser cursor.
  it('keeps a pending citation on the accepted delta branch until completed calibrates a divergent snapshot', async () => {
    const q = createAsyncQueue<AgentEvent>();
    const ctx = makeCtx(newCodexRuntimeState());
    const send = (delta: string) => translateAgentMessageDelta({ threadId: 't', turnId: 'turn', itemId: 'm', delta }, q, ctx);
    send('前 :codex-file-citation{path="delta');
    translateItemNotification('updated', {
      threadId: 't', turnId: 'turn', item: { type: 'agentMessage', id: 'm', text: '前 :codex-file-citation{path="other.md"} 分叉' },
    }, q, ctx);
    // The snapshot differs inside the pending citation, despite sharing the already visible prefix.
    // It must not replace that raw prefix or contaminate the parser's retained tail.
    send('.md"} 后');
    translateItemNotification('completed', {
      threadId: 't', turnId: 'turn', item: { type: 'agentMessage', id: 'm', text: '前 :codex-file-citation{path="final.md"} 最终' },
    }, q, ctx);
    expect((await collect(q)).filter(event => event.type === 'text').map(event => event.data)).toEqual([
      { text: '前 ', isFinal: false, agentMessageId: 'm' },
      { text: '`delta.md` 后', isFinal: false, agentMessageId: 'm' },
      { text: '前 `final.md` 最终', isFinal: true, isFullText: true, agentMessageId: 'm' },
    ]);
  });

  it('normalizeCodexFileCitations 把标记换成行内代码路径,畸形标记整个剥掉', async () => {
    const { normalizeCodexFileCitations } = await import('./translator.js');
    expect(
      normalizeCodexFileCitations(
        '文档已生成::codex-file-citation{path="/tmp/报告.docx" purpose="output"},请查收。',
      ),
    ).toBe('文档已生成:`/tmp/报告.docx`,请查收。');
    expect(normalizeCodexFileCitations('bad :codex-file-citation{purpose="output"} end')).toBe(
      'bad  end',
    );
    expect(normalizeCodexFileCitations('no marker here')).toBe('no marker here');
    // 路径含花括号(引号串内):标记仍完整匹配,不把内部语法漏给用户。
    expect(
      normalizeCodexFileCitations(':codex-file-citation{path="/tmp/a{b}.md" purpose="output"}'),
    ).toBe('`/tmp/a{b}.md`');
    // 路径含反引号:围栏升级为双反引号,code span 不被撑破。
    expect(
      normalizeCodexFileCitations(':codex-file-citation{path="/tmp/a`b.md" purpose="output"}'),
    ).toBe('``/tmp/a`b.md``');
    // 路径以反引号结尾:按 CommonMark 两侧补空格。
    expect(
      normalizeCodexFileCitations(':codex-file-citation{path="/tmp/ab`" purpose="output"}'),
    ).toBe('`` /tmp/ab` ``');
    // 路径含转义引号(\"):解出真实文件名(review 反馈)。
    expect(
      normalizeCodexFileCitations(':codex-file-citation{path="/tmp/a\\"b.md" purpose="output"}'),
    ).toBe('`/tmp/a"b.md`');
    // Windows 原生路径:反斜杠不是转义前缀,原样保留(review 反馈——全量 \(.) 反
    // 转义会把 C:\Users\Ada\out.docx 毁成 C:UsersAdaout.docx)。
    expect(
      normalizeCodexFileCitations(
        ':codex-file-citation{path="C:\\Users\\Ada\\out.docx" purpose="output"}',
      ),
    ).toBe('`C:\\Users\\Ada\\out.docx`');
    // 显式转义的 \\ 仍解为单个反斜杠。
    expect(
      normalizeCodexFileCitations(':codex-file-citation{path="C:\\\\tmp\\\\a.md" purpose="output"}'),
    ).toBe('`C:\\tmp\\a.md`');
    // UNC 原生路径:开头的 \\ 是路径本体(网络共享前缀),不当作转义对(review 反馈)。
    expect(
      normalizeCodexFileCitations(
        ':codex-file-citation{path="\\\\server\\share\\out.docx" purpose="output"}',
      ),
    ).toBe('`\\\\server\\share\\out.docx`');
    // 转义形态的 UNC(\\\\server\\share):按转义对解码,解出恰好两个分隔符(review 反馈)。
    expect(
      normalizeCodexFileCitations(
        ':codex-file-citation{path="\\\\\\\\server\\\\share\\\\out.docx" purpose="output"}',
      ),
    ).toBe('`\\\\server\\share\\out.docx`');
    // 属性名完整边界:display_path 不是 path,畸形标记(无真 path)整个剥掉;
    // 有真 path 时不被前面的 *_path 别名遮蔽(review 反馈)。
    expect(
      normalizeCodexFileCitations(
        'bad :codex-file-citation{display_path="/tmp/preview.docx"} end',
      ),
    ).toBe('bad  end');
    expect(
      normalizeCodexFileCitations(
        ':codex-file-citation{display_path="/tmp/preview.docx" path="/tmp/real.docx"}',
      ),
    ).toBe('`/tmp/real.docx`');
    // 文件名首尾空白保留,不 trim(悄悄改写会指向另一个文件)。
    expect(
      normalizeCodexFileCitations(':codex-file-citation{path="/tmp/ab.md " purpose="output"}'),
    ).toBe('`/tmp/ab.md `');
    // 首尾都是空格:CommonMark 渲染器会对这种 code span 各剥一个空格,补空格垫让
    // 展示串回到真实路径(review 反馈);单侧空格渲染器不剥,不垫。
    expect(
      normalizeCodexFileCitations(':codex-file-citation{path=" ab.md " purpose="output"}'),
    ).toBe('`  ab.md  `');
    // 全空格路径:CommonMark 规定剥空格仅当「首尾是空格且**非全空格**」——全空格
    // code span 原样保留,因此**不垫**才是无损的;垫了反而多出两个永远不被剥的空格。
    expect(normalizeCodexFileCitations(':codex-file-citation{path="   " purpose="output"}')).toBe(
      '`   `',
    );
  });

  it('finalizeCodexCitationText:剥截断残尾 + 归一化,幂等(#785 导入口径)', async () => {
    const { finalizeCodexCitationText } = await import('./translator.js');
    // 截断残尾剥除,与流式 completed 同口径。
    expect(finalizeCodexCitationText('文件在 :codex-file-citation{path="/tmp/x')).toBe('文件在 ');
    // 完整标记归一化。
    expect(
      finalizeCodexCitationText('done :codex-file-citation{path="/a/b.md" purpose="output"}'),
    ).toBe('done `/a/b.md`');
    // 对已归一化文本幂等。
    expect(finalizeCodexCitationText('done `/a/b.md`')).toBe('done `/a/b.md`');
  });

  it('stableCitationBoundary 按住未写完的标记尾巴', async () => {
    const { stableCitationBoundary } = await import('./translator.js');
    expect(stableCitationBoundary('plain text')).toBe('plain text'.length);
    const partialOpen = 'abc :codex-file-citation{path="/x';
    expect(stableCitationBoundary(partialOpen)).toBe(4);
    const partialPrefix = 'abc :codex-fi';
    expect(stableCitationBoundary(partialPrefix)).toBe(4);
    const complete = 'abc :codex-file-citation{path="/x"}';
    expect(stableCitationBoundary(complete)).toBe(complete.length);
    // 引号串内的 } 不是闭合边界:标记未写完仍要按住(review 反馈的花括号路径场景)。
    const braceInQuote = 'abc :codex-file-citation{path="/tmp/a{b}';
    expect(stableCitationBoundary(braceInQuote)).toBe(4);
    const braceComplete = 'abc :codex-file-citation{path="/tmp/a{b}.md"}';
    expect(stableCitationBoundary(braceComplete)).toBe(braceComplete.length);
    expect(stableCitationBoundary('<|eo')).toBe(0);
    expect(stableCitationBoundary('<')).toBe(0);
    expect(stableCitationBoundary('  <|eos|>')).toBe(0);
    expect(stableCitationBoundary('<|eos|><|eos|>')).toBe(0);
    expect(stableCitationBoundary('The token is <|eos|>')).toBe('The token is <|eos|>'.length);
  });

  it('agentMessage 流式按住独立停止符前缀,completed 后不留下可见泄漏', async () => {
    const { newCodexRuntimeState } = await import('./translator.js');
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const push = (phase: 'started' | 'updated' | 'completed', text: string): void => {
      translateItemNotification(
        phase,
        {
          threadId: 'thread-stop-token',
          turnId: 'turn-stop-token',
          item: { type: 'agentMessage', id: 'msg-stop-token', text },
        },
        q,
        makeCtx(rt),
      );
    };

    push('started', '<|eo');
    push('updated', '<|eos|>');
    push('completed', '<|eos|>');

    const events = await collect(q);
    const deltas = events
      .filter((event) => event.type === 'text' && !(event.data as { isFinal: boolean }).isFinal)
      .map((event) => (event.data as { text: string }).text);
    expect(deltas.join('')).toBe('');
    const final = events.find(
      (event) => event.type === 'text' && (event.data as { isFinal: boolean }).isFinal,
    );
    expect((final?.data as { text: string } | undefined)?.text).toBe('');
  });

  it('finalizeCodexCitationText keeps a completed incomplete prefix as real text', async () => {
    const { finalizeCodexCitationText } = await import('./translator.js');
    expect(finalizeCodexCitationText('<')).toBe('<');
    expect(finalizeCodexCitationText('<|eo')).toBe('<|eo');
    expect(finalizeCodexCitationText('<|eos|>')).toBe('');
    expect(finalizeCodexCitationText('<|eos|><|eos|>')).toBe('');
  });

  it('Web Search 引用标记被剥离,普通 cite 文本与相邻标点不变', async () => {
    const { finalizeCodexCitationText } = await import('./translator.js');
    const one = '\uE200cite\uE202turn17search1\uE201';
    const many = '\uE200cite\uE202turn17search1\uE202turn17search2\uE201';
    expect(finalizeCodexCitationText(`结论。${one}`)).toBe('结论。');
    expect(finalizeCodexCitationText(`A ${one}；B ${many}。`)).toBe('A ；B 。');
    expect(finalizeCodexCitationText('Please cite the source.')).toBe('Please cite the source.');
  });

  it('Web Search 引用跨 update 到达时不进入 delta,completed 截断残尾也不泄漏', async () => {
    const { newCodexRuntimeState } = await import('./translator.js');
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const push = (phase: 'started' | 'updated' | 'completed', text: string): void => {
      translateItemNotification(
        phase,
        {
          threadId: 'thread-web-citation',
          turnId: 'turn-web-citation',
          item: { type: 'agentMessage', id: 'msg-web-citation', text },
        },
        q,
        makeCtx(rt),
      );
    };

    push('started', '结论。');
    push('updated', '结论。 \uE200ci');
    push('updated', '结论。 \uE200cite\uE202turn17search1');
    push('updated', '结论。 \uE200cite\uE202turn17search1\uE201 后续');
    push('completed', '结论。 \uE200cite\uE202turn17search1\uE201 后续。\uE200cite\uE202turn18sea');

    const events = await collect(q);
    const deltas = events
      .filter((event) => event.type === 'text' && !(event.data as { isFinal: boolean }).isFinal)
      .map((event) => (event.data as { text: string }).text);
    expect(deltas.join('')).toBe('结论。  后续');
    expect(deltas.join('')).not.toContain('\uE200');
    const final = events.find(
      (event) => event.type === 'text' && (event.data as { isFinal: boolean }).isFinal,
    );
    expect((final?.data as { text: string }).text).toBe('结论。  后续。');
  });

  it('路径本身含标记开头字面量:完整标记结构化消费,不被误认成新的未闭合开头', async () => {
    const { normalizeCodexFileCitations, stableCitationBoundary } = await import('./translator.js');
    // macOS/POSIX 文件名允许 `:` 与 `{`——路径里可以出现完整的 OPEN 字面量。
    // 按「最后一个裸字面量」定位会从路径中间起扫、引号状态错位,把完整标记判成
    // 未完成(review 反馈);结构化扫描把完整标记整体跳过。
    const marker =
      ':codex-file-citation{path="/tmp/a:codex-file-citation{b.md" purpose="output"}';
    expect(stableCitationBoundary(`abc ${marker}`)).toBe(`abc ${marker}`.length);
    expect(normalizeCodexFileCitations(`abc ${marker}`)).toBe(
      'abc `/tmp/a:codex-file-citation{b.md`',
    );
    // 完整标记之后的真实截断尾巴仍要按住,且按住点在外层标记的真实开头。
    const tail = ' 然后 :codex-file-citation{path="/x';
    expect(stableCitationBoundary(`abc ${marker}${tail}`)).toBe(`abc ${marker} 然后 `.length);
  });

  it('completed:路径含 OPEN 字面量的完整标记不再被误剥,只剥真实截断尾巴', async () => {
    const { newCodexRuntimeState } = await import('./translator.js');
    const marker =
      ':codex-file-citation{path="/tmp/a:codex-file-citation{b.md" purpose="output"}';
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'agentMessage',
          id: 'msg-embed',
          text: `保存到 ${marker} 之后 :codex-file-citation{path="/x`,
        },
      },
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect((events[0].data as { text: string }).text).toBe(
      '保存到 `/tmp/a:codex-file-citation{b.md` 之后 ',
    );
  });

  it('裸 { 的畸形标记原样透出:不按住流式边界,也不吞它后面的正文', async () => {
    const { stableCitationBoundary } = await import('./translator.js');
    // 属性区出现裸 { 后正则永不匹配,追加文本也救不回来——不是「尚未写完」,按住
    // 或剥除都会误吞后续正文,原样透出交给用户可见性兜底。
    const poisoned = 'abc :codex-file-citation{oops{ 后面是正文';
    expect(stableCitationBoundary(poisoned)).toBe(poisoned.length);
  });

  it('agentMessage 流式:标记跨 update 分段到达,delta 流与 final 全文一致且无内部语法', async () => {
    const { newCodexRuntimeState } = await import('./translator.js');
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const push = (phase: 'started' | 'updated' | 'completed', text: string): void => {
      translateItemNotification(
        phase,
        {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { type: 'agentMessage', id: 'msg-1', text },
        },
        q,
        makeCtx(rt),
      );
    };
    push('started', '文件已保存:');
    push('updated', '文件已保存::codex-file-cit');
    push('updated', '文件已保存::codex-file-citation{path="/tmp/out');
    push('updated', '文件已保存::codex-file-citation{path="/tmp/out.docx" purpose="output"} 完成');
    push('completed', '文件已保存::codex-file-citation{path="/tmp/out.docx" purpose="output"} 完成。');

    const events = await collect(q);
    const finalText = '文件已保存:`/tmp/out.docx` 完成。';
    const deltas = events
      .filter((e) => e.type === 'text' && (e.data as { isFinal: boolean }).isFinal === false)
      .map((e) => (e.data as { text: string }).text);
    // 既有契约:completed 只出 final、不补 delta——completed 才首次出现的「。」不进
    // delta 流,由 final 全文兜底。delta 累积必须是 final 的前缀且不含内部语法。
    expect(deltas.join('')).toBe('文件已保存:`/tmp/out.docx` 完成');
    expect(finalText.startsWith(deltas.join(''))).toBe(true);
    const finals = events.filter(
      (e) => e.type === 'text' && (e.data as { isFinal: boolean }).isFinal === true,
    );
    expect(finals).toHaveLength(1);
    expect((finals[0].data as { text: string }).text).toBe(finalText);
    for (const d of deltas) expect(d).not.toContain(':codex-file-citation{');
  });

  it('completed 文本截断在标记中间:确定的未完成标记从 final 剥掉,疑似前缀保留', async () => {
    const { newCodexRuntimeState } = await import('./translator.js');
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'agentMessage',
          id: 'msg-cut',
          text: '文件在 :codex-file-citation{path="/tmp/x',
        },
      },
      q,
      makeCtx(rt),
    );
    const rt2 = newCodexRuntimeState();
    const q2 = createAsyncQueue<AgentEvent>();
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-prefix', text: '正文以 :codex 结尾' },
      },
      q2,
      makeCtx(rt2),
    );
    const events = await collect(q);
    expect((events[0].data as { text: string }).text).toBe('文件在 ');
    const events2 = await collect(q2);
    expect((events2[0].data as { text: string }).text).toBe('正文以 :codex 结尾');
  });

  it('agentMessage 非流式(直接 completed):final 文本已归一化', async () => {
    const { newCodexRuntimeState } = await import('./translator.js');
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    translateItemNotification(
      'completed',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'agentMessage',
          id: 'msg-2',
          text: 'done :codex-file-citation{path="/a/b.md" purpose="output"}',
        },
      },
      q,
      makeCtx(rt),
    );
    const events = await collect(q);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'text',
        data: { text: 'done `/a/b.md`', isFinal: true, isFullText: true, agentMessageId: 'msg-2' },
      }),
    ]);
  });
});


it('carries the provider final phase from item start onto the first delta', async () => {
  const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
  translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item: { type: 'agentMessage', id: 'final', text: '', phase: 'final_answer' } }, q, ctx);
  translateAgentMessageDelta({ threadId: 'thread', turnId: 'turn', itemId: 'final', delta: 'Visible now' }, q, ctx);
  expect(await collect(q)).toContainEqual({ type: 'text', source: 'codex', data: { text: 'Visible now', isFinal: false, agentMessageId: 'final', phase: 'final_answer' } });
});

it('counts the streamed answer while it arrives and stops the clock while a command runs', () => {
  vi.useFakeTimers();
  try {
    const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
    vi.setSystemTime(1_000);
    beginCodexGenerationTurn(rt, 'turn', 1_000);
    // Hidden reasoning: time the model spends, with nothing to count until usage arrives.
    translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item: { type: 'reasoning', id: 'r1', summary: [], content: [] } }, q, ctx);
    vi.setSystemTime(1_500);
    expect(rt.tokenSpeed.snapshot()).toBeUndefined();
    translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item: { type: 'agentMessage', id: 'm1', text: '' } }, q, ctx);
    vi.setSystemTime(2_000);
    translateAgentMessageDelta({ threadId: 'thread', turnId: 'turn', itemId: 'm1', delta: 'one two three four' }, q, ctx);
    expect(rt.tokenSpeed.snapshot()).toMatchObject({ streaming: true, tokens: 4 });
    translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item: { type: 'commandExecution', id: 'c1', command: 'ls' } }, q, ctx);
    vi.setSystemTime(9_500);
    // The command is still running: its time is not generation time.
    expect(rt.generationDurationMs).toBe(1_000);
    settleCodexSpeedUsage(rt, { outputTokens: 20, reasoningOutputTokens: 8 });
    rt.tokenSpeed.stop();
    // The response's real 20 tokens over the second between its first item and the command.
    expect(rt.tokenSpeed.snapshot()).toMatchObject({ streaming: false, tokens: 20, elapsedMs: 1_000, average: 20 });
  } finally {
    vi.useRealTimers();
  }
});

// 生产入口：settleCodexSpeedUsage → 测速器的 snapshot().request 与 trace()（随轮末 usage 落到消息上）。
// 规则依据：每次模型请求的推理 token 要能在速度图上逐次看到；「上报 0」是事实（没推理就回答），
// 不能与未上报混为一谈；长轮次的轨迹必须限长，否则每条消息的用量明细随请求数无限增长。unit。
it('marks each finished request with its reasoning tokens and keeps a bounded turn trace', () => {
  vi.useFakeTimers();
  try {
    const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
    vi.setSystemTime(0);
    beginCodexGenerationTurn(rt, 'turn', 0);
    expect(rt.tokenSpeed.trace()).toBeUndefined();
    const request = (n: number, reasoningOutputTokens?: number) => {
      const startedAt = Date.now();
      translateItemNotification('started', { threadId: 't', turnId: 'turn', item: { type: 'agentMessage', id: `m${n}`, text: '' } }, q, ctx);
      vi.setSystemTime(startedAt + 2_000);
      translateAgentMessageDelta({ threadId: 't', turnId: 'turn', itemId: `m${n}`, delta: 'w '.repeat(100) }, q, ctx);
      // Reasoning is part of the output: 1,000 tokens leave room for the 516 below.
      settleCodexSpeedUsage(rt, { outputTokens: 1_000, ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }) });
      vi.setSystemTime(startedAt + 3_000);
    };
    request(1, 516);
    expect(rt.tokenSpeed.snapshot()?.request).toMatchObject({ index: 1, thinkingTokens: 516 });
    request(2, 0);
    expect(rt.tokenSpeed.snapshot()?.request).toMatchObject({ index: 2, thinkingTokens: 0 });
    request(3);
    expect(rt.tokenSpeed.snapshot()?.request).toEqual({ index: 3, atMs: expect.any(Number), outputTokens: 1_000 });
    expect(rt.tokenSpeed.trace()).toMatchObject({
      requests: 3,
      marks: [[expect.any(Number), 516, 1], [expect.any(Number), 0, 1], [expect.any(Number), -1, 1]],
      // The third request reported no split: its output stays out of what the reasoning is a share of.
      reportedOutputTokens: 2_000,
    });
    for (let n = 4; n <= 140; n += 1) request(n, 10);
    const trace = rt.tokenSpeed.trace()!;
    expect(trace.requests).toBe(140);
    expect(trace.marks.length).toBeLessThanOrEqual(48);
    expect(trace.speed.length).toBeLessThanOrEqual(48);
    // Merging loses no request and no reasoning.
    expect(trace.marks.reduce((sum, mark) => sum + mark[2], 0)).toBe(140);
    expect(trace.marks.reduce((sum, mark) => sum + Math.max(0, mark[1]), 0)).toBe(516 + 137 * 10);
    expect(trace.reportedOutputTokens).toBe(139 * 1_000);
    // Regression #11543: an absent view must recover the entire turn, and compacting
    // a long trace must leave marks near its beginning instead of shifting them right.
    expect(rt.tokenSpeed.snapshot()?.trace).toEqual(trace);
    expect(trace.marks[0][0]).toBeLessThan(trace.durationMs / 28);

    expect(trace.marks.map((mark) => mark[0])).toEqual([...trace.marks.map((mark) => mark[0])].sort((a, b) => a - b));
  } finally {
    vi.useRealTimers();
  }
});

// Regression: imageView was discarded by the host; now a paired process step. Unit.
it('projects imageView once and retains mixed MCP media', async () => {
  const q = createAsyncQueue<AgentEvent>();
  const ctx = makeCtx(newCodexRuntimeState());
  const viewed = { threadId: 't', turnId: 'turn', item: { type: 'imageView', id: 'view', path: '/tmp/preview.png' } };
  translateItemNotification('started', viewed, q, ctx);
  translateItemNotification('completed', viewed, q, ctx);
  translateItemNotification('completed', { threadId: 't', turnId: 'turn', item: {
    type: 'mcpToolCall', id: 'mcp', server: 'preview', tool: 'capture', status: 'completed',
    result: { content: [{ type: 'text', text: 'captured' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }] },
  } }, q, ctx);
  q.end(); const events: AgentEvent[] = []; for await (const e of q) events.push(e);
  expect(events.filter(e => e.type === 'tool_use')).toHaveLength(1);
  expect(events.filter(e => e.type === 'tool_result_full').map(e => e.data)).toEqual([
    { toolUseId: 'view', fullText: '/tmp/preview.png', processMedia: [{ kind: 'image', path: '/tmp/preview.png' }] },
    { toolUseId: 'mcp', fullText: 'captured', isError: false,
      processMedia: [{ kind: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }] },
  ]);
});

// Recorded Codex turns (scripts/token-speed-replay.ts). The speed used to divide each
// response's output by its model time, wait for the first byte included, and to appear only
// once a response had finished: 38.8 tok/s after a 30s answer that streamed at 63, and
// 26 tok/s for a turn of tool calls whose answer streamed at 114. Unit tier, through the
// translator entry points the agent calls; the smallest failing input is one streamed answer.
it.each([
  ['a long streamed answer', recordedAnswer as RecordedCodexStream, 42, 44],
  ['a loop of tool calls', recordedToolLoop as RecordedCodexStream, 32, 50],
])('times %s from its first byte and reads its speed while it streams', (_name, recorded, slowest, fastest) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
    let realOutput = 0;
    const readings: number[] = [];
    for (const { t, msg } of expandCodexStream(recorded)) {
      // Advance rather than jump: the suspend heartbeat has to see time pass.
      vi.advanceTimersByTime(Math.max(0, t - Date.now()));
      const params = msg.params as never;
      if (msg.method === 'turn/started') beginCodexGenerationTurn(rt, 'recorded-turn', t);
      else if (msg.method === 'item/started') translateItemNotification('started', params, q, ctx);
      else if (msg.method === 'item/completed') translateItemNotification('completed', params, q, ctx);
      else if (msg.method === 'item/agentMessage/delta') {
        translateAgentMessageDelta(params, q, ctx);
        const shown = codexSpeedSnapshot(rt);
        if (shown?.streaming && shown.rate > 0) readings.push(shown.rate);
      } else if (msg.method === 'thread/tokenUsage/updated') {
        const last = (msg.params as { tokenUsage: { last: { outputTokens: number; reasoningOutputTokens: number } } }).tokenUsage.last;
        realOutput += last.outputTokens;
        settleCodexSpeedUsage(rt, last);
      } else if (msg.method === 'turn/completed') {
        finalizeCodexGenerationTurn(rt, 'recorded-turn');
        rt.tokenSpeed.stop();
      }
    }
    const final = codexSpeedSnapshot(rt);
    expect(final).toMatchObject({ streaming: false, tokens: realOutput });
    // The tool-loop fixture ends its first text item at 3788 ms, long before
    // the tool start. Only the final request clears the one-second measurement floor.
    if (recorded === recordedToolLoop) expect(final?.measurement?.average).toBeCloseTo(367_000 / 7_510, 1);
    expect(final!.average).toBeGreaterThan(slowest);
    expect(final!.average).toBeLessThan(fastest);
    // The answer is read while it streams, at the pace it streams.
    expect(readings.length).toBeGreaterThan(0);
    expect(Math.min(...readings)).toBeGreaterThan(40);
    // The recorded answer itself speeds up to about 150 words a second near its end.
    expect(Math.max(...readings)).toBeLessThan(170);
  } finally {
    vi.useRealTimers();
  }
});

// Recorded Codex turn with each response's end and the provider's own generation time
// (scripts/token-speed-capture.ts). Before, the six responses that were only a tool call
// streamed nothing and got no reading: the panel showed one value when the turn ended, and
// the answer released at once behind its reasoning summary read up to five times its real
// speed. Unit tier, through the translator entry points the agent calls; the smallest
// failing input is one tool call that streams nothing, then its timing and usage.
it.each([
  ['tool calls, then an answer', recordedToolCallsTimed as RecordedCodexStream, 9],
  ['tool calls, then an answer held behind its summary', recordedHeldAnswerTimed as RecordedCodexStream, 7],
])('reads every response of %s at the speed the provider reports, held-back output aside', (_name, recorded, responses) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
    const provider: number[] = [];
    const settled: number[] = [];
    const live: number[] = [];
    let previousTotal = 0;
    for (const { t, msg } of expandCodexStream(recorded)) {
      vi.advanceTimersByTime(Math.max(0, t - Date.now()));
      const params = msg.params as never;
      if (msg.method === 'turn/started') beginCodexGenerationTurn(rt, 'recorded-turn', t);
      else if (msg.method === 'item/started') translateItemNotification('started', params, q, ctx);
      else if (msg.method === 'item/completed') translateItemNotification('completed', params, q, ctx);
      else if (msg.method === 'item/agentMessage/delta') {
        translateAgentMessageDelta(params, q, ctx);
        const latest = codexSpeedSnapshot(rt)?.measurement?.latest;
        if (latest?.kind === 'stream') live.push(latest.rate);
      } else if (msg.method === 'item/reasoning/summaryTextDelta') translateReasoningSummaryTextDelta(params, q, ctx);
      else if (msg.method === 'turn/moderationMetadata') noteCodexResponseEnded(rt, 'recorded-turn');
      else if (msg.method === 'cindy/response/timing') {
        const { sampledTokensTotal, samplingMs } = msg.params as { sampledTokensTotal: number; samplingMs: number };
        provider.push(((sampledTokensTotal - previousTotal) * 1_000) / samplingMs);
        previousTotal = sampledTokensTotal;
        noteCodexResponseTiming(rt, { turnId: 'recorded-turn', sampledTokensTotal, samplingMs });
      } else if (msg.method === 'thread/tokenUsage/updated') {
        settleCodexSpeedUsage(rt, (msg.params as { tokenUsage: { last: { outputTokens: number; reasoningOutputTokens: number } } }).tokenUsage.last);
        const latest = codexSpeedSnapshot(rt)?.measurement?.latest;
        if (latest?.kind === 'request') settled.push(latest.rate);
      } else if (msg.method === 'turn/completed') {
        finalizeCodexGenerationTurn(rt, 'recorded-turn');
        rt.tokenSpeed.stop();
      }
    }
    expect(provider).toHaveLength(responses);
    expect(settled.map((rate) => Math.round(rate))).toEqual(provider.map((rate) => Math.round(rate)));
    // The whole turn: the provider's sampled tokens over its sampling time.
    const timings = recorded.events.filter((event) => event[1] === 's') as Array<[number, 's', number, number]>;
    expect(codexSpeedSnapshot(rt)?.measurement?.average)
      .toBeCloseTo((timings.at(-1)![2] * 1_000) / timings.reduce((sum, event) => sum + event[3], 0), 0);
    // Hundreds of words can arrive within 100 ms when a summary ends; the answer then streams
    // near its real speed. A window that took in the release read up to 5.7 times that (276 tok/s).
    expect(live.length).toBeGreaterThan(0);
    expect(Math.max(...live)).toBeLessThan(provider.at(-1)! * 1.8);
  } finally {
    vi.useRealTimers();
  }
});

// A response's timing can reach Cindy after its usage (stderr and stdout are separate
// pipes): it must still replace what the client measured. Unit tier, translator entry points.
it('applies a provider generation time that arrives after the usage it belongs to', () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(0);
    const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
    const ids = { threadId: 't', turnId: 'turn' };
    beginCodexGenerationTurn(rt, 'turn', 0);
    vi.setSystemTime(2_000);
    noteCodexResponseEnded(rt, 'turn');
    translateItemNotification('started', { ...ids, item: { type: 'commandExecution', id: 'c', command: 'ls' } }, q, ctx);
    vi.setSystemTime(2_100);
    translateItemNotification('completed', { ...ids, item: { type: 'commandExecution', id: 'c', command: 'ls', status: 'completed' } }, q, ctx);
    settleCodexSpeedUsage(rt, { outputTokens: 120, reasoningOutputTokens: 0 });
    // A tool call that streamed nothing has no speed the client could measure.
    expect(codexSpeedSnapshot(rt)?.measurement?.latest).toBeNull();
    vi.setSystemTime(2_120);
    expect(noteCodexResponseTiming(rt, { turnId: 'turn', sampledTokensTotal: 120, samplingMs: 1_500 })).toBe(true);
    expect(codexSpeedSnapshot(rt)).toMatchObject({
      elapsedMs: 1_500,
      average: 80,
      measurement: { average: 80, latest: { kind: 'request', rate: 80, atMs: 1_500 } },
      request: { atMs: 1_500 },
      trace: { durationMs: 1_500, marks: [[1_500, 0, 1]], speed: [[1_500, 80]] },
    });
    // A timing for a response that is not the newest settled one changes nothing.
    expect(noteCodexResponseTiming(rt, { turnId: 'turn', sampledTokensTotal: 120, samplingMs: 1_000 })).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

// Unit via the real replay driver: a streamed request gets a client reading before its
// provider timing corrects it. The next request's counter resets and it has no own reading
// until its timing arrives. Coverage and the speed comparison must include each request once.
it('replays one reading per request even when provider timing is late and its total resets', () => {
  const ids = { threadId: 't', turnId: 'turn' };
  const line = (t: number, method: string, params: object = {}): CaptureLine =>
    ({ t, msg: { method, params: { ...ids, ...params } } });
  const item = { type: 'agentMessage', id: 'reply', text: '' };
  const usage = (t: number, outputTokens: number) =>
    line(t, 'thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens } } });
  const timing = (t: number, sampledTokensTotal: number, samplingMs: number) =>
    line(t, 'cindy/response/timing', { sampledTokensTotal, samplingMs });
  const result = replay([
    line(0, 'turn/started'),
    line(0, 'item/started', { item }),
    line(500, 'item/agentMessage/delta', { itemId: item.id, delta: 'word '.repeat(40) }),
    line(1_100, 'item/agentMessage/delta', { itemId: item.id, delta: 'word '.repeat(50) }),
    line(2_000, 'turn/moderationMetadata'),
    usage(2_000, 90),
    timing(2_020, 90, 2_500),
    line(4_000, 'turn/moderationMetadata'),
    usage(4_000, 60),
    timing(4_020, 60, 2_500),
    line(4_100, 'turn/completed'),
  ]);
  expect(result.requestReadings).toBe(2);
  expect(result.vsServer).toEqual([1, 1]);
  // The replaced client reading (45 tok/s) also stops contributing to the panel peak.
  expect(result.peak).toBe(36);
});

// Seen in a real Codex turn on this Mac: the provider's running total started again from a
// small number mid-turn, and every later response lost its reading when timings were matched
// by running total. Unit tier, translator entry points; smallest input: two tool calls whose
// totals go 90 then 60.
it('keeps matching provider timings after their running total starts again', () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(0);
    const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
    const ids = { threadId: 't', turnId: 'turn' };
    beginCodexGenerationTurn(rt, 'turn', 0);
    const toolCall = (id: string, at: number, total: number, samplingMs: number, outputTokens: number) => {
      vi.setSystemTime(at);
      noteCodexResponseEnded(rt, 'turn');
      noteCodexResponseTiming(rt, { turnId: 'turn', sampledTokensTotal: total, samplingMs });
      translateItemNotification('started', { ...ids, item: { type: 'commandExecution', id, command: 'ls' } }, q, ctx);
      vi.setSystemTime(at + 100);
      translateItemNotification('completed', { ...ids, item: { type: 'commandExecution', id, command: 'ls', status: 'completed' } }, q, ctx);
      settleCodexSpeedUsage(rt, { outputTokens, reasoningOutputTokens: 0 });
      return codexSpeedSnapshot(rt)?.measurement?.latest?.rate;
    };
    expect(toolCall('a', 2_000, 90, 900, 90)).toBeCloseTo(100, 5);
    expect(toolCall('b', 4_000, 60, 1_200, 60)).toBeCloseTo(50, 5);
  } finally {
    vi.useRealTimers();
  }
});

// Review of the speed meter (PR 9597): output that streams while a tool owns the turn, and
// waits for the user, used to leak into the next response's speed. Unit tier, translator entry points.
describe('codex speed around unpaired output and human waits', () => {
  const answer = (rt: CodexRuntimeState, q: ReturnType<typeof createAsyncQueue<AgentEvent>>, ctx: ReturnType<typeof makeCtx>, id: string, from: number, words: number, perDelta = 5) => {
    translateItemNotification('started', { threadId: 't', turnId: 'turn', item: { type: 'agentMessage', id, text: '' } }, q, ctx);
    for (let at = from + 100; at <= from + 100 * (words / perDelta); at += 100) {
      vi.setSystemTime(at);
      translateAgentMessageDelta({ threadId: 't', turnId: 'turn', itemId: id, delta: 'w '.repeat(perDelta) }, q, ctx);
    }
  };

  // Unit regression: a remote panel received usage and a peak but no live speed during reasoning.
  // The recorded Codex fixtures only exercise dedicated answer deltas and silent reasoning.
  it.each(['summary', 'content', 'snapshot'] as const)('publishes live speed for %s reasoning before usage settles', (source) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
      const ids = { threadId: 't', turnId: 'turn', itemId: 'r' };
      beginCodexGenerationTurn(rt, 'turn', 0);
      const item = { type: 'reasoning', id: 'r', summary: [] as string[], content: [] as string[] };
      translateItemNotification('started', { ...ids, item }, q, ctx);
      const chunk = 'word '.repeat(20);
      for (let i = 1; i <= 14; i++) {
        vi.setSystemTime(i * 1_000);
        if (source === 'content') translateReasoningTextDelta({ ...ids, contentIndex: 0, delta: chunk }, q, ctx);
        if (source === 'summary') translateReasoningSummaryTextDelta({ ...ids, summaryIndex: 0, delta: chunk }, q, ctx);
        const parts = source === 'content' ? 'content' : 'summary';
        translateItemNotification('updated', { ...ids, item: { ...item, [parts]: [chunk.repeat(i)] } }, q, ctx);
        if (source === 'summary') translateReasoningTextDelta({ ...ids, contentIndex: 0, delta: chunk }, q, ctx);
      }
      const speed = codexSpeedSnapshot(rt);
      expect(speed?.streaming).toBe(true);
      expect(speed!.rate).toBeCloseTo(20, 0);
      expect(speed!.tokens).toBe(280);
      expect(speed!.measurement?.latest).toEqual(source === 'content'
        ? expect.objectContaining({ kind: 'stream', rate: 20 }) : null);
      // A just-published warm-up must not hide the first reading until the next delta.
      expect(codexUsageRefreshDue(rt, Date.now() - 1, false)).toBe(true);
      expect(codexUsageRefreshDue(rt, Date.now() - 1, true)).toBe(false);
      settleCodexSpeedUsage(rt, { outputTokens: 400, reasoningOutputTokens: 400 });
      const settled = codexSpeedSnapshot(rt);
      expect(settled).toMatchObject({ tokens: 400, streaming: false, measurement: { latest: { kind: 'request' } } });
      expect(settled?.measurement?.latest?.rate).toBeCloseTo(400 / 14);
      expect(settled?.measurement?.average).toBeCloseTo(400 / 14);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops output that streamed while tools owned the turn instead of timing the next response with it', () => {
    vi.useFakeTimers();
    try {
      const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
      vi.setSystemTime(0);
      beginCodexGenerationTurn(rt, 'turn', 0);
      // A response of 250 tokens at 50 tok/s.
      answer(rt, q, ctx, 'a1', 0, 250);
      vi.setSystemTime(5_000);
      expect(settleCodexSpeedUsage(rt, { outputTokens: 250 })?.requestTps).toBeCloseTo(50, -1);
      // A background tool owns the turn while 50 more tokens stream, then the tool runs for 10s.
      translateItemNotification('started', { threadId: 't', turnId: 'turn', item: { type: 'mcpToolCall', id: 'tool', server: 's', tool: 't', arguments: {} } }, q, ctx);
      vi.setSystemTime(6_000);
      translateAgentMessageDelta({ threadId: 't', turnId: 'turn', itemId: 'a1', delta: 'w '.repeat(50) }, q, ctx);
      vi.setSystemTime(16_000);
      expect(settleCodexSpeedUsage(rt, { outputTokens: 50 })).toBeUndefined();
      expect(codexSpeedSnapshot(rt)).toMatchObject({ streaming: false, tokens: 250, totalOutputTokens: 300, elapsedMs: 5_000, average: 50 });
      translateItemNotification('completed', { threadId: 't', turnId: 'turn', item: { type: 'mcpToolCall', id: 'tool', server: 's', tool: 't', arguments: {} } }, q, ctx);
      // The next response is timed from its own first byte, at its own 50 tok/s.
      vi.setSystemTime(17_000);
      answer(rt, q, ctx, 'a2', 17_000, 250);
      vi.setSystemTime(22_000);
      const report = settleCodexSpeedUsage(rt, { outputTokens: 250 });
      expect(report?.requestTps).toBeCloseTo(50, -1);
      expect(report!.requestMs).toBeLessThan(6_000);
      expect(codexSpeedSnapshot(rt)).toMatchObject({ tokens: 500 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the speed clock while the user owes an answer, and restarts it with the next output', () => {
    vi.useFakeTimers();
    try {
      const rt = newCodexRuntimeState(), q = createAsyncQueue<AgentEvent>(), ctx = makeCtx(rt);
      vi.setSystemTime(0);
      beginCodexGenerationTurn(rt, 'turn', 0);
      answer(rt, q, ctx, 'a1', 0, 250);
      vi.setSystemTime(5_000);
      // An approval or a question to the user is not an item with a boundary of its own.
      pauseCodexGeneration(rt, 'turn', 'approval:cmd-1', 5_000);
      vi.setSystemTime(65_000);
      expect(codexSpeedSnapshot(rt)).toMatchObject({ streaming: false, elapsedMs: 5_000 });
      resumeCodexGeneration(rt, 'turn', 'approval:cmd-1', 65_000);
      answer(rt, q, ctx, 'a2', 65_000, 250);
      vi.setSystemTime(70_000);
      expect(settleCodexSpeedUsage(rt, { outputTokens: 500 })?.requestTps).toBeCloseTo(50, -1);
      expect(codexSpeedSnapshot(rt)).toMatchObject({ tokens: 500, elapsedMs: 10_000, average: 50 });
    } finally {
      vi.useRealTimers();
    }
  });
});

// 测试价值：依据 Codex 0.156.0 新增 CodexErrorInfo 变体与供应商安全拦截不换号换模型的契约；此前未识别 misalignmentPolicyViolation、
// rateLimitExceeded 及文本/JSON 安全拦截，会把安全拦截漏标 reason 或混入 usageLimit/model_unavailable；
// 生产入口 classifyCodexError；最小失败输入为 misalignmentPolicyViolation、cyberPolicy、safety_violation 与 rateLimitExceeded；tier: unit。
describe('classifyCodexError safety refusal and 0.156 error tags', () => {
  it.each([
    ['cyberPolicy tag', { message: 'Request blocked', codexErrorInfo: 'cyberPolicy' as CodexErrorInfo }],
    ['misalignmentPolicyViolation tag', { message: 'Request blocked', codexErrorInfo: 'misalignmentPolicyViolation' as CodexErrorInfo }],
    ['OpenAI safety_violation JSON', { message: '{"error":{"code":"safety_violation","message":"Blocked"}}', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } as CodexErrorInfo }],
    ['OpenAI usage policy text', { message: 'Your prompt was flagged as potentially violating our usage policy.', codexErrorInfo: 'badRequest' as CodexErrorInfo }],
  ])('classifies %s as provider-safety-refusal without usageLimit or capacity retry', (_label, input) => {
    const classified = classifyCodexError(input);
    expect(classified.reason).toBe('provider-safety-refusal');
    expect(classified.usageLimit).toBe(false);
    expect(classified.isCapacityError).toBe(false);
    expect(classified.data).toMatchObject({
      reason: 'provider-safety-refusal',
    });
    expect(classified.data).not.toHaveProperty('usageLimit');
  });

  it('keeps rateLimitExceeded distinct from model_unavailable and preserves its structured tag', () => {
    const classified = classifyCodexError({
      message: 'HTTP 429 Too Many Requests: rate limit exceeded',
      codexErrorInfo: 'rateLimitExceeded',
    });
    expect(classified.reason).toBeUndefined();
    expect(classified.usageLimit).toBe(true);
    expect(classified.errorStatus).toBe(429);
    expect(classified.data).toMatchObject({
      codexErrorInfo: 'rateLimitExceeded',
      errorStatus: 429,
      usageLimit: true,
    });
  });

  it('attaches refusalCategory when classifying a provider safety refusal envelope', () => {
    const classified = classifyCodexError({
      message: "API Error: Opus 5.5's safeguards flagged this message. Details: [reasoning_extraction]",
    });
    expect(classified.reason).toBe('provider-safety-refusal');
    expect(classified.data).toMatchObject({
      reason: 'provider-safety-refusal',
      refusalCategory: 'reasoning_extraction',
    });
  });
});
describe('translateItemNotification clock.sleep', () => {
  // Codex native `clock.sleep` items surface as visible wait steps (tool_use + tool_result)
  // without spurious unhandled-item warnings, while unknown item types still warn.
  it('emits paired tool_use/tool_result events for clock.sleep and still warns on unknown types', async () => {
    const rt = newCodexRuntimeState();
    const q = createAsyncQueue<AgentEvent>();
    const warnings: Array<{ message: string; data?: unknown }> = [];
    const ctx = {
      rt,
      log: {
        info: (): void => undefined,
        error: (): void => undefined,
        debug: (): void => undefined,
        warn: (message: string, data?: unknown): void => { warnings.push({ message, data }); },
      },
    };

    translateItemNotification('started', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-1', durationMs: 45_000 },
    } as never, q, ctx);
    translateItemNotification('completed', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-1', durationMs: 45_000 },
    } as never, q, ctx);
    // Completed without a prior started phase still emits a paired tool_use before tool_result.
    translateItemNotification('completed', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-2' },
    } as never, q, ctx);
    // Updated-first sleep surfaces immediately; later duration refreshes the same toolUseId in-place.
    translateItemNotification('updated', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-3' },
    } as never, q, ctx);
    translateItemNotification('updated', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-3', durationMs: 30_000 },
    } as never, q, ctx);
    translateItemNotification('completed', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-3' },
    } as never, q, ctx);
    // Bare started followed by duration arriving only on completed refreshes tool_use before tool_result.
    translateItemNotification('started', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-4' },
    } as never, q, ctx);
    translateItemNotification('completed', {
      threadId: 't1',
      turnId: 'turn-a',
      item: { type: 'sleep', id: 'sleep-4', durationMs: 15_000 },
    } as never, q, ctx);

    expect(warnings).toEqual([]);
    expect(await collect(q)).toEqual([
      {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'sleep-1', toolName: 'sleep', input: { durationMs: 45_000 } },
      },
      {
        type: 'tool_result_full',
        source: 'codex',
        data: { toolUseId: 'sleep-1', fullText: '', isError: false },
      },
      {
        type: 'tool_result',
        source: 'codex',
        data: { toolUseIds: ['sleep-1'], summary: '45s' },
      },
      {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'sleep-2', toolName: 'sleep', input: {} },
      },
      {
        type: 'tool_result_full',
        source: 'codex',
        data: { toolUseId: 'sleep-2', fullText: '', isError: false },
      },
      {
        type: 'tool_result',
        source: 'codex',
        data: { toolUseIds: ['sleep-2'], summary: 'done' },
      },
      {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'sleep-3', toolName: 'sleep', input: {} },
      },
      {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'sleep-3', toolName: 'sleep', input: { durationMs: 30_000 } },
      },
      {
        type: 'tool_result_full',
        source: 'codex',
        data: { toolUseId: 'sleep-3', fullText: '', isError: false },
      },
      {
        type: 'tool_result',
        source: 'codex',
        data: { toolUseIds: ['sleep-3'], summary: '30s' },
      },
      {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'sleep-4', toolName: 'sleep', input: {} },
      },
      {
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'sleep-4', toolName: 'sleep', input: { durationMs: 15_000 } },
      },
      {
        type: 'tool_result_full',
        source: 'codex',
        data: { toolUseId: 'sleep-4', fullText: '', isError: false },
      },
      {
        type: 'tool_result',
        source: 'codex',
        data: { toolUseIds: ['sleep-4'], summary: '15s' },
      },
    ]);

    // 声明 sleep 不能变成「静音一切未知类型」: 真未知的 item 仍要留警告。
    translateItemNotification('started', { threadId: 't1', turnId: 'turn-a',
      item: { type: 'notARealCodexItem', id: 'mystery' } } as never, q, ctx);
    expect(warnings).toMatchObject([{ message: 'unhandled item type', data: { itemType: 'notARealCodexItem' } }]);
  });
});
