import { movieFixture } from '../../__tests__/movieFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IMCardActionEvent, IMHost, IMMessageEvent } from '../../types.js';
import { TelegramApiError, type TelegramApiClient, type TgMessage, type TgUpdate } from '../api.js';
import { decodeMessageId, encodeCallbackData, encodeMessageId } from '../codec.js';
import { TelegramIM, type TelegramBehaviorConfig, type TelegramGroupWindowEntry } from '../index.js';
import { stripTelegramHtmlTags } from '../markdown.js';
import { PROCESSING_REACTION_POOL } from '../reactionPool.js';
import { setTransportTextResolver } from '../../transportText.js';

const BOT = { id: 999, is_bot: true, first_name: 'Cindy', username: 'my_cindy_bot' };
const OWNER_ID = '111';

interface FakeApi extends TelegramApiClient {
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  pushUpdates(updates: TgUpdate[]): void;
  failNextGetUpdates(err: Error): void;
  failNextCall(method: string, err: Error): void;
}

function createFakeApi(opts: { getMeError?: Error; webhookUrl?: string; retainUntilOffset?: boolean } = {}): FakeApi {
  const pending: TgUpdate[][] = [];
  let unconfirmed: TgUpdate[] = [];
  let waiter: ((u: TgUpdate[]) => void) | null = null;
  let nextFailure: Error | null = null;
  let nextCallFailure: { method: string; err: Error } | null = null;
  let sentSeq = 1000;

  const api: FakeApi = {
    calls: [],
    pushUpdates(updates) {
      if (opts.retainUntilOffset) unconfirmed.push(...updates);
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(updates);
      } else if (!opts.retainUntilOffset) {
        pending.push(updates);
      }
    },
    failNextGetUpdates(err) {
      nextFailure = err;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w([]);
      }
    },
    failNextCall(method, err) {
      nextCallFailure = { method, err };
    },
    fileUrl: (p) => `https://files.local/${p}`,
    async callForm(method, form) {
      api.calls.push({ method, params: Object.fromEntries(form.entries()) });
      if (nextCallFailure?.method === method) {
        const { err } = nextCallFailure;
        nextCallFailure = null;
        throw err;
      }
      sentSeq += 1;
      return { message_id: sentSeq, chat: { id: -100, type: 'supergroup' }, date: 1 } as never;
    },
    async call(method, params = {}, signal) {
      api.calls.push({ method, params });
      if (nextCallFailure?.method === method) {
        const { err } = nextCallFailure;
        nextCallFailure = null;
        throw err;
      }
      if (method === 'getMe') {
        if (opts.getMeError) throw opts.getMeError;
        return BOT as never;
      }
      if (method === 'getWebhookInfo') return { url: opts.webhookUrl ?? '' } as never;
      if (method === 'getUpdates') {
        if (nextFailure) {
          const err = nextFailure;
          nextFailure = null;
          throw err;
        }
        if (opts.retainUntilOffset) {
          unconfirmed = unconfirmed.filter(update => update.update_id >= Number(params.offset));
          if (unconfirmed.length) return unconfirmed.slice(0, 100) as never;
        }
        const batch = pending.shift();
        if (batch) return batch as never;
        return new Promise((resolve, reject) => {
          waiter = (u) => {
            if (nextFailure) {
              const err = nextFailure;
              nextFailure = null;
              reject(err);
              return;
            }
            resolve(u as never);
          };
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (
        method === 'sendMessage' ||
        method === 'sendRichMessage' ||
        /^send(Photo|Document|Video|Audio|Voice|Animation|Sticker|VideoNote|Poll|Location|Contact|Dice)$/.test(method)
      ) {
        sentSeq += 1;
        return {
          message_id: sentSeq,
          chat: { id: Number(params.chat_id), type: Number(params.chat_id) < 0 ? 'supergroup' : 'private' },
          date: 1,
        } as never;
      }
      return {} as never;
    },
  };
  return api;
}

function createHost(tmpDir: string): { host: IMHost; broadcasts: unknown[]; secrets: Map<string, string>; handlers: Map<string, (p?: unknown) => Promise<unknown> | unknown> } {
  const secrets = new Map<string, string>([['telegram-group-admission-v1', JSON.stringify({
    identity: '999:111', groups: { '-100200': { status: 'approved', token: 'fixture', title: 'Ops' } },
  })]]);
  const broadcasts: unknown[] = [];
  const handlers = new Map<string, (p?: unknown) => Promise<unknown> | unknown>();
  const host: IMHost = {
    secrets: {
      write: (name, value) => (secrets.set(name, value), true),
      read: (name) => secrets.get(name) ?? null,
      readResult: (name) =>
        secrets.has(name)
          ? { kind: 'value', value: secrets.get(name)! }
          : { kind: 'missing' },
      remove: (name) => void secrets.delete(name),
      isAvailable: () => true,
    },
    ipc: {
      throwIpcError: (code, message) => {
        const error = Object.assign(new Error(`[${code}] ${message}`), { code });
        throw error;
      },
      handle: (channel, handler) => void handlers.set(channel, handler),
      broadcast: (_channel, payload) => void broadcasts.push(payload),
    },
    paths: { feishuMediaDir: tmpDir, telegramMediaDir: tmpDir },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
  return { host, broadcasts, secrets, handlers };
}

function stubImageStore(host: IMHost) {
  const cacheImage = vi.fn(async ({ token }: { token: string }) => ({
    absPath: `/blobs/${token}.jpg`,
    url: `cindy-media://blobs/${token}.jpg`,
  }));
  host.media = {
    cacheImage,
    getCachedImage: async () => null,
    resolveMediaUrl: () => null,
  };
  return { cacheImage };
}

function nowSec(ageSec = 0): number {
  return Math.floor(Date.now() / 1_000) - ageSec;
}

function privateMessage(text: string, fromId: number, messageId = 1, ageSec = 0): TgUpdate {
  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      from: { id: fromId, is_bot: false, first_name: 'U' },
      chat: { id: fromId, type: 'private' },
      date: nowSec(ageSec),
      text,
    },
  };
}

function groupMessage(args: {
  text: string;
  fromId: number;
  messageId: number;
  mentionBot?: boolean;
  threadId?: number;
  hasProtectedContent?: boolean;
  ageSec?: number;
}): TgUpdate {
  const text = args.mentionBot ? `@${BOT.username} ${args.text}` : args.text;
  return {
    update_id: args.messageId,
    message: {
      message_id: args.messageId,
      from: { id: args.fromId, is_bot: false, first_name: 'U' },
      chat: { id: -100200, type: 'supergroup', title: 'Ops' },
      date: nowSec(args.ageSec),
      text,
      ...(args.hasProtectedContent ? { has_protected_content: true } : {}),
      ...(args.mentionBot
        ? { entities: [{ type: 'mention', offset: 0, length: BOT.username.length + 1 }] }
        : {}),
      ...(args.threadId !== undefined
        ? { message_thread_id: args.threadId, is_topic_message: true }
        : {}),
    },
  };
}

let tmpDir: string;
let api: FakeApi;
let im: TelegramIM;
let ctx: ReturnType<typeof createHost>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-im-test-'));
  api = createFakeApi();
  ctx = createHost(tmpDir);
  im = new TelegramIM(ctx.host, { apiFactory: () => api });
  im.registerIpc();
});

