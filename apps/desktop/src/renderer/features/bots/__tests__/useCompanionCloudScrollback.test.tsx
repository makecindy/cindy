// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import {
  cloudTranscriptMessageToChatMessage,
  isCompanionCloudScrollbackEligible,
  mergeCloudPrependMessages,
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

  it('keeps cloud-only messages in chronological order around local messages', () => {
    const cloudMessages = [
      cloudTranscriptMessageToChatMessage({ id: 'm-keyword', seq: '1', role: 'assistant', text: 'archived clue', createdAt: 10_500 }),
      cloudTranscriptMessageToChatMessage({ id: 'm-later', seq: '2', role: 'assistant', text: 'later clue', createdAt: 12_000 }),
    ];
    const merged = mergeCloudPrependMessages(cloudMessages, mocks.localMessages, null);
    expect(merged.map((m) => m.clientId)).toEqual([
      'local-1',
      'cloud-history:m-keyword',
      'chat-direct:exec-1:m-direct',
      'cloud-history:m-later',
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

  it('locates a cloud search hit by timestamp and prepends its page even when automatic scrollback is ineligible', async () => {
    mocks.cloud = {
      enabled: true,
      selfDeviceId: 'desk',
      humanActorId: 'human',
      actors: [{ id: 'actor-1', externalId: 'bot-mia', name: 'Mia', avatar: null, homeDeviceId: 'desk' }],
      demotedBotIds: [],
    };
    mocks.getCompanionTranscript.mockResolvedValueOnce({
      messages: [
        { id: 'm-old', seq: '10', role: 'assistant', text: 'archived keyword clue', createdAt: 5_000 },
        { id: 'm-next', seq: '11', role: 'user', text: 'newer in room', createdAt: 5_500 },
        { id: 'm-dup', seq: '12', role: 'user', text: 'recent user', createdAt: 10_000 },
      ],
      nextBefore: '10',
    });
    const { result } = renderHook(() => useCompanionCloudScrollback({
      enabled: false,
      locateEnabled: true,
      botId: 'bot-mia',
      sessionId: 'session-old',
      localHasMore: false,
      clearedAtMs: null,
    }));
    expect(result.current.eligible).toBe(false);
    let clientId: string | null = null;
    await act(async () => { clientId = await result.current.locateMessage('m-old', 5_000); });
    expect(mocks.getCompanionTranscript).toHaveBeenCalledExactlyOnceWith('bot-mia', '5001');
    expect(clientId).toBe('cloud-history:m-old');
    expect(result.current.messages.map((m) => m.clientId)).toEqual([
      'cloud-history:m-old',
      'cloud-history:m-next',
    ]);
  });
});
