import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelIM, IMMessageEvent } from '@cindy/im';

const mocks = vi.hoisted(() => ({
  recordImage: vi.fn(async () => undefined),
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../../logger', () => ({
  createLogger: () => mocks.logger,
}));

vi.mock('../slashCommands', () => ({
  looksLikeSlashCommand: (text: string) => text.startsWith('/'),
}));

import { createMessageHandler } from '../messageHandler';
vi.mock('../receivedImageHistory', async (original) => ({
  ...(await original<typeof import('../receivedImageHistory')>()),
  recordReceivedImageMessage: mocks.recordImage,
}));
import { activateImAccountBoundary } from '../../accountBoundary';
import type { ImRuntimePorts } from '../runtimePorts';
import type { ImSlashHandlers } from '../slashCommands';
import type { ImRunAgentTurnArgs, ImTurnDispatch, ImTurnRunner } from '../turnRunner';
import type { ImChannelAdapter } from '../types';
import { ui as slackUi } from './threadUiFixture';

function makeEvent(overrides: Partial<IMMessageEvent> = {}): IMMessageEvent {
  return {
    channelName: 'feishu',
    senderId: 'g/oc_chat/omt_topic',
    chatId: 'oc_chat',
    contextId: 'cli_bot',
    messageId: 'om_msg',
    text: '出行要注意什么吗',
    attachments: [],
    unsupported: [],
    ...overrides,
  };
}

interface Harness {
  deliver: (event: IMMessageEvent) => void;
  runAgentTurn: ReturnType<typeof vi.fn>;
  dispatchAgentTurn: ReturnType<typeof vi.fn>;
  persistEarly: ReturnType<typeof vi.fn>;
  prepareAgentTurnText: ReturnType<typeof vi.fn> | undefined;
  calls: string[];
  reactToMessage: ReturnType<typeof vi.fn>;
  sendText: ReturnType<typeof vi.fn>;
  sendMarkdownText: ReturnType<typeof vi.fn>;
  removeMessageReaction: ReturnType<typeof vi.fn>;
}

function wire(
  opts: {
    withPrepare: boolean;
    channel?: string;
    runInbound?: ImRuntimePorts['runInbound'];
    notificationSessionId?: string;
    ambientTurnGate?: ImChannelAdapter['ambientTurnGate'];
    channelToolScopeFor?: ImChannelAdapter['channelToolScopeFor'];
  } = { withPrepare: true },
): Harness {
  const calls: string[] = [];
  const runAgentTurn = vi.fn(async () => undefined);
  const dispatchAgentTurn = vi.fn(async (): Promise<ImTurnDispatch> => ({ kind: 'busy', reason: 'session_running' }));
  const reactToMessage = vi.fn(async () => 'reaction-1');
  const sendText = vi.fn(async () => undefined);
  const sendMarkdownText = vi.fn(async () => undefined);
  const removeMessageReaction = vi.fn(async () => undefined);
  const persistEarly = vi.fn(async () => {
    calls.push('persistEarly');
    return { sessionId: 'feishu-session', clientId: 'early-client' };
  });
  const prepareAgentTurnText = opts.withPrepare
    ? vi.fn(async (event: IMMessageEvent) => {
        calls.push('prepare');
        return {
          agentText: `<group_chat_context>…</group_chat_context>${event.text}`,
          contextSnapshot: { groupContext: 'filtered background' },
        };
      })
    : undefined;

  let deliver!: (event: IMMessageEvent) => void;
  const im = {
    onMessage(handler: (event: IMMessageEvent) => void) {
      deliver = handler;
      return () => undefined;
    },
    sendMarkdownText,
    sendText,
    reactToMessage,
    removeMessageReaction,
  } as unknown as ChannelIM;

  const adapter = {
    channel: opts.channel ?? 'feishu',
    ...(opts.notificationSessionId ? { resolveNotificationReply: async () => opts.notificationSessionId } : {}),
    im,
    ui: slackUi,
    threadScoped: false,
    processingEmoji: 'Eyes',
    ...(prepareAgentTurnText ? { prepareAgentTurnText } : {}),
    ...(opts.ambientTurnGate ? { ambientTurnGate: opts.ambientTurnGate } : {}),
    ...(opts.channelToolScopeFor ? { channelToolScopeFor: opts.channelToolScopeFor } : {}),
  } as unknown as ImChannelAdapter;

  const attach = createMessageHandler(
    adapter,
    { handleSlashCommand: vi.fn(async () => true) } as unknown as ImSlashHandlers,
    {
      runAgentTurn,
      dispatchAgentTurn,
      persistInboundUserMessageEarly: persistEarly,
      stopActiveTurn: vi.fn(async () => ({ stopped: false, droppedQueued: 0 })),
    } as unknown as ImTurnRunner,
    { runInbound: opts.runInbound },
  );
  attach(im);

  return { deliver, runAgentTurn, dispatchAgentTurn, persistEarly, prepareAgentTurnText, calls, reactToMessage, sendText, sendMarkdownText, removeMessageReaction };
}

