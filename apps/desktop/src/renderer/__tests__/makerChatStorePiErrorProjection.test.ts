import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import type { Message } from '@/lib/ccAgent.types';
import { hasSavedPiInterruptedReply } from '@/lib/errorTailMessage';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  aroundClientId: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  dismissError: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'pi',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
  getUserPromptRevision: () => undefined,
}));

vi.mock('@/lib/memorySettingsStore', () => ({
  getMakerMemoryEnabled: () => true,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((content: unknown) => ({ text: String(content), images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => JSON.stringify({ text, images: [], files: [] })),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  flushDraft: vi.fn(),
  restoreRemoteOptimisticDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import * as messageService from '@/lib/messageService';

const SESSION_ID = 'pi-projection-error';

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function serverMessage(
  patch: Partial<Message> & Pick<Message, 'id' | 'clientId' | 'sessionId' | 'role' | 'content' | 'createdAt'>,
): Message {
  return { toolUseId: null, agentMeta: null, ...patch } as Message;
}

function projection(patch: Partial<AgentInputProjection> = {}): AgentInputProjection {
  return {
    sessionId: SESSION_ID,
    pendingQueue: [],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
    ...patch,
  };
}

afterEach(() => {
  makerChatStore.leaveView(SESSION_ID);
  makerChatStore.purgeSession(SESSION_ID);
  makerChatStore.__teardownGlobalListeners();
  vi.clearAllMocks();
});

describe('makerChatStore Pi interrupted reply projection', () => {
  it('loads the persisted Pi interrupted reply when the error arrives through an input projection', async () => {
    const w = globalThis as unknown as { window: Record<string, unknown> };
    w.window = { electronAPI: { hostClientMode: true } };
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        id: 'user-row', clientId: 'user', sessionId: SESSION_ID, role: 'user',
        content: JSON.stringify({ text: 'hello' }), createdAt: '2026-10-16T00:00:01.000Z',
      }),
      serverMessage({
        id: 'partial-row', clientId: 'partial', sessionId: SESSION_ID, role: 'assistant',
        agentKind: 'pi', content: 'The saved part', createdAt: '2026-10-16T00:00:02.000Z',
        agentMeta: { turnCompleted: false },
      }),
    ] as Message[]);
    const errorRow = serverMessage({
      id: 'pi-error-row', clientId: 'pi-error', sessionId: SESSION_ID, role: 'error',
      agentKind: 'pi',
      content: { message: 'Stream ended without finish_reason', reason: 'upstream-stream-interrupted' },
      createdAt: '2026-10-16T00:00:03.000Z',
      agentMeta: null,
    });
    vi.mocked(messageService.aroundClientId).mockResolvedValueOnce([errorRow]);

    makerChatStore.ensureInitialMessages(SESSION_ID);
    await flushPromises();
    await flushPromises();
    expect(makerChatStore.getSnapshot(SESSION_ID)).toMatchObject({ historyLoaded: true, agentKind: 'pi' });
    const dispose = makerChatStore.enterView(SESSION_ID);
    makerChatStore.__applyInputProjectionForTest({
      ...projection({ error: 'Stream ended without finish_reason', errorReason: 'upstream-stream-interrupted' }),
      errorInstanceId: 'current',
      errorPersistId: 'pi-error',
    });
    await flushPromises();
    const state = makerChatStore.getSnapshot(SESSION_ID);
    expect(messageService.aroundClientId).toHaveBeenCalledWith(SESSION_ID, 'pi-error', { radius: 0 });
    expect(state.error).toBe('Stream ended without finish_reason');
    expect(state.liveErrorPersistedRow?.clientId).toBe('pi-error');
    expect(hasSavedPiInterruptedReply(state.messages, state.liveErrorPersistedRow ?? undefined)).toBe(true);
    expect(makerChatStore.getShellLightSnapshot(SESSION_ID).liveErrorPersistedRow?.clientId).toBe('pi-error');
    dispose();
  });
});
