import { describe, expect, it, vi } from 'vitest';
import { createCompanionTranscriptCache, createRoomScanFailureReporter, ROOM_HISTORY_MAX_PAGES, readAllRoomMessages, readCompanionRoomHistory, readRecentRoomMessages, searchCompanionRooms, transcriptPageOf } from '../room.js';
import type { CompanionTranscriptMessage } from '../../../shared/companionCloud.js';
import { deliverDirectRoomMessage } from '../directRoom.js';
import { fakeApi } from './fakes.js';

const message = (seq: number, createdAt: number, author = 'human') => ({
  id: `m${seq}`, seq: String(seq), authorId: author, createdAt: new Date(createdAt).toISOString(), content: [{ type: 'text', text: `t${seq}` }],
});

it('delivers image-only private room input to the canonical session after validating its owner and lease', async () => {
  const content = [{ type: 'media', mediaId: 'image-id', caption: 'receipt.png' }];
  const photo = { id: 'image-id', category: 'image' as const, name: 'receipt.png', mimeType: 'image/png', size: 123, path: null, url: 'cindy-media://test' };
  const { api } = fakeApi(() => ({ id: 'source', authorId: 'human', content }));
  const prepareAttachments = vi.fn(async () => ({ attachments: [photo] }));
  const deliver = vi.fn(async () => ({ ok: true as const }));
  const input = { api, prepareAttachments, deliver, humanActorId: 'human', botId: 'bot', roomId: 'room', executionId: 'execution', sourceMessageId: 'source' };
  await expect(deliverDirectRoomMessage({ ...input, humanActorId: 'another' })).rejects.toThrow('INVALID_EXECUTION_TRIGGER');
  expect(prepareAttachments).not.toHaveBeenCalled();
  await expect(deliverDirectRoomMessage({ ...input, beforeDeliver: async () => { throw new Error('STALE_EXECUTOR'); } })).rejects.toThrow('STALE_EXECUTOR');
  expect(deliver).not.toHaveBeenCalled();
  await deliverDirectRoomMessage(input);
  expect(prepareAttachments).toHaveBeenCalledWith(content);
  expect(deliver).toHaveBeenCalledExactlyOnceWith('bot', '[附件: receipt.png]', 'chat-direct:execution:source', [photo]);
});

describe('reading the whole room', () => {
  it('pages through every message and orders by message time, not arrival', async () => {
    const room = [...Array.from({ length: 100 }, (_, i) => message(i + 1, 10_000 + i)),
      ...Array.from({ length: 100 }, (_, i) => message(i + 101, 1_000 + i, 'bot'))];
    const { api } = fakeApi((route) => {
      const before = /before=(\d+)/.exec(route)?.[1];
      const older = room.filter(m => !before || BigInt(m.seq) < BigInt(before)).reverse();
      return older.slice(0, 100);
    });
    const all = await readAllRoomMessages(api, 'room', 'bot');
    expect(all).toHaveLength(200);
    expect(all[0]!.text).toBe('t101');
    expect(all.at(-1)!.text).toBe('t100');
    expect(all[0]!.role).toBe('assistant');
  });
});

describe('reading the whole room for a take-over or a merge', () => {
  const pages = (count: number) => fakeApi((route) => {
    const before = Number(/before=(\d+)/.exec(route)?.[1] ?? count * 100 + 1);
    const top = before - 1;
    if (top < 1) return [];
    return Array.from({ length: Math.min(100, top) }, (_, i) => message(top - i, top - i));
  });

  it('reads past the view limit to the first message instead of stopping part way', async () => {
    const { api } = pages(ROOM_HISTORY_MAX_PAGES + 2);
    expect(await readAllRoomMessages(api, 'room', 'bot')).toHaveLength(ROOM_HISTORY_MAX_PAGES * 100);
    expect(await readAllRoomMessages(api, 'room', 'bot', { complete: true })).toHaveLength((ROOM_HISTORY_MAX_PAGES + 2) * 100);
  });

  it('fails instead of reading forever when the cursor does not move', async () => {
    const stuck = Array.from({ length: 100 }, (_, i) => message(500 - i, 500 - i));
    const { api } = fakeApi(() => stuck);
    await expect(readAllRoomMessages(api, 'room', 'bot', { complete: true })).rejects.toThrow('ROOM_HISTORY_STALLED');
  });
});

