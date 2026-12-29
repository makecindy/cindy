import { describe, expect, it, vi } from 'vitest';
import {
  createInvitePreview, createMessageReaders, createReactorReads, createThreadFailureCache, createThreadList, threadInput, threadReadAdvance,
} from '../chatServerReadsCore.js';
import { ChatResponseError } from '../chatServerErrors.js';
import type { Member, Message } from '../chatServerGroupCore.js';

const ROOM = '00000000-0000-4000-8000-000000000001';
const ROOT = '00000000-0000-4000-8000-000000000002';
const ANN = '00000000-0000-4000-8000-0000000000a2';
const BOB = '00000000-0000-4000-8000-0000000000a3';
const MSG = '00000000-0000-4000-8000-0000000000b1';
const TOKEN = 'T'.repeat(43);
const SHARE = 'S'.repeat(32);

const members = [{ id: ANN, kind: 'human', name: 'Ann', state: 'joined' }, { id: BOB, kind: 'human', name: 'Bob', state: 'left' }] as unknown as Member[];
const msg = (id: string, seq: number, text: string, authorId = ANN) => ({
  id, seq: String(seq), authorId, author: { kind: 'human', name: authorId }, threadRootId: ROOT, origin: 'human', deleted: false,
  createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(), content: [{ type: 'text', text }],
}) as unknown as Message;
const projector = {
  messageView: (m: Message) => ({ authorName: m.authorId === ANN ? 'Ann' : 'Bob', authorBotId: m.authorId, createdAt: Date.parse(m.createdAt) }),
  memberName: (m: Member) => (m as unknown as { name: string }).name,
  localBotId: (id: string) => (id === ANN ? 'bot-ann' : undefined),
  mediaNames: () => '[file]',
};

