import { startStallWork } from '@/debug/stallWork';
import { createHash } from 'node:crypto';
import v8 from 'node:v8';
import vm from 'node:vm';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import { messageReadingPosition } from '@/session/messageReadingPosition';
import { MAX_RECENT_TASKS, rememberRecentTask } from '@/session/recentTasks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HistoryViewController, nextHistoryCacheReceipt, projectHistoryView, type HistoryViewSnapshot, type HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { invokeWithHistoryViewCapability } from '@/device-link/historyViewCapability';
import { clearHistoryDisk, fitHistorySnapshotForDisk, flushParkedHistoryDiskWrites, hasHistoryDisk, historyDiskAuthority,
  parkHistoryDiskWrite, readHistoryDisk, readHistoryViewCache, writeHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { cacheSessionMessages, getCachedSessionMessages } from '@/session/mobileSessionMessageCache';
import { registerBackgroundCacheFlusher, startHistoryDiskBackgroundFlush } from '@/session/historyDiskBackgroundFlush';
import type { RemoteMessage } from '@/session/types';
import { clearRemoteHistoryViews, detachedRemoteHistorySnapshot, findRemoteHistoryView, getRemoteHistoryView,
  HISTORY_PERSIST_MAX_WAIT_MS, mountRemoteHistoryView, releaseDetachedRemoteHistoryViews } from '@/session/remoteHistoryViews';

const files = vi.hoisted(() => new Map<string, string>());
const rawFiles = vi.hoisted(() => new Map<string, string>());
const gate = vi.hoisted(() => ({
  holdNext: false,
  release: null as null | (() => void),
  writeCount: 0,
  ioCalls: [] as Array<{ dir?: string; options?: unknown }>,
}));
const digestGate = vi.hoisted(() => ({ wait: undefined as ((text: string) => Promise<void>) | undefined }));
const appState = vi.hoisted(() => new Set<(state: string) => void>());
vi.mock('react-native', () => ({ AppState: { addEventListener: (_event: string, listener: (state: string) => void) => {
  appState.add(listener);
  return { remove: () => { appState.delete(listener); } };
} } }));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (algorithm: string, text: string) => {
    await digestGate.wait?.(text);
    return createHash(algorithm).update(text).digest('hex');
  },
}));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: (dir?: string, options?: unknown) => {
  gate.ioCalls.push({ dir, options });
  return {
    read: async (name: string) => files.get(name) ?? null,
    write: async (name: string, value: string) => {
      gate.writeCount += 1;
      if (gate.holdNext) { gate.holdNext = false; await new Promise<void>(resolve => { gate.release = resolve; }); }
      files.set(name, value);
    },
    remove: async (name: string) => { files.delete(name); },
    files: async () => [...files.keys()],
  };
} }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/session/messageCacheStorage', () => ({ messageCacheStorage: {
  getItem: async (name: string) => rawFiles.get(name) ?? null,
  setItem: async (name: string, text: string) => { rawFiles.set(name, text); },
  removeItem: async (name: string) => { rawFiles.delete(name); },
} }));
const snapshot = (text: string): HistoryViewSnapshot<RemoteMessage> => ({
  items: projectHistoryView([{ id: 'a', clientId: 'a', role: 'assistant', content: text,
    createdAt: '2026-09-08T00:00:00Z', sessionId: 's', toolUseId: null, agentMeta: null }], false),
  details: new Map(), expanded: new Set(), hasMore: true, nextCursor: 'older', ready: true,
  loading: false, error: null,
});
const releases: Array<() => void> = [];
function mount(entry: ReturnType<typeof getRemoteHistoryView>, source: Parameters<typeof mountRemoteHistoryView>[1], onCacheSettled?: () => void) {
  rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: entry.deviceId, sessionId: entry.sessionId, deviceName: 'PC' } });
  const release = mountRemoteHistoryView(entry, source, true, onCacheSettled);
  releases.push(release);
  return () => { releases.splice(releases.indexOf(release), 1); release(); };
}
function transport() {
  return {
    readHistoryView: vi.fn(async () => ({ version: 1 as const, items: [...snapshot('network').items], hasMore: false, nextCursor: null })),
    readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
    setHistoryExpanded: vi.fn(async () => {}),
  };
}
afterEach(async () => { vi.useRealTimers(); releases.splice(0).forEach(release => release()); clearRemoteHistoryViews(); await clearHistoryDisk(); setMobileAuthOwner(null); rawFiles.clear(); });
describe('persistent history integration', () => {
  it('parks the snapshot on leave and writes it once when the app goes to the background', async () => {
    setMobileAuthOwner('leave-path');
    const source = transport();
    const entry = getRemoteHistoryView('d', 'leave-task', source);
    const leave = mount(entry, source);
    await entry.view.refresh();
    entry.view.setActive(false);
    leave();
    await Promise.resolve();
    expect(files.size).toBe(0);
    await flushParkedHistoryDiskWrites();
    expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'leave-task')))).toContain('network');
    const written = files.size;
    await flushParkedHistoryDiskWrites();
    expect(files.size).toBe(written);

    source.readHistoryView.mockResolvedValue({ version: 1, items: [...snapshot('second visit').items], hasMore: false, nextCursor: null });
    const again = mount(entry, source);
    await entry.view.refresh();
    entry.view.setActive(false);
    again();
    expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'leave-task')))).not.toContain('second visit');
    await writeHistoryDisk(historyDiskAuthority('d', 'leave-task'), snapshot('read ahead'));
    await flushParkedHistoryDiskWrites();
    expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'leave-task')))).toContain('read ahead');
  });
  it('rewrites an already stamped snapshot when its old file is no longer resident', async () => {
    setMobileAuthOwner('resident-history');
    const authority = historyDiskAuthority('host', 'task');
    const original = snapshot('read earlier');
    expect(await writeHistoryDisk(authority, original)).toBe(true);
    const index = JSON.parse(files.get('index.json')!);
    files.delete(index[authority.key].file);
    expect(await readHistoryDisk(authority)).toBeNull();
    parkHistoryDiskWrite(authority, original);
    await flushParkedHistoryDiskWrites();
    expect(await readHistoryDisk(authority)).toMatchObject({ items: original.items });

    expect(await writeHistoryDisk(authority, snapshot('different file'))).toBe(true);
    expect(await writeHistoryDisk(authority, original)).toBe(true);
    expect(await readHistoryDisk(authority)).toMatchObject({ items: original.items });
  });
  it.each(['debounced', 'parked', 'stale'] as const)('hands off raw rows only after a fresh %s disk commit', async (path) => {
    vi.useFakeTimers();
    setMobileAuthOwner('raw-handoff');
    const device = 'handoff-host';
    const session = 'handoff-task';
    const authority = historyDiskAuthority(device, session);
    const raw: RemoteMessage = { id: 'raw', clientId: 'raw', role: 'assistant', content: 'legacy',
      createdAt: '2026-09-08T00:00:00Z', sessionId: session, toolUseId: null, agentMeta: null };
    const card = { ...raw, id: 'mobile-system-learn', role: 'system' as const, createdAt: '2026-09-08T00:00:01Z' };
    await cacheSessionMessages(device, session, [raw, card]);

    if (path === 'stale') {
      await writeHistoryDisk(authority, { ...snapshot('offline'), readReceipt: nextHistoryCacheReceipt(), stale: true });
    } else {
      const source = transport();
      const entry = getRemoteHistoryView(device, session, source);
      const leave = mount(entry, source);
      await entry.view.refresh();
      expect(await readHistoryDisk(authority)).toBeNull();
      expect((await getCachedSessionMessages(device, session)).map(row => row.id)).toEqual(['raw', card.id]);
      if (path === 'parked') {
        entry.view.setActive(false);
        leave();
        expect((await getCachedSessionMessages(device, session)).map(row => row.id)).toEqual(['raw', card.id]);
        await flushParkedHistoryDiskWrites();
      } else await vi.advanceTimersByTimeAsync(1_200);
    }

    expect(await readHistoryDisk(authority)).not.toBeNull();
    expect((await getCachedSessionMessages(device, session)).map(row => row.id))
      .toEqual(path === 'stale' ? ['raw', card.id] : [card.id]);
  });
  it('does not let a parked snapshot overwrite a newer write made while the flush runs', async () => {
    setMobileAuthOwner('flush-race');
    const a = historyDiskAuthority('d', 'task-a');
    const b = historyDiskAuthority('d', 'task-b');
    await readHistoryDisk(a);
    parkHistoryDiskWrite(a, snapshot('parked a'));
    parkHistoryDiskWrite(b, snapshot('parked b'));
    gate.holdNext = true;
    const flush = flushParkedHistoryDiskWrites();
    await vi.waitFor(() => expect(gate.release).not.toBeNull());
    const newer = writeHistoryDisk(b, snapshot('outbox handoff b'));
    gate.release!();
    gate.release = null;
    await Promise.all([flush, newer]);
    expect(JSON.stringify(await readHistoryDisk(b))).toContain('outbox handoff b');
    expect(JSON.stringify(await readHistoryDisk(a))).toContain('parked a');
  });
  it('writes the open task when the page parks it after the root background listener', async () => {
    setMobileAuthOwner('background-order');
    const source = transport();
    const entry = getRemoteHistoryView('d', 'open-task', source);
    mount(entry, source);
    await entry.view.refresh();
    const stop = startHistoryDiskBackgroundFlush();
    const page = (state: string) => { if (state !== 'active') findRemoteHistoryView('d', 'open-task')?.setActive(false); };
    appState.add(page);
    try {
      for (const listener of [...appState]) listener('background');
      await vi.waitFor(async () => expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'open-task')))).toContain('network'), { timeout: 500 });
    } finally { appState.delete(page); stop(); }
  });
  it.each([false, true])('restores the newest snapshot when reopening during its write digest (old cache: %s)', async hasOldCache => {
    setMobileAuthOwner('five-task-cache');
    const authority = historyDiskAuthority('d', 'saved-task');
    if (hasOldCache) await writeHistoryDisk(authority, snapshot('old snapshot'));
    const source = transport();
    const entry = getRemoteHistoryView('d', 'saved-task', source);
    const firstRestore = Promise.withResolvers<void>();
    const leave = mount(entry, source, firstRestore.resolve);
    await firstRestore.promise;
    await entry.view.refresh();
    const digestStarted = Promise.withResolvers<void>();
    const releaseDigest = Promise.withResolvers<void>();
    digestGate.wait = async text => {
      if (!text.includes('network')) return;
      digestStarted.resolve();
      await releaseDigest.promise;
    };
    try {
      leave();
      for (let i = 0; i < MAX_RECENT_TASKS; i++) {
        rememberRecentTask({ pathname: '/sessions/[sessionId]', params: {
          deviceId: 'd', deviceName: 'PC', sessionId: `recent-${i}`,
        } });
      }
      expect(findRemoteHistoryView('d', 'saved-task')).toBeUndefined();
      await digestStarted.promise;
      const offline = transport();
      const reopened = getRemoteHistoryView('d', 'saved-task', offline);
      reopened.view.setNetworkAvailable(false);
      const restore = Promise.withResolvers<void>();
      let restored = false;
      mount(reopened, offline, () => { restored = true; restore.resolve(); });
      let membership: boolean | undefined;
      const hasCache = hasHistoryDisk(authority).then(hit => { membership = hit; return hit; });
      await nextEventLoopTurn();
      const restoredBeforeWrite = restored;
      const membershipBeforeWrite = membership;
      releaseDigest.resolve();
      await restore.promise;
      expect(reopened.view.getSnapshot()).toMatchObject({ ready: true, items: snapshot('network').items });
      expect(restoredBeforeWrite).toBe(false);
      expect(await hasCache).toBe(true);
      expect(membershipBeforeWrite).toBeUndefined();
      expect(offline.readHistoryView).not.toHaveBeenCalled();
    } finally {
      digestGate.wait = undefined;
      releaseDigest.resolve();
    }
  });
  it.each(['UNSUPPORTED_CAPABILITY', 'CHANNEL_NOT_ALLOWED'])('removes %s disk projection before LRU recreation and fences old writes', async (code) => {
    setMobileAuthOwner('a');
    const old = historyDiskAuthority('d', 's');
    const other = historyDiskAuthority('other', 's');
    await writeHistoryDisk(old, snapshot('stale disk'));
    await writeHistoryDisk(other, snapshot('other device'));
    const source = transport();
    const entry = getRemoteHistoryView('d', 's', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    source.readHistoryView.mockRejectedValue(new Error(`[${code}] unavailable`));
    await entry.view.refresh();
    expect(entry.view.getSnapshot().ready).toBe(false);
    expect(old.current()).toBe(false);
    release();
    await writeHistoryDisk(old, snapshot('late old write'));
    for (let n = 0; n < MAX_RECENT_TASKS; n++) {
      const nextSource = transport();
      const next = getRemoteHistoryView('d', `other-${n}`, nextSource);
      const leave = mount(next, nextSource);
      await next.view.refresh(); leave();
    }
    expect(findRemoteHistoryView('d', 's')).toBeUndefined();
    expect(await readHistoryDisk(historyDiskAuthority('d', 's'))).toBeNull();
    expect(await readHistoryDisk(other)).not.toBeNull();
    source.readHistoryView.mockRejectedValue(new Error('offline'));
    const reopened = getRemoteHistoryView('d', 's', source);
    const leave = mount(reopened, source);
    await reopened.view.refresh();
    await vi.waitFor(() => expect(reopened.view.getSnapshot().loading).toBe(false));
    expect(reopened.view).not.toBe(entry.view);
    expect(reopened.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
    source.readHistoryView.mockResolvedValue({ version: 1, items: [...snapshot('fresh').items], hasMore: false, nextCursor: null });
    reopened.view.reset();
    await reopened.view.refresh();
    leave();
    await flushParkedHistoryDiskWrites();
    expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 's')))).toContain('fresh');
  });
  it.each(['UNSUPPORTED_CAPABILITY', 'CHANNEL_NOT_ALLOWED'])('clears an existing %s before activation retries, preserving transient-error caches', async (code) => {
    setMobileAuthOwner('a');
    const source = transport();
    source.readHistoryView.mockRejectedValue(new Error(`[${code}] unavailable`));
    const entry = getRemoteHistoryView('d', 's', source);
    await entry.view.refresh();
    await writeHistoryDisk(historyDiskAuthority('d', 's'), snapshot('stale'));
    source.readHistoryView.mockRejectedValue(new Error('now offline'));
    mount(entry, source);
    expect(await readHistoryDisk(historyDiskAuthority('d', 's'))).toBeNull();
    const transient = transport();
    transient.readHistoryView.mockRejectedValue(new Error('timeout'));
    const auth = historyDiskAuthority('other', 's');
    await writeHistoryDisk(auth, snapshot('offline cache'));
    const offline = getRemoteHistoryView('other', 's', transient);
    mount(offline, transient); await offline.view.refresh();
    expect(await readHistoryDisk(auth)).not.toBeNull();
  });
  it('keeps a stored task on screen and on disk when it is opened while the app is closed and its background service answers', async () => {
    setMobileAuthOwner('a');
    const { items } = snapshot('stored answer');
    await writeHistoryDisk(historyDiskAuthority('d', 's'), snapshot('stored answer'));
    const source = transport();
    source.readHistoryView.mockImplementation(() => invokeWithHistoryViewCapability('local-db:messages:view',
      async () => ({ appVersion: 'test', allowlistHash: 'test', capabilities: [] }),
      async () => { throw new Error('CINDY_UPSTREAM_DISCONNECTED'); }));
    const entry = getRemoteHistoryView('d', 's', source);
    const restored = Promise.withResolvers<void>();
    const leave = mount(entry, source, restored.resolve);
    await restored.promise;
    await entry.view.refresh();
    expect(source.readHistoryView).toHaveBeenCalled();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: true, items });
    leave();
    await flushParkedHistoryDiskWrites();
    expect(await readHistoryDisk(historyDiskAuthority('d', 's'))).toMatchObject({ items });
  });
  it('does not let an old owner downgrade delete the new owner cache', async () => {
    setMobileAuthOwner('old');
    const source = transport();
    const entry = getRemoteHistoryView('d', 's', source);
    mount(entry, source); await entry.view.refresh();
    setMobileAuthOwner('new');
    const auth = historyDiskAuthority('d', 's');
    await writeHistoryDisk(auth, snapshot('new owner'));
    source.readHistoryView.mockRejectedValue(new Error('[UNSUPPORTED_CAPABILITY] unavailable'));
    await entry.view.refresh();
    expect(auth.current()).toBe(true);
    expect(JSON.stringify(await readHistoryDisk(auth))).toContain('new owner');
  });
  it('does not rescan the same items while trimming an oversized cache window', () => {
    const content = 'x'.repeat(3 * 1024 * 1024);
    const read = vi.fn(() => content);
    const value = snapshot('small');
    value.items = ['a', 'b', 'c'].map(id => ({
      type: 'messages', key: id,
      messages: [{ id, clientId: id, sessionId: 's', role: 'assistant', get content() { return read(); },
        createdAt: '2026-09-08T00:00:00Z', toolUseId: null, agentMeta: null }],
    }));
    expect(fitHistorySnapshotForDisk(value)?.items.map(item => item.key)).toEqual(['b', 'c']);
    expect(read.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it.each(['one window', 'earlier windows'])('measures only what changed since the last save of a long history with %s', layout => {
    const reads: string[] = [];
    const item = (id: string): HistoryViewSnapshot<RemoteMessage>['items'][number] => ({
      type: 'messages', key: id,
      messages: [{ id, clientId: id, sessionId: 's', role: 'assistant',
        get content() { reads.push(id); return 'x'.repeat(1024 * 1024); },
        createdAt: '2026-09-08T00:00:00Z', toolUseId: null, agentMeta: null }],
    });
    const base = { ...snapshot('small'), items: ['e', 'f', 'g', 'h', 'i'].map(item),
      ...(layout === 'earlier windows' ? { earlier: { loading: false, windows: [
        { items: ['a', 'b', 'c', 'd'].map(item), hasMore: true, nextCursor: 'older' }] } } : {}) };
    const first = fitHistorySnapshotForDisk(base);
    expect(first?.items).toBe(base.items);
    expect(first?.earlier).toBeUndefined();

    reads.length = 0;
    const unchanged = fitHistorySnapshotForDisk({ ...base, items: [...base.items] });
    expect(reads).toEqual([]);
    expect(unchanged?.items.map(entry => entry.key)).toEqual(['e', 'f', 'g', 'h', 'i']);
    const updated = [...base.items.slice(0, -1), item('new')];
    const next = fitHistorySnapshotForDisk({ ...base, items: updated });
    expect(new Set(reads)).toEqual(new Set(['new']));
    expect(next?.items.map(entry => entry.key)).toEqual(['e', 'f', 'g', 'h', 'new']);
  });

  it('keeps the same content after edits as a history measured for the first time', () => {
    let state = 11;
    const random = (max: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >>> 8) % max;
    };
    let nextId = 0;
    const row = (): RemoteMessage => {
      const id = `m${nextId += 1}`;
      return { id, clientId: id, sessionId: 's', role: 'assistant', toolUseId: null, agentMeta: null,
        content: ['a', '中', '\n', '\ud800'][random(4)]!.repeat(random(1_200_000)), createdAt: '2026-09-08T00:00:00Z' };
    };
    const items = (count: number): HistoryViewSnapshot<RemoteMessage>['items'] =>
      Array.from({ length: count }, () => ({ type: 'messages', key: `k${nextId}`, messages: [row()] }));
    const detail = () => ({ messages: [row()], revision: 'r', lastMessageId: 'm', loading: false, complete: true, error: null });
    let value: HistoryViewSnapshot<RemoteMessage> = { ...snapshot('small'), items: items(4) };
    const outcomes = new Set<string>();
    for (let step = 0; step < 24; step += 1) {
      const kept = fitHistorySnapshotForDisk(value);
      expect(kept).toEqual(fitHistorySnapshotForDisk(structuredClone(value)));
      outcomes.add(!kept ? 'skipped' : kept.items.length < value.items.length ? 'trimmed'
        : kept.details.size < value.details.size ? 'without details' : value.earlier && !kept.earlier ? 'without earlier' : 'whole');
      const edit = random(5);
      if (edit === 0) value = { ...value, items: [...value.items, ...items(2)] };
      else if (edit === 1) value = { ...value, items: [...value.items.slice(-2), ...items(1)] };
      else if (edit === 2) value = { ...value, details: new Map([[`d${step}`, detail()], ...[...value.details].slice(0, 1)]) };
      else if (edit === 3) value = { ...value, earlier: { loading: false, windows: [
        { items: value.items.slice(-2), hasMore: true, nextCursor: 'older' }] }, items: items(2) };
      else value = { ...value, earlier: undefined };
    }
    expect([...outcomes].sort()).toEqual(['trimmed', 'whole', 'without details', 'without earlier']);
  });

  it('shrinks oversized details and item windows before serializing, and skips irreducibly oversized items', async () => {
    setMobileAuthOwner('a');
    const auth = historyDiskAuthority('d', 's');
    const value = snapshot('small');
    const toJSON = vi.fn(() => { throw new Error('must not serialize'); });
    value.details = new Map([['huge', { messages: [{ content: 'x'.repeat(9 * 1024 * 1024), toJSON }],
      complete: true, loading: false, error: null, revision: 'r', lastMessageId: 'a' }]]) as unknown as typeof value.details;
    expect(await writeHistoryDisk(auth, value)).toBe(true);
    expect(toJSON).not.toHaveBeenCalled();
    const saved = await readHistoryDisk(auth);
    expect(saved?.details.size).toBe(0);
    expect(JSON.stringify(saved?.items)).toContain('small');

    const olderBig = { id: 'old-1', clientId: 'old-1', role: 'assistant' as const, content: 'o'.repeat(5 * 1024 * 1024),
      createdAt: '2026-09-08T00:00:00Z', sessionId: 's', toolUseId: null, agentMeta: null };
    const newerBig = { id: 'new-1', clientId: 'new-1', role: 'assistant' as const, content: 'n'.repeat(4 * 1024 * 1024),
      createdAt: '2026-09-08T00:01:00Z', sessionId: 's', toolUseId: null, agentMeta: null };
    const multi: HistoryViewSnapshot<RemoteMessage> = {
      items: [
        { type: 'messages', key: 'old-1', messages: [olderBig] },
        { type: 'messages', key: 'new-1', messages: [newerBig] },
      ],
      details: new Map(), expanded: new Set(), hasMore: false, nextCursor: null, ready: true, loading: false, error: null,
    };
    const authTrim = historyDiskAuthority('d', 'trimmed');
    expect(await writeHistoryDisk(authTrim, multi)).toBe(true);
    const trimmed = await readHistoryDisk(authTrim);
    expect(trimmed?.items.map(item => item.key)).toEqual(['new-1']);
    expect(trimmed?.hasMore).toBe(true);
    expect(trimmed?.nextCursor).toBe('new-1');

    const authHuge = historyDiskAuthority('d', 'irreducible');
    const hugeItem = snapshot('x'.repeat(9 * 1024 * 1024));
    if (hugeItem.items[0]?.type === 'messages') {
      (hugeItem.items[0].messages[0] as unknown as { toJSON?: unknown }).toJSON = toJSON;
    }
    expect(await writeHistoryDisk(authHuge, hugeItem)).toBe(false);
    expect(toJSON).not.toHaveBeenCalled();
    expect(await readHistoryDisk(authHuge)).toBeNull();
  });

  it('flushes on inactive with a background-work grant and invokes registered cache flushers', async () => {
    setMobileAuthOwner('inactive-flush');
    const source = transport();
    const entry = getRemoteHistoryView('d', 'inactive-task', source);
    mount(entry, source);
    await entry.view.refresh();
    const end = vi.fn();
    const beginWork = vi.fn(async () => ({ budgetMs: 10_000, end }));
    const extraFlushed = vi.fn();
    const unregisterExtra = registerBackgroundCacheFlusher('test-extra', extraFlushed);
    const stop = startHistoryDiskBackgroundFlush({ beginWork });
    const page = (state: string) => { if (state !== 'active') findRemoteHistoryView('d', 'inactive-task')?.setActive(false); };
    appState.add(page);
    try {
      for (const listener of [...appState]) listener('inactive');
      await vi.waitFor(async () => expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'inactive-task')))).toContain('network'), { timeout: 500 });
      expect(beginWork).toHaveBeenCalledWith(10_000);
      expect(extraFlushed).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(end).toHaveBeenCalledTimes(1));
    } finally {
      appState.delete(page);
      unregisterExtra();
      stop();
    }
  });

  it('saves the open task and registered caches while Android holds JS timers in the background', async () => {
    setMobileAuthOwner('paused-timers');
    const source = transport();
    const entry = getRemoteHistoryView('d', 'paused-task', source);
    mount(entry, source);
    await entry.view.refresh();
    const extraFlushed = vi.fn();
    const unregisterExtra = registerBackgroundCacheFlusher('paused-extra', extraFlushed);
    const end = vi.fn();
    const stop = startHistoryDiskBackgroundFlush({ beginWork: async () => ({ budgetMs: 10_000, end }) });
    const page = (state: string) => { if (state !== 'active') findRemoteHistoryView('d', 'paused-task')?.setActive(false); };
    appState.add(page);
    vi.useFakeTimers();
    try {
      for (const listener of [...appState]) listener('background');
      for (let turn = 0; turn < 20 && !end.mock.calls.length; turn += 1) await nextEventLoopTurn();
      expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'paused-task')))).toContain('network');
      expect(extraFlushed).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      appState.delete(page);
      unregisterExtra();
      stop();
    }
  });

  it('skips background disk flush on resume transition background -> inactive -> active', async () => {
    vi.useFakeTimers();
    setMobileAuthOwner('resume-no-flush');
    const beginWork = vi.fn(async () => ({ budgetMs: 10_000, end: vi.fn() }));
    const extraFlushed = vi.fn();
    const unregisterExtra = registerBackgroundCacheFlusher('resume-extra', extraFlushed);
    const stop = startHistoryDiskBackgroundFlush({ beginWork });
    try {
      for (const listener of [...appState]) listener('background');
      await vi.advanceTimersByTimeAsync(10);
      expect(extraFlushed).toHaveBeenCalledTimes(1);
      extraFlushed.mockClear();
      beginWork.mockClear();
      for (const listener of [...appState]) listener('inactive');
      await vi.advanceTimersByTimeAsync(50);
      for (const listener of [...appState]) listener('active');
      await vi.advanceTimersByTimeAsync(50);
      expect(extraFlushed).not.toHaveBeenCalled();
      expect(beginWork).not.toHaveBeenCalled();
    } finally {
      unregisterExtra();
      stop();
      vi.useRealTimers();
    }
  });

  it('persists active snapshots on the max-wait ceiling even when continuous loading refreshes reset debounce', async () => {
    vi.useFakeTimers();
    try {
      setMobileAuthOwner('streaming-max-wait');
      const deferred: { resolve?: (page: { version: 1; items: HistoryViewSnapshot<RemoteMessage>['items'][number][]; hasMore: boolean; nextCursor: null }) => void } = {};
      const source = transport();
      source.readHistoryView
        .mockResolvedValueOnce({ version: 1, items: [...snapshot('turn-1').items], hasMore: false, nextCursor: null })
        .mockResolvedValueOnce({ version: 1, items: [...snapshot('turn-2').items], hasMore: false, nextCursor: null })
        .mockImplementationOnce(() => new Promise(resolve => { deferred.resolve = resolve; }));
      const entry = getRemoteHistoryView('d', 'stream-task', source);
      mount(entry, source);
      await entry.view.refresh();
      await vi.advanceTimersByTimeAsync(1_000);
      await entry.view.refresh();
      await vi.advanceTimersByTimeAsync(1_000);
      const inFlight = entry.view.refresh();
      expect(entry.view.getSnapshot().loading).toBe(true);
      await vi.advanceTimersByTimeAsync(HISTORY_PERSIST_MAX_WAIT_MS);
      const saved = await readHistoryDisk(historyDiskAuthority('d', 'stream-task'));
      expect(JSON.stringify(saved?.items)).toContain('turn-2');
      deferred.resolve?.({ version: 1, items: [...snapshot('turn-3').items], hasMore: false, nextCursor: null });
      await inFlight;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['parked', 'overflow'] as const)('restores a %s snapshot offline before its eviction timer writes', async mode => {
    vi.useFakeTimers();
    setMobileAuthOwner('offline-reopen');
    const authority = historyDiskAuthority('d', 'task');
    await writeHistoryDisk(authority, snapshot('old disk'));
    const source = transport();
    const entry = getRemoteHistoryView('d', 'task', source);
    const leave = mount(entry, source);
    await entry.view.refresh();
    const bookmark = { anchor: { key: entry.view.getSnapshot().items[0]!.key, viewportOffset: -36 }, atEnd: false };
    messageReadingPosition('d', 'task').write(bookmark);
    leave();
    releaseDetachedRemoteHistoryViews();
    if (mode === 'overflow') {
      for (let i = 0; i < 6; i++) parkHistoryDiskWrite(historyDiskAuthority('d', String(i)), snapshot('other'));
    }
    const reopened = getRemoteHistoryView('d', 'task', source);
    expect(reopened).not.toBe(entry);
    reopened.view.setNetworkAvailable(false);
    await new Promise<void>(resolve => {
      releases.push(mountRemoteHistoryView(reopened, source, true, resolve));
    });
    expect(JSON.stringify(reopened.view.getSnapshot().items)).toContain('network');
    expect(messageReadingPosition('d', 'task').read()).toEqual(bookmark);
    expect(reopened.view.getSnapshot().items[0]?.key).toBe(bookmark.anchor.key);
    expect(source.readHistoryView).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await readHistoryDisk(authority))).toContain('old disk');
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.stringify(await readHistoryDisk(authority))).toContain('network');
  });

  it('releases a queued overflow snapshot immediately when a newer snapshot is written', async () => {
    setMobileAuthOwner('cancel-overflow');
    await clearHistoryDisk();
    vi.useFakeTimers();
    try {
      const authority = historyDiskAuthority('d', 'first');
      parkHistoryDiskWrite(authority, snapshot('stale'));
      for (let i = 0; i < 6; i++) parkHistoryDiskWrite(historyDiskAuthority('d', String(i)), snapshot('other'));
      const queued = vi.getTimerCount();
      expect(queued).toBeGreaterThan(0);
      const write = writeHistoryDisk(authority, snapshot('new'));
      expect(vi.getTimerCount()).toBe(queued - 1);
      expect(await write).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(JSON.stringify(await readHistoryDisk(authority))).toContain('new');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asynchronously persists overflowed parked tasks instead of dropping them silently', async () => {
    setMobileAuthOwner('park-overflow');
    for (let i = 0; i < 18; i += 1) {
      parkHistoryDiskWrite(historyDiskAuthority('d', `parked-${i}`), snapshot(`body-${i}`));
    }
    await vi.waitFor(async () => {
      expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'parked-0')))).toContain('body-0');
      expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'parked-1')))).toContain('body-1');
    }, { timeout: 500 });
  });

  it('invalidates prior authorities on device-only and session-only partial clears', async () => {
    setMobileAuthOwner('partial-clear');
    const authDev1 = historyDiskAuthority('dev-1', 's-1');
    const authDev2 = historyDiskAuthority('dev-2', 's-1');
    const authOther = historyDiskAuthority('dev-2', 's-2');
    expect(authDev1.current()).toBe(true);
    expect(authDev2.current()).toBe(true);
    expect(authOther.current()).toBe(true);

    await clearHistoryDisk('dev-1');
    expect(authDev1.current()).toBe(false);
    expect(authDev2.current()).toBe(true);
    expect(authOther.current()).toBe(true);
    expect(await writeHistoryDisk(authDev1, snapshot('stale-after-device-clear'))).toBe(false);
    expect(await readHistoryDisk(historyDiskAuthority('dev-1', 's-1'))).toBeNull();

    await clearHistoryDisk(undefined, 's-1');
    expect(authDev2.current()).toBe(false);
    expect(authOther.current()).toBe(true);
    expect(await writeHistoryDisk(authDev2, snapshot('stale-after-session-clear'))).toBe(false);
    expect(await readHistoryDisk(historyDiskAuthority('dev-2', 's-1'))).toBeNull();
    expect(await writeHistoryDisk(authOther, snapshot('unaffected'))).toBe(true);
  });
  it('restores items, pagination and expansion while separating account ownership', async () => {
    setMobileAuthOwner('a');
    const auth = historyDiskAuthority('d', 's');
    await writeHistoryDisk(auth, snapshot('cached'));
    expect(await readHistoryDisk(auth)).toMatchObject({ ready: true, nextCursor: 'older', hasMore: true });
    setMobileAuthOwner('b');
    expect(await readHistoryDisk(historyDiskAuthority('d', 's'))).toBeNull();
    expect(await readHistoryDisk(auth)).toBeNull();
    setMobileAuthOwner('a');
    expect(await readHistoryDisk(historyDiskAuthority('d', 's'))).not.toBeNull();
  });
  it('restores already read history above pages that were still missing when the task was left', async () => {
    setMobileAuthOwner('a');
    const auth = historyDiskAuthority('d', 's');
    const earlier = { windows: [{ items: snapshot('read before').items, hasMore: true, nextCursor: 'oldest' }], loading: true };
    const value = { ...snapshot('newest'), earlier };
    await writeHistoryDisk(auth, value);
    expect((await readHistoryDisk(auth))?.earlier).toEqual({ ...earlier, loading: false });
    const writes = gate.writeCount;
    await writeHistoryDisk(auth, { ...value });
    expect(gate.writeCount).toBe(writes);
    await writeHistoryDisk(auth, { ...value, earlier: undefined });
    expect((await readHistoryDisk(auth))?.earlier).toBeUndefined();

    const heavy = snapshot('x'.repeat(5 * 1024 * 1024)).items;
    const fitted = fitHistorySnapshotForDisk({ ...value, items: heavy,
      earlier: { windows: [{ items: heavy, hasMore: true, nextCursor: 'oldest' }], loading: true } });
    expect(fitted?.items).toBe(heavy);
    expect(fitted?.earlier).toBeUndefined();
  });
  it('invalidates old writes on deletion without disabling another task cache', async () => {
    setMobileAuthOwner('a');
    const old = historyDiskAuthority('d', 's');
    const other = historyDiskAuthority('d', 'other');
    await writeHistoryDisk(old, snapshot('old'));
    await clearHistoryDisk('d', 's');
    await writeHistoryDisk(old, snapshot('late'));
    await writeHistoryDisk(other, snapshot('other'));
    expect(await readHistoryDisk(historyDiskAuthority('d', 's'))).toBeNull();
    expect(await readHistoryDisk(other)).not.toBeNull();
    await writeHistoryDisk(historyDiskAuthority('d', 's'), snapshot('fresh after rewind'));
    expect(await readHistoryDisk(historyDiskAuthority('d', 's'))).not.toBeNull();
  });
  it('does not cache an unfinished network page or restore a live streaming flag', async () => {
    setMobileAuthOwner('a');
    const auth = historyDiskAuthority('d', 's');
    await writeHistoryDisk(auth, { ...snapshot('in flight'), loading: true });
    expect(await readHistoryDisk(auth)).toBeNull();
    const value = snapshot('saved');
    if (value.items[0].type === 'messages') value.items[0].messages[0].agentMeta = { isStreaming: true };
    await writeHistoryDisk(auth, value);
    expect(JSON.stringify(await readHistoryDisk(auth))).not.toContain('"isStreaming":true');
  });
  it('clears only view streaming metadata while preserving nested message and card content', async () => {
    setMobileAuthOwner('a');
    const auth = historyDiskAuthority('d', 's');
    const value = snapshot('saved');
    const row: RemoteMessage = { id: 'a', clientId: 'a', sessionId: 's', role: 'tool_use', toolUseId: 'tool',
      createdAt: '2026-09-08T00:00:00Z', agentMeta: { isStreaming: true, streaming: true, custom: { isStreaming: 'business', streaming: true } },
      content: { isStreaming: true, input: { isStreaming: 'literal', nested: [{ isStreaming: true }] } },
      systemCardData: { isStreaming: true },
    };
    const summary: HistoryWorkSummary = { key: 'w', firstMessageId: 'a', lastMessageId: 'a', revision: 'r',
      startedAtMs: 1, endedAtMs: 2, messageCount: 1, toolCount: 1, isStreaming: true };
    value.items = [{ type: 'work', key: 'outer', summary: { ...summary, preview: summary }, children: [
      { type: 'messages', key: 'narration', messages: [row] },
      { type: 'work', key: 'inner', summary, children: [{ type: 'messages', key: 'nested', messages: [row] }] },
    ] }];
    value.details = new Map([['w', { messages: [row], revision: 'r', lastMessageId: 'a',
      complete: true, loading: false, error: null }]]);
    const original = JSON.stringify(value.items);
    parkHistoryDiskWrite(auth, value);
    const pending = (await readHistoryViewCache(auth))!;
    await writeHistoryDisk(auth, value);
    const restored = (await readHistoryDisk(auth))!;
    expect(pending.items).toEqual(restored.items);
    expect(pending.details).toEqual(restored.details);
    const cachedRow = { ...row, agentMeta: { ...row.agentMeta, isStreaming: false, streaming: false } };
    expect(restored.items).toEqual([{ type: 'work', key: 'outer',
      summary: { ...summary, isStreaming: false, preview: { ...summary, isStreaming: false } }, children: [
        { type: 'messages', key: 'narration', messages: [cachedRow] },
        { type: 'work', key: 'inner', summary: { ...summary, isStreaming: false }, children: [
          { type: 'messages', key: 'nested', messages: [cachedRow] },
        ] },
      ] }]);
    expect(restored.details.get('w')!.messages).toEqual([cachedRow]);
    expect(JSON.stringify(value.items)).toBe(original);
    expect(row.agentMeta!.isStreaming).toBe(true);
  });
  function controller() {
    return new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: [...snapshot('network').items], hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
  }
  it('rejects structurally corrupt work summaries instead of rendering them', async () => {
    setMobileAuthOwner('a');
    const auth = historyDiskAuthority('d', 's');
    await writeHistoryDisk(auth, snapshot('good'));
    const body = [...files.keys()].find(name => name.startsWith('view-'))!;
    const value = JSON.parse(files.get(body)!);
    value.items = [{ type: 'work', key: 'w', summary: { key: 'w' } }];
    files.set(body, JSON.stringify(value));
    expect(await readHistoryDisk(auth)).toBeNull();
  });
  it('shows disk before network and then accepts the authoritative page', async () => {
    const view = controller();
    await view.restoreCachedView(async () => snapshot('disk'));
    expect(JSON.stringify(view.getSnapshot())).toContain('disk');
    await view.refresh();
    expect(JSON.stringify(view.getSnapshot())).toContain('network');
  });
  it.each(['UNSUPPORTED_CAPABILITY', 'CHANNEL_NOT_ALLOWED'])('does not restore disk after %s fallback', async (code) => {
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => { throw new Error(`[${code}] unavailable`); },
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
    let resolve!: (value: HistoryViewSnapshot<RemoteMessage>) => void;
    const reading = view.restoreCachedView(() => new Promise(done => { resolve = done; }));
    await view.refresh();
    resolve(snapshot('stale disk')); await reading;
    const read = vi.fn(async () => snapshot('stale disk'));
    await view.restoreCachedView(read);
    expect(read).not.toHaveBeenCalled();
    expect(view.getSnapshot().ready).toBe(false);
    expect(view.getSnapshot().items).toEqual([]);
  });
  it('keeps a disk restore started while the page was hidden once it gains focus', async () => {
    const view = new HistoryViewController<RemoteMessage>({
      page: () => new Promise(() => {}),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
    view.setActive(false);
    let resolve!: (value: HistoryViewSnapshot<RemoteMessage>) => void;
    const reading = view.restoreCachedView(() => new Promise(done => { resolve = done; }));
    view.setActive(true);
    resolve(snapshot('prefetched disk')); await reading;
    expect(JSON.stringify(view.getSnapshot())).toContain('prefetched disk');
    expect(view.getSnapshot().stale).toBe(true);
    view.setActive(false);
  });
  it.each(['fresh', 'reset', 'deactivate'])('ignores late disk after %s', async (action) => {
    const view = controller();
    let resolve!: (value: HistoryViewSnapshot<RemoteMessage>) => void;
    const reading = view.restoreCachedView(() => new Promise(done => { resolve = done; }));
    if (action === 'fresh') await view.refresh();
    else if (action === 'reset') view.reset();
    else view.setActive(false);
    resolve(snapshot('stale disk')); await reading;
    expect(JSON.stringify(view.getSnapshot())).not.toContain('stale disk');
  });
  it.each([true, false])('signals cache settlement after disk restore completes (hit=%s)', async (hit) => {
    setMobileAuthOwner('cache-settle');
    if (hit) await writeHistoryDisk(historyDiskAuthority('d', 's'), snapshot('disk copy'));
    const source = transport();
    const entry = getRemoteHistoryView('d', 's', source);
    let settled = false;
    const release = mountRemoteHistoryView(entry, source, true, () => { settled = true; });
    releases.push(release);
    await vi.waitFor(() => expect(settled).toBe(true));
    expect(entry.view.getSnapshot().ready).toBe(hit);
    if (hit) expect(JSON.stringify(entry.view.getSnapshot().items)).toContain('disk copy');
  });
  it('skips redundant serialization on setActive(false) wrapper snapshots once persisted', async () => {
    setMobileAuthOwner('inactive-dedup');
    const source = transport();
    const entry = getRemoteHistoryView('d', 'dedup-task', source);
    mount(entry, source);
    await entry.view.refresh();
    entry.view.setActive(false);
    await flushParkedHistoryDiskWrites();
    expect(JSON.stringify(await readHistoryDisk(historyDiskAuthority('d', 'dedup-task')))).toContain('network');
    const writesAfterFirst = gate.writeCount;
    entry.view.setActive(true);
    entry.view.setActive(false);
    await flushParkedHistoryDiskWrites();
    expect(gate.writeCount).toBe(writesAfterFirst);
  });
  it('retains the maximal fitting tail in a single pass, skips history-live leading items, and emits shrink/skip diagnostics', async () => {
    setMobileAuthOwner('tail-trim');
    const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => { logs.push({ level, scope, args }); });
    try {
      const msg = (id: string, bytes: number): RemoteMessage => ({
        id, clientId: id, role: 'assistant', content: 'x'.repeat(bytes),
        createdAt: '2026-09-08T00:00:00Z', sessionId: 's', toolUseId: null, agentMeta: null,
      });
      const threeItems: HistoryViewSnapshot<RemoteMessage> = {
        items: [
          { type: 'messages', key: 'm-1', messages: [msg('m-1', 3 * 1024 * 1024)] },
          { type: 'messages', key: 'm-2', messages: [msg('m-2', 3 * 1024 * 1024)] },
          { type: 'messages', key: 'm-3', messages: [msg('m-3', 3 * 1024 * 1024)] },
        ],
        details: new Map(), expanded: new Set(), hasMore: false, nextCursor: null, ready: true, loading: false, error: null,
      };
      const auth = historyDiskAuthority('d', 'three-tail');
      expect(await writeHistoryDisk(auth, threeItems)).toBe(true);
      const restored = await readHistoryDisk(auth);
      expect(restored?.items.map(i => i.key)).toEqual(['m-2', 'm-3']);
      expect(restored?.hasMore).toBe(true);
      expect(restored?.nextCursor).toBe('m-2');
      expect(logs.some(l => l.args[0] === 'history disk write shrunk')).toBe(true);

      const withLiveBoundary: HistoryViewSnapshot<RemoteMessage> = {
        items: [
          { type: 'messages', key: 'm-old', messages: [msg('m-old', 4 * 1024 * 1024)] },
          { type: 'messages', key: 'history-live:1', messages: [msg('history-live:1', 2 * 1024 * 1024)] },
          { type: 'messages', key: 'm-real', messages: [msg('m-real', 3 * 1024 * 1024)] },
        ],
        details: new Map(), expanded: new Set(), hasMore: false, nextCursor: null, ready: true, loading: false, error: null,
      };
      const authLive = historyDiskAuthority('d', 'live-boundary');
      expect(await writeHistoryDisk(authLive, withLiveBoundary)).toBe(true);
      const restoredLive = await readHistoryDisk(authLive);
      expect(restoredLive?.items.map(i => i.key)).toEqual(['m-real']);
      expect(restoredLive?.nextCursor).toBe('m-real');

      const authHuge = historyDiskAuthority('d', 'huge-skip-log');
      expect(await writeHistoryDisk(authHuge, snapshot('z'.repeat(9 * 1024 * 1024)))).toBe(false);
      expect(logs.some(l => l.level === 'warn' && l.args[0] === 'history disk write skipped')).toBe(true);

      const ascii100: HistoryViewSnapshot<RemoteMessage> = {
        items: Array.from({ length: 100 }, (_, i) => ({
          type: 'messages' as const,
          key: `ascii-${i}`,
          messages: [msg(`ascii-${i}`, 100 * 1024)],
        })),
        details: new Map(), expanded: new Set(), hasMore: false, nextCursor: null, ready: true, loading: false, error: null,
      };
      const authAscii = historyDiskAuthority('d', 'exact-ascii-trim');
      expect(await writeHistoryDisk(authAscii, ascii100)).toBe(true);
      const restoredAscii = await readHistoryDisk(authAscii);
      expect(restoredAscii!.items.length).toBeGreaterThanOrEqual(75);
      expect(restoredAscii!.items.at(-1)?.key).toBe('ascii-99');

      const cjk100: HistoryViewSnapshot<RemoteMessage> = {
        items: Array.from({ length: 100 }, (_, i) => ({
          type: 'messages' as const,
          key: `cjk-${i}`,
          messages: [{
            id: `cjk-${i}`, clientId: `cjk-${i}`, role: 'assistant' as const,
            content: '中'.repeat(34 * 1024),
            createdAt: '2026-09-08T00:00:00Z', sessionId: 's', toolUseId: null, agentMeta: null,
          }],
        })),
        details: new Map(), expanded: new Set(), hasMore: false, nextCursor: null, ready: true, loading: false, error: null,
      };
      const authCjk = historyDiskAuthority('d', 'exact-cjk-trim');
      expect(await writeHistoryDisk(authCjk, cjk100)).toBe(true);
      const restoredCjk = await readHistoryDisk(authCjk);
      expect(restoredCjk!.items.length).toBeGreaterThanOrEqual(75);
      expect(restoredCjk!.items.at(-1)?.key).toBe('cjk-99');
    } finally {
      setMobileDebugSink(undefined);
    }
  });
  it('enables two-phase latest-first gap bridging on getRemoteHistoryView, keeps the prior disk cache while reading, saves the latest page on leave, and stitches both on return', async () => {
    vi.useFakeTimers();
    try {
      setMobileAuthOwner('two-phase-prod');
      const makeRows = (start: number, count: number): RemoteMessage[] =>
        Array.from({ length: count }, (_, idx) => {
          const n = start + idx;
          return {
            id: `m-${n}`, clientId: `m-${n}`, sessionId: 's-gap', role: 'user' as const,
            content: `msg-${n}`, toolUseId: null, agentMeta: null,
            createdAt: new Date(Date.parse('2026-10-11T00:00:00Z') + n * 1000).toISOString(),
          };
        });
      const auth = historyDiskAuthority('host-gap', 's-gap');
      const priorRows = makeRows(1, 40);
      await writeHistoryDisk(auth, {
        items: projectHistoryView(priorRows, false),
        details: new Map(), expanded: new Set(), hasMore: false, nextCursor: null,
        ready: true, loading: false, error: null,
      });

      const latestRows = makeRows(46, 20);
      const bridgeRows = makeRows(40, 6);
      let gapCall = 0;
      let releaseFirstGap!: (page: { version: 1; items: ReturnType<typeof projectHistoryView<RemoteMessage>>; hasMore: boolean; nextCursor: string | null }) => void;
      const reader = {
        readHistoryView: vi.fn(async (_sid: string, before?: string) => {
          if (!before) {
            return {
              version: 1 as const,
              items: projectHistoryView(latestRows, false),
              hasMore: true,
              nextCursor: 'm-46',
            };
          }
          gapCall += 1;
          if (gapCall === 1) {
            return new Promise<{ version: 1; items: ReturnType<typeof projectHistoryView<RemoteMessage>>; hasMore: boolean; nextCursor: string | null }>(
              resolve => { releaseFirstGap = resolve; },
            );
          }
          return {
            version: 1 as const,
            items: projectHistoryView(bridgeRows, false),
            hasMore: true,
            nextCursor: 'm-40',
          };
        }),
        readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
        setHistoryExpanded: vi.fn(async () => undefined),
      };

      rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'host-gap', deviceName: 'Mac', sessionId: 's-gap' } });
      const entry = getRemoteHistoryView('host-gap', 's-gap', reader);
      let settled = false;
      const release1 = mountRemoteHistoryView(entry, reader, true, () => { settled = true; });
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(entry.view.getSnapshot().items).toHaveLength(40);

      await entry.view.refresh();
      expect(entry.view.getSnapshot().loading).toBe(false);
      expect(entry.view.getSnapshot().items).toHaveLength(20);
      expect(entry.view.getSnapshot().items.at(-1)?.key).toBe('m-65');
      expect(entry.view.isBridgingGap()).toBe(true);

      await vi.advanceTimersByTimeAsync(2_000);
      const diskMidGap = await readHistoryDisk(auth);
      expect(diskMidGap?.items).toHaveLength(40);
      expect(diskMidGap?.items[0]?.key).toBe('m-1');
      release1();
      expect(detachedRemoteHistorySnapshot('host-gap', 's-gap')?.earlier?.windows.map(window => window.items.length)).toEqual([40]);
      await flushParkedHistoryDiskWrites();
      const diskAfterLeave = await readHistoryDisk(auth);
      expect(diskAfterLeave?.items).toHaveLength(20);
      expect(diskAfterLeave?.items.at(-1)?.key).toBe('m-65');
      expect(diskAfterLeave?.earlier?.windows.map(window => window.items.length)).toEqual([40]);
      releaseFirstGap({ version: 1, items: projectHistoryView(bridgeRows, false), hasMore: true, nextCursor: 'm-40' });

      const release2 = mountRemoteHistoryView(entry, reader, true);
      await entry.view.refresh();
      await vi.waitFor(() => expect(entry.view.isBridgingGap()).toBe(false));
      expect(entry.view.getSnapshot().items).toHaveLength(65);
      expect(entry.view.getSnapshot().items[0]?.key).toBe('m-1');
      expect(entry.view.getSnapshot().items.at(-1)?.key).toBe('m-65');
      await vi.advanceTimersByTimeAsync(1_500);
      const diskStitched = await readHistoryDisk(auth);
      expect(diskStitched?.items).toHaveLength(65);
      expect(diskStitched?.items[0]?.key).toBe('m-1');
      expect(diskStitched?.items.at(-1)?.key).toBe('m-65');
      release2();
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['leaving the task', 'backgrounding the app'])('reopens on the latest replies after %s before a long gap is filled', async (exit) => {
    setMobileAuthOwner('gap-left-early');
    const device = 'host';
    const session = 'busy-task';
    const authority = historyDiskAuthority(device, session);
    const rows = (from: number, to: number): RemoteMessage[] => Array.from({ length: to - from + 1 }, (_, index) => {
      const id = from + index;
      return { id: 'row-' + id, clientId: 'row-' + id, sessionId: session, role: 'user', content: String(id),
        toolUseId: null, agentMeta: null, createdAt: new Date(1_700_000_000_000 + id * 1_000).toISOString() };
    });
    const page = (from: number, to: number) => ({
      version: 1 as const, items: projectHistoryView(rows(from, to), false), hasMore: true, nextCursor: 'row-' + from,
    });
    await writeHistoryDisk(authority, { ...snapshot('prior'), items: page(1, 4).items, hasMore: false, nextCursor: null });
    const source = {
      ...transport(),
      readHistoryView: vi.fn(async (_session: string, before?: string) =>
        before ? new Promise<ReturnType<typeof page>>(() => undefined) : page(90, 99)),
    };
    const entry = getRemoteHistoryView(device, session, source);
    let settleCache!: () => void;
    const cacheSettled = new Promise<void>(resolve => { settleCache = resolve; });
    const leave = mount(entry, source, settleCache);
    await cacheSettled;
    expect(entry.view.getSnapshot().items.at(-1)?.key).toBe('row-4');
    await entry.view.refresh();
    expect(entry.view.isBridgingGap()).toBe(true);
    expect(entry.view.getSnapshot().items.at(-1)?.key).toBe('row-99');

    if (exit === 'leaving the task') leave();
    else entry.view.setActive(false);
    await flushParkedHistoryDiskWrites();
    releaseDetachedRemoteHistoryViews();

    const reopened = await readHistoryDisk(authority);
    expect(reopened?.items.at(-1)?.key).toBe('row-99');
    expect(reopened?.nextCursor).toBe('row-90');
    expect(reopened?.hasMore).toBe(true);
    expect(reopened?.earlier?.windows.map(window => window.items.map(item => item.key))).toEqual([['row-1', 'row-2', 'row-3', 'row-4']]);
  });
  it('commits the fresh latest page to disk once bounded gap-bridge retries exhaust on a quiet task', async () => {
    vi.useFakeTimers();
    try {
      setMobileAuthOwner('two-phase-exhaust');
      const makeRows = (start: number, count: number): RemoteMessage[] =>
        Array.from({ length: count }, (_, idx) => {
          const n = start + idx;
          return {
            id: `ex-${n}`, clientId: `ex-${n}`, sessionId: 's-exhaust', role: 'user' as const,
            content: `msg-${n}`, toolUseId: null, agentMeta: null,
            createdAt: new Date(Date.parse('2026-10-12T00:00:00Z') + n * 1000).toISOString(),
          };
        });
      const auth = historyDiskAuthority('host-ex', 's-exhaust');
      await writeHistoryDisk(auth, {
        items: projectHistoryView(makeRows(1, 20), false),
        details: new Map(), expanded: new Set(), hasMore: false, nextCursor: null,
        ready: true, loading: false, error: null,
      });

      const latestRows = makeRows(26, 15);
      let gapAttempts = 0;
      const reader = {
        readHistoryView: vi.fn(async (_sid: string, before?: string) => {
          if (!before) {
            return {
              version: 1 as const,
              items: projectHistoryView(latestRows, false),
              hasMore: true,
              nextCursor: 'ex-26',
            };
          }
          gapAttempts += 1;
          throw new Error(`gap offline ${gapAttempts}`);
        }),
        readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
        setHistoryExpanded: vi.fn(async () => undefined),
      };

      rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'host-ex', deviceName: 'Mac', sessionId: 's-exhaust' } });
      const entry = getRemoteHistoryView('host-ex', 's-exhaust', reader);
      let settled = false;
      const release = mountRemoteHistoryView(entry, reader, true, () => { settled = true; });
      await vi.waitFor(() => expect(settled).toBe(true));

      await entry.view.refresh();
      expect(entry.view.isBridgingGap()).toBe(true);
      expect(entry.view.getSnapshot().items.at(-1)?.key).toBe('ex-40');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(entry.view.isBridgingGap()).toBe(true);
      const diskMidRetry = await readHistoryDisk(auth);
      expect(diskMidRetry?.items[0]?.key).toBe('ex-1');

      await vi.advanceTimersByTimeAsync(3_500);
      expect(gapAttempts).toBe(3);
      expect(entry.view.isBridgingGap()).toBe(false);
      const diskAfterExhaust = await readHistoryDisk(auth);
      expect(diskAfterExhaust?.items).toHaveLength(15);
      expect(diskAfterExhaust?.items[0]?.key).toBe('ex-26');
      expect(diskAfterExhaust?.items.at(-1)?.key).toBe('ex-40');
      release();
    } finally {
      vi.useRealTimers();
    }
  });
  it('persists a stitched window without hiding a concurrent latest refresh failure', async () => {
    vi.useFakeTimers();
    setMobileAuthOwner('gap-failed-refresh');
    const device = 'host';
    const session = 'refresh-error';
    const authority = historyDiskAuthority(device, session);
    const rows = (from: number, to: number): RemoteMessage[] => Array.from({ length: to - from + 1 }, (_, index) => {
      const id = from + index;
      return { id: 'row-' + id, clientId: 'row-' + id, sessionId: session, role: 'user', content: String(id),
        toolUseId: null, agentMeta: null, createdAt: new Date(1_700_000_000_000 + id * 1_000).toISOString() };
    });
    const page = (from: number, to: number) => ({
      version: 1 as const, items: projectHistoryView(rows(from, to), false), hasMore: true, nextCursor: 'row-' + from,
    });
    const saved = snapshot('prior');
    await writeHistoryDisk(authority, { ...saved, items: page(1, 4).items, hasMore: false, nextCursor: null });
    let releaseOlder!: (value: ReturnType<typeof page>) => void;
    const older = new Promise<ReturnType<typeof page>>(resolve => { releaseOlder = resolve; });
    const refreshError = new Error('latest timed out');
    let latestRequests = 0;
    const source = {
      ...transport(),
      readHistoryView: vi.fn(async (_session: string, before?: string) => {
        if (before) return older;
        if (latestRequests++ === 0) return page(7, 8);
        throw refreshError;
      }),
    };
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: device, sessionId: session, deviceName: 'PC' } });
    const entry = getRemoteHistoryView(device, session, source);
    let settleCache!: () => void;
    const cacheSettled = new Promise<void>(resolve => { settleCache = resolve; });
    releases.push(mountRemoteHistoryView(entry, source, true, settleCache));
    await cacheSettled;
    await entry.view.refresh();
    await entry.view.refresh();
    expect(entry.view.getSnapshot().error).toBe(refreshError);
    expect(entry.view.isBridgingGap()).toBe(true);
    releaseOlder(page(4, 6));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(entry.view.getSnapshot().error).toBe(refreshError);
    expect(entry.view.isBridgingGap()).toBe(false);
    expect((await readHistoryDisk(authority))?.items.map(item => item.key)).toEqual(rows(1, 8).map(row => row.id));
  });
  it('wires production history disk cache to document storage and does not pin evicted items in memory', async () => {
    setMobileAuthOwner('prod-wiring');

    const stable = snapshot('expand-test');
    const authExpand = historyDiskAuthority('d', 'expand-test');
    expect(await writeHistoryDisk(authExpand, stable)).toBe(true);
    expect(gate.ioCalls[0]).toEqual({ dir: 'history-views-v1', options: { storage: 'document' } });
    const writesBeforeExpand = gate.writeCount;
    const expandedSnap: HistoryViewSnapshot<RemoteMessage> = {
      ...stable,
      expanded: new Set(['work-1']),
    };
    expect(await writeHistoryDisk(authExpand, expandedSnap)).toBe(true);
    expect(gate.writeCount).toBeGreaterThan(writesBeforeExpand);

    const writeBatch = async () => {
      const batch: Array<WeakRef<object>> = [];
      for (let i = 0; i < 30; i += 1) {
        const snap = snapshot(`gc-task-${i}`);
        batch.push(new WeakRef(snap.items), new WeakRef(snap.items[0]!));
        await writeHistoryDisk(historyDiskAuthority('d', `gc-${i}`), snap);
      }
      return batch;
    };
    const refs = await writeBatch();
    let forceGc = (globalThis as { gc?: () => void }).gc;
    if (!forceGc) {
      v8.setFlagsFromString('--expose-gc');
      forceGc = vm.runInNewContext('gc') as () => void;
    }
    expect(forceGc).toBeTypeOf('function');
    await nextEventLoopTurn();
    forceGc!();
    await nextEventLoopTurn();
    forceGc!();
    expect(refs.filter(ref => ref.deref() !== undefined).length).toBe(0);
  });

  it.each([
    { budgetMs: 0, delayMs: 0, passes: 0 },
    { budgetMs: 1_000, delayMs: 1_000, passes: 0 },
    { budgetMs: 500, delayMs: 0, passes: 1 },
  ])('starts $passes cache passes for a $budgetMs ms grant after $delayMs ms', async ({ budgetMs, delayMs, passes }) => {
    vi.useFakeTimers();
    const { flushBackgroundDiskCaches } = await import('@/session/historyDiskBackgroundFlush');
    const end = vi.fn();
    const flusher = vi.fn();
    const unregister = registerBackgroundCacheFlusher('background-expiry-test', flusher);
    try {
      const pending = flushBackgroundDiskCaches({
        beginWork: async () => {
          if (delayMs) await new Promise<void>((resolve) => { setTimeout(resolve, delayMs); });
          return { budgetMs, end };
        },
        trigger: 'background',
      });
      await vi.advanceTimersByTimeAsync(delayMs + 1);
      await pending;
      expect(flusher).toHaveBeenCalledTimes(passes);
      expect(end).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
      vi.useRealTimers();
    }
  });

  it('keeps a parked snapshot for the next flush when the background grant expires', async () => {
    setMobileAuthOwner('expired-grant');
    const { flushBackgroundDiskCaches } = await import('@/session/historyDiskBackgroundFlush');
    const authority = historyDiskAuthority('host', 'task');
    const original = snapshot('parked during expiration');
    const end = vi.fn();
    parkHistoryDiskWrite(authority, original);

    await flushBackgroundDiskCaches({
      beginWork: async () => ({ budgetMs: 0, end }),
      trigger: 'background',
    });
    expect(end).toHaveBeenCalledTimes(1);
    expect(await readHistoryDisk(authority)).toBeNull();

    await flushBackgroundDiskCaches({ trigger: 'manual' });
    expect(await readHistoryDisk(authority)).toMatchObject({ items: original.items });
  });

  it('caps background disk cache flush within granted iOS budget and always ends background work', async () => {
    vi.useFakeTimers();
    const { flushBackgroundDiskCaches } = await import('@/session/historyDiskBackgroundFlush');
    const events: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => events.push({ level, scope, args }));
    const ended = vi.fn();
    const unregisterStalled = registerBackgroundCacheFlusher('stalled-test-flusher', () => new Promise<void>(() => {}));
    try {
      const pending = flushBackgroundDiskCaches({
        beginWork: async () => ({ budgetMs: 3_000, end: ended }),
        trigger: 'background',
      });
      await vi.advanceTimersByTimeAsync(2_600);
      await pending;
      expect(ended).toHaveBeenCalledTimes(1);
      const flushLog = events.find((e) => e.args[0] === 'background cache flush');
      expect(flushLog).toBeDefined();
      expect((flushLog!.args[1] as { timedOut?: boolean }).timedOut).toBe(true);
    } finally {
      unregisterStalled();
      setMobileDebugSink(undefined);
      vi.useRealTimers();
    }
  });
});

