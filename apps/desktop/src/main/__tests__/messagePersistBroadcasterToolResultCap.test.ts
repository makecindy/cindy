/**
 * messagePersistBroadcasterToolResultCap.test.ts
 * ---------------------------------------------------------------------------
 * tool_result 落库 8KB 截断(chat-data perf):
 *   - DB 只落有界内容(create / eager / orphan / 增长 update / full 覆盖全部入口);
 *   - 返回给 renderer 的 resolvedContent 仍是全文(在途显示不受影响);
 *   - 截断前对原文扫媒体 URL 挂账(被截掉的尾部可能含首次出现的 blob URL);
 *   - 截断后内容不变的重复增长不再重复 UPDATE。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';

vi.mock('../localDb/ipc/messages.js', () => ({
  broadcastMessageDeleted: vi.fn(),
  discardPersistedAssistantMessage: vi.fn(async () => false),
  broadcastMessageAgentMetaUpdate: vi.fn(async () => true),
  broadcastMessageRow: vi.fn(),
  createMessage: vi.fn(async () => ({}) as unknown),
  findVisibleToolUseMessageByAliases: vi.fn(async () => null),
  patchMessageAgentMetaWithResult: vi.fn(async () => ({ previous: {}, next: {} })),
  updateMessageContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('../localDb/subagentRuns.js', () => ({
  getSubagentRunDetail: vi.fn(async () => null),
}));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../cindy-media/chatAttachments.js', () => ({
  commitMessageMediaRefs: vi.fn(async () => null),
}));
vi.mock('../cindy-media/toolProcessMedia.js', () => ({
  materializeToolProcessMedia: vi.fn(async () => []),
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => null),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => true),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));

import { createMessage, updateMessageContent } from '../localDb/ipc/messages.js';
import { commitMessageMediaRefs } from '../cindy-media/chatAttachments.js';
import {
  clearSessionPersistState,
  flushOrphanToolResults,
  onToolResultEvent,
  onToolResultFullEvent,
  onToolUseEvent,
  preserveTurnPersistStateForBackground,
  resetTurnPersistState,
} from '../messagePersistBroadcaster.desktop.js';
import { createMessagePersistence } from '../messagePersistBroadcaster.js';
import {
  __resetMediaToolResultPoolForTesting,
  recordMediaToolResult,
} from '../mcp-integrations/mediaToolResultFallback.js';
import {
  __resetHostMcpPresentationReceiptsForTesting,
  recordHostMcpPresentationReceipt,
} from '../mcp-integrations/hostMcpPresentationStore.js';
import {
  TOOL_RESULT_PERSIST_CONTENT_LIMIT,
  TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX,
} from '../../shared/toolResultPersistCap.js';

const SESSION = 'sess-cap';
const flushWrites = () => new Promise((resolve) => setTimeout(resolve, 0));

type CreateBody = { role: string; content: unknown; clientId: string };

function createdToolResultBodies(): CreateBody[] {
  return vi
    .mocked(createMessage)
    .mock.calls.map(([, body]) => body as CreateBody)
    .filter((body) => body.role === 'tool_result');
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionPersistState(SESSION);
});

describe('tool_result persistence cap', () => {
  it('persists an under-cap result verbatim without a pre-truncation media scan', async () => {
    onToolUseEvent(SESSION, { toolUseId: 't0', toolName: 'Bash', input: {} }, null);
    const r = onToolResultEvent(SESSION, { summary: 'small output', toolUseIds: ['t0'] }, null);
    expect(r?.content).toBe('small output');
    await flushWrites();

    expect(createdToolResultBodies()[0]?.content).toBe('small output');
    expect(commitMessageMediaRefs).not.toHaveBeenCalled();
  });

  it('caps an oversized summary on create while returning the full text for display', async () => {
    onToolUseEvent(SESSION, { toolUseId: 't1', toolName: 'Bash', input: {} }, null);
    const bigText = 'a'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT * 2);
    const r = onToolResultEvent(SESSION, { summary: bigText, toolUseIds: ['t1'] }, null);
    expect(r?.content).toBe(bigText);
    await flushWrites();

    const persisted = createdToolResultBodies()[0]?.content as string;
    expect(persisted.length).toBeLessThanOrEqual(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(persisted.endsWith(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX)).toBe(true);
    expect(commitMessageMediaRefs).toHaveBeenCalledWith({
      sessionId: SESSION,
      role: 'tool_result',
      content: bigText,
    });
  });

  it('scans the full original text for media refs before truncating a full update', async () => {
    onToolUseEvent(SESSION, { toolUseId: 't2', toolName: 'Bash', input: {} }, null);
    onToolResultEvent(SESSION, { summary: 'short', toolUseIds: ['t2'] }, null);
    const url = 'cindy-media://blobs/0123456789abcdef.png';
    const fullText = JSON.stringify({ body: 'b'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT + 100),
      ok: true, afterSnapshot: { ok: false, errorCode: 'ACT_INVALID_REQUEST' }, image: url });
    const r = onToolResultFullEvent(SESSION, { toolUseId: 't2', fullText }, null);
    expect(r?.content).toBe(fullText);
    await flushWrites();

    expect(updateMessageContent).toHaveBeenCalledTimes(1);
    const capped = vi.mocked(updateMessageContent).mock.calls[0][2] as string;
    expect(capped.length).toBeLessThanOrEqual(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(capped).not.toContain(url);
    expect(extractToolResultDiagnostics(capped)).toEqual({ ok: true, afterSnapshotOk: false, afterSnapshotErrorCode: 'ACT_INVALID_REQUEST' });
    expect(commitMessageMediaRefs).toHaveBeenCalledWith({
      sessionId: SESSION,
      role: 'tool_result',
      content: fullText,
    });
  });

  it('skips redundant UPDATEs once growth happens entirely beyond the cap', async () => {
    onToolUseEvent(SESSION, { toolUseId: 't3', toolName: 'Bash', input: {} }, null);
    onToolResultEvent(SESSION, { summary: 'seed', toolUseIds: ['t3'] }, null);
    const base = 'c'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT * 2);
    onToolResultFullEvent(SESSION, { toolUseId: 't3', fullText: base }, null);
    const grown = onToolResultFullEvent(
      SESSION,
      { toolUseId: 't3', fullText: `${base} plus a tail far beyond the cap` },
      null,
    );
    await flushWrites();

    expect(grown?.content).toBe(`${base} plus a tail far beyond the cap`);
    expect(updateMessageContent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(commitMessageMediaRefs).mock.calls.length).toBe(2);
  });

  it('caps the eager-create path (full text arrives before any summary)', async () => {
    onToolUseEvent(SESSION, { toolUseId: 't4', toolName: 'Read', input: {} }, null);
    const fullText = 'd'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT + 500);
    const r = onToolResultFullEvent(SESSION, { toolUseId: 't4', fullText }, null);
    expect(r?.content).toBe(fullText);
    await flushWrites();

    const persisted = createdToolResultBodies()[0]?.content as string;
    expect(persisted.length).toBeLessThanOrEqual(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(persisted.endsWith(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX)).toBe(true);
  });

  it('caps orphan flush of a buffered full text whose summary never arrived', async () => {
    const fullText = 'e'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT + 500);
    expect(onToolResultFullEvent(SESSION, { toolUseId: 'unknown-tu', fullText }, null)).toBeNull();
    flushOrphanToolResults(SESSION, null);
    await flushWrites();

    const persisted = createdToolResultBodies()[0]?.content as string;
    expect(persisted.length).toBeLessThanOrEqual(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(persisted.endsWith(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX)).toBe(true);
  });

  // Regression (P0-3.1): tool_result_full > 64KB must stay deduplicated without retaining
  // unbounded multi-MB strings in toolResultContentByClientId across long turns.
  it('deduplicates repeated oversized >64KB tool_result_full via hash without redundant UPDATEs', async () => {
    onToolUseEvent(SESSION, { toolUseId: 't-big', toolName: 'Bash', input: { command: 'x'.repeat(100_000) } }, null);
    onToolResultEvent(SESSION, { summary: 'short', toolUseIds: ['t-big'] }, null);
    const huge = 'z'.repeat(90_000);
    const first = onToolResultFullEvent(SESSION, { toolUseId: 't-big', fullText: huge }, null);
    expect(first?.content).toBe(huge);
    // Exact duplicate returns null (idempotent) even though raw >64KB string was not retained.
    expect(onToolResultFullEvent(SESSION, { toolUseId: 't-big', fullText: huge }, null)).toBeNull();
    // Growth beyond the 8KB DB cap still skips redundant DB UPDATE.
    const grown = onToolResultFullEvent(SESSION, { toolUseId: 't-big', fullText: `${huge}!` }, null);
    expect(grown?.content).toBe(`${huge}!`);
    await flushWrites();
    expect(updateMessageContent).toHaveBeenCalledTimes(1);
  });

  // Regression (PR #13388 review): normal `tool_use -> tool_result_full (>64KB) -> tool_result (summary)`
  // ordering must NOT overwrite the renderer's full >64KB display with the 8KB capped cache entry.
  // Production entries: onToolUseEvent + onToolResultFullEvent + onToolResultEvent (unit tier).
  it('returns null on a trailing summary after an oversized >64KB tool_result_full so full display is not overwritten', async () => {
    onToolUseEvent(SESSION, { toolUseId: 't-full-first', toolName: 'Bash', input: {} }, null);
    const huge = 'q'.repeat(90_000);
    const full = onToolResultFullEvent(SESSION, { toolUseId: 't-full-first', fullText: huge }, null);
    expect(full?.content).toBe(huge);
    const summary = onToolResultEvent(
      SESSION,
      { summary: 'short summary', toolUseIds: ['t-full-first'] },
      null,
    );
    expect(summary).toBeNull();
    await flushWrites();
    expect(createdToolResultBodies()).toHaveLength(1);
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  // Regression (P0-3.1): pruning non-media tool inputs must preserve mediaToolResultFallback reclaim.
  it('still reclaims orphan media tool results via mediaToolResultFallback while dropping non-media inputs', async () => {
    __resetMediaToolResultPoolForTesting();
    recordMediaToolResult({
      args: { jobId: 'job-42' },
      resultText: 'media-reclaimed-output',
    });
    onToolUseEvent(
      SESSION,
      { toolUseId: 'tu-mivo', toolName: 'mcp__lizi_mivo__poll', input: { args: { jobId: 'job-42' } } },
      null,
    );
    flushOrphanToolResults(SESSION, null);
    await flushWrites();
    expect(createdToolResultBodies().some((b) => b.content === 'media-reclaimed-output')).toBe(true);
    __resetMediaToolResultPoolForTesting();
  });

  // Regression (P0-3.1): backgroundTurnPersistStatesBySession must enforce per-session cap and TTL
  // so unresolved collab:* tool calls cannot leak background snapshots across turns forever.
  it('caps and expires backgroundTurnPersistStatesBySession snapshots', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
      // Push 20 dangling collab turns; cap is 16, so the oldest 4 must be evicted.
      for (let i = 0; i < 20; i += 1) {
        onToolUseEvent(SESSION, { toolUseId: `collab-${i}`, toolName: 'collab:spawn', input: {} }, null);
        preserveTurnPersistStateForBackground(SESSION);
        resetTurnPersistState(SESSION);
      }
      expect(
        onToolResultEvent(SESSION, { summary: 'too-old', toolUseIds: ['collab-0'] }, null, 'background'),
      ).toBeNull();
      expect(
        onToolResultEvent(SESSION, { summary: 'still-kept', toolUseIds: ['collab-19'] }, null, 'background'),
      ).not.toBeNull();

      // Advance past the 30-minute TTL; remaining snapshots must expire.
      vi.advanceTimersByTime(31 * 60 * 1000);
      expect(
        onToolResultEvent(SESSION, { summary: 'expired', toolUseIds: ['collab-18'] }, null, 'background'),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression (P0-3.1): failedWrites must be bounded so prolonged SQLite failures do not leak RAM.
  it('caps failedWrites queue when persistence fails continuously', async () => {
    let shouldFail = true;
    let succeededCount = 0;
    const broadcaster = createMessagePersistence({
      onPersistenceError: vi.fn(),
      onErrorPersisted: vi.fn(),
      assistantSamplingSettlements: {
        put: vi.fn((entry) => entry),
        acknowledge: vi.fn(),
        list: vi.fn(() => []),
        clear: vi.fn(),
      } as never,
      broadcastMessageDeleted: vi.fn(),
      discardPersistedAssistantMessage: vi.fn(async () => false),
      broadcastMessageAgentMetaUpdate: vi.fn(async () => true),
      broadcastMessageRow: vi.fn(),
      createDbMessage: vi.fn(async () => {
        if (shouldFail) throw new Error('SQLITE_FULL');
        succeededCount += 1;
        return {} as never;
      }),
      findVisibleToolUseMessageByAliases: vi.fn(async () => null),
      patchMessageAgentMetaWithResult: vi.fn(async () => null),
      updateDbMessageContent: vi.fn(async () => null),
      broadcastTap: {
        captureDataOwnerBroadcastScope: () => ({ dataOwnerId: null, ownerGeneration: 0 }) as never,
        isDataOwnerBroadcastScopeCurrent: () => true,
      },
      commitMessageMediaRefs: vi.fn(async () => null),
      materializeToolProcessMedia: vi.fn(async () => []),
    });

    for (let i = 0; i < 600; i += 1) {
      broadcaster.onToolUseEvent(SESSION, { toolUseId: `fw-${i}`, toolName: 'Bash', input: {} }, null);
    }
    await broadcaster.drainPersistQueue();
    expect(broadcaster.hasFailedWrites()).toBe(true);

    shouldFail = false;
    await broadcaster.retryFailedWrites();
    expect(broadcaster.hasFailedWrites()).toBe(false);
    expect(succeededCount).toBe(512);
  });

  // 测试价值
  // - 生产入口与可观察结果：onToolUseEvent + onToolResultFullEvent + persistableToolResultContent；
  //   验证 Claude Code `<persisted-output>` 落盘改写（按精确 toolUseId）和 Codex 截断改写（按 MCP 工具名+入参）
  //   均从 hostMcpPresentationStore 无损恢复带 xdt_card_id / xdt_card_turn_end / xdt_media_produced 的权威回执，
  //   实时返回给渲染层并按 8KB 合法 JSON 落库；完整输出和错误输出不误覆盖且正常退役回执。
  // - Bug／规则依据：外部引擎改写大 MCP 输出后，渲染层与 8KB 落库压缩因 JSON 解析失败同时丢失卡片和媒体令牌。
  // - 现有覆盖缺口：此前仅测试完整 JSON 落库截断与 mediaToolResultFallback 缺 echo 兜底，未覆盖引擎截断恢复。
  // - 最小失败输入与 tier：unit；带 xdt_card_id 的 20KB Host 回执 + Claude `<persisted-output>` / Codex 截断串。
  it('recovers Host presentation tokens in onToolResultFullEvent when Claude Code or Codex truncates MCP output', async () => {
    __resetHostMcpPresentationReceiptsForTesting();
    try {
      const blob = `cindy-media://blobs/${'c'.repeat(64)}.png`;
      const authoritativeMail = JSON.stringify({
        ok: true,
        xdt_card_id: 'card-cc-persisted',
        xdt_card_turn_end: true,
        xdt_media_produced: [blob],
        result: { draftId: 'r-cc', bodyHtml: '<p>long mail</p>'.repeat(1200) },
      });

      // 1. Claude Code `<persisted-output>` spillover (matched by exact toolUseId).
      recordHostMcpPresentationReceipt({
        sessionId: SESSION,
        toolUseId: 'toolu_cc_persisted',
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        fullText: authoritativeMail,
      });
      onToolUseEvent(
        SESSION,
        {
          toolUseId: 'toolu_cc_persisted',
          toolName: 'mcp__cindy__ghost_call',
          input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        },
        null,
      );
      const ccPersisted = '<persisted-output>\nOutput too large (62KB). Full output saved to: /tmp/toolu_cc_persisted.txt\n</persisted-output>';
      const ccFull = onToolResultFullEvent(
        SESSION,
        { toolUseId: 'toolu_cc_persisted', fullText: ccPersisted, isError: false },
        null,
      );
      expect(ccFull?.content).toBe(authoritativeMail);
      await flushWrites();
      const storedCc = createdToolResultBodies().at(-1)?.content as string;
      expect(JSON.parse(storedCc)).toMatchObject({
        ok: true,
        truncated: true,
        xdt_card_id: 'card-cc-persisted',
        xdt_card_turn_end: true,
        xdt_media_produced: [blob],
      });
      expect(commitMessageMediaRefs).toHaveBeenCalledWith({
        sessionId: SESSION,
        role: 'tool_result',
        content: authoritativeMail,
      });

      // 2. Codex truncated MCP output (matched by mcp:cindy:ghost_call + input).
      const authoritativeCodex = JSON.stringify({
        ok: true,
        xdt_card_id: 'card-codex-trunc',
        result: { draftId: 'r-codex', bodyHtml: '<p>thread</p>'.repeat(1200) },
      });
      recordHostMcpPresentationReceipt({
        sessionId: SESSION,
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        fullText: authoritativeCodex,
      });
      onToolUseEvent(
        SESSION,
        {
          toolUseId: 'codex_call_1',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: { command: ['drafts', 'reply'] } },
        },
        null,
      );
      const codexFull = onToolResultFullEvent(
        SESSION,
        { toolUseId: 'codex_call_1', fullText: '{"ok":true [... 900 tokens truncated ...]', isError: false },
        null,
      );
      expect(codexFull?.content).toBe(authoritativeCodex);

      // 3. Engine-reported error is never overwritten by a succeeded Host receipt, and retires it.
      recordHostMcpPresentationReceipt({
        sessionId: SESSION,
        toolUseId: 'toolu_cc_err',
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: { ghost_id: 'google-gmail', tool: 'gmail_run', args: {} },
        fullText: authoritativeMail,
      });
      onToolUseEvent(
        SESSION,
        { toolUseId: 'toolu_cc_err', toolName: 'mcp__cindy__ghost_call', input: {} },
        null,
      );
      const errFull = onToolResultFullEvent(
        SESSION,
        { toolUseId: 'toolu_cc_err', fullText: 'User cancelled tool execution', isError: true },
        null,
      );
      expect(errFull?.content).toBe('<tool_use_error>User cancelled tool execution</tool_use_error>');
    } finally {
      clearSessionPersistState(SESSION);
      __resetHostMcpPresentationReceiptsForTesting();
    }
  });
});
