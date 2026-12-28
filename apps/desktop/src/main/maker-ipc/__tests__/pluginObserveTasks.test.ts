import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import { beginAppSessionBoundary } from '../../appSessionState.js';
import { handlePluginObserveRequest } from '../../cindy-brain/pluginObserveSlot.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbTransport } from '../../localDb/client/DbTransport.js';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy.js';
import { getSessionInterruptionBootAt, setHostAutoContinuePendingRegistry, setSessionInterruptionBootAtForTests } from '../../localDb/sessionInterruptionBoot.js';

const mocks = vi.hoisted(() => ({
  stat: vi.fn<(path: string) => Promise<{ isDirectory(): boolean }>>(),
  phases: new Map<string, { phase: string; attention: boolean }>(),
  snapshots: vi.fn<() => Map<string, { phase: string; attention: boolean }>>(),
}));
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>(), stat: mocks.stat }));
vi.mock('../../agent-island/current.js', () => ({
  getAgentIslandService: () => ({ getSessionActivityFlags: mocks.snapshots }),
}));

import { assertPluginObservableTask, listPluginObserveTasks, listPluginSessionStatuses } from '../pluginObserveTasks.js';
import { OrcaWorkerPermissionConfirmBridge } from '../orcaWorkerPermissionConfirmBridge.js';
import { setSessionActivityProvisioningLookup, setSessionActivityWorkerPermissionLookup } from '../sessionActivityProjection.js';

let db: Database.Database;
let client: DbClient;
const readRows = ({ sql, params, named }: { sql: string; params: unknown[]; named?: boolean }) =>
  db.prepare(sql).raw(!named).all(...params);