afterEach(async () => {
  await im.dispose();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function connect(): Promise<void> {
  const handler = ctx.handlers.get('telegramBot:set-config')!;
  await handler({ token: '999:secret-token-abcdefghijk', ownerUserId: OWNER_ID });
}

describe('Telegram media acknowledgement', () => {
  function media(id: number, forwarded = false): TgUpdate {
    const update = privateMessage('', 111, id);
    const message = update.message!;
    delete message.text;
    message.photo = [{ file_id: 'f' + id, file_unique_id: 'u' + id, width: 10, height: 10 }];
    if (forwarded) {
      message.forward_origin = {
        type: 'channel', date: nowSec(), chat: { id: -100888, type: 'channel', title: 'Daily' }, message_id: id,
      };
    } else message.media_group_id = 'series';
    return update;
  }

  function server(client: FakeApi, pending: TgUpdate[], botId = BOT.id) {
    const offsets: number[] = [];
    const call = client.call.bind(client);
    client.call = (async (method, params = {}, signal) => {
      if (method === 'getMe') return { ...BOT, id: botId };
      if (method !== 'getUpdates') return call(method, params, signal);
      const offset = Number(params.offset);
      offsets.push(offset);
      while (pending.length && pending[0]!.update_id < offset) pending.shift();
      if (pending.length && offsets.length <= 40) return pending.slice(0, 100);
      return call(method, params, signal);
    }) as typeof client.call;
    return offsets;
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['online', 'restart', 'forward'])('retains media until flush and acknowledges it once: %s', async kind => {
    const pending = [media(51, kind === 'forward')];
    const offsets = server(api, pending);
    const events: IMMessageEvent[] = [];
    im.onMessage(e => events.push(e));
    await connect();
    await vi.advanceTimersByTimeAsync(150);
    expect(pending).toHaveLength(1);
    expect(offsets.length).toBeLessThanOrEqual(5);
    pending.push(media(52, kind === 'forward'));
    await vi.advanceTimersByTimeAsync(250);
    expect(pending).toHaveLength(2);
    expect(events).toHaveLength(0);
    if (kind !== 'online') {
      await im.dispose();
      api = createFakeApi();
      server(api, pending);
      im = new TelegramIM(ctx.host, { apiFactory: () => api });
      im.onMessage(e => events.push(e));
      await im.init();
    }
    await vi.advanceTimersByTimeAsync(1800);
    expect(events).toHaveLength(1);
    expect(events[0]!.attachments.length + events[0]!.unsupported.length).toBe(2);
    expect(pending).toHaveLength(0);
    expect(ctx.secrets.get('telegram-updates-offset')).toBe('999:53');
    await im.dispose();
    api = createFakeApi();
    const resumed = server(api, pending);
    im = new TelegramIM(ctx.host, { apiFactory: () => api });
    await im.init();
    expect(resumed[0]).toBe(53);
  });

  it('dispatches another chat while an album is pending and isolates the next bot', async () => {
    const pending = [media(61)];
    server(api, pending);
    stubImageStore(ctx.host);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const call = api.call.bind(api);
    const downloading = vi.fn();
    api.call = (async (method, params, signal) => {
      if (method === 'getFile') {
        downloading();
        await gate;
      }
      return call(method, params, signal);
    }) as typeof api.call;
    const events: IMMessageEvent[] = [];
    im.onMessage(e => events.push(e));
    await connect();
    await vi.advanceTimersByTimeAsync(1200);
    expect(downloading).toHaveBeenCalledOnce();
    pending.push(groupMessage({ text: 'other', fromId: 111, mentionBot: true, messageId: 62 }));
    await vi.advanceTimersByTimeAsync(350);
    expect(events.map(e => e.text)).toEqual(['other']);
    expect(pending).toHaveLength(2);
    api = createFakeApi();
    const offsets = server(api, [privateMessage('new', 111, 3)], 888);
    await im.setConfig({ token: '888:another-token-abcdefghijk', ownerUserId: OWNER_ID });
    release();
    await vi.advanceTimersByTimeAsync(2000);
    expect(offsets[0]).toBe(0);
    expect(ctx.secrets.get('telegram-updates-offset')).toBe('888:4');
    expect(events.map(e => e.text)).toEqual(['other', 'new']);
    expect(pending).toHaveLength(2);
  });
});

describe('TelegramIM', () => {
  it('rejects a bot with an existing webhook instead of polling forever', async () => {
    api = createFakeApi({ webhookUrl: 'https://example.invalid/telegram-hook' });
    im = new TelegramIM(ctx.host, { apiFactory: () => api });
    await expect(im.setConfig({ token: '999:secret-token-abcdefghijk', ownerUserId: OWNER_ID })).resolves.toMatchObject({
      status: { kind: 'error' },
    });
    expect(im.getStatus()).toMatchObject({ kind: 'error' });
    expect(api.calls.map(call => call.method)).toContain('getWebhookInfo');
    expect(api.calls.map(call => call.method)).not.toContain('deleteWebhook');
  });
  it('reads a persisted image locator without needing the recent in-memory media pool', async () => {
    await im.init();
    await connect();
    const original = api.call.bind(api);
    api.call = async (method, params, signal) =>
      method === 'getFile'
        ? ({ file_path: 'photos/saved.jpg', file_size: 3 } as never)
        : original(method, params, signal);
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal('fetch', fetcher);
    try {
      expect(await im.readGroupHistoryImage('saved-file')).toEqual(Buffer.from([1, 2, 3]));
      expect(fetcher).toHaveBeenCalledWith(
        'https://files.local/photos/saved.jpg',
        expect.anything(),
      );
      fetcher.mockImplementationOnce(async () => {
        await im.dispose();
        return new Response(new Uint8Array([1]));
      });
      expect(await im.readGroupHistoryImage('saved-file')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['startup', 'poll'])('honors the full rate-limit wait during %s', async (phase) => {
    vi.useFakeTimers();
    ctx.host.secrets.write('telegram-bot-token', '999:saved-token');
    const method = phase === 'startup' ? 'getMe' : 'getUpdates';
    const rateLimit = new TelegramApiError(method, 429, 'Too Many Requests', 90);
    if (phase === 'startup') api.failNextCall(method, rateLimit);
    try {
      await im.init();
      if (phase === 'poll') api.failNextGetUpdates(rateLimit);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(89_999);
      expect(api.calls.filter((call) => call.method === method)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.calls.filter((call) => call.method === method)).toHaveLength(2);
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['recover', 'offline', 'dispose', 'invalid-token'])('handles startup failure: %s', async (outcome) => {
    vi.useFakeTimers();
    ctx.host.secrets.write('telegram-bot-token', '999:saved-token');
    api.failNextCall('getMe', outcome === 'invalid-token'
      ? new TelegramApiError('getMe', 401, 'invalid token') : new Error('network down'));
    try {
      await im.init();
      if (outcome === 'offline') await im.goOffline();
      if (outcome === 'dispose') await im.dispose();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(api.calls.filter((call) => call.method === 'getMe')).toHaveLength(outcome === 'recover' ? 2 : 1);
      if (outcome === 'recover') expect(im.getStatus().kind).toBe('connected');
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['headers', 'body'] as const)('times out a handshake stalled on %s and retries', async (stall) => {
    vi.useFakeTimers();
    ctx.host.secrets.write('telegram-bot-token', '999:saved-token');
    const calls: string[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const method = String(url).split('/').pop()!;
      calls.push(method);
      const onAbort = (fn: () => void) => init.signal?.addEventListener('abort', fn, { once: true });
      const hang = () => new Promise<Response>((_resolve, reject) => {
        onAbort(() => reject(new DOMException('aborted', 'AbortError')));
      });
      if (method === 'getMe' && calls.filter((m) => m === 'getMe').length === 1) {
        if (stall === 'headers') return hang();
        return Promise.resolve(new Response(new ReadableStream({
          start: (controller) => onAbort(() => controller.error(new DOMException('aborted', 'AbortError'))),
        }), { status: 200 }));
      }
      if (method === 'getUpdates') return hang();
      return Promise.resolve(Response.json({ ok: true, result: method === 'getMe' ? BOT : {} }));
    });
    const realIm = new TelegramIM(ctx.host, {});
    try {
      const starting = realIm.init();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(realIm.getStatus().kind).toBe('connecting');
      await vi.advanceTimersByTimeAsync(1);
      await starting;
      expect(realIm.getStatus()).toMatchObject({ kind: 'error', code: 'network' });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(realIm.getStatus().kind).toBe('connected');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls.filter((m) => m === 'getUpdates')).toHaveLength(1);
    } finally {
      await realIm.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('无 token 时 init 保持 idle, 不发任何请求', async () => {
    await im.init();
    expect(im.getStatus()).toEqual({ kind: 'idle' });
    expect(api.calls).toHaveLength(0);
  });

  it('set-config 成功: 保存凭证、connected、getUpdates 拉起、owner 收到 linked 通知', async () => {
    await connect();
    expect(im.getStatus()).toEqual({ kind: 'connected', appId: String(BOT.id) });
    expect(ctx.secrets.get('telegram-bot-token')).toBe('999:secret-token-abcdefghijk');
    expect(ctx.secrets.get('telegram-owner-user-id')).toBe(OWNER_ID);
    await vi.waitFor(() => {
      expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true);
    });
    const linked = api.calls.find((c) => c.method === 'sendMessage');
    expect(linked?.params.chat_id).toBe(OWNER_ID);
  });

  it('set-config 失败(401): 状态 error 且凭证回滚', async () => {
    api = createFakeApi({ getMeError: new TelegramApiError('getMe', 401, 'Unauthorized') });
    ctx = createHost(tmpDir);
    im = new TelegramIM(ctx.host, { apiFactory: () => api });
    im.registerIpc();
    const result = (await ctx.handlers.get('telegramBot:set-config')!({
      token: '999:bad-token-abcdefghijklmn',
      ownerUserId: OWNER_ID,
    })) as { saveErrorStatus?: { kind: string }; saveTimedOut?: boolean };
    expect(result.saveErrorStatus?.kind).toBe('error');
    expect(result.saveTimedOut).toBeUndefined();
    expect(ctx.secrets.has('telegram-bot-token')).toBe(false);
  });

  it('set-config 握手超时: 标出超时、不留半套凭证, 同一份输入重试即连上', async () => {
    vi.useFakeTimers();
    const original = api.call.bind(api);
    let stall = true;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getMe' && stall) {
        stall = false;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return original(method, params, signal);
    }) as typeof api.call;
    const save = ctx.handlers.get('telegramBot:set-config')!;
    const payload = { token: '999:secret-token-abcdefghijk', ownerUserId: OWNER_ID };
    try {
      const first = save(payload) as Promise<{ saveTimedOut?: boolean; saveErrorStatus?: { code?: string } }>;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await first).toMatchObject({ saveTimedOut: true, saveErrorStatus: { code: 'network' } });
      expect(ctx.secrets.has('telegram-bot-token')).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(im.getStatus().kind).toBe('error');

      const second = (await save(payload)) as { saveTimedOut?: boolean; saveErrorStatus?: unknown };
      expect(second.saveTimedOut).toBeUndefined();
      expect(second.saveErrorStatus).toBeUndefined();
      expect(im.getStatus()).toEqual({ kind: 'connected', appId: String(BOT.id) });
      expect(ctx.secrets.get('telegram-bot-token')).toBe(payload.token);

      stall = true;
      const replacing = save({ token: '999:other-token-abcdefghijk', ownerUserId: '222' }) as Promise<{
        saveTimedOut?: boolean;
        ownerUserId: string | null;
      }>;
      await vi.advanceTimersByTimeAsync(15_000);
      const replaced = await replacing;
      expect(replaced.saveTimedOut).toBeUndefined();
      expect(replaced.ownerUserId).toBe(OWNER_ID);
      expect(ctx.secrets.get('telegram-bot-token')).toBe(payload.token);
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  it('set-config 连接失败且旧 secret 回滚写失败: 落下线闩锁, 重启不得用混合配置上线', async () => {
    await im.dispose();
    const oldToken = '999:old-token-abcdefghijklmnop';
    const newToken = '888:new-token-abcdefghijklmnop';
    const oldApi = createFakeApi();
    const rejectedApi = createFakeApi({
      getMeError: new TelegramApiError('getMe', 401, 'Unauthorized'),
    });
    im = new TelegramIM(ctx.host, {
      apiFactory: (token) => (token === oldToken ? oldApi : rejectedApi),
    });
    im.registerIpc();
    const handler = ctx.handlers.get('telegramBot:set-config')!;
    await handler({ token: oldToken, ownerUserId: OWNER_ID });
    expect(im.getStatus().kind).toBe('connected');

    const originalWrite = ctx.host.secrets.write;
    ctx.host.secrets.write = (name, value) => {
      if (name === 'telegram-bot-token' && value === oldToken) return false;
      return originalWrite(name, value);
    };
    const result = (await handler({ token: newToken, ownerUserId: '222' })) as {
      status: { kind: string };
      saveErrorStatus?: { kind: string };
    };

    expect(result.status.kind).toBe('error');
    expect(result.saveErrorStatus?.kind).toBe('error');
    expect(ctx.secrets.get('telegram-bot-token')).toBe(newToken);
    expect(ctx.secrets.get('telegram-bot-offline')).toBe('1');
    ctx.host.secrets.write = originalWrite;

    await im.dispose();
    const rebootApi = createFakeApi();
    const rebooted = new TelegramIM(ctx.host, { apiFactory: () => rebootApi });
    await rebooted.init();
    expect(rebooted.getStatus().kind).toBe('offline');
    expect(rebootApi.calls).toHaveLength(0);
    await rebooted.dispose();
  });

  it('does not advance the server poll offset before owner text is durably admitted', async () => {
    let finish!: (accepted: boolean) => void;
    const admit = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const legacy = vi.fn();
    im.installInboundAdmission(admit);
    im.onMessage(legacy);
    await connect();
    api.pushUpdates([privateMessage('durable message', 111, 80)]);
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
    expect(api.calls.filter(call => call.method === 'getUpdates').every(call => Number(call.params.offset) <= 80)).toBe(true);
    expect(legacy).not.toHaveBeenCalled();
    finish(true);
    await vi.waitFor(() => expect(api.calls.some(call => call.method === 'getUpdates' && Number(call.params.offset) === 81)).toBe(true));
    expect(legacy).not.toHaveBeenCalled();
  });

  it('admits an independent chat while a slow durable admission is still running', async () => {
    let finishOwner!: (accepted: boolean) => void;
    const admitted: string[] = [];
    const admit = vi.fn((event: IMMessageEvent) => {
      if (event.chatId === '111') {
        admitted.push(event.chatId);
        return new Promise<boolean>(resolve => { finishOwner = resolve; });
      }
      admitted.push(event.chatId);
      return Promise.resolve(true);
    });
    im.installInboundAdmission(admit);
    await connect();

    api.pushUpdates([
      privateMessage('slow owner image', 111, 80),
      groupMessage({ text: 'unrelated question', fromId: 111, messageId: 81, mentionBot: true }),
    ]);

    await vi.waitFor(() => expect(admitted).toEqual(['111', '-100200']), { timeout: 4000 });
    expect(api.calls.filter(call => call.method === 'getUpdates').every(call => Number(call.params.offset) <= 80)).toBe(true);
    finishOwner(true);
    await vi.waitFor(() => expect(api.calls.some(call => call.method === 'getUpdates' && Number(call.params.offset) === 82)).toBe(true));
  });

  it('keeps the server poll offset pinned across a full 100-update page until durable admission finishes, then fetches the next page', async () => {
    api = createFakeApi({ retainUntilOffset: true });
    im = new TelegramIM(ctx.host, { apiFactory: () => api });
    im.registerIpc();
    let finishOwner!: (accepted: boolean) => void;
    let ownerStarted = false;
    const admitted: string[] = [];
    im.installInboundAdmission((event) => {
      if (event.chatId === '111') {
        ownerStarted = true;
        return new Promise<boolean>(resolve => { finishOwner = resolve; });
      }
      admitted.push(event.text);
      return Promise.resolve(true);
    });
    await connect();
    const page: TgUpdate[] = [privateMessage('slow owner admission', 111, 80)];
    for (let id = 81; id <= 179; id += 1) {
      page.push(groupMessage({ text: `filler ${id}`, fromId: 111, messageId: id, mentionBot: true }));
    }
    api.pushUpdates(page);
    await vi.waitFor(() => expect(ownerStarted).toBe(true));
    await vi.waitFor(() => expect(admitted).toContain('filler 179'), { timeout: 4000 });
    api.pushUpdates([groupMessage({ text: 'later page message', fromId: 111, messageId: 180, mentionBot: true })]);
    await vi.waitFor(() => {
      const polls = api.calls.filter(call => call.method === 'getUpdates');
      expect(polls.length).toBeGreaterThanOrEqual(2);
    });
    expect(api.calls.filter(call => call.method === 'getUpdates').every(call => Number(call.params.offset) <= 80)).toBe(true);
    expect(admitted).not.toContain('later page message');
    finishOwner(true);
    await vi.waitFor(() => expect(admitted).toContain('later page message'), { timeout: 4000 });
    await vi.waitFor(() => expect(api.calls.some(call => call.method === 'getUpdates' && Number(call.params.offset) === 181)).toBe(true));
  });

  it('admits a single forwarded text with its normalized origin', async () => {
    const admit = vi.fn(async (_event: IMMessageEvent) => true);
    const legacy = vi.fn();
    im.installInboundAdmission(admit);
    im.onMessage(legacy);
    await connect();
    const update = privateMessage('forwarded text', 111, 81);
    update.message!.forward_origin = {
      type: 'channel', date: Math.floor(Date.now() / 1000),
      chat: { id: -100888, type: 'channel', title: 'DailyTech' }, message_id: 901,
    };
    api.pushUpdates([update]);
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
    expect(admit.mock.calls[0][0].text).toContain('DailyTech');
    expect(admit.mock.calls[0][0].text).toContain('forwarded text');
    expect(legacy).not.toHaveBeenCalled();
  });

  it('私聊: 非 owner 忽略, owner 消息进 onMessage', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([privateMessage('from stranger', 222, 1), privateMessage('hi', 111, 2)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({
      channelName: 'telegram',
      senderId: OWNER_ID,
      contextId: String(BOT.id),
      text: 'hi',
      messageId: '111|2',
      verifiedOwnerRespondentId: OWNER_ID,
    });
  });

  it('伙伴连接的旧 guestDm 选项不能放行陌生私信，用户和群成员仍可发言', async () => {
    await im.dispose();
    const legacyCompanionOptions = {
      apiFactory: () => api,
      secretKeyPrefix: 'bot-im:test:',
      ipc: false,
      guestDm: true,
    };
    ctx.secrets.set('bot-im:test:telegram-group-admission-v1', ctx.secrets.get('telegram-group-admission-v1')!);
    im = new TelegramIM(ctx.host, legacyCompanionOptions);
    const events: IMMessageEvent[] = [];
    im.onMessage((event) => events.push(event));
    await im.setConfig({ token: '999:secret-token-abcdefghijk', ownerUserId: OWNER_ID });

    api.pushUpdates([
      privateMessage('最近更新的有哪些项目', 222, 1),
      privateMessage('还有吗', 222, 2),
      privateMessage('/help', 222, 3),
      privateMessage('本人私聊', 111, 4),
      groupMessage({ text: '群成员提问', fromId: 222, messageId: 5, mentionBot: true }),
    ]);
    await vi.waitFor(() => {
      expect(events.some((event) => event.senderId === OWNER_ID)).toBe(true);
      expect(events.some((event) => event.senderId === 'g/-100200')).toBe(true);
    });
    expect(events.map((event) => event.senderId).sort()).toEqual([OWNER_ID, 'g/-100200'].sort());
    expect(events.find((event) => event.senderId === 'g/-100200')?.speaker?.isOwner).toBe(false);
    const strangerReplies = api.calls.filter((call) => call.method === 'sendMessage' && call.params.chat_id === '222');
    expect(strangerReplies).toHaveLength(1);
    expect(strangerReplies[0].params.text).toContain('只响应已绑定用户的消息');
  });

  it('群里 owner 裸斜杠命令视为召唤(不带 @ 也进 slash); 成员裸命令仍静默', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '/project', fromId: 111, messageId: 55 }),
      groupMessage({ text: '/new', fromId: 222, messageId: 56 }),
      groupMessage({ text: '/new@another_bot', fromId: 111, messageId: 58 }),
      groupMessage({ text: '/nonsense extra args', fromId: 111, messageId: 57 }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[0]).toMatchObject({ senderId: 'g/-100200', text: '/project' });
    expect(events[1]).toMatchObject({ senderId: 'g/-100200', text: '/nonsense extra args' });
  });

  it('手打 @显示名触发，只有名字无论句首还是句中都不触发', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '@Cindy 你在?', fromId: 111, messageId: 30 }),
      groupMessage({ text: 'cindy 帮我看看这个', fromId: 222, messageId: 31 }),
      groupMessage({ text: '我问过 Cindy 了不用管', fromId: 111, messageId: 32 }),
      groupMessage({ text: '明确召唤', fromId: 111, messageId: 34, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[0]).toMatchObject({ senderId: 'g/-100200', text: '你在?' });
    expect(events[1]).toMatchObject({ senderId: 'g/-100200', text: '明确召唤' });
  });

  it('纯 @bot 无正文仍召唤一轮，单独传递 invoked', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([groupMessage({ text: '', fromId: 222, messageId: 33, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({
      senderId: 'g/-100200',
      text: '',
      invoked: true,
      speaker: { id: '222', isOwner: false },
    });
  });

  it('受保护群的消息一个字都不落本地窗口, 但仍可照常触发一轮', async () => {
    const events: IMMessageEvent[] = [];
    const windowEntries: TelegramGroupWindowEntry[] = [];
    im.onMessage((e) => events.push(e));
    im.onGroupWindowMessage((e) => windowEntries.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '机密闲聊', fromId: 222, messageId: 40, hasProtectedContent: true }),
      groupMessage({
        text: '看一下',
        fromId: 111,
        messageId: 41,
        mentionBot: true,
        hasProtectedContent: true,
      }),
      groupMessage({ text: '普通闲聊', fromId: 222, messageId: 42 }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await vi.waitFor(() => expect(windowEntries).toHaveLength(1));
    expect(events[0]).toMatchObject({ senderId: 'g/-100200', text: '看一下' });
    expect(windowEntries[0]).toMatchObject({ messageId: '42', text: '普通闲聊' });
    expect(windowEntries.some((e) => e.text.includes('机密'))).toBe(false);
  });

  it('群多人: 全员 @bot 可触发且共享同一条群 lane; 命令仍 owner 专属', async () => {
    const events: IMMessageEvent[] = [];
    const windowEntries: TelegramGroupWindowEntry[] = [];
    im.onMessage((e) => events.push(e));
    im.onGroupWindowMessage((e) => windowEntries.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: 'random chatter', fromId: 222, messageId: 10 }),
      groupMessage({ text: 'ping', fromId: 222, messageId: 11, mentionBot: true }),
      groupMessage({ text: '/new', fromId: 222, messageId: 13, mentionBot: true }),
      groupMessage({ text: '部署一下', fromId: 111, messageId: 12, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(windowEntries).toHaveLength(4));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[0]).toMatchObject({
      senderId: 'g/-100200',
      text: 'ping',
      speaker: { id: '222', isOwner: false },
    });
    expect(events[1]).toMatchObject({
      senderId: 'g/-100200',
      text: '部署一下',
      speaker: { id: '111', isOwner: true },
    });
    const notice = api.calls.find(
      (c) =>
        c.method === 'sendMessage' &&
        (c.params.reply_parameters as { message_id?: number })?.message_id === 11,
    );
    expect(notice).toBeUndefined();
  });

  it('群 lane 恒定: 成员/owner 回复 bot、反复裸 @ 都续同一条群会话(上下文连续)', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([groupMessage({ text: '这是啥项目', fromId: 222, messageId: 40, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].senderId).toBe('g/-100200');
    const sent = await im.sendText('g/-100200', '这是 Cindy 呀');
    const answerId = Number(sent.messageId.split('|')[1]);
    const replyTo = {
      message_id: answerId,
      from: { id: BOT.id, is_bot: true, first_name: 'Cindy' },
      chat: { id: -100200, type: 'supergroup' as const },
      date: nowSec(150),
      text: '这是 Cindy 呀',
    };
    api.pushUpdates([
      {
        update_id: 41,
        message: {
          message_id: 41,
          from: { id: 222, is_bot: false, first_name: 'F' },
          chat: { id: -100200, type: 'supergroup', title: 'Ops' },
          date: nowSec(100),
          text: '再多讲讲',
          reply_to_message: replyTo,
        },
      },
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1].senderId).toBe('g/-100200');
    api.pushUpdates([
      {
        update_id: 42,
        message: {
          message_id: 42,
          from: { id: 111, is_bot: false, first_name: 'U' },
          chat: { id: -100200, type: 'supergroup', title: 'Ops' },
          date: nowSec(0),
          text: '我来补充',
          reply_to_message: replyTo,
        },
      },
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events[2].senderId).toBe('g/-100200');
    api.pushUpdates([groupMessage({ text: '换个话题', fromId: 111, messageId: 80, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(events[3].senderId).toBe('g/-100200');
  });

  it('陌生人私聊收到礼貌回应且 60s 内不重复', async () => {
    await connect();
    api.pushUpdates([privateMessage('hello?', 222, 90)]);
    await vi.waitFor(() => {
      expect(
        api.calls.some(
          (c) => c.method === 'sendMessage' && c.params.chat_id === '222',
        ),
      ).toBe(true);
    });
    const before = api.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === '222').length;
    api.pushUpdates([privateMessage('still there?', 222, 91)]);
    // real-wait: cross the production cooldown window before checking that no reply is sent.
    await new Promise((r) => setTimeout(r, 200));
    const after = api.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === '222').length;
    expect(after).toBe(before);
  });

  it('topic 消息的 lane 带 threadId, 出站解码回 message_thread_id', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: 'go', fromId: 111, messageId: 20, mentionBot: true, threadId: 77 }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].senderId).toBe('g/-100200/77');

    await im.sendText(events[0].senderId, 'reply');
    const sent = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(sent.params.chat_id).toBe('-100200');
    expect(sent.params.message_thread_id).toBe(77);
  });

  describe('同群并发轮次的引用归属', () => {
    type QuoteMode = TelegramBehaviorConfig['replyQuoteGroup'];
    const LONG_ANSWER = 'Q'.repeat(4_500);

    async function twoAskers(
      opts: { quote?: QuoteMode; rich?: boolean; threadId?: number } = {},
    ): Promise<string> {
      await im.dispose();
      im = new TelegramIM(ctx.host, {
        apiFactory: () => api,
        behavior: () => ({
          emojiReactions: 'off',
          replyQuoteGroup: opts.quote ?? 'first',
          replyQuoteDm: 'off',
        }),
      });
      im.registerIpc();
      const events: IMMessageEvent[] = [];
      im.onMessage((e) => events.push(e));
      if (opts.rich !== true) {
        const originalCall = api.call.bind(api);
        api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
          if (method === 'sendRichMessage') throw new TelegramApiError(method, 404, 'Not Found');
          return originalCall(method, params, signal);
        }) as FakeApi['call'];
      }
      await connect();
      const thread = opts.threadId === undefined ? {} : { threadId: opts.threadId };
      api.pushUpdates([
        groupMessage({ text: 'A 问', fromId: 111, messageId: 60, mentionBot: true, ...thread }),
        groupMessage({ text: 'B 问', fromId: 222, messageId: 61, mentionBot: true, ...thread }),
      ]);
      await vi.waitFor(() => expect(events).toHaveLength(2));
      expect(events[1].senderId).toBe(events[0].senderId);
      return events[0].senderId;
    }

    it.each([
      { quote: 'first' as const, threadId: undefined, expected: [60, 60, undefined, 61] },
      { quote: 'first' as const, threadId: 77, expected: [60, 60, undefined, 61] },
      { quote: 'all' as const, threadId: undefined, expected: [60, 60, 60, 61] },
      { quote: 'off' as const, threadId: undefined, expected: [undefined, undefined, undefined, undefined] },
    ])(
      '有进度的多段 HTML 终稿只用本轮引用($quote 档, 话题 $threadId)',
      async ({ quote, threadId, expected }) => {
        const lane = await twoAskers({ quote, ...(threadId === undefined ? {} : { threadId }) });
        const mark = api.calls.length;
        const turnA = im.beginOutboundTurn(lane);
        const a = await im.startStreamingText(lane, 'A 首帧', { turn: turnA });
        const turnB = im.beginOutboundTurn(lane);
        await a.finalize(LONG_ANSWER);
        const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
        expect(groupQuotedSince(mark)).toEqual(expected);
        b.close();
      },
    );

    it.each([
      { quote: 'first' as const, expected: [60, undefined, 61] },
      { quote: 'all' as const, expected: [60, 60, 61] },
    ])('没有进度的多段 HTML 终稿同样挂回本轮($quote 档)', async ({ quote, expected }) => {
      const lane = await twoAskers({ quote });
      const mark = api.calls.length;
      const a = await im.startStreamingText(lane, undefined, { turn: im.beginOutboundTurn(lane) });
      const turnB = im.beginOutboundTurn(lane);
      await a.finalize(LONG_ANSWER);
      const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
      expect(groupQuotedSince(mark)).toEqual(expected);
      b.close();
    });

    it.each(['first', 'all'] as const)(
      '无归属的独立流式与主动消息不借用活动轮次的引用(%s 档)',
      async (quote) => {
        const lane = await twoAskers({ quote });
        const mark = api.calls.length;
        const turnA = im.beginOutboundTurn(lane);
        const stray = await im.startStreamingText(lane);
        await stray.finalize(LONG_ANSWER);
        await im.sendOutboundMarkdown(lane, '主动消息');
        const a = await im.startStreamingText(lane, 'A 首帧', { turn: turnA });
        expect(groupQuotedSince(mark)).toEqual([undefined, undefined, undefined, 60]);
        a.close();
      },
    );

    it('另一轮先开始时, 迟到的首条进度仍挂回本轮', async () => {
      const lane = await twoAskers();
      const mark = api.calls.length;
      const turnA = im.beginOutboundTurn(lane);
      const turnB = im.beginOutboundTurn(lane);
      const a = await im.startStreamingText(lane, 'A 首帧', { turn: turnA });
      const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
      expect(groupQuotedSince(mark)).toEqual([60, 61]);
      a.close();
      b.close();
    });

    it.each([true, false])('不带轮次令牌的流式终稿也不借用后来的轮次(Rich 可用=%s)', async (rich) => {
      const lane = await twoAskers({ rich });
      const mark = api.calls.length;
      const a = await im.startStreamingText(lane);
      const turnB = im.beginOutboundTurn(lane);
      await a.finalize('A 的答案');
      const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
      expect(groupQuotedSince(mark)).toEqual([60, 61]);
      b.close();
    });

    it('本轮引用已用掉时, HTML 终稿既不重挂也不借用另一轮', async () => {
      const lane = await twoAskers();
      const turnA = im.beginOutboundTurn(lane);
      await im.sendText(lane, 'A 的提示');
      const mark = api.calls.length;
      const turnB = im.beginOutboundTurn(lane);
      const a = await im.startStreamingText(lane, undefined, { turn: turnA });
      await a.finalize('A 的答案');
      const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
      expect(groupQuotedSince(mark)).toEqual([undefined, 61]);
      b.close();
    });
  });

  it('群触发后的首条出站回挂触发消息(reply), 后续不重复回挂', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '帮我看看', fromId: 111, messageId: 60, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    await im.sendText(events[0].senderId, '第一条回复');
    await im.sendText(events[0].senderId, '第二条回复');
    const sends = api.calls.filter(
      (c) => c.method === 'sendMessage' && c.params.chat_id === '-100200',
    );
    expect(sends).toHaveLength(2);
    expect(sends[0].params.reply_parameters).toEqual({
      message_id: 60,
      allow_sending_without_reply: true,
    });
    expect(sends[1].params.reply_parameters).toBeUndefined();
  });

  it('连发两条触发排队时, 两轮输出各自挂回自己的提问(FIFO 配对, 不被后到覆盖)', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '第一问', fromId: 111, messageId: 60, mentionBot: true }),
      groupMessage({ text: '第二问', fromId: 222, messageId: 61, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await im.sendText(events[0].senderId, '答一');
    await im.sendText(events[0].senderId, '答二');
    const sends = api.calls.filter(
      (c) => c.method === 'sendMessage' && c.params.chat_id === '-100200',
    );
    expect(sends).toHaveLength(2);
    expect((sends[0].params.reply_parameters as { message_id: number }).message_id).toBe(60);
    expect((sends[1].params.reply_parameters as { message_id: number }).message_id).toBe(61);
  });

  it('群里的授权卡改投宿主私聊: 不落群、带触发消息深链、不吃回挂配额', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '改一下代码', fromId: 111, messageId: 70, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    await im.sendInteractiveCard(
      events[0].senderId,
      {
        title: '需要授权',
        body: '要修改 src/app.ts 吗？',
        buttons: [{ id: 'allow', label: '允许', type: 'primary' }],
      },
      {
        deliverToOwnerDm: true,
        ownerDmNote: '群聊里的任务需要你授权。',
        ownerDmSourceMessageId: events[0].messageId,
      },
    );
    const card = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(card.params.chat_id).toBe(OWNER_ID);
    expect(
      api.calls.some((c) => c.method === 'sendMessage' && c.params.chat_id === '-100200'),
    ).toBe(false);
    expect(String(card.params.text)).toContain('https://t.me/c/200/70');
    expect(card.params.reply_parameters).toBeUndefined();
    await im.sendText(events[0].senderId, '改完了');
    const answer = api.calls
      .filter((c) => c.method === 'sendMessage' && c.params.chat_id === '-100200')
      .at(-1)!;
    expect(answer.params.reply_parameters).toEqual({
      message_id: 70,
      allow_sending_without_reply: true,
    });
  });

  describe('授权卡片完整、原样显示命令', () => {
    const cardSpec = (full: string) => {
      const text = `${full.slice(0, 800)}…`;
      return {
        title: 'Approve',
        body: `**Params**\n\`\`\`\n${text}\n\`\`\``,
        buttons: [{ id: 'allow', label: 'Allow' }],
        verbatim: { text, full },
      };
    };
    const sends = () => api.calls.filter((c) => /^send(Message|Document)$/.test(c.method));
    const connectQuietly = async () => {
      await connect();
      api.calls.length = 0;
    };

    it.each([
      ['g/-100200/77', { deliverToOwnerDm: true, ownerDmNote: 'From group' }, { chat_id: OWNER_ID }],
      ['g/-100200/77', undefined, { chat_id: '-100200', message_thread_id: 77 }],
      [OWNER_ID, undefined, { chat_id: OWNER_ID }],
    ])('先把完整命令发给卡片的收件人 %#', async (lane, opts, target) => {
      await connectQuietly();
      const full = `echo "\`\`\`" **a** ${'x'.repeat(1500)} <end>`;
      const { messageId } = await im.sendInteractiveCard(lane, cardSpec(full), opts);
      expect(sends()).toHaveLength(2);
      const [complete, card] = sends();
      expect(complete.params).toMatchObject(target);
      expect(complete.params.reply_markup).toBeUndefined();
      expect(stripTelegramHtmlTags(String(complete.params.text)).endsWith(`Params\n${full}`)).toBe(true);
      expect(card.params).toMatchObject({ ...target, reply_markup: { inline_keyboard: [[{ text: 'Allow' }]] } });
      expect(card.params.text).toContain('…');
      expect(decodeMessageId(messageId).chatId).toBe(target.chat_id);
    });

    it('一条消息放不下时发文件', async () => {
      await connectQuietly();
      const full = `cat <<E\n${'**a** `b`\n'.repeat(900)}\`\`\`\nE`;
      await im.sendInteractiveCard('g/-100200/77', cardSpec(full), { deliverToOwnerDm: true });
      expect(sends().map((c) => [c.method, c.params.chat_id])).toEqual([
        ['sendDocument', OWNER_ID], ['sendMessage', OWNER_ID],
      ]);
      expect(await (sends()[0].params.document as File).text()).toBe(full);
    });

    it.each([
      ['call', 1500],
      ['callForm', 9000],
    ] as const)('两个超长授权交错发送时, 每张卡片都回复自己的完整命令 %s', async (method, length) => {
      await connectQuietly();
      const posted = new Map<number, Record<string, unknown>>();
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      for (const name of ['call', 'callForm'] as const) {
        const post = api[name].bind(api) as (...args: unknown[]) => Promise<TgMessage>;
        vi.spyOn(api, name).mockImplementation((async (...args: unknown[]) => {
          const sent = await post(...args);
          if (!/^send(Message|Document)$/.test(String(args[0]))) return sent;
          posted.set(sent.message_id, args[1] instanceof FormData ? Object.fromEntries(args[1].entries()) : args[1] as Record<string, unknown>);
          if (name === method && posted.size === 1) await held;
          return sent;
        }) as never);
      }
      const send = (name: string) => im.sendInteractiveCard('g/-100200/77', {
        ...cardSpec('x'.repeat(length) + name), title: name,
      }, { deliverToOwnerDm: true });
      const first = send('A');
      await send('B');
      release();
      await first;
      const cards = [...posted.values()].filter((params) => params.reply_markup);
      expect(cards.map((params) => String(params.text).slice(0, 8))).toEqual(['<b>B</b>', '<b>A</b>']);
      for (const [card, name] of [[cards[0], 'B'], [cards[1], 'A']] as const) {
        const { message_id: id } = card.reply_parameters as { message_id: number };
        const complete = posted.get(id)!;
        const text = complete.document ? await (complete.document as File).text() : stripTelegramHtmlTags(String(complete.text));
        expect(text.endsWith(`x${name}`)).toBe(true);
      }
    });

    it('拿不到完整命令的消息编号时不发卡片', async () => {
      await connectQuietly();
      vi.spyOn(api, 'callForm').mockResolvedValueOnce({ chat: { id: 111 } } as never);
      await expect(im.sendInteractiveCard(OWNER_ID, cardSpec('x'.repeat(9000)))).rejects.toThrow();
      expect(sends()).toEqual([]);
    });

    it.each([
      ['sendMessage', 1500],
      ['sendDocument', 9000],
    ])('%s 没发出去时不发卡片', async (method, length) => {
      await connectQuietly();
      api.failNextCall(method, new Error('send failed'));
      await expect(im.sendInteractiveCard(OWNER_ID, cardSpec('x'.repeat(length)))).rejects.toThrow('send failed');
      expect(sends()).toHaveLength(1);
    });

    it.each([
      ['g/-100200/77', { deliverToOwnerDm: true }],
      [OWNER_ID, undefined],
    ])('准备发卡片时所属用户换了, 就不再发给原来的用户 %#', async (lane, opts) => {
      await connectQuietly();
      const sending = im.sendInteractiveCard(lane, {
        ...cardSpec(''), body: '```\nls\n```', verbatim: { text: 'ls', full: 'ls' },
      }, opts);
      const rebound = im.setConfig({ ownerUserId: '200' });
      await expect(sending).rejects.toMatchObject({ code: 'CALLER_CHANGED' });
      await rebound;
      expect(sends().filter((c) => c.params.reply_markup)).toEqual([]);
    });

    it('字符转义后卡片放不下时也发完整命令', async () => {
      await connectQuietly();
      const command = '&'.repeat(800);
      await im.sendInteractiveCard(OWNER_ID, {
        ...cardSpec(command), body: `\`\`\`\n${command}\n\`\`\``, verbatim: { text: command, full: command },
      });
      expect(await (sends()[0].params.document as File).text()).toBe(command);
      expect(sends()).toHaveLength(2);
    });

    it('命令能完整显示时只发卡片', async () => {
      await connectQuietly();
      await im.sendInteractiveCard(OWNER_ID, {
        ...cardSpec(''), body: '```\nls\n```', verbatim: { text: 'ls', full: 'ls' },
      });
      expect(sends()).toHaveLength(1);
    });
  });

  it('私聊的授权卡照旧落在私聊、正文不加群来源说明', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([privateMessage('needs approval', 111, 71)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    await im.sendInteractiveCard(
      events[0].senderId,
      {
        title: 'Approval',
        body: 'Continue?',
        buttons: [{ id: 'yes', label: 'Yes' }],
      },
      { deliverToOwnerDm: true, ownerDmNote: '群聊里的任务需要你授权。' },
    );
    const card = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(card.params.chat_id).toBe(OWNER_ID);
    expect(String(card.params.text)).not.toContain('t.me/c/');
    expect(String(card.params.text)).not.toContain('群聊里的任务需要你授权');
  });

  it('未点名转私聊的卡片(命令卡 / 会话选择卡)留在原群 lane', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '/ctr', fromId: 111, messageId: 72, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    await im.sendInteractiveCard(events[0].senderId, {
      title: '选择要接管的任务',
      body: '挑一个',
      buttons: [{ id: 'sess-1', label: '任务 A' }],
    });
    const card = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(card.params.chat_id).toBe('-100200');
    expect(String(card.params.text)).not.toContain('t.me/c/');
  });

  it('授权卡深链认调用方指定的那一轮, 同 lane 后到的消息不影响它', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '第一问', fromId: 111, messageId: 80, mentionBot: true }),
      groupMessage({ text: '第二问', fromId: 111, messageId: 81, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(2));

    await im.sendInteractiveCard(
      events[0].senderId,
      { title: '需要授权', body: '改文件？', buttons: [{ id: 'allow', label: '允许' }] },
      {
        deliverToOwnerDm: true,
        ownerDmNote: '群聊里的任务需要你授权。',
        ownerDmSourceMessageId: events[0].messageId,
      },
    );
    const card = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(String(card.params.text)).toContain('https://t.me/c/200/80');
    expect(String(card.params.text)).not.toContain('/81');
  });

  it('深链只认同群的来源 id: 缺省或跨 chat 一律不渲染链接(不猜, 也不链错群)', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '问题', fromId: 111, messageId: 85, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    await im.sendInteractiveCard(
      events[0].senderId,
      { title: '需要授权', body: '改文件？', buttons: [{ id: 'allow', label: '允许' }] },
      { deliverToOwnerDm: true, ownerDmNote: '群聊里的任务需要你授权。' },
    );
    expect(
      String(api.calls.filter((c) => c.method === 'sendMessage').at(-1)!.params.text),
    ).not.toContain('t.me/c/');

    await im.sendInteractiveCard(
      events[0].senderId,
      { title: '需要授权', body: '改文件？', buttons: [{ id: 'allow', label: '允许' }] },
      {
        deliverToOwnerDm: true,
        ownerDmNote: '群聊里的任务需要你授权。',
        ownerDmSourceMessageId: '-100999|85',
      },
    );
    expect(
      String(api.calls.filter((c) => c.method === 'sendMessage').at(-1)!.params.text),
    ).not.toContain('t.me/c/');
  });

  it("授权卡深链在本轮已发过群回复后仍然有效('first' 档会消耗回挂目标)", async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      groupMessage({ text: '改一下配置', fromId: 111, messageId: 90, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    const handle = await im.startStreamingText(events[0].senderId, '我看一下');
    await handle.finalize('先读配置文件');
    await im.sendInteractiveCard(
      events[0].senderId,
      { title: '需要授权', body: '改文件？', buttons: [{ id: 'allow', label: '允许' }] },
      {
        deliverToOwnerDm: true,
        ownerDmNote: '群聊里的任务需要你授权。',
        ownerDmSourceMessageId: events[0].messageId,
      },
    );
    const card = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(card.params.chat_id).toBe('111');
    expect(String(card.params.text)).toContain('https://t.me/c/200/90');
  });

  it('私聊出站不回挂 reply', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([privateMessage('hi', 111, 61)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await im.sendText(events[0].senderId, '回复');
    const sent = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(sent.params.reply_parameters).toBeUndefined();
  });

  it('出站群回复回流进窗口(isBot 条目)', async () => {
    const windowEntries: TelegramGroupWindowEntry[] = [];
    im.onGroupWindowMessage((e) => windowEntries.push(e));
    await connect();
    await im.sendMarkdownText('g/-100200', '**done**');
    const echo = windowEntries.at(-1)!;
    expect(echo.author.isBot).toBe(true);
    expect(echo.chatId).toBe('-100200');
  });

  it('getUpdates 409 → conflict 状态', async () => {
    await connect();
    await vi.waitFor(() => {
      expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true);
    });
    api.failNextGetUpdates(new TelegramApiError('getUpdates', 409, 'Conflict'));
    await vi.waitFor(() => {
      expect(im.getStatus()).toEqual({ kind: 'conflict', appId: String(BOT.id) });
    });
  });

  it('set-online:false → offline, 停止轮询但保留 token/owner/offset', async () => {
    await connect();
    await vi.waitFor(() => {
      expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true);
    });
    api.pushUpdates([privateMessage('hi', Number(OWNER_ID), 7)]);
    await vi.waitFor(() => {
      expect(ctx.secrets.get('telegram-updates-offset')).toBeDefined();
    });
    const offsetBeforeOffline = ctx.secrets.get('telegram-updates-offset');

    await ctx.handlers.get('telegramBot:set-online')!({ online: false });

    expect(im.getStatus()).toEqual({ kind: 'offline', appId: String(BOT.id) });
    expect(ctx.secrets.get('telegram-bot-offline')).toBe('1');
    expect(ctx.secrets.get('telegram-bot-token')).toBe('999:secret-token-abcdefghijk');
    expect(ctx.secrets.get('telegram-owner-user-id')).toBe(OWNER_ID);
    expect(ctx.secrets.get('telegram-updates-offset')).toBe(offsetBeforeOffline);

    const pollsAtOffline = api.calls.filter((c) => c.method === 'getUpdates').length;
    // real-wait: allow the production polling interval to elapse after disconnect.
    await new Promise((r) => setTimeout(r, 50));
    expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBe(pollsAtOffline);
  });

  it('下线后立即上线重放同一 update: 旧世代收尾不得移除新任务的游标低水位', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((event) => events.push(event));
    stubImageStore(ctx.host);
    await connect();

    let releaseOldDownload!: () => void;
    let releaseReplayDownload!: () => void;
    const oldDownload = new Promise<void>((resolve) => (releaseOldDownload = resolve));
    const replayDownload = new Promise<void>((resolve) => (releaseReplayDownload = resolve));
    let getFileCalls = 0;
    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getFile') {
        getFileCalls += 1;
        await (getFileCalls === 1 ? oldDownload : replayDownload);
      }
      return originalCall(method, params, signal);
    }) as typeof api.call;
    const attachment: TgUpdate = {
      update_id: 50,
      message: {
        message_id: 50,
        from: { id: 111, is_bot: false, first_name: 'U' },
        chat: { id: 111, type: 'private' },
        date: nowSec(200),
        caption: '慢附件',
        photo: [{ file_id: 'slow', file_unique_id: 'slow-u', width: 10, height: 10 }],
      },
    };

    api.pushUpdates([attachment]);
    await vi.waitFor(() => expect(getFileCalls).toBe(1));
    await ctx.handlers.get('telegramBot:set-online')!({ online: false });
    await ctx.handlers.get('telegramBot:set-online')!({ online: true });
    api.pushUpdates([attachment]);

    releaseOldDownload();
    await vi.waitFor(() => expect(getFileCalls).toBe(2));
    api.pushUpdates([
      groupMessage({ text: 'other chat', fromId: 111, messageId: 51, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].text).toBe('other chat');
    expect(ctx.secrets.get('telegram-updates-offset')).toBe(`${BOT.id}:50`);

    releaseReplayDownload();
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await vi.waitFor(() => {
      expect(ctx.secrets.get('telegram-updates-offset')).toBe(`${BOT.id}:52`);
    });
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it('set-online 畸形 payload 一律报错且不产生上下线副作用', async () => {
    await connect();
    await vi.waitFor(() => expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true));
    const handler = ctx.handlers.get('telegramBot:set-online')!;

    for (const bad of [
      undefined,
      null,
      true,
      'false',
      [],
      {},
      { online: 'false' },
      { online: 0 },
      { online: null },
    ]) {
      await expect(
        handler(bad),
        `payload ${JSON.stringify(bad) ?? 'undefined'} 应被拒绝`,
      ).rejects.toMatchObject({
        code: 'INVALID_PARAMS',
        message: expect.stringMatching(/^\[INVALID_PARAMS\]/),
      });
      expect(im.getStatus().kind).toBe('connected');
      expect(ctx.secrets.has('telegram-bot-offline')).toBe(false);
    }

    const pollsBefore = api.calls.filter((c) => c.method === 'getUpdates').length;
    api.pushUpdates([privateMessage('still online', Number(OWNER_ID), 23)]);
    await vi.waitFor(() => {
      expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThan(pollsBefore);
    });
  });

  it('下线标志写盘失败 → 报错且**不停轮询**(不留会自己复活的假下线)', async () => {
    await connect();
    await vi.waitFor(() => {
      expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true);
    });
    const originalWrite = ctx.host.secrets.write;
    ctx.host.secrets.write = (name, value) =>
      name === 'telegram-bot-offline' ? false : originalWrite(name, value);

    await ctx.handlers.get('telegramBot:set-online')!({ online: false });

    expect(im.getStatus().kind).toBe('error');
    expect(ctx.secrets.has('telegram-bot-offline')).toBe(false);
    const pollsBefore = api.calls.filter((c) => c.method === 'getUpdates').length;
    api.pushUpdates([privateMessage('still here', Number(OWNER_ID), 21)]);
    await vi.waitFor(() => {
      expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThan(
        pollsBefore,
      );
    });
    ctx.host.secrets.write = originalWrite;
  });

  it('存储在 remove→read 窗口读取失败: isAvailable 仍为 true 也必须 fail closed', async () => {
    await connect();
    await ctx.handlers.get('telegramBot:set-online')!({ online: false });
    const originalRemove = ctx.host.secrets.remove;
    const originalReadResult = ctx.host.secrets.readResult!;
    ctx.host.secrets.remove = (name) => {
      if (name !== 'telegram-bot-offline') originalRemove(name);
      if (name === 'telegram-bot-offline') {
        ctx.host.secrets.readResult = (key) =>
          key === 'telegram-bot-offline' ? { kind: 'error' } : originalReadResult(key);
      }
    };

    await ctx.handlers.get('telegramBot:set-online')!({ online: true });

    expect(im.getStatus().kind).toBe('error');
    ctx.host.secrets.readResult = originalReadResult;
    expect(ctx.secrets.get('telegram-bot-offline')).toBe('1');
    ctx.host.secrets.remove = originalRemove;
  });

  it('init 读取下线标志失败时不联网, 不把失败误判成标志缺失', async () => {
    ctx.secrets.set('telegram-bot-token', '999:secret-token-abcdefghijk');
    const originalReadResult = ctx.host.secrets.readResult!;
    ctx.host.secrets.readResult = (name) =>
      name === 'telegram-bot-offline' ? { kind: 'error' } : originalReadResult(name);

    await im.init();

    expect(im.getStatus().kind).toBe('error');
    expect(api.calls).toHaveLength(0);
  });

  it('轮询中读取 token 失败时下线报错, 不误报 idle 且不停止轮询', async () => {
    await connect();
    await vi.waitFor(() => expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true));
    const originalReadResult = ctx.host.secrets.readResult!;
    ctx.host.secrets.readResult = (name) =>
      name === 'telegram-bot-token' ? { kind: 'error' } : originalReadResult(name);

    await ctx.handlers.get('telegramBot:set-online')!({ online: false });

    expect(im.getStatus().kind).toBe('error');
    expect(ctx.secrets.has('telegram-bot-offline')).toBe(false);
    const pollsBefore = api.calls.filter((c) => c.method === 'getUpdates').length;
    api.pushUpdates([privateMessage('still polling', Number(OWNER_ID), 22)]);
    await vi.waitFor(() => {
      expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThan(pollsBefore);
    });
  });

  it('下线标志删不掉时上线要报错, 不能假装已上线(重启会打回 offline)', async () => {
    await connect();
    await ctx.handlers.get('telegramBot:set-online')!({ online: false });
    const originalRemove = ctx.host.secrets.remove;
    ctx.host.secrets.remove = (name) => {
      if (name !== 'telegram-bot-offline') originalRemove(name);
    };

    await ctx.handlers.get('telegramBot:set-online')!({ online: true });

    expect(ctx.secrets.get('telegram-bot-offline')).toBe('1');
    expect(im.getStatus().kind).toBe('error');
    ctx.host.secrets.remove = originalRemove;
  });

  it('安全存储不可用时下线报错, 不会误判成「未配置」而放任轮询继续', async () => {
    await connect();
    await vi.waitFor(() => {
      expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true);
    });
    const originalAvailable = ctx.host.secrets.isAvailable;
    ctx.host.secrets.isAvailable = () => false;

    await im.goOffline();

    expect(im.getStatus().kind).toBe('error');
    ctx.host.secrets.isAvailable = originalAvailable;
  });

  it('getMe 在途时被下线: 连接结果作废, 不得写 connected、不得起轮询', async () => {
    ctx.secrets.set('telegram-bot-token', '999:secret-token-abcdefghijk');
    ctx.secrets.set('telegram-owner-user-id', OWNER_ID);
    let releaseGetMe: (() => void) | null = null;
    const slowApi = createFakeApi();
    const originalCall = slowApi.call.bind(slowApi);
    slowApi.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getMe') {
        await new Promise<void>((resolve) => {
          releaseGetMe = resolve;
        });
      }
      return originalCall(method, params, signal);
    }) as typeof slowApi.call;
    const slowIm = new TelegramIM(ctx.host, { apiFactory: () => slowApi });
    slowIm.registerIpc();

    const connecting = slowIm.init();
    await vi.waitFor(() => expect(releaseGetMe).not.toBeNull());
    await slowIm.goOffline();
    releaseGetMe!();
    await connecting;

    expect(slowIm.getStatus().kind).toBe('offline');
    expect(slowApi.calls.some((c) => c.method === 'getUpdates')).toBe(false);
    await slowIm.dispose();
  });

  it('换账号后不继承上个账号的 bot 身份(离线态拿不到 getMe 也不许张冠李戴)', async () => {
    await connect();
    expect(
      (
        (await ctx.handlers.get('telegramBot:get-status')!()) as { botUsername: string | null }
      ).botUsername,
    ).toBe(BOT.username);

    await im.dispose();
    ctx.secrets.set('telegram-bot-token', '888:another-account-token-xyz');
    ctx.secrets.set('telegram-owner-user-id', '222');
    ctx.secrets.set('telegram-bot-offline', '1');
    await im.init();

    const status = (await ctx.handlers.get('telegramBot:get-status')!()) as {
      status: { kind: string; appId?: string };
      botUsername: string | null;
    };
    expect(status.status.kind).toBe('offline');
    expect(status.status.appId).toBe('888');
    expect(status.botUsername).toBeNull();
  });

  it('带下线标志时 init 直接 offline, 零网络请求(重启不抢回轮询)', async () => {
    ctx.secrets.set('telegram-bot-token', '999:secret-token-abcdefghijk');
    ctx.secrets.set('telegram-owner-user-id', OWNER_ID);
    ctx.secrets.set('telegram-bot-offline', '1');

    await im.init();

    expect(im.getStatus()).toEqual({ kind: 'offline', appId: String(BOT.id) });
    expect(api.calls).toHaveLength(0);
  });

  it('set-online:true → 清标志并重新拉起轮询', async () => {
    ctx.secrets.set('telegram-bot-token', '999:secret-token-abcdefghijk');
    ctx.secrets.set('telegram-owner-user-id', OWNER_ID);
    ctx.secrets.set('telegram-bot-offline', '1');
    await im.init();
    expect(api.calls).toHaveLength(0);

    await ctx.handlers.get('telegramBot:set-online')!({ online: true });

    expect(im.getStatus()).toEqual({ kind: 'connected', appId: String(BOT.id) });
    expect(ctx.secrets.has('telegram-bot-offline')).toBe(false);
    await vi.waitFor(() => {
      expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true);
    });
  });

  it('先下线再解绑: 仍要清掉 Telegram 里的命令菜单(否则失效命令永久残留)', async () => {
    await connect();
    await ctx.handlers.get('telegramBot:set-online')!({ online: false });
    const before = api.calls.filter((c) => c.method === 'deleteMyCommands').length;

    await ctx.handlers.get('telegramBot:disconnect')!();

    await vi.waitFor(() => {
      expect(api.calls.filter((c) => c.method === 'deleteMyCommands').length).toBe(before + 1);
    });
    expect(im.getStatus()).toEqual({ kind: 'idle' });
  });

  it('连接失败带稳定 code, 供 UI 取本地化文案(不直接展示英文 reason)', async () => {
    const failing = createFakeApi({
      getMeError: new TelegramApiError('getMe', 401, 'Unauthorized'),
    });
    const failIm = new TelegramIM(ctx.host, { apiFactory: () => failing });
    failIm.registerIpc();
    await ctx.handlers.get('telegramBot:set-config')!({
      token: '999:secret-token-abcdefghijk',
      ownerUserId: OWNER_ID,
    });
    const status = failIm.getStatus();
    expect(status.kind).toBe('error');
    if (status.kind === 'error') expect(status.code).toBe('invalid-token');
    await failIm.dispose();
  });

  it('解绑清掉下线标志(否则重填 token 后重启又被判回 offline)', async () => {
    await connect();
    await ctx.handlers.get('telegramBot:set-online')!({ online: false });
    expect(ctx.secrets.get('telegram-bot-offline')).toBe('1');

    await ctx.handlers.get('telegramBot:disconnect')!();

    expect(im.getStatus()).toEqual({ kind: 'idle' });
    expect(ctx.secrets.has('telegram-bot-offline')).toBe(false);
    expect(ctx.secrets.has('telegram-bot-token')).toBe(false);
  });

  it('重填 token 时标志删不掉要报错, 不能连上后重启又掉回 offline', async () => {
    await connect();
    await ctx.handlers.get('telegramBot:set-online')!({ online: false });
    const originalRemove = ctx.host.secrets.remove;
    ctx.host.secrets.remove = (name) => {
      if (name !== 'telegram-bot-offline') originalRemove(name);
    };

    await ctx.handlers.get('telegramBot:set-config')!({
      token: '999:secret-token-abcdefghijk',
      ownerUserId: OWNER_ID,
    });

    expect(ctx.secrets.get('telegram-bot-offline')).toBe('1');
    expect(im.getStatus().kind).toBe('error');
    ctx.host.secrets.remove = originalRemove;
  });

  it('下线态重新填 token 点连接: 清掉遗留标志, 直接连上', async () => {
    await connect();
    await ctx.handlers.get('telegramBot:set-online')!({ online: false });
    expect(ctx.secrets.get('telegram-bot-offline')).toBe('1');

    await connect();

    expect(im.getStatus()).toEqual({ kind: 'connected', appId: String(BOT.id) });
    expect(ctx.secrets.has('telegram-bot-offline')).toBe(false);
  });

  it('相册 settle 期间同 chat 的后续消息保序: 先答相册再答追问', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    const member = (messageId: number, caption?: string): TgUpdate => ({
      update_id: messageId,
      message: {
        message_id: messageId,
        from: { id: 111, is_bot: false, first_name: 'U' },
        chat: { id: 111, type: 'private' },
        date: nowSec(200),
        media_group_id: 'album-ord',
        ...(caption ? { caption } : {}),
        photo: [{ file_id: `f${messageId}`, file_unique_id: `u${messageId}`, width: 10, height: 10 }],
      },
    });
    api.pushUpdates([member(35, '看这组图'), member(36), privateMessage('顺便再查个东西', 111, 37)]);
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 5000 });
    expect(events[0].text).toBe('看这组图');
    expect(events[1].text).toBe('顺便再查个东西');
  });

  it('skips previously retained album members when a later member arrives after restart', async () => {
    api = createFakeApi({ retainUntilOffset: true });
    const retained = vi.fn(async (_context: string, ids: string[]) => ids.filter(id => id === '111|45' || id === '111|46'));
    const admit = vi.fn(async (_event: IMMessageEvent) => true);
    im.installInboundAdmission(admit, retained);
    await connect();
    const member = (id: number): TgUpdate => {
      const update = privateMessage('album', 111, id);
      update.message!.media_group_id = 'durable-album';
      update.message!.photo = [{ file_id: 'f' + id, file_unique_id: 'u' + id, width: 10, height: 10 }];
      return update;
    };
    api.pushUpdates([member(45), member(46), member(47)]);
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(admit.mock.calls[0][0].messageId).toBe('111|47');
    expect(admit.mock.calls[0][0].inboxAliases).toBeUndefined();
    await vi.waitFor(() => expect(api.calls.some(c => c.method === 'getUpdates' && Number(c.params.offset) === 48)).toBe(true));
  });

  it('retains the server album cursor across polls until aggregate admission succeeds', async () => {
    api = createFakeApi({ retainUntilOffset: true });
    const legacy = vi.fn();
    const admit = vi.fn(async (_event: IMMessageEvent) => true);
    let finish!: (accepted: boolean) => void;
    admit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    im.onMessage(legacy);
    im.installInboundAdmission(admit);
    stubImageStore(ctx.host);
    await connect();
    const member = (id: number): TgUpdate => {
      const update = privateMessage(id === 45 ? 'album' : '', 111, id);
      update.message!.media_group_id = 'durable-album';
      update.message!.photo = [{ file_id: 'f' + id, file_unique_id: 'u' + id, width: 10, height: 10 }];
      return update;
    };
    api.pushUpdates([member(45)]);
    await vi.waitFor(() => expect(api.calls.filter(c => c.method === 'getUpdates').length).toBeGreaterThan(1));
    api.pushUpdates([member(46)]);
    try {
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1), { timeout: 4000 });
      expect(admit.mock.calls[0][0].attachments.length + admit.mock.calls[0][0].unsupported.length).toBe(2);
      expect(api.calls.filter(c => c.method === 'getUpdates').every(c => Number(c.params.offset) <= 45)).toBe(true);
      expect(legacy).not.toHaveBeenCalled();
    } finally { finish?.(true); }
    await vi.waitFor(() => expect(api.calls.some(c => c.method === 'getUpdates' && Number(c.params.offset) === 47)).toBe(true));
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('相册处理(附件下载)未收口前, 持久化游标不越过相册首条 update', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    stubImageStore(ctx.host);
    await connect();
    let releaseGetFile!: () => void;
    const gate = new Promise<void>((r) => (releaseGetFile = r));
    const origCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getFile') {
        await gate;
      }
      return origCall(method, params, signal);
    }) as typeof api.call;
    const member = (messageId: number): TgUpdate => ({
      update_id: messageId,
      message: {
        message_id: messageId,
        from: { id: 111, is_bot: false, first_name: 'U' },
        chat: { id: 111, type: 'private' },
        date: nowSec(200),
        media_group_id: 'album-cap',
        ...(messageId === 45 ? { caption: '慢速相册' } : {}),
        photo: [{ file_id: `f${messageId}`, file_unique_id: `u${messageId}`, width: 10, height: 10 }],
      },
    });
    api.pushUpdates([member(45), member(46)]);
    // real-wait: exercise the production settle delay before inspecting the persisted cursor.
    await new Promise((r) => setTimeout(r, 1400));
    expect(events).toHaveLength(0);
    const persistedDuring = Number((ctx.secrets.get('telegram-updates-offset') ?? ':0').split(':')[1]);
    expect(persistedDuring).toBeLessThanOrEqual(45);
    releaseGetFile();
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 4000 });
    await vi.waitFor(() => {
      const persisted = Number((ctx.secrets.get('telegram-updates-offset') ?? ':0').split(':')[1]);
      expect(persisted).toBeGreaterThanOrEqual(47);
    });
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it('相册(media_group)聚合为单个事件, 不各起一轮 turn', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    const albumMember = (messageId: number, caption?: string): TgUpdate => ({
      update_id: messageId,
      message: {
        message_id: messageId,
        from: { id: 111, is_bot: false, first_name: 'U' },
        chat: { id: 111, type: 'private' },
        date: nowSec(200),
        media_group_id: 'album-1',
        ...(caption ? { caption } : {}),
        photo: [{ file_id: `f${messageId}`, file_unique_id: `u${messageId}`, width: 10, height: 10 }],
      },
    });
    api.pushUpdates([albumMember(31, '这三张图帮我看看'), albumMember(32), albumMember(33)]);
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 4000 });
    expect(events[0].text).toBe('这三张图帮我看看');
    expect(events[0].attachments.length + events[0].unsupported.length).toBe(3);
    // real-wait: cross the production media aggregation quiet window.
    await new Promise((r) => setTimeout(r, 1300));
    expect(events).toHaveLength(1);
  });

  it('私聊回复消息携带 replyContext', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([
      {
        update_id: 51,
        message: {
          message_id: 51,
          from: { id: 111, is_bot: false, first_name: 'U' },
          chat: { id: 111, type: 'private' },
          date: nowSec(200),
          text: '按这个继续',
          reply_to_message: {
            message_id: 40,
            from: { id: BOT.id, is_bot: true, first_name: 'Cindy' },
            chat: { id: 111, type: 'private' },
            date: nowSec(1_000),
            text: '方案 A: 先改 transport',
          },
        },
      },
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].replyContext).toEqual({
      messageId: '40',
      sentAt: expect.any(Number),
      author: 'Cindy',
      text: '方案 A: 先改 transport',
      isBot: true,
    });
  });

  it('批次处理后持久化 offset, 重启从游标续读(不重放已处理消息)', async () => {
    await connect();
    api.pushUpdates([privateMessage('hi', 111, 41)]);
    await vi.waitFor(() => {
      expect(ctx.secrets.get('telegram-updates-offset')).toBe(`${BOT.id}:42`);
    });
    await im.dispose();
    const api2 = createFakeApi();
    const im2 = new TelegramIM(ctx.host, { apiFactory: () => api2 });
    await im2.init();
    await vi.waitFor(() => {
      const poll = api2.calls.find((c) => c.method === 'getUpdates');
      expect(poll?.params.offset).toBe(42);
    });
    await im2.dispose();
  });

  it('生命周期静默: dispose 与重启后的 init 不发任何 owner 播报(不刷屏)', async () => {
    await connect();
    const afterLinked = api.calls.filter((c) => c.method === 'sendMessage').length;
    await im.dispose();
    expect(api.calls.filter((c) => c.method === 'sendMessage').length).toBe(afterLinked);
    const api2 = createFakeApi();
    const im2 = new TelegramIM(ctx.host, { apiFactory: () => api2 });
    await im2.init();
    expect(im2.getStatus().kind).toBe('connected');
    expect(api2.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
    await im2.dispose();
    expect(api2.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
  });

  it('DM 流式与群一致: send+edit 经典路径, 不再走草稿通道', async () => {
    await connect();
    const handle = await im.startStreamingText(OWNER_ID);
    handle.replace('部分回答');
    await vi.waitFor(
      () => {
        expect(api.calls.some((c) => c.method === 'sendMessage')).toBe(true);
      },
      { timeout: 3_000, interval: 50 },
    );
    expect(api.calls.some((c) => c.method === 'sendMessageDraft')).toBe(false);
    await handle.finalize('最终回答');
    const richSends = api.calls.filter((c) => c.method === 'sendRichMessage');
    expect(richSends).toHaveLength(1);
    expect((richSends[0].params.rich_message as { markdown?: string }).markdown).toBe('最终回答');
  });

  it('DM 中间态能承载多行过程时间线(工具调用在私聊也可见)', async () => {
    await connect();
    const handle = await im.startStreamingText(OWNER_ID);
    handle.replace('⚙️ 工作中 · 2 项 · 3s\n> ✓ 读取 adapter.ts\n> ▸ 搜索 draft\n\n正在看代码');
    await vi.waitFor(
      () => {
        const sent = api.calls.filter((c) => c.method === 'sendMessage').at(-1);
        expect(sent).toBeTruthy();
        const text = String(sent?.params.text ?? '');
        expect(text).toContain('读取 adapter.ts');
        expect(text).toContain('搜索 draft');
        expect(text).toContain('正在看代码');
      },
      { timeout: 3_000, interval: 50 },
    );
    await handle.finalize('看完了');
    const richSends = api.calls.filter((c) => c.method === 'sendRichMessage');
    expect((richSends.at(-1)?.params.rich_message as { markdown?: string }).markdown).toBe('看完了');
  });

  it('Rich 新发 429(退避后仍限流)降级 HTML, 答案不停在过程消息', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        api.calls.push({ method, params: params ?? {} });
        throw new TelegramApiError('sendRichMessage', 429, 'Too Many Requests', 0);
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 8m');
    vi.useFakeTimers();
    try {
      const finalized = handle.finalize('flood 下也必须送到的答案');
      await vi.advanceTimersByTimeAsync(10_000);
      await finalized;
    } finally {
      vi.useRealTimers();
    }

    const answer = api.calls.find(
      (c) => c.method === 'sendMessage' && String(c.params.text ?? '').includes('必须送到的答案'),
    );
    expect(answer).toBeDefined();
    const richBefore = api.calls.filter((c) => c.method === 'sendRichMessage').length;
    const handle2 = await im.startStreamingText(OWNER_ID);
    vi.useFakeTimers();
    try {
      const second = handle2.finalize('第二轮');
      await vi.advanceTimersByTimeAsync(10_000);
      await second;
    } finally {
      vi.useRealTimers();
    }
    expect(api.calls.filter((c) => c.method === 'sendRichMessage').length).toBeGreaterThan(
      richBefore,
    );
  });

  it('Rich 新发 404(方法不可用)实例级 latch, 后续不再尝试', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        api.calls.push({ method, params: params ?? {} });
        throw new TelegramApiError('sendRichMessage', 404, 'Not Found');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(OWNER_ID);
    await handle.finalize('回答一');
    const richSendCount = () => api.calls.filter((c) => c.method === 'sendRichMessage').length;
    expect(richSendCount()).toBe(1);
    expect(api.calls.some((c) => c.method === 'sendMessage')).toBe(true);

    const handle2 = await im.startStreamingText(OWNER_ID);
    await handle2.finalize('回答二');
    expect(richSendCount()).toBe(1);
  });

  it('429 退避等满 Telegram 给的 retry_after(不再封顶 10s), 终稿不丢', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    let richSendAttempts = 0;
    const flood = (): TelegramApiError =>
      new TelegramApiError('editMessageText', 429, 'Too Many Requests: retry after 26', 26);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        richSendAttempts += 1;
        if (richSendAttempts === 1) throw flood();
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 10m44s');
    const sendCount = (): number => api.calls.filter((c) => c.method === 'sendMessage').length;
    const sendsBeforeFinalize = sendCount();

    vi.useFakeTimers();
    try {
      const finalized = handle.finalize('完整的最终答案');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(richSendAttempts).toBe(1);
      await vi.advanceTimersByTimeAsync(16_000);
      await finalized;
      expect(richSendAttempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }

    expect(sendCount()).toBe(sendsBeforeFinalize);
    const richFinal = api.calls.filter((c) => c.method === 'sendRichMessage').at(-1);
    expect((richFinal?.params.rich_message as { markdown?: string }).markdown).toContain('完整的最终答案');
  });

  it('进度编辑被限流: 冷却期不重发、只补最新帧, 终稿不等进度冷却', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    const edits: string[] = [];
    let limited = true;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'editMessageText') {
        edits.push(String(params?.text));
        if (limited) throw new TelegramApiError(method, 429, 'Too Many Requests: retry after 22', 22);
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];
    const finals = (): number => api.calls.filter((c) => c.method === 'sendRichMessage').length;

    const handle = await im.startStreamingText(OWNER_ID, '首帧');
    vi.useFakeTimers();
    try {
      handle.replace('第 1 帧');
      await vi.advanceTimersByTimeAsync(1_500);
      handle.replace('第 2 帧');
      await vi.advanceTimersByTimeAsync(21_000);
      expect(edits).toEqual(['第 1 帧']);
      handle.replace('第 3 帧');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(edits).toEqual(['第 1 帧', '第 3 帧']);

      limited = false;
      await handle.finalize('最终答案');
      expect(finals()).toBe(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(edits).toHaveLength(2);
      expect(finals()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('首条进度发送被限流: 流式句柄照常可用, 冷却后以最新帧新发一条', async () => {
    await connect();
    api.failNextCall('sendMessage', new TelegramApiError('sendMessage', 429, 'Too Many Requests', 22));
    const before = api.calls.length;
    const texts = (): unknown[] =>
      api.calls.slice(before).filter((c) => c.method === 'sendMessage').map((c) => c.params.text);
    vi.useFakeTimers();
    try {
      const handle = await im.startStreamingText(OWNER_ID, '首帧');
      handle.replace('最新帧');
      await vi.advanceTimersByTimeAsync(21_000);
      expect(texts()).toEqual(['首帧']);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(texts()).toEqual(['首帧', '最新帧']);
      expect(handle.messageId).not.toBe('');
      handle.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Rich 不可用时, HTML 新消息承载终稿并撤掉过程消息', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        api.calls.push({ method, params: params ?? {} });
        throw new TelegramApiError('sendRichMessage', 404, 'Not Found');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 11m');
    const progressMessageId = handle.messageId;

    await handle.finalize('降级后也必须送到的答案');

    const answer = api.calls.find(
      (c) => c.method === 'sendMessage' && String(c.params.text ?? '').includes('必须送到的答案'),
    );
    expect(answer).toBeDefined();
    const deleted = api.calls.filter((c) => c.method === 'deleteMessage');
    expect(deleted).toHaveLength(1);
    expect(api.calls.indexOf(answer!)).toBeLessThan(api.calls.indexOf(deleted[0]!));
    expect(String(deleted[0]!.params.message_id ?? '')).toBe(
      progressMessageId.split('|')[1] ?? progressMessageId,
    );
  });

  it('群 lane 流式: send+edit 过程路径 + 新发 Rich 终稿(本次统一的基准)', async () => {
    await connect();
    const handle = await im.startStreamingText('g/-100200/r7');
    handle.replace('进行中');
    await handle.finalize('群里的最终回答');
    expect(api.calls.some((c) => c.method === 'sendMessageDraft')).toBe(false);
    expect(api.calls.some((c) => c.method === 'sendMessage')).toBe(true);
    const richSends = api.calls.filter((c) => c.method === 'sendRichMessage');
    expect(richSends).toHaveLength(1);
    expect((richSends[0].params.rich_message as { markdown?: string }).markdown).toBe(
      '群里的最终回答',
    );
  });

  it('多图出站合成原生相册(sendMediaGroup), 单图仍走 sendPhoto', async () => {
    await connect();
    const img = (name: string) => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, 'fake-png');
      return p;
    };
    const handle = await im.startStreamingText(OWNER_ID);
    handle.addExtraImageAbsPath?.(img('a.png'));
    handle.addExtraImageAbsPath?.(img('b.png'));
    handle.addExtraImageAbsPath?.(img('c.png'));
    await handle.finalize('三张图的回答');
    expect(api.calls.filter((c) => c.method === 'sendMediaGroup').length).toBe(1);
    expect(api.calls.filter((c) => c.method === 'sendPhoto').length).toBe(0);
    const handle2 = await im.startStreamingText(OWNER_ID);
    handle2.addExtraImageAbsPath?.(img('d.png'));
    await handle2.finalize('一张图的回答');
    expect(api.calls.filter((c) => c.method === 'sendMediaGroup').length).toBe(1);
    expect(api.calls.filter((c) => c.method === 'sendPhoto').length).toBe(1);
  });

  describe('相册发送失败的回落判据', () => {

    function threeImages(): string[] {
      return ['x1.png', 'x2.png', 'x3.png'].map((name) => {
        const abs = path.join(tmpDir, name);
        fs.writeFileSync(abs, 'fake-png');
        return abs;
      });
    }

    async function sendAlbumWith(
      failure: unknown,
    ): Promise<{ groups: number; singles: number }> {
      await connect();
      const originalForm = api.callForm.bind(api);
      api.callForm = (async (method: string, form: FormData, signal?: AbortSignal) => {
        if (method === 'sendMediaGroup') throw failure;
        return originalForm(method, form, signal);
      }) as FakeApi['callForm'];
      const handle = await im.startStreamingText(Number(OWNER_ID).toString());
      for (const abs of threeImages()) handle.addExtraImageAbsPath?.(abs);
      await handle.finalize('三张图的回答');
      return {
        groups: api.calls.filter((c) => c.method === 'sendMediaGroup').length,
        singles: api.calls.filter((c) => c.method === 'sendPhoto').length,
      };
    }

    it('某张图读不出来 → 逐张回落, 其余照发(不因一张丢整组)', async () => {
      await connect();
      const present = ['ok1.png', 'ok2.png'].map((name) => {
        const abs = path.join(tmpDir, name);
        fs.writeFileSync(abs, 'fake-png');
        return abs;
      });
      const missing = path.join(tmpDir, 'gone.png');
      const handle = await im.startStreamingText(Number(OWNER_ID).toString());
      for (const abs of [present[0], missing, present[1]]) handle.addExtraImageAbsPath?.(abs);
      await handle.finalize('三张图, 其中一张缺失');
      expect(api.calls.filter((c) => c.method === 'sendMediaGroup')).toHaveLength(0);
      expect(api.calls.filter((c) => c.method === 'sendPhoto')).toHaveLength(2);
    });

    it('400 拒绝 → 逐张回落(确定一张都没进聊天)', async () => {
      const { singles } = await sendAlbumWith(
        new TelegramApiError('sendMediaGroup', 400, 'Bad Request: wrong file identifier'),
      );
      expect(singles).toBe(3);
    });

    it('网络错误 → 不逐张补发(可能已经发出去了)', async () => {
      const { singles } = await sendAlbumWith(new TypeError('fetch failed'));
      expect(singles).toBe(0);
    });

    it('5xx → 不逐张补发', async () => {
      const { singles } = await sendAlbumWith(
        new TelegramApiError('sendMediaGroup', 500, 'Internal Server Error'),
      );
      expect(singles).toBe(0);
    });

    it('429 限流 → 不逐张补发', async () => {
      const { singles } = await sendAlbumWith(
        new TelegramApiError('sendMediaGroup', 429, 'Too Many Requests', 3),
      );
      expect(singles).toBe(0);
    });
  });

  it('connect 后把命令菜单注册到 owner scope; disconnect 清理', async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      commandMenu: [{ command: 'help', description: '帮助' }],
    });
    im.registerIpc();
    await connect();
    const reg = api.calls.find((c) => c.method === 'setMyCommands');
    expect(reg).toBeTruthy();
    expect(reg!.params.scope).toEqual({ type: 'chat', chat_id: Number(OWNER_ID) });
    await ctx.handlers.get('telegramBot:disconnect')!();
    expect(api.calls.some((c) => c.method === 'deleteMyCommands')).toBe(true);
  });

  it('randomizes processing reactions quietly, keeps waiting fixed, and clears the actual variant', async () => {
    await connect();
    const random = vi.spyOn(Math, 'random');
    try {
      for (const [index, emoji] of PROCESSING_REACTION_POOL.entries()) {
        random.mockReturnValue((index + 0.5) / PROCESSING_REACTION_POOL.length);
        expect(await im.reactToMessage('111|5', '🤔')).toBe(emoji);
        const sent = api.calls.filter((call) => call.method === 'setMessageReaction').at(-1)!;
        expect(sent.params.reaction).toEqual([{ type: 'emoji', emoji }]);
        expect(sent.params.is_big).toBeUndefined();
      }
      expect(await im.reactToMessage('111|5', '👀')).toBe('👀');
      await im.removeMessageReaction('111|5');
      expect(
        api.calls.filter((call) => call.method === 'setMessageReaction').at(-1)!.params.reaction,
      ).toEqual([]);
    } finally {
      random.mockRestore();
    }
  });

  it('falls back to the base processing reaction when the group rejects a random variant', async () => {
    await connect();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
    try {
      api.failNextCall(
        'setMessageReaction',
        new TelegramApiError('setMessageReaction', 400, 'REACTION_INVALID'),
      );
      expect(await im.reactToMessage('111|5', '🤔')).toBe('🤔');
      expect(
        api.calls
          .filter((call) => call.method === 'setMessageReaction')
          .map((call) => call.params.reaction),
      ).toEqual([[{ type: 'emoji', emoji: '✍' }], [{ type: 'emoji', emoji: '🤔' }]]);
    } finally {
      random.mockRestore();
    }
  });

  it('行为配置: emoji off 不放任何表情; DM replyQuote=first 首条回复挂回', async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'first' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    expect(await im.reactToMessage('111|5', '👍')).toBeNull();
    expect(await im.reactToMessage('111|5', '🤔')).toBeNull();
    expect(await im.reactToMessage('111|5', '👀')).toBeNull();
    expect(api.calls.some((c) => c.method === 'setMessageReaction')).toBe(false);
    api.pushUpdates([privateMessage('问个事', 111, 95)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await im.sendText(OWNER_ID, '第一条');
    await im.sendText(OWNER_ID, '第二条');
    const dmSends = api.calls.filter(
      (c) => c.method === 'sendMessage' && c.params.chat_id === OWNER_ID,
    );
    const withReply = dmSends.filter((c) => c.params.reply_parameters !== undefined);
    expect(withReply).toHaveLength(1);
    expect((withReply[0].params.reply_parameters as { message_id: number }).message_id).toBe(95);
  });

  it('回挂目标成功才消耗: 首条出站失败后重试仍带 reply_parameters', async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'first' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([privateMessage('问个事', 111, 96)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const dmSendsBefore = api.calls.filter(
      (c) => c.method === 'sendMessage' && c.params.chat_id === OWNER_ID,
    ).length;

    const originalCall = api.call.bind(api);
    let failedOnce = false;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage' && params?.chat_id === OWNER_ID && !failedOnce) {
        failedOnce = true;
        api.calls.push({ method, params: params ?? {} });
        throw new Error('socket hang up');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    await expect(im.sendText(OWNER_ID, '第一条(会失败)')).rejects.toThrow();
    await im.sendText(OWNER_ID, '重试的第一条');
    await im.sendText(OWNER_ID, '第二条');
    const dmSends = api.calls
      .filter((c) => c.method === 'sendMessage' && c.params.chat_id === OWNER_ID)
      .slice(dmSendsBefore);
    expect(dmSends).toHaveLength(3);
    for (const call of dmSends.slice(0, 2)) {
      expect((call.params.reply_parameters as { message_id: number } | undefined)?.message_id).toBe(
        96,
      );
    }
    expect(dmSends[2].params.reply_parameters).toBeUndefined();
  });

  it('旧轮迟到成功不吃掉新轮目标(提交校身份)', async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'first' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();

    api.pushUpdates([privateMessage('第一问', 111, 300)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const originalCall = api.call.bind(api);
    let releaseFirstSend: (() => void) | null = null;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage' && !releaseFirstSend) {
        api.calls.push({ method, params: params ?? {} });
        await new Promise<void>((resolve) => {
          releaseFirstSend = resolve;
        });
        return { message_id: 9001, chat: { id: 111, type: 'private' }, date: 1 } as never;
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const firstHandle = await im.startStreamingText(OWNER_ID);
    const firstSend = firstHandle.finalize('第一轮答案');
    await vi.waitFor(() => expect(releaseFirstSend).not.toBeNull());

    api.pushUpdates([privateMessage('第二问', 111, 301)]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await im.startStreamingText(OWNER_ID);

    releaseFirstSend!();
    await firstSend;
    api.call = originalCall;
    const sendsBefore = api.calls.filter(
      (c) => c.method === 'sendMessage' && c.params.chat_id === OWNER_ID,
    ).length;
    await im.sendText(OWNER_ID, '第二轮答案');
    const second = api.calls
      .filter((c) => c.method === 'sendMessage' && c.params.chat_id === OWNER_ID)
      .slice(sendsBefore);
    expect(second).toHaveLength(1);
    expect((second[0].params.reply_parameters as { message_id: number } | undefined)?.message_id)
      .toBe(301);
  });

  it('领取过时槽位: 出站失败且调用方放弃后, 下一条回复不再落后一条', async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'first' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();

    api.pushUpdates([privateMessage('一', 111, 400)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const originalCall = api.call.bind(api);
    let failed = false;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage' && params?.chat_id === OWNER_ID && !failed) {
        failed = true;
        api.calls.push({ method, params: params ?? {} });
        throw new Error('socket hang up');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];
    await expect(im.sendText(OWNER_ID, '丢掉的回答')).rejects.toThrow();

    api.pushUpdates([privateMessage('二', 111, 401)]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    const sendsBefore = api.calls.filter(
      (c) => c.method === 'sendMessage' && c.params.chat_id === OWNER_ID,
    ).length;
    await im.sendText(OWNER_ID, '第二条的回答');
    const reply = api.calls
      .filter((c) => c.method === 'sendMessage' && c.params.chat_id === OWNER_ID)
      .slice(sendsBefore);
    expect((reply[0].params.reply_parameters as { message_id: number } | undefined)?.message_id)
      .toBe(401);
  });

  it("群默认 'first' 档: Rich 不可用时 HTML 终稿仍引用原触发消息", async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'off' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([groupMessage({ text: '干活', fromId: 222, messageId: 80, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;

    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        throw new TelegramApiError('sendRichMessage', 404, 'Not Found');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(lane, '⚙️ 工作中 · 11m');
    const progressSend = api.calls.filter(
      (c) => c.method === 'sendMessage' && String(c.params.chat_id) === '-100200',
    );
    expect((progressSend[0].params.reply_parameters as { message_id: number }).message_id).toBe(80);

    await handle.finalize('Rich 不可用后补送出来的答案');

    const answer = api.calls.find(
      (c) =>
        c.method === 'sendMessage' && String(c.params.text ?? '').includes('补送出来的答案'),
    );
    expect(answer).toBeDefined();
    expect((answer!.params.reply_parameters as { message_id: number } | undefined)?.message_id)
      .toBe(80);
  });

  describe('首帧被限流后的引用归属', () => {
    const flood = () => new TelegramApiError('sendMessage', 429, 'Too Many Requests', 22);

    async function twoAskers(): Promise<string> {
      await im.dispose();
      im = new TelegramIM(ctx.host, {
        apiFactory: () => api,
        behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'off' }),
      });
      im.registerIpc();
      const events: IMMessageEvent[] = [];
      im.onMessage((e) => events.push(e));
      await connect();
      api.pushUpdates([
        groupMessage({ text: 'A 问', fromId: 222, messageId: 60, mentionBot: true }),
        groupMessage({ text: 'B 问', fromId: 333, messageId: 61, mentionBot: true }),
      ]);
      await vi.waitFor(() => expect(events).toHaveLength(2));
      expect(events[1].senderId).toBe(events[0].senderId);
      return events[0].senderId;
    }

    const quotedSince = (from: number): Array<[string, number | undefined]> =>
      api.calls
        .slice(from)
        .filter((c) => c.method === 'sendMessage' || c.method === 'sendRichMessage')
        .map((c) => [
          c.method,
          (c.params.reply_parameters as { message_id?: number } | undefined)?.message_id,
        ]);

    it('另一轮已开始: 重发仍引用原轮, 也不消耗另一轮的引用', async () => {
      const lane = await twoAskers();
      const mark = api.calls.length;
      vi.useFakeTimers();
      try {
        const turnA = im.beginOutboundTurn(lane);
        api.failNextCall('sendMessage', flood());
        const startingA = im.startStreamingText(lane, 'A 首帧', { turn: turnA });
        await vi.advanceTimersByTimeAsync(0);
        const turnB = im.beginOutboundTurn(lane);
        await vi.advanceTimersByTimeAsync(22_000);
        const a = await startingA;
        const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
        expect(quotedSince(mark).map(([, id]) => id)).toEqual([60, 60, 61]);
        a.close();
        b.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([true, false])(
      '冷却期直接发终稿(Rich 可用=%s): 引用原轮, 另一轮照常领到自己的引用',
      async (richAvailable) => {
        const lane = await twoAskers();
        if (!richAvailable) {
          const originalCall = api.call.bind(api);
          api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
            if (method === 'sendRichMessage') throw new TelegramApiError(method, 404, 'Not Found');
            return originalCall(method, params, signal);
          }) as FakeApi['call'];
        }
        const finalMethod = richAvailable ? 'sendRichMessage' : 'sendMessage';
        const mark = api.calls.length;
        const turnA = im.beginOutboundTurn(lane);
        api.failNextCall('sendMessage', flood());
        const a = await im.startStreamingText(lane, 'A 首帧', { turn: turnA });
        const turnB = im.beginOutboundTurn(lane);
        await a.finalize('A 的答案');
        const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
        expect(quotedSince(mark)).toEqual([
          ['sendMessage', 60],
          [finalMethod, 60],
          ['sendMessage', 61],
        ]);
        b.close();
      },
    );

    it('冷却期终稿送达后, 原轮的引用视为已用掉', async () => {
      const lane = await twoAskers();
      const turnA = im.beginOutboundTurn(lane);
      api.failNextCall('sendMessage', flood());
      const a = await im.startStreamingText(lane, 'A 首帧', { turn: turnA });
      await a.finalize('A 的答案');
      const mark = api.calls.length;
      await im.sendText(lane, '同轮后续');
      expect(quotedSince(mark)).toEqual([['sendMessage', undefined]]);
    });

    it('没有归属的独立流式: 重发和终稿都不借用活动轮次的引用', async () => {
      const lane = await twoAskers();
      const originalCall = api.call.bind(api);
      api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
        if (method === 'sendRichMessage') throw new TelegramApiError(method, 404, 'Not Found');
        return originalCall(method, params, signal);
      }) as FakeApi['call'];
      const turnA = im.beginOutboundTurn(lane);
      const mark = api.calls.length;
      api.failNextCall('sendMessage', flood());
      const stray = await im.startStreamingText(lane, '转播首帧');
      await stray.finalize('转播内容');
      const a = await im.startStreamingText(lane, 'A 首帧', { turn: turnA });
      expect(quotedSince(mark).map(([, id]) => id)).toEqual([undefined, undefined, 60]);
      a.close();
    });

    it.each([
      { scope: '无归属令牌', turnScoped: false, richAvailable: true },
      { scope: '无归属令牌', turnScoped: false, richAvailable: false },
      { scope: '带归属令牌', turnScoped: true, richAvailable: false },
    ])(
      '引用已被同轮用掉($scope, Rich 可用=$richAvailable): 冷却期终稿不重新挂回旧引用',
      async ({ turnScoped, richAvailable }) => {
        const lane = await twoAskers();
        if (!richAvailable) {
          const originalCall = api.call.bind(api);
          api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
            if (method === 'sendRichMessage') throw new TelegramApiError(method, 404, 'Not Found');
            return originalCall(method, params, signal);
          }) as FakeApi['call'];
        }
        const turn = im.beginOutboundTurn(lane);
        if (!turnScoped) im.endOutboundTurn(turn);
        const a = await im.startStreamingText(lane, undefined, turnScoped ? { turn } : undefined);
        await im.sendText(lane, 'A 的提示');
        const mark = api.calls.length;
        api.failNextCall('sendMessage', flood());
        a.replace('A 首帧');
        await vi.waitFor(() => expect(quotedSince(mark)).toHaveLength(1), { timeout: 4_000 });
        await a.finalize('A 的答案');
        expect(quotedSince(mark)).toEqual([
          ['sendMessage', undefined],
          [richAvailable ? 'sendRichMessage' : 'sendMessage', undefined],
        ]);
      },
    );

    it.each([true, false])(
      '首帧被限流后引用被同群另一条消息用掉(Rich 可用=%s): 终稿不再引用同一条',
      async (richAvailable) => {
        const lane = await twoAskers();
        if (!richAvailable) {
          const originalCall = api.call.bind(api);
          api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
            if (method === 'sendRichMessage') throw new TelegramApiError(method, 404, 'Not Found');
            return originalCall(method, params, signal);
          }) as FakeApi['call'];
        }
        const turnA = richAvailable ? undefined : im.beginOutboundTurn(lane);
        const mark = api.calls.length;
        api.failNextCall('sendMessage', flood());
        const a = await im.startStreamingText(lane, 'A 首帧', turnA ? { turn: turnA } : undefined);
        await im.sendText(lane, 'A 的提示');
        await a.finalize('A 的答案');
        expect(quotedSince(mark)).toEqual([
          ['sendMessage', 60],
          ['sendMessage', 60],
          [richAvailable ? 'sendRichMessage' : 'sendMessage', undefined],
        ]);
      },
    );

    it('首帧被限流后引用被同群另一条消息用掉: 首帧重发也不再引用同一条', async () => {
      const lane = await twoAskers();
      const turnA = im.beginOutboundTurn(lane);
      const mark = api.calls.length;
      vi.useFakeTimers();
      try {
        api.failNextCall('sendMessage', flood());
        const startingA = im.startStreamingText(lane, 'A 首帧', { turn: turnA });
        await vi.advanceTimersByTimeAsync(0);
        await im.sendText(lane, 'A 的提示');
        await vi.advanceTimersByTimeAsync(22_000);
        const a = await startingA;
        expect(quotedSince(mark).map(([, id]) => id)).toEqual([60, 60, undefined]);
        a.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('引用已被同轮用掉: 重发不再引用, 也不借用另一轮', async () => {
      const lane = await twoAskers();
      const turnA = im.beginOutboundTurn(lane);
      await im.sendText(lane, 'A 的提示');
      const mark = api.calls.length;
      vi.useFakeTimers();
      try {
        api.failNextCall('sendMessage', flood());
        const startingA = im.startStreamingText(lane, 'A 首帧', { turn: turnA });
        await vi.advanceTimersByTimeAsync(0);
        const turnB = im.beginOutboundTurn(lane);
        await vi.advanceTimersByTimeAsync(22_000);
        const a = await startingA;
        const b = await im.startStreamingText(lane, 'B 首帧', { turn: turnB });
        expect(quotedSince(mark).map(([, id]) => id)).toEqual([undefined, undefined, 61]);
        a.close();
        b.close();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("回挂档位 off 时, HTML 终稿不带 reply_parameters", async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'off', replyQuoteDm: 'off' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([groupMessage({ text: '干活', fromId: 222, messageId: 81, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;

    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        throw new TelegramApiError('sendRichMessage', 404, 'Not Found');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(lane, '⚙️ 工作中 · 3m');
    await handle.finalize('off 档的答案');

    const answer = api.calls.find(
      (c) => c.method === 'sendMessage' && String(c.params.text ?? '').includes('off 档的答案'),
    );
    expect(answer).toBeDefined();
    expect(answer!.params.reply_parameters).toBeUndefined();
  });

  it("群 'all' 档: HTML 终稿同样挂回, 档位语义不被回落破坏", async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'all', replyQuoteDm: 'off' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([groupMessage({ text: '干活', fromId: 222, messageId: 82, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;

    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        throw new TelegramApiError('sendRichMessage', 404, 'Not Found');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(lane, '⚙️ 工作中 · 2m');
    await handle.finalize('all 档补送的答案');

    const groupSends = api.calls.filter(
      (c) => c.method === 'sendMessage' && String(c.params.chat_id) === '-100200',
    );
    expect(groupSends.length).toBeGreaterThanOrEqual(2);
    for (const call of groupSends) {
      expect((call.params.reply_parameters as { message_id: number } | undefined)?.message_id)
        .toBe(82);
    }
  });

  it('429 退避期间被 dispose: 不再发第二次请求, 也不留后台重试', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    let sendAttempts = 0;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage') {
        sendAttempts += 1;
        throw new TelegramApiError('sendMessage', 429, 'Too Many Requests: retry after 26', 26);
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    vi.useFakeTimers();
    try {
      const sending = im.sendText(OWNER_ID, '停止边界').catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sendAttempts).toBe(1);
      await im.dispose();
      await vi.advanceTimersByTimeAsync(120_000);
      const outcome = await sending;
      expect(outcome).toBeInstanceOf(TelegramApiError);
      expect(sendAttempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(sendAttempts).toBe(1));
  });

  it('换 owner 后终稿发送与清理都不再触碰旧回合', async () => {
    await connect();
    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 5m');
    const callsBefore = api.calls.length;

    await ctx.handlers.get('telegramBot:set-config')!({ ownerUserId: '777888' });

    await expect(handle.finalize('旧回合的终稿')).rejects.toThrow(/round abandoned/);

    const after = api.calls.slice(callsBefore);
    expect(after.filter((c) => c.method === 'editMessageText')).toEqual([]);
    expect(after.filter((c) => c.method === 'deleteMessage')).toEqual([]);
    expect(after.filter((c) => c.method === 'sendMessage')).toEqual([]);
    expect(after.filter((c) => c.method === 'sendRichMessage')).toEqual([]);
  });

  it('换 owner 后的 NO_REPLY 沉默不再删旧回合的占位消息', async () => {
    await connect();
    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 30s');
    const callsBefore = api.calls.length;
    await ctx.handlers.get('telegramBot:set-config')!({ ownerUserId: '777889' });

    await handle.finalize('NO_REPLY');
    expect(api.calls.slice(callsBefore).filter((c) => c.method === 'deleteMessage')).toEqual([]);
  });

  it('多组图片中途换 owner: 第一组之后不再向旧 chat 出站', async () => {
    await connect();
    const paths = Array.from({ length: 11 }, (_, i) => {
      const p = path.join(tmpDir, `g${i}.png`);
      fs.writeFileSync(p, 'fake-png');
      return p;
    });
    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 6m');
    for (const p of paths) handle.addExtraImageAbsPath?.(p);

    const originalForm = api.callForm.bind(api);
    let groups = 0;
    api.callForm = (async (method: string, form: FormData, signal?: AbortSignal) => {
      const result = await originalForm(method, form, signal);
      if (method === 'sendMediaGroup') {
        groups += 1;
        if (groups === 1) {
          await ctx.handlers.get('telegramBot:set-config')!({ ownerUserId: '777890' });
        }
      }
      return result;
    }) as FakeApi['callForm'];

    await expect(handle.finalize('十一张图的回答')).rejects.toThrow(/round abandoned/);
    expect(groups).toBe(1);
    expect(api.calls.filter((c) => c.method === 'sendMediaGroup')).toHaveLength(1);
  });

  it('合法 retry_after 超过 60s 时不提前重试(不再有固定上限)', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    let attempts = 0;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage') {
        attempts += 1;
        if (attempts === 1) {
          throw new TelegramApiError('sendMessage', 429, 'Too Many Requests: retry after 180', 180);
        }
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    vi.useFakeTimers();
    try {
      const sending = im.sendText(OWNER_ID, 'bot-wide flood');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(120_000);
      await sending;
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retry_after 缺失或非法时走兜底退避(3s)', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    let attempts = 0;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage') {
        attempts += 1;
        if (attempts === 1) throw new TelegramApiError('sendMessage', 429, 'Too Many Requests');
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    vi.useFakeTimers();
    try {
      const sending = im.sendText(OWNER_ID, '无 retry_after');
      await vi.advanceTimersByTimeAsync(3_000);
      await sending;
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('HTML 终稿首段成功后才换 owner: 剩余分段与图片同样不再发给旧 userId', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    let ownerSwitched = false;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        throw new TelegramApiError('sendRichMessage', 404, 'Not Found');
      }
      const result = await originalCall(method, params, signal);
      if (
        method === 'sendMessage' &&
        String(params?.text ?? '').includes('第一段') &&
        !ownerSwitched
      ) {
        ownerSwitched = true;
        await ctx.handlers.get('telegramBot:set-config')!({ ownerUserId: '444555' });
      }
      return result;
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 7m');
    const long = `第一段${'甲'.repeat(4200)}\n\n第二段尾巴`;
    await handle.finalize(long).catch(() => {});

    expect(ownerSwitched).toBe(true);
    const tailSends = api.calls.filter(
      (c) => c.method === 'sendMessage' && String(c.params.text ?? '').includes('第二段尾巴'),
    );
    expect(tailSends).toEqual([]);
    expect(
      api.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === '444555'),
    ).toEqual([]);
  });

  it('补送成功后换 owner: 受管图片不再上传(sendPhoto / sendMediaGroup 都不发)', async () => {
    await connect();
    const imgPath = path.join(tmpDir, 'shot.png');
    fs.writeFileSync(imgPath, 'fake-png');
    const originalCall = api.call.bind(api);
    let ownerSwitched = false;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'editMessageText') {
        throw new TelegramApiError('editMessageText', 429, 'Too Many Requests: retry after 26', 26);
      }
      const result = await originalCall(method, params, signal);
      if (method === 'sendMessage' && String(params?.text ?? '').includes('带图答案')) {
        ownerSwitched = true;
        await ctx.handlers.get('telegramBot:set-config')!({ ownerUserId: '444556' });
      }
      return result;
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 4m');
    handle.addExtraImageAbsPath?.(imgPath);
    vi.useFakeTimers();
    try {
      const finalized = handle.finalize('带图答案').catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(120_000);
      await finalized;
    } finally {
      vi.useRealTimers();
    }

    expect(ownerSwitched).toBe(true);
    expect(
      api.calls.filter((c) => c.method === 'sendPhoto' || c.method === 'sendMediaGroup'),
    ).toEqual([]);
  });

  it('退避期间只换 owner(api 对象不变): 旧回合的答案不发给已失权的旧 userId', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendRichMessage') {
        throw new TelegramApiError('sendRichMessage', 429, 'Too Many Requests: retry after 26', 26);
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    const handle = await im.startStreamingText(OWNER_ID, '⚙️ 工作中 · 9m');
    const progressMessageId = handle.messageId;
    const answer = '旧 owner 那一轮的完整答案';

    vi.useFakeTimers();
    try {
      const finalized = handle.finalize(answer).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      await ctx.handlers.get('telegramBot:set-config')!({ ownerUserId: '222333' });
      await vi.advanceTimersByTimeAsync(120_000);
      const outcome = await finalized;
      expect(
        api.calls
          .filter((c) => c.method === 'sendMessage')
          .map((c) => String(c.params.text ?? ''))
          .filter((text) => text.includes('完整答案')),
      ).toEqual([]);
      expect(outcome).toBeInstanceOf(Error);
      expect(String(outcome)).toMatch(/round abandoned/);
    } finally {
      vi.useRealTimers();
    }

    expect(api.calls.filter((c) => c.method === 'deleteMessage')).toEqual([]);
    expect(progressMessageId).not.toBe('');
    expect(
      api.calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === '222333'),
    ).toEqual([]);
  });

  it('dispose() 后重新 init(): 退避重试在新世代恢复可用', async () => {
    await connect();
    await im.dispose();
    await im.init();
    expect(im.getStatus()).toEqual({ kind: 'connected', appId: String(BOT.id) });

    const originalCall = api.call.bind(api);
    let sendAttempts = 0;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage') {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          throw new TelegramApiError('sendMessage', 429, 'Too Many Requests: retry after 26', 26);
        }
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    vi.useFakeTimers();
    try {
      const sending = im.sendText(OWNER_ID, '新世代的出站');
      await vi.advanceTimersByTimeAsync(26_000);
      await sending;
    } finally {
      vi.useRealTimers();
    }
    expect(sendAttempts).toBe(2);
  });

  it('dispose 收尾窗口里的出站: 已取消信号不再干等满整个退避', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    let sendAttempts = 0;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage') {
        sendAttempts += 1;
        throw new TelegramApiError('sendMessage', 429, 'Too Many Requests: retry after 26', 26);
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    vi.useFakeTimers();
    try {
      const disposing = im.dispose();
      const sending = im.sendText(OWNER_ID, '收尾窗口的出站').catch((err: unknown) => err);
      await disposing;
      expect(await sending).toBeInstanceOf(TelegramApiError);
      expect(sendAttempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('429 退避期间下线(stopPolling): 不再发第二次请求', async () => {
    await connect();
    const originalCall = api.call.bind(api);
    let sendAttempts = 0;
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendMessage') {
        sendAttempts += 1;
        throw new TelegramApiError('sendMessage', 429, 'Too Many Requests: retry after 26', 26);
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];

    vi.useFakeTimers();
    try {
      const sending = im.sendText(OWNER_ID, '下线边界').catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sendAttempts).toBe(1);
      await ctx.handlers.get('telegramBot:set-online')!({ online: false });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await sending).toBeInstanceOf(TelegramApiError);
      expect(sendAttempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("群 'all' 档: 目标保留整轮, 每条出站都挂回", async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'all', replyQuoteDm: 'off' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([groupMessage({ text: '干活', fromId: 222, messageId: 60, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;
    await im.startStreamingText(lane);
    await im.sendText(lane, '第一条');
    await im.sendText(lane, '第二条');
    const groupSends = api.calls.filter(
      (c) => c.method === 'sendMessage' && String(c.params.chat_id) === '-100200',
    );
    expect(groupSends.length).toBeGreaterThanOrEqual(2);
    for (const call of groupSends) {
      expect((call.params.reply_parameters as { message_id: number } | undefined)?.message_id)
        .toBe(60);
    }
  });

  function groupQuotedSince(from: number): Array<number | undefined> {
    return api.calls
      .slice(from)
      .filter(
        (c) =>
          (c.method === 'sendMessage' || c.method === 'sendRichMessage') &&
          String(c.params.chat_id) === '-100200',
      )
      .map((c) => (c.params.reply_parameters as { message_id?: number } | undefined)?.message_id);
  }

  async function connectAllQuoteGroup(): Promise<{ events: IMMessageEvent[] }> {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'all', replyQuoteDm: 'off' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    return { events };
  }

  it('durably admits owner group input before advancing offset and selects its original quote', async () => {
    const { events } = await connectAllQuoteGroup();
    let finish!: (accepted: boolean) => void;
    const admit = vi.fn((event: IMMessageEvent) => new Promise<boolean>(resolve => { finish = resolve; }));
    im.installInboundAdmission(admit);
    api.pushUpdates([groupMessage({ text: 'owner group', fromId: 111, messageId: 80, mentionBot: true })]);
    try {
      await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
      const event = admit.mock.calls[0][0];
      expect(event.speaker?.isOwner).toBe(true);
      expect(event.telegramHistoryTrigger?.message_id).toBe(80);
      expect(im.inboxGroupAuthority(event)).toBeTruthy();
      expect(api.calls.filter(call => call.method === 'getUpdates').every(call => Number(call.params.offset) <= 80)).toBe(true);
      expect(events).toHaveLength(0);
      finish(true);
      await vi.waitFor(() => expect(api.calls.some(call => call.method === 'getUpdates' && Number(call.params.offset) === 81)).toBe(true));
      const turn = im.beginOutboundTurn(event.senderId, event.messageId);
      const mark = api.calls.length;
      const stream = await im.startStreamingText(event.senderId, undefined, { turn });
      await stream.finalize('original reply');
      expect(groupQuotedSince(mark)).toContain(80);
      im.endOutboundTurn(turn);
      expect(events).toHaveLength(0);
    } finally { finish?.(true); }
  });

  it("issue #1558 群 'all' 档: 交互卡前收口后 B 的排队提示挂回 B 自己, A 续流仍挂回 A, B 的 turn 领到 B", async () => {
    const { events } = await connectAllQuoteGroup();
    api.pushUpdates([groupMessage({ text: 'A 问', fromId: 222, messageId: 70, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;

    const turnA = im.beginOutboundTurn(lane);
    const first = await im.startStreamingText(lane, undefined, { turn: turnA });
    await first.finalize('A 等待确认');

    api.pushUpdates([groupMessage({ text: 'B 问', fromId: 333, messageId: 71, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    let mark = api.calls.length;
    await im.sendMarkdownText(lane, '你排在第 1 位', { replyToMessageId: events[1].messageId });
    expect(groupQuotedSince(mark)).toEqual([71]);

    mark = api.calls.length;
    const resumed = await im.startStreamingText(lane, undefined, { turn: turnA });
    await resumed.finalize('A 的续答');
    const quotedA = groupQuotedSince(mark);
    expect(quotedA.length).toBeGreaterThan(0);
    expect(quotedA.every((id) => id === 70)).toBe(true);
    im.endOutboundTurn(turnA);
    im.endOutboundTurn(turnA);

    mark = api.calls.length;
    const turnB = im.beginOutboundTurn(lane);
    const b = await im.startStreamingText(lane, undefined, { turn: turnB });
    await b.finalize('B 的答案');
    const quotedB = groupQuotedSince(mark);
    expect(quotedB.length).toBeGreaterThan(0);
    expect(quotedB.every((id) => id === 71)).toBe(true);
    im.endOutboundTurn(turnB);
  });

  it("issue #1558 私聊 'first' 档: 首段流式消耗槽位后, 同 turn 交互续流的终稿仍挂回原提问", async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'first' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([privateMessage('提问', 111, 500)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const dmQuotedSince = (from: number) =>
      api.calls
        .slice(from)
        .filter((c) => (c.method === 'sendMessage' || c.method === 'sendRichMessage') && c.params.chat_id === OWNER_ID)
        .map((c) => (c.params.reply_parameters as { message_id?: number } | undefined)?.message_id);

    const turn = im.beginOutboundTurn(OWNER_ID);
    const first = await im.startStreamingText(OWNER_ID, undefined, { turn });
    await first.finalize('第一段(交互前)');
    let mark = api.calls.length;
    const resumed = await im.startStreamingText(OWNER_ID, undefined, { turn });
    await resumed.finalize('交互后的续答');
    const quoted = dmQuotedSince(mark);
    expect(quoted.length).toBeGreaterThan(0);
    expect(quoted[quoted.length - 1]).toBe(500);
    im.endOutboundTurn(turn);

    api.pushUpdates([privateMessage('再问', 111, 501)]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    mark = api.calls.length;
    const turn2 = im.beginOutboundTurn(OWNER_ID);
    const h2 = await im.startStreamingText(OWNER_ID, undefined, { turn: turn2 });
    await h2.finalize('第二轮答案');
    const quoted2 = dmQuotedSince(mark);
    expect(quoted2[quoted2.length - 1]).toBe(501);
    im.endOutboundTurn(turn2);
  });

  it("issue #1558: begin → end → 无新入站再 begin(SESSION_RUNNING 回队重试), 流式仍挂回原提问", async () => {
    const { events } = await connectAllQuoteGroup();
    api.pushUpdates([groupMessage({ text: 'A 问', fromId: 222, messageId: 80, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;

    const first = im.beginOutboundTurn(lane);
    im.endOutboundTurn(first);
    const retry = im.beginOutboundTurn(lane);
    const mark = api.calls.length;
    const h = await im.startStreamingText(lane, undefined, { turn: retry });
    await h.finalize('重试后的答案');
    const quoted = groupQuotedSince(mark);
    expect(quoted.length).toBeGreaterThan(0);
    expect(quoted.every((id) => id === 80)).toBe(true);
    im.endOutboundTurn(retry);
  });

  it('issue #1558: 活动 turn 期间无归属的独立流式(调度转播)不领取队列、不改向 turn 目标', async () => {
    const { events } = await connectAllQuoteGroup();
    api.pushUpdates([groupMessage({ text: 'A 问', fromId: 222, messageId: 70, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;

    const turnA = im.beginOutboundTurn(lane);
    const a = await im.startStreamingText(lane, undefined, { turn: turnA });
    a.replace('A 的第一段');
    await vi.waitFor(() => expect(groupQuotedSince(0)).toEqual([70]), { timeout: 3_000, interval: 50 });

    api.pushUpdates([groupMessage({ text: 'C 问', fromId: 444, messageId: 72, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(2));

    let mark = api.calls.length;
    const stray = await im.startStreamingText(lane);
    await stray.finalize('调度转播内容');
    const quotedStray = groupQuotedSince(mark);
    expect(quotedStray.length).toBeGreaterThan(0);
    expect(quotedStray.every((id) => id === undefined)).toBe(true);

    mark = api.calls.length;
    await a.finalize('A 的最终答案');
    const quotedA = groupQuotedSince(mark);
    expect(quotedA.length).toBeGreaterThan(0);
    expect(quotedA.every((id) => id === 70)).toBe(true);
    im.endOutboundTurn(turnA);

    mark = api.calls.length;
    const turnC = im.beginOutboundTurn(lane);
    const c = await im.startStreamingText(lane, undefined, { turn: turnC });
    await c.finalize('C 的答案');
    expect(groupQuotedSince(mark).every((id) => id === 72)).toBe(true);
    im.endOutboundTurn(turnC);
  });

  it("群 'all' 档: A 流式期间 B 排队发提示, A 剩下的答案不能改挂到 B", async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'all', replyQuoteDm: 'off' }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();

    api.pushUpdates([groupMessage({ text: 'A 问', fromId: 222, messageId: 70, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const lane = events[0].senderId;
    const handle = await im.startStreamingText(lane);
    handle.replace('A 的第一段');
    await vi.waitFor(
      () => {
        expect(
          api.calls.some(
            (c) => c.method === 'sendMessage' && String(c.params.chat_id) === '-100200',
          ),
        ).toBe(true);
      },
      { timeout: 3_000, interval: 50 },
    );

    api.pushUpdates([groupMessage({ text: 'B 问', fromId: 333, messageId: 71, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await im.sendMarkdownText(lane, '你排在第 1 位');

    await handle.finalize('A 的最终答案');
    const isGroupSend = (c: { method: string; params: Record<string, unknown> }) =>
      (c.method === 'sendMessage' || c.method === 'sendRichMessage') &&
      String(c.params.chat_id) === '-100200';
    const quoted = api.calls
      .filter(isGroupSend)
      .map((c) => (c.params.reply_parameters as { message_id: number } | undefined)?.message_id);
    expect(quoted.length).toBeGreaterThanOrEqual(2);
    expect(quoted.every((id) => id === 70)).toBe(true);

    const beforeB = api.calls.filter(isGroupSend).length;
    const bHandle = await im.startStreamingText(lane);
    await bHandle.finalize('B 的答案');
    const bSends = api.calls.filter(isGroupSend).slice(beforeB);
    expect((bSends[0].params.reply_parameters as { message_id: number } | undefined)?.message_id)
      .toBe(71);
  });

  it('全响应·自主判断: always 群未召唤消息进 ambient turn, 表情静默, NO_REPLY 删占位', async () => {
    await im.dispose();
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({
        emojiReactions: 'minimal',
        replyQuoteGroup: 'first',
        replyQuoteDm: 'off',
        groupActivation: { '-100200': 'always' },
      }),
    });
    im.registerIpc();
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([groupMessage({ text: '今天天气不错', fromId: 222, messageId: 50 })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].ambient).toBe(true);
    expect(events[0].senderId).toBe('g/-100200');
    expect(await im.reactToMessage('-100200|50', '👀')).toBeNull();
    api.pushUpdates([groupMessage({ text: '/new', fromId: 222, messageId: 51 })]);
    // real-wait: let the production command dispatch debounce settle before asserting no event.
    await new Promise((r) => setTimeout(r, 100));
    expect(events).toHaveLength(1);
    const sendsBefore = api.calls.filter((c) => c.method === 'sendMessage').length;
    const handle = await im.startStreamingText('g/-100200');
    handle.replace('NO_REPLY');
    await handle.finalize('NO_REPLY');
    expect(api.calls.filter((c) => c.method === 'sendMessage').length).toBe(sendsBefore);
    expect(api.calls.some((c) => c.method === 'deleteMessage')).toBe(false);
    expect(
      api.calls.some(
        (c) => c.method === 'editMessageText' || c.method === 'sendRichMessage',
      ),
    ).toBe(false);
  });

  it('typing: DM 与群触发都持续 typing, 首条真实消息发出即停', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    api.pushUpdates([privateMessage('查个东西', 111, 97)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await vi.waitFor(() => {
      expect(
        api.calls.some((c) => c.method === 'sendChatAction' && c.params.chat_id === '111'),
      ).toBe(true);
    });
    await im.sendText(OWNER_ID, '答复');
    const countAfterSend = api.calls.filter((c) => c.method === 'sendChatAction').length;
    // real-wait: allow the production typing loop interval to elapse after the reply.
    await new Promise((r) => setTimeout(r, 120));
    expect(api.calls.filter((c) => c.method === 'sendChatAction').length).toBe(countAfterSend);
    api.pushUpdates([groupMessage({ text: '帮个忙', fromId: 111, messageId: 98, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await vi.waitFor(() => {
      expect(
        api.calls.some((c) => c.method === 'sendChatAction' && c.params.chat_id === '-100200'),
      ).toBe(true);
    });
  });

  it('授权卡转私聊时也停掉原群的 typing loop(否则群里一直显示正在输入)', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    vi.useFakeTimers();
    try {
      api.pushUpdates([
        groupMessage({ text: '改个文件', fromId: 111, messageId: 99, mentionBot: true }),
      ]);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      await vi.waitFor(() => {
        expect(
          api.calls.some((c) => c.method === 'sendChatAction' && c.params.chat_id === '-100200'),
        ).toBe(true);
      });

      await im.sendInteractiveCard(
        events[0].senderId,
        { title: '需要授权', body: '改 src/app.ts？', buttons: [{ id: 'allow', label: '允许' }] },
        { deliverToOwnerDm: true, ownerDmNote: '群聊里的任务需要你授权。' },
      );
      const groupTypingAfterCard = api.calls.filter(
        (c) => c.method === 'sendChatAction' && c.params.chat_id === '-100200',
      ).length;
      await vi.advanceTimersByTimeAsync(4_700);
      expect(
        api.calls.filter((c) => c.method === 'sendChatAction' && c.params.chat_id === '-100200')
          .length,
      ).toBe(groupTypingAfterCard);
    } finally {
      vi.useRealTimers();
    }
  });

  it('group question buttons and replies belong to the requester, not the bot account owner', async () => {
    await connect();
    const seen: IMCardActionEvent[] = [];
    const messages: IMMessageEvent[] = [];
    im.onCardAction(event => { seen.push(event); });
    im.onMessage(event => { messages.push(event); });
    const sent = await im.sendInteractiveCard('g/-100200/77', {
      body: 'Which format?', buttons: [{ id: 'aq:test:0:0:0', label: 'PDF' }],
    }, { questionRespondentId: '222' });
    const call = api.calls.filter(c => c.method === 'sendMessage').at(-1)!;
    expect(call.params.chat_id).toBe('-100200');
    expect(call.params.message_thread_id).toBe(77);
    const token = (call.params.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0][0].callback_data;
    const messageId = Number(sent.messageId.split('|')[1]);
    let seq = 200;
    const press = (fromId: number, target = messageId): TgUpdate => ({ update_id: ++seq, callback_query: {
      id: `question-${seq}`, from: { id: fromId, is_bot: false, first_name: 'U' }, data: token,
      message: { message_id: target, date: nowSec(), chat: { id: -100200, type: 'supergroup' },
        message_thread_id: 77, is_topic_message: true },
    } });
    api.pushUpdates([press(111), press(333), press(222, messageId + 1)]);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(seen).toHaveLength(0);
    api.pushUpdates([press(222)]);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ senderId: 'g/-100200/77', messageId: sent.messageId, buttonId: 'aq:test:0:0:0' });
    const reply = (fromId: number): TgUpdate => {
      const update = groupMessage({ fromId, messageId: ++seq, text: 'PDF', threadId: 77 });
      update.message!.reply_to_message = { message_id: messageId, date: nowSec(), from: BOT,
        chat: { id: -100200, type: 'supergroup' }, text: 'Which format?' };
      return update;
    };
    api.pushUpdates([reply(111), reply(333)]);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(messages).toHaveLength(0);
    api.pushUpdates([reply(222)]);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(messages).toHaveLength(0);
    expect(seen[1]).toMatchObject({ messageId: sent.messageId, buttonId: 'question:reply', actorIsOwner: false, payload: { answerText: 'PDF' } });
    await im.updateInteractiveCard(sent.messageId, { body: 'Answered', buttons: [] },
      { questionRespondentId: '222', questionClosed: true });
    api.pushUpdates([reply(111), reply(333)]);
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(seen).toHaveLength(2);
    api.pushUpdates([{ update_id: ++seq, my_chat_member: {
      chat: { id: -100200, type: 'supergroup', title: 'Ops' },
      from: { id: 111, is_bot: false, first_name: 'U' }, date: nowSec(),
      old_chat_member: { status: 'member', user: BOT }, new_chat_member: { status: 'left', user: BOT },
    } }]);
    await new Promise(resolve => setTimeout(resolve, 30));
    api.pushUpdates([press(222)]);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(seen).toHaveLength(2);
    await connect();
    await expect(im.updateInteractiveCard(sent.messageId, { body: 'Answered', buttons: [] },
      { questionRespondentId: '222' })).rejects.toThrow('expired connection');
  });

  describe('失效回调的卡片收口', () => {
    const NOTICE = 'NOTICE-EXPIRED';

    beforeEach(async () => {
      await im.dispose();
      im = new TelegramIM(ctx.host, { apiFactory: () => api, expiredCardNotice: NOTICE });
      im.registerIpc();
      api.calls.length = 0;
    });

    function callbackUpdate(args: {
      data: string;
      fromId: number;
      updateId: number;
      queryId?: string;
      keyboard?: string[];
    }): TgUpdate {
      return {
        update_id: args.updateId,
        callback_query: {
          id: args.queryId ?? `cbq-${args.updateId}`,
          from: { id: args.fromId, is_bot: false, first_name: 'U' },
          message: {
            message_id: 55,
            chat: { id: args.fromId, type: 'private' },
            date: nowSec(200),
            ...(args.keyboard
              ? {
                  reply_markup: {
                    inline_keyboard: args.keyboard.map((d) => [{ callback_data: d }]),
                  },
                }
              : {}),
          },
          data: args.data,
        },
      };
    }

    it('ref 失效: 唯一一次应答带过期 alert, 并清掉该消息的键盘', async () => {
      await connect();
      api.calls.length = 0;
      api.pushUpdates([
        callbackUpdate({
          data: 'cbr:gone-after-restart',
          fromId: 111,
          updateId: 9,
          keyboard: ['cbr:gone-after-restart'],
        }),
      ]);

      await vi.waitFor(() =>
        expect(api.calls.some((c) => c.method === 'editMessageReplyMarkup')).toBe(true),
      );
      const answers = api.calls.filter((c) => c.method === 'answerCallbackQuery');
      expect(answers).toHaveLength(1);
      expect(answers[0].params).toMatchObject({ text: NOTICE, show_alert: true });
      expect(api.calls.find((c) => c.method === 'editMessageReplyMarkup')!.params).toMatchObject({
        chat_id: 111,
        message_id: 55,
        reply_markup: { inline_keyboard: [] },
      });
    });

    it('同卡还有能解开的按钮时只提示、不清键盘(token 是逐个淘汰的)', async () => {
      await connect();
      const live = encodeCallbackData('deny', { requestId: 'req-multi' });
      api.calls.length = 0;
      api.pushUpdates([
        callbackUpdate({
          data: 'cbr:evicted-one',
          fromId: 111,
          updateId: 12,
          keyboard: ['cbr:evicted-one', live],
        }),
      ]);

      await vi.waitFor(() =>
        expect(api.calls.filter((c) => c.method === 'answerCallbackQuery')).toHaveLength(1),
      );
      expect(api.calls.some((c) => c.method === 'editMessageReplyMarkup')).toBe(false);
    });

    it('整卡的 token 都解不开才清键盘', async () => {
      await connect();
      api.calls.length = 0;
      api.pushUpdates([
        callbackUpdate({
          data: 'cbr:evicted-a',
          fromId: 111,
          updateId: 13,
          keyboard: ['cbr:evicted-a', 'cbr:evicted-b'],
        }),
      ]);

      await vi.waitFor(() =>
        expect(api.calls.some((c) => c.method === 'editMessageReplyMarkup')).toBe(true),
      );
      expect(api.calls.find((c) => c.method === 'editMessageReplyMarkup')!.params).toMatchObject({
        reply_markup: { inline_keyboard: [] },
      });
    });

    it('容量淘汰后同卡幸存按钮仍可用: 不清键盘且照常派发', async () => {
      await connect();
      const evicted = encodeCallbackData('allow', { requestId: 'req-old' });
      for (let i = 0; i < 512; i += 1) encodeCallbackData('filler', { n: i });
      const survivor = encodeCallbackData('deny', { requestId: 'req-old' });

      const seen: IMCardActionEvent[] = [];
      im.onCardAction((e) => void seen.push(e));
      api.calls.length = 0;
      api.pushUpdates([
        callbackUpdate({
          data: evicted,
          fromId: 111,
          updateId: 14,
          keyboard: [evicted, survivor],
        }),
      ]);
      await vi.waitFor(() =>
        expect(api.calls.filter((c) => c.method === 'answerCallbackQuery')).toHaveLength(1),
      );
      expect(api.calls.find((c) => c.method === 'answerCallbackQuery')!.params).toMatchObject({
        text: NOTICE,
        show_alert: true,
      });
      expect(api.calls.some((c) => c.method === 'editMessageReplyMarkup')).toBe(false);

      api.pushUpdates([
        callbackUpdate({ data: survivor, fromId: 111, updateId: 15, keyboard: [evicted, survivor] }),
      ]);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toMatchObject({ buttonId: 'deny', payload: { requestId: 'req-old' } });
    });

    it('ref 有效: 应答一次(不带 alert)并派发给卡片处理器, 不动键盘', async () => {
      await connect();
      const seen: IMCardActionEvent[] = [];
      im.onCardAction((e) => void seen.push(e));
      api.calls.length = 0;
      const data = encodeCallbackData('allow', { requestId: 'req-1' });
      api.pushUpdates([callbackUpdate({ data, fromId: 111, updateId: 10 })]);

      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toMatchObject({ buttonId: 'allow', payload: { requestId: 'req-1' } });
      const answers = api.calls.filter((c) => c.method === 'answerCallbackQuery');
      expect(answers).toHaveLength(1);
      expect(answers[0].params.text).toBeUndefined();
      expect(api.calls.some((c) => c.method === 'editMessageReplyMarkup')).toBe(false);
    });

    it('非 owner 点按: 只消 loading, 不派发也不改别人看到的卡片', async () => {
      await connect();
      const seen: IMCardActionEvent[] = [];
      im.onCardAction((e) => void seen.push(e));
      api.calls.length = 0;
      api.pushUpdates([callbackUpdate({ data: 'cbr:whatever', fromId: 222, updateId: 11 })]);

      await vi.waitFor(() =>
        expect(api.calls.filter((c) => c.method === 'answerCallbackQuery')).toHaveLength(1),
      );
      expect(api.calls[api.calls.length - 1].params.text).toBeUndefined();
      expect(seen).toHaveLength(0);
      expect(api.calls.some((c) => c.method === 'editMessageReplyMarkup')).toBe(false);
    });

    it('HTML 编辑失败退回纯文本时仍带上空键盘(否则收口卡片的按钮还在)', async () => {
      await connect();
      api.calls.length = 0;
      api.failNextCall(
        'editMessageText',
        new TelegramApiError('editMessageText', 400, "can't parse entities"),
      );
      await im.updateInteractiveCard(encodeMessageId('111', '55'), {
        body: '已过期',
        buttons: [],
      });

      const edits = api.calls.filter((c) => c.method === 'editMessageText');
      expect(edits).toHaveLength(2);
      expect(edits[1].params.parse_mode).toBeUndefined();
      expect(edits[1].params.reply_markup).toEqual({ inline_keyboard: [] });
    });
  });

  describe('离线期积压消息(stale update)', () => {

    it('隔夜私聊消息不再起 turn', async () => {
      const events: IMMessageEvent[] = [];
      im.onMessage((e) => events.push(e));
      await connect();
      api.pushUpdates([
        privateMessage('昨晚发的', Number(OWNER_ID), 80, 8 * 3_600),
        privateMessage('刚发的', Number(OWNER_ID), 81),
      ]);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]).toMatchObject({ text: '刚发的' });
      // real-wait: cross the production stale-message quiet period before checking for duplicates.
      await new Promise((r) => setTimeout(r, 200));
      expect(events).toHaveLength(1);
    });

    it('陌生人的陈旧私聊不再收到「我不认识你」', async () => {
      await connect();
      const before = api.calls.filter((c) => c.method === 'sendMessage').length;
      api.pushUpdates([privateMessage('在吗', 999, 82, 8 * 3_600)]);
      // real-wait: cross the production stale-message rejection window before checking for output.
      await new Promise((r) => setTimeout(r, 300));
      expect(api.calls.filter((c) => c.method === 'sendMessage').length).toBe(before);
    });

    it('陈旧群消息仍进历史池, 但不再唤起回答', async () => {
      const events: IMMessageEvent[] = [];
      const windowEntries: TelegramGroupWindowEntry[] = [];
      im.onMessage((e) => events.push(e));
      im.onGroupWindowMessage((e) => windowEntries.push(e));
      await connect();
      api.pushUpdates([
        groupMessage({ text: '昨晚问的', fromId: 111, messageId: 83, mentionBot: true, ageSec: 8 * 3_600 }),
        groupMessage({ text: '刚问的', fromId: 111, messageId: 84, mentionBot: true }),
      ]);
      await vi.waitFor(() => expect(windowEntries).toHaveLength(2));
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]).toMatchObject({ text: '刚问的' });
    });

    it('阈值内的离线积压照常处理 —— 短暂离线不误杀', async () => {
      const events: IMMessageEvent[] = [];
      im.onMessage((e) => events.push(e));
      await connect();
      api.pushUpdates([privateMessage('二十分钟前发的', Number(OWNER_ID), 85, 20 * 60)]);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]).toMatchObject({ text: '二十分钟前发的' });
    });

    it('时间戳缺失按新鲜处理 —— 拦错比多回一条严重', async () => {
      const events: IMMessageEvent[] = [];
      im.onMessage((e) => events.push(e));
      await connect();
      const update = privateMessage('没有时间戳', Number(OWNER_ID), 86);
      update.message!.date = 0;
      api.pushUpdates([update]);
      await vi.waitFor(() => expect(events).toHaveLength(1));
    });
  });

  it.each([
    ['telegram-bot-token', 'retained'],
    ['telegram-owner-user-id', 'retained'],
    ['telegram-bot-runtime-active', 'retained'],
    ['telegram-updates-offset', 'retained'],
    ['telegram-bot-offline', 'retained'],
    ['telegram-bot-token', 'unreadable'],
  ] as const)('reports a failed disconnect when %s is %s after removal, and can retry', async (key, failure) => {
    await connect();
    ctx.secrets.set(key, ctx.secrets.get(key) ?? '1');
    const disconnect = ctx.handlers.get('telegramBot:disconnect')!;
    const remove = ctx.host.secrets.remove;
    const readResult = ctx.host.secrets.readResult!;
    const sentBefore = api.calls.filter(call => call.method === 'sendMessage').length;
    let cannotConfirmRemoval = false;
    ctx.host.secrets.remove = (name) => {
      if (failure === 'unreadable' || name !== key) remove(name);
      if (failure === 'unreadable' && name === key) cannotConfirmRemoval = true;
    };
    ctx.host.secrets.readResult = (name) => {
      if (name === key && cannotConfirmRemoval) {
        cannotConfirmRemoval = false;
        return { kind: 'error' };
      }
      return readResult(name);
    };

    expect(await disconnect()).toMatchObject({ status: { kind: 'error', code: 'secret-unavailable' } });
    expect(im.getConfigState().ownerUserId).toBe(OWNER_ID);
    expect(api.calls.filter(call => call.method === 'sendMessage')).toHaveLength(sentBefore);
    if (failure === 'retained') expect(ctx.secrets.has(key)).toBe(true);

    ctx.host.secrets.remove = remove;
    ctx.host.secrets.readResult = readResult;
    expect(await disconnect()).toEqual({ status: { kind: 'idle' } });
    expect(ctx.secrets.has(key)).toBe(false);
  });

  it.each([false, true])('fails disconnect safely after a partial unlink (rollback fails: %s)', async (rollbackFails) => {
    await connect();
    const tokenKey = 'telegram-bot-token';
    const ownerKey = 'telegram-owner-user-id';
    const offsetKey = 'telegram-updates-offset';
    const offlineKey = 'telegram-bot-offline';
    const token = ctx.secrets.get(tokenKey);
    const offset = JSON.stringify({ botId: String(BOT.id), offset: 50 });
    ctx.secrets.set(offsetKey, offset);
    const disconnect = ctx.handlers.get('telegramBot:disconnect')!;
    const remove = ctx.host.secrets.remove;
    const write = ctx.host.secrets.write;
    ctx.host.secrets.remove = (name) => { if (name !== offsetKey) remove(name); };
    ctx.host.secrets.write = (name, value) =>
      rollbackFails && name === tokenKey ? false : write(name, value);

    expect(await disconnect()).toMatchObject({ status: { kind: 'error', code: 'secret-unavailable' } });
    expect(ctx.secrets.get(offlineKey)).toBe('1');
    expect(ctx.secrets.get(ownerKey)).toBe(OWNER_ID);
    expect(ctx.secrets.get(offsetKey)).toBe(offset);
    expect(ctx.secrets.has('telegram-group-admission-v1')).toBe(false);
    expect(ctx.secrets.get(tokenKey)).toBe(rollbackFails ? undefined : token);

    await im.dispose();
    api.calls.length = 0;
    await im.init();
    expect(api.calls).toHaveLength(0);
    if (rollbackFails) {
      expect(im.getStatus()).toEqual({ kind: 'idle' });
      return;
    }
    expect(im.getStatus()).toMatchObject({ kind: 'offline' });
    ctx.host.secrets.remove = remove;
    expect(await disconnect()).toEqual({ status: { kind: 'idle' } });
    expect(api.calls.map(({ method }) => method)).toEqual(['deleteMyCommands', 'sendMessage']);
  });

  it('allows a confirmed disconnect even when the stored token cannot be read', async () => {
    await connect();
    const tokenKey = 'telegram-bot-token';
    const readResult = ctx.host.secrets.readResult!;
    ctx.host.secrets.readResult = (name) => name === tokenKey ? { kind: 'error' } : readResult(name);
    ctx.host.secrets.removeConfirmed = (name) => {
      ctx.secrets.delete(name);
      return true;
    };

    expect(await ctx.handlers.get('telegramBot:disconnect')!()).toEqual({ status: { kind: 'idle' } });
    expect(ctx.secrets.has(tokenKey)).toBe(false);
  });

  it('disconnect 清空凭证并回 idle', async () => {
    await connect();
    await ctx.handlers.get('telegramBot:disconnect')!();
    expect(im.getStatus()).toEqual({ kind: 'idle' });
    expect(ctx.secrets.has('telegram-bot-token')).toBe(false);
    expect(ctx.secrets.has('telegram-owner-user-id')).toBe(false);
  });
});

describe('TelegramIM 音视频与群历史媒体', () => {
  function enableDownloads(): string[] {
    const fetched: string[] = [];
    const origCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getFile') {
        api.calls.push({ method, params: params ?? {} });
        return { file_id: params?.file_id, file_path: `media/${String(params?.file_id)}` } as never;
      }
      return origCall(method, params, signal);
    }) as typeof api.call;
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return new Response(Buffer.from('media-bytes'));
    });
    return fetched;
  }

  const MEDIA_STORE_MIMES = new Set(['video/mp4', 'video/quicktime', 'audio/ogg', 'audio/mpeg']);
  let cachedMedia: Array<{ token: string; mimeType: string }>;
  beforeEach(() => {
    cachedMedia = [];
    ctx.host.media = {
      cacheImage: async () => {
        throw new Error('not used');
      },
      getCachedImage: async () => null,
      resolveMediaUrl: () => null,
      cacheMedia: async ({ token, buffer, mimeType }) => {
        if (!MEDIA_STORE_MIMES.has(mimeType)) throw new Error(`unsupported mime type: ${mimeType}`);
        const absPath = path.join(tmpDir, `blob-${cachedMedia.length}`);
        fs.writeFileSync(absPath, buffer);
        cachedMedia.push({ token, mimeType });
        return { absPath, url: `cindy-media://blobs/${token}`, mimeType, discard: async () => undefined };
      },
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function groupVideo(messageId: number, extra: Record<string, unknown> = {}): TgUpdate {
    return {
      update_id: messageId,
      message: {
        message_id: messageId,
        from: { id: 222, is_bot: false, first_name: 'Tom' },
        chat: { id: -100200, type: 'supergroup', title: 'Ops' },
        date: nowSec(10),
        video: { file_id: `v${messageId}`, file_name: `IMG_${messageId}.MP4`, mime_type: 'video/mp4', file_size: 1024 },
        ...extra,
      },
    };
  }

  it('私聊视频入媒体总仓后按文件交给模型, 不写 legacy 媒体目录', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    enableDownloads();
    api.pushUpdates([
      {
        update_id: 70,
        message: {
          message_id: 70,
          from: { id: 111, is_bot: false, first_name: 'U' },
          chat: { id: 111, type: 'private' },
          date: nowSec(5),
          caption: '看看这个视频',
          video: { file_id: 'vid-70', mime_type: 'video/mp4', file_size: 2048 },
        },
      },
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].unsupported).toEqual([]);
    expect(events[0].attachments).toHaveLength(1);
    expect(events[0].attachments[0]).toMatchObject({
      kind: 'file',
      originalName: 'video-70.mp4',
      mimeType: 'video/mp4',
      url: 'cindy-media://blobs/vid-70',
    });
    expect(fs.readFileSync(events[0].attachments[0].absPath, 'utf8')).toBe('media-bytes');
    expect(cachedMedia).toEqual([{ token: 'vid-70', mimeType: 'video/mp4' }]);
    expect(fs.readdirSync(tmpDir).filter((name) => name.endsWith('.mp4'))).toEqual([]);
  });

  it('host 不提供媒体总仓或总仓拒收格式时标不支持, 不降级写 legacy 目录', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    enableDownloads();
    const dm = (messageId: number, extra: Record<string, unknown>): TgUpdate => ({
      update_id: messageId,
      message: {
        message_id: messageId,
        from: { id: 111, is_bot: false, first_name: 'U' },
        chat: { id: 111, type: 'private' },
        date: nowSec(5),
        ...extra,
      },
    });
    api.pushUpdates([
      dm(72, { document: { file_id: 'mkv', file_unique_id: 'mkv-u', file_name: 'clip.mkv', mime_type: 'video/x-matroska' } }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].attachments).toEqual([]);
    expect(events[0].unsupported).toEqual([{ type: 'video', label: 'clip.mkv' }]);

    delete ctx.host.media;
    api.pushUpdates([dm(73, { voice: { file_id: 'voice-73', mime_type: 'audio/ogg' } })]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1].unsupported).toEqual([{ type: 'audio', label: 'voice-73.ogg' }]);
    expect(fs.readdirSync(tmpDir).filter((name) => /\.(mkv|ogg)$/.test(name))).toEqual([]);
  });

  it('普通文档交 host.files 暂存; host 不提供文件暂存时标不支持且不下载', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    const fetched = enableDownloads();
    const discard = vi.fn(async () => undefined);
    const stage = vi.fn(async ({ fileName }: { fileName: string }) => ({
      absPath: `/staged/${fileName}`,
      discard,
    }));
    ctx.host.files = { stage };
    const doc = (messageId: number, fileId: string): TgUpdate => ({
      update_id: messageId,
      message: {
        message_id: messageId,
        from: { id: 111, is_bot: false, first_name: 'U' },
        chat: { id: 111, type: 'private' },
        date: nowSec(5),
        document: { file_id: fileId, file_unique_id: `${fileId}-u`, file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 1024 },
      },
    });

    api.pushUpdates([doc(74, 'pdf-74')]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(stage).toHaveBeenCalledWith({
      integration: 'telegram',
      buffer: Buffer.from('media-bytes'),
      fileName: 'report.pdf',
    });
    expect(events[0].attachments).toEqual([
      { kind: 'file', absPath: '/staged/report.pdf', originalName: 'report.pdf', mimeType: 'application/pdf' },
    ]);
    expect(events[0].unsupported).toEqual([]);
    expect(discard).not.toHaveBeenCalled();

    delete ctx.host.files;
    const getFileBefore = api.calls.filter((c) => c.method === 'getFile').length;
    api.pushUpdates([doc(75, 'pdf-75')]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1].attachments).toEqual([]);
    expect(events[1].unsupported).toEqual([{ type: 'file', label: 'report.pdf' }]);
    expect(api.calls.filter((c) => c.method === 'getFile').length).toBe(getFileBefore);
    expect(fetched).toHaveLength(1);
    expect(fs.readdirSync(tmpDir).filter((name) => name.endsWith('.pdf'))).toEqual([]);
  });

  it('图片进 cacheImage; host 不提供媒体总仓时图片不下载', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    const fetched = enableDownloads();
    const { cacheImage } = stubImageStore(ctx.host);
    const photo = (messageId: number): TgUpdate => ({
      update_id: messageId,
      message: {
        message_id: messageId,
        from: { id: 111, is_bot: false, first_name: 'U' },
        chat: { id: 111, type: 'private' },
        date: nowSec(5),
        caption: '看图',
        photo: [{ file_id: `photo-${messageId}`, file_unique_id: `photo-u-${messageId}`, width: 10, height: 10 }],
      },
    });

    api.pushUpdates([photo(76)]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(cacheImage).toHaveBeenCalledWith(
      expect.objectContaining({ integration: 'telegram', token: 'photo-76', buffer: Buffer.from('media-bytes') }),
    );
    expect(events[0].attachments).toEqual([
      expect.objectContaining({ kind: 'image', absPath: '/blobs/photo-76.jpg', url: 'cindy-media://blobs/photo-76.jpg' }),
    ]);

    delete ctx.host.media;
    const getFileBefore = api.calls.filter((c) => c.method === 'getFile').length;
    api.pushUpdates([photo(77)]);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1].text).toBe('看图');
    expect(events[1].attachments).toEqual([]);
    expect(api.calls.filter((c) => c.method === 'getFile').length).toBe(getFileBefore);
    expect(fetched).toHaveLength(1);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it('超过 Bot API 20MB 下载上限的视频标 oversize, 不调用 getFile', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    enableDownloads();
    api.pushUpdates([
      {
        update_id: 71,
        message: {
          message_id: 71,
          from: { id: 111, is_bot: false, first_name: 'U' },
          chat: { id: 111, type: 'private' },
          date: nowSec(5),
          video: { file_id: 'big', file_name: 'big.mp4', file_size: 21 * 1024 * 1024 },
        },
      },
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].attachments).toEqual([]);
    expect(events[0].unsupported).toEqual([{ type: 'oversize', label: 'big.mp4' }]);
    expect(api.calls.some((c) => c.method === 'getFile')).toBe(false);
  });

  it('先发视频、再单独 @bot: 群历史媒体可按上下文消息 id 补齐下载', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    enableDownloads();
    api.pushUpdates([groupVideo(80), groupMessage({ text: '能鉴定吗', fromId: 222, messageId: 81, mentionBot: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].attachments).toEqual([]);

    const history = await im.collectGroupHistoryMedia('-100200', ['80', '81']);
    expect(history.unavailable).toEqual([]);
    expect(history.attachments).toHaveLength(1);
    expect(history.attachments[0]).toMatchObject({
      kind: 'file',
      originalName: 'IMG_80.MP4',
      mimeType: 'video/mp4',
      author: 'Tom · 消息 80',
    });
    expect((await im.collectGroupHistoryMedia('-100200', ['81'])).attachments).toEqual([]);
    expect((await im.collectGroupHistoryMedia('-100300', ['80'])).attachments).toEqual([]);
    const missing = await im.collectGroupHistoryMedia('-100200', ['999'], undefined, { attachmentMessageIds: ['999'] });
    expect(missing).toEqual({ attachments: [], unavailable: ['历史消息 999：附件原件不在可用缓存中，仅提供历史记录'] });
    const full = await im.collectGroupHistoryMedia('-100200', ['80'], undefined, { provided: Array.from({ length: 4 }, () => ({kind: 'file' as const, absPath: '/current.pdf', originalName: 'current.pdf', mimeType: 'application/pdf'})) });
    expect(full.attachments).toEqual([]);
    expect(full.unavailable.join(' ')).toContain('上限');
  });

  it('本轮已随附件送达的被引消息/相册成员不重复补; 媒体不随轮次出池; 受保护群不入池', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    enableDownloads();
    const video = groupVideo(90);
    const reply = groupMessage({ text: '这个', fromId: 111, messageId: 91, mentionBot: true });
    reply.message!.reply_to_message = video.message;
    api.pushUpdates([video, reply, groupVideo(92, { has_protected_content: true })]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].attachments.map((a) => a.originalName)).toEqual(['IMG_90.MP4']);
    expect(events[0].replyContext?.attachmentCount).toBe(1);

    await new Promise((r) => setTimeout(r, 20));
    expect((await im.collectGroupHistoryMedia('-100200', ['90', '92'], reply.message)).attachments).toEqual([]);
    expect((await im.collectGroupHistoryMedia('-100200', ['90'])).attachments.map((a) => a.originalName)).toEqual([
      'IMG_90.MP4',
    ]);
    expect((await im.collectGroupHistoryMedia('-100200', ['92'])).attachments).toEqual([]);
  });

  it('原生视频的平台 MIME 不可靠时按扩展名纠正后交给媒体总仓', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    enableDownloads();
    api.pushUpdates([
      {
        update_id: 130,
        message: {
          message_id: 130,
          from: { id: 111, is_bot: false, first_name: 'U' },
          chat: { id: 111, type: 'private' },
          date: nowSec(5),
          video: { file_id: 'v130', file_name: 'clip.mp4', mime_type: 'application/octet-stream', file_size: 10 },
        },
      },
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(cachedMedia).toEqual([{ token: 'v130', mimeType: 'video/mp4' }]);
    expect(events[0].unsupported).toEqual([]);
  });

  it('群历史媒体按最新优先分配名额, 超出的写明原因', async () => {
    await connect();
    enableDownloads();
    const updates = [1, 2, 3, 4, 5].map((i) => groupVideo(100 + i));
    api.pushUpdates(updates);
    await vi.waitFor(() =>
      expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThan(1),
    );
    await new Promise((r) => setTimeout(r, 20));
    const history = await im.collectGroupHistoryMedia('-100200', ['101', '102', '103', '104', '105']);
    expect(history.attachments.map((a) => a.originalName)).toEqual([
      'IMG_102.MP4',
      'IMG_103.MP4',
      'IMG_104.MP4',
      'IMG_105.MP4',
    ]);
    expect(history.unavailable).toEqual(['另有 1 个更早的群历史附件超过数量上限，未提供']);
    expect(api.calls.filter((c) => c.method === 'getFile' && c.params.file_id === 'v101')).toEqual([]);
  });
});

describe('TelegramIM 群历史图片', () => {
  it('群历史图片按可回收缓存写入, 不复用也不固定已有缓存', async () => {
    const cacheImage = vi.fn(async ({ token }: { token: string }) => ({
      absPath: path.join(tmpDir, `img-${token}`),
      url: `cindy-media://blobs/${token}.jpg`,
      discard: async () => undefined,
    }));
    const getCachedImage = vi.fn(async () => null);
    ctx.host.media = { cacheImage, getCachedImage, resolveMediaUrl: () => null };
    await connect();
    const origCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getFile') return { file_id: params?.file_id, file_path: `p/${String(params?.file_id)}` } as never;
      return origCall(method, params, signal);
    }) as typeof api.call;
    vi.stubGlobal('fetch', async () => new Response(Buffer.from('jpg')));
    try {
      api.pushUpdates([
        {
          update_id: 120,
          message: {
            message_id: 120,
            from: { id: 222, is_bot: false, first_name: 'Tom' },
            chat: { id: -100200, type: 'supergroup', title: 'Ops' },
            date: nowSec(5),
            photo: [{ file_id: 'ph-120', file_unique_id: 'u', width: 10, height: 10 }],
          },
        },
      ]);
      await vi.waitFor(() =>
        expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThan(1),
      );
      await new Promise((r) => setTimeout(r, 20));
      const history = await im.collectGroupHistoryMedia('-100200', ['120']);
      expect(history.attachments).toHaveLength(1);
      expect(getCachedImage).not.toHaveBeenCalled();
      expect(cacheImage).toHaveBeenCalledWith(expect.objectContaining({ token: 'ph-120', staging: true }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('TelegramIM 入站分类', () => {
  it('document 平台 MIME 不可靠时按扩展名识别图片, 进媒体总仓而不是文件暂存', async () => {
    const cacheImage = vi.fn(async ({ token }: { token: string }) => ({
      absPath: path.join(tmpDir, `img-${token}`),
      url: `cindy-media://blobs/${token}.jpg`,
      discard: async () => undefined,
    }));
    const stage = vi.fn();
    ctx.host.media = { cacheImage, getCachedImage: vi.fn(async () => null), resolveMediaUrl: () => null };
    ctx.host.files = { stage };
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();
    const origCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getFile') return { file_id: params?.file_id, file_path: `p/${String(params?.file_id)}` } as never;
      return origCall(method, params, signal);
    }) as typeof api.call;
    vi.stubGlobal('fetch', async () => new Response(Buffer.from('jpg')));
    try {
      api.pushUpdates([
        {
          update_id: 140,
          message: {
            message_id: 140,
            from: { id: 111, is_bot: false, first_name: 'U' },
            chat: { id: 111, type: 'private' },
            date: nowSec(5),
            document: { file_id: 'doc-140', file_unique_id: 'u', file_name: 'scan.JPG', mime_type: 'application/octet-stream' },
          },
        },
      ]);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(stage).not.toHaveBeenCalled();
      expect(cacheImage).toHaveBeenCalledWith(expect.objectContaining({ token: 'doc-140', mimeType: 'image/jpeg', staging: true }));
      expect(events[0].attachments).toEqual([expect.objectContaining({ kind: 'image', originalName: 'scan.JPG' })]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('TelegramIM 群历史名额与分类一致', () => {
  it('octet-stream 的 .png 文档按图片额度计, 不挤掉真实文件', async () => {
    const cacheImage = vi.fn(async ({ token }: { token: string }) => ({
      absPath: path.join(tmpDir, `img-${token}`),
      url: `cindy-media://blobs/${token}.png`,
      discard: async () => undefined,
    }));
    const stage = vi.fn(async ({ fileName }: { fileName: string }) => ({
      absPath: path.join(tmpDir, `staged-${fileName}`),
      discard: async () => undefined,
    }));
    ctx.host.media = { cacheImage, getCachedImage: vi.fn(async () => null), resolveMediaUrl: () => null };
    ctx.host.files = { stage };
    await connect();
    const origCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'getFile') return { file_id: params?.file_id, file_path: `p/${String(params?.file_id)}` } as never;
      return origCall(method, params, signal);
    }) as typeof api.call;
    vi.stubGlobal('fetch', async () => new Response(Buffer.from('x')));
    try {
      const doc = (id: number, name: string, mime: string): TgUpdate => ({
        update_id: id,
        message: {
          message_id: id,
          from: { id: 222, is_bot: false, first_name: 'Tom' },
          chat: { id: -100200, type: 'supergroup', title: 'Ops' },
          date: nowSec(5),
          document: { file_id: `d${id}`, file_unique_id: `u${id}`, file_name: name, mime_type: mime },
        },
      });
      api.pushUpdates([
        doc(150, 'report.pdf', 'application/pdf'),
        ...[151, 152, 153, 154, 155].map((id) => doc(id, `p${id}.png`, 'application/octet-stream')),
      ]);
      await vi.waitFor(() =>
        expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThan(1),
      );
      await new Promise((r) => setTimeout(r, 20));
      const history = await im.collectGroupHistoryMedia('-100200', ['150', '151', '152', '153', '154', '155']);
      expect(history.unavailable).toEqual([]);
      expect(history.attachments.filter((a) => a.kind === 'image')).toHaveLength(5);
      expect(history.attachments.map((a) => a.originalName)).toContain('report.pdf');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('TelegramIM 宿主工具的 Bot API 直通', () => {
  function membershipUpdate(args: {
    updateId: number;
    from: 'left' | 'member' | 'kicked' | 'administrator';
    to: 'left' | 'member' | 'kicked' | 'administrator';
    chatType?: 'supergroup' | 'private';
  }): TgUpdate {
    return {
      update_id: args.updateId,
      my_chat_member: {
        chat:
          args.chatType === 'private'
            ? { id: 111, type: 'private' }
            : { id: -100200, type: 'supergroup', title: 'Ops' },
        from: { id: 222, is_bot: false, first_name: 'Tom' },
        date: nowSec(),
        old_chat_member: { status: args.from, user: BOT },
        new_chat_member: { status: args.to, user: BOT },
      },
    };
  }

  it('长轮询订阅 my_chat_member', async () => {
    await connect();
    await vi.waitFor(() => expect(api.calls.some((c) => c.method === 'getUpdates')).toBe(true));
    const poll = api.calls.find((c) => c.method === 'getUpdates')!;
    expect(poll.params.allowed_updates).toEqual(['message', 'callback_query', 'my_chat_member']);
  });

  it('被拉进群 / 移出群: 群窗口记一条系统行, 并私聊告知用户', async () => {
    const window: TelegramGroupWindowEntry[] = [];
    im.onGroupWindowMessage((e) => window.push(e));
    await connect();
    const before = api.calls.filter((c) => c.method === 'sendMessage').length;
    api.pushUpdates([membershipUpdate({ updateId: 300, from: 'left', to: 'member' })]);
    await vi.waitFor(() => expect(window).toHaveLength(1));
    expect(window[0]).toMatchObject({
      chatId: '-100200',
      threadId: '',
      messageId: 'membership-300',
      chatName: 'Ops',
      author: { name: 'Telegram', isBot: true },
    });
    expect(window[0].text).toContain('加入本群');
    expect(window[0].text).toContain('Tom');
    await vi.waitFor(() =>
      expect(api.calls.filter((c) => c.method === 'sendMessage').length).toBe(before + 1),
    );
    const notice = api.calls.filter((c) => c.method === 'sendMessage').at(-1)!;
    expect(notice.params.chat_id).toBe(OWNER_ID);
    expect(String(notice.params.text)).toContain('Ops');
    expect(String(notice.params.text)).toContain('-100200');

    api.pushUpdates([membershipUpdate({ updateId: 301, from: 'member', to: 'kicked' })]);
    await vi.waitFor(() => expect(window).toHaveLength(2));
    expect(window[1].text).toContain('移出本群');
    await vi.waitFor(() =>
      expect(api.calls.filter((c) => c.method === 'sendMessage').length).toBe(before + 2),
    );
  });

  it('进退群通知经准入发送流程时仍现取文案并填充群信息', async () => {
    let locale = 'en';
    setTransportTextResolver((key, vars) => {
      if (!key.endsWith('.groupJoined') && !key.endsWith('.groupLeft')) return null;
      return `${locale}:${key}:${vars?.actor}:${vars?.title}:${vars?.chatId}`;
    });
    try {
      await connect();
      const joined = membershipUpdate({ updateId: 305, from: 'left', to: 'member' });
      joined.my_chat_member!.from.id = Number(OWNER_ID);
      api.pushUpdates([joined]);
      await vi.waitFor(() => expect(api.calls.some((call) => call.method === 'sendMessage' &&
        call.params.chat_id === OWNER_ID && call.params.text ===
          'en:imBot.text.transport.telegram.groupJoined:Tom:Ops:-100200')).toBe(true));
      locale = 'de';
      api.pushUpdates([membershipUpdate({ updateId: 306, from: 'member', to: 'kicked' })]);
      await vi.waitFor(() => expect(api.calls.some((call) => call.method === 'sendMessage' &&
        call.params.chat_id === OWNER_ID && call.params.text ===
          'de:imBot.text.transport.telegram.groupLeft:Tom:Ops:-100200')).toBe(true));
    } finally {
      setTransportTextResolver(null);
    }
  });

  it('群内升为管理员、私聊拉黑这类没有进出的变化不产生任何动作', async () => {
    const window: TelegramGroupWindowEntry[] = [];
    im.onGroupWindowMessage((e) => window.push(e));
    await connect();
    const before = api.calls.filter((c) => c.method === 'sendMessage').length;
    api.pushUpdates([
      membershipUpdate({ updateId: 310, from: 'member', to: 'administrator' }),
      membershipUpdate({ updateId: 311, from: 'member', to: 'kicked', chatType: 'private' }),
    ]);
    await vi.waitFor(() =>
      expect(api.calls.filter((c) => c.method === 'getUpdates').length).toBeGreaterThan(1),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(window).toHaveLength(0);
    expect(api.calls.filter((c) => c.method === 'sendMessage').length).toBe(before);
  });

  it('sendMedia: URL 走 JSON 方法并按 lane 解码目标, 群里回流进窗口', async () => {
    const window: TelegramGroupWindowEntry[] = [];
    im.onGroupWindowMessage((e) => window.push(e));
    await connect();
    const originalCall = api.call;
    api.call = (async (method: string, params: Record<string, unknown> = {}, signal?: AbortSignal) => {
      if (method === 'sendPhoto') {
        api.calls.push({ method, params });
        return { message_id: 77, chat: { id: -100200, type: 'supergroup', title: 'Ops' }, date: 1 };
      }
      return originalCall(method, params, signal);
    }) as typeof api.call;
    const result = await im.sendMedia('g/-100200/9', {
      kind: 'photo',
      url: 'https://example.com/a.png',
      caption: 'look <b>',
      replyToMessageId: encodeMessageId('-100200', '55'),
    });
    expect(result.messageId).toBe(encodeMessageId('-100200', '77'));
    const sent = api.calls.find((c) => c.method === 'sendPhoto')!;
    expect(sent.params).toMatchObject({
      chat_id: '-100200',
      message_thread_id: 9,
      photo: 'https://example.com/a.png',
      caption: 'look <b>',
      reply_parameters: { message_id: 55, allow_sending_without_reply: true },
    });
    expect(sent.params.parse_mode).toBeUndefined();
    expect(window.at(-1)).toMatchObject({
      chatId: '-100200',
      threadId: '9',
      messageId: '77',
      author: { isBot: true },
      text: 'look <b>',
      fileNames: ['photo'],
    });
  });

  it('sends the rotated default track and duration even with a custom display name', async () => {
    await connect();
    const upload = vi.spyOn(api, 'callForm');
    const file = path.join(tmpDir, 'merged.mp4');
    fs.writeFileSync(file, movieFixture());
    expect(await im.sendFile(OWNER_ID, file, '年度回顾')).toMatchObject({ ok: true });
    const [method, form] = upload.mock.calls[0]!;
    expect(method).toBe('sendVideo');
    expect([form.get('width'), form.get('height'), form.get('duration')]).toEqual(['144', '256', '52']);
    await im.sendMedia(OWNER_ID, { kind: 'document', absPath: file });
    const [document, raw] = upload.mock.calls[1]!;
    expect(document).toBe('sendDocument');
    expect(['width', 'height', 'duration'].some(key => raw.has(key))).toBe(false);
  });

  it('keeps duration but omits ambiguous dimensions for scaled, perspective or non-unique tracks', async () => {
    await connect();
    const upload = vi.spyOn(api, 'callForm');
    const file = path.join(tmpDir, 'uncertain.mp4');
    for (const variant of ['scale', 'perspective', 'disabled', 'multiple']) {
      const bytes = movieFixture();
      const header = bytes.lastIndexOf('tkhd') + 4;
      if (variant === 'scale') {
        bytes.writeInt32BE(32768, header + 44);
        bytes.writeInt32BE(-32768, header + 52);
      } else if (variant === 'perspective') {
        bytes.writeInt32BE(1, header + 48);
      } else if (variant === 'disabled') {
        bytes[header + 3] = 0;
      } else {
        bytes[bytes.indexOf('tkhd') + 7] = 1;
      }
      fs.writeFileSync(file, bytes);
      expect(await im.sendFile(OWNER_ID, file)).toMatchObject({ ok: true });
      const [method, form] = upload.mock.calls.at(-1)!;
      expect(method).toBe('sendVideo');
      expect([form.get('width'), form.get('height'), form.get('duration')]).toEqual([null, null, '52']);
    }
  });

  it('includes MP3 duration and falls back only on a definite animation rejection', async () => {
    await connect();
    const upload = vi.spyOn(api, 'callForm');
    const track = path.join(tmpDir, 'music.mp3');
    const frame = Buffer.alloc(417);
    frame.writeUInt32BE(0xfffb9000);
    fs.writeFileSync(track, Buffer.concat(Array(77).fill(frame)));
    await im.sendFile(OWNER_ID, track);
    expect(upload.mock.calls[0]?.[0]).toBe('sendAudio');
    expect(upload.mock.calls[0]?.[1].get('duration')).toBe('2');
    const gif = path.join(tmpDir, 'motion.gif');
    fs.writeFileSync(gif, Buffer.from('47494638396178005600', 'hex'));
    upload.mockRejectedValueOnce(new TelegramApiError('sendAnimation', 400, 'ANIMATION_INVALID'));
    await im.sendFile(OWNER_ID, gif);
    expect(upload.mock.calls.slice(1).map(([method]) => method)).toEqual(['sendAnimation', 'sendDocument']);
    expect(upload.mock.calls[2]?.[1].has('width')).toBe(false);
    upload.mockRejectedValueOnce(new Error('timeout'));
    expect(await im.sendFile(OWNER_ID, gif)).toMatchObject({ ok: false });
    expect(upload).toHaveBeenCalledTimes(4);
  });

  it('keeps GIFs animated between photo groups without changing their order', async () => {
    await connect();
    const handle = await im.startStreamingText(OWNER_ID);
    for (const name of ['a.png', 'b.png', 'moving.GIF', 'c.png']) {
      const file = path.join(tmpDir, name);
      fs.writeFileSync(file, 'image');
      handle.addExtraImageAbsPath?.(file);
    }
    await handle.finalize('图片');
    expect(api.calls.map(c => c.method).filter(method => ['sendMediaGroup', 'sendAnimation', 'sendPhoto'].includes(method)))
      .toEqual(['sendMediaGroup', 'sendAnimation', 'sendPhoto']);
  });

  it('sendFile prefers a playable MP4 in the original topic and keeps other files as documents', async () => {
    await connect();
    const apiForm = vi.spyOn(api, 'callForm');
    const file = path.join(tmpDir, 'clip.MP4');
    fs.writeFileSync(file, 'video-bytes');
    expect(await im.sendFile('g/-100200/9', file, 'demo.mp4')).toMatchObject({ ok: true });
    const [method, form] = apiForm.mock.calls[0]!;
    expect(method).toBe('sendVideo');
    expect(form.get('chat_id')).toBe('-100200');
    expect(form.get('message_thread_id')).toBe('9');
    expect(form.get('video')).toMatchObject({ name: 'demo.mp4', type: 'video/mp4' });
    const other = path.join(tmpDir, 'note.txt');
    fs.writeFileSync(other, 'text');
    await im.sendFile(OWNER_ID, other);
    expect(apiForm.mock.calls[1]?.[0]).toBe('sendDocument');
  });

  it('keeps oversized photos intact and rechecks the destination before format fallback', async () => {
    await connect();
    const file = path.join(tmpDir, 'image.png');
    fs.writeFileSync(file, 'photo');
    fs.truncateSync(file, 10 * 1024 * 1024 + 1);
    const upload = vi.spyOn(api, 'callForm');
    await im.sendMedia(OWNER_ID, { kind: 'photo', absPath: file });
    expect(upload.mock.calls[0]?.[0]).toBe('sendDocument');
    expect(upload.mock.calls[0]?.[1].get('document')).toMatchObject({ size: 10 * 1024 * 1024 + 1 });
    fs.writeFileSync(file, 'photo');
    upload.mockClear().mockRejectedValueOnce(new TelegramApiError('sendPhoto', 400, 'PHOTO_INVALID_DIMENSIONS'));
    const assertCurrent = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('changed'); });
    await expect(im.sendMedia(OWNER_ID, { kind: 'photo', absPath: file, assertCurrent })).rejects.toThrow('changed');
    expect(upload).toHaveBeenCalledOnce();
  });

  it('falls back to a document only after explicit MP4 format rejection', async () => {
    await connect();
    const file = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(file, 'video-bytes');
    const apiForm = vi.spyOn(api, 'callForm')
      .mockRejectedValueOnce(new TelegramApiError('sendVideo', 400, 'VIDEO_CONTENT_TYPE_INVALID'));
    const input = { kind: 'video' as const, absPath: file, caption: 'demo', disableNotification: true };
    await im.sendMedia('g/-100200/9', input);
    expect(apiForm.mock.calls.map(([method]) => method)).toEqual(['sendVideo', 'sendDocument']);
    const form = apiForm.mock.calls[1]![1];
    expect(form.get('document')).toMatchObject({ name: 'clip.mp4' });
    expect(form.has('video')).toBe(false);
    expect(form.get('message_thread_id')).toBe('9');
    expect(form.get('caption')).toBe('demo');
    expect(form.get('disable_notification')).toBe('true');
    for (const err of [new Error('timeout'), new TelegramApiError('sendVideo', 400, 'chat not found'),
      new TelegramApiError('sendVideo', 429, 'Too Many Requests')]) {
      apiForm.mockClear().mockRejectedValueOnce(err);
      await expect(im.sendMedia(OWNER_ID, input)).rejects.toBe(err);
      expect(apiForm).toHaveBeenCalledTimes(1);
    }
  });

  it('sendMedia: 本地文件走 multipart, 贴纸不带说明, 缺来源直接报错', async () => {
    await connect();
    const file = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(file, 'video-bytes');
    await im.sendMedia('111', { kind: 'video', absPath: file, caption: 'c' });
    expect(api.calls.at(-1)?.method).toBe('sendVideo');
    await im.sendMedia('111', { kind: 'sticker', fileId: 'CAAC123', caption: 'ignored' });
    const sticker = api.calls.find((c) => c.method === 'sendSticker')!;
    expect(sticker.params).toMatchObject({ chat_id: '111', sticker: 'CAAC123' });
    expect(sticker.params.caption).toBeUndefined();
    await expect(im.sendMedia('111', { kind: 'photo' })).rejects.toThrow('NO_SOURCE');
    await expect(
      im.sendMedia('111', { kind: 'document', absPath: path.join(tmpDir, 'missing.bin') }),
    ).rejects.toThrow('NOT_FOUND');

    const postSendFile = path.join(tmpDir, 'post-send.png');
    fs.writeFileSync(postSendFile, 'png-bytes');
    const callsBeforePostHold = api.calls.length;
    const assertAfterSend = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => {
      throw new Error('HOST_HOLD');
    });
    const delivered = await im.sendMedia('111', {
      kind: 'photo',
      absPath: postSendFile,
      assertCurrent: assertAfterSend,
    });
    expect(delivered.messageId).toBeTruthy();
    expect(api.calls.length).toBe(callsBeforePostHold + 1);

    let revokedDuringBackoff = false;
    let photoRetryAttempts = 0;
    const originalCall = api.call.bind(api);
    api.call = (async (method: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
      if (method === 'sendPhoto') {
        photoRetryAttempts += 1;
        if (photoRetryAttempts === 1) {
          throw new TelegramApiError('sendPhoto', 429, 'Too Many Requests: retry after 5', 5);
        }
      }
      return originalCall(method, params, signal);
    }) as FakeApi['call'];
    vi.useFakeTimers();
    try {
      const pending = im.sendMedia('111', {
        kind: 'photo',
        url: 'https://example.com/pic.png',
        assertCurrent: () => {
          if (revokedDuringBackoff) throw new Error('HOST_HOLD');
        },
      });
      const rejected = expect(pending).rejects.toThrow('HOST_HOLD');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(photoRetryAttempts).toBe(1);
      revokedDuringBackoff = true;
      await vi.advanceTimersByTimeAsync(3_000);
      await rejected;
      expect(photoRetryAttempts).toBe(1);
    } finally {
      api.call = originalCall;
      vi.useRealTimers();
    }
  });

  it('downloadFile: getFile + 直链下载落盘, 同名自动加序号, 超限拒绝', async () => {
    await connect();
    const originalCall = api.call;
    api.call = (async (method: string, params: Record<string, unknown> = {}, signal?: AbortSignal) => {
      if (method === 'getFile') {
        api.calls.push({ method, params });
        return params.file_id === 'big'
          ? { file_id: 'big', file_size: 21 * 1024 * 1024, file_path: 'documents/big.bin' }
          : { file_id: params.file_id, file_size: 5, file_path: 'documents/../../etc/report.pdf' };
      }
      return originalCall(method, params, signal);
    }) as typeof api.call;
    vi.stubGlobal('fetch', async () => new Response(Buffer.from('hello')));
    try {
      const dest = path.join(tmpDir, 'downloads');
      const first = await im.downloadFile('f1', dest);
      expect(first).toMatchObject({ size: 5, fileName: 'report.pdf' });
      expect(first.absPath).toBe(path.join(dest, 'report.pdf'));
      expect(fs.readFileSync(first.absPath, 'utf8')).toBe('hello');
      const second = await im.downloadFile('f1', dest);
      expect(second.fileName).toBe('report-1.pdf');
      const named = await im.downloadFile('f1', dest, '../evil/../x.txt');
      expect(path.dirname(named.absPath)).toBe(dest);
      expect(named.fileName).toBe('x.txt');
      await expect(im.downloadFile('big', dest)).rejects.toThrow('TOO_LARGE');

      const workRoot = path.join(tmpDir, 'work-root');
      const outside = path.join(tmpDir, 'outside-escape');
      fs.mkdirSync(workRoot, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      const racedDest = path.join(workRoot, 'telegram-downloads');
      vi.stubGlobal('fetch', async () => {
        fs.symlinkSync(outside, racedDest, process.platform === 'win32' ? 'junction' : 'dir');
        return new Response(Buffer.from('escaped-bytes'));
      });
      await expect(
        im.downloadFile('f1', racedDest, 'escape.txt', { allowedRootDir: workRoot }),
      ).rejects.toThrow('PERMISSION_DENIED');
      expect(fs.readdirSync(outside)).toEqual([]);

      const swapRoot = path.join(tmpDir, 'swap-root');
      const swapOutside = path.join(tmpDir, 'swap-outside');
      const swapBackup = path.join(tmpDir, 'swap-backup');
      fs.mkdirSync(swapRoot, { recursive: true });
      fs.mkdirSync(swapOutside, { recursive: true });
      const victimFile = path.join(swapOutside, 'victim.txt');
      fs.writeFileSync(victimFile, 'keep-me');
      const swapDest = path.join(swapRoot, 'telegram-downloads');
      vi.stubGlobal('fetch', async () => new Response(Buffer.from('payload')));
      let guardCalls = 0;
      let winRenameErrorCode: string | undefined;
      await expect(
        im.downloadFile('f1', swapDest, 'victim.txt', {
          allowedRootDir: swapRoot,
          assertCurrent: () => {
            guardCalls += 1;
            if (guardCalls === 5) {
              if (process.platform === 'win32') {
                try {
                  fs.renameSync(swapDest, swapBackup);
                } catch (err) {
                  winRenameErrorCode = (err as NodeJS.ErrnoException).code;
                }
                throw new Error('HOST_HOLD');
              }
              fs.renameSync(swapDest, swapBackup);
              fs.symlinkSync(swapOutside, swapDest, 'dir');
              throw new Error('HOST_HOLD');
            }
          },
        }),
      ).rejects.toThrow('HOST_HOLD');
      if (process.platform === 'win32') {
        expect(['EPERM', 'EACCES', 'EBUSY']).toContain(winRenameErrorCode);
      }
      expect(fs.readFileSync(victimFile, 'utf8')).toBe('keep-me');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resolveSendTarget / getBotId / getBotUsername 暴露连接事实', async () => {
    expect(im.getBotId()).toBe('');
    await connect();
    expect(im.getBotId()).toBe(String(BOT.id));
    expect(im.getBotUsername()).toBe(BOT.username);
    expect(im.resolveSendTarget('111')).toEqual({ chat_id: '111' });
    expect(im.resolveSendTarget('g/-100200/9')).toEqual({ chat_id: '-100200', message_thread_id: 9 });
    expect(im.getBotApi()).not.toBeNull();
  });
});


describe('TelegramIM mandatory group admission', () => {
  const admissionKey = 'telegram-group-admission-v1';
  function membership(updateId: number, actor = 222, joined = true): TgUpdate {
    return { update_id: updateId, my_chat_member: {
      chat: { id: -100200, type: 'supergroup', title: 'Ops' },
      from: { id: actor, is_bot: false, first_name: 'Inviter' }, date: nowSec(),
      old_chat_member: { status: joined ? 'left' : 'member', user: BOT },
      new_chat_member: { status: joined ? 'member' : 'left', user: BOT },
    } };
  }
  function approvalButton(): string {
    const notice = api.calls.filter((c) => c.method === 'sendMessage' && c.params.reply_markup).at(-1);
    return (notice!.params.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0][0].callback_data;
  }
  function click(data: string, updateId: number, user = 111, chat = 111): TgUpdate {
    return { update_id: updateId, callback_query: {
      id: `approval-${updateId}`, from: { id: user, is_bot: false, first_name: 'User' }, data,
      message: { message_id: 1234, date: nowSec(), chat: { id: chat, type: chat > 0 ? 'private' : 'supergroup' } },
    } };
  }
  async function drained(updateId: number): Promise<void> {
    await vi.waitFor(() => expect(api.calls.some((c) => c.method === 'getUpdates'
      && Number(c.params.offset) > updateId)).toBe(true));
  }
  beforeEach(async () => {
    ctx.secrets.delete(admissionKey);
    await im.dispose();
    api = createFakeApi({ retainUntilOffset: true });
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => ({ emojiReactions: 'off', replyQuoteGroup: 'off', replyQuoteDm: 'off', groupActivation: { '-100200': 'always' } }),
    });
    im.registerIpc();
  });

  it('陌生邀请和旧群：阻断普通/全响应/相册消息的数据面和模型，用户本人仍能使用', async () => {
    const messages: IMMessageEvent[] = [];
    const window: TelegramGroupWindowEntry[] = [];
    im.onMessage((m) => messages.push(m));
    im.onGroupWindowMessage((m) => window.push(m));
    await connect();
    const photo = groupMessage({ text: 'photo', fromId: 222, messageId: 401, mentionBot: true });
    photo.message!.media_group_id = 'blocked-album';
    photo.message!.photo = [{ file_id: 'private-file', file_unique_id: 'unique', width: 20, height: 20 }];

    api.pushUpdates([
      groupMessage({ text: 'old group', fromId: 222, messageId: 400, mentionBot: true }), photo,
      groupMessage({ text: 'ambient', fromId: 222, messageId: 402 }),
      groupMessage({ text: 'owner', fromId: 111, messageId: 403, mentionBot: true }),
    ]);
    await drained(403);
    expect(messages).toHaveLength(1);
    expect(messages[0].speaker?.isOwner).toBe(true);
    expect(window.map((e) => e.messageId)).toEqual(['403']);
    expect(api.calls.some((c) => c.method === 'getFile')).toBe(false);
    expect(api.calls.filter((c) => c.method === 'sendMessage' && c.params.reply_markup)).toHaveLength(1);
  });

  it('仅绑定用户在私聊批准，重启后仍有效；重复按钮不改变结果', async () => {
    await connect();
    api.pushUpdates([membership(410)]);
    await drained(410);
    const button = approvalButton();
    api.pushUpdates([click(button, 411, 222), click(button, 412, 111, -100200)]);
    await drained(412);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('pending');
    api.pushUpdates([click(button, 413)]);
    await drained(413);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('approved');
    api.pushUpdates([click(button.replace('ga:y:', 'ga:n:'), 414)]);
    await drained(414);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('approved');
    await im.dispose();
    api = createFakeApi({ retainUntilOffset: true });
    im = new TelegramIM(ctx.host, { apiFactory: () => api });
    const messages: IMMessageEvent[] = [];
    im.onMessage((m) => messages.push(m));
    await im.init();
    api.pushUpdates([groupMessage({ text: 'approved after restart', fromId: 222, messageId: 415, mentionBot: true })]);
    await drained(415);
    expect(messages).toHaveLength(1);
  });

  it('用户自己邀请直接启用，退出再被别人邀请后旧授权失效', async () => {
    const messages: IMMessageEvent[] = [];
    im.onMessage((m) => messages.push(m));
    await connect();
    api.pushUpdates([membership(420, 111), groupMessage({ text: 'ok', fromId: 222, messageId: 421, mentionBot: true })]);
    await drained(421);
    expect(messages).toHaveLength(1);
    api.pushUpdates([membership(422, 222, false), membership(423), groupMessage({ text: 'blocked', fromId: 222, messageId: 424, mentionBot: true })]);
    await drained(424);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('pending');
  });

  it('待批按钮跨重启可用，但退群重进后失效；拒绝后成员消息保持静默', async () => {
    await connect();
    api.pushUpdates([membership(430)]);
    await drained(430);
    const oldButton = approvalButton();
    await im.dispose();
    api = createFakeApi({ retainUntilOffset: true });
    im = new TelegramIM(ctx.host, { apiFactory: () => api });
    await im.init();
    api.pushUpdates([click(oldButton, 431)]);
    await drained(431);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('approved');
    api.pushUpdates([membership(432, 222, false), membership(433)]);
    await drained(433);
    api.pushUpdates([click(oldButton, 434)]);
    await drained(434);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('pending');
    api.pushUpdates([click(approvalButton().replace('ga:y:', 'ga:n:'), 435)]);
    await drained(435);
    const before = api.calls.filter((c) => c.method === 'sendMessage').length;
    api.pushUpdates([groupMessage({ text: 'no', fromId: 222, messageId: 436, mentionBot: true })]);
    await drained(436);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('denied');
    expect(api.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(before);
  });

  it('伙伴连接不能继承个人 bot 的批准，错误存储不放行', async () => {
    ctx.secrets.set(admissionKey, JSON.stringify({ identity: '999:111', groups: {
      '-100200': { status: 'approved', token: 'personal-only', title: 'Ops' },
    } }));
    ctx.secrets.set(`companion:${admissionKey}`, '{broken');
    await im.dispose();
    im = new TelegramIM(ctx.host, { apiFactory: () => api, secretKeyPrefix: 'companion:', ipc: false });
    const messages: IMMessageEvent[] = [];
    im.onMessage((m) => messages.push(m));
    await im.setConfig({ token: '999:secret-token-abcdefghijk', ownerUserId: OWNER_ID });
    api.pushUpdates([groupMessage({ text: 'blocked companion', fromId: 222, messageId: 437, mentionBot: true })]);
    await drained(437);
    expect(messages).toHaveLength(0);
    expect(JSON.parse(ctx.secrets.get(`companion:${admissionKey}`)!).groups['-100200'].status).toBe('pending');
  });

  it('撤销无法写入或删除时停止轮询且不确认成员变更，重启后先重放撤销', async () => {
    await connect();
    api.pushUpdates([membership(450, 111)]);
    await drained(450);
    const write = ctx.host.secrets.write;
    const remove = ctx.host.secrets.remove;
    ctx.host.secrets.write = (key, value) => key === admissionKey ? false : write(key, value);
    ctx.host.secrets.remove = (key) => { if (key !== admissionKey) remove(key); };
    const revoked = membership(451, 222, false);
    api.pushUpdates([revoked, membership(452), groupMessage({ text: 'must not run', fromId: 222, messageId: 453, mentionBot: true })]);
    await vi.waitFor(() => expect(im.getStatus()).toMatchObject({ kind: 'error', code: 'secret-unavailable' }));
    expect(api.calls.filter((c) => c.method === 'getUpdates').every((c) => Number(c.params.offset) <= 451)).toBe(true);
    expect(ctx.secrets.get('telegram-updates-offset')).toBe('999:451');
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('approved');
    ctx.host.secrets.write = write;
    ctx.host.secrets.remove = remove;
    await im.dispose();
    api = createFakeApi({ retainUntilOffset: true });
    im = new TelegramIM(ctx.host, { apiFactory: () => api });
    const messages: IMMessageEvent[] = [];
    im.onMessage((m) => messages.push(m));
    api.pushUpdates([revoked, membership(452), groupMessage({ text: 'old grant', fromId: 222, messageId: 453, mentionBot: true })]);
    await im.init();
    await drained(453);
    expect(messages).toHaveLength(0);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('pending');
  });

  it('同一实例换 Cindy 账号再 init，不继承相同 Telegram 身份的批准或按钮', async () => {
    await connect();
    api.pushUpdates([membership(460)]);
    await drained(460);
    const button = approvalButton();
    api.pushUpdates([click(button, 461)]);
    await drained(461);
    await im.dispose();
    ctx.secrets.delete(admissionKey);
    await im.init();
    api.pushUpdates([click(button, 462), groupMessage({ text: 'new account', fromId: 222, messageId: 463, mentionBot: true })]);
    await drained(463);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('pending');
  });

  it('解绑确认删除群批准后才清理凭证，删除失败仍显示错误', async () => {
    await connect();
    api.pushUpdates([membership(470, 111)]);
    await drained(470);
    const remove = ctx.host.secrets.remove;
    ctx.host.secrets.remove = (key) => { if (key !== admissionKey) remove(key); };
    await im.disconnect();
    expect(im.getStatus()).toMatchObject({ kind: 'error', code: 'secret-unavailable' });
    expect(ctx.secrets.has('telegram-bot-token')).toBe(true);
    ctx.host.secrets.remove = remove;
    await im.disconnect();
    expect(im.getStatus().kind).toBe('idle');
    expect(ctx.secrets.has(admissionKey)).toBe(false);
    expect(ctx.secrets.has('telegram-bot-token')).toBe(false);
  });

  it('通知失败尊重 Telegram retry_after，不在 60 秒后提前重发', async () => {
    const clock = vi.spyOn(Date, 'now');
    const started = Date.now();
    try {
      clock.mockReturnValue(started);
      await connect();
      api.failNextCall('sendMessage', new TelegramApiError('sendMessage', 429, 'rate limited', 300));
      api.pushUpdates([membership(480)]);
      await drained(480);
      const count = () => api.calls.filter((c) => c.method === 'sendMessage' && c.params.reply_markup).length;
      expect(count()).toBe(1);
      clock.mockReturnValue(started + 120_000);
      api.pushUpdates([groupMessage({ text: 'wait', fromId: 222, messageId: 481, mentionBot: true })]);
      await drained(481);
      expect(count()).toBe(1);
      clock.mockReturnValue(started + 300_000);
      api.pushUpdates([groupMessage({ text: 'retry', fromId: 222, messageId: 482, mentionBot: true })]);
      await drained(482);
      expect(count()).toBe(2);
    } finally { clock.mockRestore(); }
  });

  it('准入通知超时后释放聊天链，用户自己的消息仍可继续', async () => {
    await connect();
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const original = api.call.bind(api);
    let waiting = false;
    api.call = async (name, params, signal) => {
      if (name !== 'sendMessage' || !params?.reply_markup) return original(name, params, signal);
      waiting = true;
      return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
    };
    const messages: IMMessageEvent[] = [];
    im.onMessage((m) => messages.push(m));
    try {
      api.pushUpdates([groupMessage({ text: 'owner', fromId: 111, messageId: 483, mentionBot: true })]);
      await vi.waitFor(() => expect(waiting).toBe(true));
      expect(timeoutSpy).toHaveBeenCalledWith(4_500);
      timeout.abort();
      await drained(483);
      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(messages[0].speaker?.isOwner).toBe(true);
    } finally { timeoutSpy.mockRestore(); }
  });

  it.each(['sendMessage', 'answerCallbackQuery', 'editMessageText'])('dispose 取消挂起的准入 %s 请求并释放更新链', async (method) => {
    await connect();
    if (method !== 'sendMessage') {
      api.pushUpdates([membership(490)]);
      await drained(490);
    }
    const original = api.call.bind(api);
    let captured: AbortSignal | undefined;
    api.call = async (name, params, signal) => {
      if (name !== method) return original(name, params, signal);
      captured = signal;
      return new Promise((_, reject) => {
        if (signal?.aborted) reject(new Error('aborted'));
        else signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    api.pushUpdates([method === 'sendMessage' ? membership(491) : click(approvalButton(), 491)]);
    await vi.waitFor(() => expect(captured).toBeDefined());
    await im.dispose();
    expect(captured!.aborted).toBe(true);
  });

  it.each([
    { name: '用户邀请', actor: 111, joined: true, expected: 'approved' },
    { name: '他人邀请待批准', actor: 222, joined: true, expected: 'pending' },
    { name: '移出群', actor: 222, joined: false, expected: 'denied' },
  ])('$name 的通知挂起时，准入保存后仍继续轮询和派发用户私聊', async ({ actor, joined, expected }) => {
    await connect();
    const original = api.call.bind(api);
    let noticeSignal: AbortSignal | undefined;
    api.call = async (method, params, signal) => {
      if (method !== 'sendMessage') return original(method, params, signal);
      noticeSignal = signal;
      return new Promise((_, reject) => {
        if (signal?.aborted) reject(new Error('aborted'));
        else signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    const messages: IMMessageEvent[] = [];
    im.onMessage((m) => messages.push(m));
    api.pushUpdates([membership(500, actor, joined), privateMessage('still here', 111, 501)]);
    await vi.waitFor(() => expect(noticeSignal).toBeDefined());
    await drained(501);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0].senderId).toBe(OWNER_ID);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe(expected);
    await im.dispose();
    expect(noticeSignal!.aborted).toBe(true);
  });

  it('批准保存失败不放行，换绑定用户后旧批准和旧按钮均无效', async () => {
    await connect();
    api.pushUpdates([membership(440)]);
    await drained(440);
    const button = approvalButton();
    const write = ctx.host.secrets.write;
    ctx.host.secrets.write = (key, value) => key === admissionKey ? false : write(key, value);
    api.pushUpdates([click(button, 441)]);
    await drained(441);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('pending');
    ctx.host.secrets.write = write;
    api.pushUpdates([click(button, 442)]);
    await drained(442);
    await ctx.handlers.get('telegramBot:set-config')!({ token: '999:secret-token-abcdefghijk', ownerUserId: '333' });
    api.pushUpdates([click(button, 443, 333, 333), groupMessage({ text: 'no inherited access', fromId: 222, messageId: 444, mentionBot: true })]);
    await drained(444);
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).identity).toBe('999:333');
    expect(JSON.parse(ctx.secrets.get(admissionKey)!).groups['-100200'].status).toBe('pending');
  });
});

describe('Telegram 群转发图片合并、有界补图与流式回流去重', () => {
  let tmpDir: string;
  let ctx: ReturnType<typeof createHost>;
  let api: ReturnType<typeof createFakeApi>;
  let im: TelegramIM;
  let behavior: TelegramBehaviorConfig;

  const connect = async (): Promise<void> => {
    await im.init();
    await ctx.handlers.get('telegramBot:set-config')!({
      token: '999:secret-token-abcdefghijk',
      ownerUserId: OWNER_ID,
    });
    const joined: TgUpdate = {
      update_id: 1,
      my_chat_member: {
        chat: { id: -100200, type: 'supergroup', title: 'Ops' },
        from: { id: Number(OWNER_ID), is_bot: false, first_name: 'Owner' },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: 'left', user: BOT },
        new_chat_member: { status: 'member', user: BOT },
      },
    };
    api.pushUpdates([joined]);
    await vi.waitFor(() => {
      expect(ctx.secrets.get('telegram-updates-offset')).toBe(`${BOT.id}:2`);
    });
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-tg-bugs-'));
    ctx = createHost(tmpDir);
    stubImageStore(ctx.host);
    api = createFakeApi({ retainUntilOffset: true });
    const origCall = api.call.bind(api);
    api.call = (async (method: string, params: Record<string, unknown> = {}, signal?: AbortSignal) => {
      if (method === 'getFile') {
        api.calls.push({ method, params });
        const fileId = String(params.file_id ?? 'f');
        return { file_id: fileId, file_unique_id: `u-${fileId}`, file_path: `photos/${fileId}.jpg`, file_size: 4 };
      }
      return origCall(method, params, signal);
    }) as typeof api.call;
    behavior = { emojiReactions: 'off', replyQuoteGroup: 'first', replyQuoteDm: 'off' };
    im = new TelegramIM(ctx.host, {
      apiFactory: () => api,
      behavior: () => behavior,
      forwardBurstSettleMs: 250,
    });
    im.registerIpc();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { status: 200 }),
    );
  });

  afterEach(async () => {
    await im.dispose();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('转发图片先到、附言紧随其后(无 media_group_id): 合批带图交付且历史补图不重复', async () => {
    const events: IMMessageEvent[] = [];
    let resolveForwardedBuffered!: () => void;
    const forwardedBuffered = new Promise<void>((resolve) => {
      resolveForwardedBuffered = resolve;
    });
    im.onMessage((e) => events.push(e));
    im.onGroupWindowMessage((e) => {
      if (e.messageId === '501') resolveForwardedBuffered();
    });
    await connect();

    const forwardedPhoto = groupMessage({ text: '', fromId: 111, messageId: 501 });
    forwardedPhoto.update_id = 10;
    forwardedPhoto.message!.text = undefined;
    forwardedPhoto.message!.caption = '原图说明';
    forwardedPhoto.message!.forward_origin = {
      type: 'channel',
      date: Math.floor(Date.now() / 1000),
      chat: { id: -100888, type: 'channel', title: 'DailyTech' },
      message_id: 901,
    };
    forwardedPhoto.message!.photo = [
      { file_id: 'fwd-img-1', file_unique_id: 'u-fwd-1', width: 800, height: 600 },
    ];
    const comment = groupMessage({
      text: '帮我看一下这张图',
      fromId: 111,
      messageId: 502,
      mentionBot: true,
    });
    comment.update_id = 11;

    api.pushUpdates([forwardedPhoto]);
    await forwardedBuffered;
    api.pushUpdates([comment]);

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].attachments).toHaveLength(1);
    expect(events[0].attachments[0]).toMatchObject({ kind: 'image', mimeType: 'image/jpeg' });
    expect(events[0].text).toContain('帮我看一下这张图');
    expect(events[0].text).toContain('[转发自 DailyTech]');

    const history = await im.collectGroupHistoryMedia(
      '-100200',
      ['501'],
      events[0].raw as TgMessage,
      { attachmentMessageIds: ['501'], provided: events[0].attachments },
    );
    expect(history.attachments).toEqual([]);
    expect(history.unavailable).toEqual([]);
  });

  it('同批次附言先到、紧跟转发图片(无 media_group_id): 合批带图并推进游标', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();

    const nowSecVal = Math.floor(Date.now() / 1000);
    const comment = groupMessage({
      text: '总结这张图',
      fromId: 111,
      messageId: 510,
      mentionBot: true,
    });
    comment.update_id = 20;
    comment.message!.date = nowSecVal;

    const forwardedPhoto = groupMessage({ text: '', fromId: 111, messageId: 511 });
    forwardedPhoto.update_id = 21;
    forwardedPhoto.message!.date = nowSecVal + 1;
    forwardedPhoto.message!.text = undefined;
    forwardedPhoto.message!.forward_origin = {
      type: 'hidden_user',
      date: nowSecVal,
      sender_user_name: 'Alice',
    };
    forwardedPhoto.message!.photo = [
      { file_id: 'fwd-img-2', file_unique_id: 'u-fwd-2', width: 640, height: 480 },
    ];

    api.pushUpdates([comment, forwardedPhoto]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0].attachments).toHaveLength(1);
    expect(events[0].text).toContain('总结这张图');
    await vi.waitFor(() => {
      expect(ctx.secrets.get('telegram-updates-offset')).toBe(`${BOT.id}:22`);
    });
  });

  it('默认群模式下普通文本不吞掉同批次紧随的带 @bot 转发图片', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();

    const nowSecVal = Math.floor(Date.now() / 1000);
    const plainComment = groupMessage({
      text: '先发个背景说明',
      fromId: 111,
      messageId: 520,
      mentionBot: false,
    });
    plainComment.update_id = 25;
    plainComment.message!.date = nowSecVal;

    const triggeredForward = groupMessage({ text: '', fromId: 111, messageId: 521 });
    triggeredForward.update_id = 26;
    triggeredForward.message!.date = nowSecVal + 1;
    triggeredForward.message!.text = undefined;
    triggeredForward.message!.caption = `@${BOT.username} 帮我分析这张图`;
    triggeredForward.message!.caption_entities = [
      { type: 'mention', offset: 0, length: BOT.username.length + 1 },
    ];
    triggeredForward.message!.forward_origin = {
      type: 'hidden_user',
      date: nowSecVal,
      sender_user_name: 'Alice',
    };
    triggeredForward.message!.photo = [
      { file_id: 'fwd-trigger-1', file_unique_id: 'u-fwd-trigger-1', width: 640, height: 480 },
    ];

    api.pushUpdates([plainComment, triggeredForward]);
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 3000 });
    expect(events[0].text).toContain('帮我分析这张图');
    expect(events[0].attachments).toHaveLength(1);
    expect(events[0].invoked).toBe(true);
  });

  it('转发突发超时收口优先以显式 @bot 成员为主消息, 附带前序转发图片', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();

    const nowSecVal = Math.floor(Date.now() / 1000);
    const firstForward = groupMessage({ text: '', fromId: 111, messageId: 530 });
    firstForward.update_id = 27;
    firstForward.message!.date = nowSecVal;
    firstForward.message!.text = undefined;
    firstForward.message!.caption = '原图说明';
    firstForward.message!.forward_origin = {
      type: 'hidden_user',
      date: nowSecVal,
      sender_user_name: 'Bob',
    };
    firstForward.message!.photo = [
      { file_id: 'fwd-burst-1', file_unique_id: 'u-fwd-burst-1', width: 640, height: 480 },
    ];

    const secondForward = groupMessage({ text: '', fromId: 111, messageId: 531 });
    secondForward.update_id = 28;
    secondForward.message!.date = nowSecVal;
    secondForward.message!.text = undefined;
    secondForward.message!.caption = `@${BOT.username} 对比这两张`;
    secondForward.message!.caption_entities = [
      { type: 'mention', offset: 0, length: BOT.username.length + 1 },
    ];
    secondForward.message!.forward_origin = {
      type: 'hidden_user',
      date: nowSecVal,
      sender_user_name: 'Bob',
    };
    secondForward.message!.photo = [
      { file_id: 'fwd-burst-2', file_unique_id: 'u-fwd-burst-2', width: 640, height: 480 },
    ];

    api.pushUpdates([firstForward, secondForward]);
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 3000 });
    expect(events[0].text).toContain('对比这两张');
    expect(events[0].attachments).toHaveLength(2);
    expect(events[0].invoked).toBe(true);
  });

  it('转发媒体满六条后再同批跟进附言与第七张转发图时, 第七张图不丢失', async () => {
    const events: IMMessageEvent[] = [];
    im.onMessage((e) => events.push(e));
    await connect();

    const nowSecVal = Math.floor(Date.now() / 1000);
    const mkFwd = (updateId: number, messageId: number, caption?: string): TgUpdate => {
      const u = groupMessage({ text: '', fromId: 111, messageId });
      u.update_id = updateId;
      u.message!.date = nowSecVal;
      u.message!.text = undefined;
      if (caption) {
        u.message!.caption = caption;
        if (caption.startsWith(`@${BOT.username}`)) {
          u.message!.caption_entities = [
            { type: 'mention', offset: 0, length: BOT.username.length + 1 },
          ];
        }
      }
      u.message!.forward_origin = {
        type: 'hidden_user',
        date: nowSecVal,
        sender_user_name: 'Carol',
      };
      u.message!.photo = [
        { file_id: `fwd-over-${messageId}`, file_unique_id: `u-over-${messageId}`, width: 320, height: 240 },
      ];
      return u;
    };

    const sixForwards = Array.from({ length: 6 }, (_, idx) => mkFwd(40 + idx, 540 + idx));
    const comment = groupMessage({
      text: '先看这六张',
      fromId: 111,
      messageId: 546,
      mentionBot: true,
    });
    comment.update_id = 46;
    comment.message!.date = nowSecVal;
    const seventhForward = mkFwd(47, 547, `@${BOT.username} 还有第七张`);

    api.pushUpdates([...sixForwards, comment, seventhForward]);
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 3000 });
    expect(events[0].text).toContain('先看这六张');
    expect(events[0].attachments).toHaveLength(6);
    expect(events[1].text).toContain('还有第七张');
    expect(events[1].attachments).toHaveLength(1);
    await vi.waitFor(() => {
      expect(ctx.secrets.get('telegram-updates-offset')).toBe(`${BOT.id}:48`);
    });
  });

  it('collectGroupHistoryMedia 按 imagesOnly + sameSenderId + maxAgeMs + maxImages=2 有界取图', async () => {
    await connect();
    const nowSecVal = Math.floor(Date.now() / 1000);
    const mkGroupMedia = (
      updateId: number,
      messageId: number,
      fromId: number,
      ageSec: number,
      kind: 'photo' | 'video',
    ): TgUpdate => {
      const u = groupMessage({ text: '', fromId, messageId });
      u.update_id = updateId;
      u.message!.text = undefined;
      u.message!.date = nowSecVal - ageSec;
      if (kind === 'photo') {
        u.message!.photo = [{ file_id: `p-${messageId}`, file_unique_id: `up-${messageId}`, width: 200, height: 200 }];
      } else {
        u.message!.video = {
          file_id: `v-${messageId}`,
          file_unique_id: `uv-${messageId}`,
          file_name: 'clip.mp4',
          mime_type: 'video/mp4',
        };
      }
      return u;
    };

    api.pushUpdates([
      mkGroupMedia(30, 601, 222, 300, 'photo'),
      mkGroupMedia(31, 602, 333, 20, 'photo'),
      mkGroupMedia(32, 603, 222, 15, 'video'),
      mkGroupMedia(33, 604, 222, 12, 'photo'),
      mkGroupMedia(34, 605, 222, 8, 'photo'),
      mkGroupMedia(35, 606, 222, 4, 'photo'),
    ]);
    await vi.waitFor(() => {
      expect(ctx.secrets.get('telegram-updates-offset')).toBe(`${BOT.id}:36`);
    });

    const collected = await im.collectGroupHistoryMedia(
      '-100200',
      ['601', '602', '603', '604', '605', '606'],
      { message_id: 607, date: nowSecVal },
      { imagesOnly: true, sameSenderId: '222', maxAgeMs: 120_000, maxImages: 2 },
    );
    expect(collected.attachments).toHaveLength(2);
    expect(collected.attachments.every((att) => att.kind === 'image')).toBe(true);
    expect(collected.unavailable).toEqual([]);
  });

  it('流式过程载体不写入群窗口，定稿后群窗口仅保留最终消息(HTML 回落、Rich 终稿与 NO_REPLY)', async () => {
    const window: TelegramGroupWindowEntry[] = [];
    im.onGroupWindowMessage((e) => window.push(e));
    await connect();
    window.length = 0;

    api.failNextCall('sendRichMessage', new TelegramApiError('sendRichMessage', 404, 'Not Found'));
    const htmlHandle = await im.startStreamingText('g/-100200', '⚙️ 工作中 · 2s');
    await htmlHandle.finalize('HTML 最终回复');
    expect(window.map((e) => e.text)).toEqual(['HTML 最终回复']);
    expect(api.calls.some((c) => c.method === 'deleteMessage')).toBe(true);

    window.length = 0;
    const silentHandle = await im.startStreamingText('g/-100200', '⚙️ 思考中');
    await silentHandle.finalize('NO_REPLY');
    expect(window).toEqual([]);

    await im.dispose();
    const api2 = createFakeApi({ retainUntilOffset: true });
    const im2 = new TelegramIM(ctx.host, {
      apiFactory: () => api2,
      behavior: () => behavior,
    });
    im2.registerIpc();
    const richWindow: TelegramGroupWindowEntry[] = [];
    im2.onGroupWindowMessage((e) => richWindow.push(e));
    await im2.init();
    const richHandle = await im2.startStreamingText('g/-100200', '⚙️ 工作中 · 3s');
    await richHandle.finalize('Rich 最终回复');
    expect(richWindow.map((e) => e.text)).toEqual(['Rich 最终回复']);
    await im2.dispose();
  });

  it('routesOwnerDmCard 识别群/话题并保持群流式载体跨连续私聊授权单条收口', async () => {
    const events: IMMessageEvent[] = [];
    const windowEntries: TelegramGroupWindowEntry[] = [];
    im.onMessage((e) => events.push(e));
    im.onGroupWindowMessage((e) => windowEntries.push(e));
    await connect();
    windowEntries.length = 0;

    expect(im.routesOwnerDmCard('g/-100200')).toBe(true);
    expect(im.routesOwnerDmCard('g/-100200/42')).toBe(true);
    expect(im.routesOwnerDmCard('111')).toBe(false);

    api.pushUpdates([
      groupMessage({ text: '看一下这份 PDF', fromId: 111, messageId: 95, mentionBot: true }),
    ]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    windowEntries.length = 0;

    const lane = events[0].senderId;
    const callOffset = api.calls.length;
    const turn = im.beginOutboundTurn(lane);
    const handle = await im.startStreamingText(lane, '⚙️ 工作中 · 1 项 · 0s', { turn });

    const groupSendBefore = api.calls.slice(callOffset).filter(
      (c) => (c.method === 'sendMessage' || c.method === 'sendRichMessage') && String(c.params.chat_id) === '-100200',
    );
    expect(groupSendBefore).toHaveLength(1);

    for (const tool of ['WebFetch', 'Bash']) {
      await im.sendInteractiveCard(
        lane,
        { title: `授权 ${tool}`, body: `运行 ${tool}？`, buttons: [{ id: 'allow', label: '允许' }] },
        { deliverToOwnerDm: true, ownerDmNote: '群聊里的任务需要你授权。', ownerDmSourceMessageId: events[0].messageId },
      );
      handle.replace(`⚙️ 工作中 · 1 项 · 2s\n> ⏳ 等待授权 · 需要你确认`);
    }

    const dmCards = api.calls.slice(callOffset).filter((c) => c.method === 'sendMessage' && String(c.params.chat_id) === '111');
    expect(dmCards).toHaveLength(2);
    expect(String(dmCards[0]!.params.text)).toContain('https://t.me/c/200/95');

    await handle.finalize('最终总结：PDF 核心结论已整理完成。');
    im.endOutboundTurn(turn);

    const groupFinalSends = api.calls.slice(callOffset).filter(
      (c) => (c.method === 'sendMessage' || c.method === 'sendRichMessage') && String(c.params.chat_id) === '-100200',
    );
    expect(groupFinalSends).toHaveLength(2);
    expect(groupFinalSends[1]!.params.reply_parameters).toEqual({
      message_id: 95,
      allow_sending_without_reply: true,
    });
    expect(api.calls.slice(callOffset).filter((c) => c.method === 'deleteMessage' && String(c.params.chat_id) === '-100200')).toHaveLength(1);
    expect(windowEntries.map((e) => e.text)).toEqual(['最终总结：PDF 核心结论已整理完成。']);
  });
});
