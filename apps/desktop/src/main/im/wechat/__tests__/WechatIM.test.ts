import { getEventListeners } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { deps, host, fakeDb, blockingLiveTransport, restoredConnection } from './wechatFixtures';
import { __testing, sessionIdFor, WechatIM } from '../WechatIM';

const mediaMocks = vi.hoisted(() => ({
  removeReleasedWechatFiles: vi.fn(async () => undefined),
}));

vi.mock('../mediaStaging', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mediaStaging')>();
  return {
    ...actual,
    removeReleasedWechatFiles: mediaMocks.removeReleasedWechatFiles,
  };
});

beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('WechatIM host boundary', () => {
  it('blocks attachment delivery when the caller changes during upload', async () => {
    const { im, db, transport } = restoredConnection(() => 0);
    const query = vi.mocked(db.queryOne);
    const originalQuery = query.getMockImplementation()!;
    const context = encryptWechatContextToken('test-context', Buffer.alloc(32, 3), 'epoch', 'owner-message');
    query.mockImplementation((async (sql: string, params: unknown[]) => {
      if (!sql.includes('context_nonce AS contextNonce')) return originalQuery(sql, params);
      return { taskId: 'owner-message', sessionId: 'companion-canonical',
        contextNonce: context.nonce, contextCiphertext: context.ciphertext, contextTag: context.tag };
    }) as DbClient['queryOne']);
    let revoked = false;
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async () => {
      revoked = true;
      return { fileName: 'report.txt', ref: { kind: 'file' } };
    });
    transport.sendMedia = vi.fn(async ({ clientId }) => ({ clientId }));
    const dir = await mkdtemp(join(tmpdir(), 'wechat-outbound-'));
    try {
      await im.init();
      const file = join(dir, 'report.txt');
      await writeFile(file, 'attachment');
      await expect(im.sendFile('owner', file, 'report.txt', {
        assertCurrent: () => { if (revoked) throw new Error('CALLER_CHANGED'); },
      })).resolves.toEqual({ ok: false, reason: 'SEND_FAIL' });
      expect(transport.uploadMedia).toHaveBeenCalledOnce();
      expect(transport.sendMedia).not.toHaveBeenCalled();
    } finally {
      await im.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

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

  it.each(['connected', 'reconnecting'] as const)('refreshes the queued count when tasks expire while %s', async (phase) => {
    vi.useFakeTimers();
    let queued = 2;
    const { im, transport, db } = restoredConnection(() => queued, false, Date.now);
    if (phase === 'reconnecting') {
      vi.spyOn(transport, 'poll').mockRejectedValue(new WechatIlinkError('NETWORK_ERROR', 'offline', true));
    }
    const expiresAt = Date.now() + 30 * 60_000;
    vi.mocked(db.tx).mockImplementation((async (name: string) => {
      if (name !== 'wechatExpirePendingTasks') return null;
      if (Date.now() < expiresAt) return { nextExpiryAt: expiresAt, history: [] };
      queued = 0;
      return { nextExpiryAt: null, history: [] };
    }) as DbClient['tx']);
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(im.getState()).toMatchObject({ phase, queuedTasks: 2 });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(im.getState()).toMatchObject({ phase, queuedTasks: 0 });
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['once', 'until the next expiry'] as const)('keeps sending replies when the recount after an expiry fails %s', async (failing) => {
    vi.useFakeTimers();
    const start = Date.now();
    const expiries = [start + 30 * 60_000, start + 40 * 60_000];
    const remaining = () => expiries.filter(at => at > Date.now());
    let failures = 0;
    let recounts = 0;
    const { im, transport, db } = restoredConnection(() => {
      recounts += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error('DB_UNAVAILABLE');
      }
      return remaining().length;
    }, false, Date.now);
    vi.mocked(db.tx).mockImplementation((async (name: string) => name === 'wechatExpirePendingTasks'
      ? { nextExpiryAt: remaining()[0] ?? null, history: [] } : null) as DbClient['tx']);
    const context = encryptWechatContextToken('test-context', Buffer.alloc(32, 3), 'epoch', 'reply-task');
    const readOne = vi.mocked(db.queryOne).getMockImplementation()!;
    vi.mocked(db.queryOne).mockImplementation((async (sql: string, params: unknown[]) => sql.includes('context_nonce AS nonce')
      ? { peerId: 'peer', nonce: context.nonce, ciphertext: context.ciphertext, tag: context.tag }
      : readOne(sql, params)) as DbClient['queryOne']);
    const outbox: Array<{ id: string }> = [];
    vi.mocked(db.query).mockImplementation((async (sql: string) =>
      sql.includes('FROM wechat_outbox') ? [...outbox] : []) as DbClient['query']);
    vi.mocked(db.exec).mockImplementation((async (sql: string, params: unknown[]) => {
      const index = sql.includes("SET status = 'sending'") ? outbox.findIndex(item => item.id === params[1]) : -1;
      if (index < 0) return { changes: 0 };
      outbox.splice(index, 1);
      return { changes: 1 };
    }) as DbClient['exec']);
    const reply = (id: string) => ({ id, taskId: 'reply-task', clientId: id, kind: 'final', chunkIndex: 0, text: id,
      mediaJson: '[]', attempts: 0, createdAt: Date.now(), receivedAt: Date.now(), taskPayloadJson: '{}' });
    transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
    const sent = () => vi.mocked(transport.sendMessage).mock.calls.map(([message]) => message.text);
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(im.getState()).toMatchObject({ phase: 'connected', queuedTasks: 2 });
      failures = failing === 'once' ? 1 : Infinity;
      recounts = 0;
      await vi.advanceTimersByTimeAsync(61_000);
      outbox.push(reply('first reply'));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(sent()).toEqual(['first reply']);
      expect(recounts).toBe(failing === 'once' ? 2 : 3);
      expect(im.getState()).toMatchObject({ phase: 'connected', queuedTasks: failing === 'once' ? 1 : 2 });

      failures = 0;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      outbox.push(reply('second reply'));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent()).toEqual(['first reply', 'second reply']);
      expect(recounts).toBe(failing === 'once' ? 3 : 4);
      expect(im.getState()).toMatchObject({ phase: 'connected', queuedTasks: 0 });
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    { ended: 'disposed', result: 'count' }, { ended: 'disposed', result: 'failure' },
    { ended: 'account changed', result: 'count' }, { ended: 'account changed', result: 'failure' },
  ] as const)('ignores a late recount after the connection ends: %j', async ({ ended, result }) => {
    vi.useFakeTimers();
    let accountCurrent = true;
    const { transport, db, testHost } = restoredConnection(() => 2);
    const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport: () => transport,
      now: Date.now, isAccountGenerationCurrent: () => accountCurrent }));
    const expiresAt = Date.now() + 30 * 60_000;
    vi.mocked(db.tx).mockImplementation((async (name: string) => name === 'wechatExpirePendingTasks'
      ? { nextExpiryAt: Date.now() < expiresAt ? expiresAt : null, history: [] } : null) as DbClient['tx']);
    let settle: (() => void) | undefined;
    let recounts = 0;
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      const readOne = vi.mocked(db.queryOne).getMockImplementation()!;
      vi.mocked(db.queryOne).mockImplementation(((sql: string, params: unknown[]) => {
        if (!sql.includes('COUNT(*)')) return readOne(sql, params);
        recounts += 1;
        return new Promise<{ count: number }>((resolve, reject) => {
          settle = () => result === 'count' ? resolve({ count: 7 }) : reject(new Error('DB_UNAVAILABLE'));
        });
      }) as DbClient['queryOne']);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(settle).toBeDefined();
      vi.mocked(testHost.ipc.broadcast).mockClear();
      const disposing = ended === 'disposed' ? im.dispose() : undefined;
      if (ended === 'account changed') accountCurrent = false;
      settle!();
      await disposing;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recounts).toBe(1);
      expect(im.getState().queuedTasks).toBe(ended === 'disposed' ? 0 : 2);
      expect(vi.mocked(testHost.ipc.broadcast).mock.calls.filter(([, state]) =>
        (state as { queuedTasks?: number } | undefined)?.queuedTasks === 7)).toEqual([]);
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

  it('keeps a re-authorization attempt alive while the old binding keeps receiving inbound batches', async () => {
    const { transport, db, testHost } = restoredConnection(() => 0);
    let batches = 0;
    vi.mocked(transport.poll).mockImplementation(async (_cursor, signal) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
      batches += 1;
      return {
        cursor: `inbound-${batches}`,
        messages: [{ messageId: `m-${batches}`, senderId: 'peer', contextToken: `ctx-${batches}`, text: `hi ${batches}`, media: [] }],
      };
    });
    vi.mocked(db.tx).mockImplementation((async (name: string) => name === 'wechatCommitPollBatch'
      ? { committed: true, insertedTaskIds: [], duplicateTaskIds: [], rejectedTaskIds: [] }
      : null) as DbClient['tx']);
    const confirmed = Promise.withResolvers<void>();
    const authTransport = {
      beginAuthorization: vi.fn(async () => ({ id: 'challenge', qrCodeUrl: 'https://ilinkai.weixin.qq.com/qr/first', createdAt: 1 })),
      waitAuthorization: vi.fn(async (_challenge: unknown, signal: AbortSignal) => {
        await Promise.race([confirmed.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
        throw new WechatIlinkError('ABORTED', 'cancelled', false);
      }),
    } as unknown as WechatTransport;
    const im = new WechatIM(deps({
      host: testHost,
      getDbClient: () => db,
      createTransport: ({ credentials }) => (credentials ? transport : authTransport),
    }));
    im.attachTurnRuntime({
      runner: { companionBotIdFor: () => undefined, stopActiveTurn: vi.fn() },
      repo: { findActiveSession: async () => ({ id: 'session-peer' }) },
    } as never);
    const phases: string[] = [];
    vi.mocked(testHost.ipc.broadcast).mockImplementation((channel, payload) => {
      if (channel === 'wechatBot:state-changed') phases.push((payload as { phase: string }).phase);
    });
    try {
      await im.init();
      await vi.waitFor(() => expect(batches).toBeGreaterThanOrEqual(2));
      expect(im.getState().phase).toBe('connected');
      phases.length = 0;
      expect(await im.authorize()).toEqual({ started: true });
      await vi.waitFor(() => expect(authTransport.waitAuthorization).toHaveBeenCalled());
      const before = batches;
      await vi.waitFor(() => expect(batches).toBeGreaterThanOrEqual(before + 4));
      expect(im.getState().phase).toBe('waiting_confirmation');
      expect(phases[0]).toBe('authorizing');
      expect(phases).not.toContain('connected');
      im.cancelAuthorization();
      expect(im.getState().phase).toBe('connected');
      const after = batches;
      await vi.waitFor(() => expect(batches).toBeGreaterThan(after));
      expect(phases.at(-1)).toBe('connected');
    } finally {
      confirmed.resolve();
      await im.dispose();
    }
  });

  it('does not restore an old binding needs_reauth onto the replacement binding after a later authorization is cancelled', async () => {
    let active = 'epoch';
    const credentials = { bindingEpoch: 'epoch', botToken: 'test-token', ilinkBotId: 'wechat-bot',
      userId: 'owner', baseUrl: 'https://ilinkai.weixin.qq.com', boundAt: 1 };
    const testHost = host({ secretRead: (name) => name === 'wechat_data_key_v1'
      ? Buffer.alloc(32, 3).toString('base64') : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null });
    const db = fakeDb({
      query: vi.fn(async () => []),
      queryOne: vi.fn(async (sql: string) => sql.includes('FROM wechat_sync_state')
        ? { bindingEpoch: active, cursor: '' } : sql.includes('COUNT(*)') ? { count: 0 } : undefined) as DbClient['queryOne'],
      tx: vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === 'wechatActivateBindingEpoch') {
          const previousActiveEpoch = active;
          active = String(args.bindingEpoch);
          return { activated: true, previousActiveEpoch, activeBindingEpoch: active };
        }
        if (name === 'wechatCloseBindingEpoch') return { closed: true };
        if (name === 'wechatUnbindCleanup') return { deletedTasks: 0, deletedMediaRefs: 0, filePaths: [] };
        return null;
      }) as DbClient['tx'],
    });
    const expire = Promise.withResolvers<void>();
    const oldLive = blockingLiveTransport();
    vi.mocked(oldLive.poll).mockImplementationOnce(async () => {
      await expire.promise;
      throw new WechatIlinkError('AUTH_EXPIRED', 'expired', false);
    });
    const newLive = blockingLiveTransport();
    const confirm = Promise.withResolvers<WechatCredentials>();
    const firstAuth = {
      beginAuthorization: vi.fn(async () => ({ id: 'first', qrCodeUrl: 'https://ilinkai.weixin.qq.com/qr/first', createdAt: 1 })),
      waitAuthorization: vi.fn(async () => confirm.promise),
    } as unknown as WechatTransport;
    const secondAuth = {
      beginAuthorization: vi.fn(async () => ({ id: 'second', qrCodeUrl: 'https://ilinkai.weixin.qq.com/qr/second', createdAt: 2 })),
      waitAuthorization: vi.fn(async (_challenge: unknown, signal: AbortSignal) => {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        throw new WechatIlinkError('ABORTED', 'cancelled', false);
      }),
    } as unknown as WechatTransport;
    const live = [oldLive, newLive];
    const auth = [firstAuth, secondAuth];
    const im = new WechatIM(deps({
      host: testHost,
      getDbClient: () => db,
      createTransport: ({ credentials: bound }) => (bound ? live.shift()! : auth.shift()!),
    }));
    let broadcasts = 0;
    vi.mocked(testHost.ipc.broadcast).mockImplementation((channel) => {
      if (channel === 'wechatBot:state-changed') broadcasts += 1;
    });
    try {
      await im.init();
      expect(im.getState().phase).toBe('connected');
      expect(await im.authorize()).toEqual({ started: true });
      await vi.waitFor(() => expect(firstAuth.waitAuthorization).toHaveBeenCalled());
      const beforeExpiry = broadcasts;
      expire.resolve();
      await vi.waitFor(() => expect(broadcasts).toBeGreaterThan(beforeExpiry));
      expect(im.getState().phase).toBe('waiting_confirmation');

      confirm.resolve({ token: 'new-token', botId: 'new-bot', userId: 'new-user', baseUrl: 'https://ilinkai.weixin.qq.com' });
      await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
      await vi.waitFor(() => expect(newLive.poll).toHaveBeenCalled());
      expect(active).not.toBe('epoch');

      expect(await im.authorize()).toEqual({ started: true });
      await vi.waitFor(() => expect(secondAuth.waitAuthorization).toHaveBeenCalled());
      im.cancelAuthorization();
      expect(im.getState().phase).toBe('connected');
      expect(im.getState().errorCode).toBeUndefined();
    } finally {
      await im.dispose();
    }
  });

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

  it.each([
    { companion: true, peer: 'owner' },
    { companion: true, peer: 'guest' },
    { companion: true, peer: '' },
    { companion: false, peer: 'owner' },
    { companion: false, peer: 'guest' },
    { companion: false, peer: '' },
    { companion: false, peer: '   ' },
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
      turnPermissionPolicy?: { confirmationSurface: string; autoReviewContext?: { requesterAuthority: string; source: string } };
      onInteractionStateChange?: (state: unknown) => void;
      requesterIsOwner?: boolean;
      messageOrigin?: { chat?: { kind: string }; sender?: { id: string; isOwner: boolean } };
      inheritCompanionOwnerPermissions?: boolean;
      groupHistoryAccess?: { access: string; lane: { chatId: string; threadId: string } };
      channelToolScope?: {
        channel: string;
        botId: string;
        laneUserId: string;
        chatId: string;
        chatKind: string;
        requesterIsOwner: boolean;
        companion: boolean;
        assertCurrent?: () => void;
      };
    }) => {
      void _input;
      return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
    });
    im.attachTurnRuntime({ runner: {
      companionBotIdFor: () => companion ? 'cindy' : undefined,
      dispatchAgentTurn,
    } } as never);
    await im.init();
    let capturedScope: { assertCurrent?: () => void } | undefined;
    try {
      await vi.waitFor(() => expect(dispatchAgentTurn).toHaveBeenCalledOnce());
      const input = dispatchAgentTurn.mock.calls[0]![0];
      expect(input.inheritCompanionOwnerPermissions).toBe(true);
      expect(input.requesterIsOwner).toBe(peer === 'owner');
      expect(input.messageOrigin).toEqual(
        companion ? { chat: { kind: 'direct' }, sender: { id: peer, isOwner: peer === 'owner' } } : undefined,
      );
      if (peer === 'owner') {
        expect(input.turnPermissionPolicy).toBeUndefined();
        expect(input.onInteractionStateChange).toEqual(expect.any(Function));
      } else {
        expect(input.turnPermissionPolicy?.confirmationSurface).toBe('channel');
        expect(input.turnPermissionPolicy?.autoReviewContext).toEqual({
          requesterAuthority: 'guest',
          source: 'direct',
        });
      }
      expect(input.groupHistoryAccess).toMatchObject({ access: 'lane', lane: { chatId: peer, threadId: '' } });
      if (peer.trim()) {
        expect(input.channelToolScope).toEqual({
          channel: 'wechat',
          botId: 'wechat-bot',
          laneUserId: peer,
          chatId: peer.trim(),
          chatKind: 'direct',
          requesterIsOwner: peer === 'owner',
          companion,
          assertCurrent: expect.any(Function),
        });
        capturedScope = input.channelToolScope;
        expect(() => capturedScope?.assertCurrent?.()).not.toThrow();
      } else {
        expect(input.channelToolScope).toBeUndefined();
      }
    } finally { await im.dispose(); }
    if (capturedScope) {
      expect(() => capturedScope?.assertCurrent?.()).toThrow('WECHAT_SCOPE_CHANGED');
    }
  });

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

  it('distinguishes agent-unsupported from permission-mode-unsupported pre-dispatch failures', () => {
    expect(__testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask')).toContain(
      '换成 Claude Code 或 Codex',
    );
    expect(__testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:auto')).not.toContain(
      '权限模式',
    );
    expect(
      __testing.wechatPreDispatchFailureText(
        'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:bypassPermissions',
      ),
    ).toContain('/permission');
    expect(
      __testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:acceptEdits'),
    ).toContain('/permission');
    expect(__testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask')).not.toContain(
      '/permission',
    );
    expect(
      __testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions'),
    ).toContain('权限模式');
    expect(__testing.wechatPreDispatchFailureText('TURN_PERMISSION_POLICY_UNSUPPORTED:ask')).toContain(
      '权限模式',
    );
    expect(__testing.wechatPreDispatchFailureText('unsupported_turn_permission')).toContain('权限模式');
    expect(__testing.wechatPreDispatchFailureText('missing_auth')).toContain('模型服务');
    expect(__testing.wechatPreDispatchFailureText('boom')).toContain('稍后重试');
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
    const activeTasks = new Map<
      string,
      { routeSessionId?: string; task: { sessionId: string } }
    >([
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
    expect(
      [...__testing.acceptedPollTaskIds({
        committed: false,
        reason: 'stale-cursor',
        activeBindingEpoch: 'binding-1',
        currentCursor: 'newer',
      })],
    ).toEqual([]);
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
    await __testing.stopActiveWechatTurns(
      { stopActiveTurn } as never,
      'bot-1',
      ['peer-1', 'peer-1', 'peer-2'],
    );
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

    expect(im.cancelTextInteraction('peer-1', 'request-stale', {
      kind: 'permission',
      behavior: 'deny',
      reason: 'stale_route',
    })).toBe(false);
    expect(im.cancelTextInteraction('peer-1', 'request-current', {
      kind: 'permission',
      behavior: 'deny',
      reason: 'interaction_route_released',
    })).toBe(true);
    await expect(pending).resolves.toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'interaction_route_released',
    });
  });

  it('投递失败时用稳定系统码收口，不把 Error.message 当成拒绝原因', async () => {
    const im = new WechatIM(deps());
    vi.spyOn(im, 'sendText').mockRejectedValue(new Error('socket hang up'));

    await expect(im.handleTextInteraction('peer-1', {
      kind: 'permission',
      requestId: 'request-send-failed',
      toolName: 'bash',
      input: { command: 'pnpm test' },
    })).resolves.toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'wechat_interaction_send_failed',
    });
  });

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
    expect(testHost.secrets.remove).toHaveBeenCalledWith(
      `wechat_credentials_${newBindingEpoch}`,
    );
    expect(createTransport).toHaveBeenCalledOnce();
    await im.dispose();
  });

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

  it('uses an existing session before preparing defaults for a new WeChat session', async () => {
    const { im, transport, db } = restoredConnection(() => 0);
    let receive!: (result: Awaited<ReturnType<WechatTransport['poll']>>) => void;
    vi.mocked(transport.poll).mockImplementationOnce(() => new Promise((resolve) => { receive = resolve; }));
    const existing = { id: 'existing-session' };
    const created = { id: 'new-session' };
    const findActiveSession = vi.fn(async (_bot: string, peer: string) => peer === 'existing-peer' ? existing : null);
    const prepareNewSession = vi.fn(async (_bot: string, peer: string) => {
      if (peer === 'existing-peer') throw new Error('New session has no available model');
      return created;
    });
    const createSession = vi.fn(async () => created);
    im.attachTurnRuntime({
      runner: {}, repo: { findActiveSession, prepareNewSession, createSession },
      config: {}, resetSessionToDefaults: vi.fn(),
    } as never);
    await im.init();
    try {
      receive({ cursor: 'next', messages: ['existing-peer', 'new-peer'].map((senderId) => ({
        senderId, messageId: senderId, text: 'hello', contextToken: 'context', media: [],
      })) });
      await vi.waitFor(() => expect(db.tx).toHaveBeenCalledWith('wechatCommitPollBatch', expect.objectContaining({
        nextCursor: 'next',
        messages: [
          expect.objectContaining({ peerId: 'existing-peer', sessionId: existing.id }),
          expect.objectContaining({ peerId: 'new-peer', sessionId: created.id }),
        ],
      })));
      expect(prepareNewSession).toHaveBeenCalledExactlyOnceWith('wechat-bot', 'new-peer');
      expect(createSession).toHaveBeenCalledExactlyOnceWith('wechat-bot', 'new-peer', undefined, created);
    } finally { await im.dispose(); }
  });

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

  it('does not resend text when attachment upload keeps failing and keeps subsequent same-session task queued', async () => {
    vi.useFakeTimers();
    const Database = (await import('better-sqlite3')).default;
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const { tx } = await import('../../../localDb/worker/opHandlers/tx');
    const sql = new Database(':memory:');
    const dir = await mkdtemp(join(tmpdir(), 'wechat-stuck-'));
    const attachmentPath = join(dir, 'report.txt');
    await writeFile(attachmentPath, 'synthetic attachment');
    let im: WechatIM | null = null;
    try {
      sql.pragma('foreign_keys = ON');
      sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL, status TEXT DEFAULT 'active', cleared_at INTEGER,
          list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
        CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
        CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
        CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
        INSERT INTO sessions(id) VALUES('session-1');`);
      sql.exec(
        readFileSync(
          path.resolve(process.cwd(), 'drizzle/0082_daffy_calypso.sql'),
          'utf8',
        ).replaceAll('--> statement-breakpoint', ''),
      );
      const db = fakeDb({
        query: vi.fn(async (q, params = []) => sql.prepare(q).all(...params)) as DbClient['query'],
        queryOne: vi.fn(async (q, params = []) => sql.prepare(q).get(...params)) as DbClient['queryOne'],
        exec: vi.fn(async (q, params = []) => sql.prepare(q).run(...params)) as DbClient['exec'],
        tx: vi.fn(async (name, args) => tx(sql, { name, args })) as DbClient['tx'],
      });
      const key = Buffer.alloc(32, 3);
      const now = 1_000;
      tx(sql, {
        name: 'wechatActivateBindingEpoch',
        args: { bindingEpoch: 'epoch', expectedActiveEpoch: null, initialCursor: '', now },
      });
      tx(sql, {
        name: 'wechatCommitPollBatch',
        args: {
          bindingEpoch: 'epoch',
          expectedCursor: '',
          nextCursor: 'cursor-1',
          now,
          messages: [
            {
              id: 'task-1',
              platformMessageId: 'msg-1',
              platformSeq: 1,
              peerId: 'owner',
              receivedAt: now,
              platformCreatedAt: now,
              expiresAt: now + 1_800_000,
              sessionId: 'session-1',
              conversationEpoch: 0,
              payloadJson: JSON.stringify({ text: 'first question', attachments: [], unsupportedMedia: [] }),
              context: encryptWechatContextToken('ctx-1', key, 'epoch', 'task-1'),
            },
            {
              id: 'task-2',
              platformMessageId: 'msg-2',
              platformSeq: 2,
              peerId: 'owner',
              receivedAt: now + 10,
              platformCreatedAt: now + 10,
              expiresAt: now + 1_800_010,
              sessionId: 'session-1',
              conversationEpoch: 0,
              payloadJson: JSON.stringify({ text: 'second question', attachments: [], unsupportedMedia: [] }),
              context: encryptWechatContextToken('ctx-2', key, 'epoch', 'task-2'),
            },
          ],
          mediaBlobs: [],
          mediaRefs: [],
          fileAttachments: [],
        },
      });
      const credentials = {
        bindingEpoch: 'epoch',
        botToken: 'synthetic-token',
        ilinkBotId: 'wechat-bot',
        userId: 'owner',
        baseUrl: 'https://ilinkai.weixin.qq.com',
        boundAt: now,
      };
      const transport = blockingLiveTransport();
      const sentTexts: Array<{ text: string; clientId: string }> = [];
      transport.sendMessage = vi.fn(async (input) => {
        sentTexts.push({ text: input.text, clientId: input.clientId });
        return { clientId: input.clientId };
      });
      transport.uploadMedia = vi.fn(async () => {
        throw new WechatIlinkError('PROTOCOL_ERROR', 'iLink rejected the media upload request.', true);
      });
      transport.sendMedia = vi.fn(async ({ clientId }) => ({ clientId }));
      im = new WechatIM(
        deps({
          host: host({
            secretRead: (name) =>
              name === 'wechat_data_key_v1'
                ? key.toString('base64')
                : name === 'wechat_credentials_epoch'
                  ? JSON.stringify(credentials)
                  : null,
          }),
          getDbClient: () => db,
          createTransport: () => transport,
          now: () => now,
        }),
      );
      const dispatchedTaskIds: string[] = [];
      im.attachTurnRuntime({
        publishExpiry: vi.fn(),
        repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
        runner: {
          stopActiveTurn: vi.fn(),
          dispatchAgentTurn: vi.fn(async (args: { userMessageId: string; beforeProviderStart(): Promise<void> }) => {
            await args.beforeProviderStart();
            dispatchedTaskIds.push(args.userMessageId);
            await im!.commitFinal({
              userId: 'owner',
              terminal: 'done',
              text: 'first reply',
              mediaAbsPaths: [attachmentPath],
            });
            return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
          }),
        },
      } as never);
      await im.init();
      await vi.waitFor(() => expect(transport.uploadMedia).toHaveBeenCalledTimes(3), { timeout: 4000 });
      await vi.advanceTimersByTimeAsync(1_000);
      const firstReplySends = sentTexts.filter((item) => item.text === 'first reply');
      expect(firstReplySends).toHaveLength(1);
      expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-1'").pluck().get()).toBe('delivery_pending');
      expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-2'").pluck().get()).toBe('pending');
      expect(dispatchedTaskIds).toEqual(['task-1']);
    } finally {
      await im?.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('keeps attachment behind text during text retry backoff until text succeeds', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-order-'));
    const file1 = join(dir, 'first.txt');
    await writeFile(file1, 'first file');
    const { sql, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    const order: string[] = [];
    let failText = true;
    transport.sendMessage = vi.fn(async (input) => {
      if (failText) throw new WechatIlinkError('NETWORK_ERROR', 'offline', true);
      order.push('text:' + input.text);
      return { clientId: input.clientId };
    });
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async (req) => {
      order.push('upload:' + req.fileName);
      return { fileName: req.fileName, ref: { kind: 'file' } };
    });
    transport.sendMedia = vi.fn(async ({ clientId, uploaded }) => {
      order.push('media:' + uploaded.fileName);
      return { clientId };
    });
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({ userId: 'owner', terminal: 'done', text: 'ordered text', mediaAbsPaths: [file1] });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    try {
      await im.init();
      await vi.waitFor(() => expect(transport.sendMessage).toHaveBeenCalledTimes(3));
      setNow(getNow() + 2_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(transport.uploadMedia).not.toHaveBeenCalled();
      expect(transport.sendMedia).not.toHaveBeenCalled();
      failText = false;
      setNow(getNow() + 40_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-1'").pluck().get()).toBe('completed'));
      expect(order).toEqual(['text:ordered text', 'upload:first.txt', 'media:first.txt']);
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('delivers all text chunks before permanent attachment failure terminates the task', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-multi-text-'));
    const missingFile = join(dir, 'missing.txt');
    const { sql, transport, im } = await setupSplitOutboxScenario(1_000);
    const sentTexts: string[] = [];
    transport.sendMessage = vi.fn(async (input) => {
      sentTexts.push(input.text);
      return { clientId: input.clientId };
    });
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async () => ({ fileName: 'missing.txt', ref: { kind: 'file' } }));
    transport.sendMedia = vi.fn(async ({ clientId }) => ({ clientId }));
    const longText = 'A'.repeat(3500) + ' ' + 'B'.repeat(500);
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({ userId: 'owner', terminal: 'done', text: longText, mediaAbsPaths: [missingFile] });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    try {
      await im.init();
      await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-1'").pluck().get()).toBe('failed_terminal'));
      expect(sentTexts.length).toBeGreaterThanOrEqual(2);
      expect(sentTexts.join('')).toBe(longText);
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not resend the first delivered attachment when the second attachment retries', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-two-files-'));
    const file1 = join(dir, 'first.txt');
    const file2 = join(dir, 'second.txt');
    await writeFile(file1, 'first file');
    await writeFile(file2, 'second file');
    const { sql, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    const sentTexts: string[] = [];
    const sentFiles: string[] = [];
    let secondFileFailures = 3;
    transport.sendMessage = vi.fn(async (input) => {
      sentTexts.push(input.text);
      return { clientId: input.clientId };
    });
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async (req) => {
      if (req.fileName === 'second.txt' && secondFileFailures > 0) {
        secondFileFailures -= 1;
        throw new WechatIlinkError('PROTOCOL_ERROR', 'retry second', true);
      }
      return { fileName: req.fileName, ref: { kind: 'file' } };
    });
    transport.sendMedia = vi.fn(async ({ clientId, uploaded }) => {
      sentFiles.push(uploaded.fileName);
      return { clientId };
    });
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({ userId: 'owner', terminal: 'done', text: 'two files', mediaAbsPaths: [file1, file2] });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    try {
      await im.init();
      await vi.waitFor(() => expect(transport.uploadMedia).toHaveBeenCalledTimes(4));
      setNow(getNow() + 60_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-1'").pluck().get()).toBe('completed'));
      expect(sentTexts).toEqual(['two files']);
      expect(sentFiles).toEqual(['first.txt', 'second.txt']);
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('creates attachment-only outbox rows without a blank text row', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-media-only-'));
    const file1 = join(dir, 'first.txt');
    const file2 = join(dir, 'second.txt');
    await writeFile(file1, 'first file');
    await writeFile(file2, 'second file');
    const { sql, transport, im } = await setupSplitOutboxScenario(1_000);
    transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async (req) => ({ fileName: req.fileName, ref: { kind: 'file' } }));
    transport.sendMedia = vi.fn(async ({ clientId }) => ({ clientId }));
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({ userId: 'owner', terminal: 'done', text: '', mediaAbsPaths: [file1, file2] });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    try {
      await im.init();
      await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-1'").pluck().get()).toBe('completed'));
      expect(transport.sendMessage).not.toHaveBeenCalled();
      expect(transport.sendMedia).toHaveBeenCalledTimes(2);
      const rows = sql.prepare("SELECT text, media_json AS mediaJson FROM wechat_outbox WHERE task_id = 'task-1' ORDER BY chunk_index").all() as Array<{ text: string; mediaJson: string }>;
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.text === '' && JSON.parse(row.mediaJson).length === 1)).toBe(true);
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not repeat delayed reply notices across retry rounds when an attachment keeps failing upload', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-delayed-notice-'));
    const file1 = join(dir, 'first.txt');
    await writeFile(file1, 'first file');
    const { sql, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    const noticeTexts: string[] = [];
    transport.sendMessage = vi.fn(async (input) => {
      noticeTexts.push(input.text);
      return { clientId: input.clientId };
    });
    transport.uploadMedia = vi.fn(async () => {
      throw new WechatIlinkError('PROTOCOL_ERROR', 'persistent upload failure', true);
    });
    transport.sendMedia = vi.fn(async ({ clientId }) => ({ clientId }));
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({ userId: 'owner', terminal: 'done', text: 'early text', mediaAbsPaths: [file1] });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    try {
      await im.init();
      await vi.waitFor(() => expect(transport.uploadMedia).toHaveBeenCalledTimes(3));
      setNow(getNow() + 31 * 60_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(transport.uploadMedia).toHaveBeenCalledTimes(6));
      setNow(getNow() + 3 * 60_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(transport.uploadMedia).toHaveBeenCalledTimes(9));
      setNow(getNow() + 31 * 60_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(transport.uploadMedia).toHaveBeenCalledTimes(12));
      const delayedNotices = noticeTexts.filter((text) => text !== 'early text');
      expect(delayedNotices.length).toBeLessThanOrEqual(1);
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it.each(['stays connected', 'reconnects'])('finishes a reply once the database accepts its delivery results again (%s)', async (connection) => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-unsaved-'));
    const file = join(dir, 'first.txt');
    await writeFile(file, 'first file');
    const { sql, db, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    const save = vi.mocked(db.tx).getMockImplementation()!;
    let locked = true;
    let refused = 0;
    vi.mocked(db.tx).mockImplementation((async (name: string, args: never) => {
      if (locked && ['wechatMarkOutboxDelivered', 'wechatRecordOutboxFailure'].includes(name)) {
        refused += 1;
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      }
      return save(name as never, args);
    }) as DbClient['tx']);
    transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async (req) => ({ fileName: req.fileName, ref: { kind: 'file' } }));
    transport.sendMedia = vi.fn(async ({ clientId }) => ({ clientId }));
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({ userId: 'owner', terminal: 'done', text: 'reply', mediaAbsPaths: [file] });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    const wait = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) {
        setNow(getNow() + 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
    };
    try {
      await im.init();
      await vi.waitFor(() => expect(transport.sendMedia).toHaveBeenCalledOnce());
      await wait(60);
      expect(transport.sendMessage).toHaveBeenCalledOnce();
      expect(transport.sendMedia).toHaveBeenCalledOnce();
      expect(refused).toBeLessThanOrEqual(30);
      if (connection === 'reconnects') {
        await im.setCompatibilityDisabled(true);
        locked = false;
        vi.mocked(db.tx).mockClear();
        await wait(10);
        expect(db.tx).not.toHaveBeenCalled();
        await im.setCompatibilityDisabled(false);
      }
      locked = false;
      await wait(10);
      await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-1'").pluck().get()).toBe('completed'), { timeout: 4_000 });
      expect(transport.sendMessage).toHaveBeenCalledTimes(connection === 'reconnects' ? 2 : 1);
      expect(transport.sendMedia).toHaveBeenCalledTimes(connection === 'reconnects' ? 2 : 1);
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it.each(['removed', 'replaced'])('forgets unsaved delivery results once the binding is %s', async (change) => {
    vi.useFakeTimers();
    const { sql, db, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    const results = ['wechatMarkOutboxDelivered', 'wechatRecordOutboxFailure'];
    const save = vi.mocked(db.tx).getMockImplementation()!;
    let locked = true;
    vi.mocked(db.tx).mockImplementation((async (name: string, args: never) => {
      if (locked && results.includes(name)) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return save(name as never, args);
    }) as DbClient['tx']);
    transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({ userId: 'owner', terminal: 'done', text: 'reply' });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    try {
      await im.init();
      await vi.waitFor(() => expect(transport.sendMessage).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(10);
      if (change === 'removed') await im.unbind();
      else {
        const authorization = authorizationTransportReturning({ token: 'new-token', botId: 'new-bot', userId: 'owner', baseUrl: 'https://ilinkai.weixin.qq.com' });
        transport.beginAuthorization = authorization.beginAuthorization;
        transport.waitAuthorization = authorization.waitAuthorization;
        await im.authorize();
        await vi.waitFor(() => expect(sql.prepare('SELECT binding_epoch FROM wechat_sync_state WHERE is_active = 1').pluck().get()).not.toBe('epoch'));
        await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
      }
      locked = false;
      vi.mocked(db.tx).mockClear();
      for (let second = 0; second < 20; second += 1) {
        setNow(getNow() + 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(vi.mocked(db.tx).mock.calls.filter(([name]) => results.includes(name))).toEqual([]);
      expect(sql.prepare("SELECT COUNT(*) FROM wechat_outbox WHERE status = 'delivered'").pluck().get()).toBe(0);
      expect(transport.sendMessage).toHaveBeenCalledOnce();
    } finally {
      await im.dispose();
      sql.close();
      vi.useRealTimers();
    }
  });

  it.each(['the reset', 'every write'])('resumes an interrupted reply after a reconnect while the database refuses %s', async (refused) => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-reset-'));
    const file = join(dir, 'first.txt');
    await writeFile(file, 'first file');
    const { sql, db, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    sql.exec('DELETE FROM wechat_inbox');
    addWaitingReply(sql, 'interrupted', ['reply', file]);
    const runTx = vi.mocked(db.tx).getMockImplementation()!;
    const runExec = vi.mocked(db.exec).getMockImplementation()!;
    const busy = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    let locked = true;
    let resets = 0;
    vi.mocked(db.tx).mockImplementation((async (name: string, args: never) => {
      if (locked && (refused === 'every write' || name === 'wechatRecordOutboxFailure')) throw busy();
      return runTx(name as never, args);
    }) as DbClient['tx']);
    vi.mocked(db.exec).mockImplementation((async (query: string, params: never, epoch: never) => {
      const reset = query.includes("SET status = 'pending'");
      if (reset) resets += 1;
      if (locked && reset) throw busy();
      return runExec(query, params, epoch);
    }) as DbClient['exec']);
    const sent: string[] = [];
    transport.sendMessage = vi.fn(async ({ text, clientId }, signal) => {
      if (vi.mocked(transport.sendMessage).mock.calls.length === 1) {
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
      }
      sent.push(text);
      return { clientId };
    });
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async (req) => ({ fileName: req.fileName, ref: { kind: 'file' } }));
    transport.sendMedia = vi.fn(async ({ clientId }) => { sent.push('file'); return { clientId }; });
    const wait = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) {
        setNow(getNow() + 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
    };
    const statuses = () => sql.prepare('SELECT status FROM wechat_outbox ORDER BY task_id, chunk_index').pluck().all();
    try {
      locked = false;
      await im.init();
      await vi.waitFor(() => expect(transport.sendMessage).toHaveBeenCalledOnce());
      locked = true;
      await im.setCompatibilityDisabled(true);
      expect(statuses()).toEqual(['sending', 'pending']);
      addWaitingReply(sql, 'waiting', ['other reply']);
      vi.mocked(transport.poll).mockClear();
      resets = 0;

      await im.setCompatibilityDisabled(false);
      await wait(12);
      expect(sent).toEqual([]);
      expect(statuses()).toEqual(['sending', 'pending', 'pending']);
      expect(resets).toBeLessThanOrEqual(3);
      expect(transport.poll).toHaveBeenCalled();

      locked = false;
      await vi.waitFor(async () => {
        await wait(1);
        expect(statuses()).toEqual(['delivered', 'delivered', 'delivered']);
      }, { timeout: 4_000 });
      expect([...sent].sort()).toEqual(['file', 'other reply', 'reply']);
      expect(sent.indexOf('reply')).toBeLessThan(sent.indexOf('file'));
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('stops saving the remaining delivery results once the connection stops', async () => {
    vi.useFakeTimers();
    const { sql, db, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    sql.exec('DELETE FROM wechat_inbox');
    addWaitingReply(sql, 'first', ['first reply']);
    addWaitingReply(sql, 'second', ['second reply']);
    const runTx = vi.mocked(db.tx).getMockImplementation()!;
    let locked = true;
    const saved: string[] = [];
    let stopped: Promise<void> | undefined;
    vi.mocked(db.tx).mockImplementation((async (name: string, args: { outboxId: string }) => {
      if (name === 'wechatMarkOutboxDelivered') {
        if (locked) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        saved.push(args.outboxId);
        stopped ??= im.setCompatibilityDisabled(true);
      }
      return runTx(name as never, args as never);
    }) as DbClient['tx']);
    transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
    try {
      await im.init();
      await vi.waitFor(() => expect(transport.sendMessage).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(10);
      locked = false;
      for (let second = 0; second < 10 && !stopped; second += 1) {
        setNow(getNow() + 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await stopped;
      expect(saved).toEqual(['first-0']);
      expect(transport.sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      await im.dispose();
      sql.close();
      vi.useRealTimers();
    }
  });

  it('saves delivery results only to the original binding after sign-in expires and another account signs in', async () => {
    vi.useFakeTimers();
    const { sql, db, transport, im, setNow, getNow } = await setupSplitOutboxScenario(1_000);
    sql.exec('DELETE FROM wechat_inbox');
    addWaitingReply(sql, 'first', ['first reply']);
    addWaitingReply(sql, 'second', ['second reply']);
    const runTx = vi.mocked(db.tx).getMockImplementation()!;
    const results = ['wechatMarkOutboxDelivered', 'wechatRecordOutboxFailure'];
    let locked = true;
    vi.mocked(db.tx).mockImplementation((async (name: string, args: never) => {
      if (locked && results.includes(name)) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return runTx(name as never, args);
    }) as DbClient['tx']);
    transport.sendMessage = vi.fn(async ({ text, clientId }) => {
      if (text === 'second reply') throw new WechatIlinkError('AUTH_EXPIRED', 'expired', false);
      return { clientId };
    });
    const wait = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) {
        setNow(getNow() + 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
    };
    try {
      await im.init();
      await vi.waitFor(() => expect(im.getState().phase).toBe('needs_reauth'));
      locked = false;
      vi.mocked(db.tx).mockClear();
      await wait(10);
      expect(sql.prepare('SELECT status FROM wechat_outbox ORDER BY id').pluck().all()).toEqual(['delivered', 'failed_terminal']);
      const saves = vi.mocked(db.tx).mock.calls.filter(([name]) => results.includes(name));
      expect(saves.map(([, args]) => (args as unknown as { bindingEpoch: string }).bindingEpoch)).toEqual(['epoch', 'epoch']);

      const authorization = authorizationTransportReturning({ token: 'new-token', botId: 'new-bot', userId: 'other-owner', baseUrl: 'https://ilinkai.weixin.qq.com' });
      transport.beginAuthorization = authorization.beginAuthorization;
      transport.waitAuthorization = authorization.waitAuthorization;
      vi.mocked(db.tx).mockClear();
      await im.authorize();
      await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
      await wait(20);
      expect(vi.mocked(db.tx).mock.calls.filter(([name]) => results.includes(name))).toEqual([]);
      expect(sql.prepare('SELECT COUNT(*) FROM wechat_outbox').pluck().get()).toBe(0);
      expect(transport.sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      await im.dispose();
      sql.close();
      vi.useRealTimers();
    }
  });

  it('attaches overflow media to the last text chunk when text chunks plus attachments exceed 100 rows', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'wechat-split-100-cap-'));
    const file1 = join(dir, 'first.txt');
    const file2 = join(dir, 'second.txt');
    await writeFile(file1, 'first file');
    await writeFile(file2, 'second file');
    const { sql, transport, im } = await setupSplitOutboxScenario(1_000);
    transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
    transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async (req) => ({ fileName: req.fileName, ref: { kind: 'file' } }));
    transport.sendMedia = vi.fn(async ({ clientId }) => ({ clientId }));
    const maxChunksText = Array.from({ length: 98 }, (_, i) => String(i % 10).repeat(3492)).join('');
    im.attachTurnRuntime({
      publishExpiry: vi.fn(),
      repo: { findActiveSession: () => ({ id: 'session-1' }), prepareNewSession: vi.fn() },
      runner: {
        stopActiveTurn: vi.fn(),
        dispatchAgentTurn: vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
          await args.beforeProviderStart();
          await im.commitFinal({
            userId: 'owner',
            terminal: 'done',
            text: maxChunksText,
            mediaAbsPaths: [file1, file2, file1, file2],
          });
          return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
        }),
      },
    } as never);
    try {
      await im.init();
      await vi.waitFor(() => expect(sql.prepare("SELECT COUNT(*) FROM wechat_outbox WHERE task_id = 'task-1'").pluck().get()).toBe(100));
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id = 'task-1'").pluck().get()).toBe('completed');
      }, { timeout: 4_000 });
      const rows = sql.prepare("SELECT chunk_index AS chunkIndex, text, media_json AS mediaJson FROM wechat_outbox WHERE task_id = 'task-1' ORDER BY chunk_index").all() as Array<{ chunkIndex: number; text: string; mediaJson: string }>;
      expect(rows).toHaveLength(100);
      const allMedia = rows.flatMap((row) => JSON.parse(row.mediaJson) as Array<{ absPath: string }>);
      expect(allMedia.map((item) => item.absPath)).toEqual([file1, file2, file1, file2]);
      const lastTextRow = [...rows].reverse().find((row) => row.text.length > 0)!;
      expect(JSON.parse(lastTextRow.mediaJson)).toHaveLength(2);
    } finally {
      await im.dispose();
      sql.close();
      await rm(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});

function addWaitingReply(sql: import('better-sqlite3').Database, id: string, items: string[]) {
  const context = encryptWechatContextToken('ctx', Buffer.alloc(32, 3), 'epoch', id);
  sql.prepare('INSERT INTO sessions(id) VALUES(?)').run(`session-${id}`);
  sql.prepare(`INSERT INTO wechat_inbox(id, binding_epoch, platform_message_id, platform_seq, peer_id, received_at, platform_created_at,
      expires_at, status, session_id, conversation_epoch, payload_json, context_nonce, context_ciphertext, context_tag)
    VALUES(?, 'epoch', ?, 1, 'owner', 1000, 1000, 1801000, 'delivery_pending', ?, 0, '{"text":"question"}', ?, ?, ?)`)
    .run(id, id, `session-${id}`, context.nonce, context.ciphertext, context.tag);
  items.forEach((item, index) => {
    const media = index > 0 ? [{ absPath: item, clientId: `${id}-media` }] : [];
    sql.prepare(`INSERT INTO wechat_outbox(id, binding_epoch, task_id, client_id, kind, chunk_index, text, media_json, status, attempts, next_retry_at, created_at)
      VALUES(?, 'epoch', ?, ?, 'final', ?, ?, ?, 'pending', 0, 1000, 1000)`)
      .run(`${id}-${index}`, id, `${id}-client-${index}`, index, media.length ? '' : item, JSON.stringify(media));
  });
}

async function setupSplitOutboxScenario(initialNow = 1_000) {
  const Database = (await import('better-sqlite3')).default;
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const { tx } = await import('../../../localDb/worker/opHandlers/tx');
  const sql = new Database(':memory:');
  sql.pragma('foreign_keys = ON');
  sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL, status TEXT DEFAULT 'active', cleared_at INTEGER,
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    INSERT INTO sessions(id) VALUES('session-1');`);
  sql.exec(
    readFileSync(
      path.resolve(process.cwd(), 'drizzle/0082_daffy_calypso.sql'),
      'utf8',
    ).replaceAll('--> statement-breakpoint', ''),
  );
  const db = fakeDb({
    query: vi.fn(async (q, params = []) => sql.prepare(q).all(...params)) as DbClient['query'],
    queryOne: vi.fn(async (q, params = []) => sql.prepare(q).get(...params)) as DbClient['queryOne'],
    exec: vi.fn(async (q, params = []) => sql.prepare(q).run(...params)) as DbClient['exec'],
    tx: vi.fn(async (name, args) => tx(sql, { name, args })) as DbClient['tx'],
  });
  const key = Buffer.alloc(32, 3);
  let now = initialNow;
  tx(sql, {
    name: 'wechatActivateBindingEpoch',
    args: { bindingEpoch: 'epoch', expectedActiveEpoch: null, initialCursor: '', now },
  });
  tx(sql, {
    name: 'wechatCommitPollBatch',
    args: {
      bindingEpoch: 'epoch',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      now,
      messages: [{
        id: 'task-1',
        platformMessageId: 'msg-1',
        platformSeq: 1,
        peerId: 'owner',
        receivedAt: now,
        platformCreatedAt: now,
        expiresAt: now + 1_800_000,
        sessionId: 'session-1',
        conversationEpoch: 0,
        payloadJson: JSON.stringify({ text: 'question', attachments: [], unsupportedMedia: [] }),
        context: encryptWechatContextToken('ctx-1', key, 'epoch', 'task-1'),
      }],
      mediaBlobs: [],
      mediaRefs: [],
      fileAttachments: [],
    },
  });
  const credentials = {
    bindingEpoch: 'epoch',
    botToken: 'synthetic-token',
    ilinkBotId: 'wechat-bot',
    userId: 'owner',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    boundAt: now,
  };
  const transport = blockingLiveTransport();
  const im = new WechatIM(
    deps({
      host: host({
        secretRead: (name) =>
          name === 'wechat_data_key_v1'
            ? key.toString('base64')
            : name === 'wechat_credentials_epoch'
              ? JSON.stringify(credentials)
              : null,
      }),
      getDbClient: () => db,
      createTransport: () => transport,
      now: () => now,
    }),
  );
  return { sql, db, transport, im, setNow: (value: number) => { now = value; }, getNow: () => now };
}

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