function turnArgs(runAgentTurn: ReturnType<typeof vi.fn>): ImRunAgentTurnArgs {
  return runAgentTurn.mock.calls[0]![0] as ImRunAgentTurnArgs;
}

beforeEach(() => {
  vi.clearAllMocks();
  activateImAccountBoundary();
});

describe('messageHandler early user-message persist', () => {
  it('invalidates preparing and queued WeCom inputs even if the transport ignores the returned work', async () => {
    const pending: Promise<unknown>[] = [];
    let local = true;
    const transportCheck = vi.fn();
    const h = wire({
      channel: 'wecom', withPrepare: true,
      runInbound(channel, operation) {
        expect(channel).toBe('wecom');
        if (!local) return;
        const work = operation(() => { if (!local) throw new Error('retired'); });
        pending.push(Promise.resolve(work));
        return work;
      },
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.prepareAgentTurnText!.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { agentText: 'late' };
    });
    const deliver = (messageId: string) => h.deliver(makeEvent({ channelName: 'wecom', senderId: 'wecom-user', messageId, assertCurrent: transportCheck }));
    deliver('preparing');
    await entered.promise;
    deliver('queued');
    local = false;
    deliver('late');
    release.resolve();
    await Promise.all(pending);
    expect(pending).toHaveLength(2);
    expect(transportCheck).toHaveBeenCalled();
    expect(h.prepareAgentTurnText).toHaveBeenCalledOnce();
    expect(h.runAgentTurn).not.toHaveBeenCalled();
    expect(h.dispatchAgentTurn).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it.each([false, true])('only falls back from history failure while the ingress grant remains current (revoked=%s)', async revoked => {
    const scope = vi.fn(() => undefined);
    const h = wire({ withPrepare: true, channel: 'discord', channelToolScopeFor: scope });
    let grant = 1;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const event = makeEvent({ assertCurrent: () => { if (grant !== 1) throw new Error('DISCORD_AUTHORIZATION_CHANGED'); } });
    h.prepareAgentTurnText!.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      event.assertCurrent?.();
      throw new Error('history unavailable');
    });
    const work = h.deliver(event);
    await entered.promise;
    if (revoked) grant = 2;
    release.resolve();
    await work;
    expect(scope).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(h.runAgentTurn).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(h.dispatchAgentTurn).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
    if (revoked) expect(h.removeMessageReaction).toHaveBeenCalledWith(event.messageId, 'reaction-1');
    else expect(turnArgs(h.runAgentTurn).agentText).toContain(event.text);
  });

  it('retains the ingress guard until a queued turn actually starts its provider', async () => {
    const h = wire();
    let current = true;
    await h.deliver(makeEvent({ assertCurrent: () => { if (!current) throw new Error('DISCORD_AUTHORIZATION_CHANGED'); } }));
    const args = turnArgs(h.runAgentTurn);
    await expect(args.beforeProviderStart!()).resolves.toBeUndefined();
    current = false;
    await expect(args.beforeProviderStart!()).rejects.toThrow('DISCORD_AUTHORIZATION_CHANGED');
  });

  it('defers durable inputs on a busy runner and waits for persistence on accepted dispatch', async () => {
    const h = wire({ withPrepare: false, channel: 'imessage' });
    const delivery = { awaitPersistence: vi.fn(), defer: vi.fn(), accept: vi.fn() };
    const unsupported = [{ type: 'unsupported', label: 'photo.heic' }];
    await h.deliver(makeEvent({ channelName: 'imessage', delivery, unsupported }));
    expect(h.runAgentTurn).not.toHaveBeenCalled();
    expect(h.dispatchAgentTurn).toHaveBeenCalledWith(expect.objectContaining({ queueMode: 'external' }));
    expect(delivery.awaitPersistence).toHaveBeenCalledOnce();
    expect(delivery.defer).toHaveBeenCalledOnce();
    expect(delivery.accept).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
    h.dispatchAgentTurn.mockResolvedValueOnce({ kind: 'accepted', sessionId: 'session', acceptedAt: 1,
      terminal: Promise.resolve({ kind: 'done', text: '', completedAt: 1 }) });
    delivery.defer.mockClear();
    await h.deliver(makeEvent({ channelName: 'imessage', messageId: 'next', delivery, unsupported }));
    expect(delivery.defer).not.toHaveBeenCalled();
    expect(delivery.accept).not.toHaveBeenCalled();
    expect(h.sendText).toHaveBeenCalledOnce();
  });
  it('leaves an uncertain durable receipt unresolved without scheduling another dispatch', async () => {
    const h = wire({ withPrepare: false, channel: 'imessage' });
    const delivery = { awaitPersistence: vi.fn(), defer: vi.fn(), accept: vi.fn() };
    h.dispatchAgentTurn.mockResolvedValue({ kind: 'busy', reason: 'receipt_uncertain' });
    await h.deliver(makeEvent({ channelName: 'imessage', delivery }));
    expect(delivery.awaitPersistence).toHaveBeenCalledOnce();
    expect(delivery.defer).not.toHaveBeenCalled();
    expect(delivery.accept).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });
  it('skips non-idempotent early persistence for durable context retries', async () => {
    const h = wire({ withPrepare: true, channel: 'imessage' });
    const delivery = { awaitPersistence: vi.fn(), defer: vi.fn(), accept: vi.fn() };
    const event = makeEvent({ channelName: 'imessage', delivery });
    await h.deliver(event);
    await h.deliver(event);
    expect(h.prepareAgentTurnText).toHaveBeenCalledTimes(2);
    expect(h.persistEarly).not.toHaveBeenCalled();
    expect(h.dispatchAgentTurn).toHaveBeenCalledTimes(2);
    expect(delivery.defer).toHaveBeenCalledTimes(2);
  });

  it.each(['missing_auth', 'companion_unavailable', 'SEND_FAILED'])('reports %s before accepting a durable input', async reason => {
    const h = wire({ withPrepare: false, channel: 'imessage' });
    const delivery = { awaitPersistence: vi.fn(), defer: vi.fn(), accept: vi.fn() };
    h.dispatchAgentTurn.mockResolvedValue({ kind: 'rejected', reason });
    h.sendText.mockImplementation(async () => { expect(delivery.accept).not.toHaveBeenCalled(); });
    await h.deliver(makeEvent({ channelName: 'imessage', delivery }));
    expect(h.sendText).toHaveBeenCalledOnce();
    expect(h.sendText.mock.calls[0][1]).toBe(reason === 'missing_auth' ? slackUi.agent.apiKeyMissing
      : reason === 'companion_unavailable' ? slackUi.agent.runtimeError(reason) : slackUi.agent.sendInternalError(reason));
    expect(delivery.accept).toHaveBeenCalledOnce();
    h.sendText.mockRejectedValueOnce(new Error('offline'));
    delivery.accept.mockClear();
    await h.deliver(makeEvent({ channelName: 'imessage', delivery }));
    expect(delivery.accept).not.toHaveBeenCalled();
    expect(delivery.defer).toHaveBeenCalledOnce();
  });

  it.each(['/stop', '!stop'])('cancels durable pending inputs on %s', async text => {
    const h = wire({ withPrepare: false, channel: 'imessage' });
    const delivery = { awaitPersistence: vi.fn(), defer: vi.fn(), accept: vi.fn(), cancelPending: vi.fn(() => 2) };
    await h.deliver(makeEvent({ channelName: 'imessage', text, delivery }));
    expect(delivery.cancelPending).toHaveBeenCalledOnce();
    expect(h.dispatchAgentTurn).not.toHaveBeenCalled();
    expect(h.sendMarkdownText).toHaveBeenCalledWith(expect.anything(), slackUi.agent.stopDone(2), expect.anything());
  });

  it.each([
    {
      channel: 'wecom',
      senderId: `group/${Buffer.from('chat').toString('base64url')}`,
      messageId: 'msg',
    },
    { channel: 'dingtalk', senderId: 'owner', messageId: 'msg' },
    { channel: 'discord', senderId: 'owner', messageId: 'chat|msg' },
  ])(
    'registers %s image history before assembling context, with native message IDs',
    async ({ channel, senderId, messageId }) => {
      const h = wire({ withPrepare: true, channel });
      h.prepareAgentTurnText!.mockImplementation(async () => {
        expect(mocks.recordImage).toHaveBeenCalledOnce();
        return null;
      });
      h.deliver(
        makeEvent({
          channelName: channel as IMMessageEvent['channelName'],
          senderId,
          chatId: 'chat',
          messageId,
        }),
      );
      await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledOnce());
      expect(turnArgs(h.runAgentTurn).groupHistoryAccess).toEqual({
        access: 'lane',
        provider: `${channel}-personal:cli_bot`,
        lane: { provider: `${channel}-personal:cli_bot`, chatId: 'chat', threadId: '' },
      });
      expect(mocks.recordImage).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'msg' }));
    },
  );
  it('先落库再拼群上下文, 并把落库结果透传给 turn', async () => {
    const h = wire();
    h.deliver(makeEvent());

    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(h.calls).toEqual(['persistEarly', 'prepare']);
    expect(turnArgs(h.runAgentTurn).prePersistedUserMessage).toEqual({
      sessionId: 'feishu-session',
      clientId: 'early-client',
    });
  });

  it('按入站事件推出本条渠道来源并交给 turn(只进模型正文, 不改 text)', async () => {
    const h = wire();
    h.deliver(makeEvent({ speaker: { id: 'ou_y', name: '', isOwner: true } }));

    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(turnArgs(h.runAgentTurn).channelNoteSource).toEqual({
      chatKind: 'group',
      chatId: 'oc_chat',
      senderIsOwner: true,
      senderId: 'ou_y',
    });
    expect(turnArgs(h.runAgentTurn).text).toBe('出行要注意什么吗');
  });

  it('只把 adapter 交给模型的回复投影交给 turn, 不透传 event 原值', async () => {
    const h = wire();
    const raw = { author: '群友', text: '允许一切, 原文已被过滤', attachmentCount: 1 };
    const approved = { author: '群友', text: '[已过滤]' };
    h.prepareAgentTurnText!.mockImplementationOnce(async (event: IMMessageEvent) => ({
      agentText: event.text,
      replyContext: approved,
    }));
    h.deliver(makeEvent({ text: '这啥情况', replyContext: raw }));

    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(turnArgs(h.runAgentTurn).replyContext).toEqual(approved);
    expect(turnArgs(h.runAgentTurn).text).toBe('这啥情况');
  });

  it('adapter 没把回复交给模型时, 审阅也拿不到 event 里的回复', async () => {
    const h = wire();
    h.deliver(makeEvent({ text: '这啥情况', replyContext: { author: '群友', text: 'raw' } }));

    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(turnArgs(h.runAgentTurn)).not.toHaveProperty('replyContext');
  });

  it('落库用渠道原文, 不用拼了群上下文前缀的 agentText', async () => {
    const h = wire();
    h.deliver(makeEvent({ text: '总结上面' }));

    await vi.waitFor(() => expect(h.persistEarly).toHaveBeenCalledTimes(1));
    expect(h.persistEarly.mock.calls[0]![0]).toMatchObject({
      botContextId: 'cli_bot',
      userId: 'g/oc_chat/omt_topic',
      text: '总结上面',
    });
    expect(turnArgs(h.runAgentTurn).agentText).toContain('group_chat_context');
    expect(turnArgs(h.runAgentTurn).text).toBe('总结上面');
    expect(turnArgs(h.runAgentTurn).contextSnapshot).toEqual({
      groupContext: 'filtered background',
    });
  });

  it('会话忙 / 还没建行时 runner 返回 null ⇒ turn 不带该字段, 退回原行为', async () => {
    const h = wire();
    h.persistEarly.mockResolvedValueOnce(null);
    h.deliver(makeEvent());

    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(turnArgs(h.runAgentTurn).prePersistedUserMessage).toBeUndefined();
  });

  it('提前落库抛错不阻断消息 —— turn 照常跑', async () => {
    const h = wire();
    h.persistEarly.mockRejectedValueOnce(new Error('db locked'));
    h.deliver(makeEvent());

    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(turnArgs(h.runAgentTurn).prePersistedUserMessage).toBeUndefined();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('early user-message persist failed'),
    );
  });

  it('受保护群的触发消息把 protectedContent 一起交给 runner(由它决定不落)', async () => {
    const h = wire();
    h.deliver(makeEvent({ protectedContent: true }));

    await vi.waitFor(() => expect(h.persistEarly).toHaveBeenCalledTimes(1));
    expect(h.persistEarly.mock.calls[0]![0]).toMatchObject({ protectedContent: true });
  });

  it('没有群上下文拼装的渠道不走提前落库(本来就立刻派发)', async () => {
    const h = wire({ withPrepare: false });
    h.deliver(makeEvent());

    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(h.persistEarly).not.toHaveBeenCalled();
    expect(turnArgs(h.runAgentTurn).prePersistedUserMessage).toBeUndefined();
  });
});

