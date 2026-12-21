import { describe, expect, it, vi } from 'vitest';

import { parsePeerInboxAction, peerInboxResultCode } from '../peerInboxActionCore.js';
import {
  createPeerInbox,
  normalizePeerInboxLocalState,
  PeerInboxError,
  type PeerInboxDelivery,
  type PeerInboxLocalState,
  type PeerInboxPorts,
} from '../peerInboxCore.js';
import { normalizePeerInboxPreferences, PEER_INBOX_PREFERENCE_KEY, type PeerInboxMessage } from '../../../shared/peerInbox.js';

const ME = '00000000-0000-4000-8000-000000000001';
const LIN = '00000000-0000-4000-8000-000000000002';
const KAI = '00000000-0000-4000-8000-000000000003';
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function harness(options: { thisDevice?: string | null; deviceId?: string | null; enabled?: boolean; preferences?: unknown; local?: Partial<PeerInboxLocalState>; usable?: string[];
  beforeRequest?: PeerInboxPorts['request'];
  hasPendingInput?: PeerInboxPorts['hasPendingInput'];
  writeLocal?: PeerInboxPorts['writeLocal'];
} = {}) {
  let now = 1_700_000_000_000;
  let seq = 0;
  let preference: unknown = options.preferences ?? null;
  let local = normalizePeerInboxLocalState(options.local ?? null);
  const settings = {
    enabled: options.enabled ?? true, deviceId: options.deviceId === undefined ? 'studio' : options.deviceId, revision: 1,
    seenAt: null, unseen: 0, thisDevice: options.thisDevice === undefined ? 'studio' : options.thisDevice,
  };
  const rows: Array<PeerInboxMessage & { epoch: number }> = [];
  const calls: Array<{ path: string; body?: unknown }> = [];
  const deliveries: PeerInboxDelivery[] = [];
  const timers: Array<{ run: () => void; ms: number; stopped: boolean }> = [];
  let changed = 0;
  let deliverResult: { ok: true; sessionId: string } | { ok: false; code: string } | null = null;
  const usable = new Set(options.usable ?? []);

  const add = (fromId: string, text: string, extra: Partial<PeerInboxMessage> = {}) => {
    seq += 1;
    const row = {
      id: id(seq), seq: String(seq), threadId: extra.threadId ?? id(seq), fromId, toId: ME, replyToId: null, text,
      createdAt: new Date(now).toISOString(), recalled: false, state: 'new' as const, handledAt: null, outcome: null,
      requestedAt: null, attempts: 0, claimed: false, epoch: 0, ...extra,
    };
    rows.push(row);
    return row;
  };
  const find = (path: string) => rows.find(row => path.includes(row.id))!;
  const view = ({ epoch: _epoch, ...row }: PeerInboxMessage & { epoch: number }) => row;

  const inbox = createPeerInbox({
    request: async (path, init) => {
      init.assertCurrent?.();
      calls.push({ path, body: init.body });
      await options.beforeRequest?.(path, init);
      const body = (init.body ?? {}) as Record<string, unknown>;
      if (path === '/inbox/settings' && init.method === 'GET') return { ...settings };
      if (path === '/inbox/settings') {
        Object.assign(settings, { enabled: body.enabled, deviceId: body.deviceId, revision: settings.revision + 1 });
        return {};
      }
      if (path.startsWith('/inbox/messages?box=in')) {
        const query = new URLSearchParams(path.split('?')[1]);
        const limit = Number(query.get('limit'));
        const before = query.get('before');
        const state = query.get('state');
        const page = [...rows].reverse().filter(row => row.toId === ME
          && (!before || BigInt(row.seq) < BigInt(before)) && (!state || row.state === state)).slice(0, limit);
        return {
          messages: page.map(view), nextBefore: page.length === limit ? page.at(-1)?.seq : null,
          people: { [LIN]: { id: LIN, name: 'Lin' }, [KAI]: { id: KAI, name: 'Kai' } },
        };
      }
      if (path.startsWith('/inbox/messages?box=out')) return { messages: [...rows].filter(row => row.fromId === ME).reverse().map(view), people: {} };
      if (path === '/inbox/contacts') return [];
      if (path.endsWith('/request')) { find(path).requestedAt = new Date(now).toISOString(); return { requested: true }; }
      if (path.endsWith('/claim')) {
        const row = find(path);
        if (body.epoch === undefined) { row.epoch += 1; row.attempts = (row.attempts ?? 0) + 1; }
        row.claimed = true;
        return { epoch: row.epoch, message: view(row) };
      }
      if (path.endsWith('/release')) { Object.assign(find(path), { claimed: false, requestedAt: null }); return { released: true }; }
      if (path.endsWith('/state')) {
        Object.assign(find(path), body.state === 'handled'
          ? { state: 'handled', outcome: body.epoch ? body.outcome ?? 'no_reply' : 'manual', claimed: false }
          : { state: 'new', outcome: null, claimed: false, requestedAt: null });
        return { state: body.state };
      }
      if (path === '/inbox/messages') {
        seq += 1;
        const replied = rows.find(row => row.id === body.replyToId);
        if (body.settle && replied) Object.assign(replied, { state: 'handled', outcome: 'replied', claimed: false });
        const sent = { id: id(seq), seq: String(seq), threadId: replied?.threadId ?? id(seq), fromId: ME, toId: String(body.to), replyToId: (body.replyToId as string) ?? null, text: String(body.text), createdAt: new Date(now).toISOString(), recalled: false, epoch: 0 };
        rows.push(sent);
        return view(sent);
      }
      throw new PeerInboxError('NOT_FOUND', 404);
    },
    readPreference: async () => preference,
    updatePreference: async (_key, update) => { preference = update(preference); },
    deliver: async input => {
      deliveries.push(input);
      return deliverResult ?? { ok: true, sessionId: input.sessionId ?? `task-${deliveries.length}` };
    },
    isSessionUsable: async sessionId => usable.has(sessionId),
    hasPendingInput: options.hasPendingInput ?? (async () => true),
    readLocal: async () => local,
    writeLocal: async state => {
      await options.writeLocal?.(state);
      local = state;
    },
    deviceName: () => 'Studio',
    now: () => now,
    createId: () => `op.${seq}.${calls.length}`,
    setTimer: (run, ms) => {
      const timer = { run, ms, stopped: false };
      timers.push(timer);
      return () => { timer.stopped = true; };
    },
    notifyChanged: () => { changed += 1; },
    warn: () => {},
  });
  return {
    inbox, rows, calls, deliveries, add, usable,
    local: () => local,
    preference: () => normalizePeerInboxPreferences(preference),
    changed: () => changed,
    advance: (ms: number) => { now += ms; },
    failDelivery: (code: string) => { deliverResult = { ok: false, code }; },
    posted: (suffix: string) => calls.filter(call => call.path.endsWith(suffix)),
    tick: (ms: number) => timers.filter(timer => !timer.stopped && timer.ms === ms).forEach(timer => timer.run()),
  };
}

