import { describe, expect, it, vi } from 'vitest';
import { createGroupToolAuthorityRegistry, GroupToolDenial } from '../botGroupToolAuthorizationCore.js';
import { buildChatExecutionContext } from '../chatExecutionCore.js';
import { chatExecutionOperationId, createChatExecutionLifecycle } from '../chatExecutionLifecycle.js';
import { createGroupTaskCards } from '../groupTaskCards.js';
import type { ChatLiveTaskCardRecord, ChatPendingTaskCardRecord } from '../chatServerWorkspaces.js';

describe('chat execution core', () => {
  it('keeps one terminal result for duplicate settlement and late callbacks', () => {
    const lifecycle = createChatExecutionLifecycle<{ outcome: string }>({ id: 'execution-1', epoch: 3 });
    expect(lifecycle.state).toBe('claimed');
    expect(lifecycle.markDispatched()).toBe(true);
    expect(lifecycle.markDispatched()).toBe(false);
    expect(lifecycle.beginSettlement({ outcome: 'done' })).toBe(true);
    expect(lifecycle.beginSettlement({ outcome: 'error' })).toBe(false);
    expect(lifecycle.terminal).toEqual({ outcome: 'done' });
    expect(lifecycle.markSettled()).toBe(true);
    expect(lifecycle.markSettled()).toBe(false);
  });

  it('keeps a recorded cancellation terminal after the receipt', () => {
    const lifecycle = createChatExecutionLifecycle<string>({ id: 'execution-2', epoch: 1 });
    expect(lifecycle.beginSettlement('stopped', true)).toBe(true);
    expect(lifecycle.state).toBe('cancelled');
    expect(lifecycle.beginSettlement('completed')).toBe(false);
    expect(lifecycle.markSettled()).toBe(true);
    expect(lifecycle.state).toBe('cancelled');
  });

  it('allows a remote stop to replace an in-flight settlement', () => {
    const lifecycle = createChatExecutionLifecycle<string>({ id: 'execution-3', epoch: 1 });
    expect(lifecycle.beginSettlement('completed')).toBe(true);
    expect(lifecycle.beginSettlement('stopped', true)).toBe(true);
    expect(lifecycle.state).toBe('cancelled');
    expect(lifecycle.terminal).toBe('stopped');
  });

  it('builds the same bounded context for repeated adapter implementations', () => {
    const messages = [
      { author: '甲', text: ' 第一条 ' },
      { author: '乙', text: '' },
      { author: '丙', text: '这是一段很长的内容' },
    ];
    const expected = {
      lines: ['甲：第一条', '丙：这是一段很长…'],
      included: [messages[0], messages[2]],
      omitted: false,
    };
    expect(buildChatExecutionContext(messages, { maxMessages: 3, maxChars: 6 })).toEqual(expected);
    expect(buildChatExecutionContext(messages, { maxMessages: 2, maxChars: 6 })).toEqual({
      lines: ['丙：这是一段很长…'], included: [messages[2]], omitted: true,
    });
  });

  it('preserves newlines, prioritizes newest messages under total budget, and adds truncation hints with message IDs', () => {
    const messages = [
      { id: 'msg-1', author: '甲', text: 'old line 1\nold line 2' },
      { id: 'msg-2', author: '乙', text: 'middle\nblock\n12345' },
      { id: 'msg-3', author: '丙', text: 'latest\r\nstack\r\nframe' },
    ];
    const hint = (messageId: string) => `\n…[truncated:${messageId}]`;
    const full = buildChatExecutionContext(messages, {
      maxMessages: 10,
      maxChars: 100,
      maxTotalChars: 200,
      preserveNewlines: true,
      truncationHint: hint,
    });
    expect(full).toEqual({
      lines: ['甲：old line 1\nold line 2', '乙：middle\nblock\n12345', '丙：latest\nstack\nframe'],
      included: messages,
      omitted: false,
    });

    const budgeted = buildChatExecutionContext(messages, {
      maxMessages: 10,
      maxChars: 20,
      maxTotalChars: 24,
      preserveNewlines: true,
      truncationHint: hint,
    });
    expect(budgeted).toEqual({
      lines: [
        '乙：middle\n…[truncated:msg-2]',
        '丙：latest\nstack\nframe',
      ],
      included: [messages[1], messages[2]],
      omitted: true,
    });

    const surrogateBoundary = buildChatExecutionContext(
      [{ id: 'msg-emoji', author: '丁', text: '甲𠮷🪁乙' }],
      { maxMessages: 5, maxChars: 4, maxTotalChars: 10, preserveNewlines: true, truncationHint: hint },
    );
    expect(surrogateBoundary.lines).toEqual(['丁：甲𠮷\n…[truncated:msg-emoji]']);
  });

  it('uses the execution epoch in stable operation IDs', () => {
    expect(chatExecutionOperationId({ id: 'execution-1', epoch: 4 }, 'complete'))
      .toBe('chat:execution-1:4:complete');
  });
});


function taskCardJournal() {
  let pending: Record<string, ChatPendingTaskCardRecord> = {};
  return { readPrivateOpeners: () => ({}), savePrivateOpeners: () => {},
    readPendingCards: () => structuredClone(pending),
    savePendingCards: (cards: Record<string, ChatPendingTaskCardRecord>) => { pending = structuredClone(cards); } };
}

