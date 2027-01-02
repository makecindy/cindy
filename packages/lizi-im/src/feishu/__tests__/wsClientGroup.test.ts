import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

import { feishuEvents } from '../events.js';
import { createFeishuScope, runInScope } from '../moduleScope.js';
import type { IMMessageEvent } from '../../types.js';

type EventHandler = (data: unknown) => Promise<unknown> | unknown;

const mocks = {
  options: [] as Array<{ onReady?: () => void }>,
  start: vi.fn(async () => undefined),
  close: vi.fn(),
  bindClient: vi.fn(),
  unbindClient: vi.fn(),
  getBoundClient: vi.fn(() => null),
  sendText: vi.fn(async () => ({ messageId: 'om_sent' })),
  replyText: vi.fn(async () => ({ messageId: 'om_reply' })),
  openThread: vi.fn(
    async (): Promise<
      | { kind: 'opened'; messageId: string; threadId: string }
      | { kind: 'degraded' }
      | { kind: 'orphaned'; openerMessageId: string }
      | { kind: 'unconfirmed' }
    > => ({
      kind: 'opened',
      messageId: 'om_opener',
      threadId: 'omt_new',
    }),
  ),
  resolveReplyMessage: vi.fn<
    (
      messageId: string,
      expectedChatId: string,
    ) => Promise<{
      replyContext: {
        author: string;
        text: string;
        isBot?: boolean;
      };
    } | null>
  >(async () => null),
  pushReplyAnchor: vi.fn(),
  readGroupTopicThreadId: vi.fn<() => Promise<string | undefined>>(),
  pushPatchableOpener: vi.fn(),
  evictOpenThreadOutcome: vi.fn(),
  recallOwnMessage: vi.fn(async () => true),
  firstAllowed: vi.fn<() => string | null>(() => null),
  readOwnerOpenId: vi.fn<() => string | null>(() => null),
  clearOwner: vi.fn(),
  checkOwner: vi.fn((senderOpenId: string) => {
    void senderOpenId;
    return false;
  }),
  tryClaimOwner: vi.fn(() => false),
  eventHandlers: {} as Record<string, EventHandler>,
  log: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
};

vi.doMock('@larksuiteoapi/node-sdk', () => ({
  WSClient: class {
    readonly start = mocks.start;
    readonly close = mocks.close;

    constructor(options: { onReady?: () => void }) {
      mocks.options.push(options);
    }
  },
  EventDispatcher: class {
    register(handlers: Record<string, EventHandler>): this {
      mocks.eventHandlers = handlers;
      return this;
    }
  },
  LoggerLevel: { info: 'info' },
  Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' },
}));

vi.doMock('../outbound.js', () => ({
  bindClient: mocks.bindClient,
  unbindClient: mocks.unbindClient,
  retireOtherAccountCards: vi.fn(),
  isRetiredCardLane: vi.fn(() => false),
  getBoundClient: mocks.getBoundClient,
  getAccountEpoch: () => 1,
  sendText: mocks.sendText,
  replyText: mocks.replyText,
  openThread: mocks.openThread,
  resolveReplyMessage: mocks.resolveReplyMessage,
  pushReplyAnchor: mocks.pushReplyAnchor,
  readGroupTopicThreadId: mocks.readGroupTopicThreadId,
  pushPatchableOpener: mocks.pushPatchableOpener,
  evictOpenThreadOutcome: mocks.evictOpenThreadOutcome,
  recallOwnMessage: mocks.recallOwnMessage,
}));

vi.doMock('../ownerGuard.js', () => ({
  firstAllowed: mocks.firstAllowed,
  clear: mocks.clearOwner,
  check: mocks.checkOwner,
  tryClaimOwner: mocks.tryClaimOwner,
}));

vi.doMock('../storage.js', () => ({
  readOwnerOpenId: mocks.readOwnerOpenId,
}));

vi.doMock('../moduleScope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../moduleScope.js')>()),
  getLog: () => mocks.log,
}));

let wsClient: typeof import('../wsClient.js');

const credentials = {
  appId: 'cli_group_test',
  appSecret: 'secret',
  service: 'feishu' as const,
};

const BOT_OPEN_ID = 'ou_bot_self';
const OWNER = 'ou_owner';
const STRANGER = 'ou_stranger';

