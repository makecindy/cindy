import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ImSessionRow } from '../../../im/shared/sessionRepo';
import {
  WechatIlinkError,
  type WechatCredentials,
  type WechatTransport,
} from '@cindy/wechat-ilink';

import type { DbClient } from '../../../localDb/client/DbClient';
import { PluginEngineUnsupportedError } from '../../../maker-host/engineKind';
import {
  beginInteractionRoute, installDesktopInteractionHandler, requestHostInteraction,
} from '../../../maker-ipc/interactionRouter';
import type { SharedPermission } from '../../../maker-ipc/sharedPermission';
import { setMainLocale } from '../../../i18n.desktop';
import { encryptWechatContextToken } from '../contextCrypto';
import { deps, host, fakeDb, blockingLiveTransport } from './wechatFixtures';
import { __testing, sessionIdFor, WechatIM } from '../WechatIM';

const mediaMocks = vi.hoisted(() => ({
  removeReleasedWechatFiles: vi.fn(async () => undefined),
  stage: vi.fn(),
}));

vi.mock('../mediaStaging', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mediaStaging')>();
  return {
    ...actual,
    stageWechatTaskMedia: (...args: Parameters<typeof actual.stageWechatTaskMedia>) =>
      mediaMocks.stage(...args) ?? actual.stageWechatTaskMedia(...args),
    removeReleasedWechatFiles: mediaMocks.removeReleasedWechatFiles,
  };
});

