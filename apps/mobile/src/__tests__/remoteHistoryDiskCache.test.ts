import { MAX_RECENT_TASKS, rememberRecentTask } from '@/session/recentTasks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HistoryViewController, projectHistoryView, type HistoryViewSnapshot, type HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearHistoryDisk, flushParkedHistoryDiskWrites, historyDiskAuthority, parkHistoryDiskWrite, readHistoryDisk,
  writeHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { startHistoryDiskBackgroundFlush } from '@/session/historyDiskBackgroundFlush';
import type { RemoteMessage } from '@/session/types';
import { clearRemoteHistoryViews, findRemoteHistoryView, getRemoteHistoryView,
  mountRemoteHistoryView } from '@/session/remoteHistoryViews';

const files = vi.hoisted(() => new Map<string, string>());
// Holds the next disk write open so a test can act while it is in flight.
const gate = vi.hoisted(() => ({ holdNext: false, release: null as null | (() => void) }));
const appState = vi.hoisted(() => new Set<(state: string) => void>());
vi.mock('react-native', () => ({ AppState: { addEventListener: (_event: string, listener: (state: string) => void) => {
  appState.add(listener);
  return { remove: () => { appState.delete(listener); } };
} } }));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async (name: string) => files.get(name) ?? null,
  write: async (name: string, value: string) => {
    if (gate.holdNext) { gate.holdNext = false; await new Promise<void>(resolve => { gate.release = resolve; }); }
    files.set(name, value);
  },
  remove: async (name: string) => { files.delete(name); },
  files: async () => [...files.keys()],
}) }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
const snapshot = (text: string): HistoryViewSnapshot<RemoteMessage> => ({
  items: projectHistoryView([{ id: 'a', clientId: 'a', role: 'assistant', content: text,
    createdAt: '2026-09-08T00:00:00Z', sessionId: 's', toolUseId: null, agentMeta: null }], false),
  details: new Map(), expanded: new Set(), hasMore: true, nextCursor: 'older', ready: true,
  loading: false, error: null,
});
const releases: Array<() => void> = [];
function mount(entry: ReturnType<typeof getRemoteHistoryView>, source: ReturnType<typeof transport>) {
  rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: entry.deviceId, sessionId: entry.sessionId, deviceName: 'PC' } });
  const release = mountRemoteHistoryView(entry, source, true);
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
afterEach(async () => { releases.splice(0).forEach(release => release()); clearRemoteHistoryViews(); await clearHistoryDisk(); setMobileAuthOwner(null); });
describe('persistent history integration', () => {
  // Android back-navigation stall (v0.1.150 emulator, 300-800 messages: 2-8 s on the way back,
  // GC 0.45-1.96 s): blur wrote the snapshot synchronously and unmount wrote it again. Entry:
  // mountRemoteHistoryView + the real disk cache over an in-memory IO. Leaving writes nothing;
  // the background flush writes once; a newer write for the task replaces the parked one.
  // Minimal failure: leave a task with a pending debounce -> immediate disk write. Tier: unit.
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

    // A read-ahead after leaving is newer than the parked snapshot; the flush must not undo it.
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
  // PR #14249 review: the flush took every parked snapshot up front, so a direct write for task B
  // during task A's write was then overwritten by B's older parked snapshot (stale cold start,
  // outbox-released messages missing offline). Minimal failure: park A and B, write B while A's
  // write is in flight -> B ends with the parked snapshot. Tier: unit.
  it('does not let a parked snapshot overwrite a newer write made while the flush runs', async () => {
    setMobileAuthOwner('flush-race');
    const a = historyDiskAuthority('d', 'task-a');
    const b = historyDiskAuthority('d', 'task-b');
    await readHistoryDisk(a); // Load the store index before holding writes.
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
  // PR #14249 review: the root background listener is registered before the open task page's
  // listener, and the page parks its snapshot (setActive(false) cancels the debounce) only in
  // its own listener. Flushing synchronously missed the task the user was reading when pressing
  // Home. Entry: startHistoryDiskBackgroundFlush + mountRemoteHistoryView with listeners in that
  // order. Minimal failure: background while the debounce is pending -> nothing written. Tier: unit.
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
  it('restores an evicted sixth task from disk without a network request', async () => {
    setMobileAuthOwner('five-task-cache');
    const source = transport();
    const entry = getRemoteHistoryView('d', 'saved-task', source);
    const leave = mount(entry, source);
    await entry.view.refresh();
    leave();
    for (let i = 0; i < MAX_RECENT_TASKS; i++) {
      rememberRecentTask({ pathname: '/sessions/[sessionId]', params: {
        deviceId: 'd', deviceName: 'PC', sessionId: `recent-${i}`,
      } });
    }
    expect(findRemoteHistoryView('d', 'saved-task')).toBeUndefined();
    // Eviction writes the parked snapshot right after the navigation that caused it.
    await vi.waitFor(async () => expect(await readHistoryDisk(historyDiskAuthority('d', 'saved-task'))).not.toBeNull());
    const offline = transport();
    const reopened = getRemoteHistoryView('d', 'saved-task', offline);
    expect(reopened.view).not.toBe(entry.view);
    reopened.view.setNetworkAvailable(false);
    mount(reopened, offline);
    await vi.waitFor(() => expect(reopened.view.getSnapshot().ready).toBe(true));
    expect(JSON.stringify(reopened.view.getSnapshot().items)).toContain('network');
    expect(offline.readHistoryView).not.toHaveBeenCalled();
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
    // Leaving parks the snapshot; going to the background writes it.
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
  it('skips oversized snapshots before serializing complete details', async () => {
    setMobileAuthOwner('a');
    const auth = historyDiskAuthority('d', 's');
    const value = snapshot('small');
    const toJSON = vi.fn(() => { throw new Error('must not serialize'); });
    value.details = new Map([['huge', { messages: [{ content: 'x'.repeat(2 * 1024 * 1024), toJSON }],
      complete: true, loading: false, error: null, revision: 'r', lastMessageId: 'a' }]]) as unknown as typeof value.details;
    await writeHistoryDisk(auth, value);
    expect(toJSON).not.toHaveBeenCalled();
    expect(await readHistoryDisk(auth)).toBeNull();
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
    await writeHistoryDisk(auth, value);
    const restored = (await readHistoryDisk(auth))!;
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
    // The network page is still on its way; the disk copy is what the user sees first.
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
  // 测试价值：验证 mountRemoteHistoryView 在磁盘缓存检查（命中/未命中）结束后才触发 onCacheSettled，
  // 防止重进常驻对话时在读盘空窗期提前把截断的 rawMessages 灌入列表；覆盖缺口：此前无 onCacheSettled 契约测试，tier unit。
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
});
