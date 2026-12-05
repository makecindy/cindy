// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const storage = vi.hoisted(() => new Map<string, string>());
const h = vi.hoisted(() => ({
  focused: true, get: vi.fn(), list: vi.fn(), auth: { accountGeneration: 1, user: undefined as { id: string } | undefined },
  push: undefined as undefined | ((device: string, payload: any) => void),
  foreground: undefined as undefined | ((state: string) => void),
  appState: { currentState: 'active', addEventListener: vi.fn() },
  link: { invoke: vi.fn(), connectionEpoch: 1, status: 'online', onRemoteResourceChanged: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
    getAllKeys: vi.fn(async () => [...storage.keys()]),
    multiRemove: vi.fn(async (keys: string[]) => { for (const k of keys) storage.delete(k); }),
  },
}));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('react-native', () => ({ AppState: h.appState }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/remoteResources', () => ({ getRemoteResource: h.get, listRemoteCollection: h.list }));
vi.mock('@/device-link/focusedTopicSubscription', () => ({ startFocusedTopicSubscription: () => () => {} }));
import { usePluginResultCard, usePluginSpawnCards, useSessionPluginResource } from '@/session/usePluginResultCard';
import {
  MAX_PLUGIN_RESOURCE_CACHE_BYTES,
  MAX_PLUGIN_RESOURCE_CACHE_ENTRIES,
  __testing as cacheTesting,
  clearPluginResultCardCache,
  evictPluginResultCardCacheForDevice,
  hydratePluginResultCardCache,
  invalidatePluginResourceCache,
  markPluginResultCardCacheStaleForDevice,
  markPluginResultCardCacheStaleForReleasedTopics,
} from '@/session/pluginResultCardCache';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let current: ReturnType<typeof usePluginResultCard>;
function Probe({ device = 'mac', task = 's', card = 'c', follow = false }: { device?: string; task?: string; card?: string; follow?: boolean }) {
  current = usePluginResultCard(device, task, card, follow); return null;
}
async function render(props = {}) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => { root!.render(createElement(Probe, props)); });
}
const result = (text: string) => ({ display: { title: 'Plugin' }, blocks: [{ id: 'text', primitive: 'markdown', fallbackMarkdown: text }] });
const draft = (supersededBy?: string, overrides: Record<string, unknown> = {}) => ({ display: { title: 'Mail' }, blocks: [
  { id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { pluginId: 'provider', mail: {
    accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc', from: '',
    fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
    attachments: [], state: 'draft', status: 'Saved', sendLabel: 'Send', fromLabel: 'From', supersededBy,
    ...overrides,
  } } },
] });
beforeEach(async () => {
  storage.clear();
  await clearPluginResultCardCache();
  vi.clearAllMocks(); h.focused = true; h.link.status = 'online'; h.auth.accountGeneration = 1; h.auth.user = undefined; h.link.connectionEpoch = 1;
  h.appState.currentState = 'active'; h.get.mockReset().mockResolvedValue(result('done'));
  h.list.mockReset().mockResolvedValue({ collectionId: 'plugin-results', items: [] });
  h.link.onRemoteResourceChanged.mockImplementation((cb) => { h.push = cb; return () => { h.push = undefined; }; });
  h.appState.addEventListener.mockImplementation((_event, cb) => { h.foreground = cb; return { remove() {} }; });
});
afterEach(async () => { act(() => root?.unmount()); root = undefined; await clearPluginResultCardCache(); storage.clear(); vi.useRealTimers(); });

