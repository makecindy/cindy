import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ share: vi.fn(), ownerGeneration: 1, download: vi.fn(), packaged: true, urls: [] as string[], wsUrls: [] as string[], exists: vi.fn(), config: '', inviteBase: 'https://relay.example.test', region: 'global' as 'global' | 'cn' | 'dev', handle: vi.fn(), refresh: vi.fn(async () => true), profiles: [] as unknown[], sockets: [] as import('ws').WebSocket[] }));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => 'isolated-test-token', refresh: fixture.refresh, getActiveAuthRealm: () => fixture.region === 'global' ? 'global' : 'cn', getAuthState: () => ({ ownerGeneration: fixture.ownerGeneration, user: { id: 'fixture-owner' }, mode: 'personal' }) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: (key: string) => key === 'shareBaseUrl' ? fixture.inviteBase : 'https://chat.cindy.app', getBuildClientEndpoint: () => fixture.inviteBase }));
vi.mock('../../../shared/brandRegion.js', () => ({ get CURRENT_CINDY_REGION() { return fixture.region; } }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: vi.fn(async () => []), download: fixture.download }) }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('electron', () => ({ net: { fetch: fixture.share }, app: { get isPackaged() { return fixture.packaged; }, getPath: () => '/isolated' } }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      readFileSync: () => { throw Object.assign(new Error('No owner-local settings in fixture'), { code: 'ENOENT' }); },
      existsSync: () => false,
    },
    existsSync: fixture.exists, readFileSync: () => fixture.config || '{"baseUrl":"https://example.com","token":"test"}',
  };
});
vi.mock('../botGroupChatService.js', () => ({ readPersistedReplyText: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {
  select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve(fixture.profiles), { limit: async () => [{ id: 'existing-local-group' }] }) }) }),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
} }) }));
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return { request: (url: string, options: { method: string; headers: Record<string, string> }, callback: (response: unknown) => void) => {
    fixture.urls.push(String(url));
    const req = Object.assign(new EventEmitter(), {
      end: (data?: string) => {
        void Promise.resolve().then(() => fixture.handle(new URL(url).pathname.slice(3) + new URL(url).search, options.method, data ? JSON.parse(data) : undefined, options.headers))
          .then(result => {
            const response = Object.assign(new EventEmitter(), { statusCode: result?.status ?? 200, headers: result?.headers ?? {} });
            callback(response);
            response.emit('data', Buffer.from(result?.raw ?? JSON.stringify(result?.body ?? {})));
            response.emit('end');
          }, error => req.emit('error', error));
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
    static OPEN = 1; readyState = 0; send = vi.fn();
    constructor(url: URL) { super(); fixture.wsUrls.push(String(url)); fixture.sockets.push(this as unknown as import('ws').WebSocket); }
    close() { this.emit('close'); }
  } };
});
import { withChatServer } from '../chatServer.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';

describe('Chat Server invitation contract', () => {
  const groupId = '10000000-0000-4000-8000-000000000001';
  const selfId = '30000000-0000-4000-8000-000000000001';
  const token = 'a'.repeat(43);
  const link = `cindy://chat-invite/${token}`;
  const shareId = 's'.repeat(32);
  const shareLink = `https://relay.example.test/chat-invite/${shareId}`;
  const clientId = '40000000-0000-4000-8000-000000000001';
  let service: BotGroupChatService;
  let expiresAt: unknown;
  let reusable: boolean | undefined;
  let members: unknown[];
  beforeEach(() => {
    fixture.ownerGeneration = 1;
    fixture.share.mockImplementation(async (url: string) => url.endsWith('/api/shares') ? Response.json({ schemaVersion: 1, kind: 'chat-invite', includeAttribution: true, shareId, url: `${fixture.inviteBase.replace(/\/+$/, '')}/chat-invite/${shareId}` }) : url.endsWith('/token') ? Response.json({ token }) : Response.json({ revoked: true }));
    fixture.packaged = true; fixture.profiles = []; fixture.sockets = [];
    fixture.inviteBase = 'https://relay.example.test'; fixture.region = 'global';
    expiresAt = null; reusable = true;
    members = [{ id: selfId, ownerActorId: selfId, state: 'joined', role: 'owner' }];
    fixture.handle.mockImplementation(route => {
      if (route === '/me') return { body: { actor: { id: selfId } } };
      if (route.endsWith('/snapshot')) return { body: { room: { id: groupId, kind: 'group', dissolved_at: null }, members, cursor: '0' } };
      if (route === `/conversations/${groupId}/invite-links`) return { body: { token, expiresAt, ...(reusable !== undefined ? { reusable } : {}) } };
      if (route === '/invite-links/preview') return { body: { groupId, name: 'Group', inviterName: 'Host', expiresAt, ...(reusable !== undefined ? { reusable } : {}), joined: false } };
      if (route.endsWith('/invite-links/revoke')) return { body: { revoked: true } };
      return { body: [] };
    });
    service = withChatServer({ dispose: vi.fn(), listGroups: vi.fn(async () => ({ ok: true, groups: [] })) } as unknown as BotGroupChatService, {} as BotGroupChatServiceDeps);
  });
  afterEach(() => { service.dispose(); vi.clearAllMocks(); });
  it('shares a live public address instead of creating a personal invite, and joins by address', async () => {
    members = [{ id: selfId, ownerActorId: selfId, state: 'joined', role: 'member' }];
    fixture.handle.mockImplementation(route => {
      if (route === '/me') return { body: { actor: { id: selfId }, capabilities: { groupPublicAddress: 1 } } };
      if (route.endsWith('/snapshot')) return { body: { room: { id: groupId, kind: 'group', dissolved_at: null, archived: false, public_address: 'cindy' }, members, cursor: '0' } };
      if (route === '/public-addresses/preview') return { body: { address: 'cindy', groupId, name: 'Group', description: '', joined: false, avatar: null, memberCount: 2, memberAvatars: [] } };
      if (route === '/public-addresses/join') return { body: { groupId } };
      return { body: [] };
    });
    expect(await service.chatServer!.createInvite({ groupId, clientId })).toEqual({ ok: true, link: 'https://relay.example.test/g/cindy', expiresAt: null, reusable: true, publicAddress: true });
    expect(fixture.handle.mock.calls.some(([route]) => String(route).includes('/invite-links'))).toBe(false);
    expect(fixture.share).not.toHaveBeenCalled();
    expect(await service.chatServer!.previewInvite({ link: 'https://share.elsewhere.test/g/cindy' })).toEqual({ ok: true, groupId, name: 'Group', joined: false, expiresAt: null, reusable: true, publicAddress: 'cindy' });
    expect(await service.chatServer!.acceptInvite({ link: 'cindy://public-group/cindy', clientId })).toEqual({ ok: true, groupId });
    expect(fixture.handle).toHaveBeenCalledWith('/public-addresses/join', 'POST', { address: 'cindy', operationId: clientId }, expect.anything());
    expect(await service.chatServer!.revokeInvite({ groupId, link: 'https://relay.example.test/g/cindy', clientId })).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });
  it.each([[null, true], ['2026-10-10T12:00:00.000Z', false], ['2026-10-10T12:00:00.000Z', undefined]] as const)('preserves expiry %s / reusable %s across creation and preview', async (value, reuse) => {
    expiresAt = value; reusable = reuse;
    expect(await service.chatServer!.createInvite({ groupId, clientId })).toEqual({ ok: true, link: shareLink, expiresAt, ...(reusable !== undefined ? { reusable } : {}) });
    expect(await service.chatServer!.previewInvite({ link })).toEqual({ ok: true, groupId, name: 'Group', inviterName: 'Host', expiresAt, ...(reusable !== undefined ? { reusable } : {}), joined: false });
    expect(fixture.handle).toHaveBeenCalledWith(`/conversations/${groupId}/invite-links`, 'POST', { operationId: clientId }, expect.objectContaining({ 'X-Chat-Actor': selfId }));
  });
  it.each(['global', 'cn', 'dev'] as const)('creates an opaque share link for %s and keeps its management actor', async region => {
    fixture.region = region;
    const created = await service.chatServer!.createInvite({ groupId, clientId });
    expect(created).toMatchObject({ ok: true, link: shareLink });
    const call = fixture.share.mock.calls.find(([url]) => url.endsWith('/api/shares'))!;
    expect(JSON.parse(call[1].body)).toMatchObject({ kind: 'chat-invite', reference: groupId, token, actorId: selfId, includeAttribution: true, region: region === 'global' ? 'global' : 'cn' });
    expect(call[1].redirect).toBe('error');
    expect(new Headers(call[1].headers).get('authorization')).toBe('Bearer isolated-test-token');
    expect(shareLink).not.toContain(token);
    expect((await service.chatServer!.previewInvite({ link: shareLink })).ok).toBe(true);
    expect(await service.chatServer!.revokeInvite({ groupId, link: shareLink, clientId })).toEqual({ ok: true, revoked: true });
    expect(fixture.share.mock.calls.some(([url]) => url === `https://relay.example.test/api/chat-invites/${shareId}/revoked`)).toBe(true);
  });
  it.each(['', 'not-a-url', 'http://relay.example.test', 'https://user:fixture@relay.example.test', 'https://relay.example.test?key=fixture', 'https://relay.example.test#fixture'])(
    'rejects an invalid share endpoint before generating an invite (%s)', async base => {
      fixture.inviteBase = base;
      expect((await service.chatServer!.createInvite({ groupId, clientId })).ok).toBe(false);
      expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/invite-links'))).toBe(false);
    },
  );
  it('uses the selected owned companion for both invitation generation and sharing', async () => {
    const companion = '20000000-0000-4000-8000-000000000001';
    members = [{ id: companion, ownerActorId: selfId, state: 'joined', role: 'admin' }];
    expect(await service.chatServer!.createInvite({ groupId, clientId })).toMatchObject({ ok: true, link: shareLink });
    expect(fixture.handle).toHaveBeenCalledWith(`/conversations/${groupId}/invite-links`, 'POST', { operationId: clientId }, expect.objectContaining({ 'X-Chat-Actor': companion }));
    expect(JSON.parse(fixture.share.mock.calls[0][1].body).actorId).toBe(companion);
  });
  it('retries creation using the same operationId after sharing fails, without returning a native-link fallback', async () => {
    fixture.share.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await service.chatServer!.createInvite({ groupId, clientId })).ok).toBe(false);
    expect(await service.chatServer!.createInvite({ groupId, clientId })).toMatchObject({ ok: true, link: shareLink });
    const calls = fixture.handle.mock.calls.filter(([route]) => route.endsWith('/invite-links'));
    expect(calls).toHaveLength(2); expect(calls[0]).toEqual(calls[1]);
  });
  it.each(['https://other.example.test/chat-invite/' + 's'.repeat(32), 'cindy://chat-invite/' + 'a'.repeat(43)])('rejects an untrusted sharing result %s', async url => {
    fixture.share.mockResolvedValueOnce(Response.json({ schemaVersion: 1, kind: 'chat-invite', shareId, includeAttribution: true, url }));
    expect((await service.chatServer!.createInvite({ groupId, clientId })).ok).toBe(false);
  });
  it('ignores stale sharing responses after an account change', async () => {
    fixture.share.mockImplementationOnce(async () => { fixture.ownerGeneration++; return Response.json({ schemaVersion: 1, kind: 'chat-invite', shareId, includeAttribution: true, url: shareLink }); });
    expect(await service.chatServer!.createInvite({ groupId, clientId })).toEqual({ ok: false, errorCode: 'OWNER_CHANGED' });
  });
  it('does not undo revocation when notifying the share service fails twice', async () => {
    fixture.share.mockImplementation(async (url: string) => url.endsWith('/token') ? Response.json({ token }) : new Response(null, { status: 503 }));
    expect(await service.chatServer!.revokeInvite({ groupId, link: shareLink, clientId })).toEqual({ ok: true, revoked: true });
    expect(fixture.share.mock.calls.filter(([url]) => url.endsWith('/revoked'))).toHaveLength(2);
  });
  it('continues to preview a bare token as well as the legacy scheme', async () => {
    expect((await service.chatServer!.previewInvite({ link: token })).ok).toBe(true);
    expect((await service.chatServer!.previewInvite({ link })).ok).toBe(true);
    expect(fixture.handle).toHaveBeenCalledWith('/invite-links/preview', 'POST', { token }, expect.anything());
  });
  it.each([undefined, '', 'bad-date', 123])('rejects invalid expiry %s instead of calling it permanent', async value => {
    expiresAt = value;
    expect((await service.chatServer!.createInvite({ groupId, clientId })).ok).toBe(false);
    expect((await service.chatServer!.previewInvite({ link })).ok).toBe(false);
  });
  it.each([undefined, false])('does not accept a null expiry without reusable=true (%s)', async flag => {
    reusable = flag;
    expect(await service.chatServer!.createInvite({ groupId, clientId })).toEqual({ ok: false, errorCode: 'CHAT_RESPONSE_INVALID' });
  });
  it('previews and accepts the opaque share link through this account’s own Chat Server with only the token', async () => {
    const page = `https://other-region.example/chat-invite/${shareId}`;
    fixture.urls.length = 0;
    expect((await service.chatServer!.previewInvite({ link: `邀请你加入群聊：${page}` })).ok).toBe(true);
    const accepted = vi.fn(() => ({ body: { groupId } }));
    const original = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...rest) => route === '/invite-links/accept' ? accepted() : original(route, ...rest));
    expect(await service.chatServer!.acceptInvite({ link: page, clientId })).toEqual({ ok: true, groupId });
    expect(fixture.handle).toHaveBeenCalledWith('/invite-links/preview', 'POST', { token }, expect.anything());
    expect(fixture.handle).toHaveBeenCalledWith('/invite-links/accept', 'POST', { token, operationId: clientId }, expect.anything());
    expect(fixture.urls.every(url => url.startsWith('https://chat.cindy.app/'))).toBe(true);
    expect(fixture.share.mock.calls.every(([url]) => url.startsWith('https://relay.example.test/'))).toBe(true);
    expect(fixture.urls.some(url => url.includes(token))).toBe(false);
  });
  it.each([
    `https://relay.example.test/chat-invite/join?t=1#${token}`,
    `https://user@relay.example.test/chat-invite/join#${token}`,
    `https://relay.example.test/chat-invite/join#${token}?app=other`,
    `https://relay.example.test/chat-invite/join#${token}#more`,
    `ftp://relay.example.test/chat-invite/join#${token}`,
    `cindy://chat-invite/${token.slice(1)}`,
  ])('rejects %s before contacting the service and without echoing the token', async input => {
    for (const result of [await service.chatServer!.previewInvite({ link: input }), await service.chatServer!.acceptInvite({ link: input, clientId })]) {
      expect(result).toEqual({ ok: false, errorCode: 'INVALID_INPUT' });
      expect(JSON.stringify(result)).not.toContain(token.slice(1));
    }
    expect(fixture.handle.mock.calls.some(([route]) => String(route).startsWith('/invite-links/'))).toBe(false);
  });
  it('preserves server denial and never accepts an invitation during preview', async () => {
    fixture.handle.mockImplementation(route => route === '/invite-links/preview'
      ? { status: 404, body: { error: { code: 'INVITATION_NOT_FOUND' } } } : { body: [] });
    expect(await service.chatServer!.previewInvite({ link })).toEqual({ ok: false, errorCode: 'INVITATION_NOT_FOUND' });
    expect(fixture.handle.mock.calls.some(([route]) => route === '/invite-links/accept')).toBe(false);
  });
  it('sends only the current token and group under the management actor, preserving retry id', async () => {
    const input = { groupId, link, clientId };
    expect(await service.chatServer!.revokeInvite(input)).toEqual({ ok: true, revoked: true });
    expect(await service.chatServer!.revokeInvite(input)).toEqual({ ok: true, revoked: true });
    const calls = fixture.handle.mock.calls.filter(([route]) => route.endsWith('/invite-links/revoke'));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual([`/conversations/${groupId}/invite-links/revoke`, 'POST', { token, operationId: clientId }, expect.objectContaining({ 'X-Chat-Actor': selfId })]);
    expect(calls[1]).toEqual(calls[0]);
  });
  it.each(['member', 'left', 'foreign'])('does not send a revoke request without management rights: %s', async kind => {
    members = [{ id: selfId, ownerActorId: kind === 'foreign' ? groupId : selfId, state: kind === 'left' ? 'left' : 'joined', role: kind === 'member' ? 'member' : 'owner' }];
    expect(await service.chatServer!.revokeInvite({ groupId, link, clientId })).toEqual({ ok: false, errorCode: 'ROLE_REQUIRED' });
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/revoke'))).toBe(false);
  });
  it('allows the account to manage through its owner teammate actor', async () => {
    members = [{ id: groupId, ownerActorId: selfId, state: 'joined', role: 'admin' }];
    expect((await service.chatServer!.revokeInvite({ groupId, link, clientId })).ok).toBe(true);
    expect(fixture.handle.mock.calls.find(([route]) => route.endsWith('/revoke'))?.[3]).toMatchObject({ 'X-Chat-Actor': groupId });
  });
  it.each([
    [403, { error: { code: 'ROLE_REQUIRED' } }, 'ROLE_REQUIRED'],
    [404, { error: { code: 'INVITATION_NOT_FOUND' } }, 'INVITATION_NOT_FOUND'],
    [404, {}, 'INVITE_REVOKE_UNSUPPORTED'],
    [200, {}, 'CHAT_RESPONSE_INVALID'],
    [200, { revoked: false }, 'CHAT_RESPONSE_INVALID'],
    [201, { revoked: true }, 'CHAT_RESPONSE_INVALID'],
  ])('keeps rejection at status %s as failure (%s)', async (status, body, errorCode) => {
    const original = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route.endsWith('/revoke') ? { status, body } : original(route, ...args));
    expect(await service.chatServer!.revokeInvite({ groupId, link, clientId })).toEqual({ ok: false, errorCode });
  });
  it('recognizes the old server non-JSON 404 without claiming success', async () => {
    const original = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route.endsWith('/revoke') ? { status: 404, raw: '<html>Not found</html>' } : original(route, ...args));
    expect(await service.chatServer!.revokeInvite({ groupId, link, clientId })).toEqual({ ok: false, errorCode: 'INVITE_REVOKE_UNSUPPORTED' });
  });
  it.each([200, 201])('keeps the exact revocation success status after refreshing an expired token (status %s)', async status => {
    const original = fixture.handle.getMockImplementation()!;
    let attempts = 0;
    fixture.handle.mockImplementation((route, ...args) => {
      if (!route.endsWith('/revoke')) return original(route, ...args);
      return ++attempts === 1 ? { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } } : { status, body: { revoked: true } };
    });
    expect(await service.chatServer!.revokeInvite({ groupId, link, clientId })).toEqual(status === 200
      ? { ok: true, revoked: true } : { ok: false, errorCode: 'CHAT_RESPONSE_INVALID' });
    expect(fixture.refresh).toHaveBeenCalledOnce();
    const calls = fixture.handle.mock.calls.filter(([route]) => route.endsWith('/revoke'));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });
  it('shares the authentication refresh cooldown across repeated invitation failures', async () => {
    const original = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route === '/invite-links/preview'
      ? { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } } : original(route, ...args));
    for (let i = 0; i < 2; i++) {
      expect(await service.chatServer!.previewInvite({ link })).toEqual({ ok: false, errorCode: 'TOKEN_EXPIRED' });
    }
    expect(fixture.refresh).toHaveBeenCalledOnce();
  });
  it.each(['ACCOUNT_INACTIVE', 'ROLE_REQUIRED'])('does not refresh a non-refreshable invitation rejection (%s)', async errorCode => {
    fixture.handle.mockResolvedValue({ status: 401, body: { error: { code: errorCode } } });
    expect(await service.chatServer!.previewInvite({ link })).toEqual({ ok: false, errorCode });
    expect(fixture.refresh).not.toHaveBeenCalled();
  });
  it('does not refresh a malformed 401 invitation response', async () => {
    fixture.handle.mockResolvedValue({ status: 401, raw: '<html>auth challenge fixture</html>' });
    expect(await service.chatServer!.previewInvite({ link })).toEqual({ ok: false, errorCode: 'REQUEST_FAILED' });
    expect(fixture.refresh).not.toHaveBeenCalled();
  });
  it('returns a sanitized failure for malformed invite responses', async () => {
    fixture.handle.mockResolvedValue({ raw: 'not-json-containing-an-invitation-token' });
    expect(await service.chatServer!.previewInvite({ link })).toEqual({ ok: false, errorCode: 'CHAT_RESPONSE_INVALID' });
  });

  it('sends X-Chat-Join-Control header, submits join requests, and manages join requests', async () => {
    const requestId = '50000000-0000-4000-8000-000000000001';
    const requestItem = {
      id: requestId,
      groupId,
      status: 'pending',
      actorId: '60000000-0000-4000-8000-000000000001',
      displayName: 'Guest',
      external: true,
      sourceKind: 'invite_link',
      note: 'Need access',
      createdAt: '2026-12-16T09:00:00.000Z',
    };
    fixture.handle.mockImplementation(route => {
      if (route === '/me') return { body: { actor: { id: selfId }, capabilities: { groupJoinControl: 1 } } };
      if (route.endsWith('/snapshot')) return { body: { room: { id: groupId, kind: 'group', dissolved_at: null }, members, cursor: '0' } };
      if (route === '/invite-links/request') return { body: { groupId, status: 'pending', requestId, expiresAt: '2026-12-23T09:00:00.000Z' } };
      if (route.startsWith(`/conversations/${groupId}/join-requests?`)) return { body: { requests: [requestItem], hasMore: false, nextBefore: null } };
      if (route === `/conversations/${groupId}/join-requests/${requestId}/decide`) return { body: { status: 'approved', room: { id: groupId } } };
      if (route === `/conversations/${groupId}/join-requests/mine`) return { body: { status: 'withdrawn' } };
      return { body: [] };
    });

    const requested = await service.chatServer!.acceptInvite({ link, clientId, mode: 'request', note: 'Need access' });
    expect(requested).toEqual({ ok: true, groupId, status: 'pending', requestId, expiresAt: '2026-12-23T09:00:00.000Z' });
    expect(fixture.handle).toHaveBeenCalledWith(
      '/invite-links/request',
      'POST',
      { token, operationId: clientId, note: 'Need access' },
      expect.objectContaining({ 'X-Chat-Join-Control': '1' }),
    );

    const listed = await service.chatServer!.manage({ groupId, action: { type: 'listJoinRequests', status: 'pending', limit: 20 } });
    expect(listed).toEqual({ ok: true, joinRequests: { requests: [requestItem], hasMore: false, nextBefore: null } });

    const decided = await service.chatServer!.manage({ groupId, action: { type: 'decideJoinRequest', requestId, decision: 'approve' } });
    expect(decided).toEqual({ ok: true });
    expect(fixture.handle).toHaveBeenCalledWith(
      `/conversations/${groupId}/join-requests/${requestId}/decide`,
      'POST',
      expect.objectContaining({ decision: 'approve' }),
      expect.objectContaining({ 'X-Chat-Actor': selfId, 'X-Chat-Join-Control': '1' }),
    );

    const withdrawn = await service.chatServer!.manage({ groupId, action: { type: 'withdrawJoinRequest' } });
    expect(withdrawn).toEqual({ ok: true });
    expect(fixture.handle).toHaveBeenCalledWith(
      `/conversations/${groupId}/join-requests/mine`,
      'DELETE',
      expect.objectContaining({ operationId: expect.any(String) }),
      expect.objectContaining({ 'X-Chat-Join-Control': '1' }),
    );
  });

});