function groupMessage(overrides: {
  sender?: string;
  text?: string;
  mentions?: Array<{ key: string; id?: { open_id?: string }; name?: string }>;
  threadId?: string;
  parentId?: string;
  rootId?: string;
  messageId?: string;
  chatId?: string;
}) {
  return {
    sender: { sender_id: { open_id: overrides.sender ?? OWNER } },
    message: {
      message_id: overrides.messageId ?? 'om_msg1',
      chat_id: overrides.chatId ?? 'oc_chat1',
      ...(overrides.threadId ? { thread_id: overrides.threadId } : {}),
      ...(overrides.parentId ? { parent_id: overrides.parentId } : {}),
      ...(overrides.rootId ? { root_id: overrides.rootId } : {}),
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: overrides.text ?? '@_user_1 帮我看看' }),
      mentions: overrides.mentions ?? [
        { key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'Cindy' },
      ],
    },
  };
}

async function connect(): Promise<void> {
  const connecting = wsClient.start(credentials, { announceLifecycle: false });
  mocks.options.at(-1)?.onReady?.();
  await connecting;
  wsClient.setBotOpenIdForTest(BOT_OPEN_ID);
}

function collectEvents(): IMMessageEvent[] {
  const events: IMMessageEvent[] = [];
  feishuEvents.on('message', (e) => events.push(e));
  return events;
}

beforeEach(async () => {
  await wsClient.stop({ announceOffline: false, reason: 'test-reset' });
  wsClient.resetInboundDedupeForTest();
  mocks.options.length = 0;
  mocks.eventHandlers = {};
  vi.clearAllMocks();
  mocks.readGroupTopicThreadId.mockReset().mockResolvedValue(undefined);
  feishuEvents.removeAllListeners('message');
  mocks.firstAllowed.mockReturnValue(OWNER);
  mocks.checkOwner.mockImplementation((id: string) => id === OWNER);
  mocks.openThread.mockImplementation(async () => ({
    kind: 'opened',
    messageId: 'om_opener',
    threadId: 'omt_new',
  }));
  mocks.resolveReplyMessage.mockResolvedValue(null);
  mocks.replyText.mockImplementation(async () => ({ messageId: 'om_reply' }));
});

afterEach(async () => {
  await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
  feishuEvents.removeAllListeners('message');
});

beforeAll(async () => {
  await loadFeishuSdk();
  wsClient = await import('../wsClient.js');
});

afterAll(() => {
  vi.doUnmock('@larksuiteoapi/node-sdk');
  vi.doUnmock('../outbound.js');
  vi.doUnmock('../ownerGuard.js');
  vi.doUnmock('../storage.js');
  vi.doUnmock('../moduleScope.js');
});

