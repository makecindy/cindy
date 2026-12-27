import { describe, expect, it } from 'vitest';
import { HistoryViewController, HistoryViewHandoff, projectHistoryView } from '@cindy/maker-shared/message-window';
import { appendOptimisticUserMessage, confirmedHistoryUserClientIds, projectOptimisticUserMessages, reconcileOptimisticUserMessages, repliedHistoryUserClientIds } from '../session/optimisticUserMessages';
import { historySnapshotAgedOutAnchor } from '../session/durableOutbox';
import { buildMobileHistoryRenderItems } from '../session/mobileHistoryRender';
import { buildMobileMessageRenderItems } from '../session/messageRenderModel';
import { buildPendingSendItems, mergePendingSendItems } from '../session/pendingSendItems';
import { computeVanishedQueueItems, settleEnqueueResult, type QueueSettlingInput } from '../session/queueSettling';
import type { QueuedRemoteMessage, RemoteMessage } from '../session/types';

const none: ReadonlySet<string> = new Set();
const queued = {
  clientId: 'sent', text: 'hello',
  chatMessage: { clientId: 'sent', role: 'user', content: 'hello', createdAt: '2030-01-01T00:00:00Z' },
} as QueuedRemoteMessage;
const echo: RemoteMessage = {
  id: 'db-sent', clientId: 'sent', sessionId: 's', role: 'user', content: 'authoritative hello',
  createdAt: '2026-09-17T00:00:00Z', toolUseId: null, agentMeta: null,
};

const queueInput = (current: readonly QueuedRemoteMessage[] = [], overrides: Partial<QueueSettlingInput<QueuedRemoteMessage>> = {}): QueueSettlingInput<QueuedRemoteMessage> => ({
  previous: [queued], current, previousSteeringClientIds: none, currentSteeringClientIds: none,
  hiddenClientIds: none, locallyRemovedClientIds: none, ...overrides,
});

