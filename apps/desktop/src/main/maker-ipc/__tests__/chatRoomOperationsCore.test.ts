import { describe, expect, it, vi } from 'vitest';
import {
  ChatOperationReceipts, createChatRoomOperations, createScopedAvatarResolver,
  type ChatRoomPorts, type RoomAuthority,
} from '../chatRoomOperationsCore.js';

function barrier() {
  let release!: () => void, arrived!: () => void;
  const wait = new Promise<void>(r => { release = r; });
  const entered = new Promise<void>(r => { arrived = r; });
  return { release, entered, block() { arrived(); return wait; } };
}
function fixture() {
  let generation = 0, allowed = true;
  const original = generation, receipt = new AbortController();
  const auth: RoomAuthority = {
    principal: 'A/0/role1', requestId: 'synthetic-operation', receiptLifetime: receipt.signal,
    assertReadable() { if (generation !== original) throw Error('OWNER_CHANGED'); },
    assertWritable() { if (generation !== original || !allowed) throw Error('LEASE_EXPIRED'); },
  };
  const checkSend = async (check: () => void) => { check(); };
  const ports = {
    status: vi.fn(() => ({ enabled: true, connected: true })),
    ownedBots: vi.fn(() => ({ bots: [] })),
    registerForeground: vi.fn<ChatRoomPorts['registerForeground']>(async () => {}),
    markMentions: vi.fn<ChatRoomPorts['markMentions']>(async (_i, check) => checkSend(check)),
    markThread: vi.fn<ChatRoomPorts['markThread']>(async (_i, _page, e) => e.once('read-state', async check => { check(); return 9; })),
    projections: {
      mentions: vi.fn(async () => ({ mentions: [], hasMore: false })),
      thread: vi.fn(async () => ({ replies: [], hasMore: false })),
      mask: vi.fn(async () => ({ state: {} })),
      listThreads: vi.fn(async () => ({ threads: [], hasMore: false, nextBefore: null })),
      readers: vi.fn(async () => ({ readers: [] })),
      reactorsPage: vi.fn(async () => ({ reactors: [] })),

    },
    reactorPage: vi.fn<ChatRoomPorts['reactorPage']>(async () => []),
    reactorMembers: vi.fn<ChatRoomPorts['reactorMembers']>(async () => actorId => ({ actorId, name: null, isSelf: false, formerMember: false })),
    changed: vi.fn(), joined: vi.fn(),
    react: vi.fn<ChatRoomPorts['react']>(async (_i, _id, check) => check()),
    manage: vi.fn<ChatRoomPorts['manage']>(async (_i, _id, check) => { check(); return {}; }),
    invitation: vi.fn<ChatRoomPorts['invitation']>(async () => ({ actor: 'admin' })),
    issueInvite: vi.fn<ChatRoomPorts['issueInvite']>(async (_r, _id, _actor, check) => {
      check(); return { token: 'synthetic', expiresAt: null };
    }),
    shareInvite: vi.fn<ChatRoomPorts['shareInvite']>(async (_r, _token, _actor, check) => { check(); return 'invite-link'; }),
    accept: vi.fn<ChatRoomPorts['accept']>(async (_t, _id, check) => { check(); return { groupId: 'r' }; }),
    revoke: vi.fn<ChatRoomPorts['revoke']>(async (_r, _t, _id, _actor, check) => { check(); return { revoked: true }; }),
    notifyRevoke: vi.fn(), resolveToken: vi.fn(async () => 'synthetic'),
    preview: vi.fn(async () => ({ groupId: 'r' })),
    group: {
      isLocal: () => false, hidden: () => false, canDisplayCached: () => true, cached: vi.fn(async () => ({ id: 'cached' })),
      detail: vi.fn(async () => ({ id: 'detail' })), save: vi.fn(), forget: vi.fn(), missingOrDenied: () => true,
    },
  };
  const receipts = new ChatOperationReceipts();
  const make = () => createChatRoomOperations(ports as unknown as ChatRoomPorts, auth, receipts);
  return { api: make(), make, ports, auth, receipt, revoke: () => { allowed = false; },
    resume: () => { allowed = true; }, switchOwner: () => generation++ };
}