describe('feishu group inbound gate', () => {
  it('drops group messages that do not mention the bot', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(
      groupMessage({ mentions: [{ key: '@_user_1', id: { open_id: 'ou_other' }, name: 'X' }] }),
    );
    expect(events).toHaveLength(0);
  });

  it('drops all group messages while bot open_id is unknown', async () => {
    await connect();
    wsClient.setBotOpenIdForTest(null);
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({}));
    expect(events).toHaveLength(0);
  });

  it('retries bot open_id lookup after a transient failure and then admits a group mention', async () => {
    vi.useFakeTimers();
    const request = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('temporary lookup failure'), { code: 'TEMPORARY' }))
      .mockResolvedValueOnce({ bot: { open_id: BOT_OPEN_ID } });
    mocks.getBoundClient.mockReturnValue({ request } as never);
    try {
      const connecting = wsClient.start(credentials, { announceLifecycle: false });
      mocks.options.at(-1)?.onReady?.();
      await connecting;
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));

      const events = collectEvents();
      await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({}));
      expect(events).toHaveLength(1);
    } finally {
      mocks.getBoundClient.mockReturnValue(null);
      vi.useRealTimers();
    }
  });

  it('does not reschedule an open_id lookup after its connection generation is stopped', async () => {
    vi.useFakeTimers();
    let rejectOld!: (reason?: unknown) => void;
    const oldRequest = vi.fn(() => new Promise((_, reject) => { rejectOld = reject; }));
    const newRequest = vi.fn().mockResolvedValue({ bot: { open_id: BOT_OPEN_ID } });
    try {
      mocks.getBoundClient.mockReturnValue({ request: oldRequest } as never);
      const first = wsClient.start(credentials, { announceLifecycle: false });
      mocks.options.at(-1)?.onReady?.();
      await first;
      await Promise.resolve();
      expect(oldRequest).toHaveBeenCalledOnce();

      await wsClient.stop({ announceOffline: false, reason: 'test-generation-change' });
      mocks.getBoundClient.mockReturnValue({ request: newRequest } as never);
      const second = wsClient.start(credentials, { announceLifecycle: false });
      mocks.options.at(-1)?.onReady?.();
      await second;
      await Promise.resolve();
      rejectOld(new Error('old connection failed'));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(oldRequest).toHaveBeenCalledOnce();
      expect(newRequest).toHaveBeenCalledOnce();
    } finally {
      mocks.getBoundClient.mockReturnValue(null);
      vi.useRealTimers();
    }
  });

  it('never TOFU-claims owner from a group mention', async () => {
    mocks.firstAllowed.mockReturnValue(null);
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({}));
    expect(mocks.tryClaimOwner).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('replies politely to a non-owner mention with per-user cooldown, no turn', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({ sender: STRANGER }));
    await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({ sender: STRANGER }));
    expect(mocks.replyText).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('owner mention stays in the main timeline without creating a topic', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({}));

    expect(mocks.openThread).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.senderId).toBe('g/oc_chat1');
    expect(event.chatId).toBe('oc_chat1');
    expect(event.text).toBe('帮我看看');
    expect(event.speaker).toEqual({ id: OWNER, name: '', isOwner: true });
    expect(event.replyContext).toBeUndefined();
    expect(mocks.resolveReplyMessage).not.toHaveBeenCalled();
    expect(mocks.pushReplyAnchor).toHaveBeenCalledWith('g/oc_chat1', 'om_msg1');

    expect(mocks.pushPatchableOpener).not.toHaveBeenCalled();

    expect(event.groupContextLane).toBeUndefined();
  });

  it('main-stream reply mention resolves parent_id as exact context without turning a quoted reply into a topic', async () => {
    mocks.resolveReplyMessage.mockResolvedValueOnce({
      replyContext: {
        author: '张乾',
        text: 'Omarchy Quattro 发布了！https://omarchy.org',
      },
    });
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(
      groupMessage({ parentId: 'om_parent', rootId: 'om_root_ignored' }),
    );

    expect(mocks.resolveReplyMessage).toHaveBeenCalledWith('om_parent', 'oc_chat1');
    expect(events).toHaveLength(1);
    expect(events[0]!.replyContext).toEqual({
      author: '张乾',
      text: 'Omarchy Quattro 发布了！https://omarchy.org',
    });
    expect(events[0]!.senderId).toBe('g/oc_chat1');
    expect(mocks.openThread).not.toHaveBeenCalled();
  });

  it('logs only group replies missing thread_id and routes ordinary quotes to the main stream without a topic lookup', async () => {
    await connect();
    const events = collectEvents();
    const receive = mocks.eventHandlers['im.message.receive_v1']!;
    const quote = groupMessage({ parentId: 'om_root', rootId: 'om_root', messageId: 'om_quote' });
    const unmentioned = groupMessage({ rootId: 'om_root', mentions: [], messageId: 'om_unmentioned' });
    unmentioned.message.message_type = 'ou_private_value';
    const direct = groupMessage({ parentId: 'om_dm_parent', messageId: 'om_direct' });
    direct.message.chat_type = 'p2p';
    await receive(quote);
    await receive(quote);
    await receive(unmentioned);
    await receive(groupMessage({ messageId: 'om_flat' }));
    await receive(groupMessage({ threadId: 'omt_native', messageId: 'om_native', rootId: 'om_native_root' }));
    await receive(direct);

    expect(mocks.readGroupTopicThreadId).not.toHaveBeenCalled();
    expect(mocks.resolveReplyMessage.mock.calls).toEqual([
      ['om_root', 'oc_chat1'], ['om_dm_parent', 'oc_chat1'],
    ]);
    expect(events.map(event => event.senderId)).toEqual(['g/oc_chat1', 'g/oc_chat1', 'g/oc_chat1/omt_native', OWNER]);
    expect(mocks.pushReplyAnchor).toHaveBeenLastCalledWith('g/oc_chat1/omt_native', 'om_native', 'om_native_root');
    expect(mocks.log.info.mock.calls.filter(([name]) => name === 'feishu_topic_evidence_missing_thread_id')).toEqual([
      ['feishu_topic_evidence_missing_thread_id', {
        has_root: true, has_parent: true, root_eq_parent: true, message_type: 'text', mentioned_bot: true, dispatched: true,
      }],
      ['feishu_topic_evidence_missing_thread_id', {
        has_root: true, has_parent: false, root_eq_parent: false, message_type: 'other', mentioned_bot: false, dispatched: false,
      }],
    ]);
  });

  it('delivers private reply context without changing the direct lane', async () => {
    mocks.resolveReplyMessage.mockResolvedValueOnce({ replyContext: { author: 'Alice', text: 'quoted text' } });
    await connect();
    const events = collectEvents();
    const incoming = groupMessage({ parentId: 'om_parent', text: 'explain this' });
    incoming.message.chat_type = 'p2p';
    await mocks.eventHandlers['im.message.receive_v1']!(incoming);
    expect(events[0]).toMatchObject({ senderId: OWNER, replyContext: { text: 'quoted text' } });
    expect(mocks.resolveReplyMessage).toHaveBeenCalledWith('om_parent', 'oc_chat1');
  });

  it('emits an unsupported entry for a private card with no readable text instead of dropping it (#9245)', async () => {
    await connect();
    const events = collectEvents();
    const incoming = groupMessage({});
    incoming.message.chat_type = 'p2p';
    incoming.message.message_type = 'interactive';
    incoming.message.content = JSON.stringify({ type: 'template', data: { template_id: 'ctp_alert' } });
    incoming.message.mentions = [];
    await mocks.eventHandlers['im.message.receive_v1']!(incoming);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      senderId: OWNER,
      text: '',
      attachments: [],
      unsupported: [{ type: 'interactive', label: '卡片消息' }],
    });
  });

  it('fetches directly received merged forwards instead of silently dropping them', async () => {
    mocks.resolveReplyMessage.mockResolvedValueOnce({ replyContext: { author: 'Alice', text: 'forwarded content' } });
    await connect();
    const events = collectEvents();
    const incoming = groupMessage({});
    incoming.message.chat_type = 'p2p';
    incoming.message.message_type = 'merge_forward';
    incoming.message.content = 'Merged and Forwarded Message';
    await mocks.eventHandlers['im.message.receive_v1']!(incoming);
    expect(events[0]).toMatchObject({ text: '[合并转发消息]', replyContext: { text: 'forwarded content' } });
    expect(mocks.resolveReplyMessage).toHaveBeenCalledWith('om_msg1', 'oc_chat1');
  });

  it('main-stream reply fetch failure keeps the existing group-history fallback', async () => {
    mocks.resolveReplyMessage.mockResolvedValueOnce(null);
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(
      groupMessage({ parentId: 'om_deleted_parent' }),
    );

    expect(events).toHaveLength(1);
    expect(events[0]!.replyContext).toBeUndefined();
    expect(events[0]!.groupContextLane).toBeUndefined();
    expect(mocks.openThread).not.toHaveBeenCalled();
  });

  it('releases unfinished quoted-message lookup on reconnect without duplicating the turn', async () => {
    let resolveOld!: (value: null) => void;
    mocks.resolveReplyMessage.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    await connect();
    const events = collectEvents();
    const message = groupMessage({ parentId: 'om_parent' });
    const oldHandling = mocks.eventHandlers['im.message.receive_v1']!(message);
    await vi.waitFor(() => expect(mocks.resolveReplyMessage).toHaveBeenCalledTimes(1));
    await wsClient.stop({ announceOffline: false, reason: 'test-reconnect' });
    await connect();
    await mocks.eventHandlers['im.message.receive_v1']!(message);
    expect(events).toHaveLength(1);
    resolveOld(null);
    await oldHandling;
    await mocks.eventHandlers['im.message.receive_v1']!(message);
    expect(events).toHaveLength(1);
    expect(mocks.pushReplyAnchor).toHaveBeenCalledExactlyOnceWith('g/oc_chat1', 'om_msg1');
  });

  it('drops duplicate delivery of the same message (one turn per message)', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({}));
    await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({}));

    expect(events).toHaveLength(1);
    expect(mocks.openThread).not.toHaveBeenCalled();
    expect(mocks.pushReplyAnchor).toHaveBeenCalledTimes(1);
  });

  it.each(['media', 'file'])('standalone %s video does not invoke a group task or fetch resources', async (messageType) => {
    await connect();
    const events = collectEvents();
    const raw = groupMessage({ mentions: [] });
    raw.message.message_type = messageType;
    raw.message.content = JSON.stringify({ file_key: 'file_clip', file_name: 'clip.mp4' });
    await mocks.eventHandlers['im.message.receive_v1']!(raw);
    expect(events).toHaveLength(0);
    expect(mocks.resolveReplyMessage).not.toHaveBeenCalled();
  });

  it('routes topic mentions unchanged even when Feishu also supplies parent_id', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(
      groupMessage({ threadId: 'omt_topic7', parentId: 'om_topic_parent' }),
    );
    expect(events[0]!.senderId).toBe('g/oc_chat1/omt_topic7');
    expect(events[0]!.feishuTopicParentId).toBe('om_topic_parent');
    expect(events[0]!.groupContextLane).toBeUndefined();
    expect(events[0]!.replyContext).toBeUndefined();
    expect(mocks.pushReplyAnchor).toHaveBeenCalledWith('g/oc_chat1/omt_topic7', 'om_msg1', undefined);
    expect(mocks.openThread).not.toHaveBeenCalled();
    expect(mocks.resolveReplyMessage).not.toHaveBeenCalled();
  });

  it('remembers the root of a newly opened group topic', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(
      groupMessage({ threadId: 'omt_new', messageId: 'om_opener' }),
    );

    expect(events[0]!.feishuTopicRootId).toBe('om_opener');
    expect(mocks.pushReplyAnchor).toHaveBeenCalledWith('g/oc_chat1/omt_new', 'om_opener', 'om_opener');
  });

  it('replaces other-user mention placeholders with sanitized display names', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!(
      groupMessage({
        text: '@_user_1 问下 @_user_2 的进度',
        mentions: [
          { key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'Cindy' },
          { key: '@_user_2', id: { open_id: 'ou_alice' }, name: 'Al\u0007ice' },
        ],
      }),
    );
    expect(events[0]!.text).toBe('问下 @Al ice 的进度');
  });

  it('keeps p2p flow unchanged (owner gate + plain senderId, no speaker)', async () => {
    await connect();
    const events = collectEvents();
    await mocks.eventHandlers['im.message.receive_v1']!({
      sender: { sender_id: { open_id: OWNER } },
      message: {
        message_id: 'om_dm',
        chat_id: 'oc_p2p',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '私聊消息' }),
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.senderId).toBe(OWNER);
    expect(events[0]!.speaker).toBeUndefined();
    expect(events[0]!.verifiedOwnerRespondentId).toBe(OWNER);
    expect(mocks.pushReplyAnchor).not.toHaveBeenCalled();
  });

  it('guest group access never grants private-message access', async () => {
    await runInScope(createFeishuScope({ host: null, guests: true }), async () => {
      try {
        await connect();
        const events = collectEvents();
        const dm = groupMessage({ sender: STRANGER, messageId: 'om_guest_dm', text: '最近更新的有哪些项目' });
        dm.message.chat_type = 'p2p';
        await mocks.eventHandlers['im.message.receive_v1']!(dm);
        expect(events).toHaveLength(0);

        dm.sender.sender_id.open_id = OWNER;
        dm.message.message_id = 'om_owner_dm';
        await mocks.eventHandlers['im.message.receive_v1']!(dm);
        await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({ sender: STRANGER, messageId: 'om_guest_group' }));
        expect(events.map((event) => event.senderId)).toEqual([OWNER, 'g/oc_chat1']);
        expect(events[1].speaker?.isOwner).toBe(false);
        expect(events[1].verifiedOwnerRespondentId).toBeUndefined();
      } finally {
        await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
        feishuEvents.removeAllListeners('message');
      }
    });
  });

  it('per-group guest access admits members only in the allowed group', async () => {
    await runInScope(createFeishuScope({ host: null, guests: (chatId) => chatId === 'oc_open' }), async () => {
      try {
        await connect();
        const events = collectEvents();
        const open = groupMessage({ sender: STRANGER, messageId: 'om_open' });
        open.message.chat_id = 'oc_open';
        await mocks.eventHandlers['im.message.receive_v1']!(open);
        await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({ sender: STRANGER, messageId: 'om_closed' }));
        expect(events.map((event) => [event.senderId, event.speaker?.isOwner])).toEqual([['g/oc_open', false]]);
        expect(mocks.replyText).toHaveBeenCalledTimes(1);
      } finally {
        await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
        feishuEvents.removeAllListeners('message');
      }
    });
  });

  it('looks up earlier member access before refusing, and refuses only that message when it fails', async () => {
    const open = new Set<string>();
    const prepareGuests = vi.fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementation(async () => { open.add('oc_old'); });
    await runInScope(createFeishuScope({ host: null, guests: (chatId) => open.has(chatId), prepareGuests }), async () => {
      try {
        await connect();
        const events = collectEvents();
        const send = (messageId: string, chatId: string, sender = STRANGER) =>
          mocks.eventHandlers['im.message.receive_v1']!(groupMessage({ sender, messageId, chatId }));
        await send('om_owner', 'oc_old', OWNER);
        expect(prepareGuests).not.toHaveBeenCalled();
        await send('om_failed', 'oc_old');
        await send('om_retry', 'oc_old');
        await send('om_known', 'oc_old');
        await send('om_new', 'oc_new');
        expect(events.map((event) => event.messageId)).toEqual(['om_owner', 'om_retry', 'om_known']);
        expect(prepareGuests).toHaveBeenCalledTimes(3);
        expect(mocks.replyText).toHaveBeenCalledTimes(1);
      } finally {
        await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
        feishuEvents.removeAllListeners('message');
      }
    });
  });

  it('leaves a member message for redelivery when the connection ends during the lookup', async () => {
    const lookup = Promise.withResolvers<void>();
    let open = false;
    await runInScope(createFeishuScope({ host: null, guests: () => open, prepareGuests: () => lookup.promise }), async () => {
      try {
        await connect();
        const events = collectEvents();
        const pending = mocks.eventHandlers['im.message.receive_v1']!(groupMessage({ sender: STRANGER }));
        await wsClient.stop({ announceOffline: false, reason: 'test-stop' });
        open = true;
        lookup.resolve();
        await pending;
        expect(events).toHaveLength(0);
        expect(mocks.replyText).not.toHaveBeenCalled();
        await connect();
        await mocks.eventHandlers['im.message.receive_v1']!(groupMessage({ sender: STRANGER }));
        expect(events.map((event) => event.messageId)).toEqual(['om_msg1']);
      } finally {
        await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
        feishuEvents.removeAllListeners('message');
      }
    });
  });
});

describe('private topic notification ancestry', () => {
  it('preserves root and thread separately while keeping the real owner identity', async () => {
    await connect();
    const events = collectEvents();
    const raw = groupMessage({ rootId: 'om_notification', parentId: 'om_previous_reply', threadId: 'omt_topic' });
    raw.message.chat_type = 'p2p';
    await mocks.eventHandlers['im.message.receive_v1']!(raw);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      senderId: OWNER, chatId: 'oc_chat1',
      replyThread: { rootMessageId: 'om_notification', threadId: 'omt_topic', parentMessageId: 'om_previous_reply' },
    });
    expect(events[0].speaker).toBeUndefined();
  });

  it('does not treat an ordinary quoted reply without thread_id as a topic', async () => {
    await connect();
    const events = collectEvents();
    const raw = groupMessage({ rootId: 'om_notification', parentId: 'om_notification' });
    raw.message.chat_type = 'p2p';
    await mocks.eventHandlers['im.message.receive_v1']!(raw);
    expect(events).toHaveLength(1);
    expect(events[0].replyThread).toBeUndefined();
  });
});
