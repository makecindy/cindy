import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../localDb/ipc/messages.js', () => ({
  broadcastMessageDeleted: vi.fn(),
  discardPersistedAssistantMessage: vi.fn(async () => false),
  broadcastMessageAgentMetaUpdate: vi.fn(async () => true),
  broadcastMessageRow: vi.fn(),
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
vi.mock('../localDb/client/current.js', () => ({
  getDbClient: () => ({ drizzle: {} }),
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

import {
  createMessage,
  patchMessageAgentMetaWithResult,
  updateMessageContent,
} from '../localDb/ipc/messages.js';
import { materializeToolProcessMedia } from '../cindy-media/toolProcessMedia.js';
import {
  clearSessionPersistState,
  drainPersistQueue,
  flushOrphanToolResults,
  onToolResultEvent,
  onToolResultFullEvent,
  onToolUseEvent,
  persistToolProcessMedia,
  preserveTurnPersistStateForBackground,
  resetTurnPersistState,
} from '../messagePersistBroadcaster.desktop.js';

const SESSION = 'sess-tool-result-status';
const flushWrites = () => new Promise((resolve) => setTimeout(resolve, 0));

type CreatedToolResult = { role: string; content: unknown; agentMeta?: unknown };

function createdToolResults(): CreatedToolResult[] {
  return vi
    .mocked(createMessage)
    .mock.calls.map(([, body]) => body as CreatedToolResult)
    .filter((body) => body.role === 'tool_result');
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionPersistState(SESSION);
});

describe('tool_result explicit status persistence', () => {
  it('keeps explicit success distinct from a literal tool_use_error tag in the body', async () => {
    const text = 'prose with <tool_use_error>example</tool_use_error> and details';
    onToolUseEvent(SESSION, { toolUseId: 'tu_ok', toolName: 'Inspect', input: {} }, null);

    const full = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'tu_ok', fullText: text, isError: false },
      null,
    );
    expect(full).toMatchObject({ content: text, toolResultIsError: false });
    await flushWrites();

    expect(createdToolResults()[0]).toMatchObject({
      content: text,
      agentMeta: expect.objectContaining({ toolResultIsError: false }),
    });

    const summary = onToolResultEvent(
      SESSION,
      { summary: 'done', toolUseIds: ['tu_ok'] },
      null,
    );
    expect(summary).toMatchObject({
      persistId: full?.persistId,
      content: text,
      toolResultIsError: false,
    });
  });

  it('persists explicit failure with the wrapped body', async () => {
    const text = 'prose with <tool_use_error>example</tool_use_error> and details';
    onToolUseEvent(SESSION, { toolUseId: 'tu_fail', toolName: 'Inspect', input: {} }, null);

    const full = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'tu_fail', fullText: text, isError: true },
      null,
    );
    expect(full).toMatchObject({ content: text, toolResultIsError: true });
    await flushWrites();

    expect(createdToolResults()[0]).toMatchObject({
      content: text,
      agentMeta: expect.objectContaining({ toolResultIsError: true }),
    });
  });

  it('patches explicit status onto a result row first created from its summary', async () => {
    onToolUseEvent(SESSION, { toolUseId: 'tu_late', toolName: 'Inspect', input: {} }, null);
    const summary = onToolResultEvent(
      SESSION,
      { summary: 'summary body', toolUseIds: ['tu_late'] },
      null,
    );
    expect(summary).toMatchObject({ content: 'summary body' });
    expect(summary).not.toHaveProperty('toolResultIsError');

    const full = onToolResultFullEvent(
      SESSION,
      { toolUseId: 'tu_late', fullText: 'full body', isError: false },
      null,
    );
    expect(full).toMatchObject({
      persistId: summary?.persistId,
      content: 'full body',
      toolResultIsError: false,
    });
    await flushWrites();

    expect(updateMessageContent).toHaveBeenCalledWith(SESSION, summary?.persistId, 'full body');
    expect(patchMessageAgentMetaWithResult).toHaveBeenCalledWith(
      SESSION,
      summary?.persistId,
      expect.objectContaining({ toolResultIsError: false }),
    );
  });
});

