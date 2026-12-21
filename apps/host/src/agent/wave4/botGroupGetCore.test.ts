import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotGroupDetail } from '@cindy/maker-shared/botGroupChat';
import { ChatResponseError } from '../../../../desktop/src/main/maker-ipc/chatServerErrors.ts';
import {
  createBotGroupGetCore, createBotGroupLiveState, type BotGroupDisplayHistory, type BotGroupGetAccess, type BotGroupGetPorts,
} from './botGroupGetCore.ts';

const room = 'room-1';
const group = (id = room, extra: Partial<BotGroupDetail> = {}) => ({ id, name: 'Room', messages: [], ...extra }) as unknown as BotGroupDetail;

function history(saved: Record<string, BotGroupDetail> = {}, deferred = false) {
  const calls = { saves: [] as Array<{ room: string; canCommit: () => boolean }>, forgets: [] as string[] };
  const value: BotGroupDisplayHistory = {
    canDisplay: id => id in saved,
    read: id => saved[id] ?? null,
    save(id, detail, canCommit) { calls.saves.push({ room: id, canCommit }); if (!deferred) saved[id] = detail; },
    forget(id) { calls.forgets.push(id); delete saved[id]; },
  };
  return { value, calls };
}

function access(init: { readable: boolean; writable: boolean; retained?: boolean } = { readable: true, writable: true }) {
  const state = { retained: true, ...init };
  const value: BotGroupGetAccess & { state: typeof state; reads: number } = {
    state, reads: 0,
    read() {
      value.reads++;
      if (!state.readable) throw new Error('CHAT_AUTHORITY_CHANGED');
    },
    canWrite: () => state.writable,
    retainWrite: () => () => state.writable && state.retained,
  };
  return value;
}

const joined = (detail: BotGroupDetail) => ({ group: detail, joined: true });

function ports(overrides: Partial<BotGroupGetPorts> = {}) {
  const store = history();
  const live = createBotGroupLiveState();
  const calls = { cloud: [] as unknown[], local: [] as string[] };
  const value: BotGroupGetPorts = {
    hasLocalGroup: id => { calls.local.push(id); return false; },
    isHidden: () => false,
    async readCloud(id, options) { calls.cloud.push([id, options]); return joined(group(id)); },
    history: () => store.value,
    live: () => live,
    ...overrides,
  };
  return { value, store, calls, live };
}

test('rejects malformed rooms and options before touching any room source', async () => {
  const p = ports({ hasLocalGroup: () => assert.fail('local lookup') });
  const get = createBotGroupGetCore(p.value);
  for (const [id, options] of [['', {}], [42, {}], [room, { limit: 0 }], [room, { beforeSequence: -1 }],
    [room, { afterSequence: 'x' }], [room, { conversationKind: 'group' }], [room, { cacheOnly: 'yes' }]] as const) {
    assert.deepEqual(await get(id, options, access()), { ok: false, errorCode: 'INVALID_PARAMS', message: 'INVALID_PARAMS' });
  }
  assert.equal(p.calls.cloud.length, 0);
});

test('cloud rooms are read live even when this device keeps a row for them', async () => {
  const p = ports({ hasLocalGroup: () => assert.fail('a successful cloud read never consults the local database') });
  const result = await createBotGroupGetCore(p.value)(room, { limit: 20 }, access());
  assert.deepEqual(result, { ok: true, group: group() });
  assert.deepEqual(p.calls.cloud, [[room, { limit: 20 }]]);
});

test('a device-only room the server does not know stays retryable and keeps its cache', async () => {
  for (const failure of [new ChatResponseError('CONVERSATION_NOT_FOUND', 404), new Error('AUTH_REQUIRED')]) {
    const store = history({ [room]: group() });
    const p = ports({ hasLocalGroup: async () => true, readCloud: async () => { throw failure; } });
    p.value.history = () => store.value;
    const result = await createBotGroupGetCore(p.value)(room, {}, access());
    assert.equal(!result.ok && result.errorCode, 'HOST_NOT_READY');
    assert.deepEqual(store.calls.forgets, []);
  }
  const unknown = ports({ hasLocalGroup: async () => { throw new Error('SQLITE_BUSY'); }, readCloud: async () => { throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404); } });
  const result = await createBotGroupGetCore(unknown.value)(room, {}, access());
  assert.equal(!result.ok && result.errorCode, 'HOST_NOT_READY', 'an unreadable local database is not proof the room is gone');
  const cached = ports({ hasLocalGroup: () => assert.fail('cacheOnly never consults the local database') });
  const miss = await createBotGroupGetCore(cached.value)(room, { cacheOnly: true }, access());
  assert.equal(!miss.ok && miss.errorCode, 'NOT_FOUND', 'cacheOnly answers from the display cache alone, as the desktop does');
  assert.equal(cached.calls.cloud.length, 0);
});

