import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import {
  collectPendingAsyncQuestions,
  handOffCompletedUnread,
  registerCompletedUnreadHandoff,
  takeCompletedUnreadHandoff,
  takeUnreadHandoff,
  writeCompletedUnreadHandoff,
} from '../completedUnreadHandoff.js';

const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1_000;
const dirs: string[] = [];

function userData(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'unread-handoff-'));
  dirs.push(dir);
  return dir;
}

function handoffFile(dir: string, owner = 'owner-a'): string {
  return ownerScopedPath(dir, owner, 'completed-unread-handoff.json');
}

function writeRaw(dir: string, contents: string, suffix = ''): string {
  const file = handoffFile(dir) + suffix;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
}

const entry = (sessionId: string, completedAt = NOW - 60_000) => ({ sessionId, completionToken: `turn:${sessionId}`, completedAt });

describe('completed unread handoff file', () => {
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('returns the handed-off results once and deletes the file', () => {
    const dir = userData();
    writeCompletedUnreadHandoff(dir, 'owner-a', [entry('s1')]);
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW)).toEqual([entry('s1')]);
    expect(existsSync(handoffFile(dir))).toBe(false);
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW)).toEqual([]);
  });

  it('removes the old file when nothing is unread at quit', () => {
    const dir = userData();
    writeCompletedUnreadHandoff(dir, 'owner-a', [entry('s1')]);
    writeCompletedUnreadHandoff(dir, 'owner-a', []);
    expect(existsSync(handoffFile(dir))).toBe(false);
  });

  it.each([
    ['a broken file', '{"version":1,"entries":['],
    ['an empty file', ''],
    ['an unknown version', JSON.stringify({ version: 2, entries: [entry('s1')] })],
  ])('restores nothing from %s and deletes it', (_label, contents) => {
    const dir = userData();
    const file = writeRaw(dir, contents);
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW)).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it('drops results older than 24 hours from their completion, from the future, or without a token', () => {
    const dir = userData();
    writeRaw(dir, JSON.stringify({ version: 1, entries: [
      entry('expired', NOW - DAY),
      entry('future', NOW + 1_000),
      { sessionId: 'no-token', completionToken: '', completedAt: NOW - 1_000 },
      entry('kept', NOW - DAY + 1_000),
    ] }));
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW).map((item) => item.sessionId)).toEqual(['kept']);
  });

  it('never brings back a leftover backup', () => {
    const dir = userData();
    const backup = writeRaw(dir, JSON.stringify({ version: 1, entries: [entry('stale')] }), '.bak');
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW)).toEqual([]);
    expect(existsSync(backup)).toBe(false);
    expect(existsSync(handoffFile(dir))).toBe(false);

    writeCompletedUnreadHandoff(dir, 'owner-a', [entry('current')]);
    writeRaw(dir, JSON.stringify({ version: 1, entries: [entry('stale')] }), '.bak');
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW).map((item) => item.sessionId)).toEqual(['current']);
    expect(existsSync(backup)).toBe(false);
  });

  it('keeps each account to its own file', () => {
    const dir = userData();
    writeCompletedUnreadHandoff(dir, 'owner-a', [entry('s1')]);
    expect(takeCompletedUnreadHandoff(dir, 'owner-b', NOW)).toEqual([]);
    expect(existsSync(handoffFile(dir, 'owner-a'))).toBe(true);
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW)).toEqual([entry('s1')]);
  });

  it('keeps at most 500 results', () => {
    const dir = userData();
    writeCompletedUnreadHandoff(dir, 'owner-a', Array.from({ length: 520 }, (_, index) => entry(`s${index}`)));
    expect(takeCompletedUnreadHandoff(dir, 'owner-a', NOW)).toHaveLength(500);
  });

  it('runs only the latest registered writer', () => {
    const first = vi.fn();
    const second = vi.fn();
    const releaseFirst = registerCompletedUnreadHandoff(first);
    const releaseSecond = registerCompletedUnreadHandoff(second);
    releaseFirst();
    handOffCompletedUnread();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    releaseSecond();
    handOffCompletedUnread();
    expect(second).toHaveBeenCalledOnce();
  });

  describe('awaiting questions', () => {
    const question = (sessionId: string, until = NOW + 60 * 60_000) => ({ sessionId, until });

    it('writes a file that only holds awaiting questions and reads them back once', () => {
      const dir = userData();
      writeCompletedUnreadHandoff(dir, 'owner-a', [], [question('s1')]);
      expect(existsSync(handoffFile(dir))).toBe(true);
      expect(takeUnreadHandoff(dir, 'owner-a', NOW)).toEqual({ entries: [], awaitingQuestions: [question('s1')] });
      expect(takeUnreadHandoff(dir, 'owner-a', NOW)).toEqual({ entries: [], awaitingQuestions: [] });
    });

    it('keeps the unread format unchanged and both lists side by side', () => {
      const dir = userData();
      writeCompletedUnreadHandoff(dir, 'owner-a', [entry('s1')]);
      expect(JSON.parse(readFileSync(handoffFile(dir), 'utf8'))).toEqual({ version: 1, entries: [entry('s1')] });
      writeCompletedUnreadHandoff(dir, 'owner-a', [entry('s1')], [question('s2')]);
      expect(takeUnreadHandoff(dir, 'owner-a', NOW)).toEqual({ entries: [entry('s1')], awaitingQuestions: [question('s2')] });
    });

    it('reads an old file without questions, and drops questions that ended, are invalid or reach past a day', () => {
      const old = userData();
      writeRaw(old, JSON.stringify({ version: 1, entries: [entry('s1')] }));
      expect(takeUnreadHandoff(old, 'owner-a', NOW)).toEqual({ entries: [entry('s1')], awaitingQuestions: [] });
      const dir = userData();
      writeRaw(dir, JSON.stringify({ version: 1, entries: [], awaitingQuestions: [
        question('ended', NOW), question('far', NOW + DAY + 1), { sessionId: '', until: NOW + 1 }, { sessionId: 'x', until: 'soon' }, question('ok'),
      ] }));
      expect(takeUnreadHandoff(dir, 'owner-a', NOW).awaitingQuestions).toEqual([question('ok')]);
      const broken = userData();
      writeRaw(broken, '{"version":1,"entries":[],"awaitingQuestions":[');
      expect(takeUnreadHandoff(broken, 'owner-a', NOW)).toEqual({ entries: [], awaitingQuestions: [] });
      expect(existsSync(handoffFile(broken))).toBe(false);
    });

    it('keeps each account separate', () => {
      const dir = userData();
      writeCompletedUnreadHandoff(dir, 'owner-a', [], [question('s1')]);
      expect(takeUnreadHandoff(dir, 'owner-b', NOW).awaitingQuestions).toEqual([]);
      expect(takeUnreadHandoff(dir, 'owner-a', NOW).awaitingQuestions).toEqual([question('s1')]);
    });

    it('collects pending questions per session, skipping one that cannot be read and keeping tasks run elsewhere', () => {
      const session = (id: string, over: Record<string, unknown> = {}, questions: unknown[] = [{ status: 'pending', request_id: `q-${id}` }]) => ({
        id, agentKind: 'codex', getStatus: () => 'active', manageAsyncUserQuestions: () => ({ questions }), ...over,
      });
      expect(collectPendingAsyncQuestions([
        session('closing', { manageAsyncUserQuestions: () => { throw new Error('No active question session'); } }),
        session('stopped', { getStatus: () => 'closed' }),
        session('answered', {}, [{ status: 'answer_in_flight' }]),
        session('local'),
        session('remote-host', { remoteHostId: 'host-1' }),
        session('remote-device', { agentDeviceId: 'device-1' }),
      ] as unknown as Parameters<typeof collectPendingAsyncQuestions>[0], () => 120)).toEqual([
        { sessionId: 'local', minutes: 120, questions: [] },
        { sessionId: 'remote-host', minutes: 0, questions: [] },
        { sessionId: 'remote-device', minutes: 0, questions: [] },
      ]);
    });

    it('records the exact card of every pending question it can identify, without the question text', () => {
      const session = (id: string, questions: unknown[]) => ({
        id, agentKind: 'codex', getStatus: () => 'active', manageAsyncUserQuestions: () => ({ questions }),
      });
      const persisted = new Map([['s1:q1', 'card-1'], ['s1:q2', 'card-2']]);
      expect(collectPendingAsyncQuestions([
        session('s1', [
          { status: 'pending', request_id: 'q1', question: 'Which week?' },
          { status: 'answer_in_flight', request_id: 'q3' },
          { status: 'pending', request_id: 'q2' },
          { status: 'pending', request_id: 'unpersisted' },
        ]),
      ] as unknown as Parameters<typeof collectPendingAsyncQuestions>[0], () => 120, (sessionId, requestId) => persisted.get(`${sessionId}:${requestId}`)))
        .toEqual([{ sessionId: 's1', minutes: 120, questions: [{ clientId: 'card-1', requestId: 'q1' }, { clientId: 'card-2', requestId: 'q2' }] }]);
    });

    it('writes card ids with their original deadlines and drops malformed or ended cards on read', () => {
      const dir = userData();
      const cards = [
        { clientId: 'card-1', requestId: 'q1', until: NOW + 60_000 },
        { clientId: 'card-2', requestId: 'q2', until: NOW + 120_000 },
      ];
      writeCompletedUnreadHandoff(dir, 'owner-a', [], [{ sessionId: 's1', until: NOW + 120_000, questions: cards }]);
      expect(readFileSync(handoffFile(dir), 'utf8')).not.toContain('Which week?');
      expect(takeUnreadHandoff(dir, 'owner-a', NOW).awaitingQuestions).toEqual([{ sessionId: 's1', until: NOW + 120_000, questions: cards }]);
      writeRaw(dir, JSON.stringify({ version: 1, entries: [], awaitingQuestions: [{ sessionId: 's1', until: NOW + 120_000, questions: [
        cards[0], { clientId: 'card-ended', requestId: 'q3', until: NOW }, { clientId: '', requestId: 'q4', until: NOW + 1 },
        { clientId: 'card-5', requestId: 'q5', until: 'later' }, { clientId: 'card-far', requestId: 'q6', until: NOW + DAY + 1 }, null,
      ] }] }));
      expect(takeUnreadHandoff(dir, 'owner-a', NOW).awaitingQuestions).toEqual([{ sessionId: 's1', until: NOW + 120_000, questions: [cards[0]] }]);
    });
  });
});