describe('group task card refresh', () => {
  it('retains the original opener and queued delivery across resume and attachment retries', async () => {
    let stored: Record<string, ChatLiveTaskCardRecord> = {};
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true, store: () => ({ ...journal, read: () => ({ ...stored }), save: value => { stored = value; } }),
      deviceId: () => 'desktop', post: async () => ({ id: 'posted' }), edit: async () => ({ revision: 2 }),
      competingMentionLabels: async () => [], resolveTeammateMentions: async () => [], refusal: () => ({ final: false, gone: false }),
      inputSender: async () => 'child', storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });
    const target = { roomId: 'room', botId: 'bot', requesterId: 'user' };
    const original = {
      ...target, openerTaskId: 'opener', messageId: 'original', revision: 1, threadRootId: null,
      execution: { executionId: 'opening-turn', epoch: 1 },
      tasks: [{ taskId: 'child', deviceId: 'desktop', title: 'Fix', state: 'running' as const, requesterName: 'User', botName: 'Buddy' }],
    };
    const resumer = { ...original, roomId: 'resume-room', openerTaskId: 'resumer', messageId: 'resumed',
      execution: { executionId: 'resume-turn', epoch: 1 } };
    const track = (attachment: typeof original, returnTarget: typeof target | null) => {
      cards.trackPending('child', attachment.openerTaskId, 'desktop', returnTarget, {
        ...attachment.tasks[0]!, ...attachment.execution, roomId: attachment.roomId, botId: attachment.botId,
        requesterId: attachment.requesterId, threadRootId: attachment.threadRootId,
      });
    };
    track(original, target);
    track(resumer, null);
    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'early', outcome: 'done', resultText: 'Early result' }, false);
    expect(Object.values(journal.readPendingCards()).map(card => card.turns.length)).toEqual([1, 1]);
    await cards.attach(resumer);
    expect(Object.values(journal.readPendingCards()).map(card => card.openerTaskId)).toEqual(['opener']);
    expect(stored['resumed:child']).toMatchObject({ allowsTaskReturn: false, lastLine: 'Early result',
      outbox: [expect.objectContaining({ text: 'Early result' })] });
    expect(stored['resumed:child']).not.toHaveProperty('returnAuthorized');
    expect(cards.taskReturnTarget('child', 'resumer')).toBeNull();
    expect(cards.taskReturnTarget('child', 'opener')).toEqual(target);
    await cards.noteTurn({ sessionId: 'resumer', activeInputClientId: 'resumer-return', outcome: 'done', resultText: 'Resumer answer' }, false);
    expect(stored['resumed:child']?.outbox).toEqual([expect.objectContaining({ kind: 'reply', text: 'Early result' })]);

    await cards.attach(original);
    expect(cards.taskReturnTarget('child', 'opener')).toMatchObject(target);
    const reply = { sessionId: 'child', activeInputClientId: 'work', outcome: 'done' as const, resultText: 'Work complete' };
    const answer = { ...reply, sessionId: 'opener', activeInputClientId: 'return', resultText: 'Result ready' };
    await cards.noteTurn(reply, false);
    await cards.noteTurn(answer, false);
    cards.update('original:child', card => ({ ...card, revision: 4, state: 'idle' }));
    const delivered = structuredClone(stored['original:child']);
    expect(delivered).toMatchObject({
      lastLine: 'Work complete', turns: ['early', 'work'], answers: [expect.any(String)],
      outbox: [expect.objectContaining({ kind: 'reply', text: 'Early result' }), expect.objectContaining({ kind: 'reply', text: 'Work complete' }),
        expect.objectContaining({ kind: 'result' })],
    });

    await cards.attach(original);
    expect(stored['original:child']).toEqual(delivered);

    const otherRoom = { ...original, roomId: 'other-room', openerTaskId: 'other-opener', messageId: 'other-reply',
      execution: { executionId: 'other-turn', epoch: 1 } };
    const retried = { ...otherRoom, messageId: 'other-retry', execution: { ...otherRoom.execution, epoch: 2 } };
    track(otherRoom, null);
    track(retried, null);
    const resumedReply = { ...reply, activeInputClientId: 'resume-work', resultText: 'Updated draft' };
    await cards.noteTurn(resumedReply, false);
    expect(stored['original:child']).toMatchObject({
      lastLine: 'Updated draft', outbox: expect.arrayContaining([expect.objectContaining({ kind: 'reply', text: 'Updated draft' })]),
    });
    expect(Object.values(journal.readPendingCards()).map(card => card.turns)).toEqual([[[resumedReply, false]], [[resumedReply, false]]]);

    cards.update('original:child', card => ({ ...card, turns: [], outbox: [], lastLine: 'Latest summary' }));
    const afterDelivery = structuredClone(stored['original:child']);
    await cards.attach(otherRoom);
    await cards.attach(otherRoom);
    expect(Object.values(journal.readPendingCards()).map(card => card.reply?.epoch)).toEqual([2]);
    await cards.attach(retried);
    expect(stored['original:child']).toEqual(afterDelivery);
    for (const key of ['other-reply:child', 'other-retry:child']) {
      expect(stored[key]).toMatchObject({ lastLine: 'Updated draft', allowsTaskReturn: false,
        outbox: [expect.objectContaining({ kind: 'reply', text: 'Updated draft' })] });
    }
    expect(journal.readPendingCards()).toEqual({});
  });

  it('returns a resumed ordinary task answer to its group after the return wakes the opener', async () => {
    let stored: Record<string, ChatLiveTaskCardRecord> = {};
    const journal = taskCardJournal();
    const posted: Array<{ roomId: string; actorId: string; body: { operationId: string; content: unknown[]; mentions: string[]; threadRootId?: string } }> = [];
    const release = Promise.withResolvers<void>();
    const cards = createGroupTaskCards({
      current: () => true, store: () => ({ ...journal, read: () => ({ ...stored }), save: value => { stored = value; } }),
      deviceId: () => 'desktop', post: async (roomId, actorId, body) => {
        posted.push({ roomId, actorId, body });
        await release.promise;
        return { id: 'posted' };
      }, edit: async () => ({ revision: 2 }),
      competingMentionLabels: async () => [], resolveTeammateMentions: async () => [], refusal: () => ({ final: false, gone: false }),
      readTask: async () => ({ title: 'Fix', state: 'running' as const }),
      inputSender: async () => 'child', storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });
    const target = { roomId: 'room', botId: 'bot', requesterId: 'user' };
    const threadRootId = 'thread-root';
    const reply = { ...target, taskId: 'child', deviceId: 'desktop', title: 'Fix', requesterName: 'User', botName: 'Buddy',
      state: 'running' as const, threadRootId, executionId: 'resume-turn', epoch: 1 };
    expect(cards.hasTaskReturnAuthorization('child')).toBe(false);
    cards.trackPending('child', 'resumer', 'desktop', target, reply, { allowsTaskReturn: false });
    expect(cards.hasTaskReturnAuthorization('child')).toBe(true);
    expect(cards.taskReturnTarget('child', 'resumer')).toEqual(target);
    await cards.attach({ ...target, messageId: 'resumed', revision: 1, threadRootId, openerTaskId: 'resumer',
      execution: { executionId: 'resume-turn', epoch: 1 },
      tasks: [{ taskId: 'child', deviceId: 'desktop', title: 'Fix', requesterName: 'User', botName: 'Buddy', state: 'running' }] });
    expect(cards.taskReturnTarget('child', 'resumer')).toMatchObject(target);
    expect(stored['resumed:child']).toMatchObject({ allowsTaskReturn: false, returnAuthorized: true });
    expect(cards.hasTaskReturnAuthorization('child')).toBe(true);
    const answer = { sessionId: 'resumer', activeInputClientId: 'return', outcome: 'done' as const, resultText: 'Answer text' };
    await cards.noteTurn(answer, false);
    const queued = stored['resumed:child']?.outbox ?? [];
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ kind: 'result', text: 'Answer text', deduplicateRequester: true });
    expect(queued[0]?.op).toMatch(/^task-result:resumed:child:/);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    release.resolve();
    await vi.waitFor(() => expect(stored['resumed:child']?.outbox).toEqual([]));
    expect(posted[0]).toEqual({ roomId: 'room', actorId: 'bot', body: {
      operationId: queued[0]!.op, mentions: ['user'], threadRootId, content: [{ type: 'text', text: 'Answer text' }],
    } });
    await cards.noteTurn(answer, false);
    await cards.sync();
    expect(posted).toHaveLength(1);
  });

  it('delivers a locally resumed public task answer to the original group once the return wakes the opener', async () => {
    let stored: Record<string, ChatLiveTaskCardRecord> = {};
    const journal = taskCardJournal();
    const posted: Array<{ roomId: string; actorId: string; body: { operationId: string; content: unknown[]; mentions: string[]; threadRootId?: string } }> = [];
    const release = Promise.withResolvers<void>();
    const cards = createGroupTaskCards({
      current: () => true, store: () => ({ ...journal, read: () => ({ ...stored }), save: value => { stored = value; } }),
      deviceId: () => 'desktop', post: async (roomId, actorId, body) => {
        posted.push({ roomId, actorId, body });
        await release.promise;
        return { id: 'posted' };
      }, edit: async () => ({ revision: 2 }),
      competingMentionLabels: async () => [], resolveTeammateMentions: async () => [], refusal: () => ({ final: false, gone: false }),
      readTask: async () => ({ title: 'Fix', state: 'running' as const }),
      inputSender: async (_sessionId, inputClientId) => inputClientId === 'return-input' ? 'task-1'
        : inputClientId === 'child-work' ? 'group-lane' : null,
      storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });
    const target = { roomId: 'room', botId: 'bot', requesterId: 'user' };
    const threadRootId = 'thread-root';
    const reply = { ...target, taskId: 'task-1', deviceId: 'desktop', title: 'Fix', requesterName: 'User', botName: 'Buddy',
      state: 'running' as const, threadRootId, executionId: 'reuse-turn', epoch: 1 };
    cards.trackPending('task-1', 'group-lane', 'desktop', target, reply, { allowsTaskReturn: false });
    await cards.attach({ ...target, messageId: 'card-message', revision: 1, threadRootId, openerTaskId: 'group-lane',
      execution: { executionId: 'reuse-turn', epoch: 1 },
      tasks: [{ taskId: 'task-1', deviceId: 'desktop', title: 'Fix', requesterName: 'User', botName: 'Buddy', state: 'running' }] });
    expect(cards.taskReturnTarget('task-1', 'group-lane')).toMatchObject(target);
    expect(stored['card-message:task-1']).toMatchObject({ allowsTaskReturn: false, returnAuthorized: true });

    await cards.noteTurn({ sessionId: 'task-1', activeInputClientId: 'child-work', outcome: 'done', resultText: 'Work done' }, false);
    await cards.noteTurn({ sessionId: 'group-lane', activeInputClientId: 'return-input', outcome: 'done', resultText: 'Done, here is the summary' }, false);
    const queued = stored['card-message:task-1']?.outbox ?? [];
    expect(queued).toEqual([
      expect.objectContaining({ kind: 'reply', text: 'Work done' }),
      expect.objectContaining({ kind: 'result', text: 'Done, here is the summary', deduplicateRequester: true }),
    ]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    release.resolve();
    await vi.waitFor(() => expect(posted).toHaveLength(2));
    await vi.waitFor(() => expect(stored['card-message:task-1']?.outbox).toEqual([]));
    expect(posted[0]).toEqual({ roomId: 'room', actorId: 'bot', body: {
      operationId: expect.stringMatching(/^task-reply:card-message:task-1:/), mentions: [], threadRootId,
      content: [{ type: 'text', text: 'Work done' }],
    } });
    expect(posted[1]).toEqual({ roomId: 'room', actorId: 'bot', body: {
      operationId: expect.stringMatching(/^task-result:card-message:task-1:/), mentions: ['user'], threadRootId,
      content: [{ type: 'text', text: 'Done, here is the summary' }],
    } });

    await cards.noteTurn({ sessionId: 'task-1', activeInputClientId: 'later-input', outcome: 'done', resultText: 'Unrelated later note' }, false);
    await vi.waitFor(() => expect(stored['card-message:task-1']?.lastLine).toBe('Unrelated later note'));
    await cards.sync();
    expect(posted).toHaveLength(2);
    expect(stored['card-message:task-1']?.outbox ?? []).toEqual([]);
  });

  it.each([null, 'desktop', 'another-device'])('keeps the return relationship scoped to its creating device (%s)', async deviceId => {
    let current = true;
    let stored: Record<string, ChatLiveTaskCardRecord> = {};
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => current, store: () => ({ ...journal, read: () => ({ ...stored }), save: value => { stored = value; } }),
      deviceId: () => 'desktop', post: vi.fn(), edit: async () => ({ revision: 2 }),
      competingMentionLabels: async () => [], resolveTeammateMentions: async () => [], refusal: () => ({ final: true, gone: false }),
      inputSender: async () => null, storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });
    const target = { roomId: 'room', botId: 'bot', requesterId: 'user' };
    cards.trackPending('child', 'opener', deviceId, target);
    const expected = deviceId === 'another-device' ? null : { roomId: 'room', botId: 'bot', requesterId: 'user' };
    expect(cards.taskReturnTarget('child', 'opener')).toEqual(expected);
    expect(cards.taskReturnTarget('unrelated', 'opener')).toBeNull();
    expect(cards.taskReturnTarget('child', 'unrelated')).toBeNull();
    await cards.attach({ ...target, messageId: 'card', revision: 1, threadRootId: null, openerTaskId: 'opener',
      tasks: [{ taskId: 'child', deviceId, title: 'Fix', requesterName: 'User', botName: 'Buddy', state: 'running' }] });
    if (expected) expect(cards.taskReturnTarget('child', 'opener')).toMatchObject(expected);
    else expect(cards.taskReturnTarget('child', 'opener')).toBeNull();
    stored['card:child']!.createdAt = Date.now() - 8 * 24 * 60 * 60_000;
    expect(cards.taskReturnTarget('child', 'opener')).toBeNull();
    stored['card:child']!.createdAt = Date.now();
    current = false;
    expect(cards.taskReturnTarget('child', 'opener')).toBeNull();
  });

  it.each([
    { sessionId: 'child', kind: 'reply', threadRootId: 'card' },
    { sessionId: 'opener', kind: 'result', threadRootId: undefined },
  ])('keeps a $kind when the terminal-triggered refresh cannot read the owner scope', async ({ sessionId, kind, threadRootId }) => {
    let stored: Record<string, ChatLiveTaskCardRecord> = {
      card: {
        taskId: 'child', openerTaskId: 'opener', deviceId: 'desktop',
        title: 'Review', requesterName: 'Owner', botName: 'Assistant', state: 'running',
        roomId: 'room', botId: 'bot', threadRootId: null, requesterId: null, revision: 1, createdAt: Date.now(),
      },
    };
    let failOnFirstSave = true;
    let scopeUnavailable = false;
    const warn = vi.fn();
    const post = vi.fn(async () => ({ id: 'posted' }));
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current() {
        if (scopeUnavailable) {
          scopeUnavailable = false;
          throw new Error('Could not read /private/profile.json');
        }
        return true;
      },
      store: () => ({
        ...journal,
        read: () => ({ ...stored }),
        save(value) {
          stored = value;
          scopeUnavailable = failOnFirstSave;
          failOnFirstSave = false;
        },
      }),
      deviceId: () => 'desktop', post, edit: async () => ({ revision: 2 }),
      competingMentionLabels: async () => [],
      resolveTeammateMentions: async () => [],
      refusal: () => ({ final: false, gone: false }),
      readTask: async () => ({ title: 'Review', state: 'idle' }),
      inputSender: async () => 'child', storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {}, log: { warn },
    });
    const terminal = { sessionId, activeInputClientId: 'input', outcome: 'done' as const, resultText: 'Review complete' };

    await cards.noteTurn(terminal, false);
    expect(warn).toHaveBeenCalledExactlyOnceWith('Group task cards could not be refreshed', { code: 'UNKNOWN', phase: 'task cards' });
    const [pending] = stored.card.outbox ?? [];
    expect(pending).toMatchObject({ kind, text: 'Review complete' });
    expect(post).not.toHaveBeenCalled();

    await cards.sync();
    await cards.noteTurn(terminal, false);
    expect(post).toHaveBeenCalledExactlyOnceWith('room', 'bot', {
      operationId: pending!.op, content: [{ type: 'text', text: 'Review complete' }], mentions: [],
      ...(threadRootId ? { threadRootId } : {}),
    });
    expect(stored.card.outbox).toEqual([]);
    expect(stored.card.state).toBe('idle');
  });

  it.each<{ caseName: string; resultText: string; expectedText: string; requesterName?: string; labels?: string[]; rosterUnavailable?: boolean }>([
    { caseName: 'already starts with @requester and space', resultText: '@小满 已修复', expectedText: '@小满 已修复' },
    { caseName: 'already starts with @requester and comma', resultText: '@小满，已修复', expectedText: '@小满，已修复' },
    { caseName: 'already starts with @requester and newline', resultText: '@小满\n已修复', expectedText: '@小满\n已修复' },
    { caseName: 'is only @requester', resultText: '@小满', expectedText: '@小满' },
    { caseName: 'already starts with full-width @requester', resultText: '＠小满 已修复', expectedText: '@小满 已修复' },
    { caseName: 'starts with prefix namesake @小满满', resultText: '@小满满 已修复', expectedText: '@小满 @小满满 已修复' },
    { caseName: 'has no leading @mention', resultText: '已修复', expectedText: '@小满 已修复' },
    { caseName: 'leading longer member name', requesterName: 'Alice', labels: ['Alice Smith'], resultText: '@Alice Smith 已修复', expectedText: '@Alice @Alice Smith 已修复' },
    { caseName: 'full-width longer member name', requesterName: 'Alice', labels: ['Alice Smith'], resultText: '＠Alice Smith 已修复', expectedText: '@Alice ＠Alice Smith 已修复' },
    { caseName: 'longer name is absent from roster', requesterName: 'Alice', labels: ['Alice Jones'], resultText: '@Alice Smith 已修复', expectedText: '@Alice Smith 已修复' },
    { caseName: 'roster read fails without blocking result', rosterUnavailable: true, resultText: '＠小满 已修复', expectedText: '@小满 已修复' },
    { caseName: 'longer broadcast label', requesterName: 'All', resultText: '@All buddies done', expectedText: '@All @All buddies done' },
    { caseName: 'legacy broadcast label despite roster read failure', requesterName: 'All', rosterUnavailable: true, resultText: '@All teammates done', expectedText: '@All @All teammates done' },
    { caseName: 'localized broadcast label', requesterName: 'Tout', resultText: '@Tout le monde done', expectedText: '@Tout @Tout le monde done' },
    { caseName: 'localized full-width broadcast', requesterName: 'Semua', resultText: '＠Semua Rekan done', expectedText: '@Semua ＠Semua Rekan done' },
    { caseName: 'normal point to a requester whose name is a broadcast prefix', requesterName: 'All', resultText: '@All done', expectedText: '@All done' },
    { caseName: 'typed-only alias is not a longer rendered name', requesterName: 'all', resultText: '@all bots done', expectedText: '@all bots done' },
    { caseName: 'exact broadcast spelling with explicit requester ID', requesterName: 'Everyone', resultText: '@Everyone done', expectedText: '@Everyone done' },
  ])('avoids duplicating requester @mention on task card results ($caseName)', async ({ resultText, expectedText, requesterName = '小满', labels = [], rosterUnavailable }) => {
    let stored: Record<string, ChatLiveTaskCardRecord> = {
      card: {
        taskId: 'child', openerTaskId: 'opener', deviceId: 'desktop',
        title: 'Fix task result mention', requesterName, botName: 'Cindy', state: 'running',
        roomId: 'room', botId: 'bot', threadRootId: null, requesterId: 'requester-1', revision: 1, createdAt: Date.now(),
      },
    };
    const post = vi.fn(async () => ({ id: 'posted' }));
    let posted!: () => void;
    const delivered = new Promise<void>(resolve => { posted = resolve; });
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true,
      store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop',
      post,
      competingMentionLabels: async () => {
        if (rosterUnavailable) throw new Error('Roster unavailable');
        return labels;
      },
      resolveTeammateMentions: async () => [],
      edit: async () => ({ revision: 2 }),
      refusal: () => ({ final: false, gone: false }),
      readTask: async () => ({ title: 'Fix task result mention', state: 'idle' }),
      inputSender: async () => 'child',
      storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() { posted(); },
    });

    await cards.noteTurn({ sessionId: 'opener', activeInputClientId: 'input', resultMessageClientId: 'reply', outcome: 'done', resultText }, false);
    await delivered;
    await cards.sync();

    expect(post).toHaveBeenCalledExactlyOnceWith('room', 'bot', {
      operationId: expect.stringMatching(/^task-result:card:/),
      mentions: ['requester-1'],
      content: [{ type: 'text', text: expectedText }],
    });
    expect(stored.card.outbox).toEqual([]);
  });

  it.each([
    { text: '@Alice Smith done', expected: '@Alice @Alice Smith done', rosterReads: 1 },
    { text: '@Alice', expected: '@Alice', rosterReads: 0 },
    { text: '＠Alice', expected: '@Alice', rosterReads: 0 },
    { text: 'done', expected: '@Alice done', rosterReads: 0 },
    { text: '@Alice2 done', expected: '@Alice @Alice2 done', rosterReads: 0 },
  ])('freezes the new result "$text" before posting and keeps it on retry', async ({ text, expected, rosterReads }) => {
    let stored: Record<string, ChatLiveTaskCardRecord> = {
      card: {
        taskId: 'child', openerTaskId: 'opener', deviceId: 'desktop',
        title: 'Review', requesterName: 'Alice', botName: 'Cindy', state: 'idle',
        roomId: 'room', botId: 'bot', threadRootId: null, requesterId: 'requester-1', revision: 1, createdAt: Date.now(),
        outbox: [{ op: 'result-1', kind: 'result', text, deduplicateRequester: true }],
      },
    };
    const prepared: Array<string | undefined> = [];
    const post = vi.fn(async (_room: string, _actor: string, _body: unknown) => {
      prepared.push(stored.card.outbox?.[0]?.postText);
      if (prepared.length === 1) throw new Error('lost receipt');
      return { id: 'posted' };
    });
    const competingMentionLabels = vi.fn().mockResolvedValueOnce(['Alice Smith']).mockResolvedValue([]);
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true,
      store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop', post, competingMentionLabels, resolveTeammateMentions: async () => [], edit: async () => ({ revision: 2 }),
      refusal: () => ({ final: false, gone: false }),
      readTask: async () => ({ title: 'Review', state: 'idle' }),
      inputSender: async () => 'child', storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });
    await cards.sync();
    expect(stored.card.outbox?.[0]).toMatchObject({ postText: expected, attempts: 1 });
    stored.card.outbox![0]!.retryAt = Date.now();
    await cards.sync();
    expect(competingMentionLabels).toHaveBeenCalledTimes(rosterReads);
    expect(prepared).toEqual([expected, expected]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]).toEqual(post.mock.calls[1]);
    expect(post.mock.calls[1]?.[2]).toMatchObject({ mentions: ['requester-1'], content: [{ type: 'text', text: expected }] });
    expect(stored.card.outbox).toEqual([]);
  });

  it.each([
    'main', 'topic', 'deleted', 'other-bot', 'failed', 'callback', 'refused', 'queued', 'retry', 'callback-refused',
  ] as const)('binds a background result to its original sender only once (%s)', async mode => {
    const task = { taskId: 'child', deviceId: 'desktop', title: 'Report', state: 'running' as const, requesterName: 'Same', botName: 'Bot' };
    let stored: Record<string, ChatLiveTaskCardRecord> = { card: {
      ...task, roomId: 'room', botId: 'bot', openerTaskId: 'opener', embedded: true, allowsTaskReturn: true,
      threadRootId: 'stale', requesterId: 'human', revision: 1, createdAt: Date.now(),
    } };
    const posts: { mentions: string[]; threadRootId?: string; content: unknown[] }[] = [];
    const post = vi.fn(async (_room: string, _bot: string, body: typeof posts[number]) => {
      posts.push(body);
      return { id: 'posted' };
    });
    const retry = new Error('lost receipt');
    if (mode === 'retry' || mode === 'queued') post.mockRejectedValueOnce(retry);
    if (mode === 'refused' || mode === 'queued' || mode === 'callback-refused') post.mockRejectedValueOnce(new Error('permanent refusal'));
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true, store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop', post, competingMentionLabels: async () => [], resolveTeammateMentions: async () => [], edit: async () => ({ revision: 2 }),
      refusal: error => ({ final: error !== retry, gone: false }), readTask: async () => task, storedReply: async () => null,
      inputSender: async (id, input) => input === 'manual' || (mode === 'callback' && id === 'child') ? null : id === 'child' ? 'opener' : 'child',
      readMessage: async () => ({ authorId: mode === 'other-bot' ? 'peer' : 'bot', deleted: mode === 'deleted',
        threadRootId: mode === 'topic' ? 'actual' : null, content: [cards.cardBlock(task)] }),
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });
    const turn = { sessionId: 'child', activeInputClientId: 'delegated', outcome: mode === 'failed' ? 'error' as const : 'done' as const,
      resultMessageClientId: 'reply', resultText: mode === 'failed' ? 'private error' : 'Report ready' };
    if (mode !== 'callback-refused') {
      await cards.noteTurn(turn, false);
      await cards.sync(true);
      await cards.noteTurn(turn, false);
      await cards.noteTurn({ ...turn, activeInputClientId: 'manual' }, false);
    }
    await cards.noteTurn({ ...turn, sessionId: 'opener', activeInputClientId: 'callback' }, false);
    if (mode === 'callback-refused') await vi.waitFor(() => expect(stored.card.outbox).toEqual([]));
    await cards.noteTurn({ ...turn, sessionId: 'opener', activeInputClientId: 'another-callback' }, false);
    if (mode === 'retry' || mode === 'queued') {
      expect(stored.card.outbox?.[0]?.attempts).toBe(1);
      stored.card.outbox![0]!.retryAt = Date.now();
    }
    await cards.sync(true);
    await vi.waitFor(() => expect(stored.card?.outbox ?? []).toHaveLength(0));
    if (mode === 'retry' || mode === 'queued') expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    if (mode === 'deleted' || mode === 'other-bot') {
      expect(post).not.toHaveBeenCalled();
      return;
    }
    const named = posts.filter(body => body.mentions.length);
    if (['callback', 'refused', 'queued', 'callback-refused'].includes(mode)) expect(named[0]?.threadRootId).toBeUndefined();
    else expect(named[0]?.threadRootId).toBe(mode === 'topic' ? 'actual' : 'card');
    expect(named).toEqual([expect.objectContaining({
      mentions: ['human'],
      content: [{ type: 'text', text: mode === 'failed' ? 'Failed' : 'Report ready' }],
    })]);
    expect(JSON.stringify(posts)).not.toContain('private error');
  });

  it('batches embedded multi-task updates into one PATCH preserving text and media, and routes threads only for single-task replies', async () => {
    const messageId = '70000000-0000-4000-8000-000000000021';
    let stored: Record<string, ChatLiveTaskCardRecord> = {};
    let serverRevision = 1;
    let serverContent: unknown[] = [];
    const edit = vi.fn(async (_room: string, _msg: string, _actor: string, body: { expectedRevision: number; content: unknown[] }) => {
      serverContent = body.content;
      serverRevision = body.expectedRevision + 1;
      return { revision: serverRevision };
    });
    const states: Record<string, 'running' | 'idle'> = { 'child-a': 'running', 'child-b': 'running' };
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true,
      store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop',
      post: vi.fn(async () => ({ id: 'unused' })),
      competingMentionLabels: async () => [],
      resolveTeammateMentions: async () => [],
      edit,
      readMessage: async () => ({ content: serverContent, revision: serverRevision }),
      refusal: () => ({ final: false, gone: false }),
      readTask: async taskId => ({ title: `Title ${taskId}`, state: states[taskId] ?? 'running' }),
      inputSender: async () => null,
      storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });
    const viewA = { taskId: 'child-a', deviceId: 'desktop', title: 'Title child-a', state: 'running' as const, requesterName: 'Owner', botName: 'Cindy' };
    const viewB = { taskId: 'child-b', deviceId: 'desktop', title: 'Title child-b', state: 'running' as const, requesterName: 'Owner', botName: 'Cindy' };
    serverContent = [
      { type: 'text', text: 'Started two tasks' },
      { type: 'media', mediaId: 'media-1', caption: 'report.pdf' },
      cards.cardBlock(viewA),
      cards.cardBlock(viewB),
      { type: 'card', namespace: 'cindy.work-record', schemaRevision: 1, fallback: '', data: { groupId: 'room', executionId: 'exec-1', sessionId: 'opener', clientId: 'c1' } },
    ];
    await cards.attach({
      messageId, revision: 1, roomId: 'room', botId: 'bot', threadRootId: null,
      openerTaskId: 'opener', requesterId: 'req-1', tasks: [viewA, viewB],
    });
    expect(cards.ofThread('room', messageId)).toBeNull();
    expect(cards.hasRecentCard('room', 'child-a')).toBe(true);
    states['child-a'] = 'idle';
    states['child-b'] = 'idle';
    await cards.sync(true);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(serverContent).toEqual([
      { type: 'text', text: 'Started two tasks' },
      { type: 'media', mediaId: 'media-1', caption: 'report.pdf' },
      expect.objectContaining({ namespace: 'cindy.task', data: expect.objectContaining({ taskId: 'child-a', state: 'idle' }) }),
      expect.objectContaining({ namespace: 'cindy.task', data: expect.objectContaining({ taskId: 'child-b', state: 'idle' }) }),
      expect.objectContaining({ namespace: 'cindy.work-record' }),
    ]);

    const mixedMessageId = '70000000-0000-4000-8000-000000000022';
    await cards.attach({
      messageId: mixedMessageId, revision: 1, roomId: 'room', botId: 'bot', threadRootId: null,
      openerTaskId: 'opener', requesterId: 'req-1', tasks: [viewA, { ...viewB, deviceId: 'remote-device' }],
    });
    expect(cards.ofThread('room', mixedMessageId)).toBeNull();

    const singleMessageId = '70000000-0000-4000-8000-000000000023';
    await cards.attach({
      messageId: singleMessageId, revision: 1, roomId: 'room', botId: 'bot', threadRootId: null,
      openerTaskId: 'opener', requesterId: 'req-1', tasks: [viewA],
    });
    expect(cards.ofThread('room', singleMessageId)?.taskId).toBe('child-a');
  });

  it.each(['human-requester', 'bot-requester'] as const)('resolves teammate @mentions across initial and resumed embedded task turns (%s)', async requesterKind => {
    const task = { taskId: 'child', deviceId: 'desktop', title: 'Fix bug', state: 'running' as const, requesterName: 'Owner', botName: 'Alpha' };
    let deleted = false;
    let stored: Record<string, ChatLiveTaskCardRecord> = { card: {
      ...task, roomId: 'room', botId: 'bot-a', openerTaskId: 'opener', embedded: true, allowsTaskReturn: true,
      threadRootId: 'stale-thread', requesterId: requesterKind === 'human-requester' ? 'human-1' : null, revision: 1, createdAt: Date.now(),
    } };
    const posts: Array<{ operationId: string; mentions: string[]; threadRootId?: string; content: unknown[] }> = [];
    const readMessage = vi.fn(async () => ({
      authorId: 'bot-a', deleted, threadRootId: 'topic-1', content: [cards.cardBlock(task)],
    }));
    const resolveTeammateMentions = vi.fn(async (_room: string, _speaker: string, text: string) => {
      const targets: string[] = [];
      if (text.includes('@Beta')) targets.push('bot-b');
      if (text.includes('@Alpha')) targets.push('bot-a');
      return targets;
    });
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true,
      store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop',
      post: vi.fn(async (_room, _bot, body) => { posts.push(body); return { id: `posted-${posts.length}` }; }),
      competingMentionLabels: async () => [],
      resolveTeammateMentions,
      edit: async () => ({ revision: 2 }),
      readMessage,
      refusal: () => ({ final: false, gone: false }),
      readTask: async () => task,
      inputSender: async (id) => id === 'child' ? 'opener' : 'child',
      storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });

    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-1', resultMessageClientId: 'r1', outcome: 'done', resultText: '@Beta @Alpha round 1 done' }, false);
    await vi.waitFor(() => expect(stored.card?.outbox ?? []).toHaveLength(0));
    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-2', resultMessageClientId: 'r2', outcome: 'done', resultText: '@Beta round 2 done' }, false);
    await vi.waitFor(() => expect(stored.card?.outbox ?? []).toHaveLength(0));
    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-3', resultMessageClientId: 'r3', outcome: 'done', resultText: 'plain progress update' }, false);
    await vi.waitFor(() => expect(stored.card?.outbox ?? []).toHaveLength(0));
    await cards.noteTurn({ sessionId: 'opener', activeInputClientId: 'cb-1', resultMessageClientId: 'c1', outcome: 'done', resultText: '@Beta summary ready' }, false);
    await vi.waitFor(() => expect(stored.card?.outbox ?? []).toHaveLength(0));

    expect(posts).toEqual([
      expect.objectContaining({
        threadRootId: 'topic-1',
        mentions: requesterKind === 'human-requester' ? ['human-1', 'bot-b'] : ['bot-b'],
        content: [{ type: 'text', text: '@Beta @Alpha round 1 done' }],
      }),
      expect.objectContaining({
        threadRootId: 'topic-1',
        mentions: ['bot-b'],
        content: [{ type: 'text', text: '@Beta round 2 done' }],
      }),
      expect.objectContaining({
        threadRootId: 'stale-thread',
        mentions: [],
        content: [{ type: 'text', text: 'plain progress update' }],
      }),
      expect.objectContaining({
        threadRootId: 'topic-1',
        mentions: ['bot-b'],
        content: [{ type: 'text', text: '@Beta summary ready' }],
      }),
    ]);
    expect(resolveTeammateMentions).toHaveBeenCalledTimes(3);
    expect(readMessage).toHaveBeenCalledTimes(3);

    deleted = true;
    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-4', resultMessageClientId: 'r4', outcome: 'done', resultText: '@Beta after delete' }, false);
    await vi.waitFor(() => expect(stored.card).toBeUndefined());
    expect(posts).toHaveLength(4);
  });

  it('retries transient mention resolution without freezing empty mentions and freezes resolved mentions across post retries', async () => {
    const task = { taskId: 'child', deviceId: 'desktop', title: 'Fix', state: 'idle' as const, requesterName: 'Owner', botName: 'Alpha' };
    let stored: Record<string, ChatLiveTaskCardRecord> = { card: {
      ...task, roomId: 'room', botId: 'bot-a', openerTaskId: 'opener', embedded: true, allowsTaskReturn: true,
      threadRootId: 'topic-1', requesterId: 'human-1', revision: 1, createdAt: Date.now(),
    } };
    const resolveTeammateMentions = vi.fn()
      .mockRejectedValueOnce(new Error('temporary roster outage'))
      .mockResolvedValueOnce(['bot-b'])
      .mockResolvedValue([]);
    let postCalls = 0;
    const post = vi.fn(async (_room: string, _actor: string, _body: unknown) => {
      postCalls += 1;
      if (postCalls === 1) throw new Error('lost receipt');
      return { id: 'posted' };
    });
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true,
      store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop',
      post,
      competingMentionLabels: async () => [],
      resolveTeammateMentions,
      edit: async () => ({ revision: 2 }),
      readMessage: async () => ({ authorId: 'bot-a', deleted: false, threadRootId: 'topic-1', content: [cards.cardBlock(task)] }),
      refusal: () => ({ final: false, gone: false }),
      readTask: async () => task,
      inputSender: async () => 'opener',
      storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
    });

    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-1', resultMessageClientId: 'r1', outcome: 'done', resultText: '@Beta fixed' }, false);
    await vi.waitFor(() => expect(stored.card.outbox?.[0]?.attempts).toBe(1));
    expect(stored.card.outbox?.[0]?.postMentions).toBeUndefined();
    expect(post).not.toHaveBeenCalled();

    stored.card.outbox![0]!.retryAt = 0;
    await cards.sync(true);
    await vi.waitFor(() => expect(stored.card.outbox?.[0]?.attempts).toBe(2));
    expect(stored.card.outbox?.[0]).toMatchObject({ postMentions: ['human-1', 'bot-b'], attempts: 2 });
    expect(post).toHaveBeenCalledTimes(1);

    stored.card.outbox![0]!.retryAt = 0;
    await cards.sync(true);
    await vi.waitFor(() => expect(stored.card.outbox).toEqual([]));
    expect(resolveTeammateMentions).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
    expect(post.mock.calls[1]?.[2]).toMatchObject({ mentions: ['human-1', 'bot-b'] });
  });

  it.each(['permanent', 'exhausted'] as const)('falls back to requester mentions and freezes them when mention resolution fails (%s)', async mode => {
    const task = { taskId: 'child', deviceId: 'desktop', title: 'Fix', state: 'idle' as const, requesterName: 'Owner', botName: 'Alpha' };
    let stored: Record<string, ChatLiveTaskCardRecord> = { card: {
      ...task, roomId: 'room', botId: 'bot-a', openerTaskId: 'opener', embedded: true, allowsTaskReturn: true,
      threadRootId: 'topic-1', requesterId: 'human-1', revision: 1, createdAt: Date.now(),
    } };
    const permanentError = new Error('forbidden /private/secret');
    const transientError = new Error('temporary roster outage /private/secret');
    const resolveTeammateMentions = vi.fn(async () => {
      throw mode === 'permanent' ? permanentError : transientError;
    });
    const post = vi.fn(async (_room: string, _actor: string, _body: unknown) => ({ id: 'posted' }));
    const warn = vi.fn();
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true,
      store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop',
      post,
      competingMentionLabels: async () => [],
      resolveTeammateMentions,
      edit: async () => ({ revision: 2 }),
      readMessage: async () => ({ authorId: 'bot-a', deleted: false, threadRootId: 'topic-1', content: [cards.cardBlock(task)] }),
      refusal: error => ({ final: error === permanentError, gone: false }),
      readTask: async () => task,
      inputSender: async () => 'opener',
      storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
      log: { warn },
    });

    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-1', resultMessageClientId: 'r1', outcome: 'done', resultText: '@Beta fixed' }, false);
    if (mode === 'exhausted') {
      await vi.waitFor(() => expect(stored.card.outbox?.[0]?.attempts).toBe(1));
      expect(stored.card.outbox?.[0]?.postMentions).toBeUndefined();
      expect(post).not.toHaveBeenCalled();

      stored.card.outbox![0]!.retryAt = 0;
      await cards.sync(true);
      await vi.waitFor(() => expect(stored.card.outbox?.[0]?.attempts).toBe(2));
      expect(stored.card.outbox?.[0]?.postMentions).toBeUndefined();
      expect(post).not.toHaveBeenCalled();

      stored.card.outbox![0]!.retryAt = 0;
      await cards.sync(true);
    }
    await vi.waitFor(() => expect(stored.card.outbox).toEqual([]));
    expect(resolveTeammateMentions).toHaveBeenCalledTimes(mode === 'permanent' ? 1 : 3);
    expect(post).toHaveBeenCalledExactlyOnceWith('room', 'bot-a', expect.objectContaining({
      mentions: ['human-1'],
      threadRootId: 'topic-1',
      content: [{ type: 'text', text: '@Beta fixed' }],
    }));
    expect(warn).toHaveBeenCalledWith('Group task mentions could not be resolved', { phase: 'task mentions', code: 'UNKNOWN' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/private/secret');
  });

  it('drops teammate mentions and retries with requester mentions when post refuses mentions, keeping fallback frozen on receipt loss', async () => {
    const task = { taskId: 'child', deviceId: 'desktop', title: 'Fix', state: 'idle' as const, requesterName: 'Owner', botName: 'Alpha' };
    let stored: Record<string, ChatLiveTaskCardRecord> = { card: {
      ...task, roomId: 'room', botId: 'bot-a', openerTaskId: 'opener', embedded: true, allowsTaskReturn: true,
      threadRootId: 'topic-1', requesterId: 'human-1', revision: 1, createdAt: Date.now(),
    } };
    const mentionsRefusedError = new Error('INVALID_INPUT');
    const lostReceiptError = new Error('lost receipt');
    const resolveTeammateMentions = vi.fn(async () => ['bot-b']);
    const postBodies: Array<{ operationId: string; mentions: string[]; content: unknown[] }> = [];
    const post = vi.fn(async (_room: string, _actor: string, body: { operationId: string; mentions: string[]; content: unknown[] }) => {
      postBodies.push(body);
      if (postBodies.length === 1) throw mentionsRefusedError;
      if (postBodies.length === 2) throw lostReceiptError;
      if (postBodies.length === 4) throw mentionsRefusedError;
      return { id: `posted-${postBodies.length}` };
    });
    const warn = vi.fn();
    const journal = taskCardJournal();
    const cards = createGroupTaskCards({
      current: () => true,
      store: () => ({ ...journal, read: () => ({ ...stored }), save(value) { stored = value; } }),
      deviceId: () => 'desktop',
      post,
      competingMentionLabels: async () => [],
      resolveTeammateMentions,
      edit: async () => ({ revision: 2 }),
      readMessage: async () => ({ authorId: 'bot-a', deleted: false, threadRootId: 'topic-1', content: [cards.cardBlock(task)] }),
      refusal: error => ({ final: error === mentionsRefusedError, gone: false, mentionsRefused: error === mentionsRefusedError }),
      readTask: async () => task,
      inputSender: async () => 'opener',
      storedReply: async () => null,
      labels: () => ({ task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
      changed() {},
      log: { warn },
    });

    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-1', resultMessageClientId: 'r1', outcome: 'done', resultText: '@Beta round 1' }, false);
    await vi.waitFor(() => expect(stored.card.outbox?.[0]?.attempts).toBe(1));
    expect(stored.card.outbox?.[0]).toMatchObject({ postMentions: ['human-1'], attempts: 1 });
    expect(postBodies.slice(0, 2)).toEqual([
      expect.objectContaining({ mentions: ['human-1', 'bot-b'] }),
      expect.objectContaining({ operationId: postBodies[0]!.operationId, mentions: ['human-1'] }),
    ]);

    stored.card.outbox![0]!.retryAt = 0;
    await cards.sync(true);
    await vi.waitFor(() => expect(stored.card.outbox).toEqual([]));
    expect(postBodies[2]).toEqual(postBodies[1]);
    expect(resolveTeammateMentions).toHaveBeenCalledTimes(1);

    await cards.noteTurn({ sessionId: 'child', activeInputClientId: 'round-2', resultMessageClientId: 'r2', outcome: 'done', resultText: '@Beta round 2' }, false);
    await vi.waitFor(() => expect(stored.card.outbox).toEqual([]));
    expect(postBodies.slice(3)).toEqual([
      expect.objectContaining({ mentions: ['bot-b'] }),
      expect.objectContaining({ operationId: postBodies[3]!.operationId, mentions: [] }),
    ]);
    expect(warn).toHaveBeenCalledWith('Group task message mentions refused', { phase: 'task mentions', code: 'INVALID_INPUT' });
  });

  it('keeps overlapping group tool authorities isolated by clientId without clobbering active runs', () => {
    const registry = createGroupToolAuthorityRegistry(temporary => new GroupToolDenial('denied', temporary));
    const firstTasks: string[] = [];
    const secondTasks: string[] = [];
    let firstActive = true;
    let secondActive = true;
    const releaseFirst = registry.registerGroupToolAuthority('lane-1', {
      botId: 'bot-1', mode: 'owner', validate: async () => {}, isCurrent: () => firstActive,
      onTaskCreated: task => firstTasks.push(task.taskId),
    }, 'client-1');
    const releaseSecond = registry.registerGroupToolAuthority('lane-1', {
      botId: 'bot-1', mode: 'owner', validate: async () => {}, isCurrent: () => secondActive,
      onTaskCreated: task => secondTasks.push(task.taskId),
    }, 'client-2');
    registry.reportGroupTaskCreated('lane-1', { taskId: 'task-1', deviceId: null, title: 'One' }, 'client-1');
    secondActive = false;
    registry.reportGroupTaskCreated('lane-1', { taskId: 'task-2', deviceId: null, title: 'Two' });
    expect(firstTasks).toEqual(['task-1', 'task-2']);
    expect(secondTasks).toEqual([]);
    releaseSecond();
    firstActive = true;
    registry.reportGroupTaskCreated('lane-1', { taskId: 'task-3', deviceId: null, title: 'Three' });
    expect(firstTasks).toEqual(['task-1', 'task-2', 'task-3']);
    releaseFirst();
  });
});