test('direct conversations use the same authorized live read, paging and display cache', async () => {
  const direct = group(room, { conversationKind: 'direct' });
  const p = ports();
  p.value.readCloud = async (id, options) => { p.calls.cloud.push([id, options]); return joined(direct); };
  const get = createBotGroupGetCore(p.value);
  const result = await get(room, { conversationKind: 'direct' }, access());
  assert.deepEqual(result, { ok: true, group: direct });
  await get(room, { conversationKind: 'direct', beforeSequence: 10, limit: 20 }, access());
  assert.deepEqual(p.calls.cloud, [[room, { conversationKind: 'direct' }], [room, { conversationKind: 'direct', beforeSequence: 10, limit: 20 }]]);
  assert.equal(p.store.calls.saves.length, 1, 'only the latest direct page is kept for display');
  p.value.history = () => history().value;
  assert.deepEqual(await get(room, { conversationKind: 'direct', cacheOnly: true }, access()), { ok: true, group: direct });
  const asGroup = await get(room, { cacheOnly: true }, access());
  assert.equal(!asGroup.ok && asGroup.errorCode, 'NOT_FOUND', 'a direct page is never shown for a group request');
  const groupStore = history({ [room]: group() });
  p.value.history = () => groupStore.value;
  const fresh = createBotGroupGetCore({ ...p.value, live: () => createBotGroupLiveState() });
  const asDirect = await fresh(room, { conversationKind: 'direct', cacheOnly: true }, access());
  assert.equal(!asDirect.ok && asDirect.errorCode, 'NOT_FOUND', 'a cached group page is never shown for a direct request');
  assert.equal(p.calls.cloud.length, 2);
});

test('hidden rooms are refused before the live read; only a writable live read retires the cache', async () => {
  const p = ports({ isHidden: () => true });
  const store = history({ [room]: group() });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const cached = await get(room, { cacheOnly: true }, access());
  assert.equal(!cached.ok && cached.errorCode, 'NOT_FOUND');
  assert.deepEqual(store.calls.forgets, [], 'a cache-only read never deletes the cache');
  const viewer = await get(room, {}, access({ readable: true, writable: false }));
  assert.equal(!viewer.ok && viewer.errorCode, 'NOT_FOUND');
  assert.deepEqual(store.calls.forgets, []);
  const result = await get(room, {}, access());
  assert.equal(!result.ok && result.errorCode, 'NOT_FOUND');
  assert.equal(p.calls.cloud.length, 0);
  assert.deepEqual(p.calls.local, [], 'a hidden room is never reclassified as device-only');
  assert.deepEqual(store.calls.forgets, [room]);
});

test('cacheOnly reads the display cache only and never reaches the chat server', async () => {
  const saved = group(room, { name: 'Saved' });
  const p = ports();
  const store = history({ [room]: saved });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  assert.deepEqual(await get(room, { cacheOnly: true }, access({ readable: true, writable: false })), { ok: true, group: saved });
  const missing = await get('room-2', { cacheOnly: true }, access());
  assert.equal(!missing.ok && missing.errorCode, 'NOT_FOUND');
  p.value.history = () => null;
  const noCache = await get(room, { cacheOnly: true }, access());
  assert.equal(!noCache.ok && noCache.errorCode, 'NOT_FOUND');
  assert.equal(p.calls.cloud.length, 0);
  assert.deepEqual(store.calls, { saves: [], forgets: [] });
});

