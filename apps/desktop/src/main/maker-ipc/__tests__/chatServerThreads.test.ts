import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThreadProjection, isShareableThreadReply, threadPreviewAttachments, threadPreviewText, type ThreadMessage } from '../chatServerThreads.js';
import { buildBotGroupQuoteCard, buildBotGroupThreadShareCard } from '../../../shared/botGroupChat.js';

const room = '10000000-0000-4000-8000-000000000001';
const rootA = '20000000-0000-4000-8000-00000000000a';
const rootB = '20000000-0000-4000-8000-00000000000b';
let seq = 0;
function message(overrides: Partial<ThreadMessage> & { id: string }): ThreadMessage {
  seq += 1;
  return { seq: String(seq), authorId: 'author', deleted: false, threadRootId: null, content: [{ type: 'text', text: overrides.id }], ...overrides };
}
const reply = (id: string, rootId: string, extra: Partial<ThreadMessage> = {}) => message({ id, threadRootId: rootId, ...extra });
const fullWindow = (messages: ThreadMessage[]) => [...messages, ...Array.from({ length: 100 - messages.length }, (_, i) => message({ id: `filler-${i}` }))];
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const makeIo = () => ({ threadPage: vi.fn(), message: vi.fn(), filled: vi.fn() });

describe('thread previews', () => {
  let io: ReturnType<typeof makeIo>;
  let projection: ReturnType<typeof createThreadProjection<ThreadMessage>>;
  beforeEach(() => { io = makeIo(); projection = createThreadProjection(io); });
  afterEach(() => vi.useRealTimers());

  it('uses the snapshot window for active threads without any extra request', () => {
    const root = message({ id: rootA, replyCount: 4 });
    // PR #6549: three distinct recent authors must survive the production projection.
    // Newest first, like the server snapshot; a deleted reply never previews.
    const window = fullWindow([reply('r3', rootA, { authorId: 'c' }), reply('gone', rootA, { deleted: true }), reply('r2', rootA, { authorId: 'b' }), reply('r1', rootA, { authorId: 'a' }), reply('r0', rootA)]);
    expect(projection.previews(room, [root], window).get(rootA)!.replies.map(m => m.id)).toEqual(['r2', 'r3']);
    expect(projection.previews(room, [root], window).get(rootA)!.responders.map(m => m.authorId)).toEqual(['a', 'b', 'c']);
    expect(io.threadPage).not.toHaveBeenCalled();
  });

  // r4325201240: distinct responders must survive repeated replies by the newest
  // author. Unit tests use the real projection with its snapshot and cached-page inputs;
  // the old three-distinct-rows case could not expose the premature reply truncation.
  it.each(['snapshot', 'page'] as const)('keeps distinct responders before truncating %s summaries', async source => {
    const root = message({ id: rootA, replyCount: 6 });
    const rows = ['A', 'A', 'A', 'B', 'C', 'D'].map((authorId, index) => reply(`r${6 - index}`, rootA, { authorId }));
    const snapshot = source === 'snapshot' ? fullWindow(rows) : fullWindow([]);
    io.threadPage.mockResolvedValue(rows);
    projection.previews(room, [root], snapshot);
    await projection.settled();
    const preview = projection.previews(room, [root], snapshot).get(rootA)!;
    expect(preview.responders.map(row => row.authorId)).toEqual(['C', 'B', 'A']);
    expect(preview.replies.map(row => row.id)).toEqual(['r5', 'r6']);
    expect(io.threadPage).toHaveBeenCalledTimes(source === 'snapshot' ? 0 : 1);
  });

  // r4325372865: having two spoken summaries is sufficient even when the root
  // has more replies. Existing tests always supplied three live rows or a short page.
  // Unit: observe the real projection's output and network reads, for both read gates.
  it.each(['snapshot', 'page'] as const)('does not fetch a third avatar when %s already supplies two summaries', async source => {
    const root = message({ id: rootA, replyCount: 5 });
    const live = [reply('r5', rootA, { authorId: 'A' }), reply('r4', rootA, { authorId: 'B' })];
    const rows = [...live, ...Array.from({ length: 4 }, (_, i) => reply(`deleted-${i}`, rootA, { deleted: true }))];
    const snapshot = source === 'snapshot' ? fullWindow(rows) : fullWindow([]);
    io.threadPage.mockResolvedValueOnce(rows).mockResolvedValue([]);
    projection.previews(room, [root], snapshot);
    await projection.settled();
    expect(io.threadPage).toHaveBeenCalledTimes(source === 'snapshot' ? 0 : 1);
    const preview = projection.previews(room, [root], snapshot).get(rootA)!;
    expect(preview.replies.map(row => row.id)).toEqual(['r4', 'r5']);
    expect(preview.responders.map(row => row.authorId)).toEqual(['B', 'A']);
  });

  it('treats a short snapshot as the whole history', () => {
    const root = message({ id: rootA, replyCount: 1 });
    expect(projection.previews(room, [root], [reply('only', rootA)]).get(rootA)!.replies.map(m => m.id)).toEqual(['only']);
    expect(io.threadPage).not.toHaveBeenCalled();
  });

  it('answers at once and fills quiet threads in the background, then asks for one refresh', async () => {
    const root = message({ id: rootB, replyCount: 3 });
    const page = deferred<ThreadMessage[]>();
    io.threadPage.mockReturnValue(page.promise);
    // The room is not held back by the thread read.
    expect(projection.previews(room, [root], fullWindow([])).has(rootB)).toBe(false);
    expect(io.threadPage).toHaveBeenCalledWith(room, rootB, 6, undefined);
    // A refresh while the read is in flight does not start a second one.
    projection.previews(room, [root], fullWindow([]));
    expect(io.threadPage).toHaveBeenCalledTimes(1);
    page.resolve([reply('b3', rootB), reply('b2', rootB), reply('b1', rootB)]);
    await projection.settled();
    expect(io.filled).toHaveBeenCalledExactlyOnceWith(room);
    expect(projection.previews(room, [root], fullWindow([])).get(rootB)!.replies.map(m => m.id)).toEqual(['b2', 'b3']);
    expect(io.threadPage).toHaveBeenCalledTimes(1);
    // A new reply changes the count, so the cached page is no longer trusted.
    projection.previews(room, [{ ...root, replyCount: 4 }], fullWindow([]));
    expect(io.threadPage).toHaveBeenCalledTimes(2);
  });

  it('reads further back when deleted replies fill the newest page', async () => {
    const root = message({ id: rootB, replyCount: 3 });
    const tombstones = Array.from({ length: 5 }, (_, i) => reply(`gone-${i}`, rootB, { deleted: true }));
    const older = reply('old-1', rootB);
    io.threadPage
      .mockResolvedValueOnce([...tombstones, reply('newest', rootB)])
      .mockResolvedValueOnce([older, reply('old-2', rootB)]);
    projection.previews(room, [root], fullWindow([]));
    await projection.settled();
    const before = [...tombstones, reply('x', rootB)].reduce((min, m) => Math.min(min, Number(m.seq)), Infinity);
    expect(io.threadPage).toHaveBeenNthCalledWith(2, room, rootB, 6, expect.any(String));
    expect(Number(io.threadPage.mock.calls[1]![3])).toBeLessThanOrEqual(before);
    expect(projection.previews(room, [root], fullWindow([])).get(rootB)!.replies.map(m => m.id)).toEqual(['old-1', 'newest']);
  });

  it('stops reading back once history ends or after a bounded number of pages', async () => {
    const root = message({ id: rootB, replyCount: 2 });
    io.threadPage.mockImplementation(async () => Array.from({ length: 6 }, (_, i) => reply(`gone-${i}`, rootB, { deleted: true })));
    projection.previews(room, [root], fullWindow([]));
    await projection.settled();
    expect(io.threadPage).toHaveBeenCalledTimes(4);
    io.threadPage.mockClear().mockResolvedValue([reply('only', rootB)]);
    projection.previews(room, [{ ...root, replyCount: 5 }], fullWindow([]));
    await projection.settled();
    expect(io.threadPage).toHaveBeenCalledTimes(1);
  });

  it('drops a cached page when one of its replies is edited or deleted, and resets after reconnect', async () => {
    const root = message({ id: rootB, replyCount: 1 });
    io.threadPage.mockResolvedValue([reply('b1', rootB)]);
    const read = async () => { projection.previews(room, [root], fullWindow([])); await projection.settled(); };
    await read();
    projection.invalidate(room, 'unrelated');
    await read();
    expect(io.threadPage).toHaveBeenCalledTimes(1);
    projection.invalidate(room, 'b1');
    await read();
    expect(io.threadPage).toHaveBeenCalledTimes(2);
    projection.reset();
    await read();
    expect(io.threadPage).toHaveBeenCalledTimes(3);
  });

  it('shows a new reply in the window even when a deletion keeps the reply count unchanged', async () => {
    const root = message({ id: rootB, replyCount: 3 });
    io.threadPage.mockResolvedValue([reply('b3', rootB), reply('b2', rootB), reply('b1', rootB)]);
    projection.previews(room, [root], fullWindow([]));
    await projection.settled();
    // An older reply is deleted while b4 arrives: still three replies.
    const newest = reply('b4', rootB);
    const previews = projection.previews(room, [root], fullWindow([newest]));
    expect(previews.get(rootB)!.replies.map(m => m.id)).toEqual(['b3', 'b4']);
    expect(io.threadPage).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent reads and backs off a failed thread instead of failing the room', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let active = 0, peak = 0;
    io.threadPage.mockImplementation(async (_room: string, rootId: string) => {
      active += 1; peak = Math.max(peak, active);
      await Promise.resolve(); active -= 1;
      if (rootId.endsWith('0')) throw new Error('offline');
      return [reply(`latest-${rootId}`, rootId)];
    });
    const roots = Array.from({ length: 20 }, (_, i) => message({ id: `30000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, replyCount: 1 }));
    projection.previews(room, roots, fullWindow([]));
    await projection.settled();
    expect(peak).toBeLessThanOrEqual(6);
    expect(projection.previews(room, roots, fullWindow([])).size).toBe(18);
    io.threadPage.mockClear();
    projection.previews(room, roots, fullWindow([]));
    expect(io.threadPage).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 31_000);
    projection.previews(room, roots, fullWindow([]));
    await projection.settled();
    expect(io.threadPage).toHaveBeenCalledTimes(2);
  });

  it('ignores replies themselves and roots without replies', () => {
    const previews = projection.previews(room, [message({ id: rootA, replyCount: 0 }), reply('nested', rootA, { replyCount: 4 })], fullWindow([]));
    expect(previews.size).toBe(0);
    expect(io.threadPage).not.toHaveBeenCalled();
  });
});

describe('share sources', () => {
  let io: ReturnType<typeof makeIo>;
  let projection: ReturnType<typeof createThreadProjection<ThreadMessage>>;
  beforeEach(() => { io = makeIo(); projection = createThreadProjection(io); });
  const share = (id: string, messageId: string) => message({ id, content: [buildBotGroupThreadShareCard({ messageId, threadRootId: rootA, authorName: 'Miao', text: 'hi' })] });
  const sourceId = '40000000-0000-4000-8000-000000000001';

  it('prefers fresh snapshot copies and reads each missing reply once, in the background', async () => {
    const fresh = reply(sourceId, rootA);
    expect(projection.shareSources(room, [share('s1', sourceId)], [fresh]).get(sourceId)).toBe(fresh);
    expect(io.message).not.toHaveBeenCalled();
    const other = '40000000-0000-4000-8000-000000000002';
    io.message.mockResolvedValue(reply(other, rootA));
    // Still being read: absent, so the caller shows a loading state rather than the card text.
    expect(projection.shareSources(room, [share('s2', other), share('s3', other)], []).has(other)).toBe(false);
    projection.shareSources(room, [share('s2', other)], []);
    await projection.settled();
    expect(io.message).toHaveBeenCalledTimes(1);
    expect(io.filled).toHaveBeenCalledWith(room);
    expect(projection.shareSources(room, [share('s2', other)], []).get(other)?.id).toBe(other);
  });

  it('remembers a reply the reader may not see and forgets edited ones', async () => {
    io.message.mockResolvedValue(null);
    projection.shareSources(room, [share('s1', sourceId)], []);
    await projection.settled();
    expect(projection.shareSources(room, [share('s1', sourceId)], []).get(sourceId)).toBeNull();
    io.message.mockResolvedValue(reply(sourceId, rootA, { revision: 2 }));
    projection.invalidate(room, sourceId);
    projection.shareSources(room, [share('s1', sourceId)], []);
    await projection.settled();
    expect(projection.shareSources(room, [share('s1', sourceId)], []).get(sourceId)?.revision).toBe(2);
  });

  it('keeps a share unresolved, without asking for a refresh, while the server cannot be reached', async () => {
    io.message.mockRejectedValue(new Error('offline'));
    projection.shareSources(room, [share('s1', sourceId)], []);
    await projection.settled();
    expect(projection.shareSources(room, [share('s1', sourceId)], []).has(sourceId)).toBe(false);
    expect(io.filled).not.toHaveBeenCalled();
  });

  it('does not treat a card posted inside a thread as a share', () => {
    const nested = { ...share('s1', sourceId), threadRootId: rootA };
    expect(projection.shareSources(room, [nested], []).size).toBe(0);
  });
});

describe('late reads after a reset or invalidation', () => {
  const sourceId = '40000000-0000-4000-8000-000000000001';
  const share = message({ id: 's1', content: [buildBotGroupThreadShareCard({ messageId: sourceId, threadRootId: rootA, authorName: 'Miao', text: 'hi' })] });

  it.each(['reset', 'invalidate'] as const)('does not let a thread page started before %s refill the cache', async (clear) => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    const root = message({ id: rootB, replyCount: 1 });
    const stale = deferred<ThreadMessage[]>();
    io.threadPage.mockReturnValueOnce(stale.promise).mockResolvedValue([reply('b1', rootB, { revision: 2 })]);
    projection.previews(room, [root], fullWindow([]));
    if (clear === 'reset') projection.reset(); else projection.invalidate(room, 'b1');
    stale.resolve([reply('b1', rootB)]);
    await projection.settled();
    // The stale copy is dropped, but the reader is still told to look again.
    expect(io.filled).toHaveBeenCalledWith(room);
    projection.previews(room, [root], fullWindow([]));
    await projection.settled();
    expect(io.threadPage).toHaveBeenCalledTimes(2);
    expect(projection.previews(room, [root], fullWindow([])).get(rootB)!.replies[0]!.revision).toBe(2);
  });

  it.each(['reset', 'invalidate'] as const)('does not let a share source read started before %s refill the cache', async (clear) => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    const stale = deferred<ThreadMessage | null>();
    io.message.mockReturnValueOnce(stale.promise).mockResolvedValue(reply(sourceId, rootA, { revision: 2 }));
    projection.shareSources(room, [share], []);
    if (clear === 'reset') projection.reset(); else projection.invalidate(room, sourceId);
    stale.resolve(reply(sourceId, rootA));
    await projection.settled();
    projection.shareSources(room, [share], []);
    await projection.settled();
    expect(io.message).toHaveBeenCalledTimes(2);
    expect(projection.shareSources(room, [share], []).get(sourceId)?.revision).toBe(2);
  });

  it.each(['reset', 'invalidate'] as const)('asks for a fresh read when a read started before %s fails', async (clear) => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    let fail!: (error: Error) => void;
    io.message.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; })).mockResolvedValue(reply(sourceId, rootA));
    projection.shareSources(room, [share], []);
    // An unrelated edit: the refresh it causes skips the read still in flight.
    if (clear === 'reset') projection.reset(); else projection.invalidate(room, 'another-message');
    expect(projection.shareSources(room, [share], []).has(sourceId)).toBe(false);
    fail(new Error('offline'));
    await projection.settled();
    expect(io.filled).toHaveBeenCalledWith(room);
    projection.shareSources(room, [share], []);
    await projection.settled();
    expect(io.message).toHaveBeenCalledTimes(2);
    expect(projection.shareSources(room, [share], []).get(sourceId)?.id).toBe(sourceId);
  });

  it('keeps reads in one room when another room is edited', async () => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    const otherRoom = '10000000-0000-4000-8000-000000000002';
    const pending = deferred<ThreadMessage | null>();
    io.message.mockReturnValueOnce(pending.promise);
    const before = projection.version(room);
    projection.shareSources(room, [share], []);
    projection.invalidate(otherRoom, 'elsewhere');
    expect(projection.version(room)).toBe(before);
    expect(projection.version(otherRoom)).toBeGreaterThan(before);
    pending.resolve(reply(sourceId, rootA));
    await projection.settled();
    expect(io.message).toHaveBeenCalledTimes(1);
    expect(projection.shareSources(room, [share], []).get(sourceId)?.id).toBe(sourceId);
    // A reset still raises every room.
    const edited = projection.version(otherRoom);
    projection.reset();
    expect(projection.version(room)).toBeGreaterThan(before);
    expect(projection.version(otherRoom)).toBeGreaterThan(edited);
  });
});

describe('reply summaries', () => {
  it('summarizes text separately from files and refuses system or deleted replies', () => {
    const files = reply('f', rootA, { content: [{ type: 'text', text: '  第一行\n第二行 ' }, { type: 'media', mediaId: 'm1', caption: 'shot.PNG' }, { type: 'media', mediaId: 'm2', caption: 'notes.pdf' }] });
    expect(threadPreviewText(files)).toBe('第一行 第二行');
    expect(threadPreviewAttachments(files, block => block.caption!)).toEqual([{ name: 'shot.PNG', category: 'image' }, { name: 'notes.pdf', category: 'file' }]);
    expect(threadPreviewText(reply('long', rootA, { content: [{ type: 'text', text: 'x'.repeat(400) }] }))).toHaveLength(280);
    // The 280-unit cut must not split an emoji (a UTF-16 surrogate pair).
    const emoji = reply('emoji', rootA, { content: [{ type: 'text', text: `${'x'.repeat(279)}😀 tail` }] });
    expect(threadPreviewText(emoji)).toBe('x'.repeat(279));
    // Sharing feeds this preview into the card fallback, which must stay well-formed too.
    expect(buildBotGroupThreadShareCard({ messageId: 'm', threadRootId: rootA, authorName: 'A', text: threadPreviewText(emoji) }).fallback)
      .not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(isShareableThreadReply(files)).toBe(true);
    expect(isShareableThreadReply(message({ id: 'root' }))).toBe(false);
    expect(isShareableThreadReply(reply('d', rootA, { deleted: true }))).toBe(false);
    expect(isShareableThreadReply(reply('s', rootA, { origin: 'system' }))).toBe(false);
    expect(isShareableThreadReply(reply('n', rootA, { content: [{ type: 'card', namespace: 'cindy.group-notice', fallback: 'x' }] }))).toBe(false);
  });
});

describe('recovering from a failed read in a quiet room', () => {
  const sourceId = '40000000-0000-4000-8000-000000000001';
  const share = message({ id: 's1', content: [buildBotGroupThreadShareCard({ messageId: sourceId, threadRootId: rootA, authorName: 'Miao', text: 'hi' })] });
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it('asks for one more read after the backoff even when nothing else happens', async () => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    io.message.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(reply(sourceId, rootA));
    // The adapter answers `filled` by reading again, like a push would.
    io.filled.mockImplementation(() => { projection.shareSources(room, [share], []); });
    projection.shareSources(room, [share], []);
    await projection.settled();
    expect(io.filled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(io.message).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await projection.settled();
    expect(io.message).toHaveBeenCalledTimes(2);
    expect(projection.shareSources(room, [share], []).get(sourceId)?.id).toBe(sourceId);
  });

  it.each(['source', 'preview'] as const)('invalidates failed %s reads immediately without waking another room early', async kind => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    const root = message({ id: rootA, replyCount: 1 });
    const read = (id: string) => kind === 'source'
      ? projection.shareSources(id, [share], []) : projection.previews(id, [root], fullWindow([]));
    io.message.mockRejectedValue(new Error('offline'));
    io.threadPage.mockRejectedValue(new Error('offline'));
    read(room); read('other-room');
    await projection.settled();
    await vi.advanceTimersByTimeAsync(1_000);
    projection.invalidate(room, sourceId);
    io.message.mockResolvedValue(null); // The source was deleted.
    io.threadPage.mockResolvedValue([reply(sourceId, rootA, { content: [{ type: 'text', text: 'edited' }] })]);
    read(room); read('other-room');
    await projection.settled();
    const requests = kind === 'source' ? io.message.mock.calls : io.threadPage.mock.calls;
    expect(requests.map(([id]) => id)).toEqual([room, 'other-room', room]);
    if (kind === 'source') expect(read(room).get(sourceId)).toBeNull();
    else expect(read(room).get(rootA)).toMatchObject({ replies: [expect.objectContaining({ content: [{ type: 'text', text: 'edited' }] })] });
    io.filled.mockClear();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(io.filled.mock.calls).toEqual([['other-room']]);
    projection.dispose();
  });

  it('backs off and stops retrying by itself after a bounded number of attempts', async () => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    io.threadPage.mockRejectedValue(new Error('offline'));
    const root = message({ id: rootB, replyCount: 1 });
    io.filled.mockImplementation(() => { projection.previews(room, [root], fullWindow([])); });
    projection.previews(room, [root], fullWindow([]));
    await projection.settled();
    const gaps: number[] = [];
    let last = Date.now();
    for (let step = 0; step < 40; step += 1) {
      const before = io.threadPage.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      await projection.settled();
      if (io.threadPage.mock.calls.length > before) { gaps.push(Date.now() - last); last = Date.now(); }
    }
    // 5 automatic retries with doubling gaps, then it waits for a push or a reopen.
    expect(io.threadPage).toHaveBeenCalledTimes(6);
    expect(gaps).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
    // Once it has given up, the next push or reopening reads again at once.
    io.threadPage.mockResolvedValue([reply('r1', rootB)]);
    projection.previews(room, [root], fullWindow([]));
    await projection.settled();
    expect(io.threadPage).toHaveBeenCalledTimes(7);
    expect(projection.previews(room, [root], fullWindow([])).get(rootB)?.replies.map(item => item.id)).toEqual(['r1']);
  });

  it.each(['dispose', 'reset'] as const)('cancels a pending retry on %s', async (stop) => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    io.message.mockRejectedValue(new Error('offline'));
    projection.shareSources(room, [share], []);
    await projection.settled();
    projection[stop]();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(io.filled).not.toHaveBeenCalled();
  });
});

describe('one wake-up per room with several failed reads', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
  afterEach(() => vi.useRealTimers());
  const idA = '40000000-0000-4000-8000-00000000000a';
  const idB = '40000000-0000-4000-8000-00000000000b';
  const card = (id: string, messageId: string) => message({ id, content: [buildBotGroupThreadShareCard({ messageId, threadRootId: rootA, authorName: 'Miao', text: 'hi' })] });
  const shares = [card('sa', idA), card('sb', idB)];

  it('keeps waking up for a later deadline after an earlier one has recovered', async () => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    const failOnce = new Set([idA, idB]);
    io.message.mockImplementation(async (_room: string, id: string) => {
      if (failOnce.delete(id)) throw new Error('offline');
      return reply(id, rootA);
    });
    io.filled.mockImplementation(() => { projection.shareSources(room, shares, []); });
    projection.shareSources(room, [shares[0]!], []);       // A fails at t0 → due t30
    await projection.settled();
    await vi.advanceTimersByTimeAsync(5_000);
    projection.shareSources(room, [shares[1]!], []);       // B fails at t5 → due t35
    await projection.settled();
    await vi.advanceTimersByTimeAsync(25_000);             // t30: A retried and recovered; B not yet due
    await projection.settled();
    expect(projection.shareSources(room, shares, []).get(idA)?.id).toBe(idA);
    expect(projection.shareSources(room, shares, []).has(idB)).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);              // t35: nothing else happens in the room
    await projection.settled();
    expect(projection.shareSources(room, shares, []).get(idB)?.id).toBe(idB);
    // Both recovered: no further wake-ups.
    io.filled.mockClear();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(io.filled).not.toHaveBeenCalled();
  });

  it('keeps each read to its own five automatic retries when failures are staggered', async () => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    let bFailed = false;
    io.message.mockImplementation(async (_room: string, id: string) => {
      if (id === idA) throw new Error('offline');
      if (!bFailed) { bFailed = true; throw new Error('offline'); }
      return reply(id, rootA);
    });
    io.filled.mockImplementation(() => { projection.shareSources(room, shares, []); });
    projection.shareSources(room, [shares[0]!], []);
    await projection.settled();
    await vi.advanceTimersByTimeAsync(5_000);
    projection.shareSources(room, [shares[1]!], []);
    await projection.settled();
    for (let step = 0; step < 200; step += 1) { await vi.advanceTimersByTimeAsync(30_000); await projection.settled(); }
    const reads = (id: string) => io.message.mock.calls.filter(([, value]) => value === id).length;
    expect(reads(idA)).toBe(6);
    expect(reads(idB)).toBe(2);
    expect(projection.shareSources(room, shares, []).get(idB)?.id).toBe(idB);
    // A gave up and B recovered: the room has nothing left to wake up for.
    io.filled.mockClear();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(io.filled).not.toHaveBeenCalled();
  });

  it.each(['dispose', 'reset'] as const)('cancels every pending wake-up of the room on %s', async (stop) => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    io.message.mockRejectedValue(new Error('offline'));
    projection.shareSources(room, [shares[0]!], []);
    await projection.settled();
    await vi.advanceTimersByTimeAsync(5_000);
    projection.shareSources(room, [shares[1]!], []);
    await projection.settled();
    projection[stop]();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(io.filled).not.toHaveBeenCalled();
  });

  it('strips quote cards and Markdown link URLs from threadPreviewText', () => {
    const quoted = message({
      id: 'quoted-root',
      content: [
        buildBotGroupQuoteCard({
          messageId: rootA,
          authorName: 'Alice',
          authorKind: 'user',
          excerpt: 'Original long quote',
          attachmentCount: 0,
          attachmentName: null,
          sequence: 1,
        }),
        { type: 'text', text: '已提交 [PR #13080](https://github.com/makecindy/cindy/pull/13080) 供验收' },
      ],
    });
    expect(threadPreviewText(quoted)).toBe('已提交 PR #13080 供验收');
  });
});

// Unit tier: protects 话题 index summary hydration from being repeatedly discarded by unrelated
// main-chat message.updated events (e.g. bots streaming status cards) and ensures summaryThreadPage
// bypasses serialized threadPage queues when provided.
describe('summaryReplies targeted invalidation and concurrency', () => {
  it('commits unaffected summaryReplies and sources when an unrelated message is invalidated in flight', async () => {
    const summaryThreadPage = vi.fn();
    const io = { ...makeIo(), summaryThreadPage };
    const projection = createThreadProjection(io);
    const pageA = deferred<ThreadMessage[]>();
    const pageB = deferred<ThreadMessage[]>();
    const rootMsgA = deferred<ThreadMessage | null>();
    summaryThreadPage.mockImplementation((_r: string, id: string) => (id === rootA ? pageA.promise : pageB.promise));
    io.message.mockReturnValueOnce(rootMsgA.promise);

    projection.sources(room, [rootA], []);
    projection.summaryReplies(room, [
      { rootId: rootA, expectedReplyCount: 1, knownReplies: [] },
      { rootId: rootB, expectedReplyCount: 1, knownReplies: [] },
    ], false);

    // An unrelated main-chat edit (streaming bot card) must not discard in-flight historical threads,
    // while invalidating a reply inside rootB still drops only rootB's stale batch.
    projection.invalidate(room, 'main-chat-streaming-card');
    projection.invalidate(room, 'b1');

    rootMsgA.resolve(message({ id: rootA, replyCount: 1 }));
    pageA.resolve([reply('a1', rootA)]);
    pageB.resolve([reply('b1', rootB)]);
    await projection.settled();

    expect(io.threadPage).not.toHaveBeenCalled();
    expect(summaryThreadPage).toHaveBeenCalledTimes(2);
    expect(projection.sources(room, [rootA], []).get(rootA)?.id).toBe(rootA);
    const after = projection.summaryReplies(room, [
      { rootId: rootA, expectedReplyCount: 1, knownReplies: [] },
      { rootId: rootB, expectedReplyCount: 1, knownReplies: [] },
    ], false);
    expect(after.get(rootA)?.map(item => item.id)).toEqual(['a1']);
    expect(after.has(rootB)).toBe(false);
    // Only rootB is re-requested; rootA and its root message stay cached.
    expect(summaryThreadPage).toHaveBeenCalledTimes(3);
    expect(io.message).toHaveBeenCalledTimes(1);
  });

  // Security regression: forgetRoom purges cached sources/summaries and drops in-flight reads for that room only.
  it('purges one room on forgetRoom and drops its in-flight reads without clearing other rooms', async () => {
    const otherRoom = '10000000-0000-4000-8000-000000000002';
    const io = makeIo();
    const projection = createThreadProjection(io);
    const inFlightRoot = deferred<ThreadMessage | null>();
    io.message.mockImplementation((r: string, id: string) => (r === room && id === rootA ? inFlightRoot.promise : Promise.resolve(message({ id, replyCount: 1 }))));

    projection.sources(room, [rootA], []);
    projection.sources(otherRoom, [rootB], []);
    await vi.waitFor(() => expect(projection.sources(otherRoom, [rootB], []).get(rootB)?.id).toBe(rootB));

    projection.forgetRoom(room);
    inFlightRoot.resolve(message({ id: rootA, replyCount: 1 }));
    await projection.settled();

    expect(projection.sources(room, [rootA], []).has(rootA)).toBe(false);
    expect(projection.sources(otherRoom, [rootB], []).get(rootB)?.id).toBe(rootB);
  });

  // Regression (0.1.157): a 429 RATE_LIMITED error must abort remaining queued items in the batch,
  // respect cooldown across sibling reads, and still notify `filled` for summary hydration so the UI
  // does not stay stuck on `threadsSyncing: true` forever.
  it('aborts remaining hydration reads on 429 and still notifies filled so syncing clears', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const summaryThreadPage = vi.fn();
    const io = { ...makeIo(), summaryThreadPage };
    const projection = createThreadProjection(io);
    const rateLimited = Object.assign(new Error('RATE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAt: Date.now() + 45_000 });
    summaryThreadPage.mockRejectedValue(rateLimited);

    const entries = Array.from({ length: 12 }, (_, i) => ({
      rootId: `20000000-0000-4000-8000-000000001${String(i).padStart(3, '0')}`,
      expectedReplyCount: 2,
      knownReplies: [] as ThreadMessage[],
    }));
    projection.summaryReplies(room, entries, false);
    await projection.settled();

    // Shared concurrency caps initial wave to <= 4 and aborts the remaining 8 instead of hammering 429s.
    expect(summaryThreadPage.mock.calls.length).toBeLessThanOrEqual(4);
    expect(projection.hasPending(room)).toBe(false);
    expect(io.filled).toHaveBeenCalledWith(room);

    // Sibling root reads during the 429 cooldown must wait instead of firing more requests.
    io.message.mockClear();
    projection.sources(room, [rootA], [], { notifyOnFail: true });
    expect(io.message).not.toHaveBeenCalled();
    projection.dispose();
  });

  // Unit, PR #15099 Codex P2 (bound legacy 429 cooldown wakeups when many roots stay rate-limited):
  // Existing 429 test only checked the initial wave and immediate cooldown suppression, not repeated 60s wakeups.
  // Minimal failing input: 12 roots all returning 429 (60s retryAt) with io.filled re-reading summaryReplies over 45m.
  it('caps automatic 429 cooldown wakeups across multi-root hydration and resumes after invalidation', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const summaryThreadPage = vi.fn();
      const io = { ...makeIo(), summaryThreadPage };
      const projection = createThreadProjection(io);
      summaryThreadPage.mockImplementation(() => Promise.reject(
        Object.assign(new Error('RATE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAt: Date.now() + 60_000 }),
      ));
      const entries = Array.from({ length: 12 }, (_, i) => ({
        rootId: `20000000-0000-4000-8000-000000002${String(i).padStart(3, '0')}`,
        expectedReplyCount: 2,
        knownReplies: [] as ThreadMessage[],
      }));
      io.filled.mockImplementation(() => {
        projection.summaryReplies(room, entries, false);
      });

      projection.summaryReplies(room, entries, false);
      await projection.settled();

      // Advance 45 minutes with no pushes or user actions: must stop after initial wave + 3 bounded wakeups (16 reads total).
      for (let m = 0; m < 45; m += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        await projection.settled();
      }
      expect(summaryThreadPage.mock.calls.length).toBe(16);

      // Once a push invalidates the room and server recovers, hydration resumes cleanly.
      summaryThreadPage.mockImplementation(async (_r: string, id: string) => [reply(`ok-${id}`, id)]);
      projection.invalidate(room, 'push-recovery');
      projection.summaryReplies(room, entries, false);
      await projection.settled();
      expect(projection.summaryReplies(room, entries, false).get(entries[0]!.rootId)?.[0]?.id).toBe(`ok-${entries[0]!.rootId}`);
      projection.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression (0.1.157): previews must accept explicit raw snapshot completeness so a 100-message
  // server window shortened by hidden notices still fetches missing preview replies.
  it('fetches fallback previews when caller signals raw snapshot was not short despite filtered length < 100', async () => {
    const io = makeIo();
    const projection = createThreadProjection(io);
    const root = message({ id: rootA, replyCount: 2 });
    const olderReplies = [reply('r2', rootA), reply('r1', rootA)];
    const filteredSnapshot = Array.from({ length: 98 }, (_, i) => message({ id: `shown-${i}` }));
    io.threadPage.mockResolvedValue(olderReplies);

    projection.previews(room, [root], filteredSnapshot, false);
    await projection.settled();
    expect(io.threadPage).toHaveBeenCalledTimes(1);
    expect(projection.previews(room, [root], filteredSnapshot, false).get(rootA)?.replies.map(r => r.id)).toEqual(['r1', 'r2']);
  });
});
