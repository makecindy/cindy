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
import {
  clearSessionPersistState,
  onToolResultEvent,
  onToolResultFullEvent,
  onToolUseEvent,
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
