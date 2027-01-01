import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  dismissError: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'acp',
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

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { buildCreateOptsForCurrentSession, makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';

const ACP_PROVIDER_ID = 'acp-plugin:cindy-antigravity-acp:antigravity';
const listActive = vi.fn(async (): Promise<unknown[]> => []);
const autoTitle = vi.fn(async () => ({ applied: true, done: true }));

let n = 0;
const sid = () => `acp-agent-kind-${n++}`;

async function flushPromises(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function acpIntent() {
  return {
    targetAgentKind: 'acp',
    model: 'gemini-pro',
    providerId: ACP_PROVIDER_ID,
  };
}

describe('makerChatStore ACP agentKind state', () => {
  beforeEach(() => {
    listActive.mockReset();
    listActive.mockResolvedValue([]);
    autoTitle.mockClear();
    vi.mocked(sessionService.get).mockClear();
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      electronAPI: {
        maker: {
          listActive,
          autoTitle,
          input: {},
          getPendingInteractions: vi.fn(async () => []),
        },
      },
    };
  });

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('maps a db acp session to acp renderer state and createOpts', async () => {
    const s = sid();
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      id: s,
      agentKind: 'acp',
      remoteHostId: null,
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
      model: 'gemini-pro',
      effort: 'high',
      permissionMode: 'default',
      workingDir: '/tmp',
    } as unknown as Session);

    makerChatStore.ensureInitialMessages(s);
    await flushPromises();

    expect(makerChatStore.getSnapshot(s).agentKind).toBe('acp');
    expect(buildCreateOptsForCurrentSession(s, 'gemini-pro', 'high', 'default', '/tmp').agentKind).toBe('acp');
  });

  it('keeps claude-code as the fallback for an unknown db agentKind', async () => {
    const s = sid();
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      id: s,
      agentKind: 'unknown-engine',
      remoteHostId: null,
      sdkSessionId: null,
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
    } as unknown as Session);

    makerChatStore.ensureInitialMessages(s);
    await flushPromises();

    expect(makerChatStore.getSnapshot(s).agentKind).toBe('claude-code');
  });

  it('mirrors an acp patch into state and applies the acp switch intent', async () => {
    const s = sid();
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      id: s,
      agentKind: 'cc',
      remoteHostId: null,
      sdkSessionId: 'claude-sdk-id',
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
    } as unknown as Session);

    makerChatStore.ensureInitialMessages(s);
    await flushPromises();
    expect(makerChatStore.getSnapshot(s).agentKind).toBe('claude-code');
    expect(makerChatStore.getSnapshot(s).sdkSessionId).toBe('claude-sdk-id');

    makerChatStore.mirrorAgentSwitchIntent(s, acpIntent());
    makerChatStore.mirrorSessionFields(s, { agentKind: 'acp' });

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.agentKind).toBe('acp');
    expect(snapshot.sdkSessionId).toBeNull();
    expect(snapshot.agentSwitchIntent).toBeNull();
    expect(snapshot.sessionProviderId).toBe(ACP_PROVIDER_ID);
  });

  it('still clears sdkSessionId and the acp intent when the state is already acp', async () => {
    const s = sid();
    vi.mocked(sessionService.get).mockResolvedValueOnce({
      id: s,
      agentKind: 'acp',
      remoteHostId: null,
      sdkSessionId: 'acp-sdk-id',
      fastMode: false,
      contextTokens: 0,
      contextWindow: 0,
      totalCostUsd: 0,
    } as unknown as Session);

    makerChatStore.ensureInitialMessages(s);
    await flushPromises();
    expect(makerChatStore.getSnapshot(s).agentKind).toBe('acp');

    makerChatStore.mirrorAgentSwitchIntent(s, acpIntent());
    makerChatStore.mirrorSessionFields(s, { agentKind: 'acp' });

    const snapshot = makerChatStore.getSnapshot(s);
    expect(snapshot.agentKind).toBe('acp');
    expect(snapshot.sdkSessionId).toBeNull();
    expect(snapshot.agentSwitchIntent).toBeNull();
    expect(snapshot.sessionProviderId).toBe(ACP_PROVIDER_ID);
  });

  it('keeps acp state after listActive reports an acp active turn', async () => {
    const s = sid();
    listActive.mockResolvedValueOnce([
      { sessionId: s, agentKind: 'acp', isTurnRunning: true },
    ]);

    makerChatStore.syncActiveTurnsFromMain();
    await flushPromises();

    expect(makerChatStore.getSnapshot(s).agentKind).toBe('acp');
    expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);
  });
});