// 断言用的是中文控制文案：固定主进程语言，避免跟随测试机系统语言。
beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('WechatIM host boundary', () => {
  // #9486: discovery must use the credential-verified owner and current inbox
  // context, not the most recent peer or a source=wechat session. Unit tier,
  // exercising the real host lifecycle/store with only DB and network fakes.
  it.each([true, false])('discovers the owner only with known reply context: %s', async (known) => {
    const { im, db, transport } = restoredConnection(() => 0);
    transport.sendMessage = vi.fn(async () => { throw new Error('Unexpected send during discovery'); });
    const query = vi.mocked(db.queryOne);
    const originalQuery = query.getMockImplementation()!;
    const context = encryptWechatContextToken('private-context', Buffer.alloc(32, 3), 'epoch', 'owner-message');
    query.mockImplementation((async (sql: string, params: unknown[]) => {
      if (!sql.includes('context_nonce AS contextNonce')) return originalQuery(sql, params);
      expect(params).toEqual(['epoch', 'owner']);
      return known ? { taskId: 'owner-message', sessionId: 'companion-canonical',
        contextNonce: context.nonce, contextCiphertext: context.ciphertext, contextTag: context.tag } : undefined;
    }) as DbClient['queryOne']);
    expect(await im.getOwnerDeliveryTarget()).toBeNull();
    await im.init();
    try {
      const target = await im.getOwnerDeliveryTarget();
      if (known) {
        expect(target).toMatchObject({ receiver: 'owner', bindingEpoch: 'epoch' });
        expect(target!.isCurrent()).toBe(true);
        expect(Object.keys(target!).sort()).toEqual(['bindingEpoch', 'isCurrent', 'receiver']);
        await im.dispose();
        expect(target!.isCurrent()).toBe(false);
        expect(await im.getOwnerDeliveryTarget()).toBeNull();
      } else {
        expect(target).toBeNull();
      }
      expect(transport.sendMessage).not.toHaveBeenCalled();
    } finally { await im.dispose(); }
  });

  it('discards owner discovery when the connection ends during the inbox read', async () => {
    const { im, db } = restoredConnection(() => 0);
    await im.init();
    let complete!: (value: unknown) => void;
    const query = vi.mocked(db.queryOne);
    const originalQuery = query.getMockImplementation()!;
    query.mockImplementation(((sql: string, params: unknown[]) => sql.includes('context_nonce AS contextNonce')
      ? new Promise<unknown>(resolve => { complete = resolve; }) : originalQuery(sql, params)) as DbClient['queryOne']);
    try {
      const pending = im.getOwnerDeliveryTarget();
      await im.dispose();
      const context = encryptWechatContextToken('private-context', Buffer.alloc(32, 3), 'epoch', 'owner-message');
      complete({ taskId: 'owner-message', sessionId: 'companion-canonical',
        contextNonce: context.nonce, contextCiphertext: context.ciphertext, contextTag: context.tag });
      expect(await pending).toBeNull();
    } finally { await im.dispose(); }
  });

  // #12845, unit: a single empty poll misses listeners retained across idle waits.
  it('releases completed idle waits while the connection keeps polling', async () => {
    vi.useFakeTimers();
    const { im, transport, db } = restoredConnection(() => 0);
    const poll = vi.mocked(transport.poll);
    poll.mockResolvedValue({ cursor: '', messages: [] });
    vi.mocked(db.tx).mockImplementation((async (name: string) =>
      name === 'wechatCommitPollBatch' ? {
        committed: true, insertedTaskIds: [], duplicateTaskIds: [], rejectedTaskIds: [],
      } : null) as DbClient['tx']);
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(0);
      const signal = poll.mock.calls[0]![1];
      const listeners = () => getEventListeners(signal, 'abort').length;
      const initialListeners = listeners();
      await vi.advanceTimersByTimeAsync(400);
      expect(poll).toHaveBeenCalledTimes(5);
      expect(vi.mocked(db.tx).mock.calls.filter(([name]) => name === 'wechatLeaseNextTask')).toHaveLength(3);
      expect(listeners()).toBe(initialListeners);
      await im.dispose();
      expect(signal.aborted).toBe(true);
      expect(listeners()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(400);
      expect(poll).toHaveBeenCalledTimes(5);
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  it('clears reconnecting after an empty successful poll', async () => {
    vi.useFakeTimers();
    const { im, transport, db } = restoredConnection(() => 0);
    const poll = vi.spyOn(transport, 'poll');
    poll.mockRejectedValueOnce(new WechatIlinkError('NETWORK_ERROR', 'offline', true));
    poll.mockResolvedValueOnce({ cursor: 'recovered', messages: [] });
    vi.mocked(db.tx).mockImplementation((async (name: string) =>
      name === 'wechatCommitPollBatch' ? {
        committed: true, insertedTaskIds: [], duplicateTaskIds: [], rejectedTaskIds: [],
      } : null) as DbClient['tx']);
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(poll).toHaveBeenCalledTimes(3);
      expect(im.getState().phase).toBe('connected');
      expect(im.getState().errorCode).toBeUndefined();
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  // #12592, unit: exercise the pump through init, with a bounded queue and a simulated transport.
  it('settles a plugin engine refusal and continues pumping the inbox', async () => {
    const { im, db, transport } = restoredConnection(() => 0);
    const pending = ['unsupported', 'next'];
    const lease = vi.fn(() => {
      const id = pending.shift();
      return id ? {
        id, bindingEpoch: 'epoch', peerId: id, sessionId: id, conversationEpoch: 1,
        payloadJson: JSON.stringify({ text: 'hello', attachments: [], unsupportedMedia: [] }),
        context: encryptWechatContextToken('context', Buffer.alloc(32, 3), 'epoch', id),
        attempts: 0, receivedAt: 1, expiresAt: Date.now() + 60_000,
      } : null;
    });
    vi.mocked(db.tx).mockImplementation((async (name: string) =>
      name === 'wechatLeaseNextTask' ? lease() : null) as DbClient['tx']);
    transport.getTypingTicket = vi.fn(async () => 'ticket');
    transport.setTyping = vi.fn();
    const dispatchAgentTurn = vi.fn()
      .mockRejectedValueOnce(new PluginEngineUnsupportedError('IM channels'))
      .mockResolvedValueOnce({ kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) });
    im.attachTurnRuntime({ runner: { companionBotIdFor: () => 'bot', dispatchAgentTurn, stopActiveTurn: vi.fn() } } as never);
    await im.init();
    try {
      await vi.waitFor(() => expect(lease.mock.results.some(result => result.value === null)).toBe(true));
      expect(dispatchAgentTurn.mock.calls.map(([input]) => input.userMessageId)).toEqual(['unsupported', 'next']);
      expect(vi.mocked(transport.setTyping).mock.calls.map(([peer, , typing]) => [peer, typing]))
        .toEqual([['unsupported', true], ['unsupported', false], ['next', true], ['next', false]]);
      expect(im.getActivePeerIdForSession('unsupported')).toBeNull();
      expect(db.tx).toHaveBeenCalledWith('wechatCommitPreDispatchFailure', expect.objectContaining({
        bindingEpoch: 'epoch', taskId: 'unsupported', errorCode: 'PLUGIN_ENGINE_UNSUPPORTED',
        outbox: [expect.objectContaining({ kind: 'error', text: expect.any(String) })],
      }));
      expect(db.tx).not.toHaveBeenCalledWith('wechatReleaseDispatch', expect.anything());
    } finally { await im.dispose(); }
  });

  // PR #3299 review r4811037699, tier: unit; real inbox pump through init. A
  // wired companion session may still be running a desktop turn when the WeChat
  // task is already in #activeTasks; credential invalidation used to stop that
  // desktop turn. Minimal failing input: a dispatched task whose turn never
  // passed its accept gate, then AUTH_REPLACED from a direct send.
  it.each([false, true])('stops only a turn the WeChat task started when its credentials fail (started=%s)', async (started) => {
    const { im, db, transport } = restoredConnection(() => 0);
    let leased = false;
    vi.mocked(db.tx).mockImplementation((async (name: string) => {
      if (name === 'wechatMarkAccepted') return true;
      if (name !== 'wechatLeaseNextTask' || leased) return null;
      leased = true;
      return {
        id: 'task', bindingEpoch: 'epoch', peerId: 'owner', sessionId: 'companion-session',
        conversationEpoch: 1,
        payloadJson: JSON.stringify({ text: 'hello', attachments: [], unsupportedMedia: [] }),
        context: encryptWechatContextToken('context', Buffer.alloc(32, 3), 'epoch', 'task'),
        attempts: 0, receivedAt: 1, expiresAt: Date.now() + 60_000,
      };
    }) as DbClient['tx']);
    transport.getTypingTicket = vi.fn(async () => 'ticket');
    transport.setTyping = vi.fn(async () => undefined);
    transport.sendMessage = vi.fn(async () => { throw new WechatIlinkError('AUTH_REPLACED', 'synthetic', false); });
    let settle!: (value: unknown) => void;
    const settled = new Promise((resolve) => { settle = resolve; });
    let gatePassed = false;
    const dispatchAgentTurn = vi.fn(async (input: { beforeProviderStart: () => Promise<void> }) => {
      // Not started: queued behind the desktop turn on the wired session.
      if (!started) return settled;
      await input.beforeProviderStart();
      gatePassed = true;
      return { kind: 'accepted', terminal: settled };
    });
    const stopActiveTurn = vi.fn(async () => ({ stopped: true }));
    im.attachTurnRuntime({ runner: { companionBotIdFor: () => 'cindy', dispatchAgentTurn, stopActiveTurn } } as never);
    await im.init();
    try {
      await vi.waitFor(() => expect(dispatchAgentTurn).toHaveBeenCalledOnce());
      if (started) await vi.waitFor(() => expect(gatePassed).toBe(true));
      await expect(im.sendText('owner', 'outbound')).rejects.toThrow('synthetic');
      expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'auth_replaced' });
      if (started) {
        expect(stopActiveTurn).toHaveBeenCalledWith({ botContextId: 'wechat-bot', userId: 'owner' });
      } else {
        expect(stopActiveTurn).not.toHaveBeenCalled();
      }
    } finally {
      settle(started ? { kind: 'done' } : { kind: 'busy' });
      await im.dispose();
    }
  });

  // #15756 / unit: a pending turn used to send a fifth identical notice.
  // The real inbox pump uses a fake clock and transport to observe sends and typing.
  it('limits processing notices while a personal WeChat turn stays pending', async () => {
    vi.useFakeTimers();
    const { im, db, transport } = restoredConnection(() => 0, false, Date.now);
    let leased = false;
    let finish!: (result: { kind: 'done' }) => void;
    const terminal = new Promise<{ kind: 'done' }>(resolve => { finish = resolve; });
    vi.mocked(db.tx).mockImplementation((async (name: string) => {
      if (name !== 'wechatLeaseNextTask' || leased) return null;
      leased = true;
      return {
        id: 'slow-task', bindingEpoch: 'epoch', peerId: 'owner', sessionId: 'slow-session',
        conversationEpoch: 1,
        payloadJson: JSON.stringify({ text: 'hello', attachments: [], unsupportedMedia: [] }),
        context: encryptWechatContextToken('context', Buffer.alloc(32, 3), 'epoch', 'slow-task'),
        attempts: 0, receivedAt: 1, expiresAt: Date.now() + 60 * 60_000,
      };
    }) as DbClient['tx']);
    transport.getTypingTicket = vi.fn(async () => 'ticket');
    transport.setTyping = vi.fn(async () => undefined);
    transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
    const dispatchAgentTurn = vi.fn(async () => ({ kind: 'accepted', terminal }));
    im.attachTurnRuntime({ runner: { companionBotIdFor: () => 'bot', dispatchAgentTurn, stopActiveTurn: vi.fn() } } as never);
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(65_000);
      expect(dispatchAgentTurn).toHaveBeenCalledOnce();
      expect(transport.sendMessage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8 * 60_000);
      expect(transport.sendMessage).toHaveBeenCalledTimes(4);
      const typingCalls = vi.mocked(transport.setTyping).mock.calls.length;
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(transport.sendMessage).toHaveBeenCalledTimes(4);
      expect(vi.mocked(transport.setTyping).mock.calls.length).toBeGreaterThan(typingCalls);
      finish({ kind: 'done' });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.setTyping).toHaveBeenLastCalledWith('owner', 'ticket', false, expect.anything());
    } finally {
      finish({ kind: 'done' });
      await im.dispose();
      vi.useRealTimers();
    }
  });

  // Exercise the durable inbox through the public host lifecycle. Only the
  // credential-verified owner can request native permissions on a resolved companion route.
  it.each([
    { companion: true, peer: 'owner' },
    { companion: true, peer: 'guest' },
    { companion: true, peer: '' },
    { companion: false, peer: 'owner' },
  ])('preserves the permission boundary: %j', async ({ companion, peer }) => {
    const { im, db } = restoredConnection(() => 0);
    let leased = false;
    vi.mocked(db.tx).mockImplementation((async (name: string) => {
      if (name !== 'wechatLeaseNextTask' || leased) return null;
      leased = true;
      return {
        id: 'permission-task', bindingEpoch: 'epoch', peerId: peer,
        sessionId: 'permission-session', conversationEpoch: 1,
        payloadJson: JSON.stringify({ text: 'hello', attachments: [], unsupportedMedia: [] }),
        context: encryptWechatContextToken('context', Buffer.alloc(32, 3), 'epoch', 'permission-task'),
        attempts: 0, receivedAt: 1, expiresAt: Date.now() + 60_000,
      };
    }) as DbClient['tx']);
    const dispatchAgentTurn = vi.fn(async (_input: {
      turnPermissionPolicy?: { confirmationSurface: string }; requesterIsOwner?: boolean;
      inheritCompanionOwnerPermissions?: boolean;
      groupHistoryAccess?: { access: string; lane: { chatId: string; threadId: string } };
    }) => {
      void _input;
      return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
    });
    im.attachTurnRuntime({ runner: {
      companionBotIdFor: () => companion ? 'cindy' : undefined,
      dispatchAgentTurn,
    } } as never);
    await im.init();
    try {
      await vi.waitFor(() => expect(dispatchAgentTurn).toHaveBeenCalledOnce());
      const input = dispatchAgentTurn.mock.calls[0]![0];
      expect(input.inheritCompanionOwnerPermissions).toBe(true);
      expect(input.requesterIsOwner).toBe(companion ? peer === 'owner' : undefined);
      expect(input.turnPermissionPolicy?.confirmationSurface).toBe('channel');
      expect(input.groupHistoryAccess).toMatchObject({ access: 'lane', lane: { chatId: peer, threadId: '' } });
    } finally { await im.dispose(); }
  });

  // A paused / unavailable companion is rejected by the runner with a composed notice. WeChat
  // used to discard it and send the generic "try again" text, hiding that the buddy is paused.
  it('sends the runner’s companion-unavailable notice through the durable outbox', async () => {
    const { im, db } = restoredConnection(() => 0);
    let leased = false;
    vi.mocked(db.tx).mockImplementation((async (name: string) => {
      if (name !== 'wechatLeaseNextTask' || leased) return null;
      leased = true;
      return {
        id: 'paused-task', bindingEpoch: 'epoch', peerId: 'owner',
        sessionId: 'companion-canonical', conversationEpoch: 1,
        payloadJson: JSON.stringify({ text: 'hello', attachments: [], unsupportedMedia: [] }),
        context: encryptWechatContextToken('context', Buffer.alloc(32, 3), 'epoch', 'paused-task'),
        attempts: 0, receivedAt: 1, expiresAt: Date.now() + 60_000,
      };
    }) as DbClient['tx']);
    im.attachTurnRuntime({ runner: {
      companionBotIdFor: () => 'cindy',
      dispatchAgentTurn: vi.fn(async () => ({
        kind: 'rejected', reason: 'companion_unavailable', notice: 'buddy paused notice',
      })),
    } } as never);
    await im.init();
    try {
      await vi.waitFor(() => expect(vi.mocked(db.tx).mock.calls.some(([name]) =>
        name === 'wechatCommitPreDispatchFailure')).toBe(true));
      const [, args] = vi.mocked(db.tx).mock.calls.find(([name]) => name === 'wechatCommitPreDispatchFailure')!;
      expect(args).toMatchObject({ taskId: 'paused-task', errorCode: 'COMPANION_UNAVAILABLE',
        outbox: [expect.objectContaining({ text: 'buddy paused notice' })] });
    } finally { await im.dispose(); }
  });

  it.each([
    { text: '解释这张图', delivered: true },
    { text: '', delivered: true },
    { text: '解释这张图', delivered: false },
  ])('keeps quoted media records separate from delivery facts: %j', ({ text, delivered }) => {
    const replyContext = __testing.formatWechatQuote({
      messageId: 'reply-1', senderId: 'peer-1', contextToken: 'context', text, media: [],
      quote: { text: '原图', media: [{ kind: 'image' }] },
    });
    const turn = __testing.prepareWechatTaskTurn(__testing.parseTaskPayload(JSON.stringify({
      text, replyContext,
      attachments: delivered ? [{
        kind: 'image', storage: 'cindy-media', absPath: 'quoted-image.png',
        originalName: 'quoted-image.png', mimeType: 'image/png',
      }] : [],
      unsupportedMedia: delivered ? [] : ['image:download-failed'],
    })));
    expect(turn.text).toBe(text);
    expect(turn.agentText).toContain('原消息记录含 1 个附件');
    expect(turn.agentText).not.toContain('见本轮消息说明');
    expect(turn.contextSnapshot?.replyMessageCount).toBe(1);
    if (text && delivered) {
      expect(turn.agentText).not.toContain('[消息说明]');
    } else if (delivered) {
      expect(turn.agentText).toContain('本轮实际提供了 1 个附件');
    } else {
      expect(turn.agentText).toContain('image:download-failed');
      expect(turn.agentText).not.toContain('本轮实际提供了');
    }
  });

  it('keeps quote and unavailable-media facts out of the original user text', () => {
    const payload = __testing.parseTaskPayload(JSON.stringify({
      text: '', replyContext: '这张图是什么意思？', attachments: [],
      unsupportedMedia: ['image:download-failed'],
    }));
    const turn = __testing.prepareWechatTaskTurn(payload);
    expect(turn.text).toBe('');
    expect(turn.agentText).toContain('这张图是什么意思？');
    expect(turn.agentText).toContain('image:download-failed');
    expect(turn.agentText).not.toMatch(/请检查|本轮仅处理文字|实际提供了/);
    expect(turn.contextSnapshot?.replyMessageCount).toBe(1);
  });

  it('reads an old queued payload without changing its text or requiring migration', () => {
    const payload = __testing.parseTaskPayload(JSON.stringify({
      text: '[引用：旧消息] 原话', attachments: [], unsupportedMedia: [],
    }));
    expect(__testing.prepareWechatTaskTurn(payload)).toEqual({
      text: '[引用：旧消息] 原话', agentText: '[引用：旧消息] 原话',
    });
  });
  beforeEach(() => {
    mediaMocks.removeReleasedWechatFiles.mockClear();
    mediaMocks.stage.mockReset();
  });

  it('derives a stable session id without exposing either platform identifier', () => {
    const first = sessionIdFor('bot-secret-id', 'peer-secret-id');
    expect(first).toBe(sessionIdFor('bot-secret-id', 'peer-secret-id'));
    expect(first).toMatch(/^wechat_[a-f0-9]{32}$/);
    expect(first).not.toContain('bot-secret-id');
    expect(first).not.toContain('peer-secret-id');
  });

  it('fails closed before starting authorization when safeStorage is unavailable', async () => {
    const createTransport = vi.fn();
    const im = new WechatIM(
      deps({
        host: host({ secretAvailable: false }),
        createTransport,
      }),
    );

    await expect(im.authorize()).rejects.toThrow('WECHAT_SAFE_STORAGE_UNAVAILABLE');
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('an old cloud cancellation never aborts a newer native authorization', async () => {
    const signals: AbortSignal[] = [];
    const transport = { beginAuthorization: vi.fn(async (signal: AbortSignal) => {
      signals.push(signal); return {id:'challenge',qrCodeUrl:'https://example.invalid/qr',createdAt:1};
    }), waitAuthorization: vi.fn((_challenge: unknown, signal: AbortSignal) => new Promise((_resolve,reject) => {
      signal.addEventListener('abort',()=>reject(new WechatIlinkError('ABORTED','cancelled',false)),{once:true});
    })) } as unknown as WechatTransport;
    const im = new WechatIM(deps({createTransport:()=>transport}));
    const old = new AbortController(); await im.authorize(old.signal);
    await vi.waitFor(()=>expect(signals).toHaveLength(1));
    await im.authorize(); await vi.waitFor(()=>expect(signals).toHaveLength(2));
    expect(signals[0]!.aborted).toBe(true); old.abort(); expect(signals[1]!.aborted).toBe(false);
    im.cancelAuthorization(); expect(signals[1]!.aborted).toBe(true);
  });

  it('never emulates rich cards for the chunked-text WeChat channel', async () => {
    const im = new WechatIM(deps());

    await expect(im.sendInteractiveCard()).rejects.toThrow('WECHAT_RICH_OUTPUT_UNSUPPORTED');
    await expect(im.updateInteractiveCard()).rejects.toThrow('WECHAT_RICH_OUTPUT_UNSUPPORTED');
    await expect(im.patchMarkdownCard()).rejects.toThrow('WECHAT_RICH_OUTPUT_UNSUPPORTED');
    await expect(im.startStreamingText('peer')).rejects.toThrow('WECHAT_RICH_OUTPUT_UNSUPPORTED');
  });

  it('preserves empty output after filtering the final text', () => {
    expect(__testing.normalizeFinalOutputText('')).toBe('');
    expect(__testing.normalizeFinalOutputText(' \n ')).toBe('');
    expect(__testing.normalizeFinalOutputText('hello')).toBe('hello');
  });

  it('escalates send rejections only after repeated SEND_REJECTED failures within the window', () => {
    const rejected = new WechatIlinkError('SEND_REJECTED', 'send rejected', false);
    const health = new __testing.SendRejectionHealth();

    expect(health.recordFailure('binding-a', rejected, 0)).toBe(false);
    expect(health.recordFailure('binding-a', rejected, 1)).toBe(false);
    expect(health.recordFailure('binding-a', rejected, 2)).toBe(true);
  });

  it('resets the send rejection counter after a successful send', () => {
    const rejected = new WechatIlinkError('SEND_REJECTED', 'send rejected', false);
    const health = new __testing.SendRejectionHealth();

    expect(health.recordFailure('binding-a', rejected, 0)).toBe(false);
    health.recordSuccess('binding-a');
    expect(health.recordFailure('binding-a', rejected, 1)).toBe(false);
  });

  it('ignores send rejections once the failure window has expired', () => {
    const rejected = new WechatIlinkError('SEND_REJECTED', 'send rejected', false);
    const health = new __testing.SendRejectionHealth();

    expect(health.recordFailure('binding-a', rejected, 0)).toBe(false);
    expect(health.recordFailure('binding-a', rejected, 5 * 60 * 1000 + 1)).toBe(false);
  });

  it('tracks send rejection failures independently per binding', () => {
    const rejected = new WechatIlinkError('SEND_REJECTED', 'send rejected', false);
    const health = new __testing.SendRejectionHealth();

    expect(health.recordFailure('binding-a', rejected, 0)).toBe(false);
    expect(health.recordFailure('binding-a', rejected, 1)).toBe(false);
    expect(health.recordFailure('binding-b', rejected, 2)).toBe(false);
    expect(health.recordFailure('binding-b', rejected, 3)).toBe(false);
    expect(health.recordFailure('binding-b', rejected, 4)).toBe(true);
  });

  it('does not count non-rejection failures toward send rejection escalation', () => {
    const rejected = new WechatIlinkError('SEND_REJECTED', 'send rejected', false);
    const network = new WechatIlinkError('NETWORK_ERROR', 'network down', true);
    const health = new __testing.SendRejectionHealth();

    expect(health.recordFailure('binding-a', network, 0)).toBe(false);
    expect(health.recordFailure('binding-a', network, 1)).toBe(false);
    expect(health.recordFailure('binding-a', network, 2)).toBe(false);
    expect(health.recordFailure('binding-a', rejected, 3)).toBe(false);
  });

  it('distinguishes agent-unsupported from permission-mode-unsupported pre-dispatch failures', () => {
    // 未声明 turnPermissionPolicy 的 Agent：换权限模式无效。
    expect(__testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask')).toContain(
      '换成 Claude Code 或 Codex',
    );
    expect(__testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:auto')).not.toContain(
      '权限模式',
    );
    // 当前权限模式若是换 Agent 后仍不兼容的档位(bypassPermissions / acceptEdits),
    // 换 Agent 指引应附带 /permission 提示,避免新 Agent 再次命中权限模式错误。
    expect(
      __testing.wechatPreDispatchFailureText(
        'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:bypassPermissions',
      ),
    ).toContain('/permission');
    expect(
      __testing.wechatPreDispatchFailureText(
        'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:acceptEdits',
      ),
    ).toContain('/permission');
    expect(
      __testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask'),
    ).not.toContain('/permission');
    // 权限模式在 unsupportedPermissionModes 里(如 bypassPermissions):文案引导调权限模式。
    expect(
      __testing.wechatPreDispatchFailureText(
        'TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions',
      ),
    ).toContain('权限模式');
    // 旧格式 / 渠道侧 unsupported_turn_permission 兼容分支:同样按权限模式处理。
    expect(
      __testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:ask'),
    ).toContain('权限模式');
    expect(__testing.wechatPreDispatchFailureText('unsupported_turn_permission')).toContain(
      '权限模式',
    );
    expect(__testing.wechatPreDispatchFailureText('missing_auth')).toContain('模型服务');
    expect(__testing.wechatPreDispatchFailureText('boom')).toContain('稍后重试');
    // Linked companions inherit their runtime: the personal-channel settings and
    // /permission advice cannot fix their configuration (PR #6492, unit).
    const companionFailure = __testing.wechatPreDispatchFailureText(
      'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:bypassPermissions', true,
    );
    expect(companionFailure).toContain('伙伴设置');
    expect(companionFailure).toContain('对话输入框下方');
    expect(companionFailure).toContain('默认权限或自动审批');
    expect(companionFailure).not.toContain('/permission');
  });

  it('dispatches attachment-only WeChat messages to the agent', () => {
    expect(__testing.hasWechatTaskContent('', [])).toBe(false);
    expect(
      __testing.hasWechatTaskContent('', [
        {
          kind: 'image',
          absPath: 'wechat-image.png',
          storage: 'cindy-media',
        },
      ] as never),
    ).toBe(true);
  });

  it('排队等待 provider 受理时按 task session 回退微信 peer', () => {
    const activeTasks = new Map<string, { routeSessionId?: string; task: { sessionId: string } }>([
      ['peer-queued', { task: { sessionId: 'wechat-task-session' } }],
      ['peer-other', { task: { sessionId: 'other-session' } }],
    ]);

    expect(__testing.activePeerIdForSession(activeTasks, 'wechat-task-session')).toBe(
      'peer-queued',
    );

    activeTasks.get('peer-queued')!.routeSessionId = 'accepted-route-session';
    expect(__testing.activePeerIdForSession(activeTasks, 'wechat-task-session')).toBeNull();
    expect(__testing.activePeerIdForSession(activeTasks, 'accepted-route-session')).toBe(
      'peer-queued',
    );
  });

  it('keeps staged files only for accepted poll tasks', () => {
    const accepted = __testing.acceptedPollTaskIds({
      committed: true,
      insertedTaskIds: ['accepted', 'overload'],
      duplicateTaskIds: ['duplicate'],
      rejectedTaskIds: ['overload'],
    });
    expect([...accepted]).toEqual(['accepted']);
    expect([
      ...__testing.acceptedPollTaskIds({
        committed: false,
        reason: 'stale-cursor',
        activeBindingEpoch: 'binding-1',
        currentCursor: 'newer',
      }),
    ]).toEqual([]);
  });

  it('marks permanent local outbox failures terminal while retaining transport retries', () => {
    expect(
      __testing.classifyOutboxSendError(
        Object.assign(new Error('missing attachment'), { code: 'ENOENT' }),
      ),
    ).toEqual({ code: 'ENOENT', retryable: false });
    expect(
      __testing.classifyOutboxSendError(
        new WechatIlinkError('NETWORK_ERROR', 'temporary network failure', true),
      ),
    ).toEqual({ code: 'NETWORK_ERROR', retryable: true });
  });

  it('stops every active peer before an epoch can finish shutting down', async () => {
    const stopActiveTurn = vi.fn(async () => ({ stopped: true }));
    await __testing.stopActiveWechatTurns({ stopActiveTurn } as never, 'bot-1', [
      'peer-1',
      'peer-1',
      'peer-2',
    ]);
    expect(stopActiveTurn).toHaveBeenCalledTimes(2);
    expect(stopActiveTurn).toHaveBeenCalledWith({
      botContextId: 'bot-1',
      userId: 'peer-1',
    });
    expect(stopActiveTurn).toHaveBeenCalledWith({
      botContextId: 'bot-1',
      userId: 'peer-2',
    });
  });

  it('returns to needs_reauth when cancelling an authorization for an existing binding', () => {
    expect(__testing.authorizationCancelPhase(false, true)).toBe('needs_reauth');
    expect(__testing.authorizationCancelPhase(false, false)).toBe('disconnected');
    expect(__testing.authorizationCancelPhase(true, true)).toBe('connected');
  });

  it('parses one-shot permission and question replies from plain WeChat text', () => {
    const permission = __testing.parseWechatInteractionReply(
      { kind: 'permission', requestId: 'r1', toolName: 'Bash', input: {} },
      '允许',
    );
    expect(permission).toEqual({ kind: 'permission', behavior: 'allow' });

    const question = __testing.parseWechatInteractionReply(
      {
        kind: 'ask_user_question',
        requestId: 'r2',
        questions: [
          {
            question: '选择环境',
            options: [{ label: '测试' }, { label: '生产' }],
          },
        ],
      },
      '2',
    );
    expect(question).toEqual({
      kind: 'ask_user_question',
      answers: { 选择环境: '生产' },
    });
  });

  it('确认提示显示要执行的具体操作和审核原因', () => {
    const prompt = __testing.formatWechatInteractionPrompt({
      kind: 'permission',
      requestId: 'request-2',
      toolName: 'mcp:cindy_browser:call_tool',
      input: { name: 'browser', args: { action: 'click', selector: '[data-testid="tweetButton"]' } },
      metadata: { autoReviewReason: '这会公开发帖。' },
    });
    expect(prompt).toContain('操作：\nclick {"selector":"[data-testid=\\"tweetButton\\"]"}');
    expect(prompt).toContain('自动审批需要你决定：这会公开发帖。');
  });

  it('自动审批故障时在微信确认提示里写明原因', () => {
    const ordinary = __testing.formatWechatInteractionPrompt({
      kind: 'permission',
      requestId: 'r-ordinary',
      toolName: 'Bash',
      input: {},
    });
    expect(ordinary).toContain('需要确认工具“Bash”');
    expect(ordinary).not.toContain('自动审批没完成');

    const unavailable = __testing.formatWechatInteractionPrompt({
      kind: 'permission',
      requestId: 'r-unavailable',
      toolName: 'Bash',
      input: {},
      metadata: { autoReviewUnavailable: true },
    });
    expect(unavailable).toContain('自动审批没完成，请确认要不要允许这次操作。');
    expect(unavailable).toContain('回复“允许”执行一次');
  });

  it('cancels only the matching one-shot interaction when its central route closes', async () => {
    const im = new WechatIM(deps());
    vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'interaction-prompt' });
    const request = {
      kind: 'permission' as const,
      requestId: 'request-current',
      toolName: 'bash',
      input: { command: 'pnpm test' },
    };
    const pending = im.handleTextInteraction('peer-1', request, { timeoutMs: 60_000 });
    await Promise.resolve();

    expect(
      im.cancelTextInteraction('peer-1', 'request-stale', {
        kind: 'permission',
        behavior: 'deny',
        reason: 'stale_route',
      }),
    ).toBe(false);
    expect(
      im.cancelTextInteraction('peer-1', 'request-current', {
        kind: 'permission',
        behavior: 'deny',
        reason: 'interaction_route_released',
      }),
    ).toBe(true);
    await expect(pending).resolves.toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'interaction_route_released',
    });
  });

  it('投递失败时用稳定系统码收口，不把 Error.message 当成拒绝原因', async () => {
    const im = new WechatIM(deps());
    vi.spyOn(im, 'sendText').mockRejectedValue(new Error('socket hang up'));

    await expect(
      im.handleTextInteraction('peer-1', {
        kind: 'permission',
        requestId: 'request-send-failed',
        toolName: 'bash',
        input: { command: 'pnpm test' },
      }),
    ).resolves.toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'wechat_interaction_send_failed',
    });
  });

  // PR #6492 security regression (unit): existing text parser tests did not exercise
  // a companion guest asking for a tool permission. Use the real router + adapter:
  // no guest prompt/reply slot, owner decision wins, missing owner surface times out.
  it.each([true, false])('keeps guest tool approval on the owner surface (available=%s)', async (hasDesktop) => {
    const im = new WechatIM(deps());
    im.attachTurnRuntime({ runner: { companionBotIdFor: () => 'cindy' } } as never);
    const send = vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'prompt' });
    const session = { id: 'guest-lane', setInteractionListener: vi.fn() };
    const request = { kind: 'permission' as const, requestId: 'guest-write',
      toolName: 'Write', input: { file_path: '/tmp/guest-write', content: 'guest input' } };
    let ownerPermission: SharedPermission | undefined;
    if (hasDesktop) installDesktopInteractionHandler(session, async (_request, shared) => {
      ownerPermission = shared;
      return shared!.result;
    });
    const lease = beginInteractionRoute(session, {
      route: { sessionId: session.id, turnId: 'turn', origin: { kind: 'im', channel: 'wechat' },
        interactionSurface: 'channel-card', requesterAuthority: 'guest', timeoutMs: 1_000 },
      handle: (req, sharedPermission) => im.handleTextInteraction('guest', req, { sharedPermission }),
    });
    vi.useFakeTimers();
    try {
      const pending = requestHostInteraction(session, request, new AbortController().signal);
      expect(send).not.toHaveBeenCalled();
      expect(im.cancelTextInteraction('guest', request.requestId,
        { kind: 'permission', behavior: 'allow' })).toBe(false);
      if (hasDesktop) {
        ownerPermission!.decide({ kind: 'permission', behavior: 'allow' });
        await expect(pending).resolves.toEqual({ kind: 'permission', behavior: 'allow' });
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pending).resolves.toMatchObject({ kind: 'permission', behavior: 'deny', reason: 'interaction_timeout' });
        await expect(im.handleTextInteraction('guest', request)).resolves.toMatchObject({
          kind: 'permission', behavior: 'deny', reason: 'desktop_confirmation_not_installed',
        });
      }
      expect(send).not.toHaveBeenCalled();
    } finally { lease.release(); vi.useRealTimers(); await im.dispose(); }
  });

  it('retains companion owner WeChat approvals and guest ordinary questions', async () => {
    const { im } = restoredConnection(() => 0);
    im.attachTurnRuntime({ runner: { companionBotIdFor: () => 'cindy' } } as never);
    const send = vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'prompt' });
    await im.init();
    try {
      const permission = { kind: 'permission' as const, requestId: 'owner-write', toolName: 'Write', input: {} };
      const ownerResult = im.handleTextInteraction('owner', permission);
      expect(send).toHaveBeenCalledWith('owner', expect.stringContaining('允许'));
      expect(im.cancelTextInteraction('owner', permission.requestId, { kind: 'permission', behavior: 'allow' })).toBe(true);
      await expect(ownerResult).resolves.toEqual({ kind: 'permission', behavior: 'allow' });
      const question = { kind: 'ask_user_question' as const, requestId: 'guest-question',
        questions: [{ question: '选择格式', options: [{ label: '文本' }] }] };
      const guestResult = im.handleTextInteraction('guest', question);
      expect(send).toHaveBeenCalledWith('guest', expect.stringContaining('选择格式'));
      const answer = { kind: 'ask_user_question' as const, answers: { 选择格式: '文本' } };
      expect(im.cancelTextInteraction('guest', question.requestId, answer)).toBe(true);
      await expect(guestResult).resolves.toEqual(answer);
    } finally { await im.dispose(); }
  });

  it('fails closed before authorization when the signed compatibility policy disables it', async () => {
    const createTransport = vi.fn();
    const im = new WechatIM(
      deps({
        createTransport,
        isCompatibilityDisabled: () => true,
      }),
    );

    await expect(im.authorize()).rejects.toThrow('WECHAT_DISABLED_BY_POLICY');
    expect(im.getState()).toMatchObject({
      phase: 'disabled_by_policy',
      bound: false,
    });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('applies and clears a runtime compatibility disable without starting a transport', async () => {
    let disabled = false;
    const im = new WechatIM(
      deps({
        isCompatibilityDisabled: () => disabled,
      }),
    );

    disabled = true;
    await im.setCompatibilityDisabled(true);
    expect(im.getState()).toMatchObject({ phase: 'disabled_by_policy', bound: false });

    disabled = false;
    await im.setCompatibilityDisabled(false);
    expect(im.getState()).toMatchObject({ phase: 'disconnected', bound: false });
  });

  // #6492 r4318608094, unit: existing policy-cancel coverage missed teammate
  // deletion during QR confirmation. Public lifecycle must cancel, finish cleanup,
  // and ignore a late authorization result without writing shared credentials.
  it.each(['policy', 'companion-deletion'])('drops late authorization credentials after %s cancellation', async (reason) => {
    const testHost = host();
    let resolveCredentials!: (credentials: WechatCredentials) => void;
    const waitAuthorization = vi.fn(
      () =>
        new Promise<WechatCredentials>((resolve) => {
          resolveCredentials = resolve;
        }),
    );
    const authorizationTransport = {
      beginAuthorization: vi.fn(async () => ({
        id: 'challenge',
        qrCodeUrl: 'https://ilinkai.weixin.qq.com/qr/challenge',
        createdAt: 1,
      })),
      waitAuthorization,
    } as unknown as WechatTransport;
    const createTransport = vi.fn(() => authorizationTransport);
    const im = new WechatIM(deps({ host: testHost, createTransport }));

    await im.authorize();
    await vi.waitFor(() => expect(waitAuthorization).toHaveBeenCalledOnce());
    if (reason === 'policy') await im.setCompatibilityDisabled(true);
    else {
      const update = vi.fn();
      await expect(im.updateCompanionBinding(update)).rejects.toThrow('WECHAT_CONNECTION_BUSY');
      await im.updateCompanionBinding(update, { cancelPendingIf: () => false });
      expect(im.getState().phase).toBe('waiting_confirmation');
      expect(update).not.toHaveBeenCalled();
      await im.updateCompanionBinding(update, { cancelPendingIf: () => true });
      expect(update).toHaveBeenCalledOnce();
      expect(vi.mocked(authorizationTransport.waitAuthorization).mock.calls[0]![1].aborted).toBe(true);
    }
    resolveCredentials({
      token: 'late-token',
      botId: 'late-bot',
      userId: 'late-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(createTransport).toHaveBeenCalledOnce();
    expect(testHost.secrets.write).not.toHaveBeenCalled();
    expect(im.getState()).toMatchObject({ phase: reason === 'policy' ? 'disabled_by_policy' : 'disconnected', bound: false });
    await im.dispose();
  });

  it('rolls back a newly activated binding when the account generation becomes stale', async () => {
    const previous = { bindingEpoch: 'binding-previous', cursor: 'cursor-previous' };
    let activationFinished = false;
    let newBindingEpoch = '';
    const activateCalls: Array<Record<string, unknown>> = [];
    const db = fakeDb({
      queryOne: vi.fn(async (sql: string) =>
        sql.includes('FROM wechat_sync_state') ? previous : undefined,
      ) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name !== 'wechatActivateBindingEpoch') return null;
        activateCalls.push(args);
        if (activateCalls.length === 1) {
          newBindingEpoch = String(args.bindingEpoch);
          activationFinished = true;
          return {
            activated: true,
            previousActiveEpoch: previous.bindingEpoch,
            activeBindingEpoch: newBindingEpoch,
          };
        }
        return {
          activated: true,
          previousActiveEpoch: newBindingEpoch,
          activeBindingEpoch: previous.bindingEpoch,
        };
      }),
    });
    const testHost = host({
      secretRead: (name) =>
        name === 'wechat_data_key_v1' ? Buffer.alloc(32, 1).toString('base64') : null,
    });
    const authorizationTransport = authorizationTransportReturning({
      token: 'new-token',
      botId: 'new-bot',
      userId: 'new-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    const createTransport = vi.fn(() => authorizationTransport);
    const im = new WechatIM(
      deps({
        host: testHost,
        getDbClient: () => db,
        createTransport,
        isAccountGenerationCurrent: () => !activationFinished,
      }),
    );

    await im.authorize();
    await vi.waitFor(() => expect(activateCalls).toHaveLength(2));

    expect(activateCalls[1]).toMatchObject({
      bindingEpoch: previous.bindingEpoch,
      expectedActiveEpoch: newBindingEpoch,
      initialCursor: previous.cursor,
    });
    expect(testHost.secrets.remove).toHaveBeenCalledWith(`wechat_credentials_${newBindingEpoch}`);
    expect(createTransport).toHaveBeenCalledOnce();
    await im.dispose();
  });

  // Regression: changing a teammate must retain credentials and cannot reroute queued messages.
  // tier: unit; exercise the public lifecycle with a restored authorization and real task store.
  it('switches an idle connection without reauthorizing and refuses queued work', async () => {
    let queued = 0;
    const { im, transport, testHost } = restoredConnection(() => queued);
    let release!: () => void;
    let entered!: () => void;
    const disposing = new Promise<void>((resolve) => { entered = resolve; });
    const disposed = new Promise<void>((resolve) => { release = resolve; });
    const disposeAllSessions = vi.fn(() => { entered(); return disposed; });
    im.attachTurnRuntime({ runner: { disposeAllSessions },
      repo: {}, config: {}, resetSessionToDefaults: vi.fn() } as never);
    await im.init();
    try {
      expect(im.isOwner('owner')).toBe(true);
      expect(im.isOwner('guest')).toBe(false);
      const update = vi.fn();
      queued = 1;
      await expect(im.updateCompanionBinding(update)).rejects.toThrow('WECHAT_CONNECTION_BUSY');
      expect(update).not.toHaveBeenCalled();
      expect(transport.notifyStop).not.toHaveBeenCalled();
      expect(disposeAllSessions).not.toHaveBeenCalled();
      queued = 0;
      const changing = im.updateCompanionBinding(update);
      // r4318350746: old background-output listeners must be gone before routing
      // changes or polling restarts. Exercise the public lifecycle, tier: unit.
      await Promise.race([disposing, changing]);
      expect(disposeAllSessions).toHaveBeenCalledOnce();
      expect(update).not.toHaveBeenCalled();
      expect(transport.notifyStart).toHaveBeenCalledOnce();
      release();
      await changing;
      expect(update).toHaveBeenCalledOnce();
      expect(im.getState().phase).toBe('connected');
      expect(transport.notifyStart).toHaveBeenCalledTimes(2);
      expect(testHost.secrets.write).not.toHaveBeenCalled();
      expect(testHost.secrets.remove).not.toHaveBeenCalled();
    } finally { await im.dispose(); }
  });

  // #6492 unit regression: disabling polling must not allow persisted input to
  // switch owners, including a cold start where no credential-backed store exists.
  it.each([false, true])('protects the policy-disabled inbox (cold start=%s)', async (cold) => {
    let queued = 1;
    const { im, transport, testHost } = restoredConnection(() => queued, cold);
    await im.init();
    if (!cold) await im.setCompatibilityDisabled(true);
    try {
      const update = vi.fn();
      await expect(im.updateCompanionBinding(update)).rejects.toThrow('WECHAT_CONNECTION_BUSY');
      expect(update).not.toHaveBeenCalled();
      queued = 0;
      await im.updateCompanionBinding(update);
      expect(update).toHaveBeenCalledOnce();
      expect(im.getState().phase).toBe('disabled_by_policy');
      expect(transport.notifyStart).toHaveBeenCalledTimes(cold ? 0 : 1);
      expect(testHost.secrets.write).not.toHaveBeenCalled();
      expect(testHost.secrets.remove).not.toHaveBeenCalled();
    } finally { await im.dispose(); }
  });

  // PR #3299 review r4785730768, tier: unit. Every restart path (companion
  // switch, companion deletion, policy re-enable) used to start a fresh epoch
  // with the captured dead credentials and report connected. Minimal failing
  // input: needs_reauth from a send or poll, then any routing/policy restart.
  it.each([
    ['send AUTH_REPLACED', 'switch'], ['send AUTH_REPLACED', 'delete'], ['send AUTH_REPLACED', 'policy'],
    ['third SEND_REJECTED', 'switch'], ['third SEND_REJECTED', 'delete'], ['third SEND_REJECTED', 'policy'],
    ['poll AUTH_REPLACED', 'switch'], ['poll AUTH_REPLACED', 'delete'], ['poll AUTH_REPLACED', 'policy'],
  ] as const)('keeps needs_reauth after %s when the %s path restarts the connection', async (trigger, restart) => {
    const { im, transport, db, testHost } = restoredConnection(() => 0);
    const baseQueryOne = vi.mocked(db.queryOne).getMockImplementation()!;
    const context = encryptWechatContextToken('owner-context', Buffer.alloc(32, 3), 'epoch', 'owner-message');
    vi.mocked(db.queryOne).mockImplementation((async (sql: string, params?: unknown[]) =>
      sql.includes('FROM wechat_inbox') && sql.includes('peer_id = ?')
        ? { taskId: 'owner-message', sessionId: null, contextNonce: context.nonce,
          contextCiphertext: context.ciphertext, contextTag: context.tag }
        : baseQueryOne(sql, params)) as DbClient['queryOne']);
    const code = trigger === 'third SEND_REJECTED' ? 'SEND_REJECTED' : 'AUTH_REPLACED';
    transport.sendMessage = vi.fn(async () => { throw new WechatIlinkError(code, 'synthetic', false); });
    if (trigger === 'poll AUTH_REPLACED') {
      const blocking = vi.mocked(transport.poll).getMockImplementation()!;
      transport.poll = vi.fn(blocking)
        .mockRejectedValueOnce(new WechatIlinkError('AUTH_REPLACED', 'synthetic', false)) as WechatTransport['poll'];
    }
    await im.init();
    try {
      if (trigger === 'poll AUTH_REPLACED') {
        await vi.waitFor(() => expect(im.getState().phase).toBe('needs_reauth'));
      } else {
        for (let attempt = 0; attempt < (code === 'SEND_REJECTED' ? 3 : 1); attempt += 1) {
          await expect(im.sendText('owner', 'hello')).rejects.toThrow('synthetic');
        }
      }
      const errorCode = code.toLowerCase();
      expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode });
      const broadcasts = vi.mocked(testHost.ipc.broadcast).mock.calls.length;
      const update = vi.fn();
      if (restart === 'switch') await im.updateCompanionBinding(update);
      if (restart === 'delete') await im.updateCompanionBinding(update, { cancelPendingIf: () => true });
      if (restart === 'policy') {
        await im.setCompatibilityDisabled(true);
        await im.setCompatibilityDisabled(false);
      } else expect(update).toHaveBeenCalledOnce();
      expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode, bound: true });
      expect(transport.notifyStart).toHaveBeenCalledOnce();
      expect(vi.mocked(testHost.ipc.broadcast).mock.calls.slice(broadcasts)
        .map(([, payload]) => (payload as { phase?: string }).phase)).not.toContain('connected');
    } finally { await im.dispose(); }
  });

  // PR #6492: idle-switch coverage missed a poll response arriving during abort.
  // Unit: public binding switch + real task-store boundary must retain the owner
  // task and original bot context, then reject switching once that task is queued.
  it('retains the old owner identity while draining a late poll response', async () => {
    let queued = 0;
    const { im, transport, db } = restoredConnection(() => queued);
    vi.mocked(transport.poll).mockImplementationOnce((_cursor, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ cursor: 'next', messages: [{
        senderId: 'owner', messageId: 'late-owner', text: 'hello', contextToken: 'context', media: [],
      }] }), { once: true });
    }));
    const resolveRouteTarget = vi.fn(async (_bot: string, peer: string) => ({
      row: { id: im.isOwner(peer) ? 'companion-owner' : 'companion-guest' },
    }));
    im.attachTurnRuntime({ runner: { companionBotIdFor: () => 'cindy', resolveRouteTarget },
      repo: {}, config: {}, resetSessionToDefaults: vi.fn() } as never);
    vi.mocked(db.tx).mockImplementation(async (name, args) => {
      if (name !== 'wechatCommitPollBatch') return null;
      queued += 1;
      const batch = args as { messages: Array<{ id: string }> };
      return { committed: true, insertedTaskIds: batch.messages.map((message) => message.id),
        duplicateTaskIds: [], rejectedTaskIds: [] };
    });
    await im.init();
    try {
      const update = vi.fn();
      await expect(im.updateCompanionBinding(update)).rejects.toThrow('WECHAT_CONNECTION_BUSY');
      expect(update).not.toHaveBeenCalled();
      expect(resolveRouteTarget).toHaveBeenCalledWith('wechat-bot', 'owner');
      expect(db.tx).toHaveBeenCalledWith('wechatCommitPollBatch', expect.objectContaining({
        messages: [expect.objectContaining({ peerId: 'owner', sessionId: 'companion-owner' })],
      }));
      expect(im.isOwner('owner')).toBe(true);
      expect(im.getState().phase).toBe('connected');
    } finally { await im.dispose(); }
  });

  // #3299 x #6492 boundary: only authorization invalidation fences a poll commit.
  // tier: unit; public binding switch + task-store commit boundary. The old #3299
  // fence tied to the epoch abort would reject this batch (fence 1); an ordinary
  // stop must leave it open so the owner's message lands and the switch is busy.
  it('keeps the commit fence open when an ordinary stop races an in-flight poll commit', async () => {
    let queued = 0;
    const { im, transport, db } = restoredConnection(() => queued);
    let epochSignal: AbortSignal | undefined;
    vi.mocked(transport.poll).mockImplementationOnce(async (_cursor, signal) => {
      epochSignal = signal;
      return { cursor: 'next', messages: [{
        senderId: 'owner', messageId: 'racing-owner', text: 'hello', contextToken: 'context', media: [],
      }] };
    });
    im.attachTurnRuntime({ runner: {
      companionBotIdFor: () => 'cindy',
      resolveRouteTarget: vi.fn(async (_bot: string, peer: string) => ({ row: { id: `companion-${peer}` } })),
    }, repo: {}, config: {}, resetSessionToDefaults: vi.fn() } as never);
    let releaseCommit!: () => void;
    let fence: Int32Array | undefined;
    vi.mocked(db.tx).mockImplementation(async (name, args) => {
      if (name !== 'wechatCommitPollBatch') return null;
      fence = (args as { commitFence: Int32Array }).commitFence;
      await new Promise<void>((resolve) => { releaseCommit = resolve; });
      // Worker decision: commit only when no invalidation claimed the fence.
      if (Atomics.compareExchange(fence, 0, 0, 2) !== 0) {
        return { committed: false, reason: 'invalidated' };
      }
      queued += 1;
      const batch = args as { messages: Array<{ id: string }> };
      return { committed: true, insertedTaskIds: batch.messages.map((message) => message.id),
        duplicateTaskIds: [], rejectedTaskIds: [] };
    });
    await im.init();
    try {
      await vi.waitFor(() => expect(fence).toBeDefined());
      const update = vi.fn();
      const switching = im.updateCompanionBinding(update);
      // Release the transaction only after the switch has stopped the epoch.
      await vi.waitFor(() => expect(epochSignal?.aborted).toBe(true));
      releaseCommit();
      await expect(switching).rejects.toThrow('WECHAT_CONNECTION_BUSY');
      expect(Atomics.load(fence!, 0)).toBe(2);
      expect(update).not.toHaveBeenCalled();
      expect(db.tx).toHaveBeenCalledWith('wechatCommitPollBatch', expect.objectContaining({
        messages: [expect.objectContaining({ peerId: 'owner', sessionId: 'companion-owner' })],
      }));
    } finally { await im.dispose(); }
  });

  // Merge of #3299 with the companion owner guard: /stop cancellation moved into
  // the poll-commit transaction, so the guard must filter controlCommands there.
  // tier: unit; public poll ingress + task-store boundary. A half-fix that only
  // skips the post-commit turn stop would still persist the guest's cancellation.
  it('persists only the owner\'s /stop as a control command on a companion bot', async () => {
    const { im, transport, db } = restoredConnection(() => 0);
    vi.mocked(transport.poll).mockResolvedValueOnce({ cursor: 'next', messages: [
      { senderId: 'guest', messageId: 'guest-stop', text: '/stop', contextToken: 'context', media: [] },
      { senderId: 'owner', messageId: 'owner-stop', text: '/stop', contextToken: 'context', media: [] },
    ] });
    const stopActiveTurn = vi.fn(async () => ({ stopped: true }));
    im.attachTurnRuntime({ runner: {
      companionBotIdFor: () => 'cindy',
      resolveRouteTarget: vi.fn(async (_bot: string, peer: string) => ({ row: { id: `companion-${peer}` } })),
      stopActiveTurn,
    }, repo: {}, config: {}, resetSessionToDefaults: vi.fn() } as never);
    let commit: { messages: Array<{ id: string; peerId: string }>; controlCommands: unknown[] } | undefined;
    vi.mocked(db.tx).mockImplementation(async (name, args) => {
      if (name !== 'wechatCommitPollBatch') return null;
      commit = args as typeof commit;
      return { committed: true, insertedTaskIds: commit!.messages.map((message) => message.id),
        duplicateTaskIds: [], rejectedTaskIds: [] };
    });
    await im.init();
    try {
      await vi.waitFor(() => expect(stopActiveTurn).toHaveBeenCalledOnce());
      const ownerTask = commit!.messages.find((message) => message.peerId === 'owner')!;
      expect(commit!.controlCommands).toEqual([{ commandTaskId: ownerTask.id, peerId: 'owner' }]);
      expect(stopActiveTurn).toHaveBeenCalledWith({ botContextId: 'wechat-bot', userId: 'owner' });
    } finally { await im.dispose(); }
  });

  // #6492 unit regression: deletion must include the late poll batch in its
  // cancellation, preserve authorization, and never restart after settlement failure.
  // r4318071189: one released file must reach the bounded file cleanup before
  // ownership changes; the previous regression only checked database settlement.
  it.each([false, true])('settles deletion after poll drain (failure=%s)', async (fail) => {
    const { im, transport, db, testHost } = restoredConnection(() => 1);
    const order: string[] = [];
    const released = '/isolated/im-attachments/wechat/sessions/companion-owner/queued.pdf';
    vi.mocked(db.query).mockImplementation(async (sql, params) => {
      if (!sql.includes('FROM wechat_file_attachments')) return [];
      expect(order).toContain('cancel');
      expect(sql).toContain("status = 'released'");
      expect(params).toEqual(['epoch']);
      return [{ absPath: released }];
    });
    if (!fail) mediaMocks.removeReleasedWechatFiles.mockImplementationOnce(async () => { order.push('files'); });
    im.attachTurnRuntime({ runner: { companionBotIdFor: () => 'cindy',
      resolveRouteTarget: async () => ({ row: { id: 'companion-owner' } }),
      disposeAllSessions: async () => { order.push('dispose'); } },
      repo: {}, config: {}, resetSessionToDefaults: vi.fn() } as never);
    vi.mocked(transport.poll).mockImplementationOnce((_cursor, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ cursor: 'next', messages: [{
        senderId: 'owner', messageId: 'late-owner', text: 'hello', contextToken: 'context', media: [],
      }] }), { once: true });
    }));
    vi.mocked(db.tx).mockImplementation(async (name, args) => {
      if (name === 'wechatCommitPollBatch') {
        order.push('batch');
        return { committed: true, insertedTaskIds: [], duplicateTaskIds: [], rejectedTaskIds: [] };
      }
      if (name === 'wechatStopAll' && (args as { cancelPending?: boolean }).cancelPending) {
        order.push('cancel');
        if (fail) throw new Error('DRAIN_FAILED');
      }
      return null;
    });
    await im.init();
    try {
      const update = vi.fn(() => { order.push('update'); });
      const changing = im.updateCompanionBinding(update, { cancelPendingIf: () => true });
      if (fail) await expect(changing).rejects.toThrow('DRAIN_FAILED');
      else await changing;
      expect(order).toEqual(fail ? ['batch', 'cancel'] : ['batch', 'cancel', 'files', 'dispose', 'update']);
      if (fail) expect(mediaMocks.removeReleasedWechatFiles).not.toHaveBeenCalled();
      else expect(mediaMocks.removeReleasedWechatFiles).toHaveBeenCalledWith([released]);
      expect(transport.notifyStart).toHaveBeenCalledTimes(fail ? 1 : 2);
      expect(testHost.secrets.write).not.toHaveBeenCalled();
      expect(testHost.secrets.remove).not.toHaveBeenCalled();
    } finally { await im.dispose(); }
  });

  it('settles a stored inbox without starting an offline transport and skips a changed owner', async () => {
    const { im, transport, db } = restoredConnection(() => 1);
    const update = vi.fn();
    await im.updateCompanionBinding(update, { cancelPendingIf: () => false });
    expect(db.tx).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await im.updateCompanionBinding(update, { cancelPendingIf: () => true });
    expect(db.tx).toHaveBeenCalledWith('wechatStopAll', expect.objectContaining({
      bindingEpoch: 'epoch', cancelPending: true, errorCode: 'COMPANION_DELETED',
    }));
    expect(update).toHaveBeenCalledOnce();
    expect(transport.notifyStart).not.toHaveBeenCalled();
  });

  // Regression: the durable inbox used to claim a personal session even for companion messages.
  // tier: unit; feed transport ingress and inspect the real task-store transaction boundary.
  it('persists companion ingress against the resolved task before dispatch', async () => {
    const { im, transport, db } = restoredConnection(() => 0);
    let receive!: (result: Awaited<ReturnType<WechatTransport['poll']>>) => void;
    vi.mocked(transport.poll).mockImplementationOnce(() => new Promise((resolve) => { receive = resolve; }));
    const resolveRouteTarget = vi.fn(async (_bot: string, peer: string) => ({ row: { id: `companion-${peer}` } }));
    const prepareNewSession = vi.fn();
    im.attachTurnRuntime({
      runner: { companionBotIdFor: () => 'cindy', resolveRouteTarget },
      repo: { prepareNewSession }, config: {}, resetSessionToDefaults: vi.fn(),
    } as never);
    await im.init();
    try {
      receive({ cursor: 'next', messages: ['owner', 'guest'].map((senderId) => ({
        senderId, messageId: senderId, text: 'hello', contextToken: 'context', media: [],
      })) });
      await vi.waitFor(() => expect(db.tx).toHaveBeenCalledWith('wechatCommitPollBatch', expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ peerId: 'owner', sessionId: 'companion-owner' }),
          expect.objectContaining({ peerId: 'guest', sessionId: 'companion-guest' }),
        ]),
      })));
      expect(prepareNewSession).not.toHaveBeenCalled();
      expect(resolveRouteTarget).toHaveBeenCalledTimes(2);
    } finally { await im.dispose(); }
  });

  it('removes staged files returned while replacing the previous binding', async () => {
    const previous = { bindingEpoch: 'binding-previous', cursor: 'cursor-previous' };
    const released = ['C:\\wechat-staged\\old-file.pdf'];
    const db = fakeDb({
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM wechat_sync_state')) return previous;
        if (sql.includes('COUNT(*) AS count')) return { count: 0 };
        return undefined;
      }) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        switch (name) {
          case 'wechatActivateBindingEpoch':
            return {
              activated: true,
              previousActiveEpoch: previous.bindingEpoch,
              activeBindingEpoch: String(args.bindingEpoch),
            };
          case 'wechatCloseBindingEpoch':
            return { closed: true };
          case 'wechatUnbindCleanup':
            return { deletedTasks: 1, deletedMediaRefs: 0, filePaths: released };
          case 'wechatLeaseNextTask':
            return null;
          default:
            return null;
        }
      }),
    });
    const testHost = host({
      secretRead: (name) =>
        name === 'wechat_data_key_v1' ? Buffer.alloc(32, 2).toString('base64') : null,
    });
    const authTransport = authorizationTransportReturning({
      token: 'new-token',
      botId: 'new-bot',
      userId: 'new-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    const liveTransport = blockingLiveTransport();
    const createTransport = vi
      .fn()
      .mockReturnValueOnce(authTransport)
      .mockReturnValueOnce(liveTransport);
    const im = new WechatIM(
      deps({
        host: testHost,
        getDbClient: () => db,
        createTransport,
      }),
    );

    await im.authorize();
    await vi.waitFor(() =>
      expect(mediaMocks.removeReleasedWechatFiles).toHaveBeenCalledWith(released),
    );
    await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));

    await im.dispose();
  });

  it('reports upload failure and needs_reauth when uploadMedia hits a replaced authorization', async () => {
    const dataKey = Buffer.alloc(32, 4);
    let activeBindingEpoch = '';
    const dir = await mkdtemp(join(tmpdir(), 'wechat-upload-'));
    const filePath = join(dir, 'upload.bin');
    try {
      await writeFile(filePath, 'x');

      const db = fakeDb({
        queryOne: vi.fn(async (sql: string) => {
          if (sql.includes('FROM wechat_sync_state')) return null;
          if (sql.includes('COUNT(*) AS count')) return { count: 0 };
          if (sql.includes('context_nonce')) {
            const encrypted = encryptWechatContextToken(
              'ctx-upload',
              dataKey,
              activeBindingEpoch,
              'task-upload',
            );
            return {
              taskId: 'task-upload',
              sessionId: 'wechat-session-upload',
              contextNonce: encrypted.nonce,
              contextCiphertext: encrypted.ciphertext,
              contextTag: encrypted.tag,
            };
          }
          return null;
        }) as DbClient['queryOne'],
        tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
          if (name === 'wechatActivateBindingEpoch') {
            activeBindingEpoch = String(args.bindingEpoch);
            return {
              activated: true,
              previousActiveEpoch: null,
              activeBindingEpoch,
            };
          }
          if (name === 'wechatLeaseNextTask') return null;
          if (name === 'wechatCloseBindingEpoch') return { closed: true };
          if (name === 'wechatUnbindCleanup')
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          return null;
        }),
      });

      const testHost = host({
        secretRead: (name: string) =>
          name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null,
      });

      const authTransport = authorizationTransportReturning({
        token: 'new-token',
        botId: 'upload-bot',
        userId: 'new-user',
        baseUrl: 'https://ilinkai.weixin.qq.com',
      });

      const liveTransport = {
        notifyStart: vi.fn(async () => undefined),
        notifyStop: vi.fn(async () => undefined),
        poll: vi.fn(
          (_cursor: string, signal: AbortSignal) =>
            new Promise((_resolve, reject) => {
              if (signal.aborted) {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                return;
              }
              signal.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
                { once: true },
              );
            }),
        ),
        uploadMedia: vi.fn(async () => {
          throw new WechatIlinkError('AUTH_REPLACED', 'authorization replaced', false);
        }),
        sendMedia: vi.fn(async () => ({ ok: true })),
      } as unknown as WechatTransport;

      const createTransport = vi
        .fn()
        .mockReturnValueOnce(authTransport)
        .mockReturnValueOnce(liveTransport);

      const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));

      await im.authorize();
      await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));

      const result = await im.sendFile('peer-upload', filePath);

      expect(result).toEqual({ ok: false, reason: 'UPLOAD_FAIL' });
      expect(im.getState()).toMatchObject({
        phase: 'needs_reauth',
        errorCode: 'auth_replaced',
      });
      expect(liveTransport.uploadMedia).toHaveBeenCalledTimes(1);
      expect(liveTransport.sendMedia).not.toHaveBeenCalled();

      await im.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not clear final-send rejection evidence when uploads succeed', async () => {
    const dataKey = Buffer.alloc(32, 6);
    let activeBindingEpoch = '';
    const dir = await mkdtemp(join(tmpdir(), 'wechat-upload-success-'));
    const filePath = join(dir, 'upload-success.bin');
    try {
      await writeFile(filePath, 'x');

      const db = fakeDb({
        queryOne: vi.fn(async (sql: string) => {
          if (sql.includes('FROM wechat_sync_state')) return null;
          if (sql.includes('COUNT(*) AS count')) return { count: 0 };
          if (sql.includes('context_nonce')) {
            const encrypted = encryptWechatContextToken(
              'ctx-upload',
              dataKey,
              activeBindingEpoch,
              'task-upload',
            );
            return {
              taskId: 'task-upload',
              sessionId: 'wechat-session-upload',
              contextNonce: encrypted.nonce,
              contextCiphertext: encrypted.ciphertext,
              contextTag: encrypted.tag,
            };
          }
          return null;
        }) as DbClient['queryOne'],
        tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
          if (name === 'wechatActivateBindingEpoch') {
            activeBindingEpoch = String(args.bindingEpoch);
            return {
              activated: true,
              previousActiveEpoch: null,
              activeBindingEpoch,
            };
          }
          if (name === 'wechatLeaseNextTask') return null;
          if (name === 'wechatCloseBindingEpoch') return { closed: true };
          if (name === 'wechatUnbindCleanup')
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          return null;
        }),
      });

      const testHost = host({
        secretRead: (name: string) =>
          name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null,
      });

      const authTransport = authorizationTransportReturning({
        token: 'new-token',
        botId: 'upload-bot',
        userId: 'new-user',
        baseUrl: 'https://ilinkai.weixin.qq.com',
      });

      const liveTransport = {
        notifyStart: vi.fn(async () => undefined),
        notifyStop: vi.fn(async () => undefined),
        poll: vi.fn(
          (_cursor: string, signal: AbortSignal) =>
            new Promise((_resolve, reject) => {
              if (signal.aborted) {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                return;
              }
              signal.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
                { once: true },
              );
            }),
        ),
        uploadMedia: vi.fn(async () => ({ mediaId: 'media-ok' })),
        sendMedia: vi.fn(async () => {
          throw new WechatIlinkError('SEND_REJECTED', 'send rejected', false);
        }),
      } as unknown as WechatTransport;

      const createTransport = vi
        .fn()
        .mockReturnValueOnce(authTransport)
        .mockReturnValueOnce(liveTransport);

      const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));

      await im.authorize();
      await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));

      for (let i = 0; i < 3; i += 1) {
        const result = await im.sendFile('peer-upload', filePath);
        expect(result).toEqual({ ok: false, reason: 'SEND_REJECTED' });
      }

      expect(im.getState()).toMatchObject({
        phase: 'needs_reauth',
        errorCode: 'send_rejected',
      });
      expect(liveTransport.uploadMedia).toHaveBeenCalledTimes(3);
      expect(liveTransport.sendMedia).toHaveBeenCalledTimes(3);

      await im.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Codex r4785036775: an empty final (Agent ended without text or files) is a
  // local-only outbox completion. tier: unit; public sendFile + outbox flush
  // with the real health counter. Interleaving it must not reset the evidence.
  it('does not reset send-rejection evidence when an empty outbox item completes', async () => {
    const dataKey = Buffer.alloc(32, 7);
    let activeBindingEpoch = '';
    let emptyOutboxDue = false;
    const delivered: string[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'wechat-empty-outbox-'));
    const filePath = join(dir, 'empty-outbox.bin');
    try {
      await writeFile(filePath, 'x');
      const context = () => encryptWechatContextToken('ctx-empty', dataKey, activeBindingEpoch, 'task-empty');
      const db = fakeDb({
        query: vi.fn(async (sql: string) => {
          if (!sql.includes('FROM wechat_outbox') || !emptyOutboxDue) return [];
          emptyOutboxDue = false;
          const encrypted = context();
          return [{
            id: 'outbox-empty', bindingEpoch: activeBindingEpoch, taskId: 'task-empty',
            clientId: 'empty-client', kind: 'final', chunkIndex: 0, text: '', mediaJson: '[]',
            attempts: 0, createdAt: 100, receivedAt: 100, taskPayloadJson: '{}',
            contextNonce: encrypted.nonce, contextCiphertext: encrypted.ciphertext, contextTag: encrypted.tag,
          }];
        }) as DbClient['query'],
        queryOne: vi.fn(async (sql: string) => {
          if (sql.includes('FROM wechat_sync_state')) return null;
          if (sql.includes('COUNT(*) AS count')) return { count: 0 };
          if (sql.includes('context_nonce AS nonce')) {
            // The outbox loop resolves the latest reply context at send time.
            const encrypted = encryptWechatContextToken('ctx-empty', dataKey, activeBindingEpoch, 'task-empty');
            return { peerId: 'peer-empty', nonce: encrypted.nonce, ciphertext: encrypted.ciphertext, tag: encrypted.tag };
          }
          if (sql.includes('context_nonce')) {
            const encrypted = context();
            return { taskId: 'task-empty', sessionId: 'wechat-session-empty', contextNonce: encrypted.nonce,
              contextCiphertext: encrypted.ciphertext, contextTag: encrypted.tag };
          }
          if (sql.includes('FROM wechat_inbox')) return { peerId: 'peer-empty' };
          return null;
        }) as DbClient['queryOne'],
        exec: vi.fn(async () => ({ changes: 1, lastInsertRowid: 0 })),
        tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
          if (name === 'wechatActivateBindingEpoch') {
            activeBindingEpoch = String(args.bindingEpoch);
            return { activated: true, previousActiveEpoch: null, activeBindingEpoch };
          }
          if (name === 'wechatMarkOutboxDelivered') {
            delivered.push(String(args.outboxId));
            return { changed: true, taskId: 'task-empty', taskCompleted: true };
          }
          if (name === 'wechatCloseBindingEpoch') return { closed: true };
          if (name === 'wechatUnbindCleanup') return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          return null;
        }),
      });
      const testHost = host({ secretRead: (name: string) =>
        name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null });
      const liveTransport = {
        notifyStart: vi.fn(async () => undefined),
        notifyStop: vi.fn(async () => undefined),
        poll: vi.fn((_cursor: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true });
        })),
        sendMessage: vi.fn(async () => undefined),
        uploadMedia: vi.fn(async () => ({ mediaId: 'media-ok' })),
        sendMedia: vi.fn(async () => { throw new WechatIlinkError('SEND_REJECTED', 'send rejected', true); }),
      } as unknown as WechatTransport;
      const createTransport = vi.fn()
        .mockReturnValueOnce(authorizationTransportReturning({ token: 'new-token', botId: 'empty-bot',
          userId: 'new-user', baseUrl: 'https://ilinkai.weixin.qq.com' }))
        .mockReturnValueOnce(liveTransport);
      const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));
      await im.authorize();
      await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
      try {
        for (let i = 0; i < 2; i += 1) {
          await expect(im.sendFile('peer-empty', filePath)).resolves.toMatchObject({ ok: false });
        }
        emptyOutboxDue = true;
        await vi.waitFor(() => expect(delivered).toEqual(['outbox-empty']), { timeout: 3_000 });
        expect(liveTransport.sendMessage).not.toHaveBeenCalled();
        expect(im.getState().phase).toBe('connected');
        await expect(im.sendFile('peer-empty', filePath)).resolves.toMatchObject({ ok: false });
        expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'send_rejected' });
      } finally { await im.dispose(); }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('records a terminal outbox failure when uploadMedia hits a replaced authorization', async () => {
    const dataKey = Buffer.alloc(32, 5);
    let activeBindingEpoch = '';
    const dir = await mkdtemp(join(tmpdir(), 'wechat-outbox-media-'));
    const filePath = join(dir, 'outbox-media.bin');
    try {
      await writeFile(filePath, 'x');
      const failures: Array<Record<string, unknown>> = [];
      let dueOutboxReturned = false;
      const db = fakeDb({
        query: vi.fn(async (sql: string) =>
          sql.includes('FROM wechat_outbox')
            ? dueOutboxReturned
              ? []
              : (() => {
                  dueOutboxReturned = true;
                  const encrypted = encryptWechatContextToken(
                    'ctx-upload',
                    dataKey,
                    activeBindingEpoch,
                    'task-upload',
                  );
                  return [
                    {
                      id: 'outbox-upload',
                      bindingEpoch: activeBindingEpoch,
                      taskId: 'task-upload',
                      clientId: 'outbox-client',
                      kind: 'final',
                      chunkIndex: 0,
                      text: '',
                      mediaJson: JSON.stringify([
                        { absPath: filePath, clientId: 'media-client' },
                      ]),
                      attempts: 0,
                      contextNonce: encrypted.nonce,
                      contextCiphertext: encrypted.ciphertext,
                      contextTag: encrypted.tag,
                    },
                  ];
                })()
            : [],
        ) as DbClient['query'],
        queryOne: vi.fn(async (sql: string) => {
          if (sql.includes('FROM wechat_sync_state')) return null;
          if (sql.includes('COUNT(*) AS count')) return { count: 0 };
          if (sql.includes('context_nonce AS nonce')) {
            // The outbox loop resolves the latest reply context at send time.
            const encrypted = encryptWechatContextToken('ctx-upload', dataKey, activeBindingEpoch, 'task-upload');
            return { peerId: 'peer-upload', nonce: encrypted.nonce, ciphertext: encrypted.ciphertext, tag: encrypted.tag };
          }
          if (sql.includes('FROM wechat_inbox')) return { peerId: 'peer-upload' };
          return null;
        }) as DbClient['queryOne'],
        exec: vi.fn(async () => ({ changes: 1, lastInsertRowid: 0 })),
        tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
          if (name === 'wechatActivateBindingEpoch') {
            activeBindingEpoch = String(args.bindingEpoch);
            return { activated: true, previousActiveEpoch: null, activeBindingEpoch };
          }
          if (name === 'wechatLeaseNextTask') return null;
          if (name === 'wechatRecordOutboxFailure') {
            failures.push(args);
            return { recorded: true };
          }
          if (name === 'wechatCloseBindingEpoch') return { closed: true };
          if (name === 'wechatUnbindCleanup')
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          return null;
        }),
      });

      const testHost = host({
        secretRead: (name: string) =>
          name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null,
      });
      const authTransport = authorizationTransportReturning({
        token: 'new-token',
        botId: 'outbox-bot',
        userId: 'new-user',
        baseUrl: 'https://ilinkai.weixin.qq.com',
      });
      const liveTransport = {
        notifyStart: vi.fn(async () => undefined),
        notifyStop: vi.fn(async () => undefined),
        poll: vi.fn(
          (_cursor: string, signal: AbortSignal) =>
            new Promise((_resolve, reject) => {
              if (signal.aborted) {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                return;
              }
              signal.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
                { once: true },
              );
            }),
        ),
        uploadMedia: vi.fn(async () => {
          throw new WechatIlinkError('AUTH_REPLACED', 'authorization replaced', false);
        }),
        sendMedia: vi.fn(async () => ({ ok: true })),
      } as unknown as WechatTransport;
      const createTransport = vi
        .fn()
        .mockReturnValueOnce(authTransport)
        .mockReturnValueOnce(liveTransport);

      const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));
      await im.authorize();
      // The due item can fail before startup publishes connected; an invalidated
      // binding must then never report connected, so wait for the live transport.
      await vi.waitFor(() => expect(createTransport).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 2_000 });
      await vi.waitFor(() =>
        expect(im.getState()).toMatchObject({
          phase: 'needs_reauth',
          errorCode: 'auth_replaced',
        }),
      );

      expect(liveTransport.uploadMedia).toHaveBeenCalledTimes(1);
      expect(liveTransport.sendMedia).not.toHaveBeenCalled();
      expect(failures[0]).toMatchObject({
        outboxId: 'outbox-upload',
        terminal: true,
        errorCode: 'AUTH_REPLACED',
      });

      await im.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('treats the whole outbox item as the success boundary for send rejection evidence', async () => {
    const dataKey = Buffer.alloc(32, 7);
    let activeBindingEpoch = '';
    const dir = await mkdtemp(join(tmpdir(), 'wechat-outbox-mixed-'));
    const filePath = join(dir, 'outbox-mixed.bin');
    try {
      await writeFile(filePath, 'x');
      const failures: Array<Record<string, unknown>> = [];
      let dueOutboxReturned = false;
      const db = fakeDb({
        query: vi.fn(async (sql: string) =>
          sql.includes('FROM wechat_outbox')
            ? dueOutboxReturned
              ? []
              : (() => {
                  dueOutboxReturned = true;
                  const encrypted = encryptWechatContextToken(
                    'ctx-mixed',
                    dataKey,
                    activeBindingEpoch,
                    'task-mixed',
                  );
                  return [
                    {
                      id: 'outbox-mixed',
                      bindingEpoch: activeBindingEpoch,
                      taskId: 'task-mixed',
                      clientId: 'outbox-client',
                      kind: 'final',
                      chunkIndex: 0,
                      text: 'hello with media',
                      mediaJson: JSON.stringify([
                        { absPath: filePath, clientId: 'media-client' },
                      ]),
                      attempts: 0,
                      contextNonce: encrypted.nonce,
                      contextCiphertext: encrypted.ciphertext,
                      contextTag: encrypted.tag,
                    },
                  ];
                })()
            : [],
        ) as DbClient['query'],
        queryOne: vi.fn(async (sql: string) => {
          if (sql.includes('FROM wechat_sync_state')) return null;
          if (sql.includes('COUNT(*) AS count')) return { count: 0 };
          if (sql.includes('context_nonce AS nonce')) {
            // The outbox loop resolves the latest reply context at send time.
            const encrypted = encryptWechatContextToken('ctx-mixed', dataKey, activeBindingEpoch, 'task-mixed');
            return { peerId: 'peer-mixed', nonce: encrypted.nonce, ciphertext: encrypted.ciphertext, tag: encrypted.tag };
          }
          if (sql.includes('FROM wechat_inbox')) return { peerId: 'peer-mixed' };
          return null;
        }) as DbClient['queryOne'],
        exec: vi.fn(async () => ({ changes: 1, lastInsertRowid: 0 })),
        tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
          if (name === 'wechatActivateBindingEpoch') {
            activeBindingEpoch = String(args.bindingEpoch);
            return { activated: true, previousActiveEpoch: null, activeBindingEpoch };
          }
          if (name === 'wechatLeaseNextTask') return null;
          if (name === 'wechatRecordOutboxFailure') {
            failures.push(args);
            return { recorded: true };
          }
          if (name === 'wechatCloseBindingEpoch') return { closed: true };
          if (name === 'wechatUnbindCleanup')
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          return null;
        }),
      });

      const testHost = host({
        secretRead: (name: string) =>
          name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null,
      });
      const authTransport = authorizationTransportReturning({
        token: 'new-token',
        botId: 'mixed-bot',
        userId: 'new-user',
        baseUrl: 'https://ilinkai.weixin.qq.com',
      });
      const liveTransport = {
        notifyStart: vi.fn(async () => undefined),
        notifyStop: vi.fn(async () => undefined),
        poll: vi.fn(
          (_cursor: string, signal: AbortSignal) =>
            new Promise((_resolve, reject) => {
              if (signal.aborted) {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                return;
              }
              signal.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
                { once: true },
              );
            }),
        ),
        sendMessage: vi.fn(async () => ({ ok: true })),
        uploadMedia: vi.fn(async () => ({ mediaId: 'media-ok' })),
        sendMedia: vi.fn(async () => {
          throw new WechatIlinkError('SEND_REJECTED', 'send rejected', true);
        }),
      } as unknown as WechatTransport;
      const createTransport = vi
        .fn()
        .mockReturnValueOnce(authTransport)
        .mockReturnValueOnce(liveTransport);

      const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));
      await im.authorize();
      // The due item can fail before startup publishes connected; an invalidated
      // binding must then never report connected, so wait for the live transport.
      await vi.waitFor(() => expect(createTransport).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(failures).toHaveLength(3), { timeout: 2_000 });
      await vi.waitFor(() =>
        expect(im.getState()).toMatchObject({
          phase: 'needs_reauth',
          errorCode: 'send_rejected',
        }),
      );

      expect(liveTransport.sendMessage).toHaveBeenCalledTimes(3);
      expect(liveTransport.uploadMedia).toHaveBeenCalledTimes(3);
      expect(liveTransport.sendMedia).toHaveBeenCalledTimes(3);
      for (const failure of failures) {
        expect(failure).toMatchObject({
          outboxId: 'outbox-mixed',
          terminal: false,
          errorCode: 'SEND_REJECTED',
        });
      }

      await im.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not republish connected when startup queue counting loses the epoch', async () => {
    let resolveCountStarted!: () => void;
    let releaseCount!: (value: { count: number }) => void;
    let activeBindingEpoch = '';
    const countStarted = new Promise<void>((resolve) => {
      resolveCountStarted = resolve;
    });
    const countResultPromise = new Promise<{ count: number }>((resolve) => {
      releaseCount = resolve;
    });

    const previous = {
      bindingEpoch: 'epoch-0',
      botId: 'old-bot',
      userId: 'old-user',
      baseUrl: 'https://old.example.com',
    };

    const db = fakeDb({
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM wechat_sync_state')) {
          return previous;
        }
        if (sql.includes('COUNT(*) AS count')) {
          resolveCountStarted();
          return await countResultPromise;
        }
        if (sql.includes('context_nonce')) {
          const encrypted = encryptWechatContextToken(
            'ctx-startup',
            Buffer.alloc(32, 4),
            activeBindingEpoch,
            'task-startup',
          );
          return {
            taskId: 'task-startup',
            sessionId: 'wechat-session-startup',
            contextNonce: encrypted.nonce,
            contextCiphertext: encrypted.ciphertext,
            contextTag: encrypted.tag,
          };
        }
        return null;
      }) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === 'wechatActivateBindingEpoch') {
          activeBindingEpoch = String(args.bindingEpoch);
          return {
            activated: true,
            previousActiveEpoch: previous.bindingEpoch,
            activeBindingEpoch,
          };
        }
        if (name === 'wechatCloseBindingEpoch') {
          return { closed: true };
        }
        if (name === 'wechatUnbindCleanup') {
          return {};
        }
        if (name === 'wechatLeaseNextTask') {
          return null;
        }
        return null;
      }),
    });

    const testHost = host({
      secretRead: (name) =>
        name === 'wechat_data_key_v1' ? Buffer.alloc(32, 4).toString('base64') : null,
    });

    const authTransport = authorizationTransportReturning({
      token: 'new-token',
      botId: 'startup-bot',
      userId: 'new-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });

    const liveTransport = {
      notifyStart: vi.fn(async () => {}),
      notifyStop: vi.fn(async () => {}),
      poll: vi.fn(
        (_opts: unknown, signal: AbortSignal) =>
          new Promise((_resolve, reject) => {
            if (signal.aborted) {
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              return;
            }
            signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            });
          }),
      ),
      sendMessage: vi.fn(async () => {
        throw new WechatIlinkError('AUTH_REPLACED', 'authorization replaced', false);
      }),
    } as unknown as WechatTransport;

    const createTransport = vi
      .fn()
      .mockReturnValueOnce(authTransport)
      .mockReturnValueOnce(liveTransport);

    const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));

    await im.authorize();
    await countStarted;
    await vi.waitFor(() => expect(createTransport).toHaveBeenCalledTimes(2));

    await expect(im.sendText('peer-startup', 'hello')).rejects.toThrow('authorization replaced');

    expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'auth_replaced' });

    const stateBroadcast = vi.mocked(testHost.ipc.broadcast);
    const calls = stateBroadcast.mock.calls;
    let lastNeedsReauthIndex = -1;
    for (let i = calls.length - 1; i >= 0; i--) {
      const payload = calls[i][1] as { phase?: string };
      if (payload?.phase === 'needs_reauth') {
        lastNeedsReauthIndex = i;
        break;
      }
    }
    expect(lastNeedsReauthIndex).toBeGreaterThanOrEqual(0);

    releaseCount({ count: 0 });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'auth_replaced' });

    const callsAfter = stateBroadcast.mock.calls.slice(lastNeedsReauthIndex + 1);
    for (const call of callsAfter) {
      const payload = call[1] as { phase?: string };
      expect(payload?.phase).not.toBe('connected');
    }

    await im.dispose();
  });
  it('keeps needs_reauth when an in-flight poll batch completes after a send rejection aborts the epoch', async () => {
    const previous = { bindingEpoch: 'binding-previous', cursor: 'cursor-previous' };
    let activeBindingEpoch = '';
    const db = fakeDb({
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM wechat_sync_state')) return previous;
        if (sql.includes('COUNT(*) AS count')) return { count: 0 };
        if (sql.includes('context_nonce')) {
          const encrypted = encryptWechatContextToken(
            'ctx-1',
            Buffer.alloc(32, 3),
            activeBindingEpoch,
            'task-1',
          );
          return {
            taskId: 'task-1',
            sessionId: 'wechat-session-1',
            contextNonce: encrypted.nonce,
            contextCiphertext: encrypted.ciphertext,
            contextTag: encrypted.tag,
          };
        }
        if (sql.includes('COALESCE')) return { conversationEpoch: 0 };
        return undefined;
      }) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        switch (name) {
          case 'wechatActivateBindingEpoch':
            activeBindingEpoch = String(args.bindingEpoch);
            return {
              activated: true,
              previousActiveEpoch: previous.bindingEpoch,
              activeBindingEpoch: String(args.bindingEpoch),
            };
          case 'wechatCloseBindingEpoch':
            return { closed: true };
          case 'wechatUnbindCleanup':
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          case 'wechatCommitPollBatch':
            return {
              committed: true,
              insertedTaskIds: [
                String((args.messages as Array<{ id?: unknown }> | undefined)?.[0]?.id ?? 'task-1'),
              ],
              duplicateTaskIds: [],
              rejectedTaskIds: [],
            };
          case 'wechatLeaseNextTask':
            return null;
          default:
            return null;
        }
      }),
    });
    const testHost = host({
      secretRead: (name) =>
        name === 'wechat_data_key_v1' ? Buffer.alloc(32, 3).toString('base64') : null,
    });
    const authTransport = authorizationTransportReturning({
      token: 'new-token',
      botId: 'new-bot',
      userId: 'new-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });
    let releasePoll!: () => void;
    const liveTransport = {
      notifyStart: vi.fn(async () => undefined),
      notifyStop: vi.fn(async () => undefined),
      poll: vi.fn(
        () =>
          new Promise((resolve) => {
            releasePoll = () =>
              resolve({
                cursor: 'cursor-next',
                messages: [
                  {
                    messageId: 'msg-1',
                    senderId: 'peer-1',
                    contextToken: 'ctx-1',
                    text: 'hello',
                    media: [],
                  },
                ],
              });
          }),
      ),
      sendMessage: vi.fn(async () => {
        throw new WechatIlinkError('AUTH_REPLACED', 'authorization replaced', false);
      }),
    } as unknown as WechatTransport;
    const reauthTransport = {
      beginAuthorization: vi.fn(async () => ({
        id: 'reauth-challenge',
        qrCodeUrl: 'https://ilinkai.weixin.qq.com/qr/reauth',
        createdAt: 2,
      })),
      waitAuthorization: vi.fn((_challenge: unknown, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new WechatIlinkError('ABORTED', 'authorization aborted', true));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(new WechatIlinkError('ABORTED', 'authorization aborted', true)),
            { once: true },
          );
        }),
      ),
    } as unknown as WechatTransport;
    const createTransport = vi
      .fn()
      .mockReturnValueOnce(authTransport)
      .mockReturnValueOnce(liveTransport)
      .mockReturnValueOnce(reauthTransport);
    const sessionRow = { id: 'wechat-session-1' } as ImSessionRow;
    const im = new WechatIM(
      deps({
        host: testHost,
        getDbClient: () => db,
        createTransport,
      }),
    );
    im.attachTurnRuntime({
      runner: {
        dispatchAgentTurn: vi.fn(async () => ({
          kind: 'accepted',
          terminal: Promise.resolve({}),
        })),
        stopActiveTurn: vi.fn(async () => ({ stopped: true })),
      } as never,
      repo: {
        prepareNewSession: vi.fn(async () => sessionRow),
        findActiveSession: vi.fn(async () => sessionRow),
        createSession: vi.fn(async () => sessionRow),
      } as never,
      config: {} as never,
      resetSessionToDefaults: vi.fn(async () => undefined),
      publishExpiry: vi.fn(),
    });

    await im.authorize();
    await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
    await vi.waitFor(() => expect(liveTransport.poll).toHaveBeenCalledOnce());

    // The concurrent direct send hits the replaced authorization and aborts
    // the epoch with needs_reauth while the poll is still unresolved.
    await expect(im.sendText('peer-1', 'outbound')).rejects.toThrow('authorization replaced');
    expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'auth_replaced' });

    await im.authorize();
    await vi.waitFor(() => expect(im.getState().phase).toBe('waiting_confirmation'));
    im.cancelAuthorization();
    expect(im.getState()).toMatchObject({ phase: 'needs_reauth', bound: true });

    releasePoll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(db.tx).not.toHaveBeenCalledWith('wechatCommitPollBatch', expect.anything());
    expect(im.getState()).toMatchObject({ phase: 'needs_reauth', bound: true });
    await im.dispose();
  });

  it.each([
    ['hello', 'late'],
    ['/stop', 'late'],
    ['/stop all', 'late'],
    ['hello', 'prepare'],
    ['hello', 'commit'],
    ['/stop', 'commit'],
    ['/stop all', 'commit'],
    ['允许', 'commit'],
    ['/stop', 'after'],
    ['/stop all', 'after'],
    ['允许', 'after'],
    ['hello', 'unknown'],
  ] as const)(
    'protects %s effects and files when invalidation happens at %s',
    async (text, timing) => {
      const dir = await mkdtemp(join(tmpdir(), 'wechat-poll-files-'));
      const filePath = join(dir, 'staged.txt');
      let stagedTaskId = '';
      let releasePreparation!: () => void;
      mediaMocks.stage.mockImplementationOnce(async (args) => {
        await writeFile(filePath, 'synthetic test attachment');
        stagedTaskId = args.taskId;
        if (timing === 'prepare')
          await new Promise<void>((resolve) => {
            releasePreparation = resolve;
          });
        return {
          attachments: [],
          unsupportedMedia: [],
          mediaBlobs: [],
          mediaRefs: [],
          fileAttachments: [
            {
              id: 'file',
              taskId: args.taskId,
              sessionId: args.sessionId,
              absPath: filePath,
              originalName: 'staged.txt',
              mimeType: 'text/plain',
              bytes: 25,
              createdAt: 100,
            },
          ],
        };
      });
      const stopActiveTurn = vi.fn(async () => ({ stopped: true }));
      const disposeAllSessions = vi.fn(async () => undefined);
      try {
        let releaseCommit!: () => void;
        let committedCursor = 'cursor-previous';
        const previous = { bindingEpoch: 'binding-previous', cursor: 'cursor-previous' };
        let activeBindingEpoch = '';
        const db = fakeDb({
          queryOne: vi.fn(async (sql: string) => {
            if (sql.includes('FROM wechat_sync_state')) return previous;
            if (sql.includes('COUNT(*) AS count')) return { count: 0 };
            if (sql.includes('context_nonce')) {
              const encrypted = encryptWechatContextToken(
                'ctx-1',
                Buffer.alloc(32, 3),
                activeBindingEpoch,
                'task-1',
              );
              return {
                taskId: 'task-1',
                sessionId: 'wechat-session-1',
                contextNonce: encrypted.nonce,
                contextCiphertext: encrypted.ciphertext,
                contextTag: encrypted.tag,
              };
            }
            if (sql.includes('COALESCE')) return { conversationEpoch: 0 };
            return undefined;
          }) as DbClient['queryOne'],
          tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
            switch (name) {
              case 'wechatActivateBindingEpoch':
                activeBindingEpoch = String(args.bindingEpoch);
                return {
                  activated: true,
                  previousActiveEpoch: previous.bindingEpoch,
                  activeBindingEpoch: String(args.bindingEpoch),
                };
              case 'wechatCloseBindingEpoch':
                return { closed: true };
              case 'wechatUnbindCleanup':
                return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
              case 'wechatCommitPollBatch':
                if (timing === 'after' || timing === 'unknown') {
                  Atomics.compareExchange(args.commitFence as Int32Array, 0, 0, 2);
                  committedCursor = String(args.nextCursor);
                }
                await new Promise<void>((resolve) => {
                  releaseCommit = resolve;
                });
                if (timing === 'unknown') throw new Error('DB_TRANSPORT_OUTCOME_UNKNOWN');
                // Model the worker decision here; actual SQLite rollback and the
                // cross-thread sharing are covered by wechatTx.test.ts.
                if (
                  timing !== 'after' &&
                  Atomics.compareExchange(args.commitFence as Int32Array, 0, 0, 2) !== 0
                ) {
                  return {
                    committed: false,
                    reason: 'invalidated',
                    activeBindingEpoch,
                    currentCursor: committedCursor,
                  };
                }
                committedCursor = String(args.nextCursor);
                return {
                  committed: true,
                  insertedTaskIds: [
                    String(
                      (args.messages as Array<{ id?: unknown }> | undefined)?.[0]?.id ?? 'task-1',
                    ),
                  ],
                  duplicateTaskIds: [],
                  rejectedTaskIds: [],
                };
              case 'wechatLeaseNextTask':
                return null;
              default:
                return null;
            }
          }),
        });
        const testHost = host({
          secretRead: (name) =>
            name === 'wechat_data_key_v1' ? Buffer.alloc(32, 3).toString('base64') : null,
        });
        const authTransport = authorizationTransportReturning({
          token: 'new-token',
          botId: 'new-bot',
          userId: 'new-user',
          baseUrl: 'https://ilinkai.weixin.qq.com',
        });
        let releasePoll!: () => void;
        const liveTransport = {
          notifyStart: vi.fn(async () => undefined),
          notifyStop: vi.fn(async () => undefined),
          poll: vi.fn(
            () =>
              new Promise((resolve) => {
                releasePoll = () =>
                  resolve({
                    cursor: 'cursor-next',
                    messages: [
                      {
                        messageId: 'msg-1',
                        senderId: 'peer-1',
                        contextToken: 'ctx-1',
                        text,
                        media: [],
                      },
                    ],
                  });
              }),
          ),
          sendMessage: vi.fn(async (message: { text: string }) => {
            if (message.text !== 'outbound') return;
            throw new WechatIlinkError('AUTH_REPLACED', 'authorization replaced', false);
          }),
        } as unknown as WechatTransport;
        const reauthTransport = {
          beginAuthorization: vi.fn(async () => ({
            id: 'reauth-challenge',
            qrCodeUrl: 'https://ilinkai.weixin.qq.com/qr/reauth',
            createdAt: 2,
          })),
          waitAuthorization: vi.fn(
            (_challenge: unknown, signal: AbortSignal) =>
              new Promise<never>((_resolve, reject) => {
                if (signal.aborted) {
                  reject(new WechatIlinkError('ABORTED', 'authorization aborted', true));
                  return;
                }
                signal.addEventListener(
                  'abort',
                  () => reject(new WechatIlinkError('ABORTED', 'authorization aborted', true)),
                  { once: true },
                );
              }),
          ),
        } as unknown as WechatTransport;
        const createTransport = vi
          .fn()
          .mockReturnValueOnce(authTransport)
          .mockReturnValueOnce(liveTransport)
          .mockReturnValueOnce(reauthTransport);
        const sessionRow = { id: 'wechat-session-1' } as ImSessionRow;
        const im = new WechatIM(
          deps({
            host: testHost,
            getDbClient: () => db,
            createTransport,
          }),
        );
        im.attachTurnRuntime({
          runner: {
            dispatchAgentTurn: vi.fn(async () => ({
              kind: 'accepted',
              terminal: Promise.resolve({}),
            })),
            stopActiveTurn,
            disposeAllSessions,
          } as never,
          repo: {
            prepareNewSession: vi.fn(async () => sessionRow),
            findActiveSession: vi.fn(async () => sessionRow),
            createSession: vi.fn(async () => sessionRow),
          } as never,
          config: {} as never,
          resetSessionToDefaults: vi.fn(async () => undefined),
          publishExpiry: vi.fn(),
        });

        await im.authorize();
        await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
        await vi.waitFor(() => expect(liveTransport.poll).toHaveBeenCalledOnce());

        const decision =
          text === '允许'
            ? im.handleTextInteraction('peer-1', {
                kind: 'permission',
                requestId: 'test-request',
                toolName: 'test-tool',
                input: {},
              } as never)
            : null;
        if (decision)
          await vi.waitFor(() => expect(liveTransport.sendMessage).toHaveBeenCalledOnce());
        if (timing !== 'late') releasePoll();
        if (timing !== 'late') await vi.waitFor(() =>
          expect(timing === 'prepare' ? releasePreparation : releaseCommit).toBeTypeOf('function'),
        );

        // The concurrent direct send hits the replaced authorization and aborts
        // the epoch with needs_reauth while the poll is still unresolved.
        await expect(im.sendText('peer-1', 'outbound')).rejects.toThrow('authorization replaced');
        expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'auth_replaced' });

        await im.authorize();
        await vi.waitFor(() => expect(im.getState().phase).toBe('waiting_confirmation'));
        im.cancelAuthorization();
        expect(im.getState()).toMatchObject({ phase: 'needs_reauth', bound: true });

        if (timing === 'late') releasePoll();
        else if (timing === 'prepare') releasePreparation();
        else releaseCommit();
        await im.dispose();
        expect(committedCursor).toBe(
          timing === 'after' || timing === 'unknown' ? 'cursor-next' : 'cursor-previous',
        );
        expect(stopActiveTurn).not.toHaveBeenCalled();
        expect(disposeAllSessions).not.toHaveBeenCalled();
        if (decision)
          await expect(decision).resolves.toMatchObject({
            behavior: 'deny',
            reason: 'wechat_binding_stopped',
          });
        expect(liveTransport.sendMessage).toHaveBeenCalledTimes(decision ? 2 : 1);
        if (timing === 'unknown' || (timing === 'after' && text !== '允许')) {
          await expect(access(filePath)).resolves.toBeUndefined();
          expect(stagedTaskId).not.toBe('');
        } else await expect(access(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('settles active work on auth rejection without waiting for the epoch drain', async () => {
    const dataKey = Buffer.alloc(32, 5);
    let activeBindingEpoch = '';
    let leased = false;

    const db = fakeDb({
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM wechat_sync_state')) return null;
        if (sql.includes('COUNT(*) AS count')) return { count: 0 };
        if (sql.includes('COALESCE')) return { conversationEpoch: 0 };
        return undefined;
      }) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        switch (name) {
          case 'wechatActivateBindingEpoch':
            activeBindingEpoch = String(args.bindingEpoch);
            return { activated: true, previousActiveEpoch: null, activeBindingEpoch };
          case 'wechatLeaseNextTask':
            if (!leased) {
              leased = true;
              return {
                id: 'task-active',
                bindingEpoch: activeBindingEpoch,
                peerId: 'peer-1',
                sessionId: 'wechat-session-1',
                conversationEpoch: 0,
                payloadJson: JSON.stringify({
                  text: 'hello',
                  attachments: [],
                  unsupportedMedia: [],
                }),
                context: encryptWechatContextToken(
                  'ctx-active',
                  dataKey,
                  activeBindingEpoch,
                  'task-active',
                ),
                attempts: 0,
                receivedAt: 100,
                expiresAt: 100_000,
              };
            }
            return null;
          case 'wechatMarkAccepted':
            return true;
          case 'wechatCommitInterrupted':
            return true;
          case 'wechatCloseBindingEpoch':
            return { closed: true };
          case 'wechatUnbindCleanup':
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          default:
            return null;
        }
      }),
    });

    const testHost = host({
      secretRead: (name: string) =>
        name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null,
    });

    const authTransport = authorizationTransportReturning({
      token: 'new-token',
      botId: 'active-bot',
      userId: 'new-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });

    let sendMessageCalls = 0;
    const liveTransport = {
      notifyStart: vi.fn(async () => true),
      notifyStop: vi.fn(async () => true),
      poll: vi.fn(async (_cursor: string, signal: AbortSignal) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }),
      getTypingTicket: vi.fn(async () => 'ticket'),
      setTyping: vi.fn(async () => true),
      sendMessage: vi.fn(async () => {
        sendMessageCalls += 1;
        if (sendMessageCalls === 1) return {};
        if (sendMessageCalls === 2)
          throw new WechatIlinkError('AUTH_REPLACED', 'authorization replaced', false);
        return {};
      }),
    } as unknown as WechatTransport;

    const createTransport = vi
      .fn()
      .mockReturnValueOnce(authTransport)
      .mockReturnValueOnce(liveTransport);

    let resolveTerminal!: (value: {
      kind: 'aborted';
      text: string;
      completedAt: number;
      errorCode: string;
    }) => void;
    const terminal = new Promise<{
      kind: 'aborted';
      text: string;
      completedAt: number;
      errorCode: string;
    }>((resolve) => {
      resolveTerminal = resolve;
    });

    const dispatchAgentTurn = vi.fn(async (args: { beforeProviderStart: () => Promise<void> }) => {
      await args.beforeProviderStart();
      return { kind: 'accepted', sessionId: 'wechat-session-1', acceptedAt: 100, terminal };
    });
    const stopActiveTurn = vi.fn(async () => ({ stopped: true, droppedQueued: 0 }));

    const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));
    im.attachTurnRuntime({
      runner: { dispatchAgentTurn, stopActiveTurn } as never,
      repo: {
        prepareNewSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
        findActiveSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
        createSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
      } as never,
      config: {} as never,
      resetSessionToDefaults: vi.fn(async () => undefined),
      publishExpiry: vi.fn(),
    });

    await im.authorize();
    await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
    await vi.waitFor(() => expect(dispatchAgentTurn).toHaveBeenCalledTimes(1));

    const pendingInteraction = im.handleTextInteraction(
      'peer-1',
      {
        kind: 'permission' as const,
        requestId: 'request-active',
        toolName: 'bash',
        input: { command: 'pnpm test' },
      },
      { timeoutMs: 60_000 },
    );

    await vi.waitFor(() => expect(liveTransport.sendMessage).toHaveBeenCalledTimes(1));

    await expect(im.sendText('peer-1', 'outbound')).rejects.toThrow('authorization replaced');

    expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'auth_replaced' });
    expect(stopActiveTurn).toHaveBeenCalledWith({ botContextId: 'active-bot', userId: 'peer-1' });

    await expect(pendingInteraction).resolves.toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'wechat_binding_stopped',
    });

    resolveTerminal({ kind: 'aborted', text: '', completedAt: 100, errorCode: 'auth_replaced' });
    await vi.waitFor(() =>
      expect(db.tx).toHaveBeenCalledWith('wechatCommitInterrupted', expect.anything()),
    );
    await im.dispose();
  });

  it('releases a leased task and dispatches nothing when a send rejection aborts the epoch mid-lease', async () => {
    const dataKey = Buffer.alloc(32, 7);
    let activeBindingEpoch = '';
    let releaseLease!: () => void;

    const db = fakeDb({
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM wechat_sync_state')) return null;
        if (sql.includes('COUNT(*) AS count')) return { count: 0 };
        if (sql.includes('context_nonce')) {
          const encrypted = encryptWechatContextToken(
            'ctx-send',
            dataKey,
            activeBindingEpoch,
            'task-lease',
          );
          return {
            taskId: 'task-lease',
            sessionId: 'wechat-session-1',
            contextNonce: encrypted.nonce,
            contextCiphertext: encrypted.ciphertext,
            contextTag: encrypted.tag,
          };
        }
        if (sql.includes('COALESCE')) return { conversationEpoch: 0 };
        return undefined;
      }) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        switch (name) {
          case 'wechatActivateBindingEpoch':
            activeBindingEpoch = String(args.bindingEpoch);
            return { activated: true, previousActiveEpoch: null, activeBindingEpoch };
          case 'wechatLeaseNextTask':
            // Resolve only after the send rejection has aborted the epoch,
            // interleaving: pump awaits the lease, rejection aborts, lease
            // resolves with a real task.
            await new Promise<void>((resolve) => {
              releaseLease = () => resolve();
            });
            return {
              id: 'task-lease',
              bindingEpoch: activeBindingEpoch,
              peerId: 'peer-1',
              sessionId: 'wechat-session-1',
              conversationEpoch: 0,
              payloadJson: JSON.stringify({
                text: 'hello after abort',
                attachments: [],
                unsupportedMedia: [],
              }),
              context: encryptWechatContextToken(
                'ctx-lease',
                dataKey,
                activeBindingEpoch,
                'task-lease',
              ),
              attempts: 0,
              receivedAt: 100,
              expiresAt: 100_000,
            };
          case 'wechatCloseBindingEpoch':
            return { closed: true };
          case 'wechatUnbindCleanup':
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          default:
            return null;
        }
      }),
    });

    const testHost = host({
      secretRead: (name: string) =>
        name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null,
    });

    const authTransport = authorizationTransportReturning({
      token: 'new-token',
      botId: 'lease-bot',
      userId: 'new-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });

    const liveTransport = {
      notifyStart: vi.fn(async () => undefined),
      notifyStop: vi.fn(async () => undefined),
      poll: vi.fn(async (_cursor: string, signal: AbortSignal) => {
        // Long-poll that only ends when the epoch is aborted.
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }),
      sendMessage: vi.fn(async () => {
        throw new WechatIlinkError('AUTH_REPLACED', 'authorization replaced', false);
      }),
    } as unknown as WechatTransport;

    const createTransport = vi
      .fn()
      .mockReturnValueOnce(authTransport)
      .mockReturnValueOnce(liveTransport);

    const dispatchAgentTurn = vi.fn(
      async () =>
        ({ kind: 'accepted', terminal: Promise.resolve({}) }) as never,
    );

    const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));
    im.attachTurnRuntime({
      runner: {
        dispatchAgentTurn,
        stopActiveTurn: vi.fn(async () => ({ stopped: true })),
      } as never,
      repo: {
        prepareNewSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
        findActiveSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
        createSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
      } as never,
      config: {} as never,
      resetSessionToDefaults: vi.fn(async () => undefined),
      publishExpiry: vi.fn(),
    });

    await im.authorize();
    await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
    // The pump has called leaseNextTask and is now suspended inside the lease.
    await vi.waitFor(() =>
      expect(db.tx).toHaveBeenCalledWith(
        'wechatLeaseNextTask',
        expect.objectContaining({ bindingEpoch: activeBindingEpoch }),
      ),
    );
    // The concurrent direct send hits the replaced authorization and aborts
    // the epoch before the lease resolves.
    await expect(im.sendText('peer-1', 'outbound')).rejects.toThrow('authorization replaced');
    expect(im.getState()).toMatchObject({ phase: 'needs_reauth', errorCode: 'auth_replaced' });

    // The lease now resolves with a task for the just-aborted binding.
    releaseLease();

    // The stale pump must release the leased work instead of dispatching it.
    await vi.waitFor(() =>
      expect(db.tx).toHaveBeenCalledWith(
        'wechatReleaseDispatch',
        expect.objectContaining({ bindingEpoch: activeBindingEpoch, taskId: 'task-lease' }),
      ),
    );
    expect(dispatchAgentTurn).not.toHaveBeenCalled();

    await im.dispose();
  });
  it.each(['AUTH_REPLACED', 'SEND_REJECTED'] as const)('keeps needs_reauth when %s interrupts post-task queue counting', async (errorCode) => {
    const dataKey = Buffer.alloc(32, 7);
    let activeBindingEpoch = '';
    let taskLeased = false;
    let releaseCount!: (value: { count: number }) => void;
    let countStarted!: () => void;
    const counting = new Promise<void>((resolve) => { countStarted = resolve; });
    const counted = new Promise<{ count: number }>((resolve) => { releaseCount = resolve; });

    const db = fakeDb({
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => {
        if (sql.includes('FROM wechat_sync_state')) return null;
        if (sql.includes('COUNT(*) AS count')) {
          if (!taskLeased) return { count: 0 };
          countStarted();
          return await counted;
        }
        if (sql.includes('context_nonce')) {
          const encrypted = encryptWechatContextToken(
            'ctx-send',
            dataKey,
            activeBindingEpoch,
            'task-lease',
          );
          return {
            taskId: 'task-lease',
            sessionId: 'wechat-session-1',
            contextNonce: encrypted.nonce,
            contextCiphertext: encrypted.ciphertext,
            contextTag: encrypted.tag,
          };
        }
        if (sql.includes('COALESCE')) return { conversationEpoch: 0 };
        return undefined;
      }) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        switch (name) {
          case 'wechatActivateBindingEpoch':
            activeBindingEpoch = String(args.bindingEpoch);
            return { activated: true, previousActiveEpoch: null, activeBindingEpoch };
          case 'wechatLeaseNextTask':
            if (taskLeased) return null;
            taskLeased = true;
            return {
              id: 'task-lease',
              bindingEpoch: activeBindingEpoch,
              peerId: 'peer-1',
              sessionId: 'wechat-session-1',
              conversationEpoch: 0,
              payloadJson: JSON.stringify({
                text: 'hello after abort',
                attachments: [],
                unsupportedMedia: [],
              }),
              context: encryptWechatContextToken(
                'ctx-lease',
                dataKey,
                activeBindingEpoch,
                'task-lease',
              ),
              attempts: 0,
              receivedAt: 100,
              expiresAt: 100_000,
            };
          case 'wechatCloseBindingEpoch':
            return { closed: true };
          case 'wechatUnbindCleanup':
            return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
          default:
            return null;
        }
      }),
    });

    const testHost = host({
      secretRead: (name: string) =>
        name === 'wechat_data_key_v1' ? dataKey.toString('base64') : null,
    });

    const authTransport = authorizationTransportReturning({
      token: 'new-token',
      botId: 'lease-bot',
      userId: 'new-user',
      baseUrl: 'https://ilinkai.weixin.qq.com',
    });

    const liveTransport = {
      notifyStart: vi.fn(async () => undefined),
      notifyStop: vi.fn(async () => undefined),
      poll: vi.fn(async (_cursor: string, signal: AbortSignal) => {
        // Long-poll that only ends when the epoch is aborted.
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }),
      sendMessage: vi.fn(async () => {
        throw new WechatIlinkError(errorCode, 'send rejected', false);
      }),
    } as unknown as WechatTransport;

    const createTransport = vi
      .fn()
      .mockReturnValueOnce(authTransport)
      .mockReturnValueOnce(liveTransport);

    const dispatchAgentTurn = vi.fn(
      async () =>
        ({ kind: 'accepted', terminal: Promise.resolve({}) }) as never,
    );

    const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport }));
    im.attachTurnRuntime({
      runner: {
        dispatchAgentTurn,
        stopActiveTurn: vi.fn(async () => ({ stopped: true })),
      } as never,
      repo: {
        prepareNewSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
        findActiveSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
        createSession: vi.fn(async () => ({ id: 'wechat-session-1' }) as ImSessionRow),
      } as never,
      config: {} as never,
      resetSessionToDefaults: vi.fn(async () => undefined),
      publishExpiry: vi.fn(),
    });

    await im.authorize();
    await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
    await counting;
    const attempts = errorCode === 'SEND_REJECTED' ? 3 : 1;
    for (let i = 0; i < attempts; i += 1) {
      await expect(im.sendText('peer-1', 'outbound')).rejects.toThrow('send rejected');
    }
    expect(im.getState().phase).toBe('needs_reauth');
    const callsBeforeRelease = vi.mocked(testHost.ipc.broadcast).mock.calls.length;
    releaseCount({ count: 0 });
    // Drain the real promise continuations after releasing the controlled COUNT.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(im.getState().phase).toBe('needs_reauth');
    const laterStates = vi.mocked(testHost.ipc.broadcast).mock.calls.slice(callsBeforeRelease);
    expect(laterStates.some((call) => (call[1] as { phase?: string }).phase === 'connected')).toBe(false);
    await im.dispose();
  });

});

