import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFeishuSdk } from '../sdk.js';

import { Readable } from 'node:stream';
import { getScope } from '../moduleScope.js';
import type { IMHost } from '../../types.js';
import { feishuEvents } from '../events.js';
import type { IMMessageEvent } from '../../types.js';

type EventHandler = (data: unknown) => Promise<unknown> | unknown;

const mocks = {
  options: [] as Array<{ onReady?: () => void }>,
  start: vi.fn(async () => undefined),
  close: vi.fn(),
  bindClient: vi.fn(),
  unbindClient: vi.fn(),
  getBoundClient: vi.fn<() => unknown>(() => null),
  sendText: vi.fn(async () => ({ messageId: 'om_sent' })),
  resolveReplyMessage: vi.fn(async () => ({ replyContext: { author: 'Alice', text: 'quoted' } })),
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
  getBoundClient: mocks.getBoundClient,
  getAccountEpoch: () => 1,
  sendText: mocks.sendText,
  sendDirectText: mocks.sendText,
  resolveReplyMessage: mocks.resolveReplyMessage,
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
  mocks.getBoundClient.mockReset();
  getScope().host = { transcribeFeishuVoice: vi.fn() } as unknown as IMHost;
  feishuEvents.removeAllListeners('message');
  mocks.firstAllowed.mockReturnValue(OWNER);
  mocks.checkOwner.mockImplementation((id: string) => id === OWNER);
});