it('separates history preparation from serialization and decoding', async () => {
  setMobileAuthOwner('disk-timing');
  const authority = historyDiskAuthority('host', 'task');
  const original = snapshot('example');
  let now = 0;
  const work = startStallWork(() => ++now);
  try {
    expect(await writeHistoryDisk(authority, original)).toBe(true);
    const write = work.take();
    expect(write?.history_fit).toBeGreaterThan(0);
    expect(write?.history_json).toBe(1);
    expect(await readHistoryDisk(authority)).toMatchObject({ items: original.items });
    expect(work.take()).toMatchObject({ history_json: 1, history_fit: 0 });
  } finally {
    work.stop();
  }
});

it('times the comparison that keeps unchanged history items on refresh', () => {
  const entry = getRemoteHistoryView('host', 'compare-task', {
    readHistoryView: vi.fn(), readWorkDetails: vi.fn(), setHistoryExpanded: vi.fn(async () => undefined),
  });
  entry.view.setActive(false);
  entry.view.applyPrefetchedSnapshot(snapshot('example'));
  const loaded = entry.view.getSnapshot().items;
  expect(loaded.length).toBeGreaterThan(0);
  let now = 0;
  const work = startStallWork(() => ++now);
  try {
    entry.view.applyPrefetchedSnapshot(snapshot('example'));
    expect(entry.view.getSnapshot().items).toBe(loaded);
    expect(work.take()?.history_compare).toBe(loaded.length);
  } finally {
    work.stop();
  }
});
