import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CONTINUE_AFTER_ERROR_PROMPT, UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { i18n } from '@/i18n';
import { formatQuoteForSend } from '@cindy/maker-shared/chat-quotes';
import {
  appendPendingSendItems,
  buildMobileMessageListExtraData,
  buildPendingSendItems,
  isPendingSendItemSelected,
  mergePendingSendItems,
  pendingSendItemKey,
  pendingSendBubbleText,
  pendingSendSpins,
  pendingSendPreparationKey,
  type MobilePendingSendActions,
} from '@/session/pendingSendItems';
import { buildOutboxItem, type MobileOutboxDisplayItem } from '@/session/sessionOutbox';
import type { QueuedRemoteMessage, RemoteMessage } from '@/session/types';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { buildQueueRowPresentation, confirmedQueueClientIds } from '@/session/inputProjection';
import { bindOutboxProjection } from '@/session/durableOutboxDelivery';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '@/session/messageRenderModel';
import { insertMobileTurnChanges } from '@/session/mobileTurnChanges';
import { buildMobileStreamingRenderWindow } from '@/session/messageRenderStreamingCache';
import { computeVanishedQueueItems } from '@/session/queueSettling';
import { appendOptimisticUserMessage, mergeAnchoredOutboxOptimisticUsers, projectOptimisticUserMessages, reconcileOptimisticUserMessages, type OptimisticUserMessage } from '@/session/optimisticUserMessages';
import { captureOutboxTimelineAnchor, type DurableOutboxRecord } from '@/session/durableOutbox';

const NO_IDS: ReadonlySet<string> = new Set();
const NO_PRESENTATION: ReadonlyMap<string, { actions: MobilePendingSendActions; hint: string | null }> = new Map();

function queued(clientId: string, text = `text-${clientId}`): QueuedRemoteMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'm',
    effort: '',
    permissionMode: 'ask',
    workingDir: '/tmp',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: '2026-07-30T00:00:00.000Z',
    },
    createOpts: { agentKind: 'codex', workingDir: '/tmp' },
  } as unknown as QueuedRemoteMessage;
}

function outboxItem(clientId: string, overrides: Partial<MobileOutboxDisplayItem> = {}): MobileOutboxDisplayItem {
  return {
    clientId,
    text: `outbox-${clientId}`,
    quotesEncoded: false,
    attachmentCount: 0,
    uploadedCount: 0,
    thumbnails: [],
    fileCount: 0,
    failed: false,
    errorText: null,
    ...overrides,
  };
}

function build(overrides: Partial<Parameters<typeof buildPendingSendItems>[0]> = {}) {
  return buildPendingSendItems({
    queue: [],
    settling: [],
    outbox: [],
    hiddenClientIds: NO_IDS,
    sendingClientIds: NO_IDS,
    editingClientId: null,
    steeringClientIds: NO_IDS,
    presentationByClientId: NO_PRESENTATION,
    ...overrides,
  });
}

describe('appendPendingSendItems', () => {
  it.each(['text', 'image'])('replaces %s pending rows when history arrives before queue reconciliation', (kind) => {
    const pending = build({ outbox: [outboxItem('sent', kind === 'image' ? {
      text: '', attachmentCount: 1, uploadedCount: 1,
      thumbnails: [{ key: 'sent-slot-0', uri: 'file:///image.png', ossRef: null, uploading: false }],
    } : {}), outboxItem('next')] });
    const previous = { key: 'message-previous', type: 'message' };
    const delivered = { key: pendingSendItemKey('sent'), type: 'message' };
    expect(appendPendingSendItems([previous], pending)).toEqual([previous, ...pending]);
    const during = appendPendingSendItems([previous, delivered], pending);
    expect(during).toEqual([previous, delivered, pending[1]]);
    expect(new Set(during.map((row) => row.key)).size).toBe(during.length);
    expect(appendPendingSendItems([previous, delivered], pending.slice(1))).toEqual(during);
  });

  it('retains the rendered list when no optimistic rows remain', () => {
    const rendered = [{ key: pendingSendItemKey('sent') }];
    expect(appendPendingSendItems(rendered, [])).toBe(rendered);
    expect(appendPendingSendItems(rendered, build({ queue: [queued('sent')] }))).toBe(rendered);
  });
});

