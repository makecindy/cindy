import { admitResidentInput, resumeResidentInputs } from '../../maker-ipc/residentInputInbox.js';
import { setSessionInputBoundaryCapture } from '../../maker-ipc/sessionInputBoundary.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { makeTaskDispatch } from '@cindy/slack-hook-protocol';
import { hookInboxTicket, readHookInput, reconcileClaimedHookInput, reconcileHookCancellation, recoverUnstartedHookInput, serializeHookInput } from '../../hook-control/inbox.js';
import { createHookRequestLedger } from '../../hook-control/requestLedger.js';
import { saveAgentInputQueueSnapshot, listResumableQueuedSessionIds, getPersistedInputClientIds, loadAllQueueSnapshotPayloads, readInputDeliveryReceipts } from '../agentInputQueueSnapshots.js';
import { cachedHookQueueTarget, cancelHookQueueDelivery, reconcileHookQueueCancellations } from '../../hook-control/queueCancellation.js';
import { createDurableImInbox, durableImBinding } from '../../im/shared/durableImInbox.js';
import type { IMMessageEvent, TextChannelIM } from '@cindy/im';
import { isKnownImQuestionQuote } from '../../im/shared/questionPresentation.js';
import { prepareImInputReceipt } from '../../im/shared/inputReceipt.js';
import { describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import { EXECUTION_TERMINAL_EVENT_TYPE, getTaskInboxIngress, WAIT_WAKE_SOURCE, type InboxExecutionTerminalOutcome, type InboxWaitCondition } from '../taskInboxIngress.js';
import { createBackgroundCommandInbox } from '../../maker-ipc/backgroundCommandInbox.js';
import { createTaskInboxWaitDispatcher } from '../../maker-ipc/taskInboxWaitDispatcher.js';
import type { SchedulerQueuedPromptRequest } from '../../maker-ipc/schedulerQueueBridge.js';
import { notifyTaskInboxAvailability } from '../../maker-ipc/task-event-inbox.js';

const ingressMigration = readFileSync(new URL('../../../../drizzle/0182_task_inbox_ingress.sql', import.meta.url), 'utf8');
const waitMigration = readFileSync(new URL('../../../../drizzle/0184_task_inbox_wait.sql', import.meta.url), 'utf8');
const terminalMigration = readFileSync(new URL('../../../../drizzle/0185_task_inbox_execution_terminals.sql', import.meta.url), 'utf8');
const migration = [ingressMigration, waitMigration, terminalMigration].join('\n');
function connect(file: string, initialize = false) {
  const sqlite = new Database(file);
  if (initialize) {
    sqlite.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, status TEXT DEFAULT "active"); CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);');
    sqlite.exec(migration);
    sqlite.exec('CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));');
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

it('upgrades an existing inbox and preserves its queued inputs when wait tables already exist', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, status TEXT DEFAULT "active"); CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);');
    db.exec(ingressMigration);
    db.exec("INSERT INTO sessions (id) VALUES ('existing'); INSERT INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES ('existing', '[]', 1);");
    db.exec(waitMigration);
    db.exec(waitMigration);
    db.exec(terminalMigration);
    db.exec(terminalMigration);
    expect(db.prepare("SELECT payload FROM agent_input_queue_snapshots WHERE session_id = 'existing'").get()).toEqual({ payload: '[]' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_inbox_waits'").get()).toEqual({ name: 'task_inbox_waits' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_inbox_execution_terminals'").get()).toEqual({ name: 'task_inbox_execution_terminals' });
  } finally { db.close(); }
});

