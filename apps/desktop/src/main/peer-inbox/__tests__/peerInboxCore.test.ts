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
      if (path.startsWith('/inbox/messages?box=all')) {
        const query = new URLSearchParams(path.split('?')[1]);
        const limit = Number(query.get('limit'));
        const before = query.get('before');
        const peer = query.get('peer');
        const page = [...rows].reverse().filter(row => (!before || BigInt(row.seq) < BigInt(before))
          && (!peer || row.fromId === peer || row.toId === peer)).slice(0, limit);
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
    inbox, rows, calls, deliveries, add, usable, settings,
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
    expect(normalizePeerInboxPreferences({
      arrival: 'always',
      hourlyCap: 99,
      scheduleMinutes: 7,
      people: { nope: { arrival: 'now' }, [LIN]: { arrival: 'scheduled' } },
    })).toEqual({
      arrival: 'ask',
      scheduleMinutes: 30,
      hourlyCap: 20,
      receiveMode: 'person',
      people: { [LIN]: { arrival: 'scheduled' } },
      deviceName: null,
    });
    expect(PEER_INBOX_PREFERENCE_KEY).toBe('peerInbox.settings');
  });

  it('routes replies back to the originating non-default computer and skips them on the default computer', async () => {
    const sentId = id(90);
    const office = harness({
      thisDevice: 'office',
      deviceId: 'home',
      usable: ['bot-session-1'],
      local: { outbound: { [sentId]: 'bot-session-1' } },
    });
    office.add(LIN, 'reply to office companion', { replyToId: sentId, routeDeviceId: 'office' });
    await office.inbox.sync();
    expect(office.deliveries).toEqual([expect.objectContaining({
      sessionId: 'bot-session-1',
      continuation: true,
      text: 'reply to office companion',
    })]);
    expect(office.calls.find(call => call.path.endsWith('/claim'))?.body).toEqual({});

    const home = harness({ thisDevice: 'home', deviceId: 'home', preferences: { arrival: 'now' } });
    home.add(LIN, 'reply to office companion', { replyToId: sentId, routeDeviceId: 'office' });
    await home.inbox.sync();
    expect(home.deliveries).toEqual([]);
  });

  it('leaves routed replies pending while receiving is off and delivers them after it is enabled', async () => {
    const sentId = id(90);
    const office = harness({
      enabled: false,
      thisDevice: 'office',
      deviceId: 'home',
      usable: ['bot-session-1'],
      local: { outbound: { [sentId]: 'bot-session-1' } },
    });
    const reply = office.add(LIN, 'reply to office companion', { replyToId: sentId, routeDeviceId: 'office' });

    await office.inbox.sync();
    expect(office.posted('/claim')).toEqual([]);
    expect(office.deliveries).toEqual([]);
    expect(office.inbox.snapshot().messages[0]).toMatchObject({ id: reply.id, state: 'new' });

    await office.inbox.act({ kind: 'enableHere' });
    expect(office.deliveries).toEqual([expect.objectContaining({
      messageId: reply.id,
      sessionId: 'bot-session-1',
      continuation: true,
    })]);
  });

  it('stops tracking an active claim when another computer takes over', async () => {
    const h = harness();
    const message = h.add(LIN, 'handle here');
    await h.inbox.sync();
    await h.inbox.act({ kind: 'handle', messageId: message.id });
    expect(h.inbox.snapshot().processing).toEqual([message.id]);

    h.settings.deviceId = 'office';
    message.claimed = false;
    await h.inbox.sync();
    expect(h.inbox.snapshot().processing).toEqual([]);
  });

  it('does not renew or flush a saved claim after another computer becomes the handler', async () => {
    const messageId = id(1);
    const settledId = id(2);
    const clientId = `peer-inbox:${messageId}:3`;
    const h = harness({
      thisDevice: 'home',
      deviceId: 'office',
      local: {
        claims: {
          [messageId]: { epoch: 3, clientId, peerId: LIN, continuation: false },
          [settledId]: {
            epoch: 2, peerId: KAI, continuation: false,
            settlement: { operationId: 'peer-inbox.retry', outcome: { kind: 'reply', text: 'done' } },
          },
        },
        sessions: { [messageId]: 'task-1', [settledId]: 'task-2' },
      },
      beforeRequest: async (path, init) => {
        if ((path.endsWith('/claim') && (init.body as { epoch?: number } | undefined)?.epoch !== undefined)
          || path === '/inbox/messages') {
          throw new PeerInboxError('NOT_HANDLING_DEVICE', 409);
        }
      },
    });
    h.add(LIN, 'moved to another computer', { claimed: true });
    h.add(KAI, 'finished on the old computer', { claimed: true });

    await h.inbox.sync();

    expect(h.posted('/claim')).toEqual([]);
    expect(h.posted('/inbox/messages')).toEqual([]);
    expect(h.inbox.snapshot().processing).toEqual([]);
    const calls = h.calls.length;
    h.tick(250);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.calls.length).toBe(calls);
  });

  it('renews a saved claim on the computer its message is routed to', async () => {
    const messageId = id(1);
    const clientId = `peer-inbox:${messageId}:3`;
    const h = harness({
      thisDevice: 'office',
      deviceId: 'home',
      local: {
        claims: { [messageId]: { epoch: 3, clientId, peerId: LIN, continuation: false } },
        sessions: { [messageId]: 'task-1' },
      },
    });
    h.add(LIN, 'routed reply', { claimed: true, routeDeviceId: 'office' });

    await h.inbox.sync();

    expect(h.posted('/claim').map(call => call.body)).toEqual([{ epoch: 3 }]);
  });

  it('queries paginated conversation history filtered to one peer', async () => {
    const h = harness();
    h.add(LIN, 'from lin');
    h.add(KAI, 'from kai');
    const page = await h.inbox.history(LIN, { limit: 15, before: '42' });
    expect(h.calls.at(-1)?.path).toBe(`/inbox/messages?box=all&peer=${LIN}&limit=15&before=42`);
    expect(page.messages.every(message => message.fromId === LIN || message.toId === LIN)).toBe(true);
    expect(page.messages).toHaveLength(1);
  });

  it('accepts only well-formed actions from the window', () => {
    expect(parsePeerInboxAction({ kind: 'send', to: LIN, text: ' hi ' })).toEqual({ kind: 'send', to: LIN, text: ' hi ' });
    expect(parsePeerInboxAction({ kind: 'send', to: 'someone', text: 'hi' })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'send', to: LIN, text: '   ' })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'handle', messageId: LIN, here: true })).toEqual({ kind: 'handle', messageId: LIN, here: true });
    expect(parsePeerInboxAction({ kind: 'preferences', patch: { hourlyCap: 21 } })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'preferences', patch: { person: { id: LIN, arrival: null } } })).toEqual({ kind: 'preferences', patch: { person: { id: LIN, arrival: null } } });
    expect(parsePeerInboxAction({ kind: 'requestContact', token: 'short' })).toBeNull();
    expect(parsePeerInboxAction({ kind: 'drop-table' })).toBeNull();
    expect(peerInboxResultCode(new PeerInboxError('INBOX_UNAVAILABLE', 403))).toBe('UNAVAILABLE');
    expect(peerInboxResultCode(new PeerInboxError('RATE_LIMITED', 429))).toBe('RATE_LIMITED');
    expect(peerInboxResultCode(new Error('socket'))).toBe('OFFLINE');
  });

  it('schedules bounded retries after transient claim failure without waiting for an unrelated event', async () => {
    let failClaims = 1;
    const h = harness({
      preferences: now,
      beforeRequest: async (path) => {
        if (path.endsWith('/claim') && failClaims > 0) {
          failClaims -= 1;
          throw new Error('temporary network failure');
        }
      },
    });
    h.add(LIN, 'please check');
    h.inbox.start();
    await vi.waitFor(() => expect(h.posted('/claim')).toHaveLength(1));
    expect(h.deliveries).toHaveLength(0);

    h.advance(60_000);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1));
    expect(h.deliveries[0]?.text).toBe('please check');
    h.inbox.dispose();
  });

  it('bounds transient claim retries after repeated failures', async () => {
    const h = harness({
      preferences: now,
      beforeRequest: async (path) => {
        if (path.endsWith('/claim')) throw new Error('still failing');
      },
    });
    h.add(LIN, 'bounded');
    h.inbox.start();
    await vi.waitFor(() => expect(h.posted('/claim')).toHaveLength(1));

    let expected = 1;
    for (const delay of [60_000, 120_000, 240_000, 480_000]) {
      expected += 1;
      h.advance(delay);
      h.tick(60_000);
      await vi.waitFor(() => expect(h.posted('/claim')).toHaveLength(expected));
    }
    h.advance(480_000);
    h.tick(60_000);
    await Promise.resolve();
    expect(h.posted('/claim')).toHaveLength(5);
    h.inbox.dispose();
  });

  it('refreshes authoritative settings snapshot when enableHere fails while saving deviceName preference', async () => {
    const h = harness({ enabled: false, deviceId: null });
    await h.inbox.sync();
    expect(h.inbox.snapshot().handlesHere).toBe(false);

    let failPref = true;
    const failing = createPeerInbox({
      request: async (path, init) => {
        if (path === '/inbox/settings' && init.method === 'GET') {
          return { enabled: !failPref, deviceId: failPref ? null : 'studio', thisDevice: 'studio', revision: failPref ? 1 : 2, seenAt: null, unseen: 0 };
        }
        if (path === '/inbox/settings' && init.method === 'POST') {
          failPref = false;
          return {};
        }
        if (path.startsWith('/inbox/messages')) return { messages: [], people: {} };
        if (path === '/inbox/contacts') return [];
        throw new PeerInboxError('NOT_FOUND', 404);
      },
      readPreference: async () => null,
      updatePreference: async () => { throw new Error('pref write failed'); },
      deliver: async () => ({ ok: true, sessionId: 's1' }),
      isSessionUsable: async () => true,
      hasPendingInput: async () => false,
      readLocal: async () => normalizePeerInboxLocalState(null),
      writeLocal: async () => undefined,
      deviceName: () => 'Studio',
      now: () => 1_700_000_000_000,
      createId: () => 'op-1',
      setTimer: () => () => undefined,
      notifyChanged: () => undefined,
      warn: () => undefined,
    });

    await failing.sync();
    expect(failing.snapshot().handlesHere).toBe(false);
    await expect(failing.act({ kind: 'enableHere' })).rejects.toThrow('pref write failed');
    expect(failing.snapshot().handlesHere).toBe(true);
    expect(failing.snapshot().settings?.enabled).toBe(true);
    failing.dispose();
  });

  it('retries a scheduled message within the same schedule round after a transient claim failure', async () => {
    let failFirstClaim = true;
    const h = harness({
      preferences: { arrival: 'scheduled', scheduleMinutes: 60 },
      beforeRequest: async (path) => {
        if (path.endsWith('/claim') && failFirstClaim) {
          failFirstClaim = false;
          throw new Error('temporary network error');
        }
      },
    });
    const scheduled = h.add(LIN, 'scheduled report');
    h.inbox.start();
    await vi.waitFor(() => expect(h.posted('/claim')).toHaveLength(1));
    expect(h.deliveries).toEqual([]);

    h.advance(60_000);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1));
    expect(h.deliveries[0]).toMatchObject({ messageId: scheduled.id });
    h.inbox.dispose();
  });

  it('keeps immediate claim retries bounded across 15-minute schedule windows while allowing scheduled messages to retry in the next window', async () => {
    let failImmediate = true;
    let failScheduled = true;
    const h = harness({
      preferences: { arrival: 'now', scheduleMinutes: 15, people: { [KAI]: { arrival: 'scheduled' } } },
      beforeRequest: async (path) => {
        if (!path.endsWith('/claim')) return;
        if (path.includes(immediate.id) && failImmediate) throw new Error('persistent immediate claim failure');
        if (path.includes(scheduled.id) && failScheduled) throw new Error('persistent scheduled claim failure');
      },
    });
    const immediate = h.add(LIN, 'immediate bounded');
    const scheduled = h.add(KAI, 'scheduled next window');
    h.inbox.start();
    await vi.waitFor(() => expect(h.posted(`/${immediate.id}/claim`)).toHaveLength(1));
    await vi.waitFor(() => expect(h.posted(`/${scheduled.id}/claim`)).toHaveLength(1));

    await h.inbox.act({ kind: 'refresh' });
    await h.inbox.act({ kind: 'refresh' });
    expect(h.posted(`/${immediate.id}/claim`)).toHaveLength(1);
    expect(h.posted(`/${scheduled.id}/claim`)).toHaveLength(1);

    for (let step = 0; step < 4; step += 1) {
      const delay = [60_000, 120_000, 240_000, 480_000][step]!;
      h.advance(delay);
      h.tick(60_000);
      await vi.waitFor(() => expect(h.posted(`/${immediate.id}/claim`)).toHaveLength(step + 2));
    }
    expect(h.posted(`/${immediate.id}/claim`)).toHaveLength(5);

    for (let window = 0; window < 3; window += 1) {
      h.advance(15 * 60_000);
      h.tick(60_000);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    await h.inbox.sync();
    expect(h.posted(`/${immediate.id}/claim`)).toHaveLength(5);
    expect(h.posted(`/${scheduled.id}/claim`).length).toBeGreaterThan(5);

    failScheduled = false;
    h.advance(15 * 60_000);
    h.tick(60_000);
    await vi.waitFor(() => expect(h.deliveries).toContainEqual(expect.objectContaining({ messageId: scheduled.id })));
    expect(h.posted(`/${immediate.id}/claim`)).toHaveLength(5);

    failImmediate = false;
    await h.inbox.act({ kind: 'handle', messageId: immediate.id });
    expect(h.posted(`/${immediate.id}/claim`)).toHaveLength(6);
    expect(h.deliveries).toContainEqual(expect.objectContaining({ messageId: immediate.id }));
    h.inbox.dispose();
  });

  it('keeps in-flight immediate retry counting when another message is manually handled', async () => {
    let aClaimCount = 0;
    let markFifthAInFlight!: () => void;
    const fifthAInFlight = new Promise<void>(resolve => { markFifthAInFlight = resolve; });
    let rejectFifthA: ((error: Error) => void) | null = null;
    const h = harness({
      preferences: { arrival: 'now', people: { [KAI]: { arrival: 'ask' } } },
      beforeRequest: async (path) => {
        if (path !== `/inbox/messages/${msgA.id}/claim`) return;
        aClaimCount += 1;
        if (aClaimCount < 5) throw new PeerInboxError('UPSTREAM', 503);
        if (aClaimCount === 5) {
          markFifthAInFlight();
          await new Promise<void>((_resolve, reject) => { rejectFifthA = reject; });
        }
      },
    });
    const msgA = h.add(LIN, 'retry capped');
    const msgB = h.add(KAI, 'manual target');
    h.inbox.start();
    await vi.waitFor(() => expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(1));

    for (let step = 0; step < 3; step += 1) {
      const delay = [60_000, 120_000, 240_000][step]!;
      h.advance(delay);
      h.tick(60_000);
      await vi.waitFor(() => expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(step + 2));
    }

    h.advance(480_000);
    h.tick(60_000);
    await fifthAInFlight;
    expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(5);

    const handleB = h.inbox.act({ kind: 'handle', messageId: msgB.id });
    await vi.waitFor(() => expect(h.posted(`/${msgB.id}/request`)).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 0));

    rejectFifthA!(new PeerInboxError('UPSTREAM', 503));
    await handleB;

    expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(5);
    expect(h.posted(`/${msgB.id}/claim`)).toHaveLength(1);
    expect(h.deliveries).toContainEqual(expect.objectContaining({ messageId: msgB.id }));

    h.advance(480_000);
    h.tick(60_000);
    await h.inbox.sync();
    expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(5);
    h.inbox.dispose();
  });

  it('does not retry claim after unavailable errors while retrying retryable status codes', async () => {
    for (const failure of [
      new PeerInboxError('INBOX_UNAVAILABLE', 403),
      new PeerInboxError('ORGANIZATION_REQUIRED', 403),
    ]) {
      const h = harness({
        preferences: now,
        beforeRequest: async (path) => {
          if (path.endsWith('/claim')) throw failure;
        },
      });
      h.add(LIN, `unavailable ${failure.code}`);
      h.inbox.start();
      await vi.waitFor(() => expect(h.posted('/claim')).toHaveLength(1));

      for (const delay of [60_000, 120_000, 240_000, 480_000]) {
        h.advance(delay);
        h.tick(60_000);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(h.posted('/claim')).toHaveLength(1);
      expect(h.deliveries).toEqual([]);
      h.inbox.dispose();
    }

    let rateLimitedOnce = true;
    const retryable = harness({
      preferences: now,
      beforeRequest: async (path) => {
        if (path.endsWith('/claim') && rateLimitedOnce) {
          rateLimitedOnce = false;
          throw new PeerInboxError('RATE_LIMITED', 429);
        }
      },
    });
    const msg = retryable.add(LIN, 'retryable 429');
    retryable.inbox.start();
    await vi.waitFor(() => expect(retryable.posted('/claim')).toHaveLength(1));

    retryable.advance(60_000);
    retryable.tick(60_000);
    await vi.waitFor(() => expect(retryable.deliveries).toContainEqual(expect.objectContaining({ messageId: msg.id })));
    expect(retryable.posted('/claim')).toHaveLength(2);
    retryable.inbox.dispose();
  });

  it('does not re-claim a non-retryable immediate message while another immediate message retries', async () => {
    let allowB = false;
    const h = harness({
      preferences: now,
      beforeRequest: async (path) => {
        if (path === `/inbox/messages/${msgA.id}/claim`) throw new PeerInboxError('UPSTREAM', 503);
        if (path === `/inbox/messages/${msgB.id}/claim` && !allowB) throw new PeerInboxError('INBOX_UNAVAILABLE', 403);
      },
    });
    const msgA = h.add(LIN, 'transient 503');
    const msgB = h.add(LIN, 'non-retryable 403');
    h.inbox.start();
    await vi.waitFor(() => {
      expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(1);
      expect(h.posted(`/${msgB.id}/claim`)).toHaveLength(1);
    });

    for (const [index, delay] of [60_000, 120_000, 240_000, 480_000].entries()) {
      h.advance(delay);
      h.tick(60_000);
      await vi.waitFor(() => expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(index + 2));
      await h.inbox.sync();
    }

    expect(h.posted(`/${msgA.id}/claim`)).toHaveLength(5);
    expect(h.posted(`/${msgB.id}/claim`)).toHaveLength(1);

    allowB = true;
    await h.inbox.act({ kind: 'handle', messageId: msgB.id });
    expect(h.posted(`/${msgB.id}/claim`)).toHaveLength(2);
    expect(h.deliveries).toContainEqual(expect.objectContaining({ messageId: msgB.id }));
    h.inbox.dispose();
  });
});