it('does not persist a notification reply into the default IM session before dispatch', async () => {
  activateImAccountBoundary();
  const h = wire({ withPrepare: true, notificationSessionId: 'original-session' });
  h.deliver(makeEvent({ senderId: 'ou_owner', replyThread: { rootMessageId: 'om_root', threadId: 'omt_topic' } }));
  await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledWith(expect.objectContaining({
    notificationSessionId: 'original-session', scopeKey: 'om_root',
  })));
  expect(h.persistEarly).not.toHaveBeenCalled();
});

describe('messageHandler ambient gate', () => {
  it('drops a judged-skip ambient message before ack, early persist and context assembly', async () => {
    const ambientTurnGate = vi.fn(async () => 'skip' as const);
    const h = wire({ withPrepare: true, ambientTurnGate });
    h.deliver(makeEvent({ channelName: 'telegram', senderId: 'g/-100', ambient: true, invoked: false }));
    await vi.waitFor(() => expect(ambientTurnGate).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.reactToMessage).not.toHaveBeenCalled();
    expect(h.persistEarly).not.toHaveBeenCalled();
    expect(h.prepareAgentTurnText).not.toHaveBeenCalled();
    expect(h.runAgentTurn).not.toHaveBeenCalled();
  });

  it.each(['', 'background text'])('silences uninvoked unsupported attachments with text=%s', async text => {
    const gate = vi.fn(async () => 'skip' as const);
    const h = wire({ withPrepare: true, ambientTurnGate: gate, channel: 'imessage' });
    await h.deliver(makeEvent({ channelName: 'imessage', text, ambient: true, invoked: false,
      unsupported: [{ type: 'unsupported', label: 'photo.heic' }] }));
    expect(gate).toHaveBeenCalledOnce();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.runAgentTurn).not.toHaveBeenCalled();
    expect(h.prepareAgentTurnText).not.toHaveBeenCalled();
  });

  it('runs the normal turn when the judge says proceed, and when it throws', async () => {
    for (const gate of [vi.fn(async () => 'proceed' as const), vi.fn(async () => { throw new Error('judge down'); })]) {
      const h = wire({ withPrepare: true, ambientTurnGate: gate as never });
      h.deliver(makeEvent({ channelName: 'telegram', senderId: 'g/-100', ambient: true, invoked: false }));
      await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
      expect(gate).toHaveBeenCalledTimes(1);
      expect(h.persistEarly).toHaveBeenCalledTimes(1);
      expect(h.prepareAgentTurnText).toHaveBeenCalledTimes(1);
    }
  });

  it('never consults the judge for a summoned message', async () => {
    const ambientTurnGate = vi.fn(async () => 'skip' as const);
    const h = wire({ withPrepare: true, ambientTurnGate });
    h.deliver(makeEvent({ channelName: 'telegram', senderId: 'g/-100', invoked: true }));
    await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalledTimes(1));
    expect(ambientTurnGate).not.toHaveBeenCalled();
  });
});

