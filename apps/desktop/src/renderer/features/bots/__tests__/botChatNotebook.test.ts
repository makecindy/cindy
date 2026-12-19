import { describe, expect, it } from 'vitest';
import { applyArchiveSchedule, collectChatChanges, emptyBook, notebookKey, setChatArchived } from '../botChatNotebook';
import { buddyChatRouteKey, parseBotDmThreadRouteKey } from '../../../../shared/botDmThread';

const row = (id: string, content: unknown, role = 'assistant') => ({ id, clientId: id + '-client', sessionId: 's', role, content });

describe('private buddy conversations', () => {
  it('applies the local idle cutoff only after the selected time and protects current, busy and restored chats', () => {
    const now = new Date(2026, 10, 10, 9, 0).getTime();
    const rows = ['old', 'active', 'busy', 'restored', 'main'].map(id => ({
      id, status: 'active', updatedAt: now - 86400000, independentChat: id !== 'main', canArchiveChat: id !== 'busy',
    }));
    const book = { ...emptyBook(), chats: { restored: { restoredAt: now - 500 } } };
    expect(applyArchiveSchedule(book, rows, 'active', now)).toEqual(book);
    const enabled = { ...book, schedule: { days: 1, time: '09:00' } };
    expect(applyArchiveSchedule(enabled, rows, 'active', now - 1)).toEqual(enabled);
    const result = applyArchiveSchedule(enabled, rows, 'active', now);
    expect(result.chats).toEqual({ ...book.chats, old: { archived: true } });
    expect(applyArchiveSchedule(result, rows, 'active', now)).toEqual(result);
  });
  it('archives and restores chats locally and keeps restored chats from idle re-archiving', () => {
    const now = new Date(2026, 10, 10, 9, 0).getTime();
    const rows = [{ id: 'chat', status: 'active', updatedAt: now - 86400000 * 3, independentChat: true, canArchiveChat: true }];
    const archived = setChatArchived(emptyBook(), 'chat', true, now);
    expect(archived.chats.chat).toEqual({ archived: true });
    const restored = setChatArchived(archived, 'chat', false, now);
    expect(restored.chats.chat).toEqual({ archived: false, restoredAt: now });
    const enabled = { ...restored, schedule: { days: 1, time: '09:00' } };
    expect(applyArchiveSchedule(enabled, rows, 'main', now + 86400000 - 1).chats.chat).toEqual({ archived: false, restoredAt: now });
    expect(applyArchiveSchedule(enabled, rows, 'main', now + 86400000).chats.chat).toMatchObject({ archived: true });
  });

  it('uses a retryable independent key with no synthetic topic root', () => {
    const request = '12345678-1111-4111-8111-123456789012';
    expect(buddyChatRouteKey(request)).toBe(buddyChatRouteKey(request));
    expect(parseBotDmThreadRouteKey(buddyChatRouteKey(request))).toBeNull();
    expect(() => buddyChatRouteKey('a:b')).toThrow();
  });

  it('separates accounts, buddies and source conversations', () => {
    expect(notebookKey('a:b', 'c')).not.toEqual(notebookKey('a', 'b:c'));
    expect(() => collectChatChanges(emptyBook(), 'other', [row('1', 'TODO: private')])).toThrow();
  });

  it('does not persist input, commentary, logs, credentials or ungrounded lessons', () => {
    const book = collectChatChanges(emptyBook(), 's', [
      row('1', 'TODO: private', 'user'), row('2', 'TODO: private', 'tool_result'),
      { ...row('3', 'TODO: private'), agentMeta: { assistantPhase: 'commentary' } },
      row('4', 'Lesson: speculative\nTODO: password=private\n~~~\n~~~'),
      row('5', 'Done: check\nLesson: https://example.test'),
    ]);
    expect(book).toEqual({ chats: { s: { cursor: '5' } }, notes: [] });
  });

  it('links existing tasks by validated session id without copying reports or launching work', () => {
    const task = { ...row('1', 'private report', 'user'), agentMeta: { botTaskCoordinationInput: { senderSessionId: 'job' } } };
    const scope = new Map([['job', 'Inspect output']]);
    expect(collectChatChanges(emptyBook(), 's', [task]).notes).toEqual([]);
    const active = collectChatChanges(emptyBook(), 's', [task, task], scope);
    expect(active.notes).toHaveLength(1);
    expect(active.notes[0]).toMatchObject({ taskId: 'job', text: 'Inspect output', source: 's' });
    const result = { ...row('2', 'done'), agentMeta: { botCollaboration: {
      parentSessionId: 's', childSessionId: 'job', result: { status: 'completed' },
    } } };
    expect(collectChatChanges(active, 's', [result], scope).notes).toEqual([]);
  });

  it('updates progress, keeps edits and offers completed lessons once across retries', () => {
    const first = collectChatChanges(emptyBook(), 's', [row('1', { text: 'TODO: run tests' })]);
    first.notes[0]!.text = 'edited';
    const plan = (status: string) => row('2', { name: 'TodoWrite', input: {
      todos: [{ content: 'run tests', activeForm: 'running', status }],
    } }, 'tool_use');
    const progress = collectChatChanges(first, 's', [plan('in_progress')]);
    expect(progress.notes[0]).toMatchObject({ text: 'edited', progress: 'running', messageId: '2' });
    const pages = [plan('completed'), row('3', 'Done: verify\nLesson: Test twice.\nLesson: test twice')];
    const done = collectChatChanges(progress, 's', pages);
    expect(done.notes).toHaveLength(1);
    expect(done.notes[0]?.kind).toEqual('candidate');
    expect(collectChatChanges(done, 's', pages)).toEqual(done);
    expect(first.chats.s?.cursor).toEqual('1');
  });
});
