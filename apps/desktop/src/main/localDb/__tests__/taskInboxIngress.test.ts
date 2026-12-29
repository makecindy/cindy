import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { makeTaskDispatch } from '@cindy/slack-hook-protocol';
import { hookInboxTicket, readHookInput, reconcileClaimedHookInput, recoverUnstartedHookInput, serializeHookInput } from '../../hook-control/inbox.js';
import { loadAllQueueSnapshotPayloads, readInputDeliveryReceipts } from '../agentInputQueueSnapshots.js';
import { createDurableImInbox, durableImBinding } from '../../im/shared/durableImInbox.js';
import type { IMMessageEvent, TextChannelIM } from '@cindy/im';
import { isKnownImQuestionQuote } from '../../im/shared/questionPresentation.js';
import { prepareImInputReceipt } from '../../im/shared/inputReceipt.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBackgroundResultInbox, mergeBackgroundResultsWithUserInput, type BackgroundResultBatch, type BackgroundResultPorts,
} from '../../maker-ipc/backgroundResultInboxCore.js';
import { notifyTaskInboxAvailability } from '../../maker-ipc/task-event-inbox.js';
import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import { EXECUTION_TERMINAL_EVENT_TYPE, getTaskInboxIngress, WAIT_WAKE_SOURCE, type InboxExecutionTerminalOutcome, type InboxWaitCondition } from '../taskInboxIngress.js';

const migration = readFileSync(new URL('../../../../drizzle/0186_task_inbox_ingress.sql', import.meta.url), 'utf8');
function connect(file: string, initialize = false) {
  const sqlite = new Database(file);
  if (initialize) {
    sqlite.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER); CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);');
    sqlite.exec(migration);
    sqlite.exec('CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));');
  }
  const db = {
    drizzle: drizzle(sqlite),
    query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...params),
    exec: async (sql: string, params: unknown[] = [], preSend?: () => void) => {
      preSend?.();
      return sqlite.prepare(sql).run(...params);
    },
  } as unknown as DbClient;
  setCurrentDbClient(db, 'test-account');
  return { sqlite, close() { clearCurrentDbClient(db); sqlite.close(); } };
}

it('revalidates persisted IM authority using the transport host credential revisions', () => {
  let revision: string | undefined = 'first';
  const readRevision = vi.fn((key: string) => key === 'telegram-bot-token' ? revision : 'owner-revision');
  const im = {
    getStatus: () => ({ kind: 'connected', appId: 'bot' }),
    getOwnerUserId: () => 'owner',
    installInboundAdmission: vi.fn(),
    inboxSecretRevision: readRevision,
  } as unknown as TextChannelIM;
  const binding = durableImBinding(im, 'telegram', 'telegram')!;
  const original = binding();
  expect(original).toMatchObject({ contextId: 'bot', ownerId: 'owner' });
  expect(readRevision.mock.calls).toEqual([['telegram-bot-token'], ['telegram-owner-user-id']]);
  expect(binding()).toEqual(original);
  revision = 'replacement';
  expect(binding()?.authority).not.toBe(original?.authority);
  revision = 'missing';
  expect(binding()).toBeUndefined();
  revision = undefined;
  expect(binding()).toBeUndefined();
});

