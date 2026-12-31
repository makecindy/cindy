import fs from 'node:fs/promises';
import { guestPolicySkipped } from '../../shared/__tests__/guestPolicyProbe';
import os from 'node:os';
import path from 'node:path';
import * as storage from '../../../appSessionState.js';
import { directDeliveryFile, prepareDirectDelivery } from '../directDelivery';
import { expect, it, vi } from 'vitest';
import { BlueBubblesIM, type IMMessageEvent } from '@cindy/im';
import type { InteractionRequest } from '@cindy/maker-core';
import type { SharedPermission } from '../../../maker-ipc/sharedPermission';
import { beginInteractionRoute, installDesktopInteractionHandler, requestHostInteraction } from '../../../maker-ipc/interactionRouter';
import type { ImChannelAdapter } from '../../shared/types';
import { wireIMessageOrchestrator } from '../adapter';
import { authorizedIMessageRoute, readBotImConnection } from '../../shared/botImConnectionStore';
import { prepareImInputReceipt } from '../../shared/inputReceipt';

vi.mock('../../shared/orchestrator', () => ({ createImOrchestrator: (adapter: ImChannelAdapter) => adapter }));
vi.mock('../../shared/channelGroupWindow', () => ({ IMESSAGE_GROUP_WINDOW: { record: vi.fn(), buildContextPrefix: vi.fn() }, sanitizeGroupWindowName: (name: string) => name }));
vi.mock('../../shared/botImConnectionStore', () => ({ readBotImConnection: vi.fn(), authorizedIMessageRoute: vi.fn() }));
vi.mock('../../shared/inputReceipt', () => ({ prepareImInputReceipt: vi.fn() }));

it('uses the current durable transport binding for receipt admission and refuses a replaced binding', async () => {
  const record = { id: 'connection', channel: 'imessage' as const, botId: 'bot', createdAt: 1, botContextId: 'context' };
  vi.mocked(readBotImConnection).mockReturnValue(record);
  const transport = { getOwnerUserId: () => 'owner', isGroup: () => false, botContextId: 'context', connectedOrigin: 'http://localhost:1234' };
  const adapter = wireIMessageOrchestrator(transport as never, {} as never,
    { instanceKey: 'imessage', connectionId: record.id, companionBotId: record.botId }) as unknown as ImChannelAdapter;
  const delivery = { awaitPersistence: vi.fn(), accept: vi.fn(), defer: vi.fn(), isCancelled: () => false };
  const event: IMMessageEvent = { channelName: 'imessage', contextId: 'context', senderId: 'owner', chatId: 'owner', messageId: 'guid',
    text: 'hello', speaker: { id: 'owner', name: 'Owner', isOwner: true }, attachments: [], unsupported: [], delivery };
  let assertAuthorized!: () => void;
  vi.mocked(prepareImInputReceipt).mockImplementation(async (_identity, _session, check) => {
    assertAuthorized = check; check(); return { kind: 'received' };
  });
  try {
    expect(await adapter.prepareInputReceipt!(event, 'task')).toEqual({ kind: 'received' });
    expect(prepareImInputReceipt).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'guid', authority: expect.stringContaining('connection') }), 'task', expect.any(Function));
    expect(delivery.awaitPersistence).toHaveBeenCalled();
    vi.mocked(readBotImConnection).mockReturnValue({ ...record, createdAt: 2 });
    expect(assertAuthorized).toThrow('authority changed');
    expect(await adapter.prepareInputReceipt!({ ...event, speaker: { ...event.speaker!, isOwner: false } }, 'task')).toBeUndefined();
  } finally {
    vi.mocked(readBotImConnection).mockReset();
    vi.mocked(prepareImInputReceipt).mockReset();
  }
});

