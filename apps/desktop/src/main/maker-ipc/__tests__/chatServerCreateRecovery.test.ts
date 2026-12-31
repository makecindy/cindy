import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Reply = { status: number; body: unknown } | Error;
const fixture = vi.hoisted(() => ({
  endpoint: 'https://chat.example',
  posts: [] as Array<{ url: string; body: Record<string, unknown> }>,
  calls: [] as string[],
  sockets: [] as Array<{ emit(event: string, ...args: unknown[]): boolean; send: ReturnType<typeof vi.fn> }>,
  reply: null as null | ((reply: Reply) => void),
  posted: null as null | (() => void),
  refresh: vi.fn(async () => true),
}));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => 'isolated-test-token', refresh: fixture.refresh }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => fixture.endpoint }));
vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: vi.fn(async () => []), download: vi.fn(async () => null), cacheGeneration: 0 }) }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatSendJournal.js', () => ({ chatSendJournal: () => ({ read: () => null, save: vi.fn(), confirm: vi.fn(), forgetRoom: vi.fn() }) }));
vi.mock('../chatLocalHistory.js', () => ({ chatLocalHistory: () => ({ canDisplay: () => true, read: () => null,
  save: vi.fn(), forget: vi.fn(), flush: vi.fn(), dispose: vi.fn() }) }));
vi.mock('../chatThreadIndexCache.js', () => ({ createChatThreadIndexCache: () => ({ peek: () => undefined, load: async () => null, save: vi.fn(),
  forget: vi.fn(), flush: async () => undefined, dispose: vi.fn() }), THREAD_INDEX_CACHE_MAX_ENTRIES: 120 }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/isolated' } }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = () => { throw Object.assign(new Error('No files in fixture'), { code: 'ENOENT' }); };
  return { ...actual, default: { ...actual, readFileSync, existsSync: () => false }, readFileSync, existsSync: () => false };
});
vi.mock('../botGroupChatService.js', () => ({ readPersistedReplyText: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => null, getDbClient: () => ({ drizzle: {
  select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) }),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
}, tx: async () => undefined }) }));
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return { request: (url: URL | string, options: { method: string }, callback: (response: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end: (data?: string) => {
        const { pathname, search } = new URL(url);
        const route = pathname.slice(3) + search;
        fixture.calls.push(`${options.method} ${route}`);
        const settle = (reply: Reply) => {
          if (reply instanceof Error) { req.emit('error', reply); return; }
          const response = Object.assign(new EventEmitter(), { statusCode: reply.status, headers: {} });
          callback(response);
          response.emit('data', Buffer.from(JSON.stringify(reply.body)));
          response.emit('end');
        };
        if (route === '/conversations' && options.method === 'POST') {
          fixture.posts.push({ url: String(url), body: JSON.parse(data!) });
          fixture.reply = settle;
          fixture.posted?.();
          return;
        }
        const body = route === '/me' ? { actor: { id: '30000000-0000-4000-8000-000000000001' } }
          : route === '/executions/claim' ? { execution: null }
            : route === '/actors' || route.startsWith('/conversations?') ? [] : {};
        queueMicrotask(() => settle({ status: 200, body }));
      },
      destroy: (error: Error) => req.emit('error', error),
    });
    return req;
  } };
});
vi.mock('node:https', async () => ({ request: (await import('node:http')).request }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1; readyState = 1; send = vi.fn();
    constructor() { super(); fixture.sockets.push(this); }
    close() { this.emit('close'); }
  } };
});

import {
  activeOwnerScopeKey, beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp,
  getDataOwnerLifetime, isAppSessionBoundaryPending,
} from '../../appSessionState.js';
import { createBroadcastTap } from '../../device-link/broadcastTapCore.js';
import { withChatServer } from '../chatServer.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';

const roomId = '10000000-0000-4000-8000-000000000001';
const created: Reply = { status: 201, body: { id: roomId } };
const recover = () => { commitVolatileAppSession('cloud', 'account-a', true); };