describe('reply before user echo', () => {
  const sessionId = 'reply-order';
  function row(clientId: string, role: RemoteMessage['role'], seconds: number): RemoteMessage {
    return { id: clientId, clientId, sessionId, role,
      createdAt: new Date(Date.UTC(2026, 6, 30, 0, 0, seconds)).toISOString(),
      content: role === 'user' ? { text: 'Continue' } : 'Reply', toolUseId: null, agentMeta: null };
  }
  function push(message: RemoteMessage) {
    remoteSessionStore.applyRemotePush('dev', 'local-db:messages:created', { sessionId, message });
  }
  function reserve(current: readonly OptimisticUserMessage[] = [], clientId = 'sent') {
    return appendOptimisticUserMessage(current, remoteSessionStore.getMessages(sessionId), queued(clientId), sessionId);
  }
  function render(pending: ReturnType<typeof build>, slots: readonly OptimisticUserMessage[]) {
    const messages = remoteSessionStore.getMessages(sessionId);
    const echoed = new Set(messages.map((message) => message.clientId));
    return mergePendingSendItems(buildMobileMessageRenderItems(
      projectOptimisticUserMessages(messages, slots), { isSessionStreaming: true, preserveSourceOrder: true },
    ), pending, new Set(slots.map((entry) => entry.message.clientId).filter((id) => !echoed.has(id))));
  }
  afterEach(() => { remoteSessionStore.clear(); vi.useRealTimers(); });

  it('keeps one unsent row at its original place after the following turn is delivered', () => {
    const old = queued('old', 'Keep the original body');
    push(row('new', 'user', 2));
    push(row('new-reply', 'assistant', 3));
    const pending = build({
      settling: [old],
      outbox: [outboxItem('old', { historyConfirmation: 'unconfirmed' })],
      unsent: [{ item: old, generation: 'retained-generation', receivedAt: Date.UTC(2026, 6, 30, 0, 0, 1) }],
    });
    expect(pending).toEqual([expect.objectContaining({ clientId: 'old', phase: 'failed',
      text: 'Keep the original body', unsentGeneration: 'retained-generation' })]);
    expect(render(pending, []).map(({ key }) => key)).toEqual(['message-old', 'message-new', 'message-new-reply']);
  });

  it.each([false, true])('leaves unreserved busy sends to authoritative history (separate renders: %s)', (separateRenders) => {
    push(row('current', 'user', 0));
    push(row('current-reply', 'assistant', 1));
    const previousQueue = [queued('sent')];
    expect(render(build({ queue: previousQueue }), []).at(-1)?.key).toBe('message-sent');
    push(row('next-reply', 'assistant', 3));
    if (separateRenders) {
      expect(render(build({ queue: previousQueue }), []).map((item) => item.key)).toEqual([
        'message-current', 'message-current-reply', 'message-next-reply', 'message-sent',
      ]);
    }
    const settling = computeVanishedQueueItems({
      previous: previousQueue, current: [], previousSteeringClientIds: NO_IDS,
      currentSteeringClientIds: NO_IDS, hiddenClientIds: NO_IDS, locallyRemovedClientIds: NO_IDS,
    });
    expect(render(build({ settling }), []).map((item) => item.key)).toEqual([
      'message-current', 'message-current-reply', 'message-next-reply', 'message-sent',
    ]);
    push(row('sent', 'user', 2));
    expect(render(build({ settling }), []).map((item) => item.key)).toEqual([
      'message-current', 'message-current-reply', 'message-sent', 'message-next-reply',
    ]);
  });

  it('keeps a visible user row in place while its delivery still needs confirmation', () => {
    const initial = buildMobileMessageRenderItems([
      row('sent', 'user', 0), row('reply', 'assistant', 1),
    ], { isSessionStreaming: true });
    const pending = build({
      queue: [queued('sent')],
      outbox: [outboxItem('sent', { historyConfirmation: 'unconfirmed' }), outboxItem('next')],
      hiddenClientIds: new Set(['sent']),
    });
    expect(pending[0]).toMatchObject({ type: 'pending_send', key: 'message-sent',
      historyConfirmation: 'unconfirmed', canCancel: false, actions: null });
    const visible = mergePendingSendItems(initial, pending, NO_IDS);
    expect(visible.map((entry) => entry.key)).toEqual(['message-sent', 'message-reply', 'message-next']);
    expect(visible[0]).toEqual({ ...initial[0], historyConfirmation: 'unconfirmed' });
    expect(visible[1]).toBe(initial[1]);
  });

  it.each(['unconfirmed', 'requested'] as const)('retires %s controls as soon as the matching user row enters history', (historyConfirmation) => {
    const history = buildMobileMessageRenderItems([
      row('sent', 'user', 0), row('reply', 'assistant', 1),
    ], { isSessionStreaming: false });
    const pending = build({ outbox: [
      outboxItem('sent', { historyConfirmation }), outboxItem('next', { historyConfirmation: 'unconfirmed' }),
    ] });
    expect(mergePendingSendItems(history, pending, NO_IDS, new Set(['sent'])))
      .toEqual([...history, pending[1]]);
  });

  it('keeps a later attachment in place without a sending or upload spinner', () => {
    const pending = build({ outbox: [
      outboxItem('head', { historyConfirmation: 'unconfirmed' }),
      outboxItem('next', { waitingForPrevious: true, attachmentCount: 1,
        thumbnails: [{ key: 'photo', uri: null, ossRef: null, uploading: true }] }),
    ] });
    expect(pending.map((item) => item.clientId)).toEqual(['head', 'next']);
    expect(pending[1]).toMatchObject({ phase: 'waiting', waitingFor: 'previous', thumbs: [{ uploading: false }] });
    expect(pendingSendSpins(pending[1].phase)).toBe(false);
  });

  it('invalidates the streaming prefix when a local user introduces a new turn boundary', () => {
    const old = [row('old-user', 'user', 0), { ...row('old-thinking', 'thinking', 1), content: { text: 'Old thought' } }];
    const previous = buildMobileStreamingRenderWindow({
      cacheKey: 'en', messages: old, messageStructureToken: {},
      options: { isSessionStreaming: true, sessionId },
    });
    const slots = appendOptimisticUserMessage([], old, queued('sent'), sessionId);
    const current = [...old, { ...row('new-thinking', 'thinking', 3), content: { text: 'New thought' } }];
    const next = buildMobileStreamingRenderWindow({
      cacheKey: 'en', messages: projectOptimisticUserMessages(current, slots),
      messageStructureToken: {}, previousPrefix: previous.prefix,
      options: { isSessionStreaming: true, preserveSourceOrder: true, sessionId },
    });
    expect(next.items.map((item) => item.key)).toEqual([
      'message-old-user', 'work-old-thinking', 'message-sent', 'work-new-thinking',
    ]);
  });

  it.each(['settling', 'sending'])('keeps the %s bubble before an early reply and replaces it in place', (phase) => {
    push(row('old-user', 'user', 0));
    push(row('old-reply', 'assistant', 1));
    const slots = reserve();
    const pending = build({
      settling: phase === 'settling' ? [queued('sent')] : [],
      queue: phase === 'sending' ? [queued('sent'), queued('next')] : [queued('next')],
      sendingClientIds: new Set(phase === 'sending' ? ['sent'] : []),
      outbox: [outboxItem('upload', { attachmentCount: 1, uploadedCount: 0 })],
    });
    push(row('reply', 'assistant', 3));
    const before = render(pending, slots);
    expect(before.map((item) => item.key)).toEqual([
      'message-old-user', 'message-old-reply', 'message-sent', 'message-reply', 'message-next', 'message-upload',
    ]);
    expect(before[2]).toBe(pending[0]);
    push(row('sent', 'user', 2));
    expect(render(pending, slots).map((item) => item.key)).toEqual(before.map((item) => item.key));
    expect(render(pending, slots)[2].type).toBe('message');
  });

  it.each(['2020-01-01', '2030-01-01'])('ignores a phone clock set to %s', (clock) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(clock));
    const source = queued('sent');
    source.chatMessage.createdAt = new Date().toISOString();
    const slots = appendOptimisticUserMessage([], [], source, sessionId);
    const pending = build({ settling: [source] });
    remoteSessionStore.applyRemotePush('dev', 'maker:event', {
      sessionId, persistId: 'reply', event: { type: 'text', data: { text: 'Reply', isFinal: false } },
    });
    vi.advanceTimersByTime(100);
    expect(render(pending, slots).map((item) => item.key)).toEqual(['message-sent', 'message-reply']);
    push(row('sent', 'user', 2));
    expect(render(pending, slots).map((item) => item.key)).toEqual(['message-sent', 'message-reply']);
  });

  it('separates new folded work from the previous turn before grouping', () => {
    push(row('old-user', 'user', 0));
    push({ ...row('old-thinking', 'thinking', 1), content: { text: 'Old thought' } });
    const slots = reserve();
    push({ ...row('thinking', 'thinking', 3), content: { text: 'New thought' } });
    const items = render(build({ settling: [queued('sent')] }), slots);
    expect(items.map((item) => item.key)).toEqual([
      'message-old-user', 'work-old-thinking', 'message-sent', 'work-thinking',
    ]);
  });

  it.each(['image', 'synthetic'])('retains the reserved %s bubble before reply grouping', (kind) => {
    const source = queued('sent', kind === 'synthetic' ? '[UI_ACTION_TRIGGER] hidden action' : '');
    if (kind === 'image') source.chatMessage.images = [{ url: 'https://example.com/image.png', name: 'image.png' }];
    const slots = appendOptimisticUserMessage([], [], source, sessionId);
    push(row('reply', 'assistant', 3));
    const pending = build({ settling: [source] });
    const items = render(pending, slots);
    expect(items.map((item) => item.key)).toEqual(['message-sent', 'message-reply']);
    expect(items[0]).toBe(pending[0]);
    expect(JSON.stringify(items[0])).not.toContain('hidden action');
  });

  it.each(['sent', 'second'])('keeps two reserved positions when %s echoes first', (firstEcho) => {
    let slots = reserve();
    push(row('reply', 'assistant', 3));
    slots = reserve(slots, 'second');
    push(row('second-reply', 'assistant', 5));
    let pending = build({ settling: [queued('sent'), queued('second')] });
    const expected = ['message-sent', 'message-reply', 'message-second', 'message-second-reply'];
    expect(render(pending, slots).map((item) => item.key)).toEqual(expected);
    push(row(firstEcho, 'user', firstEcho === 'sent' ? 2 : 4));
    expect(render(pending, slots).map((item) => item.key)).toEqual(expected);
    pending = pending.filter((item) => item.clientId !== firstEcho);
    slots = reconcileOptimisticUserMessages(slots, remoteSessionStore.getMessages(sessionId),
      new Set(pending.map((item) => item.clientId)), new Set([firstEcho]));
    expect(render(pending, slots).map((item) => item.key)).toEqual(expected);
  });

  it('keeps a busy follow-up and unsent outbox at the tail until dispatch', () => {
    push(row('current', 'user', 0));
    const pending = build({ queue: [queued('next')], sendingClientIds: new Set(['next']), outbox: [outboxItem('upload')] });
    push(row('reply', 'assistant', 3));
    expect(render(pending, []).map((item) => item.key))
      .toEqual(['message-current', 'message-reply', 'message-next', 'message-upload']);
    const slots = reserve([], 'next');
    push(row('next-reply', 'assistant', 5));
    expect(render(build({ settling: [queued('next')] }), slots).map((item) => item.key))
      .toEqual(['message-current', 'message-reply', 'message-next', 'message-next-reply']);
  });

  it('drops failed, cancelled, and rolled-back queue reservations', () => {
    const slots = reserve();
    expect(reconcileOptimisticUserMessages(slots, [], NO_IDS, NO_IDS)).toEqual([]);
    expect(reconcileOptimisticUserMessages(slots, [], new Set(['sent']), NO_IDS)).toBe(slots);
    const echo = row('sent', 'user', 2);
    const echoedSlots = reconcileOptimisticUserMessages(slots, [echo], NO_IDS, NO_IDS);
    expect(echoedSlots).toEqual([{ ...slots[0], message: echo }]);
    expect(reconcileOptimisticUserMessages(echoedSlots, [echo], NO_IDS, NO_IDS)).toBe(echoedSlots);
    expect(reconcileOptimisticUserMessages(slots, [row('sent', 'user', 2)], NO_IDS, new Set(['sent']))).toEqual([]);
  });

  it('preserves prepended history and does not use timestamps to reanchor the send', () => {
    push(row('old-reply', 'assistant', 1));
    const slots = reserve();
    push(row('older-user', 'user', 0));
    push(row('reply', 'assistant', 3));
    expect(render(build({ settling: [queued('sent')] }), slots).map((item) => item.key))
      .toEqual(['message-older-user', 'message-old-reply', 'message-sent', 'message-reply']);
  });

  it('places an accepted first-in-session outbox message ahead of a cached reply on reopen', () => {
    const rendered = buildMobileMessageRenderItems([
      row('reply-1', 'assistant', 5),
    ]);
    const pending = build({
      outbox: [
        outboxItem('first-user', {
          deliveryAccepted: true,
          dispatching: true,
          sentAt: Date.parse('2030-01-01T00:00:00Z'),
          timelineAnchor: { firstInSession: true },
        }),
        outboxItem('unsent-follow-up', {
          sentAt: Date.parse('2020-01-01T00:00:00Z'),
          timelineAnchor: { precedingClientIds: ['reply-1'], afterCreatedAt: '2026-07-30T00:00:05.000Z' },
        }),
      ],
      outboxWaitingFor: 'computer',
    });
    const merged = mergePendingSendItems(rendered, pending, NO_IDS);
    expect(merged.map((item) => item.key)).toEqual([
      'message-first-user',
      'message-reply-1',
      'message-unsent-follow-up',
    ]);
  });

  it('restores turn boundary before grouping so a prior final reply does not fold into the next turn', () => {
    const u0 = row('u0', 'user', 0);
    const a0 = row('a0', 'assistant', 1);
    const thinking1: RemoteMessage = { ...row('thinking-1', 'thinking', 3), content: { text: 'Reasoning' } };
    const a1 = row('a1', 'assistant', 4);
    const record = {
      version: 1,
      accountId: 'alice',
      deviceId: 'dev',
      createdAt: Date.parse('2030-01-01T00:00:00Z'),
      state: 'host-owned',
      uploads: [],
      item: { clientId: 'u1', sessionId, text: 'follow up', attachmentSlots: [] },
      timelineAnchor: {
        precedingClientIds: ['u0', 'a0'],
        afterCreatedAt: a0.createdAt,
      },
    } as unknown as DurableOutboxRecord;
    const slots = mergeAnchoredOutboxOptimisticUsers([], [record], sessionId, NO_IDS, NO_IDS);
    const projected = projectOptimisticUserMessages([u0, a0, thinking1, a1], slots);
    const rendered = buildMobileMessageRenderItems(projected, { preserveSourceOrder: true });
    const pending = build({
      outbox: [
        outboxItem('u1', {
          deliveryAccepted: true,
          dispatching: true,
          timelineAnchor: record.timelineAnchor,
        }),
      ],
    });
    const merged = mergePendingSendItems(rendered, pending, new Set(['u1']));
    expect(merged.map((item) => item.key)).toEqual([
      'message-u0',
      'message-a0',
      'message-u1',
      'work-thinking-1',
      'message-a1',
    ]);
    expect(merged[2]).toBe(pending[0]);

    const replyOnly = buildMobileMessageRenderItems([a1]);
    expect(mergePendingSendItems(replyOnly, pending, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
    ]);

    const olderOnly = buildMobileMessageRenderItems([u0]);
    expect(mergePendingSendItems(olderOnly, pending, NO_IDS).map((item) => item.key)).toEqual([
      'message-u0',
      'message-u1',
    ]);
  });

  it.each(['2020-01-01', '2030-01-01'])('keeps reopened sends in order when the phone clock is %s', (clock) => {
    const reply = row('reply', 'assistant', 4);
    const laterReply = row('later-reply', 'assistant', 6);
    const next = queued('next');
    next.chatMessage.createdAt = new Date(clock).toISOString();
    const current = appendOptimisticUserMessage([], [reply], next, sessionId);
    const records: DurableOutboxRecord[] = ['earlier', 'follow-up'].map((clientId, index) => ({
      version: 1, accountId: 'alice', deviceId: 'dev', createdAt: Date.parse(clock) + index, state: 'host-owned', uploads: [],
      item: buildOutboxItem({ clientId, sessionId, text: clientId, permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] }),
      timelineAnchor: index === 0 ? { afterCreatedAt: row('older-reply', 'assistant', 2).createdAt }
        : { afterCreatedAt: reply.createdAt, precedingClientIds: [reply.clientId] },
    }));
    const slots = mergeAnchoredOutboxOptimisticUsers(current, records, sessionId, NO_IDS, NO_IDS);
    expect(projectOptimisticUserMessages([reply, laterReply], slots).map((message) => message.clientId))
      .toEqual(['earlier', 'reply', 'follow-up', 'next', 'later-reply']);
  });

  it.each([true, false])('keeps a new same-millisecond reply after the dispatched send (rowid=%s)', (withRowid) => {
    const before = { ...row('before', 'assistant', 7), rowid: 30 };
    const reply = { ...row('reply', 'assistant', 7), rowid: 32 };
    const captured = captureOutboxTimelineAnchor({ busy: false, observedMessages: [before] });
    expect(captured).toEqual({ precedingClientIds: ['before'], afterCreatedAt: before.createdAt, afterRowid: 30 });
    const anchor = withRowid ? captured : { precedingClientIds: ['before'], afterCreatedAt: before.createdAt };
    const pending = build({ outbox: [outboxItem('sent', { deliveryAccepted: true, dispatching: true, timelineAnchor: anchor })] });
    const source = [before, reply];
    const optimistic = { message: row('sent', 'user', 9), ...anchor, precedingClientIds: new Set(['before']) };
    expect(projectOptimisticUserMessages(source, [optimistic]).map(message => message.clientId))
      .toEqual(['before', 'sent', 'reply']);
    const children = source.flatMap(message => buildMobileMessageRenderItems([message])).filter(item => item.type === 'message');
    expect(children).toHaveLength(2);
    const group = { type: 'work_group' as const, key: 'work', children };
    expect(mergePendingSendItems([group], pending, NO_IDS)).toEqual([pending[0], group]);
    const [beforeItem, replyItem] = children;
    expect(mergePendingSendItems([beforeItem, replyItem], pending, NO_IDS)).toEqual([beforeItem, pending[0], replyItem]);
  });

  it('keeps a dispatched send with no visible predecessor before the unsent tail', () => {
    const marker = { type: 'bot_started_tasks' as const, key: 'bot-tasks', tasks: [] };
    const pending = build({
      outbox: [outboxItem('sent', { deliveryAccepted: true, dispatching: true, timelineAnchor: { precedingClientIds: ['evicted'] } })],
      unsent: [{ item: queued('unsent'), generation: 'retained-generation', receivedAt: 100 }],
    });
    const sent = pending.find(item => item.clientId === 'sent');
    const unsent = pending.find(item => item.clientId === 'unsent');
    expect(sent).toBeDefined();
    expect(unsent).toBeDefined();
    expect(mergePendingSendItems([marker], pending, NO_IDS)).toEqual([sent, marker, unsent]);
  });

  it('retains the last host rowid when a deferred work summary ends in the same millisecond', () => {
    const reply = { ...row('reply', 'assistant', 7), rowid: 32 };
    const children = buildMobileMessageRenderItems([reply]).filter(item => item.type === 'message');
    expect(children).toHaveLength(1);
    const group = {
      type: 'work_group' as const, key: 'work', children,
      deferred: {
        timelineBoundaries: [{ lastMessageId: reply.id, endedAtMs: Date.parse(reply.createdAt), isStreaming: false }],
        expanded: false, loading: false, failed: false, toggle: vi.fn(), retry: vi.fn(),
      },
    };
    const pending = build({ outbox: [outboxItem('sent', {
      deliveryAccepted: true, dispatching: true,
      historyAnchor: { createdAt: reply.createdAt, rowid: 31 },
    })] });
    expect(mergePendingSendItems([group], pending, NO_IDS)).toEqual([pending[0], group]);
  });

  it.each([0, 32])('uses the captured summary terminal across expansion with %s cached rows', (cachedCount) => {
    const visible = row('visible', 'assistant', 7);
    const summary = {
      key: 'summary', revision: '1', anchorClientId: 'hidden', firstMessageId: 'hidden-start', lastMessageId: 'hidden-end',
      startedAtMs: Date.parse(visible.createdAt) - 1000, endedAtMs: Date.parse(visible.createdAt),
      messageCount: 2, toolCount: 0, isStreaming: false,
    };
    const timelineAnchor = captureOutboxTimelineAnchor({
      busy: false,
      observedMessages: Array.from({ length: cachedCount }, (_, index) => row(`cached-${index}`, 'assistant', 7)),
      historySnapshot: {
        ready: true, hasMore: false, items: [{ type: 'work', key: summary.key, summary }],
      },
    });
    expect(timelineAnchor?.precedingClientIds).toHaveLength(1 + Math.min(16, cachedCount));
    const terminal = { ...visible, id: summary.lastMessageId };
    const reply = row('reply-later', 'assistant', 7);
    const slots = [{ ...timelineAnchor, message: row('sent', 'user', 8),
      precedingClientIds: new Set(timelineAnchor?.precedingClientIds) }];
    expect(projectOptimisticUserMessages([terminal, reply], slots).map(message => message.clientId))
      .toEqual([terminal.clientId, 'sent', reply.clientId]);
    const pending = build({ outbox: [outboxItem('sent', {
      deliveryAccepted: true, dispatching: true, timelineAnchor,
    })] });
    const children = buildMobileMessageRenderItems([visible]).filter(item => item.type === 'message');
    expect(children).toHaveLength(1);
    const collapsed = {
      type: 'work_group' as const, key: summary.key, children: [],
      deferred: { key: summary.key, timelineBoundaries: [summary], expanded: false, loading: false,
        failed: false, toggle: vi.fn(), retry: vi.fn() },
    };
    const expanded = { ...collapsed, children, deferred: { ...collapsed.deferred, expanded: true } };
    const changed = { ...expanded, deferred: { ...expanded.deferred,
      timelineBoundaries: [{ ...summary, lastMessageId: 'new-end' }] } };
    const combined = { ...expanded, deferred: { ...expanded.deferred,
      timelineBoundaries: [summary, { ...summary, key: 'new-summary', lastMessageId: 'new-end' }] } };
    for (const group of [collapsed, expanded]) {
      expect(mergePendingSendItems([group], pending, NO_IDS)).toEqual([group, pending[0]]);
    }
    for (const group of [changed, combined]) {
      expect(mergePendingSendItems([group], pending, NO_IDS)).toEqual([pending[0], group]);
    }
  });

  it.each([false, true])('keeps consecutive sends above local cards after the host boundary is consumed (live=%s)', (withLive) => {
    const previous = { ...row('previous', 'assistant', 7), rowid: 30 };
    const card = row('mobile-system-help', 'system', 9);
    const live = { ...row('live', 'assistant', 10), agentMeta: { isStreaming: true } };
    const source = [previous, card, ...(withLive ? [live] : [])];
    const timelineAnchor = { precedingClientIds: [previous.clientId], afterCreatedAt: previous.createdAt, afterRowid: 30 };
    const slots = ['first', 'second'].map(clientId => ({
      message: row(clientId, 'user', 8), ...timelineAnchor, precedingClientIds: new Set(timelineAnchor.precedingClientIds),
    }));
    expect(projectOptimisticUserMessages(source, slots).map(message => message.clientId))
      .toEqual(['previous', 'first', 'second', card.clientId, ...(withLive ? [live.clientId] : [])]);
    const rendered = source.flatMap(message => buildMobileMessageRenderItems([message], { isSessionStreaming: withLive }));
    const pending = build({ outbox: slots.map(({ message }) => outboxItem(message.clientId, {
      deliveryAccepted: true, dispatching: true, timelineAnchor,
    })) });
    expect(mergePendingSendItems(rendered, pending, NO_IDS)).toEqual([rendered[0], ...pending, ...rendered.slice(1)]);
  });

  it('does not let an old captured local card or streaming row pull a send past its reply', () => {
    const previous = row('previous', 'assistant', 1);
    const reply = row('reply', 'assistant', 3);
    const card = row('mobile-system-help', 'system', 8);
    const stream = { ...row('live', 'assistant', 9), agentMeta: { isStreaming: true } };
    const anchor = { precedingClientIds: [previous.clientId, card.clientId, stream.clientId], afterCreatedAt: previous.createdAt };
    const source = [previous, reply, card, stream];
    const slot = { message: row('sent', 'user', 2), precedingClientIds: new Set(anchor.precedingClientIds), afterCreatedAt: anchor.afterCreatedAt };
    expect(projectOptimisticUserMessages(source, [slot]).map((message) => message.clientId))
      .toEqual(['previous', 'sent', 'reply', 'mobile-system-help', 'live']);
    const rendered = source.flatMap((message) => buildMobileMessageRenderItems([message]));
    const pending = build({ outbox: [outboxItem('sent', { deliveryAccepted: true, dispatching: true, timelineAnchor: anchor })] });
    const merged = mergePendingSendItems(rendered, pending, NO_IDS);
    expect(merged.indexOf(pending[0])).toBe(1);
  });

  it.each(['observed history', 'empty task'])('keeps the host echo in place after offline enqueue with %s', (boundary) => {
    const olderReply = row('older-reply', 'assistant', 1);
    const desktopSend = { ...row('desktop-send', 'user', 3), rowid: 2 };
    const desktopReply = { ...row('desktop-reply', 'assistant', 4), rowid: 3 };
    const mobileEcho = { ...row('mobile-send', 'user', 4), rowid: 4 };
    const mobileReply = { ...row('mobile-reply', 'assistant', 4), rowid: 5 };
    const timelineAnchor = boundary === 'observed history' ? { afterCreatedAt: olderReply.createdAt } : { firstInSession: true as const };
    const record: DurableOutboxRecord = {
      version: 1, accountId: 'alice', deviceId: 'dev', createdAt: 1, state: 'host-owned', uploads: [], timelineAnchor,
      item: buildOutboxItem({ clientId: mobileEcho.clientId, sessionId, text: 'sent offline', permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] }),
    };
    const source = [olderReply, desktopSend, desktopReply, mobileEcho, mobileReply];
    const slots = mergeAnchoredOutboxOptimisticUsers([], [record], sessionId, NO_IDS, NO_IDS);
    expect(projectOptimisticUserMessages(source, slots)).toEqual(source);
  });

  it.each([
    { role: 'assistant', exact: true, clock: '2020-01-01' },
    { role: 'thinking', exact: true, clock: '2030-01-01' },
    { role: 'assistant', exact: false, clock: '2020-01-01' },
    { role: 'thinking', exact: false, clock: '2030-01-01' },
  ] as const)('puts the send before live $role without trusting its $clock timestamp (exact=$exact)', ({ role, exact, clock }) => {
    const card = row('mobile-system-help', 'system', 7);
    const live = { ...row('live', role, 6), content: { text: 'Live activity' }, createdAt: new Date(clock).toISOString(), agentMeta: { isStreaming: true } };
    const source = [card, live];
    const message = row('sent', 'user', 3);
    const anchor = exact
      ? { historyAnchor: { createdAt: message.createdAt, rowid: 3 } }
      : { timelineAnchor: { afterCreatedAt: row('cached-before', 'assistant', 2).createdAt } };
    const record: DurableOutboxRecord = {
      version: 1, accountId: 'alice', deviceId: 'dev', createdAt: 1, state: 'host-owned', uploads: [], ...anchor,
      item: buildOutboxItem({ clientId: message.clientId, sessionId, text: 'sent', permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] }),
    };
    const slots = mergeAnchoredOutboxOptimisticUsers([], [record], sessionId, NO_IDS, NO_IDS);
    expect(projectOptimisticUserMessages(source, slots).map((item) => item.clientId)).toEqual([card.clientId, message.clientId, live.clientId]);

    const beforeLive = buildMobileMessageRenderItems([card]);
    const liveItems = buildMobileMessageRenderItems([live], { isSessionStreaming: true });
    const pending = build({ outbox: [outboxItem(message.clientId, { deliveryAccepted: true, dispatching: true, ...anchor })] });
    expect(liveItems.length).toBeGreaterThan(0);
    expect(mergePendingSendItems([...beforeLive, ...liveItems], pending, NO_IDS)).toEqual([...beforeLive, ...pending, ...liveItems]);
  });

  it.each(['cached echo', 'exact host anchor'])('keeps the %s between the store’s previous and current reply cohorts', (mode) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01'));
    const previousUser = { ...row('previous-user', 'user', 1), rowid: 1 };
    const echo = { ...row('mobile-send', 'user', 5), rowid: 2 };
    const stream = (clientId: string) => {
      remoteSessionStore.applyRemotePush('dev', 'maker:event', {
        sessionId, persistId: clientId, event: { type: 'text', data: { text: clientId, isFinal: false } },
      });
      vi.runOnlyPendingTimers();
    };
    stream('previous-live');
    remoteSessionStore.markDeviceOffline('dev');
    remoteSessionStore.upsertDeviceSession('dev', 'Mac', {
      id: sessionId, userId: 'alice', title: 'Reply order', workingDir: '/repo', workspaceKind: 'project',
      model: 'claude', effort: 'medium', permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc',
      createdAt: previousUser.createdAt, userSendAt: echo.createdAt, updatedAt: echo.createdAt,
    });
    stream('current-live');
    push(previousUser);
    push(echo);

    const record: DurableOutboxRecord = {
      version: 1, accountId: 'alice', deviceId: 'dev', createdAt: 1, state: 'host-owned', uploads: [],
      timelineAnchor: { afterCreatedAt: previousUser.createdAt, precedingClientIds: [previousUser.clientId] },
      ...(mode === 'exact host anchor' ? { historyAnchor: { createdAt: echo.createdAt, rowid: echo.rowid } } : {}),
      item: buildOutboxItem({ clientId: echo.clientId, sessionId, text: 'sent offline', permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] }),
    };
    const slots = mergeAnchoredOutboxOptimisticUsers([], [record], sessionId, NO_IDS, NO_IDS);
    const source = remoteSessionStore.getMessages(sessionId);
    expect(source.map((message) => message.clientId)).toEqual(['previous-user', 'previous-live', 'mobile-send', 'current-live']);
    expect(projectOptimisticUserMessages(source, slots)).toEqual(source);
    const reconnectWindow = source.map((message) => message.clientId === 'previous-live'
      ? { ...message, agentMeta: { ...message.agentMeta, isStreaming: true } }
      : message);
    expect(reconnectWindow[1].rowid).toBeUndefined();
    expect(projectOptimisticUserMessages(reconnectWindow, slots)).toEqual(reconnectWindow);
  });

  it('moves the host anchor cursor back when the next send removes an echo ahead of it', () => {
    const first = { ...row('first', 'user', 2), rowid: 3 };
    const next = { ...row('next', 'user', 3), rowid: 4 };
    const slots = [first, next].map((message) => ({
      message,
      precedingClientIds: NO_IDS,
      historyAnchor: { createdAt: message.createdAt, rowid: message.rowid },
    }));
    const staleEcho = { ...next, createdAt: row('stale-time', 'user', 0).createdAt };
    const projected = projectOptimisticUserMessages([staleEcho, row('previous', 'assistant', 1), row('reply', 'assistant', 4)], slots);
    expect(projected.map((message) => message.clientId)).toEqual(['previous', 'first', 'next', 'reply']);
    expect(projected[2]).toBe(staleEcho);
  });

  it('orders confirmed outbox items by host historyAnchor (createdAt, rowid) and preserves fork_origin', () => {
    const sameMs = '2026-07-30T00:00:02.000Z';
    const raw: RemoteMessage[] = [
      { ...row('u0', 'user', 0), rowid: 1 },
      { ...row('a0', 'assistant', 1), createdAt: sameMs, rowid: 2 },
      { ...row('a1', 'assistant', 2), createdAt: sameMs, rowid: 4 },
      { ...row('a2', 'assistant', 5), rowid: 7 },
    ];
    const records = [
      {
        version: 1, accountId: 'alice', deviceId: 'dev', createdAt: 1, state: 'host-owned', uploads: [],
        item: { clientId: 'u1', sessionId, text: 'first', attachmentSlots: [] },
        historyAnchor: { createdAt: sameMs, rowid: 3 },
        timelineAnchor: { firstInSession: true as const },
      },
      {
        version: 1, accountId: 'alice', deviceId: 'dev', createdAt: 2, state: 'host-owned', uploads: [],
        item: { clientId: 'u2', sessionId, text: 'second', attachmentSlots: [] },
        historyAnchor: { createdAt: '2026-07-30T00:00:04.000Z', rowid: 6 },
      },
    ] as unknown as DurableOutboxRecord[];
    const slots = mergeAnchoredOutboxOptimisticUsers([], records, sessionId, NO_IDS, NO_IDS);
    const projected = projectOptimisticUserMessages(raw, slots);
    const rendered = [
      { type: 'fork_origin' as const, key: 'fork-origin', parentSessionId: 'p', forkedAtMessageId: 'm0' },
      ...buildMobileMessageRenderItems(projected, { preserveSourceOrder: true }),
    ];
    const pending = build({
      outbox: [
        outboxItem('u1', {
          deliveryAccepted: true,
          dispatching: true,
          historyAnchor: { createdAt: sameMs, rowid: 3 },
          timelineAnchor: { firstInSession: true },
        }),
        outboxItem('u2', {
          deliveryAccepted: true,
          dispatching: true,
          historyAnchor: { createdAt: '2026-07-30T00:00:04.000Z', rowid: 6 },
        }),
      ],
    });
    expect(mergePendingSendItems(rendered, pending, new Set(['u1', 'u2'])).map((item) => item.key)).toEqual([
      'fork-origin',
      'message-u0',
      'message-a0',
      'message-u1',
      'message-a1',
      'message-u2',
      'message-a2',
    ]);
    const directRendered = [
      { type: 'fork_origin' as const, key: 'fork-origin', parentSessionId: 'p', forkedAtMessageId: 'm0' },
      ...buildMobileMessageRenderItems([{ ...row('a1', 'assistant', 2), createdAt: sameMs, rowid: 4 }]),
    ];
    expect(mergePendingSendItems(directRendered, [pending[0]], NO_IDS).map((item) => item.key)).toEqual([
      'fork-origin',
      'message-u1',
      'message-a1',
    ]);
    expect(mergeAnchoredOutboxOptimisticUsers([], records, sessionId, new Set(['u1', 'u2']), NO_IDS)).toEqual([]);
  });

  it('keeps an unsent waiting outbox item at the tail even when timelineAnchor was captured', () => {
    const rendered = buildMobileMessageRenderItems([
      row('u0', 'user', 0),
      row('a0', 'assistant', 1),
      row('other-user', 'user', 2),
      row('other-reply', 'assistant', 3),
    ]);
    const pending = build({
      outbox: [
        outboxItem('waiting-send', {
          timelineAnchor: {
            precedingClientIds: ['u0', 'a0'],
            afterCreatedAt: '2026-07-30T00:00:01.000Z',
          },
        }),
      ],
      outboxWaitingFor: 'network',
    });
    expect(mergePendingSendItems(rendered, pending, NO_IDS).map((item) => item.key)).toEqual([
      'message-u0',
      'message-a0',
      'message-other-user',
      'message-other-reply',
      'message-waiting-send',
    ]);
  });

  it('carries outbox timelineAnchor through a settling bubble when both exist for the same clientId', () => {
    const rendered = buildMobileMessageRenderItems([row('a1', 'assistant', 4)]);
    const pending = build({
      settling: [queued('u1')],
      outbox: [
        outboxItem('u1', {
          deliveryAccepted: true,
          dispatching: true,
          timelineAnchor: { firstInSession: true },
        }),
      ],
    });
    expect(mergePendingSendItems(rendered, pending, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
    ]);
  });

  it('keeps trailing turn_changes summaries ahead of anchored outbox sends while preserving unsent tails', () => {
    const rendered = insertMobileTurnChanges(
      buildMobileMessageRenderItems([row('u1', 'user', 1), row('a1', 'assistant', 2)]),
      [{
        id: '1',
        anchorClientId: 'u1',
        fileCount: 1,
        additions: 2,
        deletions: 0,
        files: [{ name: 'a.ts', additions: 1, deletions: 0 }],
        partial: false,
      }],
    );
    expect(rendered.map((item) => item.key)).toEqual(['message-u1', 'message-a1', 'turnchanges-1']);

    const anchoredU2 = outboxItem('u2', {
      dispatching: true,
      sentAt: Date.parse('2026-07-30T00:00:03.000Z'),
      timelineAnchor: {
        precedingClientIds: ['a1'],
        afterCreatedAt: '2026-07-30T00:00:02.000Z',
      },
    });
    const pendingOnlyAnchored = build({ outbox: [anchoredU2] });
    expect(mergePendingSendItems(rendered, pendingOnlyAnchored, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
    ]);

    const pendingWithUnsent = build({
      outbox: [
        anchoredU2,
        outboxItem('u3', { sentAt: Date.parse('2026-07-30T00:00:04.000Z') }),
      ],
      unsent: [{ item: queued('u3'), generation: 'g1' }],
    });
    expect(mergePendingSendItems(rendered, pendingWithUnsent, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
      'message-u3',
    ]);

    const withBotTasks: readonly MobileMessageRenderItem[] = [
      ...rendered,
      { type: 'bot_started_tasks', key: 'bot-tasks', tasks: [] },
    ];
    expect(mergePendingSendItems(withBotTasks, pendingOnlyAnchored, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
      'bot-tasks',
    ]);
  });

  it('keeps a single send after trailing turn_changes without jumping before it when confirmed with historyAnchor', () => {
    const rendered = insertMobileTurnChanges(
      buildMobileMessageRenderItems([
        { ...row('u1', 'user', 1), rowid: 1 },
        { ...row('a1', 'assistant', 2), rowid: 2 },
      ]),
      [{
        id: '1',
        anchorClientId: 'u1',
        fileCount: 1,
        additions: 2,
        deletions: 0,
        files: [{ name: 'a.ts', additions: 1, deletions: 0 }],
        partial: false,
      }],
    );

    const sending = build({
      outbox: [outboxItem('u2', {
        dispatching: true,
        sentAt: Date.parse('2026-07-30T00:00:03.000Z'),
        timelineAnchor: {
          precedingClientIds: ['a1'],
          afterCreatedAt: '2026-07-30T00:00:02.000Z',
        },
      })],
    });
    const confirmed = build({
      outbox: [outboxItem('u2', {
        deliveryAccepted: true,
        dispatching: true,
        sentAt: Date.parse('2026-07-30T00:00:03.000Z'),
        historyAnchor: { createdAt: '2026-07-30T00:00:03.000Z', rowid: 3 },
      })],
    });
    expect(mergePendingSendItems(rendered, sending, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
    ]);
    expect(mergePendingSendItems(rendered, confirmed, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
    ]);

    const confirmedWithUnsent = build({
      outbox: [
        outboxItem('u2', {
          deliveryAccepted: true,
          dispatching: true,
          sentAt: Date.parse('2026-07-30T00:00:03.000Z'),
          historyAnchor: { createdAt: '2026-07-30T00:00:03.000Z', rowid: 3 },
        }),
        outboxItem('u3', { sentAt: Date.parse('2026-07-30T00:00:04.000Z') }),
      ],
      unsent: [{ item: queued('u3'), generation: 'g1' }],
    });
    const withBotTasks: readonly MobileMessageRenderItem[] = [
      ...rendered,
      { type: 'bot_started_tasks', key: 'bot-tasks', tasks: [] },
    ];
    expect(mergePendingSendItems(withBotTasks, confirmedWithUnsent, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
      'bot-tasks',
      'message-u3',
    ]);
  });

  it('keeps back-to-back sends after trailing turn_changes when the first is confirmed with historyAnchor and the second is sending', () => {
    const rendered = insertMobileTurnChanges(
      buildMobileMessageRenderItems([
        { ...row('u1', 'user', 1), rowid: 1 },
        { ...row('a1', 'assistant', 2), rowid: 2 },
      ]),
      [{
        id: '1',
        anchorClientId: 'u1',
        fileCount: 1,
        additions: 2,
        deletions: 0,
        files: [{ name: 'a.ts', additions: 1, deletions: 0 }],
        partial: false,
      }],
    );

    const pending = build({
      outbox: [
        outboxItem('u2', {
          deliveryAccepted: true,
          dispatching: true,
          sentAt: Date.parse('2026-07-30T00:00:03.000Z'),
          historyAnchor: { createdAt: '2026-07-30T00:00:03.000Z', rowid: 3 },
        }),
        outboxItem('u3', {
          dispatching: true,
          sentAt: Date.parse('2026-07-30T00:00:04.000Z'),
          timelineAnchor: {
            precedingClientIds: ['a1', 'u2'],
            afterCreatedAt: '2026-07-30T00:00:03.000Z',
          },
        }),
      ],
    });
    expect(mergePendingSendItems(rendered, pending, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
      'message-u3',
    ]);

    const pendingWithTail = build({
      outbox: [
        outboxItem('u2', {
          deliveryAccepted: true,
          dispatching: true,
          sentAt: Date.parse('2026-07-30T00:00:03.000Z'),
          historyAnchor: { createdAt: '2026-07-30T00:00:03.000Z', rowid: 3 },
        }),
        outboxItem('u3', {
          dispatching: true,
          sentAt: Date.parse('2026-07-30T00:00:04.000Z'),
          timelineAnchor: {
            precedingClientIds: ['a1', 'u2'],
            afterCreatedAt: '2026-07-30T00:00:03.000Z',
          },
        }),
        outboxItem('u4', { sentAt: Date.parse('2026-07-30T00:00:05.000Z') }),
      ],
      unsent: [{ item: queued('u4'), generation: 'g1' }],
    });
    const withBotTasks: readonly MobileMessageRenderItem[] = [
      ...rendered,
      { type: 'bot_started_tasks', key: 'bot-tasks', tasks: [] },
    ];
    expect(mergePendingSendItems(withBotTasks, pendingWithTail, NO_IDS).map((item) => item.key)).toEqual([
      'message-u1',
      'message-a1',
      'turnchanges-1',
      'message-u2',
      'message-u3',
      'bot-tasks',
      'message-u4',
    ]);
  });
});