it('shares the durable receipt for an owner group only while its delegated route is current', async () => {
  const route = { botId: 'delegate', revision: 'one', authorization: 'grant', replyMode: 'mention' as const };
  const record = { id: 'connection', channel: 'imessage' as const, botId: 'bot', createdAt: 1, botContextId: 'context', iMessageGroupRoutes: { group: route } };
  vi.mocked(readBotImConnection).mockReturnValue(record);
  vi.mocked(authorizedIMessageRoute).mockImplementation((current, chat, grant) => {
    const candidate = current?.iMessageGroupRoutes?.[chat];
    return candidate?.authorization === grant ? candidate : undefined;
  });
  const transport = { getOwnerUserId: () => 'owner', isGroup: () => true, groupAuthorization: () => 'grant', botContextId: 'context', connectedOrigin: 'http://localhost:1234' };
  const adapter = wireIMessageOrchestrator(transport as never, {} as never,
    { instanceKey: 'imessage', connectionId: record.id, companionBotId: record.botId }) as unknown as ImChannelAdapter;
  const event: IMMessageEvent = { channelName: 'imessage', contextId: 'context', senderId: 'group', chatId: 'group', messageId: 'guid',
    text: 'hello', speaker: { id: 'owner-address', name: 'Owner', isOwner: true }, attachments: [], unsupported: [],
    delivery: { awaitPersistence: vi.fn(), accept: vi.fn(), defer: vi.fn(), isCancelled: () => false } };
  let assertAuthorized!: () => void;
  vi.mocked(prepareImInputReceipt).mockImplementation(async (_identity, _session, check) => { assertAuthorized = check; check(); return { kind: 'received' }; });
  try {
    expect(await adapter.prepareInputReceipt!(event, 'task')).toEqual({ kind: 'received' });
    expect(prepareImInputReceipt).toHaveBeenCalledWith(expect.objectContaining({ authority: expect.stringContaining('delegate') }), 'task', expect.any(Function));
    expect(await adapter.prepareInputReceipt!({ ...event, protectedContent: true }, 'task')).toBeUndefined();
    vi.mocked(readBotImConnection).mockReturnValue({ ...record, iMessageGroupRoutes: { group: { ...route, revision: 'two' } } });
    expect(assertAuthorized).toThrow('authority changed');
    vi.mocked(readBotImConnection).mockReturnValue({ ...record, iMessageGroupRoutes: {} });
    expect(await adapter.prepareInputReceipt!(event, 'task')).toBeUndefined();
  } finally {
    vi.mocked(readBotImConnection).mockReset();
    vi.mocked(authorizedIMessageRoute).mockReset();
    vi.mocked(prepareImInputReceipt).mockReset();
  }
});

it('passes selected iMessage media as model input on group mentions and inline DM replies', async () => {
  const { IMESSAGE_GROUP_WINDOW } = await import('../../shared/channelGroupWindow');
  vi.mocked(IMESSAGE_GROUP_WINDOW.buildContextPrefix).mockResolvedValue({ prefix: 'background', attachmentMessageIds: ['photo'], commit: () => {} });
  const photo = { kind: 'image' as const, originalName: 'a.png', mimeType: 'image/png', absPath: '/test/a.png' };
  const contextMedia = vi.fn(async () => ({ attachments: [photo], unavailable: [], providedBy: [{ originalName: 'a.png', author: 'Guest' }] }));
  const adapter = wireIMessageOrchestrator({ isGroup: (id: string) => id === 'group', contextMedia } as never, {} as never,
    { instanceKey: 'test', companionBotId: 'bot', connectionId: 'conn' }) as unknown as ImChannelAdapter;
  for (const chatId of ['group', 'dm']) {
    const event = { chatId, text: 'look', attachments: [], contextId: 'bot', messageId: 'request', imessageReplyGuid: 'root' } as unknown as IMMessageEvent;
    expect((await adapter.prepareAgentTurnText!(event))?.contextAttachments).toEqual([photo]);
    expect(contextMedia).toHaveBeenLastCalledWith(event, chatId === 'group' ? ['photo'] : []);
  }
});