afterEach(async () => {
  getScope().host = null;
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
  function audio(id: string, sender = OWNER, chat = 'p2p', duration = 5000, parent_id?: string) {
    return mocks.eventHandlers['im.message.receive_v1']({
      sender: { sender_id: { open_id: sender }, sender_type: 'user' },
      message: {
        message_id: id, chat_id: 'oc_dm', chat_type: chat, message_type: 'audio', parent_id,
        content: JSON.stringify({ file_key: 'file_v3_test', duration }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT } }],
      },
    });
  }

  it('registers voice before a pending offline notice and never emits it again after stop', async () => {
    const events = collectMessages();
    await connect();
    await wsClient.stop();
    await connect();
    const notice = Promise.withResolvers<{ messageId: string }>();
    mocks.sendText.mockClear().mockReturnValueOnce(notice.promise);
    const first = audio('om_voice');
    await mocks.eventHandlers['im.message.receive_v1'](p2pMessage('!stop', 'om_stop'));
    const before = events.map(e => e.messageId);
    notice.resolve({ messageId: 'om_notice' });
    await first;
    await audio('om_voice');
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(before).toEqual(['om_voice', 'om_stop']);
    expect(events.map(e => e.messageId)).toEqual(before);
  });

  it('registers quoted voice before looking up its parent and preserves the reply', async () => {
    const events = collectMessages();
    await connect();
    await audio('om_reply_voice', OWNER, 'p2p', 5000, 'om_parent');
    expect(mocks.resolveReplyMessage).not.toHaveBeenCalled();
    const voice = events[0].feishuVoice!;
    await expect(voice.prepare!(new AbortController().signal)).resolves.toMatchObject({
      replyContext: { author: 'Alice', text: 'quoted' },
    });
    expect(mocks.resolveReplyMessage).toHaveBeenCalledExactlyOnceWith('om_parent', 'oc_dm');
  });

  it('preserves unsupported audio without a host transcriber', async () => {
    const events = collectMessages();
    getScope().host = null;
    await connect();
    mocks.getBoundClient.mockClear();
    await audio('om_disabled');
    expect(events[0].feishuVoice).toBeUndefined();
    expect(events[0].unsupported).toEqual([{ type: 'audio', label: '语音消息' }]);
    expect(mocks.getBoundClient).not.toHaveBeenCalled();
  });

  it('delivers a bound DM voice once with the same routing as text', async () => {
    const events = collectMessages();
    await connect();
    const get = vi.fn(async () => ({ getReadableStream: () => Readable.from([Buffer.from('audio')]) }));
    mocks.getBoundClient.mockReturnValue({ im: { v1: { messageResource: { get } } } });
    await Promise.all([audio('om_voice'), audio('om_voice')]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ senderId: OWNER, contextId: credentials.appId, chatId: 'oc_dm',
      messageId: 'om_voice', text: '', attachments: [], unsupported: [] });
    expect(mocks.tryClaimOwner).not.toHaveBeenCalled();
    expect(events[0].feishuVoice?.current()).toBe(true);
    expect(await events[0].feishuVoice?.read()).toEqual(Buffer.from('audio'));
    expect(get).toHaveBeenCalledExactlyOnceWith({
      path: { message_id: 'om_voice', file_key: 'file_v3_test' }, params: { type: 'file' },
    });
    await mocks.eventHandlers['im.message.receive_v1'](p2pMessage('继续', 'om_continue'));
    expect(events[1]).toMatchObject({ senderId: OWNER, contextId: credentials.appId, chatId: 'oc_dm', text: '继续' });
    expect(events[1].feishuVoice).toBeUndefined();
    const original = events[0].feishuVoice!.connectionSignal;
    expect(original.aborted).toBe(false);
    const stopping = wsClient.stop({ announceOffline: false, reason: 'test' });
    expect(original.aborted).toBe(true);
    await stopping;
    expect(events[0].feishuVoice?.current()).toBe(false);
    await connect();
    await audio('om_voice');
    await audio('om_new');
    expect(events.map(e => e.messageId)).toEqual(['om_voice', 'om_continue', 'om_new']);
    expect(events[2].feishuVoice!.connectionSignal.aborted).toBe(false);
    expect(original.aborted).toBe(true);
  });

  it('never binds through voice or downloads group or stranger audio', async () => {
    const events = collectMessages();
    await connect();
    mocks.getBoundClient.mockClear();
    await audio('om_stranger', 'ou_other');
    mocks.checkOwner.mockReturnValue(false);
    mocks.firstAllowed.mockReturnValue(null);
    await audio('om_unbound');
    expect(events).toHaveLength(0);
    expect(mocks.tryClaimOwner).not.toHaveBeenCalled();
    mocks.checkOwner.mockReturnValue(true);
    mocks.firstAllowed.mockReturnValue(OWNER);
    await audio('om_group', OWNER, 'group');
    expect(events.every(e => !e.feishuVoice)).toBe(true);
    expect(mocks.getBoundClient).not.toHaveBeenCalled();
  });

  it('aborts a pending download and destroys the late response stream', async () => {
    const events = collectMessages();
    await connect();
    const stream = Readable.from([Buffer.from('audio')]);
    let respond!: () => void;
    const get = () => new Promise(resolve => {
      respond = () => resolve({ getReadableStream: () => stream });
    });
    mocks.getBoundClient.mockReturnValue({ im: { v1: { messageResource: { get } } } });
    await audio('om_abort');
    const controller = new AbortController();
    const work = events[0].feishuVoice!.read(controller.signal);
    controller.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    respond();
    await Promise.resolve();
    expect(stream.destroyed).toBe(true);
  });

  it('rejects excess duration before download and stops an oversized stream', async () => {
    const events = collectMessages();
    await connect();
    const stream = Readable.from([Buffer.alloc(2 * 1024 * 1024), Buffer.alloc(1)]);
    const get = vi.fn(async () => ({ getReadableStream: () => stream }));
    mocks.getBoundClient.mockReturnValue({ im: { v1: { messageResource: { get } } } });
    await audio('om_long', OWNER, 'p2p', 60001);
    await expect(events[0].feishuVoice!.read()).rejects.toMatchObject({ code: 'invalid_metadata' });
    expect(get).not.toHaveBeenCalled();
    await audio('om_large');
    await expect(events[1].feishuVoice!.read()).rejects.toMatchObject({ code: 'size_limit' });
    expect(stream.destroyed).toBe(true);
  });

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
