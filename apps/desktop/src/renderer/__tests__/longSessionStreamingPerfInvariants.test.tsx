/** @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k }),
  };
});
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: {
    getSessionDeviceId: () => undefined,
    subscribe: vi.fn(() => () => undefined),
    applyPatch: vi.fn(),
  },
  requestRemoteReseed: vi.fn(),
}));
vi.mock('@/lib/makerTransport', () => ({
  makerApiFor: (sessionId: string) => ({
    input: {
      getProjection: vi.fn(async () => ({
        sessionId,
        pendingQueue: [],
        steeringQueueClientIds: [],
        queuePaused: false,
        queueExpanded: false,
        queueInteractionLocks: [],
        queueEditLocks: [],
        queueAbortPending: false,
        error: null,
        errorRetryText: null,
        credentialSwitchWait: null,
      })),
      persistTurnErrorDeferred: vi.fn(async () => undefined),
    },
    getPendingInteractions: vi.fn(async () => []),
  }),
  getSessionFor: vi.fn(async () => ({
    agentKind: 'claude-code',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    planModeEnabled: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  listMessagesFor: vi.fn(async () => []),
  aroundMessagesFor: vi.fn(async () => []),
  aroundMessagesByClientIdFor: vi.fn(async () => []),
  dismissErrorMessageFor: vi.fn(async () => undefined),
  isRemoteSession: vi.fn(() => false),
  isRemoteSessionSticky: vi.fn(() => false),
  estimatedSessionValueFor: vi.fn(async () => ({ totalValueUsd: 0, entries: [] })),
}));
vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => ({ items: [], hasMore: false, oldestId: null })),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
  estimatedSessionValue: vi.fn(async () => ({ totalValueUsd: 0, entries: [] })),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'claude-code',
    remoteHostId: null,
    sdkSessionId: null,
    fastMode: false,
    planModeEnabled: false,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessionsBus')>()),
  emitPatch: vi.fn(),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/memorySettingsStore', () => ({ getMakerMemoryEnabled: () => true }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: unknown) => ({ text: String(c), images: [], files: [] })),
  stringifyUserContent: vi.fn((t: string) => t),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { attachBotStartedTasks } from '@/components/chat/BotStartedTasks';
import { selectVisibleMessages } from '@/components/chat/MessageStream';
import {
  clipPreviewText,
  NAV_RAIL_EXCERPT_MAX_CHARS,
  normalizeExcerpt,
} from '@/components/chat/messageNavRailModel';
import type { RenderItem } from '@/components/chat/messageWorkGroups';
import { appendPendingQueueItems } from '@/components/chat/pendingQueueItems';
import {
  isStreamingContentOnlyUpdate,
  isStreamingTextOnlyUpdate,
} from '@/components/chat/streamingMessageProjection';
import { useSessionQuotaInsights } from '@/components/status/useSessionQuotaInsights';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { visibleVoiceCallMessages } from '@/features/bots/voice/voiceCallPresentation';
import { useSessionEstimatedAmounts } from '@/hooks/useSessionEstimatedValue';
import { useSessionTaskInputs } from '@/hooks/useSessionTaskInputs';
import {
  EMPTY_SESSION_STATE,
  handleStreamEvent,
  makerChatStore,
  type ChatMessage,
  type SessionChatState,
} from '@/lib/makerChatStore';
import {
  getSharedSingleIndexReplacement,
  recordSingleIndexReplacement,
} from '@/lib/streamingArrayLineage';

let onEvent: ((data: unknown) => void) | undefined;

function installBridge(): void {
  onEvent = undefined;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        onEvent: (cb: (data: unknown) => void) => {
          onEvent = cb;
          return vi.fn();
        },
        onStatusChanged: () => vi.fn(),
        onInputProjection: () => vi.fn(),
        onInteractionRequest: () => vi.fn(),
        onInteractionDismissed: () => vi.fn(),
        getPendingInteractions: vi.fn(async () => []),
        listActive: vi.fn(async () => []),
      },
      localDb: {
        messages: {
          onDeleted: () => vi.fn(),
          onCreated: () => vi.fn(),
          onErrorPersisted: () => vi.fn(),
        },
        sessions: { ackInterrupted: vi.fn(async () => undefined) },
      },
      deviceLink: {
        onStatusChanged: () => vi.fn(),
        onPresenceChanged: () => vi.fn(),
        onRemotePush: () => vi.fn(),
      },
      ghosts: {
        onUserMessageBlocked: () => vi.fn(),
        onUserMessageRewritten: () => vi.fn(),
        onAssistantMessageRewritten: () => vi.fn(),
        onAssistantMessagePending: () => vi.fn(),
        onHookFused: () => vi.fn(),
        onNotify: () => vi.fn(),
        onPreviewOpen: () => vi.fn(),
      },
      onUsageMessageTurnCost: () => vi.fn(),
    },
  });
}

describe('long-session streaming performance invariants', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    makerChatStore.__teardownGlobalListeners();
    dataOwnerGenerationTesting.reset();
    setDataOwnerGeneration('perf-invariant-owner');
    installBridge();
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.__teardownGlobalListeners();
    vi.useRealTimers();
  });

  it('tracks single-index replacement lineage across chains and resets when another index changes', () => {
    const a = ['x', 'y', 'z'];
    const b = ['x', 'y', 'z1'];
    const c = ['x', 'y', 'z2'];
    const d = ['x1', 'y', 'z2'];
    recordSingleIndexReplacement(a, b, 2);
    recordSingleIndexReplacement(b, c, 2);
    recordSingleIndexReplacement(c, d, 0);

    expect(getSharedSingleIndexReplacement(a, b)).toBe(2);
    expect(getSharedSingleIndexReplacement(a, c)).toBe(2);
    expect(getSharedSingleIndexReplacement(b, c)).toBe(2);
    expect(getSharedSingleIndexReplacement(c, d)).toBe(0);
    expect(getSharedSingleIndexReplacement(a, d)).toBe(-1);
    expect(getSharedSingleIndexReplacement(b, d)).toBe(-1);
  });

  it('propagates lineage on handleStreamEvent text and thinking deltas while preserving codex reconnect card cleanup', () => {
    const base: ChatMessage[] = [
      { clientId: 'u-1', role: 'user', content: 'Hello', createdAt: '2026-01-01T00:00:00.000Z' },
      {
        clientId: '__codex_reconnect_pending__',
        role: 'assistant',
        content: '',
        isStreaming: false,
        systemCardType: 'auto-resume-pending',
        systemCardData: { attempt: 1 },
        createdAt: '2026-01-01T00:00:01.000Z',
      },
      {
        clientId: 'a-1',
        role: 'assistant',
        content: 'Start',
        isStreaming: true,
        createdAt: '2026-01-01T00:00:02.000Z',
      },
    ];
    const initial: SessionChatState = {
      ...EMPTY_SESSION_STATE,
      messages: base,
      streamingClientId: 'a-1',
      streamingText: 'Start',
      isStreaming: true,
    };

    const s1 = handleStreamEvent(initial, {
      sessionId: 's',
      type: 'text',
      persistId: 'a-1',
      data: { text: ' one', isFinal: false },
    });
    expect(s1.messages.some((m) => m.clientId === '__codex_reconnect_pending__')).toBe(false);
    expect(s1.messages).toHaveLength(2);

    const s2 = handleStreamEvent(s1, {
      sessionId: 's',
      type: 'text',
      persistId: 'a-1',
      data: { text: ' two', isFinal: false },
    });
    const s3 = handleStreamEvent(s2, {
      sessionId: 's',
      type: 'text',
      persistId: 'a-1',
      data: { text: ' three', isFinal: false },
    });

    expect(getSharedSingleIndexReplacement(s1.messages, s3.messages)).toBe(1);
    expect(isStreamingTextOnlyUpdate(s1.messages, s3.messages)).toBe(true);
    expect(isStreamingContentOnlyUpdate(s1.messages, s3.messages)).toBe(true);
    expect(s3.messages[1].content).toBe('Start one two three');
  });

  it('skips subscribeLight callbacks during streaming deltas and notifies on light state transitions', () => {
    const sid = 'light-sub-invariants';
    makerChatStore.purgeSession(sid);
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid,
      type: 'text',
      persistId: 'live-1',
      data: { text: 'Hello', isFinal: false },
    });

    const lightListener = vi.fn();
    const unsubLight = makerChatStore.subscribeLight(sid, lightListener);
    try {
      const snapBefore = makerChatStore.getLightSnapshot(sid);
      for (let i = 0; i < 20; i++) {
        onEvent?.({
          sessionId: sid,
          persistId: 'live-1',
          event: { type: 'text', source: 'claude-code', data: { text: ` w${i}`, isFinal: false } },
        });
        vi.advanceTimersByTime(16);
      }
      expect(lightListener).not.toHaveBeenCalled();
      expect(makerChatStore.getLightSnapshot(sid)).toBe(snapBefore);

      makerChatStore.__applyStatusUpdateForTest(sid, {
        sessionId: sid,
        status: 'Running',
        tokenUsage: 0,
        contextTokens: 0,
        contextWindow: 0,
        isRunning: true,
      });
      expect(lightListener).toHaveBeenCalledTimes(1);
      expect(makerChatStore.getLightSnapshot(sid).agentStatus.isRunning).toBe(true);
    } finally {
      unsubLight();
      makerChatStore.purgeSession(sid);
    }
  });

  it('keeps mergeMessages fast path consistent with chronological ordering, hydration, and oldestMessageRow', () => {
    const m1: ChatMessage = {
      clientId: 'm-1',
      role: 'user',
      content: 'first',
      createdAt: '2026-01-01T00:00:01.000Z',
      rowid: 1,
    };
    const m2: ChatMessage = {
      clientId: 'm-2',
      role: 'assistant',
      content: 'second',
      createdAt: '2026-01-01T00:00:02.000Z',
      rowid: 2,
    };
    const m3: ChatMessage = {
      clientId: 'm-3',
      role: 'assistant',
      content: 'third',
      createdAt: '2026-01-01T00:00:03.000Z',
      rowid: 3,
    };
    const earlier: ChatMessage = {
      clientId: 'm-0',
      role: 'user',
      content: 'zero',
      createdAt: '2026-01-01T00:00:00.500Z',
      rowid: 0,
    };

    const merged1 = makerChatStore.__mergeMessagesForTest([m1, m2], []);
    const merged2 = makerChatStore.__mergeMessagesForTest([m3], merged1);
    expect(merged2.map((m) => m.clientId)).toEqual(['m-1', 'm-2', 'm-3']);

    const hydratedSame = makerChatStore.__mergeMessagesForTest([m3], merged2);
    expect(hydratedSame).toBe(merged2);

    const hydratedUpdated = makerChatStore.__mergeMessagesForTest(
      [{ ...m2, content: 'second-updated' }],
      merged2,
    );
    expect(hydratedUpdated.map((m) => m.clientId)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(hydratedUpdated[1].content).toBe('second-updated');

    const insertedEarlier = makerChatStore.__mergeMessagesForTest([earlier], merged2);
    expect(insertedEarlier.map((m) => m.clientId)).toEqual(['m-0', 'm-1', 'm-2', 'm-3']);

    const oldestFirst = makerChatStore.__oldestMessageRowForTest(
      [
        { id: 'b', clientId: 'b', sessionId: 's', role: 'user', content: '', toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:02.000Z' },
        { id: 'a1', clientId: 'a1', sessionId: 's', role: 'user', content: '', toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:01.000Z' },
        { id: 'a2', clientId: 'a2', sessionId: 's', role: 'user', content: '', toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:01.000Z' },
      ],
      'oldest-first',
    );
    expect(oldestFirst?.id).toBe('a1');

    const newestFirst = makerChatStore.__oldestMessageRowForTest(
      [
        { id: 'b', clientId: 'b', sessionId: 's', role: 'user', content: '', toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:02.000Z' },
        { id: 'a1', clientId: 'a1', sessionId: 's', role: 'user', content: '', toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:01.000Z' },
        { id: 'a2', clientId: 'a2', sessionId: 's', role: 'user', content: '', toolUseId: null, agentMeta: null, createdAt: '2026-01-01T00:00:01.000Z' },
      ],
      'newest-first',
    );
    expect(newestFirst?.id).toBe('a2');
  });

  it('reuses array identity in voiceCall, selectVisibleMessages, attachBotStartedTasks, and appendPendingQueueItems', () => {
    const msgs: ChatMessage[] = [
      { clientId: 'u-1', role: 'user', content: 'Hi' },
      { clientId: 'a-1', role: 'assistant', content: 'Hello', isStreaming: true },
    ];
    expect(visibleVoiceCallMessages(msgs, null)).toBe(msgs);
    expect(selectVisibleMessages(msgs)).toBe(msgs);

    const nextMsgs: ChatMessage[] = [msgs[0], { ...msgs[1], content: 'Hello world' }];
    recordSingleIndexReplacement(msgs, nextMsgs, 1);
    expect(visibleVoiceCallMessages(nextMsgs, null)).toBe(nextMsgs);
    expect(selectVisibleMessages(nextMsgs)).toBe(nextMsgs);

    const items: RenderItem[] = [
      { type: 'message', key: 'msg-u-1', message: msgs[0] },
      { type: 'message', key: 'msg-a-1', message: msgs[1] },
    ];
    expect(attachBotStartedTasks(items)).toBe(items);
    expect(appendPendingQueueItems(items, [], msgs)).toBe(items);
  });

  it('matches full normalizeExcerpt output across long streaming markdown, links, and comments', () => {
    const reference = (raw: string) => {
      let stripped = raw;
      for (let i = 0; i < 8; i++) {
        const next = stripped.replace(/<!--[\s\S]*?-->/g, '');
        if (next === stripped) break;
        stripped = next;
      }
      return clipPreviewText(
        stripped
          .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
          .replace(/^#{1,6}\s+/gm, '')
          .replace(/^>\s?/gm, '')
          .replace(/^[-+]\s+/gm, '')
          .replace(/[*`]/g, '')
          .replace(/\s+/g, ' ')
          .trim(),
        NAV_RAIL_EXCERPT_MAX_CHARS,
      );
    };

    const samples = [
      '## Result  ' + '这是**单段**长文，包含 `code` 和空白。 '.repeat(200),
      '*'.repeat(1100) + 'Visible text after a long run of markup',
      '[long label ' + 'x'.repeat(1200) + '](https://example.com)',
      '[link](https://example.com/' + 'y'.repeat(1200) + ') visible',
      'Intro <!--' + 'z'.repeat(1200) + '--> visible',
      'Unfinished [link](https://example.com/' + 'x'.repeat(1200),
      'Text <!-- unfinished ' + 'y'.repeat(1200),
      '表情🙂'.repeat(500) + '<!-- hidden -->',
      ...['\r', '\u2028', '\u2029'].map((breakChar) =>
        'a'.repeat(198) + ' '.repeat(824) + breakChar + '# Title',
      ),
      '# Heading\n\n' + 'Streaming paragraph with **bold** and [a link](https://example.com).\n'.repeat(40),
      'Intro\n<!-- hidden comment spanning\nmultiple lines -->\n' + 'Body line.\n'.repeat(40),
      'Prefix [unclosed bracket\n' + 'More text '.repeat(120) + '](https://example.com)',
      '[说明 (详情) ' + 'x'.repeat(500) + '\n' + 'y'.repeat(600) + '](https://example.com)',
      '[ok](https://a.com) [说明 (详情) ' + 'x'.repeat(500) + '\n' + 'y'.repeat(600) + '](https://example.com)',
      '[说明 (详情)](https://example.com/' + 'x'.repeat(500) + '\n' + 'y'.repeat(600) + ')',
      'a'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 2) + '\n#\n' + 'b'.repeat(900),
      'a'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 2) + '\n-\n' + 'b'.repeat(900),
      '   \n'.repeat(400) + 'Actual content after blank lines',
      ' '.repeat(824) + '字'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 1) + '😀' + 'x'.repeat(50),
      'a'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 2) + ' '.repeat(825) + '😀' + 'x'.repeat(50),
      '*'.repeat(824) + '字'.repeat(NAV_RAIL_EXCERPT_MAX_CHARS - 1) + '😀' + 'x'.repeat(50),
    ];
    for (const sample of samples) {
      expect(normalizeExcerpt(sample)).toBe(reference(sample));
    }
  });

  it('prevents redundant React re-renders in taskInputs, estimatedValue, and quotaInsights during streaming deltas', () => {
    const sid = 'react-hooks-perf-invariant';
    makerChatStore.purgeSession(sid);
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid,
      type: 'text',
      persistId: 'u-0',
      data: { text: 'Prior answer', isFinal: true },
    });
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid,
      type: 'text',
      persistId: 'live-a',
      data: { text: 'Initial stream', isFinal: false },
    });

    let taskInputsRenders = 0;
    let estimatedValueRenders = 0;
    let quotaInsightsRenders = 0;

    const hTasks = renderHook(() => {
      taskInputsRenders++;
      return useSessionTaskInputs(sid, false);
    });
    const hEst = renderHook(() => {
      estimatedValueRenders++;
      return useSessionEstimatedAmounts(sid, true);
    });
    const hQuota = renderHook(() => {
      quotaInsightsRenders++;
      return useSessionQuotaInsights({ sessionId: sid, enabled: true });
    });

    act(() => {
      vi.advanceTimersByTime(0);
    });
    taskInputsRenders = 0;
    estimatedValueRenders = 0;
    quotaInsightsRenders = 0;

    for (let i = 0; i < 30; i++) {
      act(() => {
        onEvent?.({
          sessionId: sid,
          persistId: 'live-a',
          event: { type: 'text', source: 'claude-code', data: { text: ` token${i}`, isFinal: false } },
        });
        vi.advanceTimersByTime(16);
      });
    }

    expect(taskInputsRenders).toBe(0);
    expect(estimatedValueRenders).toBe(0);
    expect(quotaInsightsRenders).toBe(0);

    act(() => {
      onEvent?.({
        sessionId: sid,
        event: { type: 'done', source: 'claude-code', data: {} },
      });
    });

    expect(taskInputsRenders).toBeGreaterThan(0);
    expect(estimatedValueRenders).toBeGreaterThan(0);
    expect(quotaInsightsRenders).toBeGreaterThan(0);

    hTasks.unmount();
    hEst.unmount();
    hQuota.unmount();
    makerChatStore.purgeSession(sid);
  });
});