it('honors Full access for guest DMs/groups while retaining policy in other modes and guest tool scope', () => {
  const acknowledgeIncoming = vi.fn();
  const adapter = wireIMessageOrchestrator({
    acknowledgeIncoming,
    isGroup: (id: string) => id.startsWith('any;+;'),
  } as never, {} as never, {
    instanceKey: 'test', companionBotId: 'bot-test', connectionId: 'connection-test',
  }) as unknown as ImChannelAdapter;
  for (const chatId of ['any;-;guest@example.test', 'any;+;group']) {
    const event = { contextId: 'bot-test', chatId, senderId: chatId, messageId: 'guest-message',
      speaker: { id: 'guest@example.test', name: 'Guest', isOwner: false } } as IMMessageEvent;
    const policy = adapter.turnPermissionPolicyFor!(event)!;
    expect(policy.autoReviewContext).toMatchObject({ requesterAuthority: 'guest' });
    expect(guestPolicySkipped(adapter, 'imessage', 'bypassPermissions')).toBe(true);
    for (const mode of ['auto', 'ask', 'acceptEdits'] as const) {
      expect(guestPolicySkipped(adapter, 'imessage', mode)).toBe(false);
    }
    expect(adapter.channelToolScopeFor?.(event)).toMatchObject({ chatId, requesterIsOwner: false });
    expect(adapter.turnPermissionPolicyFor!({ ...event, speaker: { ...event.speaker!, isOwner: true } })).toBeUndefined();
  }
  void adapter.onUserMessagePersisted!({ sessionId: 'session', userMessageId: 'failed', persisted: false });
  expect(acknowledgeIncoming).not.toHaveBeenCalled();
  void adapter.onUserMessagePersisted!({ sessionId: 'session', userMessageId: 'accepted', persisted: true });
  expect(acknowledgeIncoming).toHaveBeenCalledWith('accepted');
});