describe('transcript pages', () => {
  const at = (createdAt: number, n: number): CompanionTranscriptMessage => ({ id: `x${n}`, seq: String(n), role: 'user', text: `${n}`, createdAt });

  it.each([true, false])('older pages use the latest initiated completed scan (older finishes first: %s)', async olderFirst => {
    const cache = createCompanionTranscriptCache();
    const older = Promise.withResolvers<CompanionTranscriptMessage[]>();
    const newer = Promise.withResolvers<CompanionTranscriptMessage[]>();
    const first = cache.read('room', undefined, () => older.promise);
    const second = cache.read('room', undefined, () => newer.promise);
    if (olderFirst) { older.resolve([at(1, 1)]); await first; }
    newer.resolve([at(2, 2)]);
    await second;
    older.resolve([at(1, 1)]);
    await first;
    const load = vi.fn(async () => []);
    const authorize = vi.fn(async () => undefined);
    expect((await cache.read('room', '3', load, authorize)).messages.map(item => item.text)).toEqual(['2']);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
  });

  it('does not repopulate an invalidated room from its old in-flight scan', async () => {
    const cache = createCompanionTranscriptCache();
    const scan = Promise.withResolvers<CompanionTranscriptMessage[]>();
    const pending = cache.read('room', undefined, () => scan.promise);
    cache.invalidate('room');
    scan.resolve([at(1, 1)]);
    await pending;
    const load = vi.fn(async () => [at(2, 2)]);
    expect((await cache.read('room', '3', load)).messages.map(item => item.text)).toEqual(['2']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('returns the latest page and a cursor for older messages, keeping equal times together', () => {
    const messages = Array.from({ length: 102 }, (_, i) => at(i === 2 ? 1 : i, i));
    const first = transcriptPageOf(messages);
    expect(first.messages).toHaveLength(101);
    expect(first.messages[0]!.text).toBe('1');
    expect(first.nextBefore).toBe('1');
    expect(transcriptPageOf(messages, 1).messages.map(m => m.text)).toEqual(['0']);
    const short = transcriptPageOf(Array.from({ length: 150 }, (_, i) => at(i + 1, i + 1)));
    expect(short.messages).toHaveLength(100);
    expect(short.nextBefore).toBe('51');
    expect(transcriptPageOf(Array.from({ length: 150 }, (_, i) => at(i + 1, i + 1)), 51).messages.map(m => m.text).at(-1)).toBe('50');
  });
});

describe('searching companion rooms', () => {
  const roomRow = (id: string, createdAt: number, over = {}) => ({ id, seq: id, authorId: 'actor-a', createdAt: new Date(createdAt).toISOString(), content: [{ type: 'text', text: `about ${id}` }], ...over });
  const companion = (id: string, room = async () => `room-${id}`) => ({ id: `actor-${id}`, externalId: `bot_${id}`, name: id, room });

  it('merges rooms newest first, leaves out what is not conversation, and names the room it could not read', async () => {
    const { api, calls } = fakeApi((route) => {
      if (route.startsWith('/conversations/room-a/')) return [roomRow('old', 1_000), roomRow('gone', 5_000, { deleted: true })];
      if (route.startsWith('/conversations/room-b/')) return [roomRow('new', 3_000, { authorId: 'human' })];
      throw new Error('FORBIDDEN');
    });
    const result = await searchCompanionRooms(api, [companion('a'), companion('b'), companion('c')], 'x'.repeat(300));
    expect(calls[0]?.route).toContain(`q=${'x'.repeat(200)}&limit=50`);
    expect(result.hits.map(hit => [hit.messageId, hit.teammateId, hit.role])).toEqual([['new', 'bot_b', 'user'], ['old', 'bot_a', 'assistant']]);
    expect(result.failed).toEqual([{ teammateId: 'bot_c', teammateName: 'c', code: 'FORBIDDEN' }]);
  });

  it('does not let a stuck room hold the others up', async () => {
    const { api } = fakeApi((route) => (route.includes('room-a') ? [roomRow('m', 1_000)] : []));
    const stuck = companion('b', () => new Promise<string>(() => {}));
    const result = await searchCompanionRooms(api, [companion('a'), stuck], 'q', {}, { timeoutMs: 5 });
    expect(result.hits).toHaveLength(1);
    expect(result.failed).toEqual([{ teammateId: 'bot_b', teammateName: 'b', code: 'TIMEOUT' }]);
  });

  it('finds the newest match even when older history, uploaded later, arrives first', async () => {
    const backfilled = Array.from({ length: 50 }, (_, index) => roomRow(String(100 - index), 1_000 + index));
    const { api } = fakeApi((route) => (route.includes('before=') ? [roomRow('newest', 9_000_000)] : backfilled));
    const found = await searchCompanionRooms(api, [companion('a')], 'q');
    expect(found.hits[0]?.messageId).toBe('newest');
    expect(found.incomplete).toBe(false);
  });

  it('reads past newer matches to find older ones that pass the filter, and says when it stopped early', async () => {
    const page = (start: number, authorId: string) => Array.from({ length: 50 }, (_, index) =>
      roomRow(String(start - index), 1_000_000 + start - index, { authorId }));
    const routes: string[] = [];
    const { api } = fakeApi((route) => {
      routes.push(route);
      return route.includes('before=') ? [roomRow('1', 1_000, { authorId: 'human' })] : page(100, 'actor-a');
    });
    const found = await searchCompanionRooms(api, [companion('a')], 'q', { roles: ['user'] });
    expect(routes[1]).toContain('before=51');
    expect(found.hits.map(hit => hit.messageId)).toEqual(['1']);
    expect(found.incomplete).toBe(false);

    const endless = fakeApi(() => page(100, 'actor-a'));
    const stopped = await searchCompanionRooms(endless.api, [companion('a')], 'q', { roles: ['user'] });
    expect(stopped).toMatchObject({ hits: [], failed: [], incomplete: true });
    expect(endless.calls).toHaveLength(10);
  });
});

describe('reading companion room history for history tools', () => {
  const companion = (id: string, room = async () => `room-${id}`) => ({ id: `actor-${id}`, externalId: `bot_${id}`, name: id, room });

  it('reads pages ordered by message time and marks incomplete when hitting maxPages', async () => {
    const rows = Array.from({ length: 250 }, (_, index) => message(index + 1, 10_000 + index, index % 2 === 0 ? 'human' : 'actor-a'));
    const { api } = fakeApi((route) => {
      const before = /before=(\d+)/.exec(route)?.[1];
      const older = rows.filter((m) => !before || BigInt(m.seq) < BigInt(before)).reverse();
      return older.slice(0, 100);
    });

    const full = await readCompanionRoomHistory(api, companion('a'), { maxPages: 5 });
    expect(full.failed).toBeNull();
    expect(full).toMatchObject({ snapshotBefore: '251' });
    expect(full.incomplete).toBe(false);
    expect(full.messages).toHaveLength(250);
    expect(full.messages[0]?.createdAt).toBe(10_000);
    expect(full.messages.at(-1)?.createdAt).toBe(10_249);

    const capped = await readCompanionRoomHistory(api, companion('a'), { maxPages: 2 });
    expect(capped.failed).toBeNull();
    expect(capped.incomplete).toBe(true);
    expect(capped.messages).toHaveLength(200);
  });

  it('replays a capped room window below its original highest sequence after newer rows arrive', async () => {
    const rows = Array.from({ length: 101 }, (_, index) => message(index + 1, 10_000 + index));
    rows.push({ ...message(102, 9_000), content: [] });
    const { api, calls } = fakeApi(route => {
      const before = /before=(\d+)/.exec(route)?.[1];
      return rows.filter(row => !before || BigInt(row.seq) < BigInt(before)).slice(-100).reverse();
    });
    const first = await readCompanionRoomHistory(api, companion('a'), { maxPages: 1 });
    expect(first).toMatchObject({ failed: null, incomplete: true, snapshotBefore: '103' });
    expect(first.messages).toHaveLength(99);
    if (first.failed) throw new Error('Expected the first room window');

    rows.push(message(103, 8_000));
    const replay = await readCompanionRoomHistory(api, companion('a'), { maxPages: 1, before: first.snapshotBefore });
    expect(replay).toEqual(first);
    expect(calls[1]?.route).toContain('before=103');
  });

  it('reports timeout and API failures without throwing', async () => {
    const { api } = fakeApi(() => {
      throw new Error('FORBIDDEN');
    });
    const denied = await readCompanionRoomHistory(api, companion('a'));
    expect(denied).toEqual({
      messages: [],
      incomplete: false,
      failed: { teammateId: 'bot_a', teammateName: 'a', code: 'FORBIDDEN' },
    });

    const slow = companion('b', () => new Promise<string>(() => {}));
    const timedOut = await readCompanionRoomHistory(api, slow, { timeoutMs: 5 });
    expect(timedOut).toEqual({
      messages: [],
      incomplete: false,
      failed: { teammateId: 'bot_b', teammateName: 'b', code: 'TIMEOUT' },
    });
  });

  it('fails cleanly when the server repeats the same cursor instead of looping forever', async () => {
    const stuck = Array.from({ length: 100 }, (_, i) => message(500 - i, 500 - i));
    const { api } = fakeApi(() => stuck);
    const result = await readCompanionRoomHistory(api, companion('a'), { maxPages: 5 });
    expect(result).toEqual({
      messages: [],
      incomplete: false,
      failed: { teammateId: 'bot_a', teammateName: 'a', code: 'ROOM_HISTORY_STALLED' },
    });
  });

  it('warns once per throttle window for locally generated scan failures', async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.fn();
      const reportFailure = createRoomScanFailureReporter({ warn });
      const options = { timeoutMs: 5, reportFailure };
      const apiFailure = fakeApi(() => { throw new Error('TIMEOUT'); });
      await readCompanionRoomHistory(apiFailure.api, companion('api'), options);
      expect(warn).not.toHaveBeenCalled();

      const repeated = fakeApi(() => Array.from({ length: 100 }, (_, index) => message(100 - index, index)));
      await readCompanionRoomHistory(repeated.api, companion('stalled'), options);
      await readCompanionRoomHistory(repeated.api, companion('stalled'), options);
      expect(warn).toHaveBeenCalledExactlyOnceWith('Companion room scan failed', { operation: 'read', code: 'ROOM_HISTORY_STALLED' });

      const slow = companion('slow', () => new Promise<string>(() => {}));
      const scans = [
        readCompanionRoomHistory(repeated.api, slow, options),
        readCompanionRoomHistory(repeated.api, slow, options),
        searchCompanionRooms(repeated.api, [slow], 'q', {}, options),
      ];
      await vi.advanceTimersByTimeAsync(5);
      await Promise.all(scans);
      expect(warn.mock.calls).toEqual([
        ['Companion room scan failed', { operation: 'read', code: 'ROOM_HISTORY_STALLED' }],
        ['Companion room scan failed', { operation: 'read', code: 'TIMEOUT' }],
        ['Companion room scan failed', { operation: 'search', code: 'TIMEOUT' }],
      ]);

      await vi.advanceTimersByTimeAsync(60_000);
      await readCompanionRoomHistory(repeated.api, companion('stalled'), options);
      expect(warn).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('readRecentRoomMessages', () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const now = 1_800_000_000_000;

  it('stops once hot-window count and age cutoffs are both met', async () => {
    const rows = Array.from({ length: 600 }, (_, i) => {
      const seq = 600 - i;
      const ageDays = i < 150 ? 5 : 40 + i;
      return message(seq, now - ageDays * dayMs);
    });
    const { api, calls } = fakeApi((route) => {
      const before = /before=(\d+)/.exec(route)?.[1];
      return rows.filter(row => !before || BigInt(row.seq) < BigInt(before)).slice(0, 100);
    });
    const result = await readRecentRoomMessages(api, 'room', 'bot', {
      maxMessages: 300,
      minCreatedAt: now - 30 * dayMs,
      maxPages: 10,
    });
    expect(calls).toHaveLength(3);
    expect(result.hasMoreOlder).toBe(true);
    expect(result.messages).toHaveLength(300);
    expect(result.messages[0]!.seq).toBe('301');
    expect(result.messages.at(-1)!.seq).toBe('600');
  });

  it('respects maxPages even when all messages are within minCreatedAt and reports complete rooms accurately', async () => {
    const dense = Array.from({ length: 500 }, (_, i) => message(500 - i, now - i * 1000));
    const { api: denseApi, calls: denseCalls } = fakeApi((route) => {
      const before = /before=(\d+)/.exec(route)?.[1];
      return dense.filter(row => !before || BigInt(row.seq) < BigInt(before)).slice(0, 100);
    });
    const capped = await readRecentRoomMessages(denseApi, 'room', 'bot', {
      maxMessages: 300,
      minCreatedAt: now - 30 * dayMs,
      maxPages: 2,
    });
    expect(denseCalls).toHaveLength(2);
    expect(capped.hasMoreOlder).toBe(true);
    expect(capped.messages).toHaveLength(200);

    const small = Array.from({ length: 40 }, (_, i) => message(40 - i, now - 90 * dayMs - i * 1000));
    const { api: smallApi } = fakeApi(() => small);
    const complete = await readRecentRoomMessages(smallApi, 'room', 'bot', {
      maxMessages: 300,
      minCreatedAt: now - 30 * dayMs,
      maxPages: 10,
    });
    expect(complete.hasMoreOlder).toBe(false);
    expect(complete.messages).toHaveLength(40);
  });

  it('stops after crossing sinceCreatedAt in incremental mode and filters out older rows', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => message(250 - i, now - i * 60_000));
    const { api, calls } = fakeApi((route) => {
      const before = /before=(\d+)/.exec(route)?.[1];
      return rows.filter(row => !before || BigInt(row.seq) < BigInt(before)).slice(0, 100);
    });
    const result = await readRecentRoomMessages(api, 'room', 'bot', {
      maxMessages: 200,
      sinceCreatedAt: now - 5 * 60_000,
      maxPages: 5,
    });
    expect(calls).toHaveLength(1);
    expect(result.hasMoreOlder).toBe(true);
    expect(result.messages.map(m => m.seq)).toEqual(['245', '246', '247', '248', '249', '250']);
  });
});