// #14908, unit: mount the real discovery hook, consume its actual resource
// notifications and assert the child IDs the renderer mounts. Existing content
// cache tests start with a known ID, so cannot catch missing child discovery.
describe('spawned plugin cards', () => {
  let children: string[];
  const child = (task: string, id: string) => ({ ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify([task, id]) } });
  function SpawnProbe({ device = 'mac', task = 's', card = 'c' }: { device?: string; task?: string; card?: string }) {
    children = usePluginSpawnCards(device, task, card).callIds; return null;
  }
  async function show(props = {}) {
    root ??= createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(SpawnProbe, props)); });
  }
  // Review regression, unit: a failed discovery previously looked successful
  // beside a loaded root. Exercise the existing card retry entry with no push,
  // then retain confirmed children if a later list read fails. No timer/retry loop.
  it('exposes discovery failure and retries both discovery and root through the card retry', async () => {
    let card!: ReturnType<typeof usePluginResultCard>;
    function CardProbe() { card = usePluginResultCard('mac', 's', 'c', false, true); return null; }
    h.list.mockRejectedValueOnce(new Error('temporary timeout'));
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(CardProbe)); });
    expect(card.blocks).toBeDefined();
    expect(card.error).toBe(true);
    expect(card.spawnCallIds).toEqual([]);
    h.list.mockResolvedValue({ items: [child('s', 'c::sp1')] });
    await act(async () => { card.retry(); });
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(card.error).toBe(false);
    expect(card.spawnCallIds).toEqual(['c::sp1']);
    h.list.mockRejectedValueOnce(new Error('temporary timeout'));
    await act(async () => { card.retry(); });
    expect(card.error).toBe(true);
    expect(card.spawnCallIds).toEqual(['c::sp1']);
    await act(async () => { card.retry(); });
    expect(card.error).toBe(false);
  });
  it('restores persisted children on a fresh mount, pages once and filters foreign refs', async () => {
    h.list.mockResolvedValueOnce({ items: [child('s', 'c::sp1'), child('foreign', 'c::sp2'), child('s', 'other::sp3')], nextCursor: 'c::sp1' })
      .mockResolvedValueOnce({ items: [child('s', 'c::sp2'), child('s', 'c::sp1')] });
    await show();
    expect(children).toEqual(['c::sp1', 'c::sp2']);
    expect(h.list.mock.calls.map(call => [call[4], call[5]])).toEqual([['["s","c"]', undefined], ['["s","c"]', 'c::sp1']]);
    act(() => root!.unmount()); root = undefined;
    h.list.mockResolvedValue({ items: [child('s', 'c::sp2')] });
    await show(); expect(children).toEqual(['c::sp2']);
  });
  it('coalesces child changes while a read is slow, ignores foreign changes and stops in background', async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    h.list.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await show();
    const notice = (device: string, task: string, id: string) => h.push?.(device, { collectionId: 'plugin-results', resourceRefs: [child(task, id).ref] });
    await act(async () => { notice('other', 's', 'c::sp1'); notice('mac', 'other', 'c::sp1'); notice('mac', 's', 'other::sp1'); await vi.advanceTimersByTimeAsync(250); });
    expect(h.list).toHaveBeenCalledTimes(1);
    h.list.mockResolvedValue({ items: [child('s', 'c::sp2')] });
    await act(async () => {
      for (let i = 0; i < 20; i += 1) notice('mac', 's', 'c::sp2');
      await vi.advanceTimersByTimeAsync(250);
      expect(h.list).toHaveBeenCalledTimes(1);
      release({ items: [child('s', 'c::sp1')] });
    });
    // Same-scope progress notices must not starve successful discovery.
    expect(children).toEqual(['c::sp1']);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(children).toEqual(['c::sp2']); expect(h.list).toHaveBeenCalledTimes(2);
    h.appState.currentState = 'background';
    await act(async () => { h.foreground?.('background'); notice('mac', 's', 'c::sp3'); await vi.advanceTimersByTimeAsync(1000); });
    expect(h.list).toHaveBeenCalledTimes(2);
    h.appState.currentState = 'active';
    h.list.mockResolvedValue({ items: [] });
    await act(async () => { h.foreground?.('active'); await vi.advanceTimersByTimeAsync(250); });
    expect(children).toEqual([]);
  });
  it.each(['device', 'task', 'account'])('discards discovery after switching %s', async boundary => {
    let release!: (value: unknown) => void;
    h.list.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await show();
    h.list.mockResolvedValue({ items: [] });
    if (boundary === 'account') h.auth.accountGeneration += 1;
    await show(boundary === 'device' ? { device: 'other' } : boundary === 'task' ? { task: 'other' } : {});
    await act(async () => { release({ items: [child('s', 'c::sp1')] }); });
    expect(children).toEqual([]);
  });
  it('does not recursively discover children of spawned cards or read an unfocused screen', async () => {
    await show({ card: 'c::sp1' }); expect(h.list).not.toHaveBeenCalled();
    h.focused = false; await show(); expect(h.list).not.toHaveBeenCalled();
  });
  it('shares paging between mounted consumers when the first consumer leaves', async () => {
    let release!: (value: unknown) => void;
    h.list.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ items: [child('s', 'c::sp2')] });
    root = createRoot(document.createElement('div'));
    const pair = (first: boolean) => createElement('div', null,
      first ? createElement(SpawnProbe, { key: 'first' }) : null,
      createElement(SpawnProbe, { key: 'second' }));
    await act(async () => { root!.render(pair(true)); });
    expect(h.list).toHaveBeenCalledTimes(1);
    await act(async () => { root!.render(pair(false)); });
    await act(async () => { release({ items: [child('s', 'c::sp1')], nextCursor: 'c::sp1' }); });
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(children).toEqual(['c::sp1', 'c::sp2']);
  });
  it('re-reads after re-entry instead of adopting an orphaned response from the previous visit', async () => {
    let release!: (value: unknown) => void;
    h.list.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ items: [child('s', 'c::sp2')] });
    await show();
    act(() => root!.unmount()); root = undefined;
    await show();
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(children).toEqual(['c::sp2']);
    await act(async () => { release({ items: [child('s', 'c::sp1')] }); });
    expect(children).toEqual(['c::sp2']);
  });
  it('retains confirmed children on failure without spinning and rejects repeated cursors', async () => {
    vi.useFakeTimers();
    h.list.mockResolvedValue({ items: [child('s', 'c::sp1')] });
    await show(); expect(children).toEqual(['c::sp1']);
    h.list.mockRejectedValue(new Error('offline'));
    await act(async () => { h.push?.('mac', { collectionId: 'plugin-results' }); await vi.advanceTimersByTimeAsync(250); });
    expect(children).toEqual(['c::sp1']);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(h.list).toHaveBeenCalledTimes(2);
    h.list.mockResolvedValue({ items: [child('s', 'c::sp2')], nextCursor: 'same' });
    await act(async () => { h.push?.('mac', { collectionId: 'plugin-results' }); await vi.advanceTimersByTimeAsync(250); });
    expect(h.list).toHaveBeenCalledTimes(4);
    expect(children).toEqual(['c::sp1']);
  });
});
describe('plugin card lifecycle on Mobile', () => {
  // #14908 review regression, unit: 200 cold child hooks previously issued
  // 200 GETs at once, exceeding the real transport's 12+128 admission budget.
  // Gate replies explicitly and assert observable complete restoration, plus
  // no queued network work after leaving. Existing tests mounted at most two.
  it.each(['stay', 'unmount', 'blur'])('bounds cold child reads and restores every result (%s)', async departure => {
    const pending: Array<() => void> = [];
    let active = 0, peak = 0;
    h.get.mockImplementation((_invoke, _target, ref) => {
      active += 1; peak = Math.max(peak, active);
      const id = JSON.parse(ref.id)[1] as string;
      return new Promise(resolve => pending.push(() => { active -= 1; resolve(result(id)); }));
    });
    function Child({ id }: { id: string }) {
      const resource = usePluginResultCard('mac', 's', id);
      return createElement('span', { 'data-ready': !!resource.blocks }, resource.blocks?.[0].fallbackMarkdown);
    }
    const host = document.createElement('div');
    root = createRoot(host);
    const content = () => createElement('div', null,
      ...Array.from({ length: 200 }, (_, n) => createElement(Child, { key: n, id: `c::sp${n}` })),
      createElement(Child, { key: 'shared-last-child', id: 'c::sp199' }));
    try {
      await act(async () => { root!.render(content()); });
      expect(peak).toBeLessThanOrEqual(4);
      if (departure === 'unmount') { act(() => root!.unmount()); root = undefined; }
      if (departure === 'blur') { h.focused = false; await act(async () => { root!.render(content()); }); }
      while (pending.length) {
        const batch = pending.splice(0);
        await act(async () => { for (const release of batch) release(); });
      }
      expect(peak).toBeLessThanOrEqual(4);
      expect(h.get).toHaveBeenCalledTimes(departure === 'stay' ? 200 : 4);
      if (departure === 'stay') expect(host.querySelectorAll('[data-ready="true"]')).toHaveLength(201);
    } finally {
      await act(async () => { root?.unmount(); root = undefined; for (const release of pending.splice(0)) release(); });
    }
  });
  // Unit: an open draft editor follows host replacement and submits against the
  // latest ID. Chat rows still hide old cards. Prior tests only checked hiding,
  // which left an already-open editor permanently bound to the obsolete ID.
  it('follows the same draft replacement and refreshes pushes addressed to its latest card', async () => {
    vi.useFakeTimers();
    h.get.mockResolvedValueOnce(draft('new')).mockResolvedValueOnce(draft());
    await render({ follow: true });
    expect(current.callId).toBe('new'); expect(current.hidden).toBe(false);
    expect(h.get.mock.calls.map(call => call[2].id)).toEqual(['["s","c"]', '["s","new"]']);
    h.get.mockResolvedValueOnce(draft('new')).mockResolvedValueOnce(draft('latest')).mockResolvedValueOnce(draft());
    await act(async () => { h.push?.('mac', { collectionId: 'plugin-results', resourceRefs: [{ kind: 'card', id: '["s","new"]' }] }); await vi.advanceTimersByTimeAsync(250); });
    expect(current.callId).toBe('latest'); expect(current.hidden).toBe(false);
  });
  // The card's PR status only changes on the Host when the card is saved or the phone reads it again,
  // so a card left open on a PR would show a stale "CI running" after it passed or merged.
  it('reads a card that shows PR status again every minute, and stops with the card', async () => {
    vi.useFakeTimers();
    const live = { display: { title: 'GitHub' }, blocks: [{ id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { prStatus: [{ key: 'o/r#1', fallback: [] }] } }] };
    h.get.mockResolvedValue(live);
    await render();
    expect(h.get).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(3);
    act(() => root?.unmount()); root = undefined;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.get).toHaveBeenCalledTimes(3);
  });
  it('does not keep refreshing a hidden card that moved, even though it still carries PR status', async () => {
    vi.useFakeTimers();
    h.get.mockResolvedValue({ display: { title: 'GitHub' }, blocks: [{ id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { supersededBy: 'new', prStatus: [{ key: 'o/r#1', fallback: [] }] } }] });
    await render();
    expect(current.hidden).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(h.get).toHaveBeenCalledTimes(1);
  });
  it('keeps refreshing PR status after one read fails, and stops once the card is gone', async () => {
    vi.useFakeTimers();
    const live = { display: { title: 'GitHub' }, blocks: [{ id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { prStatus: [{ key: 'o/r#1', fallback: [] }] } }] };
    h.get.mockResolvedValueOnce(live).mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(live).mockRejectedValue(Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' }));
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(h.get).toHaveBeenCalledTimes(4);
  });
  it('also refreshes a card whose PR state appears only on a link', async () => {
    vi.useFakeTimers();
    h.get.mockResolvedValue({ display: { title: 'GitHub' }, blocks: [{ id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { items: [{ id: 'link:0', label: '#9', url: 'https://github.com/o/r/pull/9', disabled: false, prState: 'open' }] } }] });
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(2);
  });
  it('keeps retrying a PR link whose first status lookup failed, so it has no prState yet', async () => {
    vi.useFakeTimers();
    h.get.mockResolvedValue({ display: { title: 'GitHub' }, blocks: [{ id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { items: [{ id: 'link:0', label: '#9', url: 'https://github.com/o/r/pull/9', disabled: false }] } }] });
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(2);
  });
  it('a stale failure from an overtaken read does not stop the refresh the newer read started', async () => {
    vi.useFakeTimers();
    const live = { display: { title: 'GitHub' }, blocks: [{ id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { prStatus: [{ key: 'o/r#1', fallback: [] }] } }] };
    let failOld!: (error: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((_resolve, reject) => { failOld = reject; })).mockResolvedValue(live);
    await render();
    // A push starts a newer read that succeeds while the first is still pending.
    await act(async () => { h.push?.('mac', { collectionId: 'plugin-results' }); await vi.advanceTimersByTimeAsync(250); });
    expect(h.get).toHaveBeenCalledTimes(2);
    await act(async () => failOld(Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' })));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(h.get).toHaveBeenCalledTimes(3);
  });
  it('does not poll a card without PR status', async () => {
    vi.useFakeTimers();
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(h.get).toHaveBeenCalledTimes(1);
  });
  it.each(['plugin', 'account', 'draft', 'cycle', 'missing'])('rejects a %s replacement instead of exposing another draft', async boundary => {
    const replacement = draft(undefined, boundary === 'account' ? { accountId: 'other' } : boundary === 'draft' ? { draftId: 'other' } : {});
    if (boundary === 'plugin') replacement.blocks[0].data.pluginId = 'other';
    h.get.mockResolvedValueOnce(draft(boundary === 'cycle' ? 'c' : 'new'));
    if (boundary === 'missing') h.get.mockRejectedValueOnce(new Error('NOT_FOUND'));
    else h.get.mockResolvedValueOnce(replacement);
    await render({ follow: true });
    expect(current.error).toBe(true); expect(current.blocks).toBeUndefined(); expect(current.callId).toBeUndefined();
  });
  it.each(['task', 'device', 'account'])('discards a late draft replacement after the %s changes', async boundary => {
    let release!: (value: unknown) => void;
    h.get.mockResolvedValueOnce(draft('new')).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await render({ follow: true });
    if (boundary === 'account') h.auth.accountGeneration += 1;
    await render({ follow: true, ...(boundary === 'task' ? { task: 'other' } : boundary === 'device' ? { device: 'other' } : {}) });
    await act(async () => release(draft()));
    expect(current.callId).toBe('c'); expect(current.blocks?.[0].fallbackMarkdown).toBe('done');
  });
  // A superseded card must disappear with its wrapper, including after an
  // invalidation of an already visible card; keep the stored snapshot intact.
  it('hides a mail card when the host publishes its replacement and restores that state from history', async () => {
    vi.useFakeTimers();
    const mail = { accountId: 'a', draftId: 'd', key: '12345678-1234-1234-1234-123456789abc', from: '',
      fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
      attachments: [], state: 'draft', status: 'Saved', sendLabel: 'Send', fromLabel: 'From' };
    const card = (supersededBy?: string) => ({ display: { title: 'Mail' }, blocks: [
      { id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { mail: { ...mail, supersededBy } } },
    ] });
    h.get.mockResolvedValue(card()); await render(); expect(current.hidden).toBe(false);
    h.get.mockResolvedValue(card('new'));
    await act(async () => { h.push?.('mac', { collectionId: 'plugin-results' }); await vi.advanceTimersByTimeAsync(250); });
    expect(current.hidden).toBe(true);
    expect(current.blocks).toHaveLength(1);
    await render({ card: 'old-history' }); expect(current.hidden).toBe(true);
    h.get.mockResolvedValue(card()); await render({ card: 'new' }); expect(current.hidden).toBe(false);
  });
  it('hides a plugin card that moved to a newer call', async () => {
    h.get.mockResolvedValue({ display: { title: 'PR' }, blocks: [
      { id: 'text', primitive: 'markdown', fallbackMarkdown: 'octo/repo · Latest status is below' },
      { id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { pluginId: 'cindy-github', supersededBy: 'new', items: [] } },
    ] });
    await render(); expect(current.hidden).toBe(true);
  });
  it('loads history and refreshes on card change, foreground and reconnect', async () => {
    vi.useFakeTimers(); await render();
    expect(current.blocks?.[0].fallbackMarkdown).toBe('done');
    expect(h.get.mock.calls[0][2]).toEqual({ collectionId: 'plugin-results', kind: 'card', id: '["s","c"]' });
    h.get.mockResolvedValue(result('updated'));
    await act(async () => { h.push?.('other-device', { collectionId: 'plugin-results' }); await vi.advanceTimersByTimeAsync(250); });
    expect(h.get).toHaveBeenCalledTimes(1);
    await act(async () => { h.push?.('mac', { collectionId: 'plugin-results' }); await vi.advanceTimersByTimeAsync(250); });
    expect(current.blocks?.[0].fallbackMarkdown).toBe('updated');
    await act(async () => { h.foreground?.('active'); });
    expect(h.get).toHaveBeenCalledTimes(3);
    h.link.connectionEpoch += 1; await render(); expect(h.get).toHaveBeenCalledTimes(4);
  });
  it.each(['task', 'device', 'account'])('discards the previous %s response and clears its visible content', async (boundary) => {
    let release!: (value: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await render();
    if (boundary === 'account') h.auth.accountGeneration += 1;
    await render(boundary === 'task' ? { task: 'new' } : boundary === 'device' ? { device: 'new' } : {});
    await act(async () => release(result('old private content')));
    expect(current.blocks?.[0].fallbackMarkdown).toBe('done');
  });
  it('pauses while unfocused or offline and refreshes on return', async () => {
    h.focused = false; await render(); expect(h.get).not.toHaveBeenCalled();
    h.focused = true; h.link.status = 'offline'; await render();
    expect(current.error).toBe(true); expect(h.get).not.toHaveBeenCalled();
    h.link.status = 'online'; await render();
    expect(current.blocks?.[0].fallbackMarkdown).toBe('done');
  });
  it('drops cached content when the host revokes access', async () => {
    await render(); expect(current.blocks?.length).toBe(1);
    h.get.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { code: 'NOT_FOUND' }));
    await act(async () => current.retry());
    expect(current.blocks).toBeUndefined(); expect(current.error).toBe(true);
  });
  it('keeps failures visible and allows retry against an old or disconnected host', async () => {
    h.get.mockRejectedValueOnce(new Error('NOT_FOUND'));
    await render(); expect(current.error).toBe(true);
    await act(async () => current.retry());
    expect(current.error).toBe(false); expect(current.blocks?.[0].fallbackMarkdown).toBe('done');
  });

  // 测试价值
  // - 生产入口与可观察结果: usePluginResultCard / useSessionPluginResource 挂载、卸载重挂与缓存失效入口;
  //   列表虚拟化滚动翻页或重新进入任务页时首帧同步拿到缓存 blocks(无「加载中」闪烁),并发挂载去重,
  //   离屏推送/断线/退订后保留显示并后台刷新,撤权/清账号立即驱逐且拦截迟到回包。
  // - Bug/规则依据: 手机端 PR 卡片翻页/滚出 LegendList drawDistance 后重挂重新 loading 回归;
  //   engineering-conventions.md §7/§8.1 与 server-channel-review.md 共享通道去重约束。
  // - 现有覆盖缺口: 原用例只在单次挂载内断言,未验证 unmount→remount、离屏推送、并发去重、LRU 与设备撤权围栏。
  // - 最小失败输入: 已加载 PR 卡 unmount 后 20s 内 remount,修复前首帧 blocks 为 undefined 且立刻多发一次 getRemoteResource。
  // - tier: unit (jsdom 真实 hook 渲染,全内存 fake,无外网/真实等待)。
  it('renders cached PR card synchronously on remount without refetching and preserves remaining poll schedule', async () => {
    vi.useFakeTimers();
    const live = { display: { title: 'GitHub' }, blocks: [{ id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { prStatus: [{ key: 'o/r#1', fallback: [] }] } }] };
    h.get.mockResolvedValue(live);
    await render();
    expect(h.get).toHaveBeenCalledTimes(1);
    act(() => root?.unmount()); root = undefined;

    await vi.advanceTimersByTimeAsync(20_000);
    const firstRenderBlocks: Array<ReturnType<typeof usePluginResultCard>['blocks']> = [];
    function RemountProbe() {
      current = usePluginResultCard('mac', 's', 'c');
      firstRenderBlocks.push(current.blocks);
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(RemountProbe)); });
    expect(firstRenderBlocks[0]).toHaveLength(1);
    expect(h.get).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(39_999); });
    expect(h.get).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(h.get).toHaveBeenCalledTimes(2);
  });

  it('remounts a superseded card already hidden on the first frame without flashing or refetching', async () => {
    h.get.mockResolvedValue({ display: { title: 'PR' }, blocks: [
      { id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { pluginId: 'cindy-github', supersededBy: 'new', items: [] } },
    ] });
    await render();
    expect(current.hidden).toBe(true);
    expect(h.get).toHaveBeenCalledTimes(1);
    act(() => root?.unmount()); root = undefined;

    const observedHidden: boolean[] = [];
    function HiddenProbe() {
      current = usePluginResultCard('mac', 's', 'c');
      observedHidden.push(current.hidden);
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(HiddenProbe)); });
    expect(observedHidden[0]).toBe(true);
    expect(h.get).toHaveBeenCalledTimes(1);
  });

  it('revalidates silently in background after an off-screen host push without dropping cached display', async () => {
    h.get.mockResolvedValueOnce(result('v1'));
    await render();
    expect(current.blocks?.[0].fallbackMarkdown).toBe('v1');
    act(() => root?.unmount()); root = undefined;

    // Unrelated device or card push must not mark this entry stale.
    invalidatePluginResourceCache('other-mac', { collectionId: 'plugin-results', resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: '["s","c"]' }] });
    invalidatePluginResourceCache('mac', { collectionId: 'plugin-results', resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: '["s","other"]' }] });
    await render();
    expect(h.get).toHaveBeenCalledTimes(1);
    act(() => root?.unmount()); root = undefined;

    // Matching off-screen push marks entry stale: remount paints cached v1 immediately and refreshes to v2.
    invalidatePluginResourceCache('mac', { collectionId: 'plugin-results', resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: '["s","c"]' }] });
    let resolveNext!: (value: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve; }));
    const seenOnMount: Array<string | undefined> = [];
    function SwrProbe() {
      current = usePluginResultCard('mac', 's', 'c');
      seenOnMount.push(current.blocks?.[0]?.fallbackMarkdown);
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(SwrProbe)); });
    expect(seenOnMount[0]).toBe('v1');
    expect(h.get).toHaveBeenCalledTimes(2);
    await act(async () => resolveNext(result('v2')));
    expect(current.blocks?.[0].fallbackMarkdown).toBe('v2');
  });

  it('deduplicates concurrent mounts for the same plugin resource and serves subsequent remounts from cache', async () => {
    let release!: (value: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const seen: Array<{ title?: string }> = [];
    function IdentityProbe({ slot }: { slot: number }) {
      seen[slot] = useSessionPluginResource('mac', 's', 'cindy-github', 'plugin-identities', 'plugin');
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(createElement('div', null, createElement(IdentityProbe, { slot: 0 }), createElement(IdentityProbe, { slot: 1 })));
    });
    expect(h.get).toHaveBeenCalledTimes(1);
    await act(async () => release({ display: { title: 'GitHub' }, blocks: [{ id: 'icon', primitive: 'image', fallbackMarkdown: '', data: { url: 'data:image/png;base64,AA==' } }] }));
    expect(seen[0].title).toBe('GitHub');
    expect(seen[1].title).toBe('GitHub');
    act(() => root?.unmount()); root = undefined;

    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(IdentityProbe, { slot: 0 })); });
    expect(seen[0].title).toBe('GitHub');
    expect(h.get).toHaveBeenCalledTimes(1);

    // After staleness, co-mounted subscribers share a single revalidation read too.
    act(() => root?.unmount()); root = undefined;
    markPluginResultCardCacheStaleForDevice('mac');
    let releaseRefresh!: (value: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => { releaseRefresh = resolve; }));
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(createElement('div', null, createElement(IdentityProbe, { slot: 0 }), createElement(IdentityProbe, { slot: 1 })));
    });
    expect(h.get).toHaveBeenCalledTimes(2);
    await act(async () => releaseRefresh({ display: { title: 'GitHub v2' }, blocks: [] }));
    expect(seen[0].title).toBe('GitHub v2');
    expect(seen[1].title).toBe('GitHub v2');
  });

  it('still renders an oversized payload locally without inserting it into the cache', async () => {
    const hugeText = 'x'.repeat(MAX_PLUGIN_RESOURCE_CACHE_BYTES + 16);
    h.get.mockResolvedValueOnce(result(hugeText));
    await render({ card: 'huge' });
    expect(current.blocks?.[0].fallbackMarkdown.length).toBe(hugeText.length);
    expect(cacheTesting.size()).toBe(0);
    expect(cacheTesting.bytes()).toBe(0);
    act(() => root?.unmount()); root = undefined;
    await Promise.resolve();
    expect(cacheTesting.versionCount()).toBe(0);
  });

  it('keeps cached display across offline or sessions-topic release, then refreshes once online', async () => {
    h.get.mockResolvedValueOnce(result('before-offline')).mockResolvedValueOnce(result('after-reconnect'));
    await render();
    expect(current.blocks?.[0].fallbackMarkdown).toBe('before-offline');
    act(() => root?.unmount()); root = undefined;

    markPluginResultCardCacheStaleForReleasedTopics('mac', ['sessions']);
    markPluginResultCardCacheStaleForDevice('mac');
    h.link.status = 'offline';
    await render();
    expect(current.blocks?.[0].fallbackMarkdown).toBe('before-offline');
    expect(current.error).toBe(true);
    expect(h.get).toHaveBeenCalledTimes(1);

    h.link.status = 'online';
    await render();
    expect(current.blocks?.[0].fallbackMarkdown).toBe('after-reconnect');
    expect(current.error).toBe(false);
    expect(h.get).toHaveBeenCalledTimes(2);
  });

  it.each(['revoke', 'clear'] as const)('drops cached cards on %s and fences late in-flight responses', async (reason) => {
    let release!: (value: unknown) => void;
    h.get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await render();
    if (reason === 'revoke') evictPluginResultCardCacheForDevice('mac');
    else clearPluginResultCardCache();
    await act(async () => release(result('stale-private')));
    expect(cacheTesting.size()).toBe(0);
    expect(current.blocks).toBeUndefined();
  });

  it('evicts oldest unmounted entries beyond capacity while protecting mounted cards', async () => {
    // Keep one card mounted throughout to verify active subscribers are never evicted.
    h.get.mockResolvedValue(result('pinned'));
    await render({ card: 'pinned-card' });
    const auxRoot = createRoot(document.createElement('div'));
    try {
      for (let i = 0; i < MAX_PLUGIN_RESOURCE_CACHE_ENTRIES + 5; i += 1) {
        await act(async () => { auxRoot.render(createElement(Probe, { card: `c-${i}` })); });
      }
    } finally {
      act(() => auxRoot.unmount());
    }
    expect(cacheTesting.size()).toBeLessThanOrEqual(MAX_PLUGIN_RESOURCE_CACHE_ENTRIES);
    expect(cacheTesting.versionCount()).toBeLessThanOrEqual(MAX_PLUGIN_RESOURCE_CACHE_ENTRIES + 1);
    // Re-mounting the pinned card does not require a refetch; oldest unmounted card (c-0) was evicted.
    const callsBefore = h.get.mock.calls.length;
    await render({ card: 'pinned-card' });
    expect(h.get).toHaveBeenCalledTimes(callsBefore);
    await render({ card: 'c-0' });
    expect(h.get).toHaveBeenCalledTimes(callsBefore + 1);
  });

  // Cold-start persistence: lightweight PR cards survive process restart (hydrated as stale so
  // frame 0 renders immediately even offline, then SWR refreshes online), while mail/form cards
  // and base64 plugin icons never touch AsyncStorage, and account clear / device revocation scrub disk.
  it('persists lightweight PR cards across cold restart, isolates accounts, and scrubs revoked devices', async () => {
    vi.useFakeTimers();
    h.auth.user = { id: 'u1' };
    const prCard = {
      display: { title: 'GitHub' },
      blocks: [
        { id: 'text', primitive: 'markdown', fallbackMarkdown: '#42 Cache PR card' },
        { id: 'actions', primitive: 'plugin-card-actions', fallbackMarkdown: '', data: { pluginId: 'cindy-github', revision: 'r1', items: [], prStatus: [{ key: 'o/r#42', fallback: ['CI running'] }] } },
      ],
    };
    h.get.mockResolvedValueOnce(prCard);
    await render({ device: 'mac', task: 's1', card: 'pr-42' });
    h.get.mockResolvedValueOnce(result('other-device-card'));
    await render({ device: 'mac-2', task: 's2', card: 'pr-99' });
    // Mail drafts, editable forms, and plugin icons must never be persisted to AsyncStorage.
    h.get.mockResolvedValueOnce(draft());
    await render({ device: 'mac', task: 's1', card: 'mail-1' });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_300); });
    const raw = storage.get(cacheTesting.storageKeyForUser('u1'));
    expect(raw).toBeDefined();
    expect(raw).toContain('pr-42');
    expect(raw).toContain('pr-99');
    expect(raw).not.toContain('mail-1');

    // Simulate process restart: wipe memory only, then hydrate and mount while still offline.
    act(() => root?.unmount()); root = undefined;
    cacheTesting.resetMemoryOnly();
    h.auth.accountGeneration = 2;
    await hydratePluginResultCardCache(2, 'u1');
    h.link.status = 'offline';
    const seenCold: Array<string | undefined> = [];
    function ColdProbe() {
      current = usePluginResultCard('mac', 's1', 'pr-42');
      seenCold.push(current.blocks?.[0]?.fallbackMarkdown);
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(ColdProbe)); });
    expect(seenCold[0]).toBe('#42 Cache PR card');
    expect(h.get).toHaveBeenCalledTimes(3);

    // Coming online revalidates hydrated stale card in the background without losing display.
    h.link.status = 'online';
    h.get.mockResolvedValueOnce({
      display: { title: 'GitHub' },
      blocks: [{ id: 'text', primitive: 'markdown', fallbackMarkdown: '#42 Merged' }],
    });
    await act(async () => { root!.render(createElement(ColdProbe)); });
    expect(h.get).toHaveBeenCalledTimes(4);
    expect(current.blocks?.[0]?.fallbackMarkdown).toBe('#42 Merged');

    // Another account cannot hydrate u1's cards.
    act(() => root?.unmount()); root = undefined;
    cacheTesting.resetMemoryOnly();
    await hydratePluginResultCardCache(3, 'u2');
    expect(cacheTesting.size()).toBe(0);

    // Revoking 'mac' removes 'mac' from disk while keeping 'mac-2'.
    await hydratePluginResultCardCache(4, 'u1');
    evictPluginResultCardCacheForDevice('mac');
    await vi.waitFor(() => {
      const scrubbed = storage.get(cacheTesting.storageKeyForUser('u1')) ?? '';
      expect(scrubbed).not.toContain('pr-42');
      expect(scrubbed).toContain('pr-99');
    });

    // Clearing account cache removes persisted storage completely.
    await clearPluginResultCardCache();
    expect(storage.size).toBe(0);
  });
});