it('recovers distinct resident messages once across a generation change and a queue handoff', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'resident-delivery-'));
  const file = path.join(dir, 'inbox.sqlite');
  let db = connect(file, true);
  const release = setSessionInputBoundaryCapture(() => () => {});
  try {
    db.sqlite.exec(`CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT, status TEXT DEFAULT 'active', expire_at INTEGER);
      INSERT INTO schedules (id, resident_lease) VALUES ('schedule', '{"generation":1,"state":"ready"}');
      ALTER TABLE sessions ADD COLUMN archived_at INTEGER;
      ALTER TABLE sessions ADD COLUMN active_turn_started_at INTEGER;
      ALTER TABLE sessions ADD COLUMN last_turn_ended_at INTEGER;
      INSERT INTO sessions (id) VALUES ('task');`);
    const fence = { scheduleId: 'schedule', generation: 1 };
    const current = () => true;
    const input = (clientId: string, text = clientId) => ({
      sessionId: 'task', clearedAt: null, item: {
        clientId, text, persistedContent: text, chatMessage: { clientId, role: 'user', content: text },
        createOpts: { agentKind: 'pi' }, origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'resident' },
        silent: true, quietArchiveOnSilentComplete: { startedAtMs: 1, createdForSilentDispatch: false, priorArchivedAt: 1 },
      } as AgentInputQueuedMessage,
    });
    const crash = async () => { throw new Error('interrupted'); };
    for (const id of ['one', 'two']) await expect(admitResidentInput(input(id), fence, current, crash)).rejects.toThrow('interrupted');
    db.sqlite.exec('UPDATE schedules SET expire_at = 1');
    await expect(admitResidentInput(input('late'), fence, current, crash)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    db.sqlite.exec("UPDATE schedules SET expire_at = NULL, status = 'paused'");
    await expect(admitResidentInput(input('paused'), fence, current, crash)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    db.sqlite.exec(`UPDATE schedules SET resident_lease = '{"generation":2,"state":"ready"}', status = 'active'`);
    await expect(admitResidentInput(input('stale'), fence, current, crash)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    db.close();
    db = connect(file);
    const queued: AgentInputQueuedMessage[] = [];
    const errors: unknown[] = [];
    const replay = () => resumeResidentInputs(current, async ({ sessionId, item }) => {
      queued.push(item);
      await saveAgentInputQueueSnapshot(sessionId, queued);
    }, error => errors.push(error));
    await Promise.all([replay(), replay()]);
    expect(errors).toEqual([]);
    expect(queued.map(item => item.clientId)).toEqual(['one', 'two']);
    expect(queued[0]).toMatchObject({ silent: true, quietArchiveOnSilentComplete: { priorArchivedAt: 1 } });
    expect(await getTaskInboxIngress().pending('resident-input', true)).toEqual([]);
    await admitResidentInput(input('one'), fence, current, crash);
    await expect(admitResidentInput(input('one', 'changed'), fence, current, crash)).rejects.toThrow('identity changed');
    expect(await listResumableQueuedSessionIds()).toEqual(['task']);
    await saveAgentInputQueueSnapshot('task', queued, false, true);
    expect(await listResumableQueuedSessionIds()).toEqual([]);
    await expect(admitResidentInput(input('cleared'), { ...fence, generation: 2 }, current, crash)).rejects.toThrow('interrupted');
    db.sqlite.exec('UPDATE sessions SET cleared_at = 99');
    await replay();
    expect(errors).toEqual([]);
    expect(queued).toHaveLength(2);
    expect(await getTaskInboxIngress().pending('resident-input', true)).toEqual([]);
  } finally {
    release();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('atomically admits resident input only for the ready generation and keeps accepted input after replacement', async () => {
  const db = connect(':memory:', true);
  try {
    db.sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT, status TEXT DEFAULT \'active\', expire_at INTEGER); INSERT INTO schedules (id, resident_lease) VALUES ('schedule', '{\"generation\":1,\"state\":\"ready\"}');");
    const inbox = getTaskInboxIngress();
    const fence = { scheduleId: 'schedule', generation: 1 };
    const row = await inbox.retainResident('resident', 'first', 'owner', '{"text":"one"}', fence);
    expect(row.phase).toBe('pending');
    db.sqlite.prepare('UPDATE schedules SET resident_lease = ? WHERE id = ?').run('{"generation":2,"state":"ready"}', 'schedule');
    await expect(inbox.retainResident('resident', 'stale', 'owner', '{"text":"two"}', fence)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await inbox.read('resident', 'stale')).toBeUndefined();
    expect(await inbox.retainResident('resident', 'first', 'owner', '{"text":"one"}', fence)).toEqual(row);
    await expect(inbox.retainResident('resident', 'first', 'owner', '{"text":"different"}', fence)).rejects.toThrow('identity changed');
    expect((await inbox.pending('resident')).map(item => item.messageId)).toEqual(['first']);
  } finally { db.close(); }
});

it.each(['replacement', 'deadline', 'cleared'] as const)('rejects a concurrent %s at the resident inbox commit', async change => {
  const dir = mkdtempSync(path.join(tmpdir(), 'resident-commit-'));
  const file = path.join(dir, 'inbox.sqlite');
  const db = connect(file, true);
  const other = new Database(file);
  try {
    db.sqlite.exec(`CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT, status TEXT, expire_at INTEGER);
      INSERT INTO schedules VALUES ('schedule', '{"generation":1,"state":"ready"}', 'active', NULL);
      INSERT INTO sessions (id) VALUES ('target');`);
    const inbox = getTaskInboxIngress();
    const mutate = vi.fn(() => {
      if (change === 'replacement') other.exec(`UPDATE schedules SET resident_lease = '{"generation":2,"state":"ready"}'`);
      if (change === 'deadline') other.exec("UPDATE schedules SET expire_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)");
      if (change === 'cleared') other.exec('UPDATE sessions SET cleared_at = 1');
    });
    await expect(inbox.retainResident('resident-input', 'client', 'owner', '{"text":"candidate"}',
      { scheduleId: 'schedule', generation: 1 }, { sessionId: 'target', clearedAt: null, clientId: 'client' }, mutate))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(await inbox.read('resident-input', 'client')).toBeUndefined();
    expect(db.sqlite.prepare('SELECT count(*) FROM agent_input_queue_snapshots').pluck().get()).toBe(0);
  } finally {
    other.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('restores an accepted resident inbox record after database restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'resident-inbox-'));
  const file = path.join(dir, 'inbox.sqlite');
  let db = connect(file, true);
  try {
    db.sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT, status TEXT DEFAULT \'active\', expire_at INTEGER); INSERT INTO schedules (id, resident_lease) VALUES ('schedule', '{\"generation\":1,\"state\":\"ready\"}');");
    await getTaskInboxIngress().retainResident('resident', 'message', 'owner', '{"text":"accepted"}', { scheduleId: 'schedule', generation: 1 });
    db.close();
    db = connect(file);
    db.sqlite.prepare('UPDATE schedules SET resident_lease = ? WHERE id = ?').run('{"generation":2,"state":"ready"}', 'schedule');
    expect(await getTaskInboxIngress().pending('resident', true)).toMatchObject([{ messageId: 'message', payload: '{"text":"accepted"}', phase: 'pending' }]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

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

  it.each([false, true])('dispatches a live matched wait exactly once (early=%s)', async early => {
    const db = connect(':memory:', true);
    const enqueue = vi.fn(async (request: SchedulerQueuedPromptRequest) => {
      expect(await request.findDeliveredClientId?.()).toBeUndefined();
      request.assertDispatchCurrent?.();
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)')
        .run('message', request.sessionId, request.clientId, 'user', 1);
      return { clientId: request.clientId! };
    });
    const dispatcher = createTaskInboxWaitDispatcher({
      assertCurrent: () => {}, captureBoundary: () => () => {}, enqueue,
      persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() },
    });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      if (early) await inbox.recordWaitObservation(observation);
      else await inbox.declareWait(condition);
      await dispatcher.scan();
      expect(enqueue).not.toHaveBeenCalled();
      if (early) await inbox.declareWait(condition);
      else await inbox.recordWaitObservation(observation);
      const messageId = JSON.stringify([condition.sessionId, condition.waitId]);
      await vi.waitFor(async () => expect(await inbox.read(WAIT_WAKE_SOURCE, messageId)).toMatchObject({ phase: 'settled' }));
      expect(enqueue).toHaveBeenCalledOnce();
      expect(enqueue.mock.calls[0][0].text).toContain(JSON.stringify(observation.result));
      await inbox.recordWaitObservation(observation);
      await inbox.recordWaitObservation({ ...observation, eventId: 'late-result' });
      await dispatcher.scan();
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(enqueue).toHaveBeenCalledOnce();
    } finally { dispatcher.close(); db.close(); }
  });

  it('dispatches a committed early match even when the declaring caller becomes stale after the write', async () => {
    const db = connect(':memory:', true);
    const enqueue = vi.fn(async (request: SchedulerQueuedPromptRequest) => {
      request.assertDispatchCurrent?.();
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)')
        .run('message', request.sessionId, request.clientId, 'user', 1);
      return { clientId: request.clientId! };
    });
    const dispatcher = createTaskInboxWaitDispatcher({
      assertCurrent: () => {}, captureBoundary: () => () => {}, enqueue,
      persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() },
    });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      await inbox.recordWaitObservation(observation);
      await dispatcher.scan();
      await expect(inbox.declareWait(condition, () => {
        if (db.sqlite.prepare('SELECT 1 FROM task_inbox_waits').get()) throw new Error('stale caller');
      })).rejects.toThrow('stale caller');
      const messageId = JSON.stringify([condition.sessionId, condition.waitId]);
      await vi.waitFor(async () => expect(await inbox.read(WAIT_WAKE_SOURCE, messageId)).toMatchObject({ phase: 'settled' }));
      expect(enqueue).toHaveBeenCalledOnce();
    } finally { dispatcher.close(); db.close(); }
  });

  it.each([false, true])('reconciles claimed wakes on startup (already delivered=%s)', async delivered => {
    const folder = mkdtempSync(path.join(tmpdir(), 'task-inbox-wait-dispatch-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    let dispatcher: ReturnType<typeof createTaskInboxWaitDispatcher> | undefined;
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await getTaskInboxIngress().declareWait(condition);
      await getTaskInboxIngress().recordWaitObservation(observation);
      const [wake] = await getTaskInboxIngress().pendingWaitWakes();
      expect(await getTaskInboxIngress().claim(wake.row, () => {}, wake.row.payload, wake.target)).toBe(true);
      const admit = () => db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)')
        .run('message', wake.target.sessionId, wake.target.clientId, 'user', 1);
      if (delivered) admit();
      db.close();
      db = connect(file);
      const enqueue = vi.fn(async (request: SchedulerQueuedPromptRequest) => {
        request.assertDispatchCurrent?.();
        expect(request.clientId).toBe(wake.target.clientId);
        admit();
        return { clientId: request.clientId! };
      });
      dispatcher = createTaskInboxWaitDispatcher({
        assertCurrent: () => {}, captureBoundary: () => () => {}, enqueue,
        persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() },
      });
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(WAIT_WAKE_SOURCE, wake.row.messageId)).toMatchObject({ phase: 'settled' }));
      expect(enqueue).toHaveBeenCalledTimes(delivered ? 0 : 1);
      expect(db.sqlite.prepare('SELECT client_id FROM messages').pluck().all()).toEqual([wake.target.clientId]);
    } finally { dispatcher?.close(); db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it('defers a paused wait wake until the existing input queue is available', async () => {
    const db = connect(':memory:', true);
    let paused = true;
    const enqueue = vi.fn(async (request: SchedulerQueuedPromptRequest) => {
      if (paused) return { retry: true as const };
      request.assertDispatchCurrent?.();
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)')
        .run('message', request.sessionId, request.clientId, 'user', 1);
      return { clientId: request.clientId! };
    });
    const dispatcher = createTaskInboxWaitDispatcher({
      assertCurrent: () => {}, captureBoundary: () => () => {}, enqueue,
      persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() },
    });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      await inbox.declareWait(condition);
      await inbox.recordWaitObservation(observation);
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      const messageId = JSON.stringify([condition.sessionId, condition.waitId]);
      expect(await inbox.read(WAIT_WAKE_SOURCE, messageId)).toMatchObject({ phase: 'claimed' });
      paused = false;
      notifyTaskInboxAvailability(condition.sessionId);
      await vi.waitFor(async () => expect(await inbox.read(WAIT_WAKE_SOURCE, messageId)).toMatchObject({ phase: 'settled' }));
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(enqueue.mock.calls[0][0].clientId).toBe(enqueue.mock.calls[1][0].clientId);
    } finally { dispatcher.close(); db.close(); }
  });

  it('drains multiple matched waits for the same session without a fallback delay', async () => {
    const db = connect(':memory:', true);
    let dispatcher: ReturnType<typeof createTaskInboxWaitDispatcher> | undefined;
    const enqueue = vi.fn(async (request: SchedulerQueuedPromptRequest) => {
      request.assertDispatchCurrent?.();
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)')
        .run(request.clientId, request.sessionId, request.clientId, 'user', 1);
      return { clientId: request.clientId! };
    });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      for (const waitId of ['first', 'second']) {
        await inbox.declareWait({ ...condition, waitId });
        await inbox.recordWaitObservation({ ...observation, waitId });
      }
      dispatcher = createTaskInboxWaitDispatcher({
        assertCurrent: () => {}, captureBoundary: () => () => {}, enqueue,
        persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() },
      });
      await vi.waitFor(async () => expect(await inbox.pendingWaitWakes()).toEqual([]));
      expect(enqueue.mock.calls.map(([request]) => JSON.parse(request.text.split('\n')[1]).waitId)).toEqual(['first', 'second']);
    } finally { dispatcher?.close(); db.close(); }
  });

  it.each(['cancel', 'cancel-after-lookup', 'clear'])('does not dispatch a matched wake invalidated by %s during queue admission', async invalidation => {
    const db = connect(':memory:', true);
    let generation = 0;
    const admitted = vi.fn();
    const inbox = getTaskInboxIngress();
    const enqueue = vi.fn(async (request: SchedulerQueuedPromptRequest) => {
      if (invalidation === 'cancel') {
        await inbox.cancelWait(condition);
        await request.findDeliveredClientId?.();
      } else if (invalidation === 'cancel-after-lookup') {
        await request.findDeliveredClientId?.();
        await inbox.cancelWait(condition);
      } else {
        await request.findDeliveredClientId?.();
        generation++;
        db.sqlite.exec("UPDATE sessions SET cleared_at = 123 WHERE id = 'task'");
      }
      request.assertDispatchCurrent?.();
      admitted();
      return { clientId: request.clientId! };
    });
    const dispatcher = createTaskInboxWaitDispatcher({
      assertCurrent: () => {},
      captureBoundary: () => { const captured = generation; return () => { if (captured !== generation) throw new Error('cleared'); }; },
      enqueue, persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() },
    });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await inbox.declareWait(condition);
      await inbox.recordWaitObservation(observation);
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      await vi.waitFor(async () => expect(await inbox.pendingWaitWakes()).toEqual([]));
      notifyTaskInboxAvailability(condition.sessionId);
      expect(admitted).not.toHaveBeenCalled();
    } finally { dispatcher.close(); db.close(); }
  });
});