test('only a writable latest page is saved, and the delayed save rechecks write access', async () => {
  const p = ports();
  const get = createBotGroupGetCore(p.value);
  const caller = access();
  assert.deepEqual(await get(room, { limit: 50, sourceMessageIds: ['m1'] }, caller), { ok: true, group: group() });
  assert.deepEqual(p.calls.cloud, [[room, { limit: 50, sourceMessageIds: ['m1'] }]]);
  assert.equal(p.store.calls.saves.length, 1);
  const [{ canCommit }] = p.store.calls.saves;
  assert.equal(canCommit(), true);
  caller.state.writable = false;
  assert.equal(canCommit(), false, 'a hold or read-only handover after the read blocks the queued write');
  caller.state.writable = true;
  caller.state.readable = false;
  assert.equal(canCommit(), true, 'the finished reply does not cancel the original writer\'s queued save');
  caller.state.retained = false;
  assert.equal(canCommit(), false, 'a closed or switched document blocks the queued write');

  await get(room, { beforeSequence: 30 }, access());
  await get(room, { afterSequence: '40' }, access());
  p.value.readCloud = async id => joined(group(id, { metadataRetryAt: 5 }));
  await get(room, {}, access());
  assert.equal(p.store.calls.saves.length, 1, 'older pages, newer deltas and incomplete metadata are never cached');
});

test('read-only documents receive the live group without writing or retiring the cache', async () => {
  const p = ports();
  const store = history({ [room]: group(room, { name: 'Saved' }) });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const viewer = access({ readable: true, writable: false });
  assert.deepEqual(await get(room, {}, viewer), { ok: true, group: group() });
  p.value.readCloud = async () => { throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404); };
  const missing = await get(room, {}, viewer);
  assert.equal(!missing.ok && missing.errorCode, 'NOT_FOUND');
  assert.deepEqual(store.calls, { saves: [], forgets: [] });
});

test('asking for the wrong conversation kind is not a departure', async () => {
  const p = ports({ hasLocalGroup: () => assert.fail('the server knows this room'), readCloud: async () => { throw new Error('NOT_A_GROUP'); } });
  const store = history({ [room]: group(room, { name: 'Disk' }) });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const wrong = await get(room, { conversationKind: 'direct' }, access());
  assert.equal(!wrong.ok && wrong.errorCode, 'NOT_FOUND');
  const cached = await get(room, { cacheOnly: true }, access());
  assert.equal(cached.ok && cached.group.name, 'Disk');
  assert.deepEqual(store.calls, { saves: [], forgets: [] });
});

test('cacheOnly prefers the newest live page over the disk cache', async () => {
  const p = ports();
  const store = history({ [room]: group(room, { name: 'Disk' }) }, true);
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  p.value.readCloud = async id => joined(group(id, { name: 'Viewer' }));
  await get(room, {}, access({ readable: true, writable: false }));
  const viewer = await get(room, { cacheOnly: true }, access());
  assert.equal(viewer.ok && viewer.group.name, 'Disk', 'a read-only window never replaces what other windows display');
  p.value.readCloud = async id => joined(group(id, { name: 'Live' }));
  await get(room, {}, access());
  const cached = await get(room, { cacheOnly: true }, access());
  assert.equal(cached.ok && cached.group.name, 'Live', 'the live page wins before the delayed disk write lands');
  p.value.readCloud = async id => joined(group(id, { name: 'Incomplete', metadataRetryAt: 9 }));
  await get(room, {}, access());
  await get(room, { beforeSequence: 3 }, access());
  const kept = await get(room, { cacheOnly: true }, access());
  assert.equal(kept.ok && kept.group.name, 'Live', 'incomplete or older pages keep the last complete one');
  assert.equal(store.calls.saves.length, 1);
});

test('a room the user left or was removed from never falls back to the old cache', async () => {
  for (const [label, leave] of [
    ['left', async () => ({ group: group(), joined: false })],
    ['removed', async () => { throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404); }],
    ['denied', async () => { throw new ChatResponseError('FORBIDDEN', 403); }],
  ] as const) {
    for (const writable of [true, false]) {
      const p = ports();
      const store = history({ [room]: group(room, { name: 'Old' }) });
      p.value.history = () => store.value;
      const get = createBotGroupGetCore(p.value);
      p.value.readCloud = leave;
      await get(room, {}, access({ readable: true, writable }));
      const cached = await get(room, { cacheOnly: true }, access());
      assert.equal(!cached.ok && cached.errorCode, 'NOT_FOUND', `${label}, writable=${writable}`);
      assert.deepEqual(store.calls.forgets, writable ? [room] : [], 'only a writable reader deletes the disk copy');
      p.value.readCloud = async id => joined(group(id, { name: 'Rejoined' }));
      await get(room, {}, access());
      const back = await get(room, { cacheOnly: true }, access());
      assert.equal(back.ok && back.group.name, 'Rejoined');
    }
  }
});