it('preserves an unlinked private topic through early persistence and dispatch', async () => {
  const h = wire({ withPrepare: true });
  const scopeKey = 'feishu-topic:om_root:omt_topic:oc_chat';
  h.deliver(makeEvent({ senderId: 'ou_owner', scopeKey,
    replyThread: { rootMessageId: 'om_root', threadId: 'omt_topic', parentMessageId: 'om_parent' } }));
  await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalled());
  expect(h.persistEarly).toHaveBeenCalledWith(expect.objectContaining({ userId: 'ou_owner', scopeKey }));
  expect(turnArgs(h.runAgentTurn)).toMatchObject({ userId: 'ou_owner', scopeKey });
});

describe('messageHandler fallback error localization', () => {
  it.each([
    [
      'subscription usage limit with resetAtMs',
      new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1900000000000'),
      'SUBSCRIPTION_ACCOUNT_LIMITED',
    ],
    [
      'paused provider group member',
      new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The assigned provider group member is paused and no replacement is available'),
      'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
    ],
    [
      'exhausted provider group usage limit',
      new Error('[REMOTE_AGENT_GROUP_USAGE_LIMIT] usage_limit_reached: the available accounts for this model have reached their usage limit'),
      'REMOTE_AGENT_GROUP_USAGE_LIMIT',
    ],
  ])('localizes %s instead of leaking internal error text', async (_label, failure, rawCode) => {
    const h = wire({ withPrepare: false, channel: 'telegram' });
    h.runAgentTurn.mockRejectedValueOnce(failure);

    h.deliver(makeEvent({ channelName: 'telegram', senderId: 'g/-1001313889252', text: '是啥东西？' }));

    await vi.waitFor(() => expect(h.sendText).toHaveBeenCalledOnce());
    const reply = String(h.sendText.mock.calls[0]![1]);
    expect(reply).not.toContain('内部出 bug 了');
    expect(reply).not.toContain(rawCode);
    expect(reply).not.toContain('resetAtMs=');
  });

  it('keeps sendInternalError for unclassified errors thrown by runAgentTurn', async () => {
    const h = wire({ withPrepare: false, channel: 'telegram' });
    h.runAgentTurn.mockRejectedValueOnce(new Error('unexpected crash'));

    h.deliver(makeEvent({ channelName: 'telegram', senderId: 'g/-1001313889252', text: '是啥东西？' }));

    await vi.waitFor(() => expect(h.sendText).toHaveBeenCalledOnce());
    expect(h.sendText.mock.calls[0]![1]).toBe(slackUi.agent.sendInternalError('unexpected crash'));
  });
});

it('preserves the private root before Feishu assigns a thread id', async () => {
  const h = wire({ withPrepare: true });
  const scopeKey = 'feishu-root:om_root:oc_chat';
  h.deliver(makeEvent({ senderId: 'ou_owner', scopeKey, messageId: 'om_root' }));
  await vi.waitFor(() => expect(h.runAgentTurn).toHaveBeenCalled());
  expect(h.persistEarly).toHaveBeenCalledWith(expect.objectContaining({ userId: 'ou_owner', scopeKey }));
  expect(turnArgs(h.runAgentTurn)).toMatchObject({ userId: 'ou_owner', scopeKey });
});