const readDb = vi.fn(readRows);

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT 'New Maker', working_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project', status TEXT NOT NULL DEFAULT 'active',
      agent_kind TEXT NOT NULL DEFAULT 'cc', source TEXT NOT NULL DEFAULT 'desktop', orca_role TEXT, orca_remote_lead TEXT,
      remote_host_id TEXT, agent_device_id TEXT, hidden_at INTEGER, side_chat_promoted INTEGER NOT NULL DEFAULT 0,
      active_turn_started_at INTEGER, last_turn_ended_at INTEGER, cleared_at INTEGER,
      last_activity_at INTEGER, user_send_at INTEGER, updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_sessions_workdir_created ON sessions(working_dir, created_at, id);
    CREATE INDEX idx_sessions_workspace_kind ON sessions(workspace_kind);
    CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL);
    INSERT INTO recent_workdirs VALUES ('/repo', 2), ('/gone', 1);
    CREATE TABLE messages (session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER);
    CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
    CREATE INDEX idx_messages_rewind_at ON messages(rewind_at);
    CREATE INDEX idx_messages_active_error_tail ON messages(session_id, created_at) WHERE role = 'error' AND rewind_at IS NULL;
    CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE);
    CREATE TABLE schedules (id TEXT PRIMARY KEY, source TEXT NOT NULL);
    CREATE TABLE schedule_runs (id TEXT PRIMARY KEY, schedule_id TEXT, session_id TEXT, fired_at INTEGER,
      status TEXT, read_at INTEGER, pre_run_hook_result TEXT, error_msg TEXT, cost_attribution TEXT, result_text TEXT);
    CREATE TABLE schedule_session_latest_runs (session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
    CREATE INDEX idx_schedule_runs_session_latest ON schedule_runs(session_id, fired_at DESC, id DESC) WHERE session_id IS NOT NULL;
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, session_id TEXT NOT NULL, execution_device_id TEXT);
  `);
  readDb.mockClear();
  const transport: DbTransport = {
    async send<R>(op: string, args: unknown) {
      if (op !== 'rawAll') throw new Error(`Unexpected DB operation ${op}`);
      return readDb(args as Parameters<typeof readDb>[0]) as R;
    },
    on() {},
    onTerminated() {},
    async close() {},
  };
  const unexpected = (): never => { throw new Error('Expected a Drizzle read'); };
  client = {
    drizzle: createDrizzleProxy(transport),
    async query<T>(sql: string, params: unknown[] = []) { return readDb({ sql, params, named: true }) as T[]; },
    queryOne: unexpected, exec: unexpected, tx: unexpected,
    vecAvailable: false, async dispose() {},
  };
  setCurrentDbClient(client, 'test-user');
  mocks.stat.mockReset().mockImplementation(async path => ({ isDirectory: () => path !== '/gone' }));
  mocks.phases.clear();
  mocks.snapshots.mockReset().mockImplementation(() => mocks.phases);
});
afterEach(() => {
  clearCurrentDbClient();
  db.close();
});

function insert(id: string, workingDir: string | null, updatedAt: number, extra = '') {
  db.prepare('INSERT INTO sessions (id, title, working_dir, updated_at) VALUES (?, ?, ?, ?)').run(id, `title ${id}`, workingDir, updatedAt);
  if (extra) db.prepare(`UPDATE sessions SET ${extra} WHERE id = ?`).run(id);
}

it('lists registered project metadata and looks up known ordinary session IDs across workspaces', async () => {
  insert('recent', '/repo', 30);
  insert('worktree', '/repo/.cindy-worktrees/branch', 10, 'last_activity_at = 50');
  insert('archived', '/repo', 20, "status = 'archived'");
  insert('other-project', '/elsewhere', 99);
  insert('deleted', '/repo', 99, "status = 'deleted'");
  insert('dialogue', null, 99, "workspace_kind = 'dialogue'");
  insert('hidden', '/repo', 99, 'hidden_at = 1');
  insert('worker', '/repo', 99, "orca_role = 'worker'");
  insert('assigned-worker', '/repo', 99);
  db.prepare('UPDATE sessions SET orca_remote_lead = ? WHERE id = ?')
    .run(JSON.stringify({ leadDeviceId: 'desktop', leadSessionId: 'lead', workerLabel: 'reviewer' }), 'assigned-worker');
  await expect(assertPluginObservableTask('assigned-worker')).rejects.toThrow('TARGET_UNAVAILABLE');
  insert('review', '/repo', 99, "source = 'review'");
  insert('plugin-page', '/repo', 99, "source = 'plugin-page'");
  insert('remote', '/repo', 99, "remote_host_id = 'ssh-host'");
  insert('device', '/repo', 99, "agent_device_id = 'other'");
  insert('shared-agent', '/repo', 40, "agent_device_id = 'share:s1'");
  insert('bot', '/repo', 99);
  insert('bot-source', null, 99, "source = 'bot'");
  db.exec("INSERT INTO bot_session_links VALUES ('link', 'bot')");
  mocks.phases.set('recent', { phase: 'running', attention: false });
  mocks.phases.set('missing', { phase: 'running', attention: false });
  mocks.phases.set('worktree', { phase: 'needs-interaction', attention: true });

  const tasks = await listPluginObserveTasks('/repo');

  expect(tasks).toEqual([
    { id: 'device', title: 'title device', agentKind: 'cc', archived: false, status: 'idle', lastActivityAt: 99 },
    { id: 'worktree', title: 'title worktree', agentKind: 'cc', archived: false, status: 'awaiting', lastActivityAt: 50 },
    { id: 'shared-agent', title: 'title shared-agent', agentKind: 'cc', archived: false, status: 'idle', lastActivityAt: 40 },
    { id: 'recent', title: 'title recent', agentKind: 'cc', archived: false, status: 'running', lastActivityAt: 30 },
    { id: 'archived', title: 'title archived', agentKind: 'cc', archived: true, status: 'idle', lastActivityAt: 20 },
  ]);

  insert('private-side-chat', '/repo', 99, "source = 'side-chat'");
  insert('promoted', '/repo', 99, "source = 'side-chat', side_chat_promoted = 1");
  mocks.stat.mockClear();
  readDb.mockClear();
  const statuses = await listPluginSessionStatuses([
    'dialogue', 'missing', 'recent', 'other-project', 'remote', 'device', 'shared-agent', 'archived',
    'deleted', 'hidden', 'worker', 'assigned-worker', 'review', 'plugin-page', 'bot', 'bot-source', 'private-side-chat', 'promoted',
  ]);
  expect(statuses).toEqual([
    { id: 'dialogue', status: 'idle' }, { id: 'recent', status: 'running' },
    { id: 'other-project', status: 'idle' }, { id: 'remote', status: 'idle' },
    { id: 'device', status: 'idle' }, { id: 'shared-agent', status: 'idle' },
    { id: 'archived', status: 'idle' }, { id: 'promoted', status: 'idle' },
  ]);
  expect(mocks.stat).not.toHaveBeenCalled();
  expect(JSON.stringify(readDb.mock.results)).not.toContain('worktree');
  const plans = readDb.mock.calls.flatMap(([{ sql, params }]) =>
    db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail));
  expect(plans).toEqual(expect.arrayContaining([
    expect.stringMatching(/SEARCH sessions USING .*INDEX .*\(id=\?\)/),
    expect.stringContaining('SEARCH tail USING INDEX idx_messages_session_created'),
    expect.stringContaining('SEARCH messages USING INTEGER PRIMARY KEY'),
  ]));
});

it.each([0, 50])('projects only the 200 most recent visible tasks with %i unrelated projects', async projectCount => {
  const register = db.prepare('INSERT INTO recent_workdirs VALUES (?, 3)');
  db.transaction(() => {
    for (let i = 0; i < projectCount; i++) {
      register.run('/other-' + i);
      for (let j = 0; j < 20; j++) insert(`unrelated-${i}-${j}`, '/other-' + i, 5_000);
    }
    for (let i = 0; i < 205; i++) insert('task-' + i, '/repo', i);
  })();
  insert('prefix', '/repo-extra', 999);
  insert('nested', '/repo/sub', 999);
  insert('hidden', '/repo', 999, 'hidden_at = 1');
  insert('old', '/repo', 999, 'last_activity_at = 0, user_send_at = 900');
  insert('legacy', '/repo/.xdt-worktrees/a', 1, 'user_send_at = 500');
  insert('conventional', '/repo/.claude/worktrees/b', 1, 'last_activity_at = 600');
  const assertAuthorized = vi.fn();
  const response = await handlePluginObserveRequest(
    { projectTasks: listPluginObserveTasks, openTask: vi.fn() },
    { kind: 'project-tasks', project: '/repo' }, assertAuthorized,
  );
  expect(assertAuthorized).toHaveBeenCalledOnce();
  if (!response.ok || !response.data.tasks) throw new Error('Expected project tasks');
  expect(response.data.tasks.map(task => task.id)).toEqual([
    'conventional', 'legacy', ...Array.from({ length: 198 }, (_, i) => 'task-' + (204 - i)),
  ]);
  expect(mocks.stat).toHaveBeenCalledExactlyOnceWith('/repo');
  expect(readDb.mock.results.slice(0, 3).map(result => result.value.length)).toEqual([1, 5, 200]);
  expect(JSON.stringify(readDb.mock.results)).not.toContain('unrelated-');
  const plans = readDb.mock.calls.slice(0, 3).flatMap(([{ sql, params }]) =>
    db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail));
  expect(plans).toEqual(expect.arrayContaining([
    expect.stringContaining('idx_sessions_workdir_created (working_dir>?)'),
    expect.stringContaining('idx_sessions_workdir_created (working_dir=?)'),
  ]));
  expect(plans.some(plan => plan.startsWith('SCAN sessions'))).toBe(false);
});

it('checks only registered aliases, and rejects a changed owner before the next filesystem probe', async () => {
  db.exec("INSERT INTO recent_workdirs VALUES ('/gone/.worktrees/live', 3)");
  insert('alias', '/gone/.worktrees/live', 1);
  await expect(listPluginObserveTasks('/gone')).resolves.toMatchObject([{ id: 'alias' }]);
  expect(mocks.stat.mock.calls).toEqual([['/gone'], ['/gone/.worktrees/live']]);
  mocks.stat.mockClear().mockImplementationOnce(async () => {
    setCurrentDbClient(client, 'other-owner');
    return { isDirectory: () => false };
  });
  await expect(listPluginObserveTasks('/gone')).rejects.toThrow('PERMISSION_DENIED');
  expect(mocks.stat).toHaveBeenCalledExactlyOnceWith('/gone');
});

it('retains platform-specific case, separator and worktree grouping for drive and UNC paths', async () => {
  for (const root of ['C:/RÉPO', '//server/RÉPO']) {
    db.prepare('INSERT INTO recent_workdirs VALUES (?, 3)').run(root);
    insert(root, root + '/.cindy-worktrees/a', 2);
    insert(root + '-case', root.toLowerCase().replaceAll('/', '\\'), 1);
    const tasks = await listPluginObserveTasks(root + '/');
    expect(tasks.map(task => task.id)).toEqual(process.platform === 'win32' ? [root, root + '-case'] : [root]);
  }
  expect(mocks.stat.mock.calls).toEqual([['C:/RÉPO'], ['//server/RÉPO']]);
});

it('projects worktree creation and failure only for active records', async () => {
  insert('queued', '/repo', 1);
  insert('failed', '/repo', 2);
  insert('archived', '/repo', 3, "status = 'archived'");
  mocks.phases.set('failed', { phase: 'needs-interaction', attention: true });
  setSessionActivityProvisioningLookup(id => id === 'queued'
    ? { sessionId: id, startedAt: 1, status: 'provisioning', stage: 'queued' }
    : { sessionId: id, startedAt: 1, status: 'failed', error: 'fixture worktree failure' });
  onTestFinished(() => setSessionActivityProvisioningLookup(null));
  const expected = [{ id: 'archived', status: 'idle' }, { id: 'failed', status: 'error' }, { id: 'queued', status: 'running' }];
  const ids = expected.map(row => row.id);
  expect(await listPluginSessionStatuses(ids)).toEqual(expected);
  expect((await listPluginObserveTasks('/repo')).map(({ id, status }) => ({ id, status }))).toEqual(expected);
  setSessionActivityProvisioningLookup(null);
  expect(await listPluginSessionStatuses(ids)).toEqual([
    { id: 'archived', status: 'idle' }, { id: 'failed', status: 'awaiting' }, { id: 'queued', status: 'idle' },
  ]);
});

it('reads a pending Desktop Worker permission until its owner changes or the card settles', async () => {
  insert('lead', '/repo', 1);
  const bridge = new OrcaWorkerPermissionConfirmBridge({ broadcast: () => {} });
  setSessionActivityWorkerPermissionLookup(id => bridge.hasPendingForSession(id));
  onTestFinished(() => {
    bridge.cleanupForSession('lead', 'session_closed');
    setSessionActivityWorkerPermissionLookup(null);
  });
  const request = () => {
    const owner = getCurrentDbClientSnapshot();
    return bridge.request('lead', { title: 'Worker permission', description: 'Fixture' },
      () => owner !== null && getCurrentDbClientSnapshot() === owner);
  };
  const read = () => listPluginSessionStatuses(['lead']);
  const waiting = [{ id: 'lead', status: 'awaiting' }];
  const completed = [{ id: 'lead', status: 'done' }];
  const confirmation = request();
  mocks.phases.set('lead', { phase: 'running', attention: false });
  expect(await read()).toEqual(waiting);
  mocks.phases.set('lead', { phase: 'error', attention: true });
  expect(await read()).toEqual([{ id: 'lead', status: 'error' }]);
  mocks.phases.set('lead', { phase: 'completed', attention: true });
  expect(await listPluginSessionStatuses(['lead'], 'device-link')).toEqual(waiting);
  expect((await listPluginObserveTasks('/repo'))[0].status).toBe('awaiting');
  expect(await listPluginSessionStatuses(['lead'], 'device-link', () => new Map())).toEqual([{ id: 'lead', status: 'idle' }]);
  bridge.resolve(bridge.pendingSnapshots('lead')[0].request.requestId, { kind: 'permission', behavior: 'deny' });
  await expect(confirmation).resolves.toMatchObject({ confirmed: false });
  expect(await read()).toEqual(completed);

  void request();
  setCurrentDbClient(client, 'next-owner');
  expect(await read()).toEqual(completed);
});

it('returns only still-visible local rows after reading their sidebar activity', async () => {
  for (const id of ['first', 'hidden', 'companion', 'last']) insert(id, '/repo', 1);
  mocks.snapshots.mockImplementationOnce(() => {
    db.prepare('UPDATE sessions SET hidden_at = 1 WHERE id = ?').run('hidden');
    db.prepare('INSERT INTO bot_session_links VALUES (?, ?)').run('link', 'companion');
    return new Map();
  });
  await expect(listPluginSessionStatuses(['last', 'companion', 'hidden', 'first'])).resolves.toEqual([
    { id: 'last', status: 'idle' }, { id: 'first', status: 'idle' },
  ]);
});

it('lifts local worker error and awaiting onto the lead with one batched activity read', async () => {
  for (const id of ['lead-wait', 'lead-error', 'lead-remote', 'lead-done']) insert(id, '/repo', 1, "orca_role = 'lead'");
  for (const id of ['w-wait', 'w-error', 'w-remote', 'w-old']) insert(id, '/repo', 1, "orca_role = 'worker'");
  db.exec(`
    INSERT INTO orca_teams VALUES ('t1', 'lead-wait', 'active'), ('t2', 'lead-error', 'active'), ('t3', 'lead-remote', 'active'), ('t4', 'lead-done', 'completed');
    INSERT INTO orca_workers VALUES ('1', 't1', 'w-wait', NULL), ('2', 't2', 'w-error', NULL), ('3', 't3', 'w-remote', 'other-pc'), ('4', 't4', 'w-old', NULL);
  `);
  mocks.phases.set('lead-error', { phase: 'running', attention: false });
  for (const id of ['w-wait', 'w-remote', 'w-old']) mocks.phases.set(id, { phase: 'needs-interaction', attention: true });
  mocks.phases.set('w-error', { phase: 'error', attention: true });

  const status = new Map((await listPluginObserveTasks('/repo')).map((task) => [task.id, task.status]));

  expect(Object.fromEntries(status)).toEqual({ 'lead-wait': 'awaiting', 'lead-error': 'error', 'lead-remote': 'idle', 'lead-done': 'idle' });
  expect(mocks.snapshots).toHaveBeenCalledTimes(1);
  const ids = ['lead-remote', 'lead-error', 'lead-done', 'lead-wait'];
  await expect(listPluginSessionStatuses([...ids, 'w-error'])).resolves.toEqual(ids.map(id => ({ id, status: status.get(id) })));
  expect(mocks.snapshots).toHaveBeenCalledTimes(2);
});

it('rejects unregistered or missing projects and opens only listable tasks', async () => {
  insert('task', '/repo', 1);
  insert('shared-agent', '/repo', 1, "agent_device_id = 'share:s1'");
  insert('ssh', '/repo', 1, "remote_host_id = 'ssh-host'");
  insert('worker', '/repo', 1, "orca_role = 'worker'");
  insert('unregistered', '/elsewhere', 1);
  await expect(listPluginObserveTasks('/elsewhere')).rejects.toThrow('TARGET_UNAVAILABLE');
  await expect(listPluginObserveTasks('/gone')).rejects.toThrow('TARGET_UNAVAILABLE');
  await expect(assertPluginObservableTask('task')).resolves.toBeUndefined();
  await expect(assertPluginObservableTask('shared-agent')).resolves.toBeUndefined();
  await expect(assertPluginObservableTask('ssh')).rejects.toThrow('TARGET_UNAVAILABLE');
  await expect(assertPluginObservableTask('worker')).rejects.toThrow('TARGET_UNAVAILABLE');
  await expect(assertPluginObservableTask('unregistered')).rejects.toThrow('TARGET_UNAVAILABLE');
  await expect(assertPluginObservableTask('missing')).rejects.toThrow('TARGET_UNAVAILABLE');
});

it('batches visible terminal hints and preserves native completion, interruption, clear and rewind semantics', async () => {
  const errors = [
    ['malformed', 'private-error-body', 'error'],
    ['dismissed', '{"dismissed":true}', 'idle'],
    ['number', '{"dismissed":1}', 'idle'],
    ['string', '{"dismissed":"true"}', 'error'],
    ['last-dismissal', '{"dismissed":false,"dismissed":true}', 'error'],
    ['last-reopened', '{"dismissed":true,"dismissed":false}', 'idle'],
    ['non-text', Buffer.from('{"dismissed":true}'), 'idle'],
  ] as const;
  const message = db.prepare('INSERT INTO messages (session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?)');
  const now = Date.now();
  for (const [id, content] of errors) {
    insert(id, '/repo', 1);
    message.run(id, 'error', content, now, null);
  }
  insert('completed', null, 1, "workspace_kind = 'dialogue', active_turn_started_at = 10, last_turn_ended_at = 20");
  message.run('completed', 'error', 'private-error-body', 20, null);
  message.run('completed', 'assistant', 'private-assistant-body', 20, null);
  message.run('completed', 'error', 'private-error-body', 21, 22);
  insert('cleared', '/repo', 1, 'active_turn_started_at = 10, cleared_at = 20');
  message.run('cleared', 'error', 'private-error-body', 20, null);
  insert('interrupted', '/repo', 1, 'active_turn_started_at = 21, last_turn_ended_at = 19, cleared_at = 20');
  insert('unread', '/repo', 1);
  message.run('unread', 'error', 'private-error-body', now, null);
  mocks.phases.set('unread', { phase: 'completed', attention: true });

  db.function('error_content', (role, content) => {
    if (role !== 'error') throw new Error('Ordinary message body read');
    return content;
  });
  db.exec(`ALTER TABLE messages RENAME TO stored_messages;
    CREATE VIEW messages AS SELECT rowid, session_id, role, error_content(role, content) AS content,
      agent_meta, created_at, rewind_at FROM stored_messages;`);
  const ids = [...errors.map(([id]) => id), 'completed', 'cleared', 'interrupted', 'unread'];
  const statuses = await listPluginSessionStatuses(ids);
  expect(statuses).toEqual([
    ...errors.map(([id, , status]) => ({ id, status })),
    { id: 'completed', status: 'idle' }, { id: 'cleared', status: 'idle' },
    { id: 'interrupted', status: 'error' }, { id: 'unread', status: 'error' },
  ]);
  expect(readDb.mock.calls).toHaveLength(3);
  expect(JSON.stringify(readDb.mock.results)).not.toContain('private-');
  readDb.mockClear();
  await expect(listPluginSessionStatuses(ids, 'device-link')).resolves.toEqual(statuses);
  expect(readDb.mock.calls).toHaveLength(2);

  db.prepare('UPDATE stored_messages SET content = ? WHERE session_id = ?').run('{"dismissed":true}', 'unread');
  await expect(listPluginSessionStatuses(['unread'])).resolves.toEqual([{ id: 'unread', status: 'done' }]);
});

it('combines unread schedule results with live waiting and running states', async () => {
  const run = db.prepare('INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, status) VALUES (?, ?, ?, 1, ?)');
  for (const [id, result] of [['completed', 'success'], ['running', 'success'], ['waiting', 'success'], ['failure', 'failed']] as const) {
    insert(id, null, 1, "workspace_kind = 'dialogue'");
    db.prepare("INSERT INTO schedules VALUES (?, 'user')").run(id);
    run.run(id, id, id, result);
    db.prepare('INSERT INTO schedule_session_latest_runs VALUES (?, ?)').run(id, id);
  }
  mocks.phases.set('running', { phase: 'running', attention: false });
  mocks.phases.set('waiting', { phase: 'needs-interaction', attention: false });
  mocks.phases.set('failure', { phase: 'running', attention: false });
  await expect(listPluginSessionStatuses(['completed', 'running', 'waiting', 'failure'])).resolves.toEqual([
    { id: 'completed', status: 'done' }, { id: 'running', status: 'running' },
    { id: 'waiting', status: 'awaiting' }, { id: 'failure', status: 'error' },
  ]);
});

it.each([
  ['project tasks', () => listPluginObserveTasks('/repo')],
  ['session statuses', () => listPluginSessionStatuses(['task'])],
] as const)('rejects %s if the account changes while projecting the result', async (_name, read) => {
  insert('task', '/repo', 1);
  mocks.snapshots.mockImplementationOnce(() => {
    setCurrentDbClient({ ...client, get drizzle(): DbClient['drizzle'] { throw new Error('Read from another account'); } }, 'other-user');
    return new Map();
  });
  await expect(read()).rejects.toThrow('PERMISSION_DENIED');
});

const ownerChangeDuringStatusRead = [
  { stage: 'task rows', query: 1, teardown: false },
  { stage: 'worker rows', query: 2, teardown: false },
  { stage: 'error-tail rows', query: 3, teardown: false },
  { stage: 'error-tail rows during teardown before the DB changes', query: 3, teardown: true },
] as const;

it.each([...ownerChangeDuringStatusRead.flatMap(scenario => [
  { ...scenario, query: scenario.query + 2, entry: 'project tasks', read: () => listPluginObserveTasks('/repo') },
  { ...scenario, entry: 'session statuses', read: () => listPluginSessionStatuses(['lead']) },
]), ...['registration', 'working directories'].map((stage, index) => ({
  stage, query: index + 1, teardown: false, entry: 'project tasks', read: () => listPluginObserveTasks('/repo'),
}))])('does not project an interruption after $entry loses its owner during $stage', async ({ read, query, teardown }) => {
  insert('lead', '/repo', 1, "orca_role = 'lead', active_turn_started_at = 100");
  insert('worker', '/repo', 1, "orca_role = 'worker'");
  db.exec("INSERT INTO orca_teams VALUES ('team', 'lead', 'active'); INSERT INTO orca_workers VALUES ('worker-row', 'team', 'worker', NULL)");
  const isPending = vi.fn(() => true);
  const bootAt = getSessionInterruptionBootAt();
  setSessionInterruptionBootAtForTests(200);
  setHostAutoContinuePendingRegistry({ isPending, noteTurnEnded: () => false, noteVisibilityLost: () => false });
  onTestFinished(() => {
    setSessionInterruptionBootAtForTests(bootAt);
    setHostAutoContinuePendingRegistry(null);
  });
  for (let index = 1; index < query; index += 1) readDb.mockImplementationOnce(readRows);
  readDb.mockImplementationOnce((request) => {
    const rows = readRows(request);
    if (teardown) onTestFinished(beginAppSessionBoundary());
    else setCurrentDbClient(client, 'next-owner');
    return rows;
  });

  await expect(read()).rejects.toThrow('PERMISSION_DENIED');
  expect(readDb.mock.calls).toHaveLength(query);
  expect(isPending).not.toHaveBeenCalled();
});