const now = { people: { [LIN]: { arrival: 'now' } } };

describe('Cindy message inbox', () => {
  it('leaves a new message alone until the user asks Cindy to handle it', async () => {
    const h = harness();
    const message = h.add(LIN, 'when is the release?');
    await h.inbox.sync();
    expect(h.deliveries).toEqual([]);
    expect(h.inbox.snapshot().messages[0]).toMatchObject({ id: message.id, state: 'new' });

    await h.inbox.act({ kind: 'handle', messageId: message.id });
    expect(h.deliveries).toEqual([expect.objectContaining({ messageId: message.id, text: 'when is the release?', continuation: false, sessionId: null })]);
    expect(h.local().autoRuns[LIN]).toBeUndefined();
    expect(h.local().threads[LIN]).toBe('task-1');
  });

  it('answers with the final text and settles the message in one request', async () => {
    const h = harness({ preferences: now });
    const message = h.add(LIN, 'ping');
    await h.inbox.sync();
    await h.inbox.settle(message.id, { kind: 'reply', text: 'Friday' }, h.local().claims[message.id]?.clientId);
    const reply = h.calls.find(call => call.path === '/inbox/messages');
    expect(reply?.body).toMatchObject({ to: LIN, text: 'Friday', replyToId: message.id, settle: { epoch: 1 } });
    expect(h.rows[0]).toMatchObject({ state: 'handled', outcome: 'replied' });
    expect(h.local().claims).toEqual({});
  });

  it('keeps one task per person and reuses it while it is still open', async () => {
    const h = harness({ preferences: now });
    const first = h.add(LIN, 'one');
    await h.inbox.sync();
    await h.inbox.settle(first.id, { kind: 'no_reply' }, h.local().claims[first.id]?.clientId);
    h.usable.add('task-1');
    h.add(LIN, 'two');
    await h.inbox.sync();
    expect(h.deliveries.map(item => item.sessionId)).toEqual([null, 'task-1']);
    expect(h.rows[0]).toMatchObject({ state: 'handled', outcome: 'no_reply' });
  });

  it('opens a task per message when the user chose that', async () => {
    const h = harness({ preferences: { ...now, receiveMode: 'message' } });
    h.add(LIN, 'one');
    await h.inbox.sync();
    expect(h.deliveries[0]).toMatchObject({ sessionId: null, receiveMode: 'message' });
    expect(h.local().threads).toEqual({});
  });

  it('remembers which task took each message so the window can open it', async () => {
    const h = harness({ preferences: { ...now, receiveMode: 'message' } });
    const first = h.add(LIN, 'one');
    const second = h.add(LIN, 'two');
    await h.inbox.sync();
    expect(h.inbox.snapshot().sessions).toEqual({ [first.id]: 'task-1', [second.id]: 'task-2' });
    expect(normalizePeerInboxLocalState({ sessions: { [first.id]: 'task-1', nope: 'task-9', [second.id]: '' } }).sessions).toEqual({ [first.id]: 'task-1' });
  });

  it('reloads from the server when the window asks for a refresh', async () => {
    const h = harness();
    await h.inbox.sync();
    const before = h.calls.filter(call => call.path === '/inbox/contacts').length;
    await h.inbox.act({ kind: 'refresh' });
    expect(h.calls.filter(call => call.path === '/inbox/contacts').length).toBe(before + 1);
    expect(parsePeerInboxAction({ kind: 'refresh' })).toEqual({ kind: 'refresh' });
  });

  it('reloads contacts before listing who can be reached', async () => {
    const h = harness();
    await h.inbox.sync();
    const before = h.calls.filter(call => call.path === '/inbox/contacts').length;
    expect(await h.inbox.targets('lin')).toEqual([]);
    expect(h.calls.filter(call => call.path === '/inbox/contacts').length).toBe(before + 1);
  });

  it('stops handling automatically once the hourly limit for a person is reached', async () => {
    const h = harness({ preferences: { ...now, hourlyCap: 2 } });
    for (const text of ['a', 'b', 'c']) h.add(LIN, text);
    await h.inbox.sync();
    expect(h.deliveries.map(item => item.text)).toEqual(['a', 'b']);
    expect(h.inbox.snapshot().capped).toEqual([LIN]);

    await h.inbox.act({ kind: 'handle', messageId: h.rows[2].id });
    expect(h.deliveries.map(item => item.text)).toEqual(['a', 'b', 'c']);

    h.add(LIN, 'd');
    h.advance(61 * 60_000);
    await h.inbox.sync();
    expect(h.deliveries.map(item => item.text)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('enforces the hourly limit when the clock advances between asynchronous deliveries in one batch', async () => {
    let clockAdvance: ((ms: number) => void) | null = null;
    const h = harness({
      preferences: { ...now, hourlyCap: 2 },
      beforeRequest: async path => {
        if (path.endsWith('/claim')) clockAdvance?.(10);
      },
    });
    clockAdvance = h.advance;
    for (const text of ['a', 'b', 'c']) h.add(LIN, text);
    await h.inbox.sync();
    expect(h.deliveries.map(item => item.text)).toEqual(['a', 'b']);
    expect(h.inbox.snapshot().capped).toEqual([LIN]);
    expect(h.local().autoRuns[LIN]).toHaveLength(2);
  });

  it('enforces hourly limits independently per sender and preserves sender order when a cap expires mid-batch', async () => {
    let clockAdvance: ((ms: number) => void) | null = null;
    const h = harness({
      preferences: { arrival: 'now', hourlyCap: 2 },
      local: { autoRuns: { [LIN]: [1_700_000_000_000 + 86_400_000] } },
      beforeRequest: async path => {
        if (path.endsWith('/claim')) clockAdvance?.(10);
      },
    });
    clockAdvance = h.advance;
    h.add(LIN, 'lin-1');
    h.add(KAI, 'kai-1');
    h.add(LIN, 'lin-2');
    h.add(KAI, 'kai-2');
    h.add(LIN, 'lin-3');
    await h.inbox.sync();
    expect(h.deliveries.map(item => item.text)).toEqual(['lin-1', 'kai-1', 'lin-2', 'kai-2']);
    expect(h.inbox.snapshot().capped).toEqual([LIN]);
    expect(h.local().autoRuns[LIN]).toHaveLength(2);

    let orderAdvance: ((ms: number) => void) | null = null;
    const hOrder = harness({
      preferences: { arrival: 'now', hourlyCap: 1 },
      local: { autoRuns: { [LIN]: [1_700_000_000_000 - 3_599_000] } },
      beforeRequest: async path => {
        if (path.endsWith('/claim')) orderAdvance?.(2_000);
      },
    });
    orderAdvance = hOrder.advance;
    hOrder.add(LIN, 'lin-older');
    hOrder.add(KAI, 'kai-between');
    hOrder.add(LIN, 'lin-newer');
    await hOrder.inbox.sync();
    expect(hOrder.deliveries.map(item => item.text)).toEqual(['kai-between']);
    expect(hOrder.inbox.snapshot().capped).toEqual([LIN]);

    await hOrder.inbox.sync();
    expect(hOrder.deliveries.map(item => item.text)).toEqual(['kai-between', 'lin-older']);
    expect(hOrder.inbox.snapshot().capped).toEqual([LIN]);
  });

  it('counts continuations toward the advancing hourly cap while still honoring requested messages and mid-batch disposal', async () => {
    let clockAdvance: ((ms: number) => void) | null = null;
    const h = harness({
      preferences: { ...now, hourlyCap: 1 },
      beforeRequest: async path => {
        if (path.endsWith('/claim')) clockAdvance?.(10);
      },
    });
    clockAdvance = h.advance;
    const first = h.add(LIN, 'first');
    h.add(LIN, 'reply', { replyToId: first.id });
    h.add(LIN, 'requested', { requestedAt: new Date(1_700_000_000_000).toISOString() });
    await h.inbox.sync();
    expect(h.deliveries.map(item => item.text)).toEqual(['first', 'requested']);
    expect(h.inbox.snapshot().capped).toEqual([LIN]);
    expect(h.local().autoRuns[LIN]).toHaveLength(1);

    let disposeInbox: (() => void) | null = null;
    const hDispose = harness({
      preferences: { ...now, hourlyCap: 1 },
      beforeRequest: async path => {
        if (path.endsWith('/claim')) disposeInbox?.();
      },
    });
    disposeInbox = () => hDispose.inbox.dispose();
    hDispose.add(LIN, 'one');
    hDispose.add(LIN, 'two');
    await hDispose.inbox.sync();
    expect(hDispose.posted('/claim')).toHaveLength(1);
    expect(hDispose.deliveries).toEqual([]);
    expect(hDispose.inbox.snapshot().capped).toEqual([]);
  });

  it('resumes capped immediate messages on the periodic tick once the hourly window expires', async () => {
    const h = harness({ preferences: { ...now, hourlyCap: 1 } });
    const first = h.add(LIN, 'one');
    const second = h.add(LIN, 'two');
    h.add(LIN, 'three');
    h.inbox.start();
    await vi.waitFor(() => expect(h.deliveries.map(item => item.text)).toEqual(['one']));
    expect(h.inbox.snapshot().capped).toEqual([LIN]);

    await h.inbox.settle(first.id, { kind: 'no_reply' }, h.local().claims[first.id]?.clientId);
    const changesAfterFirstSettle = h.changed();
    h.tick(250);
    await vi.waitFor(() => expect(h.changed()).toBeGreaterThan(changesAfterFirstSettle));
    expect(h.inbox.snapshot().processing).toEqual([]);
    expect(h.inbox.snapshot().capped).toEqual([LIN]);

    const reloadsBeforeExpiry = h.calls.filter(call => call.path === '/inbox/settings').length;
    h.advance(60 * 60_000 - 1);
    h.tick(60_000);
    expect(h.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(reloadsBeforeExpiry);
    expect(h.deliveries.map(item => item.text)).toEqual(['one']);

    h.advance(1);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.deliveries.map(item => item.text)).toEqual(['one', 'two']));
    expect(h.inbox.snapshot().capped).toEqual([LIN]);

    await h.inbox.settle(second.id, { kind: 'no_reply' }, h.local().claims[second.id]?.clientId);
    const changesAfterSecondSettle = h.changed();
    h.tick(250);
    await vi.waitFor(() => expect(h.changed()).toBeGreaterThan(changesAfterSecondSettle));

    const reloadsWhileRecapped = h.calls.filter(call => call.path === '/inbox/settings').length;
    h.advance(60_000);
    h.tick(60_000);
    expect(h.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(reloadsWhileRecapped);
    expect(h.deliveries.map(item => item.text)).toEqual(['one', 'two']);

    h.advance(59 * 60_000);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.deliveries.map(item => item.text)).toEqual(['one', 'two', 'three']));
    expect(h.inbox.snapshot().capped).toEqual([]);

    const reloadsAfterDrain = h.calls.filter(call => call.path === '/inbox/settings').length;
    h.advance(60 * 60_000);
    h.tick(60_000);
    expect(h.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(reloadsAfterDrain);
    h.inbox.dispose();
  });

  it('resumes capped continuations under ask arrival and clears stale scheduled caps without premature dispatch', async () => {
    const hCont = harness({ preferences: { arrival: 'ask', hourlyCap: 1 } });
    const firstReply = hCont.add(LIN, 'reply-1', { replyToId: id(900) });
    hCont.add(LIN, 'reply-2', { replyToId: id(901) });
    hCont.inbox.start();
    await vi.waitFor(() => expect(hCont.deliveries.map(item => item.text)).toEqual(['reply-1']));
    expect(hCont.inbox.snapshot().capped).toEqual([LIN]);
    await hCont.inbox.settle(firstReply.id, { kind: 'no_reply' }, hCont.local().claims[firstReply.id]?.clientId);
    const contChanges = hCont.changed();
    hCont.tick(250);
    await vi.waitFor(() => expect(hCont.changed()).toBeGreaterThan(contChanges));

    hCont.advance(60 * 60_000);
    hCont.tick(60_000);
    await vi.waitFor(() => expect(hCont.deliveries.map(item => item.text)).toEqual(['reply-1', 'reply-2']));
    expect(hCont.inbox.snapshot().capped).toEqual([]);
    hCont.inbox.dispose();

    const hSched = harness({ preferences: { arrival: 'scheduled', scheduleMinutes: 120, hourlyCap: 1 } });
    const firstSched = hSched.add(LIN, 'sched-1');
    hSched.add(LIN, 'sched-2');
    hSched.inbox.start();
    await vi.waitFor(() => expect(hSched.deliveries.map(item => item.text)).toEqual(['sched-1']));
    expect(hSched.inbox.snapshot().capped).toEqual([LIN]);
    await hSched.inbox.settle(firstSched.id, { kind: 'no_reply' }, hSched.local().claims[firstSched.id]?.clientId);
    const schedChanges = hSched.changed();
    hSched.tick(250);
    await vi.waitFor(() => expect(hSched.changed()).toBeGreaterThan(schedChanges));

    hSched.advance(60 * 60_000);
    hSched.tick(60_000);
    await vi.waitFor(() => expect(hSched.inbox.snapshot().capped).toEqual([]));
    expect(hSched.deliveries.map(item => item.text)).toEqual(['sched-1']);

    const reloadsBeforeSchedule = hSched.calls.filter(call => call.path === '/inbox/settings').length;
    hSched.advance(60_000);
    hSched.tick(60_000);
    expect(hSched.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(reloadsBeforeSchedule);

    hSched.advance(59 * 60_000);
    hSched.tick(60_000);
    await vi.waitFor(() => expect(hSched.deliveries.map(item => item.text)).toEqual(['sched-1', 'sched-2']));
    hSched.inbox.dispose();
  });

  it('recovers capped messages after an offline tick and avoids spinning when capped messages are gone or fail claim', async () => {
    let failSettingsOnce = false;
    const hOffline = harness({
      preferences: { ...now, hourlyCap: 1 },
      beforeRequest: async path => {
        if (path === '/inbox/settings' && failSettingsOnce) {
          failSettingsOnce = false;
          throw new Error('offline');
        }
      },
    });
    const first = hOffline.add(LIN, 'one');
    hOffline.add(LIN, 'two');
    hOffline.inbox.start();
    await vi.waitFor(() => expect(hOffline.deliveries.map(item => item.text)).toEqual(['one']));
    await hOffline.inbox.settle(first.id, { kind: 'no_reply' }, hOffline.local().claims[first.id]?.clientId);
    const offlineChanges = hOffline.changed();
    hOffline.tick(250);
    await vi.waitFor(() => expect(hOffline.changed()).toBeGreaterThan(offlineChanges));

    failSettingsOnce = true;
    const changesBeforeOffline = hOffline.changed();
    hOffline.advance(60 * 60_000);
    hOffline.tick(60_000);
    await vi.waitFor(() => expect(hOffline.changed()).toBeGreaterThan(changesBeforeOffline));
    expect(hOffline.inbox.snapshot().capped).toEqual([LIN]);
    expect(hOffline.deliveries.map(item => item.text)).toEqual(['one']);

    hOffline.advance(60_000);
    hOffline.tick(60_000);
    await vi.waitFor(() => expect(hOffline.deliveries.map(item => item.text)).toEqual(['one', 'two']));
    expect(hOffline.inbox.snapshot().capped).toEqual([]);
    hOffline.inbox.dispose();

    const hGone = harness({ preferences: { arrival: 'now', hourlyCap: 1 } });
    const lin1 = hGone.add(LIN, 'lin-1');
    const lin2 = hGone.add(LIN, 'lin-2');
    const kai1 = hGone.add(KAI, 'kai-1');
    const kai2 = hGone.add(KAI, 'kai-2');
    hGone.inbox.start();
    await vi.waitFor(() => expect(hGone.deliveries.map(item => item.text)).toEqual(['lin-1', 'kai-1']));
    await hGone.inbox.settle(lin1.id, { kind: 'no_reply' }, hGone.local().claims[lin1.id]?.clientId);
    await hGone.inbox.settle(kai1.id, { kind: 'no_reply' }, hGone.local().claims[kai1.id]?.clientId);
    const goneChanges = hGone.changed();
    hGone.tick(250);
    await vi.waitFor(() => expect(hGone.changed()).toBeGreaterThan(goneChanges));
    expect(hGone.inbox.snapshot().capped).toEqual([LIN, KAI]);

    lin2.recalled = true;
    kai2.claimed = true;
    const claimsBeforeGone = hGone.posted('/claim').length;
    hGone.advance(60 * 60_000);
    hGone.tick(60_000);
    await vi.waitFor(() => expect(hGone.inbox.snapshot().capped).toEqual([]));
    expect(hGone.posted('/claim')).toHaveLength(claimsBeforeGone);
    const reloadsAfterGone = hGone.calls.filter(call => call.path === '/inbox/settings').length;
    hGone.advance(60_000);
    hGone.tick(60_000);
    expect(hGone.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(reloadsAfterGone);
    hGone.inbox.dispose();

    let failSecondClaim = false;
    const hClaimFail = harness({
      preferences: { ...now, hourlyCap: 1 },
      beforeRequest: async path => {
        if (failSecondClaim && path.endsWith('/claim')) throw new Error('temporary claim error');
      },
    });
    const c1 = hClaimFail.add(LIN, 'c1');
    hClaimFail.add(LIN, 'c2');
    hClaimFail.inbox.start();
    await vi.waitFor(() => expect(hClaimFail.deliveries.map(item => item.text)).toEqual(['c1']));
    await hClaimFail.inbox.settle(c1.id, { kind: 'no_reply' }, hClaimFail.local().claims[c1.id]?.clientId);
    const claimChanges = hClaimFail.changed();
    hClaimFail.tick(250);
    await vi.waitFor(() => expect(hClaimFail.changed()).toBeGreaterThan(claimChanges));

    failSecondClaim = true;
    hClaimFail.advance(60 * 60_000);
    hClaimFail.tick(60_000);
    await vi.waitFor(() => expect(hClaimFail.inbox.snapshot().capped).toEqual([]));
    const reloadsAfterClaimFail = hClaimFail.calls.filter(call => call.path === '/inbox/settings').length;
    hClaimFail.advance(60_000);
    hClaimFail.tick(60_000);
    expect(hClaimFail.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(reloadsAfterClaimFail);
    hClaimFail.inbox.dispose();
  });

  it('never handles on a computer that is not the chosen one', async () => {
    const h = harness({ preferences: now, thisDevice: 'laptop' });
    h.add(LIN, 'ping');
    await h.inbox.sync();
    expect(h.deliveries).toEqual([]);
    expect(h.inbox.snapshot().handlesHere).toBe(false);
    expect(h.posted('/claim')).toEqual([]);
  });

  it('waits for the next scheduled round', async () => {
    const h = harness({ preferences: { arrival: 'scheduled', scheduleMinutes: 30 }, local: { lastScheduleAt: 1_700_000_000_000 - 60_000 } });
    h.add(LIN, 'later');
    await h.inbox.sync();
    expect(h.deliveries).toEqual([]);
    h.advance(28 * 60_000);
    h.tick(60_000);
    await h.inbox.sync(false);
    expect(h.deliveries).toEqual([]);
    h.advance(2 * 60_000);
    h.tick(60_000);
    await h.inbox.sync(false);
    expect(h.deliveries.map(item => item.text)).toEqual(['later']);
  });

  it('continues the task that sent a message when the other side answers, without answering back', async () => {
    const h = harness({ usable: ['origin-task'] });
    const sent = await h.inbox.act({ kind: 'send', to: LIN, text: 'can you review?', sessionId: 'origin-task' }) as { id: string };
    expect(h.local().outbound[sent.id]).toBe('origin-task');
    const answer = h.add(LIN, 'done', { replyToId: sent.id });
    await h.inbox.sync();
    expect(h.deliveries).toEqual([expect.objectContaining({ messageId: answer.id, continuation: true, sessionId: 'origin-task' })]);
    expect(h.local().threads).toEqual({});

    await h.inbox.settle(answer.id, { kind: 'reply', text: 'summary for the user' }, h.local().claims[answer.id]?.clientId);
    expect(h.calls.filter(call => call.path === '/inbox/messages')).toHaveLength(1);
    expect(h.rows.find(row => row.id === answer.id)).toMatchObject({ state: 'handled', outcome: 'no_reply' });
  });

  it('handles a reply from another sending device as local even without the original history or task', async () => {
    const h = harness({ local: { threads: { [LIN]: 'inbound-task' } }, usable: ['inbound-task'] });
    const answer = h.add(LIN, 'answer sent to the other computer', { replyToId: id(900) });
    await h.inbox.sync();
    expect(h.deliveries).toEqual([expect.objectContaining({ messageId: answer.id, continuation: true, sessionId: null })]);
    expect(h.local().threads[LIN]).toBe('inbound-task');

    await h.inbox.settle(answer.id, { kind: 'reply', text: 'summary for the user' }, h.local().claims[answer.id]?.clientId);
    expect(h.posted('/inbox/messages')).toEqual([]);
    expect(answer).toMatchObject({ state: 'handled', outcome: 'no_reply' });
  });

  it('delivers a continuation from an archived task in a new task without replying back', async () => {
    const h = harness({ local: { threads: { [LIN]: 'open-task' } }, usable: ['open-task'] });
    const sent = await h.inbox.act({ kind: 'send', to: LIN, text: 'please review', sessionId: 'archived-task' }) as { id: string };
    const answer = h.add(LIN, 'done', { replyToId: sent.id });
    await h.inbox.sync();
    expect(h.deliveries).toEqual([expect.objectContaining({ messageId: answer.id, continuation: true, sessionId: null })]);
    expect(h.local().threads[LIN]).toBe('open-task');

    await h.inbox.settle(answer.id, { kind: 'reply', text: 'summary for the user' }, h.local().claims[answer.id]?.clientId);
    expect(h.posted('/inbox/messages')).toHaveLength(1);
    expect(answer).toMatchObject({ state: 'handled', outcome: 'no_reply' });
  });

  it('shows and processes old pending messages behind multiple pages of recent history', async () => {
    const h = harness();
    const oldest = h.add(LIN, 'old request');
    for (let n = 0; n < 100; n += 1) h.add(KAI, 'waiting');
    for (let n = 0; n < 100; n += 1) h.add(KAI, 'handled', { state: 'handled' });
    await h.inbox.sync();
    expect(h.inbox.snapshot().messages.at(-1)?.id).toBe(oldest.id);
    await h.inbox.act({ kind: 'handle', messageId: oldest.id });
    expect(h.deliveries.map(item => item.messageId)).toEqual([oldest.id]);
  });

  it('serializes concurrent settles and sends without dropping local changes', async () => {
    let writesInProgress = 0;
    let maxWrites = 0;
    const h = harness({ preferences: now, writeLocal: async () => {
      writesInProgress += 1;
      maxWrites = Math.max(maxWrites, writesInProgress);
      await Promise.resolve();
      writesInProgress -= 1;
    } });
    const first = h.add(LIN, 'one');
    const second = h.add(KAI, 'two');
    await h.inbox.act({ kind: 'handle', messageId: second.id });
    await Promise.all([
      h.inbox.settle(first.id, { kind: 'reply', text: 'first answer' }, h.local().claims[first.id]?.clientId),
      h.inbox.settle(second.id, { kind: 'no_reply' }, h.local().claims[second.id]?.clientId),
      h.inbox.act({ kind: 'send', to: KAI, text: 'other request', sessionId: 'origin' }),
    ]);
    expect(maxWrites).toBe(1);
    expect(h.local().claims).toEqual({});
    expect(Object.values(h.local().outbound)).toEqual(['origin']);
    expect([first.outcome, second.outcome]).toEqual(['replied', 'no_reply']);
  });

  it('uses the same server operation for an explicit send retry', async () => {
    const h = harness();
    const send = { kind: 'send' as const, to: LIN, text: 'date of the release?' };
    await h.inbox.act(send, { operationId: 'peer-inbox.same-operation' });
    await h.inbox.act(send, { operationId: 'peer-inbox.same-operation' });
    await h.inbox.act(send);
    expect(h.posted('/inbox/messages').map(call => call.body)).toEqual([
      { operationId: 'peer-inbox.same-operation', to: LIN, text: send.text },
      { operationId: 'peer-inbox.same-operation', to: LIN, text: send.text },
      { operationId: expect.not.stringContaining('same-operation'), to: LIN, text: send.text },
    ]);
  });

  it('keeps the completed reply on disk and retries it with the same operation ID after restart', async () => {
    const first = harness({ preferences: now, beforeRequest: async (path, init) => {
      if (path === '/inbox/messages' && init.method === 'POST') throw new Error('network request interrupted');
    } });
    const message = first.add(LIN, 'ping');
    await first.inbox.sync();
    await first.inbox.settle(message.id, { kind: 'reply', text: 'done' }, first.local().claims[message.id]?.clientId);
    const firstPost = first.posted('/inbox/messages')[0];
    expect(first.local().claims[message.id].settlement).toMatchObject({
      operationId: expect.any(String), outcome: { kind: 'reply', text: 'done' },
    });
    expect(first.inbox.snapshot().processing).toEqual([message.id]);

    const second = harness({ preferences: now, local: first.local() });
    const recovered = second.add(LIN, 'ping', { claimed: true });
    recovered.epoch = 1;
    await second.inbox.sync();
    expect(second.posted('/inbox/messages')).toEqual([firstPost]);
    expect(second.deliveries).toEqual([]);
    expect(recovered.outcome).toBe('replied');
    expect(second.local().claims).toEqual({});
  });

  it('releases the message when the task could not take it or the turn failed', async () => {
    const h = harness({ preferences: now });
    h.failDelivery('ROUTE_UNAVAILABLE');
    const message = h.add(LIN, 'ping');
    await h.inbox.sync();
    expect(h.posted('/release')).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ state: 'new', claimed: false });

    const other = harness({ preferences: now });
    const second = other.add(LIN, 'ping');
    await other.inbox.sync();
    await other.inbox.settle(second.id, { kind: 'failed' }, other.local().claims[second.id]?.clientId);
    expect(other.posted('/release')).toHaveLength(1);
    expect(message.id).toBe(second.id);
  });

  it('stops renewing a withdrawn input even while releasing its claim is retried', async () => {
    let failRelease = true;
    const h = harness({
      beforeRequest: async route => {
        if (failRelease && route.endsWith('/release')) throw new Error('offline');
      },
    });
    const message = h.add(LIN, 'withdraw', { requestedAt: '2026-12-17T00:00:00Z' });
    await h.inbox.sync();
    expect(h.posted('/claim')).toHaveLength(1);
    await h.inbox.settle(message.id, { kind: 'failed' }, h.local().claims[message.id]?.clientId);
    h.tick(60_000);
    expect(h.posted('/claim')).toHaveLength(1);
    expect(h.local().claims[message.id].settlement?.outcome).toEqual({ kind: 'failed' });
    failRelease = false;
    await h.inbox.sync();
    expect(h.rows[0].claimed).toBe(false);
    expect(h.local().claims).toEqual({});
  });

  it('renews a saved claim after restart while its original input is recoverable', async () => {
    const messageId = id(1);
    const clientId = `peer-inbox:${messageId}:3`;
    const hasPendingInput = vi.fn<PeerInboxPorts['hasPendingInput']>().mockResolvedValue(true);
    const h = harness({
      hasPendingInput,
      local: { claims: { [messageId]: { epoch: 3, clientId, peerId: LIN, continuation: false } },
        sessions: { [messageId]: 'task-1' } },
    });
    h.add(LIN, 'resume the first turn', { claimed: true });

    await h.inbox.sync();
    expect(hasPendingInput).toHaveBeenCalledWith('task-1', messageId, clientId);
    expect(h.posted('/claim').map(call => call.body)).toEqual([{ epoch: 3 }]);
    expect(h.inbox.snapshot().processing).toEqual([messageId]);
    expect(h.deliveries).toEqual([]);

    h.tick(60_000);
    await vi.waitFor(() => expect(h.posted('/claim')).toHaveLength(2));
    await h.inbox.settle(messageId, { kind: 'reply', text: 'recovered response' }, clientId);
    expect(h.posted('/inbox/messages')[0]?.body).toMatchObject({ replyToId: messageId, settle: { epoch: 3 } });
    expect(h.local().claims).toEqual({});
  });

  it('releases a saved claim once the coordinator confirms its input has gone', async () => {
    const messageId = id(1);
    const h = harness({
      hasPendingInput: async () => false,
      local: { claims: { [messageId]: { epoch: 2, peerId: LIN, continuation: false } },
        sessions: { [messageId]: 'task-1' } },
    });
    h.add(LIN, 'discarded', { claimed: true });

    await h.inbox.sync();
    expect(h.posted('/claim')).toEqual([]);
    expect(h.posted('/release')).toEqual([]);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.local().claims).toEqual({}));
    expect(h.posted('/release').map(call => call.body)).toEqual([{ epoch: 2 }]);
  });

  it('retries missed inbox updates on the existing tick even before settings have loaded', async () => {
    let failures = 2;
    const h = harness({
      thisDevice: 'viewer',
      beforeRequest: async route => {
        if (route === '/inbox/settings' && failures-- > 0) throw new Error('offline');
      },
    });
    const message = h.add(LIN, 'first update');
    h.inbox.start();
    await vi.waitFor(() => expect(h.changed()).toBe(1));
    expect(h.inbox.snapshot().messages).toEqual([]);

    h.advance(60_000);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.changed()).toBe(2));
    h.advance(60_000);
    h.tick(60_000);
    expect(h.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(2);
    h.advance(60_000);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.inbox.snapshot().messages).toContainEqual(expect.objectContaining({ id: message.id })));
    h.advance(60_000);
    h.tick(60_000);
    expect(h.calls.filter(call => call.path === '/inbox/settings')).toHaveLength(3);
  });

  it('uses a different input for a new claim and ignores a late result from the previous claim', async () => {
    const h = harness({ preferences: now, usable: ['task-1'] });
    const message = h.add(LIN, 'try again');
    await h.inbox.sync();
    const first = h.deliveries[0];
    await h.inbox.settle(message.id, { kind: 'failed' }, first.clientId);
    await h.inbox.act({ kind: 'handle', messageId: message.id });
    const second = h.deliveries[1];
    expect(second.sessionId).toBe('task-1');
    expect(second.clientId).not.toBe(first.clientId);
    await h.inbox.settle(message.id, { kind: 'reply', text: 'old result' }, first.clientId);
    await h.inbox.settle(message.id, { kind: 'failed' });
    expect(h.posted('/inbox/messages')).toEqual([]);
    expect(h.posted('/release')).toHaveLength(1);
    expect(h.local().claims[message.id]).toMatchObject({ clientId: second.clientId, epoch: 2 });
    await h.inbox.settle(message.id, { kind: 'reply', text: 'current result' }, second.clientId);
    expect(h.posted('/inbox/messages')).toEqual([expect.objectContaining({
      body: expect.objectContaining({ text: 'current result', settle: { epoch: 2 } }),
    })]);
  });

  it('settles an older queued input against a saved claim without an attempt ID', async () => {
    const h = harness({ local: { claims: { [id(1)]: { epoch: 1, peerId: LIN, continuation: false } } } });
    const message = h.add(LIN, 'legacy', { claimed: true });
    message.epoch = 1;
    await h.inbox.settle(message.id, { kind: 'reply', text: 'legacy result' });
    expect(h.posted('/inbox/messages')).toEqual([expect.objectContaining({
      body: expect.objectContaining({ text: 'legacy result', settle: { epoch: 1 } }),
    })]);
  });

  it('settles after a restart from the claim it saved', async () => {
    const first = harness({ preferences: now });
    const message = first.add(LIN, 'ping');
    await first.inbox.sync();
    const saved = first.local();
    const second = harness({ preferences: now, local: saved });
    second.add(LIN, 'ping');
    second.rows[0].claimed = true;
    second.rows[0].epoch = 1;
    await second.inbox.settle(message.id, { kind: 'reply', text: 'ok' }, second.local().claims[message.id]?.clientId);
    expect(second.calls.find(call => call.path === '/inbox/messages')?.body).toMatchObject({ replyToId: message.id, settle: { epoch: 1 } });
  });

  it('turns receiving on for this computer and remembers its name', async () => {
    const h = harness({ enabled: false, deviceId: null });
    await h.inbox.sync();
    await h.inbox.act({ kind: 'enableHere' });
    expect(h.inbox.snapshot()).toMatchObject({ handlesHere: true, settings: { enabled: true, deviceId: 'studio' } });
    expect(h.preference().deviceName).toBe('Studio');
    await h.inbox.act({ kind: 'preferences', patch: { person: { id: KAI, arrival: 'now' }, hourlyCap: 20 } });
    expect(h.preference()).toMatchObject({ arrival: 'ask', hourlyCap: 20, people: { [KAI]: { arrival: 'now' } } });
  });

  it('reads stored settings defensively', () => {
    expect(normalizePeerInboxPreferences({ arrival: 'always', hourlyCap: 99, scheduleMinutes: 7, people: { nope: { arrival: 'now' }, [LIN]: { arrival: 'scheduled' } } }))
      .toEqual({ arrival: 'ask', scheduleMinutes: 30, hourlyCap: 20, receiveMode: 'person', people: { [LIN]: { arrival: 'scheduled' } }, deviceName: null });
    expect(PEER_INBOX_PREFERENCE_KEY).toBe('peerInbox.settings');
  });

  it('accepts only well-formed actions from the window', () => {
    expect(parsePeerInboxAction({ kind: 'send', to: LIN, text: ' hi ' })).toEqual({ kind: 'send', to: LIN, text: ' hi ' });
    expect(parsePeerInboxAction({ kind: 'send', to: 'someone', text: 'hi' })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'send', to: LIN, text: '   ' })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'preferences', patch: { hourlyCap: 21 } })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'preferences', patch: { person: { id: LIN, arrival: null } } })).toEqual({ kind: 'preferences', patch: { person: { id: LIN, arrival: null } } });
    expect(parsePeerInboxAction({ kind: 'requestContact', token: 'short' })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'drop-table' })).toBeNull();
    expect(peerInboxResultCode(new PeerInboxError('INBOX_UNAVAILABLE', 403))).toBe('UNAVAILABLE');
    expect(peerInboxResultCode(new PeerInboxError('RATE_LIMITED', 429))).toBe('RATE_LIMITED');
    expect(peerInboxResultCode(new Error('socket'))).toBe('OFFLINE');
  });
});
