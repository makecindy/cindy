import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

import { feishuEvents } from '../events.js';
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
  openThread: vi.fn<() => Promise<{ messageId: string; threadId: string } | null>>(async () => ({
    messageId: 'om_opener',
    threadId: 'omt_new',
  })),
  pushReplyAnchor: vi.fn(),
  pushPatchableOpener: vi.fn(),
  resolveCardLane: vi.fn<(messageId: string, chatId: string) => string | null>(() => null),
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
  pushReplyAnchor: mocks.pushReplyAnchor,
  pushPatchableOpener: mocks.pushPatchableOpener,
  resolveCardLane: mocks.resolveCardLane,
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
  appId: 'cli_dedupe_test',
  appSecret: 'secret',
  service: 'feishu' as const,
};

const OWNER = 'ou_owner';
const BOT = 'ou_bot';

function topicMessage(text: string, messageId: string): unknown {
  return {
    sender: { sender_id: { open_id: OWNER } },
    message: {
      message_id: messageId,
      chat_id: 'oc_chat1',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text }),
      thread_id: 'omt_existing',
      mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
    },
  };
}

function p2pMessage(text: string, messageId: string): unknown {
  return {
    sender: { sender_id: { open_id: OWNER } },
    message: {
      message_id: messageId,
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  };
}

async function connect(): Promise<void> {
  wsClient.setBotOpenIdForTest(BOT);
  const connecting = wsClient.start(credentials, { announceLifecycle: false });
  mocks.options.at(-1)?.onReady?.();
  await connecting;
}

function collectMessages(): IMMessageEvent[] {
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
  feishuEvents.removeAllListeners('message');
  mocks.firstAllowed.mockReturnValue(OWNER);
  mocks.checkOwner.mockImplementation((id: string) => id === OWNER);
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

describe('feishu inbound message dedupe', () => {
  it('同一个 message_id 重推 ⇒ 只处理一次', async () => {
    const events = collectMessages();
    await connect();

    const raw = topicMessage('出行要注意什么吗', 'om_dup');
    await mocks.eventHandlers['im.message.receive_v1'](raw);
    await mocks.eventHandlers['im.message.receive_v1'](raw);

    expect(events).toHaveLength(1);
    expect(events[0].text).toBe('出行要注意什么吗');
  });

  it('重推不留任何副作用: 群主流只派发一次且不开话题', async () => {
    const events = collectMessages();
    await connect();

    const mainFlow = {
      sender: { sender_id: { open_id: OWNER } },
      message: {
        message_id: 'om_mainflow_dup',
        chat_id: 'oc_chat1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '开个话题' }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
      },
    };
    await mocks.eventHandlers['im.message.receive_v1'](mainFlow);
    await mocks.eventHandlers['im.message.receive_v1'](mainFlow);

    expect(mocks.openThread).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
  });

  it('用户真的重复发一遍(不同 message_id、正文相同) ⇒ 两条都处理', async () => {
    const events = collectMessages();
    await connect();

    await mocks.eventHandlers['im.message.receive_v1'](topicMessage('同一句话', 'om_a'));
    await mocks.eventHandlers['im.message.receive_v1'](topicMessage('同一句话', 'om_b'));

    expect(events).toHaveLength(2);
    expect(events.map((e) => e.text)).toEqual(['同一句话', '同一句话']);
  });

  it('私聊同样去重', async () => {
    const events = collectMessages();
    await connect();

    const raw = p2pMessage('在吗', 'om_dm_dup');
    await mocks.eventHandlers['im.message.receive_v1'](raw);
    await mocks.eventHandlers['im.message.receive_v1'](raw);

    expect(events).toHaveLength(1);
  });

  it('账本跨 stop/start 保留 —— 重连后的重推照样被挡', async () => {
    const events = collectMessages();
    await connect();

    const raw = topicMessage('断线前发的', 'om_across_restart');
    await mocks.eventHandlers['im.message.receive_v1'](raw);
    expect(events).toHaveLength(1);

    await wsClient.stop({ announceOffline: false, reason: 'test-reconnect' });
    await connect();

    await mocks.eventHandlers['im.message.receive_v1'](raw);
    expect(events).toHaveLength(1);
  });

  it('waits for durable owner DM admission before acknowledging retransmissions', async () => {
    const events = collectMessages();
    await connect();
    const { getScope } = await import('../moduleScope.js');
    const scope = getScope();
    let finish!: (accepted: boolean) => void;
    const admit = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    scope.admitInbound = admit;
    try {
      const raw = p2pMessage('durable', 'om_durable');
      const handler = mocks.eventHandlers['im.message.receive_v1'];
      const first = Promise.resolve(handler(raw));
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
      let acknowledged = false;
      const duplicate = Promise.resolve(handler(raw)).then(() => { acknowledged = true; });
      await Promise.resolve();
      expect(acknowledged).toBe(false);
      finish(true);
      await Promise.all([first, duplicate]);
      expect(admit).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(0);
    } finally { delete scope.admitInbound; }
  });

  it('releases a failed durable admission instead of acknowledging it', async () => {
    const events = collectMessages();
    await connect();
    const { getScope } = await import('../moduleScope.js');
    const scope = getScope();
    const admit = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(true);
    scope.admitInbound = admit;
    try {
      const raw = p2pMessage('retry', 'om_failed_durable');
      const handler = mocks.eventHandlers['im.message.receive_v1'];
      await expect(Promise.resolve(handler(raw))).rejects.toThrow('durable inbox admission failed');
      await handler(raw);
      expect(admit).toHaveBeenCalledTimes(2);
      expect(events).toHaveLength(0);
    } finally { delete scope.admitInbound; }
  });

  it('retries group durable admission with the same logical inbox identity', async () => {
    const events = collectMessages();
    await connect();
    const { getScope } = await import('../moduleScope.js');
    const scope = getScope();
    const admit = vi.fn<(event: IMMessageEvent) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(true);
    scope.admitInbound = admit;
    try {
      const raw = topicMessage('retry group', 'om_group_durable') as { message: Record<string, unknown> };
      raw.message.create_time = '1700000000000';
      const handler = mocks.eventHandlers['im.message.receive_v1'];
      await expect(Promise.resolve(handler(raw))).rejects.toThrow('durable inbox admission failed');
      await handler(raw);
      expect(admit).toHaveBeenCalledTimes(2);
      expect(admit.mock.calls[0][0].inboxIdentity).toMatch(/^feishu-logical:/);
      expect(admit.mock.calls[1][0].inboxIdentity).toBe(admit.mock.calls[0][0].inboxIdentity);
      expect(admit.mock.calls[1][0].feishuTopicRootId).toBe('om_group_durable');
      expect(mocks.pushReplyAnchor).toHaveBeenCalledWith('g/oc_chat1/omt_existing', 'om_group_durable', 'om_group_durable');
      expect(events).toHaveLength(0);
    } finally { delete scope.admitInbound; }
  });

  it('并发到达的两个同 id 帧只有一个能认领(认领是同步的)', async () => {
    const events = collectMessages();
    await connect();

    const raw = topicMessage('并发重推', 'om_concurrent');
    await Promise.all([
      mocks.eventHandlers['im.message.receive_v1'](raw),
      mocks.eventHandlers['im.message.receive_v1'](raw),
    ]);

    expect(events).toHaveLength(1);
  });
});
