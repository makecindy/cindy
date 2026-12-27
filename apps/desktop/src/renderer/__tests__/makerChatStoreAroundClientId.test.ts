import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/makerTransport', () => ({
  getSessionFor: vi.fn(async () => ({
    agentKind: 'cc',
    remoteHostId: null,
    sdkSessionId: null,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  listMessagesFor: vi.fn(async () => []),
  aroundMessagesByClientIdFor: vi.fn(async () => []),
  makerApiFor: vi.fn(() => ({
    input: {
      getProjection: vi.fn(async () => Promise.reject(new Error('n/a in test'))),
    },
  })),
  isRemoteSession: vi.fn(() => false),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { redactMessageRowForSharedGuest } from '../../main/device-link/sharedTaskMessageOrigin';
import { groupWorkRuns } from '@/components/chat/messageWorkGroups';
import { simplifyBotRenderItems } from '@/features/bots/botConversationPresentation';
import { makerChatStore } from '@/lib/makerChatStore';
import { aroundMessagesByClientIdFor, listMessagesFor } from '@/lib/makerTransport';
import type { Message } from '@/lib/ccAgent.types';

function makeElectronApiStub() {
  const fanOut = () => () => () => {};
  return {
    maker: {
      onEvent: fanOut(),
      onStatusChanged: fanOut(),
      onInputProjection: fanOut(),
      onInteractionRequest: fanOut(),
      onInteractionDismissed: fanOut(),
      input: {
        getProjection: vi.fn(async () => Promise.reject(new Error('n/a in test'))),
      },
    },
    localDb: { messages: { onCreated: fanOut() } },
    onUsageMessageTurnCost: fanOut(),
  };
}

function serverMessage(over: Partial<Message>): Message {
  return {
    id: over.id ?? over.clientId ?? 'id',
    clientId: over.clientId ?? 'client',
    sessionId: over.sessionId ?? 'sess-fork-origin',
    role: over.role ?? 'user',
    content: over.content ?? 'hello',
    toolUseId: null,
    agentMeta: null,
    createdAt: over.createdAt ?? '2026-06-12T00:00:00.000Z',
    ...over,
  } as Message;
}

describe('makerChatStore loadAroundMessageClientId', () => {
  const SID = 'sess-fork-origin';

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
  });

  it('backfills older pages until the initial reply origins are loaded', async () => {
    const SID = 'sess-fork-origin';
    vi.mocked(listMessagesFor)
      .mockResolvedValueOnce([
        serverMessage({
          id: 'r50', clientId: 'completed', role: 'assistant', content: 'Task finished',
          createdAt: '2026-06-12T00:00:04.000Z',
          agentMeta: { replyToClientId: 'machine-input', turnCompleted: true },
        }),
        ...Array.from({ length: 49 }, (_, index) => serverMessage({
          id: `r${49 - index}`, clientId: `progress-${index}`, role: 'assistant', content: 'Working',
          createdAt: new Date(Date.parse('2026-06-12T00:00:03.000Z') - index).toISOString(),
        })),
      ])
      .mockResolvedValueOnce([
        serverMessage({
          id: 'u1', clientId: 'machine-input', role: 'user', content: 'Continue',
          createdAt: '2026-06-12T00:00:01.000Z', agentMeta: { origin: { kind: 'session' } },
        }),
      ]);
    makerChatStore.ensureInitialMessages(SID);
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    expect(vi.mocked(listMessagesFor)).toHaveBeenCalledTimes(2);
    expect(makerChatStore.getSnapshot(SID).messages.map((message) => message.clientId))
      .toContain('machine-input');
  });

  it('loads around a message clientId and returns the found message', async () => {
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce([
      serverMessage({ id: 'm1', clientId: 'before', createdAt: '2026-06-12T00:00:00.000Z' }),
      serverMessage({ id: 'm2', clientId: 'target', createdAt: '2026-06-12T00:00:01.000Z' }),
    ]);

    const result = await makerChatStore.loadAroundMessageClientId(SID, 'target', { radius: 10 });

    expect(aroundMessagesByClientIdFor).toHaveBeenCalledWith(SID, 'target', { radius: 10 });
    expect(result?.clientId).toBe('target');
    expect(makerChatStore.getSnapshot(SID).messages.map((m) => m.clientId)).toEqual([
      'before',
      'target',
    ]);
  });

  it.each([true, false])('keeps a redacted group delivery visible without sealing private progress (running=%s)', async (running) => {
    const rows = [
      serverMessage({ clientId: 'progress-before', role: 'assistant', content: 'Working before' }),
      serverMessage({ clientId: 'group-delivery', role: 'assistant', content: 'Explicit reply',
        agentMeta: { sourceGroup: { groupId: 'private-group', name: 'Secret group' } } }),
      serverMessage({ clientId: 'progress-after', role: 'assistant', content: 'Working after' }),
      serverMessage({ clientId: 'tool', role: 'tool_use', content: { toolName: 'Read', toolUseId: 't', input: {} } }),
      ...(!running ? [serverMessage({ clientId: 'final', role: 'assistant', content: 'Final reply', agentMeta: { turnCompleted: true } })] : []),
    ].map(redactMessageRowForSharedGuest);
    expect(rows[1].agentMeta).toEqual({ explicitDelivery: true });
    expect(JSON.stringify(rows)).not.toMatch(/private-group|Secret group/);
    vi.mocked(aroundMessagesByClientIdFor).mockResolvedValueOnce(rows);
    await makerChatStore.loadAroundMessageClientId(SID, 'group-delivery', { radius: 10 });
    const messages = makerChatStore.getSnapshot(SID).messages;
    expect(messages.find(m => m.clientId === 'group-delivery')).toMatchObject({ explicitDelivery: true });
    const items = messages.map(message => ({ type: 'message' as const, key: message.clientId, message }));
    const visible = simplifyBotRenderItems(groupWorkRuns(items, running), running)
      .flatMap(item => item.type === 'message' && item.message.role === 'assistant' ? [item.message.content] : []);
    expect(visible).toContain('Explicit reply');
    expect(visible.includes('Working before')).toBe(running);
    expect(visible.includes('Working after')).toBe(running);
  });

  it('hydrates shorter authoritative tool_result content during around-message hydration', async () => {
    vi.mocked(aroundMessagesByClientIdFor)
      .mockResolvedValueOnce([
        serverMessage({
          id: 'tool-result-row',
          clientId: 'tool-result-1',
          role: 'tool_result',
          content: 'verbose summary',
          toolUseId: 'tool-1',
          createdAt: '2026-06-12T00:00:01.000Z',
        }),
      ])
      .mockResolvedValueOnce([
        serverMessage({
          id: 'tool-result-row',
          clientId: 'tool-result-1',
          role: 'tool_result',
          content: 'ok',
          toolUseId: 'tool-1',
          createdAt: '2026-06-12T00:00:02.000Z',
        }),
      ]);

    await makerChatStore.loadAroundMessageClientId(SID, 'tool-result-1', { radius: 10 });
    await makerChatStore.loadAroundMessageClientId(SID, 'tool-result-1', { radius: 10 });

    expect(makerChatStore.getSnapshot(SID).messages).toEqual([
      expect.objectContaining({
        clientId: 'tool-result-1',
        role: 'tool_result',
        content: 'ok',
        toolUseId: 'tool-1',
        createdAt: '2026-06-12T00:00:02.000Z',
      }),
    ]);
  });
});