describe('chatServerReadsCore', () => {
  it('keeps markRead in the thread input instead of treating it as a pure read', () => {
    expect(threadInput.parse({ groupId: ROOM, rootId: ROOT, markRead: true }).markRead).toBe(true);
    expect(threadReadAdvance(new Map([[ROOT, 11n]]), { id: ROOT, seq: '10' }, [{ seq: '14' }, { seq: '12' }]))
      .toEqual({ before: 11n, newest: 14n, advanced: true });
    expect(threadReadAdvance(new Map([[ROOT, 14n]]), { id: ROOT, seq: '10' }, [{ seq: '14' }]).advanced).toBe(false);
  });

  it('projects thread rows and backs off after a rate limit without calling the server again', async () => {
    let offset = 0;
    const api = vi.fn(async (route: string): Promise<unknown> => {
      if (route.includes('/threads?')) return {
        threads: [{ replyCount: 1, lastReplySeq: '12', lastReplyAt: '', root: msg(ROOT, 10, 'root'), latestReply: msg('r', 12, '', BOB),
          unread: { count: 2, mentioned: true, latestSeq: '12' }, recentResponders: [{ id: 'r', authorId: ANN, authorName: 'old' }] },
        { replyCount: 0, root: null, latestReply: null }],
        hasMore: false, nextBefore: '',
      };
      return members;
    });
    const list = createThreadList({
      ...projector, room: async id => id, supported: () => true, knownMembers: () => undefined, api: api as never,
      deferred: at => Object.assign(new Error('DEFERRED'), { at }), now: () => Date.now() + offset,
    });
    const value = await list({ groupId: ROOM, query: ' hi ' });
    expect(api).toHaveBeenCalledWith(`/conversations/${ROOM}/threads?limit=20&scope=all&q=hi`);
    expect(value).toMatchObject({ hasMore: false, nextBefore: null });
    expect(value.threads).toHaveLength(1);
    expect(value.threads[0]).toMatchObject({
      rootId: ROOT, rootText: 'root', unread: { count: 2, mentioned: true, latest: 12 },
      responders: [{ id: 'r', authorBotId: 'bot-ann', authorName: 'Ann' }], lastReply: { authorName: 'Bob', text: '[file]' },
    });
    api.mockResolvedValueOnce({
      threads: [{ replyCount: 0, lastReplySeq: '15', lastReplyAt: '', following: true, participated: true,
        root: { ...msg(ROOT, 15, 'body text'), title: 'Topic Title', threadRootId: null }, latestReply: null,
        unread: { count: 0, mentioned: false, latestSeq: null } }],
      hasMore: false, nextBefore: null,
    });
    const topicList = await list({ groupId: ROOM, scope: 'mine' });
    expect(topicList.threads).toEqual([expect.objectContaining({
      rootId: ROOT, rootText: 'Topic Title', replyCount: 0, following: true, participated: true, lastReply: null, lastReplySeq: '15',
    })]);
    const retryAt = Date.now() + 60_000;
    api.mockRejectedValueOnce(new ChatResponseError('RATE_LIMITED', 429, retryAt));
    await expect(list({ groupId: ROOM })).rejects.toMatchObject({ at: retryAt });
    const calls = api.mock.calls.length;
    await expect(list({ groupId: ROOM })).rejects.toMatchObject({ at: retryAt });
    expect(api.mock.calls.length).toBe(calls);
    offset = 120_000;
    await expect(list({ groupId: ROOM })).resolves.toBeTruthy();
  });

  it('collects reactors across pages and rejects a cursor that stops moving', async () => {
    let pages: string[][] = [];
    const api = vi.fn(async (route: string) => {
      if (route.endsWith('/snapshot')) return { room: { kind: 'group' } };
      if (route.endsWith('/members')) return members;
      return (pages.shift() ?? []).map(actor_id => ({ actor_id }));
    });
    const reads = createReactorReads({ api: api as never, selfId: () => ANN, memberName: projector.memberName, isGroupRoom: room => (room as { kind: string }).kind === 'group' });
    const many = Array.from({ length: 100 }, (_, n) => `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`);
    pages = [many, [ANN, BOB]];
    const value = await reads.collect({ groupId: ROOM, messageId: MSG, emoji: 'x' });
    expect(value.reactors).toHaveLength(102);
    expect(value.reactors.at(-1)).toEqual({ actorId: BOB, name: 'Bob', isSelf: false, formerMember: true });
    pages = [many, many];
    await expect(reads.collect({ groupId: ROOM, messageId: MSG, emoji: 'x' })).rejects.toThrow('CHAT_RESPONSE_INVALID');
  });

  it('gets a single page and uses a verified roster before considering the members endpoint', async () => {
    const outsiders = Array.from({ length: 98 }, (_, n) => `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`);
    const api = vi.fn(async () => [ANN, BOB, ...outsiders].map(actor_id => ({ actor_id })));
    const readMembers = vi.fn(async () => members);
    const snapshot = { room: { id: ROOM, kind: 'group' }, members };
    const reads = createReactorReads({ api: api as never, selfId: () => ANN, memberName: projector.memberName,
      isGroupRoom: room => (room as { kind: string }).kind === 'group' });
    const options = { check: () => {}, snapshot: () => snapshot, readMembers };
    const input = { groupId: ROOM, messageId: MSG, emoji: 'x' };

    const first = await reads.collectPage(input, options);
    expect(api).toHaveBeenCalledExactlyOnceWith(`/conversations/${ROOM}/messages/${MSG}/reactions?emoji=x&limit=100`);
    expect(readMembers).toHaveBeenCalledExactlyOnceWith(ROOM);
    expect(first.reactors).toHaveLength(100);
    expect(first.reactors.slice(0, 3)).toEqual([
      { actorId: ANN, name: 'Ann', isSelf: true, formerMember: false },
      { actorId: BOB, name: 'Bob', isSelf: false, formerMember: true },
      { actorId: outsiders[0], name: null, isSelf: false, formerMember: false },
    ]);
    api.mockResolvedValueOnce([{ actor_id: BOB }]);
    await reads.collectPage(input, options);
    expect(readMembers).toHaveBeenCalledTimes(1);
    await expect(reads.collectPage(input, { ...options, snapshot: () => ({ ...snapshot, room: { id: ROOM, kind: 'direct' } }) }))
      .rejects.toThrow('NOT_A_GROUP');
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('does not cache readers fetched across a forget and honours the writable gate', async () => {
    let release: () => void = () => {};
    const api = vi.fn(async (route: string) => {
      if (route.endsWith('/members')) return members;
      await new Promise<void>(resolve => { release = resolve; });
      return { messageId: MSG, eligibleCount: 1, readers: [{ actorId: ANN, readAt: null }] };
    });
    let writable = true;
    const readers = createMessageReaders({
      supported: () => true, room: async id => id, refresh: async () => undefined, api: api as never, memberName: projector.memberName,
      checkAccess: () => {}, canCache: () => writable,
    });
    const first = readers.read({ groupId: ROOM, messageId: MSG });
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    readers.forget(ROOM);
    release();
    await first;
    const second = readers.read({ groupId: ROOM, messageId: MSG });
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(3));
    release();
    await second;
    await readers.read({ groupId: ROOM, messageId: MSG });
    expect(api).toHaveBeenCalledTimes(4);
    readers.clear();
    writable = false;
    const third = readers.read({ groupId: ROOM, messageId: MSG });
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(5));
    release();
    await third;
    const fourth = readers.read({ groupId: ROOM, messageId: MSG });
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(7));
    release();
    await fourth;
  });

  it('previews tokens, share links and public addresses through their own endpoints', async () => {
    const post = vi.fn(async (route: string) => route === '/public-addresses/preview'
      ? { groupId: ROOM, name: 'Open', joined: false }
      : { groupId: ROOM, name: 'Room', inviterName: 'Ann', expiresAt: '2030-01-01T00:00:00.000Z', joined: false });
    const resolveShare = vi.fn(async () => TOKEN);
    const invites = createInvitePreview({ resolveShare, post });
    const check = vi.fn();
    await expect(invites.previewLink(`https://share.example/chat-invite/${SHARE}`, check)).resolves.toMatchObject({ name: 'Room' });
    expect(resolveShare).toHaveBeenCalledWith(SHARE, check);
    expect(post).toHaveBeenLastCalledWith('/invite-links/preview', { token: TOKEN }, check);
    await expect(invites.previewLink('cindy://public-group/open', check))
      .resolves.toEqual({ groupId: ROOM, name: 'Open', joined: false, expiresAt: null, reusable: true, publicAddress: 'open' });
    expect(post).toHaveBeenLastCalledWith('/public-addresses/preview', { address: 'open' }, check);
    post.mockResolvedValueOnce({ groupId: ROOM, name: 'Room', inviterName: 'Ann', expiresAt: null, joined: false } as never);
    await expect(invites.previewLink(TOKEN, check)).rejects.toThrow('CHAT_RESPONSE_INVALID');
    await expect(invites.previewLink('nonsense', check)).rejects.toMatchObject({ name: 'ZodError' });
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('caches thread execution failures per sourceMessageId and only fetches newly added IDs', async () => {
    let clock = 1_000;
    const cache = createThreadFailureCache(() => clock);
    const fetchedBatches: string[][] = [];
    const fetch = vi.fn(async (missingIds: readonly string[]) => {
      fetchedBatches.push([...missingIds]);
      return missingIds.includes('m2')
        ? [{ executionId: 'e2', epoch: 1, sourceMessageId: 'm2', botId: ANN, botName: 'Ann', code: 'RUNTIME_TIMEOUT' as const, planId: null, updatedAt: 1 }]
        : [];
    });

    const first = await cache.read(ROOM, 'rev-1', ['m1', 'm2'], fetch);
    expect(fetchedBatches).toEqual([['m1', 'm2']]);
    expect(first.map(item => item.sourceMessageId)).toEqual(['m2']);

    const grown = await cache.read(ROOM, 'rev-1', ['m1', 'm2', 'm3'], fetch);
    expect(fetchedBatches).toEqual([['m1', 'm2'], ['m3']]);
    expect(grown.map(item => item.sourceMessageId)).toEqual(['m2']);
    expect(cache.peek(ROOM, 'rev-1', ['m1', 'm2'])?.map(item => item.sourceMessageId)).toEqual(['m2']);

    cache.forget(ROOM);
    expect(cache.peek(ROOM, 'rev-1', ['m1', 'm2'])).toBeUndefined();
    await cache.read(ROOM, 'rev-1', ['m1', 'm2'], fetch);
    expect(fetchedBatches).toEqual([['m1', 'm2'], ['m3'], ['m1', 'm2']]);

    clock += 31_000;
    expect(cache.peek(ROOM, 'rev-1', ['m1', 'm2'])).toBeUndefined();
  });
});