describe('chat room effects', () => {
  it.each(['mentions', 'thread', 'ownedBots'] as const)('guards the actual queued write for %s', async method => {
    const f = fixture(), gate = barrier(), sent = vi.fn();
    async function dispatch(check: () => void) { await gate.block(); check(); sent(); }
    f.ports.markMentions.mockImplementation((_i, check) => dispatch(check));
    f.ports.markThread.mockImplementation(async (_i, _p, e) => { await e.once('mark', dispatch); return 1; });
    if (method === 'ownedBots') f.ports.registerForeground.mockImplementation(e => e.once('register', dispatch));
    const result = method === 'ownedBots' ? f.api.ownedBots() : method === 'thread'
      ? f.api.thread({ groupId: 'r', rootId: 'm', markRead: true }) : f.api.mentions({ groupId: 'r', readIds: ['m'], operationId: 'x' });
    await gate.entered;
    f.revoke();
    gate.release();
    await expect(result).rejects.toThrow('LEASE_EXPIRED');
    expect(sent).not.toHaveBeenCalled();
  });

  it.each(['current', 'hold', 'owner'])('rechecks the original authority at HTTP retry with %s', async mode => {
    const f = fixture(), gate = barrier(), sent: string[] = [];
    f.ports.registerForeground.mockImplementation(e => e.request('register', 'write', async beforeSend => {
      beforeSend();
      sent.push('A');
      if (sent.length === 1) throw Error('401');
    }, error => error instanceof Error && error.message === '401', async () => { await gate.block(); return true; }));
    const pending = f.api.ownedBots();
    await gate.entered;
    if (mode === 'hold') f.revoke();
    if (mode === 'owner') f.switchOwner();
    gate.release();
    if (mode === 'current') await expect(pending).resolves.toEqual({ bots: [] });
    else await expect(pending).rejects.toThrow(mode === 'owner' ? 'OWNER_CHANGED' : 'LEASE_EXPIRED');
    expect(sent).toHaveLength(mode === 'current' ? 2 : 1);
  });

  it('retries a queued HTTP write only if it never reached dispatch', async () => {
    const f = fixture(), gate = barrier(), sent = vi.fn();
    f.ports.registerForeground.mockImplementation(e => e.request('register', 'write', async beforeSend => {
      await gate.block();
      beforeSend();
      sent();
      throw Error('UNKNOWN_OUTCOME');
    }, () => false, async () => false));
    const pending = f.api.ownedBots();
    await gate.entered;
    f.revoke();
    gate.release();
    await expect(pending).rejects.toThrow('LEASE_EXPIRED');
    expect(sent).not.toHaveBeenCalled();
    f.resume();
    await expect(f.make().ownedBots()).rejects.toThrow('UNKNOWN_OUTCOME');
    await expect(f.make().ownedBots()).rejects.toThrow('UNKNOWN_OUTCOME');
    expect(sent).toHaveBeenCalledOnce();
  });

  it('preserves status, pagination, read markers, rate limits and queries', async () => {
    const f = fixture();
    expect(f.api.status()).toEqual({ enabled: true, connected: true });
    expect(f.ports.registerForeground).not.toHaveBeenCalled();
    await f.api.thread({ groupId: 'r', rootId: 'm', before: 1, markRead: true });
    expect(f.ports.markThread).not.toHaveBeenCalled();
    expect(await f.api.thread({ groupId: 'r', rootId: 'm', markRead: true })).toMatchObject({ readBefore: 9 });
    await f.api.mentions({ groupId: 'r', originalId: 'm', readIds: ['m'] });
    expect(f.ports.markMentions).not.toHaveBeenCalled();
    await f.api.mask({ groupId: 'r' }); await f.api.ownedBots();
    const query = { groupId: 'r', before: '46', limit: 49 };
    const throttled = Object.assign(new Error('429'), { retryAt: 9000 });
    f.ports.projections.listThreads.mockRejectedValueOnce(throttled);
    await expect(f.api.listThreads(query)).rejects.toBe(throttled);
    expect(f.ports.projections.listThreads).toHaveBeenCalledWith(query, expect.anything());
    await f.api.readers({ groupId: 'r', messageId: 'm' });
    await f.api.reactors({ groupId: 'r', messageId: 'm', emoji: 'x' });
    expect(f.ports.projections.readers).toHaveBeenCalledOnce();
    expect(f.ports.reactorPage).toHaveBeenCalledOnce();
    f.ports.reactorPage.mockResolvedValue(Array.from({ length: 100 }, (_, i) => String(i)));
    await expect(f.api.reactors({ groupId: 'r', messageId: 'm', emoji: 'x' })).rejects.toThrow('CHAT_RESPONSE_INVALID');
    await expect(f.api.listThreads({ groupId: 'r', limit: 51 })).rejects.toThrow();
  });

  it('resumes only the unstarted sharing stage and retains the original invite receipt', async () => {
    const f = fixture(), i = { groupId: 'r', clientId: 'operation-a' };
    f.ports.shareInvite.mockRejectedValueOnce(Error('before-send'));
    await expect(f.api.createInvite(i)).rejects.toThrow('before-send');
    f.ports.invitation.mockResolvedValueOnce({ actor: 'replacement' });
    await expect(f.api.createInvite(i)).rejects.toThrow('ROLE_REQUIRED');
    expect(f.ports.shareInvite).toHaveBeenCalledTimes(1);
    const [first, second] = await Promise.all([f.make().createInvite(i), f.make().createInvite(i)]);
    expect(first).toEqual({ link: 'invite-link', expiresAt: null });
    expect(second).toEqual(first);
    expect(f.ports.issueInvite).toHaveBeenCalledExactlyOnceWith('r', i.clientId, 'admin', expect.any(Function));
    expect(f.ports.shareInvite).toHaveBeenCalledTimes(2);
    await expect(f.api.createInvite({ ...i, groupId: 'other' })).rejects.toThrow('OPERATION_CONFLICT');
  });

  it.each(['react', 'manage', 'revoke', 'accept', 'share'] as const)('never resends %s after the remote side accepted it', async kind => {
    const f = fixture(), accepted = vi.fn();
    async function lost(check: () => void): Promise<never> { check(); accepted(); throw Error('lost'); }
    f.ports.react.mockImplementation((_i, _id, check) => lost(check));
    f.ports.revoke.mockImplementation((_r, _t, _id, _a, check) => lost(check));
    f.ports.accept.mockImplementation((_t, _id, check) => lost(check));
    f.ports.shareInvite.mockImplementation((_r, _t, _a, check) => lost(check));
    f.ports.manage.mockImplementation((_i, _id, check) => lost(check));
    function run() {
      const api = f.make(), i = { groupId: 'r', clientId: 'x', link: 'private' };
      switch (kind) {
        case 'react': return api.react({ groupId: 'r', messageId: 'm', present: true, emoji: 'x' });
        case 'manage': return api.manage({ groupId: 'r', action: { type: 'assistantDevice', deviceId: 'd' } });
        case 'revoke': return api.revokeInvite(i);
        case 'accept': return api.acceptInvite(i);
        case 'share': return api.createInvite(i);
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) await expect(run()).rejects.toThrow('lost');
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(f.ports.issueInvite).toHaveBeenCalledTimes(kind === 'share' ? 1 : 0);
    expect(f.ports.joined).not.toHaveBeenCalled();
  });

  it('rejects a late replay after its original command receipt has been retired', async () => {
    const f = fixture(), i = { groupId: 'r', clientId: 'issue-once' };
    await f.api.createInvite(i);
    f.receipt.abort();
    await expect(f.make().createInvite(i)).rejects.toThrow('OPERATION_RETIRED');
    expect(f.ports.issueInvite).toHaveBeenCalledTimes(1);
  });

  it('projects public invites and previews without joining; only subscribes while authorized', async () => {
    const f = fixture(), gate = barrier();
    const link = 'https://example.test/g/room';
    f.ports.invitation.mockResolvedValue({ publicLink: link });
    expect(await f.api.createInvite({ groupId: 'r', clientId: 'x' })).toMatchObject({ publicAddress: true, link });
    expect(f.ports.issueInvite).not.toHaveBeenCalled();
    await f.api.previewInvite({ link });
    expect(f.ports.preview).toHaveBeenCalledWith({ address: 'room' }, expect.any(Function));
    expect(f.ports.accept).not.toHaveBeenCalled();
    f.ports.accept.mockImplementation(async (_t, _id, check) => { check(); await gate.block(); return { groupId: 'r' }; });
    const pending = f.api.acceptInvite({ link, clientId: 'y' });
    await gate.entered; f.switchOwner(); gate.release();
    await expect(pending).rejects.toThrow('OWNER_CHANGED');
    expect(f.ports.joined).not.toHaveBeenCalled();
  });

  it('retries a subscription denied before dispatch without joining the room again', async () => {
    const f = fixture();
    const readable = vi.spyOn(f.auth, 'assertReadable');
    readable.mockImplementation(room => { if (room === 'r') throw Error('ROOM_NOT_READY'); });
    const input = { link: 'private', clientId: 'join-once' };
    await expect(f.api.acceptInvite(input)).rejects.toThrow('ROOM_NOT_READY');
    expect(f.ports.joined).not.toHaveBeenCalled();
    readable.mockRestore();
    await expect(f.make().acceptInvite(input)).resolves.toEqual({ groupId: 'r' });
    expect(f.ports.accept).toHaveBeenCalledOnce();
    expect(f.ports.joined).toHaveBeenCalledExactlyOnceWith('r');
  });

  it.each(['hit', 'save', 'forget'])('rejects stale group %s after owner generation changes', async stage => {
    const f = fixture(), gate = barrier();
    if (stage === 'hit') f.ports.group.cached.mockImplementation(async () => { await gate.block(); return { id: 'A' }; });
    else f.ports.group.detail.mockImplementation(async () => {
      await gate.block(); if (stage === 'forget') throw Error('PERMISSION_DENIED'); return { id: 'A' };
    });
    const pending = f.api.getGroup('r', { cacheOnly: stage === 'hit' });
    await gate.entered; f.switchOwner(); gate.release();
    await expect(pending).rejects.toThrow('OWNER_CHANGED');
    expect(f.ports.group.detail).toHaveBeenCalledTimes(stage === 'hit' ? 0 : 1);
    expect(f.ports.group.forget).not.toHaveBeenCalled();
    expect(f.ports.group.save).not.toHaveBeenCalled();
  });
});

it.each(['public fetch', 'device fetch', 'cache write'] as const)('does not back off after authority rejects an avatar %s', async stage => {
  const f = fixture(), gate = barrier();
  const input = stage === 'device fetch'
    ? { avatar: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', deviceId: 'device', fetch: true }
    : { avatar: 'https://example.test/avatar.png', fetch: true };
  const download = async () => ({ buffer: new Uint8Array([1]) });
  const files = {
    scopeKey: 'files', localBlob: async () => null, get: async () => null,
    fetchPublic: vi.fn(download), fetchFromDevice: vi.fn(download),
    put: vi.fn(async () => 'cache-url'), sniff: () => 'image/png',
  };
  const get = vi.spyOn(files, 'get');
  if (stage === 'cache write') {
    files.fetchPublic.mockImplementationOnce(async () => { await gate.block(); return download(); });
  } else {
    get.mockImplementationOnce(async () => { await gate.block(); return null; });
  }
  const resolve = createScopedAvatarResolver(() => 0);
  const pending = resolve(f.auth, files, input);
  await gate.entered;
  f.revoke();
  gate.release();
  await expect(pending).resolves.toBeNull();
  expect(files.put).not.toHaveBeenCalled();
  f.resume();
  await expect(resolve(f.auth, files, input)).resolves.toBe('cache-url');
});