describe('short tool output followed by a status label', () => {
  const use = (id: string, toolName = 'exec') =>
    onToolUseEvent(SESSION, { toolUseId: id, toolName, input: {} }, null);
  const full = (id: string, fullText: string, isError = false, scope: 'turn' | 'background' = 'turn') =>
    onToolResultFullEvent(SESSION, { toolUseId: id, fullText, isError }, null, scope);
  const label = (ids: string[], summary: string, scope: 'turn' | 'background' = 'turn') =>
    onToolResultEvent(SESSION, { summary, toolUseIds: ids }, null, scope);

  it('keeps output and status when the result arrives before its call is known', async () => {
    expect(full('early', 'main')).toBeNull();
    expect(label(['early'], 'Exit 0')).toMatchObject({ content: 'main', toolResultIsError: false });
    await drainPersistQueue();
    expect(createdToolResults()).toEqual([expect.objectContaining({
      content: 'main',
      agentMeta: expect.objectContaining({ toolResultIsError: false }),
    })]);
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it.each(['', ' \n'])('shows the label when early output is %j', async (output) => {
    full('early', output);
    expect(label(['early'], 'Exit 0')).toMatchObject({ content: 'Exit 0' });
    await drainPersistQueue();
    expect(createdToolResults()).toEqual([expect.objectContaining({ content: 'Exit 0' })]);
  });

  it('keeps output from an orphan result that was already saved', async () => {
    full('orphan', '3');
    flushOrphanToolResults(SESSION, null);
    expect(label(['orphan'], 'Exit 0')).toMatchObject({ content: '3', toolResultIsError: false });
    await drainPersistQueue();
    expect(createdToolResults()).toHaveLength(1);
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it('keeps a background result', async () => {
    use('bg', 'collab:spawn');
    preserveTurnPersistStateForBackground(SESSION);
    resetTurnPersistState(SESSION);
    expect(full('bg', 'ok', false, 'background')).toMatchObject({ content: 'ok' });
    expect(label(['bg'], 'completed', 'background')).toMatchObject({ content: 'ok', toolResultIsError: false });
    await drainPersistQueue();
    expect(createdToolResults()).toEqual([expect.objectContaining({ content: 'ok' })]);
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it.each(['3', 'done'])('replaces an earlier label with %j and ignores repeated labels', async (output) => {
    use('late');
    const first = label(['late'], 'done');
    full('late', output);
    full('late', output);
    expect(label(['late'], 'completed')).toMatchObject({ persistId: first?.persistId, content: output });
    expect(label(['late'], 'completed')).toMatchObject({ persistId: first?.persistId, content: output });
    await drainPersistQueue();
    expect(createdToolResults()).toHaveLength(1);
    expect(vi.mocked(updateMessageContent).mock.calls.map((call) => call[2])).toEqual(output === 'done' ? [] : [output]);
  });

  it('keeps separate output for a reused call id', async () => {
    for (const output of ['1', '2']) {
      use('again');
      full('again', output);
      label(['again'], 'Exit 0');
    }
    use('again');
    label(['again'], 'Exit 0');
    await drainPersistQueue();
    expect(createdToolResults().map((row) => row.content)).toEqual(['1', '2', 'Exit 0']);
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it('attaches media to the real output instead of the label', async () => {
    const media = { kind: 'image' as const, url: `cindy-media://blobs/${'a'.repeat(64)}.png` };
    vi.mocked(materializeToolProcessMedia).mockResolvedValueOnce([media]);
    use('shot');
    const saved = full('shot', 'ok');
    const attached = persistToolProcessMedia(SESSION, saved!.persistId, 'ok', [{ kind: 'image', data: '' }]);
    label(['shot'], 'done');
    await attached;
    await drainPersistQueue();
    const contents = vi.mocked(updateMessageContent).mock.calls.map((call) => JSON.stringify(call[2]));
    expect(contents).toHaveLength(1);
    expect(contents[0]).toContain('ok');
    expect(contents[0]).toContain(media.url);
    expect(contents[0]).not.toContain('done');
    expect(label(['shot'], 'done')?.content).toContain(media.url);
  });

  it.each([true, false])('keeps a labelled result cached through 64 later results when media is %s', async (withMedia) => {
    const media = { kind: 'image' as const, url: `cindy-media://blobs/${'a'.repeat(64)}.png` };
    use('shot');
    const saved = full('shot', 'x');
    if (withMedia) {
      vi.mocked(materializeToolProcessMedia).mockResolvedValueOnce([media]);
      await persistToolProcessMedia(SESSION, saved!.persistId, 'x', [{ kind: 'image', data: '' }]);
    }
    const other = (index: number) => {
      use(`other-${index}`);
      full(`other-${index}`, `result ${index}`);
    };
    for (let index = 0; index < 63; index += 1) other(index);
    label(['shot'], 'done');
    other(63);
    const replayed = full('shot', 'x');
    expect(replayed).toBeNull();
    const later = label(['shot'], 'done');
    expect(later).toMatchObject({ persistId: saved?.persistId, toolResultIsError: false });
    if (withMedia) expect(later?.content).toContain(media.url);
    else expect(later?.content).toBe('x');
    await drainPersistQueue();
    expect(updateMessageContent).toHaveBeenCalledTimes(withMedia ? 1 : 0);
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
  });

  it('dates early short output by the label and early long output by its arrival', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [id, output] of [['short', 'x'], ['long', 'a much longer output']] as const) {
        vi.setSystemTime(1_000);
        full(id, output);
        vi.setSystemTime(1_100);
        use(id);
        vi.setSystemTime(4_100);
        label([id], 'done');
      }
      await drainPersistQueue();
      expect(createdToolResults()).toEqual([
        expect.objectContaining({ content: 'x', createdAt: 4_100 }),
        expect.objectContaining({ content: 'a much longer output', createdAt: 1_101 }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps short output over a one-step summary and leaves multi-step summaries unchanged', async () => {
    const summary = 'Checked the branch and listed files';
    use('one');
    full('one', 'main');
    expect(label(['one'], summary)).toMatchObject({ content: 'main' });

    use('first');
    use('second');
    full('first', 'ok');
    full('second', '3');
    expect(label(['first', 'second'], summary)).toMatchObject({ content: summary });
    await drainPersistQueue();
    expect(createdToolResults().map((row) => row.content)).toEqual(['main', 'ok', '3']);
    expect(vi.mocked(updateMessageContent).mock.calls.map((call) => call[2])).toEqual([summary]);
  });

  it('preserves explicit buffered isError when early output is empty or shorter than a multi-tool summary', async () => {
    const emptyErrSummary = 'Command exited with status 1 (no output recorded)';
    full('empty-err', '', true);
    expect(label(['empty-err'], emptyErrSummary)).toMatchObject({
      content: emptyErrSummary,
      toolResultIsError: true,
    });

    full('empty-ok', '', false);
    expect(label(['empty-ok'], 'Exit 0')).toMatchObject({
      content: 'Exit 0',
      toolResultIsError: false,
    });

    const multiSummary = 'Combined multi-tool execution summary with detailed failure context';
    full('multi-err', 'err', true);
    full('multi-ok', 'ok', false);
    expect(label(['multi-err', 'multi-ok'], multiSummary)).toMatchObject({
      content: multiSummary,
      toolResultIsError: true,
    });

    await drainPersistQueue();
    expect(createdToolResults()).toEqual([
      expect.objectContaining({
        content: emptyErrSummary,
        agentMeta: expect.objectContaining({ toolResultIsError: true }),
      }),
      expect.objectContaining({
        content: 'Exit 0',
        agentMeta: expect.objectContaining({ toolResultIsError: false }),
      }),
      expect.objectContaining({
        content: multiSummary,
        agentMeta: expect.objectContaining({ toolResultIsError: true }),
      }),
    ]);
  });

  it('does not let a buffered sibling success clear an already persisted multi-tool failure', async () => {
    use('fail-first');
    full('fail-first', 'boom failed', true);
    full('ok-sibling', 'ok', false);
    const mergedSummary = 'Merged summary after first tool failed and sibling succeeded';
    expect(label(['fail-first', 'ok-sibling'], mergedSummary)).toMatchObject({
      content: mergedSummary,
      toolResultIsError: true,
    });
    await drainPersistQueue();
    expect(patchMessageAgentMetaWithResult).not.toHaveBeenCalled();
  });
});