describe('execution terminal waits', () => {
  const condition = { sessionId: 'task', waitId: 'execution-result', clearedAt: null, executorId: 'build' };
  const outcomes: InboxExecutionTerminalOutcome[] = ['completed', 'failed', 'timeout', 'cancelled', 'abnormal-exit'];

  it('matches an early durable terminal to independent waits and rejects conflicting duplicates', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      const fact = { sessionId: 'task', executorId: 'build', eventId: 'exit', clearedAt: null, outcome: 'completed' as const, result: 'done' };
      expect(await inbox.recordExecutionTerminalFact(fact)).toBe(true);
      expect(await inbox.recordExecutionTerminalFact(fact)).toBe(true);
      await expect(inbox.recordExecutionTerminalFact({ ...fact, result: 'different' })).rejects.toThrow();
      expect(await inbox.declareExecutionWait(condition)).toMatchObject({ state: 'matched', matchedEventId: 'exit' });
      expect(await inbox.declareExecutionWait({ ...condition, waitId: 'independent' })).toMatchObject({ state: 'matched' });
      expect(await inbox.pendingWaitWakes()).toHaveLength(2);
      db.sqlite.exec("UPDATE sessions SET cleared_at = 123 WHERE id = 'task'");
      expect(await inbox.pendingWaitWakes()).toHaveLength(0);
      expect(await inbox.recordExecutionTerminalFact(fact)).toBe(false);
    } finally { db.close(); }
  });

  it('matches a terminal arriving after the declaration only to the matching executor', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      await inbox.declareExecutionWait(condition);
      await inbox.declareExecutionWait({ ...condition, waitId: 'other', executorId: 'other-build' });
      const fact = { sessionId: 'task', executorId: 'build', eventId: 'exit', clearedAt: null, outcome: 'failed' as const, result: 'failed' };
      await inbox.recordExecutionTerminalFact(fact);
      await inbox.recordExecutionTerminalFact(fact);
      expect((await inbox.pendingWaitWakes()).map(wake => wake.observation.waitId)).toEqual([condition.waitId]);
      expect(await inbox.readWait({ ...condition, waitId: 'other' })).toMatchObject({ state: 'waiting' });
    } finally { db.close(); }
  });

  it('retains an early execution terminal across database restart', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'task-inbox-terminal-'));
    const file = path.join(folder, 'inbox.sqlite');
    let db = connect(file, true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await getTaskInboxIngress().recordExecutionTerminalFact({ sessionId: 'task', executorId: 'build', eventId: 'exit', clearedAt: null, outcome: 'completed', result: 'done' });
      db.close();
      db = connect(file);
      expect(await getTaskInboxIngress().declareExecutionWait(condition)).toMatchObject({ state: 'matched', matchedEventId: 'exit' });
      expect(await getTaskInboxIngress().pendingWaitWakes()).toHaveLength(1);
    } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it.each(['deleted', 'hard-delete'])('removes terminal facts when the task is %s', async mode => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec(`ALTER TABLE sessions ADD COLUMN title TEXT; ALTER TABLE sessions ADD COLUMN summary TEXT;
        ALTER TABLE sessions ADD COLUMN list_preview TEXT; ALTER TABLE sessions ADD COLUMN list_preview_role TEXT;
        ALTER TABLE sessions ADD COLUMN list_message_count INTEGER; ALTER TABLE sessions ADD COLUMN codex_plan_json TEXT;
        ALTER TABLE sessions ADD COLUMN sdk_session_id TEXT; CREATE TABLE deleted_chat_vector_rows (rowid INTEGER);
        CREATE TABLE embedding_jobs (source TEXT, source_id TEXT); CREATE TABLE auto_review_projections (session_id TEXT, lead_id TEXT);
        CREATE TABLE mcp_app_view_states (session_id TEXT); CREATE TABLE subagent_runs (session_id TEXT); CREATE TABLE session_goals (session_id TEXT);`);
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      await getTaskInboxIngress().recordExecutionTerminalFact({ sessionId: 'task', executorId: 'build', eventId: 'exit', clearedAt: null, outcome: 'completed', result: 'done' });
      if (mode === 'deleted') db.sqlite.exec("UPDATE sessions SET status = 'deleted' WHERE id = 'task'");
      else db.sqlite.exec("DELETE FROM sessions WHERE id = 'task'");
      expect(db.sqlite.prepare('SELECT * FROM task_inbox_execution_terminals').all()).toEqual([]);
    } finally { db.close(); }
  });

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

  it.each(['timeout', 'abnormal-exit'] as const)('recovers early %s across restart and hands it to the existing queue once', async outcome => {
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

describe('persistent task inbox ingress', () => {
  it('uses the background report as the only wake for waits declared before or after its terminal', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      const condition = { sessionId: 'task', executorId: 'run', waitId: 'first', clearedAt: null };
      expect(await inbox.declareExecutionWait(condition)).toMatchObject({ state: 'waiting' });
      const body = JSON.stringify({ sessionId: 'task', text: 'done', sessionClearedAt: null, terminalOutcome: 'completed' });
      await inbox.retain('background-command', 'bgcmd:run', 'owner', body);
      expect(await inbox.readWait(condition)).toMatchObject({ state: 'matched' });
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(await inbox.declareExecutionWait({ ...condition, waitId: 'second' })).toMatchObject({ state: 'matched' });
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(await inbox.read('background-command', 'bgcmd:run')).toMatchObject({ phase: 'pending' });
    } finally { db.close(); }
  });

  it('settles an interrupted observation without asserting that the process exited', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      const condition = { sessionId: 'task', executorId: 'run', waitId: 'wait', clearedAt: null };
      await inbox.declareExecutionWait(condition);
      await inbox.retain('background-command', 'bgcmd:run', 'owner', JSON.stringify({
        sessionId: 'task', text: 'detailed interrupted report', persistedContent: '结果未知', sessionClearedAt: null,
        terminalOutcome: 'observation-lost',
      }));
      expect(await inbox.readWait(condition)).toMatchObject({ state: 'matched', matchedEventId: 'terminal' });
      expect(await inbox.readExecutionTerminal(condition, 'terminal')).toMatchObject({ outcome: 'observation-lost', result: '结果未知' });
      expect(await inbox.pendingWaitWakes()).toEqual([]);
    } finally { db.close(); }
  });

  it('retries a background report as soon as the input boundary becomes available', async () => {
    const db = connect(':memory:', true);
    db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
    let ready = false;
    let onReady: (() => void) | undefined;
    const enqueue = vi.fn(async () => {
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)')
        .run('message', 'task', 'bgcmd:run', 'user', 1);
      return { clientId: 'bgcmd:run' };
    });
    const adapter = createBackgroundCommandInbox({ authority: 'owner', assertCurrent: () => {}, enqueue,
      captureBoundary: () => { if (!ready) throw new Error('not ready'); return () => {}; },
      subscribeBoundaryReady: listener => { onReady = listener; return () => { onReady = undefined; }; },
      persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() } });
    try {
      await adapter.retain({ sessionId: 'task', text: 'done', persistedContent: 'done', sessionClearedAt: null,
        terminalOutcome: 'completed', origin: { kind: 'scheduler', scheduleId: 'bgcmd:run', scheduleName: 'command' }, onAccepted: () => {} });
      await vi.waitFor(() => expect(adapter.status()).toMatchObject([{ state: 'failed' }]));
      expect(enqueue).not.toHaveBeenCalled();
      ready = true;
      onReady?.();
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read('background-command', 'bgcmd:run')).toMatchObject({ phase: 'settled' }));
      expect(enqueue).toHaveBeenCalledOnce();
    } finally { adapter.close(); db.close(); }
    expect(onReady).toBeUndefined();
  });

  it('fences a clear between background report lookup and queue admission', async () => {
    const db = connect(':memory:', true);
    db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
    let generation = 0;
    const admitted = vi.fn();
    const enqueue = vi.fn(async (request: { assertDispatchCurrent?: () => void }) => {
      generation++;
      request.assertDispatchCurrent?.();
      admitted();
      return { clientId: 'bgcmd:run' };
    });
    const adapter = createBackgroundCommandInbox({ authority: 'owner', assertCurrent: () => {}, enqueue,
      captureBoundary: () => { const captured = generation; return () => { if (captured !== generation) throw new Error('cleared'); }; },
      persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() } });
    try {
      await adapter.retain({ sessionId: 'task', text: 'done', persistedContent: 'done', sessionClearedAt: null,
        terminalOutcome: 'completed', origin: { kind: 'scheduler', scheduleId: 'bgcmd:run', scheduleName: 'command' }, onAccepted: () => {} });
      await vi.waitFor(() => expect(adapter.status()).toMatchObject([{ state: 'failed' }]));
      expect(admitted).not.toHaveBeenCalled();
      db.sqlite.exec("UPDATE sessions SET cleared_at = 123 WHERE id = 'task'");
      notifyTaskInboxAvailability('task');
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read('background-command', 'bgcmd:run')).toMatchObject({ phase: 'settled' }));
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(admitted).not.toHaveBeenCalled();
    } finally { adapter.close(); db.close(); }
  });

  it('rejects a background report whose terminal ID conflicts with an existing fact', async () => {
    const db = connect(':memory:', true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active')");
      const inbox = getTaskInboxIngress();
      await inbox.recordExecutionTerminalFact({ sessionId: 'task', executorId: 'run', eventId: 'terminal', clearedAt: null, outcome: 'failed', result: 'old' });
      const report = JSON.stringify({ sessionId: 'task', text: 'new', sessionClearedAt: null, terminalOutcome: 'completed' });
      await expect(inbox.retain('background-command', 'bgcmd:run', 'owner', report)).rejects.toThrow('Execution terminal ID already bound');
      expect(await inbox.read('background-command', 'bgcmd:run')).toBeUndefined();
    } finally { db.close(); }
  });

  it('does not associate an old background report with a cleared session', async () => {
    const db = connect(':memory:', true);
    const enqueue = vi.fn(async () => ({ clientId: 'unexpected' }));
    const adapter = createBackgroundCommandInbox({ authority: 'owner', assertCurrent: () => {}, enqueue,
      persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() } });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status,cleared_at) VALUES ('task','active',123)");
      const inbox = getTaskInboxIngress();
      await adapter.retain({ sessionId: 'task', text: 'done', persistedContent: 'done', sessionClearedAt: null,
        terminalOutcome: 'completed', origin: { kind: 'scheduler', scheduleId: 'bgcmd:run', scheduleName: 'command' }, onAccepted: () => {} });
      expect(db.sqlite.prepare('SELECT * FROM task_inbox_execution_terminals').all()).toEqual([]);
      expect(await inbox.declareExecutionWait({ sessionId: 'task', waitId: 'new', executorId: 'run', clearedAt: 123 })).toMatchObject({ state: 'waiting' });
      await vi.waitFor(async () => expect(await inbox.read('background-command', 'bgcmd:run')).toMatchObject({ phase: 'settled' }));
      expect(enqueue).not.toHaveBeenCalled();
    } finally { adapter.close(); db.close(); }
  });

  it('rolls back the background report if its terminal fact cannot be persisted', async () => {
    const db = connect(':memory:', true);
    db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','active'); CREATE TRIGGER fail_terminal BEFORE INSERT ON task_inbox_execution_terminals BEGIN SELECT RAISE(ABORT, 'terminal write failed'); END;");
    const persisted = vi.fn();
    const adapter = createBackgroundCommandInbox({ authority: 'owner', assertCurrent: () => {},
      enqueue: async () => ({ retry: true as const }), persist: async () => {}, restoreArchived: async () => {}, log: { warn: vi.fn() } });
    try {
      await expect(adapter.retain({ sessionId: 'task', text: 'done', persistedContent: 'done', sessionClearedAt: null,
        terminalOutcome: 'completed', origin: { kind: 'scheduler', scheduleId: 'bgcmd:run', scheduleName: 'command' },
        onAccepted: () => {}, onSnapshotPersisted: persisted })).rejects.toThrow('terminal write failed');
      expect(persisted).not.toHaveBeenCalled();
      expect(await getTaskInboxIngress().read('background-command', 'bgcmd:run')).toBeUndefined();
    } finally { adapter.close(); db.close(); }
  });

  it('restores after a transient read failure and recognizes legacy report identity without replay', async () => {
    const db = connect(':memory:', true);
    const enqueue = vi.fn(async () => ({ clientId: 'unexpected' }));
    const options = { authority: 'owner', assertCurrent: () => {}, enqueue, persist: async () => {}, restoreArchived: vi.fn(async () => {}), log: { warn: vi.fn() } };
    const ingress = getTaskInboxIngress();
    const pending = vi.spyOn(Object.getPrototypeOf(ingress), 'pending').mockRejectedValueOnce(new Error('temporary read failure'));
    let adapter: ReturnType<typeof createBackgroundCommandInbox> | undefined;
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','archived')");
      const origin = { kind: 'scheduler', scheduleId: 'bgcmd:legacy', scheduleName: 'command' };
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,agent_meta,created_at) VALUES (?,?,?,?,?,?)')
        .run('history', 'task', 'old-random-id', 'user', JSON.stringify({ origin }), 1);
      await ingress.retain('background-command', origin.scheduleId, 'owner', JSON.stringify({ sessionId: 'task', text: 'result', persistedContent: 'summary', origin }));
      await ingress.retain('background-command', 'bgcmd:deleted', 'owner', JSON.stringify({ sessionId: 'removed', text: 'result', persistedContent: 'summary', origin: { ...origin, scheduleId: 'bgcmd:deleted' } }));
      adapter = createBackgroundCommandInbox(options);
      await vi.waitFor(async () => {
        expect(await ingress.read('background-command', origin.scheduleId)).toMatchObject({ phase: 'settled' });
        expect(await ingress.read('background-command', 'bgcmd:deleted')).toMatchObject({ phase: 'settled' });
      }, { timeout: 5_000 });
      expect(enqueue).not.toHaveBeenCalled();
      expect(options.restoreArchived).not.toHaveBeenCalled();
      expect(options.log.warn).toHaveBeenCalledWith('Background command inbox restoration failed');
    } finally { adapter?.close(); pending.mockRestore(); db.close(); }
  });

  it('restores an archived report target before delivering and retains a failed restoration for retry', async () => {
    const db = connect(':memory:', true);
    db.sqlite.exec(`
      ALTER TABLE sessions ADD COLUMN title TEXT;
      ALTER TABLE sessions ADD COLUMN summary TEXT;
      ALTER TABLE sessions ADD COLUMN list_preview TEXT;
      ALTER TABLE sessions ADD COLUMN list_preview_role TEXT;
      ALTER TABLE sessions ADD COLUMN list_message_count INTEGER;
      ALTER TABLE sessions ADD COLUMN codex_plan_json TEXT;
      ALTER TABLE sessions ADD COLUMN sdk_session_id TEXT;
      CREATE TABLE embedding_jobs (source TEXT, source_id TEXT);
      CREATE TABLE deleted_chat_vector_rows (rowid INTEGER);
      CREATE TABLE auto_review_projections (session_id TEXT, lead_id TEXT);
      CREATE TABLE mcp_app_view_states (session_id TEXT);
      CREATE TABLE subagent_runs (session_id TEXT);
      CREATE TABLE session_goals (session_id TEXT);
    `);
    const source = 'background-command', clientId = 'bgcmd:archived';
    const restoreArchived = vi.fn(async (sessionId: string, beforeWrite: () => void) => {
      beforeWrite();
      db.sqlite.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run(sessionId);
    }).mockRejectedValueOnce(new Error('temporary restoration failure'));
    const enqueue = vi.fn(async () => {
      expect(db.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get('task')).toBe('active');
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?,?,?,?,?)').run('message', 'task', clientId, 'user', 1);
      return { clientId };
    });
    const adapter = createBackgroundCommandInbox({ authority: 'owner', assertCurrent: () => {}, enqueue,
      persist: async () => {}, restoreArchived, log: { warn: vi.fn() } });
    try {
      db.sqlite.exec("INSERT INTO sessions(id,status) VALUES ('task','archived')");
      const origin = { kind: 'scheduler' as const, scheduleId: clientId, scheduleName: 'command' };
      await adapter.retain({ sessionId: 'task', text: 'result', persistedContent: 'summary', origin, onAccepted: () => {} });
      await vi.waitFor(() => expect(adapter.status()).toMatchObject([{ state: 'failed' }]));
      expect(restoreArchived).toHaveBeenCalledOnce();
      expect(enqueue).not.toHaveBeenCalled();
      expect(await getTaskInboxIngress().read(source, clientId)).toMatchObject({ phase: 'claimed' });
      notifyTaskInboxAvailability('task');
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, clientId)).toMatchObject({ phase: 'settled' }));
      expect(restoreArchived).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenCalledOnce();
    } finally { adapter.close(); db.close(); }
  });

  it('hands off background reports durably while paused and restores with the same delivery identity', async () => {
    const db = connect(':memory:', true);
    const source = 'background-command', clientId = 'bgcmd:run';
    let paused = true;
    const enqueue = vi.fn(async (request: { clientId?: string; sessionId: string }) => {
      expect(request).toMatchObject({ clientId, sessionId: 'task', terminalOutcome: 'completed' });
      if (paused) return { retry: true as const };
      db.sqlite.prepare('INSERT INTO messages(id,session_id,client_id,role,created_at) VALUES (?, ?, ?, ?, ?)').run('message', 'task', clientId, 'user', 1);
      return { clientId };
    });
    const options = { authority: 'owner', assertCurrent: () => {}, enqueue, persist: async () => {}, restoreArchived: vi.fn(async () => {}), log: { warn: vi.fn() } };
    let adapter = createBackgroundCommandInbox(options);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task')");
      const persisted = vi.fn();
      const request = { sessionId: 'task', text: 'result', persistedContent: 'summary', sessionClearedAt: null, terminalOutcome: 'completed' as const, origin: { kind: 'scheduler' as const, scheduleId: clientId, scheduleName: 'command' }, onAccepted: () => {}, onSnapshotPersisted: persisted };
      await adapter.retain(request);
      expect(persisted).toHaveBeenCalledOnce();
      expect(await getTaskInboxIngress().declareExecutionWait({ sessionId: 'task', executorId: 'run', waitId: 'wait-run', clearedAt: null })).toMatchObject({ state: 'matched' });
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce());
      expect(await getTaskInboxIngress().read(source, clientId)).toMatchObject({ phase: 'claimed' });
      expect(JSON.parse((await getTaskInboxIngress().read(source, clientId))!.payload)).toMatchObject({ terminalOutcome: 'completed' });
      expect(adapter.status()).toEqual([expect.objectContaining({ runId: 'run', sessionId: 'task', state: 'retrying', attempts: 1 })]);
      adapter.close();
      paused = false;
      adapter = createBackgroundCommandInbox(options);
      notifyTaskInboxAvailability('task');
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, clientId)).toMatchObject({ phase: 'settled' }));
      expect(enqueue).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(adapter.status()).toEqual([]));
      await adapter.retain(request);
      expect(enqueue).toHaveBeenCalledTimes(2);
    } finally { adapter.close(); db.close(); }
  });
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
      expect(await inbox.cancelPending(first)).toBe(2);
      release();
      await vi.waitFor(async () => expect(await getTaskInboxIngress().read(source, JSON.stringify(['bot', 'first']))).toMatchObject({ phase: 'settled' }));
      inbox.close(); db.close(); db = connect(file);
      process.mockClear(); inbox = create();
      await inbox.restore();
      expect(process.mock.calls.map(([event]) => event.messageId)).toEqual(['other']);
    } finally { release(); inbox.close(); db.close(); rmSync(folder, { force: true, recursive: true }); }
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
    legacy.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER); CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);');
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

  it.each(['pending', 'claimed'] as const)('recovers a persisted cancellation before %s input can replay', async phase => {
    const folder = mkdtempSync(path.join(tmpdir(), 'hook-cancel-restart-'));
    const file = path.join(folder, 'test.sqlite');
    const ledgerFile = path.join(folder, 'ledger.json');
    const openLedger = () => createHookRequestLedger({ filePath: ledgerFile, log: { warn: () => {} } });
    let db = connect(file, true);
    try {
      const inbox = getTaskInboxIngress();
      const frame = makeTaskDispatch({ requestId: 'cancelled', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'private' });
      const row = await inbox.retain('hook:channel', frame.payload.requestId, 'binding', serializeHookInput(frame));
      if (phase === 'claimed') {
        const ticket = hookInboxTicket(inbox, row, readHookInput(row.payload), () => {}, 'old-host');
        expect(await ticket.bindTarget('task', true)).toBe(true);
        expect(await ticket.claim()).toBe(true);
      }
      expect(openLedger().recordCancellation!(row.source, row.messageId)).toBe(true);
      db.close(); db = connect(file);
      const restored = getTaskInboxIngress();
      const [saved] = await restored.pending(row.source, true);
      const ledger = openLedger();
      const status = () => ledger.cancellationStatus!(saved.source, saved.messageId);
      expect(await reconcileHookCancellation(restored, saved, status, () => true, () => {}, () => true)).toBe(true);
      expect((await restored.read(row.source, row.messageId))?.phase).toBe(phase);
      expect(await reconcileHookCancellation(restored, saved, status, () => false, () => {})).toBe(true);
      expect((await restored.read(row.source, row.messageId))?.phase).toBe(phase);
      expect(await reconcileHookCancellation(restored, saved, status, () => false, () => {}, () => true)).toBe(true);
      db.close(); db = connect(file);
      expect(await getTaskInboxIngress().read(row.source, row.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      expect(openLedger().cancellationStatus!(row.source, row.messageId)).toBe('cancelled');
      expect(openLedger().cancellationStatus!('other-account', row.messageId)).toBe('clear');
    } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it('seals the queued input after the admission trigger removed its Hook payload and the process restarted', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'hook-queue-cancel-'));
    const file = path.join(folder, 'test.sqlite');
    const ledgerFile = path.join(folder, 'ledger.json');
    const openLedger = () => createHookRequestLedger({ filePath: ledgerFile, log: { warn: () => {} } });
    let db = connect(file, true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task')");
      const inbox = getTaskInboxIngress();
      const frame = makeTaskDispatch({ requestId: 'queue-cancel', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'private' });
      const row = await inbox.retain('hook:channel', frame.payload.requestId, 'binding', serializeHookInput(frame));
      const ticket = hookInboxTicket(inbox, row, readHookInput(row.payload), () => {}, 'old-host');
      expect(await ticket.bindTarget('task', false)).toBe(true);
      const clientId = ticket.inputClientId!;
      expect(await ticket.claim()).toBe(true);
      const queued = { clientId, text: 'private', persistedContent: 'private', chatMessage: {}, createOpts: { agentKind: 'pi' } };
      db.sqlite.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)').run('task', JSON.stringify([queued]), 1);
      expect(await inbox.read(row.source, row.messageId)).toMatchObject({ phase: 'settled', payload: '' });
      expect(openLedger().recordCancellation!(row.source, row.messageId)).toBe(true);
      db.close(); db = connect(file);
      expect(await getPersistedInputClientIds('task', [clientId])).toEqual(new Set());
      await reconcileHookQueueCancellations('task', [clientId], openLedger(), () => {});
      db.close(); db = connect(file);
      expect(await getPersistedInputClientIds('task', [clientId])).toEqual(new Set([clientId]));
      expect(db.sqlite.prepare('SELECT role FROM messages WHERE session_id = ? AND client_id = ?').get('task', clientId)).toEqual({ role: 'message_tombstone' });
    } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it('removes a restored queued input immediately and persists its cancellation across restart', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'hook-live-queue-cancel-'));
    const file = path.join(folder, 'test.sqlite');
    const ledgerFile = path.join(folder, 'ledger.json');
    const openLedger = () => createHookRequestLedger({ filePath: ledgerFile, log: { warn: () => {} } });
    let db = connect(file, true);
    try {
      db.sqlite.exec("INSERT INTO sessions(id) VALUES ('task')");
      const inbox = getTaskInboxIngress();
      const frame = makeTaskDispatch({ requestId: 'live-cancel', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'private' });
      const row = await inbox.retain('hook:channel', frame.payload.requestId, 'binding', serializeHookInput(frame));
      const ticket = hookInboxTicket(inbox, row, readHookInput(row.payload), () => {}, 'old-host');
      expect(await ticket.bindTarget('task', false)).toBe(true);
      const clientId = ticket.inputClientId!;
      expect(await ticket.claim()).toBe(true);
      const queued = { clientId, text: 'private', persistedContent: 'private', chatMessage: {}, createOpts: { agentKind: 'pi' } };
      db.sqlite.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,?)').run('task', JSON.stringify([queued]), 1);
      await reconcileHookQueueCancellations('task', [clientId], openLedger(), () => {});
      expect(cachedHookQueueTarget(row.source, row.messageId)).toEqual({ sessionId: 'task', clientId });
      expect(openLedger().recordCancellation!(row.source, row.messageId)).toBe(true);
      const live = [clientId];
      const cancel = cancelHookQueueDelivery('task', clientId, () => {}, () => { live.splice(0, 1); }, async () => {});
      expect(live).toEqual([]);
      await cancel;
      db.close(); db = connect(file);
      expect(cachedHookQueueTarget(row.source, row.messageId)).toBeUndefined();
      expect(await getPersistedInputClientIds('task', [clientId])).toEqual(new Set([clientId]));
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

  it.each(['bind', 'claim', 'seal'] as const)('settles a persisted %s with a lost response before restart', async (operation) => {
    const folder = mkdtempSync(path.join(tmpdir(), 'hook-settle-'));
    const file = path.join(folder, 'test.sqlite');
    let db = connect(file, true);
    try {
      const inbox = getTaskInboxIngress();
      const frame = makeTaskDispatch({ requestId: operation, externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'hello' });
      const row = await inbox.retain('hook:channel', operation, 'binding', serializeHookInput(frame));
      const ticket = hookInboxTicket(inbox, row, readHookInput(row.payload), () => {}, 'host');
      if (operation === 'bind') {
        const update = inbox.updatePayload.bind(inbox);
        vi.spyOn(inbox, 'updatePayload').mockImplementationOnce(async (...args) => { await update(...args); throw new Error('lost'); });
        await expect(ticket.bindTarget('task', true)).rejects.toThrow('lost');
      } else {
        expect(await ticket.bindTarget('task', true)).toBe(true);
        if (operation === 'claim') {
          const claim = inbox.claim.bind(inbox);
          vi.spyOn(inbox, 'claim').mockImplementationOnce(async (...args) => { await claim(...args); throw new Error('lost'); });
          await expect(ticket.claim()).rejects.toThrow('lost');
        } else {
          expect(await ticket.claim()).toBe(true);
          const update = inbox.updateClaim.bind(inbox);
          vi.spyOn(inbox, 'updateClaim').mockImplementationOnce(async (...args) => { await update(...args); throw new Error('lost'); });
          await expect(ticket.sealClaim!()).rejects.toThrow('lost');
        }
      }
      expect(await ticket.settle()).toBe(true);
      db.close(); db = connect(file);
      const reopened = getTaskInboxIngress();
      expect(await reopened.pending(row.source, true)).toEqual([]);
      expect(await reopened.read(row.source, row.messageId)).toMatchObject({ phase: 'settled', payload: '' });
    } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  it('recognizes its own committed Hook claim after a lost response but rejects other tickets', async () => {
    const db = connect(':memory:', true);
    try {
      const inbox = getTaskInboxIngress();
      const frame = makeTaskDispatch({ requestId: 'lost-claim-response', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'hello' });
      const row = await inbox.retain('hook:channel', frame.payload.requestId, 'binding', serializeHookInput(frame));
      const ticket = hookInboxTicket(inbox, row, readHookInput(row.payload), () => {}, 'host');
      expect(await ticket.bindTarget('task', true)).toBe(true);
      const bound = (await inbox.read(row.source, row.messageId))!;
      const competitor = hookInboxTicket(inbox, bound, readHookInput(bound.payload), () => {}, 'host');
      const claim = inbox.claim.bind(inbox);
      vi.spyOn(inbox, 'claim').mockImplementationOnce(async (...args) => {
        expect(await claim(...args)).toBe(true);
        throw new Error('claim response lost');
      });
      await expect(ticket.claim()).rejects.toThrow('claim response lost');
      const current = (await inbox.read(row.source, row.messageId))!;
      expect(current.phase).toBe('claimed');
      expect(await competitor.claim()).toBe(false);
      expect(await ticket.claim()).toBe(true);
      expect(await inbox.read(row.source, row.messageId)).toEqual(current);
      const recovered = hookInboxTicket(inbox, current, readHookInput(current.payload), () => {}, 'host');
      expect(await recovered.claim()).toBe(false);
      expect(await ticket.sealClaim!()).toBe(true);
      expect(await ticket.settle()).toBe(true);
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
      replyThread: { rootMessageId: 'root', threadId: 'thread', parentMessageId: 'parent' } };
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
      expect(process.mock.calls[0][0]).toMatchObject({ messageId: 'thread-one', scopeKey: thread.scopeKey, replyThread: thread.replyThread });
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