describe('buildPendingSendItems', () => {
  it('shows preparing only between durable acknowledgement and execution or history', () => {
    const input = { outbox: [outboxItem('preparing', { deliveryAccepted: true })] };
    const status = { turnRunning: false, replyStreaming: false, runStatus: { isRunning: false, sideTaskRunning: false }, blocked: false };
    const items = build(input);
    expect(pendingSendPreparationKey(items, status)).toBe('session.screen.preparing');
    for (const evidence of ['turnRunning', 'replyStreaming', 'blocked'] as const) {
      expect(pendingSendPreparationKey(items, { ...status, [evidence]: true })).toBeNull();
    }
    expect(pendingSendPreparationKey(items, { ...status, runStatus: { ...status.runStatus, sideTaskRunning: true } })).toBeNull();
    expect(pendingSendPreparationKey(build({ ...input, hiddenClientIds: new Set(['preparing']) }), status)).toBeNull();
    expect(pendingSendPreparationKey(build({ outbox: [outboxItem('legacy', { dispatching: true })] }), status)).toBeNull();
    expect(pendingSendPreparationKey(build({ queue: [queued('preparing')], ...input }), status)).toBeNull();
    expect(pendingSendPreparationKey(build({ outbox: [outboxItem('failed', { deliveryAccepted: true, failed: true })] }), status)).toBeNull();
  });

  it('keeps the accepted message preparing through enqueue preview, then exits on runtime evidence', () => {
    const id = 'preparing-runtime';
    const items = build({ outbox: [outboxItem(id, { deliveryAccepted: true })] });
    const caption = () => pendingSendPreparationKey(items, {
      turnRunning: remoteSessionStore.isSessionMakerTurnRunning(id),
      runStatus: remoteSessionStore.getSessionRunStatus(id),
      activityPhase: remoteSessionStore.getSessionLiveActivity(id)?.phase,
      replyStreaming: false,
      blocked: false,
    });
    try {
      remoteSessionStore.applySessionActivity('dev', { sessionId: id, phase: 'running', workingPhase: 'thinking' });
      expect(remoteSessionStore.isSessionRunning(id)).toBe(true);
      expect(caption()).toBe('session.screen.preparing');
      remoteSessionStore.setActiveSessionSnapshots('dev', [{ sessionId: id, isTurnRunning: false, activityPhase: 'running', activityAttention: false }]);
      expect(caption()).toBe('session.screen.preparing');
      remoteSessionStore.setActiveSessionSnapshots('dev', [{ sessionId: id, isTurnRunning: true }]);
      expect(remoteSessionStore.isSessionMakerTurnRunning(id)).toBe(false);
      expect(caption()).toBeNull();
      remoteSessionStore.applyRemotePush('dev', 'maker:event', { sessionId: id, event: { type: 'done' } });
      for (const phase of ['completed', 'error', 'running']) {
        remoteSessionStore.applySessionActivity('dev', { sessionId: id, phase, attention: true });
        expect(caption()).toBe('session.screen.preparing');
      }
      remoteSessionStore.applySessionActivity('dev', { sessionId: id, phase: 'needs-interaction' });
      expect(caption()).toBeNull();
      remoteSessionStore.applySessionActivity('dev', { sessionId: id, phase: 'running' });
      const beforeStart = remoteSessionStore.captureActiveSessionSnapshotEpoch();
      remoteSessionStore.applyRemotePush('dev', 'maker:event', { sessionId: id, event: { type: 'status', data: { isRunning: true } } });
      expect(caption()).toBeNull();
      remoteSessionStore.setActiveSessionSnapshots('dev', [{ sessionId: id, isTurnRunning: false }], beforeStart);
      expect(caption()).toBeNull();
      const beforeDone = remoteSessionStore.captureActiveSessionSnapshotEpoch();
      remoteSessionStore.applyRemotePush('dev', 'maker:event', { sessionId: id, event: { type: 'done' } });
      remoteSessionStore.setActiveSessionSnapshots('dev', [{ sessionId: id, isTurnRunning: true }], beforeDone);
      remoteSessionStore.applySessionActivity('dev', { sessionId: id, phase: 'running' });
      expect(caption()).toBe('session.screen.preparing');
      const beforePreview = remoteSessionStore.captureActiveSessionSnapshotEpoch();
      remoteSessionStore.applySessionActivity('dev', { sessionId: id, phase: 'running', workingPhase: 'thinking' });
      remoteSessionStore.setActiveSessionSnapshots('dev', [{ sessionId: id, isTurnRunning: false }], beforePreview);
      expect(remoteSessionStore.isSessionRunning(id)).toBe(true);
      expect(caption()).toBe('session.screen.preparing');
      remoteSessionStore.setActiveSessionSnapshots('dev', [{ sessionId: id, isTurnRunning: true }], beforePreview);
      expect(caption()).toBeNull();
      const coldId = 'preparing-cold-reopen';
      const beforeTool = remoteSessionStore.captureActiveSessionSnapshotEpoch();
      remoteSessionStore.applyRemotePush('dev', 'maker:event', { sessionId: coldId, event: { type: 'tool_use', data: { name: 'Bash' } } });
      expect(remoteSessionStore.isSessionRunning(coldId)).toBe(false);
      remoteSessionStore.setActiveSessionSnapshots('dev', [{ sessionId: coldId, isTurnRunning: true }], beforeTool);
      expect(remoteSessionStore.isSessionRunning(coldId)).toBe(true);
      expect(remoteSessionStore.getSessionRunStatus(coldId).runtimeTurnRunning).toBe(true);
    } finally {
      remoteSessionStore.clear();
    }
  });

  it.each(['push', 'enqueue result'] as const)('shows queued actions on a matching %s before local handoff', (source) => {
    const sessionId = 'pending-receipt';
    const deviceId = 'host';
    const epoch = 7;
    const clientId = 'pending-1';
    const local = { sessionId, pendingQueue: [queued(clientId)] };
    const render = (device = deviceId, connection = epoch, overrides: Parameters<typeof build>[0] = {}) => {
      const projection = remoteSessionStore.getInputProjection(sessionId);
      const presentationByClientId = new Map(projection.pendingQueue.map((item, originalIndex) => [
        item.clientId, buildQueueRowPresentation({ busy: false, item, originalIndex, projection,
          queueLength: projection.pendingQueue.length }),
      ]));
      return build({ queue: projection.pendingQueue, sendingClientIds: new Set([clientId]),
        confirmedQueueClientIds: confirmedQueueClientIds(projection, device, connection),
        presentationByClientId, outbox: [outboxItem(clientId, { dispatching: true })], ...overrides });
    };
    try {
      remoteSessionStore.setInputProjectionOptimistically(sessionId, local);
      const before = remoteSessionStore.getInputProjection(sessionId);
      expect(render()[0].phase).toBe('sending');
      if (source === 'push') {
        remoteSessionStore.applyRemotePush(deviceId, 'maker:input:projection', local, epoch);
      } else {
        bindOutboxProjection(remoteSessionStore, sessionId, deviceId, () => epoch)(before);
      }
      expect(remoteSessionStore.getInputProjection(sessionId)).not.toBe(before);
      const rows = render();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ clientId, phase: 'queued', queueIndex: 1, actions: { remove: { disabled: false } } });
      expect(pendingSendSpins(rows[0].phase)).toBe(false);
      const failed = outboxItem(clientId, { failed: true, errorText: 'enqueue refused' });
      expect(render(deviceId, epoch, { outbox: [failed] })).toMatchObject([
        { clientId, phase: 'failed', queueIndex: null, errorText: 'enqueue refused' },
      ]);
      expect(render(deviceId, epoch, { outbox: [failed], unsent: [{ item: queued(clientId), generation: 'g1' }] }))
        .toMatchObject([{ clientId, phase: 'failed', unsentGeneration: 'g1' }]);
      expect(render('other')[0].phase).toBe('sending');
      expect(render(deviceId, epoch + 1)[0].phase).toBe('sending');
      expect(render(deviceId, epoch, { editingClientId: clientId })[0].phase).toBe('editing');
      expect(render(deviceId, epoch, { steeringClientIds: new Set([clientId]) })[0].phase).toBe('sending');
      const late = bindOutboxProjection(remoteSessionStore, sessionId, deviceId, () => epoch);
      remoteSessionStore.setInputProjectionOptimistically(sessionId, { ...local, pendingQueue: [...local.pendingQueue, queued('next')] });
      expect(render()[0].phase).toBe('queued');
      remoteSessionStore.applyRemotePush(deviceId, 'maker:input:projection', { sessionId, pendingQueue: [] }, epoch);
      remoteSessionStore.setInputProjectionOptimistically(sessionId, before);
      expect(late(before)).toBeUndefined();
      expect(render()[0].phase).toBe('sending');
      remoteSessionStore.applyRemotePush(deviceId, 'maker:input:projection', { ...local, sessionId: 'other' }, epoch);
      expect(render()[0].phase).toBe('sending');
    } finally {
      remoteSessionStore.clear();
    }
  });

  it.each(['outbox', 'sending', 'settling'] as const)('stops the accepted %s bubble before history arrives', (stage) => {
    const accepted = outboxItem('ack', { deliveryAccepted: true, dispatching: true });
    const projection = stage === 'sending' ? { queue: [queued('ack')], sendingClientIds: new Set(['ack']) }
      : stage === 'settling' ? { settling: [queued('ack')] } : {};
    const input = { ...projection, outbox: [accepted], outboxWaitingFor: 'computer' as const };
    const result = build(input);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ key: 'message-ack', phase: 'accepted' });
    expect(pendingSendSpins(result[0].phase)).toBe(false);
    expect(isPendingSendItemSelected(result[0], 'ack')).toBe(false);
    expect(build({ ...input, hiddenClientIds: new Set(['ack']) })).toEqual([]);
  });

  it('keeps queued actions, in-flight steer, unknown receipts and later failures distinct from accepted delivery', () => {
    const result = build({
      queue: [queued('queued'), queued('steered')],
      steeringClientIds: new Set(['steered']),
      outbox: [
        outboxItem('queued', { deliveryAccepted: true, dispatching: true }),
        outboxItem('steered', { deliveryAccepted: true, dispatching: true }),
        outboxItem('unknown', { dispatching: true }),
        outboxItem('failed', { deliveryAccepted: true, failed: true, errorText: 'startup failed' }),
        outboxItem('unconfirmed', { deliveryAccepted: true, historyConfirmation: 'unconfirmed' }),
      ],
    });
    expect(result.map(row => row.phase)).toEqual(['queued', 'sending', 'sending', 'failed', 'failed']);
    expect(pendingSendSpins(result[1].phase)).toBe(true);
    expect(pendingSendSpins(result[2].phase)).toBe(true);
    expect(result[3].errorText).toBe('startup failed');
    expect(result[4].historyConfirmation).toBe('unconfirmed');
  });

  it.each(['queued', 'settling', 'outbox'] as const)('keeps card answers out of %s bubbles and menus', (phase) => {
    const answerId = 'question-reply:answered:request-1';
    const supplementId = 'question-reply:request-2';
    const ids = [answerId, 'ordinary', supplementId];
    const input = phase === 'outbox'
      ? { outbox: ids.map(id => outboxItem(id)) }
      : { [phase === 'queued' ? 'queue' : 'settling']: ids.map(id => queued(id)) };
    expect(build(input).map(item => item.clientId)).toEqual(['ordinary', supplementId]);
  });

  it('shares the message item key so the bubble and the real message land in one place', () => {
    const [item] = build({ queue: [queued('abc')] });
    expect(item.key).toBe(pendingSendItemKey('abc'));
    expect(item.key).toBe('message-abc');
  });

  it('orders settling first, queue next, local outbox last', () => {
    const items = build({
      settling: [queued('settled')],
      queue: [queued('q1'), queued('q2')],
      outbox: [outboxItem('local')],
    });
    expect(items.map((entry) => entry.clientId)).toEqual(['settled', 'q1', 'q2', 'local']);
    expect(items.map((entry) => entry.phase)).toEqual(['settling', 'queued', 'queued', 'sending']);
  });

  it('drops anything whose real message already came back (no double bubble)', () => {
    const items = build({
      settling: [queued('done')],
      queue: [queued('live')],
      hiddenClientIds: new Set(['done']),
    });
    expect(items.map((entry) => entry.clientId)).toEqual(['live']);
  });

  it('prefers the queue entry when an item is both settling and back in the queue', () => {
    const items = build({
      settling: [queued('same')],
      queue: [queued('same')],
      presentationByClientId: new Map([['same', {
        actions: {
          moveUp: { disabled: true, disabledReason: null, targetIndex: null },
          moveDown: { disabled: true, disabledReason: null, targetIndex: null },
          remove: { disabled: false, disabledReason: null },
          edit: { disabled: false, disabledReason: null },
          steer: { disabled: false, disabledReason: null },
        },
        hint: null,
      }]]),
    });
    expect(items).toHaveLength(1);
    expect(items[0].phase).toBe('queued');
    expect(items[0].actions).not.toBeNull();
    expect(items[0].queueIndex).toBe(1);
  });

  it('marks in-flight enqueue and steering as sending, editing as editing', () => {
    const items = build({
      queue: [queued('a'), queued('b'), queued('c')],
      sendingClientIds: new Set(['a']),
      steeringClientIds: new Set(['b']),
      editingClientId: 'c',
    });
    expect(items.map((entry) => entry.phase)).toEqual(['sending', 'sending', 'editing']);
  });

  it('derives outbox phases from upload progress and failure', () => {
    const items = build({
      outbox: [
        outboxItem('uploading', { attachmentCount: 2, uploadedCount: 1 }),
        outboxItem('ready', { attachmentCount: 2, uploadedCount: 2 }),
        outboxItem('broken', { failed: true, errorText: 'boom' }),
      ],
    });
    expect(items.map((entry) => entry.phase)).toEqual(['uploading', 'sending', 'failed']);
    expect(items[2].errorText).toBe('boom');
    expect(items[2].actions).toBeNull();
  });

  it('holds local sends as waiting while disconnected, including unfinished uploads, but keeps failures', () => {
    const [ready, uploading, failed, handed] = build({
      outboxWaitingFor: 'computer',
      outbox: [
        outboxItem('ready'),
        outboxItem('uploading', { attachmentCount: 1, uploadedCount: 0, thumbnails: [{ key: 'uploading-slot-0', uri: 'file:///a.jpg', ossRef: null, uploading: true }] }),
        outboxItem('failed', { failed: true }),
        outboxItem('handed', { dispatching: true, sentAt: 1_700_000_000_000 }),
      ],
    });
    expect(ready).toMatchObject({ phase: 'waiting', waitingFor: 'computer' });
    expect(isPendingSendItemSelected(ready, 'ready')).toBe(true);
    expect(uploading).toMatchObject({ phase: 'waiting', waitingFor: 'computer' });
    expect(uploading.thumbs.every((thumb) => !thumb.uploading)).toBe(true);
    expect(failed.phase).toBe('failed');
    expect(handed.phase).toBe('sending');
    expect(handed.sentAt).toBe(1_700_000_000_000);
    expect(build({ outbox: [outboxItem('ready')] })[0].phase).toBe('sending');
  });

  it('keeps a first-message creation row non-interactive until creation recovery is available', () => {
    const [item] = build({ outbox: [outboxItem('first', { canCancel: false })] });
    expect(item.canCancel).toBe(false);
    expect(isPendingSendItemSelected(item, 'first')).toBe(false);
  });

  it('never exposes queue actions for items that left the queue', () => {
    const [settling] = build({ settling: [queued('gone')] });
    expect(settling.actions).toBeNull();
    expect(settling.queueIndex).toBeNull();
  });

  it('keeps queue atom metadata for the optimistic chip renderer', () => {
    const quote = formatQuoteForSend({ text: 'quoted context' });
    const text = `${quote}\n\n/help\n\nfull pasted payload`;
    const slashStart = text.indexOf('/help');
    const pastedStart = text.indexOf('full pasted payload');
    const queuedItem = queued('atoms', text);
    queuedItem.chatMessage.quotesEncoded = true;
    queuedItem.chatMessage.slashCommandRanges = [{ start: slashStart, end: slashStart + 5 }];
    queuedItem.chatMessage.pastedTextRanges = [{
      start: pastedStart,
      end: text.length,
      display: 'Pasted text (1 line)',
    }];

    const [item] = build({ queue: [queuedItem] });
    expect(item.sentInlineTokens.map((token) => token.kind)).toEqual([
      'quote',
      'slash',
      'text',
      'pasted',
    ]);
  });

  it('keeps outbox atom metadata while attachments are still uploading', () => {
    const text = '/help full pasted payload';
    const outbox = outboxItem('outbox-atoms', {
      text,
      quotesEncoded: false,
      slashCommandRanges: [{ start: 0, end: 5 }],
      pastedTextRanges: [{ start: 6, end: text.length, display: 'Pasted text (1 line)' }],
      attachmentCount: 1,
      uploadedCount: 0,
    });

    const [item] = build({ outbox: [outbox] });
    expect(item.phase).toBe('uploading');
    expect(item.sentInlineTokens.map((token) => token.kind)).toEqual(['slash', 'text', 'pasted']);
  });
});

