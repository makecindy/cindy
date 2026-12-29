import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  coordinateDualDelivery,
  pendingTopicLeaseCountForTest,
  resetDualDeliveryForTest,
} from '../dualDelivery.js';
import { feishuEvents } from '../events.js';
import { loadFeishuSdk } from '../sdk.js';
import type { IMMessageEvent } from '../../types.js';

type EventHandler = (data: unknown) => Promise<unknown> | unknown;

const mocks = {
  options: [] as Array<{ onReady?: () => void }>,
  start: vi.fn(async () => undefined),
  close: vi.fn(),
  bindClient: vi.fn(),
  unbindClient: vi.fn(),
  getBoundClient: vi.fn<() => unknown>(() => ({})),
  sendText: vi.fn(async () => ({ messageId: 'om_sent' })),
  replyText: vi.fn(async () => ({ messageId: 'om_reply' })),
  openThread: vi.fn<() => Promise<{ messageId: string; threadId: string } | null>>(async () => ({
    messageId: 'om_opener',
    threadId: 'omt_new',
  })),
  pushReplyAnchor: vi.fn(),
  pushPatchableOpener: vi.fn(),
  resolveCardLane: vi.fn<(messageId: string, chatId: string) => string | null>(() => null),
  resolveReplyMessage: vi.fn<() => Promise<null>>(async () => null),
  downloadAttachments: vi.fn<
    () => Promise<{ attachments: IMMessageEvent['attachments']; unsupported: IMMessageEvent['unsupported'] }>
  >(async () => ({ attachments: [], unsupported: [] })),
  firstAllowed: vi.fn<() => string | null>(() => 'ou_owner'),
  readOwnerOpenId: vi.fn<() => string | null>(() => 'ou_owner'),
  clearOwner: vi.fn(),
  checkOwner: vi.fn((senderOpenId: string) => senderOpenId === 'ou_owner'),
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
  replyText: mocks.replyText,
  openThread: mocks.openThread,
  pushReplyAnchor: mocks.pushReplyAnchor,
  pushPatchableOpener: mocks.pushPatchableOpener,
  resolveCardLane: mocks.resolveCardLane,
  resolveReplyMessage: mocks.resolveReplyMessage,
}));