describe('group creation while the account session recovers', () => {
  let service: BotGroupChatService;
  const onChanged = vi.fn();
  const subscriptions = () => fixture.sockets
    .flatMap(socket => socket.send.mock.calls.map(([frame]) => JSON.parse(String(frame))))
    .filter(frame => frame.type === 'subscribe' && frame.scope === `conversation:${roomId}`);

  async function create(during: () => unknown, reply: Reply = created) {
    const posted = new Promise<void>(resolve => { fixture.posted = resolve; });
    const result = service.createGroup({ name: 'Fixture group', botIds: [] });
    await posted;
    onChanged.mockClear();
    during();
    fixture.reply!(reply);
    return result;
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('XDT_ISOLATED', '0');
    fixture.endpoint = 'https://chat.example';
    fixture.posts = []; fixture.calls = []; fixture.sockets = [];
    commitVolatileAppSession('cloud', 'account-a');
    const tap = createBroadcastTap({ activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending });
    service = withChatServer({ listGroups: async () => ({ ok: true, groups: [] }), dispose: vi.fn() } as unknown as BotGroupChatService, {
      captureOwnerScope: tap.captureDataOwnerBroadcastScope,
      isOwnerScopeCurrent: tap.isDataOwnerBroadcastScopeCurrent,
      ownerLifetime: getDataOwnerLifetime,
      onChanged,
    } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(2_500);
    fixture.sockets[0].emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(200);
  });
  afterEach(() => {
    service.dispose();
    vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks();
  });

  it('follows the new group when the session stays unchanged', async () => {
    expect(await create(() => undefined)).toEqual({ ok: true, groupId: roomId });
    await vi.advanceTimersByTimeAsync(200);
    expect(subscriptions()).toHaveLength(1);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ groupId: roomId }), expect.anything());
  });

  it.each([
    ['the same account recovered', recover],
    ['the recovered window already replaced the old service', () => { recover(); expect(service.chatServer).toBeDefined(); }],
    ['the same account recovered twice', () => { recover(); recover(); }],
  ])('returns the confirmed group once when %s', async (_name, during) => {
    const before = getActiveAppSession();
    expect(await create(during)).toEqual({ ok: true, groupId: roomId });
    expect(getActiveAppSession()).toMatchObject({ dataOwnerId: before.dataOwnerId });
    expect(getActiveAppSession().generation).toBeGreaterThan(before.generation);
    expect(fixture.posts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(subscriptions()).toHaveLength(0);
    expect(onChanged.mock.calls.filter(([payload]) => payload.groupId === roomId)).toHaveLength(0);
  });

  it('returns the confirmed group while the same account is still recovering', async () => {
    let release = () => {};
    const result = await create(() => { release = beginAppSessionBoundary(); });
    release();
    expect(result).toEqual({ ok: true, groupId: roomId });
    expect(fixture.posts).toHaveLength(1);
    expect(subscriptions()).toHaveLength(0);
  });

  it.each([
    ['another account signed in', () => { commitVolatileAppSession('cloud', 'account-b'); }],
    ['the account left and returned', () => { commitVolatileAppSession('cloud', 'account-b'); commitVolatileAppSession('cloud', 'account-a'); }],
    ['the account signed out and returned', () => { commitVolatileAppSession('signed-out'); commitVolatileAppSession('cloud', 'account-a'); }],
    ['the recovered account uses another server', () => { recover(); fixture.endpoint = 'https://other-chat.example'; }],
  ])('withholds the old result when %s', async (_name, during) => {
    const result = await create(during);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(roomId);
    expect(fixture.posts).toHaveLength(1);
    expect(subscriptions()).toHaveLength(0);
  });

  it.each([
    ['a refusal', 'PERMISSION_DENIED', { status: 403, body: { error: { code: 'ROLE_REQUIRED' } } }],
    ['an expired token', 'AUTH_REQUIRED', { status: 401, body: { error: { code: 'INVALID_TOKEN' } } }],
    ['a rate limit', 'SERVICE_ERROR', { status: 429, body: { error: { code: 'RATE_LIMITED' } } }],
    ['a lost response', 'REQUEST_TIMEOUT', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ] satisfies Array<[string, string, Reply]>)('reports the real failure without resending after recovery and %s', async (_name, errorCode, reply) => {
    expect(await create(recover, reply)).toMatchObject({ ok: false, errorCode });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.refresh).not.toHaveBeenCalled();
  });
});