it.each(['send-failed', 'group-only'])('keeps Desktop permission available when iMessage presentation is %s', async scenario => {
  const im = new BlueBubblesIM({} as never, {} as never);
  vi.spyOn(im, 'getOwnerUserId').mockReturnValue(scenario === 'group-only' ? null : 'owner');
  const send = vi.spyOn(im, 'sendText').mockRejectedValue(new Error('channel unavailable'));
  const adapter = wireIMessageOrchestrator(im, {} as never, {
    instanceKey: 'test', companionBotId: 'bot-test', connectionId: 'connection-test',
  }) as unknown as ImChannelAdapter;
  const session = { id: `imessage-permission-${scenario}`, setInteractionListener: vi.fn() };
  let desktop!: SharedPermission;
  installDesktopInteractionHandler(session, (_request, shared) => { desktop = shared!; return shared!.result; });
  const lease = beginInteractionRoute(session, {
    route: { sessionId: session.id, turnId: 'turn', origin: { kind: 'im', channel: 'imessage' }, interactionSurface: 'channel-card' },
    handle: (request, shared) => adapter.handleTextInteraction!('group', request, { sharedPermission: shared }),
  });
  try {
    const request = { kind: 'permission', requestId: `permission-${scenario}`, toolName: 'Read', input: {} } as InteractionRequest;
    const decision = requestHostInteraction(session, request, new AbortController().signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(send).toHaveBeenCalledTimes(scenario === 'group-only' ? 0 : 1);
    expect(desktop.decision).toBeUndefined();
    expect(desktop.decide({ kind: 'permission', behavior: 'allow' })).toBe(true);
    await expect(decision).resolves.toMatchObject({ kind: 'permission', behavior: 'allow' });
  } finally { lease.release(); await im.dispose(); }
});

it('routes plan review to the verified owner and dismisses it when the owner chat is unavailable', async () => {
  const im = new BlueBubblesIM({} as never, {} as never);
  const owner = vi.spyOn(im, 'getOwnerUserId').mockReturnValue('owner');
  const reply = vi.spyOn(im, 'requestTextReply').mockImplementation(async (_chat, _prompt, parse) => parse('deny')!);
  const adapter = wireIMessageOrchestrator(im, {} as never, {
    instanceKey: 'test', companionBotId: 'bot-test', connectionId: 'connection-test',
  }) as unknown as ImChannelAdapter;
  const plan = { kind: 'plan_review', requestId: 'plan', plan: 'Example plan' } as const;
  try {
    const recordPlanSource = vi.fn();
    const answered = await adapter.handleTextInteraction!('group', plan, { recordPlanSource });
    expect(answered).toMatchObject({ kind: 'plan_review', behavior: 'deny' });
    expect(recordPlanSource).toHaveBeenCalledWith(answered, 'user');
    expect(reply).toHaveBeenCalledWith('owner', expect.any(String), expect.any(Function), undefined, undefined, expect.any(String), 'owner');
    owner.mockReturnValue(null);
    const unavailable = await adapter.handleTextInteraction!('group', plan, { recordPlanSource });
    expect(unavailable).toMatchObject({ kind: 'plan_review', behavior: 'deny', dismissed: true });
    expect(recordPlanSource).toHaveBeenCalledWith(unavailable, 'system');
    expect(reply).toHaveBeenCalledTimes(1);
  } finally { await im.dispose(); }
});

it('keeps digit-prefixed iMessage question replies verbatim while mapping exact option numbers', async () => {
  const im = new BlueBubblesIM({} as never, {} as never);
  const replies = [' 2 ', '3 天后再上线', '1个都不要', '2点前必须完成', '0', '99', '下周'];
  vi.spyOn(im, 'requestTextReply').mockImplementation(async (_chat, _prompt, parse) => parse(replies.shift()!, true)!);
  const adapter = wireIMessageOrchestrator(im, {} as never, {
    instanceKey: 'test', companionBotId: 'bot-test', connectionId: 'connection-test',
  }) as unknown as ImChannelAdapter;
  const request: InteractionRequest = {
    kind: 'ask_user_question',
    requestId: 'imessage-exact-option',
    questions: [
      {
        question: '什么时候上线？',
        options: [{ label: '今天' }, { label: '明天' }, { label: '取消上线' }],
      },
    ],
  };
  try {
    for (const expected of ['明天', '3 天后再上线', '1个都不要', '2点前必须完成', '0', '99', '下周']) {
      await expect(adapter.handleTextInteraction!('chat-1', request)).resolves.toEqual({
        kind: 'ask_user_question',
        answers: { '什么时候上线？': expected },
        answeredBy: { kind: 'owner' },
      });
    }
  } finally { await im.dispose(); }
});

it.each(['abort', 'release'])('clears the matching question waiter on host %s', async action => {
  const im = new BlueBubblesIM({} as never, {} as never);
  vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'question-prompt' });
  const requestReply = vi.spyOn(im, 'requestTextReply');
  const adapter = wireIMessageOrchestrator(im, {} as never, {
    instanceKey: 'cancel-test', companionBotId: 'bot-test', connectionId: 'connection-test',
  }) as unknown as ImChannelAdapter;
  const session = { id: `question-${action}`, setInteractionListener: vi.fn() };
  const controller = new AbortController();
  const lease = beginInteractionRoute(session, {
    route: { sessionId: session.id, turnId: 'turn', origin: { kind: 'im', channel: 'imessage' }, interactionSurface: 'channel-card' },
    handle: (request, shared) => adapter.handleTextInteraction!('group', request, { sharedPermission: shared }),
    onCancel: (id, decision) => adapter.cancelTextInteraction?.('group', id, decision),
  });
  try {
    const decision = requestHostInteraction(session, { kind: 'ask_user_question', requestId: 'abandoned',
      questions: [{ question: 'First?' }, { question: 'Second?' }] } as InteractionRequest, controller.signal);
    let settled = false;
    void decision.then(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    adapter.cancelTextInteraction?.('other-group', 'abandoned', { kind: 'ask_user_question', answers: {} });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    if (action === 'abort') controller.abort(); else lease.release();
    await expect(decision).resolves.toMatchObject({ kind: 'ask_user_question', answers: {} });
    const fresh = im.requestTextReply('group', 'Fresh?', text => text, 1000);
    const cancelled = expect(fresh).rejects.toThrow('BLUEBUBBLES_INTERACTION_CANCELLED');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(requestReply).toHaveBeenCalledTimes(2);
    await im.dispose();
    await cancelled;
  } finally { lease.release(); await im.dispose(); }
});