test('two reads of the same room each check their own caller, and the older answer cannot overwrite the newer', async () => {
  const p = ports();
  const store = history({ [room]: group(room, { name: 'Disk' }) });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const gates: Array<(value: { group: BotGroupDetail; joined: boolean }) => void> = [];
  p.value.readCloud = () => new Promise(resolve => gates.push(resolve));
  const first = access();
  const second = access();
  const older = get(room, {}, first);
  const newer = get(room, {}, second);
  await new Promise(resolve => setImmediate(resolve));
  gates[1]!(joined(group(room, { name: 'Newer' })));
  assert.equal((await newer).ok, true);
  gates[0]!({ group: group(room, { name: 'Stale' }), joined: false });
  assert.deepEqual(await older, { ok: true, group: group(room, { name: 'Stale' }) });
  const cached = await get(room, { cacheOnly: true }, access());
  assert.equal(cached.ok && cached.group.name, 'Newer');
  assert.deepEqual(store.calls.forgets, [], 'a stale departure does not retire the newer cache');
  assert.deepEqual(store.calls.saves.map(save => save.room), [room]);
  assert.ok(first.reads > 1 && second.reads > 1);

  const closing = access();
  const open = access();
  gates.length = 0;
  const lost = get(room, {}, closing);
  const kept = get(room, {}, open);
  await new Promise(resolve => setImmediate(resolve));
  closing.state.readable = false;
  gates[0]!(joined(group(room, { name: 'Closed window' })));
  gates[1]!(joined(group(room, { name: 'Open window' })));
  await assert.rejects(lost, /CHAT_AUTHORITY_CHANGED/);
  assert.deepEqual(await kept, { ok: true, group: group(room, { name: 'Open window' }) });
});

test('a failed live read never changes what cacheOnly shows', async () => {
  const p = ports();
  const store = history({ [room]: group(room, { name: 'Disk' }) });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  for (const failure of [new ChatResponseError('RATE_LIMITED', 429), new ChatResponseError('UPSTREAM', 502), new Error('AUTH_REQUIRED'), new Error('HOLD_ADVANCED')]) {
    p.value.readCloud = async () => { throw failure; };
    const result = await get(room, {}, access());
    assert.notEqual(!result.ok && result.errorCode, 'NOT_FOUND', `${failure.message} is retryable, not a missing room`);
  }
  const cached = await get(room, { cacheOnly: true }, access());
  assert.equal(cached.ok && cached.group.name, 'Disk');
  assert.deepEqual(store.calls, { saves: [], forgets: [] });

  p.value.readCloud = async id => ({ group: group(id), joined: false });
  await get(room, {}, access({ readable: true, writable: false }));
  p.value.readCloud = async () => { throw new ChatResponseError('UPSTREAM', 502); };
  await get(room, {}, access());
  const stillGone = await get(room, { cacheOnly: true }, access());
  assert.equal(!stillGone.ok && stillGone.errorCode, 'NOT_FOUND', 'a failed retry does not undo a departure');
});

