import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  root: '',
  gates: { rename: null as Promise<void> | null, rm: null as Promise<void> | null },
  order: [] as string[],
}));

vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, 'owner', ...parts),
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const indexFile = (target: unknown) => typeof target === 'string' && target.startsWith(state.root) && target.endsWith('.json');
  return {
    ...actual,
    async rename(from: string, to: string) {
      if (!indexFile(to)) return actual.rename(from, to);
      state.order.push('renaming');
      await state.gates.rename;
      await actual.rename(from, to);
      state.order.push('renamed');
    },
    async rm(target: string, options?: Parameters<typeof actual.rm>[1]) {
      if (!indexFile(target)) return actual.rm(target, options);
      state.order.push('removing');
      await state.gates.rm;
      await actual.rm(target, options);
      state.order.push('removed');
    },
  };
});

import { createChatThreadIndexCache, THREAD_INDEX_CACHE_VERSION, type CachedRoomThreadIndex } from '../chatThreadIndexCache.js';

const room = 'room-fixture';
const root = 'thread-root-fixture';

function index(topic: string): CachedRoomThreadIndex {
  return {
    version: THREAD_INDEX_CACHE_VERSION, roomId: room, cursor: '7', backfillComplete: true,
    entries: { [root]: {
      summary: { rootId: root, rootAuthorName: 'Alice', rootAuthorBotId: 'alice', rootText: topic, rootCreatedAt: 1,
        replyCount: 1, unread: { count: 0, mentioned: false }, following: true, participated: true, lastReply: null },
      hydratedReplyCount: 1, rootResolved: true, latestSeq: '7',
    } },
  };
}

const open = () => createChatThreadIndexCache('https://chat.example', () => 'actor-fixture', () => true);
const onDisk = () => {
  const dir = path.join(state.root, 'owner', 'chat-thread-index');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(actor => readdirSync(path.join(dir, actor))
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(path.join(dir, actor, name), 'utf8')).entries[root].summary.rootText as string));
};

function gate(kind: 'rename' | 'rm') {
  const held = Promise.withResolvers<void>();
  state.gates[kind] = held.promise;
  return () => { state.gates[kind] = null; held.resolve(); };
}

async function until(done: () => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(label + ': ' + JSON.stringify(state.order));
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  state.root = mkdtempSync(path.join(tmpdir(), 'cindy-thread-index-order-'));
  state.order = [];
  state.gates = { rename: null, rm: null };
});
afterEach(() => rmSync(state.root, { recursive: true, force: true }));

describe('topic index file order', () => {
  it('a cleanup from the same cache waits for its own write already on the way to disk', async () => {
    const cache = open();
    const release = gate('rename');
    cache.save(room, index('original'));
    const writing = cache.flush();
    await until(() => state.order.includes('renaming'), 'the write reaches the rename');
    cache.forget(room);
    release();
    await writing;
    await cache.flush();
    expect(state.order).toEqual(['renaming', 'renamed', 'removing', 'removed']);
    expect(onDisk()).toEqual([]);
    expect(await open().load(room)).toBeNull();
  });

  it('a cleanup from a newer cache waits for a write the retired cache already submitted', async () => {
    const retired = open();
    const release = gate('rename');
    retired.save(room, index('original'));
    const writing = retired.flush();
    await until(() => state.order.includes('renaming'), 'the write reaches the rename');
    retired.dispose();
    const next = open();
    next.forget(room);
    const reopened = open().load(room);
    expect(state.order).toEqual(['renaming']);
    release();
    await writing;
    await next.flush();
    expect(state.order).toEqual(['renaming', 'renamed', 'removing', 'removed']);
    expect(onDisk()).toEqual([]);
    expect(await reopened).toBeNull();
    expect(await open().load(room)).toBeNull();
  });

  it('a late cleanup never removes the next legitimate write, even from another cache', async () => {
    const first = open();
    first.save(room, index('original'));
    await first.flush();
    expect(onDisk()).toEqual(['original']);
    const release = gate('rm');
    first.forget(room);
    await until(() => state.order.includes('removing'), 'the cleanup reaches the delete');
    first.dispose();
    const next = open();
    next.save(room, index('rejoined'));
    const writing = next.flush();
    // real-wait: give a write that skipped the queue time to reach the disk while the cleanup is still held
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(state.order).toEqual(['renaming', 'renamed', 'removing']);
    release();
    await Promise.all([writing, first.flush()]);
    expect(state.order).toEqual(['renaming', 'renamed', 'removing', 'removed', 'renaming', 'renamed']);
    expect(onDisk()).toEqual(['rejoined']);
    expect((await open().load(room))?.entries[root]?.summary.rootText).toBe('rejoined');
  });

  it('an earlier write, the cleanup and a newer write land in the order they were requested', async () => {
    const retired = open();
    const release = gate('rename');
    retired.save(room, index('original'));
    const first = retired.flush();
    await until(() => state.order.includes('renaming'), 'the first write reaches the rename');
    retired.dispose();
    const next = open();
    next.forget(room);
    next.save(room, index('rejoined'));
    const second = next.flush();
    release();
    await Promise.all([first, second]);
    expect(state.order).toEqual(['renaming', 'renamed', 'removing', 'removed', 'renaming', 'renamed']);
    expect(onDisk()).toEqual(['rejoined']);
  });

  it('a cache reopened while an earlier write is landing reads what that write leaves on disk', async () => {
    const retired = open();
    const release = gate('rename');
    retired.save(room, index('original'));
    const writing = retired.flush();
    await until(() => state.order.includes('renaming'), 'the write reaches the rename');
    retired.dispose();
    const reopened = open().load(room);
    release();
    await writing;
    expect((await reopened)?.entries[root]?.summary.rootText).toBe('original');
  });

  it('a write whose cache lost write rights while it waited behind a cleanup never reaches the disk', async () => {
    let allowed = true;
    const cache = open();
    const release = gate('rm');
    const before = open();
    before.save(room, index('original'));
    await before.flush();
    before.forget(room);
    await until(() => state.order.includes('removing'), 'the cleanup reaches the delete');
    cache.save(room, index('revoked'), () => allowed);
    const writing = cache.flush();
    allowed = false;
    release();
    await Promise.all([writing, before.flush()]);
    expect(onDisk()).toEqual([]);
    expect(state.order).toEqual(['renaming', 'renamed', 'removing', 'removed']);
  });
});