describe('sent message handoff', () => {
  it.each([false, true])('places a late harness boundary before the reserved send (history ready=%s)', async (ready) => {
    const previous: RemoteMessage = { ...echo, id: 'previous', clientId: 'previous', role: 'assistant',
      createdAt: '2026-09-16T23:59:00Z' };
    const boundary: RemoteMessage = { ...echo, id: 'switch', clientId: 'switch', role: 'agent_switch',
      content: { fromAgentKind: 'cc', toAgentKind: 'codex' }, createdAt: '2026-09-16T23:59:59Z' };
    let history = [previous];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(history, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    if (ready) await view.refresh();
    let slots = appendOptimisticUserMessage([], [previous], queued, 's');
    const raw = [previous, boundary];
    const handoff = new HistoryViewHandoff<RemoteMessage>(() => false);
    const render = () => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, raw);
      slots = reconcileOptimisticUserMessages(slots, raw, new Set(['sent']), confirmedHistoryUserClientIds(snapshot, raw));
      const messages = projectOptimisticUserMessages(state.messages, slots);
      return (snapshot.ready ? buildMobileHistoryRenderItems({ view, snapshot, messages,
        pendingHandoff: state.pending, staleTail: state.tail,
        localUserClientIds: new Set(slots.map((entry) => entry.message.clientId)), streaming: false, sessionId: 's' })
        : buildMobileMessageRenderItems(messages, { preserveSourceOrder: true })).map((item) => item.key);
    };
    const expected = ['message-previous', 'message-switch', 'message-sent'];
    expect(projectOptimisticUserMessages(raw, slots).map((message) => message.clientId))
      .toEqual(['previous', 'switch', 'sent']);
    if (!ready) expect(render()).toEqual(expected);
    history = [previous, boundary];
    await view.refresh();
    expect(render()).toEqual(expected);
    raw.push(echo);
    expect(render()).toEqual(expected);
    history = [...raw];
    await view.refresh();
    expect(render()).toEqual(expected);
    expect(slots).toEqual([]);
    view.setActive(false);
  });

  it('does not pull a later harness switch across a reply into an earlier send', () => {
    const reply: RemoteMessage = { ...echo, id: 'reply', clientId: 'reply', role: 'assistant' };
    const boundary: RemoteMessage = { ...echo, id: 'switch', clientId: 'switch', role: 'agent_switch' };
    const first = appendOptimisticUserMessage([], [], queued, 's');
    const slots = appendOptimisticUserMessage(first, [echo, reply], { ...queued, clientId: 'next' }, 's');
    expect(projectOptimisticUserMessages([echo, reply, boundary], slots).map((message) => message.clientId))
      .toEqual(['sent', 'reply', 'switch', 'next']);
  });

  it.each([false, true])('keeps consecutive switches with their sends without a reply (next echoed=%s)', (echoed) => {
    const firstSwitch: RemoteMessage = { ...echo, id: 'switch-first', clientId: 'switch-first', role: 'agent_switch' };
    const secondSwitch: RemoteMessage = { ...firstSwitch, id: 'switch-next', clientId: 'switch-next' };
    const nextEcho: RemoteMessage = { ...echo, id: 'db-next', clientId: 'next' };
    const first = reconcileOptimisticUserMessages(appendOptimisticUserMessage([], [], queued, 's'), [echo], none, none);
    let slots = appendOptimisticUserMessage(first, [firstSwitch, echo], { ...queued, clientId: 'next' }, 's');
    const raw = [firstSwitch, echo, secondSwitch, ...(echoed ? [nextEcho] : [])];
    const expected = ['switch-first', 'sent', 'switch-next', 'next'];
    expect(projectOptimisticUserMessages(raw, slots).map((message) => message.clientId)).toEqual(expected);
    expect(projectOptimisticUserMessages(raw.filter((message) => message.clientId !== 'sent'), slots)
      .map((message) => message.clientId)).toEqual(expected);
    const history = [firstSwitch, echo, secondSwitch, nextEcho];
    slots = reconcileOptimisticUserMessages(slots, history, none, new Set(expected));
    expect(slots).toEqual([]);
    expect(projectOptimisticUserMessages(history, slots).map((message) => message.clientId)).toEqual(expected);
  });

  it.each([false, true])('keeps a new send after history-only replies (echo=%s)', async (hasEcho) => {
    const previousUser = { ...echo, id: 'previous-user', clientId: 'previous-user', createdAt: '2026-09-16T23:59:00Z' };
    const previousReply: RemoteMessage = { ...echo, id: 'previous-reply', clientId: 'previous-reply', role: 'assistant', createdAt: '2026-09-16T23:59:10Z' };
    const freshReply: RemoteMessage = { ...previousReply, id: 'fresh-reply', clientId: 'fresh-reply', createdAt: '2026-09-16T23:59:20Z' };
    const nextReply: RemoteMessage = { ...previousReply, id: 'next-reply', clientId: 'next-reply', createdAt: '2026-09-17T00:00:10Z' };
    let history = [previousUser, previousReply];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(history, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const handoff = new HistoryViewHandoff<RemoteMessage>(() => true);
    const snapshot = view.getSnapshot();
    const displayed = handoff.reconcile(snapshot, []).messages;
    let slots = appendOptimisticUserMessage([], [], queued, 's', displayed);
    const freshSlots = appendOptimisticUserMessage([], [freshReply], queued, 's', displayed);
    expect(projectOptimisticUserMessages([...displayed, freshReply, nextReply], freshSlots)
      .map((row) => row.clientId)).toEqual(['previous-user', 'previous-reply', 'fresh-reply', 'sent', 'next-reply']);
    const raw = [...(hasEcho ? [echo] : []), nextReply];
    const render = () => {
      const snapshot = view.getSnapshot();
      slots = reconcileOptimisticUserMessages(slots, raw, new Set(['sent']), confirmedHistoryUserClientIds(snapshot, raw));
      const state = handoff.reconcile(snapshot, raw);
      return buildMobileHistoryRenderItems({ view, snapshot,
        messages: projectOptimisticUserMessages(state.messages, slots), pendingHandoff: state.pending,
        localUserClientIds: new Set(slots.map((entry) => entry.message.clientId)), streaming: false, sessionId: 's' })
        .map((item) => item.key);
    };
    const expected = [
      'message-previous-user', 'message-previous-reply', 'message-sent', 'message-next-reply',
    ];
    expect(render()).toEqual(expected);
    await view.refresh();
    expect(render()).toEqual(expected);
    history = [previousUser, previousReply, echo, nextReply];
    await view.refresh();
    expect(render()).toEqual(expected);
    expect(slots).toEqual([]);
    expect(appendOptimisticUserMessage([], [], queued, 's', history)).toEqual([]);
    view.setActive(false);
  });

  it.each([false, true])('keeps exactly one user row across a stale history page (initially ready=%s)', async (ready) => {
    let history: RemoteMessage[] = [];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(history, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    if (ready) await view.refresh();
    const handoff = new HistoryViewHandoff<RemoteMessage>((row) => row.agentMeta?.isStreaming === true);
    let slots = appendOptimisticUserMessage([], [], queued, 's');
    const render = (raw: RemoteMessage[], active = none) => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, raw);
      slots = reconcileOptimisticUserMessages(slots, raw, active, confirmedHistoryUserClientIds(snapshot, raw));
      const messages = projectOptimisticUserMessages(state.messages, slots);
      return snapshot.ready
        ? buildMobileHistoryRenderItems({ view, snapshot, messages, pendingHandoff: state.pending,
          localUserClientIds: new Set(slots.map((entry) => entry.message.clientId)), streaming: false, sessionId: 's' })
        : buildMobileMessageRenderItems(messages, { preserveSourceOrder: true });
    };
    expect(render([], new Set(['sent'])).map((item) => item.key)).toEqual(['message-sent']);
    expect(render([echo]).map((item) => item.key)).toEqual(['message-sent']);
    await view.refresh();
    const stale = render([echo]);
    expect(stale.map((item) => item.key)).toEqual(['message-sent']);
    expect(JSON.stringify(stale)).toContain('authoritative hello');
    expect(slots).toHaveLength(1);
    history = [echo];
    await view.refresh();
    expect(render([echo]).map((item) => item.key)).toEqual(['message-sent']);
    expect(slots).toHaveLength(0);
    history = [];
    await view.refresh();
    expect(render([])).toEqual([]);
    view.setActive(false);
  });

  it.each([false, true])('covers drain before the queued frame commits (reserved=%s)', (reserved) => {
    let slots = reserved ? appendOptimisticUserMessage([], [], queued, 's') : [];
    const settling = settleEnqueueResult([], queued, true, queueInput());
    slots = [...reconcileOptimisticUserMessages(slots, [], new Set(settling.map((item) => item.clientId)), none)];
    const pending = buildPendingSendItems({ queue: [], settling, outbox: [], hiddenClientIds: none,
      sendingClientIds: none, editingClientId: null, steeringClientIds: none, presentationByClientId: new Map() });
    const render = (raw: RemoteMessage[]) => mergePendingSendItems(
      buildMobileMessageRenderItems(projectOptimisticUserMessages(raw, slots), { preserveSourceOrder: true }),
      pending, new Set(slots.filter((entry) => !raw.some((row) => row.clientId === entry.message.clientId))
        .map((entry) => entry.message.clientId)),
    );
    expect(render([]).map((item) => item.key)).toEqual(['message-sent']);
    expect(render([echo]).map((item) => item.key)).toEqual(['message-sent']);
    expect(settleEnqueueResult(settling, queued, true, queueInput())).toBe(settling);
    expect(settleEnqueueResult(settling, queued, false, queueInput())).toEqual([]);
  });

  it('does not claim a settling item while it remains queued', () => {
    const settling: QueuedRemoteMessage[] = [];
    expect(settleEnqueueResult(settling, queued, true, queueInput([queued]))).toBe(settling);
  });

  it('retains a busy send through raw-to-history switching without duplicating the echo', async () => {
    let history: RemoteMessage[] = [];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(history, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const handoff = new HistoryViewHandoff<RemoteMessage>(() => false);
    let settling = settleEnqueueResult([], queued, true, queueInput());
    const render = () => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, [echo]);
      const confirmed = confirmedHistoryUserClientIds(snapshot, [echo]);
      settling = settling.filter((item) => !confirmed.has(item.clientId));
      const pending = buildPendingSendItems({ queue: [], settling, outbox: [],
        hiddenClientIds: new Set(state.messages.map((row) => row.clientId)), sendingClientIds: none,
        editingClientId: null, steeringClientIds: none, presentationByClientId: new Map() });
      const rendered = snapshot.ready
        ? buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages, streaming: false, sessionId: 's' })
        : buildMobileMessageRenderItems(state.messages);
      return mergePendingSendItems(rendered, pending, none);
    };
    expect(render().map((item) => item.key)).toEqual(['message-sent']);
    expect(settling).toHaveLength(1);
    await view.refresh();
    expect(render().map((item) => item.key)).toEqual(['message-sent']);
    history = [echo];
    await view.refresh();
    expect(render().map((item) => item.key)).toEqual(['message-sent']);
    expect(settling).toEqual([]);
    view.setActive(false);
  });

  it.each(['queue drain', 'enqueue result', 'late echo', 'saved anchor'])(
    'retires an answered send outside the latest history page on %s', async (source) => {
      const sent = { ...echo, rowid: 10 };
      const reply: RemoteMessage = { ...sent, id: 'reply', clientId: 'reply', role: 'assistant', rowid: 11,
        createdAt: '2026-09-17T00:00:30Z', agentMeta: { turnCompleted: true } };
      const newer = { ...sent, id: 'newer', clientId: 'newer', rowid: 50, createdAt: '2026-09-21T00:00:00Z' };
      const latest = { ...reply, id: 'latest', clientId: 'latest', rowid: 51, createdAt: '2026-09-21T00:00:30Z' };
      const view = new HistoryViewController<RemoteMessage>({
        page: async before => ({ version: 1, items: projectHistoryView(before ? [sent, reply] : [newer, latest], false),
          hasMore: !before, nextCursor: before ? null : 'older' }),
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
      });
      await view.refresh();
      const handoff = new HistoryViewHandoff<RemoteMessage>(() => false);
      const old = { ...queued, chatMessage: { ...queued.chatMessage, createdAt: sent.createdAt } };
      const fresh = { ...queued, clientId: 'fresh', chatMessage: { ...queued.chatMessage, clientId: 'fresh' } };
      const raw = source === 'saved anchor' ? [] : [sent, reply];
      const snapshot = view.getSnapshot();
      const scope = { sessionId: 's', clientIds: new Set(['sent', 'fresh']) };
      const agedOut = source === 'saved anchor' && historySnapshotAgedOutAnchor(snapshot, sent)
        ? new Set([sent.clientId]) : none;
      const confirmed = confirmedHistoryUserClientIds(snapshot, raw, scope, agedOut);
      const input = queueInput([], { previous: [old], hiddenClientIds: source === 'late echo' ? none : confirmed });
      const vanished = source === 'enqueue result' ? settleEnqueueResult([], old, true, input)
        : computeVanishedQueueItems(input);
      const settling = source === 'late echo' ? vanished.filter(item => !confirmed.has(item.clientId)) : vanished;
      // Once cache handoff removes the outbox record, only the queue state can keep the old bubble alive.
      const render = () => {
        const snapshot = view.getSnapshot();
        const { messages } = handoff.reconcile(snapshot, raw);
        const pending = buildPendingSendItems({ queue: [], settling: [...settling, fresh], outbox: [],
          hiddenClientIds: new Set(messages.map(row => row.clientId)), sendingClientIds: none,
          editingClientId: null, steeringClientIds: none, presentationByClientId: new Map() });
        return mergePendingSendItems(buildMobileHistoryRenderItems({ view, snapshot, messages,
          streaming: false, sessionId: 's' }), pending, none).map(item => [item.key, item.type]);
      };
      const tail = [['message-newer', 'message'], ['message-latest', 'message'], ['message-fresh', 'pending_send']];
      expect(render()).toEqual(tail);
      expect(settling).toEqual([]);
      for (const unconfirmed of [{ ...sent, sessionId: 'other' }, { ...sent, rowid: undefined },
        { ...sent, id: 'mobile-stream-sent' }, { ...sent, createdAt: latest.createdAt, rowid: 52 }]) {
        expect(confirmedHistoryUserClientIds(snapshot, [unconfirmed], scope).has('sent')).toBe(false);
      }
      await view.loadOlder();
      expect(render()).toEqual([['message-sent', 'message'], ['message-reply', 'message'], ...tail]);
      view.setActive(false);
    },
  );

  it('drops a reservation when the raw echo is deleted before history takes over', () => {
    let slots = appendOptimisticUserMessage([], [], queued, 's');
    slots = reconcileOptimisticUserMessages(slots, [echo], none, none);
    expect(slots[0].message).toBe(echo);
    expect(reconcileOptimisticUserMessages(slots, [], none, none)).toEqual([]);
  });

  it.each(['CHANNEL_NOT_ALLOWED', 'UNSUPPORTED_CAPABILITY', 'NETWORK_ERROR'])('uses raw ordering only for permanent history unavailability: %s', async (error) => {
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => { throw new Error(error); },
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const raw = [{ ...echo, clientId: 'other-controller', id: 'other-controller' }, echo];
    const confirmed = confirmedHistoryUserClientIds(view.getSnapshot(), raw);
    const slots = reconcileOptimisticUserMessages(appendOptimisticUserMessage([], [], queued, 's'), raw, none, confirmed);
    if (error === 'NETWORK_ERROR') {
      expect(confirmed.size).toBe(0);
      expect(slots).toHaveLength(1);
    } else {
      expect(slots).toEqual([]);
      expect(projectOptimisticUserMessages(raw, slots)).toBe(raw);
      expect(confirmed.has('sent')).toBe(true);
    }
    view.setActive(false);
  });

  it('does not revive a remotely deleted middle item after enqueue acceptance', () => {
    const predecessor = { ...queued, clientId: 'before' };
    expect(settleEnqueueResult([], queued, true, queueInput([predecessor], {
      previous: [predecessor, queued],
    }))).toEqual([]);
    expect(settleEnqueueResult([], queued, true, queueInput([], {
      previous: [predecessor, queued],
    }))).toEqual([queued]);
    expect(settleEnqueueResult([], queued, true, queueInput([predecessor], {
      previous: [predecessor, queued], currentSteeringClientIds: new Set(['sent']),
    }))).toEqual([queued]);
  });

  it.each(['hiddenClientIds', 'locallyRemovedClientIds'] as const)('does not settle an already retired item (%s)', (field) => {
    expect(settleEnqueueResult([], queued, true, queueInput([], { [field]: new Set(['sent']) }))).toEqual([]);
  });

  it('requires an ordered, finished reply for the confirmed input across history and live windows', async () => {
    const input = { ...echo, rowid: 10 };
    const reply: RemoteMessage = { ...input, id: 'reply', clientId: 'reply', role: 'assistant', rowid: 11,
      createdAt: '2026-09-17T00:00:02Z', agentMeta: { turnCompleted: true } };
    const previous = { ...reply, id: 'old', clientId: 'old', createdAt: '2026-09-16T23:59:59Z', rowid: 9 };
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([previous, input], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const snapshot = view.getSnapshot();
    const scope = { sessionId: input.sessionId, clientIds: new Set([input.clientId]) };
    const settled = (...live: RemoteMessage[]) => repliedHistoryUserClientIds(snapshot, live, scope).has(input.clientId);
    const other = { ...input, id: 'other', clientId: 'other', createdAt: '2026-09-17T00:00:01Z' };
    expect(repliedHistoryUserClientIds(snapshot, [reply])).toEqual(none);
    expect(repliedHistoryUserClientIds(snapshot, [reply], { ...scope, clientIds: new Set(['other']) })).toEqual(none);
    expect(settled({ ...reply, sessionId: 'elsewhere' })).toBe(false);
    expect(settled({ ...previous, createdAt: reply.createdAt })).toBe(false);
    expect(settled({ ...reply, createdAt: '2026-09-16T23:59:59Z' })).toBe(false);
    expect(settled({ ...reply, createdAt: input.createdAt, rowid: 9 })).toBe(false);
    expect(settled({ ...reply, createdAt: input.createdAt, rowid: undefined })).toBe(false);
    expect(settled({ ...reply, createdAt: 'invalid' })).toBe(false);
    expect(settled({ ...reply, agentMeta: null })).toBe(false);
    expect(settled({ ...reply, agentMeta: { isStreaming: true, turnCompleted: true } })).toBe(false);
    expect(settled({ ...reply, content: { streaming: true } })).toBe(false);
    expect(settled({ ...reply, id: 'mobile-stream-reply' })).toBe(false);
    expect(settled(other, reply)).toBe(false);
    expect(settled({ ...other, createdAt: input.createdAt, rowid: undefined }, reply)).toBe(false);
    expect(settled({ ...reply, createdAt: input.createdAt })).toBe(true);
    expect(settled({ ...other, createdAt: '2026-09-16T23:59:59Z' }, reply)).toBe(true);
    expect(settled({ ...reply, rowid: undefined })).toBe(true);
  });

  it('只有后面已出现消息的已确认用户行才算 turn 跑过', async () => {
    const previousReply: RemoteMessage = { ...echo, id: 'previous-reply', clientId: 'previous-reply', role: 'assistant', createdAt: '2026-09-16T23:59:10Z' };
    const reply: RemoteMessage = { ...previousReply, id: 'reply', clientId: 'reply', createdAt: '2026-09-17T00:00:10Z' };
    let history: RemoteMessage[] = [previousReply, echo];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(history, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    expect(repliedHistoryUserClientIds(view.getSnapshot(), [previousReply])).toEqual(new Set());
    expect(repliedHistoryUserClientIds(view.getSnapshot(), [echo, reply])).toEqual(new Set(['sent']));
    history = [previousReply, echo, reply];
    await view.refresh();
    expect(repliedHistoryUserClientIds(view.getSnapshot(), [previousReply])).toEqual(new Set(['sent']));
  });
});
