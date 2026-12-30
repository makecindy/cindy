import { MAX_RECENT_TASKS, rememberRecentTask } from '@/session/recentTasks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { InvokeScheduler } from '@cindy/device-link';
import { displayedHistorySnapshot, projectHistoryView, type HistoryViewPage, type HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import { setStructuredDiagnosticSink } from '../debug/structuredDiagnosticEvents';
import { clearRemoteHistoryViews, countHeldHistoryMessages, countRemoteHistoryHolders, findRemoteHistoryView,
  getRemoteHistoryView, mountRemoteHistoryView } from '../session/remoteHistoryViews';
import { remoteSessionStore } from '../session/remoteSessionStore';
import { clearComposerDraft, saveComposerDraft } from '../session/composerDraftStore';
import { companionReplyQuoteScope, getPendingCompanionReplyQuote, setPendingCompanionReplyQuote } from '../session/companionReplyQuote';
import { buildMobileHistoryRenderItems } from '../session/mobileHistoryRender';
import { setMobileDebugSink } from '../debug/mobileDebugLog';
import type { RemoteMessage, RemoteSession } from '../session/types';

const page = (content = 'unchanged answer'): HistoryViewPage<RemoteMessage> => ({ version: 1,
  items: projectHistoryView([{ id: 'a', clientId: 'a', sessionId: 's', role: 'assistant',
    content, toolUseId: null, agentMeta: null, createdAt: '2026-09-08T00:00:00Z' }], false),
  hasMore: false, nextCursor: null });
const reader = () => ({ readHistoryView: vi.fn(async () => page()),
  readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
  setHistoryExpanded: vi.fn(async () => undefined) });
const releases: Array<() => void> = [];
function mount(entry: ReturnType<typeof getRemoteHistoryView>, source = reader()) {
  rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: entry.deviceId, sessionId: entry.sessionId, deviceName: 'PC' } });
  const release = mountRemoteHistoryView(entry, source, true);
  releases.push(release);
  return () => { releases.splice(releases.indexOf(release), 1); release(); };
}
afterEach(() => {
  setStructuredDiagnosticSink(null);
  releases.splice(0).forEach(release => release()); clearRemoteHistoryViews();
});