it('upgrades existing queue snapshots without breaking the deleted-task cleanup trigger', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER, title TEXT, summary TEXT,
        list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER, codex_plan_json TEXT, sdk_session_id TEXT);
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE messages (id TEXT, session_id TEXT);
      CREATE TABLE embedding_jobs (source TEXT, source_id TEXT);
      CREATE TABLE deleted_chat_vector_rows (rowid INTEGER);
      CREATE TABLE auto_review_projections (session_id TEXT, lead_id TEXT);
      CREATE TABLE mcp_app_view_states (session_id TEXT);
      CREATE TABLE subagent_runs (session_id TEXT);
      CREATE TABLE session_goals (session_id TEXT);
      CREATE TRIGGER sessions_purge_deleted_history AFTER UPDATE OF status ON sessions WHEN NEW.status = 'deleted'
      BEGIN DELETE FROM agent_input_queue_snapshots WHERE session_id = NEW.id; END;
      INSERT INTO sessions(id, status, title) VALUES ('task', 'active', 'original');
      INSERT INTO agent_input_queue_snapshots(session_id, payload, updated_at) VALUES ('task', '[]', 1);
    `);
    db.exec(migration);
    db.exec(`INSERT INTO task_inbox_waits(session_id,wait_id,executor_id,event_type,state,created_at)
      VALUES ('task','wait','executor','done','waiting',1);
      INSERT INTO task_inbox_observations(session_id,wait_id,event_id,executor_id,event_type,result,received_at)
      VALUES ('task','wait','event','executor','done','private result',2);`);
    expect(db.prepare("SELECT payload FROM agent_input_queue_snapshots WHERE session_id = 'task'").pluck().get()).toBe('[]');
    db.exec(`
      INSERT INTO agent_input_queue_snapshots(source, message_id, authority, phase, payload, updated_at, target_session_id, target_client_id)
      VALUES ('im:telegram', 'received', 'grant', 'claimed', '[{"type":"task-inbox-ingress","value":"secret"}]', 2, 'task', 'input');
      UPDATE sessions SET status = 'deleted' WHERE id = 'task';
    `);
    expect(db.prepare("SELECT payload FROM agent_input_queue_snapshots WHERE session_id = 'task'").get()).toBeUndefined();
    expect(() => db.prepare("INSERT INTO agent_input_queue_snapshots(session_id, payload, updated_at) VALUES ('task', 'secret', 3)").run()).toThrow('Cannot write history to a deleted task');
    expect(db.prepare("SELECT phase, payload FROM agent_input_queue_snapshots WHERE source = 'im:telegram'").get()).toEqual({ phase: 'settled', payload: '[]' });
    expect(db.prepare("SELECT * FROM agent_input_queue_snapshots WHERE source = 'task-inbox:wait'").all()).toEqual([]);
    expect(db.prepare('SELECT * FROM task_inbox_waits').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM task_inbox_observations').all()).toEqual([]);
  } finally { db.close(); }
});

describe('conditional task inbox wakes', () => {
  const condition: InboxWaitCondition = {
    sessionId: 'task', waitId: 'wait', clearedAt: null, executorId: 'executor', eventType: 'completed',
  };
  const observation = { ...condition, eventId: 'event', result: 'result' };

  it('matches all correlation fields without blocking ordinary input or waking on unrelated observations', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active'),('other','active')");
      const inbox = getTaskInboxIngress();
      expect(await inbox.declareWait(condition)).toMatchObject({ state: 'waiting', matchedEventId: null });
      const ordinary = await inbox.retain('im:telegram', 'user', 'binding', 'user input');
      const independent = await inbox.retain('independent-event', 'subscription', 'task', 'update');
      for (const patch of [{ executorId: 'other' }, { eventType: 'progress' }, { waitId: 'other' }, { sessionId: 'other' }]) {
        await inbox.recordWaitObservation({ ...observation, ...patch, eventId: JSON.stringify(patch) });
      }
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(await inbox.pending(ordinary.source)).toEqual([ordinary]);
      expect(await inbox.pending(independent.source)).toEqual([independent]);
      await inbox.recordWaitObservation(observation);
      const [wake] = await inbox.pendingWaitWakes();
      expect(wake.observation).toEqual({ ...condition, eventId: observation.eventId });
      expect(await inbox.readWaitObservation(wake.observation, wake.observation.eventId)).toEqual(observation);
      expect(JSON.parse(wake.row.payload)).toEqual({ ...condition, eventId: observation.eventId });
      expect(await inbox.readWait(condition)).toMatchObject({ state: 'matched', matchedEventId: 'event' });
      await inbox.recordWaitObservation(observation);
      await inbox.recordWaitObservation({ ...observation, eventId: 'late', result: 'late result' });
      expect(await inbox.pendingWaitWakes()).toEqual([wake]);
      expect((await inbox.readWaitObservations(condition)).map(event => event.eventId)).toEqual([
        JSON.stringify({ executorId: 'other' }), JSON.stringify({ eventType: 'progress' }), 'event', 'late',
      ]);
      await expect(inbox.declareWait({ ...condition, executorId: 'different' })).rejects.toThrow('already bound');
      await expect(inbox.recordWaitObservation({ ...observation, result: 'different' })).rejects.toThrow('already bound');
    } finally { db.close(); }
  });

  it('recovers an early event, pending wake and claimed wake across restarts; normal queue admission settles it once', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'task-inbox-wait-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await getTaskInboxIngress().recordWaitObservation(observation);
      expect(await getTaskInboxIngress().pendingWaitWakes()).toEqual([]);
      db.close(); db = connect(file);
      let inbox = getTaskInboxIngress();
      expect(await inbox.declareWait(condition)).toMatchObject({ state: 'matched', matchedEventId: 'event' });
      const [wake] = await inbox.pendingWaitWakes();
      db.close(); db = connect(file);
      inbox = getTaskInboxIngress();
      expect(await inbox.pendingWaitWakes()).toEqual([wake]);
      expect(await Promise.all([inbox.claim(wake.row, () => {}, wake.row.payload, wake.target),
        inbox.claim(wake.row, () => {}, wake.row.payload, wake.target)])).toEqual([true, false]);
      db.close(); db = connect(file);
      inbox = getTaskInboxIngress();
      const [claimed] = await inbox.pendingWaitWakes(wake.row.messageId);
      expect(claimed.target).toEqual(wake.target);
      expect(claimed.row.phase).toBe('claimed');
      expect(await inbox.settleIfDelivered(claimed.row, claimed.target, () => {})).toBe(false);
      const queued = { clientId: wake.target.clientId, text: 'resume', persistedContent: 'resume', chatMessage: {}, createOpts: { agentKind: 'pi' } };
      db.sqlite.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?, ?, 1)').run('task', JSON.stringify([queued]));
      expect(await inbox.read(WAIT_WAKE_SOURCE, wake.row.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      db.close(); db = connect(file);
      inbox = getTaskInboxIngress();
      await inbox.declareWait(condition);
      await inbox.recordWaitObservation(observation);
      await inbox.recordWaitObservation({ ...observation, eventId: 'late', result: 'later' });
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(await inbox.readWaitObservations(condition)).toEqual([observation, { ...observation, eventId: 'late', result: 'later' }]);
      expect(await inbox.read(WAIT_WAKE_SOURCE, wake.row.messageId)).toMatchObject({ phase: 'settled' });
    } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it.each([false, true])('rolls back both event matching and wake admission on write failure (early=%s)', async early => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      if (early) await inbox.recordWaitObservation(observation);
      else await inbox.declareWait(condition);
      db.sqlite.exec("CREATE TRIGGER fail_wait_wake BEFORE INSERT ON agent_input_queue_snapshots WHEN NEW.source = 'task-inbox:wait' BEGIN SELECT RAISE(ABORT,'wake failure'); END");
      await expect(early ? inbox.declareWait(condition) : inbox.recordWaitObservation(observation)).rejects.toThrow('wake failure');
      expect(await inbox.readWait(condition)).toEqual(early ? undefined : expect.objectContaining({ state: 'waiting' }));
      expect(await inbox.readWaitObservations(condition)).toEqual(early ? [observation] : []);
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      db.sqlite.exec('DROP TRIGGER fail_wait_wake');
      if (early) await inbox.declareWait(condition);
      else await inbox.recordWaitObservation(observation);
      expect(await inbox.pendingWaitWakes()).toHaveLength(1);
    } finally { db.close(); }
  });

  it('offers a matched wait for the existing archived-task wake policy and uses a bounded delivery ID', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','archived')");
      const waitId = 'long-wait-'.repeat(100);
      db.sqlite.prepare(`INSERT INTO task_inbox_waits(session_id,wait_id,executor_id,event_type,state,created_at)
        VALUES ('task',?,'executor','completed','waiting',1)`).run(waitId);
      const inbox = getTaskInboxIngress();
      await inbox.recordWaitObservation({ ...observation, waitId });
      const [wake] = await inbox.pendingWaitWakes();
      expect(wake.observation.waitId).toBe(waitId);
      expect(wake.target.clientId.length).toBeLessThanOrEqual(256);
      expect(await inbox.pendingWaitWakes(wake.row.messageId)).toEqual([wake]);
    } finally { db.close(); }
  });

  it('invalidates cancelled and cleared waits without reviving them or losing late results before clear', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      await inbox.declareWait(condition);
      await inbox.recordWaitObservation(observation);
      const [wake] = await inbox.pendingWaitWakes();
      await inbox.claim(wake.row, () => {}, wake.row.payload, wake.target);
      expect(await inbox.cancelWait(condition)).toBe(true);
      await inbox.recordWaitObservation({ ...observation, eventId: 'late' });
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(await inbox.readWaitObservations(condition)).toHaveLength(2);
      expect(await inbox.declareWait(condition)).toMatchObject({ state: 'cancelled' });
      const next = { ...condition, waitId: 'next' };
      await inbox.declareWait(next);
      await inbox.recordWaitObservation({ ...observation, waitId: 'next' });
      expect(await inbox.pendingWaitWakes()).toHaveLength(1);
      db.sqlite.exec("UPDATE sessions SET cleared_at = 10 WHERE id = 'task'");
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(await inbox.readWaitObservations(condition)).toEqual([]);
      expect(await inbox.recordWaitObservation({ ...observation, eventId: 'stale' })).toBeUndefined();
      expect(await inbox.declareWait({ ...condition, waitId: 'stale' })).toBeUndefined();
      const fresh = { ...condition, clearedAt: 10, waitId: 'fresh' };
      await inbox.declareWait(fresh);
      await inbox.recordWaitObservation({ ...fresh, eventId: 'event', result: 'fresh' });
      expect(await inbox.pendingWaitWakes()).toHaveLength(1);
      db.sqlite.exec("DELETE FROM sessions WHERE id = 'task'");
      expect(await inbox.pending(WAIT_WAKE_SOURCE, true)).toEqual([]);
      expect(db.sqlite.prepare('SELECT * FROM task_inbox_waits').all()).toEqual([]);
      expect(db.sqlite.prepare('SELECT * FROM task_inbox_observations').all()).toEqual([]);
    } finally { db.close(); }
  });
});

describe('execution terminal waits', () => {
  const condition = { sessionId: 'task', waitId: 'execution-result', clearedAt: null, executorId: 'build' };
  const outcomes: InboxExecutionTerminalOutcome[] = ['completed', 'failed', 'timeout', 'cancelled', 'abnormal-exit', 'observation-lost'];

  it.each(outcomes)('wakes a result waiter on %s, not just successful completion', async outcome => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      expect(await inbox.declareExecutionWait(condition)).toMatchObject({ eventType: EXECUTION_TERMINAL_EVENT_TYPE, state: 'waiting' });
      await inbox.recordWaitObservation({ ...condition, eventType: 'running', eventId: 'progress', result: 'running' });
      expect(await inbox.pendingWaitWakes()).toEqual([]);

      const terminal = { ...condition, eventId: 'exit', outcome, result: `build ended: ${outcome}` };
      expect(await inbox.recordExecutionTerminal(terminal)).toEqual(terminal);
      const [wake] = await inbox.pendingWaitWakes();
      expect(wake.observation).toMatchObject({ ...condition, eventType: EXECUTION_TERMINAL_EVENT_TYPE, eventId: terminal.eventId });
      expect(await inbox.readExecutionTerminal(wake.observation, wake.observation.eventId)).toEqual(terminal);
      await inbox.recordExecutionTerminal(terminal);
      const later = { ...terminal, eventId: 'later', result: 'late diagnostics' };
      await inbox.recordExecutionTerminal(later);
      expect(await inbox.pendingWaitWakes()).toEqual([wake]);
      expect(await inbox.readExecutionTerminal(condition, later.eventId)).toEqual(later);
      expect(await inbox.readExecutionTerminal(condition, 'progress')).toBeUndefined();
    } finally { db.close(); }
  });

  it.each(['timeout', 'abnormal-exit', 'observation-lost'] as const)('recovers early %s across restart and hands it to the existing queue once', async outcome => {
    const folder = mkdtempSync(path.join(tmpdir(), 'task-inbox-terminal-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const terminal = { ...condition, eventId: 'exit', outcome, result: 'terminated before a result could be returned' };
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await getTaskInboxIngress().recordExecutionTerminal(terminal);
      expect(await getTaskInboxIngress().pendingWaitWakes()).toEqual([]);
      db.close(); db = connect(file);
      let inbox = getTaskInboxIngress();
      expect(await inbox.declareExecutionWait(condition)).toMatchObject({ state: 'matched', matchedEventId: terminal.eventId });
      const [wake] = await inbox.pendingWaitWakes();
      expect(await inbox.claim(wake.row, () => {}, wake.row.payload, wake.target)).toBe(true);
      db.close(); db = connect(file);
      inbox = getTaskInboxIngress();
      const [claimed] = await inbox.pendingWaitWakes();
      expect(claimed.target).toEqual(wake.target);
      expect(claimed.row.phase).toBe('claimed');
      expect(await inbox.readExecutionTerminal(claimed.observation, claimed.observation.eventId)).toEqual(terminal);
      const queued = { clientId: claimed.target.clientId, text: terminal.result, persistedContent: terminal.result,
        chatMessage: {}, createOpts: { agentKind: 'pi' } };
      db.sqlite.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?, ?, 1)').run('task', JSON.stringify([queued]));
      expect(await inbox.read(WAIT_WAKE_SOURCE, wake.row.messageId)).toMatchObject({ phase: 'settled' });
      await inbox.recordExecutionTerminal(terminal);
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(await inbox.readExecutionTerminal(condition, terminal.eventId)).toEqual(terminal);
    } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it('rejects nonterminal or malformed terminal facts without settling the wait', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      await inbox.declareExecutionWait(condition);
      for (const result of ['not JSON', '{"outcome":"running","result":"running"}', '{"outcome":"timeout"}']) {
        await expect(inbox.recordWaitObservation({ ...condition, eventType: EXECUTION_TERMINAL_EVENT_TYPE,
          eventId: 'exit', result })).rejects.toThrow('Invalid execution terminal result');
      }
      expect(await inbox.readWait(condition)).toMatchObject({ state: 'waiting' });
      expect(await inbox.readWaitObservations(condition)).toEqual([]);
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      await inbox.recordExecutionTerminal({ ...condition, eventId: 'exit', outcome: 'abnormal-exit', result: '' });
      expect(await inbox.pendingWaitWakes()).toHaveLength(1);
    } finally { db.close(); }
  });
});

describe('background result delivery', () => {
  const result = (runId: string) => ({
    sessionId: 'task', clearedAt: null, runId, delivery: 'wake', outcome: 'completed', result: `output-${runId}`,
  } as const);
  function start(sqlite: Database.Database, overrides: Partial<BackgroundResultPorts> = {}) {
    const persist = (sessionId: string, item: object) => {
      sqlite.prepare(`INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?, ?, 1)
        ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload`).run(sessionId, JSON.stringify([item]));
    };
    const save = (batch: BackgroundResultBatch) => {
      batch.assertDispatchCurrent();
      persist(batch.sessionId, { clientId: batch.clientId, mergedDeliveryClientIds: batch.mergedDeliveryClientIds,
        durableDelivery: batch.durableDelivery, text: batch.resultText, persistedContent: batch.resultText,
        chatMessage: {}, createOpts: { agentKind: 'pi' } });
    };
    const wake = vi.fn(async (batch: BackgroundResultBatch) => save(batch));
    const user = vi.fn(async (batch: BackgroundResultBatch) => {
      const joined = mergeBackgroundResultsWithUserInput({
        clientId: 'user-1', mergedDeliveryClientIds: ['earlier'],
        message: { type: 'user', content: [{ type: 'text', text: 'continue' }, { type: 'image', url: 'original' }] },
      }, batch);
      persist(batch.sessionId, { ...joined, text: 'continue', persistedContent: 'continue',
        chatMessage: { content: 'continue' }, createOpts: { agentKind: 'pi' } });
    });
    const inbox = createBackgroundResultInbox({
      captureBoundary: () => () => {}, state: () => 'idle', wake, attachToUserInput: user, ...overrides,
    });
    return { inbox, user, wake, save };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('suppresses inline replays, groups ready results once and admits every ID in one snapshot', async () => {
    const db = connect(':memory:', true);
    const { inbox, wake } = start(db.sqlite);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await inbox.record({ ...result('fast'), delivery: 'inline' });
      await inbox.record(result('fast'));
      await inbox.record(result('direct'));
      await inbox.record({ ...result('direct'), delivery: 'inline' });
      await inbox.record(result('direct'));
      await inbox.record({ ...result('passive'), delivery: 'next-input' });
      await vi.advanceTimersByTimeAsync(500);
      expect(wake).not.toHaveBeenCalled();
      await Promise.all([inbox.record(result('A')), inbox.record(result('A')),
        inbox.record({ ...result('B'), outcome: 'timeout' })]);
      await vi.advanceTimersByTimeAsync(100);
      expect(wake).toHaveBeenCalledTimes(1);
      const batch = wake.mock.calls[0]![0];
      const ids = [batch.clientId, ...batch.mergedDeliveryClientIds].sort();
      expect(ids).toEqual(['bgcmd:A', 'bgcmd:B', 'bgcmd:passive']);
      expect(batch.resultText).toContain('timeout');
      expect(batch.resultText.match(/output-A/g)).toHaveLength(1);
      expect(batch.resultText).not.toContain('output-fast');
      expect(await readInputDeliveryReceipts('task', ids)).toEqual(ids.map(clientId => ({ clientId, state: 'pending' })));
      db.sqlite.exec("DELETE FROM agent_input_queue_snapshots WHERE session_id = 'task'");
      await inbox.record({ ...result('B'), outcome: 'timeout' });
      await expect(inbox.record(result('B'))).rejects.toThrow('Background result ID already bound');
      await expect(inbox.record({ ...result('A'), result: 'changed' })).rejects.toThrow('Background result ID already bound');
      await inbox.restore();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toEqual([]);
    } finally { inbox.close(); db.close(); }
  });

  it('gives results that need a wake priority over passive results when the batch fills up', async () => {
    const db = connect(':memory:', true);
    let state: ReturnType<BackgroundResultPorts['state']> = 'idle';
    const { inbox, wake, user } = start(db.sqlite, { state: () => state });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await inbox.record(result('A'));
      for (let i = 0; i < 8; i++) await inbox.record({ ...result(String(i)), delivery: 'next-input' });
      await inbox.record(result('B'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wake).toHaveBeenCalledTimes(1);
      const batch = wake.mock.calls[0]![0];
      expect(batch.clientId).toBe('bgcmd:A');
      expect(batch.mergedDeliveryClientIds).toHaveLength(7);
      expect(batch.mergedDeliveryClientIds).toContain('bgcmd:B');
      state = { userClientId: 'user-1' };
      await inbox.flushAvailable('task');
      expect(user.mock.calls[0]![0].mergedDeliveryClientIds).toEqual(['bgcmd:6', 'bgcmd:7']);
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toEqual([]);
    } finally { inbox.close(); db.close(); }
  });

  it('does not use previously admitted IDs as a reason to wake for passive results', async () => {
    const db = connect(':memory:', true);
    const { inbox, wake } = start(db.sqlite);
    try {
      db.sqlite.exec(`INSERT INTO sessions(id,status) VALUES ('task','active');
        INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES ('prior','task','bgcmd:A','user',1);
        INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES
          ('task','[{"clientId":"user-1","mergedDeliveryClientIds":["bgcmd:B"],"text":"go","persistedContent":"go","chatMessage":{},"createOpts":{"agentKind":"pi"}}]',1)`);
      await inbox.record(result('A'));
      await inbox.record(result('B'));
      await inbox.record({ ...result('C'), delivery: 'next-input' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wake).not.toHaveBeenCalled();
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toMatchObject([
        { target: { clientId: 'bgcmd:C' }, mayWake: false },
      ]);
    } finally { inbox.close(); db.close(); }
  });

  it('keeps early and late facts, wakes only the selected executor and leaves unrelated subscriptions alone', async () => {
    const db = connect(':memory:', true);
    const { inbox, wake } = start(db.sqlite);
    const scope = { sessionId: 'task', clearedAt: null, waitId: 'only-A' };
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const store = getTaskInboxIngress();
      const other = { ...scope, waitId: 'subscription', executorId: 'B', eventType: 'changed' };
      await store.declareWait(other);
      await store.recordWaitObservation({ ...other, eventId: 'notice', result: 'update' });
      await inbox.record({ ...result('A'), delivery: 'wait', waitId: scope.waitId, outcome: 'abnormal-exit' });
      await vi.advanceTimersByTimeAsync(100);
      expect(wake).not.toHaveBeenCalled();
      await inbox.wait({ ...scope, executorId: 'A' });
      await vi.advanceTimersByTimeAsync(100);
      await inbox.record({ ...result('B'), delivery: 'wait', waitId: scope.waitId });
      await inbox.record(result('B'));
      await expect(inbox.record({ ...result('B'), delivery: 'wait', waitId: 'rebound' })).rejects.toThrow('Background result ID already bound');
      await vi.advanceTimersByTimeAsync(100);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(wake.mock.calls[0]![0]).toMatchObject({ clientId: 'bgcmd:A', mergedDeliveryClientIds: [] });
      expect(await store.readExecutionTerminal(scope, 'bgcmd:B')).toMatchObject({ result: 'output-B' });
      expect(await store.pendingWaitWakes()).toMatchObject([{ observation: other }]);
    } finally { inbox.close(); db.close(); }
  });

  it('retains work while busy and uses the queued user ID before the coalescing timer fires', async () => {
    const db = connect(':memory:', true);
    let state: ReturnType<BackgroundResultPorts['state']> = 'busy';
    const { inbox, user, wake } = start(db.sqlite, { state: () => state });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await inbox.record(result('A'));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(wake).not.toHaveBeenCalled();
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toMatchObject([{ row: { phase: 'pending' } }]);
      state = 'idle';
      notifyTaskInboxAvailability('task');
      await inbox.record(result('B'));
      state = { userClientId: 'user-1' };
      await inbox.flushAvailable('task');
      expect(wake).not.toHaveBeenCalled();
      expect(user).toHaveBeenCalledTimes(1);
      expect(user.mock.calls[0]![0]).toMatchObject({ clientId: 'user-1', mergedDeliveryClientIds: ['bgcmd:A', 'bgcmd:B'] });
      const snapshot = db.sqlite.prepare("SELECT payload FROM agent_input_queue_snapshots WHERE session_id = 'task'").pluck().get();
      expect(JSON.parse(String(snapshot))).toMatchObject([{
        clientId: 'user-1', persistedContent: 'continue', mergedDeliveryClientIds: ['earlier', 'bgcmd:A', 'bgcmd:B'],
        message: { content: [{ type: 'text', text: expect.stringMatching(/^continue[\s\S]*output-A[\s\S]*output-B/) },
          { type: 'image', url: 'original' }] },
      }]);
      const ids = ['user-1', 'earlier', 'bgcmd:A', 'bgcmd:B'];
      expect(await readInputDeliveryReceipts('task', ids)).toEqual(ids.map(clientId => ({ clientId, state: 'pending' })));
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toEqual([]);
    } finally { inbox.close(); db.close(); }
  });

  it('attaches to the next supported request without waking and requires durable proof', async () => {
    const db = connect(':memory:', true);
    const receipts = new Set<string>();
    let state: 'busy' | 'next-request' = 'busy';
    const attachToNextRequest = vi.fn(async (batch: BackgroundResultBatch) => {
      batch.assertDispatchCurrent();
      receipts.add(batch.clientId);
    });
    const { inbox, wake } = start(db.sqlite, {
      state: () => state, attachToNextRequest,
      readRequestReceipts: async (_, ids) => ids.map(clientId => ({ clientId, state: receipts.has(clientId) ? 'accepted' : 'unknown' })),
    });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await inbox.record(result('A'));
      await inbox.record(result('B'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(attachToNextRequest).not.toHaveBeenCalled();
      state = 'next-request';
      await inbox.flushAvailable('task');
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toMatchObject([{ target: { clientId: 'bgcmd:B' } }]);
      notifyTaskInboxAvailability('task');
      await vi.advanceTimersByTimeAsync(100);
      expect(attachToNextRequest.mock.calls.map(([batch]) => batch.clientId)).toEqual(['bgcmd:A', 'bgcmd:B']);
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toEqual([]);
      expect(wake).not.toHaveBeenCalled();
    } finally { inbox.close(); db.close(); }
  });

  it('abandons a standalone wake when a user message wins the admission race', async () => {
    const db = connect(':memory:', true);
    let state: ReturnType<BackgroundResultPorts['state']> = 'idle';
    const admitted = vi.fn();
    const { inbox, user } = start(db.sqlite, {
      state: () => state,
      wake: async batch => {
        state = { userClientId: 'user-1' };
        batch.assertDispatchCurrent();
        admitted();
      },
    });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await inbox.record(result('A'));
      await inbox.flushAvailable('task');
      expect(admitted).not.toHaveBeenCalled();
      await inbox.flushAvailable('task');
      expect(user).toHaveBeenCalledTimes(1);
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toEqual([]);
    } finally { inbox.close(); db.close(); }
  });

  it('does not revive cancelled or pre-clear results or batch across sessions', async () => {
    const db = connect(':memory:', true);
    const { inbox, wake } = start(db.sqlite);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active'),('other','active')");
      await inbox.record(result('A'));
      await inbox.record({ ...result('A'), sessionId: 'other' });
      db.sqlite.exec("UPDATE sessions SET cleared_at = 100 WHERE id = 'task'");
      expect(await inbox.record(result('A'))).toBeUndefined();
      const scope = { sessionId: 'task', clearedAt: 100, waitId: 'cancel' };
      await inbox.wait({ ...scope, executorId: 'B' });
      await inbox.record({ ...result('B'), ...scope, delivery: 'wait' });
      expect(await getTaskInboxIngress().cancelWait(scope)).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(wake.mock.calls[0]![0]).toMatchObject({ sessionId: 'other', clientId: 'bgcmd:A', mergedDeliveryClientIds: [] });
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toEqual([]);
    } finally { inbox.close(); db.close(); }
  });

  it.each([true, false])('resumes only missing receipts after a crash (fully persisted: %s)', async complete => {
    const folder = mkdtempSync(path.join(tmpdir(), 'background-receipts-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    let current = start(db.sqlite, { wake: async batch => {
      current.save(complete ? batch : { ...batch, mergedDeliveryClientIds: [] });
      throw new Error('lost response');
    } });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await current.inbox.record(result('A'));
      await current.inbox.record(result('B'));
      await vi.advanceTimersByTimeAsync(100);
      current.inbox.close();
      db.close();
      db = connect(file);
      expect(await getTaskInboxIngress().pendingBackgroundResults()).toMatchObject(complete ? [] : [
        { target: { clientId: 'bgcmd:B' }, row: { phase: 'claimed' } },
      ]);
      current = start(db.sqlite);
      await current.inbox.restore();
      await vi.advanceTimersByTimeAsync(100);
      expect(current.wake).toHaveBeenCalledTimes(complete ? 0 : 1);
      if (!complete) expect(current.wake.mock.calls[0]![0]).toMatchObject({ clientId: 'bgcmd:B', mergedDeliveryClientIds: [] });
      current.inbox.close();
      db.close();
      db = connect(file);
      current = start(db.sqlite);
      await current.inbox.restore();
      await vi.advanceTimersByTimeAsync(100);
      expect(current.wake).not.toHaveBeenCalled();
    } finally { current.inbox.close(); db.close(); rmSync(folder, { recursive: true, force: true }); }
  });
});

describe('persistent task inbox ingress', () => {
  it('cancels in-flight and queued inputs only in the selected lane across restart', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'durable-im-cancel-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const source = 'im:feishu';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const first: IMMessageEvent = { channelName: 'feishu', contextId: 'bot', chatId: 'chat', senderId: 'owner',
      messageId: 'first', text: 'first', attachments: [], unsupported: [] };
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const process = vi.fn(async (event: IMMessageEvent) => {
      if (event.messageId === 'first') await blocked;
      event.assertCurrent?.();
      event.delivery!.accept();
    });
    const create = () => createDurableImInbox({ source, channel: 'feishu', binding: () => binding, process, isInteractionReply: () => false });
    let inbox = create();
    try {
      expect(await inbox.admit(first)).toBe(true);
      await vi.waitFor(() => expect(process).toHaveBeenCalledTimes(1));
      expect(await inbox.admit({ ...first, messageId: 'second' })).toBe(true);
      expect(await inbox.admit({ ...first, messageId: 'other', scopeKey: 'feishu-topic:root:thread:chat', replyThread: { rootMessageId: 'root', threadId: 'thread', parentMessageId: 'parent' } })).toBe(true);
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'other']))).toMatchObject({ phase: 'settled' }));
      expect(await inbox.cancelPending(first)).toBe(2);
      release();
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'first']))).toMatchObject({ phase: 'settled' }));
      inbox.close(); db.close(); db = connect(file);
      process.mockClear(); inbox = create();
      await inbox.restore();
      expect(process).not.toHaveBeenCalled();
    } finally { release(); inbox.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('retries queued-input cancellation against payloads updated after the cancel snapshot', async () => {
    const db = connect(':memory:', true);
    const source = 'im:feishu';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const realInbox = getTaskInboxIngress();
    let staleSnapshot = false;
    const guardedInbox = new Proxy(realInbox, {
      get(target, property, receiver) {
        if (property === 'pending') {
          return async (rowSource: string, includeClaimed?: boolean) => {
            const rows = await target.pending(rowSource, includeClaimed);
            if (!staleSnapshot) return rows;
            staleSnapshot = false;
            return rows.map(row => {
              const stored = JSON.parse(row.payload) as Record<string, unknown>;
              if (!stored.queuedReactionId) return row;
              return { ...row, payload: JSON.stringify({ ...stored, queuedReactionId: undefined }) };
            });
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const first: IMMessageEvent = { channelName: 'feishu', contextId: 'bot', chatId: 'chat', senderId: 'owner',
      messageId: 'first', text: 'first', attachments: [], unsupported: [] };
    const notifyQueued = vi.fn(async (event: IMMessageEvent) => event.messageId === 'second' ? 'reaction-1' : null);
    const removeQueuedReaction = vi.fn(async () => {});
    const process = vi.fn(async (event: IMMessageEvent) => { event.delivery!.defer(); });
    const inbox = createDurableImInbox({ source, channel: 'feishu', binding: () => binding, process,
      inbox: () => guardedInbox, notifyQueued, removeQueuedReaction, isInteractionReply: () => false });
    try {
      expect(await inbox.admit(first)).toBe(true);
      expect(await inbox.admit({ ...first, messageId: 'second' })).toBe(true);
      await vi.waitFor(async () => {
        const row = await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'second']));
        expect(JSON.parse(row?.payload ?? '{}')).toMatchObject({ queuedNotified: true, queuedReactionId: 'reaction-1' });
      });
      staleSnapshot = true;
      expect(await inbox.cancelPending(first)).toBe(2);
      expect(staleSnapshot).toBe(false);
      expect(removeQueuedReaction).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'second' }), 'reaction-1');
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'first']))).toMatchObject({ phase: 'settled' }));
      expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'second']))).toMatchObject({ phase: 'settled', payload: '' });
    } finally { inbox.close(); db.close(); }
  });

  it('restores unbound messages without changing the legacy session snapshot', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'task-inbox-test-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task'); INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES ('task', '[{\"clientId\":\"old\"}]', 1);");
      const first = getTaskInboxIngress();
      const row = await first.retain('hook:channel', 'request', 'binding', '{"sessionId":null,"text":"hello"}');
      expect(row.phase).toBe('pending');
      expect(await first.retain('hook:channel', 'request', 'binding', 'different retry')).toEqual(row);
      db.close();
      db = connect(file);
      const restored = getTaskInboxIngress();
      expect(await restored.pending('hook:channel')).toEqual([row]);
      await expect(first.pending('hook:channel')).rejects.toThrow('owner changed');
      expect(db.sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get('task')).toEqual({ payload: '[{"clientId":"old"}]' });
      await expect(restored.retain('hook:channel', 'request', 'another-binding', 'different')).rejects.toThrow('authority changed');
      await expect(restored.claim(row, () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
      expect(await restored.pending('hook:channel')).toEqual([row]);
      expect(await Promise.all([restored.claim(row, () => {}), restored.claim(row, () => {})])).toEqual([true, false]);
      db.close();
      db = connect(file);
      const afterClaim = getTaskInboxIngress();
      expect(await afterClaim.pending('hook:channel')).toEqual([]);
      expect(await afterClaim.read(row.source, row.messageId)).toMatchObject({ phase: 'claimed', payload: row.payload });
      await afterClaim.settle(row.source, row.messageId, row.authority);
      expect(await afterClaim.retain(row.source, row.messageId, row.authority, row.payload)).toMatchObject({ phase: 'settled', payload: '' });
    } finally {
      db.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each(['soft', 'hard'])('clears pending IM content bound to a %s deleted task and rejects late content', async mode => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active'),('other','active')");
      db.sqlite.exec('CREATE TABLE deleted_chat_vector_rows(rowid INTEGER); CREATE TABLE embedding_jobs(source TEXT, source_id TEXT); CREATE TABLE auto_review_projections(session_id TEXT, lead_id TEXT); CREATE TABLE mcp_app_view_states(session_id TEXT); CREATE TABLE subagent_runs(session_id TEXT); CREATE TABLE session_goals(session_id TEXT)');
      for (const column of ['title TEXT', 'summary TEXT', 'list_preview TEXT', 'list_preview_role TEXT', 'list_message_count INTEGER', 'codex_plan_json TEXT', 'sdk_session_id TEXT']) db.sqlite.exec(`ALTER TABLE sessions ADD COLUMN ${column}`);
      const inbox = getTaskInboxIngress();
      const bound = await inbox.retain('im:discord', 'bound', 'binding', JSON.stringify({ sessionId: 'task', text: 'secret' }));
      const other = await inbox.retain('im:discord', 'other', 'binding', JSON.stringify({ sessionId: 'other', text: 'keep' }));
      const unbound = await inbox.retain('im:discord', 'unbound', 'binding', JSON.stringify({ text: 'keep' }));
      db.sqlite.exec(mode === 'soft' ? "UPDATE sessions SET status = 'deleted' WHERE id = 'task'" : "DELETE FROM sessions WHERE id = 'task'");
      expect(await inbox.read(bound.source, bound.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      expect(await inbox.read(other.source, other.messageId)).toEqual(other);
      expect(await inbox.read(unbound.source, unbound.messageId)).toEqual(unbound);
      expect(await inbox.retain('im:discord', 'late', 'binding', JSON.stringify({ sessionId: 'task', text: 'late' }))).toMatchObject({ phase: 'settled', payload: '' });
      await inbox.updatePayload(unbound, JSON.stringify({ sessionId: 'task', text: 'late update' }), () => {});
      expect(await inbox.read(unbound.source, unbound.messageId)).toMatchObject({ phase: 'settled', payload: '' });
    } finally { db.close(); }
  });

  it.each(['soft', 'hard'])('clears bound Hook input on %s delete and rejects late binding', async mode => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active'),('other','active')");
      db.sqlite.exec('CREATE TABLE deleted_chat_vector_rows(rowid INTEGER); CREATE TABLE embedding_jobs(source TEXT, source_id TEXT); CREATE TABLE auto_review_projections(session_id TEXT, lead_id TEXT); CREATE TABLE mcp_app_view_states(session_id TEXT); CREATE TABLE subagent_runs(session_id TEXT); CREATE TABLE session_goals(session_id TEXT)');
      for (const column of ['title TEXT', 'summary TEXT', 'list_preview TEXT', 'list_preview_role TEXT', 'list_message_count INTEGER', 'codex_plan_json TEXT', 'sdk_session_id TEXT']) db.sqlite.exec(`ALTER TABLE sessions ADD COLUMN ${column}`);
      const inbox = getTaskInboxIngress();
      const source = 'slack:account:telegram';
      const payload = (sessionId: string, isNew = false) => JSON.stringify({ target: { sessionId, isNew }, prompt: 'secret' });
      const bound = await inbox.retain(source, 'bound', 'binding', payload('task'));
      const other = await inbox.retain(source, 'other', 'binding', payload('other'));
      const unbound = await inbox.retain(source, 'unbound', 'binding', JSON.stringify({ prompt: 'secret' }));
      const future = await inbox.retain(source, 'future', 'binding', payload('not-created', true));
      const futureQueued = await inbox.retain(source, 'future-queued', 'binding', payload('not-created'));
      db.sqlite.exec(mode === 'soft' ? "UPDATE sessions SET status = 'deleted' WHERE id = 'task'" : "DELETE FROM sessions WHERE id = 'task'");
      expect(await inbox.read(source, 'bound')).toMatchObject({ phase: 'settled', payload: '' });
      expect(await inbox.claim(bound, () => {}, bound.payload, { sessionId: 'task', clientId: 'client' })).toBe(false);
      expect(await inbox.read(source, 'other')).toEqual(other);
      expect(await inbox.read(source, 'future')).toEqual(future);
      expect(await inbox.read(source, 'future-queued')).toEqual(futureQueued);
      expect(await inbox.retain(source, 'late', 'binding', payload('task'))).toMatchObject({ phase: 'settled', payload: '' });
      await inbox.updatePayload(unbound, payload('task'), () => {});
      expect(await inbox.read(source, 'unbound')).toMatchObject({ phase: 'settled', payload: '' });
    } finally { db.close(); }
  });

  it('invalidates bound inputs atomically at the task clear boundary', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active'),('other','active')");
      const inbox = getTaskInboxIngress();
      const im = await inbox.retain('im:discord', 'old', 'binding', JSON.stringify({ sessionId: 'task', text: 'secret' }));
      const imessage = await inbox.retain('imessage:connection', 'old', 'binding', JSON.stringify({ sessionId: 'task', clientId: 'client' }));
      const hook = await inbox.retain('slack:account:telegram', 'old', 'binding', JSON.stringify({ target: { sessionId: 'task', isNew: false }, prompt: 'secret' }));
      const other = await inbox.retain('im:discord', 'other', 'binding', JSON.stringify({ sessionId: 'other', text: 'keep' }));
      const unbound = await inbox.retain('im:discord', 'unbound', 'binding', JSON.stringify({ text: 'keep' }));
      db.sqlite.exec("UPDATE sessions SET cleared_at = 10 WHERE id = 'task'");
      for (const row of [im, imessage, hook]) {
        expect(await inbox.read(row.source, row.messageId)).toMatchObject({ phase: 'settled', payload: '' });
        expect(await inbox.claim(row, () => {}, row.payload, { sessionId: 'task', clientId: 'client' })).toBe(false);
      }
      expect(await inbox.read(other.source, other.messageId)).toEqual(other);
      expect(await inbox.read(unbound.source, unbound.messageId)).toEqual(unbound);
      expect(await inbox.retain('im:discord', 'new', 'binding', JSON.stringify({ sessionId: 'task', text: 'new' }))).toMatchObject({ phase: 'pending' });
    } finally { db.close(); }
  });

  it.each([false, true])('transfers claimed ingress ownership to an admitted task snapshot (update=%s)', async update => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task');");
      const inbox = getTaskInboxIngress();
      const first = await inbox.retain('hook:channel', 'first', 'binding', 'first body');
      const alias = await inbox.retain('hook:channel', 'alias', 'binding', 'alias body');
      const unrelated = await inbox.retain('hook:channel', 'unrelated', 'binding', 'unrelated body');
      await inbox.claim(first, () => {}, first.payload, { sessionId: 'task', clientId: 'first' });
      await inbox.claim(alias, () => {}, alias.payload, { sessionId: 'task', clientId: 'alias' });
      await inbox.claim(unrelated, () => {}, unrelated.payload, { sessionId: 'other', clientId: 'first' });
      const write = db.sqlite.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?, ?, 1) ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload');
      if (update) {
        write.run('task', '{');
        write.run('task', JSON.stringify([{ type: 'unsent-input', generation: 'g', item: 'invalid' }]));
        write.run('task', JSON.stringify([{ type: 'queue-attachment-receipts', clientId: 'first', receipts: [] }]));
        expect(await inbox.read(first.source, first.messageId)).toMatchObject({ phase: 'claimed' });
      }
      const item = { clientId: 'first', text: 'first body + alias body', persistedContent: 'combined', chatMessage: {}, createOpts: { agentKind: 'pi' }, mergedDeliveryClientIds: ['alias'] };
      const previous = db.sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get('task');
      db.sqlite.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE ON agent_input_queue_snapshots WHEN OLD.source IS NOT NULL BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
      expect(() => write.run('task', JSON.stringify([item]))).toThrow('receipt failure');
      expect(db.sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get('task')).toEqual(previous);
      expect(await inbox.read(first.source, first.messageId)).toMatchObject({ phase: 'claimed', payload: 'first body' });
      db.sqlite.exec('DROP TRIGGER fail_receipt');
      write.run('task', JSON.stringify([item]));
      expect(await inbox.read(first.source, first.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      expect(await inbox.read(alias.source, alias.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      expect(await inbox.read(unrelated.source, unrelated.messageId)).toMatchObject({ phase: 'claimed', payload: 'unrelated body' });
      expect(await loadAllQueueSnapshotPayloads()).toEqual(expect.arrayContaining([JSON.stringify([item]), JSON.stringify([{ type: 'task-inbox-ingress', value: 'unrelated body' }])]));
      expect(await loadAllQueueSnapshotPayloads()).not.toContain('[]');
      expect(await loadAllQueueSnapshotPayloads(true)).toEqual([JSON.stringify([{ type: 'task-inbox-ingress', value: 'unrelated body' }])]);
      expect(await readInputDeliveryReceipts('task', ['first', 'alias'])).toEqual([
        { clientId: 'first', state: 'pending' }, { clientId: 'alias', state: 'pending' },
      ]);
    } finally { db.close(); }
  });

  it('isolates ingress records from an already-open legacy snapshot writer', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'task-inbox-legacy-'));
    const file = path.join(folder, 'test.sqlite');
    const legacy = new Database(file);
    legacy.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT); CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);');
    legacy.exec("INSERT INTO sessions (id, status) VALUES ('task', 'active')");
    const prior = JSON.stringify([{ clientId: 'old' }, { type: 'orca-report-stop', version: 1 }, { type: 'queue-user-paused', version: 1 }]);
    legacy.prepare("INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES ('task', ?, 1)").run(prior);
    const overwrite = legacy.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?, ?, 2) ON CONFLICT(session_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at');
    const db = connect(file);
    try {
      db.sqlite.transaction(() => db.sqlite.exec(migration))();
      expect(db.sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get('task')).toEqual({ payload: prior });
      const inbox = getTaskInboxIngress();
      const row = await inbox.retain('hook:channel', 'unbound', 'binding', 'message');
      overwrite.run('task', '[{"clientId":"legacy"}]');
      expect(await inbox.pending(row.source)).toEqual([row]);
      expect(db.sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get('task')).toEqual({ payload: '[{"clientId":"legacy"}]' });
      expect(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'task_inbox_ingress'").get()).toBeUndefined();
      expect(db.sqlite.prepare('SELECT count(*) AS total FROM agent_input_queue_snapshots').get()).toEqual({ total: 2 });
      expect(db.sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE source IS NOT NULL').get()).toEqual({ payload: JSON.stringify([{ type: 'task-inbox-ingress', value: 'message' }]) });
      legacy.exec("DELETE FROM sessions WHERE id = 'task'");
      expect(db.sqlite.prepare('SELECT source, message_id, payload FROM agent_input_queue_snapshots WHERE source = ?').get('task-inbox:deleted')).toEqual({ source: 'task-inbox:deleted', message_id: 'task', payload: '[]' });
      expect(db.sqlite.prepare('SELECT count(*) AS total FROM agent_input_queue_snapshots').get()).toEqual({ total: 2 });
      expect(await inbox.pending(row.source)).toEqual([row]);
    } finally {
      db.close(); legacy.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('rejects a stale projection after another host changes the pending binding', async () => {
    const db = connect(':memory:', true);
    try {
      const inbox = getTaskInboxIngress();
      const row = await inbox.retain('hook:channel', 'request', 'binding', 'unbound');
      expect(await inbox.updatePayload(row, 'bound', () => {})).toBe(true);
      expect(await inbox.updatePayload(row, 'other-task', () => {})).toBe(false);
      expect(await inbox.claim(row, () => {})).toBe(false);
      await inbox.settleRecord(row);
      const [current] = await inbox.pending(row.source);
      expect(current.payload).toBe('bound');
      expect(await inbox.claim(current, () => {})).toBe(true);
      await inbox.settleRecord(current);
      expect(await inbox.read(row.source, row.messageId)).toMatchObject({ phase: 'claimed' });
    } finally { db.close(); }
  });

  it('reconciles a claimed Hook input using the same durable client ID across restart', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'task-inbox-receipt-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task')");
      const inbox = getTaskInboxIngress();
      const frame = makeTaskDispatch({ requestId: 'external-id', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'hello' });
      const row = await inbox.retain('hook:channel', frame.payload.requestId, 'binding', serializeHookInput(frame));
      const ticket = hookInboxTicket(inbox, row, readHookInput(row.payload), () => {});
      expect(await ticket.bindTarget('task', false)).toBe(true);
      const clientId = ticket.inputClientId!;
      expect(clientId).not.toBe(frame.payload.requestId);
      expect(await ticket.claim()).toBe(true);
      db.close(); db = connect(file);
      const restored = getTaskInboxIngress();
      const [claimed] = await restored.pending(row.source, true);
      expect(readHookInput(claimed.payload)?.target?.inputClientId).toBe(clientId);
      const receipt = async (sessionId: string, id: string) => (await readInputDeliveryReceipts(sessionId, [id]))[0].state;
      expect(await reconcileClaimedHookInput(restored, claimed, receipt, () => {})).toBe(false);
      expect(await restored.pending(row.source, true)).toEqual([claimed]);
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)').run('user-message', 'task', clientId, 'user', 5);
      let current = true;
      await expect(reconcileClaimedHookInput(restored, claimed, async (sid, id) => {
        const state = await receipt(sid, id); current = false; return state;
      }, () => { if (!current) throw new Error('revoked'); })).rejects.toThrow('revoked');
      expect(await restored.pending(row.source, true)).toEqual([claimed]);
      expect(await reconcileClaimedHookInput(restored, claimed, receipt, () => {})).toBe(true);
      expect(await restored.read(row.source, row.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      expect(await receipt('task', clientId)).toBe('accepted');
    } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it('reclaims only an unstarted reservation and fences the old provider attempt', async () => {
    const db = connect(':memory:', true);
    try {
      const inbox = getTaskInboxIngress();
      const frame = makeTaskDispatch({ requestId: 'reservation', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'hello' });
      const row = await inbox.retain('hook:channel', frame.payload.requestId, 'binding', serializeHookInput(frame));
      const old = hookInboxTicket(inbox, row, readHookInput(row.payload), () => {}, 'previous-host');
      expect(await old.bindTarget('task', true)).toBe(true);
      const clientId = old.inputClientId;
      expect(await old.claim()).toBe(true);
      const [claimed] = await inbox.pending(row.source, true);
      expect(await recoverUnstartedHookInput(inbox, claimed, 'previous-host', () => {})).toBeUndefined();
      const pending = await recoverUnstartedHookInput(inbox, claimed, 'new-host', () => {});
      expect(pending?.phase).toBe('pending');
      expect(await old.sealClaim!()).toBe(false);
      expect(await old.settle()).toBe(false);
      let authorized = true;
      const next = hookInboxTicket(inbox, pending!, readHookInput(pending!.payload), () => { if (!authorized) throw new Error('revoked'); }, 'new-host');
      expect(await next.bindTarget('task', true)).toBe(true);
      expect(next.inputClientId).toBe(clientId);
      expect(await next.claim()).toBe(true);
      expect(await next.sealClaim!()).toBe(true);
      const [sealed] = await inbox.pending(row.source, true);
      expect(await recoverUnstartedHookInput(inbox, sealed, 'third-host', () => {})).toBeUndefined();
      expect(await next.settle()).toBe(true);
      expect(await next.sealClaim!()).toBe(true);
      authorized = false;
      await expect(next.sealClaim!()).rejects.toThrow('revoked');
    } finally { db.close(); }
  });

  it('recovers unbound owner DMs after restart, retaining the same receipt and never replaying unknown sends', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'durable-im-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const source = 'im:telegram', binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const message: IMMessageEvent = { channelName: 'telegram', contextId: 'bot', chatId: 'owner',
      senderId: 'owner', messageId: 'first', text: 'hello', attachments: [], unsupported: [] };
    let enabled = false;
    let clientId = '';
    const process = vi.fn(async (event: IMMessageEvent, prepare: Parameters<Parameters<typeof createDurableImInbox>[0]['process']>[1]) => {
      event.delivery!.awaitPersistence();
      if (!enabled) { event.delivery!.defer(); return; }
      const receipt = await prepare('task');
      if (receipt.kind !== 'ready') throw new Error('expected ready');
      clientId = receipt.clientId;
      await receipt.beforeProviderStart();
    });
    const create = () => createDurableImInbox({ source, channel: 'telegram', binding: () => binding,
      process, isInteractionReply: () => false });
    let ingress = create();
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task')");
      expect(await ingress.admit(message)).toBe(true);
      await ingress.restore();
      expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'first']))).toMatchObject({ phase: 'pending' });
      expect(await ingress.admit({ ...message, text: 'duplicate' })).toBe(true);
      ingress.close();
      db.close();
      db = connect(file);
      enabled = true;
      process.mockClear();
      ingress = create();
      await ingress.restore();
      expect(process).toHaveBeenCalledTimes(1);
      expect(process.mock.calls[0][0].text).toBe('hello');
      expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'first']))).toMatchObject({ phase: 'claimed' });
      ingress.close();
      db.close();
      db = connect(file);
      ingress = create();
      await ingress.restore();
      expect(process).toHaveBeenCalledTimes(1);
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)').run('persisted','task',clientId,'user',1);
      await ingress.restore();
      expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'first']))).toMatchObject({ phase: 'settled', payload: '' });
      expect(process).toHaveBeenCalledTimes(1);
    } finally { ingress.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('discards already routed and still-blocked owner DMs after a task rebind, including restart', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'durable-im-task-rebind-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const source = 'im:telegram', binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const message: IMMessageEvent = { channelName: 'telegram', contextId: 'bot', chatId: 'owner', senderId: 'owner',
      messageId: 'first', text: 'old target', attachments: [], unsupported: [] };
    let target = 'task-a', blocked = true;
    const delivered: Array<{ sessionId: string; messageId: string }> = [];
    const process: Parameters<typeof createDurableImInbox>[0]['process'] = async (event, prepare) => {
      const receipt = await prepare(target);
      if (receipt.kind === 'received') { event.delivery!.accept(); return; }
      if (receipt.kind !== 'ready') throw new Error('expected ready');
      if (blocked) { event.delivery!.defer(); return; }
      await receipt.beforeProviderStart();
      delivered.push({ sessionId: target, messageId: event.messageId });
    };
    const create = () => createDurableImInbox({ source, channel: 'telegram', binding: () => binding,
      boundSessionId: () => target, process, isInteractionReply: () => false });
    let ingress = create();
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task-a'),('task-b')");
      await ingress.admit(message);
      await ingress.restore();
      await ingress.admit({ ...message, messageId: 'blocked' });
      await ingress.restore();
      const first = await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'first']));
      const second = await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'blocked']));
      expect(JSON.parse(first!.payload)).toMatchObject({ sessionId: 'task-a', clientId: expect.any(String) });
      expect(JSON.parse(second!.payload)).toMatchObject({ sessionId: 'task-a' });
      expect(JSON.parse(second!.payload).clientId).toBeUndefined();
      ingress.close(); db.close(); db = connect(file);
      target = 'task-b'; blocked = false;
      ingress = create();
      await ingress.restore();
      expect(delivered).toEqual([]);
      for (const row of [first!, second!]) {
        expect(await getTaskInboxIngress().read(source, row.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      }
      await ingress.admit({ ...message, messageId: 'new', text: 'new target' });
      await ingress.restore();
      expect(delivered).toEqual([{ sessionId: 'task-b', messageId: 'new' }]);
    } finally { ingress.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('invalidates pending IM messages after rebind and retains non-ordinary inputs on the legacy path', async () => {
    const db = connect(':memory:', true);
    const source = 'im:dingtalk';
    const message: IMMessageEvent = { channelName: 'dingtalk', contextId: 'bot', chatId: 'dm',
      senderId: 'owner', messageId: 'old', text: 'hello', attachments: [], unsupported: [] };
    let authority = 'previous';
    const process = vi.fn(async (event: IMMessageEvent) => { event.delivery!.awaitPersistence(); event.delivery!.defer(); });
    const ingress = createDurableImInbox({ source, channel: 'dingtalk',
      binding: () => ({ contextId: 'bot', ownerId: 'owner', authority }), process,
      isInteractionReply: event => event.text === 'answer' });
    try {
      expect(await ingress.admit({ ...message, senderId: 'stranger' })).toBe(false);
      expect(await ingress.admit({ ...message, text: '！stop' })).toBe(false);
      expect(await ingress.admit({ ...message, text: 'answer' })).toBe(false);
      expect(await ingress.admit({ ...message, text: '/session' })).toBe(false);
      expect(await ingress.admit(message)).toBe(true);
      await ingress.restore();
      authority = 'new';
      process.mockClear();
      await ingress.restore();
      expect(process).not.toHaveBeenCalled();
      expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'old']))).toMatchObject({ phase: 'settled', payload: '' });
    } finally { ingress.close(); db.close(); }
  });

  it('re-arms a deferred lane wakeup when restores overlap active work', async () => {
    const db = connect(':memory:', true);
    const source = 'im:telegram';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const realInbox = getTaskInboxIngress();
    let holdFirstScan = true, releaseScan!: () => void;
    const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
    const guardedInbox = new Proxy(realInbox, {
      get(target, property, receiver) {
        if (property === 'pending') {
          return async (rowSource: string, includeClaimed?: boolean) => {
            if (holdFirstScan) { holdFirstScan = false; await scanGate; }
            return target.pending(rowSource, includeClaimed);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    let busy = true, resumeWake: (() => Promise<void>) | undefined;
    const wakes: string[] = [], processed: string[] = [];
    let releaseNotify!: () => void;
    const notifyGate = new Promise<void>(resolve => { releaseNotify = resolve; });
    let notifyStarted!: () => void;
    const queued = new Promise<void>(resolve => { notifyStarted = resolve; });
    const inbox = createDurableImInbox({ source, channel: 'telegram', binding: () => binding,
      inbox: () => guardedInbox, isInteractionReply: () => false,
      availability: resume => {
        resumeWake = resume;
        return { defer: event => { wakes.push(event.clientId); }, clear: () => { wakes.length = 0; } };
      },
      notifyQueued: async event => {
        if (event.messageId === 'second') { notifyStarted(); await notifyGate; }
        return null;
      },
      process: async event => {
        if (busy) { event.delivery!.defer(); return; }
        event.delivery!.accept();
        processed.push(event.messageId);
      },
    });
    const event = (messageId: string): IMMessageEvent => ({ channelName: 'telegram', contextId: 'bot', chatId: 'owner',
      senderId: 'owner', messageId, text: messageId, attachments: [], unsupported: [] });
    try {
      const admitted = Promise.all([inbox.admit(event('first')), inbox.admit(event('second'))]);
      releaseScan();
      expect(await admitted).toEqual([true, true]);
      await queued;
      expect(wakes).toHaveLength(1);
      const restores = [inbox.restore(), inbox.restore()];
      expect(wakes).toEqual([]);
      releaseNotify();
      await Promise.all(restores);
      await vi.waitFor(() => expect(wakes).toHaveLength(1));
      busy = false;
      await resumeWake!();
      await vi.waitFor(() => expect(processed).toEqual(['first', 'second']));
      await vi.waitFor(async () => expect(await getTaskInboxIngress().pending(source)).toHaveLength(0));
    } finally { releaseScan(); releaseNotify(); inbox.close(); db.close(); }
  });

  it('re-arms a deferred lane wakeup when availability deliveries overlap active work', async () => {
    const db = connect(':memory:', true);
    const source = 'im:telegram';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const realInbox = getTaskInboxIngress();
    let holdFirstScan = true, releaseScan!: () => void;
    const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
    const guardedInbox = new Proxy(realInbox, {
      get(target, property, receiver) {
        if (property === 'pending') {
          return async (rowSource: string, includeClaimed?: boolean) => {
            if (holdFirstScan) { holdFirstScan = false; await scanGate; }
            return target.pending(rowSource, includeClaimed);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    let busy = true;
    const wakes: string[] = [], processed: string[] = [];
    let releaseWake!: () => Promise<void>;
    let releaseNotify!: () => void;
    const notifyGate = new Promise<void>(resolve => { releaseNotify = resolve; });
    let notifyStarted!: () => void;
    const queued = new Promise<void>(resolve => { notifyStarted = resolve; });
    const inbox = createDurableImInbox({ source, channel: 'telegram', binding: () => binding, inbox: () => guardedInbox,
      isInteractionReply: () => false,
      availability: resume => {
        releaseWake = async () => { wakes.shift(); await resume(); };
        return { defer: event => { wakes.push(event.clientId); }, clear: () => { wakes.length = 0; } };
      },
      notifyQueued: async event => {
        if (event.messageId === 'second') { notifyStarted(); await notifyGate; }
        return null;
      },
      process: async event => {
        if (busy) { event.delivery!.defer(); return; }
        event.delivery!.accept();
        processed.push(event.messageId);
      },
    });
    const event = (messageId: string): IMMessageEvent => ({ channelName: 'telegram', contextId: 'bot', chatId: 'owner',
      senderId: 'owner', messageId, text: messageId, attachments: [], unsupported: [] });
    try {
      const admitted = Promise.all([inbox.admit(event('first')), inbox.admit(event('second'))]);
      releaseScan();
      expect(await admitted).toEqual([true, true]);
      await queued;
      expect(wakes).toHaveLength(1);
      const delivery = releaseWake();
      releaseNotify();
      await delivery;
      await vi.waitFor(() => expect(wakes).toHaveLength(1));
      busy = false;
      await releaseWake();
      await vi.waitFor(() => expect(processed).toEqual(['first', 'second']));
      await vi.waitFor(async () => expect(await getTaskInboxIngress().pending(source)).toHaveLength(0));
    } finally { releaseScan(); releaseNotify(); inbox.close(); db.close(); }
  });

  it('pins the resolved task target for inputs queued behind a blocked turn when the default route cannot be resolved at admission', async () => {
    const db = connect(':memory:', true);
    const source = 'im:telegram';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task-1','active')");
    const prepared: string[] = [], processed: string[] = [];
    const inbox = createDurableImInbox({ source, channel: 'telegram', binding: () => binding, isInteractionReply: () => false,
      process: async (event, prepare) => {
        if (event.messageId !== 'first') { processed.push(event.messageId); return; }
        await prepare('task-1');
        prepared.push(event.messageId);
        event.delivery!.defer();
      },
    });
    const event = (messageId: string): IMMessageEvent => ({ channelName: 'telegram', contextId: 'bot', chatId: 'owner',
      senderId: 'owner', messageId, text: messageId, attachments: [], unsupported: [] });
    const key = (id: string) => JSON.stringify(['bot', id]);
    try {
      expect(await inbox.admit(event('first'))).toBe(true);
      await vi.waitFor(() => expect(prepared).toEqual(['first']));
      expect(await inbox.admit(event('second'))).toBe(true);
      await vi.waitFor(async () => expect(JSON.parse(
        (await getTaskInboxIngress().read(source, key('second')))?.payload ?? '{}')).toMatchObject({ sessionId: 'task-1' }));
      db.sqlite.exec("DELETE FROM sessions WHERE id = 'task-1'");
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, key('second')))
        .toMatchObject({ phase: 'settled' }));
      expect(processed).toEqual([]);
    } finally { inbox.close(); db.close(); }
  });

  it('does not pin guests behind a blocked owner turn to the owner session', async () => {
    const db = connect(':memory:', true);
    const source = 'im:discord';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task-1','active')");
    const prepared: string[] = [], queued: string[] = [];
    const inbox = createDurableImInbox({ source, channel: 'discord', binding: () => binding,
      isInteractionReply: () => false, groupAuthority: () => 'group', guestAuthority: () => 'member',
      applyGate: async () => true,
      notifyQueued: async event => { queued.push(event.messageId); return null; },
      process: async (event, prepare) => {
        if (event.speaker?.isOwner === false) { event.delivery!.accept(); return; }
        await prepare('task-1');
        prepared.push(event.messageId);
        event.delivery!.defer();
      },
    });
    const event = (messageId: string, isOwner: boolean): IMMessageEvent => ({
      channelName: 'discord', contextId: 'bot', chatId: 'channel', senderId: 'g/guild/channel', messageId,
      speaker: { id: isOwner ? 'owner' : 'guest', name: isOwner ? 'Owner' : 'Guest', isOwner },
      invoked: true, text: messageId, attachments: [], unsupported: [],
    });
    const payload = async (id: string) => JSON.parse((await getTaskInboxIngress().read(source, JSON.stringify(['bot', id])))?.payload ?? '{}');
    try {
      expect(await inbox.admit(event('owner-message', true))).toBe(true);
      await vi.waitFor(() => expect(prepared).toEqual(['owner-message']));
      expect(await inbox.admit(event('guest-message', false))).toBe(true);
      await vi.waitFor(async () => {
        expect(queued).toEqual(['owner-message', 'guest-message']);
        expect(await payload('owner-message')).toMatchObject({ sessionId: 'task-1' });
        expect(await payload('guest-message')).not.toHaveProperty('sessionId');
      });
    } finally { inbox.close(); db.close(); }
  });

  it('starts another IM lane while an earlier lane is still starting', async () => {
    const db = connect(':memory:', true);
    const started: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const inbox = createDurableImInbox({ source: 'im:discord', channel: 'discord',
      binding: () => ({ contextId: 'bot', ownerId: 'owner', authority: 'binding' }),
      isInteractionReply: () => false,
      groupAuthority: () => 'grant',
      process: async event => {
        started.push(event.messageId);
        if (event.messageId === 'first') await blocked;
        event.delivery!.accept();
      },
    });
    const event = (senderId: string, messageId: string): IMMessageEvent => ({ channelName: 'discord', contextId: 'bot',
      chatId: senderId, senderId, messageId, text: 'input', attachments: [], unsupported: [] });
    try {
      await inbox.admit(event('owner', 'first'));
      await vi.waitFor(() => expect(started).toEqual(['first']));
      await inbox.admit(event('owner', 'second'));
      await inbox.admit(event('owner', 'third'));
      await inbox.admit({ ...event('g/guild/channel', 'other'), chatId: 'channel', invoked: true,
        speaker: { id: 'owner', name: 'Owner', isOwner: true } });
      await vi.waitFor(() => expect(started).toContain('other'));
      expect(started).not.toContain('second');
      release();
      await vi.waitFor(() => expect(started).toEqual(['first', 'other', 'second', 'third']));
    } finally { release(); inbox.close(); db.close(); }
  });

  it('recovers group media and quoted context without blocking unrelated lanes or replaying revoked grants', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'durable-im-group-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const source = 'im:discord';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const group: IMMessageEvent = { channelName: 'discord', contextId: 'bot', chatId: 'channel',
      senderId: 'g/guild/channel', speaker: { id: 'owner', name: 'Owner', isOwner: true }, invoked: true,
      messageId: 'group', text: 'hello', attachments: [{ kind: 'file', absPath: '/staging/example.txt',
        originalName: 'example.txt', mimeType: 'text/plain' }], unsupported: [],
      replyContext: { messageId: 'quoted', author: 'Owner', text: 'previous' },
      discordReplyReference: { messageId: 'quoted', channelId: 'channel' }, raw: { private: 'not persisted' } };
    const dm: IMMessageEvent = { channelName: 'discord', contextId: 'bot', chatId: 'dm',
      senderId: 'owner', messageId: 'dm', text: 'other lane', attachments: [], unsupported: [] };
    let grant = 'grant-1', busy = true;
    const process = vi.fn(async (event: IMMessageEvent) => {
      event.delivery!.awaitPersistence();
      if (event.speaker && busy) event.delivery!.defer();
      else event.delivery!.accept();
    });
    const create = () => createDurableImInbox({ source, channel: 'discord', binding: () => binding, process,
      groupAuthority: () => grant, isInteractionReply: () => false });
    let inbox = create();
    const key = (id: string) => JSON.stringify(['bot', id]);
    try {
      expect(await inbox.admit(group)).toBe(true);
      expect(await inbox.admit({ ...group, messageId: 'second', text: '', attachments: [], replyContext: undefined })).toBe(true);
      expect(await inbox.admit(dm)).toBe(true);
      await inbox.restore();
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, key('dm'))).toMatchObject({ phase: 'settled' }));
      expect(process.mock.calls.some(([event]) => event.messageId === 'second')).toBe(false);
      inbox.close(); db.close(); db = connect(file);
      busy = false; process.mockClear(); inbox = create();
      await inbox.restore();
      expect(process.mock.calls.map(([event]) => event.messageId)).toEqual(['group', 'second']);
      expect(process.mock.calls[0][0]).toMatchObject({ attachments: group.attachments, replyContext: group.replyContext, discordReplyReference: group.discordReplyReference });
      expect(process.mock.calls[0][0].raw).toBeUndefined();
      expect(process.mock.calls[1][0]).toMatchObject({ invoked: true, text: '', attachments: [] });
      busy = true;
      expect(await inbox.admit({ ...group, messageId: 'revoked' })).toBe(true);
      await inbox.restore();
      grant = 'grant-2'; process.mockClear();
      await inbox.restore();
      expect(process).not.toHaveBeenCalled();
      expect(await getTaskInboxIngress().read(source, key('revoked'))).toMatchObject({ phase: 'settled', payload: '' });
    } finally { inbox.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('atomically retains Telegram aggregate members and can skip acknowledged constituents after restart', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'inbox-album-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const source = 'im:telegram';
    const key = (id: string) => JSON.stringify(['bot', 'owner|' + id]);
    const process = vi.fn(async (event: IMMessageEvent) => { event.delivery!.defer(); });
    const create = () => createDurableImInbox({ source, channel: 'telegram',
      binding: () => ({ contextId: 'bot', ownerId: 'owner', authority: 'binding' }), process, isInteractionReply: () => false });
    let inbox = create();
    try {
      expect(await inbox.admit({ channelName: 'telegram', contextId: 'bot', chatId: 'owner', senderId: 'owner',
        messageId: 'owner|45', inboxAliases: ['owner|46'], text: 'album', attachments: [], unsupported: [] })).toBe(true);
      await inbox.restore();
      expect(await getTaskInboxIngress().pending(source)).toHaveLength(1);
      expect(await getTaskInboxIngress().read(source, key('46'))).toMatchObject({ phase: 'settled', payload: '' });
      inbox.close(); db.close(); db = connect(file);
      inbox = create();
      expect(await inbox.retained('bot', ['owner|45', 'owner|46', 'owner|47'])).toEqual(['owner|45', 'owner|46']);
      await expect(getTaskInboxIngress().retain(source, key('47'), 'binding', 'overlap', [key('46')])).rejects.toThrow();
      expect(await getTaskInboxIngress().read(source, key('47'))).toBeUndefined();
    } finally { inbox.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('keeps only a question anchor after restart and rejects stale quotes in that lane', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'inbox-question-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const im = { name: 'telegram' } as TextChannelIM;
    const quote = { contextId: 'bot', senderId: 'lane', replyContext: { messageId: '45', author: 'Cindy', text: 'old question' } };
    try {
      await getTaskInboxIngress().rememberIdentity('im-question:telegram', JSON.stringify(['bot', 'lane', '45']));
      db.close(); db = connect(file);
      expect(await isKnownImQuestionQuote(im, quote)).toBe(true);
      expect(await isKnownImQuestionQuote(im, { ...quote, senderId: 'other' })).toBe(false);
      expect(await getTaskInboxIngress().pending('im-question:telegram')).toEqual([]);
      expect(await getTaskInboxIngress().read('im-question:telegram', JSON.stringify(['bot', 'lane', '45']))).toMatchObject({ phase: 'settled', payload: '' });
    } finally { db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('recovers admitted group members without repeating the breaker or queue feedback', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'durable-im-guests-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const source = 'im:discord';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const guest: IMMessageEvent = { channelName: 'discord', contextId: 'bot', chatId: 'channel',
      senderId: 'g/guild/channel', speaker: { id: 'guest', name: 'Guest', isOwner: false }, invoked: true,
      messageId: 'guest', text: 'hello', attachments: [], unsupported: [] };
    let grant = 'member-1', busy = true;
    const applyGate = vi.fn(async () => true);
    const notifyQueued = vi.fn(async () => null);
    const process = vi.fn(async (event: IMMessageEvent) => {
      if (busy) event.delivery!.defer();
      else event.delivery!.accept();
    });
    const create = () => createDurableImInbox({ source, channel: 'discord', binding: () => binding, process,
      groupAuthority: () => 'group', guestAuthority: () => grant, applyGate,
      guestQueueLimit: () => 5, notifyQueued, isInteractionReply: () => false });
    let inbox = create();
    try {
      for (let i = 0; i < 7; i++) expect(await inbox.admit({ ...guest, messageId: String(i) })).toBe(true);
      await inbox.restore();
      await vi.waitFor(async () => expect(await getTaskInboxIngress().pending(source)).toHaveLength(5));
      expect(applyGate).toHaveBeenCalledTimes(7);
      expect(notifyQueued).toHaveBeenCalledTimes(5);
      inbox.close(); db.close();
      db = connect(file);
      inbox = create();
      await inbox.restore();
      expect(applyGate).toHaveBeenCalledTimes(7);
      expect(notifyQueued).toHaveBeenCalledTimes(5);
      grant = 'member-2'; busy = false; process.mockClear();
      await inbox.restore();
      expect(process).not.toHaveBeenCalled();
      expect(await getTaskInboxIngress().pending(source)).toEqual([]);
      expect(await inbox.admit({ ...guest, messageId: 'protected', protectedContent: true })).toBe(false);
      expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'protected']))).toBeUndefined();
    } finally { inbox.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('preserves Feishu thread routes and logical aliases through restart and scoped cancellation', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'durable-im-thread-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    const source = 'im:feishu';
    const binding = { contextId: 'bot', ownerId: 'owner', authority: 'binding' };
    const dm: IMMessageEvent = { channelName: 'feishu', contextId: 'bot', chatId: 'dm', senderId: 'owner',
      messageId: 'direct', text: 'direct input', attachments: [], unsupported: [] };
    const thread: IMMessageEvent = { ...dm, messageId: 'thread-one', scopeKey: 'feishu-topic:root:thread:dm',
      replyThread: { rootMessageId: 'root', threadId: 'thread', parentMessageId: 'parent' }, feishuTopicRootId: 'root', feishuTopicParentId: 'parent' };
    const alias = { ...thread, inboxIdentity: 'feishu-logical:alias' };
    let busy = true;
    const process = vi.fn(async (event: IMMessageEvent) => {
      event.delivery!.awaitPersistence();
      if (event.replyThread && busy) event.delivery!.defer();
      else event.delivery!.accept();
    });
    const create = () => createDurableImInbox({ source, channel: 'feishu', binding: () => binding, process,
      isInteractionReply: () => false });
    let inbox = create();
    try {
      expect(await inbox.admit({ ...thread, scopeKey: 'wrong' })).toBe(false);
      expect(await inbox.admit(alias)).toBe(true);
      expect(await inbox.admit({ ...alias, messageId: 'duplicate' })).toBe(true);
      expect(await inbox.admit(dm)).toBe(true);
      expect(db.sqlite.prepare("SELECT count(*) AS count FROM agent_input_queue_snapshots WHERE source = ?").get(source)).toEqual({ count: 2 });
      await inbox.restore();
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'direct']))).toMatchObject({ phase: 'settled' }));
      expect(await inbox.cancelPending({ ...dm, text: '!stop' })).toBe(0);
      inbox.close(); db.close(); db = connect(file);
      busy = false; process.mockClear(); inbox = create();
      await inbox.restore();
      expect(process.mock.calls).toHaveLength(1);
      expect(db.sqlite.prepare("SELECT count(*) AS count FROM agent_input_queue_snapshots WHERE source = ?").get(source)).toEqual({ count: 2 });
      expect(process.mock.calls[0][0]).toMatchObject({ messageId: 'thread-one', scopeKey: thread.scopeKey, replyThread: thread.replyThread,
        feishuTopicRootId: 'root', feishuTopicParentId: 'parent' });
    } finally { inbox.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
  });

  it('hands an external IM input to the existing receipt without copying its message', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task'), ('other')");
      const identity = { source: 'imessage:connection', messageId: 'guid', authority: 'current-binding' };
      const first = await prepareImInputReceipt(identity, 'task', () => {});
      expect(first.kind).toBe('ready');
      if (first.kind !== 'ready') throw new Error('expected receipt');
      const retry = await prepareImInputReceipt(identity, 'task', () => {});
      expect(retry).toMatchObject({ kind: 'ready', clientId: first.clientId });
      await first.beforeProviderStart();
      if (retry.kind !== 'ready') throw new Error('expected retry');
      await expect(retry.beforeProviderStart()).rejects.toThrow('reservation no longer current');
      expect(await prepareImInputReceipt(identity, 'task', () => {})).toEqual({ kind: 'uncertain' });
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)').run('user-message','task',first.clientId,'user',5);
      expect(await prepareImInputReceipt(identity, 'other', () => {})).toEqual({ kind: 'received' });
      expect(await getTaskInboxIngress().read(identity.source, identity.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      await expect(prepareImInputReceipt({ ...identity, authority: 'rebound' }, 'task', () => {})).rejects.toThrow('authority changed');
    } finally { db.close(); }
  });

  it('releases an explicitly rejected IM input but not an unknown provider outcome', async () => {
    const db = connect(':memory:', true);
    try {
      const identity = { source: 'imessage:connection', messageId: 'rejected', authority: 'current-binding' };
      const first = await prepareImInputReceipt(identity, 'task', () => {});
      if (first.kind !== 'ready') throw new Error('expected ready');
      await first.beforeProviderStart();
      expect(await prepareImInputReceipt(identity, 'task', () => {})).toEqual({ kind: 'uncertain' });
      await first.notDispatched!();
      expect(db.sqlite.prepare("SELECT target_session_id,target_client_id FROM agent_input_queue_snapshots WHERE source=? AND message_id=?").get(identity.source, identity.messageId))
        .toEqual({ target_session_id: null, target_client_id: null });
      const retry = await prepareImInputReceipt(identity, 'task', () => {});
      expect(retry).toMatchObject({ kind: 'ready', clientId: first.clientId });
      if (retry.kind !== 'ready') throw new Error('expected ready');
      await retry.beforeProviderStart();
      await expect(first.beforeProviderStart()).rejects.toThrow('reservation no longer current');
      expect(db.sqlite.prepare("SELECT target_session_id,target_client_id FROM agent_input_queue_snapshots WHERE source=? AND message_id=?").get(identity.source, identity.messageId))
        .toEqual({ target_session_id: 'task', target_client_id: first.clientId });
      await retry.notDispatched!();
      expect(await prepareImInputReceipt(identity, 'replacement', () => {})).toEqual({ kind: 'received' });
      expect(await getTaskInboxIngress().read(identity.source, identity.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      await expect(retry.beforeProviderStart()).rejects.toThrow('reservation no longer current');
    } finally { db.close(); }
  });

  it('requeues a committed IM claim when authority is lost after the write', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task')");
      const identity = { source: 'imessage:connection', messageId: 'lost-after-claim', authority: 'current-binding' };
      const assertAuthorized = () => {
        const current = db.sqlite.prepare('SELECT phase FROM agent_input_queue_snapshots WHERE source = ? AND message_id = ?')
          .get(identity.source, identity.messageId) as { phase?: string } | undefined;
        if (current?.phase === 'claimed') throw new Error('IM connection closed');
      };
      const receipt = await prepareImInputReceipt(identity, 'task', assertAuthorized);
      if (receipt.kind !== 'ready') throw new Error('expected ready');
      await expect(receipt.beforeProviderStart()).rejects.toMatchObject({ committed: true });
      expect(await getTaskInboxIngress().read(identity.source, identity.messageId)).toMatchObject({ phase: 'pending' });
      expect(await prepareImInputReceipt(identity, 'task', () => {})).toMatchObject({ kind: 'ready', clientId: receipt.clientId });
    } finally { db.close(); }
  });

  it('does not claim a cancelled entry or change another source authority', async () => {
    const db = connect(':memory:', true);
    try {
      const inbox = getTaskInboxIngress();
      const row = await inbox.retain('hook:a', 'request', 'binding-a', 'payload');
      const other = await inbox.retain('hook:b', 'request', 'binding-b', 'payload');
      await inbox.settle(row.source, row.messageId, 'incorrect-binding');
      expect(await inbox.pending(row.source)).toEqual([row]);
      await inbox.settle(row.source, row.messageId, row.authority);
      expect(await inbox.claim(row, () => {})).toBe(false);
      expect(await inbox.pending(other.source)).toEqual([other]);
    } finally { db.close(); }
  });
});