function authorizationTransportReturning(credentials: WechatCredentials): WechatTransport {
  return {
    beginAuthorization: vi.fn(async () => ({
      id: 'challenge',
      qrCodeUrl: 'https://ilinkai.weixin.qq.com/qr/challenge',
      createdAt: 1,
    })),
    waitAuthorization: vi.fn(async () => credentials),
  } as unknown as WechatTransport;
}

function restoredConnection(queued: () => number, policyDisabled = false, now?: () => number) {
  const credentials = { bindingEpoch: 'epoch', botToken: 'test-token', ilinkBotId: 'wechat-bot',
    userId: 'owner', baseUrl: 'https://ilinkai.weixin.qq.com', boundAt: 1 };
  const testHost = host({ secretRead: (name) => name === 'wechat_data_key_v1'
    ? Buffer.alloc(32, 3).toString('base64') : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null });
  const db = fakeDb({
    queryOne: vi.fn(async (sql: string) => sql.includes('FROM wechat_sync_state')
      ? { bindingEpoch: 'epoch', cursor: '' } : sql.includes('COUNT(*)') ? { count: queued() } : undefined) as DbClient['queryOne'],
    query: vi.fn(async () => []),
    tx: vi.fn(async (name: string) => name === 'wechatCommitPollBatch'
      ? { committed: false, reason: 'stale-cursor' } : null),
  });
  const transport = blockingLiveTransport();
  const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport: () => transport,
    isCompatibilityDisabled: () => policyDisabled, now }));
  return { im, transport, db, testHost };
}