test('a missing or denied room retires the writable cache; owner, hold or sign-in churn is retryable', async () => {
  const p = ports({ readCloud: async () => { throw new ChatResponseError('FORBIDDEN', 403); } });
  const store = history({ [room]: group() });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const denied = await get(room, {}, access());
  assert.equal(!denied.ok && denied.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(store.calls.forgets, [room]);

  const again = history({ [room]: group() });
  p.value.history = () => again.value;
  for (const code of ['OWNER_CHANGED', 'HOLD_ADVANCED']) {
    p.value.readCloud = async () => { throw new Error(code); };
    const churn = await get(room, {}, access());
    assert.equal(!churn.ok && churn.errorCode, 'HOST_NOT_READY', `${code} must not tell the window the room is gone`);
  }
  assert.deepEqual(again.calls.forgets, []);
});

test('authority lost during the read rejects the call instead of answering or caching', async () => {
  const caller = access();
  const p = ports({
    async readCloud(id) { caller.state.readable = false; return joined(group(id)); },
  });
  await assert.rejects(createBotGroupGetCore(p.value)(room, {}, caller), /CHAT_AUTHORITY_CHANGED/);
  assert.deepEqual(p.store.calls, { saves: [], forgets: [] });

  const failing = access();
  const q = ports({ async readCloud() { failing.state.readable = false; throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404); } });
  await assert.rejects(createBotGroupGetCore(q.value)(room, {}, failing), /CHAT_AUTHORITY_CHANGED/);
  assert.deepEqual(q.store.calls.forgets, []);

  const closed = access({ readable: false, writable: true });
  await assert.rejects(createBotGroupGetCore(ports().value)(room, {}, closed), /CHAT_AUTHORITY_CHANGED/);
});

test('rate limits are reported with a retry deadline', async () => {
  const p = ports({ readCloud: async () => { throw new ChatResponseError('RATE_LIMITED', 429, 9_000); }, now: () => 1_000 });
  const result = await createBotGroupGetCore(p.value)(room, {}, access());
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.retryAt, 9_000);
  assert.deepEqual(p.store.calls.forgets, []);
});

test('a departure seen by a read-only caller survives any number of other rooms; losing track of departures disables the disk cache', async () => {
  const live = createBotGroupLiveState(4, 2);
  const store = history({ [room]: group(), other: group('other') });
  let gone = true;
  const p = ports({
    live: () => live,
    async readCloud(id) {
      if (id === room && gone) throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404);
      return joined(group(id));
    },
  });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const viewer = access({ readable: true, writable: false });
  assert.equal((await get(room, {}, viewer)).ok, false);
  for (let index = 0; index < 20; index++) assert.equal((await get(`peer-${index}`, {}, viewer)).ok, true);
  const hidden = await get(room, { cacheOnly: true }, viewer);
  assert.equal(!hidden.ok && hidden.errorCode, 'NOT_FOUND', 'capacity never revives a departed room');
  assert.equal((await get('other', { cacheOnly: true }, viewer)).ok, true, 'other rooms still use the disk cache');
  for (const id of ['gone-1', 'gone-2']) {
    p.value.readCloud = async () => { throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404); };
    assert.equal((await get(id, {}, viewer)).ok, false);
  }
  const overflowed = await get('other', { cacheOnly: true }, viewer);
  assert.equal(!overflowed.ok && overflowed.errorCode, 'NOT_FOUND', 'once a departure could be forgotten, no disk page is trusted');
  assert.equal((await get(room, { cacheOnly: true }, viewer)).ok, false);
  gone = false;
  p.value.readCloud = async id => joined(group(id));
  assert.equal((await get(room, {}, access())).ok, true);
  assert.equal((await get(room, { cacheOnly: true }, viewer)).ok, true, 'a fresh writable page is shown again');
  assert.deepEqual(store.calls.forgets, [room], 'the writable page retired the old cache first');
});

test('an older success that lands after a newer departure is not delivered, saved or shown', async () => {
  const live = createBotGroupLiveState();
  const store = history({ [room]: group() });
  let release!: (value: { group: BotGroupDetail; joined: boolean }) => void;
  let first = true;
  const p = ports({
    live: () => live,
    readCloud() {
      if (first) { first = false; return new Promise(resolve => { release = resolve; }); }
      return Promise.reject(new ChatResponseError('CONVERSATION_NOT_FOUND', 404));
    },
  });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  for (const caller of [access(), access({ readable: true, writable: false })]) {
    first = true;
    const older = get(room, {}, caller);
    const newer = await get(room, {}, caller);
    assert.equal(!newer.ok && newer.errorCode, 'NOT_FOUND');
    release(joined(group()));
    const late = await older;
    assert.equal(!late.ok && late.errorCode, 'NOT_FOUND', 'the stale success is refused');
    assert.equal((await get(room, { cacheOnly: true }, caller)).ok, false);
  }
  assert.equal(store.calls.saves.length, 0);
});