describe('pending_send 渲染接线', () => {
  it('changes the list refresh signal and exposes queue actions when a bubble is selected', () => {
    const [item] = build({
      queue: [queued('selected')],
      presentationByClientId: new Map([['selected', {
        actions: {
          moveUp: { disabled: true, disabledReason: null, targetIndex: null },
          moveDown: { disabled: true, disabledReason: null, targetIndex: null },
          remove: { disabled: false, disabledReason: null },
          edit: { disabled: false, disabledReason: null },
          steer: { disabled: false, disabledReason: null },
        },
        hint: null,
      }]]),
    });
    const collapsed = buildMobileMessageListExtraData(null, false);
    const expanded = buildMobileMessageListExtraData(item.clientId, false);

    expect(expanded).not.toEqual(collapsed);
    expect(isPendingSendItemSelected(item, collapsed.pendingSendSelectedClientId)).toBe(false);
    expect(isPendingSendItemSelected(item, expanded.pendingSendSelectedClientId)).toBe(true);
  });

  it('carries a paused flag and the pause or resume action onto queued bubbles only', () => {
    const actions = {
      moveUp: { disabled: true, disabledReason: null, targetIndex: null },
      moveDown: { disabled: true, disabledReason: null, targetIndex: null },
      remove: { disabled: false, disabledReason: null },
      edit: { disabled: false, disabledReason: null },
      steer: { disabled: true, disabledReason: 'paused' },
    };
    const holdAction = { kind: 'release' as const, disabled: false, disabledReason: null };
    const [paused, plain] = build({
      queue: [{ ...queued('paused'), held: true as const }, queued('plain')],
      presentationByClientId: new Map([
        ['paused', { actions, hint: null, holdAction }],
        ['plain', { actions, hint: null, holdAction: null }],
      ]),
    });

    expect(paused).toMatchObject({ held: true, holdAction });
    expect(plain).not.toHaveProperty('held');
    expect(plain).not.toHaveProperty('holdAction');
  });


});

  it('preserves pending send actions through the production renderer memo', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
    const tree = ts.createSourceFile('renderer.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let callback: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'actions' && node.initializer && ts.isCallExpression(node.initializer)) callback = node.initializer.arguments[0];
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (!callback) throw new Error('Missing renderer actions memo');
    const identifiers = new Set<string>();
    function readNames(node: ts.Node) {
      if (ts.isShorthandPropertyAssignment(node)) identifiers.add(node.name.text);
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.initializer)) identifiers.add(node.initializer.text);
      ts.forEachChild(node, readNames);
    }
    readNames(callback);
    const pendingSend = { onSelect: vi.fn(), onRemove: vi.fn(), onSendNow: vi.fn() };
    const bindings: Record<string, unknown> = Object.fromEntries([...identifiers].map((name) => [name, undefined]));
    Object.assign(bindings, { pendingSend, viewportLayout: { contentWidth: 390 } });
    const compiled = ts.transpileModule('const project = ' + callback.getText(tree) + ';', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const actions = new Function(...Object.keys(bindings), compiled + '\nreturn project();')(...Object.values(bindings));
    expect(actions.pendingSend).toBe(pendingSend);
    actions.pendingSend.onSelect('queued');
    expect(pendingSend.onSelect).toHaveBeenCalledWith('queued');
  });

