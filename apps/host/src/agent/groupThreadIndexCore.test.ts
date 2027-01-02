import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import type { Message, Snapshot } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.ts';
import { THREAD_INDEX_CACHE_VERSION, type CachedRoomThreadIndex } from '../../../desktop/src/main/maker-ipc/chatThreadIndexCache.ts';
import { createHostThreadIndex, threadBackfillPlan, type HostThreadSummaryInput } from './groupThreadIndexCore.ts';

const room = 'room-1';
const self = 'self-1';

function message(seq: number, extra: Partial<Message> = {}): Message {
  return {
    id: `m${seq}`, seq: String(seq), authorId: 'peer', author: { kind: 'human', name: 'Dana' },
    content: [{ type: 'text', text: `message ${seq}` }], createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(),
    deleted: false, threadRootId: null, replyCount: 0, revision: 1, ...extra,
  } as Message;
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => message(from + index));
const olderPage = (from: number, to: number, root?: number) => range(from, to).map(row => row.seq === String(root) ? { ...row, replyCount: 2 } : row);
const replies = (root: number) => [message(root + 1000, { id: `r${root}a`, threadRootId: `m${root}` }), message(root + 1001, { id: `r${root}b`, threadRootId: `m${root}` })];

function rig() {
  let key = 'a';
  let alive = true;
  let clock = 1_000;
  const disk = new Map<string, CachedRoomThreadIndex>();
  const saves: string[] = [];
  const forgets: string[] = [];
  const loads: string[] = [];
  const changed: string[] = [];
  const forgotThreads: string[] = [];
  const pages: Array<{ before: string; resolve(rows: Message[]): void; reject(error: Error): void }> = [];
  const caches: Array<{ disposed: boolean }> = [];
  const threadReplies = new Map<string, Message[]>();
  const cache = () => {
    const memory = new Map<string, CachedRoomThreadIndex | null>();
    const state = { disposed: false };
    caches.push(state);
    return {
      peek: (id: string) => memory.get(id),
      async load(id: string) { loads.push(id); const value = disk.get(id) ?? null; memory.set(id, value); return value; },
      save(id: string, index: CachedRoomThreadIndex) { memory.set(id, index); disk.set(id, index); saves.push(id); },
      forget(id: string) { memory.set(id, null); disk.delete(id); forgets.push(id); },
      async flush() {},
      dispose() { state.disposed = true; },
    };
  };
  const index = createHostThreadIndex({
    scope: () => { const captured = key; return { key: captured, current: () => alive && key === captured }; },
    cache: (_self, current) => (current() ? cache() : null) as never,
    mainPage: (_room, before) => new Promise((resolve, reject) => { pages.push({ before, resolve, reject }); }),
    threads: () => ({
      sources: (_room: string, ids: string[], known: readonly Message[]) => new Map(known.filter(row => ids.includes(row.id)).map(row => [row.id, row])),
      summaryReplies: (_room: string, entries: Array<{ rootId: string }>) =>
        new Map(entries.filter(entry => threadReplies.has(entry.rootId)).map(entry => [entry.rootId, threadReplies.get(entry.rootId)!])),
      hasPending: () => false,
    }) as never,
    forgetThreads: id => { forgotThreads.push(id); },
    changed: id => { changed.push(id); },
    now: () => clock,
  });
  const snapshot = range(301, 400);
  const input = (extra: Partial<HostThreadSummaryInput> = {}): HostThreadSummaryInput => ({
    s: { room: { id: room }, members: [], messages: snapshot, cursor: '400', reads: [] } as unknown as Snapshot,
    page: snapshot, rawSnapshot: snapshot, rawPage: snapshot, reads: new Map(), hydrate: true, writable: true, latestPage: true,
    historyRevision: 'g1', cachedMessages: [], shown: rows => rows,
    view: row => ({ authorName: 'Dana', authorBotId: null, createdAt: Date.parse(row.createdAt) }) as BotGroupMessageView,
    memberName: () => 'Dana', isAssistant: () => false, botId: () => undefined,
    unread: () => ({ count: 0, mentioned: false }), attachmentName: () => 'file', ...extra,
  });
  const read = async (extra: Partial<HostThreadSummaryInput> = {}) => {
    const loaded = extra.writable === false || extra.latestPage === false ? null : await index.load(self, room);
    return index.summaries(self, room, input(extra), loaded);
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return {
    index, disk, saves, forgets, loads, changed, forgotThreads, pages, caches, threadReplies, read, settle,
    switchKey(next: string) { key = next; },
    kill() { alive = false; },
    tick(ms: number) { clock += ms; },
  };
}

async function scanned(r: ReturnType<typeof rig>) {
  r.threadReplies.set('m250', replies(250));
  await r.read();
  r.pages.at(-1)!.resolve(olderPage(201, 300, 250));
  await r.settle();
  r.pages.at(-1)!.resolve(olderPage(151, 200));
  await r.settle();
  return r.read();
}

test('the backfill plan follows the desktop: short rooms and covered history need no scan, the scan starts below the oldest main message', () => {
  assert.deepEqual(threadBackfillPlan(0n, range(1, 30), range(1, 30)), { needed: false, stopAtSeq: 0n, initialMinSeq: null });
  assert.deepEqual(threadBackfillPlan(0n, range(301, 400), range(301, 400)), { needed: true, stopAtSeq: 0n, initialMinSeq: 301n });
  assert.deepEqual(threadBackfillPlan(0n, range(1, 100), range(1, 100)), { needed: false, stopAtSeq: 0n, initialMinSeq: 1n });
  assert.deepEqual(threadBackfillPlan(400n, range(301, 400), range(301, 400)), { needed: false, stopAtSeq: 400n, initialMinSeq: 301n });
  assert.deepEqual(threadBackfillPlan(200n, range(301, 400), range(301, 400)), { needed: true, stopAtSeq: 200n, initialMinSeq: 301n });
  assert.deepEqual(threadBackfillPlan(200n, range(371, 400), range(301, 400)), { needed: false, stopAtSeq: 200n, initialMinSeq: null });
  const withReply = [...range(301, 399), message(400, { threadRootId: 'm350' })];
  assert.equal(threadBackfillPlan(0n, withReply, range(310, 399)).initialMinSeq, 301n, 'thread replies never set the start');
});

test('a writable latest read scans older pages once, lists the found roots, saves the index and is ready when done', async () => {
  const r = rig();
  r.threadReplies.set('m250', replies(250));
  const first = await r.read();
  assert.deepEqual([first.threads, first.threadsSyncing, first.threadsReady], [[], true, undefined]);
  assert.deepEqual(r.pages.map(page => page.before), ['301']);
  await r.read();
  assert.equal(r.pages.length, 1, 'a running scan is never started twice');
  r.pages[0]!.resolve(olderPage(201, 300, 250));
  await r.settle();
  assert.deepEqual(r.changed, [room], 'the first page with a thread refreshes the room once');
  assert.deepEqual(r.pages.map(page => page.before), ['301', '201']);
  r.pages[1]!.resolve(olderPage(151, 200));
  await r.settle();
  assert.deepEqual(r.changed, [room, room], 'the finished scan refreshes the room again');
  const done = await r.read();
  assert.deepEqual(done.threads?.map(row => [row.rootId, row.replyCount, row.lastReply?.text]), [['m250', 2, 'message 1251']]);
  assert.deepEqual([done.threadsSyncing, done.threadsReady], [undefined, true]);
  const saved = r.disk.get(room)!;
  assert.deepEqual([saved.cursor, saved.backfillComplete, saved.historyRevision, Object.keys(saved.entries)], ['400', true, 'g1', ['m250']]);
  await r.read();
  assert.equal(r.pages.length, 2, 'a finished scan is not repeated');
});

test('a page landing after the scope moves, the scope ends or the room is forgotten is dropped, and the next live read scans again', async () => {
  const r = rig();
  await r.read();
  r.switchKey('b');
  r.pages[0]!.resolve(olderPage(201, 300, 250));
  await r.settle();
  assert.deepEqual(r.changed, [], 'a late page after the scope moved refreshes nothing');
  const next = await r.read();
  assert.deepEqual([next.threads, next.threadsSyncing, r.pages.length], [[], true, 2], 'the new scope starts its own scan without the late roots');
  assert.equal(r.caches[0]!.disposed, true, 'the old scope\'s index is closed');

  r.index.forget(self, room, true);
  assert.deepEqual([r.forgets, r.forgotThreads], [[room], [room]]);
  r.pages[1]!.resolve(olderPage(201, 300, 250));
  await r.settle();
  assert.deepEqual(r.changed, [], 'a page after the room was forgotten is dropped');
  assert.equal((await r.read()).threadsSyncing, true);
  assert.equal(r.pages.length, 3);

  r.index.forget(self, room, false);
  assert.deepEqual(r.forgets, [room], 'a read-only departure forgets memory only');
  r.pages[2]!.resolve(olderPage(201, 300, 250));
  await r.settle();
  assert.deepEqual(r.changed, []);
  await r.read();
  r.kill();
  r.pages[3]!.resolve(olderPage(201, 300, 250));
  await r.settle();
  assert.deepEqual([r.changed, r.saves], [[], []], 'a page after the scope ended is dropped and nothing is ever saved');
});

test('a writable departure without a live holder still removes the saved index, but never once the scope has ended', async () => {
  const r = rig();
  await r.read();
  r.switchKey('b');
  r.index.discard(self, room);
  assert.deepEqual([r.forgets, r.forgotThreads], [[room], [room]], 'the departure opens the current scope and removes its saved index');
  assert.equal(r.caches[0]!.disposed, true, 'the stale holder is closed');
  r.kill();
  r.index.discard(self, room);
  assert.deepEqual([r.forgets, r.forgotThreads], [[room], [room, room]], 'an ended scope forgets memory only and never touches the disk');
});

test('a failed page stops syncing and waits out its cooldown before the next scan', async () => {
  const r = rig();
  await r.read();
  r.pages[0]!.reject(new Error('SERVER_ERROR'));
  await r.settle();
  assert.deepEqual(r.changed, [room]);
  const failed = await r.read();
  assert.deepEqual([failed.threadsSyncing, failed.threadsReady, r.pages.length], [undefined, undefined, 1]);
  r.tick(59_000);
  await r.read();
  assert.equal(r.pages.length, 1);
  r.tick(2_000);
  assert.equal((await r.read()).threadsSyncing, true);
  assert.equal(r.pages.length, 2);
});

test('a read-only read or an older page never loads, saves or scans, and only the latest page can be ready', async () => {
  const r = rig();
  const root = message(350, { replyCount: 2 });
  const page = [...range(301, 349), root, ...range(351, 400)];
  r.threadReplies.set('m350', replies(350));
  const shown = await r.read({ writable: false, page, rawPage: page, rawSnapshot: page, s: { room: { id: room }, members: [], messages: page, cursor: '400', reads: [] } as unknown as Snapshot });
  assert.deepEqual(shown.threads?.map(row => row.rootId), ['m350'], 'a read-only read still lists what it knows');
  assert.deepEqual([shown.threadsSyncing, r.loads, r.saves, r.pages.length], [undefined, [], [], 0]);
  const older = await r.read({ latestPage: false, page, rawPage: page });
  assert.deepEqual([older.threadsReady, older.threadsSyncing, r.loads, r.saves, r.pages.length], [undefined, undefined, [], [], 0]);
});

test('a new history revision forgets the saved index and the scanned memory, but a read-only read never forgets', async () => {
  const r = rig();
  const done = await scanned(r);
  assert.equal(done.threadsReady, true);
  assert.equal((await r.read({ writable: false, historyRevision: 'g2' })).threads?.length, 1, 'a read-only read keeps memory as it is');
  assert.deepEqual(r.forgets, []);
  const moved = await r.read({ historyRevision: 'g2' });
  assert.deepEqual([r.forgets, r.forgotThreads], [[room], [room]]);
  assert.deepEqual([moved.threads, moved.threadsSyncing], [[], true], 'the new revision scans again from nothing');

  const restarted = rig();
  restarted.disk.set(room, { version: THREAD_INDEX_CACHE_VERSION, roomId: room, historyRevision: 'g0', cursor: '400', backfillComplete: true, entries: {} });
  const mismatch = await restarted.read();
  assert.deepEqual([restarted.forgets, mismatch.threadsSyncing], [[room], true], 'an index saved for another revision is dropped on load');
});

test('an edit marks its root dirty and a recalled root leaves the saved index, only for the live holder of the same account', async () => {
  const r = rig();
  await scanned(r);
  const before = r.disk.get(room)!;
  r.index.invalidate('someone-else', room, [{ type: 'message.updated', entityId: 'r250a', data: { message: { threadRootId: 'm250' } } }], () => []);
  assert.equal(r.disk.get(room), before, 'another account\'s change touches nothing');
  r.index.invalidate(self, room, [{ type: 'message.updated', entityId: 'r250a', data: { message: { threadRootId: 'm250' } } }], () => []);
  assert.equal(r.disk.get(room)!.entries.m250!.dirty, true, 'an edited reply marks its root');
  r.index.invalidate(self, room, [{ type: 'message.updated', entityId: 'm250' }], () => []);
  assert.deepEqual([r.disk.get(room)!.entries.m250!.dirty, r.disk.get(room)!.entries.m250!.rootResolved], [true, false], 'an edited root is fetched again');
  r.threadReplies.set('m250', [message(1251, { id: 'r250b', threadRootId: 'm250', content: [{ type: 'text', text: 'edited' }] as never, revision: 2 })]);
  const refreshed = await r.read();
  assert.equal(refreshed.threads?.[0]?.lastReply?.text, 'edited');
  assert.equal(r.disk.get(room)!.entries.m250!.dirty, undefined, 'a refreshed root is clean again');
  r.index.invalidate(self, room, [{ type: 'message.deleted', entityId: 'm250' }], () => []);
  assert.equal('m250' in r.disk.get(room)!.entries, false, 'a recalled root leaves the index');
  const saves = r.saves.length;
  r.kill();
  r.index.invalidate(self, room, [{ type: 'message.updated', entityId: 'r250a', data: { message: { threadRootId: 'm250' } } }], () => []);
  assert.equal(r.saves.length, saves, 'a change after the scope ended is ignored');
  assert.equal(r.caches.at(-1)!.disposed, true);
});

test('excludes integration/notice/local-history from standalone topic roots, hydrates followed zero-reply roots, and emits explicit locked boolean', async () => {
  const r = rig();
  const realTopic = message(350, { id: 'm350', replyCount: 0, locked: false });
  const lockedTopic = message(351, { id: 'm351', replyCount: 0, locked: true });
  const integrationMsg = message(352, { id: 'm352', origin: 'integration', replyCount: 0 });
  const noticeMsg = message(353, {
    id: 'm353',
    replyCount: 0,
    content: [{ type: 'card', namespace: 'cindy.group-notice', schemaRevision: 1, data: {} }] as never,
  });
  const localHistoryMsg = message(354, {
    id: 'm354',
    replyCount: 0,
    content: [{ type: 'card', namespace: 'cindy.local-history', schemaRevision: 1, data: {} }] as never,
  });
  const page = [...range(301, 349), realTopic, lockedTopic, integrationMsg, noticeMsg, localHistoryMsg, ...range(355, 400)];
  r.threadReplies.set('m350', [message(360, { id: 'r350a', threadRootId: 'm350' })]);

  const shown = await r.read({
    page,
    rawPage: page,
    rawSnapshot: page,
    s: {
      room: { id: room, chat_mode: 'topic' },
      members: [],
      messages: page,
      cursor: '400',
      reads: [{ thread_key: 'm350', read_seq: '350', following: true }],
    } as unknown as Snapshot,
  });
  const byId = new Map((shown.threads ?? []).map(row => [row.rootId, row]));
  assert.equal(byId.has('m352'), false);
  assert.equal(byId.has('m353'), false);
  assert.equal(byId.has('m354'), false);
  assert.equal(byId.get('m350')?.locked, false);
  assert.equal(byId.get('m351')?.locked, true);
  assert.equal(byId.get('m350')?.replyCount, 1);
});

test('passes active owner members without disabled group assistant to lastMention and responders views', async () => {
  const r = rig();
  const root = message(399, { id: 'm399', replyCount: 1 });
  const assistant = { id: 'assistant-1', kind: 'bot', assistant: true, name: 'Cindy', state: 'joined' };
  const companion = { id: 'companion-1', kind: 'bot', name: 'Cindy', state: 'joined', ownerActorId: self, ownerName: 'Owner' };
  const reply = message(400, { id: 'r399a', threadRootId: 'm399', authorId: 'companion-1', author: { kind: 'bot', name: 'Cindy' }, mentions: [self] });
  const seenOwnerMembers: Array<readonly unknown[] | undefined> = [];
  const state = await r.read({
    s: { room: { id: room, assistant: false }, members: [assistant, companion], messages: [root, reply], cursor: '400', reads: [] } as unknown as Snapshot,
    page: [root],
    rawSnapshot: [root, reply],
    rawPage: [root],
    isAssistant: member => (member as { assistant?: boolean }).assistant === true,
    view: (row, ownerMembers) => {
      if (row.id === 'r399a') seenOwnerMembers.push(ownerMembers);
      const hasAssistant = ownerMembers?.some(member => (member as { assistant?: boolean }).assistant === true) ?? true;
      return { authorName: hasAssistant ? 'Cindy (Owner)' : 'Cindy', authorBotId: row.authorId, createdAt: Date.parse(row.createdAt) } as BotGroupMessageView;
    },
  });
  const summary = state.threads.find(item => item.rootId === 'm399');
  assert.equal(summary?.lastMention?.authorName, 'Cindy');
  assert.deepEqual(summary?.responders?.map(item => item.authorName), ['Cindy']);
  assert.ok(seenOwnerMembers.length >= 2 && seenOwnerMembers.every(list => list && list.length === 1));
});
