import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeishuIM, IMMessageEvent } from '@cindy/im';

const mocks = vi.hoisted(() => ({
  values: vi.fn(), origin: null as null | { sessionId: string },
  session: { workingDir: '/tmp/task', status: 'active' } as Record<string, unknown>,
  input: null as null | { agentMeta: string },
  activeLink: null as null | { botId: string; role?: string; routeKey?: string },
  channelLinks: [] as Array<{ routeKey?: string | null }>,
  binding: null as null | { channel: string; botContextId: string; userId: string; scopeKey?: string },
  where: vi.fn(),
}));
vi.mock('../../binding', () => ({ bindingStore: { findByTarget: () => mocks.binding } }));
vi.mock('../../../logger', () => ({ createLogger: () => ({ info: vi.fn(), error: vi.fn() }) }));
vi.mock('drizzle-orm', () => ({
  eq: (column: unknown, value: unknown) => [column, value],
  and: (...conditions: unknown[]) => conditions,
  isNull: (column: unknown) => [column, null],
}));
vi.mock('../../../localDb/schema', () => ({
  imNotificationOrigins: { channel: 'channel', botContextId: 'bot', userId: 'user', messageId: 'message', chatId: 'chat' },
  sessions: { id: 'session' },
  botSessionLinks: { id: 'link', sessionId: 'linkedSession', botId: 'linkedBot', archivedAt: 'archivedAt' },
  botProfiles: { id: 'profile', status: 'profileStatus' },
  messages: { id: 'input', sessionId: 'inputSession', clientId: 'inputClient', role: 'inputRole', rewindAt: 'rewindAt' },
}));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: {
    insert: () => ({ values: mocks.values }),
    select: () => ({ from: (table: { id?: string }) => ({
      innerJoin: () => ({ where: (condition: unknown) => {
        mocks.where(condition);
        return { limit: async () => mocks.activeLink ? [mocks.activeLink] : [] };
      } }),
      where: (condition: unknown) => {
      mocks.where(condition);
      return { limit: async () => table.id === 'input'
        ? (mocks.input ? [mocks.input] : [])
        : table.id === 'link'
          ? mocks.channelLinks
          : table.id ? [mocks.session] : mocks.origin ? [mocks.origin] : [] };
    } }) }),
  } }),
}));
import { activateImAccountBoundary, deactivateImAccountBoundary } from '../../accountBoundary';
import { officialCompanionLane } from '../../../hook-control/officialCompanionLane';
import { readChannelReplyInput } from '../../shared/replyInput';
import { hasFeishuOutputAssociation, readFeishuReplyInput, resolveFeishuReplyInput, resolveFeishuNotificationReply, sendFeishuSessionNotification } from '../notificationOrigin';

const sendNotification = vi.fn();
const im = {
  getStatus: () => ({ kind: 'connected', appId: 'cli_bot' }),
  getOwnerOpenId: () => 'ou_owner', sendNotification,
  getBotAppId: () => 'cli_bot',
} as unknown as FeishuIM;
const event = {
  senderId: 'ou_owner', contextId: 'cli_bot', chatId: 'oc_chat',
  replyThread: { rootMessageId: 'om_root', threadId: 'omt_topic' },
} as IMMessageEvent;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.activeLink = null;
  mocks.channelLinks = [];
  mocks.binding = null;
  activateImAccountBoundary();
  mocks.origin = { sessionId: 'original' };
  mocks.input = null;
  mocks.session = { workingDir: '/tmp/task', status: 'active' };
  mocks.values.mockResolvedValue(undefined);
  sendNotification.mockResolvedValue({ messageId: 'om_root', chatId: 'oc_chat' });
});