describe('history reentry', () => {
  it('clears a pending companion quote only when its message is explicitly deleted', () => {
    const scope = companionReplyQuoteScope('quote-device', 'quote-session');
    const quote = { clientId: 'target', role: 'assistant' as const, excerpt: 'Quoted answer' };
    setPendingCompanionReplyQuote(scope, quote);
    try {
      remoteSessionStore.applyRemotePush('another-device', 'local-db:messages:deleted', {
        sessionId: 'quote-session', clientIds: ['target'],
      });
      remoteSessionStore.applyRemotePush('quote-device', 'local-db:messages:deleted', {
        sessionId: 'quote-session', clientIds: ['other-message'],
      });
      expect(getPendingCompanionReplyQuote(scope)).toBe(quote);
      remoteSessionStore.applyRemotePush('quote-device', 'local-db:messages:deleted', {
        sessionId: 'quote-session', clientIds: ['target'],
      });
      expect(getPendingCompanionReplyQuote(scope)).toBeNull();
    } finally {
      setPendingCompanionReplyQuote(scope, null);
    }
  });

  it.each(['invoke', 'push', 'initial-invoke', 'initial-push'])('retires deleted history through %s without another notification', async (operation) => {
    const source = reader();
    let settle!: (value: HistoryViewPage<RemoteMessage>) => void;
    const delayed = new Promise<HistoryViewPage<RemoteMessage>>(resolve => { settle = resolve; });
    source.readHistoryView.mockImplementationOnce(() => delayed);
    const entry = getRemoteHistoryView('delete-device', 'delete-session', source);
    mount(entry, source);
    const pending = entry.view.refresh();
    if (!operation.startsWith('initial')) { settle(page('deleted')); await pending; }
    const other = getRemoteHistoryView('other-device', 'delete-session', reader());
    mount(other); await other.view.refresh();
    source.readHistoryView.mockResolvedValue({ ...page(), items: [] });
    if (operation.endsWith('push')) {
      remoteSessionStore.applyRemotePush('delete-device', 'local-db:messages:deleted', {
        sessionId: 'delete-session', clientIds: ['a'],
      });
    } else remoteSessionStore.removeMessages('delete-session', ['a'], 'delete-device');
    expect(entry.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
    expect(other.view.getSnapshot().ready).toBe(true);
    settle(page('deleted')); await pending;
    expect(entry.view.getSnapshot().items).toEqual([]);
    expect(entry.view.isActive()).toBe(true);
    await entry.view.refresh();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: true, items: [] });
  });

  it('retries the projection when a downgraded task is entered again', async () => {
    const source = reader();
    source.readHistoryView.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded'));
    const entry = getRemoteHistoryView('d', 'downgraded', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    expect(String(entry.view.getSnapshot().error)).toContain('UNSUPPORTED_CAPABILITY');
    await entry.view.refresh();
    expect(source.readHistoryView).toHaveBeenCalledTimes(1);
    release();
    mount(entry, source);
    await entry.view.refresh();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: true, error: null });
    expect(JSON.stringify(entry.view.getSnapshot().items)).toContain('unchanged answer');
  });

  it.each([
    ['[UNSUPPORTED_CAPABILITY] private words', 'unsupported_capability'],
    ['[UNSUPPORTED_CAPABILITY] History view scan budget exceeded: private words', 'scan-budget'],
    ['[UNSUPPORTED_CAPABILITY] History page would split tool context: private words', 'split-context'],
    ['[CHANNEL_NOT_ALLOWED] private words', 'channel_not_allowed'],
    ['No handler registered for private words', 'not_registered'],
  ])('reports a loaded window discarded on screen once: %s', async (message, action) => {
    const sink = vi.fn();
    setStructuredDiagnosticSink(sink);
    const source = reader();
    const entry = getRemoteHistoryView('d', 'private-task', source);
    mount(entry, source);
    await entry.view.refresh();
    source.readHistoryView.mockRejectedValue(new Error(message));
    await entry.view.refresh();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
    await entry.view.refresh();
    expect(sink).toHaveBeenCalledOnce();
    expect(sink.mock.calls[0]?.[0]).toMatchObject({
      code: 'MOBILE_HISTORY_FALLBACK', meta: { action, previousItemCount: 1 },
    });
    expect(JSON.stringify(sink.mock.calls)).not.toMatch(/private words|private-task/);
  });

  describe('a loaded window the computer stops serving', () => {
    const raw = { id: 'raw', clientId: 'raw', sessionId: 's', role: 'assistant', content: 'plain message',
      toolUseId: null, agentMeta: null, createdAt: '2026-09-08T00:01:00Z' } as RemoteMessage;
    const refuse = async (message: string) => {
      const source = reader();
      const entry = getRemoteHistoryView('d', 's', source);
      mount(entry, source);
      await entry.view.refresh();
      const loaded = entry.view.getSnapshot().items;
      source.readHistoryView.mockRejectedValue(new Error(message));
      await entry.view.refresh();
      return { entry, source, loaded, shown: () => displayedHistorySnapshot(entry.view.getSnapshot()) };
    };
    beforeEach(() => remoteSessionStore.clear());
    afterEach(() => remoteSessionStore.clear());

    it.each([
      '[UNSUPPORTED_CAPABILITY] History view scan budget exceeded',
      '[UNSUPPORTED_CAPABILITY] History page would split tool context',
      '[CHANNEL_NOT_ALLOWED] History view is unavailable',
    ])('stays on screen until plain messages arrive: %s', async (message) => {
      const { entry, loaded, shown } = await refuse(message);
      expect(shown()).toMatchObject({ ready: true, stale: true, error: null });
      expect(shown().items).toBe(loaded);
      remoteSessionStore.hydrateMessagesIfEmpty('s', [raw]);
      entry.view.setActive(false);
      entry.view.setActive(true);
      expect(shown().items).toBe(loaded);
      remoteSessionStore.setLatestMessageWindow('s', [raw]);
      expect(shown()).toMatchObject({ ready: false, items: [] });
      expect(remoteSessionStore.getMessages('s').map(row => row.clientId)).toEqual(['raw']);
    });

    it('gives way to a full replacement and to a recovered window', async () => {
      const replaced = await refuse('[UNSUPPORTED_CAPABILITY] budget');
      remoteSessionStore.setMessages('s', [raw]);
      expect(replaced.shown()).toMatchObject({ ready: false, items: [] });
      clearRemoteHistoryViews();
      const recovered = await refuse('[CHANNEL_NOT_ALLOWED] unavailable');
      await recovered.entry.view.refresh();
      expect(recovered.shown().items).toBe(recovered.loaded);
      recovered.source.readHistoryView.mockResolvedValue(page('fresh answer'));
      await recovered.entry.view.refresh();
      expect(recovered.shown()).toBe(recovered.entry.view.getSnapshot());
      expect(JSON.stringify(recovered.shown().items)).toContain('fresh answer');
    });

    it('never brings back messages the user deleted', async () => {
      const { shown } = await refuse('[UNSUPPORTED_CAPABILITY] budget');
      remoteSessionStore.removeMessages('s', ['a'], 'd');
      expect(shown()).toMatchObject({ ready: false, items: [] });
    });
  });

  it('stays silent when nothing was loaded, a read fails for now, or the user empties the task', async () => {
    const sink = vi.fn();
    setStructuredDiagnosticSink(sink);
    const unsupported = reader();
    unsupported.readHistoryView.mockRejectedValue(new Error('[CHANNEL_NOT_ALLOWED] unavailable'));
    const older = getRemoteHistoryView('d', 'older-host', unsupported);
    mount(older, unsupported);
    await older.view.refresh();

    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    source.readHistoryView.mockRejectedValueOnce(new Error('temporary timeout'));
    await entry.view.refresh();
    remoteSessionStore.invalidateSessionMessageWindow('s', 'd');
    await entry.view.refresh();
    remoteSessionStore.removeMessages('s', ['a'], 'd');
    await entry.view.refresh();
    release();
    remoteSessionStore.removeDevice('d');
    expect(sink).not.toHaveBeenCalled();
  });

  it('stays silent when the discarded window is not on any screen', async () => {
    const sink = vi.fn();
    setStructuredDiagnosticSink(sink);
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    entry.view.setActive(true);
    await entry.view.refresh();
    expect(entry.view.getSnapshot().items).toHaveLength(1);
    source.readHistoryView.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] budget'));
    await entry.view.refresh();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
    entry.view.setActive(false);
    expect(sink).not.toHaveBeenCalled();
  });

  it('counts user resets separately from a discarded window', async () => {
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    mount(entry, source);
    await entry.view.refresh();
    source.readHistoryView.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] budget'));
    await entry.view.refresh();
    expect(entry.resets).toBe(0);
    remoteSessionStore.invalidateSessionMessageWindow('s', 'd');
    expect(entry.resets).toBe(1);
  });

  it('counts the screens using history, the windows nobody uses and every message they hold', async () => {
    const [message] = projectHistoryView(page().items.flatMap(item => item.type === 'messages' ? item.messages : []), false)
      .flatMap(item => item.type === 'messages' ? item.messages : []);
    const work = (key: string): HistoryWorkSummary => ({
      key, firstMessageId: key, lastMessageId: key, startedAtMs: 1, endedAtMs: 2, isStreaming: false,
      messageCount: 3, toolCount: 1, revision: 'r1',
    });
    const source = { ...reader(), readHistoryView: vi.fn(async (): Promise<HistoryViewPage<RemoteMessage>> => ({
      version: 1, hasMore: false, nextCursor: null, items: [
        { type: 'messages', key: 'a', messages: [message!, message!] },
        { type: 'work', key: 'open', summary: work('open'), children: [{ type: 'messages', key: 'b', messages: [message!] }] },
        { type: 'work', key: 'folded', summary: work('folded') },
      ],
    })), readWorkDetails: vi.fn(async () => ({
      version: 1 as const, messages: [message!, message!, message!], hasMore: false, nextCursor: null,
    })) };
    const shown = getRemoteHistoryView('d', 'shown', source);
    mount(shown, source);
    mount(shown, source);
    await shown.view.refresh();
    expect(countHeldHistoryMessages()).toBe(3);
    await shown.view.loadDetails(work('folded'), { allowCollapsed: true });
    expect(countHeldHistoryMessages()).toBe(6);
    const left = getRemoteHistoryView('d', 'left', reader());
    const release = mount(left);
    await left.view.refresh();
    expect(countRemoteHistoryHolders()).toEqual({ historyConsumerCount: 3, detachedCount: 0 });
    release();
    expect(countRemoteHistoryHolders()).toEqual({ historyConsumerCount: 2, detachedCount: 1 });
    expect(countHeldHistoryMessages()).toBe(7);
  });

  it.each([
    { read: 'latest', source: 'fallback' },
    { read: 'older', source: 'failed' },
  ] as const)('logs why a $read page could not be read', async ({ read, source }) => {
    const history = reader();
    if (read === 'older') history.readHistoryView.mockResolvedValueOnce({ ...page(), hasMore: true, nextCursor: 'a' });
    history.readHistoryView.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded'));
    const entry = getRemoteHistoryView('log-device-id', 'log-session-id', history);
    mount(entry, history);
    const warnings: unknown[] = [];
    setMobileDebugSink((level, scope, args) => { if (level === 'warn') warnings.push([scope, ...args]); });
    try {
      await entry.view.refresh();
      if (read === 'older') await entry.view.loadOlder();
    } finally { setMobileDebugSink(undefined); }
    expect(warnings).toEqual([['recovery', 'history view changed', expect.objectContaining({ hostRef: 'log-devi', sessionRef: 'log-sess',
      source, previousItemCount: read === 'older' ? 1 : 0, itemCount: read === 'older' ? 1 : 0,
      failure: { read, code: 'UNSUPPORTED_CAPABILITY', reason: 'scan-budget' } })]]);
  });

  it('does not register abandoned renders', () => {
    getRemoteHistoryView('d', 's', reader());
    expect(findRemoteHistoryView('d', 's')).toBeUndefined();
  });
  it('reuses ready content on reopen and preserves identities through unchanged background validation', async () => {
    const first = reader();
    const entry = getRemoteHistoryView('d', 's', first);
    const release = mount(entry, first);
    await entry.view.refresh();
    const items = entry.view.getSnapshot().items;
    release();
    const next = reader();
    let resolve!: (value: HistoryViewPage<RemoteMessage>) => void;
    next.readHistoryView.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const reopened = getRemoteHistoryView('d', 's', next);
    expect(reopened.view).toBe(entry.view);
    mount(reopened, next);
    expect(reopened.view.getSnapshot()).toMatchObject({ ready: true, loading: false });
    expect(next.readHistoryView).not.toHaveBeenCalled();
    expect(reopened.view.getSnapshot().items).toBe(items);
    const sync = reopened.view.refresh(false, true);
    resolve(page());
    await sync;
    expect(reopened.view.getSnapshot().items).toBe(items);
    expect(first.readHistoryView).toHaveBeenCalledTimes(1);
    expect(next.readHistoryView).toHaveBeenCalledTimes(1);
  });

  it.each(['blur', 'offline'])('withdraws a waiting read on %s without delaying the next visit', async transition => {
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    mount(entry, source);
    let signal: AbortSignal | undefined;
    source.readHistoryView.mockImplementationOnce((...args: [string?, string?, AbortSignal?]) => {
      signal = args[2];
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal?.reason)));
    });
    const waiting = entry.view.refresh();
    if (transition === 'blur') entry.view.setActive(false);
    else entry.view.setNetworkAvailable(false);
    expect(signal?.aborted).toBe(true);
    entry.view.setActive(true);
    entry.view.setNetworkAvailable(true);
    await Promise.all([waiting, entry.view.refresh()]);
    expect(source.readHistoryView).toHaveBeenCalledTimes(2);
    expect(entry.view.getSnapshot()).toMatchObject({ ready: true, stale: false, error: null });
  });

  it.each(['leave', 'offline'])('withdraws a queued older page on %s before it reaches the host', async transition => {
    const source = reader();
    source.readHistoryView.mockResolvedValueOnce({ ...page(), hasMore: true, nextCursor: 'a' });
    const entry = getRemoteHistoryView('d', 's', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    const scheduler = new InvokeScheduler();
    const gate = Promise.withResolvers<void>();
    const busy = Array.from({ length: 12 }, () => scheduler.run('d', 'foreground', 30_000, () => gate.promise));
    const dispatch = vi.fn(async () => page());
    source.readHistoryView.mockImplementationOnce((...args: [string?, string?, AbortSignal?]) =>
      scheduler.run('d', 'foreground', 30_000, dispatch,
        { channel: 'local-db:messages:view', source: 'mobile', request: 'older' }, args[2]));
    const waiting = entry.view.loadOlder();
    try {
      expect(scheduler.snapshot('d').queued).toBe(1);
      if (transition === 'leave') release();
      else entry.view.setNetworkAvailable(false);
      expect(scheduler.snapshot('d').queued).toBe(0);
    } finally {
      gate.resolve();
      await Promise.all([...busy, waiting]);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: true, loading: false, error: null, nextCursor: 'a' });
    if (transition === 'leave') mount(entry, source);
    else entry.view.setNetworkAvailable(true);
    await entry.view.loadOlder();
    expect(source.readHistoryView).toHaveBeenLastCalledWith('s', 'a', expect.any(AbortSignal));
    expect(entry.view.getSnapshot()).toMatchObject({ ready: true, loading: false, error: null, hasMore: false });
  });

  it('does not let a pre-blur response overwrite cached content or the reactivated generation', async () => {
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    const items = entry.view.getSnapshot().items;
    let resolve!: (value: HistoryViewPage<RemoteMessage>) => void;
    source.readHistoryView.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const stale = entry.view.refresh();
    release();
    mount(entry, source);
    const current = entry.view.refresh();
    resolve(page('stale answer'));
    await Promise.all([stale, current]);
    expect(entry.view.getSnapshot().items).toBe(items);
  });

  it('keeps running-task render keys and content through every reentry refresh notification', async () => {
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    const live: RemoteMessage = { id: 'live', clientId: 'live', sessionId: 's', role: 'assistant',
      content: 'still generating', agentMeta: { isStreaming: true }, toolUseId: null,
      createdAt: '2026-09-08T00:00:01Z' };
    const render = () => buildMobileHistoryRenderItems({ view: entry.view,
      snapshot: entry.view.getSnapshot(), messages: [live], streaming: true, sessionId: 's' });
    const before = render();
    const frames: string[] = [];
    const off = entry.view.subscribe(() => frames.push(JSON.stringify(render())));
    release();
    mount(entry, source);
    await entry.view.refresh();
    off();
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) expect(frame).toBe(JSON.stringify(before));
    expect(render().map(item => item.key)).toEqual(before.map(item => item.key));
    expect(JSON.stringify(before)).toContain('unchanged answer');
    expect(JSON.stringify(before)).toContain('still generating');
  });

  it.each(['account', 'device'])('clears retained data at the existing %s boundary, including a late read', async (boundary) => {
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    let resolve!: (value: HistoryViewPage<RemoteMessage>) => void;
    source.readHistoryView.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const stale = entry.view.refresh();
    release();
    if (boundary === 'account') remoteSessionStore.clear();
    else remoteSessionStore.removeDevice('d');
    resolve(page('old account'));
    await stale;
    expect(findRemoteHistoryView('d', 's')).toBeUndefined();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
  });

  it('keeps a mounted reclaimed view registered for subsequent focus and push invalidation', async () => {
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    mount(entry, source);
    await entry.view.refresh();
    entry.view.setActive(false);
    clearRemoteHistoryViews('d', 's');
    expect(findRemoteHistoryView('d', 's')).toBe(entry.view);
    expect(entry.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
    entry.view.setActive(true);
    await entry.view.refresh();
    findRemoteHistoryView('d', 's')!.setActive(false);
    findRemoteHistoryView('d', 's')!.reset();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
  });

  it('isolates device identities and evicts oldest detached views without removing the mounted view', async () => {
    const active = getRemoteHistoryView('other', 's', reader());
    mount(active);
    for (let i = 0; i <= MAX_RECENT_TASKS; i++) {
      const entry = getRemoteHistoryView('d', String(i), reader());
      const release = mount(entry);
      await entry.view.refresh();
      release();
    }
    expect(findRemoteHistoryView('d', '0')).toBeUndefined();
    expect(findRemoteHistoryView('d', String(MAX_RECENT_TASKS))).toBeDefined();
    expect(findRemoteHistoryView('other', 's')).toBe(active.view);
  });

  it('budgets detached views newest first, leaving mounted tasks and recent navigation intact', async () => {
    const open = async (id: string, chars: number) => {
      const source = reader();
      source.readHistoryView.mockResolvedValue(page(id.repeat(chars)));
      const entry = getRemoteHistoryView('d', id, source);
      const release = mount(entry, source);
      await entry.view.refresh();
      return release;
    };
    const keepMounted = await open('a', 17 * 1024 * 1024);
    (await open('b', 9 * 1024 * 1024))();
    (await open('c', 9 * 1024 * 1024))();
    expect(findRemoteHistoryView('d', 'a')?.isActive()).toBe(true);
    expect(findRemoteHistoryView('d', 'b')).toBeUndefined();
    expect(findRemoteHistoryView('d', 'c')).toBeDefined();
    keepMounted();
    expect(findRemoteHistoryView('d', 'a')).toBeUndefined();
    expect(findRemoteHistoryView('d', 'c')).toBeDefined();
  });

  it('keeps large histories with the five resident lists and drops them on shared eviction', async () => {
    const source = reader();
    source.readHistoryView.mockResolvedValue(page('x'.repeat(3 * 1024 * 1024)));
    const entry = getRemoteHistoryView('d', 's', source);
    const release = mount(entry, source);
    await entry.view.refresh();
    release();
    expect(findRemoteHistoryView('d', 's')).toBe(entry.view);
    for (let i = 0; i < MAX_RECENT_TASKS; i++) {
      rememberRecentTask({ pathname: '/sessions/[sessionId]', params: {
        deviceId: 'd', deviceName: 'PC', sessionId: `replacement-${i}`,
      } });
    }
    expect(findRemoteHistoryView('d', 's')).toBeUndefined();
  });

  it('invalidates cached pre-rewind content even after leaving the screen', async () => {
    const entry = getRemoteHistoryView('d', 's', reader());
    const release = mount(entry);
    await entry.view.refresh();
    release();
    remoteSessionStore.invalidateSessionMessageWindow('s', 'd');
    expect(entry.view.getSnapshot()).toMatchObject({ items: [], ready: false });
    const reopened = getRemoteHistoryView('d', 's', reader());
    expect(reopened.view.getSnapshot().items).toEqual([]);
  });

  it('keeps an opened scheduled task readable after the app goes to the background', async () => {
    remoteSessionStore.upsertDeviceSession('d', 'desktop', {
      id: 's', source: 'scheduler', status: 'active', createdAt: '2026-09-08T00:00:00Z',
      updatedAt: '2026-09-08T00:00:00Z', title: 's',
    } as RemoteSession);
    const entry = getRemoteHistoryView('d', 's', reader());
    mount(entry);
    const authority = remoteSessionStore.enterSessionMessageDetail('s');
    await entry.view.refresh();
    const items = entry.view.getSnapshot().items;
    entry.view.setActive(false);
    remoteSessionStore.leaveSessionMessageDetail('s', 'app-background', authority);
    expect(remoteSessionStore.releaseSessionRuntimeState('s', { reason: 'app-background' })).toBe(true);
    expect(entry.view.getSnapshot()).toMatchObject({ items, ready: true });
    expect(findRemoteHistoryView('d', 's')).toBe(entry.view);
  });

  it('retains ready content on transient failure but accepts real authoritative changes', async () => {
    const source = reader();
    const entry = getRemoteHistoryView('d', 's', source);
    mount(entry, source);
    await entry.view.refresh();
    const items = entry.view.getSnapshot().items;
    source.readHistoryView.mockRejectedValueOnce(new Error('temporary timeout'));
    await entry.view.refresh();
    expect(entry.view.getSnapshot().ready).toBe(true);
    expect(entry.view.getSnapshot().items).toBe(items);
    source.readHistoryView.mockResolvedValueOnce(page('corrected answer'));
    await entry.view.refresh();
    expect(entry.view.getSnapshot().items).not.toBe(items);
    expect(JSON.stringify(entry.view.getSnapshot().items)).toContain('corrected answer');
  });

  it.each(['deleted', 'archived'] as const)('clears a retained view when the store receives %s directly', async (status) => {
    remoteSessionStore.upsertDeviceSession('d', 'desktop', { id: 's', status: 'active',
      createdAt: '2026-09-08T00:00:00Z', updatedAt: '2026-09-08T00:00:00Z', title: 's' } as RemoteSession);
    const entry = getRemoteHistoryView('d', 's', reader());
    const release = mount(entry);
    await entry.view.refresh();
    release();
    remoteSessionStore.applySessionPatch('d', 's', { status });
    expect(findRemoteHistoryView('d', 's')).toBeUndefined();
    expect(entry.view.getSnapshot()).toMatchObject({ ready: false, items: [] });
  });

  it('ordinary screen focus uses activation rather than destructive reset', () => {
    const source = readFileSync(new URL('../../app/sessions/[sessionId].tsx', import.meta.url), 'utf8');
    const focus = source.slice(source.indexOf('const unfilteredHistoryView = useRemoteHistoryView'), source.indexOf('const historyHandoff ='));
    expect(focus).toContain('historyView.view.setActive(true)');
    expect(focus).not.toContain('.reset()');
    expect(source).toContain('options.replaceMessages && historyView.view.getSnapshot().ready');
  });

  it('evicts non-visible idle draft sessions as tier-2 once global message budget is exceeded', () => {
    remoteSessionStore.clear();
    const makeRows = (sessionId: string, count: number): RemoteMessage[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${sessionId}-${idx}`,
        clientId: `${sessionId}-${idx}`,
        sessionId,
        role: 'assistant',
        content: 'payload',
        toolUseId: null,
        agentMeta: null,
        createdAt: `2026-09-08T00:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}Z`,
      }));
    saveComposerDraft('draft-old', 'unsent text');
    try {
      remoteSessionStore.setMessages('draft-old', makeRows('draft-old', 30));
      remoteSessionStore.setMessages('plain-old', makeRows('plain-old', 30));
      for (let i = 0; i < 30; i += 1) {
        const sid = `draft-extra-${i}`;
        saveComposerDraft(sid, 'unsent text');
        remoteSessionStore.setMessages(sid, makeRows(sid, 30));
      }
      expect(remoteSessionStore.getMessages('plain-old')).toHaveLength(0);
      expect(remoteSessionStore.getMessages('draft-old')).toHaveLength(0);
    } finally {
      clearComposerDraft('draft-old');
      for (let i = 0; i < 30; i += 1) clearComposerDraft(`draft-extra-${i}`);
      remoteSessionStore.clear();
    }
  });
});