describe('pendingSendSpins', () => {
  it('spins only while the message has not been confirmed as queued', () => {
    expect(pendingSendSpins('sending')).toBe(true);
    expect(pendingSendSpins('settling')).toBe(true);
    expect(pendingSendSpins('uploading')).toBe(true);
    expect(pendingSendSpins('queued')).toBe(false);
    expect(pendingSendSpins('editing')).toBe(false);
    expect(pendingSendSpins('failed')).toBe(false);
  });
});

describe('pending bubbles for inputs sent by another task', () => {
  it('show the persisted visible body, not the agent-facing teammate prefix', () => {
    const interjection = {
      ...queued('interject', '[来自 Cindy 的补充]\n\nplease review'),
      persistedContent: 'please review',
      origin: { kind: 'session', senderSessionId: 'bot-task', displayText: '[来自 Cindy 的补充]\n\nplease review' },
    } as QueuedRemoteMessage;
    const [queuedBubble] = build({ queue: [interjection] });
    const [settlingBubble] = build({ settling: [interjection] });
    expect(queuedBubble.text).toBe('please review');
    expect(settlingBubble.text).toBe('please review');
    expect(JSON.stringify(queuedBubble.sentInlineTokens)).not.toContain('来自 Cindy');
  });

  it('keeps ordinary composer items on their own text', () => {
    const [bubble] = build({ queue: [queued('plain', 'hello')] });
    expect(bubble.text).toBe('hello');
  });
});

