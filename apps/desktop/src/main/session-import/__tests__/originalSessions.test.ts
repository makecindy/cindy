import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AcpAuthRequiredError, AcpRpcError, type AcpHistoryMessage, type AcpNativeSessionInfo } from '@cindy/maker-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { commitVolatileAppSession } from '../../appSessionState.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { newPluginEngineAccountId } from '../../plugin-engine-accounts/paths.js';
import { DEFAULT_PLUGIN_ENGINE_ACCOUNT, updatePluginEnginePool, writePluginEngineBindings } from '../../plugin-engine-accounts/store.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { listOriginalSessions, openOriginalSession } from '../originalSessionsCore.js';
import { installImportRuntime } from '../sessionImportOwnership.js';

const providerId = 'acp-plugin:cindy-antigravity-acp:agy';
const sourcePlugin = { pluginId: 'cindy-antigravity-acp', name: 'Sample Engine' };
const engine = {
  key: 'cindy-antigravity-acp:agy', providerId, ghostId: 'cindy-antigravity-acp', harnessId: 'agy', name: 'Sample Engine',
  availability: { state: 'available' }, models: [{ id: 'm1', displayName: 'M1' }], permissionModes: [], defaultPermissionMode: 'ask',
} as unknown as PluginEngineView;
const history: AcpHistoryMessage[] = [
  { role: 'user', text: 'first question', sourcePlugin },
  { role: 'tool_use', toolUseId: 't1', content: { toolUseId: 't1', toolName: 'Read', input: { path: 'a.ts' } } },
  { role: 'tool_result', toolUseId: 't1', text: 'file body', isError: false },
  { role: 'assistant', text: 'first answer' },
  { role: 'user', text: 'second question', sourcePlugin },
  { role: 'assistant', text: 'second answer' },
];

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'original-sessions-')));
  const db = new Database(':memory:');
  for (const table of [schema.sessions, schema.sessionImports, schema.messages, schema.sessionPrRefs, schema.ghostCards]) {
    const { name, columns } = getTableConfig(table);
    db.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`).join(',')})`);
  }
  db.exec('CREATE UNIQUE INDEX imports ON session_imports(source, source_session_id); CREATE UNIQUE INDEX rows ON messages(session_id, client_id)');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'alice');
  setCurrentDbClient(client, 'alice');
  const created: string[] = [];
  installImportRuntime({
    startProbe: () => Object.assign(new EventEmitter(), {
      kill: () => true,
      postMessage(this: EventEmitter, { directory }: { directory: string }) {
        this.emit('message', { started: true });
        this.emit('message', { exists: fs.existsSync(directory), worktreeRoot: null });
      },
    }),
    sessionCreated: (id: string) => { created.push(id); },
    media: async () => ({ refs: async () => {} }),
  } as unknown as Parameters<typeof installImportRuntime>[0]);
  const sessions: AcpNativeSessionInfo[] = [{ sessionId: 'n1', cwd: root, title: 'Fix the parser', updatedAt: 1_700_000_000_000 }];
  const maker = {
    listPluginEngineSessions: vi.fn(async (_input: { providerId: string; cwd?: string }) =>
      ({ supported: true, access: 'load' as 'load' | 'resume' | 'none', sessions, truncated: false })),
    attachPluginEngineSession: vi.fn(async () => ({ method: 'session/load' as const, history })),
  };
  const engines = vi.fn(async () => [engine]);
  const ports = { maker: () => maker, engines };
  return {
    root, db, created, sessions, maker, engines,
    list: (cwd?: string) => listOriginalSessions(ports, { providerId, ...(cwd ? { cwd } : {}) }),
    open: (id = 'n1') => openOriginalSession(ports, { providerId, id }),
    task: (id: string) => db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown>,
    messages: (id: string) => db.prepare('SELECT role, content, agent_meta AS meta FROM messages WHERE session_id = ? ORDER BY created_at').all(id) as
      Array<{ role: string; content: string; meta: string | null }>,
    count: () => db.prepare('SELECT count(*) FROM sessions').pluck().get(),
    addTask: (id: string, provider: string, native: string, extra = '') => db.exec(
      `INSERT INTO sessions(id, agent_kind, provider_id, sdk_session_id, status) VALUES ('${id}', 'acp', '${provider}', '${native}', 'active'); ${extra}`),
    close() { clearCurrentDbClient(client); db.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

let f: ReturnType<typeof setup>;
beforeEach(() => { f = setup(); });
afterEach(() => f.close());

it('opens the original conversation once, shows its history in order and finds the same task afterwards', async () => {
  expect((await f.list()).sessions).toEqual([
    { id: 'n1', title: 'Fix the parser', cwd: f.root, updatedAt: 1_700_000_000_000, taskId: null, copied: false },
  ]);
  const [first, second] = await Promise.all([f.open(), f.open()]);
  expect(first).toMatchObject({ history: 'shown', issue: null });
  expect(second).toEqual(first);
  const taskId = first.taskId!;
  expect(f.task(taskId)).toMatchObject({
    title: 'Fix the parser', agent_kind: 'acp', provider_id: providerId, sdk_session_id: 'n1', model: 'default',
    working_dir: normalizeWorkingDirForStorage(f.root), workspace_kind: 'project', hidden_at: null, status: 'active',
  });
  const rows = f.messages(taskId);
  const cards = rows.filter(row => row.meta?.includes('sessionImport'));
  expect(cards.map(card => JSON.parse(card.meta!).sessionImport)).toMatchObject([
    { phase: 'start', source: providerId, mode: 'native', originalHistory: 'shown' }, { phase: 'end' },
  ]);
  expect(rows.slice(1, -1).map(row => row.role)).toEqual(['user', 'tool_use', 'tool_result', 'assistant', 'user', 'assistant']);
  expect(rows.filter(row => row.content.includes('question')).map(row => [JSON.parse(row.content), JSON.parse(row.meta!)])).toEqual([
    ['first question', { sourcePlugin, engineReported: true }], ['second question', { sourcePlugin, engineReported: true }],
  ]);

  expect((await f.list()).sessions[0]).toMatchObject({ taskId });
  expect(await f.open()).toEqual({ taskId, history: null, issue: null });
  expect(f.maker.attachPluginEngineSession).toHaveBeenCalledOnce();
  expect(f.created).toEqual([taskId]);
  expect(f.messages(taskId)).toEqual(rows);
});

it('keeps an imported copy apart from the original and never points the copy at it', async () => {
  f.addTask('copy', providerId, 'its-own-native-session',
    "INSERT INTO session_imports(session_id, source, source_session_id, mode, status) VALUES ('copy', 'antigravity', 'n1', 'handoff', 'ready')");
  expect((await f.list()).sessions[0]).toMatchObject({ taskId: null, copied: true });
  const { taskId } = await f.open();
  expect(taskId).not.toBe('copy');
  expect(f.task('copy')).toMatchObject({ sdk_session_id: 'its-own-native-session' });
  expect(f.db.prepare('SELECT source, mode FROM session_imports ORDER BY source').all()).toEqual([
    { source: providerId, mode: 'native' }, { source: 'antigravity', mode: 'handoff' },
  ]);
});

it('locates a task Cindy already runs on the session, but only for the same engine on this computer', async () => {
  f.sessions.push({ sessionId: 'n2', cwd: f.root }, { sessionId: 'n3', cwd: f.root }, { sessionId: 'n4', cwd: f.root });
  f.addTask('own', `${providerId}@host-provider`, 'n1');
  f.addTask('other-engine', 'acp-plugin:another:agy', 'n2');
  f.addTask('other-account', `${providerId}~abcdefgh`, 'n2');
  f.addTask('other-computer', providerId, 'n3', "UPDATE sessions SET agent_device_id = 'peer' WHERE id = 'other-computer'");
  f.addTask('gone', providerId, 'n4', "UPDATE sessions SET status = 'deleted' WHERE id = 'gone'");
  const { sessions } = await f.list();
  expect(Object.fromEntries(sessions.map(session => [session.id, session.taskId]))).toEqual({ n1: 'own', n2: null, n3: null, n4: null });
  expect(await f.open()).toMatchObject({ taskId: 'own' });
  expect(f.maker.attachPluginEngineSession).not.toHaveBeenCalled();
});

it('opens again as a new task after the user deleted the first one', async () => {
  await f.list();
  const first = (await f.open()).taskId!;
  f.db.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run(first);
  const second = (await f.open()).taskId!;
  expect(second).not.toBe(first);
  expect(f.task(second)).toMatchObject({ sdk_session_id: 'n1', hidden_at: null });
});

it('stops treating a task as the original once it moved on, and opens a new one without touching it', async () => {
  await f.list();
  const first = (await f.open()).taskId!;
  f.db.prepare("UPDATE sessions SET provider_id = 'acp-plugin:another:main', sdk_session_id = 'elsewhere' WHERE id = ?").run(first);
  const before = { task: f.task(first), messages: f.messages(first) };
  expect((await f.list()).sessions[0]).toMatchObject({ taskId: null });
  const second = (await f.open()).taskId!;
  expect(second).not.toBe(first);
  expect({ task: f.task(first), messages: f.messages(first) }).toEqual(before);
  expect((await f.list()).sessions[0]).toMatchObject({ taskId: second });
});

it('keeps the record of the task that moved on when reopening fails, and replaces it only on success', async () => {
  await f.list();
  const first = (await f.open()).taskId!;
  f.db.prepare("UPDATE sessions SET provider_id = 'acp-plugin:another:main', sdk_session_id = 'elsewhere' WHERE id = ?").run(first);
  const records = () => f.db.prepare('SELECT session_id AS taskId, source_session_id AS id, status FROM session_imports').all();
  f.db.exec("CREATE TRIGGER stop BEFORE INSERT ON messages WHEN NEW.content LIKE '%second answer%' BEGIN SELECT RAISE(ABORT, 'disk'); END");
  expect(await f.open()).toMatchObject({ taskId: null, issue: 'failed' });
  expect(records()).toContainEqual({ taskId: first, id: 'n1', status: 'ready' });
  f.db.exec('DROP TRIGGER stop');
  const second = (await f.open()).taskId!;
  expect(records()).toEqual([{ taskId: second, id: 'n1', status: 'ready' }]);
});

it('does not open a session that belongs to another account of the engine', async () => {
  await writePluginEngineBindings(engine.key, ['native:n1'], newPluginEngineAccountId());
  await f.list();
  expect(await f.open()).toEqual({ taskId: null, history: null, issue: 'other-account' });
  expect(f.maker.attachPluginEngineSession).not.toHaveBeenCalled();
  expect(f.count()).toBe(0);
});

it('leaves sessions of background tasks alone', async () => {
  f.sessions.push({ sessionId: 'n2', cwd: f.root });
  await f.list();
  f.addTask('background', providerId, 'n1', "UPDATE sessions SET hidden_at = 1 WHERE id = 'background'");
  expect(await f.open()).toMatchObject({ taskId: null, issue: 'not-listed' });
  expect((await f.list()).sessions.map(session => session.id)).toEqual(['n2']);
  expect(f.maker.attachPluginEngineSession).not.toHaveBeenCalled();
});

it.each([
  { name: 'is paused', change: { accounts: [{ ...DEFAULT_PLUGIN_ENGINE_ACCOUNT, paused: true }] } },
  { name: 'belongs to a separate provider', change: { providers: { abcdefgh: { strategy: 'expiring' as const } }, placement: { default: 'abcdefgh' } } },
])('offers nothing while the default account $name', async ({ change }) => {
  await f.list();
  await updatePluginEnginePool(engine.key, pool => ({ ...pool, ...change }));
  expect(await f.open()).toMatchObject({ taskId: null, issue: 'engine-unavailable' });
  expect(await f.list()).toMatchObject({ sessions: [], issue: 'engine-unavailable' });
  expect(f.maker.attachPluginEngineSession).not.toHaveBeenCalled();
});

it('recovers when the app quit half-way through reopening', async () => {
  f.db.exec(`INSERT INTO sessions(id, status, hidden_at) VALUES ('leftover', 'active', 1);
    INSERT INTO session_imports(session_id, source, source_session_id, mode, status) VALUES ('leftover', 'opening:${providerId}', 'n1', 'native', 'importing')`);
  await f.list();
  expect(await f.open()).toMatchObject({ history: 'shown' });
  expect(f.task('leftover')).toBeUndefined();
  expect(f.count()).toBe(1);
});

it('says when the engine gave no history but still links the original', async () => {
  f.maker.attachPluginEngineSession.mockResolvedValueOnce({ method: 'session/load', history: [] });
  await f.list();
  const { taskId, history: visible } = await f.open();
  expect(visible).toBe('unavailable');
  expect(f.task(taskId!)).toMatchObject({ sdk_session_id: 'n1' });
  expect(f.messages(taskId!).map(row => JSON.parse(row.meta!).sessionImport.originalHistory)).toEqual(['unavailable', 'unavailable']);
});

it.each([
  { name: 'the engine refuses', fail: () => { throw new AcpRpcError('session/load', -32002, 'session is gone'); }, issue: 'failed' },
  { name: 'the engine is signed out', fail: () => { throw new AcpAuthRequiredError([]); }, issue: 'signed-out' },
])('creates no task when $name', async ({ fail, issue }) => {
  f.maker.attachPluginEngineSession.mockImplementationOnce(async () => fail());
  await f.list();
  expect(await f.open()).toEqual({ taskId: null, history: null, issue });
  expect(f.count()).toBe(0);
});

it('leaves nothing behind when saving fails part-way', async () => {
  await f.list();
  f.db.exec("CREATE TRIGGER stop BEFORE INSERT ON messages WHEN NEW.content LIKE '%second answer%' BEGIN SELECT RAISE(ABORT, 'disk'); END");
  expect(await f.open()).toMatchObject({ taskId: null, issue: 'failed' });
  expect(f.count()).toBe(0);
  f.db.exec('DROP TRIGGER stop');
  expect(await f.open()).toMatchObject({ history: 'shown' });
});

it('only opens listed sessions in folders that exist, on engines that are turned on', async () => {
  f.sessions.push({ sessionId: 'moved', cwd: path.join(f.root, 'missing') }, { sessionId: 'relative', cwd: 'relative' });
  expect(await f.open()).toMatchObject({ issue: 'not-listed' });
  await f.list(f.root);
  expect(f.maker.listPluginEngineSessions).toHaveBeenLastCalledWith({ providerId, cwd: f.root });
  expect(await f.open('moved')).toMatchObject({ issue: 'missing-dir' });
  expect(await f.open('relative')).toMatchObject({ issue: 'missing-dir' });
  f.engines.mockResolvedValue([{ ...engine, suspended: true }]);
  expect(await f.open()).toMatchObject({ issue: 'engine-unavailable' });
  expect(await f.list()).toMatchObject({ issue: 'engine-unavailable', sessions: [] });
  expect(f.maker.attachPluginEngineSession).not.toHaveBeenCalled();
});

it('does not ask the next account\'s engine when the account changes while engines are being read', async () => {
  f.engines.mockImplementationOnce(async () => { commitVolatileAppSession('cloud', 'bob'); return [engine]; });
  await expect(f.list()).rejects.toThrow('account changed');
  expect(f.maker.listPluginEngineSessions).not.toHaveBeenCalled();
});

it('does not announce the task to the next account when the account changes during the last save', async () => {
  await f.list();
  f.db.function('switch_account', () => { commitVolatileAppSession('cloud', 'bob'); return 1; });
  f.db.exec("CREATE TRIGGER last AFTER UPDATE OF hidden_at ON sessions BEGIN SELECT switch_account(); END");
  await expect(f.open()).rejects.toThrow('account changed');
  expect(f.created).toEqual([]);
});

it('does not write into the next account when the account changes while the engine is loading', async () => {
  await f.list();
  f.maker.attachPluginEngineSession.mockImplementationOnce(async () => {
    commitVolatileAppSession('cloud', 'bob');
    return { method: 'session/load', history };
  });
  await expect(f.open()).rejects.toThrow('account changed');
  expect(f.count()).toBe(0);
});
