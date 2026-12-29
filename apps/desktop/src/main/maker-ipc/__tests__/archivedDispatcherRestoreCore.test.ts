import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  prepareDispatcherReply,
  type DispatcherReplyPorts,
  type DispatcherReplyRequest,
} from '../archivedDispatcherRestoreCore.js';

const NOW = 5_000;
const ARCHIVED_AT = 4_000;

interface Message {
  in: string;
  from: string;
  at: number;
  origin?: Record<string, unknown>;
}

function setup(options: {
  status?: string;
  childCreatedBy?: Record<string, unknown> | null;
  messages?: Message[];
  pending?: ReturnType<DispatcherReplyPorts['pendingQuietArchive']>;
  restore?: DispatcherReplyPorts['restoreArchived'];
} = {}) {
  const sqlite = new Database(':memory:');
  onTestFinished(() => { sqlite.close(); });
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, created_by_session TEXT);
    CREATE TABLE messages (session_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER);
  `);
  const createdBy = options.childCreatedBy;
  sqlite.prepare('INSERT INTO sessions VALUES (?, ?)').run('dispatcher', null);
  sqlite.prepare('INSERT INTO sessions VALUES (?, ?)').run('child', createdBy ? JSON.stringify(createdBy) : null);
  for (const message of options.messages ?? []) {
    sqlite.prepare("INSERT INTO messages VALUES (?, 'user', ?, ?)").run(message.in, JSON.stringify({
      origin: { kind: 'session', senderSessionId: message.from, ...message.origin },
    }), message.at);
  }
  const restoreArchived = vi.fn(options.restore ?? (async () => undefined));
  const onRestoreFailed = vi.fn();
  const ports: DispatcherReplyPorts = {
    db: () => ({
      queryOne: async <T>(sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...params) as T | undefined,
    }),
    readTarget: async () => ({ status: options.status ?? 'archived', archivedAt: ARCHIVED_AT }),
    pendingQuietArchive: () => options.pending,
    restoreArchived,
    onRestoreFailed,
    now: () => NOW,
  };
  const prepare = (request: Partial<DispatcherReplyRequest> = {}) => prepareDispatcherReply({
    senderSessionId: 'child', targetSessionId: 'dispatcher', answersCurrentDispatch: false, senderVerified: true, ...request,
  }, ports);
  return { prepare, restoreArchived, onRestoreFailed };
}

const createdByDispatcher = { kind: 'session', sessionId: 'dispatcher' };
const restoredReply = {
  restored: true,
  quietArchive: { startedAtMs: NOW, createdForSilentDispatch: false, priorArchivedAt: ARCHIVED_AT },
};

describe('prepareDispatcherReply', () => {
  it.each([
    ['the current turn answers its dispatch', {}, { answersCurrentDispatch: true, senderVerified: false }],
    ['it created the sender', { childCreatedBy: createdByDispatcher }, {}],
    ['it handed the sender work before the sender ever wrote to it', {
      messages: [{ in: 'child', from: 'dispatcher', at: 10 }, { in: 'dispatcher', from: 'child', at: 20 }],
    }, {}],
  ] as const)('restores an archived dispatcher when %s', async (_label, options, request) => {
    const s = setup(options as Parameters<typeof setup>[0]);
    expect(await s.prepare(request)).toEqual(restoredReply);
    expect(s.restoreArchived).toHaveBeenCalledExactlyOnceWith('dispatcher');
  });

  it.each([
    ['an unrelated task', {}, {}],
    ['an unverified sender', { childCreatedBy: createdByDispatcher }, { senderVerified: false }],
    ['a missing sender', { childCreatedBy: createdByDispatcher }, { senderSessionId: undefined }],
    ['a task created by a same-id task on another computer', {
      childCreatedBy: { ...createdByDispatcher, deviceId: 'other-computer' },
    }, {}],
    ['the dispatcher itself, writing back to a child that only replied', {
      messages: [{ in: 'dispatcher', from: 'child', at: 10 }, { in: 'child', from: 'dispatcher', at: 20 }],
    }, {}],
    ['a task that only received a receipt', {
      messages: [{ in: 'child', from: 'dispatcher', at: 10, origin: { dispatchReceipt: { status: 'done' } } }],
    }, {}],
  ] as const)('leaves the archive alone for %s', async (_label, options, request) => {
    const s = setup(options as Parameters<typeof setup>[0]);
    expect(await s.prepare(request)).toBeNull();
    expect(s.restoreArchived).not.toHaveBeenCalled();
  });

  it.each(['active', 'deleted'])('does nothing for a target that is %s', async status => {
    const s = setup({ status });
    expect(await s.prepare({ answersCurrentDispatch: true })).toBeNull();
    expect(s.restoreArchived).not.toHaveBeenCalled();
  });

  it('keeps later replies quiet while the restored dispatcher is still due to be archived again', async () => {
    const pending = { startedAtMs: 4_500, createdForSilentDispatch: false, priorArchivedAt: ARCHIVED_AT };
    const s = setup({ status: 'active', childCreatedBy: createdByDispatcher, pending });
    expect(await s.prepare()).toEqual({ restored: false, quietArchive: pending });
    expect(s.restoreArchived).not.toHaveBeenCalled();
    const stranger = setup({ status: 'active', pending });
    expect(await stranger.prepare()).toBeNull();
  });

  it('reports a refused restore and lets the normal archived check answer', async () => {
    const refusal = new Error('Restore the managed task before continuing');
    const s = setup({ childCreatedBy: createdByDispatcher, restore: async () => { throw refusal; } });
    expect(await s.prepare()).toBeNull();
    expect(s.onRestoreFailed).toHaveBeenCalledExactlyOnceWith(refusal);
  });
});
