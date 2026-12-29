// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import {
  cloudTranscriptMessageToChatMessage,
  isCompanionCloudScrollbackEligible,
  mergeCloudPrependMessages,
  resolveCompanionCloudScrollbackBotId,
  useCompanionCloudScrollback,
} from '../useCompanionCloudScrollback';

const mocks = vi.hoisted(() => ({
  cloud: {
    enabled: true,
    selfDeviceId: 'desk',
    humanActorId: 'human',
    actors: [{ id: 'actor-1', externalId: 'bot-mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', localPrunedBefore: 10_000 }],
    demotedBotIds: [],
  } as CompanionCloudSnapshot,
  getCompanionTranscript: vi.fn(),
  localMessages: [] as ChatMessage[],
}));

vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => mocks.cloud,
  companionCloudApi: () => ({ getCompanionTranscript: mocks.getCompanionTranscript }),
}));

describe('useCompanionCloudScrollback', () => {
  beforeEach(() => {
    mocks.cloud = {
      enabled: true,
      selfDeviceId: 'desk',
      humanActorId: 'human',
      actors: [{ id: 'actor-1', externalId: 'bot-mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', localPrunedBefore: 10_000 }],
      demotedBotIds: [],
    };
    mocks.localMessages = [
      { id: 'loc-1', clientId: 'local-1', role: 'user', content: 'recent user', createdAt: new Date(10_000).toISOString() },
      { id: 'loc-2', clientId: 'chat-direct:exec-1:m-direct', role: 'user', content: 'direct msg', createdAt: new Date(11_000).toISOString() },
    ];
    mocks.getCompanionTranscript.mockReset();
    vi.spyOn(makerChatStore, 'getSnapshot').mockImplementation(() => ({ messages: mocks.localMessages } as never));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['search', 'time', 'local page'] as const)('discards a queued %s lookup when leaving a paused companion', async mode => {
    let resolvePage!: (page: { messages: [] }) => void;
    if (mode !== 'local page') {
      mocks.getCompanionTranscript.mockReturnValueOnce(new Promise(resolve => { resolvePage = resolve; }));
    }
    mocks.getCompanionTranscript.mockResolvedValueOnce({
      messages: [{ id: 'old', seq: '1', role: 'user', text: 'previous chat', createdAt: 1000 }],
    });
    const { result, rerender } = renderHook((sessionId: string) => {
      const botId = resolveCompanionCloudScrollbackBotId({
        botChatIdentity: null, companionStatus: 'paused', remoteDeviceId: null, readOnly: false, sideChatCreatedAt: null,
        session: { status: 'active', companion: sessionId === 'first' ? { role: 'canonical', id: 'bot-mia' } : null },
      });
      return useCompanionCloudScrollback({
        enabled: !!botId, botId, sessionId, localHasMore: false, clearedAtMs: null,
      });
    }, { initialProps: 'first' });

    const previous = result.current;
    let lookup!: Promise<boolean>;
    act(() => {
      if (mode === 'local page') return;
      void result.current.loadMore();
      lookup = mode === 'search'
        ? result.current.loadUntilMessage('cloud-history:old')
        : result.current.loadUpToTime(1000);
    });
    rerender('second');
    await act(async () => {
      if (mode === 'local page') lookup = previous.loadUpToTime(1000);
      resolvePage?.({ messages: [] });
      await lookup;
    });
    expect(result.current.messages).toEqual([]);
    expect(await lookup).toBe(false);
    expect(mocks.getCompanionTranscript).toHaveBeenCalledTimes(mode === 'local page' ? 0 : 1);
  });

  it('continues a queued search from the next page in the same session', async () => {
    mocks.getCompanionTranscript
      .mockResolvedValueOnce({
        messages: [{ id: 'recent', seq: '2', role: 'user', text: 'recent', createdAt: 2000 }],
        nextBefore: '2',
      })
      .mockResolvedValueOnce({
        messages: [{ id: 'old', seq: '1', role: 'user', text: 'older', createdAt: 1000 }],
      });
    const { result } = renderHook(() => useCompanionCloudScrollback({
      enabled: true, botId: 'bot-mia', sessionId: 'first', localHasMore: false, clearedAtMs: null,
    }));
    await act(async () => {
      void result.current.loadMore();
      expect(await result.current.loadUntilMessage('cloud-history:old')).toBe(true);
    });
    expect(result.current.messages.map(row => row.id)).toEqual(['cloud:old', 'cloud:recent']);
    expect(mocks.getCompanionTranscript).toHaveBeenLastCalledWith('bot-mia', '2');
  });

  it('activates only for active local-home cloud companions with localPrunedBefore', () => {
    expect(isCompanionCloudScrollbackEligible(mocks.cloud, 'bot-mia')).toBe(true);
    expect(isCompanionCloudScrollbackEligible({
      ...mocks.cloud,
      actors: [{ id: 'actor-1', externalId: 'bot-mia', name: 'Mia', avatar: null, homeDeviceId: 'desk' }],
    }, 'bot-mia')).toBe(false);
    expect(isCompanionCloudScrollbackEligible({ ...mocks.cloud, localOnly: [{ botId: 'bot-mia' }] }, 'bot-mia')).toBe(false);
    expect(isCompanionCloudScrollbackEligible({ ...mocks.cloud, demotedBotIds: ['bot-mia'] }, 'bot-mia')).toBe(false);
    expect(isCompanionCloudScrollbackEligible({
      ...mocks.cloud,
      actors: [{ id: 'actor-1', externalId: 'bot-mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop', localPrunedBefore: 10_000 }],
    }, 'bot-mia')).toBe(false);
  });

  it('deduplicates cloud messages against local client ids, direct receipts, mirrored timestamps, and clearedAt', () => {
    const cloudMessages = [
      cloudTranscriptMessageToChatMessage({ id: 'm-cleared', seq: '1', role: 'user', text: 'before clear', createdAt: 500 }),
      cloudTranscriptMessageToChatMessage({ id: 'm-old', seq: '2', role: 'assistant', text: 'cloud archive', createdAt: 5_000, attachments: [{ mediaId: 'att-1', name: 'report.pdf' }] }),
      cloudTranscriptMessageToChatMessage({ id: 'm-dup-time', seq: '3', role: 'user', text: 'recent user', createdAt: 10_000 }),
      cloudTranscriptMessageToChatMessage({ id: 'm-direct', seq: '4', role: 'user', text: 'direct msg', createdAt: 11_000 }),
    ];
    const merged = mergeCloudPrependMessages(cloudMessages, mocks.localMessages, 1_000);
    expect(merged.map((m) => [m.clientId, m.content])).toEqual([
      ['cloud-history:m-old', 'cloud archive\n[附件: report.pdf]'],
      ['local-1', 'recent user'],
      ['chat-direct:exec-1:m-direct', 'direct msg'],
    ]);
  });

  it('skips fully overlapping hot-window pages, prepends older cloud pages, and surfaces offline retry notice on failure', async () => {
    mocks.getCompanionTranscript
      .mockResolvedValueOnce({
        messages: [
          { id: 'm-dup', seq: '20', role: 'user', text: 'recent user', createdAt: 10_000 },
          { id: 'm-direct', seq: '21', role: 'user', text: 'direct msg', createdAt: 11_000 },
        ],
        nextBefore: '20',
      })
      .mockResolvedValueOnce({
        messages: [
          { id: 'm-older-1', seq: '10', role: 'user', text: 'older question', createdAt: 5_000 },
          { id: 'm-older-2', seq: '11', role: 'assistant', text: 'older answer', createdAt: 6_000 },
        ],
        nextBefore: '10',
      })
      .mockRejectedValueOnce(new Error('OFFLINE'))
      .mockResolvedValueOnce({
        messages: [
          { id: 'm-oldest', seq: '1', role: 'user', text: 'first message ever', createdAt: 2_000 },
        ],
      });

    const { result } = renderHook(() => useCompanionCloudScrollback({
      enabled: true,
      botId: 'bot-mia',
      sessionId: 'session-1',
      localHasMore: false,
      clearedAtMs: null,
    }));

    expect(result.current.eligible).toBe(true);
    expect(result.current.hasMoreCloud).toBe(true);
    expect(result.current.offlineNotice).toBe(false);

    let advanced = false;
    await act(async () => { advanced = await result.current.loadMore(); });
    expect(advanced).toBe(true);
    expect(mocks.getCompanionTranscript).toHaveBeenNthCalledWith(1, 'bot-mia', undefined);
    expect(mocks.getCompanionTranscript).toHaveBeenNthCalledWith(2, 'bot-mia', '20');
    expect(result.current.messages.map((m) => m.clientId)).toEqual(['cloud-history:m-older-1', 'cloud-history:m-older-2']);
    expect(result.current.hasMoreCloud).toBe(true);

    await act(async () => { advanced = await result.current.loadMore(); });
    expect(advanced).toBe(false);
    expect(result.current.offlineNotice).toBe(true);
    expect(result.current.hasMoreCloud).toBe(false);

    await act(async () => { advanced = await result.current.retry(); });
    expect(advanced).toBe(true);
    expect(result.current.offlineNotice).toBe(false);
    expect(result.current.hasMoreCloud).toBe(false);
    expect(result.current.messages.map((m) => m.clientId)).toEqual([
      'cloud-history:m-oldest',
      'cloud-history:m-older-1',
      'cloud-history:m-older-2',
    ]);
  });

  it('interleaves cloud messages chronologically with preserved local tool steps and resets on clearedAtMs change', async () => {
    const localWithTools: ChatMessage[] = [
      { id: 't-use', clientId: 'tool-1', role: 'tool_use', content: '{}', createdAt: new Date(5_100).toISOString() },
      { id: 't-res', clientId: 'tool-2', role: 'tool_result', content: '{}', createdAt: new Date(5_200).toISOString() },
      { id: 'loc-anchor', clientId: 'dm-anchor', role: 'assistant', content: 'pinned anchor', createdAt: new Date(6_000).toISOString() },
      { id: 'loc-hot', clientId: 'hot-1', role: 'user', content: 'hot prompt', createdAt: new Date(10_000).toISOString() },
    ];
    const cloudRows: ChatMessage[] = [
      cloudTranscriptMessageToChatMessage({ id: 'm-q', seq: '1', role: 'user', text: 'old question', createdAt: 5_000 }),
      cloudTranscriptMessageToChatMessage({ id: 'm-a', seq: '2', role: 'assistant', text: 'old answer', createdAt: 5_300 }),
      cloudTranscriptMessageToChatMessage({ id: 'm-after-anchor', seq: '3', role: 'user', text: 'follow up', createdAt: 7_000 }),
    ];
    const merged = mergeCloudPrependMessages(cloudRows, localWithTools, null);
    expect(merged.map((m) => m.clientId)).toEqual([
      'cloud-history:m-q',
      'tool-1',
      'tool-2',
      'cloud-history:m-a',
      'dm-anchor',
      'cloud-history:m-after-anchor',
      'hot-1',
    ]);

    mocks.getCompanionTranscript.mockResolvedValueOnce({
      messages: [{ id: 'm-pre-clear', seq: '5', role: 'user', text: 'before clear', createdAt: 5_000 }],
    });
    const { result, rerender } = renderHook(
      ({ clearedAtMs }: { clearedAtMs: number | null }) => useCompanionCloudScrollback({
        enabled: true,
        botId: 'bot-mia',
        sessionId: 'session-1',
        localHasMore: false,
        clearedAtMs,
      }),
      { initialProps: { clearedAtMs: null as number | null } },
    );
    await act(async () => { await result.current.loadMore(); });
    expect(result.current.messages).toHaveLength(1);

    rerender({ clearedAtMs: 8_000 });
    expect(result.current.messages).toEqual([]);
  });

  it('keeps cloud scrollback enabled when /clear ends before the local prune boundary', async () => {
    mocks.getCompanionTranscript.mockResolvedValueOnce({
      messages: [{ id: 'm-boundary', seq: '10', role: 'assistant', text: 'at prune boundary', createdAt: 10_000 }],
    });
    const { result, rerender } = renderHook(
      ({ clearedAtMs }: { clearedAtMs: number | null }) => useCompanionCloudScrollback({
        enabled: true,
        botId: 'bot-mia',
        sessionId: 'session-1',
        localHasMore: false,
        clearedAtMs,
      }),
      { initialProps: { clearedAtMs: null as number | null } },
    );
    rerender({ clearedAtMs: 9_999 });
    expect(result.current.eligible).toBe(true);
    expect(result.current.localPrunedBefore).toBe(10_000);
    expect(result.current.hasMoreCloud).toBe(true);
    expect(result.current.offlineNotice).toBe(false);
    let advanced = false;
    await act(async () => { advanced = await result.current.loadMore(); });
    expect(advanced).toBe(true);
    expect(result.current.messages.map((m) => m.clientId)).toEqual(['cloud-history:m-boundary']);
  });

  it('locates a cloud-history search hit at the local prune boundary when /clear ends before it', async () => {
    mocks.getCompanionTranscript.mockResolvedValueOnce({
      messages: [{ id: 'm-target', seq: '10', role: 'assistant', text: 'at prune boundary', createdAt: 10_000 }],
    });
    const { result, rerender } = renderHook(
      ({ clearedAtMs }: { clearedAtMs: number | null }) => useCompanionCloudScrollback({
        enabled: true,
        botId: 'bot-mia',
        sessionId: 'session-1',
        localHasMore: false,
        clearedAtMs,
      }),
      { initialProps: { clearedAtMs: null as number | null } },
    );
    rerender({ clearedAtMs: 9_999 });
    let located = false;
    await act(async () => { located = await result.current.loadUntilMessage('cloud-history:m-target'); });
    expect(located).toBe(true);
    expect(result.current.messages.map((m) => m.clientId)).toEqual(['cloud-history:m-target']);
  });

  it('disables cloud scrollback and clears the offline notice once /clear covers the local prune boundary', async () => {
    mocks.getCompanionTranscript.mockRejectedValueOnce(new Error('OFFLINE'));
    const { result, rerender } = renderHook(
      ({ clearedAtMs }: { clearedAtMs: number | null }) => useCompanionCloudScrollback({
        enabled: true,
        botId: 'bot-mia',
        sessionId: 'session-1',
        localHasMore: false,
        clearedAtMs,
      }),
      { initialProps: { clearedAtMs: null as number | null } },
    );
    expect(result.current.eligible).toBe(true);
    expect(result.current.hasMoreCloud).toBe(true);
    expect(result.current.offlineNotice).toBe(false);
    let advanced = true;
    await act(async () => { advanced = await result.current.loadMore(); });
    expect(advanced).toBe(false);
    expect(result.current.offlineNotice).toBe(true);
    expect(result.current.hasMoreCloud).toBe(false);
    rerender({ clearedAtMs: 10_000 });
    expect(result.current.eligible).toBe(false);
    expect(result.current.hasMoreCloud).toBe(false);
    expect(result.current.offlineNotice).toBe(false);
    expect(result.current.localPrunedBefore).toBeUndefined();
  });

  it('skips more than 10 overlapping pages, loads up to target timestamp, and locates cloud-history search hits', async () => {
    for (let i = 0; i < 12; i += 1) {
      mocks.getCompanionTranscript.mockResolvedValueOnce({
        messages: [{ id: `dup-${i}`, seq: String(200 - i), role: 'user', text: 'recent user', createdAt: 10_000 }],
        nextBefore: String(200 - i),
      });
    }
    mocks.getCompanionTranscript
      .mockResolvedValueOnce({
        messages: [{ id: 'm-mid', seq: '50', role: 'user', text: 'mid history', createdAt: 7_000 }],
        nextBefore: '50',
      })
      .mockResolvedValueOnce({
        messages: [{ id: 'm-target', seq: '20', role: 'assistant', text: 'search hit reply', createdAt: 3_000 }],
        nextBefore: '20',
      });

    const { result } = renderHook(() => useCompanionCloudScrollback({
      enabled: true,
      botId: 'bot-mia',
      sessionId: 'session-1',
      localHasMore: true,
      clearedAtMs: null,
    }));

    expect(result.current.localPrunedBefore).toBe(10_000);
    let advanced = false;
    await act(async () => { advanced = await result.current.loadUpToTime(7_000); });
    expect(advanced).toBe(true);
    expect(mocks.getCompanionTranscript).toHaveBeenCalledTimes(13);
    expect(result.current.messages.map((m) => m.clientId)).toEqual(['cloud-history:m-mid']);

    let located = false;
    await act(async () => { located = await result.current.loadUntilMessage('cloud-history:m-target'); });
    expect(located).toBe(true);
    expect(result.current.messages.map((m) => m.clientId)).toEqual([
      'cloud-history:m-target',
      'cloud-history:m-mid',
    ]);
  });

  it('resolves cloud scrollback bot id for ordinary views of active, paused, and error canonical companion sessions while excluding unsafe targets', () => {
    const activeBot = { id: 'bot-mia', canonicalChat: true, deviceId: undefined };
    const canonicalSession = { status: 'active', remoteHostId: null, companion: { id: 'bot-mia', role: 'canonical' } };

    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: activeBot,
      session: canonicalSession,
      companionStatus: 'active',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBe('bot-mia');
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: { ...activeBot, deviceId: 'laptop' },
      session: canonicalSession,
      companionStatus: 'active',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBeNull();
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: { ...activeBot, canonicalChat: false },
      session: canonicalSession,
      companionStatus: 'active',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBeNull();

    for (const status of ['active', 'paused', 'error'] as const) {
      expect(resolveCompanionCloudScrollbackBotId({
        botChatIdentity: null,
        session: canonicalSession,
        companionStatus: status,
        remoteDeviceId: undefined,
        readOnly: false,
        sideChatCreatedAt: undefined,
      })).toBe('bot-mia');
    }

    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: null,
      session: canonicalSession,
      companionStatus: 'deleting',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBeNull();
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: null,
      session: { ...canonicalSession, companion: { id: 'bot-mia', role: 'history' } },
      companionStatus: 'paused',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBeNull();
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: null,
      session: { ...canonicalSession, status: 'archived' },
      companionStatus: 'paused',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBeNull();
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: null,
      session: { ...canonicalSession, remoteHostId: 'host-1' },
      companionStatus: 'paused',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBeNull();
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: null,
      session: canonicalSession,
      companionStatus: 'paused',
      remoteDeviceId: 'laptop',
      readOnly: false,
      sideChatCreatedAt: undefined,
    })).toBeNull();
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: null,
      session: canonicalSession,
      companionStatus: 'paused',
      remoteDeviceId: undefined,
      readOnly: true,
      sideChatCreatedAt: undefined,
    })).toBeNull();
    expect(resolveCompanionCloudScrollbackBotId({
      botChatIdentity: null,
      session: canonicalSession,
      companionStatus: 'paused',
      remoteDeviceId: undefined,
      readOnly: false,
      sideChatCreatedAt: '2026-12-01T00:00:00.000Z',
    })).toBeNull();
  });
});