vi.doMock('../attachmentDownloader.js', () => ({
  downloadAttachments: mocks.downloadAttachments,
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
  appId: 'cli_dual_recovery',
  appSecret: 'secret',
  service: 'feishu' as const,
};

const OWNER = 'ou_owner';
const BOT = 'ou_bot';

function dualInput(overrides: Partial<Parameters<typeof coordinateDualDelivery>[0]> = {}) {
  return {
    appId: 'cli_test',
    chatId: 'oc_group',
    senderOpenId: OWNER,
    createTime: '1788000000000',
    messageType: 'text',
    rawContent: JSON.stringify({ text: '@_user_1 hello' }),
    messageId: 'om_topic',
    threadId: 'omt_topic',
    ...overrides,
  };
}

function rawGroupImageEvent(opts: {
  messageId: string;
  threadId?: string;
  createTime?: string;
  imageKey?: string;
}) {
  return {
    sender: { sender_id: { open_id: OWNER } },
    message: {
      message_id: opts.messageId,
      chat_id: 'oc_chat1',
      chat_type: 'group',
      message_type: 'image',
      create_time: opts.createTime ?? '1788000000000',
      content: JSON.stringify({ image_key: opts.imageKey ?? 'img_k1' }),
      ...(opts.threadId ? { thread_id: opts.threadId } : {}),
      mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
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

beforeAll(async () => {
  await loadFeishuSdk();
  wsClient = await import('../wsClient.js');
});

afterAll(() => {
  vi.doUnmock('@larksuiteoapi/node-sdk');
  vi.doUnmock('../outbound.js');
  vi.doUnmock('../attachmentDownloader.js');
  vi.doUnmock('../ownerGuard.js');
  vi.doUnmock('../storage.js');
  vi.doUnmock('../moduleScope.js');
});

beforeEach(async () => {
  vi.useRealTimers();
  await wsClient.stop({ announceOffline: false, reason: 'test-reset' });
  wsClient.resetInboundDedupeForTest();
  resetDualDeliveryForTest();
  mocks.options.length = 0;
  mocks.eventHandlers = {};
  vi.clearAllMocks();
  feishuEvents.removeAllListeners('message');
  mocks.getBoundClient.mockReturnValue({});
  mocks.downloadAttachments.mockResolvedValue({
    attachments: [
      {
        kind: 'image',
        absPath: '/tmp/cindy-feishu-dual-recovery.png',
        originalName: 'dual.png',
        mimeType: 'image/png',
      },
    ],
    unsupported: [],
  });
  mocks.firstAllowed.mockReturnValue(OWNER);
  mocks.checkOwner.mockImplementation((id: string) => id === OWNER);
});

afterEach(async () => {
  vi.useRealTimers();
  await wsClient.stop({ announceOffline: false, reason: 'test-cleanup' });
  resetDualDeliveryForTest();
  feishuEvents.removeAllListeners('message');
});

describe('Feishu dual delivery recovery after topic abandonment', () => {
  it('allows topic retry after topic-first pairing and abandon, then suppresses for 2h after commit', async () => {
    vi.useFakeTimers();
    const first = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_1' }));
    if (first.kind !== 'dispatch' || !first.abandonTopic || !first.commitTopic) {
      throw new Error('topic must expose commitTopic and abandonTopic');
    }
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_flat_1', threadId: '' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });

    first.abandonTopic();
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    const retry = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_2' }));
    if (retry.kind !== 'dispatch' || !retry.commitTopic || !retry.abandonTopic) {
      throw new Error('topic retry after abandon must receive a fresh topic lease');
    }
    expect(first.commitTopic()).toBe(false);
    first.abandonTopic();
    expect(retry.commitTopic()).toBe(true);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_topic_3' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_flat_3', threadId: '' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });
  });

  it('allows topic retry after flat-first pairing within 1s and abandon', async () => {
    vi.useFakeTimers();
    const flatPromise = coordinateDualDelivery(dualInput({ messageId: 'om_flat_1', threadId: '' }));
    const topic = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_1' }));
    await expect(flatPromise).resolves.toEqual({ kind: 'suppress-main-copy' });
    if (topic.kind !== 'dispatch' || !topic.abandonTopic) {
      throw new Error('topic must expose abandonTopic');
    }

    topic.abandonTopic();
    const retry = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_2' }));
    if (retry.kind !== 'dispatch' || !retry.commitTopic) {
      throw new Error('topic retry after flat-first pair abandon must dispatch');
    }
    expect(retry.commitTopic()).toBe(true);

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_topic_3' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });
  });

  it('allows retry after unpaired flat takeover and topic abandon while keeping old flat blocked', async () => {
    vi.useFakeTimers();
    const flatPromise = coordinateDualDelivery(dualInput({ messageId: 'om_flat_1', threadId: '' }));
    await vi.advanceTimersByTimeAsync(1_000);
    const oldFlat = await flatPromise;
    if (
      oldFlat.kind !== 'dispatch' ||
      !oldFlat.commitUnpairedFlat ||
      !oldFlat.isUnpairedFlatTakenOver
    ) {
      throw new Error('unpaired flat must expose lifecycle callbacks');
    }

    const topic = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_1' }));
    if (topic.kind !== 'dispatch' || !topic.abandonTopic) {
      throw new Error('takeover topic must expose abandonTopic');
    }
    expect(oldFlat.isUnpairedFlatTakenOver()).toBe(true);

    topic.abandonTopic();
    expect(oldFlat.isUnpairedFlatTakenOver()).toBe(true);
    expect(oldFlat.commitUnpairedFlat()).toBe(false);

    const retry = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_2' }));
    if (retry.kind !== 'dispatch' || !retry.commitTopic) {
      throw new Error('topic retry after takeover abandon must dispatch');
    }
    expect(retry.commitTopic()).toBe(true);
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_flat_2', threadId: '' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });
  });

  it('clears pending entry cleanly on abandon before 1s so a subsequent flat dispatches after 1s', async () => {
    vi.useFakeTimers();
    const first = await coordinateDualDelivery(
      dualInput({ createTime: '1788000000500', messageId: 'om_solo_topic' }),
    );
    if (first.kind !== 'dispatch' || !first.abandonTopic) {
      throw new Error('solo topic must expose abandonTopic');
    }
    first.abandonTopic();

    const flatP = coordinateDualDelivery(
      dualInput({ createTime: '1788000000500', messageId: 'om_solo_flat', threadId: '' }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const flatDecision = await flatP;
    expect(flatDecision).toMatchObject({
      kind: 'dispatch',
      commitUnpairedFlat: expect.any(Function),
    });
    if (flatDecision.kind !== 'dispatch' || !flatDecision.commitUnpairedFlat) {
      throw new Error('flat after solo topic abandon must receive fresh flat lease');
    }
    expect(flatDecision.commitUnpairedFlat()).toBe(true);
  });

  it('does not let one abandoning topic holder break a concurrent holder and allows at most one commit', async () => {
    vi.useFakeTimers();
    const h1 = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_1' }));
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_flat_1', threadId: '' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });
    const h2 = await coordinateDualDelivery(dualInput({ messageId: 'om_topic_2' }));

    if (
      h1.kind !== 'dispatch' ||
      !h1.commitTopic ||
      !h1.abandonTopic ||
      h2.kind !== 'dispatch' ||
      !h2.commitTopic ||
      !h2.abandonTopic
    ) {
      throw new Error('concurrent topic holders must expose commit/abandon');
    }

    h1.abandonTopic();
    expect(h1.commitTopic()).toBe(false);
    expect(pendingTopicLeaseCountForTest()).toBe(1);
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_flat_dup', threadId: '' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });

    expect(h2.commitTopic()).toBe(true);
    expect(h2.commitTopic()).toBe(false);
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    h1.abandonTopic();
    h2.abandonTopic();
    await vi.advanceTimersByTimeAsync(90 * 60 * 1000);
    await expect(
      coordinateDualDelivery(dualInput({ messageId: 'om_topic_3' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });
  });

  it('allows only one commit when topic and late unpaired flat hold concurrent pending leases', async () => {
    vi.useFakeTimers();
    const tA = await coordinateDualDelivery(dualInput({ createTime: '1788000001000', messageId: 'om_ta' }));
    await vi.advanceTimersByTimeAsync(26_001);
    const fAp = coordinateDualDelivery(
      dualInput({ createTime: '1788000001000', messageId: 'om_fa', threadId: '' }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const fA = await fAp;
    if (tA.kind !== 'dispatch' || !tA.commitTopic || fA.kind !== 'dispatch' || !fA.commitUnpairedFlat) {
      throw new Error('expected concurrent pending topic and flat leases');
    }
    expect(tA.commitTopic()).toBe(true);
    expect(fA.commitUnpairedFlat()).toBe(false);

    const tB = await coordinateDualDelivery(dualInput({ createTime: '1788000002000', messageId: 'om_tb' }));
    await vi.advanceTimersByTimeAsync(26_001);
    const fBp = coordinateDualDelivery(
      dualInput({ createTime: '1788000002000', messageId: 'om_fb', threadId: '' }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const fB = await fBp;
    if (
      tB.kind !== 'dispatch' ||
      !tB.commitTopic ||
      !tB.abandonTopic ||
      fB.kind !== 'dispatch' ||
      !fB.commitUnpairedFlat
    ) {
      throw new Error('expected concurrent pending topic and flat leases');
    }
    expect(fB.commitUnpairedFlat()).toBe(true);
    expect(tB.commitTopic()).toBe(false);
    tB.abandonTopic();

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await expect(
      coordinateDualDelivery(dualInput({ createTime: '1788000002000', messageId: 'om_tb2' })),
    ).resolves.toEqual({ kind: 'suppress-main-copy' });
  });

  it('wsClient re-dispatches original flat messageId once after paired topic fails before commit', async () => {
    const events = collectMessages();
    await connect();
    vi.useFakeTimers();

    mocks.downloadAttachments.mockRejectedValueOnce(new Error('transient download failure'));
    const topicEvt = rawGroupImageEvent({ messageId: 'om_orig_topic', threadId: 'omt_existing' });
    const flatEvt = rawGroupImageEvent({ messageId: 'om_orig_flat' });

    const flatP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    const topicP = mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await Promise.all([flatP, topicP]);
    expect(events).toHaveLength(0);
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    const retryFlatP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    await vi.advanceTimersByTimeAsync(1_000);
    await retryFlatP;
    expect(events).toHaveLength(1);
    expect(events[0].senderId).toBe('g/oc_chat1');

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    const lateFlatP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    await vi.advanceTimersByTimeAsync(1_000);
    await lateFlatP;
    expect(events).toHaveLength(1);
  });

  it('wsClient re-dispatches original flat after 1s takeover and topic failure', async () => {
    const events = collectMessages();
    await connect();
    vi.useFakeTimers();

    let releaseFlatDownload: ((val: { attachments: IMMessageEvent['attachments']; unsupported: IMMessageEvent['unsupported'] }) => void) | undefined;
    let flatStarted!: () => void;
    const flatStartedP = new Promise<void>((resolve) => {
      flatStarted = resolve;
    });
    mocks.downloadAttachments
      .mockImplementationOnce(() => {
        flatStarted();
        return new Promise((resolve) => {
          releaseFlatDownload = resolve;
        });
      })
      .mockRejectedValueOnce(new Error('takeover topic failed'));

    const flatEvt = rawGroupImageEvent({
      messageId: 'om_takeover_flat',
      createTime: '1788000005000',
    });
    const topicEvt = rawGroupImageEvent({
      messageId: 'om_takeover_topic',
      threadId: 'omt_existing',
      createTime: '1788000005000',
    });

    const firstFlatP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    await vi.advanceTimersByTimeAsync(1_000);
    await flatStartedP;

    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    releaseFlatDownload?.({
      attachments: [
        {
          kind: 'image',
          absPath: '/tmp/cindy-feishu-takeover.png',
          originalName: 'takeover.png',
          mimeType: 'image/png',
        },
      ],
      unsupported: [],
    });
    await firstFlatP;
    expect(events).toHaveLength(0);
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    const retryFlatP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    await vi.advanceTimersByTimeAsync(1_000);
    await retryFlatP;
    expect(events).toHaveLength(1);
    expect(events[0].senderId).toBe('g/oc_chat1');
  });

  it('wsClient handles retry with only original topic messageId or both original copies without double-processing', async () => {
    const events = collectMessages();
    await connect();
    vi.useFakeTimers();

    let rejectTopic1!: (err: Error) => void;
    let topic1Started!: () => void;
    const topic1StartedP = new Promise<void>((resolve) => {
      topic1Started = resolve;
    });
    mocks.downloadAttachments.mockImplementationOnce(() => {
      topic1Started();
      return new Promise((_resolve, reject) => {
        rejectTopic1 = reject;
      });
    });

    const topic1 = rawGroupImageEvent({
      messageId: 'om_t_only',
      threadId: 'omt_existing',
      createTime: '1788000010000',
    });
    const flat1 = rawGroupImageEvent({
      messageId: 'om_f_only',
      createTime: '1788000010000',
    });
    const topic1P = mocks.eventHandlers['im.message.receive_v1'](topic1);
    await topic1StartedP;
    await mocks.eventHandlers['im.message.receive_v1'](flat1);
    rejectTopic1(new Error('transient failure 1'));
    await topic1P;
    expect(events).toHaveLength(0);

    await mocks.eventHandlers['im.message.receive_v1'](topic1);
    expect(events).toHaveLength(1);
    expect(events[0].senderId).toBe('g/oc_chat1/omt_existing');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await mocks.eventHandlers['im.message.receive_v1'](topic1);
    await mocks.eventHandlers['im.message.receive_v1'](flat1);
    expect(events).toHaveLength(1);

    mocks.downloadAttachments.mockRejectedValueOnce(new Error('transient failure 2'));
    const topic2 = rawGroupImageEvent({
      messageId: 'om_t_both',
      threadId: 'omt_existing',
      createTime: '1788000020000',
    });
    const flat2 = rawGroupImageEvent({
      messageId: 'om_f_both',
      createTime: '1788000020000',
    });
    await Promise.all([
      mocks.eventHandlers['im.message.receive_v1'](flat2),
      mocks.eventHandlers['im.message.receive_v1'](topic2),
    ]);
    expect(events).toHaveLength(1);

    const retryBothFlat = mocks.eventHandlers['im.message.receive_v1'](flat2);
    const retryBothTopic = mocks.eventHandlers['im.message.receive_v1'](topic2);
    await Promise.all([retryBothFlat, retryBothTopic]);
    expect(events).toHaveLength(2);
    expect(events[1].senderId).toBe('g/oc_chat1/omt_existing');
  });

  it('wsClient detaches old holder on same-account reconnect so a later failed retry still abandons cleanly', async () => {
    const events = collectMessages();
    let releaseFirstDownload: ((val: { attachments: IMMessageEvent['attachments']; unsupported: IMMessageEvent['unsupported'] }) => void) | undefined;
    let firstStarted!: () => void;
    const startedP = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    mocks.downloadAttachments.mockImplementationOnce(() => {
      firstStarted();
      return new Promise((resolve) => {
        releaseFirstDownload = resolve;
      });
    });

    await connect();
    const topicEvt = rawGroupImageEvent({
      messageId: 'om_reconn_topic',
      threadId: 'omt_existing',
      createTime: '1788000030000',
    });
    const flatEvt = rawGroupImageEvent({
      messageId: 'om_reconn_flat',
      createTime: '1788000030000',
    });

    const firstTopicP = mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await startedP;
    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);

    mocks.unbindClient.mockImplementationOnce(() => {
      releaseFirstDownload?.({
        attachments: [
          {
            kind: 'image',
            absPath: '/tmp/cindy-feishu-reconn.png',
            originalName: 'reconn.png',
            mimeType: 'image/png',
          },
        ],
        unsupported: [],
      });
    });
    await wsClient.stop({
      announceOffline: false,
      reason: 'test-same-account-reconnect',
      nextAccount: credentials,
    });
    await firstTopicP;
    await connect();

    expect(events).toHaveLength(0);
    expect(pendingTopicLeaseCountForTest()).toBe(1);

    vi.useFakeTimers();
    mocks.downloadAttachments.mockRejectedValueOnce(new Error('gen2 download failed'));
    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    expect(events).toHaveLength(0);
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    const retryFlatP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    await vi.advanceTimersByTimeAsync(1_000);
    await retryFlatP;
    expect(events).toHaveLength(1);
    expect(events[0].senderId).toBe('g/oc_chat1');
  });

  it('wsClient does not let a stale abandon callback release a committed or newer-generation claim', async () => {
    const events = collectMessages();
    let rejectOldTopic!: (err: Error) => void;
    let oldStarted!: () => void;
    const oldStartedP = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    mocks.downloadAttachments.mockImplementationOnce(() => {
      oldStarted();
      return new Promise((_resolve, reject) => {
        rejectOldTopic = reject;
      });
    });

    await connect();
    const topicEvt = rawGroupImageEvent({
      messageId: 'om_gen_topic',
      threadId: 'omt_existing',
      createTime: '1788000040000',
    });
    const flatEvt = rawGroupImageEvent({
      messageId: 'om_gen_flat',
      createTime: '1788000040000',
    });

    const oldTopicP = mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await oldStartedP;
    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);

    await wsClient.stop({
      announceOffline: false,
      reason: 'test-reconnect-for-gen2',
      nextAccount: credentials,
    });
    await connect();

    await mocks.eventHandlers['im.message.receive_v1'](
      rawGroupImageEvent({
        messageId: 'om_gen_topic_2',
        threadId: 'omt_existing',
        createTime: '1788000040000',
      }),
    );
    expect(events).toHaveLength(1);

    rejectOldTopic(new Error('late gen1 failure'));
    await oldTopicP;

    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    expect(events).toHaveLength(1);
  });

  it('dualDelivery settles pending lease on final detach only when abandon was requested, keeping plain detach pending', async () => {
    const plainCallback = vi.fn();
    const solo = await coordinateDualDelivery(
      dualInput({ messageId: 'om_plain_detach_topic', createTime: '1788000050000' }),
    );
    expect(solo.kind).toBe('dispatch');
    if (solo.kind !== 'dispatch' || !solo.detachTopicHolder) {
      throw new Error('solo topic must expose detachTopicHolder');
    }
    const plainFlat = await coordinateDualDelivery(
      dualInput({
        messageId: 'om_plain_detach_flat',
        threadId: '',
        createTime: '1788000050000',
        onSuppressedAbandon: plainCallback,
      }),
    );
    expect(plainFlat).toEqual({ kind: 'suppress-main-copy' });
    solo.detachTopicHolder();
    expect(pendingTopicLeaseCountForTest()).toBe(1);
    expect(plainCallback).not.toHaveBeenCalled();

    const abandonedCallback = vi.fn();
    const h1 = await coordinateDualDelivery(
      dualInput({ messageId: 'om_req_detach_t1', createTime: '1788000051000' }),
    );
    const reqFlat = await coordinateDualDelivery(
      dualInput({
        messageId: 'om_req_detach_f1',
        threadId: '',
        createTime: '1788000051000',
        onSuppressedAbandon: abandonedCallback,
      }),
    );
    expect(reqFlat).toEqual({ kind: 'suppress-main-copy' });
    const h2 = await coordinateDualDelivery(
      dualInput({ messageId: 'om_req_detach_t2', createTime: '1788000051000' }),
    );
    if (
      h1.kind !== 'dispatch' ||
      !h1.detachTopicHolder ||
      h2.kind !== 'dispatch' ||
      !h2.abandonTopic
    ) {
      throw new Error('concurrent holders must expose detach and abandon');
    }
    h2.abandonTopic();
    expect(pendingTopicLeaseCountForTest()).toBe(2);
    expect(abandonedCallback).not.toHaveBeenCalled();

    h1.detachTopicHolder();
    expect(pendingTopicLeaseCountForTest()).toBe(1);
    expect(abandonedCallback).toHaveBeenCalledTimes(1);
  });

  it('wsClient abandons immediately when gen2 fails while gen1 download is still pending and late gen1 resolve still lets flat retry deliver', async () => {
    const events = collectMessages();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let resolveOld!: (val: {
      attachments: IMMessageEvent['attachments'];
      unsupported: IMMessageEvent['unsupported'];
    }) => void;
    mocks.downloadAttachments.mockImplementationOnce(() => {
      markEntered();
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    });

    await connect();
    const topicEvt = rawGroupImageEvent({
      messageId: 'om_r2_reconn_topic',
      threadId: 'omt_existing',
      createTime: '1788000060000',
    });
    const flatEvt = rawGroupImageEvent({
      messageId: 'om_r2_reconn_flat',
      createTime: '1788000060000',
    });

    const oldP = mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await entered;
    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);

    await wsClient.stop({
      announceOffline: false,
      reason: 'test-same-account-reconnect-pending-old',
      nextAccount: credentials,
    });
    await connect();
    expect(pendingTopicLeaseCountForTest()).toBe(1);

    vi.useFakeTimers();
    mocks.downloadAttachments.mockRejectedValueOnce(new Error('gen2 failed'));
    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    expect(mocks.downloadAttachments).toHaveBeenCalledTimes(2);
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    resolveOld({
      attachments: [
        {
          kind: 'image',
          absPath: '/tmp/cindy-feishu-r2-late-resolve.png',
          originalName: 'late.png',
          mimeType: 'image/png',
        },
      ],
      unsupported: [],
    });
    await oldP;

    const leases = pendingTopicLeaseCountForTest();
    const retryP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    await vi.advanceTimersByTimeAsync(1_000);
    await retryP;

    expect([leases, events.length, mocks.downloadAttachments.mock.calls.length]).toEqual([0, 1, 3]);
    expect(events[0].senderId).toBe('g/oc_chat1');
  });

  it('wsClient lets flat retry deliver before a suspended gen1 download finishes and ignores late gen1 rejection afterward', async () => {
    const events = collectMessages();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let rejectOld!: (err: Error) => void;
    mocks.downloadAttachments.mockImplementationOnce(() => {
      markEntered();
      return new Promise((_resolve, reject) => {
        rejectOld = reject;
      });
    });

    await connect();
    const topicEvt = rawGroupImageEvent({
      messageId: 'om_r2_early_retry_topic',
      threadId: 'omt_existing',
      createTime: '1788000070000',
    });
    const flatEvt = rawGroupImageEvent({
      messageId: 'om_r2_early_retry_flat',
      createTime: '1788000070000',
    });

    const oldP = mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await entered;
    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);

    await wsClient.stop({
      announceOffline: false,
      reason: 'test-same-account-reconnect-early-retry',
      nextAccount: credentials,
    });
    await connect();

    vi.useFakeTimers();
    mocks.downloadAttachments.mockRejectedValueOnce(new Error('gen2 failed'));
    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    const retryP = mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    await vi.advanceTimersByTimeAsync(1_000);
    await retryP;
    expect(events).toHaveLength(1);
    expect(events[0].senderId).toBe('g/oc_chat1');

    rejectOld(new Error('late gen1 rejection'));
    await oldP;

    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    expect(events).toHaveLength(1);
  });

  it('wsClient ignores late gen1 resolve after gen2 commits on same-account reconnect without duplicate delivery', async () => {
    const events = collectMessages();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let resolveOld!: (val: {
      attachments: IMMessageEvent['attachments'];
      unsupported: IMMessageEvent['unsupported'];
    }) => void;
    mocks.downloadAttachments.mockImplementationOnce(() => {
      markEntered();
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    });

    await connect();
    const topicEvt = rawGroupImageEvent({
      messageId: 'om_r2_commit_topic',
      threadId: 'omt_existing',
      createTime: '1788000080000',
    });
    const flatEvt = rawGroupImageEvent({
      messageId: 'om_r2_commit_flat',
      createTime: '1788000080000',
    });

    const oldP = mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await entered;
    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);

    await wsClient.stop({
      announceOffline: false,
      reason: 'test-same-account-reconnect-gen2-success',
      nextAccount: credentials,
    });
    await connect();

    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    expect(events).toHaveLength(1);
    expect(events[0].senderId).toBe('g/oc_chat1/omt_existing');
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    resolveOld({
      attachments: [
        {
          kind: 'image',
          absPath: '/tmp/cindy-feishu-r2-gen1-after-commit.png',
          originalName: 'old.png',
          mimeType: 'image/png',
        },
      ],
      unsupported: [],
    });
    await oldP;

    await mocks.eventHandlers['im.message.receive_v1'](topicEvt);
    await mocks.eventHandlers['im.message.receive_v1'](flatEvt);
    expect(events).toHaveLength(1);
  });

  it('wsClient isolates switched account from old account detached leases and late download settlement', async () => {
    const events = collectMessages();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let resolveOld!: (val: {
      attachments: IMMessageEvent['attachments'];
      unsupported: IMMessageEvent['unsupported'];
    }) => void;
    mocks.downloadAttachments.mockImplementationOnce(() => {
      markEntered();
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    });

    await connect();
    const sharedCreateTime = '1788000090000';
    const oldTopicEvt = rawGroupImageEvent({
      messageId: 'om_r2_acct_topic',
      threadId: 'omt_existing',
      createTime: sharedCreateTime,
    });
    const oldFlatEvt = rawGroupImageEvent({
      messageId: 'om_r2_acct_flat',
      createTime: sharedCreateTime,
    });

    const oldP = mocks.eventHandlers['im.message.receive_v1'](oldTopicEvt);
    await entered;
    await mocks.eventHandlers['im.message.receive_v1'](oldFlatEvt);

    await wsClient.stop({
      announceOffline: false,
      reason: 'test-same-account-stop-before-switch',
      nextAccount: credentials,
    });
    expect(pendingTopicLeaseCountForTest()).toBe(1);

    const otherCredentials = {
      appId: 'cli_dual_other_account',
      appSecret: 'secret-2',
      service: 'feishu' as const,
    };
    wsClient.setBotOpenIdForTest(BOT);
    const startOther = wsClient.start(otherCredentials, { announceLifecycle: false });
    mocks.options.at(-1)?.onReady?.();
    await startOther;
    expect(pendingTopicLeaseCountForTest()).toBe(0);

    await mocks.eventHandlers['im.message.receive_v1'](oldTopicEvt);
    expect(events).toHaveLength(1);
    expect(events[0].senderId).toBe('g/oc_chat1/omt_existing');

    resolveOld({
      attachments: [
        {
          kind: 'image',
          absPath: '/tmp/cindy-feishu-r2-old-acct.png',
          originalName: 'old-acct.png',
          mimeType: 'image/png',
        },
      ],
      unsupported: [],
    });
    await oldP;

    await mocks.eventHandlers['im.message.receive_v1'](oldTopicEvt);
    await mocks.eventHandlers['im.message.receive_v1'](oldFlatEvt);
    expect(events).toHaveLength(1);
  });
});