describe('Feishu notification origins', () => {
  it('rejects unavailable referenced input but permits existing non-topic input', async () => {
    await expect(readChannelReplyInput('original', 'rewound-A')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(mocks.where).toHaveBeenCalledWith([['inputSession', 'original'], ['inputClient', 'rewound-A'], ['inputRole', 'user'], ['rewindAt', null]]);
    for (const agentMeta of ['', '{}', JSON.stringify({ imSource: { im: 'discord' } })]) {
      mocks.input = { agentMeta };
      expect(await readChannelReplyInput('original', 'valid-B')).toBeNull();
    }
    mocks.input = { agentMeta: JSON.stringify({ imSource: { im: 'telegram' } }) };
    expect(await readChannelReplyInput('original', 'valid-telegram')).toEqual({ im: 'telegram' });
    expect(await readFeishuReplyInput('original', 'valid-telegram')).toBeNull();
    mocks.input = { agentMeta: JSON.stringify({ imSource: { im: 'feishu' } }) };
    expect(await readChannelReplyInput('original', 'valid-group')).toEqual({ im: 'feishu' });
  });

  it('reads stored iMessage owner-dm reply inputs without exposing them to Feishu', async () => {
    const input = {
      im: 'imessage',
      imessageDirectReply: {
        botContextId: 'bb-ctx',
        companionId: 'buddy',
        userId: 'iMessage;-;+15551234567',
        origin: 'http://127.0.0.1:1234',
      },
    };
    mocks.input = { agentMeta: JSON.stringify({ imSource: input }) };
    expect(await readChannelReplyInput('original', 'imessage-owner-dm')).toEqual(input);
    expect(await readFeishuReplyInput('original', 'imessage-owner-dm')).toBeNull();
  });

  it.each(['feishu', 'lark'])('restores the exact stored %s owner input and rechecks notification ownership', async (imService) => {
    const input = { im: imService, feishuReply: { botContextId: 'cli_bot', ownerId: 'ou_owner',
      scopeKey: 'feishu-topic:om_root:omt_topic:oc_chat' } };
    mocks.input = { agentMeta: JSON.stringify({ imSource: input }) };
    expect(await readChannelReplyInput('original', 'accepted-A')).toEqual(input);
    expect(mocks.where).toHaveBeenCalledWith([['inputSession', 'original'], ['inputClient', 'accepted-A'],
      ['inputRole', 'user'], ['rewindAt', null]]);
    expect(await resolveFeishuReplyInput(im, 'original', input)).toEqual({ userId: 'ou_owner', scopeKey: input.feishuReply.scopeKey });
    expect(await resolveFeishuReplyInput(im, 'original', input, 'buddy')).toBeNull();
    mocks.activeLink = { botId: 'buddy' };
    expect(await resolveFeishuReplyInput(im, 'original', input, 'buddy')).toEqual({ userId: 'ou_owner', scopeKey: input.feishuReply.scopeKey });
    expect(mocks.where).toHaveBeenCalledWith([['linkedSession', 'original'], ['linkedBot', 'buddy'],
      ['archivedAt', null], ['profileStatus', 'active']]);
    mocks.activeLink = { botId: 'other-buddy' };
    expect(await resolveFeishuReplyInput(im, 'original', input, 'buddy')).toBeNull();
    mocks.origin = { sessionId: 'different-task' };
    expect(await resolveFeishuReplyInput(im, 'original', input)).toBeNull();
    expect(await resolveFeishuReplyInput(im, 'original', { ...input, feishuReply: { ...input.feishuReply, ownerId: 'ou_other' } })).toBeNull();
    expect(await resolveFeishuReplyInput(im, 'original', { ...input, feishuReply: { ...input.feishuReply, botContextId: 'cli_other' } })).toBeNull();
    expect(await resolveFeishuReplyInput(im, 'original', { im: 'feishu' })).toBeNull();
    expect(sendNotification).not.toHaveBeenCalled();
  });
  it.each(['native', 'companion'])('restores an ordinary %s topic only with its live route', async (kind) => {
    const scopeKey = 'feishu-topic:om_root:omt_topic:oc_chat';
    const input = { im: 'feishu', feishuReply: { botContextId: 'cli_bot', ownerId: 'ou_owner', scopeKey } };
    mocks.origin = null;
    mocks.session = { workingDir: '/tmp/task', status: 'active', source: 'feishu',
      feishuBotAppId: 'cli_bot', feishuOpenId: scopeKey, imUserId: 'ou_owner' };
    const buddy = kind === 'companion' ? 'buddy' : undefined;
    mocks.activeLink = { botId: 'buddy', role: 'channel', routeKey: 'im:feishu:cli_bot:p:ou_owner:' + scopeKey };
    expect(await resolveFeishuReplyInput(im, 'original', input, buddy)).toEqual({ userId: 'ou_owner', scopeKey });
    mocks.session.status = 'archived';
    expect(await resolveFeishuReplyInput(im, 'original', input, buddy)).toBeNull();
    mocks.session.status = 'active';
    mocks.session.feishuOpenId = 'feishu-topic:om_other:omt_other:oc_chat';
    mocks.activeLink.routeKey = 'im:feishu:cli_bot:p:ou_owner:feishu-topic:om_other:omt_other:oc_chat';
    expect(await resolveFeishuReplyInput(im, 'original', input, buddy)).toBeNull();
    mocks.activeLink = null;
    expect(await resolveFeishuReplyInput(im, 'original', input, buddy)).toBeNull();
    expect(sendNotification).not.toHaveBeenCalled();
  });
  it.each([undefined, 'buddy'])('resolves a taken-over desktop direct-root input only while the matching owner DM binding is active (%s)', async (buddy) => {
    const scopeKey = 'feishu-root:om_root:oc_chat';
    const input = { im: 'feishu', feishuReply: { botContextId: 'cli_bot', ownerId: 'ou_owner', scopeKey } };
    mocks.origin = null;
    mocks.session = { workingDir: '/tmp/task', status: 'active', source: 'desktop' };
    mocks.binding = { channel: 'feishu', botContextId: 'cli_bot', userId: 'ou_owner' };
    expect(await resolveFeishuReplyInput(im, 'desktop-sess-1', input, buddy)).toEqual({ userId: 'ou_owner', scopeKey });

    for (const bad of [
      null,
      { channel: 'feishu', botContextId: 'cli_bot', userId: 'ou_owner', scopeKey: 'feishu-topic:om_x:omt_x:oc_chat' },
      { channel: 'feishu', botContextId: 'cli_other', userId: 'ou_owner' },
      { channel: 'feishu', botContextId: 'cli_bot', userId: 'ou_other' },
      { channel: 'telegram', botContextId: 'cli_bot', userId: 'ou_owner' },
    ]) {
      mocks.binding = bad;
      expect(await resolveFeishuReplyInput(im, 'desktop-sess-1', input, buddy)).toBeNull();
    }

    mocks.binding = { channel: 'feishu', botContextId: 'cli_bot', userId: 'ou_owner' };
    expect(await resolveFeishuReplyInput(im, 'desktop-sess-1', {
      im: 'feishu',
      feishuReply: { botContextId: 'cli_bot', ownerId: 'ou_owner', scopeKey: 'feishu-topic:om_root:omt_topic:oc_chat' },
    }, buddy)).toBeNull();

    mocks.session = { workingDir: '/tmp/task', status: 'active', source: 'bot' };
    expect(await resolveFeishuReplyInput(im, 'bot-sess-1', input, buddy)).toBeNull();

    mocks.session = { workingDir: '/tmp/task', status: 'archived', source: 'desktop' };
    expect(await resolveFeishuReplyInput(im, 'desktop-sess-1', input, buddy)).toBeNull();
    mocks.session = { workingDir: '/tmp/task', status: 'active', orcaRole: 'worker', source: 'desktop' };
    expect(await resolveFeishuReplyInput(im, 'desktop-sess-1', input, buddy)).toBeNull();
    mocks.session = { workingDir: '', status: 'active', source: 'desktop' };
    expect(await resolveFeishuReplyInput(im, 'desktop-sess-1', input, buddy)).toBeNull();

    mocks.session = {
      workingDir: '/tmp/task', status: 'active', source: 'feishu',
      feishuBotAppId: 'cli_bot', feishuOpenId: 'ou_owner',
    };
    mocks.binding = null;
    expect(await resolveFeishuReplyInput(im, 'native-dm', input, buddy)).toBeNull();

    mocks.session = {
      workingDir: '/tmp/task', status: 'active', source: 'feishu',
      feishuBotAppId: 'cli_bot', feishuOpenId: scopeKey, imUserId: 'ou_owner',
    };
    mocks.binding = { channel: 'feishu', botContextId: 'cli_other', userId: 'ou_other' };
    expect(await resolveFeishuReplyInput(im, 'taken-over-topic', input, buddy)).toBeNull();
    expect(sendNotification).not.toHaveBeenCalled();
  });
  it('stores the provider receipt and resolves the original session by bot, owner, chat and root', async () => {
    await expect(sendFeishuSessionNotification(im, 'original', 'done')).resolves.toEqual({
      messageId: 'om_root', chatId: 'oc_chat', sessionLinked: true,
    });
    expect(mocks.values).toHaveBeenCalledWith(expect.objectContaining({
      botContextId: 'cli_bot', userId: 'ou_owner', chatId: 'oc_chat', messageId: 'om_root', sessionId: 'original',
    }));
    await expect(resolveFeishuNotificationReply(im, event)).resolves.toBe('original');
    expect(mocks.where).toHaveBeenCalledWith([
      ['channel', 'feishu'], ['bot', 'cli_bot'], ['user', 'ou_owner'], ['message', 'om_root'], ['chat', 'oc_chat'],
    ]);
  });

  it('waits for an in-flight receipt before looking up a fast reply', async () => {
    let release!: (value: { messageId: string; chatId: string }) => void;
    sendNotification.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    mocks.origin = null;
    const send = sendFeishuSessionNotification(im, 'original', 'done');
    await Promise.resolve();
    const reply = resolveFeishuNotificationReply(im, event);
    await vi.waitFor(() => expect(mocks.where).toHaveBeenCalledTimes(1));
    mocks.origin = { sessionId: 'original' };
    release({ messageId: 'om_root', chatId: 'oc_chat' });
    await send;
    await expect(reply).resolves.toBe('original');
  });

  it('ignores another owner or bot and an unlinked legacy notification', async () => {
    await expect(resolveFeishuNotificationReply(im, { ...event, senderId: 'ou_other' })).resolves.toBeNull();
    await expect(resolveFeishuNotificationReply(im, { ...event, contextId: 'cli_other' })).resolves.toBeNull();
    expect(mocks.where).not.toHaveBeenCalled();
    mocks.origin = null;
    await expect(resolveFeishuNotificationReply(im, event)).resolves.toBeNull();
  });

  it('does not treat a past notification receipt as a Feishu output route', async () => {
    await expect(hasFeishuOutputAssociation('original')).resolves.toBe(false);
    await expect(hasFeishuOutputAssociation('original', { includeNotifications: true })).resolves.toBe(true);
    mocks.session = { ...mocks.session, source: 'feishu' };
    await expect(hasFeishuOutputAssociation('original')).resolves.toBe(true);
  });

  it('ignores official Feishu hook companion lanes while preserving self-built Feishu lanes', async () => {
    mocks.session = { workingDir: '/tmp/task', status: 'active', source: 'bot' };
    mocks.channelLinks = [
      { routeKey: officialCompanionLane('feishu', 'feishu:topic:cli_official:oc_chat:om_root:ou_owner:g1').routeKey },
    ];
    await expect(hasFeishuOutputAssociation('original')).resolves.toBe(false);

    mocks.channelLinks = [{ routeKey: 'im:feishu:official:not-a-valid-hash' }];
    await expect(hasFeishuOutputAssociation('original')).resolves.toBe(true);

    mocks.channelLinks = [{ routeKey: 'im:feishu:cli_bot:g:oc_chat' }];
    await expect(hasFeishuOutputAssociation('original')).resolves.toBe(true);
  });

  it('rejects a deleted original without treating its notification as unlinked', async () => {
    mocks.session = { workingDir: '/tmp/task', status: 'deleted' };
    await expect(resolveFeishuNotificationReply(im, event)).rejects.toThrow('unavailable');
  });

  it('does not persist a receipt into a replaced account', async () => {
    sendNotification.mockImplementationOnce(async () => {
      deactivateImAccountBoundary();
      return { messageId: 'om_root', chatId: 'oc_chat' };
    });
    await expect(sendFeishuSessionNotification(im, 'original', 'done')).resolves.toEqual({
      messageId: 'om_root', chatId: 'oc_chat', sessionLinked: false,
    });
    expect(mocks.values).not.toHaveBeenCalled();
  });

  it('returns the delivered receipt when persistence fails, without resending', async () => {
    mocks.values.mockRejectedValueOnce(new Error('SQLITE_FULL'));
    await expect(sendFeishuSessionNotification(im, 'original', 'done')).resolves.toEqual({
      messageId: 'om_root', chatId: 'oc_chat', sessionLinked: false,
    });
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(mocks.values).toHaveBeenCalledTimes(1);
  });

  it('returns the delivered receipt even if its chat id is absent', async () => {
    sendNotification.mockResolvedValueOnce({ messageId: 'om_root' });
    await expect(sendFeishuSessionNotification(im, 'original', 'done')).resolves.toEqual({
      messageId: 'om_root', sessionLinked: false,
    });
    expect(mocks.values).not.toHaveBeenCalled();
  });

  it('does not block an existing link on an unrelated send', async () => {
    let finish!: (value: { messageId: string; chatId: string }) => void;
    sendNotification.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const unrelated = sendFeishuSessionNotification(im, 'other', 'other');
    try {
      await expect(resolveFeishuNotificationReply(im, event)).resolves.toBe('original');
    } finally {
      finish({ messageId: 'om_other', chatId: 'oc_chat' });
      await unrelated;
    }
  });

  it('keeps an unlinked topic on its normal route when an unrelated send times out', async () => {
    vi.useFakeTimers();
    let finish!: (value: { messageId: string; chatId: string }) => void;
    sendNotification.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mocks.origin = null;
    const send = sendFeishuSessionNotification(im, 'other', 'other');
    try {
      const reply = resolveFeishuNotificationReply(im, event);
      const assertion = expect(reply).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(mocks.where).toHaveBeenCalledTimes(2);
    } finally {
      finish({ messageId: 'om_other', chatId: 'oc_chat' });
      await send;
      vi.useRealTimers();
    }
  });

  it('rechecks a fast reply as soon as its send finishes, even while another is pending', async () => {
    let finishOther!: (value: { messageId: string; chatId: string }) => void;
    let finishTarget!: (value: { messageId: string; chatId: string }) => void;
    mocks.origin = null;
    sendNotification.mockImplementationOnce(() => new Promise((resolve) => { finishOther = resolve; }));
    sendNotification.mockImplementationOnce(() => new Promise((resolve) => { finishTarget = resolve; }));
    const other = sendFeishuSessionNotification(im, 'other', 'other');
    const target = sendFeishuSessionNotification(im, 'original', 'done');
    const reply = resolveFeishuNotificationReply(im, event);
    await vi.waitFor(() => expect(mocks.where).toHaveBeenCalledTimes(1));
    mocks.origin = { sessionId: 'original' };
    finishTarget({ messageId: 'om_root', chatId: 'oc_chat' });
    try {
      await target;
      await expect(reply).resolves.toBe('original');
    } finally {
      finishOther({ messageId: 'om_other', chatId: 'oc_chat' });
      await other;
    }
  });

});