test('pages of other generations: an older page never replaces a newer one, even after it was pushed out of memory', async () => {
  const live = createBotGroupLiveState(2);
  const store = history({}, true);
  const pending: Array<(value: { group: BotGroupDetail; joined: boolean }) => void> = [];
  const p = ports({
    live: () => live,
    readCloud(id) {
      if (id === room) return new Promise(resolve => { pending.push(resolve); });
      return Promise.resolve(joined(group(id)));
    },
  });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const older = get(room, {}, access());
  const newer = get(room, {}, access());
  pending[1]!(joined(group(room, { name: 'new' })));
  assert.equal((await newer).ok, true);
  for (const id of ['a', 'b', 'c']) await get(id, {}, access());
  pending[0]!(joined(group(room, { name: 'old' })));
  const late = await older;
  assert.equal(late.ok && late.group.name, 'old', 'the caller still receives its own answer');
  assert.deepEqual(store.calls.saves.filter(save => save.room === room).length, 1, 'only the newer page was queued');
  const shown = await get(room, { cacheOnly: true }, access());
  assert.equal(shown.ok, false, 'the evicted newer page is not replaced by the older one');
});

test('a queued save checks at commit time that its page is still the current one', async () => {
  const live = createBotGroupLiveState();
  const store = history({}, true);
  let removed = false;
  const p = ports({
    live: () => live,
    async readCloud(id) {
      if (removed) throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404);
      return joined(group(id));
    },
  });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  await get(room, {}, access());
  const [queued] = store.calls.saves;
  assert.equal(queued!.canCommit(), true);
  await get(room, { beforeSequence: 4 }, access({ readable: true, writable: false }));
  assert.equal(queued!.canCommit(), true, 'paging keeps the latest page current');
  removed = true;
  await get(room, {}, access({ readable: true, writable: false }));
  assert.equal(queued!.canCommit(), false, 'a departure seen anywhere cancels the pending save');
  assert.deepEqual(store.calls.forgets, [], 'the read-only caller never touched the disk');
});

test('cacheOnly reads ask the display cache not to repair backups', async () => {
  const reads: Array<{ repair?: boolean } | undefined> = [];
  const store = history({ [room]: group() });
  const p = ports();
  p.value.history = () => ({ ...store.value, read: (id, options) => { reads.push(options); return store.value.read(id); } });
  const get = createBotGroupGetCore(p.value);
  assert.equal((await get(room, { cacheOnly: true }, access())).ok, true);
  assert.deepEqual(reads, [{ repair: false }]);
});

test('an upgraded local id reads, caches and retires its cloud room; an unfinished upgrade stays retryable', async () => {
  const store = history({ cloud: group('cloud') });
  const reads: string[] = [];
  let gone = false;
  const p = ports({
    hasLocalGroup: () => assert.fail('an upgraded room is never treated as device-only'),
    upgradedRoom: id => id === room ? { roomId: 'cloud', complete: true } : id === 'pending' ? { roomId: 'cloud', complete: false } : null,
    async readCloud(id) {
      reads.push(id);
      if (gone) throw new ChatResponseError('CONVERSATION_NOT_FOUND', 404);
      return joined(group(id));
    },
  });
  p.value.history = () => store.value;
  const get = createBotGroupGetCore(p.value);
  const read = await get(room, {}, access());
  assert.equal(read.ok && read.group.id, 'cloud');
  assert.deepEqual(store.calls.saves.map(save => save.room), ['cloud']);
  const pending = await get('pending', {}, access());
  assert.equal(!pending.ok && pending.errorCode, 'HOST_NOT_READY');
  assert.deepEqual(reads, ['cloud'], 'an unfinished upgrade never reads the cloud room');
  p.value.isHidden = id => id === 'cloud';
  const hidden = await get(room, {}, access());
  assert.equal(!hidden.ok && hidden.errorCode, 'NOT_FOUND', 'hiding the cloud room hides the local id too');
  p.value.isHidden = () => false;
  gone = true;
  const removed = await get(room, {}, access());
  assert.equal(!removed.ok && removed.errorCode, 'NOT_FOUND');
  assert.deepEqual(store.calls.forgets, ['cloud', room, 'cloud', room], 'hiding and removal both retire both ids');
  const shown = await get('cloud', { cacheOnly: true }, access());
  assert.equal(shown.ok, false, 'the departure is recorded for the cloud room');
});