describe('pending bubble source labels', () => {
  let previousLanguage = 'en';
  beforeAll(async () => {
    previousLanguage = i18n.language;
    await i18n.changeLanguage('zh-CN');
  });
  afterAll(async () => {
    await i18n.changeLanguage(previousLanguage);
  });

  const withOrigin = (clientId: string, origin: Record<string, unknown>, text = 'body', persisted = text) => ({
    ...queued(clientId, text),
    persistedContent: persisted,
    origin,
  }) as QueuedRemoteMessage;

  it('labels a system batch by count while preserving every report', () => {
    const body = 'Worker A (worker-1): done\nA full report\nWorker B (worker-2): error\nB full report';
    const [item] = build({ queue: [withOrigin('batch', { kind: 'orca', senderLabel: 'A',
      autoBridge: true, autoBridgeBatchCount: 2 }, body, JSON.stringify({ orcaSource: 'worker', content: body }))] });
    expect(item.source).toEqual({ kind: 'orca', label: '系统回传的 2 条 Worker 结果' });
    expect(item.text).toBe(body);
  });

  it('labels automation, task, teammate, Orca and plugin rows like the desktop queue panel', () => {
    const items = build({
      queue: [
        withOrigin('auto', { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'PR 心跳' }),
        withOrigin('auto-redacted', { kind: 'scheduler' }),
        withOrigin('hook', { kind: 'scheduler', scheduleId: 'hook:conn-1', scheduleName: 'Hook · Team Slack' }),
        withOrigin('task', { kind: 'session', senderSessionId: 's1', senderSessionTitle: '发布清单', displayText: 'body' }),
        withOrigin('task-redacted', { kind: 'session', senderSessionId: '', displayText: 'body' }),
        withOrigin('mate', { kind: 'session', senderSessionId: 's2', senderBotId: 'b1', senderBotName: 'Cindy', displayText: 'body' }),
        withOrigin('lead', { kind: 'orca', senderLabel: 'Lead', displayText: '先跑测试' },
          '[From Orca Lead] 先跑测试', '{"orcaSource":"lead","content":"先跑测试"}'),
        withOrigin('worker', { kind: 'orca', senderLabel: 'frontend' },
          '[From Orca Worker frontend] 完成', '{"orcaSource":"worker","content":"完成"}'),
        { ...queued('plugin'), sourcePlugin: { pluginId: 'pl-1', name: '日报' } } as QueuedRemoteMessage,
        queued('mine', 'hello'),
      ],
    });
    expect(items.map((item) => [item.clientId, item.source?.kind ?? null, item.source?.label ?? null])).toEqual([
      ['auto', 'automation', '由自动化「PR 心跳」发送'],
      ['auto-redacted', 'automation', '由自动化发送'],
      ['hook', null, null],
      ['task', 'session', '由任务「发布清单」发送'],
      ['task-redacted', 'session', '由其他任务发送'],
      ['mate', 'teammate', '由伙伴「Cindy」发送'],
      ['lead', 'orca', '来自 Lead 的消息'],
      ['worker', 'orca', '来自 Worker「frontend」的消息'],
      ['plugin', 'plugin', '由插件「日报」发送'],
      ['mine', null, null],
    ]);
    expect(Object.fromEntries(items.map((item) => [item.clientId, item.source?.idText ?? null]))).toMatchObject({
      auto: '自动化 ID：sch-1',
      'auto-redacted': null,
      task: '任务 ID：s1',
      'task-redacted': null,
      mate: '伙伴 ID：b1\n任务 ID：s2',
      plugin: '插件 ID：pl-1',
      mine: null,
    });
    expect(items.find((item) => item.clientId === 'lead')?.text).toBe('先跑测试');
    expect(items.find((item) => item.clientId === 'worker')?.text).toBe('完成');
    for (const item of items) expect(item.text).not.toMatch(/orcaSource|\[From Orca/);
  });

  it('never shows the stored text of synthetic UI-action rows, only a label', () => {
    const hidden = `${UI_ACTION_TRIGGER_PREFIX} regenerate image 42`;
    const items = build({
      queue: [
        queued('synthetic', hidden),
        withOrigin('synthetic-auto', { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: '巡检' }, hidden, 'regenerate image 42'),
        queued('continue', CONTINUE_AFTER_ERROR_PROMPT),
      ],
    });
    expect(items.map((item) => item.text)).toEqual(['系统指令', '系统指令', '继续未完成的任务（系统指令）']);
    for (const item of items) {
      expect(item.sentInlineTokens).toEqual([]);
      expect(JSON.stringify(item)).not.toContain('regenerate image 42');
    }
    expect(items[1].source?.label).toBe('由自动化「巡检」发送');
  });

  it('omits remote-exec background wakeups from queue and settling while keeping contiguous queueIndex', () => {
    const bgQueued = queued('remote-exec-bg:batch-1', `${UI_ACTION_TRIGGER_PREFIX}Background command bg_1 exited.`);
    const bgSettling = queued('remote-exec-bg:batch-0', `${UI_ACTION_TRIGGER_PREFIX}Background command bg_0 exited.`);
    const items = build({
      settling: [bgSettling],
      queue: [bgQueued, queued('user-1', '继续检查'), queued('user-2', '补一下测试')],
    });
    expect(items.map((item) => ({ clientId: item.clientId, queueIndex: item.queueIndex }))).toEqual([
      { clientId: 'user-1', queueIndex: 1 },
      { clientId: 'user-2', queueIndex: 2 },
    ]);
  });

  it('keeps local outbox rows unlabeled', () => {
    const [bubble] = build({ outbox: [outboxItem('o1')] });
    expect(bubble.source).toBeNull();
  });

  it('marks session-origin queued rows as task letters and leaves group, automation, plugin and own rows unmarked', () => {
    const items = build({
      queue: [
        withOrigin('mate', { kind: 'session', senderSessionId: 'dev-1::task-1', senderBotId: 'b1', senderBotName: '豆包', senderMessageClientId: 'msg-1', displayText: 'body' }),
        withOrigin('task', { kind: 'session', senderSessionId: 's1', senderSessionTitle: '发布清单', displayText: 'body' }),
        withOrigin('group', { kind: 'session', senderSessionId: 's2', groupRequest: { groupId: 'g1', speakerId: 'u1', speakerName: '负责人' }, displayText: 'body' }),
        withOrigin('auto', { kind: 'scheduler', scheduleId: 'sch-1', displayText: 'body' }),
        { ...queued('plugin'), sourcePlugin: { pluginId: 'pl-1', name: '日报' }, origin: { kind: 'session', senderSessionId: 's3' } } as QueuedRemoteMessage,
        queued('mine', 'hello'),
      ],
    });
    const byId = Object.fromEntries(items.map((entry) => [entry.clientId, entry]));
    expect(byId.mate.taskLetter).toEqual({ senderSessionId: 'dev-1::task-1', senderTitle: '豆包', senderMessageClientId: 'msg-1' });
    expect(byId.task.taskLetter).toEqual({ senderSessionId: 's1', senderTitle: '发布清单' });
    expect(byId.group.taskLetter).toBeUndefined();
    expect(byId.auto.taskLetter).toBeUndefined();
    expect(byId.plugin.taskLetter).toBeUndefined();
    expect(byId.mine.taskLetter).toBeUndefined();
  });

  it('leaves plugin follow-ups that only carry origin.pluginReply unmarked', () => {
    const items = build({
      queue: [
        withOrigin('plugin-follow-up', { kind: 'session', senderSessionId: 's1', pluginReply: { pluginId: 'pl-1', name: '日报' } }),
        withOrigin('task', { kind: 'session', senderSessionId: 's1' }),
      ],
    });
    const byId = Object.fromEntries(items.map((entry) => [entry.clientId, entry]));
    expect(byId['plugin-follow-up'].taskLetter).toBeUndefined();
    expect(byId.task.taskLetter).toEqual({ senderSessionId: 's1', senderTitle: null });
  });
});


it('decodes only attributed forwarded pending bubbles', () => {
  const content = '[来源] 用户原话由宿主从已接收的输入原样保留。\n用户原话："只检查"\nagent补充："第一段\\n第二段"';
  const item = { ...queued('forwarded', content), origin: { kind: 'session' as const, senderSessionId: 'sender' } };
  expect(pendingSendBubbleText(item)).toContain('第一段\n第二段');
  expect(item.persistedContent).toBe(content);
  expect(pendingSendBubbleText(queued('human', content))).toBe(content);
});

describe('lag-resilient ordering and creation failure deduplication', () => {
  it('places an already host-accepted outbox message before newer queued and unsent messages while history lags', () => {
    const queuedAt = Date.parse('2026-07-30T00:00:00.000Z');
    const items = build({
      queue: [queued('msg-b', 'second message')],
      outbox: [
        outboxItem('msg-a', { text: 'first message', deliveryAccepted: true, dispatching: true, sentAt: queuedAt - 1_000 }),
        outboxItem('msg-c', { text: 'third message', sentAt: queuedAt + 1_000 }),
      ],
    });
    expect(items.map((entry) => [entry.clientId, entry.phase])).toEqual([
      ['msg-a', 'accepted'],
      ['msg-b', 'queued'],
      ['msg-c', 'sending'],
    ]);
  });

  it('never promotes a newer accepted message ahead of an earlier queued message when ACK arrives before projection', () => {
    const queuedAt = Date.parse('2026-07-30T00:00:00.000Z');
    const items = build({
      queue: [queued('msg-a', 'earlier queued message')],
      outbox: [
        outboxItem('msg-b', { text: 'newer acked before projection', deliveryAccepted: true, dispatching: true, sentAt: queuedAt + 1_000 }),
      ],
    });
    expect(items.map((entry) => [entry.clientId, entry.phase])).toEqual([
      ['msg-a', 'queued'],
      ['msg-b', 'accepted'],
    ]);
  });

  it('preserves same-phone outbox order for accepted items even under clock skew', () => {
    const queuedAt = Date.parse('2026-07-30T00:00:00.000Z');
    const ackBeforeProjection = build({
      queue: [queued('msg-a', 'first')],
      outbox: [
        outboxItem('msg-a', { text: 'first', deliveryAccepted: true, dispatching: true, sentAt: queuedAt }),
        outboxItem('msg-b', { text: 'second', deliveryAccepted: true, dispatching: true, sentAt: queuedAt - 5_000 }),
      ],
    });
    expect(ackBeforeProjection.map((entry) => entry.clientId)).toEqual(['msg-a', 'msg-b']);

    const drainedBeforeQueued = build({
      queue: [queued('msg-b', 'second')],
      outbox: [
        outboxItem('msg-a', { text: 'first', deliveryAccepted: true, dispatching: true, sentAt: queuedAt + 5_000 }),
        outboxItem('msg-b', { text: 'second', deliveryAccepted: true, dispatching: true, sentAt: queuedAt }),
      ],
    });
    expect(drainedBeforeQueued.map((entry) => entry.clientId)).toEqual(['msg-a', 'msg-b']);
  });

  it('forwards hideFailureNotice and marks creation-notice-owned failed rows non-interactive', () => {
    const [item] = build({
      outbox: [outboxItem('first', { failed: true, errorText: 'worktree conflict', hideFailureNotice: true })],
    });
    expect(item.phase).toBe('failed');
    expect(item.hideFailureNotice).toBe(true);
    expect(isPendingSendItemSelected(item, 'first')).toBe(false);
  });
});

describe('shared task author name on queued messages', () => {
  const author = { sharedTaskId: 'task', sessionId: 's', memberId: 'synthetic-member', accountId: 'synthetic-account' };
  const authored = (clientId: string, fields: Record<string, unknown>) =>
    ({ ...queued(clientId), sharedTaskAuthor: { ...author, ...fields } }) as unknown as QueuedRemoteMessage;

  it('carries only the visible name for queued and settling messages', () => {
    const items = build({
      queue: [authored('a', { displayName: ' Synthetic Member ' })],
      settling: [authored('b', { displayName: 'Another Member' })],
    });
    expect(items.map((item) => item.sharedAuthorName).sort()).toEqual(['Another Member', 'Synthetic Member']);
    expect(JSON.stringify(items)).not.toMatch(/synthetic-member|synthetic-account/);
  });

  it.each([{}, { displayName: '' }, { displayName: '   ' }, { displayName: 7 }])(
    'omits the name when only identifiers are usable: %o', (fields) => {
      const [item] = build({ queue: [authored('a', fields)] });
      expect(item).toEqual(build({ queue: [queued('a')] })[0]);
    },
  );

  it('changes nothing else compared with a message without an author', () => {
    const [{ sharedAuthorName, ...rest }] = build({ queue: [authored('a', { displayName: 'Synthetic Member' })] });
    expect(sharedAuthorName).toBe('Synthetic Member');
    expect(rest).toEqual(build({ queue: [queued('a')] })[0]);
  });
});

describe('shared task queued author name fallback', () => {
  const accountId = 'synthetic-account';
  const memberId = 'synthetic-member';
  const longId = `synthetic-${'x'.repeat(100)}`;
  const nameOf = (displayName: string, ids: Record<string, string> = {}) => build({
    queue: [{ ...queued('a'), sharedTaskAuthor: { sharedTaskId: 'task', sessionId: 's', accountId, memberId,
      displayName, ...ids } } as unknown as QueuedRemoteMessage],
  })[0].sharedAuthorName;

  it.each([
    [accountId], [memberId], [`  ${accountId}\n`], [`\u200B${accountId}\u200D`], [`\u2066${memberId}\u2069`],
  ])('omits a name that is the same author identifier: %j', (displayName) => {
    expect(nameOf(displayName)).toBeUndefined();
  });

  it('omits an identifier longer than the visible name limit', () => {
    expect(nameOf(longId, { accountId: longId })).toBeUndefined();
    expect(nameOf(longId, { memberId: longId })).toBeUndefined();
  });

  it.each([
    ['\u200B\u200C\u200D'], ['\u2060\uFEFF'], ['\u202A\u202E\u202C'], ['\u2066 \u2069'], ['\u061C\u200E\u200F'],
  ])('omits a name without visible characters: %j', (displayName) => {
    expect(nameOf(displayName)).toBeUndefined();
  });

  it.each([
    ['Synthetic Member'], [`Member ${accountId}`], [`${memberId} (guest)`], ['合成成员'],
    ['\u{1F469}\u200D\u{1F4BB}'], ['\u200Fعضو'], ['می\u200Cشود'],
  ])('keeps a real name unchanged: %j', (displayName) => {
    expect(nameOf(displayName)).toBe(displayName);
  });
});