it('recovers the saved direct document verbatim only for its recipient and date', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-addressed-document-'));
  const privatePath = vi.spyOn(storage, 'ownerScopedUserDataPath').mockImplementation((...parts) => path.join(root, ...parts));
  const send = vi.fn(async (_chat: string, _text: string, _requestId: string) => ({ messageId: 'accepted' }));
  const origin = 'http://127.0.0.1:1234', connectionId = '123456abcdef';
  const target = 'any;-;one@example.test';
  const im = { connectedOrigin: origin, isGroup: (id: string) => id.includes(';+;'), sendDirectDelivery: send, commitFinal: vi.fn() };
  const adapter = wireIMessageOrchestrator(im as never, {} as never,
    { instanceKey: 'test', companionBotId: 'bot', connectionId }) as unknown as ImChannelAdapter;
  const scopeFor = (chatId: string, messageId = 'request') => {
    const scope = adapter.channelToolScopeFor!({ chatId, messageId } as IMMessageEvent);
    if (scope?.channel !== 'imessage') throw new Error('Expected an iMessage scope');
    return scope;
  };
  try {
    const text = 'QA morning report\nWeather: 17°C';
    const file = directDeliveryFile('bot', connectionId, origin, target);
    const record = prepareDirectDelivery(file, text);
    expect(scopeFor('any;+;group').readDirectDelivery).toBeUndefined();
    expect(scopeFor('any;-;two@example.test').readDirectDelivery!(0)).toBeNull();
    const first = scopeFor(target);
    expect(first.readDirectDelivery!(record.createdAt + 1)).toBeNull();
    expect(first.readDirectDelivery!(record.createdAt)).toEqual({ text, createdAt: record.createdAt });
    const second = scopeFor(target, 'explicit-second-request');
    expect(second.readDirectDelivery!(0)?.text).toBe(text);
    const updatedText = 'New document for the same recipient';
    prepareDirectDelivery(file, updatedText);
    const third = scopeFor(target, 'third-request');
    expect(third.readDirectDelivery!(0)?.text).toBe(updatedText);
    expect(send).not.toHaveBeenCalled();

    await first.commitChunkedFinal!({ userId: target, text: text.replace('\n', '  \n'), terminal: 'done' });
    expect(send).toHaveBeenLastCalledWith(target, text, expect.any(String));
    const firstReply = send.mock.calls[0][2];
    await first.commitChunkedFinal!({ userId: target, text, terminal: 'done' });
    expect(send).toHaveBeenLastCalledWith(target, text, firstReply);
    await second.commitChunkedFinal!({ userId: target, text, terminal: 'done' });
    expect(send).toHaveBeenLastCalledWith(target, text, expect.any(String));
    expect(send.mock.calls[2][2]).not.toBe(firstReply);
    await third.commitChunkedFinal!({ userId: target, text: updatedText, terminal: 'done' });
    expect(send).toHaveBeenLastCalledWith(target, updatedText, expect.any(String));
  } finally {
    privatePath.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('matches connectedOwnerChatForInput only for the exact live iMessage owner DM', () => {
  let status: { kind: 'connected'; appId: string } | { kind: 'disconnected' } = {
    kind: 'connected',
    appId: 'bb-ctx',
  };
  let botContextId = 'bb-ctx';
  let ownerChat: string | null = 'iMessage;-;+15551234567';
  let connectedOrigin: string | undefined = 'http://127.0.0.1:1234';
  const im = {
    getStatus: () => status,
    get botContextId() {
      return botContextId;
    },
    get connectedOrigin() {
      return connectedOrigin;
    },
    getOwnerUserId: () => ownerChat,
    isGroup: (id: string) => id.includes(';+;'),
  };
  const adapter = wireIMessageOrchestrator(im as never, {} as never, {
    instanceKey: 'test',
    companionBotId: 'buddy',
    connectionId: 'conn',
  }) as unknown as ImChannelAdapter;
  const directReply = {
    botContextId: 'bb-ctx',
    companionId: 'buddy',
    userId: 'iMessage;-;+15551234567',
    origin: 'http://127.0.0.1:1234',
  };
  const validInput = { im: 'imessage', imessageDirectReply: directReply };

  expect(adapter.connectedOwnerChatForInput?.('buddy', validInput)).toBe('iMessage;-;+15551234567');
  expect(adapter.connectedOwnerChatForInput?.('', validInput)).toBeUndefined();
  expect(adapter.connectedOwnerChatForInput?.('other-bot', validInput)).toBeUndefined();
  expect(adapter.connectedOwnerChatForInput?.('buddy', { im: 'imessage' })).toBeUndefined();
  expect(
    adapter.connectedOwnerChatForInput?.('buddy', {
      im: 'wecom',
      wecomDirectReply: { botContextId: 'bb-ctx', companionId: 'buddy', userId: 'iMessage;-;+15551234567' },
    }),
  ).toBeUndefined();
  expect(
    adapter.connectedOwnerChatForInput?.('buddy', {
      im: 'imessage',
      imessageDirectReply: { ...directReply, companionId: 'other-bot' },
    }),
  ).toBeUndefined();
  expect(
    adapter.connectedOwnerChatForInput?.('buddy', {
      im: 'imessage',
      imessageDirectReply: { ...directReply, botContextId: 'other-ctx' },
    }),
  ).toBeUndefined();
  expect(
    adapter.connectedOwnerChatForInput?.('buddy', {
      im: 'imessage',
      imessageDirectReply: { ...directReply, userId: 'iMessage;-;+15559999999' },
    }),
  ).toBeUndefined();
  expect(
    adapter.connectedOwnerChatForInput?.('buddy', {
      im: 'imessage',
      imessageDirectReply: { ...directReply, origin: 'http://127.0.0.1:9999' },
    }),
  ).toBeUndefined();
  expect(
    adapter.connectedOwnerChatForInput?.('buddy', {
      im: 'imessage',
      imessageDirectReply: {
        botContextId: 'bb-ctx',
        companionId: 'buddy',
        userId: 'iMessage;-;+15551234567',
      },
    }),
  ).toBeUndefined();

  status = { kind: 'disconnected' };
  expect(adapter.connectedOwnerChatForInput?.('buddy', validInput)).toBeUndefined();
  status = { kind: 'connected', appId: 'stale-ctx' };
  expect(adapter.connectedOwnerChatForInput?.('buddy', validInput)).toBeUndefined();
  status = { kind: 'connected', appId: 'bb-ctx' };

  ownerChat = null;
  expect(adapter.connectedOwnerChatForInput?.('buddy', validInput)).toBeUndefined();
  ownerChat = 'iMessage;+;chat-group';
  expect(
    adapter.connectedOwnerChatForInput?.('buddy', {
      im: 'imessage',
      imessageDirectReply: { ...directReply, userId: ownerChat },
    }),
  ).toBeUndefined();
  ownerChat = 'iMessage;-;+15551234567';

  connectedOrigin = 'http://127.0.0.1:5678';
  expect(adapter.connectedOwnerChatForInput?.('buddy', validInput)).toBeUndefined();
  connectedOrigin = 'http://127.0.0.1:1234';
  botContextId = '';
  expect(adapter.connectedOwnerChatForInput?.('buddy', validInput)).toBeUndefined();
});
